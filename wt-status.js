// Is a worktree safe to delete? Uncommitted files and unpushed commits would be lost; pushed work
// not yet in origin/<base> waits on a PR. "In base" is asked of the content, not the commits: a
// squash or rebase merge leaves the branch's commits "ahead" forever, but merging the branch into
// origin/<base> then changes nothing.
// Loaded by main (worktreeStatus) and by index.html as a plain script (WT_LEVELS, wtVerdict, wtRollup).

// Worst first: what removing the worktree would cost.
const WT_LEVELS = ['dirty', 'unpushed', 'open', 'merged'];

// { dirty, unpushed, ahead, inBase } → { level, ...counts }. null counts = git couldn't say.
function wtVerdict(s) {
  if (!s || s.dirty == null) return { level: 'unknown' };
  const out = { dirty: s.dirty, unpushed: s.unpushed || 0, ahead: s.ahead || 0 };
  if (s.dirty) return { level: 'dirty', ...out };
  if (s.unpushed) return { level: 'unpushed', ...out };
  if (s.ahead && !s.inBase) return { level: 'open', ...out };
  if (s.ahead == null && !s.inBase) return { level: 'unknown', ...out };
  return { level: 'merged', ...out };
}

// The feature's badge: its worst member, with how many members share that level. unknown only when nothing is known.
function wtRollup(list) {
  const known = (list || []).filter(v => v && WT_LEVELS.includes(v.level));
  if (!known.length) return { level: 'unknown' };
  const worst = known.reduce((a, b) => (WT_LEVELS.indexOf(b.level) < WT_LEVELS.indexOf(a.level) ? b : a));
  return { ...worst, count: known.filter(v => v.level === worst.level).length };
}

// Lockfiles the worktree's own install rewrites are not work: a merged branch would read "1 file lost".
const LOCKFILE_RE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/;
// real: paths whose content differs beyond line endings (git diff --ignore-cr-at-eol); a plain
// modified file missing from it changed only its CRLF/LF and is not work. null = unknown, count all.
function countDirty(porcelain, real = null) {
  return String(porcelain || '').split('\n').filter(l => {
    if (!l.trim()) return false;
    const file = l.trim().replace(/^\S+\s+/, '').replace(/^"|"$/g, '');
    if (LOCKFILE_RE.test(file)) return false;
    return !(real && /^( M|M |MM)/.test(l) && !real.has(file));
  }).length;
}

async function worktreeStatus(dir, base = 'dev', now = Date.now()) {
  const { git, aheadOf } = require('./branch-ahead');
  const porcelain = await git(dir, ['status', '--porcelain'], 20000);
  if (porcelain == null) return { level: 'unknown' };
  let real = null;
  if (porcelain) {
    const ns = await git(dir, ['diff', 'HEAD', '--numstat', '--ignore-cr-at-eol'], 20000);
    if (ns != null) real = new Set(ns.split('\n').map(l => l.split('\t')[2]).filter(Boolean));
  }
  const dirty = countDirty(porcelain, real);
  const unpushed = parseInt(await git(dir, ['rev-list', '--count', 'HEAD', '--not', '--remotes'], 20000), 10) || 0;
  const ahead = await aheadOf(dir, base, now); // fetches origin/<base>, at most every 5 min
  let inBase = ahead === 0;
  if (ahead > 0) {
    // merge-tree exits 1 on a conflict → null → not in base.
    const [merged, baseTree] = await Promise.all([
      git(dir, ['merge-tree', '--write-tree', `origin/${base}`, 'HEAD'], 20000),
      git(dir, ['rev-parse', `origin/${base}^{tree}`], 10000),
    ]);
    inBase = !!merged && !!baseTree && merged.split('\n')[0].trim() === baseTree;
  }
  return wtVerdict({ dirty, unpushed, ahead, inBase });
}

if (typeof module !== 'undefined' && module.exports) module.exports = { WT_LEVELS, wtVerdict, wtRollup, countDirty, worktreeStatus };
