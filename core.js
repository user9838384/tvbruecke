'use strict';
// Gemeinsam fuer Webseite und Handy-App: Code, Verschluesselung, Vermittlung
window.TVB = (() => {
  const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
  const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  // Ohne leicht verwechselbare Zeichen (0/O, 1/I/L)
  const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const LEN = 8;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const hex = b => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2, '0')).join('');
  const randomHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));

  function newCode() {
    let s = '';
    while (s.length < LEN) {
      const x = crypto.getRandomValues(new Uint8Array(1))[0];
      // Verwerfen statt Modulo, damit alle Zeichen gleich wahrscheinlich sind
      if (x < 256 - 256 % ALPHABET.length) s += ALPHABET[x % ALPHABET.length];
    }
    return s;
  }
  const cleanCode = s => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

  /** Aus dem Code entstehen Raum-ID und Schluessel. Die Vermittler sehen nur die ID. */
  async function derive(code) {
    const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('tvbruecke-web-1'), iterations: 200000 }, base, 384);
    const key = await crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
    return { key, room: 'tvb' + hex(bits.slice(32)) };
  }

  /** Sehr kleiner MQTT-3.1.1-Client (nur QoS 0, ein Thema), verbindet sich selbst neu. */
  class Mqtt {
    constructor(url, topic, onup, onmsg) { Object.assign(this, { url, topic, onup, onmsg, up: false, closed: false }); this.connect(); }
    static str(s) { const b = enc.encode(s); return [b.length >> 8, b.length & 255, ...b]; }
    static packet(type, body) {
      const len = [];
      let n = body.length;
      do { len.push(n % 128 | (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while (n);
      const p = new Uint8Array(1 + len.length + body.length);
      p[0] = type;
      p.set(len, 1);
      p.set(body, 1 + len.length);
      return p;
    }
    connect() {
      if (this.closed) return;
      const ws = this.ws = new WebSocket(this.url, 'mqtt');
      ws.binaryType = 'arraybuffer';
      let buf = new Uint8Array(0);
      const giveUp = setTimeout(() => { if (!this.up) ws.close(); }, 10000);
      ws.onopen = () => ws.send(Mqtt.packet(0x10, [...Mqtt.str('MQTT'), 4, 2, 0, 60, ...Mqtt.str('tvb' + randomHex(9))]));
      ws.onmessage = e => {
        const add = new Uint8Array(e.data), all = new Uint8Array(buf.length + add.length);
        all.set(buf);
        all.set(add, buf.length);
        buf = all;
        if (buf.length > 1 << 20) return ws.close();
        for (;;) {
          let n = 0, i = 1, mul = 1;
          for (; i < buf.length && i < 5; i++) { n += (buf[i] & 127) * mul; mul *= 128; if (buf[i] < 128) break; }
          if (i >= buf.length || buf[i] > 127 || buf.length < i + 1 + n) return;
          const type = buf[0] >> 4, body = buf.slice(i + 1, i + 1 + n);
          buf = buf.slice(i + 1 + n);
          if (type === 2) { if (body[1]) return ws.close(); ws.send(Mqtt.packet(0x82, [0, 1, ...Mqtt.str(this.topic), 0])); }
          else if (type === 9) {
            clearTimeout(giveUp);
            this.up = true;
            this.beat = setInterval(() => ws.readyState === 1 && ws.send(new Uint8Array([0xC0, 0])), 25000);
            this.onup(this);
          } else if (type === 3) this.onmsg(body.slice(2 + (body[0] << 8 | body[1])));
        }
      };
      ws.onclose = () => {
        clearTimeout(giveUp);
        clearInterval(this.beat);
        this.up = false;
        if (!this.closed) setTimeout(() => this.connect(), 3000);
      };
    }
    publish(topic, data) { if (this.up && this.ws.readyState === 1) this.ws.send(Mqtt.packet(0x30, [...Mqtt.str(topic), ...data])); }
    close() { this.closed = true; clearInterval(this.beat); this.ws.close(); }
  }

  /** Verschluesselte Vermittlung ueber mehrere Server gleichzeitig. side: 'tv' oder 'tx'. */
  class Signal {
    constructor(room, key, side) {
      this.key = key;
      this.side = side;
      this.other = side === 'tv' ? 'tx' : 'tv';
      this.base = 'tvbruecke-web/' + room + '/';
      this.out = [];
      this.seen = new Set();
      this.chain = Promise.resolve();
    }
    /** Fertig, sobald alle Server bereit sind oder der erste seit 2 Sekunden. */
    open() {
      return new Promise((ok, fail) => {
        const timer = setTimeout(() => fail(new Error('Vermittlungsserver nicht erreichbar')), 12000);
        this.links = BROKERS.map(u => new Mqtt(u, this.base + this.side, link => {
          // Verpasste Nachrichten nachholen; die Gegenseite verwirft Doppelte
          for (const m of this.out) link.publish(this.base + this.other, m);
          clearTimeout(timer);
          if (this.links && this.links.every(l => l.up)) ok(); else setTimeout(ok, 2000);
        }, raw => {
          this.chain = this.chain.then(() => this.receive(raw)).catch(() => {});
        }));
      });
    }
    async receive(raw) {
      if (raw.length < 29 || raw.length > 65536) return;
      const id = hex(raw.slice(0, 12));
      if (this.seen.has(id)) return;
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: enc.encode(this.other) }, this.key, raw.slice(12));
      this.seen.add(id);
      const m = JSON.parse(dec.decode(plain));
      await this.onsignal(m.type, m);
    }
    async send(type, data) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const c = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(this.side) }, this.key, enc.encode(JSON.stringify({ type, ...data })));
      const all = new Uint8Array(12 + c.byteLength);
      all.set(iv);
      all.set(new Uint8Array(c), 12);
      this.out.push(all);
      for (const l of this.links) l.publish(this.base + this.other, all);
    }
    get up() { return !!this.links && this.links.some(l => l.up); }
    close() { for (const l of this.links || []) l.close(); }
  }

  /** Haelt Kandidaten zurueck, bis die Gegenseite bekannt ist. */
  function makePeer(sig, sid, fix) {
    const pc = new RTCPeerConnection(ICE), early = [];
    pc.onicecandidate = e => {
      if (!e.candidate || !e.candidate.candidate) return;
      const c = e.candidate.toJSON();
      if (fix) c.candidate = fix(c.candidate);
      sig.send('CANDIDATE', { sid, c }).catch(() => {});
    };
    pc.remote = async d => {
      await pc.setRemoteDescription(d);
      for (const c of early.splice(0)) await pc.addIceCandidate(c).catch(() => {});
    };
    pc.candidate = async c => { if (pc.remoteDescription) await pc.addIceCandidate(c).catch(() => {}); else early.push(c); };
    return pc;
  }

  return { LEN, newCode, cleanCode, derive, randomHex, Signal, makePeer };
})();
