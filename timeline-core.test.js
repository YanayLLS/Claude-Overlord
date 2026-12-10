const test = require('node:test');
const assert = require('node:assert');
const { parseLineForTimeline } = require('./timeline-core');

const fmt = (n) => 'Using ' + n;
const sys = (t) => t.startsWith('<system-reminder>');
const parse = (r) => parseLineForTimeline(JSON.stringify(r), fmt, sys);

test('an Edit carries its before/after for the diff', () => {
  const [ev] = parse({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'C:/a/b.js', old_string: 'x', new_string: 'y' } }] } });
  assert.deepStrictEqual(ev.args, { file_path: 'C:/a/b.js', old: 'x', new: 'y' });
  assert.strictEqual(ev.text, 'Using Edit');
});

test('a slash command becomes one /name line, an interrupt its own marker', () => {
  assert.deepStrictEqual(parse({ type: 'user', message: { content: '<command-name>/model</command-name><command-args>opus</command-args>' } }), [{ type: 'command', ts: null, text: '/model opus' }]);
  assert.deepStrictEqual(parse({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }), [{ type: 'interrupt', ts: null }]);
  assert.deepStrictEqual(parse({ type: 'user', message: { content: [{ type: 'text', text: 'Your Claude process crashed and your session was cut off, so it was resumed. Your running tools…' }] } }), [{ type: 'resumed', ts: null, text: 'Your Claude process crashed' }]);
});

test('a message typed mid-turn shows as a prompt; reminders do not', () => {
  assert.strictEqual(parse({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'dont push', origin: { kind: 'human' } } })[0].text, 'dont push');
  assert.strictEqual(parse({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'x', origin: { kind: 'agent' } } }), null);
  assert.strictEqual(parse({ type: 'user', message: { content: '<system-reminder>hi</system-reminder>' } }), null);
});

test('a pasted image rides along as a data URL', () => {
  const [ev] = parse({ type: 'user', message: { content: [{ type: 'text', text: 'see [Image #1]' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] } });
  assert.deepStrictEqual(ev.images, ['data:image/png;base64,AAAA']);
});

test('Claude Code\'s "[Image: source: …]" lines are not a prompt of their own', () => {
  assert.deepStrictEqual(parse({ type: 'user', message: { content: '[Image: source: C:/t/a.png][Image: source: C:/t/b.png]' } }), [{ type: 'images', ts: null, paths: ['C:/t/a.png', 'C:/t/b.png'] }]);
  assert.strictEqual(parse({ type: 'user', message: { content: 'look [Image: source: C:/t/a.png]' } })[0].text, 'look');
});

test('API errors, token use, background shells and their end become events', () => {
  assert.deepStrictEqual(parse({ type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', message: { content: [{ type: 'text', text: 'limit reached' }] } }), [{ type: 'apierror', ts: null, text: 'limit reached', kind: 'rate_limit' }]);
  const [t] = parse({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 3 }, content: [{ type: 'text', text: 'hi' }] } });
  assert.deepStrictEqual(t.u, { m: 'claude-opus-5-5', i: 5, o: 7, cr: 100, cw: 3 });
  const [d] = parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'Command running in background with ID: b2k. Output is being written to: C:\\t\\b2k.output. You will be notified' }] } });
  assert.strictEqual(d.bgId, 'b2k'); assert.strictEqual(d.bgOut, 'C:\\t\\b2k.output');
  // a foreground command that hit its timeout and was moved to the background is a background shell too
  const [d2] = parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'Command did not complete within its 120s timeout and was moved to the background (ID: bf5). Output is being written to: C:\\t\\bf5.output. You will be notified' }] } });
  assert.strictEqual(d2.bgId, 'bf5'); assert.strictEqual(d2.bgOut, 'C:\\t\\bf5.output');
  // its <summary> is the line the CLI prints; after a compaction a still-running one gets its own line too
  assert.deepStrictEqual(parse({ type: 'user', message: { content: '<task-notification><task-id>b2k</task-id><status>completed</status><summary>Background command "Watch" completed (exit code 0)</summary></task-notification>' } }), [{ type: 'bgdone', ts: null, taskId: 'b2k', status: 'completed', text: 'Background command "Watch" completed (exit code 0)' }]);
  assert.deepStrictEqual(parse({ type: 'attachment', attachment: { type: 'task_status', status: 'running', description: 'Watch' } }), [{ type: 'note', ts: null, text: 'Task "Watch" still running in background' }]);
  assert.strictEqual(parse({ type: 'attachment', attachment: { type: 'task_status', status: 'completed', description: 'Watch' } }), null);
  assert.deepStrictEqual(parse({ type: 'user', message: { content: '<task-notification><task-id>b2k</task-id><status>completed</status></task-notification>' } }), [{ type: 'bgdone', ts: null, taskId:'b2k', status: 'completed' }]);
});

test('an Artifact call keeps its title and the published page link', () => {
  const [u] = parse({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a1', name: 'Artifact', input: { file_path: 'C:/s/report.html', title: 'Release notes', description: 'What shipped' } }] } });
  assert.deepStrictEqual(u.args, { file_path: 'C:/s/report.html', title: 'Release notes', description: 'What shipped' });
  const [d] = parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'Published: https://claude.ai/code/artifact/0b1c-22 (private)' }] } });
  assert.strictEqual(d.artifactUrl, 'https://claude.ai/code/artifact/0b1c-22');
});

test('the permission mode and a compaction become events', () => {
  assert.deepStrictEqual(parse({ type: 'permission-mode', permissionMode: 'plan' }), [{ type: 'mode', ts: null, mode: 'plan' }]);
  assert.deepStrictEqual(parse({ type: 'system', subtype: 'compact_boundary', timestamp: 't' }), [{ type: 'compact', ts: 't' }]);
});

test('tool output from content blocks is joined, errors flagged', () => {
  const [ev] = parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }] } });
  assert.deepStrictEqual(ev, { type: 'tool_done', ts: null, toolId: 't1', text: 'a\nb', err: true });
});

test("a skill's instructions (a tool's own meta message) are not a prompt", () => {
  assert.strictEqual(parse({ type: 'user', isMeta: true, sourceToolUseID: 'toolu_1', message: { content: [{ type: 'text', text: '## Page contract — read before your first publish' }] } }), null);
});

test("a /skill command's body and other meta notes stay hidden; a meta [Image: …] line still counts", () => {
  assert.strictEqual(parse({ type: 'user', isMeta: true, message: { content: [{ type: 'text', text: 'Base directory for this skill: C:/skills/ultra-fix-bug\n\n# Ultra Fix Bug' }] } }), null);
  assert.strictEqual(parse({ type: 'user', isMeta: true, message: { content: 'Another Claude session sent a message' } }), null);
  assert.ok(parse({ type: 'user', isMeta: true, message: { content: [{ type: 'text', text: '[Image: source: C:/x.png]' }] } }));
});

test('a long paste reads as what was sent, without its <pasted_content> wrapper', () => {
  const [ev] = parse({ type: 'user', message: { content: '\n\n<pasted_content id="4f68">\ni cant run localhost:3002\nline 2\n</pasted_content id="4f68">\n' } });
  assert.strictEqual(ev.text, 'i cant run localhost:3002\nline 2');
});

test('a message sent mid-turn with an image (queued_command whose prompt is blocks) is a prompt', () => {
  const evs = parse({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'human' }, prompt: [{ type: 'text', text: 'also look at @Briar [Image #22] it doesnt resume' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] } });
  assert.strictEqual(evs[0].type, 'prompt');
  assert.ok(evs[0].text.startsWith('also look at @Briar'));
  assert.strictEqual(evs[0].images.length, 1);
});

test('a mid-turn message of any shape or sender reads as a prompt; a system note does not', () => {
  assert.strictEqual(parse({ type: 'attachment', attachment: { type: 'queued_command', prompt: { content: 'from a peer' } } })[0].text, 'from a peer');
  assert.strictEqual(parse({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'teammate' }, prompt: ['plain', ' strings'] } })[0].text, 'plain strings');
  assert.strictEqual(parse({ type: 'attachment', attachment: { type: 'queued_command', prompt: '<system-reminder>x</system-reminder>' } }), null);
});

test("the CLI's image-size note and its compaction summary aren't messages", () => {
  assert.strictEqual(parse({ type: 'user', isMeta: true, message: { content: [{ type: 'text', text: '[Image: original 2360x1640, displayed at 2000x1390. Multiply coordinates by 1.18 to map to original image.]' }] } }), null);
  assert.strictEqual(parse({ type: 'user', message: { content: '[Image: original 2360x1640, displayed at 2000x1390.]' } }), null);
  assert.strictEqual(parse({ type: 'user', isCompactSummary: true, message: { content: 'This session is being continued from a previous conversation…' } }), null);
});

test("another session's message is a note from it, not your bubble with raw tags", () => {
  const [ev] = parse({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'peer' }, prompt: 'Another Claude session sent a message:\n<teammate-message teammate_id="bddfix" color="blue" summary="spec is stale">\nDetails here.\n</teammate-message>' } });
  assert.deepStrictEqual([ev.type, ev.from, ev.summary, ev.text], ['peer', 'bddfix', 'spec is stale', 'Details here.']);
});

test('a message taken back or rewound past drops out with all that followed it; parallel tool results stay', () => {
  const { activeLines } = require('./timeline-core');
  const R = (uuid, parentUuid, type, content, x) => JSON.stringify({ uuid, parentUuid, type, message: { content }, ...x });
  const lines = [
    R('p1', null, 'user', 'first'), R('a1', 'p1', 'assistant', [{ type: 'tool_use', id: 't1' }]),
    R('r1', 'a1', 'user', [{ type: 'tool_result', tool_use_id: 't1' }]), R('r2', 'a1', 'user', [{ type: 'tool_result', tool_use_id: 't2' }]),
    R('old', 'r1', 'user', 'make it red'), R('m', 'old', 'user', 'skill text', { isMeta: true }), R('oa', 'm', 'assistant', [{ type: 'text', text: 'red' }]),
    R('new', 'r1', 'user', 'make it blue'), R('na', 'new', 'assistant', [{ type: 'text', text: 'blue' }]),
  ];
  assert.deepStrictEqual(activeLines(lines).map(l => JSON.parse(l).uuid), ['p1', 'a1', 'r1', 'r2', 'new', 'na']);
});

test('a branch you left that got a reply is an earlier version of the message that replaced it', () => {
  const { branches } = require('./timeline-core');
  const R = (uuid, parentUuid, type, content, x) => JSON.stringify({ uuid, parentUuid, type, message: { content }, ...x });
  const lines = [
    R('p1', null, 'user', 'first'), R('a1', 'p1', 'assistant', [{ type: 'text', text: 'hi' }]),
    R('old', 'a1', 'user', 'make it red'), R('oa', 'old', 'assistant', [{ type: 'text', text: 'red' }]),
    R('gone', 'a1', 'user', 'never answered'),
    R('new', 'a1', 'user', 'make it blue'), R('na', 'new', 'assistant', [{ type: 'text', text: 'blue' }]),
  ];
  const { lines: kept, alts } = branches(lines);
  assert.deepStrictEqual(kept.map(l => JSON.parse(l).uuid), ['p1', 'a1', 'new', 'na']);
  assert.deepStrictEqual([...alts.keys()], ['new']);
  assert.deepStrictEqual(alts.get('new').map(ls => ls.map(l => JSON.parse(l).uuid)), [['old', 'oa']]);
});

test("the CLI's queue: what you typed while it works, and system notes kept for the order", () => {
  const q = (op, content) => parse({ type: 'queue-operation', operation: op, timestamp: 't', ...(content != null && { content }) })[0];
  assert.deepStrictEqual(q('enqueue', 'dont start yet'), { type: 'queue', ts: 't', op: 'enqueue', text: 'dont start yet', sys: false });
  assert.strictEqual(q('enqueue', '<system-reminder>x').sys, true);
  assert.strictEqual(q('dequeue').op, 'dequeue');
});

test('a question keeps each option\'s whole preview, per question', () => {
  const qs = [{ question: 'How?', header: 'A', options: [{ label: 'X', preview: '```diff\n+ one\n  two\n```' }, { label: 'Y', preview: 'just y' }] }, { question: 'Also?', header: 'B', multiSelect: true, options: [{ label: 'P' }, { label: 'Q' }] }];
  const [ev] = parse({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: qs } }] } });
  assert.deepStrictEqual(ev.args.prevs, [{ q: 'How?', p: ['```diff\n+ one\n  two\n```', 'just y'] }]);
  const [plain] = parse({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'q2', name: 'AskUserQuestion', input: { questions: [qs[1]] } }] } });
  assert.strictEqual(plain.args.prevs, undefined);
  assert.strictEqual(plain.args.header, 'B'); // one question still has its chip ("[ ] Solution" in the CLI)
});

test('the CLI\'s recap, notices and what a compaction restored show as notes', () => {
  assert.deepStrictEqual(parse({ type: 'system', subtype: 'away_summary', content: 'Getting PR green.' }), [{ type: 'note', ts: null, kind: 'recap', text: 'Getting PR green.' }]);
  assert.deepStrictEqual(parse({ type: 'system', subtype: 'informational', content: 'Compacted while idle' }), [{ type: 'note', ts: null, text: 'Compacted while idle' }]);
  assert.deepStrictEqual(parse({ type: 'system', subtype: 'informational', level: 'warning', content: 'Monitor did not resume' }), [{ type: 'note', ts: null, kind: 'warn', text: 'Monitor did not resume' }]);
  assert.deepStrictEqual(parse({ type: 'system', subtype: 'bridge_status', content: '/remote-control is active' }), [{ type: 'note', ts: null, kind: 'bridge', text: '/remote-control is active' }]);
  assert.deepStrictEqual(parse({ type: 'attachment', attachment: { type: 'file', displayPath: 'a\b.ts', content: { file: { numLines: 149 } } } }), [{ type: 'note', ts: null, kind: 'sub', text: 'Read a\b.ts (149 lines)' }]);
  assert.deepStrictEqual(parse({ type: 'attachment', attachment: { type: 'invoked_skills', skills: [{ name: 'pr-green' }] } }), [{ type: 'note', ts: null, kind: 'sub', text: 'Skills restored (pr-green)' }]);
});

test('freshUsage: one reply split across records is counted once', () => {
  const { freshUsage } = require('./timeline-core');
  const seen = new Set(), msg = { id: 'msg_1', usage: { output_tokens: 617 } };
  assert.deepStrictEqual(freshUsage(msg, seen), { output_tokens: 617 });
  assert.strictEqual(freshUsage({ ...msg }, seen), null);
  assert.strictEqual(freshUsage({ usage: { output_tokens: 5 } }, seen).output_tokens, 5); // no id: counted
  assert.strictEqual(freshUsage({ id: 'x' }, seen), null);
});

test('watchedEnd: a full read stops where the live watcher is, so no line reaches the chat twice', () => {
  const { watchedEnd } = require('./timeline-core');
  assert.strictEqual(watchedEnd(1000, 900, ''), 900);
  assert.strictEqual(watchedEnd(1000, 900, '{"a":"é"'), 900 - 9); // partial line, in bytes
  assert.strictEqual(watchedEnd(1000, 0, ''), 1000); // watcher not started
  assert.strictEqual(watchedEnd(500, 900, ''), 500); // file replaced
});

test('a queued message pulled back with ↑ (popAll) is a queue event, so the chat stops showing it as Queued', () => {
  const ev = parse({ type: 'queue-operation', operation: 'popAll', content: 'oh it shows only when its deploying?' })[0];
  assert.strictEqual(ev.type, 'queue'); assert.strictEqual(ev.op, 'popAll');
});

test('a narration thinking block (shown by the CLI as reply text) is a text event; real thinking stays hidden', () => {
  const narr = 'CAQS7wwKEQgTGAI4AUIJbmFycmF0aW9uEgy1dcKsGZerMds8FmIaDLaLlGlGFpm2URcqiyIwp5d', think = 'CAQS6AsKEAgTGAI4AUIIdGhpbmtpbmcSDCTlT8CN7+G7gG46RBoMWlvYDCsYpPP';
  const evs = parse({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'secret', signature: think }, { type: 'thinking', thinking: 'I did X because Y.\n\n', signature: narr }] } });
  assert.deepStrictEqual(evs.map(e => [e.type, e.text]), [['text', 'I did X because Y.']]);
});

test('a local command (/rename) shows as its /name line, its output as a sub note', () => {
  assert.deepStrictEqual(parse({ type: 'system', subtype: 'local_command', content: '<command-name>/rename</command-name>\n<command-message>rename</command-message>\n<command-args>Rendered chat</command-args>' }), [{ type: 'command', ts: null, text: '/rename Rendered chat' }]);
  assert.deepStrictEqual(parse({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>Session renamed to: Rendered chat</local-command-stdout>' }), [{ type: 'note', ts: null, kind: 'sub', text: 'Session renamed to: Rendered chat' }]);
  assert.strictEqual(parse({ type: 'system', subtype: 'local_command', content: '<local-command-stdout></local-command-stdout>' }), null);
});

test('local command output loses its colour codes and keeps its lines', () => {
  const l = JSON.stringify({ type: 'system', subtype: 'local_command', timestamp: '2026-01-01T00:00:00Z', content: '<local-command-stdout>\x1b[38;2;1;2;3mContext\x1b[39m usage\n  \x1b[1mSkills\x1b[22m: 9k   </local-command-stdout>' });
  assert.deepStrictEqual(parseLineForTimeline(l, (x) => x, () => false), [{ type: 'note', ts: '2026-01-01T00:00:00Z', kind: 'sub', text: 'Context usage\n  Skills: 9k' }]);
});

test('show_visual keeps its html and variants whole (well past the usual caps)', () => {
  const big = '<div>' + 'x'.repeat(50000) + '</div>';
  const [ev] = parse({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'v1', name: 'mcp__overlord-browser__show_visual', input: { title: 'Layouts', html: big, variants: [{ label: 'Dense', html: big }, { label: 'Roomy', html: 'r' }] } }] } });
  assert.strictEqual(ev.args.title, 'Layouts');
  assert.strictEqual(ev.args.html, big);
  assert.deepStrictEqual(ev.args.variants.map(v => v.label), ['Dense', 'Roomy']);
  assert.strictEqual(ev.args.variants[0].html, big);
  const huge = 'y'.repeat(300000);
  const [ev2] = parse({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'v2', name: 'show_visual', input: { html: huge } }] } });
  assert.ok(ev2.args.html.length <= 200001, 'capped at ~200 KB');
});

test('the CLI\'s "No response requested." placeholder on resume is not shown as a reply', () => {
  const { parseLineForTimeline } = require('./timeline-core');
  const line = JSON.stringify({ type: 'assistant', timestamp: 't', message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'No response requested.' }], usage: { input_tokens: 0, output_tokens: 0 } } });
  assert.strictEqual(parseLineForTimeline(line, () => '', () => false), null);
  const err = JSON.stringify({ type: 'assistant', isApiErrorMessage: true, timestamp: 't', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Rate limit' }] } });
  assert.strictEqual(parseLineForTimeline(err, () => '', () => false)[0].type, 'apierror');
});

test('a refused Artifact publish carries no artifactUrl (no card for a page that was not made)', () => {
  const [d] = parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a2', is_error: true, content: '<artifact-deleted url="https://claude.ai/artifact/H6Pv"/> deleted' }] } });
  assert.strictEqual(d.artifactUrl, undefined);
});

test('a resume that dies on start writes bookkeeping only, which is not the CLI being back', () => {
  const { isLiveLine } = require('./timeline-core');
  assert.strictEqual(isLiveLine(JSON.stringify({ type: 'bridge-session', sessionId: 's' })), false);
  assert.strictEqual(isLiveLine(JSON.stringify({ type: 'system', subtype: 'bridge_status', content: '/remote-control is active' })), false);
  assert.strictEqual(isLiveLine(JSON.stringify({ type: 'history-suppression' })), false);
  assert.strictEqual(isLiveLine('{"type":"us'), false);
  assert.strictEqual(isLiveLine(JSON.stringify({ type: 'user', message: { content: 'restarted' } })), true);
  assert.strictEqual(isLiveLine(JSON.stringify({ type: 'assistant', message: { content: [] } })), true);
});

test('a Monitor launch result carries its task id', () => {
  const [d] = parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'Monitor started (task bc146hn80, expires in 30m unless the source ends first). You will be notified on each event.' }] } });
  assert.strictEqual(d.monId, 'bc146hn80');
  const [e] = parse({ type: 'user', timestamp: '2026-12-09T08:00:00Z', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'Monitor started (task b1, expires in 15m unless the source ends first)' }] } });
  assert.strictEqual(e.monUntil, Date.parse('2026-12-09T08:16:00Z'));
});

test('a live spinner with "thought for 1s" in its parens is not a finished turn', () => {
  const { spinnerDone } = require('./timeline-core');
  assert.strictEqual(spinnerDone('Flibbertigibbeting… (4s · ↓ 83 tokens · thought for 1s)'), false);
  assert.strictEqual(spinnerDone('Cogitated for 3m 13s · done 10:44 PM'), true);
  assert.strictEqual(spinnerDone('Sautéed for 36s'), true);
});

test('a SendUserFile call carries its files and caption, so the chat can show its pictures', () => {
  const [ev] = parse({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't9', name: 'SendUserFile', input: { files: ['D:\w\a.png', { path: 'b.jpg' }, 7], caption: 'New look' } }] } });
  assert.deepStrictEqual(ev.args.files, ['D:\w\a.png', 'b.jpg']);
  assert.strictEqual(ev.args.caption, 'New look');
});

test('a call that returned a picture says so; a small one rides along for the row thumbnail', () => {
  const [ev] = parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }] }] } });
  assert.strictEqual(ev.img, 1);
  assert.deepStrictEqual(ev.imgs, ['data:image/jpeg;base64,AAAA']);
  const [big] = parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't4', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(200000) } }] }] } });
  assert.strictEqual(big.img, 1);
  assert.strictEqual(big.imgs, undefined);
});

test('task-notification of an agent stopped with its own background work is marked own', () => {
  const r = { type: 'user', message: { content: '<task-notification><task-id>a1</task-id><status>completed</status><summary>Agent "W" is waiting on its own background work</summary><note>This agent stopped with background work of its own still running.</note></task-notification>' } };
  assert.strictEqual(parse(r)[0].own, true);
});

test('a Monitor event notice shows the event line, then the watch name, like the CLI', () => {
  const r = { type: 'user', message: { content: '<task-notification>\n<task-id>m9</task-id>\n<summary>Monitor event: "suite (rerun)"</summary>\n<event>ok   pause        speed 100  black 704 ms</event>\nIf this event is something the user would act on now, send a PushNotification.\n</task-notification>' } };
  assert.deepStrictEqual(parse(r), [{ type: 'bgdone', ts: null, taskId: 'm9', status: '', text: 'Monitor event: ok pause speed 100 black 704 ms · suite (rerun)' }]);
});

test('after /login: its output, an id-less task notice and a skill-listing change show as the CLI prints them', () => {
  assert.deepStrictEqual(parse({ type: 'user', message: { role: 'user', content: '<local-command-stdout>Login successful. Remote Control disconnected.</local-command-stdout>' } }), [{ type: 'note', ts: null, kind: 'sub', text: 'Login successful. Remote Control disconnected.' }]);
  assert.strictEqual(parse({ type: 'user', message: { role: 'user', content: '<local-command-stdout></local-command-stdout>' } }), null);
  const note = '<task-notification>\n<task-type>artifact-watch-lifecycle</task-type>\n<summary>Stopped watching 1 artifact watch (the signed-in account changed)</summary>\n<event>Those watches…</event>\n</task-notification>';
  assert.deepStrictEqual(parse({ type: 'attachment', attachment: { type: 'queued_command', prompt: note } }), [{ type: 'note', ts: null, text: 'Stopped watching 1 artifact watch (the signed-in account changed)', mid: true }]);
  assert.deepStrictEqual(parse({ type: 'attachment', attachment: { type: 'skill_listing', skillCount: 14, isInitial: false } }), [{ type: 'note', ts: null, kind: 'sub', text: '14 skills available' }]);
  assert.strictEqual(parse({ type: 'attachment', attachment: { type: 'skill_listing', skillCount: 87, isInitial: true } }), null);
});
