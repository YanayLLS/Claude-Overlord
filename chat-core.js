// Chat view helpers with no DOM: how a tool call reads ("Ran git status"), what a run of calls sums up to
// ("Ran 2 commands, read 3 files"), and an edit's line diff. Page globals, and module.exports for the tests.

const baseName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
const hostOf = (u) => { try { return new URL(u).host; } catch { return u || ''; } };

// { kind, verb, target, mono }: kind picks the icon and how the summary counts it; target is shown mono when it's code.
function toolView(ev, running) {
  const a = ev.args || {}, n = ev.name || '';
  const v = (done, now) => running ? now : done;
  switch (n) {
    case 'Bash': case 'PowerShell': return a.description ? { kind: 'cmd', verb: v('Ran', 'Running'), target: a.description, mono: false } : { kind: 'cmd', verb: v('Ran', 'Running'), target: a.command || '', mono: true };
    case 'Read': return { kind: 'read', verb: v('Read', 'Reading'), target: baseName(a.file_path), mono: true };
    case 'Edit': case 'MultiEdit': return { kind: 'edit', verb: v('Edited', 'Editing'), target: baseName(a.file_path), mono: true };
    case 'Write': return { kind: 'edit', verb: v('Wrote', 'Writing'), target: baseName(a.file_path), mono: true };
    case 'NotebookEdit': return { kind: 'edit', verb: v('Edited', 'Editing'), target: baseName(a.notebook_path), mono: true };
    case 'Grep': return { kind: 'search', verb: v('Searched', 'Searching'), target: a.pattern || '', mono: true };
    case 'Glob': return { kind: 'search', verb: v('Listed', 'Listing'), target: a.pattern || a.glob || '', mono: true };
    case 'WebFetch': return { kind: 'web', verb: v('Fetched', 'Fetching'), target: hostOf(a.url), mono: false };
    case 'WebSearch': return { kind: 'web', verb: v('Searched the web', 'Searching the web'), target: a.query || '', mono: false };
    case 'Task': case 'Agent': return { kind: 'agent', verb: v('Agent', 'Running'), target: a.description || a.subagent_type || '', mono: false };
    case 'TodoWrite': return { kind: 'todo', verb: v('Updated the plan', 'Updating the plan'), target: '', mono: false };
    case 'AskUserQuestion': return { kind: 'ask', verb: v('Asked', 'Asking'), target: a.question || '', mono: false };
    case 'ExitPlanMode': return { kind: 'plan', verb: v('Proposed a plan', 'Proposing a plan'), target: '', mono: false };
    case 'Artifact': return a.title || a.file_path ? { kind: 'artifact', verb: v('Published', 'Publishing'), target: a.title || baseName(a.file_path), mono: !a.title } : { kind: 'artifact', verb: v('Used Artifacts', 'Using Artifacts'), target: a.action || '', mono: false };
    // Loading deferred tools: the CLI says "Calling overlord-browser…" (the MCP servers named in "select:…"), not ToolSearch.
    case 'ToolSearch': { const sv = [...new Set([...String(a.query || '').matchAll(/mcp__([^_]+(?:_[^_]+)*?)__/g)].map(m => m[1]))]; return { kind: 'tool', verb: v('Called', 'Calling'), target: sv.join(', ') || String(a.query || '').replace(/^select:/, ''), mono: false }; }
    case 'Skill': return { kind: 'tool', verb: v('Used skill', 'Using skill'), target: a.skill || '', mono: true };
    default: if (isVisualTool(n)) return { kind: 'tool', verb: v('Showed', 'Drawing'), target: a.title || 'a visual', mono: false };
      return { kind: 'tool', verb: n.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '').replace(/_/g, ' ') || 'Tool', target: '', mono: false };
  }
}

// "Ran 2 commands, read 3 files, edited main.js": the collapsed line for a run of calls, like Claude's apps.
function groupSummary(evs) {
  const by = {};
  for (const ev of evs) { const t = toolView(ev); (by[t.kind] ||= []).push(t); }
  const n = (k) => (by[k] || []).length;
  const pl = (c, one, many) => c === 1 ? one : `${c} ${many}`;
  const files = (k) => [...new Set(by[k].map(t => t.target).filter(Boolean))];
  const parts = [];
  if (n('cmd')) parts.push('ran ' + pl(n('cmd'), 'a command', 'commands'));
  if (n('read')) { const f = files('read'); parts.push('read ' + (f.length === 1 ? f[0] : pl(f.length || n('read'), 'a file', 'files'))); }
  if (n('edit')) { const f = files('edit'); parts.push('edited ' + (f.length === 1 ? f[0] : pl(f.length || n('edit'), 'a file', 'files'))); }
  if (n('search')) parts.push('searched ' + pl(n('search'), 'once', 'times'));
  if (n('web')) parts.push('browsed ' + pl(n('web'), 'a page', 'pages'));
  if (n('agent')) parts.push('ran ' + pl(n('agent'), 'an agent', 'agents'));
  if (n('todo')) parts.push('updated the plan');
  if (n('ask')) parts.push('asked ' + pl(n('ask'), 'a question', 'questions'));
  if (n('plan')) parts.push('proposed a plan');
  if (n('tool')) parts.push('used ' + pl(n('tool'), 'a tool', 'tools'));
  if (n('artifact')) parts.push('used ' + pl(n('artifact'), 'Artifacts', 'Artifacts calls'));
  const s = parts.join(', ') || pl(evs.length, 'used a tool', 'tools used');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Line diff (LCS) of an edit: rows of { t: ' ' | '-' | '+', s }, unchanged runs folded to 3 lines of context.
// ponytail: O(n·m) table, capped at DIFF_CELLS; bigger edits show as all-removed then all-added.
const DIFF_CELLS = 400000;
function lineDiff(oldText, newText) {
  const lines = (t) => t ? String(t).replace(/\n$/, '').split('\n') : []; // a closing newline isn't an extra blank row
  const a = lines(oldText), b = lines(newText);
  let rows = [];
  if (a.length * b.length > DIFF_CELLS) rows = a.map(s => ({ t: '-', s })).concat(b.map(s => ({ t: '+', s })));
  else {
    const m = a.length, n = b.length, L = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < m && j < n) { if (a[i] === b[j]) { rows.push({ t: ' ', s: a[i] }); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) rows.push({ t: '-', s: a[i++] }); else rows.push({ t: '+', s: b[j++] }); }
    while (i < m) rows.push({ t: '-', s: a[i++] });
    while (j < n) rows.push({ t: '+', s: b[j++] });
  }
  const add = rows.filter(r => r.t === '+').length, del = rows.filter(r => r.t === '-').length;
  const out = [];
  for (let k = 0; k < rows.length; k++) {
    if (rows[k].t !== ' ') { out.push(rows[k]); continue; }
    let e = k; while (e < rows.length && rows[e].t === ' ') e++;
    const run = rows.slice(k, e), head = k === 0 ? 0 : 3, tail = e === rows.length ? 0 : 3;
    if (run.length > head + tail + 1) { out.push(...run.slice(0, head), { t: '…', s: '' }, ...run.slice(run.length - tail)); }
    else out.push(...run);
    k = e - 1;
  }
  return { rows: out, add, del };
}

// @file suggestions: file name starting with the query, then containing it, then the path containing it, then the
// query's letters in order (fuzzy). Shorter paths first within a rank. q '' lists the shallowest files.
function matchFiles(files, q, max = 12) {
  q = String(q || '').toLowerCase().replace(/\\/g, '/');
  const rank = (f) => {
    const p = f.toLowerCase(), b = baseName(p);
    if (!q) return 0;
    if (b.startsWith(q)) return 0; if (b.includes(q)) return 1; if (p.includes(q)) return 2;
    let i = 0; for (const ch of p) if (ch === q[i]) i++;
    return i === q.length ? 3 : -1;
  };
  return files.map(f => [rank(f), f]).filter(r => r[0] >= 0)
    .sort((x, y) => x[0] - y[0] || x[1].split('/').length - y[1].split('/').length || x[1].length - y[1].length)
    .slice(0, max).map(r => r[1]);
}

// git's unified diff → [{ file, add, del, created, deleted, rows: [{ t: ' '|'+'|'-'|'…', s }] }], hunks separated by a fold.
// Rows carry their line number (n: the new file's, or the old file's for a removed line); each hunk opens with a fold
// row holding git's context ("function foo()") and its first line.
function parseUnified(text) {
  const files = []; let f = null, oldN = 0, newN = 0, hunk = false; // in a hunk, "--- x" is a removed "-- x", not a header
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('diff --git ')) { const m = / b\/(.+)$/.exec(line); f = { file: m ? m[1] : line.slice(11), add: 0, del: 0, created: false, deleted: false, rows: [] }; files.push(f); hunk = false; continue; }
    if (!f) continue;
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(line);
    if (line.startsWith('new file mode')) f.created = true;
    else if (line.startsWith('deleted file mode')) f.deleted = true;
    else if (h) { hunk = true; oldN = +h[1]; newN = +h[2]; f.rows.push({ t: '…', s: line.replace(/^(@@[^@]*@@).*$/, '$1') + (h[3] ? ' ' + h[3] : ''), n: newN }); }
    else if (!hunk && /^(---|\+\+\+|index |similarity|rename |old mode|new mode|Binary)/.test(line)) continue;
    // o / n: the line's number in the old and the new file (a removed line has no new number, an added one no old).
    else if (line[0] === '+') { f.rows.push({ t: '+', s: line.slice(1), n: newN++ }); f.add++; }
    else if (line[0] === '-') { f.rows.push({ t: '-', s: line.slice(1), o: oldN++ }); f.del++; }
    else if (line[0] === ' ') { f.rows.push({ t: ' ', s: line.slice(1), o: oldN++, n: newN++ }); }
  }
  return files;
}

// "main.js:2032", "src/a/b.ts:12:5", "C:\w\x.py:7" in a reply → [{ index, length, file, line }]. A name needs an
// extension and the line a number, so "12:30" or "http://x:80" don't count.
const FILE_REF = /(^|[\s(\[`'"*>])((?:[A-Za-z]:[\\/])?(?:[\w.@-]+[\\/])*[\w@-][\w.@-]*\.[A-Za-z][\w]{0,7}):(\d{1,6})(?::\d+)?(?=$|[\s)\]`'",.;:!?<*])/g;
function fileRefs(text) {
  const out = []; let m;
  FILE_REF.lastIndex = 0;
  while ((m = FILE_REF.exec(text))) { if (/^https?$/i.test(m[2])) continue; out.push({ index: m.index + m[1].length, length: m[0].length - m[1].length, file: m[2], line: +m[3] }); }
  return out;
}

// A whole inline-code span that is one absolute file path ("C:\\w\\shot.png", "~/x/a.md", "/home/a/b.ts") → { file, name,
// dir, img }: shown as the file's name with its folder, the full path on hover. Relative names stay code.
function pathRef(text) {
  const t = String(text || '').trim();
  if (!/^(?:[A-Za-z]:[\\/]|~[\\/]|\/)[^\n<>"|?*]*[^\\/\s]\.[A-Za-z0-9]{1,8}$/.test(t)) return null;
  const parts = t.split(/[\\/]/).filter(Boolean);
  return { file: t, name: parts[parts.length - 1], dir: parts.length > 1 ? parts[parts.length - 2] : '', img: /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(t) };
}
// A path relative to the agent's folder ("src/x.js", "..\a\b.md"): at least one folder, so `a.cwd` stays code.
function relPathRef(text) {
  const t = String(text || '').trim();
  if (!/^(?:\.{1,2}[\\/])*[\w.@-]+(?:[\\/][\w.@-]+)+\.[A-Za-z0-9]{1,8}$/.test(t)) return null;
  const parts = t.split(/[\\/]/).filter(Boolean);
  return { file: t, name: parts[parts.length - 1], dir: parts[parts.length - 2] || '', img: false }; // ponytail: no image thumb, its file:// url needs the agent's folder
}

// Dictated words dropped in at the caret: a space before them unless the text there already ends in whitespace, and one
// after unless what follows starts with it. The recognizer capitalises every phrase, so mid-sentence its first letter
// goes lower case (not "I" or an acronym like "API").
// A recorded take as a 16-bit mono WAV file (what whisper reads): the 44-byte header, then each sample clamped to ±1.
function wavBytes(samples, rate) {
  const b = new ArrayBuffer(44 + samples.length * 2), v = new DataView(b), str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) { const x = Math.max(-1, Math.min(1, samples[i])); v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
  return b;
}

// Words whisper can't guess from sound alone, for its prompt: the project's name and the code-ish words on screen (file
// names, camelCase, snake_case, kebab-case, acronyms), newest first, so it spells what it hears their way.
function dictVocab(project, text) {
  const code = (text.replace(/\bhttps?:\/\/\S+/g, ' ').match(/[A-Za-z][\w.-]*\w/g) || []).reverse().filter((w) => /[a-z][A-Z]|[._-][A-Za-z]|^[A-Z]{2,}$/.test(w));
  return [...new Set([project, ...code].filter(Boolean))].slice(0, 25).join(', ');
}
function dictJoin(pre, words, post) {
  if (!words) return pre + post;
  if (pre.trim() && !/[.!?:]\s*$|\n\s*$/.test(pre) && !/^(I\b|[A-Z]{2,})/.test(words)) words = words[0].toLowerCase() + words.slice(1);
  return pre + (pre && !/\s$/.test(pre) ? ' ' : '') + words + (post && !/^\s/.test(post) ? ' ' : '') + post;
}

// The reply Claude is still writing, read off the CLI's screen rows (the transcript only gets a block once it's done):
// the newest "● text" block between the latest prompt and the working spinner. '' when there's none, it's a tool call,
// or the turn is over. ponytail: plain text as the CLI drew it (its markdown already rendered); the transcript's
// version replaces it as soon as the block lands.
function liveReply(lines) {
  let s = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 60); i--) if (/^\s*[·✢✳✶✻✽*]\s+\p{Lu}[^…]{0,40}…\s*\(/u.test(lines[i])) { s = i; break; }
  if (s < 0) return '';
  let b = -1, queued = false, end = s;
  for (let i = s - 1; i >= Math.max(0, s - 400); i--) {
    // Messages typed while it works wait between the reply and the spinner ("> text" rows, then "⎿ Queued · …"):
    // skipped up to the blank row above them, so they don't read as the latest prompt (the reply above is this turn's).
    if (/^\s*⎿\s+Queued\b/.test(lines[i])) { queued = true; continue; }
    if (queued) { if (lines[i].trim()) continue; queued = false; end = i; }
    if (/^\s*[●⏺]\s/.test(lines[i])) { b = i; break; }
    // A running call's ● blinks: on its blank frames "  Bash(…)" / "  ⎿ Running…" is still a call, newer than any text.
    if (/^\s{0,2}([A-Z][\w-]*\(|⎿\s)/.test(lines[i])) return '';
    // The latest prompt (today's CLI draws a sent message as "❯ text", older ones "> text"), or the last turn's footer
    // ("✻ Brewed for 2s · done 2:52 PM"): no reply yet this turn - the ● above them is the previous answer.
    if (/^\s*[>❯]\s/.test(lines[i]) || /^\s*[·✢✳✶✻✽*]\s+\p{Lu}\S* for \d/u.test(lines[i])) return '';
  }
  if (b < 0) return '';
  const first = lines[b].replace(/^\s*[●⏺]\s+/, '');
  if (/^[A-Z][\w-]*(\(|$)/.test(first)) return ''; // "● Bash(…)", "● Read(…)": a call, its row is in the chat already
  // "● Calling overlord-browser… (ctrl+o to expand)", "● Read 3 files (ctrl+o to expand)": calls the CLI folded into one line
  if (/\(ctrl\+o to expand\)\s*$/.test(first)) return '';
  const body = [first, ...lines.slice(b + 1, end).map(l => l.replace(/^ {2}/, ''))];
  while (body.length && !body[body.length - 1].trim()) body.pop();
  return body.join('\n').trim();
}

// A full-screen CLI dialog (double-Esc rewind, /config, /model, /permissions, /mcp…) is up: its "Esc to cancel/exit"
// footer is among the last rows. The normal prompt ends in its box and mode line instead. Or a panel drawn inline just
// above the prompt box (/btw's answer, a skill's or command's own UI) with the same kind of footer: the chat has no
// card for those, so it shows the terminal rather than hide them (and nothing is typed into them).
function screenDialog(rows, panels = true) { // panels false: only a full-screen one (a menu's reader: a list in an inline panel isn't a menu)
  const tail = rows.filter(r => r.trim()).slice(-3), full = dialogFooter(tail.join('\n')) || tail.some(r => PRESS_ENTER.test(r)); // /login's last panel has no Esc
  return panels ? full || screenPanel(rows) : full && !screenPanel(rows);
}
const PRESS_ENTER = /\bPress Enter to continue\b[.…]?\s*$/i;
// A footer the terminal wrapped ("… · Esc" / "to close": the hidden terminal is narrow) still reads as one line.
const dialogFooter = (t) => { t = t.replace(/\s+/g, ' '); return /\besc to (cancel|exit|go back|close|dismiss)\b/i.test(t) && !/esc to interrupt/i.test(t); };
// The panel kind (the chat opens the terminal beside it, in the split): one drawn just above the prompt box, or /btw's
// answer, which takes the bottom of the screen itself when the agent is idle ("/btw <question>", answer, footer).
function screenPanel(rows) {
  const lines = rows.filter(r => r.trim());
  if (dialogFooter(lines.slice(-3).join(' ')) && lines.slice(-60).some(r => /^\s{1,4}\/btw\s+\S/.test(r))) return true;
  const rules = lines.reduce((a, r, i) => (/^\s*─{8,}/.test(r) ? a.concat(i) : a), []), top = rules[rules.length - 2];
  const above = lines[top - 1] || '', wrapped = /^\s*to (cancel|exit|go back|close|dismiss)\b/i.test(above); // "… Esc" / "to close"
  return rules.length >= 2 && dialogFooter((wrapped ? (lines[top - 2] || '') + ' ' : '') + above); // the row above the box's top rule
}
// /btw's panel as data for the chat's card: { q, answer, answering }. Its header is the last "/btw …" line (cut with "…"
// in a narrow terminal; earlier asks sit above it), the answer is indented 4 under it, the footer ("↑/↓ to scroll · …
// Esc to close") is indented 2. The terminal wraps the answer: lines are joined back into paragraphs, list items and
// headings kept. ponytail: a code block in an answer loses its line breaks; read the CLI's own buffer if that matters.
function screenBtw(rows) {
  const lines = rows.map(r => r.replace(/\s+$/, ''));
  let h = -1; for (let i = lines.length - 1; i >= Math.max(0, lines.length - 60); i--) if (/^\s{1,4}\/btw\s+\S/.test(lines[i])) { h = i; break; }
  if (h < 0) return null;
  const body = []; let f = h + 1;
  for (; f < lines.length; f++) { const r = lines[f]; if (r.trim() && !/^\s{4}/.test(r)) break; body.push(r); }
  // its footer right under the answer; idle that's the screen's bottom, during a turn the prompt box sits below it
  if (!dialogFooter(lines.slice(f).filter(r => r.trim()).slice(0, 3).join(' ').split(/─{4,}/)[0])) return null;
  const paras = [], edge = Math.max(0, ...body.map(r => r.length)); let prevRaw = '';
  for (const raw of body) {
    const r = raw.slice(4), prev = paras.length ? paras[paras.length - 1] : '';
    if (!r.trim()) { if (prev !== '') paras.push(''); prevRaw = ''; continue; }
    // a link longer than the line is cut at the edge (even inside "https"): its rest joins it without a space.
    // ponytail: a link ending exactly at the edge with no punctuation after it glues to the next word
    const cut = prevRaw.length >= edge && !/[)\]:;,.!?"']$/.test(prev) && /:\/\//.test(/\S*$/.exec(prev)[0] + /^\S*/.exec(r.trim())[0]);
    if (prev && !/^\s*([-*+]\s|\d+[.)]\s|#|>|```)/.test(r)) paras[paras.length - 1] = prev + (cut ? '' : ' ') + r.trim(); else paras.push(r);
    prevRaw = raw;
  }
  const answer = paras.join('\n').trim(), wait = !answer || /^\S?\s*Answering…?$/.test(answer); // any spinner glyph
  return { q: lines[h].trim().replace(/^\/btw\s+/, ''), answer: wait ? '' : answer, answering: wait };
}

// ── Shared by the Chat view's thread (chat-ui.js) and reply box (chat-composer.js), so both read text the same way ──
// A link as it's written in text: up to the first space, a closing bracket or quote, minus trailing punctuation.
const CHAT_URL_SRC = 'https?:\\/\\/[^\\s<>"]*[^\\s<>".,;:!?)\\]\']';
const chatUrlRe = (flags = '') => new RegExp(CHAT_URL_SRC, flags);
function escHtml(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// Terminal text (a command's output, a background shell's log, a preview) as HTML that keeps its colours: ANSI SGR codes
// become spans, every other control code is dropped, and a diff (a unified one, or opts.diff) gets its lines coloured.
// One for every block of raw text the chat shows.
function termHtml(text, opts = {}) {
  const hex = (r, g, b) => '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
  const c256 = (n) => { if (n >= 232) { const v = 8 + (n - 232) * 10; return hex(v, v, v); } n -= 16; const c = (x) => (x ? 55 + x * 40 : 0); return hex(c(Math.floor(n / 36)), c(Math.floor(n / 6) % 6), c(n % 6)); };
  const st = { fg: null, rgb: null, b: false, dim: false, i: false, u: false };
  const sgr = (ps) => {
    for (let k = 0; k < ps.length; k++) {
      const n = ps[k];
      if (n === 0) Object.assign(st, { fg: null, rgb: null, b: false, dim: false, i: false, u: false });
      else if (n === 1) st.b = true; else if (n === 2) st.dim = true; else if (n === 3) st.i = true; else if (n === 4) st.u = true;
      else if (n === 22) st.b = st.dim = false; else if (n === 23) st.i = false; else if (n === 24) st.u = false;
      else if (n >= 30 && n <= 37) { st.fg = n - 30; st.rgb = null; } else if (n >= 90 && n <= 97) { st.fg = n - 82; st.rgb = null; } else if (n === 39) st.fg = st.rgb = null;
      else if (n === 38 || n === 48) { // 256-colour or true colour; a background one is skipped
        const fg = n === 38;
        if (ps[k + 1] === 5) { const v = ps[k + 2]; k += 2; if (fg && v != null) { if (v < 16) { st.fg = v; st.rgb = null; } else { st.rgb = c256(v); st.fg = null; } } }
        else if (ps[k + 1] === 2) { const [r, g, b] = ps.slice(k + 2, k + 5); k += 4; if (fg) { st.rgb = `rgb(${r},${g},${b})`; st.fg = null; } }
      }
    }
  };
  const open = () => {
    const cls = [st.fg != null ? 'ansi-fg' + st.fg : '', st.b ? 'ansi-b' : '', st.dim ? 'ansi-dim' : '', st.i ? 'ansi-i' : '', st.u ? 'ansi-u' : ''].filter(Boolean).join(' ');
    return cls || st.rgb ? `<span${cls ? ` class="${cls}"` : ''}${st.rgb ? ` style="color:${st.rgb}"` : ''}>` : '';
  };
  const lines = String(text ?? '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\r\n/g, '\n').split('\n')
    .map(l => { const p = l.split('\r').filter(Boolean); return p.length ? p[p.length - 1] : ''; }); // a carriage return draws over the line
  const plain = lines.map(l => l.replace(/\x1b\[[0-9;?]*[@-~]/g, ''));
  const diff = opts.diff || plain.some(l => /^(@@ |diff --git )/.test(l));
  return lines.map((l, k) => {
    let out = '', inSpan = false, coloured = false;
    for (const part of l.split(/(\x1b\[[0-9;?]*[@-~])/)) {
      const m = /^\x1b\[([0-9;]*)m$/.exec(part);
      if (m) { sgr(m[1] === '' ? [0] : m[1].split(';').map(x => +x || 0)); coloured = true; if (inSpan) out += '</span>'; const o = open(); out += o; inSpan = !!o; continue; }
      if (/^\x1b/.test(part)) continue; // cursor moves, erases: nothing to show
      const t = part.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
      if (t && !inSpan && !out) { const o = open(); out += o; inSpan = !!o; }
      out += escHtml(t);
    }
    if (inSpan) out += '</span>';
    out = out.replace(/<span[^>]*><\/span>/g, '');
    if (!diff || coloured) return out;
    const p = plain[k], cls = /^(@@|\+\+\+ |--- |diff --git )/.test(p) ? 'd-hunk' : /^\+/.test(p) ? 'd-add' : /^-/.test(p) ? 'd-del' : '';
    return cls ? `<span class="${cls}">${out}</span>` : out;
  }).join('\n');
}
// The last n rows the CLI drew, as text; a row the terminal soft-wrapped joins the one before it when asked. Blank rows
// under them don't count: a fresh or short session draws at the top of a tall terminal, and its footer, menu or box
// sat above "the last n rows" (the mode chip went missing, a mode switch pressed Shift+Tab blind).
function bufferRows(buf, n, joinWrapped = false) {
  const rows = []; if (!buf) return rows;
  let end = buf.length; while (end > 0) { const l = buf.getLine(end - 1); if (l && l.translateToString(true).trim()) break; end--; }
  for (let y = Math.max(0, end - n); y < end; y++) { const l = buf.getLine(y); if (!l) continue; const t = l.translateToString(true); if (joinWrapped && l.isWrapped && rows.length) rows[rows.length - 1] += t; else rows.push(t); }
  return rows;
}
// The CLI working on a turn (not waiting on you, not idle).
const isWorkingStatus = (s) => /^(active|resuming|settling)$/.test(s || '');
// Arrow keys that move a CLI menu's selection by d rows.
const arrowKeys = (d) => Array(Math.abs(d)).fill(d > 0 ? '\x1b[B' : '\x1b[A');

// Undo a turn's edits: its Edit calls, newest first, each putting old_string back where new_string is. All or nothing:
// any edit that can't be put back exactly (its text changed since, or shows up twice) stops it, and nothing is written.
// files: path → content now. Returns { files } with the contents to write, or { error }.
function undoEdits(files, edits) {
  const out = new Map(files);
  for (const e of [...edits].reverse()) {
    let c = out.get(e.file); const name = baseName(e.file);
    if (c == null) return { error: `${name} is gone` };
    const n = e.new ? c.split(e.new).length - 1 : 0;
    if (!n) return { error: `${name} changed since` };
    if (n > 1 && !e.all) return { error: `${name}: the edit shows up ${n} times` };
    c = e.all ? c.split(e.new).join(e.old) : c.replace(e.new, () => e.old);
    out.set(e.file, c);
  }
  return { files: out };
}

// Rows [from, to) of an xterm buffer as coloured HTML, the way the terminal draws them (Fix chat pictures the CLI from
// this while its panel is hidden). theme: xterm's ({ red, brightRed, …, foreground, background }).
function cellsHtml(buf, from, to, theme = {}) {
  const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  const pal = [...names, ...names.map(n => 'bright' + n[0].toUpperCase() + n.slice(1))].map(n => theme[n] || '#888');
  const c256 = (n) => { if (n < 16) return pal[n]; if (n > 231) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; } n -= 16; const s = (v) => v ? 55 + v * 40 : 0; return `rgb(${s(Math.floor(n / 36))},${s(Math.floor(n / 6) % 6)},${s(n % 6)})`; };
  const col = (rgb, p, v) => rgb ? '#' + v.toString(16).padStart(6, '0') : p ? c256(v) : '';
  const out = [];
  for (let y = from; y < to; y++) {
    const line = buf.getLine(y); if (!line) continue;
    let row = '', key = '', run = '';
    const flush = () => { if (run) row += key ? `<span style="${key}">${escHtml(run)}</span>` : escHtml(run); run = ''; };
    for (let x = 0; x < line.length; x++) {
      const c = line.getCell(x); if (!c || !c.getWidth()) continue; // the second half of a wide character
      let fg = col(c.isFgRGB(), c.isFgPalette(), c.getFgColor()), bg = col(c.isBgRGB(), c.isBgPalette(), c.getBgColor());
      if (c.isInverse()) [fg, bg] = [bg || theme.background || '#000', fg || theme.foreground || '#ccc'];
      const k = [fg && 'color:' + fg, bg && 'background:' + bg, c.isBold() && 'font-weight:bold', c.isDim() && 'opacity:.6', c.isItalic() && 'font-style:italic', c.isUnderline() && 'text-decoration:underline'].filter(Boolean).join(';');
      if (k !== key) { flush(); key = k; }
      run += c.getChars() || ' ';
    }
    flush(); out.push(row);
  }
  return out.join('\n');
}

// A question's preview sketch (text art: ┌─┐ boxes, "[ button ]", "( 🔒 )", "← note", "+" changed lines) as real UI:
// boxes become cards, brackets buttons, notes side notes, the rest plain text. '' when it isn't that kind of sketch
// (tables, diagrams, code): the caller shows it as text.
function sketchHtml(src) {
  const lines = String(src).replace(/\x1b\[[0-9;?]*[@-~]/g, '').replace(/\s+$/, '').split('\n');
  // "│ … │" rows with no ┌─┐ corners are panes side by side (a tree beside a list), not cards: those stay text.
  if (/[├┤┬┴┼╔║═]/.test(src) || !lines.some(l => /[┌└]─|\[ .+? \]/.test(l))) return '';
  // The CLI's copy on screen draws the "+" marker as a list "-": then a "-" before a box edge means added.
  const dashAdd = !lines.some(l => /^\+ /.test(l)) && lines.some(l => /^- [│┌└|]/.test(l)), diff = dashAdd || lines.some(l => /^\+ /.test(l));
  const inline = (s) => escHtml(s)
    .replace(/\[ ?([^\]]+?) ?\]/g, (_, t) => `<span class="sk-btn">${t.trim()}</span>`)
    .replace(/\( ?([^()]{1,12}?) ?\)/g, (m, t) => /^\S{1,3}$/u.test(t.trim()) ? `<span class="sk-ico">${t.trim()}</span>` : /^[►▶◄◀⏵⏸⏯■▷◁↻⟳]/u.test(t.trim()) ? `<span class="sk-btn sk-round">${t.trim()}</span>` : m)
    .replace(/((?:←|&lt;-)\s.*)$/, '<span class="sk-note">$1</span>');
  const row = (s, cls = '') => { const t = s.trim(); return t ? `<div class="sk-row${cls}">${inline(t)}</div>` : '<div class="sk-gap"></div>'; };
  // A box, and beside it what the sketch wrote to its right ("◄ changed", "← mailto")
  const shut = (b) => { const card = `<div class="sk-box${b.ch}">${b.title ? `<div class="sk-title">${escHtml(b.title)}</div>` : ''}${b.rows.join('')}</div>`; return b.notes.length ? `<div class="sk-wrap">${card}<div class="sk-aside">${b.notes.map(n => `<div>${inline(n.trim())}</div>`).join('')}</div></div>` : card; };
  let out = '', box = null;
  for (let raw of lines) {
    let ch = '';
    if (diff) { const m = /^([+-]) ?/.exec(raw); if (m) { ch = m[1] === '+' || dashAdd ? ' sk-add' : ' sk-del'; raw = raw.slice(m[0].length); } else raw = raw.replace(/^ {1,2}/, ''); }
    const top = /^\s*┌─*(.*?)─*┐(.*)$/.exec(raw), bot = /^\s*└─*┘(.*)$/.exec(raw), side = /^\s*[│|](.*?)[│|](.*)$/.exec(raw);
    if (top) { box = { title: top[1].replace(/─/g, '').trim(), rows: [], notes: top[2].trim() ? [top[2]] : [], ch }; continue; }
    if (bot && box) { if (bot[1].trim()) box.notes.push(bot[1]); out += shut(box); box = null; continue; }
    if (side) {
      const inner = side[1], l = inner.length - inner.trimStart().length, r = inner.length - inner.trimEnd().length;
      const r2 = row(inner, (Math.abs(l - r) <= 3 && l > 1 ? ' sk-c' : '') + ch);
      if (box) { box.rows.push(r2); if (side[2].trim()) box.notes.push(side[2]); } else out += shut({ rows: [r2], notes: side[2].trim() ? [side[2]] : [], ch: ' sk-flat' + ch });
      continue;
    }
    if (box) { box.rows.push(row(raw, ch)); continue; }
    out += row(raw, ch);
  }
  if (box) out += shut(box);
  return `<div class="sketch">${out}</div>`;
}

// ── Inline visuals: an agent's show_visual call (or a ```html-visual block) drawn live in a sandboxed frame ──
const isVisualTool = (n) => /(^|__)show_visual$/.test(n || '');
// { title, variants: [{ label, html }] } from the call's args, or null when there's nothing to draw.
function visualSpec(a) {
  if (!a || typeof a !== 'object') return null;
  const has = (h) => typeof h === 'string' && h.trim() !== '';
  let vs = Array.isArray(a.variants) ? a.variants.filter(v => v && has(v.html)).map((v, k) => ({ label: String(v.label || '').trim() || `Option ${k + 1}`, html: v.html })) : [];
  if (!vs.length && has(a.html)) vs = [{ label: '', html: a.html }];
  return vs.length ? { title: typeof a.title === 'string' ? a.title.trim() : '', variants: vs } : null;
}
// The frame's whole document: a policy that blocks every network load first, the chat's colours as CSS variables, and a
// reporter that tells the chat its height (the frame has no same-origin access, so it can only postMessage). It doesn't
// scroll until the chat says it's capped (ovCapped): fitting content never shows a scrollbar.
const VIS_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'";
const VIS_REPORT = "(()=>{let l=0;const s=()=>{const d=document.documentElement,b=document.body,h=Math.ceil(Math.max(d.getBoundingClientRect().height,b?b.scrollHeight:0));if(h&&h!==l){l=h;parent.postMessage({ovVisual:1,h:h},'*')}};const r=new ResizeObserver(s);r.observe(document.documentElement);addEventListener('DOMContentLoaded',()=>{document.body&&r.observe(document.body);s()});addEventListener('load',s);setTimeout(s,60);addEventListener('message',e=>{if(e.source===parent&&e.data&&e.data.ovCapped!=null)document.documentElement.style.overflowY=e.data.ovCapped?'auto':'hidden'})})()";
function visualDoc(html, t = {}) {
  const c = (v, d) => String(v || d).replace(/[<>;{}]/g, '');
  const vars = `--bg:${c(t.bg, '#1f1e1d')};--fg:${c(t.fg, '#f0eee6')};--muted:${c(t.muted, '#a6a39a')};--surface:${c(t.surface, '#2a2927')};--border:${c(t.border, '#3d3c39')};--accent:${c(t.accent, '#d97757')};--font:${c(t.font, 'system-ui, sans-serif')}`;
  const body = String(html || '').replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/gi, ''); // a refresh would navigate the frame off to anywhere
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${VIS_CSP}"><meta name="viewport" content="width=device-width"><style>:root{${vars};color-scheme:${t.dark === false ? 'light' : 'dark'}}*,*::before,*::after{box-sizing:border-box}html{background:var(--bg);color:var(--fg);font:14px/1.5 var(--font);-webkit-font-smoothing:antialiased;overflow-y:hidden}::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-thumb{background:var(--border);border-radius:6px;border:2px solid var(--bg)}::-webkit-scrollbar-track,::-webkit-scrollbar-corner{background:transparent}body{margin:0;padding:20px}</style><script>${VIS_REPORT}</script></head><body>${body}</body></html>`;
}

// Claude's input box is on screen: its footer. "shift+tab to cycle" and "? for shortcuts" drop out of a narrow
// terminal and when a statusline or a mode line takes the row; the mode line itself ("⏵⏵ bypass permissions on",
// "⏸ plan mode on") then still is. 2026-12-01: a resumed CLI at 48 columns showed only "⏵⏵ bypass permissions on",
// was never taken as ready, and two chat messages sat at "Sending…" until a resize repainted the full footer.
const INPUT_BOX_RE = /shift\s*\+\s*tab\s*to\s*cycle|\?\s*for\s*shortcuts|←\s*for\s*agents|[⏵⏸]+\s*(?:bypass\s*permissions|accept\s*edits|plan\s*mode|auto\s*mode)\s*on/;

// The CLI's "[Crashed — auto-resuming 1/3...]" while Overlord restarts a crashed Claude; '' otherwise.
// rows (the terminal's last rows): once Claude's prompt footer is drawn after Overlord's crash note (or the resumed CLI
// cleared it away), Claude is back and the line goes, even if the flag missed its clear (seen after an app restart).
const crashLine = (a, rows) => {
  if (!a || a.crashed !== 'resuming') return '';
  if (rows) {
    const last = (re) => { for (let i = rows.length - 1; i >= 0; i--) if (re.test(rows[i])) return i; return -1; };
    if (last(INPUT_BOX_RE) > last(/^\s*\[Crashed — auto-resuming/)) return '';
  }
  return `Crashed — auto-resuming ${a.crashCount || 1}/${a.crashMax || 3}…`;
};

// A permission dialog as the CLI draws it: its question ("Do you want to make this edit to hello.txt?") and the rows
// above it, up to the rule that opens the dialog, frame lines left out. A question picker ("Enter to select") isn't one.
// null when none is on screen.
function screenPermRows(rows) {
  rows = rows || []; let q = -1;
  for (let k = rows.length - 1; k >= 0 && k >= rows.length - 14; k--) if (/Do\s+you\s+want\s+to\b.*\?/.test(rows[k])) { q = k; break; }
  if (q < 0 || rows.slice(q).some(r => /Enter\s+to\s+select/.test(r))) return null;
  let top = q - 1; while (top >= 0 && !/^\s*─{10,}/.test(rows[top])) top--; // ponytail: a long command can fill the screen; the rule is the dialog's top
  const raw = rows.slice(top + 1, q).map(r => r.replace(/^ /, '').replace(/\s+$/, ''));
  // The CLI wraps a quoted block (│ command, │ warning) at its width, mid-word when a word is longer than a row: those rows
  // are one line again. A row is a wrap when it reaches that width (then the next one goes on without a space) or when
  // the next row's first word wouldn't have fit on it. The widest │ row is the width; a short block has none.
  const bar = /^\s*│\s?(.*)$/, width = Math.max(0, ...raw.filter(r => bar.test(r)).map(r => r.length));
  const body = []; let open = -1, prevLen = 0;
  for (const r of raw) {
    if (/^\s*╌{3,}\s*$/.test(r)) { if (body.length && body[body.length - 1] !== '') body.push(''); open = -1; continue; } // the CLI's dotted divider
    const t = r.replace(/╌{3,}/g, '');
    if (!t.trim() || /^[\s─│]*$/.test(t) || /^\s*Tip:/.test(t)) continue;
    const m = bar.exec(t), next = m && m[1].trim();
    if (m && open >= 0 && width >= 60 && (prevLen >= width || prevLen + 1 + next.split(/\s/)[0].length > width)) body[open] += (prevLen >= width ? '' : ' ') + next;
    else { body.push(t); open = m ? body.length - 1 : -1; }
    prevLen = t.length;
  }
  while (body.length && body[body.length - 1] === '') body.pop();
  return { question: rows[q].replace(/^[\s─━]+/, '').trim(), body }; // the dialog's top rule, wrapped onto the question's row, isn't part of it
}
// A dialog the CLI draws without numbers (the folder trust check, /login), read off the bottom of its screen: its
// title, its other lines, and its choices (the ❯ row and the rows aligned with it). null when the screen shows none
// (a numbered menu is the question card's; the idle prompt box has no "Enter to confirm / Esc to cancel" under it).
function screenChoice(rows) {
  rows = rows || [];
  const foot = rows.findLastIndex(r => /\b(Enter to (confirm|select|continue)|Esc to (cancel|go back|exit))\b/i.test(r));
  // under the footer only rules may follow (/login's panel closes with one, the session's name on it)
  if (foot < 0 || rows.slice(foot + 1).some(r => r.trim() && !/^\s*[─━]{10,}/.test(r))) return null;
  const top = rows.findLastIndex((r, i) => i < foot && /^\s*[─━]{10,}\s*$/.test(r));
  const body = rows.slice(top + 1, foot);
  if (PRESS_ENTER.test(rows[foot])) { // "Login successful. Press Enter to continue": the words before it, one button
    const text = [...body, rows[foot].replace(PRESS_ENTER, '')].map(r => r.trim().replace(/^[√✓✔]\s*/, '').replace(/\.$/, '')).filter(Boolean);
    return text.length ? { title: text[0], lines: text.slice(1), options: ['Continue'], focus: 0 } : null;
  }
  if (body.some(r => /^\s*[❯›>]?\s*\d+\.\s/.test(r))) return null;
  const f = body.findIndex(r => /^\s*[❯>]\s+\S/.test(r)), col = f < 0 ? -1 : body[f].search(/[❯>]/) + 2; // /mcp's pointer is ">"
  let a = f, b = f; const opt = (r) => r.trim() && r.search(/\S/) === col;
  if (f >= 0) { while (a > 0 && opt(body[a - 1])) a--; while (b < body.length - 1 && opt(body[b + 1])) b++; }
  // /mcp: groups at the option indent split by blank lines, each led by its heading ("User MCPs", "claude.ai"…)
  let lo = a, hi = b;
  for (let i = a - 1; i >= 0 && (!body[i].trim() || opt(body[i])); i--) if (body[i].trim()) lo = i;
  for (let i = b + 1; i < body.length && (!body[i].trim() || opt(body[i])); i++) if (body[i].trim()) hi = i;
  const lead = (i) => body[i].trim() && (i === lo || !body[i - 1].trim());
  if (f >= 0 && (lo < a || hi > b) && !lead(f)) {
    const options = [], sections = []; let focus = 0;
    for (let i = lo; i <= hi; i++) {
      if (!body[i].trim()) continue;
      if (lead(i)) { sections.push({ title: body[i].trim(), at: options.length }); continue; }
      if (i === f) focus = options.length;
      options.push(body[i].replace(/^\s*[❯>]?\s*/, '').trim());
    }
    const text = body.filter((r, i) => r.trim() && (i < lo || i > hi)).map(r => r.trim());
    return { title: (text[0] || '').replace(/:$/, ''), lines: text.slice(1), options, focus, sections };
  }
  const options = f < 0 ? [] : body.slice(a, b + 1).map(r => r.replace(/^\s*[❯>]?\s*/, '').trim());
  const text = body.filter((r, i) => r.trim() && (f < 0 || i < a || i > b)).map(r => r.trim().replace(/^[·•]\s*/, ''));
  if (!text.length && !options.length) return null;
  if (options.some(o => /trust this folder|^yes, add it$/i.test(o))) return { title: options.some(o => /add it$/i.test(o)) ? 'Add this directory?' : 'Trust this folder?', lines: text.filter(t => /^([a-z]:[\\/]|~|\/)/i.test(t)), options, focus: f - a };
  return { title: text[0].replace(/:$/, ''), lines: text.slice(1).filter(t => !/^security guide$/i.test(t)), options, focus: f < 0 ? -1 : f - a };
}
// /context's output (a glyph grid beside the totals) as data for a usage bar: the model, "43.3k/1m tokens", the %,
// each category, and whatever follows the categories (MCP tool lists…). null for any other output.
function contextUsage(text) {
  const lines = String(text || '').split('\n');
  if (!/^\s*Context Usage\s*$/i.test(lines[0] || '')) return null;
  const strip = (l) => l.replace(/[⛀⛁⛶⛝⛿⛃⛂]\s?/g, '').trim();
  let model = '', used = '', pct = 0, end = 1; const cats = [];
  for (let i = 1; i < lines.length; i++) {
    const l = strip(lines[i]);
    let m;
    if ((m = /^(.*?)\s*[·•]?\s*(\d[\d.]*[km]?\/[\d.]+[km]? tokens)\s*\((\d+(?:\.\d+)?)%\)/i.exec(l))) { used = m[2]; pct = +m[3]; if (m[1] && !model) model = m[1]; }
    else if ((m = /^(.+?):\s*([\d.]+[km]?)(?: tokens)?\s*\((\d+(?:\.\d+)?)%\)$/i.exec(l))) cats.push({ name: m[1], size: m[2], pct: +m[3] });
    else if (l && !model && !/^claude-|usage by category/i.test(l)) model = l;
    if (l || i < 3) end = i + 1;
    if (!l && cats.length) break;
  }
  return used ? { model, used, pct, cats, rest: lines.slice(end).join('\n').trim() } : null;
}
// A permission menu option as a button label. The CLI words them as sentences ("No, and tell Claude what to do
// differently (esc)"); the card's buttons say what they do.
function permLabel(l) {
  if (/^(no|deny)\b/i.test(l)) return 'Decline';
  if (/^yes$/i.test(l)) return 'Allow';
  if (/^yes,?\s+(and\s+)?(allow|don'?t ask)/i.test(l)) return /don'?t ask/i.test(l) ? "Don't ask again" : /edits/i.test(l) ? 'Allow all edits' : 'Always allow';
  return l;
}
// The lines a compaction printed right after its divider: files re-read and skills restored ("⎿ …", kind sub) fold
// under the divider; the rest ("Task "x" still running in background", "Compacted while idle…") stay ● lines, as in the CLI.
// Background tasks that are over: a task-notification came, or TaskStop / KillShell stopped one (no notification
// follows a stop: its result "Successfully stopped task: <id> (…)" is the only record).
function bgEnded(evs, doneBy) {
  const ended = new Set();
  for (const e of evs) {
    if (e.type === 'bgdone' && e.status) ended.add(e.taskId); // a Monitor event has no <status>: the watch goes on
    else if (e.type === 'tool' && (e.name === 'TaskStop' || e.name === 'KillShell')) { const m = /Successfully (?:stopped|killed)[^:]*: (\w+)/.exec((doneBy.get(e.toolId) || {}).text || ''); if (m) ended.add(m[1]); }
  }
  return ended;
}
// Background agents that stopped with only their own shells still going (their last notice says so), after index cut:
// the CLI counts each one's shell in the turn line ("· 2 shells still running"), not as a running agent.
function ownShellAgents(evs, cut = -1) {
  const last = new Map();
  evs.forEach((e, k) => { if (k > cut && e.type === 'bgdone') last.set(e.taskId, !!e.own); });
  let n = 0; for (const v of last.values()) if (v) n++;
  return n;
}
function compactRun(evs, i) {
  const fold = [], keep = [];
  for (let j = i + 1; j < evs.length && (evs[j].type === 'note' || evs[j].type === 'mode'); j++) if (evs[j].type === 'note') (evs[j].kind === 'sub' ? fold : keep).push(j);
  return { fold, keep };
}
// Tokens written so far this turn (since the last prompt or background-task wake-up), off the transcript: the CLI's
// "↓ 3.8k tokens". A reply's usage repeats on each of its records, so each reply counts once.
function turnOutTokens(evs) {
  const seen = new Set(); let o = 0;
  for (let k = evs.length - 1; k >= 0; k--) {
    const e = evs[k]; if ((e.type === 'prompt' || e.type === 'bgdone') && !e.mid) break; // mid: delivered while it worked, the same turn
    if (e.u && !(e.u.id && seen.has(e.u.id))) { if (e.u.id) seen.add(e.u.id); o += e.u.o || 0; }
  }
  return o;
}
// A slash command the CLI runs the moment it's sent, even while the agent works: it never waits in the queue (/btw
// answers in its own panel, /model switches and prints "Set model to …" under the prompt). Its transcript line comes
// only at the turn's end, so a bubble waiting for it sat "Queued" all turn.
function runsAtOnce(text) { return /^\/(btw|model|effort|fast|config|status|cost|context|usage|help|theme|vim)(\s|$)/.test(String(text || '').trim()); }
// A row under a menu option ("    list"): with a preview beside the menu the CLI draws labels only, so it is the label
// wrapping; otherwise it is the description, except a wrapped "(Recommended)".
// Pick-several: the CLI draws its typing row as a box too ("5. [√] Type something", or "[√] your text" once typed),
// with its "Next" row under it. That row is where you type, not an answer to tick, and "Next" is no description.
function multiFreeRow(opts) {
  const chat = opts.findIndex(o => o.sep && /^chat about this/i.test(o.label)), t = chat > 0 && !opts[chat].bare && opts[chat - 1];
  const m = t && /^\[.?\]\s*(.*)$/.exec(t.label); if (!m) return opts;
  t.desc = t.desc.replace(/(^|\s)Next$/, '').trim();
  if (/^type something\.?$/i.test(m[1])) t.label = m[1]; else { t.typed = m[1]; t.label = 'Type something.'; }
  return opts;
}
function optLine(o, d, preview) {
  if (preview || (/^\(.*\)$/.test(d) && !o.desc)) o.label += ' ' + d;
  else o.desc = (o.desc ? o.desc + ' ' : '') + d;
  return o;
}

// A new transcript's head: 'chat' (an interactive turn), 'headless' (a `claude -p` run: never an agent's /clear,
// though it lands in the same project dir) or 'none' (no prompt or reply yet).
function transcriptKind(head) {
  const turns = String(head || '').split('\n').filter(l => /^\{[^\n]*"type":"(user|assistant)"/.test(l));
  if (!turns.length) return 'none';
  return turns.some(l => l.includes('"entrypoint":"sdk-')) ? 'headless' : 'chat';
}

if (typeof module !== 'undefined' && module.exports) module.exports = { transcriptKind, optLine, multiFreeRow, runsAtOnce, turnOutTokens, bgEnded, ownShellAgents, compactRun, isVisualTool, visualSpec, visualDoc, contextUsage, screenChoice, permLabel, relPathRef, sketchHtml, crashLine, cellsHtml, chatUrlRe, escHtml, termHtml, bufferRows, isWorkingStatus, arrowKeys, toolView, groupSummary, lineDiff, baseName, matchFiles, parseUnified, fileRefs, pathRef, dictJoin, dictVocab, wavBytes, liveReply, screenDialog, screenPanel, screenBtw, screenPermRows, undoEdits, INPUT_BOX_RE };
