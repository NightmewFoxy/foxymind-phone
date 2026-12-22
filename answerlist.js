// The Answers list (owner 22 Dec 2026: "build it"): every chat that waits for him with its question, answered here
// without opening the chat. One file for both: the window's title bar (public/app.js) and the iPhone app (phone/www).
// The server reads the questions (lib/answers.js). A tap waits 3 s with Undo, then goes, by itself: the chat's other
// questions stay as they are (owner 23 Dec 2026). Taps within those 3 s go together. A newer message in the chat doesn't stop an answer or clear what he picked (owner 22 Dec 2026).
(() => {
  const HOLD = 3000;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const age = (t) => { if (!t) return ''; const m = Math.max(0, Math.floor((Date.now() - t) / 60000)); return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`; };
  const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : s);
  // o: { get(): the list, send(id, body), open(id), changed(n), live(id): is this chat still open }
  window.FoxyAnswers = (o) => {
    let list = null, root = null, err = '', folded = true, going = null;
    const st = new Map(); // chat -> { key, pick: { question: words }, text, wait: { timer, say, body }, sending, err }
    const sent = new Map(); // chat -> the message it answered: hidden until the chat says something new
    const S = (x) => { let s = st.get(x.id); if (!s) st.set(x.id, s = { key: x.key, pick: {}, text: '' }); if (x.key && s.key !== x.key && !s.sending) { const had = s.pick; s.key = x.key; s.pick = {}; s.err = ''; for (const a of x.asks) if (had[a.q]) s.pick[a.q] = had[a.q]; } return s; };
    const live = (id) => !o.live || !!o.live(id);
    // A closed chat takes its question with it: the card goes, and an answer still in its 3 s is not sent (owner 22 Dec 2026)
    function closed() { for (const s of st) if (s[1].wait && !live(s[0])) { clearTimeout(s[1].wait.timer); st.delete(s[0]); } draw(); tell(); }
    const has = (x) => x.asks.length || x.ask || x.dialog;
    const shown = () => ((list && list.items) || []).filter((x) => live(x.id) && (sent.get(x.id) !== x.key || !x.key));
    const count = () => shown().filter(has).length;
    const tell = () => { if (o.changed) o.changed(count()); };

    // what goes to the chat: one question = his word (and what he typed); several = a line for each he answered
    function words(x, s) {
      const t = s.text.trim(); const p = x.asks.length ? s.pick[x.asks[0].q] : '';
      if (x.asks.length < 2) return p ? (t ? `${p.replace(/[.]$/, '')}. ${t}` : p) : t;
      return [...x.asks.map((a, i) => (s.pick[a.q] ? `${i + 1}. ${short(a.q, 160)} → ${s.pick[a.q]}` : '')).filter(Boolean), ...(t ? [t] : [])].join('\n');
    }
    function hold(x, body, say) {
      const s = S(x); if (s.wait || s.sending) return;
      s.err = ''; s.wait = { say, body, x, timer: setTimeout(() => go(x.id), HOLD) }; draw();
    }
    // One of several: only the questions he tapped go, the card stays. Typing a note holds them until Send.
    const picked = (x, s) => x.asks.filter((a) => s.pick[a.q]);
    function arm(x) {
      const s = S(x); if (s.sending) { draw(); return; } // (picked while others are on their way: armed after them)
      if (s.wait) clearTimeout(s.wait.timer); s.wait = null; s.err = ''; const on = picked(x, s);
      if (on.length) s.wait = { many: on.map((a) => a.q), note: s.text, x, say: 'x', body: { text: words(x, s), about: on.map((a) => a.q) }, timer: setTimeout(() => go(x.id), HOLD) };
      draw();
    }
    async function go(id) {
      const s = st.get(id); if (!s || !s.wait) return; if (!live(id)) { closed(); return; }
      const w = s.wait; clearTimeout(w.timer); s.wait = null; s.sending = w.say; s.many = w.many || null; draw();
      const cur = w.many && list && list.items.find((y) => y.id === id);
      try { const r = await o.send(id, { ...w.body, key: (cur && cur.key) || w.x.key, at: w.x.at }); const x = list && list.items.find((y) => y.id === id); const rest = x && w.body.about ? x.asks.filter((a) => !w.body.about.includes(a.q)) : []; if (rest.length) { x.asks = rest; x.key = ''; } else sent.set(id, (r && r.key) || w.x.key);
        if (w.many && rest.length) { s.sending = ''; s.many = null; for (const q of w.many) delete s.pick[q]; if (s.text === w.note) s.text = ''; if (nodes.has(id)) { const t = nodes.get(id).querySelector('textarea'); if (t) t.value = s.text; } if (!s.text.trim() && picked(x, s).length) arm(x); } else st.delete(id); }
      catch (e) { s.sending = ''; s.many = null; s.err = e.message || 'Not sent.'; const m = s.err; refresh(true).then(() => { if (o.toast && !(root && nodes.has(id))) o.toast(m); }); }
      draw(); tell(); setTimeout(() => refresh(true), w.many ? 300 : 1500);
    }
    const flush = () => { for (const [id, s] of st) if (s.wait) go(id); };

    const btn = (i, v, on, note, cls = '', tail = '') => `<button type="button" class="an-b ${cls}${on ? ' on' : ''}" data-a="pick" data-i="${i}" data-v="${esc(v)}" aria-pressed="${!!on}"><b>${esc(short(v, 160))}</b>${note ? `<span>${esc(note)}</span>` : ''}${on && tail ? `<em>${tail}</em>` : ''}</button>`;
    function askHtml(x, s, a, i) {
      const on = (v) => s.pick[a.q] === v; const many = x.asks.length > 1; let b = '';
      const tail = s.many && s.many.includes(a.q) ? 'Sending…' : s.wait && s.wait.many && s.wait.many.includes(a.q) ? 'Undo' : '';
      if (a.kind === 'yesno') b = `<div class="an-bs${a.yes || a.no ? ' said' : ''}">${btn(i, 'Yes', on('Yes'), a.yes, 'y', tail)}${btn(i, 'No', on('No'), a.no, '', tail)}</div>`;
      else if (a.kind === 'do') b = `<div class="an-bs">${btn(i, 'Done', on('Done'), '', '', tail)}</div>`;
      else if (a.opts && a.opts.length) b = `<div class="an-bs said">${a.opts.map((v) => btn(i, v, on(v), '', '', tail)).join('')}</div>`;
      return `<div class="an-q"><p>${many ? `<i>${i + 1}</i>` : ''}<span>${esc(a.q)}</span></p>${a.more ? `<div class="an-m">${esc(a.more)}</div>` : ''}${b}</div>`;
    }
    function cardHtml(x, s) {
      const top = `<button type="button" class="an-h" data-a="open" title="Open this chat"><b>${esc(x.title || 'Untitled')}</b><span>${esc(x.folder || '')}</span><time></time></button>`;
      if ((s.wait && !s.wait.many) || (s.sending && !s.many)) return `${top}<div class="an-w"><span>${s.wait ? 'Sending' : 'Sending…'}</span><b>${esc(short((s.wait ? s.wait.say : s.sending).replace(/\n/g, ' · '), 120))}</b>${s.wait ? '<button type="button" class="an-undo" data-a="undo">Undo</button>' : ''}</div>`;
      let mid;
      if (x.ask) {
        const q = x.ask.questions[0]; const one = x.ask.questions.length === 1 && !q.multi;
        mid = `<div class="an-q"><p><span>${esc(q.question)}</span></p><div class="an-bs said">${one ? q.options.slice(0, 9).map((p, n) => `<button type="button" class="an-b" data-a="opt" data-n="${n + 1}" data-v="${esc(p.label)}"><b>${esc(p.label)}</b>${p.description ? `<span>${esc(short(p.description, 160))}</span>` : ''}</button>`).join('') : `<button type="button" class="an-b" data-a="open"><b>Open to answer</b><span>${x.ask.questions.length > 1 ? `${x.ask.questions.length} questions` : 'Pick more than one'}</span></button>`}</div></div>`;
      } else if (x.dialog) mid = '<div class="an-q"><p><span>It is asking for something on its own screen.</span></p><div class="an-bs"><button type="button" class="an-b" data-a="open"><b>Open to answer</b></button></div></div>';
      else mid = x.asks.map((a, i) => askHtml(x, s, a, i)).join('') + '<div class="an-t"><textarea rows="1" placeholder="Type an answer" aria-label="Type an answer" enterkeyhint="send"></textarea><button type="button" class="an-go" data-a="send">Send</button></div>';
      return `${top}${mid}${s.err ? `<div class="an-e">${esc(s.err)}</div>` : ''}`;
    }

    // Cards are kept between draws (a card is rebuilt only when what it says changed), so a box he types in stays put
    const nodes = new Map();
    function fit(t) { t.style.height = 'auto'; t.style.height = `${Math.min(120, t.scrollHeight)}px`; }
    function ready(n, x, s) { const b = n.querySelector('.an-go'); if (b) { const y = !!s.text.trim() || (picked(x, s).length > 0 && !s.wait && !s.sending); b.disabled = !y; b.closest('.an-t').classList.toggle('ready', y); } }
    function draw() {
      if (!root) return;
      const all = shown(); const top = all.filter(has), rest = all.filter((x) => !has(x));
      if (!root.firstChild) { root.innerHTML = '<div class="an-list"></div><div class="an-none"></div><div class="an-fin"></div>'; nodes.clear(); }
      const [box, none, fin] = root.children; const keep = document.activeElement;
      top.forEach((x, i) => {
        const s = S(x); const html = cardHtml(x, s); let n = nodes.get(x.id);
        if (!n) { n = document.createElement('div'); n.className = 'an-c'; n.dataset.id = x.id; nodes.set(x.id, n); }
        if (n._html !== html) {
          const had = n.contains(keep) && keep.tagName === 'TEXTAREA' ? [keep.selectionStart, keep.selectionEnd] : null;
          n._html = html; n.innerHTML = html; const t = n.querySelector('textarea');
          if (t) { t.value = s.text; if (n.isConnected || s.text) requestAnimationFrame(() => fit(t)); if (had) { t.focus({ preventScroll: true }); t.setSelectionRange(...had); } }
        }
        const tm = n.querySelector('time'); const a = age(x.since); if (tm.textContent !== a) tm.textContent = a;
        ready(n, x, s);
        if (box.children[i] !== n) box.insertBefore(n, box.children[i] || null);
      });
      for (const [id, n] of nodes) if (!top.some((x) => x.id === id)) { n.remove(); nodes.delete(id); }
      const nh = top.length ? '' : list ? '<b>Nothing to answer</b>' : err ? `<b>${esc(err)}</b>` : '<span>Reading your chats…</span>';
      if (none.innerHTML !== nh) none.innerHTML = nh;
      const fh = rest.length ? `<button type="button" class="an-f" data-a="fold" aria-expanded="${!folded}">${rest.length} finished, no question</button>${folded ? '' : rest.map((x) => `<button type="button" class="an-r" data-a="open" data-id="${esc(x.id)}"><b>${esc(x.title || 'Untitled')}</b><span>${esc(x.gist)}</span></button>`).join('')}` : '';
      if (fin._html !== fh) { fin._html = fh; fin.innerHTML = fh; }
    }
    const itemOf = (el) => { const c = el.closest('[data-id]'); return c && list ? list.items.find((x) => x.id === c.dataset.id) : null; };
    function send(x) { const s = S(x); const t = words(x, s); if (!t) return; if (x.asks.length > 1 && picked(x, s).length) arm(x); else hold(x, { text: t, about: x.asks.map((a) => a.q) }, t); }
    function click(e) {
      const b = e.target.closest('[data-a]'); if (!b || !root.contains(b)) return; const a = b.dataset.a;
      e.stopPropagation(); // (a redraw takes the button out of the page: "a click outside" would close the list)
      if (a === 'fold') { folded = !folded; draw(); return; }
      const x = itemOf(b); if (!x) return; const s = S(x);
      if (a === 'open') o.open(x.id);
      else if (a === 'undo') { if (s.wait) { clearTimeout(s.wait.timer); s.wait = null; if (x.asks.length < 2) s.pick = {}; draw(); } }
      else if (a === 'opt') hold(x, { option: Number(b.dataset.n) }, b.dataset.v);
      else if (a === 'send') send(x);
      else if (a === 'pick') {
        const a = x.asks[Number(b.dataset.i)], v = b.dataset.v; if (!a || (s.many && s.many.includes(a.q))) return; s.err = '';
        if (x.asks.length < 2) { s.pick = { [a.q]: v }; send(x); return; }
        if (s.pick[a.q] === v) delete s.pick[a.q]; else s.pick[a.q] = v;
        if (s.text.trim()) { if (s.wait) clearTimeout(s.wait.timer); s.wait = null; draw(); } else arm(x);
      }
    }
    function input(e) { if (e.target.tagName !== 'TEXTAREA') return; const x = itemOf(e.target); if (!x) return; const s = S(x); s.text = e.target.value; if (s.wait && s.wait.many) { clearTimeout(s.wait.timer); s.wait = null; const n = e.target.closest('.an-c'); for (const m of n.querySelectorAll('em')) m.remove(); n._html = cardHtml(x, s); /* (not drawn anew: he is typing in it) */ } fit(e.target); ready(e.target.closest('.an-c'), x, S(x)); }
    function key(e) { if (e.target.tagName === 'TEXTAREA' && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); const x = itemOf(e.target); if (x) send(x); } }

    async function refresh(fresh) {
      if (going) return going;
      going = (async () => { try { list = await o.get(!!fresh); err = ''; for (const [id, k] of sent) { const x = list.items.find((y) => y.id === id); if (x && x.key !== k) sent.delete(id); } for (const id of st.keys()) { const s = st.get(id); if (!s.wait && !s.sending && !s.text && !list.items.some((y) => y.id === id)) st.delete(id); } } catch (e) { err = e.message || 'Could not read your chats.'; } finally { going = null; } draw(); tell(); })();
      return going;
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); }); // (the phone app put away in those 3 s)
    window.addEventListener('pagehide', flush);
    return {
      refresh, count, flush, closed,
      busy: () => [...st].some(([id, s]) => live(id) && (s.wait || s.sending || s.text.trim())),
      mount(el) { root = el; root.innerHTML = ''; nodes.clear(); el.addEventListener('click', click); el.addEventListener('input', input); el.addEventListener('keydown', key); draw(); refresh(true); },
      unmount() { if (!root) return; root.removeEventListener('click', click); root.removeEventListener('input', input); root.removeEventListener('keydown', key); root = null; nodes.clear(); },
    };
  };
})();
