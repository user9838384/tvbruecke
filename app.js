'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const { LEN, newCode, cleanCode, derive, randomHex, Signal, makePeer } = TVB;

  const supported = () => window.isSecureContext && window.RTCPeerConnection && window.crypto && crypto.subtle;
  function show(id) { for (const x of ['home', 'send', 'tv']) $(x).hidden = x !== id; }

  // ---- Fernseher ----
  const tv = { sig: null, pc: null, sid: null, early: [], lock: null, run: 0, player: null, ac: null };

  async function startTv() {
    show('tv');
    if (!supported()) { $('tv-status').textContent = 'Dieser Browser kann das nicht. Bitte über https öffnen und Chrome, Edge oder Firefox verwenden.'; return; }
    document.documentElement.requestFullscreen && document.documentElement.requestFullscreen().catch(() => {});
    wake();
    // Im Klick anlegen, sonst bleibt der Ton gesperrt
    if (!tv.ac && window.AudioContext) tv.ac = new AudioContext({ latencyHint: 'interactive' });
    if (tv.ac) tv.ac.resume().catch(() => {});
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
      pc.ondatachannel = e => {
        const ch = e.channel;
        if (ch.label === 'media') startMedia(pc, ch);
        ch.addEventListener('message', m => { if (pc === tv.pc && m.data === 'bye') endTv('Übertragung beendet'); });
      };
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

  /** Die Handy-App schickt Bild und Ton ueber einen Datenkanal. */
  function startMedia(pc, ch) {
    const ask = t => { if (ch.readyState === 'open') ch.send(t); };
    if (!TVBPlayer.supported()) {
      ask('err:Der Browser auf dem Fernseher ist zu alt (WebCodecs fehlt)');
      setTimeout(() => { if (pc === tv.pc) endTv('Dieser Browser ist für die Handy-App zu alt'); }, 500);
      return;
    }
    const p = tv.player = new TVBPlayer($('canvas'), tv.ac, ask, () => { $('canvas').hidden = false; });
    ch.binaryType = 'arraybuffer';
    ch.addEventListener('message', m => { if (tv.player === p && typeof m.data !== 'string') p.data(m.data); });
    ch.addEventListener('close', () => { if (pc === tv.pc) endTv('Verbindung getrennt'); });
  }

  function endTv(text) {
    clearTimeout(tv.timer);
    const pc = tv.pc;
    tv.pc = tv.sid = null;
    if (pc) pc.close();
    if (tv.player) tv.player.close();
    tv.player = null;
    $('canvas').hidden = true;
    $('video').srcObject = null;
    // Nach jeder Verbindung ein neuer Code
    openRoom().then(() => { if (!tv.pc && $('tv-status').textContent === 'Bereit') $('tv-status').textContent = text + '. Bereit für die nächste Verbindung.'; });
  }

  async function wake() {
    try { tv.lock = await navigator.wakeLock.request('screen'); } catch { /* nicht ueberall vorhanden */ }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('tv').hidden) wake(); });
  const unmute = () => { const v = $('video'); if (v.muted) v.muted = false; if (tv.ac && tv.ac.state !== 'running') tv.ac.resume().catch(() => {}); };
  document.addEventListener('click', unmute);
  document.addEventListener('keydown', unmute);

  // ---- Sender ----
  const tx = { sig: null, pc: null, stream: null, dc: null, run: 0 };
  const say = s => { $('send-status').textContent = s; };

  function openSender() {
    show('send');
    const can = supported() && navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia;
    $('start').disabled = !can;
    say(can ? '' : 'Dieser Browser kann seinen Bildschirm nicht senden. Nimm Chrome, Edge oder Firefox am PC. Am Handy geht es mit der App TV Brücke (ab Version 1.3).');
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
