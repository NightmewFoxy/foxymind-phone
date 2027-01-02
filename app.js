// FoxyMind Phone — see and continue FoxyMind sessions from the iPhone.
// Plain JS, no build step. Talks to <base>/phone/api (see phone/API.md); finds <base> on ntfy.sh.
// Two ways in (v8): the Mac's address and Windows' are both on ntfy; the app uses the Mac when it answers (it shows
// both computers' sessions) and Windows when it doesn't (Windows' own sessions), and goes back by itself.
(() => {
  'use strict';

  // (read off this file's own ?v=, so it can never disagree with version.json: v54 said '53' here and the app
  // reloaded itself on every return, owner 24 Dec 2026)
  const APP_VERSION = ((document.currentScript && document.currentScript.src.match(/[?&]v=(\d+)/)) || [])[1] || '';
  const CLAUDE_ONLY = true; // (owner 20 Nov 2026: only Claude is used; Codex/Grok hidden, not deleted)
  const LS = 'foxyPhone';
  const BREATH = 2400; // ms, the desktop's glow breath
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const MIC_TAIL_MS = 1000; // (the mic keeps listening up to this long after the stop tap: browsers hand sound over late)
  const MIC_QUIET_MS = 300; // (… but stops once this much quiet has come in after the tap: the last word is in)
  const MIC_PAD_MS = 300; // (silence added after the last word, so Grok hears the sentence end)
  const MIC_PREROLL_MS = 300; // (a mic still open from the last recording keeps this much from just before the tap)
  // "send 23" said last = stop the mic and send (owner 25 Dec 2026, driving: "not require me to tap sending"). Only as the
  // last words, and live only after SAY_MS without another word: "so I would say send 23 and when…" goes on. The same rule
  // is in tools/grok-mic/main.swift (saidSend) for F5. "sent/cent/sand 23" (misheard) counts only as its own sentence.
  const SAY_MS = 1000;
  const SAY_NUM = '(?:23|20[\\s-]?3|twenty[\\s-]*three)';
  const SAY_END = new RegExp(`(?:(?:^|[^\\p{L}\\p{N}])send|(?:^|[.!?…]\\s*)(?:sent|cent|sand))[\\s,.-]*${SAY_NUM}[\\s.,!?…]*$`, 'iu');
  const SAY_ANY = new RegExp(`(?:^|[^\\p{L}\\p{N}])send[\\s,.-]*${SAY_NUM}(?![\\p{L}\\p{N}])`, 'iu');
  // 27 Dec 2026 (owner, in the car, someone talking to him): "… Send 23. 不是讲好了吗?" was not sent. Said as its own sentence it
  // counts whatever is said after it; that talk is left out. Only live (own), never for a stop by hand.
  const SAY_OWN = new RegExp(`(?:^|[.!?…。！？]\\s*)send[\\s,.-]*${SAY_NUM}\\s*[.!…。！]\\s*(?=[\\p{L}\\p{N}])`, 'iu');
  function saidSend(t, own) { // → { go, text without the words }
    const s = String(t || '').trim(); const m = (own && s.match(SAY_OWN)) || s.match(SAY_END);
    if (!m) return { go: false, text: s };
    const keep = /^[.!?…。！？]/.test(m[0]) ? m[0][0] : ''; // (the full stop before it belongs to the message)
    return { go: true, text: (s.slice(0, m.index) + keep).replace(/[\s,;:-]+$/, '') };
  }
  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));
  const appEl = document.getElementById('app');

  // ---------- the mic itself (v10, owner 12 Oct 2026 on the Tesla: "words get cut off from the end … from the
  // front … aren't transcribed as good as when I'm using the Mac"). The sound is made 16 kHz by the browser's own
  // resampler or a properly filtered one (v9 averaged every 3 samples and dropped a sample at
  // each piece's edge: a click every 40 ms), read off the page's thread (AudioWorklet) so a busy screen never drops
  // sound. (The browser's noise filter + auto volume stay on: tried raw like F5, it was no better on a quiet,
  // noisy test mic.) It stays open after a stop while the app is on screen (owner 22 Oct 2026: "doesn't need me to allow
  // the microphone every single time": iOS forgets the yes soon after the mic is closed), so the next tap records at
  // once, with the moment before it, and never asks again. Closed when the app goes to the background.
  const MIC_WORKLET = "registerProcessor('fm-mic',class extends AudioWorkletProcessor{constructor(){super();this.b=new Float32Array(1024);this.n=0}process(i){const c=i[0]&&i[0][0];if(c)for(let k=0;k<c.length;k++){this.b[this.n++]=c[k];if(this.n===1024){this.port.postMessage(this.b,[this.b.buffer]);this.b=new Float32Array(1024);this.n=0}}return true}})";
  let mic = null; // { ctx, stream, src, node, sink, rate, ring, ringLen, onPcm, floor, flowing, letGo, dead }
  function micResampler(rate) { // (→ 16 kHz: low-pass below 7.4 kHz, then steps of rate/16000; carries over between pieces)
    if (Math.abs(rate - 16000) < 1) return (f) => f;
    const ratio = rate / 16000; const M = Math.ceil(ratio * 8); const N = 2 * M + 1; const fc = 7400 / rate;
    const h = new Float32Array(N); let s = 0;
    for (let k = 0; k < N; k++) {
      const x = k - M; const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
      h[k] = sinc * (0.42 - 0.5 * Math.cos(2 * Math.PI * k / (N - 1)) + 0.08 * Math.cos(4 * Math.PI * k / (N - 1))); s += h[k];
    }
    for (let k = 0; k < N; k++) h[k] /= s;
    let hist = new Float32Array(N - 1); let last = 0; let pos = 1;
    return (x) => {
      const m = x.length; const buf = new Float32Array(N - 1 + m); buf.set(hist); buf.set(x, N - 1);
      const y = new Float32Array(m + 1); y[0] = last;
      for (let j = 0; j < m; j++) { let a = 0; for (let k = 0; k < N; k++) a += h[k] * buf[j + k]; y[j + 1] = a; }
      const out = []; while (pos < m) { const i = Math.floor(pos); out.push(y[i] + (y[i + 1] - y[i]) * (pos - i)); pos += ratio; }
      pos -= m; last = y[m]; hist = buf.slice(m);
      return Float32Array.from(out);
    };
  }
  // A mic kept open can go dead without ending (18 Nov 2026: 40 s spoken, the phone sent only exact zeros, no words):
  // the track muted or ended, no sound coming in, or only digital silence (a real mic is never exactly 0).
  function micStale(m) {
    const ts = (m.stream && m.stream.getAudioTracks()) || [];
    return !ts.length || ts.some((t) => t.readyState !== 'live' || t.muted) || m.ctx.state === 'closed'
      || (m.flowing && Date.now() - (m.lastAt || 0) > 1500) || m.zeroMs >= 1000;
  }
  async function micOpen() {
    if (mic && !mic.dead && micStale(mic)) micRelease(mic); // (checked before any wait: a new one is made in the tap)
    if (mic && !mic.dead) { clearTimeout(mic.letGo); if (mic.ctx.state !== 'running') await mic.ctx.resume().catch(() => {}); return mic; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('This screen can\'t record here.');
    let ctx; try { ctx = new AC({ sampleRate: 16000 }); } catch (e) { ctx = new AC(); } // (made in the tap itself: iOS wants that)
    const m = mic = { ctx, ring: [], ringLen: 0, onPcm: null, floor: null, flowing: false, dead: false };
    try {
      const resumed = ctx.resume().catch(() => {});
      m.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      await resumed;
      let src; try { src = ctx.createMediaStreamSource(m.stream); } catch (e) { // (a browser that only records at the mic's own rate)
        try { ctx.close(); } catch (e2) {}
        ctx = m.ctx = new AC(); await ctx.resume().catch(() => {}); src = ctx.createMediaStreamSource(m.stream);
      }
      m.rate = ctx.sampleRate; const rs = micResampler(m.rate);
      const onSound = (f) => {
        if (m.dead) return;
        const sec = f.length / m.rate; let sq = 0; for (let i = 0; i < f.length; i++) sq += f[i] * f[i];
        const rms = Math.sqrt(sq / (f.length || 1));
        m.lastAt = Date.now(); m.zeroMs = sq === 0 ? (m.zeroMs || 0) + sec * 1000 : 0;
        m.floor = Math.min(m.floor == null ? 1 : m.floor * (1 + 0.25 * sec) + 0.002 * sec, rms); // (the room's quiet level, drifting up slowly)
        const g = rs(f); const pcm = new Int16Array(g.length);
        for (let i = 0; i < g.length; i++) pcm[i] = Math.max(-1, Math.min(1, g[i])) * 0x7fff;
        if (!pcm.length) return;
        m.flowing = true;
        if (m.onPcm) { m.onPcm(pcm, rms, sec); return; }
        m.ring.push(pcm); m.ringLen += pcm.length; // (nobody recording: keep only the last MIC_PREROLL_MS)
        while (m.ring.length > 1 && m.ringLen - m.ring[0].length >= 16 * MIC_PREROLL_MS) m.ringLen -= m.ring.shift().length;
      };
      const sink = ctx.createGain(); sink.gain.value = 0; sink.connect(ctx.destination); // (pulls the sound through, plays nothing)
      let node = null;
      if (ctx.audioWorklet && window.AudioWorkletNode) {
        try {
          const url = URL.createObjectURL(new Blob([MIC_WORKLET], { type: 'application/javascript' }));
          try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
          node = new AudioWorkletNode(ctx, 'fm-mic', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
          node.port.onmessage = (e) => onSound(e.data);
        } catch (e) { node = null; }
      }
      if (!node) { node = ctx.createScriptProcessor(2048, 1, 1); node.onaudioprocess = (e) => onSound(new Float32Array(e.inputBuffer.getChannelData(0))); }
      src.connect(node); node.connect(sink);
      Object.assign(m, { src, node, sink });
      m.stream.getTracks().forEach((t) => t.addEventListener('ended', () => micRelease(m)));
      m.listen = (fn) => { m.onPcm = fn; };
      m.preroll = () => { const p = m.ring.splice(0); m.ringLen = 0; return p; };
      if (m.dead) throw new Error('stopped');
      return m;
    } catch (e) { micRelease(m); try { if (m.stream) m.stream.getTracks().forEach((t) => t.stop()); } catch (e2) {} throw e; } // (cancelled while it opened: the release came before the stream did)
  }
  // The Tesla pauses the car's music for as long as a mic is open (owner 24 Dec 2026: "after I finish speaking, the music
  // still doesn't play"), so the mic closes with every stop. Only iOS keeps it open (it forgets the mic permission).
  // Never test for "Tesla" here: the car's browser paired as plain "Browser", its name is not in the user agent.
  function micLetGo() { const m = mic; if (!m) return; m.onPcm = null; clearTimeout(m.letGo); if (!isIOS) micRelease(m); }
  function micRelease(m) {
    if (!m || m.dead) return; m.dead = true; if (mic === m) mic = null;
    const wasRecording = !!m.onPcm;
    clearTimeout(m.letGo); m.onPcm = null;
    if (wasRecording && micLostHook) setTimeout(micLostHook, 0);
    try { if (m.node) { m.node.disconnect(); if (m.node.port) m.node.port.onmessage = null; } } catch (e) {}
    try { if (m.stream) m.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
    try { m.ctx.close(); } catch (e) {}
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden && mic && !mic.onPcm) micRelease(mic); }); // (never open in the background)

  // ---------- the mic's safety copy (owner 12 Nov 2026: 10 min spoken, "the mic suddenly turned off", every word gone) ----------
  // Every recording is also kept on the phone (IndexedDB) as it is heard, a piece every 2 s. The copy goes once its
  // words are in the box. A recording that ended any other way (the chat closed or moved, the app was closed or
  // reloaded, the mic failed, the computer lost it) is written down from the copy (/mic/once) and its words go into the
  // box of the chat on screen (or the next one opened).
  const micSafe = (() => {
    const active = new Set(); let dbp = null; let busy = false; let again = false; let retry = null; let sink = null;
    const PEND = 'micRescued';
    const db = () => dbp || (dbp = new Promise((res, rej) => {
      if (!window.indexedDB) { rej(new Error('no IndexedDB')); return; }
      const q = indexedDB.open('fm-mic', 1);
      q.onupgradeneeded = () => { const d = q.result; d.createObjectStore('recs', { keyPath: 'uid' }); d.createObjectStore('pieces', { autoIncrement: true }).createIndex('uid', 'uid'); };
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    }).catch((e) => { dbp = null; throw e; }));
    const run = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction(['recs', 'pieces'], mode); const out = fn(t.objectStore('recs'), t.objectStore('pieces')); t.oncomplete = () => res(out && out.v); t.onerror = t.onabort = () => rej(t.error); }); };
    const join = (parts) => { const n = parts.reduce((a, p) => a + p.length, 0); const o = new Int16Array(n); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };
    function begin(r) {
      r.uid = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; r.savedN = 0; active.add(r.uid);
      run('readwrite', (recs) => { recs.put({ uid: r.uid, at: Date.now() }); }).catch(() => {});
      r.safeTick = setInterval(() => flush(r), 2000);
    }
    function flush(r) {
      if (!r.uid || r.forgotten || r.all.length <= r.savedN) return Promise.resolve();
      const pcm = join(r.all.slice(r.savedN)); r.savedN = r.all.length;
      return run('readwrite', (recs, pieces) => { pieces.add({ uid: r.uid, pcm: pcm.buffer }); }).catch(() => {});
    }
    function stop(r) { clearInterval(r.safeTick); }
    function drop(uid) {
      return run('readwrite', (recs, pieces) => {
        recs.delete(uid);
        const c = pieces.index('uid').openKeyCursor(IDBKeyRange.only(uid));
        c.onsuccess = () => { const k = c.result; if (k) { pieces.delete(k.primaryKey); k.continue(); } };
      }).catch(() => {});
    }
    // the words are in the box: the copy goes
    function forget(r) { if (!r || !r.uid) return; stop(r); r.forgotten = true; active.delete(r.uid); drop(r.uid); }
    // ended without its words: keep all of it, then write it down
    async function lost(r) { if (!r || !r.uid || r.forgotten) return; stop(r); await flush(r); active.delete(r.uid); r.forgotten = true; rescueAll(); }
    const pending = () => { try { return JSON.parse(lsGet(PEND) || '[]'); } catch (e) { return []; } };
    function deliver() {
      const list = pending(); if (!list.length || !sink) return;
      lsSet(PEND, ''); sink(list.map((x) => x.text).join(' '), list.reduce((a, x) => a + (x.sec || 0), 0));
    }
    async function rescueAll() {
      if (busy) { again = true; return; }
      if (!store.token) return; busy = true; clearTimeout(retry);
      try {
        const recs = await run('readonly', (rs) => { const q = rs.getAll(); const o = {}; q.onsuccess = () => { o.v = q.result; }; return o; });
        for (const m of recs || []) {
          if (active.has(m.uid)) continue;
          const parts = await run('readonly', (rs, ps) => { const q = ps.index('uid').getAll(IDBKeyRange.only(m.uid)); const o = {}; q.onsuccess = () => { o.v = q.result; }; return o; });
          const pcm = join((parts || []).map((x) => new Int16Array(x.pcm)));
          const sec = pcm.length / 16000;
          if (sec < 1) { await drop(m.uid); continue; }
          let x;
          try { x = await api('POST', '/mic/once', undefined, { raw: new Blob([pcm.buffer]), timeout: 60000 + sec * 300 }); } catch (e) {
            if (e.offline || !e.status || e.status >= 500 || /out of usage|too long/i.test(e.message || '')) { retry = setTimeout(rescueAll, 60000); break; } // (later)
            x = null; // (refused for good: nothing to write down)
          }
          const t = String((x && x.text) || '').trim();
          if (t) { const l = pending(); l.push({ text: t, sec: Math.round(sec), at: m.at }); lsSet(PEND, JSON.stringify(l)); }
          await drop(m.uid);
        }
      } catch (e) { /* no storage: nothing kept */ } finally { busy = false; }
      deliver();
      if (again) { again = false; rescueAll(); }
    }
    return { begin, flush, forget, lost, rescueAll, setSink: (fn) => { sink = fn; deliver(); }, clearSink: (fn) => { if (sink === fn) sink = null; } };
  })();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(() => micSafe.rescueAll(), 1500); });
  setTimeout(() => micSafe.rescueAll(), 4000);
  let micLostHook = null; // (the phone itself ended the mic mid-recording: the chat stops the recording properly)

  // ---------- storage ----------
  let store = {};
  try { store = JSON.parse(localStorage.getItem(LS) || '{}') || {}; } catch (e) { store = {}; }
  const save = () => { try { localStorage.setItem(LS, JSON.stringify(store)); } catch (e) { /* private mode */ } };
  const lsGet = (k) => { try { return localStorage.getItem(`${LS}.${k}`); } catch (e) { return null; } };
  const lsSet = (k, v) => { try { if (v == null || v === '') localStorage.removeItem(`${LS}.${k}`); else localStorage.setItem(`${LS}.${k}`, v); } catch (e) { /* ignore */ } };

  // Dev overrides: ?base=http://localhost:8787 talks to that server directly (skips ntfy); ?base=off clears it.
  // ?ntfy=<url> points the address lookup at another ntfy server.
  (() => {
    const q = new URLSearchParams(location.search);
    let touched = false;
    for (const [k, key] of [['base', 'devBase'], ['ntfy', 'ntfy']]) {
      if (!q.has(k)) continue;
      touched = true;
      const v = (q.get(k) || '').trim();
      if (!v || v === 'off') delete store[key]; else store[key] = v.replace(/\/+$/, '');
    }
    if (touched) { save(); history.replaceState(null, '', location.pathname + location.hash); }
  })();

  const isStandalone = () => navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // ---------- icons ----------
  const I = {
    fox: '<svg class="fox" viewBox="0 0 64 64" aria-hidden="true"><path d="M6 6l16 14h20L58 6l-4 26c0 14-10 26-22 26S10 46 10 32z" fill="#ff7a1a"/><path d="M18 36c4 0 8 4 14 12 6-8 10-12 14-12-2 10-8 16-14 16s-12-6-14-16z" fill="#fff4ea"/><circle cx="23" cy="30" r="3" fill="#1b1410"/><circle cx="41" cy="30" r="3" fill="#1b1410"/><path d="M29 44h6l-3 3z" fill="#1b1410"/></svg>',
    back: '<svg width="13" height="22" viewBox="0 0 13 22" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M11 2 2 11l9 9"/></svg>',
    chev: '<svg class="chev" viewBox="0 0 8 13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 1.5 6.5 6.5l-5 5"/></svg>',
    sessions: '<svg viewBox="0 0 26 26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="20" height="17" rx="3.5"/><path d="m7.5 10.5 3 2.5-3 2.5M13 16h5"/></svg>',
    folder: '<svg viewBox="0 0 26 26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4.6l2.4 2.6h8A2.5 2.5 0 0 1 23 10.1v9.4a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 3 19.5z"/></svg>',
    gear: '<svg viewBox="0 0 26 26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="13" cy="13" r="3.4"/><path d="M13 2.8v2.4M13 20.8v2.4M2.8 13h2.4M20.8 13h2.4M5.8 5.8l1.7 1.7M18.5 18.5l1.7 1.7M5.8 20.2l1.7-1.7M18.5 7.5l1.7-1.7"/></svg>',
    photo: '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="2.5" y="4.5" width="17" height="13" rx="2.6"/><circle cx="8" cy="9.5" r="1.7"/><path d="m3 16 5-4.5 3.5 3 3-2.5 4.5 4" stroke-linecap="round"/></svg>',
    clip: '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m18.5 10-7.6 7.6a4.6 4.6 0 0 1-6.5-6.5l7.9-7.9a3.1 3.1 0 0 1 4.4 4.4l-7.8 7.8a1.5 1.5 0 0 1-2.2-2.2l7-7"/></svg>',
    mic: '<svg width="20" height="22" viewBox="0 0 20 22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><rect x="6.5" y="2" width="7" height="11.5" rx="3.5"/><path d="M3.5 10.5a6.5 6.5 0 0 0 13 0M10 17v3"/></svg>',
    say: '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.6v4.8h3.1l4.9 4V4.6l-4.9 4z"/><path d="M14.2 8a4.3 4.3 0 0 1 0 6M16.8 5.3a8 8 0 0 1 0 11.4"/></svg>',
    stop: '<svg width="14" height="14" viewBox="0 0 14 14"><rect x="1.5" y="1.5" width="11" height="11" rx="2.5" fill="currentColor"/></svg>',
    send: '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 15V3M3.5 8.5 9 3l5.5 5.5"/></svg>',
    share: '<svg width="20" height="22" viewBox="0 0 20 22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13V2M6 5.5 10 1.6l4 3.9"/><path d="M6.5 8.5H4.5a1.5 1.5 0 0 0-1.5 1.5v9A1.5 1.5 0 0 0 4.5 20.5h11a1.5 1.5 0 0 0 1.5-1.5v-9a1.5 1.5 0 0 0-1.5-1.5h-2"/></svg>',
    plusbox: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="2" y="2" width="16" height="16" rx="4"/><path d="M10 6.5v7M6.5 10h7"/></svg>',
    plus: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M10 4v12M4 10h12"/></svg>',
    down: '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 2v10M2.5 7.5 7 12l4.5-4.5"/></svg>',
    close: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>',
    warn: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.8 15 14H1z"/><path d="M8 6.5v3.2M8 12h.01"/></svg>',
    // v6
    usage: '<svg viewBox="0 0 26 26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M4 8h18M4 13h18M4 18h18" opacity=".35"/><path d="M4 8h12M4 13h7M4 18h15"/></svg>',
    bell: '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 15.5V10a5.5 5.5 0 0 1 11 0v5.5l1.5 2h-14z"/><path d="M9 19.5a2 2 0 0 0 4 0"/></svg>',
    queue: '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5h12M3 9h12M3 13.5h6.5"/><path d="m12.5 11.5 2.5 2-2.5 2"/></svg>',
    branch: '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="4" r="1.9"/><circle cx="5" cy="14" r="1.9"/><circle cx="13" cy="6.5" r="1.9"/><path d="M5 6v6M13 8.4c0 3-3.2 3.1-6.6 4.4"/></svg>',
    more: '<svg width="22" height="22" viewBox="0 0 22 22" fill="currentColor"><circle cx="4.5" cy="11" r="1.8"/><circle cx="11" cy="11" r="1.8"/><circle cx="17.5" cy="11" r="1.8"/></svg>',
    search: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="7" cy="7" r="4.8"/><path d="m10.6 10.6 3.6 3.6"/></svg>',
    xsmall: '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2 2l6 6M8 2 2 8"/></svg>',
    refresh: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16.5 10a6.5 6.5 0 1 1-1.9-4.6"/><path d="M16.5 3v3.6h-3.6"/></svg>',
    sparkle: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M7 1.8 8.3 5.7 12.2 7 8.3 8.3 7 12.2 5.7 8.3 1.8 7 5.7 5.7z"/><path d="M12.6 10.6l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z" fill="currentColor" stroke-width="0"/></svg>',
    up: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10l5-5 5 5"/></svg>',
    dn: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6l5 5 5-5"/></svg>',
    check: '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 9.5l3.5 3.5 7.5-8"/></svg>',
    pencil: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 3.2l3.3 3.3L7 16.3H3.7V13z"/></svg>',
    swap: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7h12l-3-3M16.5 13h-12l3 3"/></svg>',
    person: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="10" cy="7" r="3.3"/><path d="M3.8 17c.8-3.2 3.3-5 6.2-5s5.4 1.8 6.2 5"/></svg>',
    restart: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 10a6.5 6.5 0 1 0 1.9-4.6"/><path d="M3.5 3v3.6h3.6"/></svg>',
    copy2: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="6.5" y="6.5" width="10" height="10" rx="2.2"/><path d="M13.5 3.5h-8a2 2 0 0 0-2 2v8"/></svg>',
    moon: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M10 3.2v1.6M10 15.2v1.6M3.2 10h1.6M15.2 10h1.6M5.2 5.2l1.1 1.1M13.7 13.7l1.1 1.1M5.2 14.8l1.1-1.1M13.7 6.3l1.1-1.1" stroke-linecap="round"/><circle cx="10" cy="10" r="3"/></svg>',
    xbig: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 5l10 10M15 5 5 15"/></svg>',
    reopen: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7.5 4.5 3.5 8.5l4 4"/><path d="M3.5 8.5h8.5a4.5 4.5 0 0 1 0 9H9"/></svg>',
    computer: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="2.5" y="3.5" width="15" height="10" rx="1.8"/><path d="M7 17h6M10 13.5V17" stroke-linecap="round"/></svg>',
    power: '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M9 2v6.5"/><path d="M5.2 4.6a6 6 0 1 0 7.6 0"/></svg>',
    k_claude: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M10 2.5v15M2.5 10h15M4.7 4.7l10.6 10.6M15.3 4.7 4.7 15.3"/></svg>',
    k_codex: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 6 3 10l4 4M13 6l4 4-4 4"/></svg>',
    k_grok: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="10" cy="10" r="6.5"/><path d="M5 15 15.5 4.5"/></svg>',
    k_term: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="3.5" width="15" height="13" rx="2.5"/><path d="m6 8 2.5 2L6 12M10.5 12.5h3.5"/></svg>',
    puzzle: '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M4 7.5h3.2a2.3 2.3 0 1 1 4.6 0H15v3.3a2.3 2.3 0 1 1 0 4.6V18.5H11.8a2.3 2.3 0 1 0-4.6 0H4V15.4a2.3 2.3 0 1 0 0-4.6z"/></svg>',
    kbd: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="1.8" y="5" width="16.4" height="10.5" rx="2.2"/><path d="M5 8.5h.01M8 8.5h.01M11 8.5h.01M14 8.5h.01M6 12h8"/></svg>',
    zoomin: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="8.5" cy="8.5" r="5.5"/><path d="m12.7 12.7 4.3 4.3M8.5 6v5M6 8.5h5"/></svg>',
    expand: '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5V3h4.5M17 7.5V3h-4.5M3 12.5V17h4.5M17 12.5V17h-4.5"/></svg>',
    // tool icons
    t_term: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="m4.5 6.5 2 1.5-2 1.5M8.5 10h3"/></svg>',
    t_file: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M3.5 1.8h6l3 3v9.4h-9z"/><path d="M9.5 1.8v3h3M5.8 8.5h4.4M5.8 11h4.4" stroke-linecap="round"/></svg>',
    t_edit: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10.8 2.2 13.8 5.2 5.5 13.5H2.5v-3z"/><path d="m9.3 3.7 3 3"/></svg>',
    t_search: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/></svg>',
    t_web: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="6.2"/><path d="M1.8 8h12.4M8 1.8c2 2 2 10.4 0 12.4M8 1.8c-2 2-2 10.4 0 12.4"/></svg>',
    t_agent: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M8 1.5 9.6 6.4 14.5 8 9.6 9.6 8 14.5 6.4 9.6 1.5 8l4.9-1.6z"/></svg>',
    t_list: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m2 4 1.2 1.2L5.5 3M2 9.5l1.2 1.2L5.5 8.5M8 4.2h6M8 9.7h6"/></svg>',
    t_gear: '<svg class="gear" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"/></svg>',
  };
  function toolIcon(name) {
    const n = String(name || '').toLowerCase();
    if (/bash|shell|exec|command|run|powershell|monitor/.test(n)) return I.t_term;
    if (/^read|view|notebookread|cat/.test(n)) return I.t_file;
    if (/edit|write|patch|apply|notebookedit/.test(n)) return I.t_edit;
    if (/grep|glob|search|find|ls/.test(n)) return /web/.test(n) ? I.t_web : I.t_search;
    if (/web|fetch|browser|navigate|http/.test(n)) return I.t_web;
    if (/task|agent|skill/.test(n)) return I.t_agent;
    if (/todo|plan/.test(n)) return I.t_list;
    return I.t_gear;
  }

  // ---------- small helpers ----------
  // Every breathing element gets the same phase, so dots and glows rise and fall together (like the desktop)
  // even when a list is re-drawn.
  const phase = () => `animation-delay:-${Date.now() % BREATH}ms`;
  function age(ms) {
    if (!ms) return '';
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h`;
    const d = Math.floor(h / 24);
    return d < 30 ? `${d}d` : `${Math.floor(d / 30)}mo`;
  }
  function clock(ms) {
    const d = new Date(ms);
    const loc = zhOn() ? 'zh-CN' : [];
    const t = d.toLocaleTimeString(loc, { hour: 'numeric', minute: '2-digit' });
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const day = new Date(d); day.setHours(0, 0, 0, 0);
    const diff = Math.round((today - day) / 86400000);
    if (diff === 0) return `Today ${t}`;
    if (diff === 1) return `Yesterday ${t}`;
    return `${d.toLocaleDateString(loc, { weekday: 'short', day: 'numeric', month: 'short' })} ${t}`;
  }
  function bytes(n) {
    if (!n && n !== 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
    return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  }
  const COLOR_WORD = { parked: 'parked', blue: 'waiting', stopped: 'stopped', orange: 'working', half: 'still running', idle: 'idle', asleep: 'asleep', off: 'ended' };
  const STATE_LABEL = { parked: 'Parked', blue: 'Waiting for you', stopped: 'Stopped', orange: 'Working', half: 'Done · still running', idle: 'Idle', asleep: 'Asleep', off: 'Ended' };
  // The model and effort picker (a session's chip, and what a new chat starts on: Opus 5.5 at medium unless picked)
  const MODELS = [['opus', 'Opus 5.6'], ['sonnet', 'Sonnet 5.6'], ['fable', 'Fable 5.2']];
  const EFFORTS = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'xHigh'], ['max', 'Max']];
  const MODEL_LABEL = { opus: 'Opus 5.6', sonnet: 'Sonnet 5.6', haiku: 'Haiku', fable: 'Fable 5.2' };
  // (the computer names the versions its picker takes: always the newest, lib/modellatest.js; the ones above are for an older computer)
  const takeModels = (m) => { if (m && typeof m === 'object') for (const x of MODELS) if (typeof m[x[0]] === 'string' && m[x[0]].length < 24) x[1] = MODEL_LABEL[x[0]] = m[x[0]]; };
  // An older version a chat can be switched to ("opus@4.6"; owner 25 Dec 2026), from the computer's hello. It has no xHigh.
  let otherModels = [];
  const takeOthers = (o) => { otherModels = Object.entries(o && typeof o === 'object' ? o : {}).filter(([k, v]) => MODEL_LABEL[k] && /^\d{1,2}(\.\d{1,2})?$/.test(v)).map(([k, v]) => [`${k}@${v}`, MODEL_LABEL[k].replace(/[\d.]+$/, v)]).filter(([k, l]) => l !== MODEL_LABEL[k.split('@')[0]]); for (const [k, l] of otherModels) MODEL_LABEL[k] = l; };
  const EFFORT_LABEL = Object.fromEntries(EFFORTS);
  const NEW_CHAT = { model: 'opus', effort: 'medium' };
  // A locked phone (hello.lock, e.g. Opus 5.5 · Low only): its picker shows just that
  const lock = () => (data.hello && data.hello.lock) || null;
  const newChat = () => { const l = lock(); return l ? { model: l.model, effort: l.effort } : { ...NEW_CHAT }; };
  const modelLabel = (model, effort) => [MODEL_LABEL[model], EFFORT_LABEL[effort]].filter(Boolean).join(' · ');
  function pickerHtml(model, effort, others = []) {
    const row = (list, attr, cur) => `<div class="mrow">${list.map(([k, l]) => `<button type="button" data-${attr}="${k}" class="${k === cur ? 'on' : ''}" aria-pressed="${k === cur}">${l}</button>`).join('')}</div>`;
    const l = lock(); const only = (list, k) => (l ? list.filter(([x]) => x === l[k]) : list);
    return `<div class="mpick"><div class="mlab">Model</div>${row(only([...MODELS, ...others], 'model'), 'model', model)}<div class="mlab">Effort</div>${row(only(EFFORTS, 'effort').filter(([k]) => k !== 'xhigh' || !/@/.test(model || '')), 'effort', effort)}</div>`;
  }
  const machineTag = (s) => `<span class="mtag ${s.machine === 'pc' ? 'pc' : ''}">${esc(s.machineName || (s.machine === 'pc' ? 'Windows' : 'Mac'))}</span>`;

  // "3h 20m" until a time (usage resets)
  function until(ms) {
    if (!ms) return '';
    const m = Math.max(0, Math.round((ms - Date.now()) / 60000));
    if (m < 1) return 'now';
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`;
    const d = Math.floor(h / 24);
    return `${d}d${h % 24 ? ` ${h % 24}h` : ''}`;
  }

  // ---------- Chinese screens (owner 26 Oct 2026, his mother's locked phone: "make everything chinese for her").
  // A phone locked with lang 'zh' shows every label in Simplified Chinese: each text and label the app puts on the
  // screen is looked up here as it appears (Claude's replies and her own words are left as they are). Remembered on
  // the phone, so it starts in Chinese before the computer answers.
  const ZH = {
    'Model': '模型', 'Effort': '思考', 'Retry': '重试', 'Low': '低', 'Medium': '中', 'High': '高', 'xHigh': '很高', 'Max': '最高',
    'Sessions': '对话', 'Session': '对话', 'Folders': '文件夹', 'Folder': '文件夹', 'Settings': '设置', 'Usage': '用量', 'Notifications': '通知',
    'Chat': '聊天', 'Terminal': '终端', 'Copy': '复制', 'Copied': '已复制', 'Stop': '停止', 'Send': '发送', 'Message': '写消息…', 'Save': '保存',
    'Back': '返回', 'Back to sessions': '返回对话', 'Back to folders': '返回文件夹', 'More': '更多', 'Menu': '菜单', 'Undo': '撤销', 'Clear': '清除', 'Paste': '粘贴',
    'Rename': '改名', 'Renamed': '已改名', 'New name': '新名字', 'Restart': '重新开始', 'Close window': '关掉这个对话', 'Close this window': '关掉这个对话',
    'Enhance': '改写', 'Enhance my prompt': '帮我改写', 'Enhancing…': '正在改写…', 'Prompt enhanced': '已改写', 'Add photos': '加照片', 'Add photos or videos': '加照片或视频', 'Add files': '加文件', 'Add photos or files': '加照片或文件', 'Sending the files…': '正在发送文件…', 'Remove file': '去掉文件', 'A photo or file didn\'t make it. Remove it (✕) or add it again.': '有一个文件没有送到。请按 ✕ 拿掉，或再加一次。', 'Only photos and videos can be added here.': '这里只能加照片和视频。', 'Sending the video…': '正在发送视频…', 'Remove photo': '去掉照片',
    'Talk (Grok mic)': '说话', 'Stop and put the words in the box': '停止，把话放进框里', 'Cancel recording': '取消录音', 'Listening…': '在听…',
    'Starting the mic…': '正在打开麦克风…', 'Writing it down…': '正在写下来…', 'Writing it down (sending it all)…': '正在写下来…', 'Heard nothing.': '没有听到声音。',
    'Nothing was written down.': '没有写下任何字。', 'The words so far are in the box.': '听到的字已经放进框里了。',
    'My previous prompt': '上一条消息', 'My next prompt': '下一条消息', 'Model and effort': '模型', 'More for this session': '更多',
    'Search sessions': '搜索对话', 'Clear search': '清除搜索', 'No matches': '没有找到', 'Loading…': '正在加载…', 'Connecting…': '正在连接…',
    'Reconnecting…': '正在重新连接…', 'Offline': '没有连上', 'Online': '已连上', 'Checking…': '正在检查…', 'Refreshing…': '正在刷新…', 'Just now': '刚刚', 'just now': '刚刚', 'Never': '从没有',
    'Waiting for you': '等你回复', 'Stopped': '已停止', 'Working': '正在做', 'Done · still running': '好了 · 还在做', 'Idle': '空闲', 'Asleep': '休息中', 'Ended': '已结束', 'Closed': '已关闭',
    'Ready': '准备好了', 'Starting…': '正在开始…', 'Sending…': '正在发送…', 'Sent': '已发送', 'Not sent': '没有发出去', 'Failed': '失败了', 'Unknown': '不知道', 'Untitled': '新对话', 'Untitled chat': '新对话', 'New chat': '新对话',
    'Asleep. Sending wakes it up.': '在休息。发消息就会醒来。', 'This session has ended.': '这个对话已经结束了。', 'Needs you': '等你', 'Nothing needs you right now': '现在没有事要你处理',
    'No sessions open': '没有打开的对话', 'No open sessions': '没有打开的对话', 'Start one from a folder.': '从文件夹开始一个新对话。', 'Open Folders': '打开文件夹',
    'No folders yet': '还没有文件夹', 'Resume a chat': '继续以前的对话', 'No earlier chats in this folder.': '这里还没有以前的对话。', "Couldn't load chats": '对话加载不了',
    'Try again': '再试一次', 'Or start': '或者开始', 'Open': '打开', 'No messages yet': '还没有消息', 'Type below to start.': '在下面打字开始。', 'Show earlier messages': '看更早的消息',
    "It's asking you something": '它在问你', 'Answer with the keys below, or type a reply': '点下面的按钮回答，或者打字回复', 'See it on the Terminal tab': '在「终端」里看',
    'Or type a different answer below.': '或者在下面打别的回答。', 'Answered': '已回答', '‹ Back': '‹ 上一题', 'Next ›': '下一题 ›', 'Review ›': '检查 ›', 'Submit': '提交', 'Send these answers?': '提交这些回答？', 'Submit answers': '提交回答', 'Cancel': '取消', 'Type something else': '打别的回答', 'Claude asks': 'Claude 在问', 'Claude asks me something': 'Claude 在问我',
    "The session's terminal, live, as on your computer. You rarely need it: the Chat has everything, and questions show up there as buttons.": '电脑上的画面。一般不需要看：「聊天」里什么都有。',
    'Only photos can be added here.': '这里只能加照片。', 'Sending the photos…': '正在发送照片…', 'Window closed. Its memory is freed.': '对话已经关掉了。',
    'Restarting… same conversation.': '正在重新开始…还是同一个对话。', 'Same conversation, fresh process': '同一个对话，重新开始', 'It moved on to a fresh window. Carrying on there.': '换到一个新的对话继续了。',
    'Something went wrong. Trying again…': '出了一点问题，正在再试…', 'Nothing came back': '没有回复', 'It went away': '不见了',
    'Keep awake': '不要休息', 'Never put to sleep when idle': '空闲时也不休息', 'Kept awake': '不会休息', 'Sleeps when idle again': '空闲时会休息',
    'Frees its memory; resume later from its folder': '关掉，以后可以在文件夹里继续', 'It is still working. Restart anyway? The turn in progress stops.': '它还在做。还是要重新开始吗？正在做的会停下来。',
    'Notification': '通知', 'Notifications are on': '通知已打开', 'Notifications are off on this phone': '这个手机的通知已关掉', 'Notifications not allowed': '通知没有被允许',
    'Notifications are blocked for FoxyMind': '通知被挡住了', 'Turn off on this phone': '在这个手机关掉', 'Send a test': '发一个测试', 'Test sent. It should arrive in a moment.': '已发送测试，马上会收到。',
    'Get a notification when a session turns blue and needs you.': '对话等你回复时，收到通知。', 'One notification per session; tap it to open that session.': '点通知就会打开那个对话。',
    'This browser can\'t show notifications.': '这个浏览器不能显示通知。', 'Connection': '连接', 'Last seen': '上次连上', 'Address': '地址', 'FoxyMind build': '版本',
    'This phone': '这个手机', 'Unpair this phone': '取消这个手机的连接', 'This phone is unpaired': '这个手机已取消连接', 'This phone was unpaired': '这个手机的连接已取消',
    'This phone was unpaired. Pair it again to continue.': '这个手机的连接已取消。请重新连接。', "Unpairing removes this phone from FoxyMind. You'll need a new pair link to use it again.": '取消后，这个手机就不能用了，要新的连接才可以再用。',
    'Other screens': '其他屏幕', 'Pair another screen': '连接另一个屏幕', 'Pair': '连接', 'Pair code': '连接码', 'Pair link': '连接链接', 'Have a pair code?': '有连接码吗？', 'Or paste a pair link': '或者粘贴连接链接',
    'Get a new code': '拿新的码', 'Getting a code…': '正在拿码…', 'For your car, a tablet or any browser: type a short code there instead of a link.': '平板或别的浏览器：在那里输入这个短码。',
    'On the other screen, open': '在另一个屏幕打开', 'That code was already used or is too old. Get a new one.': '这个码已经用过或太旧了，请拿新的。',
    'Your sessions, on your phone.': '在手机上和 Claude 聊天。', 'Add to Home Screen': '添加到主屏幕', 'Copy pair link': '复制连接链接', 'Tap': '点', 'Share': '分享', 'then': '然后', 'from your Home Screen.': '从主屏幕打开。', 'Paste your pair link there.': '在那里粘贴连接链接。',
    'Duplicate': '复制一个', 'Duplicated': '已复制', 'Not now': '先不要', 'Type': '打字', 'Enter key': '确认键', 'Delete key': '删除键', 'Wrap on': '自动换行', 'Wrap off': '不换行',
    'Projects': '项目', 'Desktop': '桌面', 'Where': '位置', 'Folder name': '文件夹名字', 'Project name': '名字', 'New folder': '新文件夹', 'Make folder': '建文件夹',
    'Tool': '工具', 'Done, but a background job still runs.': '好了，还有一点在后台做。',
    'Mac is offline or asleep': '电脑没有连上', 'Mac and Windows are offline or asleep': '电脑没有连上', 'Showing the last update.': '显示的是最后的内容。',
    "Your computers haven't answered yet": '电脑还没有回应', 'Opus 5.6 · Low': 'Opus 5.6',
    'FoxyMind': '小帮手', '👩 Mum': '👩 妈妈', 'Mac': '电脑', 'Windows': '电脑','Asked you something': '在问你', 'Asleep / ended': '休息中 / 已结束', 'Needs you': '等你', 'New Claude chat': '新对话',
    "Windows didn't answer, so its chats aren't listed.": '电脑没有回应，以前的对话没有列出来。', 'Turn on notifications': '打开通知', 'Off or asleep': '没开或休息中',
    'Do you want to proceed?': '要继续吗？', 'Yes': '是', 'No': '不要', 'No, and tell Claude what to do differently': '不要，告诉 Claude 要怎么做',
    'up': '上', 'down': '下', 'enter': '确认', 'esc': '取消', 'Enter': '确认', 'Esc': '取消',
    'Read': '看文件', 'Write': '写文件', 'Edit': '改文件', 'Grep': '找', 'Glob': '找文件', 'WebSearch': '上网查', 'WebFetch': '看网页', 'Agent': '助手', 'Task': '助手', 'TodoWrite': '计划', 'AskUserQuestion': '问你',
  };
  // (state words in the lists, e.g. "waiting 11m", "3 working")
  const ZH_WORD = { waiting: '等你', working: '正在做', stopped: '已停止', 'still running': '还在做', idle: '空闲', asleep: '休息中', ended: '已结束' };
  const ZH_RE = [
    [/^(\d+)s$/, '$1秒'], [/^(\d+)m$/, '$1分钟'], [/^(\d+)h$/, '$1小时'], [/^(\d+)d$/, '$1天'], [/^(\d+)mo$/, '$1个月'],
    [/^(\d+)(s|m|h|d|mo) ago$/, (m, n, u) => `${n}${{ s: '秒', m: '分钟', h: '小时', d: '天', mo: '个月' }[u]}前`],
    [/^Today (.+)$/, '今天 $1'], [/^Yesterday (.+)$/, '昨天 $1'], [/^(\d+) steps$/, '$1 个步骤'],
    [/^Can't reach your computers\. File not added\.$/, '连不上电脑，文件没有加上。'], [/^That file is empty.+$/, '这个文件是空的。'], [/^File not added: (.+)$/, (m, why) => `文件没有加上：${zhText(why)}`], [/^A file was lost.+$/, '有一个文件没有送到，请再加一次。'], [/^4 GB at most\.$/, '文件太大了。'],
    [/^Photo not added: (.+)$/, (m, why) => `照片没有加上：${zhText(why)}`], [/^Video not added: (.+)$/, (m, why) => `视频没有加上：${zhText(why)}`], [/^(\d+) photos at most in one message\.$/, '一条消息最多 $1 张照片。'],
    [/^Can't reach your computers.*$/, '连不上电脑，请稍后再试。'], [/^Couldn't (.+?): (.+)$/, '没有成功：$2'], [/^Now on (.+)$/, '现在用 $1'],
    [/^(.+) online$/, '已连上'], [/^Last seen (.+) ago\.$/, (m, a) => `上次连上：${zhText(a)}前。`], [/^Updated (.+) ago$/, (m, a) => `${zhText(a)}前更新`],
    [/^Paired with .+$/, '已连接'], [/^Something went wrong \(\d+\)$/, '出了一点问题'], [/^A photo .+$/, '有一张照片没有送到，请再加一次。'],
    [/^Will send when it.+$/, '它好了就会发送'], [/^Not sent: (.+)$/, (m, why) => `没有发出去：${zhText(why)}`],
    [/^(waiting|working|stopped|still running|idle|asleep|ended) (\S+)$/, (m, w, a) => `${ZH_WORD[w]} ${zhText(a)}`],
    [/^(\d+) (waiting|working|stopped|still running|idle|asleep|ended)$/, (m, n, w) => `${n} ${ZH_WORD[w]}`],
    [/^(\d+) folders?$/, '$1 个文件夹'], [/^(\d+) sessions?$/, '$1 个对话'], [/^(\d+) open$/, '$1 个打开'], [/^Last: (.+)$/, '最后：$1'],
    [/^Yes, and don't ask again.*$/, '是，以后不用再问'], [/^Wrap: (on|off)$/, (m, o) => (o === 'on' ? '自动换行' : '不换行')],
    [/^(.+ · .+)$/, (m, all) => all.split(' · ').map((x) => zhText(x)).join(' · ')], // (labels joined with a dot: each part on its own)
  ];
  function zhText(s) {
    const t = String(s).trim(); if (!t || !/[A-Za-z]/.test(t)) return s;
    if (Object.prototype.hasOwnProperty.call(ZH, t)) return String(s).replace(t, ZH[t]);
    for (const [re, to] of ZH_RE) if (re.test(t)) return String(s).replace(t, t.replace(re, to));
    return s;
  }
  const zhOn = () => { const l = data.hello && data.hello.lock; return l ? l.lang === 'zh' : !!store.zh; };
  // (her words, Claude's replies, the live screen, anything typed: never changed)
  const ZH_SKIP = '.md, .msg.user, .msg.system, pre, code, textarea, input, .term, .mtext, .what';
  const ZH_ATTRS = ['aria-label', 'placeholder', 'title'];
  function zhNode(n) {
    if (n.nodeType === 3) {
      const p = n.parentElement; if (!p || p.closest(ZH_SKIP)) return;
      const v = zhText(n.nodeValue); if (v !== n.nodeValue) n.nodeValue = v;
      return;
    }
    if (n.nodeType !== 1 || n.closest(ZH_SKIP.replace('textarea, input, ', ''))) return;
    for (const a of ZH_ATTRS) { const v = n.getAttribute(a); if (v) { const z = zhText(v); if (z !== v) n.setAttribute(a, z); } }
    if (n.closest('textarea, input')) return;
    const w = document.createTreeWalker(n, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let x = w.nextNode(); x; x = w.nextNode()) {
      if (x.nodeType === 3) zhNode(x);
      else for (const a of ZH_ATTRS) { const v = x.getAttribute(a); if (v) { const z = zhText(v); if (z !== v) x.setAttribute(a, z); } }
    }
  }
  let zhObs = null;
  function zhApply() {
    const on = zhOn();
    if (on !== !!store.zh) { store.zh = on; save(); }
    document.documentElement.lang = on ? 'zh-CN' : 'en';
    if (!on) { if (zhObs) { zhObs.disconnect(); zhObs = null; } return; }
    if (zhObs) return;
    zhNode(document.body);
    zhObs = new MutationObserver((list) => {
      for (const m of list) {
        if (m.type === 'characterData') zhNode(m.target);
        else if (m.type === 'attributes') zhNode(m.target);
        else for (const n of m.addedNodes) zhNode(n);
      }
    });
    zhObs.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ZH_ATTRS });
  }

  // toast(msg, kind, { action: 'Undo', onAction }) — an action toast stays a little longer and can be tapped
  function toast(msg, kind, opt) {
    const wrap = document.getElementById('toasts');
    const t = document.createElement('div');
    t.className = `toast${kind === 'err' ? ' err' : ''}${opt && opt.action ? ' withact' : ''}`;
    const span = document.createElement('span'); span.textContent = msg; t.appendChild(span);
    const out = () => { if (!t.isConnected || t.classList.contains('out')) return; t.classList.add('out'); setTimeout(() => t.remove(), 250); };
    if (opt && opt.action) {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = opt.action;
      b.addEventListener('click', () => { out(); try { opt.onAction(); } catch (e) { /* ignore */ } });
      t.appendChild(b);
    }
    wrap.appendChild(t);
    while (wrap.children.length > 3) wrap.firstChild.remove();
    setTimeout(out, opt && opt.action ? 6500 : kind === 'err' ? 3800 : 2200);
  }

  // ---------- the time he used FoxyMind today, every device together (owner 27 Dec 2026): used.js counts, lib/used.js on the computers keeps it ----------
  let usedSheet = null;
  const usedTime = window.FoxyUsed ? window.FoxyUsed({
    dev: isIOS ? 'iphone' : /Android/i.test(navigator.userAgent) ? 'android' : /Tesla|X11|Linux/i.test(navigator.userAgent) ? 'tesla' : 'web',
    busy: () => !!(mic && mic.onPcm) || sayer.state() === 'on',
    send: async (m) => { if (!store.token || !has('used')) return false; const r = await api('POST', '/used', m, { timeout: 10000, keepalive: document.hidden }); usedTime.feed(r); if (stepsNow) stepsNow.feed(r.steps); return true; },
    paint: (v) => {
      const x = window.FoxyUsed.clock(v.ms); $$('.usedt').forEach((b) => { b.hidden = !has('used'); if (b.textContent !== x) b.textContent = x; b.classList.toggle('live', v.live); });
      if (usedSheet) { const y = window.FoxyUsed.rows(v); if (usedSheet._was !== y) usedSheet.body.innerHTML = usedSheet._was = y; }
    },
  }) : null;
  // his steps today, live while he walks on the pad: lib/steps.js on the Mac counts
  const stepsNow = window.FoxySteps ? window.FoxySteps({ el: () => $$('.stepst'), ask: () => { if (usedTime) usedTime.sync(); } }) : null;
  const openUsed = () => { if (!usedTime) return; usedSheet = sheet({ title: 'Time used', html: window.FoxyUsed.rows(usedTime.view()), onClose: () => { usedSheet = null; } }); usedTime.sync(); };

  // A switch turns only by a tap on the switch, not on its row's words or empty space (owner 29 Dec 2026: "prevent accidental presses").
  window.addEventListener('click', (e) => { const t = e.target instanceof Element ? e.target : null; if (t && e.detail && t.closest('label.act, label.ufin, label.lrow') && !t.closest('input')) e.preventDefault(); }, true);
  // ---------- bottom sheets (actions, pickers, the bell) ----------
  // sheet({ title, sub, html, onClick(e, sh), onClose }) → { el, body, set(title, html, sub), close() }
  let curSheet = null;
  function sheet(o) {
    if (curSheet) curSheet.close(true);
    const wrap = document.createElement('div');
    wrap.className = 'sheetwrap';
    wrap.innerHTML = `<div class="scrim"></div><div class="sheet${o.cls ? ` ${o.cls}` : ''}" role="dialog" aria-modal="true"><div class="grab" aria-hidden="true"></div><div class="shead"></div><div class="sbody"></div></div>`;
    const panel = $('.sheet', wrap); const head = $('.shead', wrap); const body = $('.sbody', wrap);
    let closed = false;
    const upAt = performance.now(); // (the second tap of a double tap landed on whatever row came up under the finger)
    wrap.addEventListener('click', (e) => { if (e.detail && performance.now() - upAt < 300) { e.preventDefault(); e.stopPropagation(); } }, true);
    const sh = {
      el: wrap, body, panel,
      set(title, html, sub, backBtn) {
        head.innerHTML = title ? `${backBtn ? `<button class="sback" data-act="sback" aria-label="Back">${I.back}</button>` : ''}<div class="stt"><b>${esc(title)}</b>${sub ? `<small>${sub}</small>` : ''}</div>${o.headRight || ''}` : '';
        head.hidden = !title;
        panel.setAttribute('aria-label', title || 'Menu');
        if (html != null) body.innerHTML = html;
        body.scrollTop = 0;
      },
      close(now) {
        if (closed) return; closed = true;
        if (curSheet === sh) curSheet = null;
        if (document.activeElement && wrap.contains(document.activeElement)) document.activeElement.blur();
        if (now) wrap.remove(); else { wrap.classList.remove('open'); panel.style.transform = ''; setTimeout(() => wrap.remove(), 280); }
        if (o.onClose) o.onClose();
      },
    };
    sh.set(o.title, o.html || '', o.sub);
    $('.scrim', wrap).addEventListener('click', () => sh.close());
    wrap.addEventListener('click', (e) => { if (o.onClick) o.onClick(e, sh); });
    wrap.addEventListener('change', (e) => { if (o.onChange) o.onChange(e, sh); });
    // drag the top of the sheet down to close it
    let y0 = null; let dy = 0;
    const startDrag = (e) => { if (e.target.closest('button, input, textarea')) return; y0 = e.touches[0].clientY; dy = 0; panel.style.transition = 'none'; };
    head.addEventListener('touchstart', startDrag, { passive: true });
    $('.grab', wrap).addEventListener('touchstart', startDrag, { passive: true });
    wrap.addEventListener('touchmove', (e) => { if (y0 == null) return; dy = Math.max(0, e.touches[0].clientY - y0); panel.style.transform = `translateY(${dy}px)`; }, { passive: true });
    wrap.addEventListener('touchend', () => { if (y0 == null) return; y0 = null; panel.style.transition = ''; if (dy > 90) sh.close(); else panel.style.transform = ''; });
    document.body.appendChild(wrap);
    curSheet = sh;
    requestAnimationFrame(() => requestAnimationFrame(() => wrap.classList.add('open')));
    return sh;
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && curSheet) curSheet.close(); });
  // ---------- rename: from the ⋯ sheet, or by holding a session's name (owner 23 Dec 2026) or a folder's (24 Dec) ----------
  function renameForm(sh, sid, was, saved, backBtn, kind = 'sessions') {
    sh.set('Rename', `<form class="rename"><input class="rin" type="text" maxlength="120" value="${esc(was)}" aria-label="New name" enterkeyhint="done" autocomplete="off"><button type="submit" class="btn primary">Save</button></form>`, '', backBtn);
    const f = $('form', sh.body); const inp = $('.rin', sh.body); let busy = false;
    const pick = () => { if (!inp.isConnected) return; inp.focus(); inp.select(); };
    setTimeout(pick, 60);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); if (busy) return;
      const title = inp.value.trim(); if (!title) { inp.focus(); return; }
      busy = true; f.classList.add('busy');
      try {
        await api('POST', `/${kind}/${sid}/rename`, { title });
        saved(title); sh.close(); toast('Renamed'); if (sessionsLoop) sessionsLoop.kick();
      } catch (err) { toast(err.offline ? 'Can\'t reach your computers' : err.message, 'err'); }
      busy = false; f.classList.remove('busy');
    });
    return pick;
  }
  // Hold `sel` inside root for half a second without moving: find(el) → { id, title }, then the rename sheet. The release is
  // swallowed (it would open the session), and puts the keyboard up: iOS gives it only from a finger's own event.
  function holdRename(root, sel, find, saved, kind = 'sessions') {
    const feat = kind === 'folders' ? 'renamefolder' : 'rename';
    root.addEventListener('contextmenu', (e) => { if (e.target.closest(sel)) e.preventDefault(); });
    root.addEventListener('touchstart', (e) => {
      const el = e.target.closest(sel); if (!el || e.touches.length !== 1 || curSheet || !has(feat)) return;
      const t = e.target; const x = e.touches[0].clientX; const y = e.touches[0].clientY; let pick = null;
      const move = (m) => { if (pick) m.stopPropagation(); /* (not a swipe back any more) */ else if (Math.hypot(m.touches[0].clientX - x, m.touches[0].clientY - y) > 9) off(); };
      const end = (m) => { off(); if (pick) { if (m.cancelable) m.preventDefault(); pick(); } };
      const off = () => { clearTimeout(tm); t.removeEventListener('touchmove', move); t.removeEventListener('touchend', end); t.removeEventListener('touchcancel', off); };
      const tm = setTimeout(() => {
        const s = find(el); if (!s || curSheet) { off(); return; }
        const sh = sheet({ title: 'Rename', html: '' });
        pick = renameForm(sh, encodeURIComponent(s.id), s.title || '', (title) => saved(s, title), undefined, kind);
      }, 500);
      // (on the touched element itself: a redraw may take the row away, and its touch events with it)
      t.addEventListener('touchmove', move, { passive: true }); t.addEventListener('touchend', end); t.addEventListener('touchcancel', off);
    }, { passive: true });
  }
  // ⌘F / Ctrl+F (a keyboard on an iPad or the Tesla): find, as on the computer
  document.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || String(e.key).toLowerCase() !== 'f' || !has('find')) return;
    e.preventDefault();
    if (view && view.onFind) view.onFind(); else go('#/');
  });
  // one row in a sheet: icon, label, optional small line, optional right side
  const actRow = (act, icon, label, opt = {}) => `<button type="button" class="act${opt.danger ? ' danger' : ''}${opt.dim ? ' dim' : ''}" data-act="${act}"${opt.data || ''}${opt.disabled ? ' disabled' : ''}>${icon ? `<span class="aico">${icon}</span>` : ''}<span class="alab">${label}${opt.sub ? `<small>${opt.sub}</small>` : ''}</span>${opt.right || ''}</button>`;

  // ---------- what the server can do (GET /hello → features); older servers hide the new buttons ----------
  const features = () => (data.hello && Array.isArray(data.hello.features) ? data.hello.features : (Array.isArray(store.features) ? store.features : []));
  const has = (f) => features().includes(f);
  // every element with data-feat="a b" shows only when the server has a or b
  function paintFeatures(root) {
    $$('[data-feat]', root || document).forEach((el) => { el.hidden = !el.dataset.feat.split(' ').some(has); });
  }
  function setHello(h) {
    if (!h) return;
    data.hello = h;
    takeModels(h.models); takeOthers(h.otherModels);
    if (h.computer) { if (routeNow() === 'mac') store.macName = h.computer; else store.pcName = h.computer; }
    store.features = Array.isArray(h.features) ? h.features : [];
    save();
    zhApply();
    paintConn();
    paintFeatures();
    if (view && view.onHello) view.onHello();
    if (usedTime) usedTime.sync();
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* fall back */ }
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:-100px;opacity:0';
    document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
    let ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  // ---------- viewport: keep the app inside the visible area so the keyboard never covers the composer ----------
  function fitViewport() {
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    const top = vv ? vv.offsetTop : 0;
    document.documentElement.style.setProperty('--vvh', `${Math.round(h)}px`);
    document.documentElement.style.setProperty('--vvt', `${Math.round(top)}px`);
    document.body.classList.toggle('kb', !!vv && window.innerHeight - vv.height > 120);
    if (view && view.onViewport) view.onViewport();
  }
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', fitViewport);
    visualViewport.addEventListener('scroll', fitViewport);
  }
  window.addEventListener('resize', fitViewport);
  // iOS sometimes scrolls the page itself when the keyboard closes; put it back
  document.addEventListener('focusout', () => setTimeout(() => { if (!document.activeElement || document.activeElement === document.body) window.scrollTo(0, 0); fitViewport(); }, 60));

  // A bar's height feeds the scroll padding under/over it
  function watchBars(screen) {
    const top = $('.topbar', screen);
    const bot = $('.botbar', screen);
    const set = () => {
      if (top) screen.style.setProperty('--top-h', `${top.offsetHeight}px`);
      screen.style.setProperty('--bot-h', `${bot && !bot.hidden ? bot.offsetHeight : 0}px`);
    };
    set();
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(set);
      // (the whole bar, padding too: the iPhone's notch padding can come after the first look, and then the page sat under the bars)
      if (top) ro.observe(top, { box: 'border-box' });
      if (bot) ro.observe(bot, { box: 'border-box' });
      return () => ro.disconnect();
    }
    return () => {};
  }

  // ---------- connection ----------
  const conn = { state: store.token ? 'unknown' : 'unknown', lastDiscover: 0 };
  function setConn(s) {
    if (conn.state === s) return;
    conn.state = s;
    paintConn();
  }
  // One missed answer right after opening the app (iOS drops the old connections) is put right within a second or two:
  // "Reconnecting…" shows only when nothing has answered for TROUBLE_MS (owner 24 Dec 2026).
  const TROUBLE_MS = 2500;
  let troubleT = null;
  function setTrouble() {
    if (troubleT || conn.state === 'offline' || conn.state === 'reconnecting') return;
    troubleT = setTimeout(() => { troubleT = null; if (!document.hidden && conn.state !== 'offline') setConn('reconnecting'); }, TROUBLE_MS);
  }
  function markOk() {
    const now = Date.now();
    if (!store.lastSeen || now - store.lastSeen > 20000) { store.lastSeen = now; save(); } else store.lastSeen = now;
    if (troubleT) { clearTimeout(troubleT); troubleT = null; }
    setConn('online');
  }
  function connPill() {
    const name = esc(routeName());
    const label = conn.state === 'online' ? `${name} online` : conn.state === 'reconnecting' ? 'Reconnecting…' : conn.state === 'offline' ? 'Offline' : 'Connecting…';
    return `<span class="connpill ${conn.state}" role="status"><i></i>${label}</span>`;
  }
  function offlineBanner() {
    // (in through Windows: its own sessions only, until the Mac answers again)
    if (conn.state !== 'offline') return routeNow() === 'pc' && conn.state === 'online' ? `<div class="offbanner via"><div class="grow"><b>${esc(store.macName || 'Mac')} can't be reached</b>Showing the sessions on ${esc(routeName())}. It switches back by itself.</div><button class="btn-sm" data-act="retry">Retry</button></div>` : '';
    const seen = store.lastSeen ? ` Last seen ${age(store.lastSeen)} ago.` : '';
    return `<div class="offbanner"><div class="grow"><b>${baseOf('pc') ? 'Mac and Windows are offline or asleep' : 'Mac is offline or asleep'}</b>Showing the last update.${seen}</div><button class="btn-sm" data-act="retry">Retry</button></div>`;
  }
  function paintConn() {
    $$('.connpill').forEach((el) => { el.outerHTML = connPill(); });
    $$('.offline-slot').forEach((el) => { el.innerHTML = offlineBanner(); });
    $$('.scroll.can-stale').forEach((el) => el.classList.toggle('stale', conn.state === 'offline'));
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act="retry"]');
    if (!b) return;
    if (conn.state !== 'online') setConn('reconnecting');
    conn.lastDiscover = 0; conn.pickedAt = 0;
    if (routeNow() === 'pc') pickRoute().catch(() => {}); // (try the Mac again now)
    kickAll();
  });

  // ---------- finding the computers + API ----------
  // store.bases = { mac, pc }: each computer's current tunnel address; store.route = the one in use.
  const ntfyBase = () => store.ntfy || 'https://ntfy.sh';
  if (!store.bases) { store.bases = store.base ? { mac: store.base } : {}; }
  const routeNow = () => (store.devBase ? 'mac' : store.route === 'pc' ? 'pc' : 'mac');
  const routeName = () => (routeNow() === 'pc' ? store.pcName || 'Windows' : store.macName || 'Mac');
  const baseOf = (r) => (store.bases && store.bases[r]) || null;
  const currentBase = () => store.devBase || baseOf(routeNow()) || null;
  let discovering = null;
  async function discover() {
    if (store.devBase) return store.devBase;
    if (!store.topic) throw new Error('This phone isn\'t paired');
    conn.lastDiscover = Date.now();
    const ctl = window.AbortController ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), 6000) : null; // (a lookup that hangs held everything up)
    let txt;
    try {
      const r = await fetch(`${ntfyBase()}/${encodeURIComponent(store.topic)}/json?poll=1&since=24h`, { cache: 'no-store', signal: ctl ? ctl.signal : undefined });
      if (!r.ok) throw new Error('Couldn\'t look up the Mac\'s address');
      txt = await r.text();
    } catch (e) { throw new Error('Couldn\'t look up the Mac\'s address'); } finally { if (timer) clearTimeout(timer); }
    const found = {}; // the newest address of each computer: the Mac's "url: …", Windows' "win: …"
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (!o || o.event !== 'message' || typeof o.message !== 'string') continue;
        if (o.message.startsWith('url: ')) found.mac = o.message.slice(5).trim().replace(/\/+$/, '');
        else if (o.message.startsWith('win: ')) found.pc = o.message.slice(5).trim().replace(/\/+$/, '');
      } catch (e) { /* skip */ }
    }
    if (!found.mac && !found.pc) throw new Error('Your computers haven\'t posted an address yet. Is FoxyMind running?');
    store.bases = Object.assign({}, store.bases, found);
    store.base = store.bases.mac || null; // (as older versions of the app kept it)
    save();
    return currentBase() || baseOf('mac') || baseOf('pc');
  }
  function rediscover() {
    if (!discovering) discovering = discover().finally(() => { discovering = null; });
    return discovering;
  }

  // Which computer to talk to: the Mac when it answers, else Windows. One look at a time; the last answer is kept
  // 4 s, so the lists polling together don't each go looking.
  async function ping(base, ms) {
    if (!base) return false;
    try {
      const ctl = window.AbortController ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), ms || 6000) : null;
      const r = await fetch(`${base}/phone/api/ping`, { mode: 'cors', cache: 'no-store', credentials: 'omit', signal: ctl ? ctl.signal : undefined });
      const j = await r.json();
      if (timer) clearTimeout(timer);
      return !!(r.ok && j && j.ok);
    } catch (e) { return false; }
  }
  function setRoute(r) {
    if (routeNow() === r) return;
    store.route = r; save();
    // (another computer answers now: what it can do and its lists are its own)
    data.hello = null; data.machines = null; data.usage = null; data.folders = null; data.notes = null; data.captchas = null;
    paintConn();
    if (store.token) api('GET', '/hello').then(setHello).catch(() => {});
    setTimeout(kickAll, 0);
  }
  let picking = null;
  function pickRoute() {
    if (store.devBase) return Promise.resolve(store.devBase);
    if (picking) return picking;
    if (conn.pickedAt && Date.now() - conn.pickedAt < 4000) return Promise.resolve(conn.picked ? baseOf(conn.picked) : null);
    picking = (async () => {
      // The addresses we have are asked at once, while ntfy is looked up beside them; the Mac's yes ends the wait
      // (it used to be: ntfy first, then both computers' answers, so a sleeping Windows held the Mac up for 6 s).
      const oldMac = baseOf('mac'); const oldPc = baseOf('pc');
      const lookup = store.topic && Date.now() - conn.lastDiscover > 15000 ? rediscover().catch(() => null) : Promise.resolve(null);
      let pcP = ping(oldPc);
      let mac = await ping(oldMac);
      if (!mac) {
        await lookup; // (the tunnel may have moved)
        if (baseOf('pc') !== oldPc) pcP = ping(baseOf('pc'));
        if (baseOf('mac') !== oldMac) mac = await ping(baseOf('mac'));
      }
      const pc = mac ? undefined : await pcP;
      conn.reach = { mac, pc };
      if (mac) pcP.then((v) => { if (conn.reach) conn.reach.pc = v; });
      conn.picked = mac ? 'mac' : pc ? 'pc' : null;
      conn.pickedAt = Date.now();
      if (conn.picked) setRoute(conn.picked);
      return conn.picked ? baseOf(conn.picked) : null;
    })().finally(() => { picking = null; });
    return picking;
  }
  // In through Windows: look for the Mac every 20 s (its address may be a new one) and go back when it answers
  async function backToMac() {
    if (store.devBase || routeNow() !== 'pc' || !store.token) return;
    if (Date.now() - conn.lastDiscover > 30000) { try { await rediscover(); } catch (e) { /* keep */ } }
    if (await ping(baseOf('mac'))) { conn.reach = Object.assign({}, conn.reach, { mac: true }); conn.pickedAt = 0; setRoute('mac'); }
  }

  class ApiError extends Error {
    constructor(msg, status, offline) { super(msg); this.status = status; this.offline = !!offline; }
  }
  // Reads on their way. Coming back to the app after 5 s or more, the connections they wait on are usually dead: they are
  // asked again at once instead of running into their time limit.
  const reads = new Set();
  let hidAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hidAt = Date.now(); return; }
    if (hidAt && Date.now() - hidAt > 5000) reads.forEach((r) => { r.again = true; r.ctl.abort(); });
    hidAt = 0;
  });
  const BAD_GATEWAY = [502, 503, 504, 520, 521, 522, 523, 524, 530];

  async function api(method, path, body, opts = {}) {
    const auth = opts.auth !== false;
    let base = opts.base || currentBase(); // (opts.base: this computer only, e.g. the one holding a mic recording)
    if (!base) {
      setTrouble();
      try { base = await rediscover(); } catch (e) { setConn('offline'); throw new ApiError(e.message || 'Can\'t find your computers', 0, true); }
    }
    let woke = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      let res = null;
      let read = null;
      let data = null;
      let bad = false;
      let late = false; // it ran out of time: the computer may have got it all the same
      try {
        const headers = {};
        if (opts.raw) headers['Content-Type'] = opts.type || 'application/octet-stream'; // (a photo, a piece of sound)
        else if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (auth && store.token) headers.Authorization = `Bearer ${store.token}`;
        const ctl = window.AbortController ? new AbortController() : null;
        const timer = ctl ? setTimeout(() => { late = true; ctl.abort(); }, (attempt === 0 && opts.first) || opts.timeout || 15000) : null;
        if (ctl && method === 'GET' && !opts.blob) { read = { ctl, again: false }; reads.add(read); }
        res = await fetch(`${base}/phone/api${path}`, {
          method, headers, mode: 'cors', credentials: 'omit',
          body: opts.raw ? opts.raw : body !== undefined ? JSON.stringify(body) : undefined,
          signal: ctl ? ctl.signal : undefined,
          ...(opts.keepalive ? { keepalive: true } : {}), // (goes out even when the app leaves the screen at once)
        });
        if (opts.blob && res.ok) { const b = await res.blob(); if (timer) clearTimeout(timer); markOk(); return b; } // (a picture)
        const text = await res.text();
        if (timer) clearTimeout(timer);
        try { data = text ? JSON.parse(text) : {}; } catch (e) { bad = true; } // a Cloudflare error page
        if (BAD_GATEWAY.includes(res.status)) bad = true;
        // (Windows not knowing this phone is Windows not having heard from the Mac yet: only the Mac's word unpairs)
        if (res.status === 401 && auth && !store.devBase && base === baseOf('pc') && base !== baseOf('mac')) bad = true;
      } catch (e) { bad = true; }
      if (read) reads.delete(read);
      if (bad && read && read.again && !woke) { woke = true; attempt--; continue; }

      if (!bad) {
        if (res.status === 401 && auth) { onRevoked(); throw new ApiError('This phone was unpaired', 401); }
        markOk();
        if (!res.ok) throw new ApiError((data && data.error) || `Something went wrong (${res.status})`, res.status);
        if (opts.used) opts.used(base);
        return data;
      }
      if (attempt > 0) break;
      setTrouble();
      if (store.devBase || opts.base) { if (opts.base && method !== 'GET' && late) break; await sleep(400); continue; }
      // the tunnel may have moved, or this computer is offline and the other one isn't: the current addresses from
      // ntfy, then whichever of the two answers (the Mac first)
      if (!store.topic) break;
      const nb = await pickRoute();
      if (!nb) break;
      // (a message or a key that may have arrived is never sent a second time: Windows' sessions answer on both ways in)
      if (method !== 'GET' && late) break;
      base = nb;
    }
    // one missed answer is a blip (mobile data, a busy computer): keep "Reconnecting…" while one answered in the last
    // 25 s; the polls carry on, and only a longer silence shows "offline or asleep"
    setConn(store.lastSeen && Date.now() - store.lastSeen < 25000 ? 'reconnecting' : 'offline');
    throw new ApiError('Can\'t reach your computers', 0, true);
  }

  function onRevoked() {
    const had = !!store.token;
    delete store.token; delete store.base; delete store.deviceId; store.bases = {}; delete store.route;
    save();
    stopGlobal();
    if (had) toast('This phone was unpaired. Pair it again to continue.', 'err');
    location.hash = '#/';
    route();
  }

  // ---------- polling ----------
  // A loop runs while the app is visible; switching back to the app runs every loop at once.
  const loops = new Set();
  function loop(fn, ms) {
    let stopped = false; let timer = null; let running = false;
    const next = () => (conn.state === 'offline' ? Math.max(ms, 8000) : ms);
    const tick = async () => {
      timer = null;
      if (stopped || document.hidden) return;
      running = true;
      try { await fn(); } catch (e) { /* shown by the connection pill */ }
      running = false;
      if (!stopped && !document.hidden && !timer) timer = setTimeout(tick, next());
    };
    const kick = () => {
      if (stopped || running) return;
      if (timer) { clearTimeout(timer); timer = null; }
      tick();
    };
    loops.add(kick);
    tick();
    return { stop() { stopped = true; if (timer) clearTimeout(timer); loops.delete(kick); }, kick };
  }
  function kickAll() { loops.forEach((k) => k()); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) kickAll(); });
  window.addEventListener('focus', kickAll);
  window.addEventListener('online', () => { conn.lastDiscover = 0; kickAll(); });

  // ---------- shared data: sessions (feeds the list, the session header and the tab badge) ----------
  const data = { sessions: null, counts: { blue: 0, orange: 0, half: 0 }, at: 0, hello: null, folders: null, notes: null, machines: null, usage: null, captchas: null };
  const subs = new Set();
  let sessionsLoop = null;
  async function fetchSessions() {
    const r = await api('GET', '/sessions', undefined, { first: 5000 }); // (a dead connection is given up on after 5 s, not 15)
    data.sessions = Array.isArray(r.sessions) ? r.sessions : [];
    data.counts = r.counts || { blue: 0, orange: 0, half: 0 };
    data.at = Date.now();
    try { store.lastSessions = data.sessions.slice(0, 40); store.lastCounts = data.counts; } catch (e) { /* ignore */ }
    paintBadges();
    subs.forEach((f) => f());
  }
  // the bell (the Mac's notifications) and the computers (Mac + Windows twin): polled while the app is open
  let notesLoop = null; let machinesLoop = null; let cvLoop = null; let backLoop = null;
  // robot checks on any computer (lib/captchaview.js): a red line over the sessions list until solved
  async function fetchCaptchas() {
    if (!has('captcha')) return;
    const r = await api('GET', '/captchas');
    data.captchas = Array.isArray(r.checks) ? r.checks : [];
    subs.forEach((f) => f('captchas'));
  }
  async function fetchNotes() {
    if (!has('notifications')) return;
    const r = await api('GET', '/notifications');
    data.notes = { unread: r.unread || 0, items: Array.isArray(r.items) ? r.items : [] };
    paintBell();
    subs.forEach((f) => f('notes'));
  }
  async function fetchMachines() {
    if (!has('machines')) return;
    const r = await api('GET', '/machines');
    data.machines = { machines: Array.isArray(r.machines) ? r.machines : [], everythingOn: r.everythingOn || null, moving: r.moving || null };
    subs.forEach((f) => f('machines'));
  }
  function paintBell() {
    const n = (data.notes && data.notes.unread) || 0;
    $$('.bellbtn').forEach((b) => { b.classList.toggle('unread', n > 0); b.setAttribute('aria-label', n ? `Notifications, ${n} unread` : 'Notifications'); });
  }
  let usedLoop = null;
  function startGlobal() {
    if (!sessionsLoop) sessionsLoop = loop(fetchSessions, 3000);
    if (!notesLoop) notesLoop = loop(fetchNotes, 20000);
    if (!machinesLoop) machinesLoop = loop(fetchMachines, 15000);
    if (!cvLoop) cvLoop = loop(fetchCaptchas, 5000);
    if (!backLoop) backLoop = loop(backToMac, 20000);
    if (usedTime) { if (!usedLoop) usedLoop = loop(() => usedTime.sync(), 60000); setTimeout(() => { usedTime.repaint(); if (stepsNow) stepsNow.paint(); }, 0); }
    if (!data.hello) api('GET', '/hello').then((h) => { setHello(h); if (notesLoop) notesLoop.kick(); if (machinesLoop) machinesLoop.kick(); if (cvLoop) cvLoop.kick(); }).catch(() => {});
    setTimeout(flushOutbox, 800); // (messages a closed app never got out)
  }
  function stopGlobal() {
    if (usedLoop) { usedLoop.stop(); usedLoop = null; }
    if (usedTime) usedTime.feed({ today: [] });
    if (stepsNow) stepsNow.feed(null);
    if (sessionsLoop) { sessionsLoop.stop(); sessionsLoop = null; }
    if (notesLoop) { notesLoop.stop(); notesLoop = null; }
    if (machinesLoop) { machinesLoop.stop(); machinesLoop = null; }
    if (cvLoop) { cvLoop.stop(); cvLoop = null; }
    if (backLoop) { backLoop.stop(); backLoop = null; }
    data.sessions = null; data.hello = null; data.folders = null; data.notes = null; data.machines = null; data.usage = null; data.captchas = null;
  }
  // last list from a previous run, so a cold start (or an offline one) shows something at once
  if (store.token && Array.isArray(store.lastSessions)) { data.sessions = store.lastSessions; data.counts = store.lastCounts || data.counts; }
  window.addEventListener('pagehide', save);

  function paintBadges() {
    const n = (data.counts && data.counts.blue) || 0;
    $$('.tab .badge').forEach((b) => { b.textContent = n; b.hidden = !n; });
    try { if (navigator.setAppBadge) { if (n) navigator.setAppBadge(n); else navigator.clearAppBadge(); } } catch (e) { /* not allowed */ }
  }

  // ---------- router ----------
  let view = null;
  let navDir = 'fade';
  function show(next) {
    if (curSheet) curSheet.close(true);
    if (view && view.destroy) view.destroy();
    appEl.innerHTML = '';
    view = next;
    next.el.classList.add(navDir === 'push' ? 'enter-push' : navDir === 'pop' ? 'enter-pop' : 'enter-fade');
    paintFeatures(next.el);
    appEl.appendChild(next.el);
    paintBell();
    navDir = 'fade';
    if (next.mounted) next.mounted();
    fitViewport();
  }
  function go(hash, dir) { navDir = dir || 'fade'; if (location.hash === hash) route(); else location.hash = hash; }

  // Back: step back in history when we came from inside the app (keeps history short), else go to `fallback`
  let curHash = null; let prevHash = null;
  function back(fallback) {
    const p = prevHash;
    if (p && p !== curHash && !p.startsWith('#pair') && (fallback === '#/' ? !p.startsWith('#/s/') : true)) { navDir = 'pop'; history.back(); }
    else go(fallback, 'pop');
  }

  function route() {
    const h = location.hash || '';
    if (h !== curHash) { prevHash = curHash; curHash = h; }
    if (h.startsWith('#pair=')) {
      const raw = decodeURIComponent(h.slice(6));
      if (isStandalone() || !isIOS) {
        if (store.token && store.pairedWith === raw) { history.replaceState(null, '', '#/'); return route(); }
        return show(PairView({ autoPair: raw }));
      }
      return show(PairView({ safariLink: location.href }));
    }
    if (!store.token) return show(PairView({}));
    startGlobal();
    let m;
    if ((m = h.match(/^#\/s\/(.+)$/))) return show(SessionView(decodeURIComponent(m[1])));
    if ((m = h.match(/^#\/f\/(.+)$/))) return show(FolderView(decodeURIComponent(m[1])));
    if ((m = h.match(/^#\/cv\/([A-Za-z0-9_.%-]+)\/(cv_[0-9a-f]{10})$/))) return show(CaptchaView(decodeURIComponent(m[1]), m[2]));
    if (h === '#/folders') return show(FoldersView());
    if (h === '#/settings') return show(SettingsView());
    if (h === '#/usage') return show(UsageView());
    return show(SessionsView());
  }
  window.addEventListener('hashchange', route);

  function tabbar(active) {
    const n = (data.counts && data.counts.blue) || 0;
    const t = (id, href, icon, label) => `<a class="tab${active === id ? ' on' : ''}" href="${href}" data-tab="${id}" aria-label="${label}"${id === 'usage' ? ' data-feat="usage"' : ''}>${icon}<span>${label}</span>${id === 'sessions' ? `<span class="badge"${n ? '' : ' hidden'}>${n}</span>` : ''}</a>`;
    return `<nav class="botbar tabbar">${t('sessions', '#/', I.sessions, 'Sessions')}${t('folders', '#/folders', I.folder, 'Folders')}${t('usage', '#/usage', I.usage, 'Usage')}${t('settings', '#/settings', I.gear, 'Settings')}</nav>`;
  }
  function screenEl(cls, html) {
    const el = document.createElement('section');
    el.className = `screen ${cls}`;
    el.innerHTML = html;
    return el;
  }

  // ======================================================================================
  // Pairing
  // ======================================================================================
  function parsePair(raw) {
    let s = String(raw || '').trim();
    if (!s) return null;
    try { s = decodeURIComponent(s); } catch (e) { /* keep */ }
    const m = s.match(/#?pair=([^\s&#]+)/);
    if (m) s = m[1];
    s = s.replace(/[\s'"<>]+$/g, '');
    const strict = s.match(/(fm-phone-[0-9a-f]{24})\.([0-9a-f]{32})/i);
    if (strict) return { topic: strict[1], code: strict[2], raw: `${strict[1]}.${strict[2]}` };
    const loose = s.match(/^([A-Za-z0-9_-]{3,64})\.([A-Za-z0-9]{6,128})$/);
    if (loose) return { topic: loose[1], code: loose[2], raw: `${loose[1]}.${loose[2]}` };
    return null;
  }

  // v9 (11 Oct 2026, the owner's Tesla): a 6-letter code typed on a screen with no Telegram or clipboard. The computer
  // posted its topic on ntfy under a name only the code gives (lib/phone.js pairTopic: the same sum).
  const CODE_RE = /^[A-HJKMNP-Z2-9]{6}$/;
  const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const deviceName = () => (/Tesla/i.test(navigator.userAgent) ? 'Tesla' : isIOS ? 'iPhone' : /Android/i.test(navigator.userAgent) ? 'Android' : 'Browser');
  async function pairCode(raw) {
    const code = normCode(raw);
    if (!CODE_RE.test(code)) throw new Error('A pair code is 6 letters and numbers, like K7MPQ3.');
    if (!(window.crypto && crypto.subtle)) throw new Error('This browser can\'t check the code here. Use a pair link instead.');
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`foxymind-pair:${code}`));
    const hex = Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
    let topic = null;
    for (let tries = 0; !topic && tries < 3; tries++) { // (a code made a moment ago can take a few seconds to show up on ntfy)
      if (tries) await sleep(2500);
      try {
        const r = await fetch(`${ntfyBase()}/fm-pair-${hex.slice(0, 32)}/json?poll=1&since=1h`, { cache: 'no-store' });
        for (const line of (await r.text()).split('\n')) {
          try { const o = JSON.parse(line); const m = o && o.event === 'message' && /^topic: (fm-phone-[0-9a-f]{24})$/.exec(String(o.message || '').trim()); if (m) topic = m[1]; } catch (e) { /* skip */ }
        }
      } catch (e) { if (tries === 2) throw new Error('Can\'t check the code: no internet?'); }
    }
    if (!topic) throw new Error('That code isn\'t known (or it\'s over 15 minutes old). Check it, or get a new one.');
    return pair(`${topic}.${code}`);
  }

  async function pair(raw) {
    const p = parsePair(raw);
    if (!p) throw new Error('That doesn\'t look like a pair link. It ends with #pair=…');
    store.topic = p.topic;
    delete store.base; store.bases = {}; delete store.route;
    save();
    if (!store.devBase) {
      try { await discover(); } catch (e) { throw new Error(`Can't find your computers. ${e.message || ''}`.trim()); }
      await pickRoute(); // (the Mac, or Windows when the Mac is offline: a pair link works on both)
    }
    let r;
    try {
      r = await api('POST', '/pair', { code: p.code, name: deviceName() }, { auth: false });
    } catch (e) {
      if (e.offline) throw new Error('Can\'t reach your Mac or Windows. Is one awake with FoxyMind open?');
      if (e.status === 400 || e.status === 403 || e.status === 404 || e.status === 410) throw new Error(/^[A-Z0-9]{6}$/.test(p.code) ? 'That code was already used or is too old. Get a new one.' : `${e.message}. Ask FoxyMind for a new pair link.`);
      throw e;
    }
    if (!r || !r.token) throw new Error('The Mac didn\'t send a key back. Try a new pair link.');
    store.token = r.token;
    store.deviceId = r.deviceId;
    if (routeNow() === 'pc') store.pcName = r.name || 'Windows'; else store.macName = r.name || 'Mac';
    store.pairedAt = Date.now();
    store.pairedWith = p.raw;
    save();
  }

  function PairView(opts) {
    const standalone = isStandalone();
    const safari = !!opts.safariLink || (isIOS && !standalone);
    const heroHtml = `<div class="hero"><div class="foxbig">${I.fox}</div><h1>FoxyMind</h1><p>Your sessions, on your phone.</p></div>`;
    let body;
    if (safari) {
      body = `${heroHtml}
        <div class="card"><ol class="steps">
          <li><span class="num">1</span><span>Tap <b>Share</b> <span class="ico">${I.share}</span> then <b>Add to Home Screen</b> <span class="ico">${I.plusbox}</span>.</span></li>
          <li><span class="num">2</span><span>Open <b>FoxyMind</b> from your Home Screen.</span></li>
          <li><span class="num">3</span><span>Paste your pair link there.</span></li>
        </ol></div>
        ${opts.safariLink ? `<div class="pad"><button class="btn primary" data-act="copy">Copy pair link</button></div>
        <p class="fine">Copy it now: your iPhone keeps the Home Screen app separate from Safari, so the link is pasted there.</p>` : '<p class="fine">Get your pair link from FoxyMind on your Mac (Settings → Phone) or from Telegram.</p>'}`;
    } else {
      body = `${heroHtml}
        <div class="card codecard">
          <h3>Have a pair code?</h3>
          <input class="codebox" maxlength="7" placeholder="K7MPQ3" autocapitalize="characters" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="go" aria-label="Pair code">
          <div class="btnrow"><button class="btn primary" data-act="paircode" disabled>Pair</button></div>
          <p class="err codeerr" role="alert"></p>
          <p class="codehint">On your iPhone: FoxyMind → Settings → <b>Pair another screen</b>.</p>
        </div>
        <div class="card">
          <h3>Or paste a pair link</h3>
          <textarea class="pairbox" rows="3" placeholder="https://…#pair=…" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" aria-label="Pair link"></textarea>
          <div class="btnrow"><button class="btn secondary" data-act="paste">Paste</button><button class="btn primary" data-act="pair" disabled>Pair</button></div>
          <p class="err" role="alert"></p>
        </div>
        <p class="fine">Get your pair link from FoxyMind on your Mac (Settings → Phone) or from Telegram.</p>`;
    }
    const el = screenEl('pair', `<div class="scroll"><div>${body}</div></div>`);
    const box = $('.pairbox', el);
    const btn = $('[data-act="pair"]', el);
    const err = $('.err:not(.codeerr)', el);
    const cbox = $('.codebox', el);
    if (cbox) {
      const cbtn = $('[data-act="paircode"]', el); const cerr = $('.codeerr', el);
      const ready = () => CODE_RE.test(normCode(cbox.value));
      const go1 = async () => {
        if (!ready() || cbtn.dataset.busy) return;
        cerr.textContent = ''; cbtn.dataset.busy = '1'; cbtn.disabled = true; cbtn.innerHTML = '<span class="spin"></span>Pairing…';
        try {
          await pairCode(cbox.value);
          toast(`Paired with ${routeName()}`);
          history.replaceState(null, '', location.pathname + location.search + '#/');
          route();
        } catch (e) { cerr.textContent = e.message || String(e); cbtn.textContent = 'Pair'; delete cbtn.dataset.busy; cbtn.disabled = !ready(); }
      };
      cbox.addEventListener('input', () => { cbox.value = cbox.value.toUpperCase(); cbtn.disabled = !ready(); cerr.textContent = ''; });
      cbox.addEventListener('keydown', (e) => { if (e.key === 'Enter') go1(); });
      cbtn.addEventListener('click', go1);
    }

    async function doPair(raw) {
      if (!btn) return;
      err.textContent = '';
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>Pairing…';
      try {
        await pair(raw);
        toast(`Paired with ${routeName()}`);
        history.replaceState(null, '', location.pathname + location.search + '#/');
        route();
      } catch (e) {
        err.textContent = e.message || String(e);
        btn.disabled = !(box && box.value.trim());
        btn.textContent = 'Pair';
      }
    }
    if (box) {
      box.addEventListener('input', () => { btn.disabled = !box.value.trim(); err.textContent = ''; });
      btn.addEventListener('click', () => doPair(box.value));
      $('[data-act="paste"]', el).addEventListener('click', async () => {
        try {
          const t = await navigator.clipboard.readText();
          if (!t) throw new Error('empty');
          box.value = t.trim();
          btn.disabled = false;
          if (parsePair(t)) doPair(t);
        } catch (e) {
          box.focus();
          err.textContent = 'Couldn\'t read the clipboard. Press and hold in the box, then Paste.';
        }
      });
    }
    const copy = $('[data-act="copy"]', el);
    if (copy) {
      copy.addEventListener('click', async () => {
        const ok = await copyText(opts.safariLink);
        copy.textContent = ok ? 'Copied' : 'Couldn\'t copy. Press and hold the address bar to copy.';
        if (ok) setTimeout(() => { copy.textContent = 'Copy pair link'; }, 2500);
      });
    }
    return {
      el,
      mounted() {
        if (opts.autoPair && box) { box.value = opts.autoPair; btn.disabled = false; doPair(opts.autoPair); }
      },
    };
  }

  // ======================================================================================
  // Sessions list
  // ======================================================================================
  const GROUPS = [
    { id: 'need', label: 'Needs you', colors: ['blue', 'stopped'] },
    { id: 'work', label: 'Working', colors: ['orange', 'half'] },
    { id: 'idle', label: 'Idle', colors: ['idle'] },
    { id: 'sleep', label: 'Asleep / ended', colors: ['asleep', 'off'], fold: true },
    { id: 'parked', label: 'Parked', colors: [] }, // (green: the Mac's ✓, owner 15 Dec 2026)
    { id: 'mum', label: 'Mum', colors: [], fold: true }, // (Mum looks after these: closed, never blue, owner 19 Dec 2026)
  ];
  const shownColor = (s) => (s && s.parked ? 'parked' : s && s.quiet && (s.color === 'blue' || s.color === 'stopped') ? 'idle' : s && s.color); // (parked shows green whatever it is doing)
  function groupOf(color) {
    for (const g of GROUPS) if (g.colors.includes(color)) return g.id;
    return 'sleep';
  }

  // ---------- computers: the Windows twin's state, Wake, "Everything on" ----------
  const pcMachine = () => (data.machines && data.machines.machines.find((m) => m.id === 'pc')) || null;
  function machineState(m) {
    if (!m) return { word: 'Unknown', cls: '' };
    if (m.asleep) return { word: 'Asleep', cls: 'asleep' };
    if (!m.online) return { word: 'Offline', cls: 'off' };
    if (m.full) return { word: 'Full', cls: 'full' };
    return { word: 'Online', cls: 'on' };
  }
  // the line over the sessions list when Windows can't take work ("Windows is asleep — Wake")
  // a "move everything" under way (or just done): "Moving to Windows · 3 of 7"
  function movingLine() {
    const mv = data.machines && data.machines.moving;
    if (!mv || mv.cancelled) return '';
    const to = esc(mv.toName || (mv.to === 'pc' ? 'Windows' : 'the Mac'));
    const n = mv.total ? ` · ${mv.done || 0} of ${mv.total}` : '';
    if (mv.finished) return `<div class="pcbar moving done"><span class="pdot"></span><span class="grow">Moved everything to ${to}${n}${mv.failed ? `<small>${mv.failed} couldn't move.</small>` : ''}</span></div>`;
    return `<div class="pcbar moving"><span class="spin sm"></span><span class="grow">Moving everything to ${to}${n}<small>Each session moves once its reply finishes.</small></span><button class="btn-sm" data-act="mvstop">Stop</button></div>`;
  }
  async function stopMoving(btn) {
    if (btn) btn.disabled = true;
    try { await api('DELETE', '/move-all'); if (data.machines) data.machines.moving = null; toast('Stopped. Sessions not moved yet stay where they are.'); subs.forEach((f) => f('machines')); }
    catch (e) { toast(e.offline ? 'Can\'t reach your computers' : e.message, 'err'); if (btn) btn.disabled = false; }
  }
  // The red "Robot check" lines over the sessions list (open ones; a solved one shows green for 2 min)
  const cvHref = (c) => `#/cv/${encodeURIComponent(c.machine || 'mac')}/${encodeURIComponent(c.id)}`;
  function captchaLines() {
    if (!has('captcha') || !Array.isArray(data.captchas)) return '';
    return data.captchas.filter((c) => c.status === 'open' || (c.status === 'solved' && Date.now() - (c.doneAt || 0) < 120000)).map((c) => {
      const who = (c.sessions || [])[0];
      if (c.status === 'solved') return `<a class="cvbar done" href="${cvHref(c)}"><span class="cvico">${I.check}</span><span class="grow">Robot check solved<small>${esc(c.siteName)} · ${esc(c.where || '')}${who ? ` · ${esc(who)} carries on` : ''}</small></span></a>`;
      return `<a class="cvbar" href="${cvHref(c)}"><span class="cvico">${I.puzzle}</span><span class="grow">Robot check on ${esc(c.where || 'a computer')}<small>${esc(c.siteName)} · ${esc(c.chrome || 'Chrome')}${who ? ` · ${esc(who)} is waiting` : ''} · ${age(c.at)}</small></span><span class="btn-sm solve">Solve</span></a>`;
    }).join('');
  }
  function pcStatusLine() {
    if (!has('machines')) return '';
    const pc = pcMachine();
    const mv = movingLine();
    if (!pc || (pc.online && !pc.asleep && !pc.full)) return mv;
    const name = esc(pc.name || 'Windows');
    if (pc.asleep || !pc.online) {
      return `${mv}<div class="pcbar ${pc.asleep ? 'asleep' : 'off'}"><span class="pdot"></span><span class="grow">${esc(pc.note || `${pc.name || 'Windows'} is ${pc.asleep ? 'asleep' : 'offline'}.`)}<small>New sessions open on the Mac until it's back.</small></span><button class="btn-sm" data-act="pcwake">Wake</button></div>`;
    }
    return `${mv}<div class="pcbar full"><span class="pdot"></span><span class="grow">${esc(pc.note || `${name} is full.`)}<small>No room for more there; new sessions open on the Mac.</small></span></div>`;
  }
  async function wakePc(btn) {
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spin sm"></span>'; }
    try {
      const r = await api('POST', '/machines/pc/wake', {});
      toast(r && r.already ? 'Windows is already on.' : 'Waking Windows… it takes a minute or two.');
      setTimeout(() => { if (machinesLoop) machinesLoop.kick(); }, 4000);
    } catch (e) { toast(e.offline ? 'Can\'t reach your computers' : `Couldn't wake it: ${e.message}`, 'err'); }
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = 'Wake'; }
  }
  // the title bar's "Everything on" move-all switch: Off · Mac · Windows
  function everythingSeg() {
    const cur = (data.machines && data.machines.everythingOn) || 'off';
    const b = (k, l) => `<button type="button" data-every="${k}" class="${cur === k ? 'on' : ''}" aria-pressed="${cur === k}">${l}</button>`;
    return `<div class="mrow every">${b('off', 'Off')}${b('mac', 'Mac')}${b('pc', 'Windows')}</div>`;
  }
  async function setEverything(to, after) {
    const cur = (data.machines && data.machines.everythingOn) || 'off';
    if (to === cur) { if (after) after(); return; }
    if (to !== 'off' && !window.confirm(`Move every session to ${to === 'pc' ? 'Windows' : 'the Mac'} and keep new ones there?`)) { if (after) after(); return; }
    try {
      if (to === 'off') await api('DELETE', '/move-all'); else await api('POST', '/move-all', { to });
      if (data.machines) data.machines.everythingOn = to === 'off' ? null : to;
      toast(to === 'off' ? 'Everything on is off. Sessions stay where they are.' : `Moving everything to ${to === 'pc' ? 'Windows' : 'the Mac'}…`);
      setTimeout(() => { if (machinesLoop) machinesLoop.kick(); if (sessionsLoop) sessionsLoop.kick(); }, 250);
    } catch (e) { toast(e.offline ? 'Can\'t reach your computers' : `Not changed: ${e.message}`, 'err'); }
    if (after) after();
  }

  // ---------- the ⋯ menu over the sessions list ----------
  function openSessionsMore() {
    const html = () => `${has('reopen') ? actRow('reopen', I.reopen, 'Reopen closed window', { sub: 'The last window you closed, like ⌘⇧T' }) : ''}
      ${has('machines') ? `<div class="sgroup"><div class="slabel">Everything on</div>${everythingSeg()}<p class="sfoot">Moves every session to one computer and keeps new ones there.</p></div>` : ''}`;
    let busy = false;
    sheet({
      title: 'Sessions', html: html(),
      async onClick(e, sh) {
        const ev = e.target.closest('[data-every]');
        if (ev) {
          if (busy) return;
          busy = true;
          $$('[data-every]', sh.body).forEach((x) => x.classList.toggle('on', x === ev));
          await setEverything(ev.dataset.every, () => { busy = false; if (sh.body.isConnected) sh.set('Sessions', html()); });
          return;
        }
        const b = e.target.closest('[data-act="reopen"]');
        if (!b || busy) return;
        busy = true; b.classList.add('busy');
        try {
          const r = await api('POST', '/reopen', {});
          sh.close();
          toast('Window reopened');
          if (sessionsLoop) sessionsLoop.kick();
          if (r && r.sessionId) go(`#/s/${encodeURIComponent(r.sessionId)}`, 'push');
        } catch (err) { toast(err.offline ? 'Can\'t reach your computers' : err.message, 'err'); busy = false; b.classList.remove('busy'); }
      },
    });
  }

  // ---------- the bell: the Mac's notifications ----------
  // The Answers list (owner 22 Dec 2026): every waiting chat's question, answered without opening it (answerlist.js, the
  // window's own). Read again when the waiting chats change, and every 5 s while the list is open.
  let ansSig = null; let ansTimer = null; let ansSheet = null; let ansPoll = null;
  const answers = window.FoxyAnswers({
    get: (fresh) => api('GET', `/answers${fresh ? '?fresh=1' : ''}`),
    send: (id, body) => api('POST', `/answers/${encodeURIComponent(id)}`, body, { timeout: 25000 }),
    open: (id) => { if (ansSheet) ansSheet.close(); go(`#/s/${encodeURIComponent(id)}`, 'push'); },
    toast: (m) => toast(m, 'err'),
    changed: () => subs.forEach((f) => f('answers')),
    live: (id) => { const s = data.sessions && data.sessions.find((x) => x.id === id); return !data.sessions || (!!s && !s.ended && s.color !== 'off'); }, // (closed: its question goes too)
  });
  function answersKick() {
    if (!has('answers') || !data.sessions) return;
    const sig = data.sessions.filter((s) => (s.color === 'blue' || s.color === 'half') && !s.ended && !s.quiet && !s.parked).map((s) => s.id).sort().join();
    if (sig === ansSig) return; ansSig = sig; setTimeout(answers.closed); /* (not inside this draw) */
    clearTimeout(ansTimer); ansTimer = setTimeout(() => answers.refresh(true), 300);
  }
  const answersLine = () => { const n = has('answers') ? answers.count() : 0; return n ? `<button type="button" class="anbar" data-act="answers"><b>${n}</b><span>${n === 1 ? 'chat asked' : 'chats asked'} you something</span><em>Answer</em></button>` : ''; };
  function openAnswers() {
    ansSheet = sheet({ title: 'Answers', html: '<div class="ans"></div>', cls: 'tall full', onClose() { ansSheet = null; clearInterval(ansPoll); answers.unmount(); } });
    answers.mount($('.ans', ansSheet.body)); clearInterval(ansPoll); ansPoll = setInterval(() => { if (!document.hidden) answers.refresh(); }, 5000);
  }
  function openBell() {
    const body = () => {
      const n = data.notes;
      if (!n) return '<div class="sempty"><span class="spin"></span></div>';
      if (!n.items.length) return '<div class="sempty"><b>No notifications</b>FoxyMind\'s alerts from your computers show up here.</div>';
      return `<div class="notes">${n.items.map((x) => `<button type="button" class="note-row${x.read ? '' : ' unread'}" data-note="${esc(x.id)}"${x.sessionId ? ` data-sid="${esc(x.sessionId)}"` : ''}>
        <span class="ndot"></span><span class="ntext"><span class="nt">${esc(x.title || 'FoxyMind')}</span>${x.body ? `<span class="nb">${esc(x.body)}</span>` : ''}</span><span class="nage">${esc(age(x.at))}</span></button>`).join('')}</div>`;
    };
    const headRight = '<div class="shacts"><button type="button" class="slink" data-act="nread">Read all</button><button type="button" class="slink" data-act="nclear">Clear</button></div>';
    const onNotes = (what) => { if (what === 'notes' && sh.body.isConnected) sh.set('Notifications', body()); };
    const sh = sheet({
      title: 'Notifications', html: body(), cls: 'tall', headRight,
      async onClick(e) {
        const a = e.target.closest('[data-act]');
        if (a && a.dataset.act === 'nread') {
          try {
            await api('POST', '/notifications/read', {});
            if (data.notes) { data.notes.items.forEach((x) => { x.read = true; }); data.notes.unread = 0; }
            paintBell(); sh.set('Notifications', body());
          } catch (err) { toast(err.message, 'err'); }
          return;
        }
        if (a && a.dataset.act === 'nclear') {
          if (!data.notes || !data.notes.items.length) return;
          try { await api('DELETE', '/notifications'); data.notes = { unread: 0, items: [] }; paintBell(); sh.set('Notifications', body()); } catch (err) { toast(err.message, 'err'); }
          return;
        }
        const r = e.target.closest('.note-row');
        if (!r) return;
        const it = data.notes && data.notes.items.find((x) => String(x.id) === r.dataset.note);
        if (it && !it.read) {
          it.read = true; data.notes.unread = Math.max(0, (data.notes.unread || 0) - 1); paintBell(); r.classList.remove('unread');
          api('POST', '/notifications/read', { id: it.id }).catch(() => {});
        }
        if (r.dataset.sid) { sh.close(); go(`#/s/${encodeURIComponent(r.dataset.sid)}`, 'push'); }
      },
      onClose() { subs.delete(onNotes); },
    });
    subs.add(onNotes);
    if (notesLoop) notesLoop.kick();
  }

  // a row = its core (everything but the age) + its meta (colour word + age), so a poll that only moves the age touches one text node
  function sessionRowParts(s) {
    const c = shownColor(s) || 'off';
    const when = s.since || s.lastOutputAt;
    const word = COLOR_WORD[c] || '';
    const meta = when ? `${word} ${age(when)}` : word;
    const sub = s.ask && !s.quiet
      ? `<span class="askt">Asked you something</span><span class="fo">· ${esc(s.folder || '')}</span>`
      : `<span class="fo">${esc(s.folder || '')}</span>${machineTag(s)}`;
    const upS = s.under && (data.sessions || []).find((x) => x.id === s.under); // (listed under another session, owner 22 Dec 2026)
    return {
      core: `<a class="srow" href="#/s/${encodeURIComponent(s.id)}" data-id="${esc(s.id)}">
      <span class="dot c-${esc(c)}" style="@PH@"></span>
      <span class="smain"><span class="stitle">${esc(s.title || 'Untitled')}</span><span class="ssub">${sub}</span>${upS ? `<span class="ssub nestl">↳ ${esc(upS.title || 'Untitled')}</span>` : ''}</span>
      <span class="smeta"></span>${I.chev}</a>`,
      cls: `smeta ${esc(c)}`, text: meta,
    };
  }
  const nodeFrom = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; };
  // put `want` (nodes) under `parent` in exactly that order, moving only what is out of place and dropping the rest
  function placeKids(parent, want) {
    let cur = parent.firstChild;
    for (const n of want) { if (n === cur) cur = cur.nextSibling; else parent.insertBefore(n, cur); }
    while (cur) { const nx = cur.nextSibling; parent.removeChild(cur); cur = nx; }
  }

  // ---------- Find (owner 10 Dec 2026: the computer's ⌘F on the phone): words he or Claude wrote, newest first ----------
  let findGo = null; // { id, q, at, off, n, k }: the hit the next Chat opens at, the word marked
  function snipHtml(h) {
    const s = String(h.s || ''); const i = Math.max(0, h.i | 0); const l = Math.max(0, h.len | 0);
    const t = (x) => esc(x.replace(/\*\*|`/g, '')); // (markdown marks, not words)
    return `${t(s.slice(0, i))}<mark>${esc(s.slice(i, i + l))}</mark>${t(s.slice(i + l))}`;
  }
  function hitRow(h, idx, withTitle) {
    return `<button type="button" class="hrow" data-hit="${idx}"><span class="htop">${withTitle ? `<b>${esc(h.title || 'Untitled')}</b>` : ''}${h.closed ? '<span class="hclosed">closed</span>' : ''}<span class="hwho ${h.k === 'u' ? 'u' : 'a'}">${h.k === 'u' ? 'You' : 'Claude'}</span><span class="hage">${esc(h.at ? age(h.at) : '')}</span></span><span class="hsnip">${snipHtml(h)}</span></button>`;
  }
  // As-you-type search: one request at a time, 0.45 s after the last letter, answers kept 30 s
  function finder(path, paint) {
    let timer = null; let seq = 0; let last = ''; const cache = new Map();
    return (q0) => {
      clearTimeout(timer); const q = String(q0 || '').trim(); const my = ++seq;
      if (q.length < 2) { last = ''; paint(null, q); return; }
      if (q === last) return;
      paint('wait', q);
      timer = setTimeout(async () => {
        try {
          const c = cache.get(q);
          const r = c && Date.now() - c.at < 30000 ? c.r : await api('GET', path(q), undefined, { timeout: 20000 });
          cache.set(q, { r, at: Date.now() });
          if (my === seq) { last = q; paint(r, q); }
        } catch (err) { if (my === seq) { last = ''; paint({ error: err.offline ? 'Can\'t reach your computers' : err.message }, q); } }
      }, 450);
    };
  }
  function hitsHtml(r, q, withTitle) {
    if (r === 'wait') return '<div class="fwait">Searching…</div>';
    if (r.error) return `<div class="fwait">${esc(r.error)}</div>`;
    const hs = r.hits || [];
    if (!hs.length) return `<div class="fwait">Not found: “${esc(q)}”</div>`;
    return `<div class="list">${hs.map((h, i) => hitRow(h, i, withTitle)).join('')}</div>`;
  }

  function SessionsView() {
    const el = screenEl('sessions', `
      <header class="topbar">
        <div class="brandrow">${I.fox}<h1>FoxyMind</h1>
          <div class="usedbox"><button class="usedt" data-act="used" aria-label="Time used today" hidden></button><span class="stepst" role="img" hidden></span></div>
          <button class="ibtn bellbtn" data-act="bell" data-feat="notifications" aria-label="Notifications">${I.bell}<i></i></button>
          <button class="ibtn" data-act="smore" data-feat="reopen machines" aria-label="More">${I.more}</button>
        </div>
        <div class="subrow"><span class="counts"></span>${connPill()}</div>
        <div class="searchrow"><label class="search">${I.search}<input type="search" class="sq" placeholder="Search sessions" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" aria-label="Search sessions"><button type="button" class="sclear" data-act="sclear" aria-label="Clear search" hidden>${I.xsmall}</button></label></div>
        <div class="offline-slot">${offlineBanner()}</div>
      </header>
      <div class="scroll can-stale"><div class="cvline"></div><div class="anline"></div><div class="pcline"></div><div class="groups"></div><div class="fres"></div></div>
      ${tabbar('sessions')}`);
    const groupsEl = $('.groups', el);
    const subrow = $('.subrow .counts', el);
    const scroll = $('.scroll', el);
    const pcline = $('.pcline', el);
    const sq = $('.sq', el);
    let query = '';
    let lastHtml = '';
    const rowMap = new Map(); // session id -> { core, node, meta node, cls, text }
    const grpMap = new Map(); // group id -> { lhtml, label, list }
    const clearMaps = () => { rowMap.clear(); grpMap.clear(); };
    let unwatch = () => {};
    const fres = $('.fres', el); let fHits = []; let fQ = '';
    // ("Closed", owner 25 Dec 2026: off until tapped; on = the chats that are closed are searched too, on every computer)
    let fOld = false; let opening = false;
    const paintFind = (r, q) => {
      fHits = r && r.hits ? r.hits : []; fQ = q;
      fres.innerHTML = r ? `<div class="glabel">In chats${fHits.length ? ` <span class="n">· ${fHits.length}</span>` : ''}${has('findclosed') ? `<button type="button" class="fold${fOld ? ' on' : ''}" data-act="fclosed" aria-pressed="${fOld}">Closed</button>` : ''}</div>${hitsHtml(r, q, true)}` : '';
    };
    const findNow = finder((q) => `/find?q=${encodeURIComponent(q)}`, (r, q) => { if (!fOld) paintFind(r, q); });
    const findOld = finder((q) => `/find?q=${encodeURIComponent(q)}&closed=1`, (r, q) => { if (fOld) paintFind(r, q); });
    const runFind = (q) => { (fOld ? findNow : findOld)(''); (fOld ? findOld : findNow)(q); if (String(q || '').trim().length < 2) { fOld = false; paintFind(null, q); } };
    const paintSq = () => { sq.placeholder = has('find') ? 'Search sessions and chats' : 'Search sessions'; };

    const cvline = $('.cvline', el);
    function render() {
      const cvh = captchaLines();
      if (cvline.innerHTML !== cvh) cvline.innerHTML = cvh;
      pcline.innerHTML = pcStatusLine();
      answersKick();
      { const a = $('.anline', el); const h = answersLine(); if (a.innerHTML !== h) a.innerHTML = h; }
      const c = data.counts || {};
      const waiting = c.blue || 0;
      const working = (c.orange || 0) + (c.half || 0);
      subrow.innerHTML = (waiting || working)
        ? `${waiting ? `<span class="count blue"><i></i>${waiting} waiting</span>` : ''}${working ? `<span class="count orange"><i></i>${working} working</span>` : ''}`
        : `<span class="count none">${data.sessions ? 'Nothing needs you right now' : ''}</span>`;
      if (!data.sessions) {
        clearMaps(); lastHtml = '';
        groupsEl.innerHTML = '<div class="glabel">&nbsp;</div><div class="list"><div class="skel"></div><div class="skel"></div><div class="skel"></div></div>';
        return;
      }
      if (!data.sessions.length) {
        const html = `<div class="empty"><b>No sessions open</b>Start one from a folder.<a class="btn secondary" href="#/folders">Open Folders</a></div>`;
        clearMaps();
        if (html !== lastHtml) { groupsEl.innerHTML = html; lastHtml = html; }
        return;
      }
      const by = { need: [], work: [], idle: [], sleep: [], parked: [], mum: [] };
      const ql = query.trim().toLowerCase();
      const match = (s) => !ql || `${s.title || ''} ${s.folder || ''}`.toLowerCase().includes(ql);
      const list0 = data.sessions.filter(match);
      if (!list0.length && has('find') && ql.length >= 2) { clearMaps(); if (lastHtml !== '' || groupsEl.firstChild) { groupsEl.innerHTML = ''; lastHtml = ''; } return; }
      if (!list0.length) {
        const html = `<div class="empty"><b>No matches</b>No session title or folder has “${esc(query.trim())}”.</div>`;
        clearMaps();
        if (html !== lastHtml) { groupsEl.innerHTML = html; lastHtml = html; }
        return;
      }
      for (const s of list0) by[s.quiet ? 'mum' : s.parked ? 'parked' : groupOf(s.color)].push(s);
      const top = []; const seenG = new Set(); const seenR = new Set();
      for (const g of GROUPS) {
        const list = by[g.id];
        if (!list.length) continue;
        let lhtml;
        let isOpen = true;
        if (g.fold) {
          isOpen = lsGet(`${g.id}Open`) === '1' || !!ql;
          lhtml = `<button class="glabel ${g.id}${isOpen ? ' open' : ''}" data-act="fold" data-g="${g.id}" aria-expanded="${isOpen}">${I.chev.replace('class="chev"', 'class="chev" style="color:inherit"')}${g.label} <span class="n">· ${list.length}</span></button>`;
        } else {
          lhtml = `<div class="glabel ${g.id}">${g.label} <span class="n">· ${list.length}</span></div>`;
        }
        let G = grpMap.get(g.id);
        if (!G) { G = { lhtml: null, label: null, list: nodeFrom(`<div class="list ${g.id}"></div>`) }; grpMap.set(g.id, G); }
        seenG.add(g.id);
        if (G.lhtml !== lhtml) { G.lhtml = lhtml; G.label = nodeFrom(lhtml); }
        top.push(G.label);
        if (!isOpen) continue;
        const kids = [];
        for (const s of list) {
          const P = sessionRowParts(s);
          let R = rowMap.get(s.id);
          if (!R || R.core !== P.core) {
            const node = nodeFrom(P.core.split('@PH@').join(phase()));
            R = { core: P.core, node, meta: node.querySelector('.smeta'), cls: '', text: '' };
            rowMap.set(s.id, R);
          }
          if (R.cls !== P.cls) { R.cls = P.cls; R.meta.className = P.cls; }
          if (R.text !== P.text) { R.text = P.text; R.meta.textContent = P.text; }
          seenR.add(s.id); kids.push(R.node);
        }
        placeKids(G.list, kids);
        top.push(G.list);
      }
      for (const k of [...rowMap.keys()]) if (!seenR.has(k)) rowMap.delete(k);
      for (const k of [...grpMap.keys()]) if (!seenG.has(k)) grpMap.delete(k);
      lastHtml = '';
      placeKids(groupsEl, top);
    }
    sq.addEventListener('input', () => { query = sq.value; $('.sclear', el).hidden = !query; render(); if (has('find')) runFind(query); });
    sq.addEventListener('keydown', (e) => { if (e.key === 'Enter') sq.blur(); });
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'sclear') { sq.value = ''; query = ''; b.hidden = true; render(); runFind(''); sq.focus(); }
      else if (act === 'fclosed') { fOld = !fOld; runFind(query); }
      else if (act === 'bell') openBell();
      else if (act === 'answers') openAnswers();
      else if (act === 'used') openUsed();
      else if (act === 'smore') openSessionsMore();
      else if (act === 'pcwake') wakePc(b);
      else if (act === 'mvstop') stopMoving(b);
    });
    groupsEl.addEventListener('click', (e) => {
      const f = e.target.closest('[data-act="fold"]');
      if (f) { const k = `${f.dataset.g}Open`; lsSet(k, lsGet(k) === '1' ? '' : '1'); render(); return; }
      const a = e.target.closest('a.srow');
      if (a) { e.preventDefault(); go(a.getAttribute('href'), 'push'); }
    });
    holdRename(groupsEl, 'a.srow', (a) => (data.sessions || []).find((x) => x.id === a.dataset.id), (s, title) => { const now = (data.sessions || []).find((x) => x.id === s.id); if (now) now.title = title; render(); });
    fres.addEventListener('click', (e) => {
      const b = e.target.closest('.hrow'); const h = b && fHits[Number(b.dataset.hit)]; if (!h) return;
      if (h.closed && !h.id) { // (opened again first, as Resume does)
        if (opening) return; opening = true; b.style.opacity = '.55'; const q = fQ;
        api('POST', '/find/open', { ...h.closed, title: h.title }, { timeout: 70000 }).then((r) => { for (const x of fHits) if (x.closed && x.closed.sid === h.closed.sid) x.id = r.sessionId; h.id = r.sessionId; if (!el.isConnected) return; findGo = { ...h, q }; go(`#/s/${encodeURIComponent(h.id)}`, 'push'); },
          (err) => toast(err.offline ? 'Can\'t reach your computers' : `Couldn't open it: ${err.message}`, 'err')).finally(() => { opening = false; b.style.opacity = ''; });
        return;
      }
      findGo = { ...h, q: fQ }; go(`#/s/${encodeURIComponent(h.id)}`, 'push');
    });
    cvline.addEventListener('click', (e) => { const a = e.target.closest('a.cvbar'); if (a) { e.preventDefault(); go(a.getAttribute('href'), 'push'); } });

    // pull down past the top to refresh now
    let pullStart = null;
    scroll.addEventListener('touchstart', (e) => { pullStart = scroll.scrollTop <= 0 ? e.touches[0].clientY : null; }, { passive: true });
    scroll.addEventListener('touchend', (e) => {
      if (pullStart == null) return;
      const dy = (e.changedTouches[0] ? e.changedTouches[0].clientY : 0) - pullStart;
      pullStart = null;
      if (dy > 90 && sessionsLoop) { sessionsLoop.kick(); toast('Refreshing…'); }
    }, { passive: true });

    const tick = setInterval(() => { if (!document.hidden) render(); }, 15000); // ages ("waiting 4m") move on between polls
    return {
      el,
      onFind() { sq.focus(); sq.select(); },
      mounted() { unwatch = watchBars(el); paintSq(); subs.add(render); render(); if (sessionsLoop) sessionsLoop.kick(); if (machinesLoop) machinesLoop.kick(); if (cvLoop) cvLoop.kick(); },
      onHello() { lastHtml = ''; clearMaps(); paintSq(); render(); if (query && has('find')) runFind(query); },
      destroy() { subs.delete(render); clearInterval(tick); unwatch(); },
    };
  }

  // ======================================================================================
  // One session: Chat | Screen + composer
  // ======================================================================================
  const KEYS = [
    ['1', '1', 'num'], ['2', '2', 'num'], ['3', '3', 'num'], ['4', '4', 'num'],
    ['↑', 'up'], ['↓', 'down'], ['Enter', 'enter', 'wide'], ['Stop', 'esc', 'wide'],
  ]; // (no ^C: pressed twice it quits Claude)

  // Claude's (or Codex's) on-screen question → { question, context, options: [{ n, label, desc }] }, or null.
  // Reads the last numbered list on the screen: "❯ 1. Yes", "  2. Yes, and don't ask again…", "  3. No… (esc)".
  function parseQuestion(text) {
    const lines = String(text || '').split('\n').map((l) => l.replace(/[│╭╮╰╯┌┐└┘]/g, ' ').replace(/\s+$/, ''));
    const OPT = /^(\s*)([❯>›→↑↓]?)\s*(\d)\.\s+(\S.*)$/; // (↑ ↓: more options that way, in a small window)
    let tabs = false; // (several questions at once: a row with their names on top, "Ask  Colour ✔  Fruit  Submit")
    for (let i = Math.max(0, lines.length - 60); i < lines.length; i++) if (/^\s*Ask(\s+·\s|\s{2,})\S/.test(lines[i])) { if (/\s{2}Submit$/.test(lines[i])) tabs = true; lines[i] = ''; }
    let last = -1;
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 60); i--) if (OPT.test(lines[i])) { last = i; break; }
    if (last < 0) return null;
    let first = -1;
    for (let i = last; i >= Math.max(0, last - 40); i--) { const m = OPT.exec(lines[i]); if (m && m[3] === '1') { first = i; break; } }
    if (first < 0) return null;
    const options = []; let cur = null;
    const isFooter = (t) => /Enter to (select|confirm|submit)|Esc to (cancel|go back)|↑\/↓|Tab to|^\+\d+ more option/i.test(t);
    for (let i = first; i < lines.length; i++) {
      const t = lines[i].trim();
      const m = OPT.exec(lines[i]);
      if (m && Number(m[3]) === options.length + 1) { cur = { n: m[3], label: m[4].replace(/\s*\((esc|y|n)\)\s*$/i, '').trim(), desc: '' }; options.push(cur); continue; }
      if (i > last && (!t || isFooter(t))) break;
      if (!t || /^[─━—-]{3,}$/.test(t) || isFooter(t)) continue;
      if (/^(❯\s*)?(Next|Submit)$/.test(t) && options.some((o) => /^\[.\]/.test(o.label))) continue; // (the row under a tick-many list)
      if (cur) cur.desc += (cur.desc ? ' ' : '') + t;
    }
    if (options.length < 2) return null;
    // ticks: "[✔] Apple" (tick many) or "Blue ✔" (the answer it has, when you come back to it)
    const multi = options.some((o) => /^\[.\]/.test(o.label));
    for (const o of options) {
      const m = /^\[(.)\]\s*(.*)$/.exec(o.label);
      if (m) { o.on = m[1] !== ' '; o.label = m[2]; } else if (/\s✔$/.test(o.label)) { o.on = true; o.label = o.label.replace(/\s+✔$/, ''); }
    }
    const review = options.length === 2 && /^Submit answers$/.test(options[0].label) && /^Cancel$/.test(options[1].label);
    // the question (and what it's about) = the text blocks just above the options
    const blocks = []; let blk = [];
    for (let i = first - 1; i >= Math.max(0, first - 24) && blocks.length < 3; i--) {
      const t = lines[i].trim();
      if (/^[─━—-]{3,}$/.test(t) || /^[●⏺✻>]/.test(t)) { if (blk.length) blocks.push(blk); blk = []; break; }
      if (!t) { if (blk.length) { blocks.push(blk); blk = []; } continue; }
      blk.unshift(t);
    }
    if (blk.length && blocks.length < 3) blocks.push(blk);
    if (!blocks.length) return null;
    if (review) return { question: 'Send these answers?', context: blocks.reverse().map((b) => b.filter((t) => !/^(.*✔\s+)?Submit$/.test(t)).join('\n')).filter(Boolean).join('\n'), options, tabs: true, review };
    // the question = the last line ending in "?" (else the nearest block); everything else = what it is about
    const all = blocks.reverse().map((b) => b.map((t) => t.replace(/^[›☐❯]\s*/, '')));
    let qi = -1; let qj = -1;
    all.forEach((b, i) => b.forEach((t, j) => { if (/\?\s*$/.test(t)) { qi = i; qj = j; } }));
    let question;
    if (qi >= 0) { question = all[qi][qj]; all[qi].splice(qj, 1); } else question = all.pop().join(' ');
    const context = all.filter((b) => b.length).map((b) => b.join('\n')).join('\n\n');
    return { question, context, options, tabs, multi };
  }
  // Where Claude's ❯ is in its question: an option's number, 'end' (the Next / Submit row), or null.
  function askCursor(text) {
    const l = String(text || '').split('\n');
    for (let i = l.length - 1; i >= Math.max(0, l.length - 40); i--) {
      const m = /^[\s│]*❯\s*(?:(\d)\.|(Next|Submit)\s*│?\s*$)/.exec(l[i]);
      if (m) return m[1] ? Number(m[1]) : 'end';
    }
    return null;
  }
  // The options it shows, by number: { label, on } (a small window shows only some, "↑ 3. [ ] Plum")
  function askRows(text) {
    const rows = {}; const l = String(text || '').split('\n');
    for (let i = Math.max(0, l.findLastIndex((x) => /[─━]{8,}/.test(x))); i < l.length; i++) {
      const m = /^[\s│]*[❯↑↓]?\s*(\d)\.\s+(?:\[(.)\]\s*)?(\S.*?)\s*│?\s*$/.exec(l[i]);
      if (m) rows[m[1]] = { label: m[3].replace(/\s+✔$/, ''), on: m[2] ? m[2] !== ' ' : /\s✔$/.test(m[3]) };
    }
    return rows;
  }
  const askTyping = (text) => /ctrl\+gtoedit/i.test(String(text || '').replace(/\s+/g, '')); // (❯ is in its "Type something else" row: keys are letters there)
  const pendingBySession = new Map(); // id -> [{ text, sentAt, status, baseCount }]

  // Messages on their way, kept on the phone until a computer says it has them (owner 8 Dec 2026: "if i click send and
  // leave the chat box immediately, the prompt does not get sent out"). iOS freezes an app that leaves the screen and cuts
  // its requests, or closes it. Back on screen (or at the next start) each goes again with its own id (mid): the computer
  // types it once only (lib/phone.js sentMids). Past 10 min it is never sent late: it goes back into its box.
  const OUTBOX_MS = 10 * 60e3;
  const outbox = {
    all() { try { const l = JSON.parse(lsGet('outbox') || '[]'); return Array.isArray(l) ? l : []; } catch (e) { return []; } },
    put(l) { lsSet('outbox', l.length ? JSON.stringify(l) : ''); },
    add(m) { this.put(this.all().filter((x) => x.mid !== m.mid).concat(m)); },
    drop(mid) { this.put(this.all().filter((x) => x.mid !== mid)); },
  };
  const outSending = new Set(); // (mids with a request out from this page)
  let awayAt = 0; // (the last time the app left the screen)
  document.addEventListener('visibilitychange', () => { if (document.hidden) awayAt = Date.now(); else setTimeout(flushOutbox, 300); });
  window.addEventListener('pagehide', () => { awayAt = Date.now(); });
  window.addEventListener('pageshow', () => setTimeout(flushOutbox, 300));
  const newMid = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`);
  const promptOpts = (body) => (JSON.stringify(body).length < 60000 ? { keepalive: true } : {}); // (keepalive: 64 KB at most)
  const backInBox = (m) => { const k = `draft.${m.id}`; const cur = lsGet(k) || ''; if (!cur.includes(m.text)) lsSet(k, cur.trim() ? `${m.text}\n${cur}` : m.text); };
  const pendingOf = (mid) => { for (const l of pendingBySession.values()) { const p = l.find((x) => x.mid === mid); if (p) return p; } return null; };
  let flushing = false;
  async function flushOutbox() {
    if (flushing || document.hidden || !store.token) return;
    flushing = true;
    try {
      for (const m of outbox.all()) {
        if (outSending.has(m.mid)) continue;
        const p = pendingOf(m.mid);
        if (Date.now() - m.at > OUTBOX_MS) {
          outbox.drop(m.mid); backInBox(m);
          if (p) p.status = 'error';
          toast('Not sent · back in its box', 'err');
          continue;
        }
        outSending.add(m.mid);
        try {
          const body = { text: m.text, mid: m.mid, ...(m.media || {}) };
          const r = await api('POST', `/sessions/${encodeURIComponent(m.id)}/prompt`, body, promptOpts(body));
          outbox.drop(m.mid);
          if (p) { p.status = r && r.queued ? 'queued' : 'sent'; p.sentAt = Date.now(); }
          setTimeout(kickAll, 700);
        } catch (e) {
          if (e.offline) break; // (still can't reach them: tried again next time the app shows)
          outbox.drop(m.mid); backInBox(m); // (a real refusal: the words back in the box)
          if (p) p.status = 'error';
          toast(`Not sent: ${e.message}`, 'err');
        } finally { outSending.delete(m.mid); }
      }
    } finally { flushing = false; }
  }

  function hashStr(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  function renderParts(parts) {
    let out = '';
    let run = [];
    const flush = () => {
      if (!run.length) return;
      const chips = run.map((t) => `<div class="chip">${toolIcon(t.name)}<span class="n">${esc(t.name || 'Tool')}</span>${t.summary ? `<span class="s"${t.path ? ` data-path="${esc(t.path)}"` : ''}>${/^https?:\/\//i.test(t.url || '') ? `<a href="${esc(t.url)}" target="_blank" rel="noopener noreferrer">${esc(t.summary)}</a>` : esc(t.summary)}</span>` : ''}</div>`).join('');
      if (run.length <= 3) out += `<div class="tools">${chips}</div>`;
      else {
        const tally = {};
        for (const t of run) tally[t.name || 'Tool'] = (tally[t.name || 'Tool'] || 0) + 1;
        const what = Object.entries(tally).sort((a, b) => b[1] - a[1]).map(([n, k]) => (k > 1 ? `${n} ×${k}` : n)).join(', ');
        out += `<details class="toolrun"><summary>${I.t_gear}<b>${run.length} steps</b><span class="what">${esc(what)}</span>${I.chev}</summary><div class="tools">${chips}</div></details>`;
      }
      run = [];
    };
    for (const p of parts || []) {
      if (!p) continue;
      if (p.type === 'tool') { run.push(p); continue; }
      if (p.type === 'files' && run.length && run[run.length - 1].name === 'SendUserFile') run.pop(); // (its card says it)
      flush();
      if (p.type === 'files') { for (const f of p.files || []) out += `<div class="sentf" data-path="${esc(f)}">${esc(String(f).split(/[\\/]/).pop())}</div>`; continue; }
      if (p.type === 'text' && p.text && p.text.trim()) {
        // code blocks scroll sideways, so their Copy button sits on a still wrapper above the scrolling part
        // (a phone fenced to one folder: a picture of that folder in the reply, ![x](images/x.png), is shown)
        const pics = []; let txt = p.text;
        if (lock() && lock().oneFolder) txt = txt.replace(/!\[[^\]\n]*\]\(((?:images|notes|dashboards)\/[^()\s]+\.(?:png|jpe?g|webp|gif))\)/gi, (m, f) => { pics.push(f); return `FMPIC${pics.length - 1}Z`; });
        const html = window.md.render(txt)
          .replace(/<pre class="code"([^>]*)><button type="button" class="copy" title="Copy">Copy<\/button>/g, '<div class="codewrap"><button type="button" class="copy">Copy</button><pre class="code"$1>')
          .replace(/<\/code><\/pre>/g, '</code></pre></div>')
          .replace(/FMPIC(\d+)Z/g, (m, i) => (pics[i] ? `<img class="fpic" data-file="${esc(pics[i])}" alt="">` : m));
        out += `<div class="md">${html}</div>`;
      }
    }
    flush();
    return out;
  }

  // ---------- a session's full name and a file's path in a chat open with one tap, as on the computer (owner 27 Dec 2026) ----------
  // Names: the window's own rules (public/app.js namesIn): one and two words only as written, one word only in quotes.
  const NAME_PLAIN = /^(claude code|claude|codex|grok|gemini|shell|terminal|new chat)( \d+)?( · .*)?$/i;
  const nameKey = (x) => String(x || '').trim().replace(/\s+/g, ' ').toLowerCase();
  let nameMemo = { sig: '', re: null, exact: new Set() };
  function nameSig() {
    const all = (data.sessions || []).filter((s) => !s.ended && s.color !== 'off').map((s) => String(s.title || '').trim()); const sig = all.join('\n'); if (sig === nameMemo.sig) return sig;
    const names = [...new Set(all)].filter((x) => x.length > 2 && !NAME_PLAIN.test(x)).sort((a, b) => b.length - a.length);
    const src = names.map((x) => x.split(/\s+/).map((y) => y.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&')).join('\\s+')).join('|');
    nameMemo = { sig, exact: new Set(names), re: src ? new RegExp(`(^|[^\\p{L}\\p{N}_\\\\/])(${src})(?![\\p{L}\\p{N}_\\\\/])`, 'giu') : null };
    return sig;
  }
  const nameTo = (name, from) => (data.sessions || []).filter((s) => s.id !== from && !s.ended && s.color !== 'off' && nameKey(s.title) === nameKey(name))
    .sort((a, b) => /^🤖/.test(a.folder || '') - /^🤖/.test(b.folder || '') || (b.since || 0) - (a.since || 0))[0] || null;
  function namesIn(text, from) {
    nameSig(); const out = []; if (!nameMemo.re) return out;
    for (const m of text.matchAll(nameMemo.re)) {
      const a = m.index + m[1].length; const z = a + m[2].length; const name = m[2].replace(/\s+/g, ' '); const words = name.split(' ').length;
      if (words < 3 && !nameMemo.exact.has(name)) continue;
      if (words < 2 && !(/["'“‘`]/.test(text[a - 1] || '') && /["'”’`]/.test(text[z] || ''))) continue;
      if (nameTo(name, from)) out.push([a, z, name]);
    }
    return out;
  }
  const textNodes = (root) => { const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement.closest('a, button, .chip .n, .chip [data-path], .tsep, .sentf, details:not([open]) .chip') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) }); const l = []; while (w.nextNode()) l.push(w.currentNode); return l; };
  // [start, end, make()] pieces of one text node become links, last first
  function wrapIn(node, spots) {
    for (const [a, z, make] of spots.sort((x, y) => y[0] - x[0])) { const mid = node.splitText(a); mid.splitText(z - a); const el = make(); mid.replaceWith(el); el.append(mid); }
  }
  const linkEl = (set) => { const a = document.createElement('a'); a.className = 'tapto'; a.setAttribute('role', 'link'); Object.assign(a.dataset, set); return a; };
  function linkNames(it, from) {
    if (!data.sessions) return; const sig = nameSig(); if (it._names === sig) return; it._names = sig;
    for (const n of textNodes(it)) {
      const code = n.parentElement.closest('code'); const pre = code ? '`' : ''; // (a name in `code` marks counts as quoted)
      const hits = namesIn(pre + n.data + pre, from); if (hits.length) wrapIn(n, hits.map(([a, z, name]) => [a - pre.length, z - pre.length, () => linkEl({ sess: name })]));
    }
  }
  // Web addresses everywhere, also typed without https:// (public/app.js BARE_URL_RE; a bare name only with the common endings or a path)
  const URL_RE = /https?:\/\/[^\s<>"'`]+|(^|[^\w@.\/:\\-])((?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|dev|app|co|my|sg|me|tv|gg|xyz|info|biz|shop|store|link)(?:\.[a-z]{2})?)(?![\w-]|\.\w)(\/[^\s<>"'`)\]]*)?/gi;
  function linkUrls(it) {
    for (const n of textNodes(it)) {
      const spots = [];
      for (const m of n.data.matchAll(URL_RE)) {
        const pre = m[2] ? m[1].length : 0; let u = m[0].slice(pre).replace(/[.,;:!?'"*]+$/, ''); while (/[)\]}]$/.test(u) && !/[([{]/.test(u)) u = u.slice(0, -1).replace(/[.,;:!?]+$/, '');
        if (m[2] && !m[3] && !/^www\.|\.(com|net|org)(\.[a-z]{2})?$/i.test(m[2])) continue;
        const href = m[2] ? `https://${u}` : u; const a = m.index + pre;
        spots.push([a, a + u.length, () => { const l = document.createElement('a'); l.href = href; l.target = '_blank'; l.rel = 'noopener noreferrer'; return l; }]);
      }
      if (spots.length) wrapIn(n, spots);
    }
  }
  // Asked once per line (the terminal is drawn again every second). A file that isn't there yet is asked for again after a minute.
  const lineLinks = new Map();
  async function askLinks(id, lines) {
    const now = Date.now(); const key = (l) => `${id}\n${l}`; const want = [...new Set(lines)].filter((l) => { const c = lineLinks.get(key(l)); return !c || now - c.at > (c.links.length ? 6 * 3600e3 : 60e3); });
    for (let i = 0; i < want.length; i += 40) {
      const part = want.slice(i, i + 40); const r = await api('POST', `/sessions/${encodeURIComponent(id)}/links`, { texts: part }, { timeout: 60000 });
      part.forEach((l, k) => { lineLinks.delete(key(l)); lineLinks.set(key(l), { at: Date.now(), links: r.links[k] || [] }); });
    }
    const out = lines.map((l) => (lineLinks.get(key(l)) || { links: [] }).links); while (lineLinks.size > 3000) lineLinks.delete(lineLinks.keys().next().value); return out;
  }
  const FILE_URL = /file:\/\/\/?[^\s<>"'`)\]]+/gi;
  const PATHISH = /[/\\~]|\.\w/;
  async function linkFiles(it, id) {
    if (it._files || !has('openfile')) return; it._files = true; const rows = [];
    for (const n of textNodes(it)) { let at = 0; for (const line of n.data.split('\n')) { if (line.length < 2000) {
      for (const m of line.matchAll(FILE_URL)) { let f = m[0].slice(7); try { f = decodeURIComponent(f); } catch (e) { /* (as written) */ } rows.push({ n, at: at + m.index, len: m[0].length, line: f.replace(/^\/(?=[A-Za-z]:)/, '') }); }
      const rest = line.replace(FILE_URL, (x) => ' '.repeat(x.length)); if (PATHISH.test(rest.replace(/\b[a-z][\w+.-]*:\/\/\S+/gi, ' '))) rows.push({ n, at, line: rest }); } at += line.length + 1; } }
    if (has('opens')) for (const c of it.querySelectorAll('.chip .s[data-path]')) if (!c.firstElementChild && !c.closest('details:not([open])')) rows.push({ c, line: c.dataset.path });
    for (const f of it.querySelectorAll('.sentf')) if (!f.firstElementChild) rows.push({ f, line: f.dataset.path });
    if (!rows.length) return;
    try {
      const by = new Map();
      const got = await askLinks(id, rows.map((x) => x.line));
      {
        rows.forEach((x, k) => { for (const l of got[k]) {
          if (x.c) { if (!x.c.firstElementChild) { const a = linkEl({ file: l.f, name: l.name, path: x.line }); a.textContent = x.c.textContent; x.c.replaceChildren(a); } continue; }
          if (x.f) { if (!x.f.firstElementChild) { const a = linkEl({ file: l.f, name: l.name, path: x.line, ...(l.dir ? { dir: 1 } : {}) }); a.textContent = x.f.textContent || l.name; x.f.replaceChildren(a); } continue; }
          if (!by.has(x.n)) by.set(x.n, []); const s = by.get(x.n); const a = x.len ? x.at : x.at + l.s; const z = x.len ? x.at + x.len : x.at + l.e; if (!s.some((y) => a < y[1] && y[0] < z)) s.push([a, z, () => linkEl({ file: l.f, name: l.name, ...(x.len ? { path: x.line } : {}), ...(l.dir ? { dir: 1 } : {}) })]); if (x.len) break; } });
      }
      // (a session's name linked meanwhile cut the text: looked at again at the next draw)
      for (const [n, spots] of by) { if (n.isConnected && spots.every((s) => s[1] <= n.data.length)) wrapIn(n, spots); else it._files = false; }
    } catch (e) { it._files = false; }
  }
  const kb = (n) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
  // Two fingers make a picture bigger, one moves it, two taps = 3x there and back (the window's mediaZoom)
  function picZoom(box, img) {
    let z = 1; let x = 0; let y = 0; const pts = new Map(); let last = null; let tapAt = 0; let tapX = 0; let tapY = 0; let moved = 0;
    const put = () => {
      const W = box.clientWidth; const H = box.clientHeight; const l = img.offsetLeft - box.offsetLeft; const t = img.offsetTop - box.offsetTop; const w = img.offsetWidth; const h = img.offsetHeight;
      const fit = (p, L, len, room) => (len * z <= room ? (room - len * z) / 2 - L : Math.min(-L, Math.max(room - len * z - L, p)));
      if (z <= 1.01) { z = 1; x = 0; y = 0; } else { x = fit(x, l, w, W); y = fit(y, t, h, H); }
      img.style.transform = z === 1 ? '' : `translate(${x}px, ${y}px) scale(${z})`;
    };
    const at = (nz, cx, cy) => { const r = img.getBoundingClientRect(); const px = cx - r.left; const py = cy - r.top; nz = Math.min(10, Math.max(1, nz)); x -= px * (nz / z - 1); y -= py * (nz / z - 1); z = nz; put(); };
    const mid = () => { const l = [...pts.values()]; return l.length > 1 ? { x: (l[0].x + l[1].x) / 2, y: (l[0].y + l[1].y) / 2, d: Math.hypot(l[0].x - l[1].x, l[0].y - l[1].y) || 1 } : { ...l[0], d: 0 }; };
    img.style.transformOrigin = '0 0'; box.style.touchAction = 'none'; box.style.overflow = 'hidden';
    box.addEventListener('pointerdown', (e) => { pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (pts.size === 1) moved = 0; last = mid(); try { box.setPointerCapture(e.pointerId); } catch (err) { /* (gone already) */ } });
    box.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return; pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); const m = mid(); moved += Math.hypot(m.x - last.x, m.y - last.y) + (pts.size > 1 ? 20 : 0);
      if (z > 1) { x += m.x - last.x; y += m.y - last.y; } if (m.d && last.d) at(z * m.d / last.d, m.x, m.y); else put(); last = m;
    });
    const up = (e) => {
      if (!pts.delete(e.pointerId)) return; if (pts.size) { last = mid(); return; } if (e.type !== 'pointerup' || moved > 12) return;
      if (e.timeStamp - tapAt < 320 && Math.hypot(e.clientX - tapX, e.clientY - tapY) < 40) { tapAt = 0; at(z > 1 ? 1 : 3, e.clientX, e.clientY); } else { tapAt = e.timeStamp; tapX = e.clientX; tapY = e.clientY; }
    };
    box.addEventListener('pointerup', up); box.addEventListener('pointercancel', up);
  }
  // back: opened from a folder's list, whose arrow goes back to it
  async function openFile(a, id, back) {
    if (a.dataset.pic) { // (a picture he sent: its file is taken out of the chat first)
      if (a._busy) return; a._busy = true;
      try { const r = await api('GET', `/sessions/${encodeURIComponent(id)}/sentpic?n=${a.dataset.pic}&b=${encodeURIComponent(a.dataset.b || '')}&a=${encodeURIComponent(a.dataset.a || '')}`, undefined, { timeout: 40000 }); openFile(linkEl({ file: r.f, name: r.name, path: r.path }), id); } catch (e) { toast(e.offline ? 'Can\'t reach your computers' : e.message); }
      a._busy = false; return;
    }
    const name = a.dataset.name || a.textContent; const base = `/sessions/${encodeURIComponent(id)}`; let url = null; let shut = false; let file = null; let vid = null; let from = null; let near = null;
    const sh = sheet({ title: name, cls: 'full fileview', html: '<div class="empty">Opening…</div>', headRight: `<button type="button" class="btn-sm" data-act="fshare" hidden>Share</button><button type="button" class="ibtn" data-act="fclose" aria-label="Close">${I.close}</button>`,
      onClose: () => { shut = true; if (vid) { vid.pause(); vid.removeAttribute('src'); vid.load(); } if (url) setTimeout(() => URL.revokeObjectURL(url), 1000); },
      onClick: (e) => { const go2 = e.target.closest('.sbody a.tapto'); if (go2) { e.preventDefault(); if (go2.dataset.file) openFile(go2, id, () => openFile(a, id, back)); } else if (e.target.closest('[data-act="sback"]')) { if (back) back(); } else if (e.target.closest('[data-act="fclose"]')) sh.close(); else { const s = e.target.closest('[data-act="fshare"]'); if (s) { if (file) navigator.share({ files: [file] }).catch(() => {}); else if (vid || far) getFile(s); } } } });
    let far = false; if (back) sh.set(name, null, '', true);
    const canShare = (v) => { if (!navigator.canShare || (v.size && v.size > 150e6)) return false; far = true; const s = $('[data-act="fshare"]', sh.el); s.hidden = false; if (v.size) s.title = kb(v.size); return true; }; // (fetched whole only when he taps it)
    const toFile = (b) => { try { file = new File([b], name, { type: b.type || 'application/octet-stream' }); if (!(navigator.canShare && navigator.canShare({ files: [file] }))) file = null; } catch (e) { file = null; } return file; };
    const q = () => `?f=${encodeURIComponent(near ? near.f : a.dataset.file)}`; const way = () => (near ? { base: near.base } : {});
    // (a video is only fetched whole when he wants to share it: then one more tap, iOS opens Share only from a tap)
    async function getFile(s) {
      s.disabled = true; s.textContent = 'Getting it…';
      try { const b = await api('GET', `${base}/filebytes${q()}`, undefined, { blob: true, timeout: 600000, ...way() }); if (shut) return; if (!toFile(b)) throw new Error('This phone can\'t share it'); await navigator.share({ files: [file] }).catch(() => {}); s.textContent = 'Share'; } catch (e) { if (shut) return; s.textContent = 'Share'; toast(e.offline ? 'Can\'t reach your computers' : e.message); }
      s.disabled = false;
    }
    try {
      let v;
      // A file on Windows comes straight from Windows, not by way of the Mac: on a slow line between the two a 5 MB page never came
      // (owner 2 Jan 2027, in the Tesla: "I tried opening the tests.html ... it doesn't work"). Windows not reached = the old way.
      const direct = async () => {
        const pc = !store.devBase && routeNow() === 'mac' && baseOf('pc'); const path = a.dataset.path || a.textContent; near = null;
        if (!pc || !(/^pc~/.test(id) || /^[A-Za-z]:[\\/]/.test(path)) || !(await ping(pc, 3000))) return false;
        try {
          const r = await api('POST', `${base}/links`, { texts: [path] }, { base: pc, timeout: 8000 }); const l = (r.links[0] || [])[0]; if (!l || l.name !== name) return false;
          v = await api('GET', `${base}/openfile?f=${encodeURIComponent(l.f)}`, undefined, { base: pc, timeout: 15000 }); near = { base: pc, f: l.f }; from = pc; return true;
        } catch (e) { return false; }
      };
      const ask = async () => { v = await api('GET', `${base}/openfile${q()}`, undefined, { timeout: 60000, used: (b) => { from = b; } }); };
      const look = async () => { if (await direct()) return; try { await ask(); } catch (e) {
        if (e.status !== 410) throw e; // (the other computer answers now, or it was long ago: asked for anew)
        const r = await api('POST', `${base}/links`, { texts: [a.dataset.path || a.textContent] }); const l = (r.links[0] || [])[0]; if (!l) throw new Error('That file isn\'t there any more');
        a.dataset.file = l.f; await ask();
      } };
      await look();
      if (!shut && v.media) {
        const el = document.createElement(v.kind); vid = el; el.controls = true; el.playsInline = true; el.setAttribute('playsinline', ''); el.preload = 'metadata'; el.className = `fv-${v.kind}`;
        let at = 0; let tries = 0; const src = () => { el.src = `${from}/phone/api${v.media}`; }; const play = () => { const x = el.play(); if (x) x.catch(() => {}); }; // (not allowed to start by itself: its play button is there)
        el.addEventListener('timeupdate', () => { if (el.currentTime > 0) { at = el.currentTime; if (at > 0.5) tries = 0; } });
        // (the way in changed or a computer restarted meanwhile: a new address, on from the same second)
        el.addEventListener('error', async () => {
          if (shut || !el.getAttribute('src')) return; const back = at; const e = el.error;
          try { if (tries++ >= 2) throw new Error(e && e.code >= 3 ? 'This phone can\'t play this kind of video' : 'The video stopped loading. Close it and tap it again.'); await new Promise((r) => setTimeout(r, 1000 * tries)); await look(); if (shut) return; src(); if (back) el.addEventListener('loadedmetadata', () => { el.currentTime = back; }, { once: true }); play(); }
          catch (x) { if (!shut) sh.body.innerHTML = `<div class="empty">${esc(x.offline ? 'Can\'t reach your computers' : x.message)}</div>`; }
        });
        src(); sh.body.replaceChildren(el); play();
        if (v.kind === 'video' && el.webkitEnterFullscreen) { // (iPhone: the player's own corner button is tiny and at the very edge)
          const s = document.createElement('button'); s.type = 'button'; s.className = 'btn-sm'; s.textContent = 'Full screen'; s.addEventListener('click', () => { try { el.webkitEnterFullscreen(); } catch (e) { toast('Wait until it plays'); } }); $('[data-act="fshare"]', sh.el).before(s);
        }
        if (navigator.canShare && (!v.size || v.size < 150e6)) { const s = $('[data-act="fshare"]', sh.el); s.hidden = false; if (v.size) s.title = kb(v.size); }
        return;
      }
      if (shut) return;
      if (v.kind === 'folder') {
        const l = document.createElement('div'); l.className = 'fv-folder';
        for (const i of v.items) { const r = linkEl({ file: i.f, name: i.name, path: i.path, ...(i.dir ? { dir: 1 } : {}) }); r.innerHTML = `<span>${esc(i.name)}</span><small>${i.dir ? '›' : kb(i.size)}</small>`; l.append(r); }
        if (v.more || !v.items.length) { const d = document.createElement('div'); d.className = 'empty'; d.textContent = v.more ? `and ${v.more} more` : 'This folder is empty'; l.append(d); }
        sh.body.replaceChildren(l); return;
      }
      if (v.kind === 'none') { sh.body.innerHTML = `<div class="empty"><b>${v.size ? esc(kb(v.size)) : 'Can\'t be shown here'}</b>${canShare(v) ? 'Tap Share to save it or open it in another app' : 'This kind of file can\'t be shown here'}</div>`; return; }
      if (v.page) { const f = document.createElement('iframe'); f.title = name; f.className = 'fv-html'; f.setAttribute('sandbox', 'allow-scripts allow-popups allow-forms'); f.src = `${from}/phone/api${v.page}`; const w = document.createElement('div'); w.className = 'fv-wait'; w.textContent = `Opening…${v.size ? ` ${kb(v.size)}` : ''}`; f.addEventListener('load', () => w.remove(), { once: true }); sh.body.replaceChildren(f, w); canShare(v); return; }
      if (v.doc) { // (a PDF: every page, zoom and search; it arrives in parts)
        const f = document.createElement('iframe'); f.title = name; f.className = 'fv-pdf'; canShare(v);
        f.addEventListener('load', async () => { try { const P = f.contentWindow.PDFViewerApplication; await P.initializedPromise; if (!shut) await P.open({ url: `${from}/phone/api${v.doc}`, rangeChunkSize: 524288 }); f.dataset.ok = '1'; } catch (e) { if (!shut) sh.body.innerHTML = '<div class="empty">That PDF didn\'t open. Close it and tap it again.</div>'; } }, { once: true });
        f.src = './pdfjs/web/viewer.html?file='; sh.body.replaceChildren(f); return;
      }
      const cut = v.kind === 'text' && v.size > 500000;
      const b = await api('GET', `${base}/filebytes${q()}${v.kind === 'text' ? '&part=1' : ''}`, undefined, { blob: true, timeout: 180000, ...way() }); if (shut) return;
      url = URL.createObjectURL(b); let el;
      if (v.kind === 'img') { el = document.createElement('img'); el.src = url; el.alt = name; el.draggable = false; el.addEventListener('error', () => { if (!shut) sh.body.innerHTML = '<div class="empty">This picture can\'t be shown here. Tap Share to open it in another app.</div>'; }); picZoom(sh.body, el); }
      else if (v.kind === 'video' || v.kind === 'audio') { el = document.createElement(v.kind); el.controls = true; el.playsInline = true; el.src = url; }
      else if (v.kind === 'text') {
        const t = await b.text(); const md = /\.(md|markdown)$/i.test(name) && !cut; el = document.createElement(md ? 'div' : 'pre');
        if (md) el.innerHTML = window.md.render(t); else el.textContent = cut || t.length > 500000 ? `${t.slice(0, 500000)}\n\n… (the beginning only: Share has all of it)` : t;
        if (t.length < 60000) { linkUrls(el); linkFiles(el, id); }
      }
      else { el = document.createElement('iframe'); el.title = name; if (v.kind === 'html') { el.setAttribute('sandbox', 'allow-scripts'); el.srcdoc = await b.text(); } else el.src = url; }
      sh.body.replaceChildren(el); el.className = el.tagName === 'DIV' ? 'md fv-md' : `fv-${v.kind}`; if (cut) { canShare(v); return; }
      try { file = new File([b], name, { type: b.type || 'application/octet-stream' }); if (navigator.canShare && navigator.canShare({ files: [file] })) { const s = $('[data-act="fshare"]', sh.el); s.hidden = false; s.title = kb(b.size); } } catch (e) { /* (no sharing in this browser) */ }
    } catch (e) { if (!shut) sh.body.innerHTML = `<div class="empty">${esc(e.offline ? 'Can\'t reach your computers' : e.message)}</div>`; }
  }

  // ---------- the speaker button (owner 27 Dec 2026: "Allow the one tap to read reply from tesla"; wide layout, and any window that is not a phone's) ----------
  // A computer makes the sound (lib/say.js: Windows' voice is the natural one, the Mac's own the spare) and it plays while it is
  // still being made. A line that breaks carries on at the same byte. The <audio> is dropped at the end: the car's music comes back.
  const sayer = (() => {
    const FEED = !!(window.MediaSource && MediaSource.isTypeSupported('audio/mpeg'));
    let cur = null; let good = null; let paint = () => {};
    const state = () => (cur ? (cur.first ? 'on' : 'wait') : '');
    async function call(base, path, body, ms, keepalive) {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
      try {
        const r = await fetch(`${base}/phone/api${path}`, { method: 'POST', mode: 'cors', credentials: 'omit', signal: ctl.signal, keepalive: !!keepalive, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${store.token}` }, body: JSON.stringify(body || {}) });
        const j = await r.json().catch(() => null); if (!j) throw new TypeError('no answer'); if (!r.ok) throw new Error(j.error || `Error ${r.status}`); return j; // (no JSON = Cloudflare's own error page: that computer is off)
      } finally { clearTimeout(t); }
    }
    const both = () => (store.devBase ? [store.devBase] : [baseOf('pc'), baseOf('mac')].filter(Boolean));
    const order = () => { const l = both(); return good && l[1] === good.base && Date.now() - good.at < 10 * 60e3 ? l.reverse() : l; }; // (Windows didn't answer a moment ago: the Mac first)
    // the voice takes a few seconds to start: asked for when a chat opens
    async function warm() { for (const base of both()) { try { await call(base, '/say/warm', {}, 5000); good = { base, at: Date.now() }; return; } catch (e) { /* the other one */ } } }
    const over = (c, why) => { if (c.id) call(c.base, `/say/${c.id}/done`, { why, first: c.first || 0, heard: Math.round(c.a.currentTime || 0) }, 8000, true).catch(() => {}); };
    function end(why) {
      const c = cur; if (!c) return; cur = null; clearInterval(c.tick); if (c.net) c.net.abort(); over(c, why);
      c.a.pause(); c.a.removeAttribute('src'); c.a.load(); if (c.url) URL.revokeObjectURL(c.url); paint();
    }
    function fail(c, e) {
      if (cur !== c) return; end('failed');
      toast(e && e.name === 'NotAllowedError' ? 'Tap again to listen' : /^(TypeError|AbortError)$/.test((e && e.name) || '') ? 'Can\'t reach your computers' : (e && e.message) || 'Reading stopped. Tap again.', 'err');
    }
    const put = (c, bytes) => new Promise((ok, bad) => { if (cur !== c) { ok(); return; } c.sb.addEventListener('updateend', ok, { once: true }); c.sb.addEventListener('error', () => bad(new Error('Reading stopped. Tap again.')), { once: true }); c.sb.appendBuffer(bytes); });
    async function from(c, base) { // one computer reads it
      const ask = async () => { const r = await call(base, '/say', { text: c.text }, 6000); c.base = base; c.id = r.id; if (cur !== c) over(c, 'stop'); };
      await ask(); if (cur !== c) return;
      if (!FEED) { c.a.src = `${base}/phone/api/media/say/${c.id}`; await c.a.play(); return; } // (starts once all of it is here)
      if (!c.sb) { await c.open; if (cur !== c) return; c.sb = c.ms.addSourceBuffer('audio/mpeg'); }
      for (let broke = 0, again = 0; cur === c;) {
        const had = c.got; let r = null; c.net = new AbortController(); c.last = Date.now();
        try {
          r = await fetch(`${base}/phone/api/media/say/${c.id}?at=${had}`, { mode: 'cors', credentials: 'omit', cache: 'no-store', signal: c.net.signal });
          if (r.ok) {
            const rd = r.body.getReader();
            for (;;) { const x = await rd.read(); if (x.done || cur !== c) break; c.last = Date.now(); broke = 0; c.got += x.value.length; await put(c, x.value); }
            if (cur !== c) return;
            if (c.got === had) { c.all = true; if (c.ms.readyState === 'open') c.ms.endOfStream(); return; } // (nothing more: that was all)
            continue;
          }
        } catch (e) { if (cur !== c) return; if (!c.got || ++broke > 5) throw e; await sleep(500 * broke); continue; }
        if (r.status === 404 && again++ < 3) { await ask(); continue; } // (it restarted, or gave up on us: made again, on from here)
        if (r.status === 503 || !c.got || ++broke > 5) throw new Error('Reading stopped. Tap again.');
        await sleep(500 * broke);
      }
    }
    async function run(c) {
      let last = null; const tried = [];
      for (const look of [false, true]) {
        if (look) { if (store.devBase || !store.topic) break; await rediscover().catch(() => {}); } // (their addresses may have moved)
        for (const base of order()) {
          if (tried.includes(base)) continue; tried.push(base);
          try { await from(c, base); if (cur === c) good = { base, at: Date.now() }; return; } catch (e) { if (cur !== c) return; if (c.got || (e && e.name === 'NotAllowedError')) throw e; last = e; }
        }
      }
      throw last || new Error('Can\'t reach your computers');
    }
    function read(text) { // (called in the tap itself: that is what lets it play)
      end('stop'); const a = new Audio(); const c = cur = { a, text, got: 0, first: 0, t0: performance.now(), last: Date.now() };
      a.addEventListener('playing', () => { if (cur === c && !c.first) { c.first = Math.max(1, Math.round(performance.now() - c.t0)); paint(); } });
      a.addEventListener('ended', () => { if (cur === c) end('end'); });
      a.addEventListener('pause', () => { if (cur === c && !a.ended && c.first) end('stop'); }); // (a call, the car's own pause button)
      a.addEventListener('error', () => { if (cur === c && a.getAttribute('src')) fail(c, new Error('Reading stopped. Tap again.')); });
      if (FEED) {
        c.ms = new MediaSource(); c.open = new Promise((ok) => { c.ms.addEventListener('sourceopen', ok, { once: true }); });
        a.src = c.url = URL.createObjectURL(c.ms); a.play().catch((e) => { if (e && e.name === 'NotAllowedError') fail(c, e); });
      }
      c.tick = setInterval(() => { if (!c.all && c.net && Date.now() - c.last > 12000) { c.last = Date.now(); c.net.abort(); } }, 1000); // (a line that hangs)
      run(c).catch((e) => fail(c, e)); paint();
    }
    return { state, warm, read, end, onPaint(f) { paint = f; }, offPaint(f) { if (paint === f) paint = () => {}; } };
  })();
  // What is read of a reply: its last words, after the last step; very short ones ("Done.") with the ones before them
  function sayOf(parts) {
    const runs = [[]];
    for (const p of parts || []) { if (!p) continue; const l = runs[runs.length - 1]; if (p.type !== 'text') { if (l.length) runs.push([]); } else if (p.text && p.text.trim()) l.push(p.text.trim()); }
    const l = runs.filter((x) => x.length).map((x) => x.join('\n\n')); const last = l.pop() || ''; const prev = l.pop() || '';
    return last.length < 80 && prev.length > 200 ? `${prev}\n\n${last}` : last;
  }

  const replyText = new Map(); // hash -> a reply's whole text, for its Copy button
  const replySay = new Map(); // the same hash -> what the speaker button reads of it
  // (his own message: the files and pictures he sent open again)
  function userHtml(m) {
    const fl = m.files || []; const pics = m.pics || []; if (!has('opens') || !(fl.length || pics.length)) return esc(m.text || '');
    const t = String(m.text || '').split('\n').filter((l) => !(fl.length && /^(📎 .*|\[\d+ videos?\])$/.test(l)) && l !== `[${pics.length} image${pics.length > 1 ? 's' : ''}]`).join('\n').trim();
    return esc(t) + (pics.length ? `<div class="sentp">${pics.map((x) => `<a class="tapto" role="link" data-pic="${Number(x.n)}" data-b="${esc(x.b || '')}" data-a="${esc(x.a || '')}">Image ${Number(x.n)}</a>`).join('')}</div>` : '')
      + fl.map((f) => { const n = String(f).split(/[\\/]/).pop(); return `<div class="sentf" data-path="${esc(f)}">${esc(/^photo-list-/.test(n) ? 'All the photos' : n)}</div>`; }).join('');
  }
  function messageItems(messages) {
    const items = [];
    let lastAt = 0;
    for (const m of messages) {
      if (m.at && (!lastAt || m.at - lastAt > 20 * 60 * 1000)) {
        const html = `<div class="tsep">${esc(clock(m.at))}</div>`;
        items.push({ key: `t${m.at}`, html });
      }
      if (m.at) lastAt = m.at;
      let html = '';
      if (m.role === 'user') html = `<div class="msg user">${userHtml(m)}</div>`;
      else if (m.role === 'assistant') {
        const inner = renderParts(m.parts);
        if (!inner) continue;
        // (owner 26 Oct 2026: one tap copies the whole reply, its text parts as written)
        const all = (m.parts || []).filter((p) => p && p.type === 'text' && p.text && p.text.trim()).map((p) => p.text.trim()).join('\n\n');
        let cp = '';
        if (all) { const k = hashStr(all); replyText.set(k, all); replySay.set(k, sayOf(m.parts)); cp = `<button type="button" class="msgcopy" data-copy="${k}">${I.copy2}<span>Copy</span></button>`; }
        html = `<div class="msg assistant">${inner}${cp}</div>`;
      } else html = `<div class="msg system">${esc(m.text || '')}</div>`;
      items.push({ key: `${m.role}${m.at || ''}:${hashStr(html)}`, html });
    }
    return items;
  }

  // Sessions opened, newest last (owner 19 Dec 2026: the left arrow goes back to the last session, orange or not). Kept over a restart.
  const visits = (() => { try { const l = JSON.parse(lsGet('visits') || '[]'); return Array.isArray(l) ? l : []; } catch (e) { return []; } })();
  const saveVisits = () => lsSet('visits', JSON.stringify(visits));
  function SessionView(id) {
    const openedAt = Date.now();
    if (visits[visits.length - 1] !== id) { visits.push(id); if (visits.length > 30) visits.shift(); saveVisits(); }
    const meta0 = (data.sessions || []).find((s) => s.id === id) || null;
    let meta = meta0;
    let tab = null; // 'chat' | 'screen'
    let chat = { size: null, messages: [], claude: meta ? !!(meta.claude || meta.chat) : true, limit: 60, loaded: false };
    let screen = { text: '', loaded: false, alive: true };
    let chatLoop = null; let screenLoop = null;
    let unwatch = () => {};
    let atBottom = true; let screenAtBottom = true;
    let askSince = 0;
    const draftKey = `draft.${id}`;

    const el = screenEl('sv', `
      <header class="topbar">
        <div class="edge"></div>
        <div class="navrow">
          <button class="back" data-act="back" aria-label="Back to sessions">${I.back}</button>
          <div class="ttl"><div class="t1"></div><div class="t2row"><span class="statepill"></span><div class="t2"></div></div></div>
          <button type="button" class="brpick" data-act="brpick" hidden aria-label="Main chat and its branches">${I.branch}<b></b></button>
          <button class="ibtn svfind" data-act="svfind" data-feat="find" aria-label="Find in this chat">${I.search}</button>
          <button class="ibtn svmore" data-act="svmore" data-feat="rename move account" aria-label="More for this session">${I.more}</button>
          <button class="ibtn closewin" data-act="close" aria-label="Close this window" title="Close window">${I.close}</button>
        </div>
        <div class="seg" role="tablist" hidden><span class="thumb"></span><button role="tab" data-tab="chat" class="on">Chat</button><button role="tab" data-tab="screen">Terminal</button></div>
        <div class="askbar" hidden></div>
        <div class="offline-slot">${offlineBanner()}</div>
        <div class="hline"></div>
      </header>
      <div class="scroll chatscroll can-stale"><div class="chat"></div></div>
      <div class="scroll screenscroll can-stale" hidden><div class="termhelp"><span>The session's terminal, live, as on your computer. You rarely need it: the Chat has everything, and questions show up there as buttons.</span><button class="btn-sm" data-act="wrap"></button></div><pre class="term"></pre><div class="termnote" hidden></div></div>
      <button class="newpill" hidden>${I.down}New messages</button>
      <button type="button" class="prevw" data-act="prevw" aria-label="Last session" hidden>${I.chev}</button>
      <button type="button" class="nextw" data-act="nextw" aria-label="Next waiting session">${I.chev}<b></b></button>
      <div class="jump" hidden><button type="button" data-act="jup" aria-label="My previous prompt">${I.up}</button><button type="button" data-act="jdn" aria-label="My next prompt">${I.dn}</button></div>
      <footer class="botbar composer">
        <div class="qcard" hidden></div>
        <div class="keys" hidden>${KEYS.map(([label, key, cls]) => `<button class="key ${cls || ''}" data-key="${key}" aria-label="${key}">${esc(label)}</button>`).join('')}</div>
        <button type="button" class="qline" data-act="qopen" hidden><span class="qli">${I.queue}</span><b class="qlc"></b><span class="qlt"></span>${I.chev}</button>
        <div class="hint"></div>
        <div class="mpanel" hidden></div>
        <div class="mbar" hidden><button class="mchip" data-act="mchip" aria-expanded="false" aria-label="Model and effort"><span class="ml"></span>${I.chev}</button><button class="enh" data-act="enhance" hidden aria-label="Enhance my prompt">${I.sparkle}<span>Enhance</span></button><button class="qadd" data-act="qadd" hidden aria-label="Queue this message for after this turn">${I.queue}<span>Queue</span></button></div>
        <div class="micline" hidden><span class="mdot"></span><span class="mtext">Listening…</span><button class="mcancel" data-act="mcancel" aria-label="Cancel recording">${I.close}</button></div>
        <div class="photos" hidden></div>
        <div class="sugg" hidden><button class="schip" data-act="sugg" aria-label="Use Claude's suggestion"><b>⇥</b><span></span></button></div>
        <div class="crow-in">
          <label class="cbtn pbtn phbtn" data-act="photo" aria-label="${has('videos') ? 'Add photos or videos' : 'Add photos'}" role="button">${I.photo}<input class="pfile" type="file" accept="${has('videos') ? 'image/*,video/*' : 'image/*'}" multiple></label>
          <label class="cbtn pbtn fbtn" aria-label="Add files" role="button" hidden>${I.clip}<input class="ffile" type="file" multiple></label>
          <textarea class="inbox" rows="1" placeholder="Message" enterkeyhint="enter" autocapitalize="sentences" aria-label="Message"></textarea>
          <button type="button" class="cbtn saybtn${isIOS || /Android/i.test(navigator.userAgent) ? '' : ' any'}" data-act="say" data-feat="say" aria-label="Read the reply out loud">${I.say}</button>
          <button class="cbtn micbtn" data-act="mic" aria-label="Talk (Grok mic)">${I.mic}</button>
          <button class="send" data-act="send" aria-label="Send" disabled><span>${I.send}</span></button>
        </div>
      </footer>`);
    const top = $('.topbar', el);
    const seg = $('.seg', el);
    const askbar = $('.askbar', el);
    const chatScroll = $('.chatscroll', el);
    const chatEl = $('.chat', el);
    const screenScroll = $('.screenscroll', el);
    const term = $('.term', el);
    const termNote = $('.termnote', el);
    const newPill = $('.newpill', el);
    const keysEl = $('.keys', el);
    const qcard = $('.qcard', el);
    let q = null; let qSig = ''; let qLoop = null; let qBusy = false; let qTimer = null; const qTicks = {}; let qHold = null; // (qHold: a typed answer on its way: { question, until })
    let wrap = lsGet('termWrap') !== '0';
    const shown = (t) => (wrap ? String(t || '').replace(/[─━═]{12,}/g, '────────────') : t) || ' '; // wrapped long rules = noise
    const paintWrap = () => { term.textContent = shown(screen.text); term.classList.toggle('wrap', wrap); $('[data-act="wrap"]', el).textContent = wrap ? 'Wrap: on' : 'Wrap: off'; };
    const hint = $('.hint', el);
    const box = $('.inbox', el);
    const sendBtn = $('.send', el); const sayBtn = $('.saybtn', el);
    const suggEl = $('.sugg', el);
    const mbar = $('.mbar', el);
    const mchip = $('.mchip', el);
    const mpanel = $('.mpanel', el);
    let mOpen = false; let mBusy = false; let mPicked = null; let mSig = '';
    const enhBtn = $('.enh', el);
    const qaddBtn = $('.qadd', el);
    // ----- ☰ Queued prompts (feature `queue`, the Mac pane's ☰, owner 15 Dec 2026): up to 3 prompts the computer sends
    // one per finished turn, even with no FoxyMind window open. The same list the Mac shows (kept on the pane by the
    // server). The ☰ line above the box shows it; "Queue" by the model chip adds the box's words while it works.
    const Q_MAX = 3;
    let qLocal = null; // { items, paused, at }: saved from here a moment ago (the list may not say so yet)
    let qSheet = null; let qSave = null; let qSaving = Promise.resolve();
    function canQueue() { return has('queue') && !lock() && !!meta && !!meta.claude && meta.color !== 'off'; }
    function queueNow() {
      if (qLocal && Date.now() - qLocal.at < 4000) return qLocal;
      const x = meta && meta.queue;
      return { items: (x && x.items) || [], paused: !!(x && x.paused), status: (x && x.status) || '' };
    }
    function paintQueue() {
      const qline = $('.qline', el); if (!qline) return;
      const qn = queueNow(); const n = qn.items.length;
      const show = has('queue') && !!meta && n > 0;
      qline.hidden = !show;
      if (show) {
        const st = qn.paused ? 'paused' : ((meta.queue && meta.queue.status) || 'sent when it finishes');
        $('.qlc', qline).textContent = `${n} queued`;
        $('.qlt', qline).textContent = st;
        qline.classList.toggle('paused', !!qn.paused);
      }
      if (qSheet && qSheet.el.isConnected) paintQueueSheet();
    }
    async function putQueue(items, paused, editing) {
      const clean = items.map((s) => String(s || '')).slice(0, Q_MAX);
      while (clean.length && !clean[clean.length - 1].trim()) clean.pop();
      qLocal = { items: clean.filter((s) => s.trim()), paused: !!paused, at: Date.now() };
      paintQueue();
      const run = async () => {
        const r = await api('POST', `/sessions/${sid}/queue`, { items: clean, paused: !!paused, ...(editing ? { editing: true } : {}) });
        const got = (r && r.queue) || { items: [], paused: false };
        if (meta) meta.queue = got.items.length ? { ...(meta.queue || {}), items: got.items, paused: !!got.paused } : null;
        qLocal = { ...got, at: Date.now() };
        paintQueue();
        return got;
      };
      qSaving = qSaving.then(run, run);
      return qSaving;
    }
    // the box's words go in as the next free one (the box is emptied, as Send does)
    async function addToQueue() {
      const text = box.value.trim(); if (!text) return;
      const qn = queueNow();
      if (qn.items.length >= Q_MAX) { toast(`The queue holds ${Q_MAX}. Send or clear one first.`, 'err'); openQueue(); return; }
      qaddBtn.disabled = true;
      try {
        await putQueue(qn.items.concat(text), qn.paused);
        box.value = ''; lsSet(draftKey, ''); grow(); paintModel();
        toast(`Queued (${qn.items.length + 1} of ${Q_MAX}). It goes in when this turn ends.`);
      } catch (err) { toast(err.offline ? 'Can\'t reach your computers' : `Not queued: ${err.message}`, 'err'); }
      qaddBtn.disabled = false;
    }
    qaddBtn.addEventListener('mousedown', (e) => e.preventDefault());
    qaddBtn.addEventListener('click', addToQueue);
    function queueSheetHtml() {
      const qn = queueNow(); const items = qn.items.slice();
      while (items.length < Q_MAX) items.push('');
      const st = qn.paused ? 'Paused' : (meta && meta.queue && meta.queue.status) || (qn.items.length ? 'Sent when it finishes its turn' : 'Nothing queued');
      return `<div class="qsheet">
        <div class="qst${qn.paused ? ' paused' : ''}"><i></i><span>${esc(st)}</span></div>
        ${items.map((v, i) => `<label class="qslot"><b>${i + 1}</b><textarea class="qta" rows="2" data-i="${i}" placeholder="${i ? 'Then…' : 'When it finishes…'}" enterkeyhint="enter" autocapitalize="sentences">${esc(v)}</textarea></label>`).join('')}
        <div class="qbtns"><button type="button" class="btn-sm" data-act="qclear">Clear</button><button type="button" class="btn-sm" data-act="qpause">${qn.paused ? 'Resume' : 'Pause'}</button><span class="sp"></span><button type="button" class="btn-sm qdone" data-act="qdone">Done</button></div>
        <p class="sfoot">One goes in each time it finishes a turn, as the Mac's ☰. Held while its box has words in it or a question is open.</p>
      </div>`;
    }
    // (the sheet follows the computer: a sent one moves up; never the box you're typing in)
    function paintQueueSheet() {
      const qn = queueNow();
      const st = $('.qst', qSheet.body);
      if (st) { st.classList.toggle('paused', !!qn.paused); $('span', st).textContent = qn.paused ? 'Paused' : (meta && meta.queue && meta.queue.status) || (qn.items.length ? 'Sent when it finishes its turn' : 'Nothing queued'); }
      const p = $('[data-act="qpause"]', qSheet.body); if (p) p.textContent = qn.paused ? 'Resume' : 'Pause';
      if (qSave || $$('.qta', qSheet.body).some((x) => x === document.activeElement)) return;
      $$('.qta', qSheet.body).forEach((ta, i) => { const v = qn.items[i] || ''; if (ta.value !== v) ta.value = v; });
    }
    function openQueue() {
      if (!has('queue')) return;
      const slots = () => $$('.qta', qSheet.body).map((x) => x.value);
      const flush = (editing) => { clearTimeout(qSave); qSave = null; return putQueue(slots(), queueNow().paused, editing).catch((err) => toast(err.offline ? 'Can\'t reach your computers' : `Queue not saved: ${err.message}`, 'err')); };
      qSheet = sheet({
        title: 'Queued prompts', sub: meta ? esc(meta.title || '') : '', html: queueSheetHtml(), cls: 'qsh',
        async onClick(e, sh) {
          const b = e.target.closest('button[data-act]'); if (!b) return;
          if (b.dataset.act === 'qdone') { if (qSave) await flush(false); sh.close(); return; }
          if (b.dataset.act === 'qclear') { clearTimeout(qSave); qSave = null; $$('.qta', sh.body).forEach((x) => { x.value = ''; }); await putQueue([], false).catch((err) => toast(err.message, 'err')); toast('Queue cleared'); return; }
          if (b.dataset.act === 'qpause') { clearTimeout(qSave); qSave = null; const paused = !queueNow().paused; await putQueue(slots(), paused).catch((err) => toast(err.message, 'err')); toast(paused ? 'Queue paused' : 'Queue on again'); }
        },
        onClose() { if (qSave) flush(false); qSheet = null; },
      });
      // (typed: saved 0.6 s after the last key; "editing" asks the computer to wait a moment before sending item 1)
      qSheet.body.addEventListener('input', (e) => { if (!e.target.closest('.qta')) return; clearTimeout(qSave); qSave = setTimeout(() => flush(true), 600); });
      qSheet.body.addEventListener('focusout', (e) => { if (e.target.closest('.qta') && qSave) flush(false); });
      const first = $$('.qta', qSheet.body).find((x) => !x.value.trim());
      if (first) setTimeout(() => first.focus(), 300);
    }

    // ----- ⑂ Branches (feature `branch`, the Mac's "⑂ N ▾" by the name, owner 14 Dec 2026): the main chat and every
    // branch of it (sessions' branchOf = the main chat's id); shown on any of them, a tap opens that one.
    function branchFamily() {
      const l = data.sessions || []; const s = meta || l.find((x) => x.id === id); if (!s) return [];
      const root = s.branchOf || s.id;
      const fam = l.filter((x) => x.id === root || x.branchOf === root);
      return fam.length > 1 ? fam.sort((a, b) => ((b.id === root) - (a.id === root)) || ((a.branchAt || 0) - (b.branchAt || 0))) : [];
    }
    function paintBranch() {
      const b = $('.brpick', el); if (!b) return;
      const fam = has('branch') ? branchFamily() : [];
      if (b.hidden !== !fam.length) b.hidden = !fam.length;
      const n = fam.length ? String(fam.length) : ''; const nb = $('b', b); if (nb.textContent !== n) nb.textContent = n;
    }
    function openBranches() {
      const fam = branchFamily(); if (!fam.length) return;
      const root = fam[0].branchOf || fam[0].id; let bn = 0;
      const rows = fam.map((x) => {
        const tag = x.id === root ? 'Main' : `Branch ${++bn}`; const cur = x.id === id;
        return actRow('brgo', `<span class="dot c-${shownColor(x)}"></span>`, `<span class="brtag">${tag}</span>${esc(x.title || 'Claude Code')}`, { data: ` data-go="${esc(x.id)}"`, sub: esc(STATE_LABEL[shownColor(x)] || ''), right: cur ? `<span class="tick">${I.check}</span>` : '' });
      }).join('');
      sheet({
        title: 'Main chat and branches', sub: 'Each one carries on by itself', html: rows,
        onClick(e, sh) {
          const b = e.target.closest('[data-go]'); if (!b) return;
          sh.close(true);
          if (b.dataset.go === id) return;
          navDir = 'push'; location.replace(`#/s/${encodeURIComponent(b.dataset.go)}`);
        },
      });
    }

    let enhBusy = false;

    // ----- model and effort: a chip over the message box, its picker opens above it -----
    // (what was just picked shows at once; the sessions list says the same a moment later)
    function modelNow() {
      const fresh = mPicked && Date.now() - mPicked.at < 15000 ? mPicked : {};
      return { model: fresh.model || (meta && meta.model && (meta.mver ? `${meta.model}@${meta.mver}` : meta.model)) || null, effort: fresh.effort || (meta && meta.effort) || null };
    }
    function paintModel() {
      const show = !!(meta && meta.claude && meta.color !== 'off');
      if (!show) mOpen = false;
      mchip.hidden = !show;
      const enhOn = has('enhance') && (enhBusy || !!box.value.trim()) && !(meta && meta.color === 'off');
      enhBtn.hidden = !enhOn;
      const qaddOn = canQueue() && !!box.value.trim() && !!meta && (meta.color === 'orange' || meta.color === 'half');
      qaddBtn.hidden = !qaddOn;
      mbar.hidden = !show && !enhOn && !qaddOn;
      mpanel.hidden = !mOpen;
      const now = modelNow();
      $('.ml', mchip).textContent = modelLabel(now.model, now.effort) || 'Model';
      mchip.setAttribute('aria-expanded', String(mOpen));
      const sig = mOpen ? `${now.model}|${now.effort}` : '';
      if (sig !== mSig && !mBusy) { mSig = sig; mpanel.innerHTML = mOpen ? pickerHtml(now.model, now.effort, otherModels) : ''; }
    }
    mbar.addEventListener('mousedown', (e) => e.preventDefault()); // (keeps the keyboard up)
    mpanel.addEventListener('mousedown', (e) => e.preventDefault());
    mchip.addEventListener('click', () => { mOpen = !mOpen; paintModel(); });
    mpanel.addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-model], button[data-effort]');
      if (!b || mBusy) return;
      const now = modelNow();
      const want = b.dataset.model ? { model: b.dataset.model } : { effort: b.dataset.effort };
      if ((want.model || now.model) === now.model && (want.effort || now.effort) === now.effort) return; // (already so)
      mBusy = true;
      $$('button', b.parentElement).forEach((x) => x.classList.toggle('on', x === b));
      b.classList.add('wait'); mpanel.classList.add('busy'); mchip.classList.add('busy');
      try {
        const r = await api('POST', `/sessions/${encodeURIComponent(id)}/model`, want, { timeout: 30000 });
        mPicked = { model: r.model || want.model || now.model, effort: r.effort || want.effort || now.effort, at: Date.now() };
        toast(`Now on ${modelLabel(mPicked.model, mPicked.effort)}`);
        setTimeout(() => { if (sessionsLoop) sessionsLoop.kick(); }, 600);
      } catch (err) { toast(err.offline ? 'Can\'t reach your computers' : `Not changed: ${err.message}`, 'err'); }
      mBusy = false; mSig = '~';
      mpanel.classList.remove('busy'); mchip.classList.remove('busy');
      paintModel();
    });

    // ----- ✨ Enhance (the Mac's Enhance: rewrites the prompt in the box through Claude Code on the subscription) -----
    enhBtn.addEventListener('click', async () => {
      const before = box.value;
      if (enhBusy || !before.trim()) return;
      enhBusy = true; enhBtn.classList.add('busy'); enhBtn.disabled = true;
      $('span', enhBtn).textContent = 'Enhancing…';
      box.readOnly = true;
      try {
        const r = await api('POST', '/enhance', { text: before }, { timeout: 90000 });
        const t = String((r && r.text) || '').trim();
        if (!t) throw new Error('Nothing came back');
        if (box.value === before) {
          box.value = t; lsSet(draftKey, t); grow();
          toast('Prompt enhanced', '', { action: 'Undo', onAction: () => { box.value = before; lsSet(draftKey, before); grow(); } });
        }
      } catch (err) { toast(err.offline ? 'Can\'t reach your computers' : `Couldn't enhance: ${err.message}`, 'err'); }
      enhBusy = false; box.readOnly = false; enhBtn.classList.remove('busy'); enhBtn.disabled = false;
      $('span', enhBtn).textContent = 'Enhance';
      paintModel();
    });

    // ----- header / state -----
    function paintHeader() {
      const s = meta;
      const c = s ? shownColor(s) : null;
      const cls = `topbar${c ? ` c-${c}` : ''}`;
      if (top.className !== cls) { top.className = cls; top.setAttribute('style', phase()); } // glow in step with the dots
      $('.t1', el).textContent = s ? (s.title || 'Untitled') : (Date.now() - openedAt < 20000 ? 'Starting…' : 'Session');
      $('.t2', el).innerHTML = s ? `<span class="tf">${esc(s.folder || '')}</span>${machineTag(s)}${s.account && s.account.name ? `<span class="tacct">${esc(s.account.name)}</span>` : ''}` : '';
      const pill = $('.statepill', el);
      if (s) {
        const when = s.since || s.lastOutputAt;
        const label = STATE_LABEL[c] || '';
        pill.className = `statepill ${c}`;
        pill.textContent = when && (c === 'blue' || c === 'orange' || c === 'half' || c === 'stopped') ? `${label.split(' · ')[0]} · ${age(when)}` : label;
        pill.hidden = !label;
      } else if (data.sessions && Date.now() - openedAt > 20000) {
        pill.className = 'statepill'; pill.textContent = 'Closed'; pill.hidden = false;
      } else pill.hidden = true;

      // tabs: Chat only when there's a transcript
      const hasChat = s ? !!(s.claude || s.chat) : chat.claude; // (chat: a Codex session, read from Codex's own file)
      seg.hidden = !hasChat;
      if (!hasChat && tab !== 'screen') setTab('screen');
      $('[data-tab="screen"]', seg).textContent = 'Terminal';

      // Claude is asking: banner, and on opening go straight to the Screen
      if (s && s.ask && !q && askSince && Date.now() - askSince > 4000) {
        askbar.hidden = false;
        askbar.innerHTML = tab === 'screen'
          ? `<div class="grow">It's asking you something<small>Answer with the keys below, or type a reply</small></div>`
          : `<div class="grow">It's asking you something<small>See it on the Terminal tab</small></div><button class="btn-sm" data-act="to-screen">Open</button>`;
      } else askbar.hidden = true;
      if (s && s.ask && !qLoop) { askSince = Date.now(); qLoop = loop(fetchQuestion, 1500); }
      if (!(s && s.ask) && qLoop) { qLoop.stop(); qLoop = null; askSince = 0; showQuestion(null); }

      // composer hint
      let hc = ''; let ht = '';
      if (c === 'orange') { hc = 'orange'; ht = 'It\'s working. Your message goes in after this turn.'; }
      else if (c === 'half') { hc = 'orange'; ht = 'Done, but a background job still runs.'; }
      else if (c === 'asleep') { hc = 'asleep'; ht = 'Asleep. Sending wakes it up.'; }
      else if (c === 'off') ht = 'This session has ended.';
      else if (!s && data.sessions && Date.now() - openedAt > 20000) ht = 'This session isn\'t open any more.';
      hint.className = `hint ${hc}`;
      hint.innerHTML = ht ? `<i></i>${esc(ht)}` : '';
      paintModel();
      paintQueue();
      paintBranch();
    }
    // This window was closed after handing over to a fresh one (its context filled up) or moving to the other computer:
    // carry on in that one, with what's typed in the box (owner 13 Oct and 6 Nov 2026: "Not sent: pane not found")
    let followed = false;
    function follow(to) {
      if (followed || !to || to === id) return;
      followed = true;
      if (box.value.trim()) lsSet(`draft.${to}`, box.value);
      toast('Chat moved. Carrying on there.');
      navDir = 'fade'; location.replace(`#/s/${encodeURIComponent(to)}`);
    }
    // ----- → next waiting session (the Mac's fullscreen right arrow, owner 8 Dec 2026): blue + count when others
    // wait; none → back to the list. Order = the list's, after this one, wrapping round.
    const nextBtn = $('.nextw', el);
    // ‹ above it: back to the session before this one (one that moved to a new window: where it is now)
    const prevBtn = $('.prevw', el);
    function lastVisit() {
      const l = data.sessions || [];
      for (let i = visits.length - 1; i >= 0; i--) { const v = visits[i]; const s = v !== id && l.find((x) => x.id === v || x.from === v || (x.was || []).includes(v)); if (s && s.id !== id) return { i, s }; }
      return null;
    }
    prevBtn.addEventListener('click', () => {
      const v = lastVisit(); if (!v) return;
      visits.length = v.i; saveVisits();
      navDir = 'pop'; location.replace(`#/s/${encodeURIComponent(v.s.id)}`);
    });
    const needsMe = (x) => x.id !== id && !x.parked && !x.quiet && (x.color === 'blue' || x.color === 'stopped');
    function nextWaiting() {
      const l = data.sessions || []; const i = l.findIndex((x) => x.id === id);
      return l.slice(i + 1).concat(l.slice(0, Math.max(0, i))).find(needsMe) || null;
    }
    function paintNext() {
      const n = (data.sessions || []).filter(needsMe).length;
      nextBtn.classList.toggle('on', n > 0);
      $('b', nextBtn).textContent = n || '';
      prevBtn.hidden = !lastVisit();
      placeNext();
    }
    // (middle of the chat area, so a question card or the keyboard never covers it)
    function placeNext() {
      const r0 = el.getBoundingClientRect(); const a = top.getBoundingClientRect().bottom; const z = $('.composer', el).getBoundingClientRect().top;
      if (z > a) nextBtn.style.top = prevBtn.style.top = `${Math.round((a + z) / 2 - r0.top)}px`;
    }
    if (window.ResizeObserver) { const ro = new ResizeObserver(placeNext); ro.observe(el); ro.observe(top); ro.observe($('.composer', el)); }
    // (owner 22 Dec 2026: no blue session left = two short falling notes, as on the Mac: "no more", not "it hung")
    function noBlueSound() {
      try {
        const c = new (window.AudioContext || window.webkitAudioContext)(); if (c.state === 'suspended') c.resume().catch(() => {}); // (made in the tap itself: iOS wants that)
        const t0 = c.currentTime + 0.03;
        [[660, 0], [440, 0.13]].forEach(([hz, at]) => {
          const o = c.createOscillator(); const g = c.createGain(); o.frequency.value = hz;
          g.gain.setValueAtTime(0, t0 + at); g.gain.linearRampToValueAtTime(0.22, t0 + at + 0.012); g.gain.exponentialRampToValueAtTime(0.001, t0 + at + 0.2);
          o.connect(g); g.connect(c.destination); o.start(t0 + at); o.stop(t0 + at + 0.22);
        });
        setTimeout(() => { c.close().catch(() => {}); }, 900);
      } catch (e) {}
    }
    nextBtn.addEventListener('click', () => {
      const nx = nextWaiting();
      if (!nx) { noBlueSound(); back('#/'); return; }
      navDir = 'push'; location.replace(`#/s/${encodeURIComponent(nx.id)}`);
    });
    function onSessions() {
      linkUp(); // (a session opened or renamed since: its name is a link now)
      const s = (data.sessions || []).find((x) => x.id === id) || null;
      paintNext();
      if (!s && data.sessions) { const nx = data.sessions.find((x) => x.from === id || (x.was || []).includes(id)); if (nx) { follow(nx.id); return; } }
      const was = meta;
      meta = s || (Date.now() - openedAt < 20000 ? meta : null);
      paintHeader();
      // the turn just finished: fetch the reply now
      if (was && s && was.color !== s.color) { if (chatLoop) chatLoop.kick(); if (screenLoop) screenLoop.kick(); }
    }

    // ----- tabs -----
    function setTab(t) {
      if (tab === t) return;
      tab = t;
      seg.classList.toggle('right', t === 'screen');
      $$('button[data-tab]', seg).forEach((b) => { b.classList.toggle('on', b.dataset.tab === t); b.setAttribute('aria-selected', b.dataset.tab === t); });
      chatScroll.hidden = t !== 'chat';
      screenScroll.hidden = t !== 'screen';
      if (t !== 'chat') { jumpEl.hidden = true; suggEl.hidden = true; }
      keysEl.hidden = t !== 'screen'; sayBtn.classList.toggle('off', t !== 'chat'); // (the terminal has no reply to read)
      newPill.hidden = true;
      if (chatLoop) { chatLoop.stop(); chatLoop = null; }
      if (screenLoop) { screenLoop.stop(); screenLoop = null; }
      if (t === 'chat') { chatLoop = loop(fetchChat, 2000); requestAnimationFrame(() => { if (atBottom) chatScroll.scrollTop = chatScroll.scrollHeight; }); }
      else { screenLoop = loop(fetchScreen, 1500); requestAnimationFrame(() => { screenScroll.scrollTop = screenScroll.scrollHeight; }); }
      if (meta) paintHeader();
    }
    seg.addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) setTab(b.dataset.tab); });
    askbar.addEventListener('click', (e) => { if (e.target.closest('[data-act="to-screen"]')) setTab('screen'); });

    // ----- chat -----
    const nearBottom = (sc) => sc.scrollHeight - sc.scrollTop - sc.clientHeight < 60;
    chatScroll.addEventListener('scroll', () => { atBottom = nearBottom(chatScroll); if (atBottom) newPill.hidden = true; paintJump(); }, { passive: true });

    // ----- ↑ ↓ jump between my own prompts (like the Mac's scroll-jump), shown while scrolled up -----
    // (messages another Claude or FoxyMind typed into the chat are never a stop; the same list as RV_PEER_RE on the Mac, owner 27 Dec 2026)
    const PEER_RE = /^\s*(?:(?:Another Claude session sent a message:\s*)?<(?:cross-session|agent|teammate)-message[\s>]|\[Passed on by Claude\b|Note from another Claude\b|FoxyMind here:|FoxyMind restarted on |This session was moved from |continue\. (?:[^.]{0,80}\bstopped (?:these|this) background agents?|Resume the stopped background agents|SendMessage to resume stopped agents|Rerun stopped commands|Codex held this job|(?:A|\d+) background commands? (?:(?:was|were) )?stopped))/;
    const jumpEl = $('.jump', el);
    const topPad = () => parseFloat(getComputedStyle(chatScroll).paddingTop) || 0;
    function paintJump() {
      const show = tab === 'chat' && !atBottom && !!chatEl.querySelector('.msg.user');
      if (jumpEl.hidden === show) jumpEl.hidden = !show;
    }
    jumpEl.addEventListener('mousedown', (e) => e.preventDefault());
    jumpEl.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      const tp = topPad();
      const viewTop = chatScroll.scrollTop + tp;
      // (Claude's last reply is a stop too: ↑ first goes to its start, then to my last prompt, as on the Mac; owner 27 Dec 2026)
      const said = $$('.msg.assistant', chatEl).pop();
      const users = $$('.msg.user, .msg.assistant', chatEl).filter((n) => n === said || (n.classList.contains('user') && !PEER_RE.test(n.textContent))).map((n) => n.closest('.it') || n);
      const pos = (n) => n.offsetTop - tp - 10;
      let target = null;
      if (b.dataset.act === 'jup') { for (const n of users) if (n.offsetTop < viewTop - 14) target = n; }
      else { for (const n of users) if (n.offsetTop > viewTop + 14) { target = n; break; } }
      if (target) chatScroll.scrollTo({ top: Math.max(0, pos(target)), behavior: 'smooth' });
      else if (b.dataset.act === 'jdn') chatScroll.scrollTo({ top: chatScroll.scrollHeight, behavior: 'smooth' });
      else chatScroll.scrollTo({ top: 0, behavior: 'smooth' });
      if (target) { const m = target.querySelector('.msg.user'); if (m) { m.classList.add('flash'); setTimeout(() => m.classList.remove('flash'), 900); } }
    });
    screenScroll.addEventListener('scroll', () => { screenAtBottom = nearBottom(screenScroll); }, { passive: true });
    newPill.addEventListener('click', () => { chatScroll.scrollTo({ top: chatScroll.scrollHeight, behavior: 'smooth' }); newPill.hidden = true; });

    async function fetchChat() {
      const known = chat.size != null ? `&known=${encodeURIComponent(chat.size)}` : '';
      const r = await api('GET', `/sessions/${encodeURIComponent(id)}/chat?limit=${chat.limit}${known}`);
      const box = typeof r.box === 'string' ? r.box : '';
      chat.suggest = typeof r.suggest === 'string' ? r.suggest : '';
      if (r.unchanged) { if (box !== (chat.box || '')) { chat.box = box; renderChat(); } paintSugg(); return; }
      chat.box = box;
      chat.size = r.size != null ? r.size : null;
      chat.claude = r.claude !== false || !!r.codex;
      chat.messages = Array.isArray(r.messages) ? r.messages : [];
      chat.ask = r.ask || null;
      chat.loaded = true;
      if (!chat.claude && !(meta && (meta.claude || meta.chat))) { seg.hidden = true; setTab('screen'); return; }
      renderChat(); paintSugg();
      if (findGo && findGo.id === id && (chat.messages.length || !findGo.closed)) { // (a chat just opened again: once its messages are in)
        const g = findGo; findGo = null; jumpTo(g); }
    }
    // ----- find: the word marked in the Chat, else the message shown on its own (older than the Chat holds) -----
    const textOf = (m) => (m.role === 'user' ? m.text || '' : (m.parts || []).filter((p) => p && p.type === 'text').map((p) => p.text).join('\n'));
    function unmark() {
      $$('mark.fhit', chatEl).forEach((mk) => { const p = mk.parentNode; p.replaceChild(document.createTextNode(mk.textContent), mk); p.normalize(); });
    }
    function markIn(node, q) {
      const ql = q.toLowerCase(); const out = [];
      const w = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, { acceptNode: (t) => (t.parentElement.closest('button, .msgcopy') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
      const texts = []; while (w.nextNode()) texts.push(w.currentNode);
      for (let t of texts) {
        let i;
        while ((i = t.data.toLowerCase().indexOf(ql)) >= 0) {
          const hit = t.splitText(i); t = hit.splitText(ql.length);
          const mk = document.createElement('mark'); mk.className = 'fhit'; hit.parentNode.replaceChild(mk, hit); mk.appendChild(hit); out.push(mk);
        }
      }
      return out;
    }
    // (one reply bubble holds many paragraphs: the mark whose words before it match the hit's snippet, else the n-th)
    const squash = (x) => String(x || '').replace(/[*_`#>|\\[\]()~-]/g, '').replace(/\s+/g, '').toLowerCase();
    function pickMark(node, marks, g) {
      const want = squash(String(g.s || '').slice(0, g.i | 0).replace(/^…/, '')).slice(-24);
      if (want.length >= 5) for (const mk of marks) { const r = document.createRange(); r.setStart(node, 0); r.setEndBefore(mk); if (squash(r.toString()).endsWith(want)) return mk; }
      return marks[Math.min(g.n | 0, marks.length - 1)];
    }
    function locate(g) {
      const ql = String(g.q || '').toLowerCase(); let best = -1; let bestD = Infinity;
      chat.messages.forEach((m, i) => {
        if ((g.k === 'u') !== (m.role === 'user') || !textOf(m).toLowerCase().includes(ql)) return;
        // (a reply's bubble starts at its first line: the hit is in it at or after that time)
        const d = g.at && m.at ? (m.at <= g.at + 2000 ? g.at - m.at : (m.at - g.at) * 10) : 0;
        if (d < bestD) { bestD = d; best = i; }
      });
      return best >= 0 && bestD < (g.k === 'u' ? 60e3 : 4 * 3600e3) ? chat.messages[best] : null;
    }
    async function jumpTo(g) {
      if (tab !== 'chat') setTab('chat');
      const m = locate(g);
      if (!m) {
        if (chat.messages.length >= chat.limit && chat.limit < 300) { chat.limit = 300; chat.size = null; findGo = g; atBottom = false; try { await fetchChat(); } catch { findGo = null; } return; }
        return showFound(g);
      }
      unmark();
      const pre = `${m.role}${m.at || ''}:`;
      const node = $$('.it', chatEl).find((n) => n.dataset.k.startsWith(pre) && n.textContent.toLowerCase().includes(String(g.q).toLowerCase()));
      if (!node) return showFound(g);
      const marks = markIn(node, g.q); if (!marks.length) return showFound(g);
      const cur = pickMark(node, marks, g); cur.classList.add('cur');
      atBottom = false;
      // (again while the page settles: the chat above can still grow in its first moments; a touch stops it)
      let held = true; const let1 = () => { held = false; }; chatScroll.addEventListener('touchstart', let1, { once: true, passive: true });
      const put = () => {
        if (!held || !cur.isConnected) return;
        const top = chatScroll.scrollTop + cur.getBoundingClientRect().top - chatScroll.getBoundingClientRect().top - chatScroll.clientHeight / 3;
        chatScroll.scrollTop = Math.max(0, top);
        atBottom = nearBottom(chatScroll); paintJump();
      };
      requestAnimationFrame(put); [150, 400, 900, 1600].forEach((ms) => setTimeout(put, ms));
      setTimeout(() => { held = false; chatScroll.removeEventListener('touchstart', let1); }, 1700);
    }
    async function showFound(g) {
      const sh = sheet({ title: g.k === 'u' ? 'You wrote' : 'Claude wrote', sub: esc(g.at ? `${clock(g.at)} · ${age(g.at)} ago` : ''), html: '<div class="fwait">Loading…</div>', cls: 'foundsheet' });
      try {
        const r = await api('GET', `/sessions/${encodeURIComponent(id)}/at?off=${encodeURIComponent(g.off)}`, undefined, { timeout: 20000 });
        const it = (r.items || []).find((x) => x.k === g.k && String(x.text || '').toLowerCase().includes(String(g.q).toLowerCase())) || (r.items || [])[0];
        if (!it) throw new Error('That message is gone');
        sh.body.innerHTML = `<div class="found msg ${it.k === 'u' ? 'user' : 'assistant'}">${it.k === 'u' ? esc(it.text) : `<div class="md">${window.md.render(it.text)}</div>`}</div>`;
        const marks = markIn(sh.body, g.q); const cur = marks.length ? pickMark(sh.body, marks, g) : null;
        if (cur) { cur.classList.add('cur'); requestAnimationFrame(() => { sh.body.scrollTop = Math.max(0, cur.offsetTop - sh.body.clientHeight / 3); }); }
      } catch (err) { sh.body.innerHTML = `<div class="fwait">${esc(err.offline ? 'Can\'t reach your computers' : err.message)}</div>`; }
    }
    function openFind() {
      let hits = []; let fq = '';
      const sh = sheet({ title: 'Find in this chat', cls: 'findsheet',
        html: `<label class="search">${I.search}<input type="search" class="fq" placeholder="Words you or Claude wrote" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" aria-label="Find"></label><div class="fres1"></div>`,
        onClick: (e) => { const b = e.target.closest('.hrow'); const h = b && hits[Number(b.dataset.hit)]; if (!h) return; sh.close(); jumpTo({ ...h, q: fq }); } });
      const inp = $('.fq', sh.body); const res = $('.fres1', sh.body);
      const run = finder((q) => `/find?id=${encodeURIComponent(id)}&q=${encodeURIComponent(q)}`, (r, q) => { hits = r && r.hits ? r.hits : []; fq = q; res.innerHTML = r ? hitsHtml(r, q, false) : ''; });
      inp.addEventListener('input', () => run(inp.value));
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (hits[0]) { sh.close(); jumpTo({ ...hits[0], q: fq }); } } });
      setTimeout(() => inp.focus(), 60);
    }
    // Claude's grey suggestion for the next message (Tab on the computer), or words left in Claude's box that this phone
    // didn't send: a chip over the box. A tap puts them in the box here; nothing goes until Send (owner 9 Dec 2026: "on
    // foxymind ios the prompt is already sent out before i even want to send it").
    const flatT = (x) => String(x || '').replace(/s+/g, '');
    function boxIsMine() {
      const inBox = flatT(chat.box); if (!inBox) return false;
      return (pendingBySession.get(id) || []).some((p) => { const f = flatT(p.text); return f && (inBox.includes(f.slice(0, 40)) || f.includes(inBox.slice(0, 40))); });
    }
    function paintSugg() {
      const t = (chat.box && !boxIsMine() ? chat.box : chat.suggest) || '';
      const show = !!t && !box.value.trim() && tab === 'chat';
      suggEl.hidden = !show;
      if (show) { suggEl.dataset.t = t; $('span', suggEl).textContent = t; }
    }
    suggEl.addEventListener('mousedown', (e) => e.preventDefault());
    suggEl.addEventListener('click', () => {
      const t = suggEl.dataset.t || ''; if (!t) return;
      box.value = t; lsSet(draftKey, t); grow(); suggEl.hidden = true;
      box.focus(); try { box.setSelectionRange(t.length, t.length); } catch {}
    });
    function pendingItems() {
      const list = pendingBySession.get(id) || [];
      const userTexts = chat.messages.filter((m) => m.role === 'user').map((m) => (m.text || '').trim());
      const now = Date.now();
      const keep = [];
      for (const p of list) {
        const seen = userTexts.filter((t) => t === p.text.trim()).length;
        if (p.status !== 'error' && seen > p.baseCount) continue; // it's in the transcript now
        if (p.status !== 'sending' && now - p.sentAt > 120000) continue;
        keep.push(p);
      }
      pendingBySession.set(id, keep);
      // (a message whose Enter got lost sits in Claude's box: shown once, as Not sent with a Send button, 28 Nov 2026)
      const flat = (x) => String(x || '').replace(/\s+/g, '');
      const inBox = flat(chat.box);
      const shown = inBox ? keep.filter((p) => { const f = flat(p.text); return !(f && (inBox.includes(f.slice(0, 40)) || f.includes(inBox.slice(0, 40)))); }) : keep;
      const boxItem = inBox && boxIsMine() ? [{ key: `box:${inBox.slice(0, 80)}`, html: `<div class="msg user pending">${esc(chat.box)}</div><div class="mstatus err">Not sent <button class="boxsend" data-act="sendbox">Send</button></div>` }] : [];
      return shown.map((p) => {
        const st = p.status === 'sending' ? 'Sending…' : p.status === 'queued' ? 'Will send when it\'s ready' : p.status === 'error' ? 'Not sent' : 'Sent';
        return { key: `p${p.sentAt}:${p.status}`, html: `<div class="msg user pending">${esc(p.text)}</div><div class="mstatus${p.status === 'error' ? ' err' : ''}">${st}</div>` };
      }).concat(boxItem);
    }
    // Names and files become links once their message is on screen (a long chat asks for nothing it doesn't show)
    const seenIts = new Set(); const seeIt = (n) => { if (!n._urls) { n._urls = true; linkUrls(n); } linkNames(n, id); linkFiles(n, id); };
    chatEl.addEventListener('toggle', (e) => { const n = e.target.open && [...chatEl.children].find((x) => x.contains(e.target)); if (n) { n._urls = n._files = false; n._names = null; seeIt(n); } }, true); // (its steps are looked at when he opens them)
    const itsIo = window.IntersectionObserver ? new IntersectionObserver((l) => { for (const e of l) { if (e.isIntersecting) { seenIts.add(e.target); seeIt(e.target); } else seenIts.delete(e.target); } }, { root: chatScroll, rootMargin: '300px 0px' }) : null;
    function linkUp() {
      for (const n of seenIts) if (!n.isConnected) { seenIts.delete(n); if (itsIo) itsIo.unobserve(n); }
      for (const n of chatEl.children) if (!n._io && n.querySelector('.msg.user, .msg.assistant')) { n._io = true; if (itsIo) itsIo.observe(n); else seenIts.add(n); }
      seenIts.forEach(seeIt);
    }
    function renderChat() {
      const items = messageItems(chat.messages).concat(pendingItems());
      if (!items.length) {
        chatEl.innerHTML = chat.loaded ? '<div class="empty"><b>No messages yet</b>Type below to start.</div>' : '';
        return;
      }
      if (chat.messages.length >= chat.limit) items.unshift({ key: `more${chat.limit}`, html: '<button class="more" data-act="more">Show earlier messages</button>' });

      const wasBottom = atBottom;
      let anchor = null; let anchorTop = 0;
      if (!wasBottom) {
        const st = chatScroll.scrollTop;
        for (const n of chatEl.children) { if (n.offsetTop + n.offsetHeight > st + 60) { anchor = n; break; } }
        if (anchor) anchorTop = anchor.getBoundingClientRect().top;
      }
      // keyed update: keep the nodes that didn't change (scroll position, open tool runs stay put)
      const old = new Map();
      for (const n of Array.from(chatEl.children)) { if (n.dataset.k) old.set(n.dataset.k, n); else n.remove(); }
      const lastOldKey = chatEl.lastElementChild ? chatEl.lastElementChild.dataset.k : null;
      const nodes = [];
      for (const it of items) {
        let n = old.get(it.key);
        if (n) old.delete(it.key);
        else {
          n = document.createElement('div');
          n.className = 'it';
          n.dataset.k = it.key;
          n.innerHTML = it.html;
        }
        nodes.push(n);
      }
      old.forEach((n) => n.remove());
      nodes.forEach((n, i) => { if (chatEl.children[i] !== n) chatEl.insertBefore(n, chatEl.children[i] || null); });
      linkUp();
      const grew = nodes.length && nodes[nodes.length - 1].dataset.k !== lastOldKey;

      if (wasBottom) chatScroll.scrollTop = chatScroll.scrollHeight;
      else {
        if (anchor && anchor.isConnected) chatScroll.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
        if (grew && lastOldKey) newPill.hidden = false;
      }
      paintJump();
    }
    chatEl.addEventListener('click', async (e) => {
      const tl = e.target.closest('a.tapto');
      if (tl) {
        e.preventDefault(); if (tl.dataset.file || tl.dataset.pic) { openFile(tl, id); return; }
        const s = nameTo(tl.dataset.sess, id); if (s) go(`#/s/${encodeURIComponent(s.id)}`, 'push'); else toast('That session is closed'); return;
      }
      const sb = e.target.closest('[data-act="sendbox"]');
      if (sb) {
        sb.disabled = true; sb.textContent = 'Sending…';
        try { await api('POST', `/sessions/${encodeURIComponent(id)}/sendbox`, {}); chat.box = ''; renderChat(); setTimeout(() => { if (chatLoop) chatLoop.kick(); }, 700); } catch (err) { sb.disabled = false; sb.textContent = 'Send'; toast(`Not sent: ${err.message}`, 'err'); }
        return;
      }
      const more = e.target.closest('[data-act="more"]');
      if (more) { chat.limit += 100; chat.size = null; atBottom = false; more.textContent = 'Loading…'; try { await fetchChat(); } catch (err) { toast(err.message, 'err'); } return; }
      const mc = e.target.closest('.msgcopy');
      if (mc) {
        const ok = await copyText(replyText.get(mc.dataset.copy) || '');
        const sp = mc.querySelector('span'); sp.textContent = ok ? 'Copied' : 'Failed';
        setTimeout(() => { sp.textContent = 'Copy'; }, 1500);
        return;
      }
      const cp = e.target.closest('.codewrap > .copy');
      if (cp) {
        const code = cp.parentElement.querySelector('code');
        const ok = await copyText(code ? code.textContent : '');
        cp.textContent = ok ? 'Copied' : 'Failed';
        setTimeout(() => { cp.textContent = 'Copy'; }, 1500);
      }
    });

    // ----- screen -----
    term.addEventListener('click', (e) => { const tl = e.target.closest('a.tapto'); if (tl) { e.preventDefault(); openFile(tl, id); } });
    async function fetchScreen() {
      const r = await api('GET', `/sessions/${encodeURIComponent(id)}/screen?lines=80`);
      const text = String(r.text || '').replace(/\s+$/, '');
      screen.alive = r.alive !== false;
      term.classList.toggle('dead', !screen.alive);
      termNote.hidden = screen.alive;
      termNote.textContent = screen.alive ? '' : 'This session isn\'t running.';
      if (text !== screen.text || !screen.loaded) {
        const wasBottom = screenAtBottom || !screen.loaded;
        screen.text = text;
        term.textContent = shown(text); term._files = false; linkUrls(term); linkFiles(term, id);
        screen.loaded = true;
        if (wasBottom) screenScroll.scrollTop = screenScroll.scrollHeight;
      }
    }
    // ----- a question on screen → buttons -----
    async function fetchQuestion() {
      const r = await api('GET', `/sessions/${encodeURIComponent(id)}/screen?lines=60`);
      showQuestion(readQuestion(r.text));
    }
    // The question on screen, completed from the chat log (server `ask`): all its options (a small window on the computer
    // cuts them off), which of how many it is, and whether several can be ticked.
    function readQuestion(text) {
      const p = parseQuestion(text);
      if (p && p.review) return p;
      const a = chat.ask;
      const flat = String(text || '').replace(/\s+/g, '');
      if (!a || !a.questions || !a.questions.length || !/Entertoselect|Esctocancel|tonavigate/i.test(flat)) return p;
      const key = (t) => String(t || '').replace(/\s+/g, '');
      const seen = (t) => { const k = key(t).slice(0, 14); return k.length > 2 && flat.includes(k); };
      // (the last one on screen: the prompt above may name them all)
      const whole = a.questions.map((x) => [flat.lastIndexOf(key(x.question)), x]).filter((x) => x[0] >= 0).sort((x, y) => y[0] - x[0]);
      let cur = whole.length ? whole[0][1] : null;
      if (!cur && p) return p; // (another question: a permission, or a log not read yet)
      if (!cur) cur = a.questions.find((x) => x.options.some((o) => seen(o.label) || seen(o.desc)) || seen(x.question)) || a.questions[0];
      // (ticks: what it shows now, and for options scrolled out of a small window what it showed last)
      const rows = askRows(text); const mk = `${a.id}:${a.questions.indexOf(cur)}`;
      const mem = qTicks[mk] = qTicks[mk] || {};
      if (!whole.length || Object.keys(rows).length) for (const k of Object.keys(rows)) mem[k] = rows[k];
      const row = (k) => mem[k] || {};
      const options = cur.options.map((o, i) => ({ n: String(i + 1), label: o.label, desc: o.desc, on: !!row(String(i + 1)).on }));
      const n = String(options.length + 1);
      options.push({ n, label: row(n).label || 'Type something else', desc: '', on: !!row(n).on, type: true });
      return { question: cur.question, context: '', options, multi: !!cur.multi, tabs: a.questions.length > 1, at: a.questions.indexOf(cur), of: a.questions.length };
    }
    function showQuestion(nq) {
      const sig = nq ? JSON.stringify(nq) : '';
      if (sig === qSig) return;
      qSig = sig; q = nq; qBusy = false; clearTimeout(qTimer);
      // (a typed answer on its way: its words show in the "Type something" row, so the card changes, but taps stay off until
      // the next question; a tap there typed "4" into the answer, owner 8 Dec 2026)
      if (qHold && (!q || q.question !== qHold.question || Date.now() > qHold.until)) qHold = null;
      qcard.hidden = !q;
      qcard.classList.toggle('busy', !!qHold);
      if (q) {
        // Back and Next (owner 13 Dec 2026: "theres no next button to see the next questions"): a tick-many question never
        // moves on by itself, and a lone one has a Submit row instead
        const last = q.of && q.at === q.of - 1;
        const nav = q.tabs || q.multi ? `<div class="qnav">${q.tabs && q.at !== 0 ? '<button class="qgo" data-go="back">‹ Back</button>' : ''}${q.review ? '' : `<button class="qgo next" data-go="next">${!q.tabs ? 'Submit' : last ? 'Review ›' : 'Next ›'}</button>`}</div>` : '';
        qcard.innerHTML = `<div class="qhead"><i></i>${meta && meta.provider === 'codex' ? 'Codex asks' : 'Claude asks'}${q.of > 1 ? `<b class="qof">${q.at + 1} / ${q.of}</b>` : ''}</div>
          ${q.context ? `<pre class="qctx">${esc(q.context)}</pre>` : ''}
          <div class="qq">${esc(q.question)}</div>
          <div class="qopts${q.multi ? ' many' : ''}">${q.options.map((o) => `<button class="qopt${o.on ? ' on' : ''}" data-n="${o.n}"><span class="qn">${o.on ? '✓' : q.multi ? '' : o.n}</span><span class="ql">${esc(o.label)}${o.desc && o.desc !== o.label ? `<small>${esc(o.desc)}</small>` : ''}</span></button>`).join('')}</div>
          ${nav}${q.review ? '' : '<div class="qfoot">Or type a different answer below.</div>'}`;
      }
      paintHeader();
      requestAnimationFrame(() => { if (tab === 'chat' && atBottom) chatScroll.scrollTop = chatScroll.scrollHeight; });
    }
    const qKey = (key) => api('POST', `/sessions/${encodeURIComponent(id)}/key`, { key });
    const qScreen = async () => (await api('GET', `/sessions/${encodeURIComponent(id)}/screen?lines=60`)).text;
    // One key, then the screen until it shows it (a busy computer takes seconds)
    async function qStep(key, was) {
      await qKey(key);
      for (const t0 = Date.now(); Date.now() - t0 < 12e3;) { await new Promise((r) => setTimeout(r, 200)); const t = await qScreen(); if (t !== was) return t; }
      return was;
    }
    // Claude's "Type something else" row takes every key as letters, and the Next / Submit row under a typed answer takes
    // no numbers: ❯ goes back up to the options first. → the screen then, or null when the question is gone.
    async function toOptions(question, text) {
      for (let i = 0; i < 4; i++) {
        const now = readQuestion(text);
        if (!now || now.question !== question) return null;
        if (!askTyping(text) && askCursor(text) !== 'end') return text;
        text = await qStep('up', text);
      }
      return text;
    }
    // Before a typed answer: ❯ to the "Type something else" row (anywhere else Claude drops the letters)
    async function toTypeRow() {
      const x = q && q.options.find((o) => o.type);
      if (!x) return;
      const many = q.multi; let text = await qScreen();
      for (let i = 0; i < 12; i++) {
        const now = readQuestion(text);
        if (!now || now.question !== qHold.question) return;
        if (askTyping(text)) { if (now.options.some((o) => o.type && o.on)) await qKey('space'); return; } // (words there already: these go after them)
        const at = askCursor(text);
        if (at == null) return;
        text = await qStep(!many ? x.n : at === 'end' || at > Number(x.n) ? 'up' : 'down', text);
        if (!qHold) return;
      }
    }
    qcard.addEventListener('mousedown', (e) => { if (e.target.closest('.qopt, .qgo')) e.preventDefault(); });
    qcard.addEventListener('click', async (e) => {
      const b = e.target.closest('.qopt, .qgo');
      if (!b || !q || qBusy || (qHold && Date.now() < qHold.until)) return;
      const opt = b.dataset.n && q.options.find((o) => o.n === b.dataset.n);
      if (opt && opt.type && !(q.multi && opt.on)) { box.focus(); return; } // (his words go there when he sends them)
      const asked = q;
      qBusy = true;
      qcard.classList.add('busy'); b.classList.add('picked');
      const free = () => { qBusy = false; qcard.classList.remove('busy'); b.classList.remove('picked'); };
      try {
        // (never a key into a chat whose question is gone: ← in an empty box opens Claude's list of chats)
        let text = await qScreen(); const now = readQuestion(text);
        if (!now || now.question !== asked.question) { free(); showQuestion(now); return; }
        if (b.dataset.go === 'next' && asked.multi) {
          if (askTyping(text)) text = await qStep('down', text);
          if (!asked.tabs && askCursor(text) !== 'end') text = await qStep('right', text); // (a lone tick-many: → goes to its Submit row)
          await qKey(askCursor(text) === 'end' ? 'enter' : 'right');
        } else {
          if (!asked.review && await toOptions(asked.question, text) == null) { free(); return; }
          await qKey(opt ? opt.n : b.dataset.go === 'back' ? 'left' : 'right');
        }
        if (!asked.multi && opt && !asked.tabs) toast('Answered');
        // (no second key until the screen shows this one: a busy computer takes seconds, and a second tap would untick)
        clearTimeout(qTimer); qTimer = setTimeout(() => { if (qBusy) free(); }, 15e3);
        setTimeout(() => { if (sessionsLoop) sessionsLoop.kick(); if (qLoop) qLoop.kick(); if (screenLoop) screenLoop.kick(); }, 400);
      } catch (err) { free(); toast(err.offline ? 'Can\'t reach your computers' : `Not sent: ${err.message}`, 'err'); }
    });
    el.addEventListener('click', (e) => { if (e.target.closest('[data-act="wrap"]')) { wrap = !wrap; lsSet('termWrap', wrap ? '1' : '0'); paintWrap(); } });

    keysEl.addEventListener('mousedown', (e) => { if (e.target.closest('.key')) e.preventDefault(); }); // keep the keyboard up
    keysEl.addEventListener('click', async (e) => {
      const k = e.target.closest('.key');
      if (!k) return;
      k.classList.add('hit'); setTimeout(() => k.classList.remove('hit'), 160);
      try {
        await api('POST', `/sessions/${encodeURIComponent(id)}/key`, { key: k.dataset.key });
        screenAtBottom = true;
        setTimeout(() => { if (screenLoop) screenLoop.kick(); }, 180);
        setTimeout(() => { if (sessionsLoop) sessionsLoop.kick(); }, 500);
      } catch (err) { toast(err.offline ? 'Can\'t reach your computers' : `Key not sent: ${err.message}`, 'err'); }
    });

    // ----- composer -----
    const LINE = 22.4;
    function grow() {
      box.style.height = 'auto';
      const h = Math.min(box.scrollHeight + 1, Math.round(LINE * 6 + 20));
      box.style.height = `${Math.max(42, h)}px`;
      sendBtn.disabled = !box.value.trim() && !shots.length;
      paintModel();
    }

    // ----- photos: picked on the phone, made smaller (2048 px, JPEG), sent to the session's computer at once; the
    // message then carries them (Claude shows [Image #n]) -----
    const photosEl = $('.photos', el); const pfile = $('.pfile', el);
    let shots = []; // { key, url, name, file → blob (made smaller), state: 'up' | 'ok' | 'err', photoId, job }
    function paintShots() {
      photosEl.hidden = !shots.length;
      photosEl.innerHTML = shots.map((p) => `<div class="shot ${p.state}${p.video ? ' vid' : ''}${p.doc ? ' doc' : ''}" data-key="${p.key}">${p.doc ? `<u>${esc((/\.(\w{1,5})$/.exec(p.doc) || [0, 'file'])[1])}</u><s>${esc(p.doc)}</s>${p.state === 'up' ? `<em class="pct">${p.pct || 0}%</em>` : ''}` : p.video ? `<video src="${p.url}#t=0.1" muted playsinline preload="metadata"></video>${p.state === 'up' ? `<em class="pct">${p.pct || 0}%</em>` : '<em class="vmark">▶</em>'}` : `<img src="${p.url}" alt="">`}<button class="shotx" data-act="shotx" aria-label="${p.doc ? 'Remove file' : 'Remove photo'}">${I.close}</button>${p.state === 'up' ? '<i class="spin"></i>' : p.state === 'err' ? '<b>!</b>' : ''}</div>`).join('');
      // (a photo this phone can't draw, e.g. HEIC: a picture sign instead of a broken one; it still goes)
      $$('img', photosEl).forEach((i) => { i.onerror = () => { const x = document.createElement('i'); x.className = 'nopic'; x.textContent = '🖼️'; i.replaceWith(x); }; });
      $$('video', photosEl).forEach((i) => { i.onerror = () => { const x = document.createElement('i'); x.className = 'nopic'; x.textContent = '🎬'; i.replaceWith(x); }; });
      grow();
    }
    const OKTYPE = /^image\/(png|gif|webp|jpeg)$/;
    const PHOTO_MAX = 100;
    function shrinkPhoto(file) {
      return new Promise((res, rej) => {
        if (/gif/.test(file.type)) { res(file); return; }
        const url = URL.createObjectURL(file); const img = new Image();
        img.onload = () => {
          const k = Math.min(1, (shots.length > 10 ? 1600 : 2048) / Math.max(img.naturalWidth, img.naturalHeight));
          const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
          c.toBlob((b) => res(b || file), 'image/jpeg', 0.86);
        };
        // (a picture the phone can't draw, e.g. HEIC on Android: sent as it is; the computer makes it a JPEG
        // (features 'anyphoto'), an older one takes only what Claude reads)
        img.onerror = () => { URL.revokeObjectURL(url); if (OKTYPE.test(file.type) || has('anyphoto')) res(file); else rej(new Error('this kind of picture can\'t be read. Try a screenshot of it.')); };
        img.src = url;
      });
    }
    // Owner 26 Oct 2026 (his mother's Android, many photos at once: some went, some didn't): all of them uploading
    // together over the tunnel timed out; they now go 3 at a time, the rest wait their turn (spinner on each).
    let upRunning = 0; const upQueue = [];
    function upNext() {
      while (upRunning < 3 && upQueue.length) {
        const [p, done] = upQueue.shift();
        if (!shots.includes(p)) { done(); continue; } // (taken out while waiting)
        upRunning++;
        upload(p).then(() => { upRunning--; done(); upNext(); });
      }
    }
    const queueUpload = (p) => { p.state = 'up'; p.job = new Promise((done) => { upQueue.push([p, done]); }); upNext(); return p.job; };
    // (sent to the computer at once, so Send is quick; the made-smaller copy is kept: if the computer forgot it
    // (it restarted for an update, or the phone switched Mac ↔ Windows), Send uploads it again by itself)
    function upload(p) {
      if (p.video || p.doc) return uploadVideo(p);
      p.state = 'up'; p.photoId = null;
      p.job = (p.blob ? Promise.resolve(p.blob) : shrinkPhoto(p.file).then((b) => { p.blob = b; p.file = null; return b; }))
        .then((b) => api('POST', `/sessions/${encodeURIComponent(id)}/photo?name=${p.name}`, undefined, { raw: b, type: OKTYPE.test(b.type) || !has('anyphoto') ? (OKTYPE.test(b.type) ? b.type : 'image/jpeg') : (b.type || 'application/octet-stream'), timeout: 200000 }))
        .then((r) => { p.photoId = r.photoId; p.state = 'ok'; }, (e) => { p.state = 'err'; toast(e.offline ? 'Can\'t reach your computers. Photo not added.' : `Photo not added: ${e.message}`, 'err'); })
        .then(paintShots);
      return p.job;
    }
    // A video goes as it is, in pieces (lib/phone.js): each answer says how much the computer has, the next piece starts
    // there, so a lost connection or a locked phone just carries on. One computer holds the pieces: stays on it while it answers.
    const VIDEO_PIECE = 8e6; const VIDEO_MAX = 4e9;
    let awake = null;
    function keepAwake(on) {
      try {
        if (!on) { if (awake) { awake.release(); awake = null; } return; }
        if (navigator.wakeLock && document.visibilityState === 'visible' && (!awake || awake.released)) navigator.wakeLock.request('screen').then((w) => { awake = w; }, () => {});
      } catch (e) { /* the phone may sleep, it carries on after */ }
    }
    function uploadVideo(p) {
      p.state = 'up'; p.photoId = null; p.pct = 0; paintShots();
      const f = p.file; const up = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
      p.upId = up;
      const what = p.doc ? 'File' : 'Video'; const at = `/sessions/${encodeURIComponent(id)}/file?upload=${up}${p.doc ? '&kind=file' : ''}`;
      const showPct = () => { const e = $(`.shot[data-key="${p.key}"] .pct`, photosEl); if (e) e.textContent = `${p.pct}%`; };
      p.job = (async () => {
        let r = { got: 0 }; let base = currentBase() || undefined; let fails = 0;
        while (!p.gone) {
          keepAwake(true);
          try {
            if (r.finishing) await sleep(1500);
            r = r.finishing
              ? await api('GET', at, undefined, { base, timeout: 30000 })
              : await api('POST', `${at}&offset=${r.got}&total=${f.size}&name=${encodeURIComponent(p.doc || f.name || 'video')}&type=${encodeURIComponent(f.type || '')}`, undefined, { raw: f.slice(r.got, r.got + VIDEO_PIECE), timeout: 200000, base });
            fails = 0;
            if (r.videoId || r.fileId) { p.photoId = r.videoId || r.fileId; p.state = 'ok'; return; }
            p.pct = Math.min(99, Math.floor((r.got || 0) / f.size * 100)); showPct();
          } catch (e) {
            if (!e.offline || ++fails > 12) throw e;
            if (fails === 4) base = undefined; // (that computer is gone: the other one, from the start if it has to be)
            await sleep(Math.min(15000, 1500 * fails));
          }
        }
      })().catch((e) => { p.state = 'err'; toast(e.offline ? `Can't reach your computers. ${what} not added.` : `${what} not added: ${e.message}`, 'err'); })
        .then(() => { if (!shots.some((x) => (x.video || x.doc) && x.state === 'up' && x !== p)) keepAwake(false); if (!p.gone) paintShots(); });
      return p.job;
    }
    const isVideo = (f) => /^video\//.test(f.type || '') || (!f.type && /\.(mov|mp4|m4v|webm|mkv|avi|3gp)$/i.test(f.name || ''));
    function dropVideo(p) { p.gone = true; if ((p.video || p.doc) && p.upId && p.state === 'up') api('DELETE', `/sessions/${encodeURIComponent(id)}/file?upload=${p.upId}`).catch(() => {}); }
    const maxPhotos = () => (has('anyphoto') ? PHOTO_MAX : 20);
    // Any file (owner 11 Dec 2026: "attach files onto a chat"): what isn't a photo or a video goes as it is, in pieces
    // like a video, under its own name (lib/phone.js fileName, keep the two the same).
    const fileName = (s) => { const n = String(s || '').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').replace(/^[. ]+|[. ]+$/g, '') || 'file'; const m = /\.\w{1,8}$/.exec(n); const ext = m ? m[0] : ''; return [...n.slice(0, n.length - ext.length)].slice(0, 60).join('') + ext; };
    const isPhoto = (f) => /^image\/(jpe?g|png|gif|webp|hei[cf]|avif|bmp|tiff)/.test(f.type || '') || /\.(heic|heif|jpe?g|png|webp|gif|bmp|tiff?|avif)$/i.test(f.name || '') || (!f.type && !/\.\w{1,8}$/.test(f.name || ''));
    function addPhotos(files) {
      if (has('files')) {
        let list = [...files];
        const big = list.find((f) => f.size > VIDEO_MAX); const none = list.find((f) => !f.size);
        if (big) toast(`${isVideo(big) ? 'Video' : 'File'} not added: 4 GB at most.`, 'err'); else if (none) toast('That file is empty.', 'err');
        list = list.filter((f) => f.size && f.size <= VIDEO_MAX);
        if (shots.length + list.length > maxPhotos()) toast(`${maxPhotos()} photos at most in one message.`, 'err');
        for (const f of list.slice(0, Math.max(0, maxPhotos() - shots.length))) {
          const video = isVideo(f); const doc = !video && !isPhoto(f) ? fileName(f.name) : null;
          const p = { key: Math.random().toString(36).slice(2), url: doc ? '' : URL.createObjectURL(f), file: f, video, doc, name: encodeURIComponent((f.name || 'photo').replace(/\.\w+$/, '')) };
          shots.push(p); queueUpload(p);
        }
        paintShots();
        return;
      }
      // (Android hands some photos over without a type: kept, the computer works out what they are)
      const vidsOk = has('videos');
      const pics = [...files].filter((f) => (isVideo(f) ? vidsOk && f.size <= VIDEO_MAX : !f.type || /^image\//.test(f.type) || /\.(heic|heif|jpe?g|png|webp|gif|bmp|tiff?|avif)$/i.test(f.name || '')));
      if (pics.length < files.length) toast([...files].some((f) => vidsOk && isVideo(f) && f.size > VIDEO_MAX) ? 'Video not added: 4 GB at most.' : vidsOk ? 'Only photos and videos can be added here.' : 'Only photos can be added here.', 'err');
      if (shots.length + pics.length > maxPhotos()) toast(`${maxPhotos()} photos at most in one message.`, 'err');
      for (const f of pics.slice(0, Math.max(0, maxPhotos() - shots.length))) {
        const p = { key: Math.random().toString(36).slice(2), url: URL.createObjectURL(f), file: f, video: isVideo(f), name: encodeURIComponent((f.name || 'photo').replace(/\.\w+$/, '')) };
        shots.push(p); queueUpload(p);
      }
      paintShots();
    }
    // (iPhone: one 📎, its own menu offers the photos, the camera and the files. Android's menu for "anything" hides the
    // photos, so there the photo button stays and 📎 sits beside it)
    const ffile = $('.ffile', el); const phbtn = $('.phbtn', el); const fbtn = $('.fbtn', el); const ANDROID = /Android/i.test(navigator.userAgent);
    function paintPick() {
      const any = has('files');
      fbtn.hidden = !(any && ANDROID);
      if (any && !ANDROID) { if (pfile.hasAttribute('accept')) { pfile.removeAttribute('accept'); phbtn.setAttribute('aria-label', 'Add photos or files'); phbtn.replaceChild(document.createRange().createContextualFragment(I.clip), $('svg', phbtn)); } } else pfile.accept = has('videos') ? 'image/*,video/*' : 'image/*';
    }
    paintPick();
    ffile.addEventListener('change', () => { if (ffile.files && ffile.files.length) addPhotos(ffile.files); ffile.value = ''; });
    phbtn.addEventListener('click', paintPick); // (a chat opened before the computer said what it can do)
    pfile.addEventListener('change', () => { if (pfile.files && pfile.files.length) addPhotos(pfile.files); pfile.value = ''; });
    // (a photo copied on the phone, then Paste in the box: added like a picked one)
    box.addEventListener('paste', (e) => {
      const fl = [...((e.clipboardData && e.clipboardData.items) || [])].filter((x) => x.kind === 'file' && (has('files') || /^(image|video)\//.test(x.type))).map((x) => x.getAsFile()).filter(Boolean);
      if (!fl.length) return;
      e.preventDefault(); addPhotos(fl);
    });
    photosEl.addEventListener('click', (e) => {
      const x = e.target.closest('[data-act="shotx"]'); if (!x) return;
      const k = x.closest('.shot').dataset.key; const p = shots.find((q) => q.key === k);
      shots = shots.filter((q) => q !== p); if (p) { dropVideo(p); URL.revokeObjectURL(p.url); }
      paintShots();
    });

    // ----- the mic: Grok Voice Transcribe, the same as F5 on the Mac. Tap to talk, tap again to stop: the words go
    // into the box where the cursor is (not sent), like F5. The sound goes to the Mac in pieces while you speak. -----
    const micBtn = $('.micbtn', el); const micline = $('.micline', el); const mtext = $('.mtext', el);
    let rec = null; // { id, base, started, queue, all, heard, live, lost, sending, tick, tail }
    let sendWaits = 0; let micWriting = null; // (a stop still writing the words down: Send waits for it, so the whole sentence goes)
    // Never lose the words (owner 11 Oct 2026 on the Tesla: "tap the mic, speak, tap again, nothing comes out"):
    // a recording lives on the computer it started on, so every piece and the stop go to THAT computer (the app
    // moves between the Mac and Windows when one stops answering; the other one said "That recording has ended").
    // The phone also keeps the whole recording: if the live one is lost anyway (server restart, long signal gap),
    // the stop sends all of it to /mic/once on whichever computer answers.
    function paintMic() {
      micBtn.hidden = !!(data.hello && data.hello.mic === false);
      micBtn.classList.toggle('on', !!rec); micBtn.innerHTML = rec ? I.stop : I.mic;
      micBtn.setAttribute('aria-label', rec ? 'Stop and put the words in the box' : 'Talk (Grok mic)');
      micline.hidden = !rec; sayBtn.disabled = !!rec; // (it would hear itself)
      sendBtn.disabled = !rec && !box.value.trim() && !shots.length; // (Send while it listens = stop and send)
    }
    function joinPcm(parts) {
      const n = parts.reduce((a, p) => a + p.length, 0);
      const pcm = new Int16Array(n); let o = 0; for (const p of parts) { pcm.set(p, o); o += p.length; }
      return pcm;
    }
    const micSeq = () => !!(data.hello && (data.hello.features || []).includes('micseq'));
    async function pump(r, all) {
      if (r.lost) { r.queue.length = 0; return; } // (the live recording is gone: the stop sends the whole thing)
      if (r.seqMode && !all) { // (numbered pieces: each goes at once, the Mac puts them in order)
        if (!r.queue.length || !r.id) return;
        const seq = r.seq++; const pcm = joinPcm(r.queue.splice(0));
        const x = await api('POST', `/mic/${r.id}/audio?seq=${seq}`, undefined, { raw: new Blob([pcm.buffer]), timeout: 20000, base: r.base });
        if (rec === r && x && x.text && seq >= (r.shown || 0)) { r.shown = seq; r.heard = x.text; mtext.textContent = x.text; saySend(r); }
        return;
      }
      if (r.sending) return; r.sending = true;
      try {
        while (r.queue.length && r.id) {
          const pcm = joinPcm(r.queue.splice(0));
          const x = await api('POST', `/mic/${r.id}/audio`, undefined, { raw: new Blob([pcm.buffer]), timeout: 20000, base: r.base });
          if (rec === r && x && x.text) { r.heard = x.text; mtext.textContent = x.text; saySend(r); }
          if (!all) break;
        }
      } finally { r.sending = false; }
    }
    // "send 23" has been the last thing heard for SAY_MS (counted from the computer's answers, so a signal gap in the
    // middle of a sentence never counts as a pause)
    function saySend(r) {
      const now = Date.now(); const gap = r.sayAt ? Math.min(400, now - r.sayAt) : 0; // (one late answer adds 0.4 s at most)
      if (!saidSend(r.heard, true).go) { r.sayAt = 0; r.saySum = 0; return; }
      r.sayAt = now; r.saySum = (r.saySum || 0) + gap;
      if (r.saySum >= SAY_MS) micStop(true);
    }
    function micOff(r) { r.closed = true; clearInterval(r.tick); clearInterval(r.safeTick); micLetGo(); }
    function micDrop(r) { if (r.id) api('DELETE', `/mic/${r.id}`, undefined, { base: r.base }).catch(() => {}); }
    // a piece that didn't land (a 404 = the recording is gone there; anything else = a hole in it, words would be
    // missing): carry on recording, the stop sends the whole thing. (An older computer without /mic/once: as before.)
    function pieceFailed(r, e) { if (r.once) { r.lost = true; if (r.id) micDrop(r); } else micFail(r, e); }
    function micLive(r) { // (the first sound has come in: from here on every word is kept)
      if (r.live || rec !== r) return; r.live = true;
      micline.classList.add('live'); if (!r.heard) mtext.textContent = 'Listening…';
    }
    async function micStart() {
      sayer.end('mic');
      const r = { id: null, queue: [], all: [], seq: 0, seqMode: micSeq(), once: !!(data.hello && (data.hello.features || []).includes('miconce')) };
      rec = r; micSafe.begin(r); micline.classList.remove('live'); mtext.textContent = 'Starting the mic…'; paintMic();
      // The computer is asked in the background. Before (v9) the sound only started once it had answered, a second
      // or more on the Tesla's mobile data, while the strip already said "Listening…": the first words were lost.
      // Now the sound is kept from the first moment and goes to the computer once it has said yes.
      r.started = api('POST', '/mic', {}, { used: (b) => { r.base = b; } }).then((x) => {
        if (r.closed && !r.stopping) { r.id = x.id; micDrop(r); return; }
        r.id = x.id; if (!r.closed) pump(r).catch((e) => pieceFailed(r, e));
      }, (e) => { // (no computer took it just now: record anyway, the stop sends it all at once)
        if (!r.once || (e.status && e.status !== 404 && !e.offline)) { micFail(r, e); return; }
        r.lost = true;
      });
      try {
        const m = await micOpen(); // (in the tap itself the first time: iOS wants that)
        if (rec !== r) { if (!rec) micLetGo(); return; } // (cancelled or failed meanwhile)
        for (const pcm of m.preroll()) { r.queue.push(pcm); r.all.push(pcm); } // (the moment just before the tap)
        r.m = m; r.lastAt = Date.now(); r.zero = 0;
        r.hear = (pcm, rms, sec) => {
          if (r.closed) return;
          r.lastAt = Date.now(); r.zero = rms === 0 ? r.zero + sec * 1000 : 0;
          r.queue.push(pcm); r.all.push(pcm); micLive(r);
          micline.style.setProperty('--lvl', Math.min(1, rms * 12).toFixed(2));
          if (r.tail) r.tail(rms, sec, r.m.floor);
        };
        m.listen(r.hear);
        if (m.flowing) micLive(r);
        r.tick = setInterval(() => {
          pump(r).catch((e) => pieceFailed(r, e));
          if (!r.closed && !r.stopping && !r.reviving && (r.zero >= 1500 || Date.now() - r.lastAt > 2500)) micRevive(r);
        }, 250);
      } catch (e) { micFail(r, e); }
    }
    // the mic went dead mid-recording (only exact zeros, or no sound at all): open a new one once, then give up out loud
    async function micRevive(r) {
      r.reviving = true; r.revived = (r.revived || 0) + 1;
      const old = r.m; if (old) { old.onPcm = null; micRelease(old); }
      if (r.revived > 1) { r.reviving = false; micFail(r, new Error('the phone\'s mic sends only silence. Close the app fully, open it again, then tap the mic.')); return; }
      try {
        const m = await micOpen();
        if (rec !== r || r.closed) { if (!rec) micLetGo(); return; }
        r.m = m; r.zero = 0; r.lastAt = Date.now(); m.listen(r.hear);
      } catch (e) { micFail(r, e); } finally { r.reviving = false; }
    }
    function micFail(r, e) {
      if (rec !== r) return;
      rec = null; micOff(r); micDrop(r); paintMic();
      if (r.live && r.all.length) micSafe.lost(r); else micSafe.forget(r); // (what was heard is written down all the same)
      toast(e && e.name === 'NotAllowedError' ? 'The mic is blocked for this app. Allow the microphone when it asks (or in Settings), then try again.'
        : e && e.offline ? 'Can\'t reach your computers.' : `Mic: ${(e && e.message) || e}`, 'err');
    }
    async function micStop(said) { // (said: "send 23" stopped it)
      const r = rec; if (!r) return;
      rec = null; r.stopping = true; paintMic();
      if (!r.live) { micOff(r); micDrop(r); micSafe.forget(r); return; } // (the mic never opened: nothing was said)
      micBtn.disabled = true; box.placeholder = 'Writing it down…';
      let written; const writing = micWriting = new Promise((res) => { written = res; });
      const a = box.selectionStart != null ? box.selectionStart : box.value.length; const b = box.selectionEnd != null ? box.selectionEnd : a;
      const before = box.value.slice(0, a); const after = box.value.slice(b);
      const put = (t) => { // (t where the cursor was; called again to swap the words so far for Grok's final text)
        const ins = t ? (before && !/\s$/.test(before) ? ' ' : '') + t + (after && !/^\s/.test(after) ? ' ' : '') : '';
        box.value = before + ins + after;
        const c = (before + ins).length; try { box.setSelectionRange(c, c); } catch (e) {}
        lsSet(draftKey, box.value); grow();
        return box.value;
      };
      let go = false; // (send it once it is written down)
      const live = String(r.heard || '').trim(); const heard = saidSend(live, said).text;
      const shown = live ? put(heard) : null; // (in the box at once, like F5)
      // Keep listening a moment after the tap (owner 11-12 Oct 2026 on the Tesla: the last word was cut off): a
      // browser hands the sound over late, so the last word is still on its way when the stop is tapped. The tail
      // ends once MIC_QUIET_MS of quiet has come in (the word is in), at most MIC_TAIL_MS.
      await new Promise((done) => {
        let quiet = 0;
        r.tail = (rms, sec, floor) => { quiet = rms < Math.max(0.004, (floor || 0) * 3) ? quiet + sec * 1000 : 0; if (quiet >= MIC_QUIET_MS) done(); };
        setTimeout(done, MIC_TAIL_MS);
      });
      micOff(r);
      // a little silence after the last word: Grok then hears the sentence end instead of it stopping mid-sound
      const pad = new Int16Array(16 * MIC_PAD_MS); r.queue.push(pad); r.all.push(pad);
      const sec = joinPcm(r.all).length / 16000; let ok = false; // (a long recording takes a while to write down)
      try {
        if (!r.id && !r.lost) await r.started; // (the computer hasn't said yes yet: wait for it, the words are all here)
        let x = null; let failed = null;
        if (!r.lost && r.id) {
          try {
            if (r.seqMode) { // (the last piece rides with the end: one trip to the computer)
              const tail = joinPcm(r.queue.splice(0));
              x = await api('POST', `/mic/${r.id}/end?seq=${r.seq++}`, undefined, { raw: new Blob([tail.buffer]), timeout: 30000 + sec * 250, base: r.base });
            } else {
              while (r.sending) await sleep(50);
              await pump(r, true);
              x = await api('POST', `/mic/${r.id}/end`, {}, { timeout: 30000 + sec * 250, base: r.base });
            }
          } catch (e) { failed = e; }
        } else if (!r.lost) failed = new Error('The mic didn\'t start on your computer. Try again.');
        // the live recording was lost or broke: the whole of it, once, to whichever computer answers
        if (failed && failed.status === 422) { ok = true; toast(failed.message, 'err'); return; } // (only silence: nothing to keep)
        if ((r.lost || failed) && r.once && r.all.length && !(failed && /out of usage/.test(failed.message || ''))) {
          box.placeholder = 'Writing it down (sending it all)…';
          x = await api('POST', '/mic/once', undefined, { raw: new Blob([joinPcm(r.all).buffer]), timeout: 60000 + sec * 300 });
        } else if (failed) throw failed;
        const t = String((x && x.text) || '').trim();
        ok = true;
        if (shown != null && box.value !== shown) return; // (typed in the box meanwhile: leave it)
        if (!t && shown == null) { toast('Heard nothing.'); return; }
        const f = saidSend(t || live, said); put(f.text);
        go = f.go || (!!said && !SAY_ANY.test(t)); // (still in there with words after it: he went on talking, so not sent)
        if (said && !go) toast('Not sent · you kept talking', 'err');
      } catch (e) { if (said && shown != null && box.value === shown) { ok = true; go = true; } // (every word was heard live: send those)
        else if (e.status === 422) { ok = true; toast(e.message, 'err'); } else if (sec >= 3) toast('Kept the recording · retrying', 'err'); else toast(e.offline ? `Can't reach your computers. ${shown != null ? 'The words so far are in the box.' : 'Nothing was written down.'}` : e.message, 'err'); }
      finally {
        if (ok) micSafe.forget(r); else micSafe.lost(r); // (not written down: the phone's copy is, later)
        micBtn.disabled = false; box.placeholder = 'Message'; if (micWriting === writing) micWriting = null; written();
        if (go && !sendWaits) send(); // (Send tapped meanwhile: that one is already sending it)
      }
    }
    // keep a Grok mic ready on the computer while this chat is on screen (no ~1 s connect after the tap, lib/phonemic.js)
    const micWarm = () => { if (!document.hidden && !micBtn.hidden && data.hello && (data.hello.features || []).includes('micwarm')) api('POST', '/mic/warm', {}).catch(() => {}); };
    const warmTick = setInterval(micWarm, 35000); setTimeout(micWarm, 300);
    const onVis = () => { if (!document.hidden) micWarm(); }; document.addEventListener('visibilitychange', onVis);
    micBtn.addEventListener('mousedown', (e) => e.preventDefault()); // (keeps the keyboard as it is)
    micBtn.addEventListener('click', () => { if (rec) micStop(); else micStart(); });
    $('[data-act="mcancel"]', el).addEventListener('click', () => { const r = rec; if (!r) return; rec = null; micOff(r); micDrop(r); micSafe.forget(r); paintMic(); });
    paintMic();
    // ----- the speaker: one tap reads the reply out loud, another one stops it -----
    // At the bottom: the newest reply, with the question it waits on. Scrolled up: the reply in the middle of the screen.
    function toSay() {
      const all = $$('.msg.assistant .msgcopy', chatEl); let b = all[all.length - 1]; let ask = '';
      if (atBottom) {
        const mine = $$('.msg.user', chatEl).pop();
        if (b && mine && (b.compareDocumentPosition(mine) & Node.DOCUMENT_POSITION_FOLLOWING)) b = null; // (my last prompt has no reply yet)
        if (q && !q.review) ask = `Question: ${q.question}\n\n${q.options.filter((o) => !o.type).map((o) => `Option ${o.n}: ${o.label}${o.desc && o.desc !== o.label ? `. ${o.desc}` : ''}`).join('\n\n')}`;
      } else { const mid = chatScroll.scrollTop + chatScroll.clientHeight / 2; b = all.filter((x) => x.closest('.it').offsetTop <= mid).pop() || all[0]; }
      return [b ? replySay.get(b.dataset.copy) : '', ask].filter(Boolean).join('\n\n') || 'No reply yet.';
    }
    const paintSay = () => {
      const s = sayer.state(); sayBtn.classList.toggle('on', s === 'on'); sayBtn.innerHTML = s === 'on' ? I.stop : s ? '<span class="spin sm"></span>' : I.say;
      sayBtn.setAttribute('aria-label', s ? 'Stop reading' : 'Read the reply out loud');
    };
    sayer.onPaint(paintSay);
    sayBtn.addEventListener('mousedown', (e) => e.preventDefault());
    sayBtn.addEventListener('click', () => { if (sayer.state()) sayer.end('stop'); else if (!chat.loaded) toast('Still loading…'); else sayer.read(toSay()); });
    const sayWarm = () => { if (!document.hidden && has('say') && sayBtn.offsetWidth) sayer.warm(); };
    const sayTick = setInterval(sayWarm, 5 * 60e3); setTimeout(sayWarm, 800); document.addEventListener('visibilitychange', sayWarm);
    // the phone ended the mic itself (a call, Siri, another app took it): stop and write down what was heard
    const onMicLost = () => { if (rec && rec.live) { toast('Mic stopped by the phone · writing it down', 'err'); micStop(); } };
    micLostHook = onMicLost;
    // words rescued from a recording that ended without them: into this box
    const micSink = (words, sec) => {
      const t = saidSend(words).text; if (!t) return;
      const v = box.value; box.value = v + (v && !/\s$/.test(v) ? ' ' : '') + t; lsSet(draftKey, box.value); grow(); paintMic();
      toast(`Recovered ${sec >= 60 ? `${Math.round(sec / 60)} min` : `${sec} s`} recording · in the box`);
    };
    micSafe.setSink(micSink);
    let draftTimer = null;
    box.addEventListener('input', () => {
      grow(); paintSugg();
      clearTimeout(draftTimer);
      draftTimer = setTimeout(() => lsSet(draftKey, box.value), 250);
    });
    box.addEventListener('focus', () => { if (tab === 'chat' && atBottom) setTimeout(() => { chatScroll.scrollTop = chatScroll.scrollHeight; }, 300); });
    sendBtn.addEventListener('mousedown', (e) => e.preventDefault()); // tapping Send keeps the keyboard up
    sendBtn.addEventListener('click', send);

    async function send() {
      // Send right after the mic (or while it still listens) sends the WHOLE sentence, like Enter after F5 on the Mac
      // (owner 11 Oct 2026: "I can literally click enter right away without even checking the words").
      if (rec) micStop();
      if (micWriting) { sendBtn.disabled = true; sendWaits++; await micWriting; sendWaits--; }
      const text = box.value;
      if (!text.trim() && !shots.length) return;
      const sent = shots; // (photos still on their way are waited for)
      if (sent.some((x) => x.state === 'up')) { sent.forEach((x) => { x.keep = true; }); sendBtn.disabled = true; toast(sent.some((x) => x.doc) ? 'Sending the files…' : sent.some((x) => x.video) ? 'Sending the video…' : 'Sending the photos…'); await Promise.all(sent.map((x) => x.job)); }
      if (sent.some((x) => x.state === 'err')) { grow(); toast(sent.some((x) => x.doc) ? 'A photo or file didn\'t make it. Remove it (✕) or add it again.' : sent.some((x) => x.video) ? 'A photo or video didn\'t make it. Remove it (✕) or add it again.' : 'A photo didn\'t make it. Remove it (✕) or add it again.', 'err'); return; }
      if (shots !== sent) return; // (changed meanwhile)
      const media = () => { const ph = sent.filter((x) => !x.video && !x.doc).map((x) => x.photoId); const fi = sent.filter((x) => x.doc).map((x) => x.photoId); const vi = sent.filter((x) => x.video).map((x) => x.photoId); return { ...(ph.length ? { photos: ph } : {}), ...(vi.length ? { videos: vi } : {}), ...(fi.length ? { files: fi } : {}) }; };
      const photos = sent.filter((x) => !x.video && !x.doc); const videos = sent.filter((x) => x.video);
      shots = []; paintShots();
      box.value = '';
      grow();
      lsSet(draftKey, '');
      const userTexts = chat.messages.filter((m) => m.role === 'user').map((m) => (m.text || '').trim());
      const label = [text.trim(), photos.length ? `[${photos.length} image${photos.length > 1 ? 's' : ''}]` : '', videos.length ? `[${videos.length} video${videos.length > 1 ? 's' : ''}]` : '', ...sent.filter((x) => x.doc).map((x) => `📎 ${x.doc}`)].filter(Boolean).join('\n'); // (as the chat shows it)
      const mid = newMid(); const t0 = Date.now();
      const p = { text: label, sentAt: Date.now(), status: 'sending', baseCount: userTexts.filter((t) => t === label).length, mid };
      const list = pendingBySession.get(id) || [];
      list.push(p);
      pendingBySession.set(id, list);
      outbox.add({ mid, id, text, media: media(), at: t0 }); outSending.add(mid); // (kept until it's in: flushOutbox)
      if (q && !qcard.hidden && text.trim()) { qHold = { question: q.question, until: t0 + 20e3 }; qcard.classList.add('busy'); }
      atBottom = true;
      if (tab === 'chat') renderChat();
      try {
        let r;
        const body = () => ({ text, mid, ...media() });
        if (qHold) await toTypeRow();
        try { r = await api('POST', `/sessions/${encodeURIComponent(id)}/prompt`, body(), promptOpts(body())); } catch (e) {
          // (the computer forgot the photos: restarted for an update, or the phone switched Mac ↔ Windows: up again, once)
          if (!sent.length || !/(photo|video|file) was lost/i.test(e.message || '')) throw e;
          await Promise.all(sent.map(upload));
          if (sent.some((x) => x.state !== 'ok')) throw new Error('a photo didn\'t make it. Remove it (✕) or add it again.');
          outbox.add({ mid, id, text, media: media(), at: t0 }); // (the new photo ids)
          r = await api('POST', `/sessions/${encodeURIComponent(id)}/prompt`, body(), promptOpts(body()));
        }
        outSending.delete(mid); outbox.drop(mid);
        if (qHold && q && q.multi && r && !r.queued) { qHold = null; if (!qBusy) qcard.classList.remove('busy'); } // (it's in, and this question stays up)
        p.status = r && r.queued ? 'queued' : 'sent';
        if (r && r.movedTo) { follow(r.movedTo); return; }
        if (tab === 'screen') toast(p.status === 'queued' ? 'Will send when it\'s ready' : 'Sent');
        if (tab === 'chat') renderChat();
        setTimeout(() => { if (sessionsLoop) sessionsLoop.kick(); if (chatLoop) chatLoop.kick(); if (screenLoop) screenLoop.kick(); }, 700);
      } catch (e) {
        outSending.delete(mid);
        // (left the screen while it went: iOS cut the request. It stays on its way and goes again once the app is back)
        if (e.offline && (document.hidden || awayAt >= t0)) { if (!document.hidden) setTimeout(flushOutbox, 300); return; }
        outbox.drop(mid);
        if (qHold) { qHold = null; qcard.classList.remove('busy'); }
        const l2 = (pendingBySession.get(id) || []).filter((x) => x !== p);
        pendingBySession.set(id, l2);
        if (!box.value.trim()) box.value = text; else if (text.trim()) box.value = `${text}\n${box.value}`;
        shots = sent.concat(shots); paintShots();
        lsSet(draftKey, box.value);
        grow();
        if (tab === 'chat') renderChat();
        toast(e.offline ? 'Can\'t reach your computers. Your message is still in the box.' : `Not sent: ${e.message}`, 'err');
      }
    }

    el.addEventListener('click', (e) => { if (e.target.closest('[data-act="back"]')) back('#/'); });
    holdRename(el, '.ttl', () => meta, (s, title) => { if (meta) meta.title = title; paintHeader(); });

    // ----- swipe right from anywhere = the back arrow (owner 8 Oct: thumb-friendly, start mid-screen) -----
    // Not from the box, a sheet, or something that can still scroll left (a wide code block / the terminal).
    {
      let sw = null;
      const canScrollLeft = (n) => { for (; n && n !== el; n = n.parentElement) if (n.scrollLeft > 0 && n.scrollWidth > n.clientWidth) return true; return false; };
      el.addEventListener('touchstart', (e) => {
        sw = null;
        if (e.touches.length !== 1 || curSheet || closing) return;
        const t = e.target;
        if (t.closest('textarea, input, select, .sheet, .jump') || canScrollLeft(t)) return;
        sw = { x: e.touches[0].clientX, y: e.touches[0].clientY, on: false, dx: 0, trail: [] };
      }, { passive: true });
      el.addEventListener('touchmove', (e) => {
        if (!sw) return;
        const dx = e.touches[0].clientX - sw.x; const dy = e.touches[0].clientY - sw.y;
        if (!sw.on) {
          if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { sw = null; return; } // (scrolling the chat)
          if (dx > 14 && dx > Math.abs(dy) * 1.5) { sw.on = true; el.style.transition = 'none'; } else return;
        }
        e.preventDefault();
        sw.dx = Math.max(0, dx);
        const now = Date.now(); sw.trail.push({ dx: sw.dx, t: now }); while (sw.trail.length > 2 && now - sw.trail[0].t > 100) sw.trail.shift(); // (speed over the last 0.1 s)
        el.style.transform = `translateX(${sw.dx}px)`;
      }, { passive: false });
      const done = () => {
        if (!sw || !sw.on) { sw = null; return; }
        const f = sw.trail[0] || { dx: 0, t: Date.now() - 1 };
        const fast = sw.dx > 40 && (sw.dx - f.dx) / Math.max(1, Date.now() - f.t) > 0.5; // (a flick)
        const go = sw.dx > Math.min(120, el.clientWidth * 0.3) || fast;
        sw = null;
        el.style.transition = 'transform .18s ease-out';
        el.style.transform = go ? 'translateX(100%)' : '';
        if (go) setTimeout(() => back('#/'), 150);
        else setTimeout(() => { el.style.transition = ''; }, 200);
      };
      el.addEventListener('touchend', done);
      el.addEventListener('touchcancel', () => { if (sw && sw.on) { sw.dx = 0; } done(); });
    }

    // ----- close the window (like its ✕ on the computer: stops it and frees its memory) -----
    let closing = false;
    el.addEventListener('click', (e) => { const b = e.target.closest('[data-act="close"]'); if (b) closeWindow(b); });
    async function closeWindow(b0) {
      const b = b0 || $('[data-act="close"]', el);
      if (closing) return;
      const busy = meta && (meta.color === 'orange' || meta.color === 'half');
      const where = meta && meta.machineName ? ` on ${meta.machineName}` : '';
      if (!window.confirm(`Close this window${where}?${busy ? ' It is still working; closing stops it.' : ''} Its memory is freed. You can resume the chat later from its folder.`)) return;
      closing = true; b.disabled = true; b.classList.add('busy');
      try {
        await api('POST', `/sessions/${encodeURIComponent(id)}/close`, {});
        const nx = nextWaiting(); // (picked before this one leaves the list, so "after this one" still means something)
        if (data.sessions) data.sessions = data.sessions.filter((x) => x.id !== id);
        lsSet(draftKey, ''); box.value = '';
        toast('Window closed. Its memory is freed.');
        if (sessionsLoop) sessionsLoop.kick();
        // like ⌘W in the Mac's fullscreen (owner 8 Dec 2026): straight on to the next waiting session, none = the list
        if (nx) { navDir = 'push'; location.replace(`#/s/${encodeURIComponent(nx.id)}`); } else back('#/');
      } catch (er) {
        toast(`Couldn't close it: ${er.message}`, 'err');
        closing = false; b.disabled = false; b.classList.remove('busy');
      }
    }

    // ----- ⋯ : rename, move, account, restart, duplicate, keep awake, close (the Mac's pane menu) -----
    const sid = encodeURIComponent(id);
    const v6 = () => has('rename'); // (restart / duplicate / keep-awake came with the same server update)
    function moreHtml() {
      const s = meta || {};
      const other = s.canMove === 'pc' ? 'Windows' : 'the Mac';
      const awake = typeof s.keepAwake === 'boolean';
      let h = '';
      if (has('rename')) h += actRow('rename', I.pencil, 'Rename');
      if (has('move') && s.canMove) h += actRow('move', I.swap, `Move to ${other}`, { sub: 'Same chat, on the other computer' });
      if (has('account') && s.provider === 'claude') h += actRow('account', I.person, 'Switch account', { sub: s.account && s.account.name ? `Now on ${esc(s.account.name)}` : '', right: I.chev });
      if (v6()) {
        h += actRow('restart', I.restart, 'Restart', { sub: 'Same conversation, fresh process' });
        if (!lock()) h += actRow('duplicate', I.copy2, 'Duplicate', { sub: 'A new, empty session of the same kind here' });
      }
      if (has('branch') && !lock() && s.claude) h += actRow('branch', I.branch, 'Branch', { sub: 'A copy of this chat that knows everything so far; this one carries on' });
      if (canQueue()) { const n = queueNow().items.length; h += actRow('queue', I.queue, 'Queued prompts', { sub: n ? `${n} waiting · sent one per finished turn` : `Up to ${Q_MAX}, sent one per finished turn`, right: I.chev }); }
      if (has('nest') && !lock()) h += actRow('under', I.branch, 'Put under…', { sub: s.under ? `Now under ${esc(((data.sessions || []).find((x) => x.id === s.under) || {}).title || 'another session')}` : 'Show it below another session', right: I.chev });
      if (has('park')) h += `<label class="act"><span class="aico park">${I.check || '✓'}</span><span class="alab">Park (green)<small>→ skips it; it sits at the bottom of the list</small></span><input type="checkbox" class="switch" data-act="park"${s.parked ? ' checked' : ''}></label>`;
      if (awake) h += `<label class="act"><span class="aico">${I.moon}</span><span class="alab">Keep awake<small>Never put to sleep when idle</small></span><input type="checkbox" class="switch" data-act="awake"${s.keepAwake ? ' checked' : ''}></label>`;
      h += actRow('sclose', I.xbig, 'Close window', { danger: true, sub: 'Frees its memory; resume later from its folder' });
      return h;
    }
    const moreSub = () => (meta ? `${esc(meta.folder || '')} · ${esc(meta.machineName || (meta.machine === 'pc' ? 'Windows' : 'Mac'))}${meta.account && meta.account.name ? ` · ${esc(meta.account.name)}` : ''}` : '');
    function accountRows(u) {
      const p = u && (u.providers || []).find((x) => x.provider === 'claude');
      if (!p || !p.accounts || !p.accounts.length) return '<div class="sempty">No Claude accounts found.</div>';
      const cur = meta && meta.account ? meta.account.id : null;
      const isCur = (a) => !!cur && [a.id].concat(a.alsoIds || []).includes(cur);
      return p.accounts.map((a) => {
        const w5 = (a.windows || []).find((w) => w.kind === 'session');
        const wk = (a.windows || []).find((w) => w.kind === 'week');
        const left = (w) => (w && w.usedPercent != null ? `${Math.max(0, Math.round(100 - w.usedPercent))}%` : '–');
        const spent = !!a.spent || (w5 && w5.usedPercent >= 100) || (wk && wk.usedPercent >= 100);
        const sub = a.skipped ? 'Skipped' : (w5 || wk) ? `5-hour ${left(w5)} left · Week ${left(wk)} left${spent ? ' · used up' : ''}` : (spent ? 'Used up' : 'No numbers yet');
        return `<button type="button" class="act acct${a.skipped ? ' dim' : ''}${spent && !a.skipped ? ' spent' : ''}" data-acct="${esc(a.id)}"${a.skipped ? ' disabled' : ''}>
          <span class="alab">${esc(a.name)}${a.plan ? ` <span class="plan">${esc(a.plan)}</span>` : ''}<small>${sub}</small></span>${isCur(a) ? `<span class="tick">${I.check}</span>` : ''}</button>`;
      }).join('');
    }
    function openMore() {
      let busy = false;
      const main = (sh) => sh.set(meta ? meta.title || 'Session' : 'Session', moreHtml(), moreSub());
      const sh = sheet({
        title: meta ? meta.title || 'Session' : 'Session', sub: moreSub(), html: moreHtml(),
        async onClick(e) {
          if (e.target.closest('[data-act="sback"]')) { main(sh); return; }
          const b = e.target.closest('button[data-act], button[data-acct]');
          if (!b || busy) return;
          const act = b.dataset.act;
          const run = async (fn) => { busy = true; b.classList.add('busy'); try { await fn(); } catch (err) { toast(err.offline ? 'Can\'t reach your computers' : err.message, 'err'); } busy = false; b.classList.remove('busy'); };
          if (act === 'rename') {
            renameForm(sh, sid, meta ? meta.title || '' : '', (title) => { if (meta) meta.title = title; paintHeader(); }, true);
            return;
          }
          if (act === 'under') {
            const rows = (data.sessions || []).filter((x) => x.id !== id).map((x) => `<button type="button" class="act" data-act="uto" data-uto="${esc(x.id)}"><span class="alab">${esc(x.title || 'Untitled')}<small>${esc(x.folder || '')}</small></span></button>`).join('');
            sh.set('Put under…', `<button type="button" class="act" data-act="uto" data-uto=""><span class="alab">None<small>Take it out</small></span></button>${rows}`, 'Shown below that session', true);
            return;
          }
          if (act === 'account') {
            sh.set('Switch account', '<div class="sempty"><span class="spin"></span></div>', 'Claude accounts and what they have left', true);
            try {
              const u = await api('GET', '/usage'); data.usage = u;
              if (sh.body.isConnected) sh.set('Switch account', accountRows(u), 'Claude accounts and what they have left', true);
            } catch (err) { if (sh.body.isConnected) sh.set('Switch account', `<div class="sempty">${esc(err.message)}</div>`, '', true); }
            return;
          }
          if (b.dataset.uto !== undefined) {
            const to = b.dataset.uto || null;
            await run(async () => {
              await api('POST', `/sessions/${sid}/under`, { under: to });
              { const x = (data.sessions || []).find((y) => y.id === id); if (x) { if (to) x.under = to; else delete x.under; } }
              sh.close(); toast(to ? 'Listed under it' : 'Taken out'); if (sessionsLoop) sessionsLoop.kick();
            });
            return;
          }
          if (b.dataset.acct) {
            const picked = ((data.usage && data.usage.providers) || []).flatMap((p) => p.accounts || []).find((x) => x.id === b.dataset.acct);
            if (meta && meta.account && picked && [picked.id].concat(picked.alsoIds || []).includes(meta.account.id)) { sh.close(); return; }
            await run(async () => {
              await api('POST', `/sessions/${sid}/account`, { accountId: b.dataset.acct }, { timeout: 60000 });
              const a = ((data.usage && data.usage.providers) || []).flatMap((p) => p.accounts || []).find((x) => x.id === b.dataset.acct);
              if (meta && a) meta.account = { id: a.id, name: a.name };
              paintHeader(); sh.close(); toast(`Switching to ${a ? a.name : 'that account'}… it continues where it was.`);
              setTimeout(() => { if (sessionsLoop) sessionsLoop.kick(); }, 1200);
            });
            return;
          }
          if (act === 'move') {
            const to = meta && meta.canMove;
            if (!to) return;
            await run(async () => {
              await api('POST', `/sessions/${sid}/move`, { to }, { timeout: 60000 });
              sh.close(); toast(`Moving to ${to === 'pc' ? 'Windows' : 'the Mac'}… find it in the list in a moment.`);
              if (sessionsLoop) sessionsLoop.kick();
              back('#/');
            });
            return;
          }
          if (act === 'restart') {
            const working = meta && (meta.color === 'orange' || meta.color === 'half');
            if (working && !window.confirm('It is still working. Restart anyway? The turn in progress stops.')) return;
            await run(async () => {
              await api('POST', `/sessions/${sid}/restart`, {}, { timeout: 60000 });
              sh.close(); toast('Restarting… same conversation.');
              setTimeout(() => { if (sessionsLoop) sessionsLoop.kick(); if (chatLoop) chatLoop.kick(); }, 1500);
            });
            return;
          }
          if (act === 'duplicate') {
            await run(async () => {
              const r = await api('POST', `/sessions/${sid}/duplicate`, {}, { timeout: 60000 });
              sh.close(); toast('Duplicated');
              if (sessionsLoop) sessionsLoop.kick();
              if (r && r.sessionId) go(`#/s/${encodeURIComponent(r.sessionId)}`, 'push');
            });
            return;
          }
          if (act === 'branch') {
            await run(async () => {
              const r = await api('POST', `/sessions/${sid}/branch`, {}, { timeout: 60000 });
              sh.close(); toast('Branched: a copy beside it');
              if (sessionsLoop) sessionsLoop.kick();
              if (r && r.sessionId) go(`#/s/${encodeURIComponent(r.sessionId)}`, 'push');
            });
            return;
          }
          if (act === 'queue') { sh.close(true); openQueue(); return; }
          if (act === 'sclose') { sh.close(); closeWindow(); }
        },
        async onChange(e) {
          const pk = e.target.closest('[data-act="park"]');
          if (pk) {
            pk.disabled = true;
            try {
              await api('POST', `/sessions/${sid}/park`, { on: pk.checked });
              if (meta) meta.parked = pk.checked;
              { const x = (data.sessions || []).find((y) => y.id === id); if (x) x.parked = pk.checked; }
              paintHeader(); paintNext(); if (sessionsLoop) sessionsLoop.kick();
              toast(pk.checked ? 'Parked: → skips it' : 'Back in the list');
            } catch (err) { pk.checked = !pk.checked; toast(err.offline ? 'Can\'t reach your computers' : err.message, 'err'); }
            pk.disabled = false;
            return;
          }
          const sw = e.target.closest('[data-act="awake"]');
          if (!sw) return;
          sw.disabled = true;
          try {
            await api('POST', `/sessions/${sid}/keep-awake`, { on: sw.checked });
            if (meta) meta.keepAwake = sw.checked;
            toast(sw.checked ? 'Kept awake' : 'Sleeps when idle again');
          } catch (err) { sw.checked = !sw.checked; toast(err.offline ? 'Can\'t reach your computers' : err.message, 'err'); }
          sw.disabled = false;
        },
      });
    }
    el.addEventListener('click', (e) => { if (e.target.closest('[data-act="svmore"]')) openMore(); else if (e.target.closest('[data-act="svfind"]')) openFind(); else if (e.target.closest('[data-act="brpick"]')) openBranches(); else if (e.target.closest('[data-act="qopen"]')) openQueue(); });

    return {
      el,
      onViewport() { if (tab === 'chat' && atBottom) chatScroll.scrollTop = chatScroll.scrollHeight; },
      onFind() { if (meta ? meta.claude : chat.claude) openFind(); },
      mounted() {
        unwatch = watchBars(el);
        if (findGo && findGo.id === id) atBottom = false;
        box.value = lsGet(draftKey) || '';
        grow();
        subs.add(onSessions);
        setTab(meta && !(meta.claude || meta.chat) ? 'screen' : 'chat');
        paintWrap();
        paintHeader();
        if (sessionsLoop) sessionsLoop.kick();
      },
      destroy() {
        subs.delete(onSessions);
        shots.filter((x) => !x.keep).forEach(dropVideo); // (Send already pressed: it finishes and sends behind this screen)
        if (chatLoop) chatLoop.stop();
        if (screenLoop) screenLoop.stop();
        if (qLoop) qLoop.stop();
        clearTimeout(draftTimer);
        lsSet(draftKey, box.value);
        if (rec) { const r = rec; rec = null; micOff(r); micDrop(r); if (r.live) micSafe.lost(r); else micSafe.forget(r); } // (left mid-recording: written down, into the next box)
        if (micLostHook === onMicLost) micLostHook = null;
        micSafe.clearSink(micSink);
        micRelease(mic);
        clearInterval(warmTick); document.removeEventListener('visibilitychange', onVis);
        sayer.end('left'); sayer.offPaint(paintSay); clearInterval(sayTick); document.removeEventListener('visibilitychange', sayWarm);
        for (const p of shots) URL.revokeObjectURL(p.url);
        unwatch();
      },
    };
  }


  // ======================================================================================
  // Folders
  // ======================================================================================
  // Hold a folder's name: Rename (owner 24 Dec 2026), in the list and on the folder's own page. Mum's keeps its name (f.fixed).
  const heldFolder = (id) => { const f = (data.folders || []).find((x) => x.id === id); return f && !f.fixed ? { id: f.id, title: f.name } : null; };
  const folderNamed = (id, name) => { const f = (data.folders || []).find((x) => x.id === id); if (!f) return; for (const s of data.sessions || []) if (s.folder === f.name) s.folder = name; f.name = name; };
  function FoldersView() {
    const el = screenEl('folders', `
      <header class="topbar">
        <div class="brandrow"><h1>Folders</h1><button class="ibtn" data-act="newfolder" data-feat="newfolder" aria-label="New folder">${I.plus}</button>${connPill()}</div>
        <div class="offline-slot">${offlineBanner()}</div>
      </header>
      <div class="scroll can-stale"><div class="body"></div></div>
      ${tabbar('folders')}`);
    const body = $('.body', el);
    let unwatch = () => {};
    let fl = null;
    function render() {
      if (!data.folders) { body.innerHTML = '<div class="glabel">&nbsp;</div><div class="list"><div class="skel"></div><div class="skel"></div><div class="skel"></div><div class="skel"></div></div>'; return; }
      if (!data.folders.length) { body.innerHTML = `<div class="empty"><b>No folders yet</b>Folders you use in FoxyMind show up here.${has('newfolder') ? '<button class="btn secondary" data-act="newfolder">New folder</button>' : ''}</div>`; return; }
      // Sub-folders are a drop-down of their folder (owner 25 Dec 2026), as in the Mac's list: only under the folder he tapped last (store.subAt) and the ones above it (owner 27 Dec 2026)
      const all = data.folders; const byId = new Map(all.map((f) => [f.id, f])); const kids = new Map(); const tops = [];
      for (const f of all) {
        let up = f.parent && byId.get(f.parent); const seen = new Set([f.id]);
        for (let x = up; x; x = x.parent && byId.get(x.parent)) { if (seen.has(x.id)) { up = null; break; } seen.add(x.id); }
        if (up) { if (!kids.has(up.id)) kids.set(up.id, []); kids.get(up.id).push(f); } else tops.push(f);
      }
      const live = (f) => !!f.open || (kids.get(f.id) || []).some(live); const fixed = (f) => !f.parent && f.pinned; // (Life; then those with a session open, sub-folders' too, owner 28 Dec 2026)
      const order = (l) => [...l.filter(fixed), ...l.filter((f) => !fixed(f) && live(f)), ...l.filter((f) => !fixed(f) && !live(f))]; // (the server's order inside each half)
      const up = new Set(); for (let x = byId.get(store.subAt); x && !up.has(x.id); x = x.parent && byId.get(x.parent)) up.add(x.id);
      const shown = (k, open) => open || (live(k) && !/^🤖/.test(k.name || '')); // (one with a session open always shows, owner 28 Dec 2026)
      const sum = (f, k) => (f[k] || 0) + (kids.get(f.id) || []).filter((x) => !shown(x, up.has(f.id))).reduce((n, x) => n + sum(x, k), 0); // (hidden sub-folders' waiting chats count on the row you see)
      const tree = (f, d) => {
        const l = order(kids.get(f.id) || []); const idle = l.some((k) => !shown(k, false)); const open = up.has(f.id); // (up = that folder and its parents)
        return row(f, d, idle, open) + l.filter((k) => shown(k, open)).map((k) => tree(k, d + 1)).join('');
      };
      const row = (f, d, idle, open) => { const blue = sum(f, 'blue'), orange = sum(f, 'orange'); return `<a class="frow${d ? ' sub' : ''}" style="--d:${Math.min(d, 3)}" data-id="${esc(f.id)}" href="#/f/${encodeURIComponent(f.id)}">
        <span class="ficon">${I.folder}</span>
        <span class="smain"><span class="stitle">${esc(f.name)}</span><span class="ssub"><span class="mtag ${f.machine === 'pc' ? 'pc' : ''}">${esc(f.machineName || (f.machine === 'pc' ? 'Windows' : 'Mac'))}</span><span class="fo">${f.sessions ? `${f.sessions} session${f.sessions === 1 ? '' : 's'}` : 'No open sessions'}</span></span></span>
        <span class="cnts">${blue ? `<span class="cnt blue"><i></i>${blue}</span>` : ''}${orange ? `<span class="cnt orange"><i></i>${orange}</span>` : ''}</span>${idle ? `<button type="button" class="subfold${open ? ' open' : ''}" data-subfold="${esc(f.id)}" aria-expanded="${open}" aria-label="${open ? 'Hide' : 'Show'} sub-folders">${I.chev}</button>` : I.chev}</a>`; };
      body.innerHTML = `<div class="glabel">${data.folders.length} folder${data.folders.length === 1 ? '' : 's'}</div><div class="list">${order(tops).map((f) => tree(f, 0)).join('')}</div>`;
    }
    async function fetchFolders() {
      const r = await api('GET', '/folders');
      data.folders = Array.isArray(r.folders) ? r.folders : [];
      render();
    }
    // + : a new project folder (in ~/Projects, or on the Desktop), then its page to start a chat in it
    function newFolder() {
      let where = 'projects'; let making = false;
      const whereRow = () => `<div class="mlab">Where</div><div class="mrow">${[['projects', 'Projects'], ['desktop', 'Desktop']].map(([k, l]) => `<button type="button" data-where="${k}" class="${k === where ? 'on' : ''}" aria-pressed="${k === where}">${l}</button>`).join('')}</div>`;
      const sh = sheet({
        title: 'New folder', sub: 'For a new project, on your computers too',
        html: `<form class="rename"><input class="rin" type="text" maxlength="80" placeholder="Project name" aria-label="Folder name" enterkeyhint="done" autocomplete="off" autocapitalize="off" spellcheck="false"><div class="mpick fwhere">${whereRow()}</div><p class="ferr small" hidden></p><button type="submit" class="btn primary">Make folder</button></form>`,
        onClick(e) { const w = e.target.closest('[data-where]'); if (w && !making) { where = w.dataset.where; $('.fwhere', sh.body).innerHTML = whereRow(); } },
      });
      const f = $('form', sh.body); const inp = $('.rin', sh.body); const err = $('.ferr', sh.body); const btn = $('button[type="submit"]', sh.body);
      setTimeout(() => inp.focus(), 60);
      inp.addEventListener('input', () => { err.hidden = true; });
      f.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const name = inp.value.trim();
        if (!name) { inp.focus(); return; }
        if (making) return;
        making = true; btn.innerHTML = '<span class="spin"></span>Making…';
        try {
          const r = await api('POST', '/folders', { name, where }, { timeout: 30000 });
          data.folders = null; // (its page reads the list again, with the new folder in it)
          sh.close(); toast(r.existing ? 'That folder was already here' : `Made ${r.name}`);
          go(`#/f/${encodeURIComponent(r.folderId)}`, 'push');
        } catch (e2) {
          making = false; btn.textContent = 'Make folder';
          err.textContent = e2.offline ? 'Can\'t reach your computers' : e2.message; err.hidden = false; inp.focus();
        }
      });
    }
    // Opened sub-folders close again 10 s after his last touch here (owner 27 Dec 2026), as in the Mac's list; not under his finger
    let subUsed = Date.now(); let subT = null; let down = false; const used = () => { subUsed = Date.now(); };
    body.addEventListener('touchstart', () => { down = true; used(); }, { passive: true }); for (const k of ['touchend', 'touchcancel']) body.addEventListener(k, (e) => { down = e.touches.length > 0; used(); }, { passive: true }); el.addEventListener('scroll', used, { capture: true, passive: true });
    document.addEventListener('visibilitychange', used);
    body.addEventListener('click', (e) => { used(); const b = e.target.closest('[data-subfold]'); if (!b) { const r = e.target.closest('a.frow[data-id]'); if (r) { store.subAt = r.dataset.id; save(); } return; } e.preventDefault(); e.stopImmediatePropagation(); const k = b.dataset.subfold; const f = (data.folders || []).find((x) => x.id === k); store.subAt = b.classList.contains('open') ? (f && f.parent) || '' : k; save(); render(); });
    body.addEventListener('click', (e) => { const a = e.target.closest('a.frow'); if (a) { e.preventDefault(); go(a.getAttribute('href'), 'push'); } });
    holdRename(body, 'a.frow', (a) => heldFolder(a.dataset.id), (s, name) => { folderNamed(s.id, name); render(); if (fl) fl.kick(); }, 'folders');
    el.addEventListener('click', (e) => { if (e.target.closest('[data-act="newfolder"]')) newFolder(); });
    return {
      el,
      mounted() { unwatch = watchBars(el); paintFeatures(el); render(); fl = loop(fetchFolders, 10000); subUsed = Date.now();
        subT = setInterval(() => { if (!store.subAt || down || curSheet || document.hidden || Date.now() - subUsed < 10000) return; store.subAt = ''; save(); render(); }, 500); },
      destroy() { clearInterval(subT); document.removeEventListener('visibilitychange', used); if (fl) fl.stop(); unwatch(); },
    };
  }

  function FolderView(fid) {
    const f0 = (data.folders || []).find((f) => f.id === fid);
    const el = screenEl('folder', `
      <header class="topbar">
        <div class="navrow">
          <button class="back" data-act="back" aria-label="Back to folders">${I.back}</button>
          <div class="ttl"><div class="t1">${esc(f0 ? f0.name : 'Folder')}</div><div class="t2">${f0 ? esc(f0.machineName || '') : ''}</div></div>
          ${connPill()}
        </div>
        <div class="offline-slot">${offlineBanner()}</div>
      </header>
      <div class="scroll can-stale">
        <div class="fhead"><button class="btn primary" data-act="new">${I.plus}New Claude chat</button></div>
        <div class="fpick">${pickerHtml(newChat().model, newChat().effort)}</div>
        <div class="kinds" data-feat="newkinds"><div class="mlab">Or start</div><div class="krow">
          <button type="button" class="kbtn" data-kind="codex">${I.k_codex}<span>Codex</span></button>
          ${CLAUDE_ONLY ? '' : `<button type="button" class="kbtn" data-kind="grok">${I.k_grok}<span>Grok</span></button>
          <button type="button" class="kbtn" data-kind="shell">${I.k_term}<span>Terminal</span></button>`}
        </div></div>
        <p class="fpath">${f0 && f0.path ? esc(f0.path) : ''}</p>
        <div class="chats"></div>
      </div>
      ${tabbar('folders')}`);
    const chatsEl = $('.chats', el);
    const newBtn = $('[data-act="new"]', el);
    let unwatch = () => {};
    let busy = false;
    let chats = null;
    const start = newChat(); // what the new chat opens on (Opus 5.5 at medium each time, unless picked here)

    function render(r) {
      if (!r) { chatsEl.innerHTML = '<div class="glabel">Resume a chat</div><div class="list"><div class="skel"></div><div class="skel"></div><div class="skel"></div></div>'; return; }
      const missing = Array.isArray(r.missing) && r.missing.length
        ? `<p class="note">${I.warn}${esc(r.missing.join(' and '))} didn't answer, so ${r.missing.length > 1 ? 'their' : 'its'} chats aren't listed.</p>` : '';
      const list = r.chats || [];
      if (!list.length) { chatsEl.innerHTML = `<div class="glabel">Resume a chat</div>${missing}<div class="empty" style="margin-top:30px">No earlier chats in this folder.</div>`; return; }
      const row = (c) => {
        const title = c.title || c.prompt || 'Untitled chat';
        const last = c.title && c.prompt && c.prompt !== c.title ? `<span class="last">Last: ${esc(c.prompt)}</span>` : '';
        return `<button class="crow" style="width:100%;text-align:left" data-chat="${esc(c.id)}" data-machine="${esc(c.machine || '')}" ${c.pane ? `data-pane="${esc(c.pane)}"` : ''}>
          <span class="smain"><span class="stitle">${esc(title)}</span>${last}
          <span class="meta">${c.mtime ? `<span>${esc(age(c.mtime))} ago</span>` : ''}${c.size ? `<span>· ${esc(bytes(c.size))}</span>` : ''}<span class="mtag ${c.machine === 'pc' ? 'pc' : ''}">${esc(c.machineName || (c.machine === 'pc' ? 'Windows' : 'Mac'))}</span>${c.pane ? '<span class="openpill">Open</span>' : ''}</span></span>${I.chev}</button>`;
      };
      chatsEl.innerHTML = `<div class="glabel">Resume a chat <span class="n">· ${list.length}</span></div>${missing}<div class="list">${list.map(row).join('')}</div>`;
    }

    holdRename($('.navrow', el), '.ttl', () => heldFolder(fid), (s, name) => { folderNamed(s.id, name); $('.t1', el).textContent = name; }, 'folders');
    async function load() {
      try {
        if (!data.folders) { const fr = await api('GET', '/folders'); data.folders = fr.folders || []; }
        const f = data.folders.find((x) => x.id === fid);
        if (f) {
          $('.t1', el).textContent = f.name;
          $('.t2', el).textContent = `${f.machineName || ''}${f.sessions ? ` · ${f.sessions} open` : ''}`;
          $('.fpath', el).textContent = f.path || '';
        }
        chats = await api('GET', `/folders/${encodeURIComponent(fid)}/chats`);
        render(chats);
      } catch (e) {
        if (!chats) chatsEl.innerHTML = `<div class="empty"><b>Couldn't load chats</b>${esc(e.message)}<button class="btn secondary" data-act="reload">Try again</button></div>`;
      }
    }

    el.addEventListener('click', async (e) => {
      if (e.target.closest('[data-act="back"]')) { if (prevHash === '#/folders') back('#/folders'); else go('#/folders', 'pop'); return; }
      if (e.target.closest('[data-act="reload"]')) { render(null); load(); return; }
      if (busy) return;
      const pk = e.target.closest('.fpick button');
      if (pk) {
        if (pk.dataset.model) start.model = pk.dataset.model; else start.effort = pk.dataset.effort;
        $('.fpick', el).innerHTML = pickerHtml(start.model, start.effort);
        return;
      }
      const kb = e.target.closest('.kbtn');
      if (kb) {
        busy = true;
        const label = $('span', kb).textContent;
        kb.classList.add('busy'); $('span', kb).textContent = 'Starting…';
        try {
          const r = await api('POST', `/folders/${encodeURIComponent(fid)}/new`, { provider: kb.dataset.kind }, { timeout: 60000 });
          go(`#/s/${encodeURIComponent(r.sessionId)}`, 'push');
        } catch (err) {
          toast(err.offline ? 'Can\'t reach your computers' : `Couldn't start: ${err.message}`, 'err');
          kb.classList.remove('busy'); $('span', kb).textContent = label;
        }
        busy = false;
        return;
      }
      if (e.target.closest('[data-act="new"]')) {
        busy = true;
        newBtn.innerHTML = '<span class="spin"></span>Starting…';
        try {
          const r = await api('POST', `/folders/${encodeURIComponent(fid)}/new`, { provider: 'claude', model: start.model, effort: start.effort }, { timeout: 60000 });
          go(`#/s/${encodeURIComponent(r.sessionId)}`, 'push');
        } catch (err) {
          toast(err.offline ? 'Can\'t reach your computers' : `Couldn't start: ${err.message}`, 'err');
          newBtn.innerHTML = `${I.plus}New Claude chat`;
        }
        busy = false;
        return;
      }
      const row = e.target.closest('.crow');
      if (!row) return;
      if (row.dataset.pane) { go(`#/s/${encodeURIComponent(row.dataset.pane)}`, 'push'); return; }
      busy = true;
      row.style.opacity = '.55';
      try {
        const r = await api('POST', `/folders/${encodeURIComponent(fid)}/resume`, { chatId: row.dataset.chat, machine: row.dataset.machine || undefined });
        go(`#/s/${encodeURIComponent(r.sessionId)}`, 'push');
      } catch (err) {
        toast(err.offline ? 'Can\'t reach your computers' : `Couldn't resume: ${err.message}`, 'err');
        row.style.opacity = '';
      }
      busy = false;
    });

    return {
      el,
      mounted() { unwatch = watchBars(el); render(null); load(); },
      destroy() { unwatch(); },
    };
  }

  // ======================================================================================
  // Usage: the Mac's Usage panel, one hairline row per account
  // ======================================================================================
  function ubar(w, short) {
    const over = !!(w && w.resetsAt && w.resetsAt <= Date.now()); // (an old reading whose window has already reset: full again)
    const used = w && w.usedPercent != null ? (over ? 0 : Math.max(0, Math.min(100, Number(w.usedPercent)))) : null;
    const left = used == null ? null : Math.round(100 - used);
    const lvl = left == null ? '' : left <= 0 ? 'zero' : left < 10 ? 'low' : left < 25 ? 'mid' : '';
    const reset = w && w.resetsAt && !over ? `resets ${until(w.resetsAt)}` : '';
    const val = left == null ? 'Not known' : `${left}% left${reset ? ` · ${reset}` : ''}`;
    return `<div class="ubar ${lvl}"><span class="ul">${esc(short || (w && w.label) || '')}</span><span class="track"><i style="transform:scaleX(${left == null ? 0 : left / 100})"></i></span><span class="uv">${esc(val)}</span></div>`;
  }
  // usage2 (15 Dec 2026, the window's Usage panel on the phone): week fate colours, rule tags, Finish the week,
  // Fable only, Wait or buy?, Who used it, the RAM line, plan dates, and the sections in an order of his own.
  const when = (ms) => clock(ms).replace(/^Today /, '');
  const dayOf = (ms) => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });
  const endClock = (ms) => { const d = new Date(ms); const h = d.getHours(); return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${h % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')}${h < 12 ? 'am' : 'pm'}`; };
  const USAGE_SECS = { claude: 'Claude', who: 'Who used it', other: 'Other' };
  const usageOrder = () => { const o = (Array.isArray(store.usageOrder) ? store.usageOrder : []).filter((k) => USAGE_SECS[k]); return [...new Set([...o, ...Object.keys(USAGE_SECS)])]; };
  // (the window's finishNowText, from the plan the Mac worked out: lib/finishweek.js decide)
  function sharedNow(f) {
    if (f.pinned) return 'You picked it with Use, so every session is on it.';
    const d = f.decision; if (!d || !d.until) return 'Working out the plan…';
    const left = d.weekLeft == null ? '' : `, ${d.weekLeft}% left`;
    if (d.busy && d.half) return `They’re using it now, so we stay off${left}.`;
    if (d.busy && d.open) return `They’re using it: ${d.why === 'last' ? 'half' : 'most'} of this 5-hour is left for them.`;
    if (d.why === 'last') return `Last 5 hours: all of it is used${left}.`;
    if (d.half) return 'Their half of this 5-hour is left for them.';
    const need = d.need == null ? '' : `, they need about ${d.need}%`;
    if (d.why === 'even') return need ? `Paused for them${left}${need}.` : `Paused for them: week on pace${left}.`;
    return d.why === 'pace' ? `Used first${left}${need}.` : 'Waiting for its first reading.';
  }
  function finishNow(f) {
    if (f.pinned) return 'Now: you picked it with Use, so every session is on it; the plan waits.';
    if (!f.planned) return 'Now: working out the plan…';
    const d = f.decision;
    if (!d && f.weekly) return 'Now: the week is used up.';
    if (!d) return 'Now: the week is used up, so it’s an ordinary account again till its weekly reset.';
    if (!d.until || d.until <= Date.now()) return 'Now: moving on to the next step…';
    const left = d.weekLeft == null ? '' : `${d.weekLeft}% left`;
    if (d.why === 'pace') return `Now: used first${left ? `, ${left}` : ''}.`;
    if (d.why === 'even') return `Now: on pace${left ? `, ${left}` : ''}.`;
    return `Now: till ${when(d.until)}.`; // (a Mac on an older build)
  }
  function ruleTag(a) {
    if (a.shared && a.shared.on) { const d = a.shared.decision; const use = d && d.open && !d.half; return `<span class="utag fin${use ? '' : ' dim'}" title="Shared account">shared · ${use ? 'used first' : 'paused'}</span>`; }
    const f = a.finish;
    if (f && f.on) { const d = f.decision; const use = d && d.why === 'pace'; return `<span class="utag fin${use ? '' : ' dim'}" title="Finishing the week">⚑ ${use ? 'used first' : d && d.why === 'even' ? 'on pace' : 'finishing week'}</span>`; }
    const r = a.rule; if (!r) return '';
    if (r.kind === 'ends' && r.at) return `<span class="utag first">using up${a.renewsAt && a.renewsAt - Date.now() < 96 * 3600000 ? '' : ` · ends ${esc(dayOf(r.at))}`}</span>`; // (in the last 4 days the red tag says when)
    if (r.kind === 'now' && r.at) return `<span class="utag first">now till ${esc(when(r.at))}</span>`;
    if (r.kind === 'off' && r.at) return `<span class="utag skip">off till ${esc(when(r.at))}</span>`;
    if (r.kind === 'from') return `<span class="utag skip">${r.at ? `from ${esc(when(r.at))}` : 'waits'}</span>`;
    return '';
  }
  function UsageView() {
    const el = screenEl('usage', `
      <header class="topbar">
        <div class="brandrow"><h1>Usage</h1><button class="ibtn" data-act="uorder" data-feat="usage2" aria-label="Change the order">${I.more}</button><button class="ibtn" data-act="urefresh" aria-label="Refresh usage">${I.refresh}</button></div>
        <div class="subrow"><span class="uat"></span>${connPill()}</div>
        <div class="offline-slot">${offlineBanner()}</div>
      </header>
      <div class="scroll can-stale"><div class="body"></div></div>
      ${tabbar('usage')}`);
    const body = $('.body', el);
    const scroll = $('.scroll', el);
    const atEl = $('.uat', el);
    const open = new Set();
    let unwatch = () => {}; let ul = null; let rl = null; let refreshing = false; let err = null; let resetting = null; let busy = null;
    let advOpen = false; let ram = null; let who = null; let whoDays = 7; let whoErr = null;
    const canSwitch = () => !lock() && !!(data.usage && data.usage.canChange !== false);

    function row(a, p) {
      const ws = a.windows || [];
      const w5 = ws.find((w) => w.kind === 'session');
      const wk = ws.find((w) => w.kind === 'week');
      const spent = !!a.spent || ws.some((w) => w.usedPercent >= 100);
      const isOpen = open.has(a.id);
      const tags = [];
      if (a.skipped) tags.push('<span class="utag skip">Skipped</span>');
      else {
        if (a.inUse) tags.push(`<span class="utag use">in use · ${a.inUse}</span>`);
        const rt = ruleTag(a);
        if (rt) tags.push(rt);
        else if (a.usedFirst) tags.push('<span class="utag first">used first</span>');
        else if (a.next && !a.inUse) tags.push('<span class="utag nxt">next</span>');
        if (spent) tags.push('<span class="utag spent">used up</span>');
        if ((a.resets || []).some((k) => k.now)) tags.push('<span class="utag go">↻ reset now</span>');
      }
      if (a.error) tags.push('<span class="utag errt">error</span>');
      // (the window's red countdown in the last 4 days before a plan renews or ends)
      const subH = a.renewsAt ? (a.renewsAt - Date.now()) / 3600000 : -1;
      if (subH > 0 && subH < 96) tags.push(`<span class="utag spent">${subH >= 24 ? `${Math.floor(subH / 24)}d` : `${Math.max(1, Math.floor(subH))}h`} · ${a.renewGuess ? '~' : ''}${esc(endClock(a.renewsAt))}</span>`); // (owner, 26 Dec 2026: the exact time too)
      const bars = isOpen ? ws.map((w) => ubar(w, w.label)).join('') : `${w5 ? ubar(w5, '5-hour') : ''}${wk ? ubar(wk, 'Week') : ''}`;
      // (14 Nov, owner: "unable to press reset buttons": the window's Reset buttons, always shown, one per kind)
      const rbtns = (a.resets || []).map((k) => `<button class="btn-sm ureset${k.now ? ' go' : ''}${resetting === k.acct ? ' busy' : ''}" data-reset="${esc(k.acct)}" data-grant="${esc(k.grantId)}" data-what="${esc(k.what)}" data-name="${esc(a.name)}" data-why="${esc(k.why || '')}" data-now="${k.now ? 1 : 0}"${resetting ? ' disabled' : ''}>${resetting === k.acct ? 'Resetting…' : `↻ ${k.kind === 'fable' ? 'Fable' : k.now ? 'Reset now' : 'Reset'}${k.left > 1 ? ` ×${k.left}` : ''}`}</button>`).join('');
      const f = a.fate;
      const facts = [];
      if (f) facts.push(`<div class="ufact uf-${esc(f.c)}"><i></i>${f.c === 'green' ? `Week gets used up before ${f.ends ? 'the plan ends' : 'it resets'}` : `About ${f.waste}% of its week left unused when ${f.ends ? 'the plan ends' : 'it resets'}${f.c === 'yellow' ? ' (50/50)' : ''}`}</div>`);
      if (a.renewsAt) facts.push(`<div class="ufact">${a.planEnds ? 'Plan ends' : 'Renews'} ${a.renewGuess ? '~' : ''}${esc(dayOf(a.renewsAt))}</div>`);
      const rUse = (a.resets || []).filter((k) => k.endsAt).map((k) => `${k.kind === 'fable' ? 'Fable reset' : 'Reset'}: use by ${esc(dayOf(k.endsAt))}${k.why ? ` · ${k.now ? 'good time' : 'not yet'}: ${esc(k.why)}` : ''}`);
      for (const t of rUse) facts.push(`<div class="ufact">${t}</div>`);
      const fin = a.finish;
      const many = p.provider === 'claude' && p.accounts.length > 1;
      const finBox = has('finish') && (many || p.provider === 'codex') && fin && !a.skipped && (fin.on || fin.can) && canSwitch()
        ? `<label class="ufin${fin.on ? ' on' : ''}"><span class="ufin-l"><b>Finish the week</b><small>${fin.on ? `Done by ${esc(when(fin.line))}` : 'Used up gradually by the weekly reset'}</small></span><input type="checkbox" class="switch" data-fin="${esc(a.id)}" data-name="${esc(a.name)}"${fin.on ? ' checked' : ''}${busy === `fin:${a.id}` ? ' disabled' : ''}></label>${fin.on ? `<p class="ufin-now">${esc(finishNow(fin))}</p>` : ''}`
        : fin && fin.on ? `<p class="ufin-now">Finishing the week. ${esc(finishNow(fin))}</p>` : '';
      const sh = a.shared; const shOn = !!(sh && sh.on);
      const shBox = has('shared') && many && sh && !a.skipped && (shOn || sh.can) && canSwitch()
        ? `<label class="ufin${shOn ? ' on' : ''}"><span class="ufin-l"><b>Shared</b><small>${shOn ? esc(sharedNow(sh)) : 'Someone else uses it too: we only take what they leave'}</small></span><input type="checkbox" class="switch" data-shared="${esc(a.id)}" data-name="${esc(a.name)}"${shOn ? ' checked' : ''}${busy === `shared:${a.id}` ? ' disabled' : ''}></label>` : '';
      const more = isOpen ? `<div class="umore">
          ${a.error ? `<p class="uerr">${esc(a.error)}</p>` : ''}${facts.join('')}${shBox}${shOn ? '' : finBox}
          <div class="ufoot"><span>${a.updatedAt ? `Updated ${esc(age(a.updatedAt))} ago` : ''}${a.inUse ? ` · ${a.inUse} open session${a.inUse === 1 ? '' : 's'}` : ''}</span>${rbtns}
          <button class="btn-sm${a.skipped ? ' on' : ''}" data-skip="${esc(a.id)}" data-to="${a.skipped ? '0' : '1'}" data-name="${esc(a.name)}">${a.skipped ? 'Use again' : 'Skip'}</button></div></div>`
        : a.skipped || rbtns ? `<div class="umore"><div class="ufoot"><span></span>${rbtns}${a.skipped ? `<button class="btn-sm on" data-skip="${esc(a.id)}" data-to="0" data-name="${esc(a.name)}">Use again</button>` : ''}</div></div>` : '';
      return `<div class="urow${a.skipped ? ' skipped' : ''}${isOpen ? ' open' : ''}" data-acc="${esc(a.id)}">
        <button type="button" class="uhead" data-act="utoggle" aria-expanded="${isOpen}"><span class="uname"><span class="un${f ? ` uf-${esc(f.c)}` : ''}">${esc(a.name)}</span>${a.plan ? `<span class="plan">${esc(a.plan)}</span>` : ''}</span><span class="utags">${tags.join('')}</span>${I.chev}</button>
        ${bars ? `<div class="ubars">${bars}</div>` : ''}${more}</div>`;
    }
    // Wait or buy? (lib/claudeadvice.js, the window's adviceHtml): the verdict, why, and the last 7 days on a tap
    function adviceHtml(v) {
      if (!v || !has('usage2')) return '';
      const now = Date.now();
      const head = v.verdict === 'wait' && v.nextBack ? (v.nextBack > now ? `Wait ${until(v.nextBack)}` : 'No need to buy') : v.head;
      const tone = v.verdict === 'buy' ? 'buy' : v.verdict === 'wait' && v.nextBack > now ? 'wait' : 'ok';
      const days = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
      const bars = (v.days || []).map((d, i, all) => `<div class="uadv-d${d.pct == null ? ' none' : d.pct > 100 ? ' over' : ''}"><i style="height:${d.pct == null ? 0 : Math.min(100, Math.round(d.pct / 1.5))}%"></i><span>${i === all.length - 1 ? 'now' : days[new Date(d.at).getDay()]}</span></div>`).join('');
      const facts = [
        v.outWeek != null && !v.guess ? `All out: <b>${v.outWeek ? `${v.outWeek} h` : 'never'}</b> in the last 7 days` : `Every account out: <b>${v.outHours ? `${v.outHours} h` : 'none'}</b> expected in the next 7 days`,
        `Use: <b>${Math.round((v.ratio || 0) * 100)}%</b> of ${v.logins} plan${v.logins === 1 ? '' : 's'}’ size`,
        v.plan ? `${esc(v.plan.names.join(' + '))}: $${v.plan.usd}/month` : '',
        `Based on ${esc(v.basis)}${v.guess ? ' (sharper after 2 days)' : ''}`,
      ].filter(Boolean).map((x) => `<div>${x}</div>`).join('');
      return `<button type="button" class="uadv t-${tone}${advOpen ? ' open' : ''}" data-act="uadv" aria-expanded="${advOpen}">
        <span class="uadv-h"><span class="uadv-k">Wait or buy?</span><b>${esc(head)}</b>${I.chev}</span>
        ${v.line ? `<span class="uadv-l">${esc(v.line)}</span>` : ''}
        ${advOpen ? `<span class="uadv-bars">${bars}<b class="uadv-line"></b></span><span class="uadv-f">${facts}</span>` : ''}</button>`;
    }
    // Limited-time offers and when they end (lib/offers.js, the window's offersHtml)
    function offersHtml(u) {
      const now = Date.now(); const list = (u.offers || []).filter((o) => o.endsAt > now); if (!list.length) return '';
      return `<div class="uoffers">${list.map((o) => {
        const d = new Date(o.endsAt); const ms = o.endsAt - now; const h = d.getHours();
        const when = `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${dayOf(o.endsAt)}, ${h % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
        const left = ms >= 48 * 3600e3 ? `${Math.floor(ms / 86400e3)} days left` : ms >= 3600e3 ? `${Math.floor(ms / 3600e3)} h left` : `${Math.max(1, Math.floor(ms / 60e3))} min left`;
        return `<div class="uoffer${ms < 48 * 3600e3 ? ' soon' : ''}"><b>${esc(o.label)}</b><i>${left}</i><span>${o.kind === 'reset' ? 'use by' : 'ends'} ${esc(when)}${(o.not || []).length ? ` · not on ${esc(o.not.join(', '))}` : ''}</span></div>`;
      }).join('')}</div>`;
    }
    function fableBtn(u) {
      if (!has('fableonly') || !canSwitch()) return '';
      return `<button type="button" class="ufable${u.fableOnly ? ' on' : ''}" data-act="ufable"${busy === 'fable' ? ' disabled' : ''}>${u.fableOnly ? 'Fable only ✓' : 'Fable only'}</button>`;
    }
    function whoHtml() {
      if (!has('who')) return '';
      const isOpen = !!store.whoOpen;
      const pc = (n) => `${n >= 10 ? Math.round(n) : Math.round(n * 10) / 10}%`;
      const head = `<button type="button" class="glabel ugl${isOpen ? ' open' : ''}" data-act="uwho">Who used it ${I.chev}<span class="ugl-r">${who && !who.empty ? `bots ${pc(who.bots.week)} · you ${pc(who.typed.week)}` : ''}</span></button>`;
      if (!isOpen) return head;
      if (!who) return `${head}<div class="list"><div class="ltext">${whoErr ? `Couldn’t load: ${esc(whoErr)}` : 'Loading…'}</div></div>`;
      if (who.empty) return `${head}<div class="list"><div class="ltext">Nothing counted yet.</div></div>`;
      const span = who.days === 1 ? 'last 24 h' : `last ${who.days} days`;
      const max = Math.max(1, ...who.employees.map((b) => b.week));
      const item = (name, sub, v, five) => `<div class="uwho"><div class="uwho-h"><span>${esc(name)}</span><b>${pc(v)}</b></div><span class="track"><i style="transform:scaleX(${Math.min(1, v / max)})"></i></span><div class="uwho-s">${esc(sub)}${five != null ? ` · ${pc(five)} of a 5-hour, every 5 h` : ''}</div></div>`;
      const projs = who.projects.map((p) => `<div class="uwho-p"><span>${esc(p.name)}</span><small>bots ${pc(p.bots)}</small><small>you ${pc(p.typed)}</small></div>`).join('');
      return `${head}<div class="list uwholist">
        <div class="useg"><button type="button" data-days="1" class="${who.days === 1 ? 'on' : ''}">Last 24 h</button><button type="button" data-days="7" class="${who.days === 7 ? 'on' : ''}">Last 7 days</button></div>
        <p class="ufact">In the ${span}: everything used <b>${pc(who.total.week)}</b> of a Max 5x week, about <b>${pc(who.total.five)}</b> of a 5-hour every 5 hours. One full 5-hour ≈ ${pc(who.fiveShare)} of a 5x week.</p>
        ${projs ? `<div class="usu-h">Projects</div>${projs}` : ''}
        ${who.employees.length ? `<div class="usu-h">Bots and timers (nobody typing)</div>${who.employees.map((b) => item(b.name, `${b.project} · ${b.sessions} session${b.sessions === 1 ? '' : 's'}`, b.week, b.five)).join('')}` : ''}
        ${who.chats.length ? `<div class="usu-h">Your chats</div>${who.chats.map((c) => item(c.prompt, `${c.project} · ${c.machine}`, c.week, c.five)).join('')}` : ''}
        ${who.machine === 'Mac' && !who.windows ? '<p class="ufact">Windows not counted yet.</p>' : ''}
      </div>`;
    }
    function ramHtml() {
      const list = (ram && ram.length ? ram : (data.usage && data.usage.ram)) || [];
      if (!has('ram') || !list.length) return '';
      return `<div class="uram">${list.map((x) => `<span>${esc(x.name)} <b>${x.usedGB == null ? '–' : x.usedGB.toFixed(1)}</b><small>/${x.totalGB == null ? '?' : Math.round(x.totalGB)}</small></span>`).join('<i>·</i>')}<span class="ru">GB RAM used</span></div>`;
    }
    function render() {
      const u = data.usage;
      atEl.textContent = refreshing ? 'Refreshing…' : u && u.at ? `Updated ${Date.now() - u.at < 60000 ? 'just now' : `${age(u.at)} ago`}` : '';
      if (!u) {
        body.innerHTML = err ? `<div class="empty"><b>Couldn't load usage</b>${esc(err)}<button class="btn secondary" data-act="urefresh">Try again</button></div>` : '<div class="glabel">&nbsp;</div><div class="list"><div class="skel"></div><div class="skel"></div><div class="skel"></div></div>';
        return;
      }
      // (Codex: its usage only, as the window since 9 Dec; Grok stays hidden while CLAUDE_ONLY)
      const ps = (u.providers || []).filter((p) => p.accounts && p.accounts.length && (!CLAUDE_ONLY || p.provider === 'claude' || (p.provider === 'codex' && has('usage2'))));
      if (!ps.length) { body.innerHTML = '<div class="empty"><b>No accounts</b>Sign in to Claude, Codex or Grok in FoxyMind on your Mac.</div>'; return; }
      const list = (p) => `<div class="list ulist">${p.accounts.map((a) => row(a, p)).join('')}</div>`;
      const cl = ps.find((p) => p.provider === 'claude');
      const others = ps.filter((p) => p !== cl);
      const secs = {
        claude: cl ? `<div class="glabel">Claude <span class="n">· ${cl.accounts.length}</span>${fableBtn(u)}</div>${u.fableBack && has('usage2') ? `<p class="unote">Fable’s week ran out: chats are back on Opus till ${esc(when(u.fableBack.until))}.</p>` : ''}${adviceHtml(u.advice)}${list(cl)}` : '',
        who: whoHtml(),
        other: others.map((p) => `<div class="glabel">${esc(p.name || p.provider)} <span class="n">· ${p.accounts.length}</span></div>${list(p)}`).join(''),
      };
      body.innerHTML = offersHtml(u) + ramHtml() + (has('usage2') ? usageOrder() : ['claude', 'other']).map((k) => secs[k] || '').join('');
    }
    async function load() {
      try { data.usage = await api('GET', '/usage'); err = null; } catch (e) { err = e.message; }
      if (store.whoOpen && has('who')) loadWho();
      render();
    }
    async function loadWho() {
      try { who = await api('GET', `/usage/who?days=${whoDays}`, undefined, { timeout: 25000 }); whoErr = null; } catch (e) { whoErr = e.message; }
      render();
    }
    async function loadRam() {
      if (!has('ram') || document.hidden) return;
      try { const r = await api('GET', '/ram'); ram = r.ram || null; const n = $('.uram', body); if (n) n.outerHTML = ramHtml(); else render(); } catch (e) { /* the next one */ }
    }
    async function refresh() {
      if (refreshing) return;
      refreshing = true; render();
      const b = $('[data-act="urefresh"]', el); if (b) b.classList.add('spinning');
      try { data.usage = await api('POST', '/usage/refresh', {}, { timeout: 30000 }); err = null; } catch (e) { toast(e.offline ? 'Can\'t reach your computers' : `Couldn't refresh: ${e.message}`, 'err'); }
      refreshing = false; if (b) b.classList.remove('spinning');
      render();
    }
    function orderSheet() {
      const rows = () => usageOrder().map((k, i, all) => `<div class="uord"><span>${esc(USAGE_SECS[k])}</span><button type="button" class="ibtn" data-mv="${k}" data-by="-1" aria-label="Move up"${i === 0 ? ' disabled' : ''}>${I.up}</button><button type="button" class="ibtn" data-mv="${k}" data-by="1" aria-label="Move down"${i === all.length - 1 ? ' disabled' : ''}>${I.down}</button></div>`).join('');
      sheet({
        title: 'Order', sub: 'Top to bottom on this phone', html: rows(),
        onClick(e, sh) {
          const b = e.target.closest('[data-mv]'); if (!b) return;
          const o = usageOrder(); const i = o.indexOf(b.dataset.mv); const j = i + Number(b.dataset.by);
          if (j < 0 || j >= o.length) return;
          [o[i], o[j]] = [o[j], o[i]]; store.usageOrder = o; save();
          sh.set('Order', rows(), 'Top to bottom on this phone'); render();
        },
      });
    }
    el.addEventListener('change', async (e) => {
      const si = e.target.closest('[data-shared]');
      if (si && !busy) {
        const on = si.checked; const name = si.dataset.name; busy = `shared:${si.dataset.shared}`; si.disabled = true;
        try {
          const r = await api('POST', '/usage/shared', { accountId: si.dataset.shared, on }, { timeout: 30000 });
          if (r.usage) data.usage = r.usage; else await load();
          toast(on ? `${name}: shared` : `${name}: not shared`);
        } catch (er) { si.checked = !on; toast(er.offline ? 'Can’t reach your computers' : er.message, 'err'); }
        busy = null; render(); return;
      }
      const fi = e.target.closest('[data-fin]');
      if (!fi || busy) return;
      const on = fi.checked; const name = fi.dataset.name;
      busy = `fin:${fi.dataset.fin}`; fi.disabled = true;
      try {
        const r = await api('POST', '/usage/finish', { accountId: fi.dataset.fin, on }, { timeout: 30000 });
        if (r.usage) data.usage = r.usage; else await load();
        toast(on ? `${name}: finishing the week` : `${name}: back to its rules`);
      } catch (er) { fi.checked = !on; toast(er.offline ? 'Can’t reach your computers' : er.message, 'err'); }
      busy = null; render();
    });
    el.addEventListener('click', async (e) => {
      if (e.target.closest('[data-act="urefresh"]')) { refresh(); return; }
      if (e.target.closest('[data-act="uorder"]')) { orderSheet(); return; }
      if (e.target.closest('[data-act="uadv"]')) { advOpen = !advOpen; render(); return; }
      if (e.target.closest('[data-act="uwho"]')) { store.whoOpen = !store.whoOpen; save(); render(); if (store.whoOpen) loadWho(); return; }
      const dd = e.target.closest('.useg [data-days]');
      if (dd) { whoDays = Number(dd.dataset.days); if (who) who.days = whoDays; render(); loadWho(); return; }
      if (e.target.closest('[data-act="ufable"]')) {
        if (busy) return;
        const on = !(data.usage && data.usage.fableOnly);
        if (on && !window.confirm('Start every session (yours and Claude-started) on Fable 5.2 medium, until you turn it off?')) return;
        busy = 'fable'; render();
        try {
          const r = await api('POST', '/usage/fable', { on }, { timeout: 30000 });
          if (r.usage) data.usage = r.usage; else if (data.usage) data.usage.fableOnly = on;
          toast(on ? 'Fable only: every session starts on Fable 5.2 medium' : 'Fable only off');
        } catch (er) { toast(er.offline ? 'Can’t reach your computers' : er.message, 'err'); }
        busy = null; render();
        return;
      }
      const rb = e.target.closest('[data-reset]');
      if (rb) {
        if (resetting) return;
        const d = rb.dataset;
        const why = d.why ? `${d.now === '1' ? 'Good time' : 'Better to wait'}: ${d.why}.

` : '';
        if (!window.confirm(`${why}Refill ${d.what} on ${d.name} now? It can't be undone.`)) return;
        resetting = d.reset; render();
        try {
          const r = await api('POST', '/usage/reset', { accountId: d.reset, grantId: d.grant || undefined }, { timeout: 70000 });
          if (r.usage) data.usage = r.usage;
          toast(r.message || (r.ok ? 'Limits reset' : 'Couldn’t reset'), r.ok ? undefined : 'err');
        } catch (er) { toast(er.offline ? 'Can’t reach your computers' : `Couldn't reset: ${er.message}`, 'err'); }
        resetting = null; render();
        return;
      }
      const sk = e.target.closest('[data-skip]');
      if (sk) {
        const skip = sk.dataset.to === '1';
        if (skip && !window.confirm(`Skip ${sk.dataset.name}? FoxyMind stops using it and moves its sessions to other accounts.`)) return;
        sk.disabled = true;
        try {
          await api('POST', `/accounts/${encodeURIComponent(sk.dataset.skip)}/skip`, { skip });
          const a = ((data.usage && data.usage.providers) || []).flatMap((p) => p.accounts || []).find((x) => x.id === sk.dataset.skip);
          if (a) a.skipped = skip;
          toast(skip ? `${sk.dataset.name} is skipped` : `${sk.dataset.name} is used again`);
          render();
          setTimeout(load, 1500);
        } catch (er) { sk.disabled = false; toast(er.offline ? 'Can\'t reach your computers' : er.message, 'err'); }
        return;
      }
      const h = e.target.closest('[data-act="utoggle"]');
      if (h) { const id = h.closest('.urow').dataset.acc; if (open.has(id)) open.delete(id); else open.add(id); render(); }
    });
    let pullStart = null;
    scroll.addEventListener('touchstart', (e) => { pullStart = scroll.scrollTop <= 0 ? e.touches[0].clientY : null; }, { passive: true });
    scroll.addEventListener('touchend', (e) => {
      if (pullStart == null) return;
      const dy = (e.changedTouches[0] ? e.changedTouches[0].clientY : 0) - pullStart;
      pullStart = null;
      if (dy > 90) refresh();
    }, { passive: true });
    return {
      el,
      mounted() { unwatch = watchBars(el); render(); ul = loop(load, 60000); rl = loop(loadRam, 10000); },
      destroy() { if (ul) ul.stop(); if (rl) rl.stop(); unwatch(); },
      onHello() { paintFeatures(el); render(); },
    };
  }

  // ======================================================================================
  // Settings
  // ======================================================================================
  function urlBase64ToUint8Array(b64) {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  function SettingsView() {
    const el = screenEl('settings', `
      <header class="topbar">
        <div class="brandrow"><h1>Settings</h1>${connPill()}</div>
        <div class="offline-slot">${offlineBanner()}</div>
      </header>
      <div class="scroll"><div class="body"></div></div>
      ${tabbar('settings')}`);
    const body = $('.body', el);
    let unwatch = () => {};
    let localSub = null;
    let busy = '';
    let pcode = null; // (a short pair code for another screen: { code, expiresAt })

    function notifSection() {
      const h = data.hello;
      const dev = (h && h.device) || {};
      const nt = Object.assign({ captcha: true }, dev.notify || { blue: true, ask: true, away: false });
      let inner = '';
      let foot = 'Get a notification when a session turns blue and needs you.';
      if (isIOS && !isStandalone()) {
        inner = `<div class="ltext">Your iPhone only sends notifications to the <b>Home Screen app</b>. Open FoxyMind from your Home Screen to turn them on.</div>`;
      } else if (!pushSupported()) {
        inner = '<div class="ltext">This browser can\'t show notifications.</div>';
      } else if (Notification.permission === 'denied') {
        inner = '<div class="ltext">Notifications are blocked. Turn them on in <b>Settings → Notifications → FoxyMind</b>, then come back.</div>';
      } else {
        const on = !!(dev.push && localSub && Notification.permission === 'granted');
        if (!on) {
          inner = `<button class="lrow btnrow-l" style="width:100%" data-act="push-on">${busy === 'on' ? '<span class="spin" style="width:16px;height:16px;border-width:2px"></span>' : ''}Turn on notifications</button>`;
        } else {
          const sw = (k, label, sub) => `<label class="lrow"><span class="grow">${label}${sub ? `<small>${sub}</small>` : ''}</span><input type="checkbox" class="switch" data-nt="${k}"${nt[k] ? ' checked' : ''}></label>`;
          inner = sw('blue', 'A session is waiting for me')
            + sw('ask', 'Claude asks me something')
            + sw('away', 'Only when I\'m away from the Mac', 'Quiet while you\'re using the Mac')
            + (has('captcha') ? sw('captcha', 'A robot check needs me', 'Any computer, even while you\'re at the Mac') : '')
            + `<button class="lrow btnrow-l" style="width:100%" data-act="push-test">${busy === 'test' ? 'Sending…' : 'Send a test'}</button>`
            + `<button class="lrow danger" style="width:100%" data-act="push-off">Turn off on this phone</button>`;
          foot = 'One notification per session; tap it to open that session.';
        }
      }
      return `<div class="glabel">Notifications</div><div class="list">${inner}</div><p class="gfoot">${foot}</p>`;
    }
    function connSection() {
      const h = data.hello;
      let host = '';
      try { host = currentBase() ? new URL(currentBase()).host : ''; } catch (e) { host = currentBase() || ''; }
      const machines = (h && Array.isArray(h.machines)) ? h.machines : [];
      const state = conn.state === 'online' ? 'Online' : conn.state === 'offline' ? 'Offline' : conn.state === 'reconnecting' ? 'Reconnecting…' : 'Checking…';
      // the Mac's row shows this phone's link to it; other computers show what the Mac says about them
      const isMac = (m) => m.id === 'mac' || m.name === (store.macName || 'Mac');
      // (with the Computers section, this one only shows the phone's own link to the Mac)
      const rows = machines.length && !has('machines') ? machines : [{ id: 'mac', name: store.macName || 'Mac' }];
      // two ways in: this phone's own link to each computer (the one in use, and the other as it last answered)
      const ways = baseOf('pc') && !store.devBase ? ['mac', 'pc'].filter(baseOf).map((r) => {
        const used = routeNow() === r; const reach = conn.reach ? conn.reach[r] : undefined;
        const on = used ? conn.state === 'online' : reach === true;
        const val = used ? (conn.state === 'online' ? 'In use' : state) : reach === true ? 'Ready' : reach === false ? 'Can\'t be reached' : 'Standing by';
        return `<div class="lrow"><span class="mdot${on ? ' on' : ''}"></span><span class="grow">Through ${esc(r === 'pc' ? store.pcName || 'Windows' : store.macName || 'Mac')}</span><span class="val">${val}</span></div>`;
      }).join('') : null;
      return `<div class="glabel">Connection</div><div class="list">
        ${ways != null ? ways : rows.map((m) => {
          const on = isMac(m) ? conn.state === 'online' : !!m.online;
          const val = isMac(m) ? state : (m.online ? 'Online' : 'Off or asleep');
          return `<div class="lrow"><span class="mdot${on ? ' on' : ''}"></span><span class="grow">${esc(m.name)}</span><span class="val">${val}</span></div>`;
        }).join('')}
        <div class="lrow"><span class="grow">Last seen</span><span class="val">${store.lastSeen ? (Date.now() - store.lastSeen < 10000 ? 'Just now' : `${age(store.lastSeen)} ago`) : 'Never'}</span></div>
        <div class="lrow"><span class="grow">Address</span><span class="val" style="font-size:13px">${esc(host || 'Not found yet')}</span></div>
        ${h && h.build ? `<div class="lrow"><span class="grow">FoxyMind build</span><span class="val">${esc(h.build)}</span></div>` : ''}
      </div>`;
    }
    function computersSection() {
      if (!has('machines')) return '';
      const ms = data.machines ? data.machines.machines : null;
      if (!ms) return '<div class="glabel">Computers</div><div class="list"><div class="skel"></div><div class="skel"></div></div>';
      const rows = ms.map((m) => {
        const st = machineState(m);
        const bits = [st.word];
        if (m.online && !m.asleep) {
          if (m.cpu != null) bits.push(`CPU ${Math.round(m.cpu)}%`);
          if (m.freeGB != null) bits.push(`${Number(m.freeGB).toFixed(1)} GB free`);
        }
        if (m.note && !(m.online && !m.asleep)) bits.splice(0, 1, m.note.replace(/\.$/, ''));
        const n = m.sessions != null ? `${m.sessions} session${m.sessions === 1 ? '' : 's'}` : '';
        const wake = m.id === 'pc' && (m.asleep || !m.online) ? '<button class="btn-sm" data-act="pcwake">Wake</button>' : '';
        return `<div class="lrow"><span class="mdot ${st.cls}"></span><span class="grow">${esc(m.name || (m.id === 'pc' ? 'Windows' : 'Mac'))}<small>${esc(bits.join(' · '))}</small></span>${wake || `<span class="val">${esc(n)}</span>`}</div>`;
      }).join('');
      return `<div class="glabel">Computers</div>${movingLine()}<div class="list">${rows}

        <div class="lrow everyrow"><span class="grow">Everything on</span>${everythingSeg()}</div></div>
        <p class="gfoot">Everything on moves every session to one computer and keeps new ones there.</p>`;
    }
    function render() {
      body.innerHTML = `${notifSection()}${computersSection()}${connSection()}
        ${has('paircode') ? `<div class="glabel">Other screens</div>
        <div class="list">${pcode && pcode.expiresAt > Date.now() ? `<div class="lrow pcoderow"><span class="grow"><span class="pcode">${esc(pcode.code)}</span><small>On the other screen, open <b>nightmewfoxy.github.io/foxymind-phone</b> and type this code. Works once, until ${esc(clock(pcode.expiresAt))}.</small></span></div>` : ''}
          <button class="lrow btnrow-l" style="width:100%" data-act="paircode">${busy === 'code' ? 'Getting a code…' : pcode ? 'Get a new code' : 'Pair another screen'}</button></div>
        <p class="gfoot">For your car, a tablet or any browser: type a short code there instead of a link.</p>` : ''}
        <div class="glabel">This phone</div>
        <div class="list"><button class="lrow danger" style="width:100%" data-act="unpair">Unpair this phone</button></div>
        <p class="gfoot">Unpairing removes this phone from FoxyMind. You'll need a new pair link to use it again.</p>
        <p class="ver">FoxyMind Phone ${APP_VERSION}${store.devBase ? ' · dev server' : ''}</p>`;
    }
    async function refresh() {
      try {
        setHello(await api('GET', '/hello'));
        if (machinesLoop) machinesLoop.kick();
      } catch (e) { /* offline: show what we have */ }
      if (pushSupported()) {
        try { const reg = await navigator.serviceWorker.getRegistration(); localSub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null; } catch (e) { localSub = null; }
      }
      render();
    }

    async function pushOn() {
      // the permission prompt must come straight from the tap (iOS)
      let perm;
      try { perm = await Notification.requestPermission(); } catch (e) { perm = Notification.permission; }
      if (perm !== 'granted') { toast(perm === 'denied' ? 'Notifications are blocked for FoxyMind' : 'Notifications not allowed', 'err'); render(); return; }
      busy = 'on'; render();
      try {
        const h = data.hello || await api('GET', '/hello');
        data.hello = h;
        if (!h.vapidPublicKey) throw new Error('The Mac has no notification key yet');
        const reg = await navigator.serviceWorker.ready;
        const key = urlBase64ToUint8Array(h.vapidPublicKey);
        let sub = await reg.pushManager.getSubscription();
        if (sub && sub.options && sub.options.applicationServerKey) {
          const cur = new Uint8Array(sub.options.applicationServerKey);
          if (cur.length !== key.length || cur.some((b, i) => b !== key[i])) { await sub.unsubscribe(); sub = null; }
        }
        if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        await api('POST', '/push', { subscription: sub.toJSON() });
        localSub = sub;
        if (data.hello.device) data.hello.device.push = true; else data.hello.device = { push: true, notify: { blue: true, ask: true, away: false } };
        toast('Notifications are on');
      } catch (e) {
        toast(`Couldn't turn on notifications: ${e.message}`, 'err');
      }
      busy = ''; render();
    }

    let everyBusy = false;
    body.addEventListener('click', async (e) => {
      const ev = e.target.closest('[data-every]');
      if (ev && !everyBusy) {
        everyBusy = true; busy = 'every';
        $$('[data-every]', body).forEach((x) => x.classList.toggle('on', x === ev));
        await setEverything(ev.dataset.every, () => { everyBusy = false; busy = ''; render(); });
        return;
      }
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'pcwake') { wakePc(b); return; }
      if (act === 'mvstop') { stopMoving(b); return; }
      if (act === 'push-on') { pushOn(); return; }
      if (act === 'paircode') {
        if (busy) return;
        busy = 'code'; render();
        try { pcode = await api('POST', '/paircode'); } catch (err) { toast(`Couldn't get a code: ${err.message}`, 'err'); }
        busy = ''; render();
        const pr = $('.pcoderow', body); if (pr && pr.scrollIntoView) pr.scrollIntoView({ block: 'center', behavior: 'smooth' });
        return;
      }
      if (act === 'push-test') {
        busy = 'test'; render();
        try { const r = await api('POST', '/push/test'); toast(r && r.sent ? 'Test sent. It should arrive in a moment.' : 'The Mac has no phone to send to. Turn notifications off and on again.', r && r.sent ? '' : 'err'); } catch (err) { toast(`Test failed: ${err.message}`, 'err'); }
        busy = ''; render();
        return;
      }
      if (act === 'push-off') {
        try {
          await api('DELETE', '/push');
          if (localSub) { try { await localSub.unsubscribe(); } catch (err) { /* ignore */ } }
          localSub = null;
          if (data.hello && data.hello.device) data.hello.device.push = false;
          toast('Notifications are off on this phone');
        } catch (err) { toast(`Couldn't turn off: ${err.message}`, 'err'); }
        render();
        return;
      }
      if (act === 'unpair') {
        if (!window.confirm('Unpair this phone? You\'ll need a new pair link to use it again.')) return;
        try { await api('POST', '/unpair'); } catch (err) { if (!err.offline && err.status !== 401) { toast(`Couldn't unpair: ${err.message}`, 'err'); return; } }
        try { const reg = await navigator.serviceWorker.getRegistration(); const s = reg && await reg.pushManager.getSubscription(); if (s) await s.unsubscribe(); } catch (err) { /* ignore */ }
        stopGlobal();
        const devBase = store.devBase; const ntfy = store.ntfy;
        store = {};
        if (devBase) store.devBase = devBase;
        if (ntfy) store.ntfy = ntfy;
        try { Object.keys(localStorage).filter((k) => k.startsWith(LS)).forEach((k) => localStorage.removeItem(k)); } catch (err) { /* ignore */ }
        save();
        toast('This phone is unpaired');
        go('#/');
      }
    });
    body.addEventListener('change', async (e) => {
      const s = e.target.closest('[data-nt]');
      if (!s) return;
      const nt = Object.assign({ blue: true, ask: true, away: false, captcha: true }, (data.hello && data.hello.device && data.hello.device.notify) || {});
      nt[s.dataset.nt] = s.checked;
      s.disabled = true;
      try {
        const r = await api('POST', '/notify', nt);
        if (data.hello && data.hello.device) data.hello.device.notify = (r && r.notify) || nt;
      } catch (err) { s.checked = !s.checked; toast(`Couldn't save: ${err.message}`, 'err'); }
      s.disabled = false;
    });

    const tick = setInterval(() => { if (!busy && !body.contains(document.activeElement)) render(); }, 10000);
    const onData = (what) => { if (what === 'machines' && !busy) render(); };
    return {
      el,
      mounted() { unwatch = watchBars(el); render(); refresh(); subs.add(onData); },
      onHello() { if (!busy) render(); },
      destroy() { clearInterval(tick); unwatch(); subs.delete(onData); },

    };
  }

  // ======================================================================================
  // A robot check (owner 8 Oct 2026: "for captchas on windows … access it in foxymind ios to solve the captcha"):
  // the tab live (a picture of the part shown, a few times a second); one finger is the mouse there (tap, or drag a
  // slider: every point goes with its own timing, so the page sees his real movement), two fingers move and zoom the
  // picture. Typing goes into whatever he tapped. Nothing is ever clicked for him (lib/captchaview.js).
  // 22 Dec 2026 (owner: "the robot check when using FoxyMind iOS should be below 50ms"): the Mac window's two ways, ported
  // (public/puzzle.js). (1) A live line (WebSocket /phone/api/captcha-live, feature 'captchalive'): pictures pushed, every
  // move of his finger sent at once. (2) The picture ahead (puzzle-predict.js, a copy of the Mac's): what he holds is drawn
  // where his finger has taken it, each real picture corrects it, not sure = the plain real picture. It only draws: nothing
  // is ever sent that his finger did not do. An older computer, a dropped line or no video decoder = the old way (a picture
  // asked for at a time, moves in 50 ms pieces), which stays as it was.
  // ======================================================================================
  function CaptchaView(machine, cid) {
    const base = `/captchas/${encodeURIComponent(machine)}/${encodeURIComponent(cid)}`;
    let meta = (data.captchas || []).find((c) => c.id === cid && (c.machine || 'mac') === machine) || null;
    const el = screenEl('cv', `
      <header class="topbar">
        <div class="navrow">
          <button class="back" data-act="back" aria-label="Back">${I.back}</button>
          <div class="ttl"><div class="t1">Robot check</div><div class="t2"></div></div>
          <span class="cvlive"><i></i><span>Connecting…</span></span>
        </div>
        <div class="offline-slot">${offlineBanner()}</div>
      </header>
      <div class="cvstage" aria-label="The check, live"><img class="cvimg" alt="" draggable="false"><canvas class="cvcv" hidden></canvas><div class="cvdot" hidden></div><div class="cvmsg" hidden></div><div class="cvdone" hidden></div></div>
      <footer class="botbar cvbot">
        <div class="cvhint">One finger is the mouse: tap, or drag the slider. Two fingers move and zoom the picture.</div>
        <div class="cvtype" hidden><input class="cvin" type="text" placeholder="Text to type into the page" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="send" aria-label="Text to type"><button class="btn-sm" data-act="tsend">Type</button><button class="btn-sm" data-act="kenter" aria-label="Enter key">⏎</button><button class="btn-sm" data-act="kback" aria-label="Delete key">⌫</button></div>
        <div class="cvtools">
          <button type="button" data-act="zbox">${I.zoomin}<span>Zoom on check</span></button>
          <button type="button" data-act="zall">${I.expand}<span>Whole tab</span></button>
          <button type="button" data-act="kbd" aria-pressed="false">${I.kbd}<span>Type</span></button>
          <button type="button" data-act="later">${I.close}<span>Not now</span></button>
        </div>
      </footer>`);
    const stage = $('.cvstage', el); const img = $('.cvimg', el); const dot = $('.cvdot', el);
    const msg = $('.cvmsg', el); const doneEl = $('.cvdone', el); const liveEl = $('.cvlive', el); const t2 = $('.t2', el);
    const typeRow = $('.cvtype', el); const tin = $('.cvin', el);
    const canvas = $('.cvcv', el); const ctx = canvas.getContext('2d', { alpha: false });
    const PR = window.foxyPuzzlePredict;
    let live = null; let liveTries = 0; let liveTimer = null; let liveOff = false; // (liveOff: this phone can't use the line)
    let pred = null; let predEnd = null; let castOff = null; let upAt = 0; let askedAt = 0; let drawRaf = 0; let drawFresh = false; let drawnAhead = 0;
    let alive = true; let status = 'open';
    let vp = null; let box = null; let want = null; let shown = null; let ownPart = false; // (ownPart: he chose the part himself)
    let reqSeq = 0; let paintedSeq = 0; const paints = [];
    let pinch = null; let finger = null; let unwatch = () => {};

    function paintMeta() {
      const m = meta || {};
      t2.textContent = [m.siteName, m.chrome, m.where || (machine === 'mac' ? (store.macName || 'Mac') : 'Windows')].filter(Boolean).join(' · ');
    }
    function setLive(text, cls) { liveEl.className = `cvlive ${cls || ''}`; $('span', liveEl).textContent = text; }
    function showMsg(t) { msg.textContent = t; msg.hidden = !t; }
    const stageBox = () => { const b = stage.getBoundingClientRect(); return { w: b.width, h: b.height, l: b.left, t: b.top }; };
    // a part of the tab shaped like the stage (so the picture fills it), inside the tab
    function fit(r) {
      if (!vp) return r;
      const S = stageBox(); const a = S.w / Math.max(1, S.h);
      let w = Math.max(60, r.w); let h = Math.max(40, r.h);
      const cx = r.x + r.w / 2; const cy = r.y + r.h / 2;
      if (w / h < a) w = h * a; else h = w / a;
      if (w > vp.w) { w = vp.w; h = w / a; }
      if (h > vp.h) { h = vp.h; w = Math.min(vp.w, h * a); }
      return { x: Math.max(0, Math.min(vp.w - w, cx - w / 2)), y: Math.max(0, Math.min(vp.h - h, cy - h / 2)), w, h };
    }
    function place() {
      if (!shown) return;
      const S = stageBox(); const r = shown.region;
      const k = Math.min(S.w / r.w, S.h / r.h); const dw = r.w * k; const dh = r.h * k;
      shown.k = k; shown.ox = (S.w - dw) / 2; shown.oy = (S.h - dh) / 2;
      for (const n of [img, canvas]) Object.assign(n.style, { width: `${dw}px`, height: `${dh}px`, left: `${shown.ox}px`, top: `${shown.oy}px` });
      flowSay();
    }
    const unpinch = () => { img.style.transform = ''; canvas.style.transform = ''; };
    function paint(f) {
      return new Promise((ok) => {
        const im = new Image();
        im.onload = im.onerror = () => {
          if (!alive) return ok();
          img.src = im.src; shown = { region: f.region }; place();
          if (!pinch) unpinch();
          img.classList.add('on');
          // (a Chrome tab's pushed pictures are for the drag: a moment after it the sharp asked-for one shows again)
          if (live && live.kind === 'jpeg' && !live.phone && !finger && Date.now() - upAt > 700) canvas.hidden = true;
          if (!canvas.hidden) requestDraw();
          ok();
        };
        im.src = `data:image/jpeg;base64,${f.img}`;
      });
    }
    function toPage(cx, cy) {
      if (!shown || !shown.k) return null;
      const S = stageBox();
      const x = shown.region.x + (cx - S.l - shown.ox) / shown.k; const y = shown.region.y + (cy - S.t - shown.oy) / shown.k;
      if (!vp) return { x, y };
      return { x: Math.max(0, Math.min(vp.w - 1, x)), y: Math.max(0, Math.min(vp.h - 1, y)) };
    }
    const paintNote = () => { const now = Date.now(); paints.push(now); while (paints.length && now - paints[0] > 3000) paints.shift(); setLive(`Live · ${Math.max(1, Math.round(paints.length / 3))}/s`, 'on'); };

    // ----- the pushed picture: the part he looks at, onto the canvas (at most once a screen refresh, the newest only) -----
    function picGeo(L) {
      if (!L || !L.pic || !shown || !shown.k || !vp) return null;
      const fw = L.pic.displayWidth || L.pic.width; const fh = L.pic.displayHeight || L.pic.height; const c = L.pic.cut; // (cut: only this part of the page came, for a slow line)
      if (c) return { sh: shown.region, kx: fw / c.w, ky: fh / c.h };
      return fw && fh ? { sh: shown.region, kx: fw / vp.w, ky: fh / vp.h } : null; // (a pushed picture is the whole page or screen)
    }
    // One part of the pushed picture onto a canvas. Safari (an iPhone) IGNORES the "only this part" numbers of drawImage for a
    // video picture and squeezes the whole phone screen into the box, so what he saw was not where his finger went (owner
    // 24 Dec 2026: "taps not accurate on robot check"). The whole picture is drawn instead, moved and sized so that the part
    // fills the box, the rest cut off: right in every browser. Never call drawImage with L.pic any other way.
    function drawPart(c, pic, sx, sy, sw, sh, dx, dy, dw, dh) {
      if (pic.cut) { sx -= (pic.cut.x * pic.width) / pic.cut.w; sy -= (pic.cut.y * pic.height) / pic.cut.h; }
      if (typeof VideoFrame !== 'function' || !(pic instanceof VideoFrame)) { c.drawImage(pic, sx, sy, sw, sh, dx, dy, dw, dh); return; }
      const a = dw / sw; const b = dh / sh;
      c.save();
      try { c.beginPath(); c.rect(dx, dy, dw, dh); c.clip(); c.drawImage(pic, dx - sx * a, dy - sy * b, pic.displayWidth * a, pic.displayHeight * b); } finally { c.restore(); }
    }
    function requestDraw(fresh) {
      drawFresh = drawFresh || !!fresh;
      if (!drawRaf) drawRaf = requestAnimationFrame(() => { drawRaf = 0; const f2 = drawFresh; drawFresh = false; draw(f2); });
    }
    function draw(fresh) {
      const L = live; const g = picGeo(L); if (!g) return;
      const { sh, kx, ky } = g;
      // (no sharper than 2 per point and 1.6 million dots: an iPhone at 3 per point would redraw 3 million for nothing seen)
      const dpr = Math.min(2, window.devicePixelRatio || 1); let W = sh.w * shown.k * dpr; let H = sh.h * shown.k * dpr;
      const over = Math.sqrt((W * H) / 1.6e6); if (over > 1) { W /= over; H /= over; }
      W = Math.max(2, Math.round(W)); H = Math.max(2, Math.round(H));
      let whole = !!fresh || !(pred && pred.D) || canvas.hidden;
      if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; whole = true; }
      try {
        // (a finger move between two pictures: only the box drawn over last time is put back)
        const dz = !whole && pred.W === W && pred.H === H ? pred.dirty : null;
        if (dz) { const x = Math.max(0, dz.x), y = Math.max(0, dz.y), w = Math.min(W, dz.x + dz.w) - x, h = Math.min(H, dz.y + dz.h) - y; if (w > 0 && h > 0) drawPart(ctx, L.pic, sh.x * kx + (x * sh.w * kx) / W, sh.y * ky + (y * sh.h * ky) / H, (w * sh.w * kx) / W, (h * sh.h * ky) / H, x, y, w, h); }
        else if (whole) drawPart(ctx, L.pic, sh.x * kx, sh.y * ky, sh.w * kx, sh.h * ky, 0, 0, W, H);
        if (pred) pred.dirty = null;
      } catch { return; }
      if (pred && pred.D) { if (pred.W !== W || pred.H !== H) dropPred(); else { try { drawAhead(L, sh, kx, ky, W, H); } catch { dropPred(); } } }
      if (canvas.hidden) canvas.hidden = false;
      if (window.__pzDrawn) { try { window.__pzDrawn(canvas, sh, !!fresh); } catch {} } // (the lag test reads what was just drawn: dev/kit/puzzle)
    }

    // ----- the picture ahead (puzzle-predict.js), as the Mac window's: see public/puzzle.js -----
    const acv = document.createElement('canvas'); const actx = acv.getContext('2d', { willReadFrequently: true });
    const aheadOn = () => { try { return !!PR && window.FOXY_PUZZLE_AHEAD !== false && localStorage.getItem('foxyPzAhead') !== '0'; } catch { return !!PR; } };
    // How late the real picture runs = the way there and back (timed on the line itself, L.rtt: home Wi-Fi 10 ms, mobile data
    // 100+) + the check's own drawing (BASE, learnt per kind). Without the first part a drag on mobile data began ~130 ms
    // behind, and a few slow pictures then taught it a far too long delay (drawn ahead of his finger).
    // (real drags on the ROG 6, ~/.foxymind puzzle log: 110-240 ms; a Chrome tab: 60-90)
    const BASE = { h264: 110, jpeg: 60 }; const BASE_MAX = { h264: 260, jpeg: 100 };
    const rttOf = () => { const r = live && live.rtts; if (!r || !r.length) return null; return [...r].sort((a, b) => a - b)[r.length >> 1]; };
    const lagOf = (kind) => { let b = BASE[kind] || 60; try { const v = JSON.parse(localStorage.getItem('foxyPzBase') || '{}')[kind]; if (v > 0 && v <= BASE_MAX[kind]) b = v; } catch {} return b + (rttOf() || 0); };
    const SEEN = 60; // (a picture that says which move it shows counts as taken this long after that move)
    const keepLag = (D, kind) => { if (pred && pred.told) { D.L = Math.max(SEEN - 20, Math.min(SEEN + 40, D.L)); return; } const r = rttOf(); if (r != null) D.L = Math.max(r + 10, Math.min(r + (BASE_MAX[kind] || 100), D.L)); };
    const timeLine = (L) => { if (L.ws.readyState === 1) try { L.ws.send(JSON.stringify({ t: 'p', n: performance.now() })); } catch {} };
    const grayOf = (L, sh, kx, ky, aw, ah) => {
      if (acv.width !== aw || acv.height !== ah) { acv.width = aw; acv.height = ah; }
      drawPart(actx, L.pic, sh.x * kx, sh.y * ky, sh.w * kx, sh.h * ky, 0, 0, aw, ah);
      return PR.toGray(actx.getImageData(0, 0, aw, ah).data, new Uint8Array(aw * ah));
    };
    // (an iPhone holds on to a canvas's memory until its size is cut to nothing)
    function dropPred() {
      const p = pred; pred = null; if (!p || !p.D) return;
      clearTimeout(p.look); for (const c of [p.ref, p.mask, p.layer]) { c.width = 0; c.height = 0; }
    }
    function aheadStart(L, p, t) {
      const g = picGeo(L); if (!g || !canvas.width || canvas.hidden) return false;
      const { sh, kx, ky } = g;
      let aw = Math.max(64, Math.min(320, Math.round(canvas.width / 2))); let ah = Math.round((aw * sh.h) / sh.w); if (ah > 420) { aw = Math.round((aw * 420) / ah); ah = 420; }
      const ka = aw / sh.w; const W = canvas.width, H = canvas.height;
      const mk = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
      const ref = mk(W, H); drawPart(ref.getContext('2d', { alpha: false }), L.pic, sh.x * kx, sh.y * ky, sh.w * kx, sh.h * ky, 0, 0, W, H);
      pred = { D: PR.start(grayOf(L, sh, kx, ky, aw, ah), aw, ah, (p.x - sh.x) * ka, (p.y - sh.y) * ka, t, { L: lagOf(L.phone ? 'h264' : L.kind) }), aw, ah, ka, W, H, sh: { ...sh }, ref, mask: mk(aw, ah), layer: mk(W, H), maskVer: -1, kind: L.phone ? 'h264' : L.kind, t0: t, late: 0, lateN: 0, cost: 0, looks: 0, look: null, lookedAt: 0, ft: t, yuv: L.kind === 'h264' ? null : false };
      drawnAhead = 0;
      return true;
    }
    // where his finger is now: told to the picture ahead, and drawn at the next screen refresh
    function aheadFinger(p) {
      if (!pred) return;
      if (pred.wait) { pred.wait.F.push([performance.now(), p.x, p.y]); return; }
      PR.finger(pred.D, performance.now(), (p.x - pred.sh.x) * pred.ka, (p.y - pred.sh.y) * pred.ka); requestDraw();
    }
    // The computer's word for which move a picture shows can be one move out (the tab drew it just as the next one came).
    // Where the thing is seen in it settles that: the time nearest to n when his finger was there. 0 = nowhere near (e.g. the
    // slider is at its end and his finger went on): then n stands. The starting picture may be one move out as well, which puts
    // every place off by the same bit (off): the middle of the last ones until his finger rests a moment, then exactly.
    function shownMove(D, n) {
      const p = pred; if (p.seeds !== D.seeds) { p.seeds = D.seeds; p.offs = []; p.off = null; }
      const at = PR.fingerAt(D.F, n); const o = [D.d[0] - D.g * (at[1] - D.p0[0]), D.d[1] - D.g * (at[2] - D.p0[1])];
      let far = 0; for (let i = D.F.length - 1; i >= 0 && D.F[i][0] > n - 400; i--) if (D.F[i][0] < n + 400) far = Math.max(far, Math.hypot(D.F[i][1] - at[1], D.F[i][2] - at[2]));
      if (!p.off && far < 1 && Math.hypot(o[0], o[1]) < 40) p.off = o;
      p.offs.push(o); if (p.offs.length > 15) p.offs.shift();
      const mid = (k) => p.offs.map((v) => v[k]).sort((a, b) => a - b)[p.offs.length >> 1];
      const off = p.off || [mid(0), mid(1)];
      let best = 0; let bd = Infinity;
      for (let i = D.F.length - 1; i >= 0; i--) {
        const q = D.F[i]; if (q[0] > n + 400) continue; if (q[0] < n - 400) break;
        const e = Math.hypot(D.g * (q[1] - D.p0[0]) + off[0] - D.d[0], D.g * (q[2] - D.p0[1]) + off[1] - D.d[1]); if (e > 3) continue;
        const s = e * 20 + Math.abs(q[0] - n); if (s < bd) { bd = s; best = q[0]; }
      }
      return best;
    }
    // a real picture came for the drag
    function aheadFrame(L) {
      if (!pred) return;
      if (pred.wait) {
        // (he may be well into the drag when the first picture comes: it starts from where his finger was IN that picture)
        const w = pred.wait; const n0 = (L.picT || {}).n; let s = [w.t, w.p.x, w.p.y]; if (n0) for (const q of w.F) if (q[0] <= n0) s = q;
        if (!aheadStart(L, { x: s[1], y: s[2] }, s[0])) return; for (const q of w.F) PR.finger(pred.D, q[0], (q[1] - pred.sh.x) * pred.ka, (q[2] - pred.sh.y) * pred.ka);
        return;
      }
      const g = picGeo(L); const D = pred.D;
      if (!g || g.sh.x !== pred.sh.x || g.sh.y !== pred.sh.y || g.sh.w !== pred.sh.w || g.sh.h !== pred.sh.h) { dropPred(); return; }
      const T = L.picT || {}; const now = performance.now();
      if (T.n) { // (told which move it shows: no delay to guess. SEEN only keeps the sums of puzzle-predict.js the right way up)
        if (!pred.told) { pred.told = true; D.L = SEEN; }
        if (T.n !== pred.n) { pred.n = T.n; pred.late += now - T.n; pred.lateN++; }
        pred.ft = T.n + SEEN;
      } else { if (pred.told) return; pred.ft = PR.stamp(D, T.arr || now, T.ts); pred.late += now - pred.ft; pred.lateN++; }
      // (a Chrome tab sends few pictures, each looked at before it is drawn; the phone's 60 a second only now and then)
      if (pred.told) { clearTimeout(pred.look); pred.look = 1; aheadLook(); }
      else if (!pred.look && now - pred.lookedAt >= 70) pred.look = setTimeout(aheadLook, 0);
    }
    // a phone picture's brightness plane, straight out of the video frame and thinned; null = use the canvas way (Safari
    // may hand out another picture format)
    let ybuf = null;
    async function grayOfFrame(fr, sh, kx, ky, aw, ah) {
      if (!fr || typeof fr.copyTo !== 'function' || !/^(I420|NV12|I420A)$/.test(fr.format || '')) return null;
      let c = null;
      try {
        c = fr.clone();
        const n = c.allocationSize(); if (!ybuf || ybuf.length < n) ybuf = new Uint8Array(n);
        const lay = await c.copyTo(ybuf); const st = lay[0].stride, o = lay[0].offset;
        const vr = c.visibleRect || { width: c.codedWidth, height: c.codedHeight }; const g = new Uint8Array(aw * ah); // (the copy is the visible part)
        const x0 = sh.x * kx, y0 = sh.y * ky, sx = (sh.w * kx) / aw, sy = (sh.h * ky) / ah;
        for (let y = 0; y < ah; y++) { const r = o + Math.min(vr.height - 1, Math.floor(y0 + (y + 0.5) * sy)) * st; for (let x = 0; x < aw; x++) g[y * aw + x] = ybuf[r + Math.min(vr.width - 1, Math.floor(x0 + (x + 0.5) * sx))]; }
        return g;
      } catch { return null; } finally { if (c) c.close(); }
    }
    async function aheadLook() {
      const p = pred; if (!p || !p.D) return;
      const L = live; const g = picGeo(L); if (!g) { p.look = null; return; }
      const D = p.D; const c0 = performance.now(); const ft = p.ft; const pic = L.pic;
      try {
        let gray = p.yuv === false ? null : await grayOfFrame(pic, g.sh, g.kx, g.ky, p.aw, p.ah);
        if (pred !== p) return;
        if (p.yuv == null) { p.yuv = !!gray; if (gray) { PR.reseed(D, gray, ft); D.seeds = 0; p.maskVer = -1; } } // (a drag stays with the way it began with)
        if (!gray) { if (L.pic !== pic && p.yuv) { p.look = null; return; } gray = grayOf(L, g.sh, g.kx, g.ky, p.aw, p.ah); }
        PR.frame(D, gray, ft); keepLag(D, p.kind);
        if (p.told && D.ok) { const n = shownMove(D, ft - SEEN); if (n) { D.ft = n + SEEN; if (p.ft === ft) p.ft = D.ft; } }
        if (D.lostRun >= 4 && D.seeds < 5 && !D.flat && L.pic === pic) { PR.reseed(D, gray, ft); drawPart(p.ref.getContext('2d', { alpha: false }), L.pic, g.sh.x * g.kx, g.sh.y * g.ky, g.sh.w * g.kx, g.sh.h * g.ky, 0, 0, p.W, p.H); p.maskVer = -1; }
      } catch { if (pred === p) dropPred(); return; }
      // What is UNDER the thing at its starting place shows once it has moved clear: kept, so near the start it is not drawn twice
      const B = p.box; if (B && D.ok && L.pic === pic) {
        const k = p.W / p.aw; const x = Math.max(0, B.x - 3), y = Math.max(0, B.y - 3), w = Math.min(p.W - x, B.w + 6), h = Math.min(p.H - y, B.h + 6);
        if (Math.abs(D.d[0]) * k > B.w + 6 || Math.abs(D.d[1]) * k > B.h + 6) { drawPart(p.ref.getContext('2d', { alpha: false }), L.pic, g.sh.x * g.kx + (x * g.sh.w * g.kx) / p.W, g.sh.y * g.ky + (y * g.sh.h * g.ky) / p.H, (w * g.sh.w * g.kx) / p.W, (h * g.sh.h * g.ky) / p.H, x, y, w, h); p.under = { x, y, r: x + w, b: y + h, seeds: D.seeds }; }
      }
      p.look = null; p.lookedAt = performance.now(); p.cost += p.lookedAt - c0; p.looks++;
    }
    // only the small box around the thing is redrawn for a finger move
    function drawAhead(L, sh, kx, ky, W, H) {
      const D = pred.D; const a = PR.ahead(D, pred.ft); const k = W / pred.aw;
      if (Math.hypot(a[0], a[1]) * k < 0.75) return;
      if (pred.maskVer !== D.ver) { // (the pixels seen to move with his finger, one pixel wider all round, and the box they fill)
        const { aw, ah, S0 } = D; let x0 = aw, y0 = ah, x1 = -1, y1 = -1;
        for (let i = 0; i < S0.length; i++) if (S0[i]) { const x = i % aw, y = (i - x) / aw; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        pred.maskVer = D.ver; pred.box = null; if (x1 < 0) return;
        x0 = Math.max(0, x0 - 1); y0 = Math.max(0, y0 - 1); x1 = Math.min(aw - 1, x1 + 1); y1 = Math.min(ah - 1, y1 + 1);
        const bw = x1 - x0 + 1, bh = y1 - y0 + 1; pred.mask.width = bw; pred.mask.height = bh;
        const mc = pred.mask.getContext('2d'); const im = mc.createImageData(bw, bh); const d = im.data;
        const put = (x, y) => { if (x >= x0 && x <= x1 && y >= y0 && y <= y1) d[((y - y0) * bw + (x - x0)) * 4 + 3] = 255; };
        for (let i = 0; i < S0.length; i++) if (S0[i]) { const x = i % aw, y = (i - x) / aw; put(x, y); put(x - 1, y); put(x + 1, y); put(x, y - 1); put(x, y + 1); }
        mc.putImageData(im, 0, 0);
        pred.box = { x: x0 * k, y: y0 * k, w: Math.ceil(bw * k), h: Math.ceil(bh * k) }; pred.layer.width = pred.box.w; pred.layer.height = pred.box.h;
      }
      const B = pred.box; if (!B) return;
      const lc = pred.layer.getContext('2d'); const dx = a[2] * k, dy = a[3] * k, sx = a[0] * k, sy = a[1] * k;
      const X = B.x + dx, Y = B.y + dy;
      // 1. where it is in the real picture: what was there before the drag
      lc.globalCompositeOperation = 'source-over'; lc.clearRect(0, 0, B.w, B.h); lc.drawImage(pred.mask, 0, 0, B.w, B.h);
      lc.globalCompositeOperation = 'source-in'; lc.drawImage(pred.ref, X, Y, B.w, B.h, 0, 0, B.w, B.h);
      const U = pred.under; // (not seen yet what is under its starting place: that place stays as the real picture shows it)
      if (!(U && U.seeds === D.seeds && B.x >= U.x && B.y >= U.y && B.x + B.w <= U.r && B.y + B.h <= U.b)) { lc.globalCompositeOperation = 'destination-out'; lc.drawImage(pred.mask, -dx, -dy, B.w, B.h); }
      ctx.drawImage(pred.layer, X, Y);
      // 2. the thing itself, as the real picture shows it, moved on by his finger travel since
      const px = (sh.w * kx) / W, py = (sh.h * ky) / H;
      lc.globalCompositeOperation = 'source-over'; lc.clearRect(0, 0, B.w, B.h); lc.drawImage(pred.mask, 0, 0, B.w, B.h);
      lc.globalCompositeOperation = 'source-in'; drawPart(lc, L.pic, sh.x * kx + X * px, sh.y * ky + Y * py, B.w * px, B.h * py, 0, 0, B.w, B.h);
      ctx.drawImage(pred.layer, X + sx, Y + sy);
      const m = 2, ax = Math.floor(Math.min(X, X + sx)) - m, ay = Math.floor(Math.min(Y, Y + sy)) - m;
      pred.dirty = { x: ax, y: ay, w: Math.ceil(Math.max(X, X + sx) + B.w) + m - ax, h: Math.ceil(Math.max(Y, Y + sy) + B.h) + m - ay };
      drawnAhead++;
    }
    // the drag is over: what was learnt (how late the real picture runs) is kept here and noted on the computer
    function aheadEnd() {
      const p = pred; if (!p || !p.D) { pred = null; return; }
      const D = p.D; const s = (performance.now() - p.t0) / 1000;
      if (D.fits && !p.told && rttOf() != null) { try { const o = JSON.parse(localStorage.getItem('foxyPzBase') || '{}'); o[p.kind] = Math.round(D.L - rttOf()); localStorage.setItem('foxyPzBase', JSON.stringify(o)); } catch {} }
      const late = p.lateN ? p.late / p.lateN : 0;
      const row = { kind: p.kind, lagMs: p.told ? Math.round(late + D.L - SEEN) : D.fits ? Math.round(D.L + late) : null, drawMs: D.fits ? Math.round(D.L) : null, comeMs: Math.round(late), seeds: D.seeds, gain: Math.round(D.g * 100) / 100, frames: D.frames, perS: s > 0 ? Math.round(D.frames / s) : 0, lost: D.lost, moved: D.n0, flat: D.flat, ahead: drawnAhead, s: Math.round(s * 10) / 10 };
      dropPred();
      if (row.frames > 5) api('POST', `${base}/lag`, row).catch(() => {});
      requestDraw(true);
    }

    // ----- the live line itself -----
    // which part he sees and how sharp, said when it changes: a slow line gets only that (lib/captchalive.js pacer).
    // nov = no video here (the Tesla's browser may have none): a phone check then comes as pictures on the same line
    let flowSaid = ''; let noVideo = typeof VideoDecoder !== 'function';
    function flowSay() {
      if (!liveOn()) return; const r = shown && shown.k ? shown.region : null;
      const o = { t: 'flow', ...(r ? { part: { x: r.x, y: r.y, w: r.w, h: r.h }, px: Math.round(Math.min(1400, r.w * shown.k * Math.min(2, window.devicePixelRatio || 1))) } : {}), ...(noVideo ? { nov: 1 } : {}) };
      const k = JSON.stringify(o); if (k !== flowSaid && liveSay(o)) flowSaid = k;
    }
    const liveOn = () => !!(live && live.ws.readyState === 1 && live.kind);
    const liveSay = (o) => { if (!liveOn()) return false; try { live.ws.send(JSON.stringify(o)); return true; } catch { return false; } };
    // Ends it and gives back the decoder and pictures. A finger already down on it is let go by the computer (it sees the
    // line close); one not sent yet carries on the old way.
    function closeLive() {
      clearTimeout(liveTimer); liveTimer = null;
      const L = live; if (!L) return; live = null;
      clearInterval(L.watch); clearInterval(L.timer); L.ws.onopen = L.ws.onmessage = L.ws.onclose = null; try { L.ws.close(); } catch {}
      if (L.dec) { try { L.dec.close(); } catch {} }
      if (L.pic && L.pic.close) { try { L.pic.close(); } catch {} }
      L.pic = null; L.next = null;
      clearTimeout(castOff); clearTimeout(predEnd); dropPred(); canvas.hidden = true; canvas.width = 1; canvas.height = 1; askedAt = 0;
      if (finger && finger.live) {
        if (finger.started) { finger = null; dot.hidden = true; } else finger.live = false;
      }
    }
    // the line is down: the asked-for pictures carry on, and it is tried again, less often each time
    function dropLive() {
      closeLive();
      if (alive && status === 'open' && !liveOff && !document.hidden) liveTimer = setTimeout(() => { liveTimer = null; openLive(); }, Math.min(15000, 1000 * 2 ** Math.min(4, liveTries++)));
    }
    function giveUpLive(why) {
      if (live && live.phone && !noVideo) { noVideo = true; live.errs = 0; live.fedAt = 0; console.warn(`[robot check] no video on this screen, pictures instead: ${why}`); flowSay(); return; }
      liveOff = true; console.warn(`[robot check] no live picture on this phone: ${why}`); closeLive(); }
    const codecOf = (cfg) => { for (let i = 0; i + 4 < cfg.length; i++) if (cfg[i] === 0 && cfg[i + 1] === 0 && cfg[i + 2] === 1 && (cfg[i + 3] & 0x1f) === 7) return `avc1.${[cfg[i + 4], cfg[i + 5], cfg[i + 6]].map((x) => x.toString(16).padStart(2, '0')).join('')}`; return 'avc1.640033'; };
    function h264(L, flags, bytes, ts) {
      if (flags & 1) { L.config = bytes.slice(); L.needKey = true; if (L.dec) { try { L.dec.close(); } catch {} L.dec = null; } return; }
      const key = !!(flags & 2);
      const failed = (e) => { L.dec = null; L.needKey = true; if (++L.errs >= 3 && live === L) giveUpLive(String((e && e.message) || e)); };
      if (!L.dec || L.dec.state === 'closed') {
        if (!key || !L.config) return;
        try {
          L.dec = new VideoDecoder({
            output: (fr) => { const T = L.meta.shift(); if (live !== L) { fr.close(); return; } if (L.pic) L.pic.close(); L.pic = fr; L.picT = T; aheadFrame(L); requestDraw(true); paintNote(); showMsg(''); },
            error: failed,
          });
          L.dec.configure({ codec: codecOf(L.config), optimizeForLatency: true });
        } catch (e) { failed(e); return; }
        L.needKey = true; L.meta = [];
      }
      if (L.needKey && !key) return;
      let d = bytes;
      if (key) { d = new Uint8Array(L.config.length + bytes.length); d.set(L.config, 0); d.set(bytes, L.config.length); L.needKey = false; }
      L.meta.push({ arr: performance.now(), ts });
      if (!L.fedAt) L.fedAt = Date.now();
      try { L.dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: (L.ts = (L.ts || 0) + 16666), data: d })); } catch (e) { failed(e); }
    }
    const covers = (r, s) => !!s && r.x <= s.x + 2 && r.y <= s.y + 2 && r.x + r.w >= s.x + s.w - 2 && r.y + r.h >= s.y + s.h - 2;
    function jpeg(L, bytes, T, cut) {
      if (L.busy) { L.next = [bytes, T, cut]; return; }
      L.busy = true;
      createImageBitmap(new Blob([bytes], { type: 'image/jpeg' })).then((bm) => {
        if (live !== L || L.kind !== 'jpeg' || (cut && !covers(cut, shown && shown.region))) { bm.close(); return; }
        if (cut) bm.cut = cut;
        if (L.pic) L.pic.close(); L.pic = bm; L.picAt = Date.now(); L.picT = T;
        if (L.phone || finger || Date.now() - upAt < 700) { if (canvas.hidden) draw(true); aheadFrame(L); requestDraw(true); paintNote(); showMsg(''); }
      }).catch(() => {}).finally(() => { L.busy = false; if (L.next && live === L) { const n = L.next; L.next = null; jpeg(L, n[0], n[1], n[2]); } });
    }
    function openLive() {
      if (!alive || status !== 'open' || live || liveOff || liveTimer || document.hidden || !has('captchalive') || typeof WebSocket !== 'function') return;
      const at = currentBase(); if (!at || !store.token) return;
      let ws; try { ws = new WebSocket(`${at.replace(/^http/, 'ws')}/phone/api/captcha-live`); } catch { return; }
      ws.binaryType = 'arraybuffer';
      const L = live = { ws, base: at, kind: null, pic: null, dec: null, config: null, needKey: true, meta: [], errs: 0, heard: Date.now() };
      // (the token in the first message, never in the address: addresses get logged)
      ws.onopen = () => ws.send(JSON.stringify({ t: 'auth', token: store.token, m: machine, id: cid, v: 4 }));
      ws.onmessage = (m) => {
        if (live !== L) return;
        L.heard = Date.now();
        if (typeof m.data === 'string') {
          let j; try { j = JSON.parse(m.data); } catch { return; }
          if (j.t === 'q') { ws.send(JSON.stringify(j)); return; }
          if (j.t === 'p') { (L.rtts || (L.rtts = [])).push(performance.now() - j.n); if (L.rtts.length > 9) L.rtts.shift(); return; }
          if (j.t === 'meta' && L.kind) { // (a phone check changes between its video and pictures as the line goes)
            if (L.kind === j.kind) return; L.kind = j.kind; if (L.dec) { try { L.dec.close(); } catch {} L.dec = null; } L.needKey = true; L.errs = 0; L.fedAt = 0; if (pred && pred.D) pred.D.offs = [];
            if (L.phone && j.kind === 'jpeg') liveSay({ t: 'cast', on: true });
            return;
          }
          if (j.t === 'meta') { L.phone = !!j.phone; for (let i = 0; i < 5; i++) setTimeout(timeLine, i * 120, L); L.timer = setInterval(timeLine, 1000, L);
            if (j.kind === 'h264' ? typeof VideoDecoder !== 'function' : typeof createImageBitmap !== 'function') { giveUpLive('no decoder'); return; }
            L.kind = j.kind; liveTries = 0; flowSaid = ''; if (j.kind === 'jpeg') flowSay(); if (L.phone) liveSay({ t: 'cast', on: true }); // (lib/captchalive.js pacer: pictures at the speed of the line)
          } else if (j.t === 'status') onStatus(j);
          return;
        }
        const u = new Uint8Array(m.data); const arr = performance.now(); const at8 = (o) => new DataView(m.data, o, 8).getFloat64(0);
        if (u[0] >= 4 && u[0] <= 6) ws.send(JSON.stringify({ t: 'got', at: at8(6) }));
        if (u[0] === 1) h264(L, u[1], u.subarray(2), 0); else if (u[0] === 3) h264(L, u[1], u.subarray(10), at8(2));
        else if (u[0] === 2) jpeg(L, u.subarray(6), { arr, ts: 0 });
        else if (u[0] === 4) jpeg(L, u.subarray(14), { arr, ts: at8(6) });
        else if (u[0] === 5) jpeg(L, u.subarray(22), { arr, ts: at8(6), n: at8(14) }); // (n = the finger move this picture shows, on this phone's clock)
        else if (u[0] === 6) { const f = (i) => new DataView(m.data, 22 + i * 4, 4).getFloat32(0); jpeg(L, u.subarray(38), { arr, ts: at8(6), n: at8(14) }, { x: f(0), y: f(1), w: f(2), h: f(3) }); }
      };
      ws.onclose = () => { if (live === L) dropLive(); };
      // (the computer says something every 2.5 s: quiet for 7 = the line is dead, however open it looks. Video sent and no
      // picture out of it = this decoder can't read it)
      L.watch = setInterval(() => {
        if (Date.now() - L.heard > 7000) dropLive();
        else if (L.kind === 'h264' && L.fedAt && !L.pic && Date.now() - L.fedAt > 4000) giveUpLive('the video gave no picture');
      }, 1000);
    }
    function onStatus(f) {
      if (!f || !f.status || f.status === status) return;
      status = f.status;
      if (status === 'open') return;
      closeLive();
      const t = status === 'solved' ? ['Solved', 'The job waiting on it carries on by itself.', 'ok']
        : status === 'dismissed' ? ['Set aside', 'The job waiting on it stops that part.', '']
          : ['It went away', 'The tab with the check was closed.', ''];
      doneEl.innerHTML = `<div class="cvdbox ${t[2]}">${t[2] ? `<span class="cvtick">${I.check}</span>` : ''}<b>${t[0]}${t[2] ? ' ✓' : ''}</b><span>${t[1]}</span><button class="btn secondary" data-act="back">Back to sessions</button></div>`;
      doneEl.hidden = false; showMsg('');
      setLive(status === 'solved' ? 'Solved' : 'Closed', status === 'solved' ? 'ok' : 'off');
      if (cvLoop) cvLoop.kick();
    }
    const samePart = (a, b) => a && b && Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.w - b.w) < 1 && Math.abs(a.h - b.h) < 1;
    let slowAsk = false;
    async function frameLoop() {
      while (alive && status === 'open') {
        if (document.hidden) { await sleep(600); continue; }
        // (the live line has the picture: these are only asked now and then, for the part to show and the check's state;
        // under a drag on a Chrome tab not at all, each one held the tab up)
        const liveVideo = liveOn() && (live.kind === 'h264' || live.phone) && !canvas.hidden; const t0 = Date.now(); // (a phone check's pictures all come down the live line)
        if (liveOn() && live.kind === 'jpeg' && finger && finger.live && Date.now() - Math.max(live.picAt || 0, finger.at, askedAt) < 1500) { await sleep(120); continue; }
        if (liveVideo && Date.now() - askedAt < 1500) { await sleep(150); continue; }
        askedAt = Date.now();
        const my = ++reqSeq; const S = stageBox();
        const q = want ? `x=${Math.round(want.x)}&y=${Math.round(want.y)}&w=${Math.round(want.w)}&h=${Math.round(want.h)}&` : '';
        const px = liveVideo ? 240 : Math.round(Math.max(320, Math.min(1400, S.w * (window.devicePixelRatio || 2))));
        try {
          const f = await api('GET', `${base}/frame?${q}px=${slowAsk ? Math.min(px, 560) : px}&q=${liveVideo ? 30 : slowAsk ? 42 : finger || pinch ? 50 : 62}`, undefined, { timeout: 15000 });
          // (a slow line: smaller ones with a rest between, so the line is free the moment he drags)
          const took = Date.now() - t0; if (!liveVideo) { slowAsk = took > (slowAsk ? 160 : 450); }
          if (!alive) return;
          onStatus(f);
          if (f.status && f.status !== 'open') return;
          if (f.stale) await sleep(200); // (the tab's pictures are being pushed: this is the last one taken before)
          if (f.viewport) vp = f.viewport;
          if (f.box !== undefined) box = f.box;
          if (!want && vp) want = fit(box || { x: 0, y: 0, w: vp.w, h: vp.h }); // (first look: zoomed on the check)
          // (under a finger on the live line the picture never changes its part: his finger is mapped to this one)
          if (f.img && my > paintedSeq && (!finger || !finger.live || !shown || samePart(f.region, shown.region))) {
            paintedSeq = my; await paint(f);
            if (!liveVideo) paintNote();
          }
          if (slowAsk && !liveVideo) { openLive(); for (let i = Math.min(1200, took * 2); i > 0 && askedAt; i -= 100) await sleep(100); }
          showMsg('');
          if (live && live.base !== currentBase()) closeLive(); // (the other computer, or a new address)
          openLive();
        } catch (e) {
          if (!alive) return;
          if (e.status === 404) { onStatus({ status: 'gone' }); return; }
          setLive('Reconnecting…', 'off');
          showMsg(e.offline ? 'Can\'t reach your computers right now. Trying again…' : e.message || 'Something went wrong. Trying again…');
          await sleep(1500);
        }
      }
    }

    // ----- his finger -> the page's mouse (pieces of a drag go every 50 ms, each point with its time) -----
    const send = (path, body) => api('POST', `${base}${path}`, body, { timeout: 10000 });
    function flush(f) {
      if (!f || !f.pending.length) return;
      const events = f.pending.splice(0);
      send('/input', { g: f.g, seq: f.seq++, events }).then((r) => { if (r && r.status) onStatus(r); }).catch((e) => { if (e.status === 404) onStatus({ status: 'gone' }); else toast(e.offline ? 'Can\'t reach your computers' : e.message, 'err'); });
    }
    function showDot(cx, cy, on) {
      const S = stageBox();
      dot.style.transform = `translate(${cx - S.l}px, ${cy - S.t}px)`;
      dot.hidden = false; dot.classList.toggle('on', !!on);
    }
    const r1 = (v) => Math.round(v * 10) / 10;
    const sayIn = (ev) => liveSay({ t: 'in', type: ev.type, x: r1(ev.x), y: r1(ev.y), n: ev.n || performance.now() });
    // A finger lands. On the live line the picture ahead follows it from the first move; only the SENDING of the press
    // waits (up to 90 ms: a second finger then makes it a zoom), and goes the moment the finger has moved 4 points.
    function beginFinger(id, cx, cy, ts) {
      const p = toPage(cx, cy); if (!p) return null;
      finger = { id, g: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, seq: 0, t0: performance.now(), at: Date.now(), ts, cx, cy, pending: [{ type: 'down', x: p.x, y: p.y, t: 0 }], started: false, last: p, live: liveOn() };
      if (finger.live) {
        clearTimeout(castOff); clearTimeout(predEnd); dropPred();
        if (live.kind === 'jpeg') liveSay({ t: 'cast', on: true });
        if (aheadOn()) { const t = performance.now(); try { if (!aheadStart(live, p, t)) pred = { wait: { p, t, F: [] } }; } catch { dropPred(); } }
      }
      showDot(cx, cy, true);
      return finger;
    }
    function startFinger() {
      const f = finger; if (!f || f.started) return;
      f.started = true; clearTimeout(f.wait);
      if (f.live && liveOn()) { for (const ev of f.pending.splice(0)) sayIn(ev); return; }
      f.live = false; flush(f);
      f.iv = setInterval(() => flush(f), 50);
    }
    function moveFinger(cx, cy, ts) {
      const f = finger; if (!f) return;
      const p = toPage(cx, cy); if (!p) return;
      if (ts > f.ts) f.ts = ts;
      if (Math.abs(p.x - f.last.x) < 0.5 && Math.abs(p.y - f.last.y) < 0.5) return;
      const ev = { type: 'move', x: r1(p.x), y: r1(p.y), t: Math.round(performance.now() - f.t0) };
      f.last = p; showDot(cx, cy, true);
      if (f.live && f.started) { sayIn(ev); aheadFinger(p); return; }
      f.pending.push(ev);
      if (f.live) { aheadFinger(p); if (Math.hypot(cx - f.cx, cy - f.cy) > 4) startFinger(); } // (moved: a drag, not the first of two fingers)
    }
    function endFinger(cx, cy) {
      const f = finger; if (!f) return;
      const p = (cx == null ? null : toPage(cx, cy)) || f.last;
      const up = { type: 'up', x: p.x, y: p.y, t: Math.round(performance.now() - f.t0) };
      upAt = Date.now();
      if (f.live && !f.started) startFinger(); // (a tap: the press goes first)
      finger = null;
      clearTimeout(f.wait); clearInterval(f.iv);
      if (f.live) {
        sayIn(up);
        if (pred && pred.D) { aheadFinger(p); clearTimeout(predEnd); predEnd = setTimeout(aheadEnd, Math.min(900, pred.D.L + 250)); } else dropPred();
        if (live && live.kind === 'jpeg' && !live.phone) { clearTimeout(castOff); castOff = setTimeout(() => liveSay({ t: 'cast', on: false }), 900); }
      } else { f.pending.push(up); flush(f); }
      dot.classList.remove('on'); setTimeout(() => { if (!finger) dot.hidden = true; }, 350);
    }
    // two fingers landing before the press went out: a zoom, not a click, and nothing was sent
    function cancelFinger() {
      const f = finger; if (!f || f.started) return;
      clearTimeout(f.wait); finger = null; dot.hidden = true;
      if (f.live) { dropPred(); if (!(live && live.phone)) liveSay({ t: 'cast', on: false }); requestDraw(true); }
    }
    const dist = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    const mid = (a, b) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
    function startPinch(a, b) {
      if (!shown || !shown.k) return;
      const m = mid(a, b);
      pinch = { d0: Math.max(10, dist(a, b)), m0: m, m, s: 1, p0: toPage(m.x, m.y), k: shown.k, ox: shown.ox, oy: shown.oy, region: shown.region };
      img.style.transformOrigin = '0 0'; canvas.style.transformOrigin = '0 0';
    }
    function movePinch(a, b) {
      const P = pinch; if (!P || !P.p0) return;
      const S = stageBox(); const m = mid(a, b);
      const minK = vp ? Math.min(S.w / vp.w, S.h / vp.h) : 0.1; const maxK = S.w / 60;
      P.s = Math.max(minK / P.k, Math.min(maxK / P.k, dist(a, b) / P.d0)); P.m = m;
      const u0 = (P.p0.x - P.region.x) * P.k; const v0 = (P.p0.y - P.region.y) * P.k;
      const tx = m.x - S.l - P.ox - u0 * P.s; const ty = m.y - S.t - P.oy - v0 * P.s;
      img.style.transform = canvas.style.transform = `translate(${tx}px, ${ty}px) scale(${P.s})`;
    }
    function endPinch() {
      const P = pinch; pinch = null; if (!P || !P.p0 || !vp) return;
      const S = stageBox(); const k = P.k * P.s;
      ownPart = true; want = fit({ x: P.p0.x - (P.m.x - S.l) / k, y: P.p0.y - (P.m.y - S.t) / k, w: S.w / k, h: S.h / k }); askedAt = 0;
    }
    stage.addEventListener('touchstart', (e) => {
      e.preventDefault();
      if (status !== 'open' || !e.isTrusted) return; // (only his real finger: never an event a script made)
      const ts = e.touches;
      if (ts.length >= 2) {
        cancelFinger(); // (two fingers landing: a zoom, not a click)
        if (!finger && !pinch) startPinch(ts[0], ts[1]);
        return;
      }
      if (pinch || finger) return;
      const t = e.changedTouches[0];
      const f = beginFinger(t.identifier, t.clientX, t.clientY, e.timeStamp);
      if (f) f.wait = setTimeout(startFinger, 90); // (a second finger within 90 ms makes it a zoom)
    }, { passive: false });
    stage.addEventListener('touchmove', (e) => {
      e.preventDefault();
      if (pinch && e.touches.length >= 2) { movePinch(e.touches[0], e.touches[1]); return; }
      const f = finger; if (!f || !e.isTrusted) return;
      const t = [...e.changedTouches].find((x) => x.identifier === f.id); if (!t) return;
      moveFinger(t.clientX, t.clientY, e.timeStamp);
    }, { passive: false });
    // (on the live line, the in-between places the screen noted since the last one, where the phone gives them)
    stage.addEventListener('pointermove', (e) => {
      const f = finger; if (!f || !f.live || !e.isTrusted || e.pointerType !== 'touch' || !e.isPrimary || !e.getCoalescedEvents) return;
      for (const c of e.getCoalescedEvents()) if (c.timeStamp > f.ts) moveFinger(c.clientX, c.clientY, c.timeStamp);
    });
    const touchEnd = (e) => {
      e.preventDefault();
      if (pinch) { if (e.touches.length < 2) endPinch(); return; }
      const f = finger; if (!f) return;
      const t = [...e.changedTouches].find((x) => x.identifier === f.id); if (!t) return;
      endFinger(t.clientX, t.clientY);
    };
    stage.addEventListener('touchend', touchEnd, { passive: false });
    stage.addEventListener('touchcancel', touchEnd, { passive: false });
    // (a computer's mouse, for testing in a desktop browser: the same path)
    stage.addEventListener('mousedown', (e) => {
      if (status !== 'open' || e.button !== 0 || !e.isTrusted) return;
      if (beginFinger('mouse', e.clientX, e.clientY, e.timeStamp)) startFinger();
    });
    window.addEventListener('mousemove', function mm(e) {
      if (!alive) { window.removeEventListener('mousemove', mm); return; }
      if (finger && finger.id === 'mouse' && e.isTrusted) moveFinger(e.clientX, e.clientY, e.timeStamp);
    });
    window.addEventListener('mouseup', function mu(e) {
      if (!alive) { window.removeEventListener('mouseup', mu); return; }
      if (finger && finger.id === 'mouse') endFinger(e.clientX, e.clientY);
    });
    // Off the screen: the finger is let go, and the line, the decoder and its pictures are given back (an iPhone is short of memory)
    function onShown() {
      if (!alive) return;
      if (!document.hidden) { askedAt = 0; openLive(); return; }
      if (finger && finger.live) { if (finger.started) endFinger(null, null); else cancelFinger(); }
      closeLive();
    }

    el.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      const act = b.dataset.act;
      if (act === 'back') back('#/');
      else if (act === 'zbox') { if (!vp) return; if (!box) toast('Couldn\'t find the check on the page; here is the whole tab.'); ownPart = true; want = fit(box || { x: 0, y: 0, w: vp.w, h: vp.h }); askedAt = 0; }
      else if (act === 'zall') { if (vp) { ownPart = true; want = fit({ x: 0, y: 0, w: vp.w, h: vp.h }); askedAt = 0; } }
      else if (act === 'kbd') { typeRow.hidden = !typeRow.hidden; b.setAttribute('aria-pressed', String(!typeRow.hidden)); if (!typeRow.hidden) tin.focus(); }
      else if (act === 'tsend') typeIt();
      else if (act === 'kenter' || act === 'kback') { try { await send('/key', { key: act === 'kenter' ? 'Enter' : 'Backspace' }); } catch (err) { toast(err.message, 'err'); } }
      else if (act === 'later') {
        if (!confirm('Set this robot check aside? The job waiting on it stops that part.')) return;
        try { await send('/dismiss', {}); onStatus({ status: 'dismissed' }); } catch (err) { toast(err.message, 'err'); }
      }
    });
    async function typeIt() {
      const text = tin.value; if (!text) return;
      try { await send('/type', { text }); tin.value = ''; toast('Typed into the page'); } catch (err) { toast(err.offline ? 'Can\'t reach your computers' : err.message, 'err'); }
    }
    tin.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); typeIt(); } });

    paintMeta();
    return {
      el,
      mounted() {
        const unbars = watchBars(el);
        const ro = window.ResizeObserver ? new ResizeObserver(() => { if (!ownPart && !finger && vp) { want = fit(box || { x: 0, y: 0, w: vp.w, h: vp.h }); askedAt = 0; } place(); if (!canvas.hidden) requestDraw(true); }) : null; if (ro) ro.observe(stage);
        document.addEventListener('visibilitychange', onShown);
        unwatch = () => { unbars(); if (ro) ro.disconnect(); document.removeEventListener('visibilitychange', onShown); };
        api('GET', base).then((m) => { meta = m; paintMeta(); onStatus(m); }).catch((e) => { if (e.status === 404) onStatus({ status: 'gone' }); });
        frameLoop(); setTimeout(() => { if (alive) frameLoop(); }, 180); // (two pictures on the way at once: more of them per second)
      },
      onViewport() { place(); },
      destroy() { alive = false; unwatch(); if (finger) { clearTimeout(finger.wait); clearInterval(finger.iv); } closeLive(); cancelAnimationFrame(drawRaf); },
    };
  }

  // ---------- her folder's pictures in replies (img.fpic, see renderParts): fetched with the phone's key, kept ----------
  const picUrls = new Map(); // file → blob url | Promise
  function loadPics() {
    for (const img of $$('img.fpic:not([src])')) {
      const f = img.dataset.file; const got = picUrls.get(f);
      if (typeof got === 'string') { img.src = got; continue; }
      if (got) continue;
      picUrls.set(f, api('GET', `/file?path=${encodeURIComponent(f)}`, undefined, { blob: true, timeout: 60000 })
        .then((b) => { const u = URL.createObjectURL(b); picUrls.set(f, u); $$('img.fpic:not([src])').filter((x) => x.dataset.file === f).forEach((x) => { x.src = u; }); },
          () => { picUrls.delete(f); }));
    }
  }
  new MutationObserver(() => { if (document.querySelector('img.fpic:not([src])')) loadPics(); }).observe(document.body, { childList: true, subtree: true });

  // ---------- a new version while the app stays open (owner 26 Oct 2026, his mother's Android: "make it so that she can
  // reopen the app and see it updated"). Android keeps the app running in the background, so reopening it doesn't load
  // anything new: on every return (and every 15 min) version.json is checked past every cache, and a newer app loads
  // itself, unless something is being typed or recorded. ----------
  let verAt = 0;
  async function checkVersion() {
    if (Date.now() - verAt < 60000) return; verAt = Date.now();
    try {
      const v = await (await fetch(`./version.json?t=${Date.now()}`, { cache: 'no-store' })).json();
      if (!v || !v.v || !APP_VERSION || !(Number(v.v) > Number(APP_VERSION))) return;
      // The app opens from the phone's own copy (sw.js), so the new copy has to be complete before a reload shows it
      const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration().catch(() => null);
      if (reg && window.caches) {
        await reg.update().catch(() => {});
        for (let i = 0; i < 60 && !(reg.active && !reg.installing && !reg.waiting && await caches.has(`fm-phone-v${v.v}`)); i++) await sleep(500);
        if (reg.installing || !(await caches.has(`fm-phone-v${v.v}`))) return; // (slow line: the next look)
      }
      const busy = [...document.querySelectorAll('textarea, input[type=text]')].some((x) => x.value && x.value.trim()) || document.querySelector('.micbtn.on, .shot.up') || sayer.state();
      if (busy) return;
      try { if (sessionStorage.getItem('fmReloadedFor') === String(v.v)) return; sessionStorage.setItem('fmReloadedFor', String(v.v)); } catch (e) { return; } // (once per version, never a loop)
      location.reload();
    } catch (e) { /* offline: next time */ }
  }
  setTimeout(checkVersion, 1500);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkVersion(); });
  setInterval(() => { if (document.visibilityState === 'visible') checkVersion(); }, 15 * 60000);

  // ---------- service worker ----------
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => { /* fine without it */ });
    navigator.serviceWorker.addEventListener('message', (e) => {
      const d = e.data || {};
      if (d.type === 'open') go(d.hash && /^#\/cv\//.test(d.hash) ? d.hash : d.sessionId ? `#/s/${encodeURIComponent(d.sessionId)}` : '#/', 'push');
    });
  }

  fitViewport();
  zhApply();
  route();
  window.__fm = { store: () => store, data, conn, zhApply, zhText }; // (for debugging from the console)
})();
