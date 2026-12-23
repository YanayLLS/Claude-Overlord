// The PR panel's main query: every open PR of the watched repos, a few repos per GraphQL call. One call for all of
// them grew too heavy (23 Dec 2026: 26 repos, 92 open PRs): GitHub answered RESOURCE_LIMITS_EXCEEDED with a null for
// every PR. The weight follows the PRs' data, not the repo count, so a refused batch is halved and asked again.
const BATCH = 6; // same points as bigger batches (about 30 for 26 repos), and they run side by side

function buildPrQuery(repos) {
  const parts = repos.map((r, i) => {
    const [owner, name] = r.split('/');
    return `r${i}: repository(owner:${JSON.stringify(owner)}, name:${JSON.stringify(name)}) { `
      // ponytail: `first:` limits set the GraphQL point cost and the query's weight. Raise if a repo tops 30 open PRs.
      + `pullRequests(states: OPEN, first: 30) { nodes { number title url isDraft createdAt `
      + `author { __typename login } reviewDecision mergeable mergeStateStatus headRefName headRefOid baseRefName isCrossRepository `
      + `reviewRequests(first: 10) { nodes { requestedReviewer { __typename ... on User { login } } } } `
      + `latestReviews(first: 10) { nodes { author { login } state } } `
      + `commits(last: 1) { totalCount nodes { commit { statusCheckRollup { state `
      + `contexts(first: 30) { nodes { __typename ... on StatusContext { context state } ... on CheckRun { name status conclusion startedAt checkSuite { workflowRun { createdAt workflow { name } } } } } } } } } } } } }`;
  });
  return `query {\n${parts.join('\n')}\n}`;
}

const tooHeavy = (errors) => (errors || []).some(e => e && (e.type === 'RESOURCE_LIMITS_EXCEEDED' || /resource limits/i.test(e.message || '')));

// run(query) → { data, errors? } or { error, errorCode? }. Resolves { repos: [{ repo, nodes }], failed: [repo], error?,
// errorCode? }. A repo GitHub only half answered is in both: its PRs count, but one missing from it isn't closed.
// error is the first reason anything failed.
async function fetchOpenPrs(repos, run, size = BATCH) {
  const batches = [];
  for (let i = 0; i < repos.length; i += size) batches.push(repos.slice(i, i + size));
  const results = await Promise.all(batches.map(b => fetchBatch(b, run)));
  const why = results.find(r => r.error);
  return {
    repos: results.flatMap(r => r.repos), failed: results.flatMap(r => r.failed),
    ...(why ? { error: why.error, errorCode: why.errorCode || null } : {}),
  };
}

async function fetchBatch(batch, run) {
  const res = await run(buildPrQuery(batch));
  if (res.error) return { repos: [], failed: batch, error: res.error, errorCode: res.errorCode };
  if (tooHeavy(res.errors)) { // never use what did come back: a PR may be missing just its reviews or checks
    if (batch.length > 1) return fetchOpenPrs(batch, run, Math.ceil(batch.length / 2));
    return { repos: [], failed: batch, error: `GitHub: too much PR data in ${batch[0]} for one request` };
  }
  const out = { repos: [], failed: [] };
  batch.forEach((repo, i) => {
    const node = (res.data || {})['r' + i];
    const nodes = node && node.pullRequests && node.pullRequests.nodes;
    if (nodes) out.repos.push({ repo, nodes: nodes.filter(Boolean) });
    if (!nodes || nodes.some(n => !n)) out.failed.push(repo);
  });
  const e = out.failed.length && (res.errors || []).find(x => x && x.message);
  if (e) out.error = 'GitHub: ' + String(e.message).slice(0, 200);
  return out;
}

module.exports = { BATCH, buildPrQuery, fetchOpenPrs };
