// Main-process side of the Releases board. Owns its own state file so removing
// the feature is deleting the releases-* files plus two hook lines in main.js.
// Renderer contract: receives releasesOpen / releasesClose / releasesRefresh /
// releasesSetSource, sends { type: 'releases', state }.

const fs = require('fs');
const path = require('path');
const { releaseFixBrief } = require('./release-playbook');
const { snapshotRef, runRelease, recheckRelease, prHealth, rowStatus, isHotfix, isReleaseHead, prodDbschemas } = require('./release-run');
const createHistory = require('./release-history');
const createRc = require('./rc-main');
const { demoCandidate, ghIsRead } = require('./rc-core');
const rcFix = require('./rc-fix');
const releaseFix = require('./release-fix');
const rcBranch = require('./rc-branch');
// Demo mode (a sandboxed instance started with OVERLORD_RC_DEMO=1): the Releases board can be walked end to
// end, but it only ever READS GitHub. Every write this board would make is refused before it leaves.
const DEMO = !!process.env.OVERLORD_RC_DEMO;
const DEMO_REFUSED = 'demo mode: nothing is written to GitHub';
const { signoff, releaseSignoff, reviewMark, hasSigned, openerMark, OPENER_LINE_RE } = require('./signoff-core');
const { releaseIdOf } = require('./manifest-core');
const { createFlagRelease, summarize, sameSummary, prLine, outcome, any: anyFlags } = require('./flag-release');
const { runProgress, releaseEtaMs } = require('./deploy-eta');
const APPROVERS_TEAM = 'release-approvers'; // GitHub team in the config repo's org: who may release + sign prod
const { execFile } = require('child_process');
const os = require('os');
const { releaseTargets, releasePlan, releaseWaves, versionAtLeast, manualLeft, handRepos, runHas, releasePeriods, activeHolds, HOLD_MS, pauseActive, pauseDefaultUntil, pauseExempt, pauseRead, pauseWriteCheck, pauseLiftCheck, pauseWhen, supersedePlan, needsApproval, approvals } = require('./releases-core');
const { deployState, deployJobsState, deploySkipped, checkRunning, newDeployFailures, parseSource, validateConfig, requestsFor, buildGrid, commitTitle, firstParentChain, runState, liveSha, SAFE_REF_RE, DEFAULT_SOURCE, OLD_SOURCE } = require('./releases-core');

// Polling cadence (full refresh, deploy runs, sign ping, stray scan) lives in releasePeriods: slower while the modal is closed
const TICK_MS = 15 * 1000;              // the background loop wakes this often and runs whatever releasePeriods says is due
const PERSIST_MS = 2 * 1000;            // releases.json is written this long after the last change (one write per burst)
const RUN_TTL_MS = 24 * 3600 * 1000;   // release results older than this are dropped on load
const RESUME_DELAY_MS = 20 * 1000;      // after a restart mid Release all, it resumes this long after startup…
const RESUME_MS = 15 * 60 * 1000;       // …if its heartbeat is newer than this (an Overlord closed for longer waits for Resume)
const RECHECK_MS = 60 * 1000;           // re-read release PRs' checks this often…
const RECHECK_FOR_MS = 30 * 60 * 1000;  // …for this long after a run, until they settle
const SIGN_POLL_MS = 30 * 1000;         // while a prod release waits for its 2nd signature, look this often…
const SIGN_WATCH_MS = 24 * 3600 * 1000; // …for up to a day
const ROLLBACK_HEAD = /^rollback\/[\d-]+$/; // a Rollback's PR head (release-history.js)
const TO_SIGN_POLL_MS = 60 * 1000;      // an approver with a release waiting on them re-checks this often
const PENDING_SHOWN = 10;
const HISTORY_SHOWN = 10;
const RUNS_SHOWN = 15; // deploy runs per env for the Timeline — same call as the latest-run check
const HISTORY_SCAN = 40; // enough raw history to walk HISTORY_SHOWN first-parent steps

module.exports = function createReleases({ send, ghJson: ghJsonRaw, ghGraphql: ghGraphqlRaw, stateDir, findLocal, startAgent, whoami, notify, fixRun, fixPr, clickupFindTask, away = () => false }) {
  // back-office's flag-release workflow, started and read with `gh` (flag-release.js): no keys here
  const ghText = (args) => new Promise(resolve => execFile('gh', args, { timeout: 60e3, windowsHide: true, shell: process.platform === 'win32', maxBuffer: 16 * 1024 * 1024 },
    (err, stdout, stderr) => resolve(err ? { error: String(stderr || err.message).trim().split(/\r?\n/).pop() } : { stdout })));
  const flagRelease = createFlagRelease({ gh: (args) => (DEMO ? Promise.resolve({ error: DEMO_REFUSED }) : ghText(args)) });
  // GitHub's limit is shared by every tool and teammate on the account: when it answers "rate limit",
  // background polling here pauses until it lifts (what you click still goes through), so we don't
  // keep the lockout going. pausedUntil is also shown in the modal.
  const RATE_PAUSE_MS = 10 * 60 * 1000;
  let pausedUntil = 0;
  // away(): nobody at the PC (main's system idle time) — the background loops rest too; a running Release all doesn't use this.
  const limited = () => Date.now() < pausedUntil || away();
  const noteLimit = (r) => {
    const e = r && (r.error || (r.data && !Array.isArray(r.data) && r.data.message) || (r.errors && JSON.stringify(r.errors)));
    if (e && /rate limit|secondary rate/i.test(String(e))) { pausedUntil = Date.now() + RATE_PAUSE_MS; try { push({ rateLimitedUntil: pausedUntil }); } catch {} }
    return r;
  };
  const ghJson = async (args, timeout, opts) => (DEMO && !ghIsRead(args) ? { error: DEMO_REFUSED } : noteLimit(await ghJsonRaw(args, timeout, opts)));
  const ghGraphql = async (q) => (DEMO && /\bmutation\b/.test(String(q)) ? { error: DEMO_REFUSED } : noteLimit(await ghGraphqlRaw(q)));
  const rc = createRc({ ghJson, stateDir });
  const file = path.join(stateDir, 'releases.json');
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(file, 'utf-8')) || {}; } catch {}
  let state = { ...(saved.cache || {}), source: !saved.source || saved.source === OLD_SOURCE ? DEFAULT_SOURCE : saved.source, loading: false, signing: false }; // a sign never outlives the run that started it
  if (state.releaseRun && (state.releaseRun.running || Date.now() - state.releaseRun.startedAt > RUN_TTL_MS)) state.releaseRun = null;
  // Overlord quit mid Release all: say so, offer Resume (it picks up with what's still open)
  // …and when it was running right up to the quit (a restart, an update), it resumes by itself once the app has settled.
  // A run stopped on purpose (⏹ Stop, a failure) isn't 'running', so it stays stopped.
  const resumeAfterRestart = !!(state.releaseAll && state.releaseAll.running);
  if (state.releaseAll && state.releaseAll.running) state.releaseAll = { ...state.releaseAll, running: false, status: 'interrupted', detail: 'Overlord closed mid-release', manualWave: null };
  state.teamRun = null;
  delete state.branches; delete state.deployEta; // an older Overlord saved these; fetched fresh instead
  let inFlight = false, modalOpen = false;
  if (resumeAfterRestart) setTimeout(async () => {
    for (let i = 0; i < 12 && !state.config; i++) await new Promise(r => setTimeout(r, 10e3)); // the config loads after startup
    if (!state.releaseAll || state.releaseAll.status !== 'interrupted') return; // resumed or started by hand meanwhile
    // only a run that was alive moments ago: its shared heartbeat is recent and it's still marked running
    const lock = await history.running().catch(() => null);
    if (!lock || !lock.running || Date.now() - Date.parse(lock.beat) > RESUME_MS) return;
    await history.load().catch(() => {});
    send({ type: 'toast', text: 'Overlord restarted mid-release: Release all picks up where it stopped' });
    releaseAll(state.releaseAll.id || null).catch(e => send({ type: 'toast', text: 'Release all failed: ' + (e.message || 'error') }));
  }, RESUME_DELAY_MS);

  // A refresh, a deploy poll and a sign check each call persist(): one write per burst, and none when
  // nothing changed (the deploy poll usually sees the same runs). flush() is for main's before-quit.
  let persistTimer = null, lastWritten = null;
  function persist() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(flush, PERSIST_MS);
  }
  function flush() {
    clearTimeout(persistTimer); persistTimer = null;
    const { loading, signing, branches, branchesMore, deployEta, ...cache } = state; // signing: saved once, it locked Sign after a restart. // fetched fresh each session, not worth saving
    const text = JSON.stringify({ source: state.source, cache }, null, 2);
    if (text === lastWritten) return;
    try { fs.writeFileSync(file, text); lastWritten = text; } catch {}
  }
  function push(patch) {
    state = { ...state, ...patch };
    send({ type: 'releases', state });
  }

  async function loadConfig(source) {
    const src = parseSource(source);
    if (!src) return { error: `Not a valid source: "${source}". Use owner/repo:path/releases.json[@branch] or an absolute path to a .json file.` };
    let text;
    if (src.kind === 'file') {
      try { text = fs.readFileSync(src.path, 'utf-8'); } catch (e) { return { error: `Can't read ${src.path}: ${e.code || e.message}` }; }
    } else {
      // GitHub and any local checkout of that repo, side by side. A local copy with YOUR edits
      // (uncommitted, or committed but not on the source branch yet) wins, so a refresh shows
      // what you just changed; a checkout that's merely behind never overrides GitHub.
      const [res, local] = await Promise.all([
        ghJson(['api', `repos/${src.repo}/contents/${src.path}${src.ref ? `?ref=${src.ref}` : ''}`]),
        findLocal ? findLocal(src.repo, src.path, src.ref) : null,
      ]);
      const readLocal = () => {
        try { return { config: JSON.parse(fs.readFileSync(local.path, 'utf-8')), localOnly: local.path }; }
        catch (e) { return { error: `Config at ${local.path} is not valid JSON: ${e.message}` }; }
      };
      if (local && local.edited) return readLocal();
      if (res.error) return local ? readLocal() : { error: res.error, errorCode: res.errorCode || null };
      if (!res.data || typeof res.data.content !== 'string') {
        // Not on GitHub yet: read it from a local clone so the board works before it's pushed.
        if (local) return readLocal();
        return { error: `No config at ${source}${res.data && res.data.message ? ` (${res.data.message})` : ''} — no access, or the file isn't there yet.` };
      }
      text = Buffer.from(res.data.content, 'base64').toString('utf-8');
    }
    try { return { config: JSON.parse(text) }; } catch (e) { return { error: `Config is not valid JSON: ${e.message}` }; }
  }

  // Every branch tip and every promote count in one GraphQL call. A missing
  // branch comes back as a null ref, not an error, so one bad row can't sink the rest.
  // lists=true is the slower second pass, same single call: the waiting commits behind each
  // count (seen on click) and each env branch's last HISTORY_SHOWN commits (the Timeline tab).
  async function fetchResults(cfg, lists = false) {
    const { commits, compares } = requestsFor(cfg);
    const repos = [...new Set([...commits, ...compares].map(x => x.repo))];
    if (!repos.length) return { results: { commits: {}, compares: {}, history: {} } };
    const q = JSON.stringify;
    const parts = repos.map((repo, i) => {
      const [owner, name] = repo.split('/');
      const tips = commits.filter(c => c.repo === repo).map((c, j) => lists
        ? `h${j}: ref(qualifiedName: ${q('refs/heads/' + c.branch)}) { target { ... on Commit { history(first: ${HISTORY_SCAN}) { nodes { oid messageHeadline messageBody committedDate url parents(first: 1) { nodes { oid } } } } } } }`
        : `t${j}: ref(qualifiedName: ${q('refs/heads/' + c.branch)}) { target { ... on Commit { oid messageHeadline messageBody committedDate url author { name user { login } } } } }`);
      const cmps = compares.filter(c => c.repo === repo).map((c, j) =>
        `c${j}: ref(qualifiedName: ${q('refs/heads/' + c.base)}) { compare(headRef: ${q(c.head)}) { aheadBy${lists ? ` commits(last: ${PENDING_SHOWN}) { nodes { oid messageHeadline messageBody url } }` : ''} } }`
        // ponytail: the reverse side, first 100 commits — enough to say "the target has hotfixes"
        + ` b${j}: ref(qualifiedName: ${q('refs/heads/' + c.head)}) { compare(headRef: ${q(c.base)}) { commits(first: 100) { nodes { messageHeadline parents { totalCount } } } } }`);
      return `r${i}: repository(owner: ${q(owner)}, name: ${q(name)}) { ${[...tips, ...cmps].join(' ')} }`;
    });
    const res = await ghGraphql(`query { ${parts.join(' ')} }`);
    const out = { commits: {}, compares: {}, history: {} };
    if (res.error) return { error: res.error, errorCode: res.errorCode || null };
    repos.forEach((repo, i) => {
      const node = res.data[`r${i}`];
      if (lists) commits.filter(c => c.repo === repo).forEach((c, j) => {
        const h = node && node[`h${j}`] && node[`h${j}`].target && node[`h${j}`].target.history;
        out.history[`${repo}|${c.env}`] = h ? firstParentChain(h.nodes, HISTORY_SHOWN).map(n => ({ sha: n.oid, title: commitTitle(n.messageHeadline, n.messageBody), date: n.committedDate, url: n.url })) : [];
      });
      if (!lists) commits.filter(c => c.repo === repo).forEach((c, j) => {
        const key = `${repo}|${c.env}`;
        if (!node) { out.commits[key] = { error: 'Repo not found, or no access' }; return; }
        const t = node[`t${j}`] && node[`t${j}`].target;
        out.commits[key] = !t ? { missing: true } : {
          sha: t.oid, title: commitTitle(t.messageHeadline, t.messageBody), date: t.committedDate, url: t.url,
          author: (t.author && t.author.user && t.author.user.login) || (t.author && t.author.name) || '',
        };
      });
      compares.filter(c => c.repo === repo).forEach((c, j) => {
        const key = `${repo}|${c.from}>${c.to}`;
        const cmp = node && node[`c${j}`] && node[`c${j}`].compare;
        const url = `https://github.com/${repo}/compare/${encodeURIComponent(c.base)}...${encodeURIComponent(c.head)}`;
        out.compares[key] = !cmp ? { to: c.to, error: 'Could not compare these branches', url } : {
          to: c.to, ahead: cmp.aheadBy, url,
          // the target carries commits the source lacks (a hotfix never merged back): the release will need a back-merge
          behind: ((node[`b${j}`] && node[`b${j}`].compare && node[`b${j}`].compare.commits.nodes) || []).filter(n => isHotfix(n.parents.totalCount, n.messageHeadline)).length, backUrl: `https://github.com/${repo}/compare/${encodeURIComponent(c.head)}...${encodeURIComponent(c.base)}`,
          commits: lists ? cmp.commits.nodes.slice().reverse().map(n => ({ sha: n.oid, title: commitTitle(n.messageHeadline, n.messageBody), url: n.url })) : null,
        };
      });
    });
    return { results: out };
  }

  // Last run of each env's deploy workflow on its branch: a CI tag whose pipeline
  // has been red for a year shouldn't read the same as a green one. Query args go
  // through -f, not the URL, because ghJson runs through a shell on Windows ("&").
  // a deploy in flight is re-read every 10 s; its run list changes on each step, so a changed answer is reused 30 s
  const POLL_PAID_GAP_MS = 30e3;
  async function fetchDeploys(cfg, prev) {
    const out = {};
    await Promise.all(requestsFor(cfg).deploys.map(async (d) => {
      const key = `${d.repo}|${d.env}`;
      const res = await ghJson(['api', '-X', 'GET', `repos/${d.repo}/actions/workflows/${d.file}/runs`, '-f', `branch=${d.branch}`, '-f', `per_page=${RUNS_SHOWN}`], undefined, { paidGapMs: POLL_PAID_GAP_MS });
      const all = (res.data && res.data.workflow_runs) || [], run = all[0];
      // finished runs for the Timeline: when each deploy went out, who ran it, did it work
      const runs = all.filter(x => x.status === 'completed' && x.conclusion !== 'cancelled' && x.conclusion !== 'skipped').map(x => ({
        sha: x.head_sha, date: x.updated_at, started: x.run_started_at || x.created_at, state: x.conclusion, url: x.html_url, actor: (x.actor && x.actor.login) || '',
        title: commitTitle(String((x.head_commit && x.head_commit.message) || x.display_title || '').split('\n')[0], String((x.head_commit && x.head_commit.message) || '').split('\n').slice(2).join('\n')),
      }));
      if (res.error) { out[key] = { state: 'unknown', error: res.error }; return; }
      if (!run) { out[key] = { state: 'never', url: `https://github.com/${d.repo}/actions/workflows/${d.file}` }; return; }
      // repo/branch/name/runNumber/sha/event: what a Fix agent needs (actions-core fixRunPlan)
      const base = { url: run.html_url, date: run.updated_at || run.created_at, runs, repo: d.repo, branch: d.branch, name: run.name || d.file,
        runNumber: run.run_number || 0, sha: run.head_sha || '', event: run.event || '', actor: (run.actor && run.actor.login) || '' };
      if (run.status !== 'completed') { out[key] = { ...base, state: 'running' }; return; }
      // Red run: one more call to learn WHICH job failed — the deploy, or a follow-up after it
      // plus whether it has EVER gone green here: one that never has isn't what deploys this env
      let failed = [], everSucceeded;
      // same red run as last poll: its jobs won't change, skip the two extra calls
      const seen = prev && prev[key];
      if (run.conclusion === 'failure' && seen && seen.url === run.html_url && seen.state !== 'running' && seen.state !== 'unknown') {
        failed = seen.failed || [];
        everSucceeded = seen.state === 'dead' ? false : undefined;
      } else if (run.conclusion === 'failure') {
        const [jobs, wins] = await Promise.all([
          ghJson(['api', `repos/${d.repo}/actions/runs/${run.id}/jobs`]),
          ghJson(['api', '-X', 'GET', `repos/${d.repo}/actions/workflows/${d.file}/runs`, '-f', `branch=${d.branch}`, '-f', 'status=success', '-f', 'per_page=1']),
        ]);
        failed = ((jobs.data && jobs.data.jobs) || []).filter(j => j.conclusion === 'failure').map(j => ({
          job: j.name, step: ((j.steps || []).find(st => st.conclusion === 'failure') || {}).name || '',
        }));
        if (wins.data && typeof wins.data.total_count === 'number') everSucceeded = wins.data.total_count > 0;
      }
      out[key] = { ...base, state: runState(run.conclusion || 'unknown', failed, everSucceeded), failed };
    }));
    return out;
  }

  // What a manually deployed env really runs: the sha pinned in some file (terraform tfvars…),
  // then one compare against the branch for that commit and how many newer ones aren't live.
  async function fetchLives(cfg) {
    const out = {}, files = new Map(); // each pinning file fetched once, however many envs read it
    const read = (from) => {
      if (!files.has(from)) files.set(from, (async () => {
        const src = parseSource(from);
        const res = await ghJson(['api', `repos/${src.repo}/contents/${src.path}${src.ref ? `?ref=${src.ref}` : ''}`]);
        return res.data && typeof res.data.content === 'string' ? Buffer.from(res.data.content, 'base64').toString('utf-8') : null;
      })());
      return files.get(from);
    };
    await Promise.all(requestsFor(cfg).lives.map(async (l) => {
      const key = `${l.repo}|${l.env}`;
      const text = await read(l.from);
      const sha = liveSha(text, l.match);
      if (!sha || !SAFE_REF_RE.test(sha)) { out[key] = { error: text == null ? `Can't read ${l.from}` : `No commit found in ${l.from}` }; return; }
      out[key] = await liveAt(l.repo, l.branch, sha, { from: l.from });
    }));
    // hand-deployed envs with no pin: the last deploy someone confirmed in Release all (confirmed.json)
    const confirmed = await history.confirmed().catch(() => ({}));
    await Promise.all((cfg.repos || []).flatMap(r => Object.entries(r.deploy || {}).filter(([env, how]) => how === 'manual' && r.branches && r.branches[env] && !(r.live && r.live[env]))
      .map(async ([env]) => {
        const c = confirmed[`${r.repo}|${env}`];
        if (c && SAFE_REF_RE.test(c.sha)) out[`${r.repo}|${env}`] = await liveAt(r.repo, r.branches[env], c.sha, { confirmed: { by: c.by, at: c.at } });
      })));
    return out;
  }
  // sha is what's live; how far the branch is ahead of it
  async function liveAt(repo, branch, sha, extra) {
    const cmp = await ghJson(['api', `repos/${repo}/compare/${sha}...${branch}`]);
    const b = cmp.data && cmp.data.base_commit;
    if (!b) return { sha, error: `Commit ${sha} not found in ${repo}` };
    return {
      sha: b.sha, title: commitTitle(b.commit.message.split('\n')[0], b.commit.message.split('\n').slice(2).join('\n')),
      date: b.commit.committer && b.commit.committer.date, url: b.html_url, ...extra,
      // only merge commits since (e.g. the release PR's own merge): same code as live, nothing to deploy
      behind: Array.isArray(cmp.data.files) && !cmp.data.files.length ? 0 : cmp.data.ahead_by, compareUrl: cmp.data.html_url,
    };
  }

  async function refresh() {
    if (inFlight) return;
    inFlight = true; lastRefreshAt = Date.now();
    push({ loading: true });
    try {
      // The config almost never changes, so query with last time's copy while the
      // fresh one loads; only a changed config pays for a second round trip.
      const cached = state.config || null;
      const early = cached && fetchResults(cached);
      const loaded = await loadConfig(state.source);
      if (loaded.error) return push({ error: loaded.error, errorCode: loaded.errorCode || null, problems: null, grid: null, config: null });
      const problems = validateConfig(loaded.config);
      if (problems.length) return push({ error: null, errorCode: null, problems, grid: null, config: null });
      const cfg = loaded.config;
      const same = cached && JSON.stringify(cached) === JSON.stringify(cfg);
      const fetched = await (same ? early : fetchResults(cfg));
      if (fetched.error) return push({ error: fetched.error, errorCode: fetched.errorCode, problems: null });
      // keep the previous pass's commit lists on screen until the new ones land
      const prev = (state.results && state.results.compares) || {};
      if (state.results && state.results.deploys) fetched.results.deploys = state.results.deploys;
      if (state.results && state.results.lives) fetched.results.lives = state.results.lives;
      if (state.results && state.results.history) fetched.results.history = state.results.history;
      for (const [k, v] of Object.entries(fetched.results.compares)) if (prev[k] && prev[k].ahead === v.ahead) v.commits = prev[k].commits;
      push({ appVersion: APP_VERSION, error: null, errorCode: null, problems: null, localOnly: loaded.localOnly || null, config: cfg, results: fetched.results,
        grid: buildGrid(cfg, fetched.results), updatedAt: Date.now() });
      const [listed, deploys, lives] = await Promise.all([fetchResults(cfg, true), fetchDeploys(cfg, state.results && state.results.deploys), fetchLives(cfg)]);
      if (state.config !== cfg) return;
      const results = { commits: state.results.commits, compares: listed.error ? state.results.compares : listed.results.compares,
        history: listed.error ? state.results.history : listed.results.history, deploys, lives };
      const prevDeploys = state.results.deploys;
      push({ results, grid: buildGrid(cfg, results) });
      deploysChanged(prevDeploys, deploys);
      checkToSign().catch(() => {});
      loadHolds().catch(() => {});
      reconcileHistory().catch(() => {});
      scanStray().catch(() => {});
      refreshRc().catch(() => {});
    } finally {
      inFlight = false;
      push({ loading: false });
      persist();
    }
  }

  // ── the nightly release candidate (rc-main.js): graded from what the nightly and its fixer published ──
  const RC_EVERY_MS = 30 * 60 * 1000; // a night's evidence settles once; this is how soon a finished verify run shows
  let rcBusy = false, rcAt = 0;
  // flag keys prod hasn't released: the ones this release would add (back-office's preview), plus the ones it
  // reports as still staged on prod when it says so. Read once per night; a failed read is shown, not hidden.
  async function rcFlags(nightlyId) {
    const had = state.rc && state.rc.flags;
    if (had && had.nightlyId === nightlyId && !had.error) return had;
    try {
      const p = await flagRelease.preview();
      return { nightlyId, keys: [...new Set([...(p.new || []), ...(p.unreleased || [])])] };
    } catch (e) { return { nightlyId, keys: [], error: e.message }; }
  }
  async function refreshRc(force = false) {
    if (!state.config || rcBusy || (!force && (limited() || Date.now() - rcAt < RC_EVERY_MS))) return;
    rcBusy = true; rcAt = Date.now();
    if (force) push({ rc: { ...(state.rc || {}), loading: true } });
    try {
      const cfg = state.config, before = state.rc || {};
      let next = await rc.compute({ cfg, unreleased: (before.flags && before.flags.keys) || [], rcBranch: state.rcBranch || null });
      if (next.off || next.error || next.running) return push({ rc: { ...next, flags: before.flags || null } });
      if (DEMO) { // the same night dressed as a clean one; no flag preview (it starts a workflow), no AI call
        push({ rc: { ...demoCandidate(next), flags: null, plan: (before.demo && before.plan) || null } });
        if (notify && before.nightlyId !== next.nightlyId) notify('🟢 Release candidate ready (demo)', 'Release.', next.evidence.reportUrl);
        return;
      }
      const flags = await rcFlags(next.nightlyId);
      if (JSON.stringify(flags.keys) !== JSON.stringify(next.unreleased)) next = await rc.compute({ cfg, unreleased: flags.keys, rcBranch: state.rcBranch || null });
      // a run newer than the rc branch's own: the branch is done, its fixes go back to dev
      if (rcBranch.supersededBy(state.rcBranch, next)) retireRc();
      // the explanation is asked once per graded night, and again only when the grade's inputs changed
      const same = before.nightlyId === next.nightlyId && before.evidence && before.evidence.runId === next.evidence.runId && before.headline === next.headline;
      push({ rc: { ...next, flags, ai: same ? before.ai || null : null } });
      autoOpenRc(next).catch(() => {});
      if (notify && !next.released && (before.nightlyId !== next.nightlyId || before.level !== next.level)) { // a candidate already live needs no popup
        notify({ ship: '🟢 Release candidate ready', look: '🟡 Release candidate: look first', hold: '🔴 Release candidate: hold' }[next.level], next.headline, null, () => send({ type: 'releases', state, open: true, tab: 'release' }));
      }
      if (!same || !state.rc.ai || state.rc.ai.error) {
        const ai = await rc.explain(next, cfg);
        if (state.rc && state.rc.nightlyId === next.nightlyId) push({ rc: { ...state.rc, ai } });
      }
    } finally {
      rcBusy = false; if (state.rc && state.rc.loading) push({ rc: { ...state.rc, loading: false } }); persist();
      if (!rcFixTimer) pollRcFix().catch(() => {}); // after a restart too: the rc branch and fixes are watched from here
    }
  }
  // Release the candidate: prod, every repo, each pinned at the commit the nightly tested
  // Demo: what Release it would open, read from GitHub, opened nowhere
  async function releaseRcDemo() {
    const c = state.rc, rows = releasePlan(state.config, ['prod']).prs.filter(p => c.shas[p.repo]);
    const plan = await Promise.all(rows.map(async (p) => {
      const sha = c.shas[p.repo].sha;
      const cmp = await ghJson(['api', `repos/${p.repo}/compare/${p.target}...${sha}`]);
      return { label: p.label, target: p.target, sha, ahead: cmp.data ? cmp.data.ahead_by : null, error: cmp.error || null,
        url: `https://github.com/${p.repo}/compare/${p.target}...${sha}` };
    }));
    push({ rc: { ...state.rc, plan } }); persist();
  }
  // A releasable candidate opens its release by itself, once per graded run, on an approver's Overlord: the
  // approvers only sign (and the second signature releases). An older release still waiting for signatures is closed and
  // replaced; one signed 2/2 ships first. A Hold, or one already live, opens nothing.
  let rcPauseRetry = null, rcOpening = false;
  async function autoOpenRc(c) {
    if (rcOpening) return;
    rcOpening = true;
    try { await autoOpenNow(c); } finally { rcOpening = false; }
  }
  async function autoOpenNow(c) {
    if (DEMO || !c || !c.level || c.level === 'hold' || c.released || !c.shas || !c.evidence) return;
    if (!state.approvers || !state.approvers.isApprover) return;
    const key = `${c.nightlyId}:${c.evidence.runId}`;
    if (state.rcAutoOpened === key) return;
    // releases paused: this candidate is skipped for good (not opened later, after the pause ends)
    const lp = await livePause();
    // can't tell yet: look again in 2 min, at whatever the candidate is then (one retry pending at a time)
    if (lp.unknown) { clearTimeout(rcPauseRetry); rcPauseRetry = setTimeout(() => autoOpenRc(state.rc).catch(() => {}), 120e3); if (rcPauseRetry.unref) rcPauseRetry.unref(); return; }
    if (lp.pause) { push({ rcAutoOpened: key }); persist(); return; }
    if (state.releaseRun && state.releaseRun.running) return;
    const plan = () => supersedePlan((state.history && state.history.items) || [], { gradedAt: Date.parse(c.night || '') || 0,
      sources: Object.fromEntries(releasePlan(state.config, ['prod']).prs.map(p => [p.repo, p.source])) });
    let p = plan();
    if (!p.open) return;
    if (p.close.length) {
      if (!versionOk()) return; // it couldn't open the replacement
      await reconcileHistory(); // a merge or a teammate's replacement since the last look
      p = plan();
      if (!p.open) return;
      for (const m of p.close) { // signatures as GitHub has them now; unreadable or 2/2: leave it, look again next time
        const r = m.repos.find(x => !x.closed), s = r && await releaseSignoffOf(r.repo, r.pr.number);
        if (r && (s.error || s.ok)) return;
      }
      // the alpha release opened with it goes too, so the new one gets its own. Any PR left open: stop, try again next time
      for (const m of p.close.flatMap(x => [...companions(x.id), x])) if (!(await cancelRelease(m.id, 'superseded'))) return;
    }
    push({ rcAutoOpened: key }); persist();
    send({ type: 'toast', text: p.close.length ? `New release candidate: replacing unsigned release ${p.close.map(m => m.id).join(', ')}` : 'Release candidate ready: opening its release for signatures' });
    await releaseRc();
  }
  function releaseRc() {
    if (DEMO && state.rc && state.rc.shas) return withBusy('release', 'Reading…', releaseRcDemo);
    const c = state.rc;
    if (!c || !c.shas || !Object.keys(c.shas).length) { send({ type: 'toast', text: 'No release candidate to release yet' }); return Promise.resolve(); }
    // every env the tested branch promotes into gets the tested commit: prod, and alpha for the repos that have it
    const envs = releaseTargets(state.config).filter(e => e === 'alpha' || e === 'prod');
    return release(envs, null, null, false, null, false, Object.fromEntries(Object.entries(c.shas).map(([repo, v]) => [repo, v.sha])));
  }

  // ── Fix blockers (rc-fix.js) on the rc branch (rc-branch.js) ──
  // Hold → Fix blockers cuts rc/<run> at the tested commits in every repo the regression can point at; one agent opens
  // a fix PR per module into it; a teammate approves (asked automatically); once every fix is in, the card merges them
  // and re-runs (failed modules only when the fixes touched tests alone); that grade is the next candidate and Release
  // ships the branch. When the release lands on prod, or a newer run supersedes the branch, it merges back into dev
  // through a PR and is deleted. Releasing from dev meanwhile is untouched: the branch only ever adds the fixes.
  const RC_FIX_POLL_MS = 2 * 60 * 1000;
  const rcRepo = () => (state.config && state.config.rc && state.config.rc.repo) || 'LLSLtd/frontlineio-frontend';
  const rcBase = () => { const p = releasePlan(state.config, ['prod']).prs.find(x => x.repo.toLowerCase() === rcRepo().toLowerCase()); return (p && p.source) || 'dev'; };
  const IN_FLIGHT = ['queued', 'working', 'running', 'review', 'green', 'red', 'pr', 'elsewhere'];
  let rcFixTimer = null;
  const okRef = (r) => !r.error && r.data && r.data.ref;
  const ghMsg = (r) => r.error || (r.data && r.data.message) || 'no reply';
  // the rc branch for this candidate: the live one when the candidate is its run (or a run of the branch), else a new one
  async function ensureRcBranch(c) {
    const rb = state.rcBranch;
    if (rb && (rb.runId === c.evidence.runId || c.ref === rb.name)) return rb;
    if (rb) retireRc();
    const name = rcBranch.rcName(c.evidence.runId), repos = rcBranch.rcRepos(c.shas);
    for (const [repo, v] of Object.entries(repos)) {
      const r = await ghJson(['api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/heads/${name}`, '-f', `sha=${v.tested}`]);
      if (!okRef(r) && !/already exists/i.test(ghMsg(r))) return { error: `could not cut ${name} in ${repo}: ${ghMsg(r)}` };
    }
    const next = { runId: c.evidence.runId, name, repos, createdAt: Date.now() };
    push({ rcBranch: next }); persist();
    return next;
  }
  // stop using the rc branch: retireStep() merges it back into dev (when it holds fixes) and deletes it
  function retireRc() {
    const rb = state.rcBranch;
    if (!rb) return;
    const repos = Object.fromEntries(Object.entries(rb.repos).map(([r, v]) => [r, { tested: v.tested }]));
    push({ rcBranch: null, rcRetire: [...(state.rcRetire || []), { name: rb.name, repos }] }); persist();
  }
  async function retireStep() {
    const list = state.rcRetire || [];
    if (!list.length) return false;
    const dev = rcBase();
    for (const e of list) for (const [repo, v] of Object.entries(e.repos)) {
      if (v.done) continue;
      const cmp = await ghJson(['api', `repos/${repo}/compare/${v.tested}...${encodeURIComponent(e.name)}`]);
      if (!cmp.data) { if (/404|Not Found/i.test(ghMsg(cmp))) v.done = true; continue; } // already gone
      const act = rcBranch.retireAction({ ahead: cmp.data.ahead_by, pr: v.pr ? await prState(v.pr) : null });
      if (act === 'delete') { await ghJson(['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${e.name}`]); v.done = true; }
      if (act === 'open') {
        const body = `The release-candidate fixes from \`${e.name}\`, back into \`${dev}\`. Each was tested on its own PR and in the candidate's re-run.\n\n` + '```bdd\nscopes: []\n```\n';
        const p = await ghJson(['api', '-X', 'POST', `repos/${repo}/pulls`, '-f', `title=chore(release): merge ${e.name} back into ${dev}`, '-f', `head=${e.name}`, '-f', `base=${dev}`, '-f', `body=${body}`]);
        if (p.data && p.data.html_url) { v.pr = p.data.html_url; await requestReview(repo, p.data.number); }
      }
    }
    const left = list.filter(e => Object.values(e.repos).some(v => !v.done));
    push({ rcRetire: left }); persist();
    return left.length > 0;
  }
  // the other approvers review fix and merge-back PRs (dev and the rc branch need one approval)
  async function requestReview(repo, number) {
    const me = String((state.approvers && state.approvers.me) || '').toLowerCase();
    const who = memberLogins().filter(l => l.toLowerCase() !== me);
    if (who.length) await ghJson(['api', '-X', 'POST', `repos/${repo}/pulls/${number}/requested_reviewers`, ...who.flatMap(l => ['-f', `reviewers[]=${l}`])]);
  }
  async function fixBlockers() {
    const c = state.rc;
    if (!c || !c.blockers || !c.blockers.length) return send({ type: 'toast', text: 'Nothing blocking to fix' });
    if (!state.approvers || !state.approvers.isApprover) return send({ type: 'toast', text: 'Approvers only' });
    if (!startAgent) return send({ type: 'toast', text: 'Agents are not available here' });
    const rb = await ensureRcBranch(c);
    if (rb.error) return send({ type: 'toast', text: rb.error });
    const runId = c.evidence.runId, cwd = await configCheckout(), repo = rcRepo();
    const fix = state.rcFix && state.rcFix.runId === runId ? state.rcFix : { runId, items: {}, next: 0 };
    const view = (state.rcFixView && state.rcFixView.runId === runId && state.rcFixView.states) || {};
    const testedSha = (rb.repos[repo] && rb.repos[repo].tested) || (c.shas && c.shas[repo] && c.shas[repo].sha) || '';
    const others = Object.keys(rb.repos).filter(r => r !== repo);
    const skill = path.join(cwd, '.claude', 'skills', 'bdd-fix', 'SKILL.md').replace(/\\/g, '/');
    let added = 0;
    // every blocking module gets a brief; one whose earlier fix is done (merged, declined, closed) gets a new one
    for (const blocker of c.blockers) {
      if (fix.items[blocker.key] && IN_FLIGHT.includes((view[blocker.key] || { kind: 'queued' }).kind)) continue;
      const i = fix.next = Math.max(fix.next || 0, Object.keys(fix.items).length) + 1;
      const base = path.join(runsDir(), `rc-fix-${runId}-${i}`);
      const resultPath = (base + '.json').replace(/\\/g, '/');
      fs.writeFileSync(base + '.md', rcFix.briefFor({ blocker, i, nightlyId: runId, repo, base: rb.name, dev: rcBase(), others, testedSha, reportUrl: c.evidence.reportUrl, runUrl: c.evidence.runUrl, resultPath, skill }));
      fix.items[blocker.key] = { i, resultPath, brief: (base + '.md').replace(/\\/g, '/'), title: blocker.tag, causeKeys: blocker.causes.map(x => x.key), startedAt: null };
      added++;
    }
    fix.cwd = cwd;
    if (added) fix.rerunAt = null;
    push({ rcFix: fix }); persist();
    send({ type: 'toast', text: added ? `Fixing ${added} module${added === 1 ? '' : 's'} on ${rb.name}` : 'Every blocker already has an agent' });
    pollRcFix().catch(() => {});
  }
  // one agent takes every waiting module, one after another (each brief keeps its own branch, PR and result file)
  function startQueued() {
    const fix = state.rcFix;
    if (!fix || !fix.cwd || !startAgent) return false;
    const waiting = Object.values(fix.items).filter(it => !it.startedAt).sort((a, b) => a.i - b.i);
    if (!waiting.length) return false;
    for (const it of waiting) it.startedAt = Date.now();
    startAgent(fix.cwd, 'Fix the release blockers, one module at a time, in this order. For each, read and follow its brief and write its result file before moving to the next:' + waiting.map(it => '\n- ' + it.brief).join(''));
    push({ rcFix: { ...fix } }); persist();
    return true;
  }
  async function prState(url) {
    const m = String(url || '').match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
    if (!m) return null;
    const p = await ghJson(['api', `repos/${m[1]}/pulls/${m[2]}`]);
    if (!p.data) return null;
    const [runs, reviews] = await Promise.all([ghJson(['api', '-X', 'GET', `repos/${m[1]}/commits/${p.data.head.sha}/check-runs`, '-f', 'per_page=100']),
      ghJson(['api', '-X', 'GET', `repos/${m[1]}/pulls/${m[2]}/reviews`, '-f', 'per_page=100'])]);
    return { repo: m[1], number: Number(m[2]), state: p.data.state, merged: !!p.data.merged_at,
      approved: Array.isArray(reviews.data) ? rcFix.approvedBy(reviews.data) : undefined, ...rcFix.checksVerdict(runs.data && runs.data.check_runs) };
  }
  // the re-run's run id, found among the dispatches after it was started
  async function findRerun(rb) {
    if (!rb || !rb.rerun || rb.rerun.id) return;
    const wf = (state.config.rc && state.config.rc.workflow) || 'bdd-regression.yml';
    const l = await ghJson(['api', '-X', 'GET', `repos/${rcRepo()}/actions/workflows/${wf}/runs`, '-f', 'event=workflow_dispatch', '-f', 'per_page=10']);
    const r = ((l.data && l.data.workflow_runs) || []).filter(x => Date.parse(x.created_at) >= rb.rerun.at - 60e3 && !/rs-web/.test(x.display_title || '')).pop();
    if (r) { push({ rcBranch: { ...rb, rerun: { ...rb.rerun, id: r.id } } }); persist(); }
  }
  // the rc branch reached prod (its release PR merged): it has done its job
  async function rcReleased(rb) {
    const [repo, v] = Object.entries(rb.repos).find(([r]) => r.toLowerCase() === rcRepo().toLowerCase()) || [];
    if (!repo || Date.now() - rb.createdAt < 60e3) return false;
    const cmp = await ghJson(['api', `repos/${repo}/compare/${v.target}...${encodeURIComponent(rb.name)}`]);
    return !!cmp.data && cmp.data.ahead_by === 0;
  }
  let rcPolling = false; // one poll at a time: two would merge twice
  async function pollRcFix() {
    if (rcPolling) return;
    rcPolling = true;
    try { await pollRcFixNow(); } finally { rcPolling = false; }
  }
  async function pollRcFixNow() {
    clearTimeout(rcFixTimer); rcFixTimer = null;
    let busy = false;
    if (state.rcBranch && await rcReleased(state.rcBranch)) retireRc();
    if (state.rcBranch) {
      busy = true; // watch for its release landing
      await findRerun(state.rcBranch);
      const r = state.rcBranch.rerun;
      if (r && r.id && !r.done) {
        const run = await ghJson(['api', `repos/${rcRepo()}/actions/runs/${r.id}`]);
        if (run.data && run.data.status === 'completed') { push({ rcBranch: { ...state.rcBranch, rerun: { ...r, done: true } } }); persist(); refreshRc(true).catch(() => {}); }
      }
    }
    if (await retireStep()) busy = true;
    const fix = state.rcFix;
    if (fix && Object.keys(fix.items).length) {
      const states = {};
      for (const [key, it] of Object.entries(fix.items)) {
        let result = null; try { result = rcFix.readResult(fs.readFileSync(it.resultPath, 'utf8')); } catch {}
        const pr = result && (result.status === 'pr' || result.status === 'open-elsewhere') ? await prState(result.url) : null;
        states[key] = { ...rcFix.causeState({ started: !!it.startedAt, result, pr }), title: it.title, causeKeys: it.causeKeys || [], pr: pr ? { repo: pr.repo, number: pr.number } : null };
        if (states[key].kind === 'review' && !it.reviewAsked && pr) { it.reviewAsked = true; await requestReview(pr.repo, pr.number); persist(); }
      }
      if (startQueued(states)) for (const [key, it] of Object.entries(fix.items)) if (it.startedAt && states[key].kind === 'queued') states[key] = { ...states[key], kind: 'working' };
      push({ rcFixView: { runId: fix.runId, states, ready: rcFix.readyToMerge(states), rerunAt: fix.rerunAt || null } });
      // the goal is a releasable candidate, so once every fix is in, merge and re-run without waiting for a click
      if (state.rcFixView.ready && !fix.rerunAt) await mergeAndRerun();
      else if (Object.values(states).some(x => ['queued', 'working', 'running', 'review'].includes(x.kind))) busy = true;
    }
    if (busy) rcFixTimer = setTimeout(() => pollRcFix().catch(() => {}), RC_FIX_POLL_MS);
  }
  // Merge every green fix PR this card opened, then re-run: on the rc branch, failed modules only when the fixes touched
  // tests alone (else everything); without an rc branch (fixes from before it), a full run of dev with the fixer.
  async function mergeAndRerun() {
    if (!state.approvers || !state.approvers.isApprover) return send({ type: 'toast', text: 'Approvers only' });
    const v = state.rcFixView;
    if (!v || !v.ready) return send({ type: 'toast', text: 'Not every fix is ready yet' });
    const failed = [], files = [];
    for (const x of Object.values(v.states).filter(x => x.kind === 'green' && x.mine && x.pr)) {
      let r = await ghJson(['api', '-X', 'PUT', `repos/${x.pr.repo}/pulls/${x.pr.number}/merge`, '-f', 'merge_method=merge']);
      if (r.error) r = await ghJson(['api', '-X', 'PUT', `repos/${x.pr.repo}/pulls/${x.pr.number}/merge`, '-f', 'merge_method=squash']);
      if (r.error) { failed.push(`#${x.pr.number}: ${r.error}`); continue; }
      const f = await ghJson(['api', '-X', 'GET', `repos/${x.pr.repo}/pulls/${x.pr.number}/files`, '-f', 'per_page=100']);
      for (const y of (Array.isArray(f.data) ? f.data : [{ filename: '?' }])) files.push({ repo: x.pr.repo, path: y.filename });
    }
    if (failed.length) return send({ type: 'toast', text: 'Merge failed, nothing re-run: ' + failed.join('; ') });
    const base = rcBase(), wf = (state.config.rc && state.config.rc.workflow) || 'bdd-regression.yml', rb = state.rcBranch;
    let inputs = [`inputs[frontend_ref]=${base}`, `inputs[backend_ref]=${base}`, 'inputs[run_checks]=true', 'inputs[autofix_mode]=fix'], scopes = null;
    const heads = {};
    if (rb) {
      const mods = (state.rc && state.rc.rerunModules) || [];
      scopes = rcBranch.testOnly(files, rcRepo().split('/')[1]) && mods.length ? mods : null;
      for (const repo of Object.keys(rb.repos)) {
        const h = await ghJson(['api', `repos/${repo}/git/ref/heads/${rb.name}`]);
        if (h.data && h.data.object) heads[repo] = h.data.object.sha;
      }
      inputs = Object.keys(rb.repos).map(repo => `inputs[${rcBranch.RC_INPUTS[repo.split('/')[1]]}]=${rb.name}`)
        .concat([`inputs[run_checks]=${scopes ? 'false' : 'true'}`, 'inputs[autofix_mode]=', `inputs[scopes]=${scopes ? scopes.join(',') : ''}`]);
    }
    const d = await ghJson(['api', '-X', 'POST', `repos/${rcRepo()}/actions/workflows/${wf}/dispatches`, '-f', `ref=${base}`, ...inputs.flatMap(x => ['-f', x])]);
    if (d.error && !/Unexpected end|JSON/i.test(d.error)) return send({ type: 'toast', text: 'Merged, but the regression did not start: ' + d.error });
    const at = Date.now();
    push({ rcFix: { ...state.rcFix, rerunAt: at }, rcFixView: { ...v, rerunAt: at }, ...(rb ? { rcBranch: { ...rb, rerun: { at, scopes, heads } } } : {}) }); persist();
    const what = scopes ? `${scopes.length} module${scopes.length === 1 ? '' : 's'}` : 'everything';
    send({ type: 'toast', text: rb ? `Merged into ${rb.name}. Re-running ${what}` : 'Merged. A full regression with the fixer is running; its grade is the next candidate' });
    setTimeout(() => pollRcFix().catch(() => {}), 60e3);
  }

  // A deploy just went red: say so once (the transition, not every poll), click opens the run.
  // Between full refreshes, re-read just the deploy runs: every few seconds while one is in
  // flight, every minute otherwise, slower with the modal closed (a red run's job details are reused, so that's 1 call per env).
  let deployTimer = null, deployRunning = false; // a run was in flight at the last read
  const releasing = () => ((state.history && state.history.items) || []).some(inFlightRel) || !!(state.releaseAll && state.releaseAll.running);
  const periods = (over) => releasePeriods({ modalOpen, inFlight: releasing(), deploying: deployRunning, ...over });
  function deploysChanged(prev, next) {
    for (const k of newDeployFailures(prev, next)) {
      const d = next[k], [repo, env] = k.split('|');
      const why = (d.failed || []).map(f => f.job + (f.step ? ' › ' + f.step : '')).join('; ');
      if (notify) notify(`❌ Deploy failed · ${repo.split('/')[1]} · ${env}`, why || d.name || '', d.url);
    }
    deployRunning = Object.values(next || {}).some(d => d.state === 'running');
    armDeploys();
  }
  function armDeploys(idle = false) { // idle: wait the slow period whatever the last read saw
    clearTimeout(deployTimer);
    deployTimer = setTimeout(async () => {
      const cfg = state.config;
      if (!cfg || inFlight || !state.results || limited()) return armDeploys(true); // a full refresh is on it, or we're resting
      const prevDeploys = state.results.deploys, deploys = await fetchDeploys(cfg, prevDeploys);
      if (state.config !== cfg || inFlight) return armDeploys(true);
      const results = { ...state.results, deploys };
      push({ results, grid: buildGrid(cfg, results) }); // not updatedAt: only deploys are fresh, opening still does a full refresh
      persist();
      loadHolds().catch(() => {});
      deploysChanged(prevDeploys, deploys);
    }, periods(idle ? { deploying: false } : null).deploys);
    deployTimer.unref?.();
  }

  // Polls even while the modal is closed: the footer badge says when a deploy is failing.
  // Starts late so it stays out of the app's startup rush.
  // Near-instant "a release needs you": every periods().ping, one GitHub search for open PRs that
  // ask ME for review (a release asks every other approver). When that set changes, run the full checkToSign (which
  // notifies). Cheap: a single search call, only on approvers' machines.
  // The same call watches <org>/release-manifests' head: every sign, merge or new release writes a
  // manifest, so a new commit there = something changed for the team → reload history, re-read the
  // run, re-check what waits on me. That's what makes a teammate's signature show up here within seconds.
  let lastPing = null, lastManifests = null;
  async function signPing() {
    const org = approversOrg();
    if (!org || !state.config || !state.approvers || !state.approvers.isApprover) return;
    const q = `is:pr is:open archived:false org:${org} user-review-requested:@me`;
    const res = await ghGraphql(`query { search(query: ${JSON.stringify(q)}, type: ISSUE, first: 50) { nodes { ... on PullRequest { number repository { nameWithOwner } } } }`
      + ` manifests: repository(owner: ${JSON.stringify(org)}, name: "release-manifests") { ref(qualifiedName: "main") { target { oid } } } }`);
    if (!res.data) return;
    const key = res.data.search.nodes.map(n => n.repository.nameWithOwner + '#' + n.number).sort().join(',');
    const man = res.data.manifests && res.data.manifests.ref && res.data.manifests.ref.target.oid;
    const manChanged = man && lastManifests && man !== lastManifests;
    lastManifests = man || lastManifests;
    if (manChanged) { await Promise.all([history.load(), refreshRun(), loadTeamRun()]).catch(() => {}); notifyTransitions(); checkHealth().catch(() => {}); }
    if (key !== lastPing || manChanged) { lastPing = key; await checkToSign(); }
  }
  // a release in flight: open PRs, or merged in the last 2 days and still settling (an old or imported record
  // stuck at 'merged', its deploy result never recorded, doesn't count)
  const inFlightRel = (m) => m.status === 'pending' || (['merged', 'partial'].includes(m.status) && !m.imported && Date.now() - Date.parse(m.updatedAt || m.openedAt) < 2 * 86400e3);
  // One loop, one decision per tick: whatever releasePeriods says is due runs (so opening/closing the modal
  // changes the cadence at the next tick, not after the old period). Half a tick of slack: a period equal to
  // the tick must fire every tick, not every other one on timer jitter.
  let lastPingAt = 0, lastStrayAt = 0, lastRefreshAt = Date.now(); // refresh: the startup timeout below does the first
  const tick = setInterval(() => {
    if (Date.now() >= pausedUntil) checkApprovals().catch(() => {}); // like a running Release all, it goes on with nobody at the PC
    if (limited()) return;
    const now = Date.now(), p = periods(), due = (last, ms) => now - last >= ms - TICK_MS / 2;
    if (due(lastStrayAt, p.stray)) { lastStrayAt = now; scanStray().catch(() => {}); }
    if (due(lastPingAt, p.ping)) { lastPingAt = now; signPing().catch(() => {}); }
    if (due(lastRefreshAt, p.refresh)) refresh();
  }, TICK_MS);
  if (tick.unref) tick.unref();

  setTimeout(() => {
    refresh();
    // Overlord restarted while a recent run was still settling: keep watching its PRs
    const r = state.releaseRun;
    if (r && !r.running && Date.now() - r.startedAt < RECHECK_FOR_MS) recheck(r);
  }, 20000).unref?.(); // unref: never the reason a process stays alive

  // ── Prod sign-off (SOC2): the approvers are the `release-approvers` team of the config repo's
  // org. Only its members may release or sign; Overlord merges a prod release PR only once two
  // of them have signed it (signoff-core). Editing the team is GitHub's call (team maintainers).
  // gh hands a failed call's JSON body back as data ({ message, status: "404" }): that's an error too
  const apiErr = (r) => r.error || (r.data && !Array.isArray(r.data) && r.data.message && r.data.status ? `${r.data.message} (${r.data.status})` : null);
  const approversOrg = () => { const src = parseSource(state.source); return src && src.kind === 'gh' ? src.repo.split('/')[0] : null; };
  let me = null; // { github, clickup }
  // ── Dev holds (releases-core.js holdActive): a teammate asks everyone to keep merges out of a branch for now ──
  async function loadHolds() {
    const [r, who] = await Promise.all([history.holds(), whoAmI()]);
    if (!r.error && (JSON.stringify(r.data) !== JSON.stringify(state.holds || []) || state.holdsMe !== who.github)) push({ holds: r.data, holdsMe: who.github || null });
    await livePause();
  }
  const liveHolds = (list) => activeHolds(list, state.config, state.results && state.results.deploys);
  async function setHold(repo, branch, note) {
    const r = state.config && (state.config.repos || []).find(x => x.repo.toLowerCase() === String(repo).toLowerCase());
    if (!r || !Object.values(r.branches || {}).includes(branch) || !SAFE_REF_RE.test(branch)) return send({ type: 'toast', text: `Not a release branch: ${repo} ${branch}` });
    const [tip, who] = await Promise.all([ghJson(['api', `repos/${r.repo}/commits/${branch}`]), whoAmI()]);
    if (!tip.data || !tip.data.sha) return send({ type: 'toast', text: `Hold failed: could not read ${branch} (${tip.error || 'no reply'})` });
    const now = Date.now();
    const h = { id: now.toString(36), repo: r.repo, branch, by: who.github || 'someone', sha: tip.data.sha, title: commitTitle(String(tip.data.commit.message).split('\n')[0]),
      at: new Date(now).toISOString(), until: new Date(now + HOLD_MS).toISOString(), note: String(note || '').slice(0, 140) };
    const res = await history.updateHolds(list => [...liveHolds(list).filter(x => !(x.repo === h.repo && x.branch === branch && x.by === h.by)), h],
      `hold ${r.repo} ${branch}: @${h.by}${h.note ? ' · ' + h.note : ''}`);
    if (res.error) return send({ type: 'toast', text: 'Hold failed: ' + res.error });
    push({ holds: res.data });
  }
  async function liftHold(id) {
    const res = await history.updateHolds(list => liveHolds(list).filter(x => x.id !== id), `hold lifted: ${id}`);
    if (res.error) return send({ type: 'toast', text: 'Lift failed: ' + res.error });
    push({ holds: res.data });
  }

  // ── Release pause (releases-core pauseActive): no prod release opens by itself or merges until it ends ──
  // read fresh before acting → { pause } (null: none, or ran out) | { unknown } (unreadable and never read: fail closed)
  let pauseLoaded = false;
  async function livePause() {
    const r = await history.pause();
    const out = pauseRead(r, state.relPause, pauseLoaded);
    if (!r.error) pauseLoaded = true;
    if (!out.unknown) pauseSeen(out.pause);
    return out;
  }
  const pauseText = (p) => `releases paused by @${p.by} until ${pauseWhen(p.until)}${p.note ? ' (' + p.note + ')' : ''}`;
  const needApprover = async (what) => {
    if (!state.approvers || !state.approvers.isApprover) await loadApprovers().catch(() => {});
    if (!state.approvers || !state.approvers.isApprover) throw new Error(`only release approvers can ${what} releases`);
  };
  async function setPause(until, note) {
    await needApprover('pause');
    const end = until ? Date.parse(until) : Date.parse(pauseDefaultUntil());
    if (!(end > Date.now())) throw new Error('the pause must end in the future');
    const who = await whoAmI();
    const p = { by: who.github || 'someone', at: new Date().toISOString(), until: new Date(end).toISOString(), note: String(note || '').slice(0, 140) };
    const res = await history.setPause((cur) => { const no = pauseWriteCheck(cur, p.by); if (no) throw new Error(no); return p; }, `releases paused by @${p.by} until ${p.until}${p.note ? ' · ' + p.note : ''}`);
    if (res.error) throw new Error(res.error);
    pauseSeen(p);
    return p;
  }
  async function liftPause(seenAt) {
    await needApprover('resume');
    const who = await whoAmI();
    const res = await history.setPause((cur) => { const no = pauseLiftCheck(cur, seenAt); if (no) throw new Error(no); return null; }, `releases resumed by @${who.github || 'someone'}`);
    if (res.error) throw new Error(res.error);
    pauseSeen(null);
  }
  // a change (here or a teammate's, seen on a poll) → the releases state + a releasePause message (API event release.paused)
  function pauseSeen(p) {
    p = pauseActive(p) ? p : null;
    if (JSON.stringify(p) === JSON.stringify(state.relPause || null)) return;
    push({ relPause: p });
    send({ type: 'releasePause', pause: p });
  }

  async function whoAmI() { if (!me || !me.github) me = await whoami().catch(() => ({ github: null, clickup: null })); return me; }

  async function loadApprovers() {
    const org = approversOrg();
    if (!org) return push({ approvers: { error: 'Approvers need a GitHub config source (owner/repo:path)' } });
    const who = await whoAmI();
    const [list, mine] = await Promise.all([
      ghJson(['api', '-X', 'GET', `orgs/${org}/teams/${APPROVERS_TEAM}/members`, '-f', 'per_page=100']),
      who.github ? ghJson(['api', `orgs/${org}/teams/${APPROVERS_TEAM}/memberships/${who.github}`]) : Promise.resolve({ error: 'no gh login' }),
    ]);
    const listErr = apiErr(list), missing = !!listErr && /404|Not Found/i.test(listErr);
    const members = Array.isArray(list.data) ? list.data.map(u => ({ login: u.login, avatar: u.avatar_url })) : [];
    push({ approvers: {
      org, team: APPROVERS_TEAM, exists: !listErr, error: missing ? null : listErr, members, loadedAt: Date.now(),
      me: who.github, meClickup: who.clickup,
      isApprover: !!who.github && members.some(m => m.login.toLowerCase() === who.github.toLowerCase()),
      canEdit: !apiErr(mine) && !!(mine.data && mine.data.role === 'maintainer' && mine.data.state === 'active'),
    } });
  }
  const memberLogins = () => ((state.approvers && state.approvers.members) || []).map(m => m.login);

  async function approversEdit(kind, login) { return withBusy('appr', kind === 'add' ? 'Adding…' : kind === 'remove' ? 'Removing…' : 'Creating…', () => approversEditNow(kind, login)); }
  async function approversEditNow(kind, login) {
    const org = approversOrg();
    if (!org) return;
    let r;
    // fields go as a JSON file: ghJson runs through a shell on Windows, which splits a spaced -f value
    if (kind === 'create') r = await ghJson(['api', '-X', 'POST', `orgs/${org}/teams`, '--input', writeTmp({ name: APPROVERS_TEAM, privacy: 'closed',
      description: 'Approve prod releases: Overlord needs two of these people to sign before a prod release PR merges' })]);
    else if (!/^[A-Za-z0-9-]{1,39}$/.test(String(login || ''))) return send({ type: 'toast', text: 'Not a GitHub username' });
    else if (kind === 'add') r = await ghJson(['api', '-X', 'PUT', `orgs/${org}/teams/${APPROVERS_TEAM}/memberships/${login}`, '-f', 'role=member']);
    else r = await ghJson(['api', '-X', 'DELETE', `orgs/${org}/teams/${APPROVERS_TEAM}/memberships/${login}`]);
    // a DELETE answers 204 with no body: ghJson reports that as an unparsable reply, not a failure
    const e = apiErr(r);
    if (e && !(kind === 'remove' && /Unexpected end|JSON/i.test(e))) send({ type: 'toast', text: `Approvers: ${e}` });
    await loadApprovers();
  }

  // Fresh sign-off of one PR (always re-read — this is what gates a merge)
  const signoffOfPr = (repo, n) => signoffOf(repo, n);
  async function signoffOf(repo, n) {
    const [pr, rv] = await Promise.all([ghJson(['api', `repos/${repo}/pulls/${n}`]),
      ghJson(['api', '-X', 'GET', `repos/${repo}/pulls/${n}/reviews`, '-f', 'per_page=100'])]);
    if (apiErr(pr) || !pr.data) return { error: apiErr(pr) || 'PR not found' };
    if (apiErr(rv)) return { error: apiErr(rv) }; // unread reviews are unknown, not "nobody signed"
    return { pr: pr.data, ...signoff(pr.data, rv.data || [], memberLogins()) };
  }

  // Is this PR a prod release step of the config (target = a prod branch, head = its promote source)?
  function prodStep(repo, base, head) {
    const cfg = state.config;
    if (!cfg) return null;
    // any PR into a prod branch: a release PR, a rollback, or one opened outside the release flow (a hotfix,
    // an agent's PR) — every change to prod needs the approvers' signatures
    return releasePlan(cfg, ['prod']).prs.find(p => p.repo.toLowerCase() === repo.toLowerCase() && p.target === base) || null;
  }

  // The gate every Overlord merge goes through: prod release PRs need two approvers' signatures.
  async function mergeGate(url, memo) {
    const m = String(url).match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/);
    if (!m) return { ok: true };
    const pr = await ghJson(['api', `repos/${m[1]}/pulls/${m[2]}`]);
    if (!state.config) await refresh(); // just launched: never let a merge through before the config is known
    if (!state.config) return { ok: false, reason: "release config not loaded yet: open Releases once, then retry" };
    // fail closed: a PR we can't read might be a prod release PR
    if (!pr.data || !pr.data.base || !pr.data.head) return { ok: false, reason: "couldn't read the PR to verify its release sign-off: " + (pr.error || (pr.data && pr.data.message) || "no reply") };
    const cfgSteps = releasePlan(state.config, ['prod']).prs;
    const back = cfgSteps.find(p => p.repo.toLowerCase() === m[1].toLowerCase() && p.source === pr.data.base.ref && p.target === pr.data.head.ref);
    if (back) return { ok: true, warn: `Back-merge into ${back.source}: the open ${back.target} release PR takes these commits too` };
    if (!prodStep(m[1], pr.data.base.ref, pr.data.head.ref)) return { ok: true }; // not a prod release PR
    let paused = false;
    if (!pauseExempt({ head: pr.data.head.ref, standalone: standaloneRepo(m[1]), releaseId: releaseIdOf(pr.data.body) })) {
      const lp = memo && memo.has('pause') ? memo.get('pause') : await livePause();
      if (memo) memo.set('pause', lp);
      if (lp.unknown) return { ok: false, reason: `couldn't read the release pause (${lp.unknown}): retry` };
      if (lp.pause) return { ok: false, reason: pauseText(lp.pause) };
      paused = true; // the pause applies to this PR: Release all looks again before a delayed merge
    }
    // a standalone repo (a side product: back-office): its own PRs into prod need one teammate's approval, not a
    // signed release; as part of a product release (it carries a release id) the release's signatures apply
    if (standaloneRepo(m[1]) && !releaseIdOf(pr.data.body)) {
      const rv = await ghJson(['api', '-X', 'GET', `repos/${m[1]}/pulls/${m[2]}/reviews`, '-f', 'per_page=100']);
      const author = pr.data.user && pr.data.user.login;
      const latest = new Map();
      for (const r of (Array.isArray(rv.data) ? rv.data : []).sort((a, b) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at))) if (r.user && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) latest.set(r.user.login, r.state);
      const ok = [...latest].some(([l, st]) => st === 'APPROVED' && l !== author);
      return ok ? { ok: true } : { ok: false, reason: `needs a teammate's approval first (${m[1].split('/')[1]} ships on its own: no release signatures, but someone other than the author approves)` };
    }
    if (!state.approvers || !state.approvers.exists) await loadApprovers();
    const s = await releaseSignoffOf(m[1], m[2], memo);
    if (s.error) return { ok: false, reason: s.error };
    return s.ok ? { ok: true, signoff: s, pauseApplies: paused } : { ok: false, reason: `the release needs ${s.need} approvers' signatures (has ${s.count}${s.count ? ': ' + s.signers.map(x => '@' + x.login).join(', ') : ''})${gapsText(s)}` };
  }
  const gapsText = (s) => (s.gaps || []).map(g => ` · @${g.login} still to sign ${g.missing.map(x => x.label + (x.older ? ' (new commits)' : '')).join(', ')}`).join('');

  // The release is signed as one (signoff-core releaseSignoff): this PR's sign-off together with
  // every other still-open PR of its release (the release-id its body carries → the manifest).
  async function releaseSignoffOf(repo, n, memo) {
    // memo (Map): Release all checks every PR of a release; each PR's sign-off is read once, not once per sibling
    const signoffOf = (r, k) => { if (!memo) return signoffOfPr(r, k); const key = r + '#' + k; if (!memo.has(key)) memo.set(key, signoffOfPr(r, k)); return memo.get(key); };
    const s = await signoffOf(repo, n);
    if (s.error) return s;
    const id = releaseIdOf(s.pr.body);
    if (id && !((state.history && state.history.items) || []).some(x => x.id === id)) await history.load().catch(() => {});
    const man = id && ((state.history && state.history.items) || []).find(x => x.id === id);
    const label = (r) => (man && (man.repos.find(x => x.repo === r) || {}).label) || r.split('/')[1];
    const list = [{ label: label(repo), signoff: s }];
    const sibs = (man ? man.repos : []).filter(r => !r.mergeSha && !r.closed && !(r.repo === repo && r.pr.number === Number(n)));
    const reads = await Promise.all(sibs.map(r => signoffOf(r.repo, r.pr.number)));
    for (let i = 0; i < sibs.length; i++) {
      if (reads[i].error) return reads[i];
      if (reads[i].pr.state === 'open') list.push({ label: sibs[i].label, signoff: reads[i] });
    }
    return releaseSignoff(withReleaseSigners(list, man));
  }
  // Signing a release once covers it, PRs added to it later included: the approvers recorded on the
  // release (manifest.signedBy, written by Sign) count on each of its PRs, still team members only.
  const releaseOf = (repo, n) => ((state.history && state.history.items) || []).find(m => m.status === 'pending' && m.repos.some(r => r.repo === repo && r.pr.number === Number(n)));
  function withReleaseSigners(list, man) {
    const team = new Set(memberLogins().map(l => l.toLowerCase()));
    const extra = ((man && man.signedBy) || []).filter(x => team.has(String(x.login).toLowerCase()));
    if (!extra.length) return list;
    return list.map(p => {
      const have = new Set(p.signoff.signers.map(x => x.login.toLowerCase()));
      const signers = p.signoff.signers.concat(extra.filter(x => !have.has(x.login.toLowerCase())).map(x => ({ login: x.login, via: 'release', clickup: x.clickup || null })));
      return { ...p, signoff: { ...p.signoff, signers, count: signers.length, ok: signers.length >= p.signoff.need } };
    });
  }
  const signedRelease = (man, login) => !!man && (man.signedBy || []).some(x => String(x.login).toLowerCase() === String(login).toLowerCase());
  // A run's prod PRs are one release: stamp its release-level sign-off for the UI
  function stampSignoff(run) {
    const prs = run.rows.filter(r => r.env === 'prod' && r.pr && !r.merged && !r.closed && r.signoff);
    const man = prs.length ? releaseOf(prs[0].repo, prs[0].pr.number) : null;
    run.signoff = prs.length ? releaseSignoff(withReleaseSigners(prs, man)) : null;
    return run;
  }

  // Prod release PRs open right now that are waiting on MY signature — found from the config, so
  // an approver who didn't run the release still sees it (release runs are per machine). A new
  // one raises a notification; clicking it opens Releases. Re-checked every minute while any wait.
  let toSignTimer = null, notifiedToSign = new Set();
  async function checkToSign() {
    if (limited()) return; // GitHub rate limit: wait it out
    clearTimeout(toSignTimer);
    const cfg = state.config;
    if (!cfg) return;
    if (!state.approvers || state.approvers.members === undefined) await loadApprovers();
    const who = await whoAmI();
    if (!state.approvers.isApprover || !who.github) { if ((state.toSign || []).length) push({ toSign: [] }); return; }
    const steps = releasePlan(cfg, ['prod']).prs;
    let found = [], all = [];
    const soloOwn = (repo, body) => standaloneRepo(repo) && !releaseIdOf(body); // a standalone repo's own PR: no signatures
    await Promise.all(steps.map(async (p) => {
      const r = await ghJson(['api', '-X', 'GET', `repos/${p.repo}/pulls`, '-f', 'state=open', '-f', `base=${p.target}`, '-f', 'per_page=100']);
      const prs = (Array.isArray(r.data) ? r.data : []).filter(x => x.head && (isReleaseHead(x.head.ref, p) || ROLLBACK_HEAD.test(x.head.ref) || releaseIdOf(x.body))
        && (!x.head.repo || x.head.repo.full_name.toLowerCase() === p.repo.toLowerCase()));
      const sos = await Promise.all(prs.map(pr => soloOwn(p.repo, pr.body) ? null : signoffOf(p.repo, pr.number)));
      for (const [pi, pr] of prs.entries()) {
        if (!sos[pi]) continue;
        const s = sos[pi];
        if (s.error) continue;
        const meL = String(who.github).toLowerCase();
        all.push({ label: p.label, target: p.target, env: p.env, release: releaseIdOf(s.pr.body) || p.repo + '#' + pr.number, signoff: s, number: pr.number, url: pr.html_url,
          mine: hasSigned(s, who.github), older: (s.stale || []).some(l => l.toLowerCase() === meL) });
        if (hasSigned(s, who.github)) continue;
        // its release isn't loaded yet (history unreadable just now): don't guess, ask only when sure
        const rid = releaseIdOf(s.pr.body);
        if (rid && !((state.history && state.history.items) || []).some(m => m.id === rid)) continue;
        if (signedRelease(((state.history && state.history.items) || []).find(m => m.id === releaseIdOf(s.pr.body)), who.github)) continue; // signed the release once: covers PRs added since
        found.push({ repo: p.repo, label: p.label + (ROLLBACK_HEAD.test(pr.head.ref) ? ' (rollback)' : ''), target: p.target, env: p.env, number: pr.number, url: pr.html_url, head: s.pr.head.sha, commits: s.pr.commits || null, author: s.pr.user.login,
          release: all[all.length - 1].release, signers: s.signers.map(x => x.login), count: s.count, need: s.need });
      }
    }));
    // the counts people see are the release's (signed as one), not each PR's
    for (const f of found) {
      const rs = releaseSignoff(all.filter(x => x.release === f.release));
      Object.assign(f, { signers: rs.signers.map(x => x.login), count: rs.count, done: rs.ok });
    }
    // signed 2/2 already: a 3rd signature isn't needed, so it isn't asked for (GitHub still lists me as a reviewer)
    const items = (state.history && state.history.items) || [];
    found = found.filter(f => !f.done && ((items.find(m => m.id === f.release) || {}).signedBy || []).length < 2);
    found.sort((a, b) => a.label.localeCompare(b.label));
    // the prompt shows each release whole: every repo in it, and which ones still need me
    const toSignReleases = [...new Set(found.map(f => f.release))].map(id => ({ id, repos: all.filter(x => x.release === id)
      .map(x => ({ label: x.label, target: x.target, env: x.env, number: x.number, url: x.url, mine: x.mine, older: x.older })).sort((a, b) => a.label.localeCompare(b.label)) }));
    push({ toSign: found, toSignReleases });
    // what counts as "new" (re-notify, re-open the prompt after Later): a new release or a new PR in it —
    // not new commits, which keep a release signed (signoff-core) and land all day while it's open
    const nkey = (f) => f.release; // one prompt per release: "Later" holds until another release needs you
    const fresh = found.filter(f => !notifiedToSign.has(nkey(f)));
    if (fresh.length && notify) {
      const by = [...new Set(found.flatMap(f => f.signers))].map(x => '@' + x).join(', ');
      notify(`✍ Prod release waiting for your signature`, `${found.length} PR${found.length === 1 ? '' : 's'}: ${found.map(f => f.label).join(', ')}${by ? ' · opened by ' + by : ''}`,
        found[0].url, () => send({ type: 'releases', state, open: true }));
    }
    // the prompt's identity: a new release / a new PR in it = a new key = the big prompt shows again
    const promptKey = found.map(nkey).sort().join(',');
    if (promptKey !== state.signPromptKey) push({ signPromptKey: promptKey });
    notifiedToSign = new Set(found.map(nkey));
    clearTimeout(toSignTimer); // overlapping calls (ping, refresh, its own timer) each end here: keep one loop
    if (found.length) { toSignTimer = setTimeout(() => checkToSign().catch(() => {}), TO_SIGN_POLL_MS); if (toSignTimer.unref) toSignTimer.unref(); }
  }

  // My opener signature on a PR I opened, stamped with its head commit now (new commits void it;
  // GitHub won't let me approve my own PR, so this line is how I sign it). false: not mine / unreadable.
  async function stampOpener(repo, n, who) {
    const cur = await ghJson(['api', `repos/${repo}/pulls/${n}`]);
    const p = cur.data;
    if (apiErr(cur) || !p || !p.user || !p.head || p.user.login.toLowerCase() !== String(who.github).toLowerCase()) return false;
    const body = p.body || '', mark = openerMark(who.github, who.clickup, p.head.sha);
    if (body.includes(mark)) return true;
    const next = OPENER_LINE_RE.test(body) ? body.replace(OPENER_LINE_RE, () => mark) : body + '\n\n' + mark;
    return !apiErr(await ghJson(['api', '-X', 'PATCH', `repos/${repo}/pulls/${n}`, '--input', writeTmp({ body: next })]));
  }

  // Sign: approve every open prod release PR waiting on me — from the last run here, and any found
  // by checkToSign (a release someone else opened).
  // Signing shows at once (state.signing → the buttons say "Signing…"); the team list is reused when
  // it's fresh — re-reading it cost two GitHub calls before anything happened.
  // lateId: a release that already merged unsigned: approve its merged PRs (a late signature, marked so)
  // ids: the releases being signed, whose other-env releases (alpha) are read from the shared record: the signer is rarely
  // the one who opened them, so this machine's run doesn't know those PRs
  // approve the open back-merge PRs of the release I'm signing (not my own: GitHub refuses that, and the other signer covers it)
  async function approveBackMerges(run, who, ids = []) {
    const me = who.github.toLowerCase(), seen = new Set();
    const items = ((state.history && state.history.items) || []).filter(m => m.status === 'pending');
    const rows = [...((run && run.rows) || []), ...items.flatMap(m => m.repos)];
    // back-merges, and the same release's steps into the other envs (alpha): plain PRs that need one approval
    const prs = [...rows.filter(r => r.backMerge && r.backMerge.number && !r.backMerge.conflict).map(r => ({ repo: r.repo, number: r.backMerge.number })),
      ...((run && run.rows) || []).filter(r => r.env && r.env !== 'prod' && r.pr && !r.merged && !r.closed).map(r => ({ repo: r.repo, number: r.pr.number })),
      ...ids.flatMap(companions).flatMap(m => m.repos).filter(r => r.pr && !r.mergeSha && !r.closed).map(r => ({ repo: r.repo, number: r.pr.number }))];
    for (const { repo, number } of prs) {
      const key = repo + '#' + number;
      if (seen.has(key)) continue;
      seen.add(key);
      const p = await ghJson(['api', `repos/${repo}/pulls/${number}`]);
      if (!p.data || p.data.state !== 'open' || String(p.data.user && p.data.user.login).toLowerCase() === me) continue;
      const rv = await ghJson(['api', '-X', 'GET', `repos/${repo}/pulls/${number}/reviews`, '-f', 'per_page=100']);
      if (Array.isArray(rv.data) && rv.data.some(x => x.user && x.user.login.toLowerCase() === me && x.state === 'APPROVED' && x.commit_id === p.data.head.sha)) continue;
      await ghJson(['api', '-X', 'POST', `repos/${repo}/pulls/${number}/reviews`, '--input',
        writeTmp({ event: 'APPROVE', commit_id: p.data.head.sha, body: 'Part of a release I signed.' })]);
    }
  }
  const SIGN_CAP_MS = 2 * 60e3;
  async function signRelease(lateId) {
    if (state.signing) return;
    push({ signing: true });
    // ponytail: a sign stuck on a call that never answers would lock Sign for the session; 2 min frees the button
    const cap = new Promise(r => { const t = setTimeout(() => r('timeout'), SIGN_CAP_MS); if (t.unref) t.unref(); });
    try { if (await Promise.race([signNow(lateId), cap]) === 'timeout') send({ type: 'toast', text: 'Signing took over 2 minutes: check the PRs, then sign again' }); }
    finally { push({ signing: false }); }
  }
  async function signNow(lateId) {
    const who = await whoAmI();
    if (!state.approvers || !state.approvers.loadedAt || Date.now() - state.approvers.loadedAt > 5 * 60 * 1000) await loadApprovers();
    if (!state.approvers.isApprover) return send({ type: 'toast', text: 'Only release approvers can sign' });
    if (!versionOk()) return send({ type: 'toast', text: outdatedMsg() });
    const run = state.releaseRun;
    const targets = new Map();
    for (const r of ((run && run.rows) || [])) if (r.env === 'prod' && r.pr && !r.merged && !r.closed) targets.set(r.repo + '#' + r.pr.number, { repo: r.repo, label: r.label, number: r.pr.number });
    for (const t of (state.toSign || [])) targets.set(t.repo + '#' + t.number, { repo: t.repo, label: t.label, number: t.number });
    const lateRel = lateId && ((state.history && state.history.items) || []).find(m => m.id === lateId);
    if (lateId) {
      targets.clear();
      for (const r of (lateRel ? lateRel.repos : [])) if (r.mergeSha && !(r.signers || []).some(l => l.toLowerCase() === who.github.toLowerCase()))
        targets.set(r.repo + '#' + r.pr.number, { repo: r.repo, label: r.label, number: r.pr.number });
    }
    // every PR at once: one signature for the whole release. Each one that lands shows right away:
    // the History item gets me as its signer, the prompt ticks the repo, it leaves my to-sign list
    const done = [], failed = [];
    const meL = who.github.toLowerCase();
    const signed = (t) => {
      done.push(t);
      const h = state.history;
      const items = h && h.items && h.items.map(m => !m.repos.some(r => r.repo === t.repo && r.pr.number === t.number) ? m
        : { ...m, repos: m.repos.map(r => r.repo === t.repo && r.pr.number === t.number && !(r.signers || []).some(l => l.toLowerCase() === meL)
          ? { ...r, signers: (r.signers || []).concat(who.github) } : r) });
      push({ ...(items ? { history: { ...h, items } } : {}),
        toSign: (state.toSign || []).filter(x => !(x.repo === t.repo && x.number === t.number)),
        toSignReleases: (state.toSignReleases || []).map(rel => ({ ...rel, repos: rel.repos.map(x => x.number === t.number && x.label === t.label ? { ...x, mine: true, older: false } : x) })) });
    };
    await Promise.all([...targets.values()].map(async (t) => {
      const s = await signoffOf(t.repo, t.number);
      if (s.error) return failed.push(`${t.label} #${t.number}: ${s.error}`);
      if (hasSigned(s, who.github)) return signed(t);
      if (s.pr.user.login.toLowerCase() === who.github.toLowerCase()) { // mine: re-stamp my opener line on the new head
        if (!(await stampOpener(t.repo, t.number, who))) return failed.push(`${t.label}: couldn't update my signature line`);
        return signed(t);
      }
      const res = await ghJson(['api', '-X', 'POST', `repos/${t.repo}/pulls/${t.number}/reviews`, '--input',
        writeTmp({ event: 'APPROVE', commit_id: s.pr.head.sha, body: reviewMark(who.clickup) })]);
      if (apiErr(res)) return failed.push(`${t.label}: ${apiErr(res)}`);
      signed(t);
      const i = run ? run.rows.findIndex(r => r.repo === t.repo && r.pr && r.pr.number === t.number) : -1;
      if (i >= 0) {
        const r = run.rows[i], so = r.signoff || { signers: [], need: 2 };
        const signers = so.signers.some(x => x.login.toLowerCase() === who.github.toLowerCase()) ? so.signers : so.signers.concat({ login: who.github, via: 'approved', clickup: who.clickup });
        run.rows[i] = { ...r, signoff: { ...so, signers, count: signers.length, ok: signers.length >= so.need } };
      }
    }));
    // the release's back-merges (prod → dev, for hotfixes) need one approval to merge into dev: the release signature
    // covers them, so Release all can merge them first without anyone approving them by hand
    if (!lateId) await approveBackMerges(run, who, [...new Set([...targets.values()].map(t => (releaseOf(t.repo, t.number) || {}).id).filter(Boolean))]).catch(() => {});
    // show it right away (my run, my to-sign list), then write it to the manifest: that commit is what
    // the teammates' Overlords see within a sign ping (releasePeriods)
    const key = (t) => t.repo + '#' + t.number;
    const signedKeys = new Set(done.map(key));
    push({ toSign: (state.toSign || []).filter(t => !signedKeys.has(key(t))), ...(run ? { releaseRun: { ...stampSignoff(run) } } : {}) });
    persist();
    send({ type: 'toast', text: failed.length ? `Sign failed: ${failed.join('; ')}` : done.length ? 'Signed the release ✍' : 'Nothing left for you to sign' });
    const ids = lateRel ? [lateRel.id] : [...new Set(done.map(t => { const m = releaseOf(t.repo, t.number); return m && m.id; }).filter(Boolean))];
    if (ids.length && !failed.length) await history.markSigned(ids, { login: who.github, clickup: who.clickup }).catch(e => send({ type: 'toast', text: `Signed on GitHub, but the release record didn't update (${e.message}): teammates may not see it yet` }));
    await reconcileHistory().catch(() => {});
    checkToSign().catch(() => {});
    // the signature that completes a release starts it: Release all (it still refuses a hold, a red check or a running run)
    if (!lateId && !failed.length) for (const id of ids) {
      const m = ((state.history && state.history.items) || []).find(x => x.id === id);
      const open = m && m.status === 'pending' && (m.env || 'prod') === 'prod' ? m.repos.filter(r => !r.mergeSha && !r.closed) : [];
      if (open.length && open.every(r => (r.signers || []).length >= 2) && !(state.releaseAll && state.releaseAll.running)) {
        send({ type: 'toast', text: `Release ${id} is signed: releasing` });
        releaseAll(id).catch(e => send({ type: 'toast', text: 'Release all failed: ' + (e.message || 'error') }));
        break;
      }
    }
  }

  // Release history: manifests in <org>/release-manifests (release-history.js)
  const requestReviews = async (repo, n) => {
    const who = await whoAmI();
    const others = memberLogins().filter(m => m.toLowerCase() !== String(who.github).toLowerCase());
    if (others.length) await ghJson(['api', '-X', 'POST', `repos/${repo}/pulls/${n}/requested_reviewers`, '--input', writeTmp({ reviewers: others })]);
  };
  const history = createHistory({ ghJson, writeTmp: (p) => writeTmp(p), push, getState: () => state, org: () => approversOrg(), teamKnown: () => memberLogins().length > 0,
    // the release's ClickUp ticket (config releaseTicket: { list, repo }): named after that repo's deployed merge commit
    findTicket: (sha) => { const t = state.config && state.config.releaseTicket; return t && clickupFindTask ? clickupFindTask(t.list, `(${sha.slice(0, 8)})`) : Promise.resolve(null); },
    ticketRepo: () => state.config && state.config.releaseTicket && state.config.releaseTicket.repo,
    signoffOf, requestReviews, whoAmI, send });
  // one at a time; a call during a run queues exactly one more (a sign mid-reconcile must still land)
  let reconciling = null, again = false;
  const reconcileHistory = async () => { const r = await reconcileOnce(); notifyTransitions(); checkHealth().catch(() => {}); return r; };
  const reconcileOnce = async () => {
    if (reconciling) { again = true; return reconciling; }
    reconciling = (async () => { try { do { again = false; await history.reconcile(); } while (again); } finally { reconciling = null; } })();
    return reconciling;
  };

  // ── Release all: merge in the config's releaseOrder waves (services the others depend on
  // first, the frontend last); after each wave, wait for its CI deploys to go green before the
  // next; stop on a failed deploy so nothing ships on top of a broken service. Sources: the
  // last run here (any env) and/or a pending release from the history.
  const DEPLOY_WAIT_MS = 30 * 60 * 1000, DEPLOY_POLL_MS = 20 * 1000;
  let releaseAllStop = false;
  const progress = (p) => { push({ releaseAll: p ? { ...(state.releaseAll || {}), ...p, at: Date.now() } : null }); persist(); shareRun(); };
  // The team sees one Release all at a time: running.json in release-manifests says who runs it and
  // how far it got (written on each step, plus a heartbeat); nobody else can start one while it's fresh.
  const LOCK_STALE_MS = 10 * 60 * 1000, BEAT_MS = 4 * 60 * 1000;
  // Each write is a commit every approver's Overlord reacts to (a reload), so only a real change is written —
  // progress() repeating the same step every DEPLOY_POLL_MS isn't one; the heartbeat (force) still is.
  let shareTimer = null, beatTimer = null, lastShared = '';
  function shareRun(force) {
    clearTimeout(shareTimer);
    shareTimer = setTimeout(async () => {
      const p = state.releaseAll, who = await whoAmI();
      if (!p || !p.running) return;
      // items: each repo's status, so teammates draw the same progress bar
      const body = { running: true, by: who.github, id: p.id || null, wave: p.wave, waves: p.waves, status: p.status, detail: p.detail || '', merged: p.merged || [], items: p.items || {}, rels: p.rels || null };
      const key = JSON.stringify(body);
      if (key === lastShared && force !== true) return;
      lastShared = key;
      await history.setRunning({ ...body, beat: new Date().toISOString() }).catch(() => { lastShared = ''; });
    }, 1500);
  }
  const fresh = (r) => r && r.running !== false && Date.now() - Date.parse(r.beat) < LOCK_STALE_MS;
  // a teammate's Release all: live while it runs; when it ends, one notification with how it went
  let lastTeamEnd = undefined;
  async function loadTeamRun() {
    const r = await history.running().catch(() => null);
    const who = await whoAmI();
    const other = r && String(r.by).toLowerCase() !== String(who.github).toLowerCase();
    push({ teamRun: fresh(r) && other ? r : null });
    const ra = state.releaseAll; // a refusal because of this lock: gone with the lock, not shown for days
    if (ra && !ra.running && ra.lockBy && !(fresh(r) && other)) { push({ releaseAll: null }); persist(); }
    const end = r && r.running === false ? r.endedAt : null;
    if (lastTeamEnd !== undefined && end && end !== lastTeamEnd && other && notify) {
      notify(r.status === 'done' ? `🚀 @${r.by} released: every wave merged` : `⏸ @${r.by}'s Release all stopped`, r.detail || '', null,
        () => send({ type: 'releases', state, open: true }));
    }
    lastTeamEnd = end; // the first read only learns where things stand (no notification on startup)
  }
  // after a deploy that merged minutes ago (Release all resumed mid deploy-wait): same wait as a wave's
  // hooks (Release all): onWait(x, why) while a run waits on someone, onFail(x, run) when it fails. With onFail
  // a failed deploy doesn't end the wait: a re-run (or a fresh run on the same merge) that passes carries on,
  // for up to FAIL_WAIT_MS after the failure.
  const FAIL_WAIT_MS = 3 * 3600e3;
  async function waitDeploys(list, hooks = {}) {
    let until = Date.now() + DEPLOY_WAIT_MS;
    let pending = list;
    while (pending.length) {
      if (releaseAllStop) return { detail: 'Stopped by you' };
      if (Date.now() > until) {
        const failed = pending.find(x => x.failed);
        if (failed) return { detail: `${failed.label} deploy failed — later waves not merged`, url: failed.failed.html_url, label: failed.label };
        return { detail: `Deploys still running after 30 min: ${pending.map(x => x.label).join(', ')}` };
      }
      await new Promise(r => setTimeout(r, DEPLOY_POLL_MS));
      const still = [];
      for (const x of pending) {
        const runs = await ghJson(['api', '-X', 'GET', `repos/${x.repo}/actions/workflows/${x.deploy}/runs`, '-f', `head_sha=${x.sha}`, '-f', 'per_page=5']);
        const list = (runs.data && runs.data.workflow_runs) || [], newest = list[0];
        let st = deployState(list);
        // still running: done already if only the ClickUp jobs after the deploy are left (minutes of ticket moves)
        if (st === 'running' && newest) {
          const jobs = await ghJson(['api', `repos/${x.repo}/actions/runs/${newest.id}/jobs`, '-f', 'per_page=100', '-X', 'GET']);
          const js = deployJobsState((jobs.data && jobs.data.jobs) || []);
          if (js === 'success') continue;
          if (js === 'failure') st = 'failure';
        }
        // no run at all a while after the merge: its paths filter may skip this change (nothing to deploy)
        if (!list.length && Date.now() - (x.mergedAt || (x.mergedAt = Date.now())) > 2 * 60e3 && !x.skipChecked) {
          x.skipChecked = true;
          if (await deploySkipped(ghJson, x.repo, x.deploy, x.sha).catch(() => false)) { x.skipped = true; continue; }
        }
        // parked on an environment's required reviewers: nobody's late, so no timeout while it waits
        if (st === 'waiting') {
          until = Math.max(until, Date.now() + DEPLOY_WAIT_MS);
          if (!x.awaiting && hooks.onWait) hooks.onWait(x, 'waiting for approval in GitHub');
          x.awaiting = true; still.push(x); continue;
        }
        if (st === 'none' || st === 'running') { if (x.failed || x.awaiting) { x.failed = null; x.awaiting = false; if (hooks.onWait) hooks.onWait(x, null); } still.push(x); continue; }
        if (st === 'failure') {
          if (!hooks.onFail) {
            if (notify) notify(`❌ Release stopped · ${x.label} deploy failed`, 'Later waves were not merged', newest.html_url);
            return { detail: `${x.label} deploy failed — later waves not merged`, url: newest.html_url, label: x.label };
          }
          if (!x.failed || x.failed.run_attempt !== newest.run_attempt || x.failed.id !== newest.id) {
            hooks.onFail(x, newest);
            if (notify) notify(`❌ ${x.label} deploy failed`, '↻ Re-run it — the release carries on when it passes', newest.html_url);
            until = Date.now() + FAIL_WAIT_MS;
          }
          x.failed = newest; still.push(x); continue;
        }
      }
      pending = still;
    }
    return null;
  }

  function releaseItems(id) {
    if (id) {
      const m = ((state.history && state.history.items) || []).find(x => x.id === id);
      return m ? m.repos.filter(r => !r.mergeSha && !r.closed).map(r => ({ repo: r.repo, label: r.label, env: m.env || 'prod', source: r.source, target: r.target,
        pr: r.pr, deploy: r.deploy && r.deploy.workflow })) : [];
    }
    return ((state.releaseRun && state.releaseRun.rows) || []).filter(r => r.pr && !r.merged && !r.closed)
      .map(r => ({ repo: r.repo, label: r.label, env: r.env, source: r.source, target: r.target, pr: r.pr, deploy: r.deploy }));
  }

  // A hand-deployed wave: show where to deploy each (state.releaseAll.manualWave) and wait until every
  // one is live — checked through its `live` pin each poll — or someone presses "Deployed, continue".
  // Returns null to go on, or why it stopped.
  let manualDone = false, manualWake = null, manualAsked = new Set(); // repo|env the wave actually asked to deploy
  const handKey = (x) => `${x.repo}|${x.env}`;
  // "Deployed": record each branch's head as what's live now, so the next release only asks when
  // there's something new (fetchLives reads it back). Trusts the person: nothing verifies the deploy.
  async function confirmDeployed(items, key = 'handall') { return withBusy(key, 'Recording…', () => confirmNow(items)); }
  async function confirmNow(items) {
    const who = await whoAmI();
    const heads = await Promise.all(items.map(async (x) => {
      const r = await ghJson(['api', `repos/${x.repo}/commits/${x.branch}`]);
      return r.data && r.data.sha ? { repo: x.repo, env: x.env, sha: r.data.sha } : null;
    }));
    const ok = heads.filter(Boolean);
    if (ok.length) await history.confirm(ok, who.github, state.releaseAll && state.releaseAll.id); // throws: the caller says it failed
    if (ok.length < items.length) send({ type: 'toast', text: `Couldn't read the branch of ${items.filter((x, i) => !heads[i]).map(x => x.label).join(', ')}: not recorded` });
    const lives = await fetchLives(state.config).catch(() => null);
    if (lives) push({ results: { ...(state.results || {}), lives }, grid: buildGrid(state.config, { ...(state.results || {}), lives }) });
  }
  async function waitManual(hand) {
    manualDone = false; manualAsked = new Set();
    for (;;) {
      if (releaseAllStop) return 'Stopped by you';
      const lives = await fetchLives(state.config).catch(() => null);
      if (lives) push({ results: { ...(state.results || {}), lives } });
      const left = manualLeft(state.config, [], hand, lives || (state.results && state.results.lives));
      if (manualDone) await confirmDeployed(left);
      if (!left.length || manualDone) { progress({ manualWave: null }); return null; }
      for (const x of left) manualAsked.add(handKey(x));
      progress({ status: 'manual', detail: left.map(x => x.label).join(', '), manualWave: left.map(x => {
        const l = lives && lives[`${x.repo}|${x.env}`];
        return { ...x, auto: !!(l && !l.error) };
      }) });
      await new Promise(r => { manualWake = r; setTimeout(r, DEPLOY_POLL_MS); });
    }
  }

  // Call a release off: close every still-open PR of it (the History release `id`, else the last run
  // here), each with a note. What already merged stays merged. The release then reads as abandoned.
  // shows 'cancelling' at once (state.cancelling), checks, closes every PR in parallel, then records it
  // reason 'superseded': a newer candidate replaces it (autoOpenRc). Returns true when every PR closed and it is recorded.
  async function cancelRelease(id, reason = null) {
    push({ cancelling: id || 'run' });
    try { return (await cancelNow(id, reason)) === true; } finally { push({ cancelling: null }); }
  }
  async function cancelNow(id, reason) {
    if (!state.approvers || !state.approvers.loadedAt || Date.now() - state.approvers.loadedAt > 5 * 60 * 1000) await loadApprovers();
    if (!state.approvers.isApprover) return send({ type: 'toast', text: 'Only release approvers can cancel a release' });
    if (state.releaseAll && state.releaseAll.running) return send({ type: 'toast', text: 'Release all is running: stop it first' });
    await loadTeamRun().catch(() => {}); // a teammate's Release all would hit closed PRs mid-wave
    if (state.teamRun) return send({ type: 'toast', text: `@${state.teamRun.by} is running Release all (wave ${state.teamRun.wave}/${state.teamRun.waves}): ask them to stop it first` });
    const who = await whoAmI();
    const items = releaseItems(id || null);
    if (!items.length) return send({ type: 'toast', text: 'Nothing open to cancel' });
    const note = reason === 'superseded' ? `Release ${id} was still waiting for signatures when a newer release candidate came: closing without merging, the new release replaces it.`
      : `Release${id ? ' ' + id : ''} called off by @${who.github} in Overlord: closing without merging.`;
    const failed = [];
    await Promise.all(items.map(async (it) => {
      const r = await ghJson(['api', '-X', 'PATCH', `repos/${it.repo}/pulls/${it.pr.number}`, '--input', writeTmp({ state: 'closed' })]);
      if (apiErr(r)) return failed.push(`${it.label} #${it.pr.number}: ${apiErr(r)}`);
      await ghJson(['api', '-X', 'POST', `repos/${it.repo}/issues/${it.pr.number}/comments`, '--input', writeTmp({ body: note })]);
    }));
    const run = state.releaseRun;
    if (run) {
      const shut = new Set(items.map(it => it.repo + '#' + it.pr.number));
      for (const r of run.rows) if (r.pr && shut.has(r.repo + '#' + r.pr.number) && !failed.some(f => f.startsWith(r.label + ' '))) r.closed = true;
      push({ releaseRun: { ...stampSignoff(run) } });
    }
    // the release record says who called it off and what never shipped (SOC2 trail)
    const closedKeys = items.filter(it => !failed.some(f => f.startsWith(it.label + ' '))).map(it => it.repo + '#' + it.pr.number);
    await history.markCancelled(closedKeys, who.github, reason).catch(e => send({ type: 'toast', text: 'Release record: ' + e.message }));
    if (failed.length || !reason) send({ type: 'toast', text: failed.length ? `Cancel: couldn't close ${failed.join('; ')}` : `Release cancelled: ${items.length} PR${items.length === 1 ? '' : 's'} closed` });
    await refreshRun().catch(() => {});
    reconcileHistory().catch(() => {});
    checkToSign().catch(() => {});
    const now = id && ((state.history && state.history.items) || []).find(m => m.id === id);
    return !failed.length && (!now || now.status !== 'pending');
  }

  // what the last run found for a release PR: this machine's run row, else the release record (shared)
  function healthOf(it) {
    const row = ((state.releaseRun && state.releaseRun.rows) || []).find(r => r.repo === it.repo && r.pr && r.pr.number === it.pr.number);
    if (row) return { checks: row.checks, conflict: row.conflict === true };
    for (const m of (state.history && state.history.items) || []) {
      const r = m.repos.find(x => x.repo === it.repo && x.pr.number === it.pr.number);
      if (r && r.health) return { checks: r.health.checks, conflict: r.health.conflict === true };
    }
    return null;
  }

  // ── "Released" means verified: each repo with a health URL (config repos[].health.<env>) is checked
  // after its deploy succeeds; the result shows on the card. No URL = nothing to verify beyond the deploy.
  const healthSeen = new Map(); // repo|sha → { ok, status, at }
  async function checkHealth() {
    const jobs = [];
    for (const m of ((state.history && state.history.items) || []).slice(0, 3)) {
      for (const r of m.repos) {
        const cfg = (state.config.repos || []).find(x => x.repo === r.repo);
        const url = cfg && cfg.health && cfg.health[m.env || 'prod'];
        if (!url || !r.mergeSha || !r.deploy || r.deploy.state !== 'success') continue;
        const k = r.repo + '|' + r.mergeSha;
        const seen = healthSeen.get(k);
        if (seen && (seen.ok || Date.now() - seen.at < 60000)) { jobs.push(Promise.resolve([k, seen])); continue; }
        // all at once: one slow URL no longer holds up the rest
        jobs.push(fetch(url, { method: 'GET', signal: AbortSignal.timeout(10000) })
          .catch(e => ({ ok: false, status: e.name === 'TimeoutError' ? 'timeout' : 'unreachable' }))
          .then(res => { const v = { ok: !!res.ok, status: res.status, at: Date.now(), url }; healthSeen.set(k, v); return [k, v]; }));
      }
    }
    push({ health: Object.fromEntries(await Promise.all(jobs)) });
  }

  // the moments that matter, as notifications: a release becomes signed (ready), and fully deployed
  const relSeen = new Map(); // id → { ready, status }
  function notifyTransitions() {
    const team = memberLogins().map(l => l.toLowerCase());
    for (const m of ((state.history && state.history.items) || []).slice(0, 5)) {
      const open = m.repos.filter(r => !r.mergeSha && !r.closed);
      const signed = open.length ? [...new Set(m.repos.flatMap(r => r.signers || []).concat((m.signedBy || []).map(x => x.login)))].filter(l => team.includes(String(l).toLowerCase()) && open.every(r => (r.signers || []).includes(l) || (m.signedBy || []).some(x => x.login === l))).length : 0;
      const now = { ready: m.status === 'pending' && (m.env || 'prod') === 'prod' && signed >= 2, status: m.status, repos: m.repos.map(r => r.label) };
      const was = relSeen.get(m.id);
      relSeen.set(m.id, now);
      if (!was || !notify) continue; // first look only learns where things stand
      const added = now.repos.filter(l => !(was.repos || []).includes(l));
      if (added.length && m.status === 'pending' && (was.repos || []).length) notify(`➕ Added to release ${m.id}`, `${added.join(', ')}${(m.env || 'prod') === 'prod' ? ' — covered by the signatures already given' : ''}`, null, () => send({ type: 'releases', state, open: true, tab: 'history' }));
      if (now.ready && !was.ready) notify(`✍ Release ${m.id} signed 2/2`, 'Ready to release: open it and press Release all', null, () => send({ type: 'releases', state, open: true, tab: 'history' }));
      if (now.status === 'deployed' && was.status !== 'deployed') notify(`🚀 Release ${m.id} deployed`, `${m.repos.filter(r => r.mergeSha).length} repos live`, null, () => send({ type: 'releases', state, open: true, tab: 'history' }));
      if (now.status === 'deploy-failed' && was.status !== 'deploy-failed') notify(`❌ Release ${m.id}: a deploy failed`, m.repos.filter(r => r.deploy && r.deploy.state === 'failure').map(r => r.label).join(', '), null, () => send({ type: 'releases', state, open: true, tab: 'history' }));
    }
  }

  // ── Busy: every slow action marks itself (state.busy[key] = label) from its first moment to its last, so
  // its button shows "Merging…" etc. through every redraw. Keys match releases-ui.js keyOf(). ──
  async function withBusy(key, label, fn) {
    push({ busy: { ...(state.busy || {}), [key]: label } });
    try { return await fn(); } finally { const b = { ...(state.busy || {}) }; delete b[key]; push({ busy: b }); }
  }
  // the approvers team, re-read only when the cached copy is older than 5 min (re-reading first made every
  // action wait a round trip before anything showed)
  const ensureApprovers = async () => { if (!state.approvers || !state.approvers.loadedAt || Date.now() - state.approvers.loadedAt > 5 * 60 * 1000) await loadApprovers(); };

  // ── Managing a release in flight, one repo at a time (History card row actions) ──
  const LIVE_MS = 90 * 1000;
  let liveTimer = null;

  // ── Deploy ETA: each deploying repo against its workflow's last good run (step by step), and the time left
  // until a release is fully deployed (waves one after another). Local state only: nothing is written ──
  const ETA_MS = 15 * 1000, BASE_TTL_MS = 30 * 60 * 1000;
  const etaBase = new Map(); // repo|workflow → { at, wallMs, jobs } of its median recent good run
  // branch: the release's target — the same workflow on dev (terraform: plan only) is no measure of a prod run
  async function baseRun(repo, wf, branch) {
    const k = repo + '|' + wf + '|' + branch, c = etaBase.get(k);
    if (c && Date.now() - c.at < BASE_TTL_MS) return c;
    // the median of its last 5 good runs: one odd run (a first full upload, a cold cache) doesn't skew it
    const runs = await ghJson(['api', '-X', 'GET', `repos/${repo}/actions/workflows/${wf}/runs`, '-f', 'status=success', '-f', `branch=${branch}`, '-f', 'per_page=5']);
    const wall = (x) => Date.parse(x.updated_at) - Date.parse(x.run_started_at || x.created_at);
    const good = ((runs.data && runs.data.workflow_runs) || []).slice().sort((x, y) => wall(x) - wall(y));
    const run = good[Math.floor(good.length / 2)];
    let v = { at: Date.now(), wallMs: null, jobs: [] };
    if (run) {
      const j = await ghJson(['api', `repos/${repo}/actions/runs/${run.id}/jobs`]);
      v = { at: Date.now(), wallMs: wall(run), jobs: (j.data && j.data.jobs) || [] };
    }
    etaBase.set(k, v);
    return v;
  }
  async function liveRunId(r) {
    const id = r.deploy.runUrl && (r.deploy.runUrl.match(/runs\/(\d+)/) || [])[1];
    if (id) return id;
    const runs = await ghJson(['api', '-X', 'GET', `repos/${r.repo}/actions/workflows/${r.deploy.workflow}/runs`, '-f', `head_sha=${r.mergeSha}`, '-f', 'per_page=1']);
    const x = runs.data && runs.data.workflow_runs && runs.data.workflow_runs[0];
    return x && x.status !== 'completed' ? x.id : null;
  }
  const deploying = (r) => r.mergeSha && r.deploy && r.deploy.workflow && !['success', 'failure'].includes(r.deploy.state);
  async function updateEta() {
    if (limited() || !state.config) return;
    const ra = state.releaseAll;
    // releases being released now: Release all on it (here or on a teammate's), or a repo of it deploying
    const rels = ((state.history && state.history.items) || []).filter(m => inFlightRel(m)
      && (runHas(ra, m.id) || runHas(state.teamRun, m.id) || m.repos.some(deploying)));
    if (!rels.length) { if (state.deployEta) push({ deployEta: null }); return; }
    const out = {};
    for (const m of rels) {
      const repos = {};
      await Promise.all(m.repos.filter(r => r.mergeSha || !r.closed).map(async (r) => {
        const wf = r.deploy && r.deploy.workflow;
        if (!wf || ['success', 'failure'].includes(r.deploy.state)) { repos[r.label] = { s: 'done' }; return; } // deployed, failed, or by hand: not timed
        const base = await baseRun(r.repo, wf, r.target).catch(() => null), fullMs = base && base.wallMs;
        const id = r.mergeSha ? await liveRunId(r).catch(() => null) : null;
        if (!id) { repos[r.label] = { s: 'todo', fullMs }; return; } // not merged yet, or its deploy hasn't started
        const j = await ghJson(['api', `repos/${r.repo}/actions/runs/${id}/jobs`]);
        const p = runProgress((j.data && j.data.jobs) || [], base ? base.jobs : []);
        repos[r.label] = { s: 'running', pct: p.pct, step: p.step, fullMs, leftMs: p.leftMs };
      }));
      const waves = releaseWaves(state.config, m.repos.filter(r => repos[r.label])).map(w => w.map(r => repos[r.label]));
      out[m.id] = { repos, etaMs: releaseEtaMs(waves), at: Date.now() };
    }
    push({ deployEta: out });
  }
  const etaTimer = setInterval(() => { if (modalOpen || (state.releaseAll && state.releaseAll.running)) updateEta().catch(() => {}); }, ETA_MS);
  if (etaTimer.unref) etaTimer.unref();
  const prOf = (repo, n) => { for (const m of (state.history && state.history.items) || []) { const r = m.repos.find(x => x.repo === repo && x.pr.number === Number(n)); if (r) return { m, r }; } return null; };
  // Merge one release PR now (same gate as everything else: approvers' signatures, then GitHub's own rules)
  const shipNow = new Set(); // repo#n merged by hand from its row while Release all ran: the run doesn't merge it again
  async function mergeOne(repo, n) { return withBusy(`merge:${repo}#${n}`, 'Merging…', () => mergeOneNow(repo, n)); }
  async function mergeOneNow(repo, n) {
    await ensureApprovers();
    if (!state.approvers.isApprover) return send({ type: 'toast', text: 'Only release approvers can merge a release PR' });
    if (!versionOk()) return send({ type: 'toast', text: outdatedMsg() });
    const found = prOf(repo, n), label = found ? found.r.label : repo;
    await loadTeamRun().catch(() => {});
    if (state.teamRun) return send({ type: 'toast', text: `@${state.teamRun.by} is running Release all: let it finish (or ask them to stop it) before merging by hand` });
    send({ type: 'toast', text: `Checking ${found ? found.r.label : repo} #${n} can merge…` });
    // Release all running here doesn't block this: it ships now, out of its wave, and the run skips it (shipNow)
    const gate = await mergeGate(`https://github.com/${repo}/pull/${n}`);
    if (!gate.ok) return send({ type: 'toast', text: `${label}: ${gate.reason}` });
    const res = await ghJson(['api', '-X', 'PUT', `repos/${repo}/pulls/${n}/merge`, '-f', 'merge_method=merge']);
    if (apiErr(res)) return send({ type: 'toast', text: `${label}: GitHub refused the merge (${apiErr(res)})` });
    shipNow.add(repo.toLowerCase() + '#' + Number(n));
    // its row in the run: deploying now; the run's next wave waits for this deploy like its own (R.early)
    const inRun = run && [...run.rels.values()].find(R => R.items[label] && R.items[label].s === 'queued');
    if (inRun) markR(inRun, [label], { s: 'deploying' });
    send({ type: 'toast', text: `${label} merged — its deploy starts now` });
    await reconcileHistory().catch(() => {});
    refreshRun().catch(() => {});
    // watch its deploy like Release all would, and say how it went (here, and on every approver's
    // machine through the release record that reconcile writes)
    const wf = found && found.r.deploy && found.r.deploy.workflow, sha = res.data && res.data.sha;
    const watch = wf && sha ? waitDeploys([{ repo, label, deploy: wf, sha }]) : null;
    if (inRun) {
      inRun.early = (inRun.early || []).concat((watch || Promise.resolve(null)).then(bad => { if (run && run.rels.has(inRun.key)) markR(inRun, [label], { s: bad ? 'failed' : (wf ? 'deployed' : 'merged-hand') }); return bad ? { ...bad, label } : null; }).catch(() => null));
    }
    if (watch) watch.then((bad) => {
      if (notify) notify(bad ? `❌ ${label} deploy failed` : `✅ ${label} deployed`, bad ? bad.detail : 'Merged from the release card', bad ? bad.url : null, () => send({ type: 'releases', state, open: true }));
      reconcileHistory().catch(() => {});
    }).catch(() => {});
  }
  // Re-run the failed jobs of the deploy that shipped a release PR's merge
  async function rerunDeploy(repo, n) { return withBusy(`rerun:${repo}#${n}`, 'Re-running…', () => rerunNow(repo, n)); }
  async function rerunNow(repo, n) {
    const found = prOf(repo, n);
    const d = found && found.r.deploy, sha = found && found.r.mergeSha;
    if (!d || !d.workflow || !sha) return send({ type: 'toast', text: 'No CI deploy recorded for that merge' });
    const runs = await ghJson(['api', '-X', 'GET', `repos/${repo}/actions/workflows/${d.workflow}/runs`, '-f', `head_sha=${sha}`, '-f', 'per_page=1']);
    const run = runs.data && runs.data.workflow_runs && runs.data.workflow_runs[0];
    if (!run) return send({ type: 'toast', text: `${found.r.label}: no deploy run found for ${sha.slice(0, 7)}` });
    let res = await ghJson(['api', '-X', 'POST', `repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`]);
    // A run that failed before any job started (an invalid workflow) can't be retried: start a fresh one on the
    // branch, but only while the branch still points at the release's merge, so nothing newer ships with it.
    if (apiErr(res) && /cannot be retried|cannot be rerun/i.test(apiErr(res))) {
      const head = await ghJson(['api', `repos/${repo}/branches/${run.head_branch}`]);
      const at = head.data && head.data.commit && head.data.commit.sha;
      if (at !== sha) return send({ type: 'toast', text: `${found.r.label}: ${run.head_branch} moved past the release — deploy it from GitHub` });
      res = await ghJson(['api', '-X', 'POST', `repos/${repo}/actions/workflows/${d.workflow}/dispatches`, '-f', `ref=${run.head_branch}`]);
    }
    if (apiErr(res) && !/Unexpected end|JSON/i.test(apiErr(res))) return send({ type: 'toast', text: `${found.r.label}: ${apiErr(res)}` });
    send({ type: 'toast', text: `${found.r.label}: deploy re-running` });
  }
  // The PR panel's Fix (an agent that loops on the failing checks), for a release PR
  async function fixReleasePr(repo, n) {
    if (!fixPr) return send({ type: 'toast', text: 'Fix agents are not available here' });
    send({ type: 'toast', text: `Starting a fix agent for #${n}…` });
    const p = await ghJson(['api', `repos/${repo}/pulls/${n}`]);
    if (apiErr(p) || !p.data) return send({ type: 'toast', text: 'Fix: ' + (apiErr(p) || 'PR not found') });
    await fixPr({ repo, number: Number(n), url: p.data.html_url, headRef: p.data.head.ref, baseRef: p.data.base.ref, isCrossRepository: !!(p.data.head.repo && p.data.head.repo.full_name !== repo) });
  }

  // ── Release all: one run that can carry several releases (prod and alpha, say) side by side. Each release
  // keeps its own waves and its own outcome; a second Release all started mid-run joins it, its wave 1 going
  // out with the run's next wave. A failure stops only that release; Stop stops them all. ──
  let run = null; // { tick, pending, rels: Map(key → R) } while a run is going (in this process)
  const relKey = (id) => id || 'run';
  const relLabel = (R) => R.env !== 'prod' ? `${R.env} ` : '';
  // the run's state for the UI and teammates: overall line + each release's own (state.releaseAll.rels[key])
  const relsView = () => Object.fromEntries([...run.rels.values()].map(R => [R.key, { id: R.id, env: R.env, status: R.status, detail: R.detail || '', url: R.url || null,
    wave: R.stoppedAt || Math.max(0, Math.min(R.waves.length, run.tick - R.offset + 1)), waves: R.waves.length, items: R.items }]));
  const relProgress = (p = {}) => {
    const first = run.rels.values().next().value;
    progress({ ...p, rels: relsView(), items: first ? first.items : {}, waves: Math.max(0, ...[...run.rels.values()].map(R => R.offset + R.waves.length)) });
  };
  const markR = (R, labels, v) => { for (const l of labels) R.items[l] = { ...(R.items[l] || {}), ...v }; relProgress(); };
  const stopR = (R, detail, url) => { R.status = 'stopped'; R.detail = detail; R.url = url || null; R.stoppedAt = Math.max(1, Math.min(R.waves.length, run.tick - R.offset + 1)); relProgress(); };

  // What a release needs before its first merge: its open PRs, gates (signatures, conflicts), back-merges merged,
  // its waves (hand stops included). Returns the release, or why it can't go.
  async function prepareRel(id) {
    const listed = releaseItems(id);
    const live = await Promise.all(listed.map(it => ghJson(['api', `repos/${it.repo}/pulls/${it.pr.number}`])));
    const items = [], justMerged = [];
    // merged already (by hand on GitHub, or a stopped run) and still deploying: its deploy is waited for before the next wave
    const m = id && ((state.history && state.history.items) || []).find(x => x.id === id);
    for (const r of (m ? m.repos : []).filter(r => r.mergeSha && r.deploy && r.deploy.workflow && r.deploy.workflow !== 'manual' && !['success', 'failure'].includes(r.deploy.state) && Date.now() - Date.parse(r.mergedAt) < 3600e3))
      justMerged.push({ repo: r.repo, label: r.label, env: m.env || 'prod', source: r.source, target: r.target, pr: r.pr, deploy: r.deploy.workflow, sha: r.mergeSha });
    listed.forEach((it, i) => {
      const p = live[i].data;
      if (p && p.merged) { if (Date.now() - Date.parse(p.merged_at) < 3600e3 && it.deploy && it.deploy !== 'manual') justMerged.push({ ...it, sha: p.merge_commit_sha }); }
      else if (!(p && p.state === 'closed')) items.push(it);
    });
    if (!items.length) return 'Nothing open to release';
    // set aside what can't merge yet: a conflict the last check found, or a prod release still short of 2
    // signatures. An open back-merge is part of the release: it merges first, so the release PR carries the
    // target's hotfixes. Failing checks don't hold a repo back: GitHub's branch protection decides
    const memo = new Map(), skipped = [], go = [], backs = [];
    await Promise.all(items.map(async (it) => {
      const r = await ghJson(['api', '-X', 'GET', `repos/${it.repo}/pulls`, '-f', 'state=open', '-f', `base=${it.source}`, '-f', 'per_page=100']);
      const back = (Array.isArray(r.data) ? r.data : []).find(p => p.head && p.head.ref === it.target);
      const gate = await mergeGate(it.pr.url, memo);
      if (!gate.ok) return skipped.push({ ...it, why: gate.reason });
      go.push(it);
      if (back) backs.push({ it, back });
    }));
    // a blocked repo blocks the release: it doesn't start until every repo can go
    if (skipped.length) return `Can't release yet: ${skipped.map(x => `${x.label}${x.env !== 'prod' ? ' ' + x.env : ''}: ${x.why}`).join(' · ')}`;
    if (!go.length) return 'Nothing open to release';
    for (const { it, back } of backs) {
      progress({ detail: `merging the back-merge ${it.label} #${back.number}` });
      const res = await ghJson(['api', '-X', 'PUT', `repos/${it.repo}/pulls/${back.number}/merge`, '-f', 'merge_method=merge']);
      if (apiErr(res)) return `${it.label}: its back-merge #${back.number} didn't merge (${apiErr(res)}) — nothing else was merged`;
    }
    // hand-deployed repos named in releaseOrder are waves too: Release all pauses there until they're live
    // (seen through their `live` pin) or someone says they're deployed; the rest go in the end popup
    const hist = id && ((state.history && state.history.items) || []).find(x => x.id === id);
    const env = (hist && hist.env) || (go[0] && go[0].env) || 'prod';
    const man = ((hist ? hist.manual : state.releaseRun && state.releaseRun.manual) || []).map(x => ({ env, ...x, manual: true }));
    // and every other hand-deployed repo of these envs: one whose PR merges now, or whose branch has commits nobody
    // confirmed live (a stop asks only when its branch isn't live; one live at its head passes as "no changes")
    const allMan = man.concat(handRepos(state.config, [...new Set(go.map(x => x.env).concat(man.map(x => x.env)))], man));
    const inOrder = (m) => (state.config.releaseOrder || []).some(w => w.some(x => x === m.label || x.toLowerCase() === m.repo.toLowerCase()));
    const handWaves = allMan.filter(inOrder), handLater = allMan.filter(m => !inOrder(m));
    const waves = releaseWaves(state.config, go.concat(handWaves));
    const R = { id: id || null, key: relKey(id), env, waves, handWaves, handLater, justMerged, shipped: [], offset: 0, status: 'running', detail: '', items: {} };
    waves.forEach((w, i) => w.forEach(x => { R.items[x.label] = { s: x.manual ? 'hand' : 'queued', wave: i + 1 }; }));
    for (const x of justMerged) R.items[x.label] = { s: 'deploying' };
    return R;
  }

  // a release whose last wave is through: done, and what's still on people (hand deploys, merged PRs with no CI deploy)
  function finishRel(R) {
    if (R.status !== 'running') return;
    const handled = new Set(R.handWaves.map(x => x.label)); // asked in their wave already
    R.manualLeft = manualLeft(state.config, R.shipped.filter(x => !handled.has(x.label)), R.handLater, state.results && state.results.lives);
    R.status = 'done'; R.detail = 'every wave merged and deployed';
  }

  // flagGap's result plus the flag release preview: prod's missing flags drop the ones this release brings
  function withFlagPlan(gap, plan) {
    if (!plan) return gap;
    const out = { ...(gap || {}) };
    if (plan.error) out.releaseError = plan.error;
    else {
      out.release = summarize(plan);
      if (out.missing) out.missing = out.missing.filter(k => !out.release.new.includes(k));
    }
    return out;
  }
  const FLAG_LINE_RE = /^> 🚩 \*\*Feature flags with this release:\*\*[^\n]*\n\n/;

  // After a prod release is deployed: apply the flags it carries, when they are still what its PRs showed.
  // Anything else (no tokens, a different set, a failure) waits on the release card's Promote flags.
  function flagNote(id, note) {
    push({ flagPromo: { ...(state.flagPromo || {}), [id]: { ...note, at: Date.now() } } });
    persist();
  }
  function flagFail(id, e) {
    flagNote(id, { text: 'Flags not promoted: ' + ((e && e.message) || String(e)), tone: 'bad', act: 'promote' });
  }
  async function promoteFlags(R) {
    if (R.env !== 'prod' || R.status !== 'done' || !R.id) return;
    const m = ((state.history && state.history.items) || []).find(x => x.id === R.id);
    if (!m || (m.kind || 'release') !== 'release') return;
    let p;
    try { p = await flagRelease.preview(); } catch (e) { return flagFail(R.id, e); }
    if (!anyFlags(summarize(p))) return flagNote(R.id, { text: 'Flags: nothing to promote', tone: 'ok' });
    const opened = m.flags && m.flags.release;
    if (!opened || !sameSummary(opened, p)) return flagNote(R.id, { text: 'Flags changed since the release opened', tone: 'warn', act: 'promote', review: summarize(p) });
    await applyFlags(R.id, p);
  }
  async function applyFlags(id, p) {
    try {
      const r = await flagRelease.apply(p);
      const backup = path.join(runsDir(), `flags-before-${id}-${stamp()}.json`);
      fs.writeFileSync(backup, JSON.stringify(r.backup, null, 2));
      flagNote(id, { text: outcome(r), tone: r.failed.length || (r.blocked || []).length ? 'warn' : 'ok', act: r.failed.length ? 'promote' : null, backup });
    } catch (e) { flagFail(id, e); }
  }
  // the card's Promote flags: whatever dev and prod say now (the card showed it), applied at once
  async function promoteFlagsNow(id) {
    const p = await flagRelease.preview();
    if (!anyFlags(summarize(p)) && !(p.unchanged || []).length) return flagNote(id, { text: 'Flags: nothing to promote', tone: 'ok' });
    flagNote(id, { text: 'Promoting flags…', tone: 'run' });
    await applyFlags(id, p);
  }

  // pending non-prod releases opened within 30 min of release id: they go out in the same Release all
  function companions(id) {
    const items = (state.history && state.history.items) || [], m = id && items.find(x => x.id === id);
    if (!m) return [];
    const at = Date.parse(m.openedAt);
    return items.filter(x => x.id !== id && (x.env || 'prod') !== 'prod' && x.status === 'pending' && !x.cancelled
      && Math.abs(Date.parse(x.openedAt) - at) < 30 * 60e3);
  }
  // A Release all here that stopped because a PR needs an approval: ask the approvers for it (or give it, when I signed
  // the prod release it was opened with), and go on by itself once it's in. Read from the stopped run, so a restart keeps it.
  const APPROVAL_POLL_MS = 60 * 1000;
  const approvalTried = new Map(), approvalAsked = new Set(); // PR → approvals it had at the last try: each new one gets one more go
  let approvalAt = 0, approvalBusy = false;
  async function checkApprovals() {
    const ra = state.releaseAll;
    if (DEMO || approvalBusy || run || !ra || ra.running || !ra.rels || Date.now() - approvalAt < APPROVAL_POLL_MS || !versionOk()) return;
    const items = (state.history && state.history.items) || [], waits = [];
    for (const rel of Object.values(ra.rels)) {
      const m = rel.status === 'stopped' && rel.id && needsApproval(rel.detail) && items.find(x => x.id === rel.id && x.status === 'pending');
      if (m) for (const r of m.repos) if (!r.mergeSha && !r.closed && needsApproval((rel.items[r.label] || {}).why)) waits.push({ m, r });
    }
    if (!waits.length || !state.approvers || !state.approvers.isApprover) return;
    approvalBusy = true; approvalAt = Date.now();
    try {
      const login = (await whoAmI()).github, meL = String(login).toLowerCase();
      for (const { m, r } of waits) {
        const api = `repos/${r.repo}/pulls/${r.pr.number}`, key = r.repo + '#' + r.pr.number;
        const [p, rv] = await Promise.all([ghJson(['api', api]), ghJson(['api', '-X', 'GET', `${api}/reviews`, '-f', 'per_page=100'])]);
        if (apiErr(p) || apiErr(rv) || !p.data || p.data.state !== 'open') continue;
        const author = String(p.data.user.login).toLowerCase();
        let n = approvals(rv.data, author);
        if (!n && author !== meL && items.some(x => (x.env || 'prod') === 'prod' && signedRelease(x, login) && Math.abs(Date.parse(x.openedAt) - Date.parse(m.openedAt)) < 30 * 60e3)) {
          const ok = await ghJson(['api', '-X', 'POST', `${api}/reviews`, '--input', writeTmp({ event: 'APPROVE', commit_id: p.data.head.sha, body: 'Part of a release I signed.' })]);
          if (!apiErr(ok)) n = 1;
        }
        if (n > (approvalTried.get(key) || 0)) {
          approvalTried.set(key, n);
          send({ type: 'toast', text: `${r.label} is approved: ${m.env || 'prod'} release ${m.id} goes on` });
          return void releaseAll(m.id).catch(e => send({ type: 'toast', text: 'Release all failed: ' + (e.message || 'error') }));
        }
        if (!n && !approvalAsked.has(key)) {
          approvalAsked.add(key);
          const ask = memberLogins().filter(l => ![author, meL].includes(l.toLowerCase()));
          if (ask.length && !(p.data.requested_reviewers || []).length) await ghJson(['api', '-X', 'POST', `${api}/requested_reviewers`, '--input', writeTmp({ reviewers: ask })]);
        }
      }
    } finally { approvalBusy = false; }
  }
  async function releaseAll(id, force) {
    // a refusal before the run starts also clears the UI's optimistic "Starting…"
    const no = (text, lockBy) => { progress({ running: false, status: 'stopped', detail: text, lockBy: lockBy || null }); send({ type: 'toast', text }); };
    if (!versionOk()) return run ? send({ type: 'toast', text: outdatedMsg() }) : no(outdatedMsg());
    if (run) return joinRun(id);
    if (state.releaseAll && state.releaseAll.running && state.releaseAll.status !== 'checking') return send({ type: 'toast', text: 'Release all is already running' });
    releaseAllStop = false; // reset first, so a Stop pressed during the checks below counts
    const [lock, me] = await Promise.all([history.running().catch(() => null), whoAmI().then(w => w.github)]);
    if (!force && fresh(lock) && String(lock.by).toLowerCase() !== String(me).toLowerCase()) {
      return no(`Release all is running on @${lock.by}'s Overlord (wave ${lock.wave}/${lock.waves}) — one at a time`, lock.by);
    }
    // on screen from the first moment: the checks below read every PR and take a while
    progress({ running: true, lockBy: null, id: id || null, rels: null, status: 'checking', detail: 'reading the PRs, back-merges and signatures', wave: 0, waves: 0, merged: [], url: null, manualLeft: null });
    const R = await prepareRel(id);
    if (typeof R === 'string') return no(R);
    if (releaseAllStop) return no('Stopped by you before anything merged');
    // releases of other envs opened together with this one (prod + alpha from one "open release") go in the
    // same run, side by side from its first wave: one press ships both. Never a prod one pulled in by another env.
    const rels = new Map([[R.key, R]]);
    for (const c of companions(id)) {
      const C = await prepareRel(c.id).catch(e => e.message || 'error');
      if (C && typeof C !== 'string') { if (!rels.has(C.key)) rels.set(C.key, C); }
      else send({ type: 'toast', text: `${c.env} release ${c.id} isn't in this Release all: ${C || 'error'}` });
    }
    manualDone = false;
    run = { tick: 0, pending: 0, rels };
    relProgress({ running: true, id: id || null, wave: 0, merged: [], status: 'merging', detail: '', url: null });
    clearInterval(beatTimer); beatTimer = setInterval(() => shareRun(true), BEAT_MS);
    try {
      await runLoop();
    } finally {
      const all = [...run.rels.values()];
      const bad = all.find(R => R.status === 'stopped');
      const left = all.flatMap(R => R.manualLeft || []);
      // one release: its own words; several: each one's outcome (prod ✓ · alpha: backend deploy failed)
      const detail = all.length === 1 ? all[0].detail : all.map(R => R.status === 'done' ? `${R.env} ✓` : `${R.env}: ${R.detail}`).join(' · ');
      relProgress({ running: false, status: bad ? 'stopped' : 'done', detail, url: bad ? bad.url : null, manualLeft: left, manualWave: null, doneAt: Date.now() });
      send({ type: 'toast', text: bad ? `Release all: ${detail}` : 'Release all: every wave merged and deployed ✓' });
      run = null;
      clearInterval(beatTimer); clearTimeout(shareTimer);
      whoAmI().then(who => { const p = state.releaseAll || {};
        return history.setRunning({ running: false, by: who.github, beat: new Date().toISOString(), endedAt: new Date().toISOString(), id: p.id || null,
          wave: p.wave, waves: p.waves, status: p.status, detail: p.detail || '', merged: p.merged || [], rels: p.rels || null }); }).catch(() => {});
      reconcileHistory().catch(() => {});
      refresh();
    }
  }

  // Release all on another release while a run goes: it joins, its wave 1 with the run's next wave
  async function joinRun(id) {
    const key = relKey(id);
    const cur = run.rels.get(key);
    if (cur && cur.status === 'running') return send({ type: 'toast', text: 'That release is already in this Release all' });
    run.pending++;
    try {
      const R = await prepareRel(id);
      if (typeof R === 'string') return send({ type: 'toast', text: `Release ${id || ''} can't join: ${R}` });
      if (!run) return send({ type: 'toast', text: 'The run ended before it could join: press Release all again' });
      if (R.justMerged.length) { const bad = await waitDeploys(R.justMerged); if (bad) return send({ type: 'toast', text: `Release ${id || ''}: ${bad.detail}` }); }
      R.offset = run.tick + 1;
      for (const v of Object.values(R.items)) if (v.wave) v.wave += R.offset;
      run.rels.set(key, R);
      relProgress();
      send({ type: 'toast', text: `Release ${id || ''} joined: its first wave goes out with wave ${R.offset + 1}` });
    } finally { if (run) run.pending--; }
  }

  // Does repo `label`'s failure matter to what R still has to merge? Only if some of it comes later in the release order.
  function blocksLater(R, label) {
    const order = (state.config && state.config.releaseOrder) || [];
    const at = (x) => { const i = order.findIndex(w => w.some(k => k === x.label || (x.repo && k.toLowerCase() === x.repo.toLowerCase()))); return i < 0 ? order.length : i; };
    const failed = R.justMerged.find(x => x.label === label) || { label };
    return R.waves.flat().some(x => at(x) > at(failed));
  }
  async function runLoop() {
    // a release that merged minutes ago (a resume mid deploy-wait): its deploys first
    for (const R of run.rels.values()) if (R.justMerged.length) {
      progress({ status: 'deploying', detail: R.justMerged.map(x => x.label).join(', ') });
      // a failed deploy holds back only the waves that come after it in the release order: one in the last wave
      // (back-office) has nothing waiting on it, so the rest goes on and its row stays failed
      for (let pending = R.justMerged; pending.length;) {
        const bad = await waitDeploys(pending);
        if (!bad) { markR(R, pending.map(x => x.label), { s: 'deployed' }); break; }
        if (bad.label) markR(R, [bad.label], { s: 'failed' });
        if (!bad.label || blocksLater(R, bad.label)) { stopR(R, bad.detail, bad.url); break; }
        send({ type: 'toast', text: `${bad.label}: deploy failed — nothing waits on it, the release goes on` });
        pending = pending.filter(x => x.label !== bad.label);
      }
    }
    for (;;) {
      const rels = [...run.rels.values()];
      for (const R of rels) if (R.status === 'running' && run.tick - R.offset >= R.waves.length) {
        if (R.early && R.early.length) { const bad = (await Promise.all(R.early.splice(0))).find(Boolean); if (bad) { stopR(R, bad.detail, bad.url); continue; } } // shipped early: done once it's deployed
        finishRel(R);
        await promoteFlags(R);
      }
      const active = rels.filter(R => R.status === 'running' && run.tick >= R.offset);
      if (releaseAllStop) { for (const R of rels.filter(R => R.status === 'running')) stopR(R, 'Stopped by you'); return; }
      if (!rels.some(R => R.status === 'running')) {
        if (!run.pending) return;
        await new Promise(r => setTimeout(r, 1000)); continue; // a release is joining: wait for it
      }
      if (!active.length) { run.tick++; continue; }
      const slice = active.map(R => [R, R.waves[run.tick - R.offset]]);
      relProgress({ wave: run.tick + 1, status: 'merging', detail: slice.flatMap(([R, w]) => w.map(x => x.label + (R.env !== 'prod' ? ' ' + R.env : ''))).join(', ') });
      const merged = new Map(slice.map(([R]) => [R, []]));
      // a repo shipped early from its row (Ship now): this wave goes after its deploy, like after its own wave's
      for (const [R] of slice) if (R.early && R.early.length) {
        relProgress({ status: 'deploying', detail: 'shipped early: waiting for its deploy' });
        const bads = (await Promise.all(R.early.splice(0))).filter(Boolean);
        const stop = bads.find(b => blocksLater(R, b.label));
        if (stop) stopR(R, stop.detail, stop.url);
      }
      for (const [R, wave] of slice) {
        for (const it of wave.filter(x => !x.manual)) {
          if (releaseAllStop || R.status !== 'running') break;
          if (shipNow.has(it.repo.toLowerCase() + '#' + Number(it.pr.number))) { markR(R, [it.label], { s: 'merged' }); continue; } // shipped from its row already
          const gate = await mergeGate(it.pr.url);
          if (!gate.ok) { markR(R, [it.label], { s: 'held', why: gate.reason }); stopR(R, `${it.label}: ${gate.reason}`); break; }
          markR(R, [it.label], { s: 'merging' });
          let res = await ghJson(['api', '-X', 'PUT', `repos/${it.repo}/pulls/${it.pr.number}/merge`, '-f', 'merge_method=merge']), held = null;
          // a required check still running (a commit landed just now): wait for it, up to 30 min, then merge
          for (let t = Date.now(), ck; apiErr(res) && (ck = checkRunning(apiErr(res))) && Date.now() - t < 30 * 60e3 && !releaseAllStop && R.status === 'running';) {
            markR(R, [it.label], { s: 'merging', why: `waiting for ${ck}` });
            relProgress({ status: 'merging', detail: `${it.label}: waiting for ${ck}` });
            await new Promise(r => setTimeout(r, 30e3));
            const lp = gate.pauseApplies ? await livePause() : {}; // a pause set while it waited stops a prod PR (not alpha, not a rollback)
            if (lp.pause) { held = pauseText(lp.pause); break; }
            res = await ghJson(['api', '-X', 'PUT', `repos/${it.repo}/pulls/${it.pr.number}/merge`, '-f', 'merge_method=merge']);
          }
          if (held) { markR(R, [it.label], { s: 'held', why: held }); stopR(R, `${it.label}: ${held}`); break; }
          if (apiErr(res) && shipNow.has(it.repo.toLowerCase() + '#' + Number(it.pr.number))) { markR(R, [it.label], { s: 'merged' }); continue; } // shipped from its row meanwhile
          // refused = this release stops here: its later waves depend on this one
          if (apiErr(res)) { markR(R, [it.label], { s: 'held', why: `GitHub refused the merge: ${apiErr(res)}` }); stopR(R, `${it.label}: GitHub refused the merge (${apiErr(res)}) — nothing after it was merged`); break; }
          markR(R, [it.label], { s: it.deploy && it.deploy !== 'manual' ? 'merged' : 'merged-hand' });
          merged.get(R).push({ ...it, sha: res.data && res.data.sha });
          R.shipped.push(it);
          progress({ merged: (state.releaseAll.merged || []).concat(it.label + (it.env !== 'prod' ? ' ' + it.env : '')) });
        }
      }
      if (releaseAllStop) continue; // the top of the loop stops every release
      // then the wave's hand deploys, every release's at once (its PR merged just now, or its branch isn't confirmed live)
      const hand = slice.filter(([R]) => R.status === 'running').flatMap(([R, w]) => w.filter(x => x.manual).map(x => ({ ...x, R })));
      if (hand.length) {
        for (const x of hand) markR(x.R, [x.label], { s: 'hand-wait' });
        const r = await waitManual(hand);
        if (r) { for (const R of new Set(hand.map(x => x.R))) stopR(R, r); continue; }
        const lives = (state.results && state.results.lives) || {};
        for (const x of hand) {
          if (manualAsked.has(handKey(x))) { markR(x.R, [x.label], { s: 'hand-done' }); continue; }
          // nothing new since its last confirmed deploy: already live, nobody was asked
          const c = (lives[`${x.repo}|${x.env}`] || {}).confirmed;
          markR(x.R, [x.label], { s: 'hand-live', why: c ? `No commits since @${c.by} confirmed it live, ${new Date(c.at).toLocaleDateString()}` : 'No commits since its last deploy' });
        }
      }
      // wait for this wave's CI deploys, each release on its own: a failed deploy stops only its release
      const waits = slice.filter(([R]) => R.status === 'running').map(([R]) => [R, merged.get(R).filter(x => x.deploy && x.deploy !== 'manual' && x.sha)]).filter(([, w]) => w.length);
      if (waits.length) {
        relProgress({ status: 'deploying', detail: waits.flatMap(([, w]) => w.map(x => x.label)).join(', ') });
        for (const [R, w] of waits) markR(R, w.map(x => x.label), { s: 'deploying' });
        await Promise.all(waits.map(async ([R, w]) => {
          const bad = await waitDeploys(w, {
            onWait: (x, why) => markR(R, [x.label], { s: 'deploying', why: why || undefined }),
            onFail: (x) => markR(R, [x.label], { s: 'failed', why: '↻ Re-run it — the release carries on when it passes' }),
          });
          if (bad) { if (bad.label) markR(R, [bad.label], { s: 'failed' }); stopR(R, bad.detail, bad.url); }
          else markR(R, w.map(x => x.label), { s: 'deployed' });
        }));
      }
      run.tick++;
    }
  }

  // Oldest Overlord allowed to release/sign/merge (config minOverlord): older builds miss rules.
  const APP_VERSION = require('./package.json').version;
  const versionOk = () => versionAtLeast(APP_VERSION, state.config && state.config.minOverlord);
  const outdatedMsg = () => `Update Overlord to ${state.config.minOverlord} or later to release (this is ${APP_VERSION})`;

  const writeTmp = (payload) => { const p = path.join(runsDir(), `api-${stamp()}-${Math.random().toString(36).slice(2, 7)}.json`); fs.writeFileSync(p, JSON.stringify(payload)); return p; };

  // The config repo's local checkout (where the frontend's flag-gap check and a Fix agent work),
  // else the home dir.
  async function configCheckout() {
    // the config names the app repo whose clone runs the flag check and the Fix agents
    const home = state.config && state.config.checkout;
    if (home && findLocal) {
      const l = await findLocal(home, 'package.json', '');
      if (l) return path.dirname(l.path);
    }
    const src = parseSource(state.source);
    if (src && src.kind === 'file') return path.dirname(src.path);
    if (src && src.kind === 'gh' && findLocal) {
      const local = await findLocal(src.repo, src.path, src.ref);
      if (local) return local.path.slice(0, local.path.length - src.path.length).replace(/[\\/]+$/, '');
    }
    return os.homedir();
  }
  const runsDir = () => { const d = path.join(stateDir, 'release-runs'); fs.mkdirSync(d, { recursive: true }); return d; };
  const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');

  // Release button, deterministic: every PR of the plan opened/reused + back-merges + mergeable
  // and checks state, streamed into state.releaseRun row by row. No agent unless a row is
  // blocked and someone presses its Fix.
  // repos: only these (owner/name) — releasing one repo, e.g. a hotfix; none = every repo with changes
  // separate: start a release of its own even when one is pending (default: what's picked joins the pending one)
  // fetched once per app session (and again after 10 min): what the saved state holds may be from an older Overlord
  const branchesAt = new Map();
  async function branchesOf(repo) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo)) || Date.now() - (branchesAt.get(repo) || 0) < 10 * 60 * 1000) return;
    branchesAt.set(repo, Date.now());
    const names = [], [owner, name] = repo.split('/').map(x => JSON.stringify(x));
    // open PRs in one call (a per-branch associatedPullRequests made every page ~2.5s instead of ~1s)
    const pr = await ghGraphql(`query { repository(owner: ${owner}, name: ${name}) { pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { number headRefName baseRefName } } } }`);
    const prOf = new Map(((pr.data && pr.data.repository && pr.data.repository.pullRequests.nodes) || []).map(n => [n.headRefName, { n: n.number, base: n.baseRefName }]));
    let after = null;
    for (let page = 0; page < 10; page++) { // ponytail: up to 1000 branches; the box still takes any typed name
      const r = await ghGraphql(`query { repository(owner: ${JSON.stringify(repo.split('/')[0])}, name: ${JSON.stringify(repo.split('/')[1])}) { refs(refPrefix: "refs/heads/", first: 100${after ? `, after: ${JSON.stringify(after)}` : ''}, orderBy: { field: ALPHABETICAL, direction: ASC }) { nodes { name target { ... on Commit { committedDate author { name user { login } } } } } pageInfo { hasNextPage endCursor } } } }`);
      const refs = r.data && r.data.repository && r.data.repository.refs;
      if (!refs) { if (!names.length) branchesAt.delete(repo); break; } // failed: the next open retries
      // each with its last commit (when, by whom) and its open PR, for the picker's sortable branch table (1 point a page)
      names.push(...refs.nodes.map(n => { const c = n.target || {}, a = c.author || {};
        return { name: n.name, at: c.committedDate || null, by: (a.user && a.user.login) || a.name || '', pr: prOf.get(n.name) || null }; }));
      // each page shows as it lands; the table says more are coming
      push({ branches: { ...(state.branches || {}), [repo]: names.slice() }, branchesMore: { ...(state.branchesMore || {}), [repo]: refs.pageInfo.hasNextPage } });
      if (!refs.pageInfo.hasNextPage) break;
      after = refs.pageInfo.endCursor;
    }
    push({ branches: { ...(state.branches || {}), [repo]: names }, branchesMore: { ...(state.branchesMore || {}), [repo]: false } });
  }
  async function release(envs, repos, of, separate = false, sources = null, hotfix = false, pins = null) {
    if (state.busy && state.busy.release) return; // a double click
    return withBusy('release', 'Starting…', () => releaseNow(envs, repos, of, separate, sources, hotfix, pins));
  }
  // sources (the picker's Advanced mode): { 'owner/repo|env': branch } — release that repo into that env from
  // this branch instead of its usual source (a fix branched off prod, a branch someone prepared)
  // hotfix (the picker's Hotfix mode): prod only, every repo from its own fix branch, recorded as its own hotfix release
  // pins (the release candidate): { 'owner/repo': sha } — that repo's prod release ships this commit of its source
  async function releaseNow(envs, repos, of, separate, sources, hotfix = false, pins = null) {
    if (DEMO) { send({ type: 'toast', text: 'Demo mode: releases are off here. Use the release candidate card' }); return; }
    if (hotfix) {
      envs = ['prod']; separate = true;
      const need = (Array.isArray(repos) ? repos : []).filter(r => !(sources && sources[`${r}|prod`]));
      if (!repos || !repos.length || need.length) { send({ type: 'toast', text: need.length ? `A hotfix needs the fix branch of: ${need.join(', ')}` : 'Pick the repos the hotfix is in' }); return; }
    }
    const cfg = state.config;
    const targets = cfg ? releaseTargets(cfg) : [];
    envs = (Array.isArray(envs) ? envs : []).filter(e => targets.includes(e));
    if (!cfg || !envs.length) { send({ type: 'toast', text: 'Nothing to release: pick an environment first' }); return; }
    if (state.releaseRun && state.releaseRun.running) { send({ type: 'toast', text: 'A release is already running' }); return; }
    await ensureApprovers();
    if (!state.approvers.isApprover) { send({ type: 'toast', text: 'Only release approvers can release — see 👥 Approvers' }); return; }
    if (!versionOk()) { send({ type: 'toast', text: outdatedMsg() }); return; }
    const plan = releasePlan(cfg, envs);
    if (Array.isArray(repos) && repos.length) {
      const only = new Set(repos.map(r => String(r).toLowerCase()));
      plan.prs = plan.prs.filter(p => only.has(p.repo.toLowerCase()));
      plan.manual = plan.manual.filter(p => only.has(p.repo.toLowerCase()));
      if (!plan.prs.length) { send({ type: 'toast', text: 'None of the picked repos has a release PR to open for those environments' }); return; }
      // a separate release can't take a repo whose release PR already sits in a pending release (it would just join it)
      const inOther = [];
      for (const m of (state.history && state.history.items) || []) {
        if (!separate || hotfix || m.status !== 'pending' || !envs.includes(m.env || 'prod')) continue; // a hotfix PR comes from its own branch: no clash
        const open = m.repos.filter(r => !r.mergeSha && !r.closed);
        for (const r of open) if (only.has(r.repo.toLowerCase()) && open.some(x => !only.has(x.repo.toLowerCase()))) inOther.push(`${r.label} (release ${m.id})`);
      }
      if (inOther.length) { send({ type: 'toast', text: `Already in a pending release with other repos: ${inOther.join(', ')}. Ship it from that release's row (Merge), or cancel that release first` }); return; }
    }
    if (sources && typeof sources === 'object') {
      const bad = Object.values(sources).filter(b => !SAFE_REF_RE.test(String(b)));
      if (bad.length) { send({ type: 'toast', text: `Not a branch name: ${bad.join(', ')}` }); return; }
      plan.prs = plan.prs.map(p => { const b = sources[`${p.repo}|${p.env}`]; return b && b !== p.source ? { ...p, source: b, customSource: p.source } : p; });
      const same = plan.prs.filter(p => p.source === p.target);
      if (same.length) { send({ type: 'toast', text: `Can't release a branch into itself: ${same.map(p => `${p.label} ${p.source}`).join(', ')}` }); return; }
    }
    if (pins) {
      const gradedFrom = Object.fromEntries(releasePlan(cfg, ['prod']).prs.map(p => [p.repo, p.source]));
      plan.prs = plan.prs.map(p => (pins[p.repo] && (p.env === 'prod' || p.source === gradedFrom[p.repo]) ? { ...p, pinSha: pins[p.repo] } : p));
    }
    const run = { ...(Array.isArray(repos) && repos.length ? { scope: { repos: plan.prs.map(p => p.label).filter((v, i, a) => a.indexOf(v) === i), of: Number(of) || null } } : {}), envs, startedAt: Date.now(), running: true, rows: plan.prs.map(p => ({ ...p, running: true })), manual: plan.manual, flags: null };
    push({ releaseRun: run });
    const cwd = await configCheckout();
    // ponytail: the local flag-gap.cjs check is gone (it read prod's Mongo from a laptop, and prod.json no longer has it); the preview below covers prod
    const flags = Promise.resolve(null);
    // the flags this release carries (every active dev flag), diffed against prod: shown now, applied by Release all
    const flagPlan = envs.includes('prod') && !hotfix ? flagRelease.preview().catch(e => ({ error: e.message })) : Promise.resolve(null);
    let n = 0;
    const writeJson = (payload) => { const p = path.join(runsDir(), `pr-${stamp()}-${n++}.json`); fs.writeFileSync(p, JSON.stringify(payload)); return p; };
    const onRow = (i, row) => { run.rows[i] = { ...row }; push({ releaseRun: { ...run } }); };
    const members = memberLogins(), who = await whoAmI();
    const prs = plan.prs.map(p => p.env === 'prod' ? { ...p, members, opener: { login: who.github, clickup: who.clickup } } : p);
    await runRelease(ghJson, prs, { writeJson, onRow });
    // a fix branch that changes the dbschemas prod runs: what the rest of prod runs (it keeps reading the same data)
    const bumps = run.rows.filter(r => r.dbschemas && r.dbschemas.bump);
    if (bumps.length) {
      const here = new Set(run.rows.map(r => r.repo));
      const others = (cfg.repos || []).filter(r => r.branches && r.branches.prod && !here.has(r.repo)).map(r => ({ repo: r.repo, label: r.label, target: r.branches.prod }));
      const prodRepos = await prodDbschemas(ghJson, others, bumps[0].dbschemas.latest).catch(() => null);
      for (const r of bumps) r.dbschemas = { ...r.dbschemas, prodRepos };
      push({ releaseRun: { ...run } });
    }
    run.flags = withFlagPlan(await flags, await flagPlan);
    // the flags this release carries, at the top of every open prod release PR (replacing an earlier line)
    if (run.flags && run.flags.release) {
      const line = prLine(run.flags.release);
      await Promise.all(run.rows.filter(r => r.env === 'prod' && r.pr && !r.merged && !r.closed).map(async (r) => {
        const cur = r.body != null ? { data: { body: r.body } } : await ghJson(['api', `repos/${r.repo}/pulls/${r.pr.number}`]);
        if (cur.error) return;
        const old = (cur.data && cur.data.body) || '';
        const body = line + old.replace(FLAG_LINE_RE, '');
        if (body === old) return;
        r.body = body;
        await ghJson(['api', '-X', 'PATCH', `repos/${r.repo}/pulls/${r.pr.number}`, '--input', writeJson({ body })]);
      }));
    }
    // missing prod flags: say so at the top of every open prod release PR (opened now or in an
    // earlier run), once — a PR that already carries the warning is left alone
    if (run.flags && run.flags.missing && run.flags.missing.length) {
      const warn = `> ⚠ **Seed before merging:** prod is missing the feature flag${run.flags.missing.length === 1 ? '' : 's'} ${run.flags.missing.map(k => '\`' + k + '\`').join(', ')}. `
        + 'Dry run first: `cd C:/Work/back-office && node server/scripts/syncFlagCatalog.js --only <Key> --allow-prod`, then `--apply`.\n\n';
      await Promise.all(run.rows.filter(r => r.env === 'prod' && r.pr && !r.merged && !r.closed).map(async (r) => {
        const cur = r.body != null ? { data: { body: r.body } } : await ghJson(['api', `repos/${r.repo}/pulls/${r.pr.number}`]);
        const body = (cur.data && cur.data.body) || '';
        if (cur.error || body.includes('Seed before merging')) return;
        await ghJson(['api', '-X', 'PATCH', `repos/${r.repo}/pulls/${r.pr.number}`, '--input', writeJson({ body: warn + body })]);
      }));
    }
    // a prod release PR I opened elsewhere (or before sign-off existed) gets my opener line now,
    // so it carries my signature's ClickUp id like one Overlord opened
    // ask the other approvers to review every open prod release PR: GitHub notifies them right away
    // (mail, mobile), and each one's Overlord sees the request within a sign ping (releasePeriods). People, not the
    // team: requesting a team needs the team to have access to every repo, people already do.
    const others = members.filter(m => m.toLowerCase() !== String(who.github).toLowerCase());
    if (others.length) await Promise.all(run.rows.filter(r => r.env === 'prod' && r.pr && !r.merged && !r.closed).map(r =>
      ghJson(['api', '-X', 'POST', `repos/${r.repo}/pulls/${r.pr.number}/requested_reviewers`, '--input', writeJson({ reviewers: others })])));
    await Promise.all(run.rows.filter(r => r.env === 'prod' && r.pr && !r.merged && !r.closed).map(r => stampOpener(r.repo, r.pr.number, who)));
    run.running = false;
    for (const r of run.rows) delete r.body; // only needed for that patch
    push({ releaseRun: { ...stampSignoff(run) } });
    persist();
    recheck(run);
    // the shared record: this release's manifest in <org>/release-manifests
    const lives = (state.results && state.results.lives) || {};
    shareHealth(run);
    await history.recordRun(run, { joinPending: !separate, kind: hotfix ? 'hotfix' : 'release', opener: { login: who.github, clickup: who.clickup }, flags: run.flags,
      manual: run.manual.map(m => ({ ...m, live: lives[`${m.repo}|${m.env}`] && !lives[`${m.repo}|${m.env}`].error
        ? { sha: lives[`${m.repo}|${m.env}`].sha, behind: lives[`${m.repo}|${m.env}`].behind } : null })) }).catch(e => send({ type: 'toast', text: 'Release manifest: ' + e.message }));
    const blocked = run.rows.filter(r => r.status === 'blocked' || r.status === 'error').length;
    const opened = run.rows.filter(r => r.pr && !r.reused).length;
    send({ type: 'toast', text: `Release ${envs.join(' + ')}: ${opened} PR${opened === 1 ? '' : 's'} opened${blocked ? `, ${blocked} blocked` : ''}` });
  }

  // After a run: a fresh PR's own checks only start once it exists, so re-read every open row
  // each minute until nothing is pending or unknown (or half an hour passes, or a new run starts).
  let recheckTimer = null;
  // re-read these [row, index] pairs of a run (state, checks, sign-off) and publish
  // full: back-merge and dbschemas too (a button press, or the source branch moved under a blocked row)
  async function recheckRows(cur, pairs, full = false) {
    const members = (r) => r.env === 'prod' ? memberLogins() : null;
    const light = await Promise.all(pairs.map(async ([r, i]) => {
      if (!r.pr) return [r, i]; // errored before its PR: only the full re-check (a retry of the Release step) helps
      const h = await prHealth(ghJson, r.repo, r.pr.number, r.target, undefined, members(r));
      const row = { ...r, ...h };
      row.status = rowStatus(row);
      cur.rows[i] = row;
      // a conflicting back-merge lives on its own PR: the release PR's head never moves when it's resolved, so read it again
      const backBlocked = row.backMerge && row.backMerge.conflict;
      return full || (row.status === 'blocked' && !row.closed && (backBlocked || (h.headSha && r.headSha && h.headSha !== r.headSha))) ? [row, i] : null;
    }));
    const deep = light.filter(Boolean);
    if (deep.length) (await recheckRelease(ghJson, deep.map(([r]) => ({ ...r, members: members(r) })), { writeJson: writeTmp })).forEach((row, k) => { cur.rows[deep[k][1]] = row; });
    push({ releaseRun: { ...stampSignoff(cur), checkedAt: Date.now() } });
    persist();
    shareHealth(cur);
  }
  // what the run found per prod PR (checks, conflicts, back-merges, dbschemas) goes into the release
  // record, so teammates see it in History, not just the machine that clicked Release
  let healthTimer = null;
  function shareHealth(run) {
    clearTimeout(healthTimer);
    healthTimer = setTimeout(() => history.recordHealth(run.rows).catch(() => {}), 3000);
    fixBlockedRows(run).catch(() => {});
  }
  // a release PR that settles blocked gets an agent before anyone signs (release-fix.js); approvers only, and the
  // tries are kept per run so a fix that did not hold gets one more go, not a loop
  async function fixBlockedRows(run) {
    if (DEMO || !startAgent || run.running || !state.approvers || !state.approvers.isApprover) return;
    const runKey = String(run.startedAt), tries = state.releaseFixTries || {};
    const rows = releaseFix.rowsToFix(run.rows, runKey, tries);
    if (!rows.length) return;
    // count the try before the await: two re-checks landing together started two agents on the same blocker
    const next = { ...tries };
    for (const r of rows) next[`${runKey}|${r.repo}`] = (next[`${runKey}|${r.repo}`] || 0) + 1;
    push({ releaseFixTries: next }); persist();
    const cwd = await configCheckout();
    const file = path.join(runsDir(), `release-fix-${runKey}-${Date.now()}.md`);
    fs.writeFileSync(file, releaseFix.briefFor(rows, { snapshotRef, workRoot: path.dirname(cwd).replace(/\\/g, '/') }));
    startAgent(cwd, 'Read and follow ' + file.replace(/\\/g, '/'));
    send({ type: 'toast', text: `Fixing ${rows.map(r => r.label || r.repo).join(', ')} before signing` });
  }
  // opening Releases: the last run's rows can be hours old (PRs closed/merged/re-signed on GitHub since)
  async function refreshRun() {
    const cur = state.releaseRun;
    if (!cur || cur.running) return;
    const open = cur.rows.map((r, i) => [r, i]).filter(([r]) => r.pr && !r.merged && !r.closed);
    if (open.length) await recheckRows(cur, open);
    const prs = state.releaseRun && state.releaseRun.rows.filter(r => r.pr);
    if (prs && prs.length && prs.every(r => r.closed && !r.merged)) { push({ releaseRun: null }); persist(); } // called off
  }
  // Re-check button: this machine's run if it has one, else the release's record (any teammate can press it)
  async function recheckAll(id) {
    const cur = state.releaseRun;
    const open = cur && !cur.running ? cur.rows.map((r, i) => [r, i]).filter(([r]) => (r.pr && !r.merged && !r.closed) || (r.error && !r.pr)) : [];
    if (open.length) { await recheckRows(cur, open, true); recheck(state.releaseRun); return; }
    const m = id && state.history && (state.history.items || []).find(x => x.id === id);
    if (!m) return;
    const env = m.env || 'prod', members = env === 'prod' ? memberLogins() : null;
    const rows = m.repos.filter(r => r.pr && !r.mergeSha && !r.closed)
      .map(r => ({ repo: r.repo, label: r.label, source: r.source, target: r.target, env, deploy: r.deploy && r.deploy.workflow, pr: r.pr, members }));
    if (rows.length) { await history.recordHealth(await recheckRelease(ghJson, rows, { writeJson: writeTmp })); await history.load(); }
  }
  function recheck(run) {
    clearTimeout(recheckTimer);
    const unsigned = (r) => { const s = (state.releaseRun || run).signoff; return r.env === 'prod' && s && !s.ok; };
    // a blocked row stays watched: a fix pushed to its source branch re-checks it in full
    const settled = (r) => !r.pr || r.merged || r.closed || (r.checks !== 'pending' && r.checks !== 'none' && r.conflict !== null && !unsigned(r) && r.status !== 'blocked');
    const tick = async () => {
      if (state.releaseRun !== run && (!state.releaseRun || state.releaseRun.startedAt !== run.startedAt)) return;
      const cur = state.releaseRun;
      const open = cur.rows.map((r, i) => [r, i]).filter(([r]) => !settled(r));
      const signing = cur.rows.some(r => !r.merged && !r.closed && unsigned(r));
      if (!open.length || Date.now() - cur.startedAt > (signing ? SIGN_WATCH_MS : RECHECK_FOR_MS)) return;
      await recheckRows(cur, open);
      recheckTimer = setTimeout(tick, signing ? SIGN_POLL_MS : RECHECK_MS);
      if (recheckTimer.unref) recheckTimer.unref();
    };
    recheckTimer = setTimeout(tick, RECHECK_MS);
    if (recheckTimer.unref) recheckTimer.unref();
  }


  // Fix all: one agent for every blocked row of the last run.
  // i = one row (its own Fix button); none = every blocked row (Fix all)
  async function fixAll(i) {
    const all = (state.releaseRun && state.releaseRun.rows) || [];
    const rows = (Number.isInteger(i) ? [all[i]] : all).filter(r => r && (r.status === 'blocked' || r.status === 'error'));
    if (!rows.length) return send({ type: 'toast', text: 'Nothing blocked to fix' });
    send({ type: 'toast', text: `Starting a fix agent for ${rows.map(r => r.label).join(', ')}…` });
    const p = path.join(runsDir(), `fix-release-${stamp()}.md`);
    fs.writeFileSync(p, releaseFixBrief({ rows, configSource: state.source }));
    const prompt = `Unblock the release: ${rows.length} blocked. Read and follow ${p.replace(/\\/g, '/')} and end with its report table.`;
    startAgent(await configCheckout(), prompt.replace(/[^\w\s.,:/#@()'=+-]/g, '').replace(/\s+/g, ' '));
  }

  function handle(msg) {
    switch (msg && msg.type) {
      case 'releasesOpen':
        send({ type: 'releases', state });
        // while it's open and a release is in flight, keep it current (merges/deploys made anywhere)
        modalOpen = true; clearInterval(liveTimer);
        liveTimer = setInterval(() => { if (!limited() && modalOpen && ((state.history && state.history.items) || []).some(inFlightRel)) reconcileHistory().catch(() => {}); }, LIVE_MS);
        if (liveTimer.unref) liveTimer.unref();
        loadApprovers().then(refreshRun).catch(() => {});
        loadTeamRun().catch(() => {});
        updateEta().catch(() => {});
        // closed, the loop ran slow: catch up now if what's on screen is older than the open cadence allows,
        // and poll deploys at the open cadence from here
        if (!state.updatedAt || Date.now() - state.updatedAt > periods().refresh) refresh();
        else if (state.results) armDeploys();
        return true;
      case 'releasesStrayFix': strayFix(msg.repo, msg.number, msg.how).catch(e => send({ type: 'toast', text: 'Failed: ' + e.message })); return true;
      case 'releasesClose': modalOpen = false; clearInterval(liveTimer); return true;
      case 'releasesMergeOne': mergeOne(msg.repo, msg.number).catch(e => send({ type: 'toast', text: 'Merge failed: ' + e.message })); return true;
      case 'releasesRerunDeploy': rerunDeploy(msg.repo, msg.number).catch(e => send({ type: 'toast', text: 'Re-run failed: ' + e.message })); return true;
      case 'releasesFixPr': fixReleasePr(msg.repo, msg.number).catch(e => send({ type: 'toast', text: 'Fix failed: ' + e.message })); return true;
      case 'releasesConfirmHand': {
        const r = (state.config.repos || []).find(x => x.repo === msg.repo);
        if (!r || !r.branches || !r.branches[msg.env]) { send({ type: 'toast', text: `${msg.label || msg.repo}: no ${msg.env} branch in the release config` }); return true; }
        confirmDeployed([{ repo: r.repo, env: msg.env, branch: r.branches[msg.env], label: msg.label || r.repo }], 'hand:' + r.repo)
          .then(() => send({ type: 'toast', text: `${msg.label}: recorded as deployed` })).catch(e => send({ type: 'toast', text: 'Confirm failed: ' + e.message }));
        return true;
      }
      case 'releasesState': send({ type: 'releases', state }); return true; // a (re)loaded page: what the PR panel's holds need, now
      case 'releasesRefresh': refresh(); return true;
      case 'releasesRc': refreshRc(true).catch(e => push({ rc: { ...(state.rc || {}), loading: false, error: e.message } })); return true;
      case 'releasesRcFix': fixBlockers().catch(e => send({ type: 'toast', text: 'Fix blockers failed: ' + e.message })); return true;
      case 'releasesRcMerge': mergeAndRerun().catch(e => send({ type: 'toast', text: 'Merge & re-run failed: ' + e.message })); return true;
      case 'releasesRcRelease': releaseRc().catch(e => { if (state.releaseRun) push({ releaseRun: { ...state.releaseRun, running: false } }); send({ type: 'toast', text: 'Release failed: ' + (e.message || 'error') }); }); return true;
      case 'releasesPromoteFlags': promoteFlagsNow(String(msg.id)).catch(e => flagFail(String(msg.id), e)); return true;
      case 'holdSet': setHold(msg.repo, msg.branch, msg.note).catch(e => send({ type: 'toast', text: 'Hold failed: ' + e.message })); return true;
      // the bar shows the outcome: a failure as pauseErr (inline, its form kept), a success as the new relPause
      case 'relPauseSet': setPause(msg.until || null, msg.note).then(() => push({ pauseErr: null }), async (e) => { await livePause().catch(() => {}); push({ pauseErr: { text: e.message, at: Date.now() } }); }); return true;
      case 'relPauseLift': liftPause(msg.seenAt || null).then(() => push({ pauseErr: null }), e => push({ pauseErr: { text: e.message, at: Date.now() } })); return true;
      case 'holdLift': liftHold(String(msg.id)).catch(e => send({ type: 'toast', text: 'Lift failed: ' + e.message })); return true;
      // the picker's branch boxes: a repo's branches (cached for the session)
      case 'releasesBranches': branchesOf(msg.repo).catch(() => {}); return true;
      case 'releasesRelease': release(msg.envs, msg.repos, msg.of, !!msg.separate, msg.sources || null, !!msg.hotfix).catch(e => { if (state.releaseRun) push({ releaseRun: { ...state.releaseRun, running: false } }); send({ type: 'toast', text: 'Release failed: ' + (e.message || 'error') }); }); return true;
      case 'releasesFix': fixAll(msg.i).catch(e => send({ type: 'toast', text: 'Fix failed: ' + (e.message || 'error') })); return true;
      case 'releasesApprovers': loadApprovers().catch(e => push({ approvers: { ...(state.approvers || {}), error: e.message } })); return true;
      case 'releasesApproversEdit': approversEdit(msg.kind, msg.login).catch(e => send({ type: 'toast', text: 'Approvers: ' + e.message })); return true;
      case 'releasesSign': signRelease(msg.lateId).catch(e => send({ type: 'toast', text: 'Sign failed: ' + (e.message || 'error') })); return true;
      case 'releasesMerge': releaseAll(null, !!msg.force).catch(e => send({ type: 'toast', text: 'Release all failed: ' + (e.message || 'error') })); return true;
      case 'releasesReleaseAllStop': releaseAllStop = true; if (manualWake) manualWake(); if (state.releaseAll && state.releaseAll.running) progress({ detail: 'stopping after the current step…', stopping: true }); return true;
      case 'releasesManualDone': manualDone = true; if (manualWake) manualWake(); return true;
      case 'releasesManualConfirm': { // the end popup's "Deployed"
        const left = (state.releaseAll && state.releaseAll.manualLeft) || [];
        confirmDeployed(left).then(() => progress({ manualLeft: [] })).catch(e => send({ type: 'toast', text: 'Confirm deploy: ' + e.message }));
        return true;
      }
      case 'releasesFixDeploy': { // Fix on a failed deploy cell: same agent as the Actions list's Fix
        const d = state.results && state.results.deploys && state.results.deploys[msg.key];
        if (d && fixRun) fixRun(d).catch(e => send({ type: 'toast', text: 'Fix failed: ' + (e.message || 'error') }));
        return true;
      }
      case 'releasesHistory': history.load().then(() => reconcileHistory()).catch(e => push({ history: { error: e.message, items: [] } })); return true;
      case 'releasesRollback': withBusy('rollback:' + msg.id, 'Opening rollback PRs…', () => history.rollback(msg.id, msg.skip || [])).catch(e => send({ type: 'toast', text: 'Rollback failed: ' + e.message })); return true;
      case 'releasesImport': withBusy('import', 'Importing past releases…', () => history.importPast(state.config ? releasePlan(state.config, ['prod']).prs : [])).then(() => reconcileHistory()).catch(e => send({ type: 'toast', text: 'Import failed: ' + e.message })); return true;
      // Release all for a release while another release's run is going: it joins that run
      case 'releasesQueueAll':
        releaseAll(msg.id).catch(e => send({ type: 'toast', text: 'Release all failed: ' + e.message })); // running: it joins the run
        return true;
      case 'releasesMergeRelease': releaseAll(msg.id, !!msg.force).catch(e => send({ type: 'toast', text: 'Release all failed: ' + e.message })); return true;
      case 'releasesCancel': cancelRelease(msg.id).catch(e => send({ type: 'toast', text: 'Cancel failed: ' + e.message })); return true;
      case 'releasesRecheck': withBusy('recheck', 'Re-checking…', () => recheckAll(msg.id)); return true;
      case 'releasesClearRun': clearTimeout(recheckTimer); push({ releaseRun: null }); persist(); return true;
      case 'releasesSetSource': {
        const source = String(msg.source || '').trim() || DEFAULT_SOURCE;
        push({ source, grid: null, problems: null, error: null, updatedAt: null, config: null, results: null });
        persist();
        refresh();
        return true;
      }
      default: return false;
    }
  }

  const standaloneRepo = (repo) => !!(state.config && (state.config.repos || []).find(x => x.repo.toLowerCase() === String(repo).toLowerCase() && x.standalone));
  // ── PRs into prod opened outside the release flow (a feature branch straight into main, an agent's PR):
  // listed on the Releases board for everyone, approvers told once, and one click puts each right ──
  let strayTold = new Set(), straySeeded = false; // the first scan only learns what's already open
  // Every PR into prod is a release. One GraphQL call lists, per prod branch, its open PRs and the last few
  // merged ones. An open PR with no release yet is adopted (after 2 min, so two approvers' Overlords don't both
  // adopt it): a release PR (from the release source) joins the pending prod release or starts one; any other
  // PR (a feature/agent branch) becomes its own 'hotfix' release that needs its own 2 signatures. A PR merged
  // in the last day with no release is recorded after the fact. Signers learn of each through the usual sign
  // prompt; the ones not adopted yet show on the Board meanwhile.
  const ADOPT_AFTER_MS = 2 * 60 * 1000;
  async function scanStray() {
    if (!state.config || limited()) return;
    const steps = releasePlan(state.config, ['prod']).prs;
    if (!steps.length) return;
    const q = steps.map((p, i) => { const [o, n] = p.repo.split('/'); return `s${i}: repository(owner: ${JSON.stringify(o)}, name: ${JSON.stringify(n)}) { `
      + `open: pullRequests(baseRefName: ${JSON.stringify(p.target)}, states: OPEN, first: 30) { nodes { number url title body createdAt isDraft headRefName author { login } commits { totalCount } } } `
      + `merged: pullRequests(baseRefName: ${JSON.stringify(p.target)}, states: MERGED, first: 5, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { number url title body mergedAt headRefName author { login } mergeCommit { oid } } } }`; }).join(' ');
    const res = await ghGraphql(`query { ${q} }`);
    if (!res.data) return;
    const ap = state.approvers && state.approvers.isApprover;
    const out = [], joinRel = [], hotfixes = [], after = [];
    steps.forEach((p, i) => {
      const node = res.data['s' + i];
      if (!node) return;
      const solo = standaloneRepo(p.repo);
      for (const x of node.open.nodes) {
        if (solo || ROLLBACK_HEAD.test(x.headRefName) || releaseIdOf(x.body)) continue; // standalone (its own review flow), a rollback, or already a release
        const row = { ...p, env: 'prod', pr: { number: x.number, url: x.url }, author: x.author && x.author.login, title: x.title, head: x.headRefName, commits: x.commits.totalCount };
        out.push({ repo: p.repo, label: p.label, number: x.number, url: x.url, title: x.title, head: x.headRefName, base: p.target, source: p.source, author: row.author, createdAt: x.createdAt });
        if (!ap || Date.now() - Date.parse(x.createdAt) < ADOPT_AFTER_MS) continue;
        (isReleaseHead(x.headRefName, p) ? joinRel : hotfixes).push(row);
      }
      for (const x of node.merged.nodes) {
        if (!ap || !x.mergedAt || Date.now() - Date.parse(x.mergedAt) > 86400e3 || releaseIdOf(x.body) || ROLLBACK_HEAD.test(x.headRefName)) continue;
        after.push({ ...p, env: 'prod', pr: { number: x.number, url: x.url }, mergeSha: x.mergeCommit && x.mergeCommit.oid, mergedAt: x.mergedAt, author: x.author && x.author.login, hotfix: !isReleaseHead(x.headRefName, p), standalone: solo });
      }
    });
    push({ strayPrs: out.filter(x => Date.now() - Date.parse(x.createdAt) < ADOPT_AFTER_MS || !ap) });
    const told = [];
    if (joinRel.length) {
      const id = await history.recordRun({ rows: joinRel }, { opener: { login: joinRel[0].author, clickup: null }, manual: [], flags: null, joinPending: true }).catch(() => null);
      if (id) told.push(`${joinRel.map(x => `${x.label} #${x.pr.number}`).join(', ')} → release ${id}`);
    }
    for (const h of hotfixes) {
      // how far its branch strays from the release source: commits it would drag into dev if retargeted there
      const cmp = await ghJson(['api', `repos/${h.repo}/compare/${h.source}...${h.head}`]).catch(() => ({}));
      const extra = cmp.data && cmp.data.ahead_by != null ? Math.max(0, cmp.data.ahead_by - (h.commits || 0)) : null;
      const id = await history.recordRun({ rows: [{ ...h, extraFromTarget: extra }] }, { opener: { login: h.author, clickup: null }, manual: [], flags: null, kind: 'hotfix' }).catch(() => null);
      if (id) told.push(`hotfix ${h.label} #${h.pr.number} (${h.head} → ${h.target}) → release ${id}`);
    }
    if (after.length) {
      const withSigners = await Promise.all(after.map(async (r) => { const so = await signoffOf(r.repo, r.pr.number); return { ...r, signers: so.error ? [] : so.signers.map(x => x.login) }; }));
      for (const r of withSigners) {
        const id = await history.recordMerged([r], { login: r.author, clickup: null }).catch(() => null);
        if (id && !r.standalone) told.push(`${r.label} #${r.pr.number} was merged outside Overlord → recorded as release ${id}${r.signers.length < 2 ? ' (unsigned)' : ''}`);
      }
    }
    if (told.length) {
      send({ type: 'toast', text: 'Into prod: ' + told.join(' · ') });
      if (notify) notify('🚀 A change into prod became a release', told.join('\n'), null, () => send({ type: 'releases', state, open: true, tab: 'history' }));
      await history.load().catch(() => {});
      checkToSign().catch(() => {}); // the signers' prompt
    }
  }
  // Retarget a stray prod PR to the release source (feature work ships with the next release), or close it
  async function strayFix(repo, n, how) { return withBusy(`stray:${repo}#${n}`, how === 'close' ? 'Closing…' : 'Retargeting…', () => strayFixNow(repo, n, how)); }
  async function strayFixNow(repo, n, how) {
    await ensureApprovers();
    if (!state.approvers.isApprover) return send({ type: 'toast', text: 'Only release approvers can do that' });
    let x = (state.strayPrs || []).find(y => y.repo === repo && y.number === Number(n));
    if (!x) {
      const m = ((state.history && state.history.items) || []).find(mm => mm.repos.some(r => r.repo === repo && r.pr.number === Number(n)));
      const r = m && m.repos.find(rr => rr.repo === repo && rr.pr.number === Number(n));
      if (r) x = { repo, label: r.label, number: Number(n), base: r.target, source: r.source, release: m.id };
    }
    if (!x) return send({ type: 'toast', text: `#${n}: not found (already handled?)` });
    const who = (await whoAmI()).github;
    const res = how === 'close'
      ? await ghJson(['api', '-X', 'PATCH', `repos/${repo}/pulls/${n}`, '--input', writeTmp({ state: 'closed' })])
      : await ghJson(['api', '-X', 'PATCH', `repos/${repo}/pulls/${n}`, '--input', writeTmp({ base: x.source })]);
    if (apiErr(res)) return send({ type: 'toast', text: `${x.label} #${n}: ${apiErr(res)}` });
    await ghJson(['api', '-X', 'POST', `repos/${repo}/issues/${n}/comments`, '--input', writeTmp({ body: how === 'close'
      ? `Closed by @${who} in Overlord: prod (\`${x.base}\`) only takes signed releases.`
      : `Retargeted to \`${x.source}\` by @${who} in Overlord: prod (\`${x.base}\`) only takes signed releases, and this ships with the next one.` })]);
    if (x.release) await history.markCancelled([repo + '#' + n], who).catch(e => send({ type: 'toast', text: 'Release record: ' + e.message }));
    send({ type: 'toast', text: how === 'close' ? `${x.label} #${n} closed` : `${x.label} #${n} now targets ${x.source}${x.release ? ` · release ${x.release} cancelled` : ''}` });
    scanStray().catch(() => {});
  }

  // A PR into a repo's prod branch (release config): Releases owns those — signing, waves, deploy watch —
  // so the PRs panel leaves them out. Standalone repos and hand-applied prod (e.g. servers-infrastructure, merged into
  // dev then applied by hand) keep theirs in the panel: there's no deploy for Releases to own.
  function isProdPr(repo, base) {
    const r = state.config && (state.config.repos || []).find(x => x.repo.toLowerCase() === String(repo).toLowerCase());
    return !!(r && !r.standalone && !(r.deploy && r.deploy.prod === 'manual') && r.branches && r.branches.prod && r.branches.prod === base);
  }

  // a teammate's live hold on this branch (yours don't stop you), for auto-merge
  const holdOn = (repo, branch) => liveHolds(state.holds || []).find(h => h.by !== state.holdsMe && h.repo.toLowerCase() === String(repo).toLowerCase() && h.branch === branch);
  // The repos the release map promotes (as releases-ui's releaseRepos): every teammate watches these for PRs.
  const releaseRepos = () => (state.config && Array.isArray(state.config.repos) ? [...new Set(state.config.repos.filter(r => r.branches).map(r => r.repo))] : []);
  // What an agent can do with releases (mcp/tools.js release_*): read where things stand, and press the same buttons.
  const agentApi = {
    status() {
      const c = state.rc || {};
      const items = ((state.history && state.history.items) || []).filter(m => m.status === 'pending' || inFlightRel(m) || m.status === 'deploy-failed').slice(0, 6);
      return {
        candidate: c.level ? { level: c.level, headline: c.headline, released: !!c.released, run: c.evidence && c.evidence.runUrl, shas: Object.fromEntries(Object.entries(c.shas || {}).map(([r, v]) => [r, v.sha.slice(0, 9)])) } : (c.error ? { error: c.error } : null),
        releases: items.map(m => ({ id: m.id, env: m.env || 'prod', status: m.status, repos: m.repos.map(r => ({ label: r.label, repo: r.repo, pr: r.pr && r.pr.number, merged: !!r.mergeSha, closed: !!r.closed,
          signers: r.signers || [], deploy: r.deploy ? { state: r.deploy.state, url: r.deploy.url || null } : null, backMerge: r.backMerge || null })) })),
        paused: pauseActive(state.relPause) ? state.relPause : null,
        releaseAll: state.releaseAll ? { running: !!state.releaseAll.running, id: state.releaseAll.id, status: state.releaseAll.status, detail: state.releaseAll.detail, wave: state.releaseAll.wave, waves: state.releaseAll.waves } : null,
      };
    },
    open: () => releaseRc(),
    sign: () => signRelease(),
    // on: pause prod releases until `until` (ISO; default 18:00 the next day); off: resume
    pause: (on, until, note) => (on ? setPause(until, note) : liftPause().then(() => null)),
    all: (id, force) => releaseAll(id || null, !!force),
    // re-run every failed deploy of a release (a full re-run: a startup failure has no jobs to re-run)
    async rerunFailed(id) {
      const m = ((state.history && state.history.items) || []).find(x => x.id === id);
      if (!m) throw new Error(`no release ${id}`);
      const out = [];
      for (const r of m.repos.filter(x => x.deploy && x.deploy.state === 'failure' && x.deploy.url)) {
        const run = (String(r.deploy.url).match(/\/runs\/(\d+)/) || [])[1];
        if (!run) continue;
        const res = await ghJson(['api', '-X', 'POST', `repos/${r.repo}/actions/runs/${run}/rerun`]);
        out.push(`${r.label}: ${res.error && !/Unexpected end|JSON/i.test(res.error) ? 'failed: ' + res.error : 're-running ' + r.deploy.url}`);
      }
      reconcileHistory().catch(() => {});
      return out.length ? out : ['no failed deploys in ' + id];
    },
  };
  return { handle, mergeGate, isProdPr, flush, holdOn, releaseRepos, agentApi };
};
