'use strict';
(() => {
  const $ = id => document.getElementById(id);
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
  function makePeer(sig, sid) {
    const pc = new RTCPeerConnection(ICE), early = [];
    pc.onicecandidate = e => { if (e.candidate) sig.send('CANDIDATE', { sid, c: e.candidate.toJSON() }); };
    pc.remote = async d => {
      await pc.setRemoteDescription(d);
      for (const c of early.splice(0)) await pc.addIceCandidate(c).catch(() => {});
    };
    pc.candidate = async c => { if (pc.remoteDescription) await pc.addIceCandidate(c).catch(() => {}); else early.push(c); };
    return pc;
  }
  const supported = () => window.isSecureContext && window.RTCPeerConnection && window.crypto && crypto.subtle;
  function show(id) { for (const x of ['home', 'send', 'tv']) $(x).hidden = x !== id; }

  // ---- Fernseher ----
  const tv = { sig: null, pc: null, sid: null, early: [], lock: null, run: 0 };

  async function startTv() {
    show('tv');
    if (!supported()) { $('tv-status').textContent = 'Dieser Browser kann das nicht. Bitte über https öffnen und Chrome, Edge oder Firefox verwenden.'; return; }
    document.documentElement.requestFullscreen && document.documentElement.requestFullscreen().catch(() => {});
    wake();
    await openRoom();
  }

  async function openRoom() {
    const run = ++tv.run;
    if (tv.sig) tv.sig.close();
    $('panel').hidden = false;
    $('tv-code').textContent = '…';
    const code = newCode();
    try {
      const { key, room } = await derive(code);
      if (run !== tv.run) return;
      const sig = tv.sig = new Signal(room, key, 'tv');
      tv.early = [];
      sig.onsignal = onTvSignal;
      await sig.open();
      if (run !== tv.run) { sig.close(); return; }
      $('tv-code').textContent = code.slice(0, 4) + '-' + code.slice(4);
      $('tv-status').textContent = 'Bereit';
    } catch (e) {
      if (run !== tv.run) return;
      $('tv-status').textContent = e.message + '\nNeuer Versuch in 5 Sekunden …';
      setTimeout(() => { if (run === tv.run) openRoom(); }, 5000);
    }
  }

  async function onTvSignal(type, data) {
    if (type === 'OFFER') {
      if (tv.pc) return;
      const sig = tv.sig;
      tv.sid = data.sid;
      const pc = tv.pc = makePeer(sig, data.sid);
      // Kandidaten koennen vor dem Angebot eintreffen
      for (const c of tv.early.splice(0)) if (c.sid === data.sid) pc.candidate(c.c);
      const stream = new MediaStream();
      pc.ontrack = e => {
        stream.addTrack(e.track);
        // Wenig Puffer fuer wenig Verzoegerung
        try { e.receiver.playoutDelayHint = 0; } catch { /* nicht ueberall vorhanden */ }
        const v = $('video');
        v.srcObject = stream;
        v.play().catch(() => { v.muted = true; v.play().catch(() => {}); $('tv-status').textContent = 'Zum Einschalten des Tons klicken oder OK drücken'; });
      };
      pc.onconnectionstatechange = () => {
        if (pc !== tv.pc) return;
        if (pc.connectionState === 'connected') { clearTimeout(tv.timer); $('panel').hidden = true; }
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') endTv('Verbindung getrennt');
        if (pc.connectionState === 'disconnected') { clearTimeout(tv.timer); tv.timer = setTimeout(() => { if (pc === tv.pc && pc.connectionState !== 'connected') endTv('Verbindung getrennt'); }, 8000); }
      };
      pc.ondatachannel = e => { e.channel.onmessage = m => { if (m.data === 'bye') endTv('Übertragung beendet'); }; };
      $('tv-status').textContent = 'Verbinde …';
      tv.timer = setTimeout(() => { if (pc === tv.pc && pc.connectionState !== 'connected') endTv('Direkte Verbindung nicht möglich'); }, 20000);
      try {
        await pc.remote(data.d);
        await pc.setLocalDescription(await pc.createAnswer());
        await sig.send('ANSWER', { sid: data.sid, d: pc.localDescription });
      } catch { endTv('Verbindung fehlgeschlagen'); }
    } else if (type === 'CANDIDATE') {
      if (!tv.pc) { if (tv.early.length < 100) tv.early.push(data); }
      else if (data.sid === tv.sid) await tv.pc.candidate(data.c);
    }
  }

  function endTv(text) {
    clearTimeout(tv.timer);
    const pc = tv.pc;
    tv.pc = tv.sid = null;
    if (pc) pc.close();
    $('video').srcObject = null;
    // Nach jeder Verbindung ein neuer Code
    openRoom().then(() => { if (!tv.pc && $('tv-status').textContent === 'Bereit') $('tv-status').textContent = text + '. Bereit für die nächste Verbindung.'; });
  }

  async function wake() {
    try { tv.lock = await navigator.wakeLock.request('screen'); } catch { /* nicht ueberall vorhanden */ }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('tv').hidden) wake(); });
  const unmute = () => { const v = $('video'); if (v.muted) v.muted = false; };
  document.addEventListener('click', unmute);
  document.addEventListener('keydown', unmute);

  // ---- Sender ----
  const tx = { sig: null, pc: null, stream: null, dc: null, run: 0 };
  const say = s => { $('send-status').textContent = s; };

  function openSender() {
    show('send');
    const can = supported() && navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia;
    $('start').disabled = !can;
    say(can ? '' : 'Dieser Browser kann seinen Bildschirm nicht senden. Nimm Chrome, Edge oder Firefox am PC. Handy-Browser können das nicht.');
    if (can) $('code').focus();
  }

  async function startSend(ev) {
    ev.preventDefault();
    const code = cleanCode($('code').value);
    if (code.length !== LEN) return say('Bitte den 8-stelligen Code vom Fernseher eingeben.');
    const run = ++tx.run, h = $('hd').checked ? 1080 : 720;
    $('start').disabled = true;
    try {
      // Zuerst die Auswahl, denn sie braucht den frischen Klick
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 30 }, width: { max: h * 16 / 9 }, height: { max: h } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, systemAudio: 'include'
      });
      tx.stream = stream;
      if (run !== tx.run) { stopTracks(stream); return; }
      say('Verbinde …');
      const { key, room } = await derive(code);
      const sid = randomHex(8), sig = tx.sig = new Signal(room, key, 'tx');
      await sig.open();
      if (run !== tx.run) { sig.close(); return; }
      const pc = tx.pc = makePeer(sig, sid);
      tx.dc = pc.createDataChannel('ctl');
      tx.wait = setTimeout(() => { if (run === tx.run && !pc.remoteDescription) endSend('Code nicht gefunden. Ist die Seite auf dem Fernseher offen und der Code richtig?'); }, 8000);
      sig.onsignal = async (type, data) => {
        if (data.sid !== sid) return;
        if (type === 'ANSWER' && pc.signalingState === 'have-local-offer') await pc.remote(data.d);
        else if (type === 'CANDIDATE') await pc.candidate(data.c);
      };
      for (const t of stream.getTracks()) {
        if (t.kind === 'video') { t.contentHint = 'motion'; t.onended = () => { if (run === tx.run) endSend('Übertragung beendet'); }; }
        const s = pc.addTrack(t, stream);
        if (t.kind === 'video') {
          preferH264(pc, s);
          const p = s.getParameters();
          if (p.encodings && p.encodings.length) { p.encodings[0].maxBitrate = h > 720 ? 10e6 : 6e6; p.degradationPreference = 'maintain-framerate'; s.setParameters(p).catch(() => {}); }
        }
      }
      pc.onconnectionstatechange = () => {
        if (run !== tx.run) return;
        if (pc.connectionState === 'connected') {
          clearTimeout(tx.timer);
          say('Verbunden. Der Bildschirm wird übertragen' + (stream.getAudioTracks().length ? ' (mit Ton).' : ' (ohne Ton).'));
        }
        if (pc.connectionState === 'failed') endSend('Direkte Verbindung nicht möglich. Sind beide Geräte im selben Netz und dürfen miteinander sprechen?');
        if (pc.connectionState === 'disconnected') { clearTimeout(tx.timer); tx.timer = setTimeout(() => { if (run === tx.run && pc.connectionState !== 'connected') endSend('Verbindung getrennt'); }, 8000); }
      };
      tx.dc.onclose = () => { if (run === tx.run) endSend('Der Fernseher hat die Verbindung beendet'); };
      $('send-form').hidden = true;
      $('stop').hidden = false;
      tx.timer = setTimeout(() => { if (run === tx.run && pc.connectionState !== 'connected') endSend('Keine Verbindung. Code prüfen; beide Geräte müssen sich erreichen können.'); }, 20000);
      await pc.setLocalDescription(await pc.createOffer());
      await sig.send('OFFER', { sid, d: pc.localDescription });
    } catch (e) {
      if (run === tx.run) endSend(e.name === 'NotAllowedError' ? 'Bildschirmauswahl abgebrochen' : 'Fehler: ' + e.message);
    }
  }

  /** H.264 zuerst: das decodieren TV-Boxen meist per Hardware. */
  function preferH264(pc, sender) {
    try {
      const t = pc.getTransceivers().find(x => x.sender === sender), c = RTCRtpReceiver.getCapabilities('video').codecs;
      const isH = x => x.mimeType.toLowerCase() === 'video/h264';
      t.setCodecPreferences([...c.filter(isH), ...c.filter(x => !isH(x))]);
    } catch { /* Browser waehlt selbst */ }
  }

  const stopTracks = s => { if (s) for (const t of s.getTracks()) { t.onended = null; t.stop(); } };

  function endSend(text) {
    tx.run++;
    clearTimeout(tx.timer);
    clearTimeout(tx.wait);
    const { pc, sig, dc, stream } = tx;
    tx.pc = tx.sig = tx.dc = tx.stream = null;
    stopTracks(stream);
    if (dc) { dc.onclose = null; if (dc.readyState === 'open') dc.send('bye'); }
    setTimeout(() => { if (pc) pc.close(); if (sig) sig.close(); }, 300);
    $('send-form').hidden = false;
    $('stop').hidden = true;
    $('start').disabled = false;
    say(text);
  }

  $('be-tv').onclick = startTv;
  $('be-sender').onclick = openSender;
  $('send-form').onsubmit = startSend;
  $('stop').onclick = () => endSend('Übertragung beendet');
  $('code').oninput = e => {
    const c = cleanCode(e.target.value).slice(0, LEN);
    e.target.value = c.length > 4 ? c.slice(0, 4) + '-' + c.slice(4) : c;
  };
  for (const b of document.querySelectorAll('[data-home]')) b.onclick = () => {
    if (tx.pc || tx.stream) endSend('');
    tv.run++;
    if (tv.sig) tv.sig.close();
    if (tv.lock) tv.lock.release().catch(() => {});
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    show('home');
  };
})();
