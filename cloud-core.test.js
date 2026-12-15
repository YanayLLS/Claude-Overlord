const test = require('node:test');
const assert = require('node:assert');
const c = require('./cloud-core');

test('parseCloudSession reads the link, a bare id', () => {
  assert.deepStrictEqual(c.parseCloudSession('\x1b[32mSession created\x1b[0m\r\nhttps://claude.ai/code/session_01AbCdEf23 \r\n'), { id: 'session_01AbCdEf23', url: 'https://claude.ai/code/session_01AbCdEf23' });
  assert.deepStrictEqual(c.parseCloudSession('Created cse_9xyz'), { id: 'cse_9xyz', url: 'https://claude.ai/code/cse_9xyz' });
  assert.strictEqual(c.parseCloudSession('Starting cloud session...'), null);
  assert.strictEqual(c.parseCloudSession(''), null);
});

test('isGithubRemote', () => {
  for (const u of ['https://github.com/a/b.git', 'git@github.com:a/b.git', 'ssh://git@github.com/a/b']) assert.ok(c.isGithubRemote(u), u);
  for (const u of ['', null, 'https://gitlab.com/a/b.git', 'https://notgithub.com/a/b', 'https://example.com/github.com']) assert.ok(!c.isGithubRemote(u), String(u));
});

test('cloudLaunch keeps the prompt out of the command line', () => {
  const w = c.cloudLaunch('fix "this" & that\nnext %PATH%', 'win32');
  assert.strictEqual(w.cmd, 'claude --cloud "%OVERLORD_CLOUD_PROMPT%"');
  assert.strictEqual(w.env.OVERLORD_CLOUD_PROMPT, "fix 'this' & that next %PATH%");
  const p = c.cloudLaunch('line1\nline2 "q"', 'linux');
  assert.strictEqual(p.cmd, 'claude --cloud "$OVERLORD_CLOUD_PROMPT"');
  assert.strictEqual(p.env.OVERLORD_CLOUD_PROMPT, 'line1\nline2 "q"');
});

test('newCloud / apiCloud / cloudTitle / lastLine', () => {
  const x = c.newCloud({ id: 'cl_1', cwd: '/r', prompt: 'do the thing', now: 5 });
  assert.strictEqual(x.status, 'launching');
  assert.strictEqual(c.apiCloud(x).title, 'do the thing');
  assert.strictEqual(c.cloudTitle({ title: 'T', prompt: 'p' }), 'T');
  assert.strictEqual(c.lastLine('a\r\n\x1b[31mNot logged in\x1b[0m\r\n\r\n'), 'Not logged in');
  assert.ok(c.ID_OK.test('session_abc1') && !c.ID_OK.test('session_a b; rm'));
});
