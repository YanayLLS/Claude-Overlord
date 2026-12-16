// Git worktree helpers for Overlord.
// Pure git/fs operations — no Electron, no shared app state. main.js owns the
// IPC glue, persistence, and dev-server lifecycle; this module just does the work.
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

const WT_ROOT = path.join(os.homedir(), '.overlord', 'worktrees');
// No shell: pass argv directly so spaces in branch names / worktree paths aren't split
// into extra args. execFile resolves `git` from PATH on Windows without a shell.
const GIT_OPTS = { windowsHide: true, maxBuffer: 16 * 1024 * 1024 };

// A git-ref-safe branch name. Git forbids spaces and ~^:?*[\ in ref names, so a feature
// display name like "Self service" becomes the branch "Self-service".
function safeBranch(name) {
  return String(name).trim()
    .replace(/[\x00-\x1f\x7f ~^:?*\[\\]+/g, '-')
    .replace(/\/{2,}/g, '/')
    .replace(/^[-/.]+|[-/.]+$/g, '')
    .replace(/-{2,}/g, '-') || 'wt';
}

// Filesystem-safe branch slug: feat/login -> feat-login. Keeps it readable and
// collision-free enough for a per-repo folder (two branches differing only by a
// slashed segment would still map distinctly).
function slug(branch) {
  return String(branch).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'wt';
}

function worktreePath(repoPath, branch, root = WT_ROOT) {
  return path.join(root, path.basename(repoPath), slug(branch));
}

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase(); // Windows paths ignore case

// Worktree paths git has registered for repo. Throws when git can't say: an empty answer would
// make a live worktree look like a leftover.
async function registeredWorktrees(repo) {
  const out = await git(repo, ['worktree', 'list', '--porcelain'], 20000);
  return out.split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9).trim());
}

// A folder is a dead leftover only when it has no .git link or its link points at a gitdir that is
// gone. A live worktree of any repo (another clone with the same folder name) is never one.
function isDeadLeftover(dir) {
  let link; try { link = fs.readFileSync(path.join(dir, '.git'), 'utf8'); } catch (e) {
    return e.code === 'ENOENT'; // no .git at all: a half-deleted tree. A .git FOLDER (EISDIR) is a real repo: keep.
  }
  const m = /^gitdir:\s*(.+)$/m.exec(link);
  return !m || !fs.existsSync(path.resolve(dir, m[1].trim()));
}

function git(repo, args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', repo, ...args], { ...GIT_OPTS, timeout }, (err, stdout, stderr) => {
      if (err) { err.message = (stderr || err.message || '').trim() || err.message; return reject(err); }
      resolve(String(stdout));
    });
  });
}

// Remote branches for the base-branch picker. Strips the "origin/" prefix and the
// symbolic origin/HEAD entry. Falls back to local branches if there's no remote.
async function listBranches(repo) {
  try {
    const out = await git(repo, ['branch', '-r', '--format=%(refname:short)'], 20000);
    const remote = out.split('\n').map(s => s.trim())
      .filter(b => b && !b.includes('->'))
      .map(b => b.replace(/^origin\//, ''));
    if (remote.length) return [...new Set(remote)].sort();
  } catch {}
  const local = await git(repo, ['branch', '--format=%(refname:short)'], 20000);
  return [...new Set(local.split('\n').map(s => s.trim()).filter(Boolean))].sort();
}

// Copy gitignored-but-load-bearing files (certs, .env) from the main checkout into
// a fresh worktree, which git never populates. Missing entries are skipped, not fatal.
function copySeedFiles(repo, dest, seedFiles) {
  const copied = [];
  for (const rel of (seedFiles || [])) {
    const src = path.join(repo, rel);
    const dst = path.join(dest, rel);
    try {
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
      copied.push(rel);
    } catch {}
  }
  return copied;
}

// Gitignored-but-needed-to-run files a fresh worktree lacks: any top-level .env* file
// and a .certs dir (mkcert TLS for lvh.me). Copying these makes the dev server runnable.
function detectSeedFiles(dir) {
  const out = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (/^\.env(\.|$)/.test(name) && !name.endsWith('.example')) out.push(name);
    }
  } catch {}
  if (fs.existsSync(path.join(dir, '.certs'))) out.push('.certs');
  return out;
}

function detectPackageManager(dir) {
  if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(dir, 'package-lock.json'))) return 'npm';
  if (fs.existsSync(path.join(dir, 'package.json'))) return 'npm';
  return null;
}

// [command, ...leading args] that runs pm: itself when it is on PATH, else through npx, which
// comes with Node. A repo with a yarn.lock must set up on a machine without yarn.
function pmCommand(pm, envPath = process.env.PATH || '') {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat'] : [''];
  const found = envPath.split(path.delimiter).some(d => d && exts.some(x => fs.existsSync(path.join(d, pm + x))));
  return found || pm === 'npm' ? [pm] : ['npx', '--yes', pm];
}

// Best-guess dev command + url template, shown prefilled in the config dialog so the
// user confirms rather than types from scratch. Detection order mirrors how these repos
// actually launch: a start.bat wins, then docker compose, then a vite/next dev script.
function detectDevCommand(dir) {
  // lvh.me + mkcert repos keep a .certs dir and serve https on lvh.me.
  const urlTemplate = fs.existsSync(path.join(dir, '.certs')) ? 'https://lvh.me:{port}' : 'http://localhost:{port}';
  const guess = { devCommand: '', urlTemplate, seedFiles: detectSeedFiles(dir) };
  const runner = { pnpm: 'pnpm', yarn: 'yarn', npm: 'npm run' }[detectPackageManager(dir)] || 'npm run';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const scripts = pkg.scripts || {};
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    // Prefer a full local-stack script (these repos read PORT); fall back to plain dev/start.
    const named = ['dev:local:remote-back', 'dev:local', 'dev', 'start'].find(s => scripts[s]);
    if (named) {
      const val = scripts[named] || '';
      // Only a bare `vite` script needs the --port flag; wrappers (concurrently, custom
      // orchestrators) read PORT from the env we inject, so leave them alone.
      const bareVite = /^vite(\s|$)/.test(val);
      guess.devCommand = bareVite ? `${runner} ${named} -- --port {port}` : `${runner} ${named}`;
      // Concurrently-wrapped dev with a separate vite `client`: the API binds base and the
      // vite client (the openable app) binds base+1 — so the browser link is base+1.
      if (/concurrently/.test(val) && /^(cross-env\s+)?vite(\s|$)/.test(scripts.client || '')) {
        guess.urlTemplate = guess.urlTemplate.replace('{port}', '{port+1}');
      }
      return guess;
    }
  } catch {}
  if (fs.existsSync(path.join(dir, 'start.bat'))) { guess.devCommand = 'start.bat'; return guess; }
  const compose = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']
    .find(f => fs.existsSync(path.join(dir, f)));
  if (compose) guess.devCommand = `docker compose -f ${compose} up`;
  return guess;
}

// Returns ref if it exists, else null. No ^{commit} peel — that caret is the cmd.exe
// escape char and gets eaten when git runs under shell:true on Windows.
async function resolveRef(repo, ref) {
  try { await git(repo, ['rev-parse', '--verify', '--quiet', ref], 15000); return ref; }
  catch { return null; }
}

// git worktree add -b <branch> <dest> origin/<base>. Fetches first so <base> is fresh.
// If the branch already exists locally, checks it out into the worktree instead of -b.
// Returns { dest, branch, adopted }. A folder already at dest is either a live worktree of
// this repo (adopted as-is, with its files and branch) or a leftover git no longer knows,
// e.g. a removal that died halfway through node_modules (cleared, then made fresh).
async function createWorktree({ repo, branch, base, root }) {
  const dest = worktreePath(repo, branch, root);
  if (fs.existsSync(dest)) {
    if ((await registeredWorktrees(repo)).some(p => samePath(p, dest))) {
      const cur = (await git(dest, ['branch', '--show-current'], 15000).catch(() => '')).trim();
      return { dest, branch: cur || branch, adopted: true };
    }
    if (!isDeadLeftover(dest)) throw new Error(`Worktree path already exists and is in use by another checkout: ${dest}`);
    await fs.promises.rm(dest, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    await git(repo, ['worktree', 'prune'], 20000).catch(() => {});
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { await git(repo, ['fetch', 'origin', base], 60000); } catch {}

  let branchExists = false;
  try { await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], 15000); branchExists = true; } catch {}

  // Prefer the LOCAL branch (has the user's latest commits, which may not be pushed) over
  // origin/<base>; fall back to the base verbatim if it's already a full ref. Forking from
  // origin would silently drop local-only commits — the exact trap that ran worktrees on
  // stale hardcoded ports.
  let startPoint = base;
  if (!base.includes('/')) {
    startPoint = await resolveRef(repo, base) || await resolveRef(repo, `origin/${base}`) || base;
  } else {
    startPoint = await resolveRef(repo, base) || base;
  }
  const args = branchExists
    ? ['worktree', 'add', dest, branch]
    : ['worktree', 'add', '-b', branch, dest, startPoint];
  await git(repo, args);
  return { dest, branch, adopted: false };
}

// Deletes the folder ourselves, then prunes git's registration. `git worktree remove` ran
// under a 60 s timeout that a big node_modules outlasts: git was killed halfway and left
// an unregistered half-deleted folder behind. fs.rm has no timeout, retries locked files
// (a dev server still letting go) and never follows junctions out of the tree.
async function removeWorktree({ repo, dest, branch, deleteBranch }) {
  await fs.promises.rm(dest, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  await git(repo, ['worktree', 'prune'], 20000).catch(() => {});
  if (deleteBranch && branch) {
    await git(repo, ['branch', '-D', branch], 20000).catch(() => {});
  }
}

// Linked worktrees (main checkout dropped) on a branch, from `git worktree list --porcelain`.
function parseWorktrees(out) {
  return String(out || '').split(/\r?\n\r?\n/).map(b => ({
    path: (/^worktree (.+)$/m.exec(b) || [])[1],
    branch: ((/^branch refs\/heads\/(.+)$/m.exec(b) || [])[1] || ''),
  })).filter(w => w.path).slice(1).filter(w => w.branch).map(w => ({ path: path.resolve(w.path.trim()), branch: w.branch.trim() }));
}
async function listWorktrees(repo) { return parseWorktrees(await git(repo, ['worktree', 'list', '--porcelain'], 20000)); }

// An existing folder that can become a feature member as-is: a linked worktree (git lists the
// main checkout first) on a named branch. The main checkout itself never joins; a feature owns
// and can delete its members.
function adoptTarget(dir, registered, branch) {
  if (!registered.length || samePath(registered[0], dir)) return { error: 'Only a worktree can become a feature, not the main checkout' };
  if (!registered.some(p => samePath(p, dir))) return { error: 'Not a git worktree' };
  if (!branch) return { error: 'Check out a branch first (detached HEAD)' };
  return { repo: path.resolve(registered[0]), branch };
}

async function repoRoot(dir) {
  const out = await git(dir, ['rev-parse', '--show-toplevel'], 15000);
  return out.trim();
}

// Short human reason for a failed install, read from the setup log's last attempt.
function setupFailReason(log) {
  const last = String(log || '').split(/^# \S+ install .*\(retry\)$/m).pop();
  const node = /EBADENGINE[\s\S]*?Required: \{"node":"[^\d]*(\d+)/.exec(last);
  if (node) return `Needs Node ${node[1]}`;
  if (/\bE40[13]\b/.test(last)) return 'Registry login';
  if (/\bERESOLVE\b/.test(last)) return 'Dependency conflict';
  return null;
}

module.exports = {
  setupFailReason, adoptTarget, parseWorktrees, listWorktrees, registeredWorktrees, git,
  WT_ROOT, slug, safeBranch, worktreePath, listBranches, copySeedFiles, detectSeedFiles,
  detectPackageManager, pmCommand, detectDevCommand, createWorktree, removeWorktree, repoRoot,
};
