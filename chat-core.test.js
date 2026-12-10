const test = require('node:test');
const assert = require('node:assert');
const { toolView, groupSummary, lineDiff, matchFiles } = require('./chat-core');

test('a call reads as verb + target, present tense while it runs', () => {
  assert.deepStrictEqual(toolView({ name: 'Bash', args: { command: 'git status' } }), { kind: 'cmd', verb: 'Ran', target: 'git status', mono: true });
  // the agent's own one-line description reads better than a long command; the command shows when opened
  assert.deepStrictEqual(toolView({ name: 'Bash', args: { command: 'D=/c/x; nice -n 19 npx electron run.js', description: 'Render screenshots' } }), { kind: 'cmd', verb: 'Ran', target: 'Render screenshots', mono: false });
  assert.strictEqual(toolView({ name: 'Edit', args: { file_path: 'C:\\w\\main.js' } }, true).verb, 'Editing');
  assert.strictEqual(toolView({ name: 'Edit', args: { file_path: 'C:\\w\\main.js' } }).target, 'main.js');
  assert.strictEqual(toolView({ name: 'mcp__clickup__clickup_get_task', args: {} }).verb, 'clickup get task');
});

test('a run of calls sums up like Claude\'s apps', () => {
  const evs = [{ name: 'Bash', args: {} }, { name: 'Bash', args: {} }, { name: 'Read', args: { file_path: 'a.js' } }, { name: 'Read', args: { file_path: 'b.js' } }, { name: 'Edit', args: { file_path: 'a.js' } }];
  assert.strictEqual(groupSummary(evs), 'Ran 2 commands, read 2 files, edited a.js');
});

test('@file matches rank name prefix, then name, then path, then fuzzy', () => {
  const files = ['src/deep/chat-ui.js', 'chat-ui.js', 'docs/chat.md', 'src/uichat.ts', 'main.js'];
  assert.deepStrictEqual(matchFiles(files, 'chat'), ['chat-ui.js', 'docs/chat.md', 'src/deep/chat-ui.js', 'src/uichat.ts']);
  assert.deepStrictEqual(matchFiles(files, 'mjs'), ['main.js']);
  assert.strictEqual(matchFiles(files, '').length, 5);
});

test('a unified git diff splits into files with their rows and counts', () => {
  const d = 'diff --git a/x.js b/x.js\nindex 1..2 100644\n--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,2 @@\n a\n-b\n+B\n@@ -9 +9,2 @@\n z\n+y\ndiff --git a/n.md b/n.md\nnew file mode 100644\n--- /dev/null\n+++ b/n.md\n@@ -0,0 +1 @@\n+hi\n';
  const [x, n] = require('./chat-core').parseUnified(d);
  assert.deepStrictEqual([x.file, x.add, x.del, x.rows.map(r => r.t).join('')], ['x.js', 2, 1, '… -+… +']);
  assert.deepStrictEqual(x.rows.map(r => [r.o ?? null, r.n ?? null]), [[null, 1], [1, 1], [2, null], [null, 2], [null, 9], [9, 9], [null, 10]]); // old / new line numbers
  assert.strictEqual(x.rows[0].s, '@@ -1,2 +1,2 @@'); // the hunk's range
  assert.deepStrictEqual([n.file, n.created, n.add], ['n.md', true, 1]);
});

test('file:line references are found, times and URLs are not', () => {
  const { fileRefs } = require('./chat-core');
  assert.deepStrictEqual(fileRefs('see main.js:2032 and `src/a.ts:12:5`.').map(r => [r.file, r.line]), [['main.js', 2032], ['src/a.ts', 12]]);
  assert.deepStrictEqual(fileRefs('at 12:30, http://x.com:80 or v1.2:3'), []);
  assert.deepStrictEqual(fileRefs('C:\\w\\x.py:7').map(r => r.file), ['C:\\w\\x.py']);
});

test('lineDiff marks changed lines and folds unchanged runs', () => {
  const old = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n');
  const d = lineDiff(old, old.replace('e', 'E'));
  assert.strictEqual(d.add, 1); assert.strictEqual(d.del, 1);
  assert.deepStrictEqual(d.rows.map(r => r.t).join(''), '    -+   …');
  assert.deepStrictEqual(lineDiff('', 'x\ny'), { rows: [{ t: '+', s: 'x' }, { t: '+', s: 'y' }], add: 2, del: 0 });
});

test('an absolute path in inline code becomes a file chip; relative names and prose stay code', () => {
  const { pathRef } = require('./chat-core');
  assert.deepStrictEqual(pathRef('C:\\Users\\y\\scratchpad\\chatshot\\live-0.png'), { file: 'C:\\Users\\y\\scratchpad\\chatshot\\live-0.png', name: 'live-0.png', dir: 'chatshot', img: true });
  assert.deepStrictEqual(pathRef('~/.claude/x.md'), { file: '~/.claude/x.md', name: 'x.md', dir: '.claude', img: false });
  assert.strictEqual(pathRef('chat-ui.js'), null);
  const { relPathRef } = require('./chat-core');
  assert.deepStrictEqual(relPathRef('src/a/x.js'), { file: 'src/a/x.js', name: 'x.js', dir: 'a', img: false });
  assert.strictEqual(relPathRef('..\\docs\\b.md').name, 'b.md');
  for (const s of ['a.cwd', 'chat-ui.js', 'npm run build', 'https://x.com/a.js', 'src/a b.js']) assert.strictEqual(relPathRef(s), null, s);
  assert.strictEqual(pathRef('npm run build'), null);
  assert.strictEqual(pathRef('C:\\Work\\overlord'), null); // a folder: no extension
});

test('dictated words go in at the caret with a space either side only where needed', () => {
  const { dictJoin } = require('./chat-core');
  assert.strictEqual(dictJoin('', 'Hello world', ''), 'Hello world');
  assert.strictEqual(dictJoin('fix', 'the bug', ''), 'fix the bug');
  assert.strictEqual(dictJoin('fix ', 'the bug', 'now'), 'fix the bug now');
  assert.strictEqual(dictJoin('line\n', 'next', ' end'), 'line\nnext end');
  assert.strictEqual(dictJoin('abc', '', 'def'), 'abcdef');
  // the recognizer capitalises every phrase: mid-sentence it reads lower case, after a full stop it stays
  assert.strictEqual(dictJoin('Please', 'Fix the bug', ''), 'Please fix the bug');
  assert.strictEqual(dictJoin('Done.', 'Next one', ''), 'Done. Next one');
  assert.strictEqual(dictJoin('so', 'I think', ''), 'so I think');
  assert.strictEqual(dictJoin('check', 'API keys', ''), 'check API keys');
});

test('a recorded take becomes a 16-bit mono WAV whisper can read', () => {
  const { wavBytes } = require('./chat-core');
  const v = new DataView(wavBytes(new Float32Array([0, 1, -1, 2]), 16000));
  assert.strictEqual(v.byteLength, 44 + 8);
  assert.strictEqual(String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3)), 'RIFF');
  assert.strictEqual(v.getUint32(24, true), 16000);
  assert.deepStrictEqual([0, 1, 2, 3].map((i) => v.getInt16(44 + i * 2, true)), [0, 32767, -32768, 32767]); // 2 clamps to 1
});

test('liveReply: the reply being written, read off the CLI screen above its spinner', () => {
  const { liveReply } = require('./chat-core');
  const screen = [
    '> fix the scroll',
    '',
    '● Bash(git status)',
    '  ⎿  On branch master',
    '',
    '● The chat lags because Claude writes a block to the',
    '  transcript only once it is complete.',
    '',
    '✻ Cogitating… (12s · ↓ 300 tokens · esc to interrupt)',
    '',
    '────────────────',
    '> ',
  ];
  assert.strictEqual(liveReply(screen), 'The chat lags because Claude writes a block to the\ntranscript only once it is complete.');
  // the newest bullet is a tool call: nothing to preview
  assert.strictEqual(liveReply(screen.slice(0, 5).concat(screen.slice(8))), '');
  // no spinner: the turn is over, the transcript has it all
  assert.strictEqual(liveReply(screen.slice(0, 8)), '');
  // a reply from an earlier turn above the latest prompt is not this turn's
  assert.strictEqual(liveReply(['● old answer', '', '> next question', '', '✶ Pondering… (2s · esc to interrupt)']), '');
  // today's CLI: the sent message is "❯ text" under the last turn's footer (as seen while Claude was thinking)
  assert.strictEqual(liveReply(['● No, nothing has been merged into master.', '', '✻ Brewed for 2s · done 2:52 PM', '', '❯ when you think about the next thing', '', '✶ Thinking… (7s · esc to interrupt)']), '');
  assert.strictEqual(liveReply(['● old answer', '', '✻ Brewed for 2s · done 2:52 PM', '', '✶ Thinking… (7s · esc to interrupt)']), '');
  // a running call's ● blinks off: its rows are still a call, not part of the text above (it flickered in and out)
  assert.strictEqual(liveReply(['● Checking it on a real card.', '', '  Bash(cd /c/Work)', '  ⎿  Running… (48s)', '', '✻ Sketching… (1m · esc to interrupt)']), '');
  // a message you typed while it works waits under the reply ("> text" / "⎿ Queued · …"): it is not the latest prompt,
  // the reply above it is still this turn's (the chat hid it until the turn ended)
  const queued = ['> you working/', '', '● Yes. Writing the full file now.', '', '> you working?', '  ⎿  Queued · ctrl+x ctrl+s to send now', '', '✶ Ruminating… (17s · ↓ 1.1k tokens)', '  ⎿  Tip: Run /install-slack-app to use Claude in Slack'];
  assert.strictEqual(liveReply(queued), 'Yes. Writing the full file now.');
  // several queued, one wrapped over two rows
  assert.strictEqual(liveReply(['❯ go', '', '● On it.', '', '❯ first', '❯ a long one that the', '  terminal wrapped', '  ⎿  Queued · ctrl+x ctrl+s to send now', '', '✶ Ruminating… (3s)']), 'On it.');
  // queued before any reply this turn: still nothing to preview
  assert.strictEqual(liveReply(['● old answer', '', '> next question', '', '> also this', '  ⎿  Queued · ctrl+x ctrl+s to send now', '', '✶ Pondering… (2s)']), '');
});

test('screenDialog: a CLI dialog (rewind, /config, /model…) is up when its "Esc to …" footer is at the bottom', () => {
  const { screenDialog } = require('./chat-core');
  assert.strictEqual(screenDialog(['Rewind', '❯ fix the scroll', '  add a test', '', 'Enter to continue · Esc to exit', '']), true);
  assert.strictEqual(screenDialog(['Select model', '❯ 1. Opus', '', 'Enter to confirm · Esc to cancel']), true);
  // the normal prompt: a reply that mentions the footer text above the box doesn't count
  assert.strictEqual(screenDialog(['● Press Esc to cancel the dialog.', '', '────', '> ', '────', '  ⏵⏵ bypass permissions on (shift+tab to cycle)']), false);
  assert.strictEqual(screenDialog(['✻ Cogitating… (3s · esc to interrupt)', '────', '> ', '────']), false);
});

test('in a hunk, a removed "-- x" or an added "++i" is a change, not a header', () => {
  const [f] = require('./chat-core').parseUnified('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- old rule\n+++i\n same');
  assert.deepStrictEqual([f.add, f.del, f.rows.map(r => r.t).join('')], [1, 1, '…-+ ']);
});

test('a run of only Artifact calls still has a summary', () => {
  assert.strictEqual(groupSummary([{ type: 'tool', name: 'Artifact', args: { action: 'list' } }, { type: 'tool', name: 'Artifact', args: { action: 'read' } }]), 'Used 2 Artifacts calls');
});

test("undoing a turn puts each edit back, newest first, or nothing at all", () => {
  const { undoEdits } = require('./chat-core');
  const files = new Map([['a.js', 'let x = 3;\nlet y = 2;\n']]);
  const edits = [{ file: 'a.js', old: 'let x = 1;', new: 'let x = 2;' }, { file: 'a.js', old: 'let x = 2;', new: 'let x = 3;' }];
  assert.strictEqual(undoEdits(files, edits).files.get('a.js'), 'let x = 1;\nlet y = 2;\n');
  assert.match(undoEdits(new Map([['a.js', 'let x = 9;']]), edits).error, /changed since/);
  assert.match(undoEdits(new Map([['a.js', 'y y']]), [{ file: 'a.js', old: 'x', new: 'y' }]).error, /2 times/);
  assert.strictEqual(undoEdits(new Map([['a.js', 'y y']]), [{ file: 'a.js', old: 'x', new: 'y', all: true }]).files.get('a.js'), 'x x');
});

test('terminal text keeps its colours: ANSI codes become spans, other control codes go, diffs are coloured', () => {
  const { termHtml } = require('./chat-core');
  assert.strictEqual(termHtml('\u001b[31m✖ No <tests>\u001b[0m done'), '<span class="ansi-fg1">✖ No &lt;tests&gt;</span> done');
  assert.strictEqual(termHtml('\u001b[1;32mok\u001b[22m still green\u001b[39m plain'), '<span class="ansi-fg2 ansi-b">ok</span><span class="ansi-fg2"> still green</span> plain');
  assert.strictEqual(termHtml('\u001b[38;5;208mo\u001b[38;2;10;20;30mr\u001b[m'), '<span style="color:#ff8700">o</span><span style="color:rgb(10,20,30)">r</span>');
  assert.strictEqual(termHtml('a\u001b[2Kb\u001b]0;title\u0007c\r\nd'), 'abc\nd'); // cursor moves and titles out, CRLF as one line
  assert.strictEqual(termHtml('\u001b[2m  - navigating\u001b[22m'), '<span class="ansi-dim">  - navigating</span>');
  assert.strictEqual(termHtml('@@ -1 +1 @@\n-old\n+new\n same'), '<span class="d-hunk">@@ -1 +1 @@</span>\n<span class="d-del">-old</span>\n<span class="d-add">+new</span>\n same');
  assert.strictEqual(termHtml('- a list item\n+ not a diff'), '- a list item\n+ not a diff'); // no hunk: plain
  assert.strictEqual(termHtml('+ added\n  kept', { diff: true }), '<span class="d-add">+ added</span>\n  kept');
});

test('a terminal buffer pictured as HTML: colours, bold, inverse, wide characters once', () => {
  const { cellsHtml } = require('./chat-core');
  const cell = (ch, o = {}) => ({ getWidth: () => o.w ?? 1, getChars: () => ch, isFgRGB: () => !!o.rgb, isFgPalette: () => o.fg != null, getFgColor: () => o.rgb ?? o.fg ?? 0, isBgRGB: () => false, isBgPalette: () => false, getBgColor: () => 0, isInverse: () => !!o.inv, isBold: () => !!o.b, isDim: () => false, isItalic: () => false, isUnderline: () => false });
  const row = (cells) => ({ length: cells.length, getCell: (x) => cells[x] });
  const buf = { getLine: (y) => [row([cell('>', { fg: 1, b: true }), cell(' '), cell('a<'), cell('中', { w: 2 }), cell('', { w: 0 })]), row([cell('S', { inv: true }), cell('x', { rgb: 0x112233 })])][y] };
  assert.strictEqual(cellsHtml(buf, 0, 2, { red: '#f00', background: '#000', foreground: '#ccc' }),
    '<span style="color:#f00;font-weight:bold">&gt;</span> a&lt;中\n<span style="color:#000;background:#ccc">S</span><span style="color:#112233">x</span>');
});

test('a Claude being auto-resumed after a crash reads like the CLI line', () => {
  const { crashLine } = require('./chat-core');
  assert.strictEqual(crashLine({ crashed: 'resuming', crashCount: 1, crashMax: 3 }), 'Crashed — auto-resuming 1/3…');
  assert.strictEqual(crashLine({ crashed: 'fatal', crashCount: 3, crashMax: 3 }), '');
  assert.strictEqual(crashLine({ crashed: null }), '');
  // The terminal is the truth: once the resumed Claude repaints its prompt, the line goes even if the flag lingers.
  const a = { crashed: 'resuming', crashCount: 1, crashMax: 3 };
  const footer = '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 6 agents';
  assert.strictEqual(crashLine(a, ['> ', footer, '[Crashed — auto-resuming 1/3...]', '[Connecting…]']), 'Crashed — auto-resuming 1/3…'); // old screen, still restarting
  assert.strictEqual(crashLine(a, ['> ', footer, '[Crashed — auto-resuming 1/3...]', ' ▐▛███▛█   Claude Code', '> ', footer]), ''); // prompt back below the note
  assert.strictEqual(crashLine(a, [' ▐▛███▛█   Claude Code', '> ', '  ? for shortcuts']), ''); // the new CLI cleared the screen
  assert.strictEqual(crashLine(a, []), 'Crashed — auto-resuming 1/3…');
});

test('the mic hint is the project and the code-ish words on screen, newest first, without plain words or links', () => {
  const { dictVocab } = require('./chat-core');
  assert.strictEqual(dictVocab('overlord', 'Fix the bug in chat-composer.js then useState and the API. See https://x.io/a_b now. chat-composer.js again'), 'overlord, chat-composer.js, API, useState');
  assert.strictEqual(dictVocab('', 'nothing here'), '');
});

test('ToolSearch reads as the CLI shows it: Calling <server>, and its folded screen line is no live reply', () => {
  const { liveReply } = require('./chat-core');
  const q = 'select:mcp__overlord-browser__browser_eval,mcp__overlord-browser__browser_screenshot';
  assert.deepStrictEqual(toolView({ name: 'ToolSearch', args: { query: q } }, true), { kind: 'tool', verb: 'Calling', target: 'overlord-browser', mono: false });
  assert.strictEqual(toolView({ name: 'ToolSearch', args: { query: 'select:Monitor' } }).target, 'Monitor');
  const screen = ['> [Image #4]  now i open it', '  ⎿  [Image #4]', '', '● Calling overlord-browser… (ctrl+o to expand)', '', '✽ Processing… (16s · ↓ 753 tokens)'];
  assert.strictEqual(liveReply(screen), '');
  assert.strictEqual(liveReply(['● Read 3 files (ctrl+o to expand)', '✽ Processing… (2s)']), '');
});

test('sketchHtml: a preview drawn in text shows as UI (boxes, buttons, icons, notes, changed lines)', () => {
  const { sketchHtml } = require('./chat-core');
  const h = sketchHtml(['  ┌──────────┐', '  │  ( 🔒 )  │', '+ │ [ Ask Ella ] │  ← mailto', '  └──────────┘', '  Settings › Sharing'].join('\n'));
  assert.match(h, /<div class="sk-box"><div class="sk-row sk-c"><span class="sk-ico">🔒<\/span><\/div>/);
  assert.match(h, /sk-add"><span class="sk-btn">Ask Ella<\/span><\/div><\/div><div class="sk-aside"><div><span class="sk-note">← mailto<\/span>/); // beside its box
  assert.match(sketchHtml('┌──┐\n│ x │\n└──┘\n[◄ Prev]  ( ► replay )  [Next ►]'),/<span class="sk-btn sk-round">► replay<\/span>/);
  assert.match(h, /<div class="sk-row">Settings › Sharing<\/div>/);
  // the CLI's own copy writes the "+" as "-"
  assert.match(sketchHtml('  ┌───┐\n- │ new │\n  └───┘'), /sk-row sk-add">new/);
  // not a sketch: a table or plain text stays text
  assert.strictEqual(sketchHtml('┌─┬─┐\n│a│b│\n├─┼─┤'), '');
  assert.strictEqual(sketchHtml('just words'), '');
  // panes split by "│" with no ┌─┐ box (a tree beside a list): each row as its own card broke the layout, so it stays text
  assert.strictEqual(sketchHtml('3D Tools   ⟳ ✕\n[🔍 Search tools…   ] [+ New tool]\n│ All             │ mftPRO › Screens\n│ ▾ My Categories │ [tool][tool]\n│   ▸ 5008X       │\n│      Parts      │'), '');
});
test('screenDialog: an inline panel above the prompt box (/btw, a skill UI) counts, so the chat shows the terminal', () => {
  const { screenDialog } = require('./chat-core');
  const box = ['──────────────── languages ─', '> ', '────────────────', '  ⏵⏵ bypass permissions on · esc to interrupt'];
  const btw = ['✽ Brewing… (26s · ↓ 1.4k tokens)', '', '  /btw why bump dbschemas', '', '    The backend uses dbschemas as a package.', '', '  ↑/↓ to scroll · c to copy · f to fork · Esc to close', ''];
  assert.strictEqual(screenDialog([...btw, ...box]), true);
  // ...but not a full-screen dialog: a numbered list in the /btw answer isn't a question menu
  assert.strictEqual(screenDialog([...btw.slice(0, 4), '    1. Missing answer', '    2. Wrong state', ...btw.slice(5), ...box], false), false);
  assert.strictEqual(screenDialog(['  Select model', '  1. Opus', '  Esc to cancel'], false), true);
  // the plain working screen: spinner, tip, box: no panel
  assert.strictEqual(screenDialog(['✽ Processing… (16s)', '  ⎿  Tip: Use /theme to change the color theme', '', ...box]), false);
  // "Esc to close" in the conversation above, not right over the box: not a panel
  assert.strictEqual(screenDialog(['● Press Esc to close it', '', '✽ Working… (2s)', '', ...box]), false);
});
test('screenDialog: /btw idle at the bottom of a narrow terminal (its footer wrapped) is a panel, not a full-screen dialog', () => {
  const { screenDialog, screenPanel } = require('./chat-core');
  const rows = ['❯ /btw what is 2+2? answer with a numbered   ', '  list of 3 short points', '  /btw what is 2+2? answer with a numbered l…', '    1. 2+2 = 4.', '    2. Basic addition.', '    I AM DONE', '  ↑/↓ to scroll · c to copy · f to fork · Esc', '  to close'];
  assert.strictEqual(screenPanel(rows), true);
  assert.strictEqual(screenDialog(rows), true);
  assert.strictEqual(screenDialog(rows, false), false); // its numbered list isn't a question menu
});

test('screenPermRows: a sub-agent\'s permission dialog with a long command keeps its header; a question picker is not one', () => {
  const { screenPermRows } = require('./chat-core');
  const cmd = Array.from({ length: 34 }, (_, i) => ' │ line ' + i);
  const rows = ['old reply', '─'.repeat(60), ' Bash command · from the general-purpose agent', ' Run shell command', '╌'.repeat(60), ...cmd, '╌'.repeat(60),
    ' │ Dangerous rm operation not ruled out — the shell may read this command differently than it was parsed', '', ' Do you want to proceed?', ' > 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend · ctrl+x ctrl+k twice to stop background agents'];
  const p = screenPermRows(rows);
  assert.strictEqual(p.question, 'Do you want to proceed?');
  assert.strictEqual(p.body[0], 'Bash command · from the general-purpose agent');
  assert.ok(p.body.some(r => /Dangerous rm/.test(r)));
  assert.ok(p.body.some(r => /line 33/.test(r)));
  assert.strictEqual(screenPermRows(['─'.repeat(40), ' Do you want to keep it?', ' ❯ 1. Yes', '   2. No', ' Enter to select · ↑/↓ to navigate · Esc to cancel']), null);
  assert.strictEqual(screenPermRows(['just a reply']), null);
});

test('screenPermRows: a quoted block the CLI wrapped at its width is one line again; its dotted dividers stay a break', () => {
  const { screenPermRows } = require('./chat-core');
  const rows = ['─'.repeat(109), ' Bash command · from the general-purpose agent', ' Run shell command', '╌'.repeat(109),
    ' │ cd /c/Users/mrnad/AppData/Local/Temp/claude/53e5381cff8baef7/289edc6b-986c-4101-ace4-06cdc3d03caf/scratch',
    ' │ pad/perf; rm -f cmp/*; timeout 900 node compare.js prof_base.html A 2>&1 | grep ERR; timeout 900 node',
    ' │ compare.js prof_opt.html B 2>&1 | grep ERR; ../venv/Scripts/python.exe -I cmp.py A B | grep -v " 0 (0"', '╌'.repeat(109),
    " │ Dangerous rm operation on 'cmp/*': Claude Code can't follow the directory changes in this command, so it",
    " │ can't tell what that would remove", '', ' Do you want to proceed?', ' > 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend'];
  assert.deepStrictEqual(screenPermRows(rows).body, ['Bash command · from the general-purpose agent', 'Run shell command', '',
    '│ cd /c/Users/mrnad/AppData/Local/Temp/claude/53e5381cff8baef7/289edc6b-986c-4101-ace4-06cdc3d03caf/scratchpad/perf; rm -f cmp/*; timeout 900 node compare.js prof_base.html A 2>&1 | grep ERR; timeout 900 node compare.js prof_opt.html B 2>&1 | grep ERR; ../venv/Scripts/python.exe -I cmp.py A B | grep -v " 0 (0"',
    '', "│ Dangerous rm operation on 'cmp/*': Claude Code can't follow the directory changes in this command, so it can't tell what that would remove"]);
});

test('screenPermRows: the dialog rule wrapped onto the question row is not part of the question', () => {
  const { screenPermRows } = require('./chat-core');
  assert.strictEqual(screenPermRows(['x', '─'.repeat(40) + 'Do you want to create hello.txt?', ' ❯ 1. Yes', '   2. No']).question, 'Do you want to create hello.txt?');
});

test('permLabel: the CLI\'s long permission options read as short buttons', () => {
  const { permLabel } = require('./chat-core');
  assert.strictEqual(permLabel('Yes'), 'Allow');
  assert.strictEqual(permLabel('Yes, allow all edits during this session (shift+tab)'), 'Allow all edits');
  assert.strictEqual(permLabel("Yes, and don't ask again for npm test commands in C:\proj"), "Don't ask again");
  assert.strictEqual(permLabel('No, and tell Claude what to do differently (esc)'), 'Decline');
  assert.strictEqual(permLabel('Deny'), 'Decline');
  assert.strictEqual(permLabel('Yes, and auto-accept edits'), 'Yes, and auto-accept edits');
});

test('screenChoice: the CLI\'s unnumbered dialogs (folder trust, /login) as a title, lines and choices', () => {
  const { screenChoice } = require('./chat-core');
  const trust = ['', '─'.repeat(60), ' Accessing workspace:', '', ' C:/Users/me/proj', '', ' Quick safety check: Is this a project you created or one you trust?', '', ' Security guide', '', ' ❯ No, exit', '   Yes, I trust this folder', '', ' Enter to confirm · Esc to cancel'];
  assert.deepStrictEqual(screenChoice(trust), { title: 'Trust this folder?', lines: ['C:/Users/me/proj'], options: ['No, exit', 'Yes, I trust this folder'], focus: 0 });
  const login = ['─'.repeat(60), '  Login', '', '  · Opening browser to sign in…', '', '  Esc to cancel'];
  assert.deepStrictEqual(screenChoice(login), { title: 'Login', lines: ['Opening browser to sign in…'], options: [], focus: -1 });
  assert.strictEqual(screenChoice(['❯ 1. Yes', '  2. No', 'Esc to cancel']), null); // numbered: the question card's
  // 2026-11-30: a Bash cd into a new folder mid-turn ("Adding a new directory … > No, exit / Yes, add it") showed a generic
  // Allow / Always allow card whose number keys the unnumbered menu ignores.
  const add = ['─'.repeat(60), ' Adding a new directory:', '', ' C:/Users/me/wt/web/x', '', " This session hasn't worked here before. Is this a directory you created or one you trust?", " Claude Code'll be able to read, edit, and execute files here.", '', ' Security guide', '', ' > No, exit', '   Yes, add it', '', ' Enter to confirm · Esc to cancel'];
  assert.deepStrictEqual(screenChoice(add), { title: 'Add this directory?', lines: ['C:/Users/me/wt/web/x'], options: ['No, exit', 'Yes, add it'], focus: 0 });
  assert.strictEqual(screenChoice(['some reply', '─'.repeat(60), '❯ ', '─'.repeat(60), '  ? for shortcuts']), null); // the idle prompt box
});

// 2026-12-10: /login's "Press Enter to continue" panel had no card (a rule sits under it), so the chat looked stuck.
test('screenChoice / screenDialog: /login\'s success panel gets a Continue button', () => {
  const { screenChoice, screenDialog } = require('./chat-core');
  const done = ['> /login', '', '─'.repeat(80), '  Login', '', '  Logged in as me@x.com', '  √ Login successful. Press Enter to continue', '─'.repeat(50) + ' My agent ─'];
  assert.deepStrictEqual(screenChoice(done), { title: 'Login', lines: ['Logged in as me@x.com', 'Login successful'], options: ['Continue'], focus: 0 });
  assert.strictEqual(screenDialog(done, false), true);
  assert.strictEqual(screenDialog(['● Press Enter to continue', '─'.repeat(60), '❯ ', '─'.repeat(60), '  ? for shortcuts'], false), false);
});

// 2026-11-17: /mcp (">" pointer, rows grouped under headings) read as a /login card: no options, its help link an "Open link" button.
test('screenChoice: /mcp\'s server list, its ">" pointer and its sections', () => {
  const { screenChoice } = require('./chat-core');
  const mcp = ['─'.repeat(60), '  Manage MCP servers', '  5 servers', '', '    User MCPs (C:\\Users\\me\\.claude.json)', '  > √   clickup                   67 tools', '    ‼   frontline-analytics       needs authentication', '',
    '    claude.ai', '    √   claude.ai Claude Docs     8 tools', '', '    Built-in MCPs (always available)', '    √   overlord-browser          21 tools', '', '  https://code.claude.com/docs/en/mcp for help', ' ↑/↓ to navigate · Enter to confirm · Esc to cancel'];
  assert.deepStrictEqual(screenChoice(mcp), {
    title: 'Manage MCP servers', lines: ['5 servers', 'https://code.claude.com/docs/en/mcp for help'],
    options: ['√   clickup                   67 tools', '‼   frontline-analytics       needs authentication', '√   claude.ai Claude Docs     8 tools', '√   overlord-browser          21 tools'],
    focus: 0, sections: [{ title: 'User MCPs (C:\\Users\\me\\.claude.json)', at: 0 }, { title: 'claude.ai', at: 2 }, { title: 'Built-in MCPs (always available)', at: 3 }],
  });
});

test('contextUsage: /context output as model, total and categories (the glyph grid dropped)', () => {
  const { contextUsage } = require('./chat-core');
  const t = 'Context Usage\n⛀ ⛁ ⛀   Opus 5.5\n⛀ ⛶ ⛶   claude-opus-5-5\n⛶ ⛶ ⛶   43.3k/1m tokens (4%)\n⛶ ⛶ ⛶\n⛶ ⛶ ⛶   Estimated usage by category\n⛶ ⛶ ⛶   ⛁ System prompt: 3.1k tokens (0.3%)\n⛶ ⛝ ⛝   ⛁ Skills: 9.6k tokens (1.0%)\n            ⛶ Free space: 923.7k (92.4%)\n            ⛝ Autocompact buffer: 33k tokens (3.3%)\n\nAuto-compact window: 1m tokens\n\nLoaded\n├ a: 156 tokens';
  const u = contextUsage(t);
  assert.deepStrictEqual({ model: u.model, used: u.used, pct: u.pct }, { model: 'Opus 5.5', used: '43.3k/1m tokens', pct: 4 });
  assert.deepStrictEqual(u.cats, [{ name: 'System prompt', size: '3.1k', pct: 0.3 }, { name: 'Skills', size: '9.6k', pct: 1 }, { name: 'Free space', size: '923.7k', pct: 92.4 }, { name: 'Autocompact buffer', size: '33k', pct: 3.3 }]);
  assert.match(u.rest, /^Auto-compact window/);
  assert.strictEqual(contextUsage('Total cost: $0.12'), null);
  assert.deepStrictEqual((({ model, used }) => ({ model, used }))(contextUsage('Context Usage\n⛁ ⛀   claude-opus-5-5 · 43.7k/1m tokens (4%)')), { model: 'claude-opus-5-5', used: '43.7k/1m tokens' });
});

const { visualSpec, visualDoc, isVisualTool } = require('./chat-core');

test('show_visual: any MCP server prefix, never a lookalike', () => {
  assert.ok(isVisualTool('mcp__overlord-browser__show_visual'));
  assert.ok(isVisualTool('show_visual'));
  assert.ok(!isVisualTool('show_visuals'));
  assert.ok(!isVisualTool('Bash'));
  assert.deepStrictEqual(toolView({ name: 'mcp__overlord-browser__show_visual', args: { title: 'Card layouts' } }), { kind: 'tool', verb: 'Showed', target: 'Card layouts', mono: false });
});

test('visualSpec: one html is one unnamed variant; variants keep their labels, drop empties, number the unnamed', () => {
  assert.deepStrictEqual(visualSpec({ title: 'T', html: '<b>x</b>' }), { title: 'T', variants: [{ label: '', html: '<b>x</b>' }] });
  assert.deepStrictEqual(visualSpec({ variants: [{ label: 'Dense', html: 'a' }, { label: '', html: 'b' }, { label: 'Empty', html: '' }] }),
    { title: '', variants: [{ label: 'Dense', html: 'a' }, { label: 'Option 2', html: 'b' }] });
  assert.strictEqual(visualSpec({}), null);
  assert.strictEqual(visualSpec({ html: '   ' }), null);
  assert.strictEqual(visualSpec({ variants: 'nope' }), null);
  assert.strictEqual(visualSpec(null), null);
});

test('visualDoc: CSP blocks the network, theme tokens are set, the height reporter rides along', () => {
  const d = visualDoc('<div id="x">hi</div>', { bg: '#111', fg: '#eee', muted: '#999', surface: '#222', border: '#333', accent: '#d97757', font: 'Geist', dark: true });
  assert.match(d, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">/);
  assert.ok(d.indexOf('Content-Security-Policy') < d.indexOf('<div id="x">'), 'the policy comes before any agent markup');
  assert.match(d, /--bg:\s*#111/);
  assert.match(d, /color-scheme:\s*dark/);
  assert.match(d, /postMessage\(/);
  assert.match(d, /ovCapped/, 'scrolls only when the chat caps its height');
  assert.match(d, /<div id="x">hi<\/div>/);
});

test('visualDoc: a meta refresh (navigating the frame away) is stripped', () => {
  const d = visualDoc('<meta http-equiv="refresh" content="0;url=https://x.test"><p>a</p>', {});
  assert.doesNotMatch(d, /refresh/i);
  assert.match(d, /<p>a<\/p>/);
});

test('screenBtw: the question, the answer as paragraphs and list items, and the Answering state', () => {
  const { screenBtw } = require('./chat-core');
  const idle = ['❯ /btw what is 2+2? answer in two', '  short sentences', '', '  /btw what is 2+2? answer in two shor…', '', '    2+2 is 4. Basic addition always', '    gives this result.', '  ', '    - 2 + 2 = 4', '    - 4 is even', '', '  ↑/↓ to scroll · c to copy · f to fork', '  · Esc to close'];
  assert.deepStrictEqual(screenBtw(idle), { q: 'what is 2+2? answer in two shor…', answer: '2+2 is 4. Basic addition always gives this result.\n\n- 2 + 2 = 4\n- 4 is even', answering: false });
  // during a turn: history of asks above, the last one is current
  const busy = ['● PowerShell(ping)', '❯ /btw name three colors', '  /btw what is 2+2? answer in two shor…', '  /btw name three colors', '', '    Three colors: red, blue, green.', '', '  ⇧←/→ to browse · c to copy · f to', '  fork · x to clear history · Esc to', '  close'];
  assert.strictEqual(screenBtw(busy).q, 'name three colors');
  assert.strictEqual(screenBtw(busy).answer, 'Three colors: red, blue, green.');
  const wait = ['  /btw name three colors', '', '    · Answering…', '', '  Esc to close'];
  assert.deepStrictEqual(screenBtw(wait), { q: 'name three colors', answer: '', answering: true });
  assert.strictEqual(screenBtw(['❯ hi', '  Esc to close']), null);
});

test('screenBtw: during a turn its footer sits above the prompt box; a link cut at the line edge is joined back', () => {
  const { screenBtw } = require('./chat-core');
  const busy = ['✻ Recombobulating… (1m 50s)', '', '  /btw is feature not developed yet?', '', '    · Answering…', '', '  Esc to close', '────────────────────', '>', '────────────────────', '  ▸▸ bypass permissions on · 1 shell · esc to interrupt'];
  assert.deepStrictEqual(screenBtw(busy), { q: 'is feature not developed yet?', answer: '', answering: true });
  const link = ['  /btw links', '', '    - see https://www.electronjs.org/docs/l', '    atest/tutorial/offscreen for it', '', '  ↑/↓ to scroll · Esc to close'];
  assert.strictEqual(screenBtw(link).answer, '- see https://www.electronjs.org/docs/latest/tutorial/offscreen for it');
  const htt = ['  /btw l', '    - Offscreen Rendering tutorial (htt', '      ps://www.electronjs.org/docs/late', '      st/tutorial/offscreen-rendering):', '      explains the paint event.', '  Esc to close'];
  assert.strictEqual(screenBtw(htt).answer, '- Offscreen Rendering tutorial (https://www.electronjs.org/docs/latest/tutorial/offscreen-rendering): explains the paint event.');
  assert.strictEqual(screenBtw(['  /btw x', '    answer', '  something else']), null); // no footer: not the panel
});

test('after a compaction, restored files and skills fold under its divider; running tasks and notices stay lines', () => {
  const { compactRun } = require('./chat-core');
  const evs = [{ type: 'compact' }, { type: 'note', kind: 'sub', text: 'Read a.js (3 lines)' }, { type: 'note', text: 'Task "Serve on 5200" still running in background' }, { type: 'mode' }, { type: 'note', kind: 'sub', text: 'Skills restored (improve)' }, { type: 'note', text: 'Compacted while idle, before the prompt cache expired · turn off with …' }, { type: 'user', text: 'hi' }, { type: 'note', text: 'later' }];
  assert.deepStrictEqual(compactRun(evs, 0), { fold: [1, 4], keep: [2, 5] });
});

test('a stopped background shell is over: TaskStop writes no task-notification', () => {
  const { bgEnded } = require('./chat-core');
  const evs = [
    { type: 'tool', name: 'Bash', toolId: 't1' }, { type: 'tool', name: 'Bash', toolId: 't2' },
    { type: 'tool', name: 'TaskStop', toolId: 's1' }, { type: 'bgdone', taskId: 'b3', status: 'completed' },
  ];
  const doneBy = new Map([['s1', { text: '{"message":"Successfully stopped task: b1 (node dev.mjs)","task_id":"b1"}' }]]);
  assert.deepStrictEqual([...bgEnded(evs, doneBy)].sort(), ['b1', 'b3']);
  assert.strictEqual(bgEnded([{ type: 'tool', name: 'TaskStop', toolId: 'x' }], new Map([['x', { text: 'No task found', err: true }]])).size, 0);
});

test('the working line counts tokens written this turn off the transcript, each reply once', () => {
  const { turnOutTokens } = require('./chat-core');
  const evs = [
    { type: 'prompt', text: 'old' }, { type: 'text', u: { id: 'm0', o: 900 } },
    { type: 'prompt', text: 'fix it' },
    { type: 'text', u: { id: 'm1', o: 1200 } }, { type: 'tool', u: { id: 'm1', o: 1200 } }, // same reply, two records
    { type: 'tool', u: { id: 'm2', o: 2600 } },
  ];
  assert.strictEqual(turnOutTokens(evs), 3800);
  assert.strictEqual(turnOutTokens([...evs, { type: 'bgdone', taskId: 'x' }, { type: 'text', u: { id: 'm3', o: 50 } }]), 50); // a wake-up starts a turn
  assert.strictEqual(turnOutTokens([...evs, { type: 'prompt', text: 'also', mid: true }, { type: 'text', u: { id: 'm3', o: 50 } }]), 3850); // delivered while it worked: same turn
  const q = require('./timeline-core').parseLineForTimeline(JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'also', origin: { kind: 'human' } } }), () => '', () => false);
  assert.strictEqual(q[0].mid, true);
  assert.strictEqual(turnOutTokens([]), 0);
});

test('a command the CLI runs at once mid-turn is not left waiting as queued', () => {
  const { runsAtOnce } = require('./chat-core');
  assert.ok(runsAtOnce('/model'));
  assert.ok(runsAtOnce('/model claude-opus-5-5'));
  assert.ok(runsAtOnce('/btw why?'));
  assert.ok(!runsAtOnce('/improve the modal'));
  assert.ok(!runsAtOnce('/modelling'));
  assert.ok(!runsAtOnce('fix the /model bug'));
});

test('a menu option wrapped beside a preview keeps its whole label', () => {
  const { optLine } = require('./chat-core');
  assert.deepStrictEqual(optLine({ label: 'C. Side panel beside the', desc: '' }, 'list', true), { label: 'C. Side panel beside the list', desc: '' });
  assert.deepStrictEqual(optLine({ label: 'A. Fast', desc: '' }, '(Recommended)', false), { label: 'A. Fast (Recommended)', desc: '' });
  assert.deepStrictEqual(optLine({ label: 'A. Fast', desc: '' }, 'Ships today', false), { label: 'A. Fast', desc: 'Ships today' });
});

test('a pick-several question: its "Type something" row is a typing row, and "Next" under it is no description', () => {
  const { multiFreeRow } = require('./chat-core');
  // 2026-12-06: "5. [√] Type something" / "Next" drew as a ticked box described "Next", with nowhere to type.
  const opts = () => [{ label: '[√] Tasks', desc: 'Their tasks.' }, { label: '[√] Type something', desc: 'Next' }, { label: 'Chat about this', desc: '', sep: true }];
  assert.deepStrictEqual(multiFreeRow(opts())[1], { label: 'Type something', desc: '' });
  const typed = opts(); typed[1].label = '[√] only the pilot org';
  assert.deepStrictEqual(multiFreeRow(typed)[1], { label: 'Type something.', desc: '', typed: 'only the pilot org' });
  assert.strictEqual(multiFreeRow(opts())[0].label, '[√] Tasks'); // the answers keep their boxes
  const single = [{ label: 'Yes', desc: 'Next' }, { label: 'Type something.', desc: '' }, { label: 'Chat about this', desc: '', sep: true }];
  assert.strictEqual(multiFreeRow(single)[0].desc, 'Next'); // not pick-several: untouched
});

test("Claude's input box is recognized by its mode line alone (narrow terminal, resumed session: no hint, no Try)", () => {
  const { INPUT_BOX_RE, crashLine } = require('./chat-core');
  // 2026-12-01: the resumed CLI at 48 columns drew only this footer; nothing matched, its messages sat at "Sending…".
  assert.ok(INPUT_BOX_RE.test('  [CAVEMAN]    ⏵⏵ bypass permissions on'));
  assert.ok(INPUT_BOX_RE.test('⏵⏵bypasspermissionson')); // spaces arrive as cursor moves, stripped
  assert.ok(INPUT_BOX_RE.test('  ⏸ plan mode on'));
  assert.ok(INPUT_BOX_RE.test('  ⏵⏵ accept edits on'));
  assert.ok(INPUT_BOX_RE.test('  ⏵⏵ auto mode on'));
  assert.ok(INPUT_BOX_RE.test('  ? for shortcuts') && INPUT_BOX_RE.test('(shift+tab to cycle)'));
  // Prose about the modes, a cmd.exe prompt: not Claude's input box.
  assert.ok(!INPUT_BOX_RE.test('turn bypass permissions on in settings'));
  assert.ok(!INPUT_BOX_RE.test('Microsoft Windows [Version 10.0.26200] D:/Work/Overlord>'));
  const a = { crashed: 'resuming', crashCount: 1, crashMax: 3 };
  assert.strictEqual(crashLine(a, ['[Crashed — auto-resuming 1/3...]', ' ▐▛███▛█   Claude Code', '> ', '  [CAVEMAN] ⏵⏵ bypass permissions on']), '');
});
test('a Monitor event (no <status>) does not end the watch; its final notice does', () => {
  const { bgEnded } = require('./chat-core');
  assert.strictEqual(bgEnded([{ type: 'bgdone', taskId: 'm1', status: '', text: 'Monitor event: "x"' }], new Map()).size, 0);
  assert.deepStrictEqual([...bgEnded([{ type: 'bgdone', taskId: 'm1', status: 'completed' }], new Map())], ['m1']);
});

test('a headless claude -p transcript is never taken for an agent\'s new chat', () => {
  const { transcriptKind } = require('./chat-core');
  assert.strictEqual(transcriptKind('{"type":"queue-operation"}\n{"type":"attachment"}'), 'none');
  assert.strictEqual(transcriptKind('{"type":"user","entrypoint":"cli","message":{}}'), 'chat');
  assert.strictEqual(transcriptKind('{"type":"attachment","entrypoint":"sdk-cli"}\n{"type":"user","entrypoint":"sdk-cli","message":{}}'), 'headless');
});

test('ownShellAgents: an agent whose last notice says it waits on its own shells counts as a shell', () => {
  const { ownShellAgents } = require('./chat-core');
  const evs = [
    { type: 'bgdone', taskId: 'a1', status: 'completed', own: true },
    { type: 'bgdone', taskId: 'a2', status: 'completed', own: true },
    { type: 'bgdone', taskId: 'a2', status: 'completed' }, // a2 finished for good later
    { type: 'bgdone', taskId: 'b1', status: 'completed' },
  ];
  assert.strictEqual(ownShellAgents(evs), 1);
  assert.strictEqual(ownShellAgents(evs, 0), 0); // before the cut (Claude's process restarted): gone
});
