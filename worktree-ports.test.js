const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { pickBasePort, ownedElsewhere } = require('./worktree-ports');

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
