const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readAsarHeader, unpackedFiles, checkInstall, pendingInstaller, brokenInstallMessage } = require('./install-check');

// An app.asar as electron-builder writes it: size pickle, then the header pickle, then file bodies.
function writeAsar(file, header) {
  const json = Buffer.from(JSON.stringify(header));
  const padded = Math.ceil(json.length / 4) * 4;
  const pickle = Buffer.alloc(8 + padded);
  pickle.writeUInt32LE(4 + padded, 0);
  pickle.writeUInt32LE(json.length, 4);
  json.copy(pickle, 8);
  const head = Buffer.alloc(8);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(pickle.length, 4);
  fs.writeFileSync(file, Buffer.concat([head, pickle]));
}

const HEADER = { files: {
  'main.js': { size: 10, offset: '0' },
  node_modules: { files: { 'node-pty': { files: {
    lib: { files: { 'index.js': { size: 5, unpacked: true }, 'terminal.js': { size: 3, unpacked: true } } },
    'package.json': { size: 2, offset: '10' },
    prebuilds: { unpacked: true, files: { 'win32-x64': { unpacked: true, files: { 'pty.node': { size: 4, unpacked: true } } } } },
  } } } },
} };

function install(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-check-'));
  writeAsar(path.join(dir, 'app.asar'), HEADER);
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(dir, 'app.asar.unpacked', ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
  return dir;
}

test('readAsarHeader reads the JSON header an asar starts with', () => {
  const dir = install({});
  assert.deepStrictEqual(readAsarHeader(fs, path.join(dir, 'app.asar')), HEADER);
});

test('unpackedFiles lists the files marked unpacked, with their sizes, and skips packed ones', () => {
  assert.deepStrictEqual(unpackedFiles(HEADER), [
    { file: 'node_modules/node-pty/lib/index.js', size: 5 },
    { file: 'node_modules/node-pty/lib/terminal.js', size: 3 },
    { file: 'node_modules/node-pty/prebuilds/win32-x64/pty.node', size: 4 },
  ]);
});

test('checkInstall passes a whole install', () => {
  const dir = install({ 'node_modules/node-pty/lib/index.js': '12345', 'node_modules/node-pty/lib/terminal.js': 'abc', 'node_modules/node-pty/prebuilds/win32-x64/pty.node': 'wxyz' });
  assert.strictEqual(checkInstall(fs, dir), null);
});

test('checkInstall names missing and short files (an update that stopped partway)', () => {
  const dir = install({ 'node_modules/node-pty/lib/index.js': '12' });
  assert.deepStrictEqual(checkInstall(fs, dir), {
    missing: ['node_modules/node-pty/lib/terminal.js', 'node_modules/node-pty/prebuilds/win32-x64/pty.node'],
    wrongSize: ['node_modules/node-pty/lib/index.js'],
  });
});

test('checkInstall treats a folder with no app.asar (a dev run) as whole', () => {
  assert.strictEqual(checkInstall(fs, fs.mkdtempSync(path.join(os.tmpdir(), 'install-check-'))), null);
});

test('pendingInstaller finds the newest downloaded installer, or null', () => {
  const lad = fs.mkdtempSync(path.join(os.tmpdir(), 'install-check-'));
  assert.strictEqual(pendingInstaller(fs, lad), null);
  assert.strictEqual(pendingInstaller(fs, ''), null);
  const pending = path.join(lad, 'overlord-updater', 'pending');
  fs.mkdirSync(pending, { recursive: true });
  fs.writeFileSync(path.join(pending, 'update-info.json'), '{}');
  assert.strictEqual(pendingInstaller(fs, lad), null);
  fs.writeFileSync(path.join(pending, 'Overlord-Setup-1.0.0.exe'), '');
  fs.utimesSync(path.join(pending, 'Overlord-Setup-1.0.0.exe'), new Date(1e12), new Date(1e12));
  fs.writeFileSync(path.join(pending, 'Overlord-Setup-1.0.1.exe'), '');
  assert.strictEqual(pendingInstaller(fs, lad), path.join(pending, 'Overlord-Setup-1.0.1.exe'));
});

test('brokenInstallMessage counts the files, shows the first few and says what Reinstall runs', () => {
  const missing = Array.from({ length: 8 }, (_, i) => `node_modules/node-pty/lib/f${i}.js`);
  const m = brokenInstallMessage({ missing, wrongSize: ['node_modules/node-pty/x.node'] }, '1.2.3', 'C:\\pending\\Setup.exe');
  assert.strictEqual(m.message, "Overlord 1.2.3 didn't install completely");
  assert.match(m.detail, /^8 files are missing and 1 file is incomplete, so Overlord can't start:/);
  assert.match(m.detail, /  node-pty\/lib\/f0\.js\n/);
  assert.doesNotMatch(m.detail, /f6\.js/);
  assert.match(m.detail, /…and 3 more/);
  assert.match(m.detail, /C:\\pending\\Setup\.exe$/);
  assert.match(brokenInstallMessage({ missing: ['a'], wrongSize: [] }, '1', null).detail, /^1 file is missing.*Download the installer again/s);
});
