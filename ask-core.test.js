const test = require('node:test');
const assert = require('node:assert');
const { applyAskRecord } = require('./ask-core');

const ask = (id, name = 'AskUserQuestion') => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name }] } });
const result = (id) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } });

test('open until its own result arrives', () => {
  const s = new Set();
  assert.strictEqual(applyAskRecord(s, ask('t1')), true);
  applyAskRecord(s, { type: 'queue-operation', operation: 'enqueue', content: '<task-notification>...' });
  applyAskRecord(s, result('other'));
  assert.deepStrictEqual([...s], ['t1']);
  assert.strictEqual(applyAskRecord(s, result('t1')), true);
  assert.strictEqual(s.size, 0);
});

test('ExitPlanMode counts; other tools do not', () => {
  const s = new Set();
  applyAskRecord(s, ask('p1', 'ExitPlanMode'));
  applyAskRecord(s, ask('b1', 'Bash'));
  assert.deepStrictEqual([...s], ['p1']);
});

test('turn end clears (interrupted / abandoned ask)', () => {
  const s = new Set(['t1']);
  applyAskRecord(s, { type: 'system', subtype: 'turn_duration' });
  assert.strictEqual(s.size, 0);
});

const { permDialogIn } = require('./ask-core');
test('permission dialog on screen (sub-agent / dangerous command), with or without spaces', () => {
  const screen = 'Bash command · from the fix-D agent Run shell command │ rm -f fixD/* Dangerous rm operation on statically-unresolvable target Do you want to proceed? > 1. Yes   2. No';
  assert.ok(permDialogIn(screen));
  assert.ok(permDialogIn(screen.replace(/ /g, '')), 'spaces drawn as cursor moves');
  assert.ok(permDialogIn('Do you want to make this edit to main.js?\n❯ 1. Yes\n  2. Yes, allow all edits\n  3. No, and tell Claude'));
  assert.ok(!permDialogIn('I asked: do you want to proceed with the plan? Reply yes or no.'));
  assert.ok(!permDialogIn('Cooked for 12s · done 4:05 PM'));
});

const { liveTurnIn } = require('./ask-core');
test('live turn timer vs finished-turn line', () => {
  assert.ok(liveTurnIn('Sublimating… (10m 17s · ↓ 61.7k tokens)'));
  assert.ok(liveTurnIn('Pouncing…(14m14s·↓5.4ktokens)'), 'spaces drawn as cursor moves');
  assert.ok(liveTurnIn('Thinking… (8s · esc to interrupt)'));
  assert.ok(!liveTurnIn('Cooked for 2m 44s · done 4:05 PM'));
  assert.ok(!liveTurnIn('Churned for 1h 51m 41s · done 4:07 PM · 1 shell still running'));
  // The CLI repaints only changed cells: a long think sends the spinner's next frame, never the whole timer again.
  assert.ok(liveTurnIn('✶'), 'spinner frame');
  assert.ok(liveTurnIn('✽3'), 'frame + the seconds digit');
  assert.ok(!liveTurnIn('✻ Cooked for 2m 44s'), 'the done line keeps ✻, not an animating frame');
  assert.ok(!liveTurnIn('> '));
});

const { questionDialogIn } = require('./ask-core');
test('question picker on screen (AskUserQuestion), with or without spaces', () => {
  const screen = 'What should we build? > 1. Sign-offs + tasks (Recommended) 2. Dashboard release card Chat about this Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel';
  assert.ok(questionDialogIn(screen));
  assert.ok(questionDialogIn(screen.replace(/ /g, '')));
  assert.ok(!questionDialogIn('Press Enter to continue'));
});

const { dialogAtEnd } = require('./ask-core');
test('only a dialog at the end of the settled screen counts (redrawn history does not)', () => {
  const perm = 'Do you want to proceed? > 1. Yes   2. No';
  const ask = 'Which one? > 1. A  2. B  Enter to select · ↑/↓ to navigate · Esc to cancel';
  const later = ' ' + 'more conversation redrawn after it. '.repeat(20) + ' ────── ❯ ────── ⏵⏵ bypass permissions on (shift+tab to cycle)';
  assert.strictEqual(dialogAtEnd('…' + perm + '\n Esc to cancel'), 'perm');
  assert.strictEqual(dialogAtEnd('…' + ask), 'ask');
  assert.strictEqual(dialogAtEnd('old chat: ' + perm + later), null);
  assert.strictEqual(dialogAtEnd('old chat: ' + ask + later), null);
  const box = ' ────── ❯ ────── ⏵⏵ bypass permissions on (shift+tab to cycle) · 6 agents';
  assert.strictEqual(dialogAtEnd('last message quoted: ' + perm + box), null, 'input box back = no live dialog');
  assert.strictEqual(dialogAtEnd(perm + ' main ( ) twin-switch Reading useRelease… 19m 26s'), 'perm', 'agent status lines may follow a live dialog');
});

test('a plan waiting for approval is a live question (its footer is ctrl+g, not Esc to cancel)', () => {
  const { dialogAtEnd } = require('./ask-core');
  const plan = ' Claude has written up a plan and is ready to execute. Would you like to proceed? ❯ 1. Yes, and use auto mode 2. Yes, manually approve edits 3. Tell Claude what to change shift+tab to approve with this feedback ctrl+g to edit in Notepad.exe · ~\.claude\plans\plan-x.md';
  assert.strictEqual(dialogAtEnd(plan), 'ask');
  assert.strictEqual(dialogAtEnd(plan.replace(/\s/g, '')), 'ask', 'spaces drawn as cursor moves');
  assert.strictEqual(dialogAtEnd(plan + ' ────── ❯ ────── ⏵⏵ auto mode on (shift+tab to cycle)'), null);
});

test('the directory-trust prompt (a Bash cd into a new folder, /add-dir) waits on the user: a permission', () => {
  const { dialogAtEnd } = require('./ask-core');
  const add = ' Adding a new directory: C:/Users/me/wt/web/x This session hasn\'t worked here before. Is this a directory you created or one you trust? Claude Code\'ll be able to read, edit, and execute files here. Its skills, commands, and agents load and can run commands, and so can the git settings of its repository. Your answer holds for this session. Starting Claude Code in this directory and trusting it there lasts, and covers its whole repository or everything below it. Security guide > No, exit   Yes, add it Esc to exit · To add it, press ↓ to Yes, then Enter';
  assert.strictEqual(dialogAtEnd(add), 'perm');
  assert.strictEqual(dialogAtEnd(add.replace(/\s/g, '')), 'perm', 'spaces drawn as cursor moves');
  assert.strictEqual(dialogAtEnd(' Accessing workspace: C:/p Quick safety check: Is this a project you created or one you trust? Security guide ❯ No, exit   Yes, I trust this folder Enter to confirm · Esc to cancel'), 'perm');
  assert.strictEqual(dialogAtEnd(add + ' ────── ❯ ────── ⏵⏵ auto mode on (shift+tab to cycle)'), null);
});
