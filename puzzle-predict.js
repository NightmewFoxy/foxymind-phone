// The Puzzle window's "picture ahead" (owner 20 Dec 2026: "make it below 50ms"). The real picture of a drag comes back
// 60-130 ms after his hand moved (the phone draws, packs and sends it; measured, see lib/captchalive.js). So while he drags,
// the window moves the dragged thing itself, at once, by the distance his mouse has gone since the newest real picture was
// taken, and every real picture that arrives corrects it. Nothing is guessed about where a puzzle ends:
//   - what moves = only pixels SEEN to move with his finger in the real pictures (S0), never a made-up shape;
//   - how far ahead = his mouse travel in the last `L` ms (L = the measured delay of the real picture), so the moment his
//     hand is still for L ms the shift is 0 and he sees the real picture, untouched;
//   - not sure (the thing under his finger is not found in the picture) = no shift, the plain real picture.
// Pure maths on small grey pictures (no DOM), so node can test it: test/puzzle-predict.test.js.
(function (root, factory) { const m = factory(); if (typeof module === 'object' && module.exports) module.exports = m; else root.foxyPuzzlePredict = m; })(typeof self !== 'undefined' ? self : this, () => {
  'use strict';
  const SAME = 16, DIFF = 26, LOST = 20, R = 16, TR = 24, L_MAX = 500;
  function toGray(rgba, out) { for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = (rgba[j] * 2 + rgba[j + 1] * 5 + rgba[j + 2]) >> 3; return out; }
  // where his finger was at time t (between two reports: in between)
  function fingerAt(F, t) {
    let i = F.length - 1; if (i < 0) return null;
    if (t >= F[i][0]) return F[i];
    while (i > 0 && F[i - 1][0] > t) i--;
    if (i === 0) return F[0];
    const a = F[i - 1], b = F[i]; const k = (t - a[0]) / ((b[0] - a[0]) || 1);
    return [t, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
  }
  // how unlike the patch under his finger (in the first picture) is the same patch moved by dx,dy in this picture
  function score(D, g, dx, dy, tpl = D.tpl) {
    const { aw, ah, ref } = D; const x0 = tpl.x + dx, y0 = tpl.y + dy;
    if (x0 < 0 || y0 < 0 || x0 + tpl.w > aw || y0 + tpl.h > ah) return Infinity;
    let s = 0, n = 0;
    for (let y = 0; y < tpl.h; y += 2) { let u = (tpl.y + y) * aw + tpl.x, q = (y0 + y) * aw + x0; for (let x = 0; x < tpl.w; x += 2, u += 2, q += 2) { const v = ref[u] - g[q]; s += v < 0 ? -v : v; n++; } }
    return s / n;
  }
  // A drag begins: the picture as it is now, and where he pressed (in that picture's pixels).
  function start(gray, aw, ah, x, y, t, o = {}) {
    const w = Math.min(TR * 2, aw), h = Math.min(TR * 2, ah);
    const tpl = { x: Math.max(0, Math.min(aw - w, Math.round(x) - (w >> 1))), y: Math.max(0, Math.min(ah - h, Math.round(y) - (h >> 1))), w, h };
    const D = { aw, ah, ref: Uint8Array.from(gray), S0: new Uint8Array(aw * ah), C0: new Uint8Array(aw * ah), n0: 0, ver: 0, box: null, tpl, p0: [x, y], F: [[t, x, y]], obs: [], d: [0, 0], ok: false, flat: false,
      L: o.L > 0 ? o.L : 90, g: 1, fits: 0, ft: t, frames: 0, lost: 0, lostRun: 0, seeds: 0, offs: [] };
    // (a patch with nothing in it, e.g. plain white, can be "found" anywhere: no picture ahead then)
    let tex = 0; for (const [dx, dy] of [[6, 0], [-6, 0], [0, 6], [0, -6]]) { const s = score(D, D.ref, dx, dy); if (Number.isFinite(s)) tex = Math.max(tex, s); }
    D.flat = tex < 4;
    return D;
  }
  // What he holds is not found for several pictures in a row (the first picture was a bad one, or the thing changed its
  // look): begin again from this picture, at the place his finger was when it was taken. What moved is learnt afresh; the
  // measured delay is kept.
  function reseed(D, gray, t) {
    const f = fingerAt(D.F, t - D.L); const N = start(gray, D.aw, D.ah, f[1], f[2], t, { L: D.L });
    Object.assign(D, { ref: N.ref, S0: N.S0, C0: N.C0, n0: 0, ver: D.ver + 1, box: null, tpl: N.tpl, p0: N.p0, obs: [], d: [0, 0], ok: false, sides: null, flat: N.flat, ft: t, lostRun: 0, seeds: D.seeds + 1 });
    return D;
  }
  function finger(D, t, x, y) { const l = D.F[D.F.length - 1]; if (t <= l[0]) return; D.F.push([t, x, y]); if (D.F.length > 4000) D.F.splice(0, 1000); }
  // The time a picture was TAKEN, on this window's clock: its own time stamp (the phone's / the tab's clock) moved by the
  // smallest "arrived minus stamped" seen lately, so a picture held up on the Wi-Fi is not mistaken for a fresh one.
  function stamp(D, arrived, ts) {
    if (!(ts > 0)) return arrived;
    D.offs.push(arrived - ts); if (D.offs.length > 240) D.offs.shift();
    let m = Infinity; for (const v of D.offs) if (v < m) m = v;
    return Math.min(arrived, ts + m);
  }
  // The patch under his finger is not found: he pressed near the edge of the thing, so half the patch was what is AROUND it,
  // and that changed (his real Shopee slider, 29 Dec 2026: pressed on the left part of the button, 0 of 73 pictures found, the
  // trail turning pink behind it). So smaller patches beside his finger are tried. One counts only when it has something in
  // it, is seen well, has really moved, and that place did not look like that before (never a piece of the still background).
  const SURE = 11;
  function beside(D, g, ex, ey) {
    const { aw, ah, ref, tpl } = D; const cx = tpl.x + (tpl.w >> 1), cy = tpl.y + (tpl.h >> 1); let hit = null;
    if (!D.sides) {
      D.sides = [];
      // (28 = a button that fills the window; 16 = one on a whole phone screen, shown small)
      for (const [SMALL, SIDE] of [[28, 13], [16, 6]]) for (const [ox, oy] of [[0, 0], [SIDE, 0], [-SIDE, 0], [0, SIDE], [0, -SIDE], [SIDE, SIDE], [-SIDE, SIDE], [SIDE, -SIDE], [-SIDE, -SIDE]]) {
        const p = { x: cx + ox - (SMALL >> 1), y: cy + oy - (SMALL >> 1), w: SMALL, h: SMALL }; if (p.x < 0 || p.y < 0 || p.x + SMALL > aw || p.y + SMALL > ah) continue;
        const way = (a, b) => Math.max(...[a, b].map(([dx, dy]) => { const v = score(D, ref, dx, dy, p); return Number.isFinite(v) ? v : 0; }));
        if (Math.min(way([6, 0], [-6, 0]), way([0, 6], [0, -6])) >= 6) D.sides.push(p); // (something to see both across and down: a bare edge could be anywhere along it)
      }
    }
    for (const p of D.sides) {
      if (hit && p.w < hit.p.w) break; // (the bigger patch says more: the small ones only when none of those is seen)
      let b = Infinity, x = 0, y = 0; const at = (dx, dy) => { const v = score(D, g, dx, dy, p); if (v < b) { b = v; x = dx; y = dy; } };
      for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) at(ex + dx, ey + dy);
      const x0 = x, y0 = y; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy) at(x0 + dx, y0 + dy);
      if (b > SURE || (hit && b >= hit.b) || Math.abs(x) + Math.abs(y) < 6 || score(D, ref, x, y, p) < 2 * b + 6) continue;
      hit = { b, x, y, p };
    }
    return hit;
  }
  // A real picture came (taken at time t): where is the thing he holds now, and which pixels moved with it.
  function frame(D, g, t) {
    D.frames++; D.ft = t;
    if (D.flat) { D.ok = false; return D; }
    const e = fingerAt(D.F, t - D.L); const ex = Math.round(D.g * (e[1] - D.p0[0])), ey = Math.round(D.g * (e[2] - D.p0[1]));
    let best = Infinity, bx = 0, by = 0;
    const tryAt = (dx, dy) => { const s = score(D, g, dx, dy); if (s < best) { best = s; bx = dx; by = dy; } };
    for (const [cx, cy] of [[D.d[0], D.d[1]], [ex, ey]]) for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) tryAt(cx + dx, cy + dy);
    { const cx = bx, cy = by; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy) tryAt(cx + dx, cy + dy); }
    // (or "found" where it began although his finger is well away: a small button on a big still background)
    if (!(best <= LOST) || (Math.hypot(ex, ey) > 14 && Math.abs(bx) + Math.abs(by) <= 2)) { const h = beside(D, g, ex, ey); if (h) { best = h.b; bx = h.x; by = h.y; D.tpl = h.p; D.sides = null; } }
    D.sc = best;
    if (!(best <= LOST)) { D.ok = false; D.lost++; D.lostRun++; return D; }
    D.ok = true; D.lostRun = 0; D.d = [bx, by]; D.obs.push([t, bx, by]); if (D.obs.length > 600) D.obs.splice(0, 200);
    if (Math.abs(bx) + Math.abs(by) >= 2) {
      // moved with his finger = this place changed, and now looks like the place (bx,by) back did in the first picture
      const { aw, ah, ref, S0 } = D; let n = 0;
      const y0 = Math.max(0, -by), y1 = Math.min(ah, ah - by), x0 = Math.max(0, -bx), x1 = Math.min(aw, aw - bx);
      for (let y = y0; y < y1; y++) {
        let u = y * aw + x0, q = (y + by) * aw + x0 + bx;
        for (let x = x0; x < x1; x++, u++, q++) {
          if (S0[u]) continue;
          const gq = g[q]; let a = gq - ref[u]; if (a < 0) a = -a; if (a > SAME) continue;
          let b = gq - ref[q]; if (b < 0) b = -b; if (b <= DIFF) continue;
          // (near his finger at once; far from it, e.g. the piece in the picture above, only when it agrees 3 times: a grainy photo on a slow line is no piece)
          if ((Math.abs(x - D.p0[0]) > 40 || Math.abs(y - D.p0[1]) > 40) && ++D.C0[u] < 3) continue;
          S0[u] = 1; n++;
          const B = D.box; if (!B) D.box = [x, y, x, y]; else { if (x < B[0]) B[0] = x; if (y < B[1]) B[1] = y; if (x > B[2]) B[2] = x; if (y > B[3]) B[3] = y; }
        }
      }
      if (n) { D.n0 += n; D.ver++; }
    }
    if (D.frames % 4 === 0) fit(D, t);
    return D;
  }
  // How late is the real picture (L) and how far does the thing go per pixel of mouse (g): the delay under which the
  // thing's seen path is a straight-line copy of his finger's path. Only learnt from a drag that changes speed (a steady
  // one fits any delay), else the last known delay stays.
  function fit(D, now) {
    const O = D.obs.filter((o) => now - o[0] < 2500); if (O.length < 8) return false;
    let ax = 1; { let a = Infinity, b = -Infinity, c = Infinity, d = -Infinity; for (const o of O) { if (o[1] < a) a = o[1]; if (o[1] > b) b = o[1]; if (o[2] < c) c = o[2]; if (o[2] > d) d = o[2]; } if (d - c > b - a) ax = 2; if (Math.max(b - a, d - c) < 10) return false; }
    let bestL = -1, bestR = Infinity, worstR = 0, bestG = 1;
    for (let L = 0; L <= L_MAX; L += 10) {
      let sx = 0, sy = 0, sxx = 0, sxy = 0; const n = O.length;
      for (const o of O) { const x = fingerAt(D.F, o[0] - L)[ax], y = o[ax]; sx += x; sy += y; sxx += x * x; sxy += x * y; }
      const den = n * sxx - sx * sx; if (Math.abs(den) < 1e-6) continue;
      const k = (n * sxy - sx * sy) / den, b = (sy - k * sx) / n; let r = 0;
      for (const o of O) { const v = o[ax] - (k * fingerAt(D.F, o[0] - L)[ax] + b); r += v * v; }
      r = Math.sqrt(r / n);
      if (r < bestR) { bestR = r; bestL = L; bestG = k; } if (r > worstR) worstR = r;
    }
    if (bestL < 0 || bestR > 2.5 || worstR - bestR < 1.5 || !(bestG > 0.4 && bestG < 2.5)) return false;
    D.L = D.fits ? D.L * 0.6 + bestL * 0.4 : bestL; D.g = D.fits ? D.g * 0.6 + bestG * 0.4 : bestG; D.fits++; D.rms = bestR;
    return true;
  }
  // How far ahead of the real picture ON SCREEN (taken at time t) to draw what he holds, right now: his mouse travel since
  // that picture was "about" (L ms before it was taken). Hand still for L ms = no shift. Also where the thing is in that
  // picture: its place in the last picture looked at (D.d, taken at D.ft) moved on by his travel between the two.
  // → [ahead x, ahead y, place x, place y]
  function ahead(D, t) {
    if (!D.ok || !D.n0) return [0, 0, D.d[0], D.d[1]];
    if (!(t > 0)) t = D.ft;
    const now = D.F[D.F.length - 1], then = fingerAt(D.F, t - D.L), seen = fingerAt(D.F, D.ft - D.L);
    let x = D.g * (now[1] - then[1]), y = D.g * (now[2] - then[2]);
    const m = Math.hypot(x, y), cap = 0.4 * Math.max(D.aw, D.ah); if (m > cap) { x *= cap / m; y *= cap / m; }
    return [x, y, D.d[0] + D.g * (then[1] - seen[1]), D.d[1] + D.g * (then[2] - seen[2])];
  }
  return { start, reseed, finger, frame, fit, ahead, stamp, fingerAt, toGray, score };
});
