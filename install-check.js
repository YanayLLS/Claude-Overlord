// Is the installed app whole? An update that stopped partway (16 Dec 2026: 61 of node-pty's 162
// unpacked files missing) left Electron hanging inside require('node-pty') with no window and nothing
// in overlord.log, on every launch. The asar header lists every file that should sit in
// app.asar.unpacked, with its size, so main.js checks them before its first require and says so
// instead of hanging. Pure apart from the fs it is handed: pass `original-fs` in Electron, whose
// plain fs treats app.asar as a folder.
const path = require('path');

// The asar header: 8 bytes (pickle size, header size), then a pickle of (payload size, string length,
// JSON). Returns the parsed JSON.
function readAsarHeader(fs, asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const head = Buffer.alloc(8);
    fs.readSync(fd, head, 0, 8, 0);
    const size = head.readUInt32LE(4);
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, 8);
    const len = buf.readUInt32LE(4);
    return JSON.parse(buf.toString('utf8', 8, 8 + len));
  } finally { fs.closeSync(fd); }
}

// Every file the header marks unpacked: [{ file: 'node_modules/node-pty/lib/index.js', size }].
function unpackedFiles(header) {
  const out = [];
  (function walk(node, prefix) {
    for (const [name, entry] of Object.entries(node.files || {})) {
      const rel = prefix ? prefix + '/' + name : name;
      if (entry.files) walk(entry, rel);
      else if (entry.unpacked && !entry.link) out.push({ file: rel, size: entry.size });
    }
  })(header, '');
  return out;
}

// What is wrong with the install in resourcesDir: null when whole, else { missing: [rel paths],
// wrongSize: [rel paths] }. No app.asar (a dev run) is whole.
function checkInstall(fs, resourcesDir) {
  const asar = path.join(resourcesDir, 'app.asar');
  if (!fs.existsSync(asar)) return null;
  const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked');
  const missing = [], wrongSize = [];
  for (const { file, size } of unpackedFiles(readAsarHeader(fs, asar))) {
    let st = null;
    try { st = fs.statSync(path.join(unpackedDir, ...file.split('/'))); } catch {}
    if (!st) missing.push(file);
    else if (typeof size === 'number' && st.size !== size) wrongSize.push(file);
  }
  return missing.length || wrongSize.length ? { missing, wrongSize } : null;
}

// The installer electron-updater downloaded last (%LOCALAPPDATA%\<cacheDir>\pending), or null.
function pendingInstaller(fs, localAppData, cacheDir = 'overlord-updater') {
  if (!localAppData) return null;
  const dir = path.join(localAppData, cacheDir, 'pending');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  const exes = names.filter(n => /\.exe$/i.test(n)).map(n => path.join(dir, n));
  if (!exes.length) return null;
  const mtime = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  return exes.sort((a, b) => mtime(b) - mtime(a))[0];
}

// The dialog's text: how many files, the first few by name, and what to do.
function brokenInstallMessage(problem, version, installer) {
  const files = [...problem.missing, ...problem.wrongSize];
  const shown = files.slice(0, 6).map(f => '  ' + f.replace(/^node_modules\//, ''));
  if (files.length > shown.length) shown.push(`  …and ${files.length - shown.length} more`);
  const parts = [];
  if (problem.missing.length) parts.push(`${problem.missing.length} ${problem.missing.length === 1 ? 'file is' : 'files are'} missing`);
  if (problem.wrongSize.length) parts.push(`${problem.wrongSize.length} ${problem.wrongSize.length === 1 ? 'file is' : 'files are'} incomplete`);
  return {
    message: `Overlord ${version} didn't install completely`,
    detail: `${parts.join(' and ')}, so Overlord can't start:\n\n${shown.join('\n')}\n\n` +
      (installer
        ? `Reinstall runs the installer that was downloaded for this update:\n${installer}`
        : 'Download the installer again and run it. Your agents and settings are kept.'),
  };
}

module.exports = { readAsarHeader, unpackedFiles, checkInstall, pendingInstaller, brokenInstallMessage };
