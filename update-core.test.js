// Run: node update-core.test.js
const assert = require('assert');
const { resolveVersionConflicts, needsInstall, updateLabel, npmRewriteOnly } = require('./update-core');

// ── resolveVersionConflicts ───────────────────────────
{
  const c = (l, r) => `{\n  "name": "o",\n<<<<<<< HEAD\n  "version": "${l}",\n=======\n  "version": "${r}",\n>>>>>>> origin/master\n  "main": "m"\n}\n`;
  const ok = (v) => `{\n  "name": "o",\n  "version": "${v}",\n  "main": "m"\n}\n`;
  assert.strictEqual(resolveVersionConflicts(c('1.280.5', '1.281.2')), ok('1.281.2'));
  assert.strictEqual(resolveVersionConflicts(c('1.280.5', '1.279.9')), ok('1.280.5'));
  assert.strictEqual(resolveVersionConflicts(c('1.280.9', '1.280.10')), ok('1.280.10')); // numeric, not string compare
  assert.strictEqual(resolveVersionConflicts(c('1.0.0', '2.0.0').replace(/\n/g, '\r\n')), ok('2.0.0').replace(/\n/g, '\r\n'));
  assert.strictEqual(resolveVersionConflicts('<<<<<<< HEAD\n  "a": 1,\n=======\n  "a": 2,\n>>>>>>> x\n'), null); // a real conflict stays
}

// ── needsInstall ──────────────────────────────────────
assert.strictEqual(needsInstall([]), false);
assert.strictEqual(needsInstall(null), false);
assert.strictEqual(needsInstall(['main.js', 'index.html']), false);
assert.strictEqual(needsInstall(['package.json']), true);
assert.strictEqual(needsInstall(['package-lock.json']), true);
assert.strictEqual(needsInstall(['scripts/package.json']), true); // nested workspace counts
// a lookalike name must not trigger a reinstall
assert.strictEqual(needsInstall(['docs/my-package.json']), false);

// ── npmRewriteOnly: npm install re-sorted / re-synced it, nothing a person wrote
const head = '{"name":"o","version":"1.2.0","devDependencies":{"b":"^1","a":"^2"}}';
assert.strictEqual(npmRewriteOnly('package.json', head, JSON.stringify({ name: 'o', version: '1.2.0', devDependencies: { a: '^2', b: '^1' } }, null, 2) + '\n'), true); // sorted + reformatted
assert.strictEqual(npmRewriteOnly('package.json', head, '{"name":"o","version":"1.3.0","devDependencies":{"b":"^1","a":"^2"}}'), false); // real edit kept
assert.strictEqual(npmRewriteOnly('package.json', head, '{"name":"o","version":"1.2.0","devDependencies":{"b":"^1","a":"^2","c":"^1"}}'), false); // added dep kept
assert.strictEqual(npmRewriteOnly('package.json', head, 'not json'), false);
assert.strictEqual(npmRewriteOnly('package-lock.json', '{}', '{"anything":1}'), true); // lock is npm output
assert.strictEqual(npmRewriteOnly('main.js', 'a', 'a'), false);

// ── updateLabel ───────────────────────────────────────
assert.strictEqual(updateLabel(0), null);
assert.strictEqual(updateLabel(-1), null);
assert.strictEqual(updateLabel(null), null);
assert.strictEqual(updateLabel(1), '⬇ Update (1 commit)');
assert.strictEqual(updateLabel(7), '⬇ Update (7 commits)');

console.log('ok — all update-core checks passed');
