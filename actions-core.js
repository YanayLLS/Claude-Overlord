// Pure helpers for GitHub Actions tracking. Shared by main.js (polling),
// index.html (badge + settings), and the node self-check in actions-core.test.js.
// No DOM, no gh, no electron — just data in, data out.

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

// Parse whatever the user pasted into { repo, file }. `file` is '' when they
// gave a repo rather than a specific workflow, which is the caller's cue to go
// list that repo's workflows instead of tracking one directly.
// Accepts: a workflow URL, a repo URL, or bare `owner/repo`.
function parseWorkflowInput(str) {
  const s = String(str || '').trim();
  if (!s) return null;
  const url = s.match(/^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)(.*)$/i);
  if (url) {
    const repo = `${url[1]}/${url[2]}`;
    const wf = url[3].match(/\/actions\/workflows\/([\w.-]+\.ya?ml)/i);
    return { repo, file: wf ? wf[1] : '' };
  }
  if (/^https?:\/\//i.test(s)) return null; // some other host — not ours to guess at
  return REPO_RE.test(s) ? { repo: s, file: '' } : null;
}

// Collapse a GitHub run object's status/conclusion pair into one display state.
function runState(run) {
  if (!run || !run.status) return 'none';
  if (run.status !== 'completed') return 'running'; // queued, waiting, in_progress
  const c = run.conclusion;
  if (c === 'success') return 'success';
  if (c === 'cancelled' || c === 'skipped' || c === 'neutral') return 'cancelled';
  return 'failure'; // failure, timed_out, action_required, startup_failure
}

// Badge summary. Rows are { state, error? }. 'hidden' means render nothing.
// Precedence: any fetch error wins (a stale row must never read as "up to
// date"), then running, then failed, then the all-clear.
function actionsRollup(rows) {
  const list = rows || [];
  if (!list.length) return { cls: 'hidden', text: '' };
  const errs = list.filter(r => r.error).length;
  if (errs) return { cls: 'err', text: `Actions — ${errs} check failed` };
  const n = (s) => list.filter(r => r.state === s).length;
  const running = n('running'), failed = n('failure'), ok = n('success'), never = n('none');
  // The loud red badge is reserved for a failure that is MINE to fix. Someone
  // else's broken deploy still shows in the text and as a red row, it just
  // doesn't shout. `mine` undefined counts as mine — an unknown gh login must
  // fail loud, not silently swallow the alert.
  const myFailure = list.some(r => r.state === 'failure' && r.mine !== false);
  const parts = [];
  if (running) parts.push(`${running} running`);
  if (failed) parts.push(`${failed} failed`);
  if (ok) parts.push(`${ok} ok`);
  if (never) parts.push(`${never} never run`);
  if (running) return { cls: 'running', text: '' + parts.join(' · ') };
  if (failed) return { cls: myFailure ? 'alert' : 'warn', text: '' + parts.join(' · ') };
  if (ok && !never) return { cls: '', text: `All ${ok} up to date` };
  return { cls: '', text: '' + parts.join(' · ') };
}

// Rows that just turned failed — failing NOW and not already failing last poll.
// A key with no prior state is a first sighting, not a transition, so it stays
// quiet: adding an already-red workflow shouldn't fire a notification.
function diffNewFailures(rows, prevStates) {
  const prev = prevStates || {};
  return (rows || []).filter(r => r.state === 'failure' && prev[r.key] !== undefined && prev[r.key] !== 'failure');
}

// Poll fast while something is in flight, lazily otherwise. This is the whole
// "real time" story — no webhooks, no server.
function nextPollDelay(rows, intervalSec) {
  if ((rows || []).some(r => r.state === 'running')) return 10000;
  return Math.max(30, Number(intervalSec) || 60) * 1000;
}

// Runs grouped by repo for the dropdown, first-seen order kept on both levels.
function groupRunsByRepo(runs) {
  const by = new Map();
  for (const r of runs) { if (!by.has(r.repo)) by.set(r.repo, []); by.get(r.repo).push(r); }
  return [...by].map(([repo, list]) => ({ repo, runs: list }));
}

// Plan for the "Fix" button on a failed run: which local checkout to branch from,
// the fix branch off the failed branch, and the agent's opening prompt. The agent
// pulls the log itself with gh — pasting a big log into the terminal is fragile.
// Main checkouts beat worktrees (those belong to other work). No checkout → error.
function fixRunPlan(run, infos, worktreeDirs) {
  const id = ((run && run.url) || '').match(/\/actions\/runs\/(\d+)/);
  if (!id) return { error: 'No run to fix' };
  // head_branch can come from a fork's PR and worktree.js runs git through a shell on Windows
  if (!/^[\w./-]+$/.test(run.branch || '')) return { error: `Can't fix a run on branch "${run.branch}"` };
  const pick = pickCheckout(run.repo, infos, worktreeDirs);
  if (!pick) return { error: `No local checkout of ${run.repo} — open an agent in it once` };
  const prompt = `GitHub Actions run ${run.name} #${run.runNumber} failed on branch ${run.branch}: ${run.url} `
    + `- run: gh run view ${id[1]} --repo ${run.repo} --log-failed - to read the failing steps and find the root cause. `
    + `Before changing any code, check whether a fix already exists: gh pr list --repo ${run.repo} --base ${run.branch} --state open, `
    + `and commits on origin/${run.branch} newer than the failed one. If an open PR or a newer commit would already fix it, `
    + `make no changes - report which one and why. Otherwise fix it on this branch (based on ${run.branch}) and verify the fix locally before committing.`;
  return {
    repoDir: pick.dir,
    branch: `fix/ci-${run.runNumber || id[1]}`,
    base: run.branch,
    // The exact commit CI ran — one fetch of a sha, no stale local branch.
    // Not for a PR run: that sha may be a fork's code, and the worktree inherits the
    // repo's folder trust. A fork branch isn't on origin, so its fetch just fails.
    startPoint: /^[0-9a-f]{40}$/.test(run.sha || '') && !/^pull_request/.test(run.event || '')
      ? run.sha : `origin/${run.branch}`,
    prompt: shellSafe(prompt),
  };
}

// Passed on the claude command line so it submits at boot. That line goes through
// cmd.exe / sh -c, so only characters no shell treats specially survive.
const shellSafe = (s) => s.replace(/[^\w\s.,:/#@()'=+-]/g, '').replace(/\s+/g, ' ');

// Main checkouts beat worktrees (those belong to other work); repo match ignores case.
function pickCheckout(repo, infos, worktreeDirs) {
  const wts = new Set(worktreeDirs || []);
  const mine = (infos || []).filter(i => i.repo.toLowerCase() === repo.toLowerCase());
  return mine.find(i => !wts.has(i.dir)) || mine[0];
}

// Env branches: never pushed to directly, a fix goes in by PR (same list as the PR panel's release filter).
const ENV_BRANCH = /^(dev|develop|alpha|staging|master|main|production|prod(-.*)?)$/i;

// Plan for "Fix" on a PR with failing checks or conflicts (conflicts get resolved first): a normal agent, no new worktree, in the checkout (or worktree)
// already on the PR's branch — else the repo's main checkout, told to switch to it. It loops — read the
// failed logs, fix or rerun, push to the PR, watch — until green.
// What an armed "Fix & merge" PR is doing now (main.js runAutoMerge acts on the same states; the row shows this).
// ctx: fixing (a fixer agent is alive), fixFailed (it couldn't start), merging, held (a teammate's hold on the base),
// keepGreen (fix and update, never merge: green and mergeable is the end).
// A head that is an env branch (alpha → dev) is never updated: that would merge the base into it ('behind').
function autoPhase(p, ctx) {
  const red = p.checks === 'fail' || p.mergeable === 'CONFLICTING' || p.mergeState === 'DIRTY';
  if (red) return ctx.fixFailed ? 'stuck' : ctx.fixing ? 'fixing' : 'waiting';
  if (ctx.merging) return 'merging';
  if (p.mergeState === 'BEHIND') return ENV_BRANCH.test(p.headRef || '') ? 'behind' : 'updating';
  if (ctx.keepGreen) {
    if (p.checks !== 'pass' && p.checks !== 'none') return 'waiting';
    return p.mergeState === 'BLOCKED' ? 'review' : 'green';
  }
  if (p.checks === 'pass' || p.checks === 'none') {
    if (ctx.held) return 'held';
    if (p.mergeState === 'BLOCKED') return 'review';
    if (['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(p.mergeState)) return 'merging'; // green: merges now, or right after the one ahead in its base
  }
  return 'waiting';
}

function fixPrPlan(pr, infos, worktreeDirs) {
  if (!pr || !pr.repo || !pr.number) return { error: 'No PR to fix' };
  if (pr.isCrossRepository) return { error: `#${pr.number} comes from a fork — its branch can't be pushed to` };
  if (!/^[\w./-]+$/.test(pr.headRef || '')) return { error: `Can't fix a PR from branch "${pr.headRef}"` };
  const env = ENV_BRANCH.test(pr.headRef);
  // Already on the PR's branch (not for env branches: those get a fix branch, never a direct push)
  const onBranch = !env && (infos || []).find(i => i.repo.toLowerCase() === pr.repo.toLowerCase() && i.branch === pr.headRef);
  const pick = onBranch || pickCheckout(pr.repo, infos, worktreeDirs);
  if (!pick) return { error: `No local checkout of ${pr.repo} — open an agent in it once` };
  const n = pr.number, repo = pr.repo, head = pr.headRef, base = pr.baseRef || 'its base';
  const where = onBranch ? `You are in the local checkout that is already on the PR branch ${head} - work right here, on this branch. `
    + `It may hold uncommitted work: leave that alone, never stash, reset or discard it, and stage only your own fixes. `
    + `Commits already committed on this branch but not yet pushed belong to the PR - pushing them along with your fix is expected. `
    : `You are in the local checkout of ${repo}. First git fetch origin, then `
    + (env ? `work on a fix branch: git switch -c fix/pr-${n} origin/${head} (git switch fix/pr-${n} if it already exists). `
      : `work on the PR branch: git switch ${head} and git pull origin ${head}. `)
    + `If uncommitted changes block the switch, stop and say so - never stash, reset or discard them. `;
  const push = env
    ? `${head} is an environment branch - never push to it. Push this branch and open one fix PR into it: gh pr create --repo ${repo} --base ${head}, then work on that PR's checks the same way, and keep pushing to it (no new PR per round)`
    : `push to the PR: git push origin HEAD:${head}. If the push is rejected, git pull --no-rebase origin ${head}, resolve any conflicts, and push again`;
  const skill = /(^|\/)frontlineio-frontend$/i.test(repo)
    ? `This repo has a pr-green skill with the CI and BDD diagnosis steps - invoke it first and follow it (a BDD container that exits early hides its real error in the run log in S3, the skill says where). `
    + `Once one full BDD run has finished, every push slims the PR body's bdd block to that run's reds and flakies, plus the scopes the code changed since that run can reach, with a note under the block (pr-dev skill step 5b) - re-testing what CI already proved green on the same code is not a check, so this is not loosening one. ` : '';
  const conflict = pr.mergeable === 'CONFLICTING' || pr.mergeState === 'DIRTY';
  const red = pr.checks === 'fail' || pr.failed || !conflict;
  const what = [conflict && `conflicts with ${base}`, red && 'has failing checks'].filter(Boolean).join(' and ');
  const prompt = `PR #${n} in ${repo} (${head} into ${base}) ${what}: ${pr.url} - get it mergeable and green. `
    + where + skill
    + (conflict ? `Conflicts first: git fetch origin, git merge origin/${base} (never rebase), resolve every conflict keeping the intent of both sides, run the tests beside each conflicted file, commit with one line per file saying what was kept, and ${push}. Then go on to the checks. ` : '')
    + `You are authorized to commit and push fixes without asking - do not stop to ask for confirmation, a fix that is not pushed does not count. `
    + `Never end your turn while any check is still pending or red - keep a background watcher running and act on what it reports. `
    + `Loop until every check passes: `
    + `1. gh pr checks ${n} --repo ${repo} to see what failed. Handle every check that is already red, not just the first. Find each root cause in its job log: gh api repos/${repo}/actions/jobs/(job id)/logs - gh run view --log-failed refuses while the run is still in progress, the job log works for a finished job inside a running run. `
    + `2. A flaky or infra failure (timeout, network, runner, rate limit) unrelated to the change: rerun it with gh run rerun (run id) --failed --repo ${repo}, no code change. `
    + `3. A real failure: git pull origin ${head} first (the PR may have moved), fix the root cause, run the matching tests or build locally, commit, and ${push}. `
    + `If the failure comes from being behind ${base}, merge origin/${base} in and resolve the conflicts. `
    + `4. Do not wait for the whole run - a slow job (BDD can take an hour) must not hold up a red one. Start a background loop that runs gh pr checks ${n} --repo ${repo} every 60 to 90 seconds and exits as soon as any check is fail or nothing is pending any more. `
    + `When it exits on a fail, investigate that red at once while the other checks keep running, then go back to 1. `
    + `Stop when all checks are green, or after 5 rounds with no progress - then report what blocks it. `
    + `Never merge the PR, never force push, never stash or reset, and never skip, delete or loosen a test or check to make it pass.`;
  return { repoDir: pick.dir, prompt: shellSafe(prompt) };
}

// One agent per PR. claims: key → { session, at } (Claude session id: stable across restarts, unlike agent ids).
// A claim lasts while its agent is open (live(session)), so a restart keeps it and a closed agent frees it.
function prClaimKey(ref) { // a PR url (any tab of it) or owner/repo#n → https://github.com/owner/repo/pull/n, lower case
  const m = String(ref || '').trim().match(/^(?:(?:https?:\/\/)?github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\/pull\/|#)(\d+)(?:[/?#].*)?$/i);
  return m ? `https://github.com/${m[1]}/pull/${m[2]}`.toLowerCase() : null;
}
function prOwner(claims, key, live) { // → the live owner's session, or null (a dead claim is dropped)
  const c = claims[key];
  if (c && live(c.session)) return c.session;
  delete claims[key];
  return null;
}
function prClaim(claims, key, session, live) { // → { ok } or { ok: false, owner } when another live agent holds it
  const owner = prOwner(claims, key, live);
  if (owner && owner !== session) return { ok: false, owner };
  claims[key] = { session, at: Date.now() };
  return { ok: true };
}
function prRelease(claims, key, session) { if (claims[key] && claims[key].session === session) { delete claims[key]; return true; } return false; }

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { autoPhase, prClaimKey, prOwner, prClaim, prRelease, parseWorkflowInput, runState, actionsRollup, nextPollDelay, diffNewFailures, groupRunsByRepo, fixRunPlan, fixPrPlan, REPO_RE, ENV_BRANCH };
}
