const test = require('node:test');
const assert = require('node:assert');
const { applyBgRecord } = require('./bg-core');

const note = (id, status, extra = '') => `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n${extra}</task-notification>`;

test('background shell: launch then completion', () => {
  const t = new Set();
  assert.strictEqual(applyBgRecord(t, { type: 'user', toolUseResult: { backgroundTaskId: 'b1' } }), true);
  assert.deepStrictEqual([...t], ['b1']);
  applyBgRecord(t, { type: 'user', message: { content: note('b1', 'completed') } });
  assert.strictEqual(t.size, 0);
});

test('async agent: launch, interim finish with own bg work, final finish', () => {
  const t = new Set();
  applyBgRecord(t, { type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a1' } });
  applyBgRecord(t, { type: 'queue-operation', content: note('a1', 'completed', '<note>This agent stopped with background work of its own still running.</note>') });
  assert.deepStrictEqual([...t], ['a1']);
  applyBgRecord(t, { type: 'queue-operation', content: note('a1', 'completed') });
  assert.strictEqual(t.size, 0);
});

test('agent resumed after a final notification is pending again when it reports bg work', () => {
  const t = new Set();
  applyBgRecord(t, { type: 'user', message: { content: note('a1', 'stopped') } });
  applyBgRecord(t, { type: 'user', message: { content: note('a1', 'completed', '<note>This agent stopped with background work of its own still running.</note>') } });
  assert.deepStrictEqual([...t], ['a1']);
});

test('killed / failed end the task; array content works', () => {
  const t = new Set(['b1', 'b2']);
  applyBgRecord(t, { type: 'user', message: { content: [{ type: 'text', text: note('b1', 'killed') + note('b2', 'failed') }] } });
  assert.strictEqual(t.size, 0);
});

test('one notification ending several tasks', () => {
  const t = new Set(['b1', 'b2', 'b3']);
  applyBgRecord(t, { type: 'queue-operation', content: '<task-notification>\n<task-id>b1</task-id>\n<task-id>b2</task-id>\n<status>stopped</status>\n</task-notification>' });
  assert.deepStrictEqual([...t], ['b3']);
});

test('SendMessage resuming a finished agent makes it pending again', () => {
  const t = new Set();
  applyBgRecord(t, { type: 'user', toolUseResult: { success: true, message: 'Resuming agent a1', resumedAgentId: 'a1' } });
  assert.deepStrictEqual([...t], ['a1']);
});

test('TaskStop ends a task (no notification follows)', () => {
  const t = new Set(['b1']);
  applyBgRecord(t, { type: 'user', toolUseResult: { message: 'Successfully stopped task: b1 (npm test)', task_id: 'b1' } });
  assert.strictEqual(t.size, 0);
});

test('assistant text quoting a notification is ignored', () => {
  const t = new Set(['b1']);
  applyBgRecord(t, { type: 'assistant', message: { content: [{ type: 'text', text: note('b1', 'completed') }] } });
  assert.strictEqual(t.size, 1);
});

const idle = (from) => ({ type: 'user', message: { content: `Another Claude session sent a message: <teammate-message teammate_id="${from}" color="blue">\n{"type":"idle_notification","from":"${from}","result":"done"}\n</teammate-message>` } });

test('teammate: spawn → working, idle notice → done, lead message → working again', () => {
  const t = new Set();
  applyBgRecord(t, { type: 'user', toolUseResult: { status: 'teammate_spawned', name: 'fix-colour', agent_id: 'fix-colour@session-x' } });
  assert.deepStrictEqual([...t], ['tm:fix-colour']);
  applyBgRecord(t, idle('fix-colour'));
  assert.strictEqual(t.size, 0);
  applyBgRecord(t, { type: 'user', toolUseResult: { success: true, message: "Message sent to fix-colour's inbox", routing: { target: '@fix-colour' } } });
  assert.deepStrictEqual([...t], ['tm:fix-colour']);
});


test('background Workflow run: launch by taskId, finish by task notification', () => {
  const t = new Set();
  applyBgRecord(t, { type: 'user', toolUseResult: { status: 'async_launched', taskId: 'wp5zjn879', taskType: 'local_workflow', runId: 'wf_4daed8c3-621' } });
  assert.deepStrictEqual([...t], ['wp5zjn879']);
  applyBgRecord(t, { type: 'queue-operation', content: note('wp5zjn879', 'completed') });
  assert.strictEqual(t.size, 0);
});

test('a late copy of an old finish notice does not end an agent resumed in between', () => {
  const t = new Set();
  const done = note('a1', 'completed', '<summary>Agent "x" finished</summary>\n');
  applyBgRecord(t, { type: 'user', toolUseResult: { status: 'async_launched', agentId: 'a1' } });
  applyBgRecord(t, { type: 'queue-operation', operation: 'enqueue', content: done });
  assert.strictEqual(t.size, 0);
  applyBgRecord(t, { type: 'user', toolUseResult: { success: true, message: 'Resuming agent a1', resumedAgentId: 'a1' } });
  applyBgRecord(t, { type: 'queue-operation', operation: 'remove', content: done });
  applyBgRecord(t, { type: 'user', message: { content: done } });
  assert.deepStrictEqual([...t], ['a1']);
  applyBgRecord(t, { type: 'queue-operation', operation: 'enqueue', content: note('a1', 'completed', '<summary>Agent "x" finished again</summary>\n') });
  assert.strictEqual(t.size, 0);
});

test('seen notices are capped, oldest first', () => {
  const t = new Set();
  for (let i = 0; i < 230; i++) applyBgRecord(t, { type: 'user', message: { content: note('x' + i, 'completed') } });
  assert.strictEqual(t.seenNotices.size, 200);
  assert.strictEqual(t.seenNotices.has(require('crypto').createHash('sha1').update(note('x0', 'completed').split('<task-notification>')[1].split('</task-notification>')[0].trim()).digest('hex')), false);
  // a late copy of a notice within the cap is still ignored: 'y' launched, finished, then its old
  // "running" copy is written again — the task must not come back
  applyBgRecord(t, { type: 'user', message: { content: note('y', 'running') } });
  assert.strictEqual(t.size, 1);
  applyBgRecord(t, { type: 'user', message: { content: note('y', 'completed') } });
  applyBgRecord(t, { type: 'user', message: { content: note('y', 'running') } });
  assert.strictEqual(t.size, 0);
});

test('a finish notice written before its launch result does not leave the task running', () => {
  const t = new Set();
  const done = note('a1', 'completed', '<summary>Agent "quick" finished</summary>\n');
  applyBgRecord(t, { type: 'queue-operation', operation: 'enqueue', content: done });
  applyBgRecord(t, { type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a1' } });
  applyBgRecord(t, { type: 'queue-operation', operation: 'remove', content: done });
  applyBgRecord(t, { type: 'user', message: { content: done } });
  assert.strictEqual(t.size, 0);
  // resumed later: working again
  applyBgRecord(t, { type: 'user', toolUseResult: { success: true, message: 'Resuming agent a1', resumedAgentId: 'a1' } });
  assert.deepStrictEqual([...t], ['a1']);
});

test('a background shell (dev server) does not keep the agent working; a background agent does', () => {
  const { busyBgCount } = require('./bg-core');
  const t = new Set();
  applyBgRecord(t, { type: 'user', toolUseResult: { backgroundTaskId: 'bw1' } });
  assert.strictEqual(t.size, 1);
  assert.strictEqual(busyBgCount(t), 0);
  applyBgRecord(t, { type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a9' } });
  assert.strictEqual(busyBgCount(t), 1);
  assert.strictEqual(busyBgCount(undefined), 0);
});

test('a background shell keeps the agent working when its last reply says I AM WORKING', () => {
  const { busyBgCount } = require('./bg-core');
  const t = new Set();
  applyBgRecord(t, { type: 'user', toolUseResult: { backgroundTaskId: 'bw1' } });
  assert.strictEqual(busyBgCount(t, 'Files are ready.\n\nI AM WORKING ETA ~21:00\n- rerun of reds (background shell)'), 1);
  assert.strictEqual(busyBgCount(t, 'Which port?\n\nI NEED YOU: which port?'), 0);
  assert.strictEqual(busyBgCount(new Set(), 'I AM WORKING ETA ~21:00'), 0);
});

test('a Monitor counts like a shell: working under I AM WORKING, until its final notice', () => {
  const { busyBgCount } = require('./bg-core');
  const t = new Set();
  applyBgRecord(t, { type: 'user', toolUseResult: { taskId: 'm1', timeoutMs: 1800000, persistent: false } });
  assert.strictEqual(busyBgCount(t, 'I AM WORKING ETA ~22:45\n- rerun, watched by monitor'), 1);
  assert.strictEqual(busyBgCount(t, 'I AM DONE'), 0);
  applyBgRecord(t, { type: 'user', message: { content: '<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: "x"</summary>\n</task-notification>' } });
  assert.strictEqual(t.size, 1);
  applyBgRecord(t, { type: 'user', message: { content: '<task-notification>\n<task-id>m1</task-id>\n<status>completed</status>\n<summary>Monitor "x" stream ended</summary>\n</task-notification>' } });
  assert.strictEqual(t.size, 0);
});

// 2026-12-10: five watches from the day before, their end notices lost, still showed as "5 monitors".
test('a Monitor past its own timeout is over, even with no final notice', () => {
  const { busyBgCount } = require('./bg-core');
  const t = new Set(), at = Date.parse('2026-12-09T08:00:00Z');
  applyBgRecord(t, { type: 'user', timestamp: '2026-12-09T08:00:00Z', toolUseResult: { taskId: 'm1', timeoutMs: 600000, persistent: false } });
  applyBgRecord(t, { type: 'user', timestamp: '2026-12-09T08:00:00Z', toolUseResult: { taskId: 'm2', timeoutMs: 600000, persistent: true } });
  assert.strictEqual(busyBgCount(t, 'I AM WORKING', at + 300000), 2);
  assert.strictEqual(busyBgCount(t, 'I AM WORKING', at + 900000), 1);
  assert.deepStrictEqual([...t], ['m2']);
});

test('agent that stopped waiting on its own shells counts like a shell once the turn is done', () => {
  const { busyBgCount } = require('./bg-core');
  const t = new Set();
  applyBgRecord(t, { type: 'user', toolUseResult: { backgroundTaskId: 'b1' } });
  applyBgRecord(t, { type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a1' } });
  assert.strictEqual(busyBgCount(t, 'Say if you want any of these.'), 1);
  applyBgRecord(t, { type: 'queue-operation', content: note('a1', 'completed', '<note>This agent stopped with background work of its own still running.</note>') });
  assert.deepStrictEqual([...t], ['b1', 'a1']); // still tracked: it notifies again
  assert.strictEqual(busyBgCount(t, 'Say if you want any of these.'), 0); // CLI: "done · 2 shells still running"
  applyBgRecord(t, { type: 'user', toolUseResult: { success: true, resumedAgentId: 'a1' } }); // woken by SendMessage: working again
  assert.strictEqual(busyBgCount(t, 'Say if you want any of these.'), 1);
});
