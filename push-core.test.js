// Run: node push-core.test.js
const assert = require('assert');
const { pushPlan, bumpTo, pushSummary, agentPrompt, verGt } = require('./push-core');

assert.strictEqual(pushPlan({}), 'none');
assert.strictEqual(pushPlan({ ahead: 2 }), 'push');
assert.strictEqual(pushPlan({ ahead: 1, behind: 3 }), 'push'); // merged, then pushed
assert.strictEqual(bumpTo('1.2.10', '1.2.9'), '');
assert.strictEqual(bumpTo('1.2.9', '1.2.9'), '1.2.10');
assert.strictEqual(bumpTo('1.2.3', '1.4.0'), '1.4.1'); // master moved past us
assert.strictEqual(pushPlan({ dirty: 1 }), 'agent');
assert.strictEqual(pushPlan({ behind: 4 }), 'none'); // only behind: that's the update button's job

assert.ok(verGt('1.280.10', '1.280.9'));
assert.ok(!verGt('1.0.0', '1.0.0'));

assert.strictEqual(pushSummary({ dirty: 1, ahead: 3 }), '1 file · 3 commits');
assert.strictEqual(pushSummary({ ahead: 1 }), '1 commit');

const p = agentPrompt({ dirty: 2, busy: ['Ada'] });
assert.ok(/2 uncommitted files/.test(p) && /Ada/.test(p) && /version/.test(p));
assert.ok(!/Agents still working/.test(agentPrompt({ ahead: 1 })));
console.log('push-core ok');
