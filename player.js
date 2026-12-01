'use strict';
/** Spielt H.264 (Annex B) und AAC aus dem Datenkanal der Handy-App. */
window.TVBPlayer = class {
  static supported() { return 'VideoDecoder' in window && 'EncodedVideoChunk' in window; }

  /** ask(text) schickt einen Wunsch an den Sender: 'key' oder 'err:Grund'. */
  constructor(canvas, audioCtx, ask, onsize) {
    Object.assign(this, { canvas, ac: audioCtx, ask, onsize, parts: [], size: 0, needKey: true, restarts: 0, next: 0, frames: 0, sounds: 0, closed: false });
    this.g = canvas.getContext('2d', { alpha: false, desynchronized: true });
  }

  /** Erstes Byte: Bit 7 = letztes Stueck, sonst Nachrichtentyp. Der Kanal ist geordnet. */
  data(buf) {
    if (this.closed) return;
    const u = new Uint8Array(buf);
    if (u.length < 1) return;
    this.parts.push(u.subarray(1));
    this.size += u.length - 1;
    if (this.size > 8 << 20) { this.parts = []; this.size = 0; return; }
    if (!(u[0] & 128)) return;
    const m = new Uint8Array(this.size);
    let o = 0;
    for (const p of this.parts) { m.set(p, o); o += p.length; }
    this.parts = [];
    this.size = 0;
    try { this.message(u[0] & 127, m, new DataView(m.buffer)); } catch (e) { this.fail(e); }
  }

  message(type, m, v) {
    if (type === 4 && m.length > 8) {
      this.csd = m.slice(8);
      this.startVideo();
    } else if (type === 5 && m.length > 9) {
      if (!this.vd || this.vd.state !== 'configured') return;
      const key = m[0] !== 0;
      if (this.vd.decodeQueueSize > 12 && !key && !this.needKey) { this.needKey = true; this.ask('key'); }
      if (this.needKey && !key) return;
      this.needKey = false;
      this.vd.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: Number(v.getBigInt64(1)), data: m.subarray(9) }));
    } else if (type === 6 && m.length > 8) this.startAudio(v.getInt32(0), v.getInt32(4), m.slice(8));
    else if (type === 7 && m.length > 8 && this.ad && this.ad.state === 'configured' && this.ad.decodeQueueSize < 20) {
      this.ad.decode(new EncodedAudioChunk({ type: 'key', timestamp: Number(v.getBigInt64(0)), data: m.subarray(8) }));
    }
  }

  startVideo() {
    const c = this.csd;
    let i = 0;
    // SPS suchen (NAL-Typ 7); die drei Bytes danach ergeben den Codec-Namen
    while (i + 6 < c.length && !(c[i] === 0 && c[i + 1] === 0 && c[i + 2] === 1 && (c[i + 3] & 31) === 7)) i++;
    if (i + 6 >= c.length) throw new Error('Bildformat unbekannt');
    const codec = 'avc1.' + [c[i + 4], c[i + 5], c[i + 6]].map(x => x.toString(16).padStart(2, '0')).join('');
    if (this.vd && this.vd.state !== 'closed') this.vd.close();
    this.needKey = true;
    this.vd = new VideoDecoder({
      output: f => {
        if (!this.closed) {
          if (this.canvas.width !== f.displayWidth || this.canvas.height !== f.displayHeight) { this.canvas.width = f.displayWidth; this.canvas.height = f.displayHeight; }
          this.g.drawImage(f, 0, 0);
          if (!this.frames++) this.onsize();
        }
        f.close();
      },
      error: e => this.fail(e)
    });
    this.vd.configure({ codec, optimizeForLatency: true });
  }

  fail(e) {
    if (this.closed) return;
    if (++this.restarts > 3 || !this.csd) return this.ask('err:Bild-Decoder im Browser: ' + e.message);
    try { this.startVideo(); this.ask('key'); } catch (x) { this.ask('err:Bild-Decoder im Browser: ' + x.message); }
  }

  startAudio(sampleRate, numberOfChannels, description) {
    if (!this.ac || !('AudioDecoder' in window) || (this.ad && this.ad.state !== 'closed')) return;
    try {
      this.ad = new AudioDecoder({ output: a => this.sound(a), error: () => {} });
      this.ad.configure({ codec: 'mp4a.40.2', sampleRate, numberOfChannels, description });
    } catch { this.ad = null; /* dann ohne Ton */ }
  }

  sound(a) {
    const now = this.ac.currentTime;
    this.sounds++;
    // Nicht gestartet (kein Klick) oder zu viel Vorlauf: verwerfen statt Verzoegerung aufbauen
    if (!this.closed && this.ac.state === 'running' && this.next < now + 0.3) {
      const b = this.ac.createBuffer(a.numberOfChannels, a.numberOfFrames, a.sampleRate);
      for (let c = 0; c < a.numberOfChannels; c++) a.copyTo(b.getChannelData(c), { planeIndex: c, format: 'f32-planar' });
      if (this.next < now + 0.01) this.next = now + 0.08;
      const s = this.ac.createBufferSource();
      s.buffer = b;
      s.connect(this.ac.destination);
      s.start(this.next);
      this.next += b.duration;
    }
    a.close();
  }

  close() {
    this.closed = true;
    for (const d of [this.vd, this.ad]) if (d && d.state !== 'closed') d.close();
  }
};