// His live step count of today, beside the time used (owner 27 Dec 2026). The same file is in the phone page (phone/www/steps.js).
// lib/steps.js counts; between two readings the number goes on at his pace (a phone asks every 10 s), 15 s at most, and never back while he walks.
//   FoxySteps({ el() → the places to show it, ask() → fetch it again }) → { feed(s) }
(function () {
  const FEET = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><ellipse cx="7.6" cy="8" rx="3.3" ry="5"/><ellipse cx="8.4" cy="16.6" rx="2.2" ry="2.5"/><ellipse cx="16.4" cy="11" rx="3.3" ry="5"/><ellipse cx="15.6" cy="19.6" rx="2.2" ry="2.5"/></svg>';
  window.FoxySteps = function (o) {
    let s = null, at = 0, shown = 0, timer = null, asked = 0;
    function paint() {
      const now = Date.now(); let n = 0; if (s && now >= s.until) s = null;
      if (s) { const gone = now - at, on = s.live && gone < 60e3; n = s.n; if (on && gone > 2000) n += Math.floor(Math.min(gone, 15e3) / 1000 * (s.pace || 0)); if (on) n = Math.max(n, shown); shown = n; }
      for (const e of o.el()) {
        e.hidden = !s; if (!s) continue; let b = e.querySelector('b'); if (!b) { e.innerHTML = `${FEET}<b></b>`; b = e.querySelector('b'); }
        const x = n.toLocaleString('en-US'); if (b.textContent !== x) b.textContent = x; e.classList.toggle('live', !!s.live && now - at < 60e3); e.setAttribute('aria-label', `${x} steps today`);
      }
      const live = !!(s && s.live); if (live && !timer) timer = setInterval(tick, 1000); if (!live && timer) { clearInterval(timer); timer = null; }
    }
    function tick() { const now = Date.now(); if (!document.hidden && now - at > 10e3 && now - asked > 10e3) { asked = now; try { o.ask(); } catch {} } paint(); }
    return { paint, feed(x) { if (x === undefined) return; if (!x || !s || x.day !== s.day || !x.live) shown = 0; s = x; at = Date.now() - ((x && x.age) || 0); paint(); } };
  };
})();
