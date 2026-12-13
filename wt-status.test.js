// Run: node --test wt-status.test.js
const test = require('node:test');
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const { wtVerdict: verdict, wtRollup: rollup, countDirty, worktreeStatus } = require('./wt-status');

test('countDirty skips lockfiles the install rewrote', () => {
  assert.strictEqual(countDirty(''), 0);
  assert.strictEqual(countDirty(' M package-lock.json'), 0);
  assert.strictEqual(countDirty('M  web/pnpm-lock.yaml\n M yarn.lock'), 0);
  assert.strictEqual(countDirty(' M package-lock.json\n M src/a.js\n?? new.txt'), 2);
  assert.strictEqual(countDirty(' M my-package-lock.json.bak'), 1);
});

test('countDirty skips modified files that only changed line endings', () => {
  const real = new Set(['src/a.js']);
  assert.strictEqual(countDirty(' M eol.txt', real), 0);
  assert.strictEqual(countDirty(' M eol.txt\n M src/a.js\n?? new.txt', real), 2);
  assert.strictEqual(countDirty(' M eol.txt', null), 1); // diff failed → count it
});

test('verdict: worst cost wins', () => {
  assert.strictEqual(verdict(null).level, 'unknown');
  assert.strictEqual(verdict({ dirty: 2, unpushed: 1, ahead: 3 }).level, 'dirty');
  assert.strictEqual(verdict({ dirty: 0, unpushed: 1, ahead: 3 }).level, 'unpushed');
  assert.strictEqual(verdict({ dirty: 0, unpushed: 0, ahead: 3, inBase: false }).level, 'open');
  assert.strictEqual(verdict({ dirty: 0, unpushed: 0, ahead: 3, inBase: true }).level, 'merged'); // squash-merged
  assert.strictEqual(verdict({ dirty: 0, unpushed: 0, ahead: 0, inBase: true }).level, 'merged');
  assert.strictEqual(verdict({ dirty: 0, unpushed: 0, ahead: null, inBase: false }).level, 'unknown'); // no origin/<base>
});

test('rollup: feature shows its worst member', () => {
  assert.strictEqual(rollup([]).level, 'unknown');
  const r = rollup([{ level: 'merged' }, { level: 'open', ahead: 4 }, { level: 'unknown' }, { level: 'open', ahead: 1 }]);
  assert.strictEqual(r.level, 'open');
  assert.strictEqual(r.count, 2);
  assert.strictEqual(rollup([{ level: 'merged' }, { level: 'merged' }]).level, 'merged');
});

test('worktreeStatus reads a real repo, squash merge counts as merged', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wts-'));
  const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, windowsHide: true }).toString().trim();
  const origin = path.join(root, 'o.git'), work = path.join(root, 'w'), other = path.join(root, 'x');
  g(root, 'init', '--bare', '-b', 'dev', origin);
  g(root, 'clone', origin, work);
  g(work, 'checkout', '-b', 'dev');
  fs.writeFileSync(path.join(work, 'a.txt'), '1\n');
  g(work, 'add', '.'); g(work, 'commit', '-m', 'base'); g(work, 'push', 'origin', 'dev');
  g(work, 'checkout', '-b', 'feat');
  fs.writeFileSync(path.join(work, 'b.txt'), 'x\n');
  g(work, 'add', '.'); g(work, 'commit', '-m', 'feat');

  let clock = Date.now(); const t = () => (clock += 10 * 60e3); // past the 5-min fetch throttle each call
  assert.strictEqual((await worktreeStatus(work, 'dev', t())).level, 'unpushed');
  fs.writeFileSync(path.join(work, 'c.txt'), 'dirty\n');
  assert.strictEqual((await worktreeStatus(work, 'dev', t())).dirty, 1);
  fs.unlinkSync(path.join(work, 'c.txt'));
  g(work, 'push', 'origin', 'feat');
  const open = await worktreeStatus(work, 'dev', t());
  assert.strictEqual(open.level, 'open');
  assert.strictEqual(open.ahead, 1);

  // Someone squash-merges feat into dev from another clone.
  g(root, 'clone', origin, other);
  g(other, 'checkout', 'dev');
  g(other, 'merge', '--squash', 'origin/feat'); g(other, 'commit', '-m', 'squash');
  g(other, 'push', 'origin', 'dev');
  const merged = await worktreeStatus(work, 'dev', t());
  assert.strictEqual(merged.level, 'merged');
  assert.strictEqual(merged.ahead, 1); // commit still "ahead", content is in

  fs.rmSync(root, { recursive: true, force: true });
});
