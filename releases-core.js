// Pure helpers for the Releases board: which commit sits on each environment
// branch of each repo, and how much is waiting to be promoted to the next one.
// Shared by releases-main.js (fetching) and releases-ui.js (rendering). No DOM, no gh.
// Self-check: releases-core.test.js
// Wrapped so nothing leaks into the renderer's globals (actions-core.js already owns REPO_RE there).
(function (root) {

// The team's release config lives next to the release history, so changing it is one commit there,
// not an app PR into a protected branch. OLD_SOURCE: where it lived before (saved sources move over).
const DEFAULT_SOURCE = 'LLSLtd/release-manifests:releases.json@main';
const OLD_SOURCE = 'LLSLtd/frontlineio-frontend:.overlord/releases.json@dev';
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
// Everything spliced into a gh api path passes this first — ghJson goes through a
// shell on Windows. ponytail: stricter than git's branch rules; widen if a real branch trips it.
const SAFE_REF_RE = /^(?!.*\.\.)[\w.\/-]+$/;

// "owner/repo:path[@ref]" → fetched through gh; an absolute *.json path → read from disk.
function parseSource(str) {
  const s = String(str || '').trim();
  if (!s) return null;
  const gh = s.match(/^([\w.-]+\/[\w.-]+):([^@]+?)(?:@(.+))?$/);
  if (gh && !/^[a-z]:$/i.test(gh[1])) {
    const [, repo, path, ref = ''] = gh;
    if (!SAFE_REF_RE.test(path) || (ref && !SAFE_REF_RE.test(ref))) return null;
    return { kind: 'gh', repo, path, ref };
  }
  if (/^([a-z]:[\\/]|\/)/i.test(s) && /\.json$/i.test(s)) return { kind: 'file', path: s };
  return null;
}

// Every problem at once, each prefixed with where it is. [] means valid.
function validateConfig(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return ['config must be a JSON object'];
  const out = [];
  const envs = cfg.envs;
  if (!Array.isArray(envs) || !envs.length || envs.some(e => typeof e !== 'string' || !e)) {
    return ['envs: must be a non-empty array of names'];
  }
  envs.forEach((e, i) => { if (envs.indexOf(e) !== i) out.push(`envs[${i}]: "${e}" is listed twice`); });
  if (!Array.isArray(cfg.repos)) return [...out, 'repos: must be an array'];
  if (cfg.releaseTicket != null && (typeof cfg.releaseTicket !== 'object' || !/^\d+$/.test(String(cfg.releaseTicket.list)) || !REPO_RE.test(String(cfg.releaseTicket.repo)))) out.push('releaseTicket: must be { list: "<ClickUp list id>", repo: "owner/name" } (the repo whose prod deploy opens the ticket)');
  if (cfg.checkout != null && !REPO_RE.test(String(cfg.checkout))) out.push(`checkout: "${cfg.checkout}" is not owner/name (the repo whose local clone runs the flag check and Fix agents)`);
  if (cfg.releaseOrder != null && (!Array.isArray(cfg.releaseOrder) || cfg.releaseOrder.some(w => !Array.isArray(w) || w.some(x => typeof x !== 'string')))) {
    out.push('releaseOrder: must be a list of waves (lists of repo labels or names)');
  }
  cfg.repos.forEach((r, i) => {
    const at = `repos[${i}]`;
    if (!r || typeof r !== 'object') { out.push(`${at}: must be an object`); return; }
    if (!REPO_RE.test(String(r.repo || ''))) out.push(`${at}.repo: "${r.repo}" is not owner/name`);
    if (r.group != null && typeof r.group !== 'string') out.push(`${at}.group: must be a string`);
    const hasBranches = r.branches != null, hasNote = r.note != null;
    if (hasBranches && hasNote) { out.push(`${at}: has both branches and note — pick one`); return; }
    if (!hasBranches && !hasNote) { out.push(`${at}: needs branches or note`); return; }
    if (hasNote) return;
    if (typeof r.branches !== 'object' || Array.isArray(r.branches)) { out.push(`${at}.branches: must be an object`); return; }
    for (const [env, branch] of Object.entries(r.branches)) {
      if (!envs.includes(env)) out.push(`${at}.branches.${env}: "${env}" is not in envs`);
      if (!SAFE_REF_RE.test(String(branch))) out.push(`${at}.branches.${env}: "${branch}" is not a valid branch name`);
    }
    if (r.deploy != null) {
      if (typeof r.deploy !== 'object' || Array.isArray(r.deploy)) out.push(`${at}.deploy: must be an object`);
      else for (const [env, how] of Object.entries(r.deploy)) {
        if (!Object.prototype.hasOwnProperty.call(r.branches, env)) out.push(`${at}.deploy.${env}: "${env}" is not in branches`);
        else if (how !== 'manual' && !/^[\w.-]+\.ya?ml$/.test(String(how))) out.push(`${at}.deploy.${env}: "${how}" is not a workflow file or "manual"`);
      }
    }
    if (r.uses != null) {
      if (typeof r.uses !== 'object' || Array.isArray(r.uses)) out.push(`${at}.uses: must be an object`);
      else for (const [env, other] of Object.entries(r.uses)) {
        if (!envs.includes(env)) out.push(`${at}.uses.${env}: "${env}" is not in envs`);
        else if (Object.prototype.hasOwnProperty.call(r.branches, env)) out.push(`${at}.uses.${env}: ${env} has its own branch`);
        else if (!Object.prototype.hasOwnProperty.call(r.branches, other)) out.push(`${at}.uses.${env}: "${other}" has no branch in this repo`);
      }
    }
    if (r.live != null) {
      if (typeof r.live !== 'object' || Array.isArray(r.live)) out.push(`${at}.live: must be an object`);
      else for (const [env, l] of Object.entries(r.live)) {
        if (!Object.prototype.hasOwnProperty.call(r.branches, env)) { out.push(`${at}.live.${env}: "${env}" is not in branches`); continue; }
        const src = parseSource(l && l.from);
        if (!src || src.kind !== 'gh') out.push(`${at}.live.${env}.from: must be owner/repo:path[@ref]`);
        if (!hasCaptureGroup(l && l.match)) out.push(`${at}.live.${env}.match: must be a regex with one (capture group) for the sha`);
      }
    }
    if (r.release != null && typeof r.release !== 'boolean') out.push(`${at}.release: must be true or false (false = shown on the board, never part of a release)`);
    if (r.standalone != null && typeof r.standalone !== 'boolean') out.push(`${at}.standalone: must be true or false (true = its own PRs into prod need one teammate's approval, not a signed release)`);
    if (r.health != null) {
      if (typeof r.health !== 'object' || Array.isArray(r.health)) out.push(`${at}.health: must be an object`);
      else for (const [env, url] of Object.entries(r.health)) if (!/^https:\/\//.test(String(url))) out.push(`${at}.health.${env}: must be an https:// URL that answers 2xx when healthy`);
    }
    if (r.deployUrl != null) {
      if (typeof r.deployUrl !== 'object' || Array.isArray(r.deployUrl)) out.push(`${at}.deployUrl: must be an object`);
      else for (const [env, url] of Object.entries(r.deployUrl)) {
        if (!Object.prototype.hasOwnProperty.call(r.branches, env)) out.push(`${at}.deployUrl.${env}: "${env}" is not in branches`);
        else if (!/^https:\/\//.test(String(url))) out.push(`${at}.deployUrl.${env}: must be an https:// link`);
      }
    }
    if (r.promote == null) return;
    // one path ["dev","alpha","prod"], or several that fork: [["dev","alpha"],["dev","prod"]]
    const nested = Array.isArray(r.promote) && Array.isArray(r.promote[0]);
    const chains = nested ? r.promote : [r.promote];
    chains.forEach((chain, i) => {
      const where = nested ? `${at}.promote[${i}]` : `${at}.promote`;
      if (!Array.isArray(chain) || chain.length < 2) { out.push(`${where}: needs at least 2 envs`); return; }
      chain.forEach((env, j) => {
        if (!Object.prototype.hasOwnProperty.call(r.branches, env)) out.push(`${where}[${j}]: "${env}" is not in branches`);
      });
    });
  });
  return out;
}

// Every from → to step of the promote path(s), each once.
function promotePairs(r) {
  const p = r.promote || [];
  const seen = new Set(), out = [];
  for (const chain of Array.isArray(p[0]) ? p : [p]) {
    chain.slice(1).forEach((to, i) => {
      const k = chain[i] + '>' + to;
      if (!seen.has(k)) { seen.add(k); out.push({ from: chain[i], to }); }
    });
  }
  return out;
}

// The gh calls a refresh needs. Assumes a validated config.
function requestsFor(cfg) {
  const commits = [], compares = [], deploys = [], lives = [];
  for (const r of cfg.repos) {
    if (!r.branches) continue;
    for (const env of cfg.envs) {
      if (!r.branches[env]) continue;
      commits.push({ repo: r.repo, env, branch: r.branches[env] });
      const l = r.live && r.live[env];
      if (l) lives.push({ repo: r.repo, env, branch: r.branches[env], from: l.from, match: l.match });
      const file = r.deploy && r.deploy[env];
      if (file && file !== 'manual') deploys.push({ repo: r.repo, env, branch: r.branches[env], file });
    }
    for (const { from, to } of promotePairs(r)) {
      compares.push({ repo: r.repo, from, to, base: r.branches[to], head: r.branches[from] });
    }
  }
  return { commits, compares, deploys, lives };
}

// View model: one row per repo, one cell per env (null = repo has no branch there).
// results.commits['repo|env'] and results.compares['repo|from>to'] — missing = still loading.
// cell.nexts = every step out of that env (a fork has several); cell.next = the first.
function buildGrid(cfg, results) {
  const commits = (results && results.commits) || {}, compares = (results && results.compares) || {}, deploys = (results && results.deploys) || {}, lives = (results && results.lives) || {};
  const rows = cfg.repos.map((r) => {
    const label = r.label || r.repo.split('/')[1];
    const group = r.group || '';
    if (!r.branches) return { repo: r.repo, label, group, note: String(r.note) };
    const nextOf = {};
    for (const { from, to } of promotePairs(r)) (nextOf[from] = nextOf[from] || []).push(to);
    const cells = cfg.envs.map((env) => {
      const branch = r.branches[env];
      // no deployment of its own: this env runs another env's (config `uses`), or nothing
      if (!branch) return r.uses && r.uses[env] ? { env, uses: r.uses[env] } : null;
      const res = commits[`${r.repo}|${env}`];
      const cell = { env, branch, deploy: (r.deploy && r.deploy[env]) || null, run: deploys[`${r.repo}|${env}`] || null, live: lives[`${r.repo}|${env}`] || null, commit: null, error: null, missing: false, loading: !res, next: null, nexts: [] };
      if (res && res.error) cell.error = res.error;
      else if (res && res.missing) cell.missing = true;
      else if (res) cell.commit = res;
      cell.nexts = (nextOf[env] || []).map(to => compares[`${r.repo}|${env}>${to}`] || { to, loading: true });
      cell.next = cell.nexts[0] || null;
      return cell;
    });
    return { repo: r.repo, label, group, cells };
  });
  return { envs: cfg.envs.slice(), rows };
}

// A merge commit's headline ("Merge pull request #933 from org/branch") says nothing;
// GitHub puts the PR title on the body's first line.
function commitTitle(headline, body) {
  const m = String(headline || '').match(/^Merge pull request (#\d+) from /);
  const first = String(body || '').split('\n')[0].trim();
  return m && first ? `${m[1]} ${first}` : String(headline || '');
}

function age(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (isNaN(t)) return '';
  const m = Math.floor((now - t) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  if (m < 60 * 24) return `${Math.floor(m / 60)}h`;
  if (m < 60 * 24 * 14) return `${Math.floor(m / 1440)}d`;
  return `${Math.floor(m / 10080)}w`;
}

function hasCaptureGroup(pattern) {
  try { return new RegExp(String(pattern) + '|').exec('').length > 1; } catch { return false; }
}

// The sha a pinning file (terraform tfvars, a manifest…) says is live: the regex's first
// capture group. null when nothing matches or the pattern is broken — "unknown", not a crash.
function liveSha(text, pattern) {
  try { const m = new RegExp(pattern).exec(String(text || '')); return (m && m[1]) || null; } catch { return null; }
}

// A deploy workflow's run is red when ANY job fails, but a follow-up job (opening a PR,
// posting a ticket) failing after the deploy went out doesn't mean the env is broken.
// "partial" = the run failed but no failed job or step is a deploy one.
// "dead" = the deploy failed and the workflow has never succeeded on this branch: whatever keeps this env
// running, it isn't this workflow, so its red run says nothing about the env.
// everSucceeded: undefined = not checked (treated as true).
function runState(conclusion, failedJobs, everSucceeded) {
  if (conclusion !== 'failure') return conclusion;
  // the deploy itself went through: a side job's red says nothing about the env
  if (failedJobs && failedJobs.length && !failedJobs.some(j => /deploy/i.test(j.job + ' ' + j.step))) return 'partial';
  // the deploy step failed — and if it has never once worked, it isn't how this env gets deployed
  return everSucceeded === false ? 'dead' : 'failure';
}

// A branch's own line of commits: tip, its first parent, that one's first parent… Each is the
// moment something LANDED on the branch (a merge, a squash, a direct push); the commits a merge
// brought along are skipped. nodes = GraphQL history (newest first) with parents(first: 1).
function firstParentChain(nodes, max) {
  const byOid = new Map((nodes || []).map(n => [n.oid, n]));
  const out = [];
  for (let n = nodes && nodes[0]; n && out.length < max; ) {
    out.push(n);
    const p = n.parents && n.parents.nodes && n.parents.nodes[0];
    n = p && byOid.get(p.oid);
  }
  return out;
}

// Timeline, newest first. Where CI deploys an env, its entries are the real deploy runs
// (kind 'deploy': when it went out, who, and whether it worked); elsewhere — manual deploys,
// or a CI workflow that never worked — what landed on the branch (kind 'merge'), since
// nothing records when it went live. A run that failed only in a side job while the env's
// latest run reads 'partial' is shown as partial too. Envs pinned via `live` are skipped.
// env = optional filter.
function buildTimeline(cfg, history, env, deploys) {
  const out = [];
  for (const r of cfg.repos) {
    if (!r.branches) continue;
    const label = r.label || r.repo.split('/')[1];
    for (const e of cfg.envs) {
      if (!r.branches[e] || (env && e !== env) || (r.live && r.live[e])) continue;
      const key = `${r.repo}|${e}`, d = deploys && deploys[key];
      const base = { repo: r.repo, label, env: e, branch: r.branches[e] };
      if (d && d.runs && d.state !== 'dead') {
        for (const run of d.runs) out.push({ ...base, ...run, kind: 'deploy', state: run.state === 'failure' && d.state === 'partial' ? 'partial' : run.state });
      } else {
        for (const c of (history && history[key]) || []) out.push({ ...base, ...c, kind: 'merge' });
      }
    }
  }
  return out.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
}

// Envs a release can target: every env some repo promotes INTO, in board order.
function releaseTargets(cfg) {
  const to = new Set();
  for (const r of cfg.repos) if (r.branches && r.release !== false) for (const p of promotePairs(r)) to.add(p.to);
  return cfg.envs.filter(e => to.has(e));
}

// What releasing to `envs` means. prs: one promotion PR per repo step that lands in a selected
// env (source/target are branch names). manual: selected envs a repo deploys by hand — nothing
// to PR, report their state instead (live = the pinned-commit config, when there is one).
function releasePlan(cfg, envs) {
  const prs = [], manual = [];
  for (const r of cfg.repos) {
    if (!r.branches || r.release === false) continue; // release: false = on the board only (the native apps, for now)
    const label = r.label || r.repo.split('/')[1];
    for (const env of envs) {
      const steps = promotePairs(r).filter(p => p.to === env);
      const deploy = r.deploy && r.deploy[env] && r.deploy[env] !== 'manual' ? r.deploy[env] : null; // what merging the target runs
      for (const p of steps) prs.push({ repo: r.repo, label, env, source: r.branches[p.from], target: r.branches[p.to], deploy });
      if (!steps.length && r.branches[env] && r.deploy && r.deploy[env] === 'manual') {
        manual.push({ repo: r.repo, label, env, branch: r.branches[env], live: (r.live && r.live[env]) || null });
      }
    }
  }
  return { prs, manual };
}

// Is this release part of a running Release all? A run carries several releases (state.releaseAll.rels by
// release id, 'run' for the unrecorded one); a teammate's on an older Overlord has just the one id
function runHas(ra, id) {
  if (!ra || ra.running === false) return false;
  if (ra.rels) { const r = ra.rels[id || 'run']; return !!(r && r.status === 'running'); }
  return ra.id === (id || null);
}

// Every hand-deployed repo of these envs, as a Release all hand stop: one with a release PR (deploy it once it
// merges) as much as one whose prod branch only moves by hand. Release all asks only for those whose branch isn't
// confirmed live (manualLeft). `have`: hand repos the release already lists.
function handRepos(cfg, envs, have) {
  const out = [];
  for (const r of cfg.repos || []) for (const env of envs) {
    if (!r.branches || !r.branches[env] || !r.deploy || r.deploy[env] !== 'manual') continue;
    if ((have || []).some(h => h.repo === r.repo && (h.env || 'prod') === env)) continue;
    out.push({ repo: r.repo, label: r.label || r.repo.split('/')[1], env, branch: r.branches[env], manual: true });
  }
  return out;
}

// Merge order for "Release all": config releaseOrder = [[wave 1 repos], [wave 2], …] by label or
// owner/name; each wave merges and deploys before the next. Unlisted repos go in a last wave.
function releaseWaves(cfg, rows) {
  const order = Array.isArray(cfg && cfg.releaseOrder) ? cfg.releaseOrder : [];
  const waveOf = (r) => order.findIndex(w => w.some(x => x === r.label || x.toLowerCase() === r.repo.toLowerCase()));
  const waves = order.map(() => []), rest = [];
  for (const r of rows) { const i = waveOf(r); (i < 0 ? rest : waves[i]).push(r); }
  return waves.concat([rest]).filter(w => w.length);
}

// Is version a >= min? (semver-ish numbers; no min = yes)
function versionAtLeast(a, min) {
  if (!min) return true;
  const x = String(a).split('.').map(Number), y = String(min).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return true;
}

// "label · env" for every cell whose last deploy run failed — what the footer badge warns about.
function failedDeploys(grid) {
  const out = [];
  for (const row of (grid && grid.rows) || []) {
    for (const c of row.cells || []) if (c && c.run && c.run.state === 'failure') out.push(row.label + ' · ' + c.env);
  }
  return out;
}

// Deploys (key → { state }) that just turned red: failing now, and seen green/running last time.
// No prior state, or a failed fetch, is not a transition — nothing to announce.
function newDeployFailures(prev, next) {
  return Object.keys(next || {}).filter(k => next[k].state === 'failure'
    && prev && prev[k] && !['failure', 'unknown'].includes(prev[k].state));
}

// After Release all: what's left to deploy by hand, each with where to do it. merged: [{ repo, label,
// env, target, deploy }] (a PR whose target has no CI deploy still has to go out by hand); manual:
// [{ repo, label, env, branch }] (repos deployed by hand; skipped once live is up to date);
// lives: fetchLives' { 'repo|env': { behind, compareUrl } }. url: the repo's deployUrl for that env,
// else the file that pins what's live (editing it is the deploy), else what isn't live yet, else the branch.
function manualLeft(cfg, merged, manual, lives) {
  const where = (repo, env, branch) => {
    const r = (cfg.repos || []).find(x => x.repo === repo) || {};
    const live = lives && lives[`${repo}|${env}`];
    const pin = r.live && r.live[env] && parseSource(r.live[env].from);
    return (r.deployUrl && r.deployUrl[env])
      || (pin ? `https://github.com/${pin.repo}/${pin.ref ? 'edit/' + pin.ref : 'blob/HEAD'}/${pin.path}` : null)
      || (live && live.compareUrl) || `https://github.com/${repo}/tree/${branch}`;
  };
  const out = (merged || []).filter(m => !m.deploy || m.deploy === 'manual')
    .map(m => ({ repo: m.repo, label: m.label, env: m.env, branch: m.target, why: 'merged, deploy by hand', url: where(m.repo, m.env, m.target) }));
  for (const m of manual || []) {
    const live = lives && lives[`${m.repo}|${m.env}`];
    if (live && !live.error && live.behind === 0) continue;
    if (out.some(x => x.repo === m.repo && x.env === m.env)) continue;
    out.push({ repo: m.repo, label: m.label, env: m.env, branch: m.branch, url: where(m.repo, m.env, m.branch),
      why: !live || live.error ? 'never confirmed deployed' : `${live.behind} commit${live.behind === 1 ? '' : 's'} ${live.confirmed ? `since @${live.confirmed.by}'s deploy` : 'not live'}` });
  }
  return out;
}

// GitHub refused a merge only because a required check hasn't finished (e.g. a commit landed just before):
// the check's name, else null
function checkRunning(err) { const m = String(err || '').match(/Required status check "([^"]+)" is (?:in progress|expected|pending)/i); return m ? m[1] : null; }

// GitHub refused a merge because the PR still needs an approving review (alpha and dev PRs: prod's are the signatures)
const needsApproval = (err) => /approving review/i.test(String(err || ''));
// How many people's latest decisive review approves the PR (its author's doesn't count: GitHub won't take it)
function approvals(reviews, author) {
  const last = new Map();
  for (const r of reviews || []) if (r.user && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) last.set(r.user.login.toLowerCase(), r.state);
  last.delete(String(author || '').toLowerCase());
  return [...last.values()].filter(s => s === 'APPROVED').length;
}

// Would a push changing `files` start this workflow? Reads on.push.paths / paths-ignore (GitHub's globs:
// ** any depth, * within a segment). Unknown shape or no file list → true (assume it deploys).
// ponytail: line-based YAML read, enough for the usual block or [inline] lists
function deployTriggered(yaml, files) {
  if (!files || !files.length) return true;
  const lines = String(yaml || '').split('\n');
  const on = lines.findIndex(l => /^(on|"on"|'on'):\s*$/.test(l));
  if (on < 0) return true;
  let push = -1;
  for (let i = on + 1; i < lines.length && !/^\S/.test(lines[i]); i++) if (/^\s+push:\s*$/.test(lines[i])) { push = i; break; }
  if (push < 0) return true;
  const ind = (l) => l.match(/^\s*/)[0].length, pi = ind(lines[push]);
  const unq = (x) => x.trim().replace(/^['"]|['"]$/g, '');
  let kind = null, globs = [];
  for (let i = push + 1; i < lines.length && (!lines[i].trim() || ind(lines[i]) > pi); i++) {
    const m = lines[i].match(/^\s+(paths|paths-ignore):\s*(.*)$/);
    if (m) { kind = m[1]; globs = m[2].startsWith('[') ? m[2].replace(/[[\]]/g, '').split(',').map(unq).filter(Boolean) : []; continue; }
    const item = kind && lines[i].match(/^\s+-\s+(.+)$/);
    if (item && !globs.done) globs.push(unq(item[1]));
    else if (kind && lines[i].trim()) globs.done = true;
  }
  if (!kind || !globs.length) return true;
  const re = (g) => new RegExp('^' + g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*\*\/?/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*') + '$');
  const pats = globs.filter(g => !g.startsWith('!')).map(re);
  const hit = (f) => pats.some(r => r.test(f));
  return kind === 'paths' ? files.some(hit) : files.some(f => !hit(f));
}

// A merge whose files the deploy workflow's paths filter skips: no run will ever come (nothing to deploy).
// ghJson injected; any read failing → false (keep waiting, as before)
async function deploySkipped(ghJson, repo, wf, sha) {
  const [c, f] = await Promise.all([ghJson(['api', `repos/${repo}/commits/${sha}`]), ghJson(['api', `repos/${repo}/contents/.github/workflows/${wf}?ref=${sha}`])]);
  const files = c.data && c.data.files, text = f.data && typeof f.data.content === 'string' ? Buffer.from(f.data.content, 'base64').toString('utf-8') : null;
  if (!Array.isArray(files) || files.length >= 300 || text == null) return false; // 300 = GitHub's cap: the list may be partial
  return !deployTriggered(text, files.map(x => x.filename));
}

// A merge's deploy, from its workflow runs (newest first): the newest run decides, so a re-run of a failed
// deploy counts. 'none' (no run yet) | 'waiting' (on an environment's reviewers) | 'running' | 'success' | 'failure'
function deployState(runs) {
  const r = runs && runs[0];
  if (!r) return 'none';
  if (r.status === 'waiting') return 'waiting';
  if (r.status !== 'completed') return 'running';
  return r.conclusion === 'success' ? 'success' : 'failure';
}

// A deploy run's state from its jobs: the deploy is done once its own jobs are, even while the ClickUp
// bookkeeping jobs that follow (clickup-released, clickup-sweep: minutes of ticket moves) still run.
// jobs: GitHub's run jobs → 'success' | 'failure' | 'running'
function deployJobsState(jobs) {
  const own = (jobs || []).filter(j => !/clickup/i.test(j.name || ''));
  if (!own.length || own.some(j => j.status !== 'completed')) return 'running';
  return own.some(j => !['success', 'skipped', 'neutral'].includes(j.conclusion)) ? 'failure' : 'success';
}

// Background polling cadence (ms) for releases-main. Everything slows while the Releases modal is closed —
// the footer badge still needs a failed deploy / a release waiting on me, just not as fast; a release in
// flight keeps the sign ping at its fastest, a deploy in flight keeps the deploy poll at its fastest.
function releasePeriods({ modalOpen = false, inFlight = false, deploying = false } = {}) {
  const S = 1000, M = 60 * S;
  return {
    // Closed board: only what nobody can see slows down. The footer badge (deploys) and "a release needs
    // you" (ping) keep their cadence; the full refresh runs again the moment the board opens if it's stale.
    refresh: modalOpen ? 5 * M : 15 * M,
    deploys: deploying ? 10 * S : 60 * S,
    ping: inFlight ? 15 * S : 30 * S,
    stray: modalOpen ? 90 * S : 5 * M,
  };
}

// ── Dev holds: "please don't merge into <branch> for now" (holds.json in the release-manifests repo) ──
// A hold never blocks a merge: the PR panel just asks first. h: { id, repo, branch, by, sha, title, at, until, note }.
const HOLD_MS = 3 * 3600 * 1000; // a forgotten hold lifts itself after this
// The deploy run (fetchDeploys shape) of the branch a hold is on: the env whose branch it is.
function holdDeploy(cfg, deploys, h) {
  const r = ((cfg && cfg.repos) || []).find(x => x.repo.toLowerCase() === String(h.repo).toLowerCase());
  const env = r && r.branches && Object.keys(r.branches).find(e => r.branches[e] === h.branch);
  return (env && deploys && deploys[`${r.repo}|${env}`]) || null;
}
// Still holding? Lifted by its time running out, or by a green deploy that carries the held commit: that commit's
// own run, or any run started after the hold (the branch only moves forward, so it carries the held tip too).
function holdActive(h, deploy, now = Date.now()) {
  if (!h || now >= Date.parse(h.until)) return false;
  return !((deploy && deploy.runs) || []).some(r => r.state === 'success' && (r.sha === h.sha || (r.started && Date.parse(r.started) > Date.parse(h.at))));
}
const activeHolds = (holds, cfg, deploys, now = Date.now()) => (holds || []).filter(h => holdActive(h, holdDeploy(cfg, deploys, h), now));

// A team-wide release pause (pause.json { by, at, until, note }): no prod release opens or merges until it ends.
const pauseActive = (p, now = Date.now()) => !!(p && p.until && now < Date.parse(p.until));
// default end: 18:00 local the next morning's day (set before 06:00, that is today)
function pauseDefaultUntil(now = Date.now()) {
  const d = new Date(now);
  if (d.getHours() >= 6) d.setDate(d.getDate() + 1);
  d.setHours(18, 0, 0, 0);
  return d.toISOString();
}

// Not stopped by a pause: a rollback (it restores prod) and a standalone repo's own PR (not part of a product release).
const pauseExempt = ({ head, standalone, releaseId }) => /^rollback\/[\d-]+$/.test(String(head || '')) || (!!standalone && !releaseId);
// A pause.json read → { pause } (null = none or expired), or { unknown } when it can't be read and was never read before
// (fail closed: a merge must not pass on a pause this Overlord never saw).
function pauseRead(r, last, loaded, now = Date.now()) {
  if (r && r.error) return loaded ? { pause: pauseActive(last, now) ? last : null } : { unknown: r.error };
  const p = (r && r.data) || null;
  return { pause: pauseActive(p, now) ? p : null };
}
// Pausing over a teammate's live pause would silently change their end time: refused (lift it first). Your own: replaced.
function pauseWriteCheck(cur, me, now = Date.now()) {
  return pauseActive(cur, now) && String(cur.by).toLowerCase() !== String(me || '').toLowerCase()
    ? `already paused by @${cur.by} until ${pauseWhen(cur.until, now)}: resume it first to change it` : null;
}
// Resume lifts the pause the user saw (seenAt = its at); one set again meanwhile stays. No seenAt (API): whatever is live.
function pauseLiftCheck(cur, seenAt, now = Date.now()) {
  return seenAt && pauseActive(cur, now) && cur.at !== seenAt ? `the pause changed: @${cur.by} paused until ${pauseWhen(cur.until, now)}` : null;
}

// A new candidate opens its release by itself: which pending prod releases it replaces (close), and whether it may open at all.
// It replaces an ordinary release opened before this candidate was tested. It waits behind a hotfix, a rollback, a release
// partly in prod, or one shipping a branch the candidate doesn't hold; a release opened since means the candidate was acted on.
// Signatures are the caller's to check (they live on GitHub). sources: repo → the branch prod is released from.
function supersedePlan(items, { gradedAt, sources }) {
  const prod = (items || []).filter(m => (m.env || 'prod') === 'prod'), no = { open: false, close: [] };
  if (prod.some(m => Date.parse(m.openedAt || '') > gradedAt && !['abandoned', 'cancelled'].includes(m.status))) return no;
  const close = prod.filter(m => m.status === 'pending');
  const replaceable = (m) => (m.kind || 'release') === 'release' && !m.repos.some(r => r.mergeSha) && m.repos.every(r => r.closed || r.source === sources[r.repo]);
  return close.every(replaceable) ? { open: true, close } : no;
}

// When a pause ends, as people read it: "Wed 18:00"; over 6 days away the date too ("Tue 8 Dec, 18:00")
const pauseWhen = (iso, now = Date.now()) => new Date(iso).toLocaleString('en-GB', Date.parse(iso) - now > 6 * 864e5
  ? { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' });

const api = { needsApproval, approvals, supersedePlan, pauseWhen, pauseActive, pauseDefaultUntil, pauseExempt, pauseRead, pauseWriteCheck, pauseLiftCheck, HOLD_MS, holdDeploy, holdActive, activeHolds, deployState, deployJobsState, releasePeriods, deploySkipped, deployTriggered, checkRunning, manualLeft, handRepos, runHas, newDeployFailures, parseSource, validateConfig, requestsFor, buildGrid, buildTimeline, releaseWaves, versionAtLeast, releaseTargets, releasePlan, firstParentChain, failedDeploys, runState, liveSha, age, commitTitle, DEFAULT_SOURCE, OLD_SOURCE, SAFE_REF_RE, REPO_RE };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.ReleasesCore = api;
})(this);
