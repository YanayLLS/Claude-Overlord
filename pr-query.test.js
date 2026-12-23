const test = require('node:test');
const assert = require('node:assert');
const { BATCH, buildPrQuery, fetchOpenPrs } = require('./pr-query');

const REPOS = Array.from({ length: 14 }, (_, i) => `org/r${i}`);
const reposIn = (q) => [...q.matchAll(/owner:"([^"]+)", name:"([^"]+)"/g)].map(m => `${m[1]}/${m[2]}`);
const answer = (names, nodes = (r) => [{ number: 1, title: r }]) =>
  ({ data: Object.fromEntries(names.map((r, i) => ['r' + i, { pullRequests: { nodes: nodes(r) } }])) });
const HEAVY = { type: 'RESOURCE_LIMITS_EXCEEDED', message: 'Resource limits for this query exceeded.' };
// GitHub as it answers a query it finds too heavy: every PR null, an error for each
const refused = (names) => ({ ...answer(names, () => [null]), errors: names.map(() => HEAVY) });

test('buildPrQuery asks for each repo under its own alias', () => {
  const q = buildPrQuery(['a/b', 'c/d']);
  assert.match(q, /r0: repository\(owner:"a", name:"b"\)/);
  assert.match(q, /r1: repository\(owner:"c", name:"d"\)/);
});

test('the PR query has balanced braces (GitHub rejects the whole query otherwise)', () => {
  const q = buildPrQuery(['a/b', 'c/d']);
  assert.strictEqual((q.match(/\{/g) || []).length, (q.match(/\}/g) || []).length);
});

test('fetchOpenPrs asks in batches side by side and keeps the repo order', async () => {
  const asked = [];
  let live = 0, most = 0;
  const res = await fetchOpenPrs(REPOS, async (q) => {
    asked.push(reposIn(q)); most = Math.max(most, ++live);
    await new Promise(r => setImmediate(r)); live--;
    return answer(reposIn(q));
  });
  assert.deepStrictEqual(asked.map(a => a.length), [BATCH, BATCH, 2]);
  assert.strictEqual(most, 3);
  assert.deepStrictEqual(res.repos.map(r => r.repo), REPOS);
  assert.deepStrictEqual(res.repos.map(r => r.nodes[0].title), REPOS);
  assert.deepStrictEqual(res.failed, []);
  assert.strictEqual(res.error, undefined);
});

test('a batch GitHub finds too heavy is halved until it fits; nothing is lost', async () => {
  const sizes = [];
  const res = await fetchOpenPrs(REPOS.slice(0, 6), async (q) => {
    const names = reposIn(q); sizes.push(names.length);
    return names.length > 2 ? refused(names) : answer(names);
  });
  assert.deepStrictEqual(sizes, [6, 3, 3, 2, 1, 2, 1]);
  assert.deepStrictEqual(res.repos.map(r => r.repo), REPOS.slice(0, 6));
  assert.deepStrictEqual(res.failed, []);
  assert.strictEqual(res.error, undefined);
});

test('a repo too heavy on its own fails with the reason, and the others still load', async () => {
  const res = await fetchOpenPrs(REPOS.slice(0, 4), async (q) => {
    const names = reposIn(q);
    return names.includes('org/r2') ? refused(names) : answer(names);
  });
  assert.deepStrictEqual(res.repos.map(r => r.repo), ['org/r0', 'org/r1', 'org/r3']);
  assert.deepStrictEqual(res.failed, ['org/r2']);
  assert.match(res.error, /too much PR data in org\/r2/);
});

test('a refused answer is dropped whole: PRs in it may be missing their reviews or checks', async () => {
  const res = await fetchOpenPrs(['a/b'], async () => ({ ...answer(['a/b'], () => [{ number: 1, latestReviews: null }]), errors: [HEAVY] }));
  assert.deepStrictEqual(res.repos, []);
  assert.deepStrictEqual(res.failed, ['a/b']);
});

test('null PRs from any other error are skipped, and their repo counts as not fully loaded', async () => {
  const res = await fetchOpenPrs(['a/b', 'c/d', 'e/f'], async () => ({
    data: { r0: { pullRequests: { nodes: [null, { number: 2 }] } }, r1: null, r2: { pullRequests: { nodes: [] } } },
    errors: [{ type: 'NOT_FOUND', message: 'Could not resolve c/d' }],
  }));
  assert.deepStrictEqual(res.repos, [{ repo: 'a/b', nodes: [{ number: 2 }] }, { repo: 'e/f', nodes: [] }]);
  assert.deepStrictEqual(res.failed, ['a/b', 'c/d']);
  assert.strictEqual(res.error, 'GitHub: Could not resolve c/d');
});

test('a batch whose call fails is not retried and keeps its error code', async () => {
  let calls = 0;
  const res = await fetchOpenPrs(['a/b', 'c/d'], async () => { calls++; return { error: 'GitHub CLI is not logged in.', errorCode: 'auth' }; });
  assert.strictEqual(calls, 1);
  assert.deepStrictEqual(res, { repos: [], failed: ['a/b', 'c/d'], error: 'GitHub CLI is not logged in.', errorCode: 'auth' });
});
