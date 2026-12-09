// Pure helpers for the in-app git update (source checkouts run via start.bat).
// No electron, no child_process — just decisions. Self-check: update-core.test.js

// A dependency change means node_modules is stale — reinstall before relaunching.
function needsInstall(changedFiles) {
  return (changedFiles || []).some(f => /(^|\/)(package\.json|package-lock\.json)$/.test(f.trim()));
}

// The update's own `npm install` rewrites these (lock re-synced to the new
// version, deps re-sorted), which used to block every next update as
// "uncommitted changes". The lock is pure npm output; package.json only counts
// as npm's when it parses to the same thing as HEAD, so a real edit still blocks.
function npmRewriteOnly(file, headText, workText) {
  if (file === 'package-lock.json') return true;
  if (file !== 'package.json') return false;
  const canon = (v) => Array.isArray(v) ? v.map(canon)
    : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => (o[k] = canon(v[k]), o), {}) : v;
  try { return JSON.stringify(canon(JSON.parse(headText))) === JSON.stringify(canon(JSON.parse(workText))); }
  catch { return false; }
}

// Every commit bumps package.json "version", so unpushed commits always clash
// with master on that one line. Resolve such hunks to the higher version;
// null when any other conflict remains (then the merge is aborted).
function resolveVersionConflicts(text) {
  const lines = String(text).split('\n');
  const ver = /^(\s*"version":\s*")([^"]+)("[^\n]*)$/;
  const num = (v) => v.split('.').map(Number);
  const higher = (a, b) => { const x = num(a), y = num(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? a : b; return a; };
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('<<<<<<<')) { out.push(lines[i]); continue; }
    const a = (lines[i + 1] || '').match(ver), b = (lines[i + 3] || '').match(ver);
    if (!a || !b || !/^=======/.test(lines[i + 2]) || !/^>>>>>>>/.test(lines[i + 4] || '')) return null;
    out.push(a[1] + higher(a[2], b[2]) + a[3]);
    i += 4;
  }
  return out.join('\n');
}

// Button label. Null means show nothing at all.
function updateLabel(behind) {
  const n = Number(behind) || 0;
  if (n <= 0) return null;
  return `⬇ Update (${n} commit${n === 1 ? '' : 's'})`;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { resolveVersionConflicts, needsInstall, updateLabel, npmRewriteOnly };
}
