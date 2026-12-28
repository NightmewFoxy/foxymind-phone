// How long he really uses FoxyMind each day (owner 27 Dec 2026): keys, clicks, taps and scrolls count, and up to GRACE after the last
// one (reading); left open to load by itself, hidden, or another app in front does not. The same file is in the phone page
// (phone/www/used.js). lib/used.js puts every device's times together, so two devices at once count once.
//   FoxyUsed({ dev, send(msg) → true | promise, busy() → talking or listening now, app: a computer's window (blur stops it), paint(view) })
(function () {
  const T = window.__foxyUsedTest || {}; const GRACE = T.grace || 60e3, SEND = T.send || 10e3, DAY = 864e5, TZ = 8 * 3600e3; // (days are Malaysia's)
  const dayStart = (t) => Math.floor((t + TZ) / DAY) * DAY - TZ;
  const union = (list) => { const o = []; for (const [a, b] of list.slice().sort((x, y) => x[0] - y[0])) { const l = o[o.length - 1]; if (l && a <= l[1]) l[1] = Math.max(l[1], b); else o.push([a, b]); } return o; };
  const total = (list, from, to) => union(list).reduce((n, [a, b]) => n + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0);
  const clock = (ms) => { const s = Math.floor(ms / 1000), p = (n) => String(n).padStart(2, '0'); return `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`; };
  const short = (ms) => { const m = Math.round(ms / 60e3); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`; };
  window.FoxyUsed = function (o) {
    const KEY = 'foxy.used.wait'; let base = [], by = {}, days = [], mine = null, timer = null, sentAt = 0, sending = false, frames = 0, again = null;
    let wait = []; try { wait = (JSON.parse(localStorage.getItem(KEY)) || []).filter((x) => Date.now() - x[0] < 14 * DAY); } catch {}
    const keep = () => { try { if (wait.length) localStorage.setItem(KEY, JSON.stringify(wait)); else localStorage.removeItem(KEY); } catch {} };
    const upTo = (now) => Math.min(now, mine.last + GRACE);
    function view() {
      const now = Date.now(), from = dayStart(now), all = base.concat(wait); if (mine) all.push([mine.a, upTo(now)]);
      return { ms: total(all, from, now), live: !!mine, by, days };
    }
    const paint = () => { try { o.paint(view()); } catch {} };
    // (what is not sure to be in the store is kept, on the device itself, and goes with the next send)
    async function send(ask) {
      const now = Date.now(); if (sending) return; if (mine) { wait = union(wait.concat([[mine.a, upTo(now)]])); keep(); }
      if (!wait.length && !ask) return; const out = wait.slice(); sending = true; sentAt = now; let ok = false;
      try { ok = await o.send({ t: 'used', dev: o.dev, now, iv: out }); } catch {} finally { sending = false; }
      if (!ok || (!mine && wait.length > out.length)) { clearTimeout(again); again = setTimeout(() => { if (wait.length && !document.hidden) send(); }, ok ? 1000 : 30e3); }
      if (ok) { const sent = new Set(out.map(String)); base = base.concat(out); wait = wait.filter((x) => !sent.has(String(x))); keep(); }
    }
    function stop(now) { if (!mine) return; const m = [mine.a, Math.min(now, mine.last + GRACE)]; mine = null; clearInterval(timer); timer = null; wait = union(wait.concat([m])); keep(); send(); paint(); }
    function tick() {
      const now = Date.now(); if (!mine) return; if (now < mine.last) mine.last = now; // (the clock was set back)
      if (now <= mine.last + GRACE && isBusy()) mine.last = now;
      if (now >= mine.last + GRACE) return stop(now);
      if (now - sentAt >= SEND) send(); if (o.app && ++frames % 3 === 0) webviews(); paint();
    }
    const isBusy = () => { try { return !!o.busy && o.busy(); } catch { return false; } };
    function touch() {
      const now = Date.now(); if (document.hidden) return;
      if (mine && now >= mine.last && now <= mine.last + GRACE) { mine.last = now; return; }
      if (mine) stop(now); mine = { a: now, last: now }; timer = setInterval(tick, 1000); send(); paint();
    }
    // his own hand only (isTrusted), never the pointer just passing by
    const on = (e) => { if (e.isTrusted) touch(); }; const EV = ['pointerdown', 'keydown', 'wheel', 'touchmove', 'paste'];
    const listen = (w) => { for (const ev of EV) w.addEventListener(ev, on, { capture: true, passive: true }); };
    listen(window); document.addEventListener('visibilitychange', () => { if (document.hidden) stop(Date.now()); else { send(true); paint(); } }); window.addEventListener('pagehide', () => stop(Date.now()));
    // A page or file open at the side has its own events: a PDF viewer is listened to as well, a website (<webview>) is asked every 3 s
    // while he is in it, and of a closed-off frame only the click into it is seen.
    const inner = () => { const a = document.activeElement; return a && /^(IFRAME|WEBVIEW)$/.test(a.tagName) ? a : null; };
    const ASK = "(()=>{const k=Symbol.for('fm.used');if(!window[k]){const o={t:0};Object.defineProperty(window,k,{value:o});for(const e of ['pointerdown','keydown','wheel'])addEventListener(e,(x)=>{if(x.isTrusted)o.t=Date.now()},{capture:true,passive:true})}return window[k].t})()";
    function webviews() { for (const v of document.querySelectorAll('webview')) try { v.executeJavaScript(ASK).then((t) => { if (t && Date.now() - t < 4000) touch(); }, () => {}); } catch {} }
    if (o.app) {
      document.addEventListener('load', (e) => { const f = e.target; if (f && f.tagName === 'IFRAME') try { if (f.contentWindow.document) listen(f.contentWindow); } catch {} }, true);
      document.addEventListener('dom-ready', webviews, true); setInterval(() => { if (!mine && !document.hidden && inner() && inner().tagName === 'WEBVIEW') webviews(); }, 3000);
      window.addEventListener('blur', () => setTimeout(() => { if (inner()) touch(); else if (!document.hasFocus()) stop(Date.now()); }, 0));
    }
    let midnight = dayStart(Date.now()); setInterval(() => { const d = dayStart(Date.now()); if (d !== midnight) { midnight = d; send(true); paint(); } }, 30e3); // (a new day starts at 0)
    if (wait.length) setTimeout(() => send(), 3000);
    return { view, touch, repaint: paint, sync: () => send(true), stop: () => stop(Date.now()), feed: (m) => { if (!m || !Array.isArray(m.today)) return; base = m.today; by = m.by || {}; days = m.days || []; paint(); } };
  };
  const NAMES = { mac: 'Mac', pc: 'PC', iphone: 'iPhone', tesla: 'Tesla', android: 'Android', web: 'Browser' };
  // today by device, then the days before: rows for the popover (computer) and the sheet (phone)
  window.FoxyUsed.rows = (v) => {
    const row = (a, b) => `<div class="used-row"><span>${a}</span><b>${b}</b></div>`; const dn = (d) => new Date(`${d}T12:00:00+08:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kuala_Lumpur' });
    const dev = Object.entries(v.by).filter((x) => x[1] >= 30e3).sort((a, b) => b[1] - a[1]).map(([k, ms]) => row(NAMES[k] || 'Other', short(ms))).join('');
    const old = v.days.map((d) => row(dn(d.d), short(d.ms))).join('');
    return `<div class="used-big">${clock(v.ms)}</div><div class="used-sub">today</div>${dev ? `<div class="used-list">${dev}</div>` : ''}${old ? `<div class="used-list">${old}</div>` : ''}`;
  };
  window.FoxyUsed.clock = clock; window.FoxyUsed.total = total;
})();
