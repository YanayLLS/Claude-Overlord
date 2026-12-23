const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { pickBasePort, heldPorts, keepsPort, ownedElsewhere } = require('./worktree-ports');

test('a repo with nothing to run holds no port, and a worktree does not block itself', () => {
  const wts = [{ path: 'a', repo: 'web', port: 5170 }, { path: 'b', repo: 'schemas', port: 5250 }, { path: 'c', repo: 'web', port: 5280 }, { path: 'd', repo: 'web', port: null }];
  const runs = (w) => w.repo !== 'schemas';
  assert.deepStrictEqual([...heldPorts(wts, runs)], [5170, 5280]);
  assert.deepStrictEqual([...heldPorts(wts, runs, 'c')], [5170]);
});

test('a worktree keeps its port only when it has one, sign-in accepts it and no other worktree holds it', () => {
  const at = (port, used = []) => keepsPort(port, { base: 5170, step: 10, used: new Set(used) });
  assert.strictEqual(at(5170), true);
  assert.strictEqual(at(5260), true);
  assert.strictEqual(at(5270), false);
  assert.strictEqual(at(5250, [5250]), false);
  assert.strictEqual(at(null), false);
});

test('a new worktree skips ports other worktrees hold and ports something already listens on', () => {
  assert.strictEqual(pickBasePort({ base: 5170, step: 10, used: new Set([5180]), listening: new Set([5170]) }), 5190);
  assert.strictEqual(pickBasePort({ base: 5170, step: 10, used: new Set(), listening: new Set() }), 5170);
});

test('a server on a worktree port is not that worktree\'s when its command line names another worktree', () => {
  const win = (p) => p.split('/').join(path.win32.sep);
  const a = win('C:/w/Designs/fix-a'), b = win('C:/w/Designs/fix-b'), paths = [a, b];
  const vite = `"node" "${win('C:/w/Designs/fix-a/node_modules/.bin/../vite/bin/vite.js')}" --port 5170`;
  assert.strictEqual(ownedElsewhere(vite, b, paths), true);
  assert.strictEqual(ownedElsewhere(vite, a, paths), false);
  assert.strictEqual(ownedElsewhere('node server.js', b, paths), false); // unknown owner: keep showing it
  assert.strictEqual(ownedElsewhere('"node" "C:/w/Designs/fix-a/vite.js"', b, paths), true); // either slash
  const gone = `"node" "${win('C:/w/Designs/fix-removed/vite.js')}"`; // a worktree Overlord no longer lists
  assert.strictEqual(ownedElsewhere(gone, b, [win('C:/w')]), true);
  assert.strictEqual(ownedElsewhere(`"node" "${win('C:/w/Designs/fix-b/vite.js')}"`, b, [win('C:/w')]), false);
});
