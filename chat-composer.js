// The Chat view's composer, doing what the CLI's prompt box does: Enter sends (the prompt shows at once, dimmed,
// until the transcript has it), Esc interrupts a working agent, ↑/↓ walk your earlier prompts, "/" or + opens the
// skills/commands picker, a pasted image goes to the agent's prompt as [Image #N] and shows here as a thumbnail.
(function () {
  const box = () => document.getElementById('term-order-input');
  let dict = null; // the mic's take while it's recording (see Mic below)
  const order = () => document.getElementById('term-order');
  const chat = () => termTab === 'conversation';
  const grow = (t) => { t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px'; order().classList.toggle('blank', !t.value.trim()); syncHl(); };

  // ── Images: each pasted or dropped image puts an [Image #N] tag at the caret and a numbered thumbnail above the box,
  // so a prompt can say "compare [Image #1] with [Image #2]". Nothing reaches the agent until Send: then the text and
  // the images go into its prompt in order (main's chatSend), each image where its tag stands. Deleting a tag (or ✕
  // on its thumbnail) drops that image. A screenshot is saved to a file by main first; Send waits for that.
  const atts = new Map(); // agent id → { list: [{ n, url, path, saving }], next }
  const attOf = (id) => { if (!atts.has(id)) atts.set(id, { list: [], next: 1 }); return atts.get(id); };
  const TAG = /\[Image #(\d+)\]/g;
  // A long paste (over 20 lines or 1,500 characters) becomes "[Pasted text #1 · 200 lines]" in the box, like the CLI,
  // with a chip above it to peek (hover), expand back into the box (click) or drop (✕); Send puts the text back in.
  const PASTE = /\[Pasted text #(\d+)[^\]]*\]/g;
  const FILE = /\[File #(\d+)[^\]]*\]/g; // a pasted or dropped file: a chip, its full path on send
  const escA = escHtml; // chat-core.js
  function drawAtt() {
    syncDraft(); // called when the Chat view shows another agent: its own draft and images
    const a = atts.get(selectedId), list = a ? a.list : [], pastes = (a && a.pastes) || [], files = (a && a.files) || [];
    document.getElementById('chat-att').innerHTML = list.map(x => `<span class="att${x.saving ? ' saving' : ''}" data-n="${x.n}"><img src="${x.url}" alt=""><b>${x.n}</b><button type="button" class="att-x" title="Remove" aria-label="Remove image ${x.n}">×</button></span>`).join('')
      + pastes.map(x => `<span class="att doc" data-p="${x.n}" title="${escA(x.text.split('\n').slice(0, 8).join('\n'))}"><span class="doc-i">¶</span><span class="doc-t"><b>Pasted text #${x.n}</b><small>${x.lines} lines · click to expand</small></span><button type="button" class="att-x" title="Remove" aria-label="Remove pasted text ${x.n}">×</button></span>`).join('')
      + files.map(x => `<span class="att doc file" data-f="${x.n}" title="${escA(x.path)}"><span class="doc-i">${FILE_IC}</span><span class="doc-t"><b>${escA(x.name)}</b><small>#${x.n} · ${escA(x.dir || 'file')}</small></span><button type="button" class="att-x" title="Remove" aria-label="Remove ${escA(x.name)}">×</button></span>`).join('');
    order().classList.toggle('has-att', list.length + pastes.length + files.length > 0);
  }
  // A tag deleted from the text drops its image or pasted text (and its chip).
  function pruneAtt() {
    const a = atts.get(selectedId); if (!a || (!a.list.length && !(a.pastes || []).length && !(a.files || []).length)) return;
    const v = box().value, used = new Set([...v.matchAll(TAG)].map(m => +m[1])), usedP = new Set([...v.matchAll(PASTE)].map(m => +m[1])), usedF = new Set([...v.matchAll(FILE)].map(m => +m[1]));
    const keep = a.list.filter(x => used.has(x.n)), keepP = (a.pastes || []).filter(x => usedP.has(x.n)), keepF = (a.files || []).filter(x => usedF.has(x.n));
    if (keep.length !== a.list.length || keepP.length !== (a.pastes || []).length || keepF.length !== (a.files || []).length) { a.list = keep; a.pastes = keepP; a.files = keepF; if (!keep.length) a.next = 1; if (!keepP.length) a.nextP = 1; if (!keepF.length) a.nextF = 1; drawAtt(); }
  }
  function addPaste(text) {
    const a = attOf(selectedId); a.pastes = a.pastes || []; a.nextP = a.nextP || 1;
    const x = { n: a.nextP++, text, lines: text.split('\n').length }; a.pastes.push(x);
    insert(`[Pasted text #${x.n} · ${x.lines} lines] `); drawAtt();
  }
  // A file (not an image) by path: "[File #N]" in the text and a chip above, the quoted path when sent.
  const FILE_IC = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
  function addFileRef(path) {
    const r = pathRef(path); if (!r) return false;
    const a = attOf(selectedId); a.files = a.files || []; a.nextF = a.nextF || 1;
    if (r.img) { a.list.push({ n: a.next, url: fileUrlOf(r.file), path: r.file.replace(/\\/g, '/') }); insert(`[Image #${a.next++}] `); return true; } // an image path: a thumbnail like a pasted image
    const x = { n: a.nextF++, path: r.file, name: r.name, dir: r.dir }; a.files.push(x);
    insert(`[File #${x.n}] `); return true;
  }
  const fileUrlOf = (p) => 'file:///' + encodeURI(String(p).replace(/\\/g, '/').replace(/^\/+/, '')).replace(/#/g, '%23');
  const expandPastes = (text, a) => text.replace(PASTE, (m, n) => { const x = ((a && a.pastes) || []).find(p => p.n === +n); return x ? x.text : m; })
    .replace(FILE, (m, n) => { const x = ((a && a.files) || []).find(p => p.n === +n); return x ? (/\s/.test(x.path) ? `"${x.path}"` : x.path) : m; });
  let saveSeq = 0; const saving = new Map(); // seq → attachment waiting for main's saved path
  function addFiles(files) {
    const id = selectedId; if (id == null) return false;
    let took = false;
    for (const f of files) {
      const p = api.getFilePath(f) || '';
      if (f.type && f.type.startsWith('image/')) {
        const a = attOf(id), x = { n: a.next++, url: URL.createObjectURL(f), path: p.replace(/\\/g, '/'), saving: !p };
        a.list.push(x); took = true;
        // No file on disk (a screenshot, an image dragged from a page): main saves its bytes, not whatever the clipboard holds.
        if (!p) { const seq = ++saveSeq; saving.set(seq, x); f.arrayBuffer().then(b => api.send({ type: 'saveClipboardImage', id, seq, data: new Uint8Array(b), ext: (f.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') }), () => api.send({ type: 'saveClipboardImage', id, seq })); }
        insert(`[Image #${x.n}] `);
      } else if (p) { if (!addFileRef(p)) insert((/\s/.test(p) ? `"${p}"` : p) + ' '); took = true; } // any other file: a chip (a folder: its path, like the CLI)
    }
    drawAtt();
    return took;
  }
  function onImageSaved(msg) {
    const x = saving.get(msg.seq); if (!x) return;
    saving.delete(msg.seq); x.saving = false; x.path = msg.path || ''; drawAtt();
    for (const id of [...queued.keys()]) flush(id);
  }
  // The prompt as ordered parts: text, then each tagged image at its place. A tag whose image is gone stays as text.
  function parts(text, list) {
    const byN = new Map(list.map(x => [x.n, x])), out = []; let last = 0;
    for (const m of text.matchAll(TAG)) { const x = byN.get(+m[1]); if (!x || !x.path) continue; if (m.index > last) out.push({ text: text.slice(last, m.index) }); out.push({ image: x.path }); last = m.index + m[0].length; }
    if (last < text.length) out.push({ text: text.slice(last) });
    return out;
  }
  // A send made while a screenshot is still being saved waits for it (shown as "Attaching…").
  // Sends after it wait behind it, so they go in the order you sent them.
  const queued = new Map(); // agent id → [{ text, list }]
  function flush(id) {
    const q = queued.get(id) || [];
    while (q.length && !q[0].list.some(x => x.saving)) { const m = q.shift(); deliver(id, m.text, m.list); }
    if (!q.length) queued.delete(id);
  }
  // How much text sits in the CLI's own box right now (a message Esc took back, a draft typed there): main erases that
  // many characters before the next send, in turn with its other sends, so it can't ride along. 0 while a dialog is up.
  function cliLeftover(id) {
    const x = typeof xterms !== 'undefined' && xterms.get(id); if (!x || typeof readPromptBox !== 'function') return 0;
    if (screenDialog(bufferRows(x.terminal.buffer.active, 40))) return 0;
    const left = readPromptBox(x.terminal); return left && left.trim() ? left.length + left.split('\n').length + 2 : 0;
  }
  const clearCliBox = (id) => { const n = cliLeftover(id); if (n) api.send({ type: 'cliErase', id, n }); };
  // Every message the chat hands an agent goes through here (the reply box, Retry, an edit, an auto-retry…). Main sends
  // them one at a time per agent; plain text is one paste, a message with images goes images first, then its text.
  function sendText(id, text, list = [], intoDialog = false) { // intoDialog: an answer for a question's own text field
    const erase = intoDialog ? 0 : cliLeftover(id);
    if (list.length) api.send({ type: 'chatSend', id, parts: parts(text, list), erase }); else api.send({ type: 'questPrompt', id, text, erase, intoDialog });
  }
  function deliver(id, text, list, intoDialog = false) {
    sendText(id, text, list, intoDialog);
    chatUi.releasePending(id);
    if (chat()) renderConversation();
  }
  function send() {
    const inp = box(), id = selectedId; if (id == null) return;
    micStop();
    pruneAtt();
    // shown: the bubble while it waits. Its links go back to their addresses, so it renders them as links straight away,
    // as the thread will (a pasted-text tag stays a chip).
    const a = atts.get(id), shown = expandLinks(inp.value.trim(), a), text = expandLinks(expandPastes(inp.value, a), a).trim(), list = a ? a.list.splice(0) : [];
    const pastes = ((a && a.pastes) || []).slice(); // the sent bubble's paste chips open to their text
    const restore = { shown: inp.value, list: list.slice(), pastes, files: ((a && a.files) || []).slice(), links: ((a && a.links) || []).slice() }; // all of it, should Esc take it back
    if (a) { a.next = 1; a.pastes = []; a.nextP = 1; a.files = []; a.nextF = 1; a.links = []; }
    if (!text) { if (chat() && order().classList.contains('busy')) chatUi.stop(); return; } // empty + working: Stop
    if (chat() && /^\/resume$/.test(text) && !list.length) { inp.value = '/resume '; resumeCheck(inp); return; } // the CLI's picker is a full-screen dialog: list here
    const held = list.some(x => x.saving) || queued.has(id); // behind one still attaching, it waits too
    if (chat()) chatUi.addPending(id, shown, list.map(x => x.url), held, text, pastes, restore); // shows the box as typed (paste chips), matches the full text
    inp.value = ''; inp.style.height = ''; syncHl(); order().classList.add('blank'); drawAtt(); saveDraft(id);
    if (held) { (queued.get(id) || queued.set(id, []).get(id)).push({ text, list }); if (chat()) renderConversation(); return; }
    // A question open in the CLI: typed text is your own answer, not the highlighted option. Its "Type something" /
    // "Other" choice takes it; with none, Esc closes the question (as in the CLI) and the text goes as a message.
    const ask = chat() && !list.length ? chatUi.askState() : null;
    if (ask && ask.dialog && ask.options.length >= 2 && !/^\d$/.test(text)) {
      const free = ask.options.findIndex(o => /^(type something|other)\b/i.test(o.label));
      if (free >= 0 && free < 9) { chatUi.dropPending(id); chatUi.askTo(free); setTimeout(() => deliver(id, text, list, true), 400); } // its cursor onto that row (its number would be typed in once there) // an answer, not a message: no bubble waiting for it
      else { api.send({ type: 'termInput', id, data: '\x1b' }); setTimeout(() => deliver(id, text, list), 600); }
      return;
    }
    deliver(id, text, list);
  }
  function insert(text, andSend) {
    const t = box(), s = t.selectionStart ?? t.value.length;
    t.value = t.value.slice(0, s) + text + t.value.slice(t.selectionEnd ?? s); t.focus();
    t.selectionStart = t.selectionEnd = s + text.length; grow(t);
    if (andSend) send();
  }
  const openPicker = () => catalogUi.open({ anchor: order(), insert, focus: () => box().focus() });

  // ── @file suggestions: typing @name lists matching files in the agent's folder; ↑/↓ pick, Enter/Tab insert ──
  // …and "/name" anywhere at a word start lists matching commands and skills (the + picker's catalog), as the CLI does.
  let at = null, atSeq = 0; // { kind: '@' | '/', start, q, files, sel } while the list is open
  const atList = () => document.getElementById('chat-at');
  const catalog = new Map(); // cwd → catalog items (main's 'catalog' message, shared with the + picker)
  function atQuery(t) {
    const before = t.value.slice(0, t.selectionStart), m = /(^|\s)([@/])([^\s@/]*)$/.exec(before);
    return m ? { kind: m[2], start: t.selectionStart - m[3].length - 1, q: m[3] } : null;
  }
  function slashMatches(cwd, q) {
    const items = (catalog.get(cwd) || []).filter(i => i.insert && i.insert.startsWith('/')), lq = q.toLowerCase();
    const rank = (i) => { const n = i.name.toLowerCase(); return n.startsWith(lq) ? 0 : n.includes(lq) ? 1 : (i.desc || '').toLowerCase().includes(lq) ? 2 : -1; };
    return items.map(i => [rank(i), i]).filter(r => r[0] >= 0).sort((a, b) => a[0] - b[0] || a[1].name.length - b[1].name.length).slice(0, 12).map(r => r[1]);
  }
  // "/resume <filter>": the agent's other sessions, newest first; picking one runs "/resume <id>".
  const sessions = new Map(); // agent id → [{ id, title, mtime, size }]
  // Every word typed, in any order ("flow assign" finds "Flow Editor | Assign bookmarks…"), or its session id (or part).
  const resumeHits = (id, q) => { const ws = q.toLowerCase().split(/\s+/).filter(Boolean); return (sessions.get(id) || []).filter(x => ws.every(w => (x.title + ' ' + x.id).toLowerCase().includes(w))); };
  function resumeCheck(t) {
    const m = /^\/resume\s+(.*)$/s.exec(t.value);
    if (!m || !chat()) return false;
    if (!at || at.kind !== 'resume') api.send({ type: 'chatSessions', id: selectedId });
    at = { kind: 'resume', start: 0, q: m[1].trim(), files: resumeHits(selectedId, m[1].trim()), sel: 0 }; drawAt();
    return true;
  }
  function onSessions(msg) {
    sessions.set(msg.id, msg.sessions || []);
    if (at && at.kind === 'resume' && msg.id === selectedId) { at.files = resumeHits(msg.id, at.q); at.sel = 0; drawAt(); }
  }
  function onInput(e) {
    if (!chat()) return;
    linkify.pasted = e.inputType === 'insertFromPaste';
    if (linkify.pasted || /\s/.test(e.data || '') || e.inputType === 'insertLineBreak') { const was = e.target.value; linkify(e.target); if (e.target.value !== was) syncHl(); }
    if (resumeCheck(e.target)) return;
    const m = atQuery(e.target), a = agents.get(selectedId);
    if (!m || !a) return closeAt();
    const opening = !at || at.kind !== m.kind;
    at = { kind: m.kind, start: m.start, q: m.q, files: opening ? [] : at.files, sel: 0 };
    if (m.kind === '@') { if (opening) at.files = agentHits(m.q); api.send({ type: 'chatFiles', id: selectedId, cwd: a.cwd, q: m.q, seq: ++atSeq }); }
    // rescan each time the list opens, so a skill made since shows without a restart (cached list shows meanwhile)
    else { if (opening) api.send({ type: 'catalog', cwd: a.cwd }); at.files = slashMatches(a.cwd, m.q); drawAt(); }
  }
  function onFiles(msg) {
    if (!at || at.kind !== '@' || msg.seq !== atSeq || msg.id !== selectedId) return;
    at.files = agentHits(at.q).concat(msg.files || []); at.sel = 0; drawAt();
  }
  // Your other agents whose @name matches, listed above the files: picking one mentions it (shares its chat).
  function agentHits(q) {
    const lq = q.toLowerCase(), out = [];
    for (const [id, a] of agents) {
      const n = a.agentName; if (!n || a.archived || id === selectedId) continue;
      const r = n.toLowerCase().startsWith(lq) ? 0 : n.toLowerCase().includes(lq) ? 1 : -1;
      if (r >= 0) out.push([r, { agent: n, title: a.title || a.prompt || '' }]);
    }
    return out.sort((x, y) => x[0] - y[0] || x[1].agent.localeCompare(y[1].agent)).slice(0, 5).map(x => x[1]);
  }
  function onCatalog(msg) {
    catalog.set(msg.cwd, msg.items || []);
    const a = agents.get(selectedId);
    if (at && at.kind === '/' && a && a.cwd === msg.cwd) { at.files = slashMatches(a.cwd, at.q); drawAt(); }
    syncHl(); // its /commands can be coloured now
  }
  function drawAt() {
    const l = atList();
    const esc = escHtml; // escaped, not stripped: "A&B.ts" kept its "&"
    // The typed part of each name is marked, so it's clear why it matched.
    const mark = (name) => {
      const ws = at.kind === 'resume' ? at.q.toLowerCase().split(/\s+/).filter(Boolean) : at.q ? [at.q.toLowerCase()] : [];
      const on = new Array(name.length).fill(false), lo = name.toLowerCase();
      for (const w of ws) for (let j = lo.indexOf(w); j >= 0; j = lo.indexOf(w, j + w.length)) for (let k = j; k < j + w.length; k++) on[k] = true;
      let o = ''; for (let k = 0; k < name.length; k++) o += (on[k] && !on[k - 1] ? '<mark>' : '') + esc(name[k]) + (on[k] && !on[k + 1] ? '</mark>' : ''); return o;
    };
    const size = (b) => b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
    const row = (f, k) => {
      if (at.kind === 'resume') return `<div class="at-i${k === at.sel ? ' sel' : ''}" data-k="${k}"><b>${mark(f.title)}</b><span>${fmtTimeAgo(f.mtime)} · ${size(f.size)}${at.q.split(/\s+/).some(w => w && f.id.includes(w.toLowerCase())) ? ' · ' + mark(f.id) : ''}</span></div>`;
      if (at.kind === '/') return `<div class="at-i${k === at.sel ? ' sel' : ''}" data-k="${k}"><b>/${mark(f.name)}</b><span class="d">${esc(f.desc || '')}</span></div>`;
      if (f.agent) return `<div class="at-i${k === at.sel ? ' sel' : ''}" data-k="${k}"><b>@${mark(f.agent)}</b><span>${esc(String(f.title).slice(0, 80))}</span></div>`;
      const i = f.lastIndexOf('/'); return `<div class="at-i${k === at.sel ? ' sel' : ''}" data-k="${k}"><b>${mark(f.slice(i + 1))}</b><span>${i > 0 ? esc(f.slice(0, i)) : ''}</span></div>`;
    };
    l.innerHTML = at && at.files.length ? at.files.map(row).join('')
      : at && at.kind === 'resume' ? `<div class="at-i at-empty"><span>${!sessions.has(selectedId) ? 'Loading sessions…' : at.q ? 'No session matches' : 'No other sessions here'}</span></div>` : ''; // never a blank list
    l.classList.toggle('open', !!(at && (at.files.length || at.kind === 'resume')));
    l.classList.toggle('slash', !!(at && at.kind === '/'));
    l.classList.toggle('resume', !!(at && at.kind === 'resume'));
    const sel = l.querySelector('.sel'); if (sel) sel.scrollIntoView({ block: 'nearest' });
  }
  function closeAt() { at = null; drawAt(); }
  function pickAt(k) {
    const t = box(), f = at && at.files[k]; if (!f) return closeAt();
    if (at.kind === 'resume') { sendText(selectedId, '/resume ' + f.id); t.value = ''; grow(t); return closeAt(); } // in turn with the agent's other sends, leftover box text erased first
    const end = t.selectionStart, ins = at.kind === '/' ? f.insert : '@' + (f.agent || f) + ' ';
    t.value = t.value.slice(0, at.start) + ins + t.value.slice(end); t.selectionStart = t.selectionEnd = at.start + ins.length;
    closeAt(); grow(t); t.focus(); resumeCheck(t);
  }

  // ── Drafts per agent: what you've typed stays with the agent it was for ──
  const drafts = new Map(); let draftFor = null;
  // An unsent draft outlives a restart: kept per conversation (its session id), with its pasted-text, file and link tags.
  // ponytail: pasted images aren't kept (they're files main saved for this run); the text around them is.
  const draftKey = (id) => { const a = typeof agents !== 'undefined' && agents.get(id); return a && a.sessionId ? 'chatDraft:' + a.sessionId : null; };
  let saveTimer = null;
  function saveDraft(id = selectedId) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const k = draftKey(id); if (!k) return;
      const v = id === draftFor ? box().value : drafts.get(id) || '', a = atts.get(id) || {};
      try { if (v.trim()) localStorage.setItem(k, JSON.stringify({ v, pastes: a.pastes || [], files: a.files || [], links: a.links || [] })); else localStorage.removeItem(k); } catch {}
    }, 300);
  }
  function loadDraft(id) {
    const k = draftKey(id); let d = null; try { d = k && JSON.parse(localStorage.getItem(k) || 'null'); } catch {}
    if (!d || typeof d.v !== 'string') return '';
    const a = attOf(id);
    if (Array.isArray(d.pastes) && d.pastes.length) { a.pastes = d.pastes; a.nextP = Math.max(...d.pastes.map(x => x.n)) + 1; }
    if (Array.isArray(d.files) && d.files.length) { a.files = d.files; a.nextF = Math.max(...d.files.map(x => x.n)) + 1; }
    if (Array.isArray(d.links)) a.links = d.links;
    return d.v;
  }
  function syncDraft() {
    if (draftFor === selectedId) return;
    micStop(); // a take belongs to the agent it started on
    if (draftFor != null) drafts.set(draftFor, box().value);
    { const t = box(); t.value = drafts.has(selectedId) ? drafts.get(selectedId) : loadDraft(selectedId); t.selectionStart = t.selectionEnd = t.value.length; grow(t); } // the caret at the draft's end, to type on closeAt();
    draftFor = selectedId;
  }
  box().addEventListener('input', () => saveDraft());

  // Switching Chat ↔ Terminal keeps what you were typing: the reply box's text goes into the CLI's prompt (not sent),
  // and the CLI's prompt comes into the reply box. ponytail: a draft with images stays in the chat (the CLI can't take them as typed).
  // What the chat typed into an agent's CLI box on the way to the terminal, with the draft it came from: back in the
  // chat, a box that still holds it gives that draft back as it was (paste chips, files, links), not the screen's
  // reading of it (a long paste went over as a temp file's path, and a wrapped line came back broken into lines).
  const carried = new Map();
  const squashWs = (s) => String(s || '').replace(/\s+/g, '');
  function carryDraft(from, to) {
    // The box must hold this agent's draft first: switching agent and view in one go (answering another agent's question
    // in its terminal, opening the chat after picking an agent in the terminal) used to carry one agent's draft into the
    // other's CLI, or another agent's CLI text into this one's draft.
    syncDraft();
    const id = selectedId, x = typeof xterms !== 'undefined' && xterms.get(id), t = box(); if (!x) return;
    // Only while the agent is idle: mid-turn each side keeps its own text, so a draft left in the CLI's box can't get
    // merged into the next message sent from the chat.
    const ag = agents.get(id); if (order().classList.contains('busy') || (ag && /^(active|resuming|settling|permission|question)$/.test(ag.status || ''))) return;
    if (from === 'conversation' && to === 'terminal') {
      const a = atts.get(id); if (a && a.list.length) return;
      if (screenDialog(bufferRows(x.terminal.buffer.active, 40))) return; // a dialog is up: the draft would be typed into it
      const v = expandLinks(expandPastes(t.value, a), a); if (!v.trim()) return;
      api.send({ type: 'termInput', id, data: '\x1b[200~' + v.replace(/\r\n?/g, '\n') + '\x1b[201~' });
      carried.set(id, { sent: v, draft: t.value, pastes: a ? a.pastes : [], files: a ? a.files : [], links: a ? a.links : [] });
      t.value = ''; drafts.set(id, ''); if (a) { a.pastes = []; a.files = []; a.links = []; } grow(t); drawAtt(); saveDraft(id);
    } else if (from === 'terminal' && to === 'conversation') {
      if (typeof readPromptBox !== 'function' || t.value.trim()) return;
      const rows = bufferRows(x.terminal.buffer.active, 40);
      if (screenDialog(rows)) return; // a dialog is up: its Ctrl+C would cancel it
      const v = readPromptBox(x.terminal), c = carried.get(id); carried.delete(id);
      if (c && v && (squashWs(v) === squashWs(c.sent) || /^\[Pasted text #\d+[^\]]*\]$/.test(v.trim()) || (c.sent.length > 500 && /^\S*overlord-paste-\d+\.txt$/.test(squashWs(v))))) { // untouched in the CLI: as typed, folded into its paste tag, or (over 500 characters) the temp file main's paste handling typed instead
        const a = attOf(id); a.pastes = c.pastes; a.files = c.files; a.links = c.links;
        t.value = c.draft; drafts.set(id, c.draft); grow(t); drawAtt(); saveDraft(id);
        api.send({ type: 'termInput', id, data: '\x03' }); return;
      }
      if (!v || !v.trim() || /^Try "/.test(v) || /^\d+\.\s/.test(v)) return; // the box's own hint, or a dialog's option
      if (/\[(Pasted text|Image) #\d+/.test(v)) return; // a paste or image only the CLI holds: its placeholder alone would be sent
      t.value = v; drafts.set(id, v); grow(t); saveDraft(id);
      api.send({ type: 'termInput', id, data: '\x03' }); // Ctrl+C with text in the box clears it, as in the CLI
    }
  }
  // A message Esc took back, into the box as it was typed: its text with its tags, and the images, pasted texts, files
  // and links those tags stand for (numbered on from what's already there when the box wasn't empty).
  function restoreDraft(id, r) {
    const a = attOf(id), t = box(), had = id === draftFor ? t.value : drafts.get(id) || '';
    if (had.trim()) { // keep it simple beside other text: the full text, its images numbered on after the box's own
      const nn = new Map(r.list.map(x => [x.n, a.next++]));
      a.list.push(...r.list.map(x => ({ ...x, n: nn.get(x.n) })));
      const text = expandLinks(expandPastes(r.shown, r), r).replace(/\[Image #(\d+)\]/g, (m, n) => nn.has(+n) ? `[Image #${nn.get(+n)}]` : m);
      setDraft(id, had.replace(/\s*$/, '\n') + text); drawAtt(); return;
    }
    a.list = r.list.slice(); a.next = Math.max(0, ...a.list.map(x => x.n)) + 1;
    a.pastes = r.pastes.slice(); a.nextP = Math.max(0, ...a.pastes.map(x => x.n)) + 1;
    a.files = r.files.slice(); a.nextF = Math.max(0, ...a.files.map(x => x.n)) + 1;
    a.links = r.links.slice();
    setDraft(id, r.shown); drawAtt();
  }
  // An agent's draft, on screen or not.
  const getDraft = (id) => (id === draftFor ? box().value : drafts.get(id) || '');
  function setDraft(id, text) {
    drafts.set(id, text);
    if (draftFor === id) { const t = box(); t.value = text; grow(t); t.focus(); t.selectionStart = t.selectionEnd = text.length; }
  }
  // Typing goes to the reply box while the Chat view is open: a printable key, with no Ctrl/Alt/Cmd, pressed while you're
  // not in another field (renaming an agent, a search box, the terminal, an open menu or panel) lands in it. Clicks don't
  // move focus, so nothing fights a field you just opened.
  const shown = () => chat() && selectedId != null && !!document.getElementById('conversation')?.classList.contains('open');
  document.addEventListener('keydown', (e) => {
    const paste = ((e.ctrlKey || e.metaKey) && e.code === 'KeyV') || (e.shiftKey && e.key === 'Insert'); // Ctrl+V pastes into it too (code: any layout)
    if (!shown() || e.altKey || e.isComposing || (!paste && (e.ctrlKey || e.metaKey || e.key.length !== 1))) return;
    const ae = document.activeElement, t = box();
    if (ae === t || (ae && (ae.matches('input, textarea, select, [contenteditable="true"]') || ae.closest('.xterm, [role="dialog"], [role="menu"], [role="listbox"], [data-vis]')))) return; // a visual's tabs take 1–9 and arrows
    if (typeof _renaming !== 'undefined' && _renaming) return;
    if (document.querySelector('.chat-lightbox, #settings-overlay[style*="flex"], #search-overlay[style*="flex"]') || order().classList.contains('dead')) return;
    if (!paste && cardKey(e)) { e.preventDefault(); return; } // an open question/permission card takes 1–9 first, as in the terminal
    t.focus({ preventScroll: true }); t.selectionStart = t.selectionEnd = t.value.length; // the key itself lands in the box
  }, true);

  // With the box empty, a question or permission card takes the terminal's keys: 1–9 pick, Esc denies.
  function cardKey(e) {
    if (e.key === 'Escape') { const b = document.querySelector('#conversation .tail [data-btw="esc"]'); if (b) { b.click(); return true; } } // /btw's card closes first, typed text or not
    if (box().value) return false;
    const tail = document.querySelector('#conversation .tail');
    if (/^[1-9]$/.test(e.key) && tail && tail.querySelector('.card.ask .choices button.free')) { const b = tail.querySelectorAll('.card.ask .choices button:not(.free)')[+e.key - 1]; if (b) { b.click(); return true; } } // the visible rows' numbers
    if (/^[1-9]$/.test(e.key)) { const b = tail && (tail.querySelector(`[data-pick="${+e.key - 1}"]`) || tail.querySelector(`[data-keys="${e.key}"]`) || tail.querySelectorAll('.choices button')[+e.key - 1]); if (b) { b.click(); return true; } }
    const lim = !(tail && tail.querySelector('.card')) && document.querySelector('#conversation .thread > .msg.apierr:last-child .card.limit');
    if (lim) { const b = e.key === '1' || (e.key === 'Enter' && !e.shiftKey) ? lim.querySelector('button[data-autoretry]:not([hidden]), button[data-act="retry"]:not([hidden])') : e.key === '2' ? lim.querySelector('[data-act="switch-acct"]') : e.key === 'Escape' ? lim.querySelector('[data-act="dismiss-limit"]') : null; if (b) { b.click(); return true; } }
    // Folder trust / login: 1–9 pick, Enter takes the primary, Esc the way out (Cancel, Exit).
    const choice = tail && tail.querySelector('.card.choice');
    if (choice) {
      const b = /^[1-9]$/.test(e.key) ? choice.querySelectorAll('.btns button:not([data-choice="-1"])')[+e.key - 1] : e.key === 'Enter' && !e.shiftKey ? choice.querySelector('button.primary[data-choice]') : e.key === 'Escape' ? choice.querySelector('[data-choice="-1"], button.dec[data-choice]') : null;
      if (b) { b.click(); return true; }
    }
    if (e.key === 'Enter' && !e.shiftKey) { const b = tail && tail.querySelector('.card.perm:not(.choice) .btns button.primary, .card.plan-ask .btns button.primary'); if (b) { b.click(); return true; } }
    if (e.key === 'Escape') { const b = tail && (tail.querySelector('[data-keys="esc"]') || tail.querySelector('.card .btns button.dec')); if (b) { b.click(); return true; } }
    if (e.key === 'Escape' && tail && tail.querySelector('.card.ask')) { chatUi.keys(['\x1b']); return true; } // an open question or plan: Esc closes it, as in the CLI
    // The rewind list: ↑/↓ move, Enter picks, Esc cancels, as in the CLI.
    if (tail && tail.querySelector('.card.rewind')) {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') return chatUi.rewindStep(e.key === 'ArrowDown' ? 1 : -1);
      const b = e.key === 'Enter' && !e.shiftKey ? tail.querySelector('.card.rewind .focus[data-rw]') : e.key === 'Escape' ? tail.querySelector('.card.rewind [data-rwx]') : null;
      if (b) { b.click(); return true; }
    }
    // A question card: ↑/↓ move the selection, Enter picks it, as in the CLI's menu.
    if (tail && tail.querySelector('.card.ask [data-hov]')) {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') return chatUi.askStep(e.key === 'ArrowDown' ? 1 : -1);
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') return chatUi.askTab(e.key === 'ArrowRight' ? 1 : -1);
      // Tab stays the browser's (out of the reply box); ←/→ move between a multi-question card's tabs.
      if (e.key === 'Enter' && !e.shiftKey) { const b = tail.querySelector('.card.ask .focus[data-pick]'); if (b) { b.click(); return true; } }
    }
    return false;
  }

  let lastEsc = 0;
  function onKey(e) {
    const t = e.target;
    if (e.isComposing || e.keyCode === 229) return; // an IME's own Enter, arrows and Backspace
    if (at && at.files.length && chat()) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); at.sel = (at.sel + (e.key === 'ArrowDown' ? 1 : at.files.length - 1)) % at.files.length; drawAt(); return; }
      // A command: Enter runs it, as in the CLI (completed first when only part is typed); Tab only completes it.
      if (e.key === 'Enter' && !e.shiftKey && at.kind === '/') { e.preventDefault(); pickAt(at.sel); send(); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickAt(at.sel); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeAt(); return; }
    }
    if (chat() && cardKey(e)) { e.preventDefault(); return; }
    // Claude's suggestion, greyed in the empty box: Tab takes it in to edit or send (never sends by itself).
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && chat() && !t.value && t.dataset.sugg) { e.preventDefault(); t.value = t.dataset.sugg; t.dispatchEvent(new Event('input', { bubbles: true })); return; }
    // A tag goes in one keystroke: Backspace right after "[Image #1]" (or Delete right before it) removes it whole.
    if ((e.key === 'Backspace' || e.key === 'Delete') && t.selectionStart === t.selectionEnd) {
      const at = t.selectionStart, before = t.value.slice(0, at), after = t.value.slice(at);
      const ln = ((atts.get(selectedId) || {}).links || []).find(l => e.key === 'Backspace' ? before.endsWith(l.tok) : after.startsWith(l.tok)); // a link's name goes whole
      if (ln) { e.preventDefault(); const i = e.key === 'Backspace' ? at - ln.tok.length : at; t.value = t.value.slice(0, i) + t.value.slice(i + ln.tok.length); t.selectionStart = t.selectionEnd = i; grow(t); return; }
      const m = e.key === 'Backspace' ? /\[(?:Image #\d+|(?:Pasted text|File) #\d+[^\]]*)\] ?$/.exec(before) : /^\[(?:Image #\d+|(?:Pasted text|File) #\d+[^\]]*)\] ?/.exec(after);
      if (m) {
        e.preventDefault();
        t.value = e.key === 'Backspace' ? before.slice(0, m.index) + after : before + after.slice(m[0].length);
        t.selectionStart = t.selectionEnd = e.key === 'Backspace' ? m.index : at; grow(t); pruneAtt(); return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); return; }
    if (!chat()) return;
    if (e.key === 'Escape' && (order().classList.contains('busy') || chatUi.sending(selectedId))) { e.preventDefault(); chatUi.stop(); return; } // working, or a message still "Sending…": it comes back to the box
    // Esc Esc with an empty box, as in the CLI: its rewind picker (shown over the chat by chat-ui's dialog peek).
    if (e.key === 'Escape' && !t.value) { e.preventDefault(); if (Date.now() - lastEsc < 600) { chatUi.keys(['\x1b', '\x1b']); lastEsc = 0; } else lastEsc = Date.now(); return; }
    // ↑/↓ scroll the chat (inside a draft of several lines they move the caret until its first / last line).
    const firstLine = !t.value.slice(0, t.selectionStart).includes('\n'), lastLine = !t.value.slice(t.selectionEnd).includes('\n');
    if (!e.shiftKey && !e.altKey && ((e.key === 'ArrowUp' && firstLine) || (e.key === 'ArrowDown' && lastLine))) {
      e.preventDefault(); document.getElementById('conversation').scrollBy({ top: e.key === 'ArrowUp' ? -80 : 80 });
    }
    // Page Up / Page Down page the chat from the reply box; Ctrl+End jumps to the latest.
    if (chat() && (e.key === 'PageUp' || e.key === 'PageDown' || (e.key === 'End' && e.ctrlKey))) { const c = document.getElementById('conversation'); e.preventDefault(); c._hand = Date.now(); if (e.key === 'End') c.scrollTop = c.scrollHeight; else { if (e.key === 'PageUp') c._up = true; c.scrollBy({ top: (e.key === 'PageUp' ? -1 : 1) * c.clientHeight * 0.85 }); } }
  }
  // Pasted files: a screenshot goes through main like Alt+V in the terminal; an image file copied in Explorer is attached
  // by path; any other file drops its path into the box. Plain text pastes as usual.
  function onPaste(e) {
    if (!chat() || selectedId == null) return;
    const files = [...(e.clipboardData?.files || [])];
    if (files.length && addFiles(files)) { e.preventDefault(); return; }
    const txt = e.clipboardData?.getData('text/plain') || '';
    // Explorer's "Copy as path" (one or more "C:\…\file.ext" lines): each becomes a chip, not a long path
    const paths = txt.trim().split(/\r?\n/).map(l => l.trim().replace(/^"(.*)"$/, '$1'));
    if (paths.length <= 20 && paths.every(l => pathRef(l))) { e.preventDefault(); paths.forEach(addFileRef); drawAtt(); return; }
    if (txt.length > 1500 || txt.split('\n').length > 20) { e.preventDefault(); addPaste(txt.replace(/\r\n?/g, '\n')); }
  }
  // Files dropped anywhere on the Chat view do the same (the app-wide drop handler would type them into the terminal unseen).
  const pane = document.getElementById('term'), hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  pane.addEventListener('dragover', (e) => { if (!chat() || !hasFiles(e)) return; e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy'; order().classList.add('drop'); });
  pane.addEventListener('dragleave', (e) => { if (!pane.contains(e.relatedTarget)) order().classList.remove('drop'); });
  pane.addEventListener('drop', (e) => { order().classList.remove('drop'); if (!chat() || !e.dataTransfer?.files.length) return; e.preventDefault(); e.stopPropagation(); addFiles([...e.dataTransfer.files]); box().focus(); });

  // An agent row dragged from the list onto the chat box puts @Name at the caret: the message then reaches it
  // with that agent's context (main.js findMentions).
  const AGENT = 'application/x-overlord-agent', isAgent = (e) => [...(e.dataTransfer?.types || [])].includes(AGENT);
  order().addEventListener('dragover', (e) => { if (!chat() || !isAgent(e)) return; e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy'; order().classList.add('drop'); }); // the row allows copy or move, not link
  order().addEventListener('dragleave', (e) => { if (!order().contains(e.relatedTarget)) order().classList.remove('drop'); });
  order().addEventListener('drop', (e) => {
    if (!chat() || !isAgent(e)) return;
    e.preventDefault(); e.stopPropagation(); order().classList.remove('drop');
    const name = e.dataTransfer.getData(AGENT), t = box(); if (!name) return;
    const at = t === document.activeElement ? t.selectionStart : t.value.length, before = t.value.slice(0, at);
    const ins = (before && !/\s$/.test(before) ? ' ' : '') + '@' + name + ' ';
    t.focus(); t.setSelectionRange(at, at); document.execCommand('insertText', false, ins); // keeps undo, fires input
  });
  document.getElementById('term-order-input').addEventListener('paste', onPaste);
  // Inserting a character scrolled the chat itself up ~45 px (the browser revealing the caret walks scroll containers),
  // so typing moved the thread you were reading. Its scroll is put back between the insert and the paint; only sending
  // brings the chat to its latest.
  { let st = null; const c = () => document.getElementById('conversation');
    document.getElementById('term-order-input').addEventListener('beforeinput', () => { const el = c(); st = el ? el.scrollTop : null; });
    document.getElementById('term-order-input').addEventListener('input', () => { const el = c(); if (el && st != null && el.scrollTop !== st) el.scrollTop = st; st = null; }); }
  document.getElementById('term-order-input').addEventListener('input', onInput);
  document.getElementById('term-order-input').addEventListener('blur', () => setTimeout(closeAt, 150));
  document.getElementById('chat-at').addEventListener('mousedown', (e) => { const i = e.target.closest('.at-i'); if (i) { e.preventDefault(); pickAt(+i.dataset.k); } });
  document.getElementById('chat-plus').addEventListener('click', (e) => { e.stopPropagation(); catalogUi.isOpen() ? catalogUi.close() : openPicker(); });
  document.getElementById('chat-plus').addEventListener('mousedown', (e) => e.stopPropagation()); // the picker's outside-click close would reopen it
  document.getElementById('chat-chips').addEventListener('click', (e) => chatUi.onClick(e, agents.get(selectedId), null));
  document.getElementById('term-order-input').addEventListener('input', pruneAtt);
  // ✕ on a thumbnail removes the image and its tag; a click on the picture opens it full size (chat-ui.js).
  document.getElementById('chat-att').addEventListener('click', (e) => {
    const chip = e.target.closest('.att'); if (!chip) return;
    const x = e.target.closest('.att-x'), t = box();
    if (chip.dataset.f) { // a file chip: ✕ drops it and its tag, a click opens the file
      e.stopPropagation();
      const n = +chip.dataset.f, f = ((atts.get(selectedId) || {}).files || []).find(q => q.n === n);
      if (!x) { if (f) api.send({ type: 'openFileAt', cwd: '', file: f.path, line: 0 }); return; }
      t.value = t.value.replace(new RegExp(`\\[File #${n}[^\\]]*\\] ?`), ''); grow(t); pruneAtt(); t.focus();
      return;
    }
    if (chip.dataset.p) { // a pasted-text chip: ✕ drops it, a click puts the text back into the box
      e.stopPropagation();
      const n = +chip.dataset.p, re = new RegExp(`\\[Pasted text #${n}[^\\]]*\\] ?`);
      const p = ((atts.get(selectedId) || {}).pastes || []).find(q => q.n === n);
      t.value = t.value.replace(re, () => (x || !p ? '' : p.text)); grow(t); pruneAtt(); t.focus(); // a function: the text may hold "$&"
      return;
    }
    if (!x) return;
    e.stopPropagation();
    const n = chip.dataset.n;
    t.value = t.value.split(`[Image #${n}] `).join('').split(`[Image #${n}]`).join(''); grow(t); pruneAtt(); t.focus();
  }, true);
  // Typing anywhere in the Chat view goes to the box, like the CLI's always-live prompt: a plain key pressed while
  // focus isn't in another field moves focus here first, so the character lands in the box.
  // Ctrl+` flips Chat ↔ Terminal (from either). In the Chat view, Ctrl+F finds in the chat and Ctrl+↑/↓ jump between
  // your prompts — the terminal's own versions would act on the hidden terminal.
  document.addEventListener('keydown', (e) => {
    if (worldView || selectedId == null) return;
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.code === 'Backquote') { e.preventDefault(); e.stopPropagation(); switchTermTab(termTab === 'conversation' ? 'terminal' : 'conversation'); if (termTab === 'terminal') { const x = xterms.get(selectedId); if (x) x.terminal.focus(); } return; }
    if (!chat()) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && hotkeyLetter(e) === 'f') { e.preventDefault(); e.stopPropagation(); chatUi.openFind(); return; }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); e.stopPropagation(); chatUi.jumpPrompt(e.key === 'ArrowUp' ? -1 : 1); }
  }, true);


  // The box's [Image #N] / [Pasted text #N · …] tags read as chips: a layer behind the textarea draws the same text, the
  // tags in a tint, transparent otherwise, kept on the textarea's size and scroll.
  const hl = document.createElement('div'); hl.id = 'chat-hl'; hl.setAttribute('aria-hidden', 'true');
  box().before(hl);
  const askedCat = new Set(); // folders whose command list was asked for once
  // A link in the box reads as its name, in link colour: a ClickUp task by its real name, a GitHub PR as "repo #N",
  // anything else as site + path (chatUi.linkLabel). The box holds the name; Send puts the address back.
  // ponytail: a name edited by hand stops being a link (Backspace at its end removes it whole, as with the other tags).
  const URL_RE = chatUrlRe(); // chat-core.js: the thread reads links the same way
  // The name sits between invisible marks, so the same words typed in your own text are never taken for the link.
  const LW = String.fromCharCode(0x2060), mkTok = (n) => LW + n + LW;
  function linkify(t) {
    const id = selectedId; if (id == null || !URL_RE.test(t.value)) return;
    const a = attOf(id), v = t.value; a.links ||= [];
    let out = '', last = 0, caret = t.selectionStart;
    for (const m of v.matchAll(new RegExp(URL_RE.source, 'g'))) {
      const end = m.index + m[0].length;
      if (end === v.length && end === t.selectionStart && !linkify.pasted) continue; // still being typed
      const l = chatUi.linkLabel(m[0]); if (!l) continue;
      let tok = mkTok(l.name); for (let k = 2; a.links.some(x => x.tok === tok && x.url !== m[0]); k++) tok = mkTok(`${l.name} (${k})`);
      a.links.push({ tok, url: m[0] });
      out += v.slice(last, m.index) + tok; last = end;
      if (caret >= end) caret += tok.length - m[0].length;
    }
    if (!last) return;
    t.value = out + v.slice(last); t.selectionStart = t.selectionEnd = caret; grow(t);
  }
  const expandLinks = (text, a) => ((a && a.links) || []).reduce((s, l) => s.includes(l.tok) ? s.replace(l.tok, l.url) : s, text).split(LW).join('');
  // A title that came in after the link was put in the box (the page's, or a ClickUp task's): swap it in.
  chatUi.linkWaiters.add(() => {
    const a = atts.get(selectedId), t = box(); if (!a || !a.links) return;
    for (const l of a.links) {
      const n = mkTok(chatUi.linkLabel(l.url).name), i = t.value.indexOf(l.tok);
      if (n === l.tok || i < 0 || a.links.some(x => x !== l && x.tok === n)) continue;
      const s = t.selectionStart; t.value = t.value.slice(0, i) + n + t.value.slice(i + l.tok.length); if (s > i) t.selectionStart = t.selectionEnd = Math.max(i + n.length, s + n.length - l.tok.length);
      l.tok = n;
    }
    grow(t);
  });
  function syncHl() {
    const t = box(), v = t.value;
    // a /command or /skill this agent has (from its catalog) reads in the brand colour, like the CLI
    const a = typeof agents === 'undefined' ? null : agents.get(selectedId), names = new Set((catalog.get(a && a.cwd) || []).filter(i => i.insert && i.insert.startsWith('/')).map(i => i.insert.trim().split(/\s/)[0].toLowerCase()));
    if (a && !catalog.has(a.cwd) && !askedCat.has(a.cwd) && /(^|\s)\/[\w:-]/.test(v)) { askedCat.add(a.cwd); api.send({ type: 'catalog', cwd: a.cwd }); }
    const cmd = /(^|\s)(\/[\w:.-]+)/g, hasCmd = names.size && [...v.matchAll(cmd)].some(m => names.has(m[2].toLowerCase()));
    const esc = escHtml;
    const toks = ((atts.get(typeof agents === 'undefined' ? null : selectedId) || {}).links || []).map(l => l.tok).filter(k => v.includes(k));
    // Link names are drawn by this layer in link colour, so the box's own text goes see-through while there are any.
    t.classList.toggle('hl-txt', toks.length > 0); hl.classList.toggle('txt', toks.length > 0);
    // @Name of one of your agents: the same chip as in the sent message (chat-ui mentionChips), drawn behind the typed text
    const e = esc(v), ment = v.includes('@') ? chatUi.mentionChips(e, (id, ag, hue, typed) => `<mark class="ment" style="--h:${hue}">${typed}</mark>`) : e;
    if (!/\[(Image|Pasted text|File) #\d+/.test(v) && !hasCmd && !toks.length && ment === e) { if (hl.innerHTML) hl.innerHTML = ''; hl.hidden = true; return; }
    hl.hidden = false;
    let h = ment.replace(/\[(?:Image #\d+|Pasted text #\d+[^\]]*|File #\d+[^\]]*)\]/g, m => `<mark>${m}</mark>`)
      .replace(cmd, (m, sp, c) => names.has(c.toLowerCase()) ? `${sp}<mark class="cmd">${c}</mark>` : m);
    for (const k of toks.sort((x, y) => y.length - x.length)) h = h.split(esc(k)).join(`<mark class="lnk">${esc(k)}</mark>`);
    hl.innerHTML = h + '\n';
    hl.style.top = t.offsetTop + 'px'; hl.style.left = t.offsetLeft + 'px'; hl.style.width = t.clientWidth + 'px'; hl.style.height = t.clientHeight + 'px';
    hl.scrollTop = t.scrollTop;
  }
  box().addEventListener('input', syncHl); box().addEventListener('scroll', () => { hl.scrollTop = box().scrollTop; });
  new ResizeObserver(syncHl).observe(box()); new ResizeObserver(syncHl).observe(order()); // chips above push the box down

  // ── Mic: records a take from the default microphone; while it records the box turns into a live level meter and the
  // mic into a stop button. Stop (click, or Enter) and whisper on this machine (main.js → whisper.js) writes the whole
  // take in at the caret: one pass over the full take reads far better than live guesses. Esc throws the take away. A
  // take still transcribing when you switch agent lands in that agent's draft. ──
  const mic = document.getElementById('chat-mic');
  if (mic) mic.insertAdjacentHTML('beforeend', '<svg class="stop" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2"/></svg><svg class="ring" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="13"/><circle class="p" cx="16" cy="16" r="13"/></svg><b class="pct"></b>');
  // The engine downloads the first time the mic is used (main.js 'dictateSetup'): the mic shows the progress, then
  // pops back ready. When it's already on disk the take starts at once and the engine loads while you talk.
  let engine = null; // null: not checked yet · { pct }: downloading · 'ready'
  box().insertAdjacentHTML('beforebegin', '<div id="chat-voice" aria-live="polite"><canvas></canvas><span class="m"></span><span class="t"></span></div>');
  const voice = document.getElementById('chat-voice'), BAR = 50; // a new bar every 50 ms
  // The recorder runs on the audio thread and hands over 4096 samples at a time, so a busy page (a burst of agent
  // output redrawing the chat) delays the audio but never drops it. 'end' flushes what it holds and answers 'end'.
  const WORKLET = URL.createObjectURL(new Blob([`registerProcessor('take', class extends AudioWorkletProcessor {
    constructor() { super(); this.b = []; this.n = 0; this.port.onmessage = () => { this.flush(); this.port.postMessage('end'); }; }
    flush() { if (!this.n) return; const o = new Float32Array(this.n); let k = 0; for (const c of this.b) { o.set(c, k); k += c.length; } this.port.postMessage(o, [o.buffer]); this.b = []; this.n = 0; }
    process(i) { const c = i[0] && i[0][0]; if (c) { this.b.push(c.slice(0)); this.n += c.length; if (this.n >= 4096) this.flush(); } return true; }
  });`], { type: 'text/javascript' }));
  let takes = 0; const pending = new Map(); // take number → agent id, while whisper works on it
  function drawMic() {
    const busy = !dict && pending.size > 0;
    order().classList.toggle('voice', !!dict || busy); order().classList.toggle('voice-busy', busy);
    if (busy) voice.querySelector('.t').textContent = 'Transcribing…';
    if (!mic) return;
    const dl = engine && engine !== 'ready' && engine.pct != null;
    mic.classList.toggle('on', !!dict); mic.classList.toggle('busy', busy); mic.classList.toggle('dl', !!dl);
    if (dl) { mic.querySelector('.ring .p').setAttribute('stroke-dasharray', `${(engine.pct || 0) * 0.8168} 81.68`); mic.querySelector('.pct').textContent = engine.pct == null ? '' : engine.pct; mic.title = `Downloading speech engine… ${engine.pct || 0}%`; mic.setAttribute('aria-label', mic.title); return; }
    mic.setAttribute('aria-pressed', String(!!dict)); mic.setAttribute('aria-label', dict ? 'Stop dictating' : 'Dictate');
    mic.title = dict ? 'Stop and write it in (Enter) · Esc to discard' : busy ? 'Writing what you said…' : 'Dictate (Ctrl+Shift+M)';
  }
  // The meter: one bar per 50 ms of how loud you are, newest on the right, scrolling left like a voice memo.
  function meter(d) {
    const cv = voice.querySelector('canvas'), g = cv.getContext('2d'), buf = new Float32Array(d.an.fftSize);
    let last = 0;
    const frame = (now) => {
      if (dict !== d) return;
      d.an.getFloatTimeDomainData(buf); let sq = 0; for (const v of buf) sq += v * v;
      d.peak = Math.max(d.peak || 0, Math.sqrt(sq / buf.length));
      if (now - last >= BAR) { last = now; d.bars.push(Math.min(1, Math.sqrt(d.peak) * 3)); d.peak = 0; } // sqrt: quiet speech still shows
      const dpr = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
      g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h); g.fillStyle = getComputedStyle(cv).color;
      const step = 5, n = Math.floor(w / step);
      for (let i = 0; i < n; i++) {
        const v = d.bars[d.bars.length - n + i], bh = v === undefined ? 2 : Math.max(2, v * h);
        g.globalAlpha = v === undefined ? 0.25 : 1; g.beginPath(); g.roundRect(i * step, (h - bh) / 2, 3, bh, 1.5); g.fill();
      }
      const s = Math.floor((Date.now() - d.t0) / 1000); voice.querySelector('.t').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }
  async function micStart() {
    const d = dict = { id: selectedId, chunks: [], bars: [], t0: Date.now() };
    const cv = voice.querySelector('canvas'); cv.getContext('2d').clearRect(0, 0, cv.width, cv.height); voice.querySelector('.t').textContent = '0:00'; voice.querySelector('.m').textContent = ''; // not the last take's bars
    drawMic(); box().focus(); api.send({ type: 'dictateWarm' }); // the engine unloads when idle; it loads again while you talk
    try {
      d.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } }); // whisper reads raw speech better than Chrome's cleaned-up version
      if (dict !== d) return d.stream.getTracks().forEach((k) => k.stop()); // stopped before the mic opened
      const label = (d.stream.getAudioTracks()[0] || {}).label || '', m = voice.querySelector('.m');
      m.textContent = label.replace(/^(Default|Communications) - /, ''); m.title = label; // which mic is listening: the wrong default shows here, not as wrong words
      d.ctx = new AudioContext({ sampleRate: 16000 }); // whisper's rate; the browser resamples
      await d.ctx.audioWorklet.addModule(WORKLET);
      if (dict !== d) { d.stream.getTracks().forEach((k) => k.stop()); return d.ctx.close(); }
      const src = d.ctx.createMediaStreamSource(d.stream), node = d.node = new AudioWorkletNode(d.ctx, 'take');
      node.port.onmessage = (e) => { if (e.data === 'end') { if (d.finish) d.finish(); } else d.chunks.push(e.data); };
      d.an = d.ctx.createAnalyser(); d.an.fftSize = 512;
      const mute = d.ctx.createGain(); mute.gain.value = 0; // the recorder only runs when wired to the speakers; silence that, it hummed
      src.connect(node); src.connect(d.an); node.connect(mute); mute.connect(d.ctx.destination);
      meter(d);
    } catch (e) { if (dict === d) { dict = null; drawMic(); } showToast('Mic: ' + e.message); }
  }
  function micStop(discard) {
    const d = dict; if (!d) return; dict = null;
    if (d.stream) d.stream.getTracks().forEach((k) => k.stop()); // the mic light goes off now; the recorder still holds the tail
    const take = ++takes; if (!discard) pending.set(take, d.id); // "Transcribing…" from the click on
    d.finish = () => {
      if (d.fin) return; d.fin = true; clearTimeout(d.tm); if (d.ctx) d.ctx.close();
      const n = d.chunks.reduce((s, c) => s + c.length, 0), all = new Float32Array(n); let o = 0; for (const c of d.chunks) { all.set(c, o); o += c.length; }
      const a = agents.get(d.id), shell = document.getElementById('chat-shell');
      if (discard || n <= 16000 * 0.3) pending.delete(take); // under a third of a second is a mis-click
      else if (!all.some((v) => Math.abs(v) > 0.02)) { pending.delete(take); showToast('Mic: nothing heard. Is the right mic the default?'); } // whisper turns silence into "you"
      else api.send({ type: 'dictate', take, wav: wavBytes(all, 16000), hint: dictVocab(a && a.cwd ? baseName(a.cwd) : '', shell ? shell.textContent.slice(-4000) : '') });
      drawMic();
    };
    if (d.node && !discard) { d.node.port.postMessage('end'); d.tm = setTimeout(d.finish, 1000); } else d.finish();
    drawMic(); box().focus();
  }
  function micToggle() {
    if (dict) return micStop();
    if (engine === 'ready') return micStart();
    if (!engine) { engine = {}; api.send({ type: 'dictateSetup' }); drawMic(); } // the reply starts the take, or shows the download
  }
  function onDictation(m) {
    if (m.setup) {
      const downloaded = engine && engine.pct != null;
      if (m.reset) { engine = null; if (m.toast) showToast(m.toast); }
      else if (m.error) { engine = null; showToast('Mic: ' + m.error); }
      else if (m.ready) { engine = 'ready'; if (downloaded) { mic.classList.remove('pop'); void mic.offsetWidth; mic.classList.add('pop'); } else micStart(); } // after a download it waits for your click
      else engine = { pct: m.pct };
      return drawMic();
    }
    const id = pending.get(m.take); if (id === undefined) return;
    if (m.t === 'status') return showToast(m.text);
    pending.delete(m.take); drawMic();
    if (m.t === 'error') return showToast('Mic: ' + m.text);
    if (!m.text) return showToast('Mic: no words heard');
    if (id !== selectedId) { drafts.set(id, dictJoin(drafts.has(id) ? drafts.get(id) : loadDraft(id), m.text, '')); return; }
    const t = box(), pre = t.value.slice(0, t.selectionStart), post = t.value.slice(t.selectionEnd);
    t.value = dictJoin(pre, m.text, post);
    const at = t.value.length - post.length; t.setSelectionRange(at, at); t.focus();
    t.dispatchEvent(new Event('input')); // grows the box and redraws its state like typing would
  }
  if (mic) { mic.addEventListener('mousedown', (e) => e.preventDefault()); mic.addEventListener('click', micToggle); } // mousedown kept off so the box keeps its caret
  // While recording, Enter writes the take in instead of sending; Esc throws it away.
  box().addEventListener('keydown', (e) => { if (!dict || (e.key !== 'Escape' && e.key !== 'Enter')) return; e.preventDefault(); e.stopImmediatePropagation(); micStop(e.key === 'Escape'); }, true);
  document.addEventListener('keydown', (e) => { if (e.ctrlKey && e.shiftKey && e.code === 'KeyM' && chat()) { e.preventDefault(); micToggle(); } });

  // A /command's description (a tooltip on it in a message): from the selected agent's catalog, fetched once if needed.
  function cmdItem(cmd) {
    const a = agents.get(selectedId); if (!a) return null;
    if (!catalog.has(a.cwd)) { api.send({ type: 'catalog', cwd: a.cwd }); return null; }
    return catalog.get(a.cwd).find(x => (x.insert || '').trim() === cmd || '/' + x.name === cmd) || null;
  }
  const cmdPath = (cmd) => cmdItem(cmd)?.path || '';
  function cmdDesc(cmd) {
    const i = cmdItem(cmd), d = i ? i.desc || '' : ''; return d.length > 280 ? d.slice(0, 279) + '…' : d;
  }
  // Focus guard: while you're typing in the reply box, nothing but your own click or shortcut may take the caret
  // (a terminal, a peek, a redraw). A theft right after a plain keystroke goes straight back, and its caller is logged.
  { let typedAt = 0, userAt = 0;
    document.addEventListener('pointerdown', () => { userAt = performance.now(); }, true);
    document.addEventListener('keydown', (e) => {
      if (e.target === box() && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== 'Tab' && e.key !== 'Escape') typedAt = performance.now();
      else userAt = performance.now();
    }, true);
    document.addEventListener('focusin', (e) => {
      const t = box(), now = performance.now();
      if (!t || e.target === t || e.relatedTarget !== t || now - typedAt > 2000 || userAt > typedAt) return;
      if (e.target.closest && e.target.closest('[role="dialog"], [role="menu"], [role="listbox"]')) return;
      const who = (new Error().stack || '').split('\n').slice(2, 6).map(l => l.trim()).join(' < ');
      api.send({ type: 'perfLog', text: 'focus-guard: ' + (e.target.id || e.target.className || e.target.tagName) + ' took the reply box: ' + who });
      t.focus();
    }, true);
    window.addEventListener('blur', () => { const now = performance.now(); if (now - typedAt < 2000 && userAt < typedAt && document.activeElement === box()) api.send({ type: 'perfLog', text: 'focus-guard: the window lost focus while typing (an embedded view or another app took it)' }); });
  }
  window.chatComposer = { cmdDesc, cmdPath, send, insert, onKey, onFiles, onSessions, setDraft, restoreDraft, getDraft, carryDraft, clearCliBox, sendText, onCatalog, onImageSaved, drawAtt, onDictation, micStop };
})();
