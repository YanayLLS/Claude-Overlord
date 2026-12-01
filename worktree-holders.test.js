const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { insideDir, pickHolders, releaseDir } = require('./worktree-holders');

test('releaseDir stops a process sitting in the folder so it can be deleted', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-holder-'));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: dir, detached: true, stdio: 'ignore', windowsHide: true });
  await new Promise(r => setTimeout(r, 500));
  assert.throws(() => fs.rmdirSync(dir), /EBUSY|EPERM/); // held while it runs
  const pids = await releaseDir(dir);
  assert.deepStrictEqual(pids, [child.pid]);
  await new Promise(r => setTimeout(r, 500));
  fs.rmdirSync(dir);
});

const WT = 'C:\\Users\\me\\.overlord\\worktrees\\Designs\\feat';

test('insideDir matches the folder and below, any case or slash, not a sibling with the same prefix', () => {
  assert.ok(insideDir(WT, WT));
  assert.ok(insideDir('c:/users/me/.overlord/worktrees/designs/feat/server/', WT));
  assert.ok(!insideDir(WT + '-2\\x', WT));
  assert.ok(!insideDir('', WT));
});

test('pickHolders finds orphans by cwd even when their command line is relative', () => {
  const procs = [
    { pid: 1, cwd: WT + '\\', cmd: 'node --test server/a.test.js' },           // hung test run, parent gone
    { pid: 2, cwd: 'C:\\Work\\Designs\\', cmd: `node ${WT}\\node_modules\\vite\\bin\\vite.js` }, // dev server by path
    { pid: 3, cwd: 'C:\\Work\\Designs\\', cmd: 'node server.js', exe: `${WT}\\node_modules\\@esbuild\\esbuild.exe` },
    { pid: 4, cwd: WT + '-2\\', cmd: 'node x.js' },                             // another feature
    { pid: 5, cwd: 'C:\\Work\\Designs\\', cmd: 'node unrelated.js' },
    { pid: 6, cwd: WT, cmd: 'electron .' },                                     // Overlord itself
  ];
  assert.deepStrictEqual(pickHolders(procs, WT, 6), [1, 2, 3]);
});
