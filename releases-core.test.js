// Run: node releases-core.test.js
const assert = require('assert');
const { parseSource, validateConfig, requestsFor, buildGrid, age, commitTitle, DEFAULT_SOURCE } = require('./releases-core');

// ── parseSource ───────────────────────────────────────
assert.deepStrictEqual(parseSource('LLSLtd/frontlineio-frontend:.overlord/releases.json@dev'),
  { kind: 'gh', repo: 'LLSLtd/frontlineio-frontend', path: '.overlord/releases.json', ref: 'dev' });
assert.deepStrictEqual(parseSource('o/r:cfg/releases.json'), { kind: 'gh', repo: 'o/r', path: 'cfg/releases.json', ref: '' });
assert.deepStrictEqual(parseSource('C:\\team\\releases.json'), { kind: 'file', path: 'C:\\team\\releases.json' });
assert.deepStrictEqual(parseSource('/home/me/releases.json'), { kind: 'file', path: '/home/me/releases.json' });
assert.strictEqual(parseSource(''), null);
assert.strictEqual(parseSource('o/r:../../etc@dev'), null);       // path traversal
assert.strictEqual(parseSource('o/r:a.json@dev&calc'), null);     // shell metachar in ref
assert.strictEqual(parseSource('relative/releases.json'), null);  // neither absolute nor owner/repo:path
assert.ok(parseSource(DEFAULT_SOURCE));

// ── validateConfig ────────────────────────────────────
const good = {
  envs: ['dev', 'alpha', 'prod'],
  repos: [
    { repo: 'o/web', branches: { dev: 'dev', alpha: 'alpha', prod: 'master' }, promote: ['dev', 'alpha', 'prod'] },
    { repo: 'o/id', label: 'Identity', branches: { dev: 'dev', prod: 'main' }, promote: ['dev', 'prod'] },
    { repo: 'o/infra', note: 'applied by hand' },
  ],
};
assert.deepStrictEqual(validateConfig(good), []);
assert.deepStrictEqual(validateConfig(null), ['config must be a JSON object']);
assert.deepStrictEqual(validateConfig({ envs: [], repos: [] }), ['envs: must be a non-empty array of names']);
assert.deepStrictEqual(validateConfig({ envs: ['dev', 'dev'], repos: [] }), ['envs[1]: "dev" is listed twice']);
{
  const bad = validateConfig({
    envs: ['dev', 'prod'],
    repos: [
      { repo: 'not a repo', branches: { dev: 'dev' } },
      { repo: 'o/a', branches: { qa: 'qa', dev: 'dev&calc' } },
      { repo: 'o/b', branches: { dev: 'dev' }, promote: ['dev', 'prod'] },
      { repo: 'o/c' },
      { repo: 'o/d', note: 'x', branches: { dev: 'dev' } },
      { repo: 'o/e', branches: { dev: 'dev', prod: 'main' }, promote: ['dev'] },
    ],
  });
  // every problem reported at once, each with its path
  assert.deepStrictEqual(bad, [
    'repos[0].repo: "not a repo" is not owner/name',
    'repos[1].branches.qa: "qa" is not in envs',
    'repos[1].branches.dev: "dev&calc" is not a valid branch name',
    'repos[2].promote[1]: "prod" is not in branches',
    'repos[3]: needs branches or note',
    'repos[4]: has both branches and note — pick one',
    'repos[5].promote: needs at least 2 envs',
  ]);
}

// The Frontline default from the spec must validate as-is.
const frontline = {
  envs: ['dev', 'alpha', 'staging', 'prod'],
  repos: [
    { repo: 'LLSLtd/frontlineio-frontend', branches: { dev: 'dev', alpha: 'alpha', staging: 'staging', prod: 'master' }, promote: ['dev', 'alpha', 'prod'] },
    { repo: 'LLSLtd/frontline.io-web', branches: { dev: 'dev', alpha: 'alpha', staging: 'staging', prod: 'prod-one' }, promote: ['dev', 'alpha', 'prod'] },
    { repo: 'LLSLtd/identity-server', branches: { dev: 'dev', prod: 'main' }, promote: ['dev', 'prod'] },
    { repo: 'LLSLtd/back-office', branches: { dev: 'dev', prod: 'master' }, promote: ['dev', 'prod'] },
    { repo: 'LLSLtd/AI-chat-front', branches: { staging: 'staging', prod: 'prod-one' }, promote: ['staging', 'prod'] },
    { repo: 'LLSLtd/remote-support-web', branches: { staging: 'staging', prod: 'prod-one' }, promote: ['staging', 'prod'] },
    { repo: 'LLSLtd/Websocket', branches: { prod: 'master' } },
    { repo: 'LLSLtd/dbschemas', note: 'Publishes to npm on every push to dev — not an environment' },
    { repo: 'LLSLtd/servers-infrastructure', note: 'Applied by hand — dev branch = prod tfvars' },
  ],
};
assert.deepStrictEqual(validateConfig(frontline), []);

// ── requestsFor ───────────────────────────────────────
{
  const r = requestsFor(good);
  assert.deepStrictEqual(r.commits.map(c => `${c.repo}|${c.env}|${c.branch}`),
    ['o/web|dev|dev', 'o/web|alpha|alpha', 'o/web|prod|master', 'o/id|dev|dev', 'o/id|prod|main']);
  // compare base = where it goes, head = where it is now
  assert.deepStrictEqual(r.compares, [
    { repo: 'o/web', from: 'dev', to: 'alpha', base: 'alpha', head: 'dev' },
    { repo: 'o/web', from: 'alpha', to: 'prod', base: 'master', head: 'alpha' },
    { repo: 'o/id', from: 'dev', to: 'prod', base: 'main', head: 'dev' },
  ]);
}

// ── buildGrid ─────────────────────────────────────────
{
  const c = (sha) => ({ sha, title: 't ' + sha, author: 'ann', date: '2026-09-25T10:00:00Z', url: 'u/' + sha });
  const g = buildGrid(good, {
    commits: {
      'o/web|dev': c('aaaaaaa1'), 'o/web|alpha': { missing: true }, 'o/web|prod': { error: 'boom' },
      'o/id|dev': c('ccccccc1'), 'o/id|prod': c('ddddddd1'),
    },
    compares: {
      'o/web|dev>alpha': { to: 'alpha', ahead: 12, url: 'cmp1', commits: [] },
      'o/web|alpha>prod': { error: 'nope' },
      'o/id|dev>prod': { to: 'prod', ahead: 4, url: 'cmp3', commits: [] },
    },
  });
  assert.deepStrictEqual(g.envs, ['dev', 'alpha', 'prod']);
  const [web, id, infra] = g.rows;
  assert.strictEqual(web.label, 'web');                     // default label = repo name part
  assert.strictEqual(web.cells[0].commit.sha, 'aaaaaaa1');
  assert.deepStrictEqual(web.cells[0].next, { to: 'alpha', ahead: 12, url: 'cmp1', commits: [] });
  assert.strictEqual(web.cells[1].missing, true);           // 404 marks only its own cell
  assert.strictEqual(web.cells[1].next.error, 'nope');
  assert.strictEqual(web.cells[2].error, 'boom');
  assert.strictEqual(web.cells[2].next, null);              // last step has no outgoing arrow
  assert.strictEqual(id.label, 'Identity');
  assert.strictEqual(id.cells[1], null);                    // no alpha branch → empty cell
  assert.strictEqual(id.cells[0].next.to, 'prod');          // non-adjacent step still lands on dev's cell
  assert.strictEqual(infra.note, 'applied by hand');
  assert.strictEqual(infra.cells, undefined);
  // a cell whose request hasn't come back yet is loading, not an error
  const empty = buildGrid(good, { commits: {}, compares: {} });
  assert.strictEqual(empty.rows[0].cells[0].loading, true);
}

// ── commitTitle ───────────────────────────────────────
// A merge commit's headline is noise; the PR title is its body's first line.
assert.strictEqual(commitTitle('Merge pull request #933 from LLSLtd/fix/x', 'fix: iOS pull to refresh\n\nmore'),'#933 fix: iOS pull to refresh');
assert.strictEqual(commitTitle('Merge pull request #933 from LLSLtd/fix/x', ''), 'Merge pull request #933 from LLSLtd/fix/x');
assert.strictEqual(commitTitle('feat: squash-merged (#12)', 'body'), 'feat: squash-merged (#12)');

// ── age ───────────────────────────────────────────────
const now = Date.parse('2026-09-25T12:00:00Z');
assert.strictEqual(age('2026-09-25T11:59:40Z', now), 'now');
assert.strictEqual(age('2026-09-25T11:20:00Z', now), '40m');
assert.strictEqual(age('2026-09-25T10:00:00Z', now), '2h');
assert.strictEqual(age('2026-09-22T12:00:00Z', now), '3d');
assert.strictEqual(age('2026-08-21T12:00:00Z', now), '5w');
assert.strictEqual(age('garbage', now), '');


// ── deploy: per-env workflow file or "manual" ─────────
{
  const cfg = { envs: ['dev', 'prod'], repos: [{ repo: 'o/r', branches: { dev: 'dev', prod: 'main' }, deploy: { dev: 'deploy.yml', prod: 'manual' } }] };
  assert.deepStrictEqual(validateConfig(cfg), []);
  const g = buildGrid(cfg, {});
  assert.strictEqual(g.rows[0].cells[0].deploy, 'deploy.yml');
  assert.strictEqual(g.rows[0].cells[1].deploy, 'manual');
  const bare = buildGrid({ envs: ['dev'], repos: [{ repo: 'o/r', branches: { dev: 'dev' } }] }, {});
  assert.strictEqual(bare.rows[0].cells[0].deploy, null);
  assert.deepStrictEqual(validateConfig({ envs: ['dev'], repos: [{ repo: 'o/r', branches: { dev: 'dev' }, deploy: { prod: 'x.yml' } }] }),
    ['repos[0].deploy.prod: "prod" is not in branches']);
  assert.deepStrictEqual(validateConfig({ envs: ['dev'], repos: [{ repo: 'o/r', branches: { dev: 'dev' }, deploy: { dev: 'a b&c' } }] }),
    ['repos[0].deploy.dev: "a b&c" is not a workflow file or "manual"']);
}

// ── deploy run: last run of that env's workflow rides on the cell ──
{
  const cfg = { envs: ['dev'], repos: [{ repo: 'o/r', branches: { dev: 'dev' }, deploy: { dev: 'd.yml' } }] };
  const run = { state: 'failure', url: 'u', date: '2026-01-01T00:00:00Z' };
  assert.deepStrictEqual(buildGrid(cfg, { deploys: { 'o/r|dev': run } }).rows[0].cells[0].run, run);
  assert.strictEqual(buildGrid(cfg, {}).rows[0].cells[0].run, null);
  assert.deepStrictEqual(requestsFor(cfg).deploys, [{ repo: 'o/r', env: 'dev', branch: 'dev', file: 'd.yml' }]);
}

// ── group: optional section name carried onto the row ──
{
  const g = buildGrid({ envs: ['dev'], repos: [{ repo: 'o/a', group: 'App', branches: { dev: 'dev' } }, { repo: 'o/b', note: 'x' }] }, {});
  assert.strictEqual(g.rows[0].group, 'App');
  assert.strictEqual(g.rows[1].group, '');
  assert.deepStrictEqual(validateConfig({ envs: ['dev'], repos: [{ repo: 'o/a', group: 5, branches: { dev: 'dev' } }] }), ['repos[0].group: must be a string']);
}

// ── failedDeploys: which cells the footer badge warns about ──
{
  const { failedDeploys } = require('./releases-core');
  const cfg = { envs: ['dev', 'prod'], repos: [
    { repo: 'o/a', label: 'front', branches: { dev: 'dev', prod: 'main' }, deploy: { dev: 'd.yml', prod: 'p.yml' } },
    { repo: 'o/b', branches: { dev: 'dev' }, deploy: { dev: 'manual' } },
  ] };
  const g = buildGrid(cfg, { deploys: { 'o/a|dev': { state: 'failure' }, 'o/a|prod': { state: 'success' } } });
  assert.deepStrictEqual(failedDeploys(g), ['front · dev']);
  assert.deepStrictEqual(failedDeploys(null), []);
}

// ── runState: a red run is only a failed DEPLOY if a deploy job/step is what failed ──
{
  const { runState } = require('./releases-core');
  assert.strictEqual(runState('success', []), 'success');
  assert.strictEqual(runState('failure', [{ job: 'deploy', step: 'Deploy to Azure Web App' }]), 'failure');
  assert.strictEqual(runState('failure', [{ job: 'technical-pr-to-dev', step: 'Open (or reuse) the staging → dev technical PR' }]), 'partial');
  assert.strictEqual(runState('failure', []), 'failure'); // no job detail: assume the worst
  assert.strictEqual(runState('cancelled', []), 'cancelled');
}

// ── a deploy workflow that has never once succeeded isn't how that env gets deployed ──
{
  const { runState } = require('./releases-core');
  assert.strictEqual(runState('failure', [{ job: 'deploy', step: 'Deploy to Azure Web App' }], false), 'dead');
  assert.strictEqual(runState('failure', [{ job: 'deploy', step: 'Deploy' }], true), 'failure');
  assert.strictEqual(runState('failure', [{ job: 'x', step: 'open PR' }], false), 'partial'); // side job red on every run, deploy fine
  assert.strictEqual(runState('success', [], false), 'success'); // the run itself succeeded
  const { failedDeploys } = require('./releases-core');
  const g = buildGrid({ envs: ['dev'], repos: [{ repo: 'o/a', branches: { dev: 'dev' }, deploy: { dev: 'd.yml' } }] }, { deploys: { 'o/a|dev': { state: 'dead' } } });
  assert.deepStrictEqual(failedDeploys(g), []); // not "failing": it never worked, so nothing broke
}

// ── live: the commit an env really runs, read from a file that pins it (e.g. terraform tfvars) ──
{
  const { liveSha } = require('./releases-core');
  const tf = '  "ai-microservice" = {\n    tag                  = "1.0.15-dfba9c5"\n  }\n  "x" = {\n    tag = "latest"\n  }';
  const m = String.raw`"ai-microservice" = \{\s*tag\s*=\s*"[^"]*?([0-9a-f]{7,40})"`;
  assert.strictEqual(liveSha(tf, m), 'dfba9c5');
  assert.strictEqual(liveSha('nothing here', m), null);
  assert.strictEqual(liveSha(tf, '(unclosed'), null); // a bad pattern is "unknown", not a crash

  const cfg = { envs: ['dev', 'prod'], repos: [{ repo: 'o/ai', branches: { dev: 'dev', prod: 'dev' }, deploy: { prod: 'manual' },
    live: { prod: { from: 'o/infra:env/prod.tfvars@dev', match: m } } }] };
  assert.deepStrictEqual(validateConfig(cfg), []);
  assert.deepStrictEqual(requestsFor(cfg).lives, [{ repo: 'o/ai', env: 'prod', branch: 'dev', from: 'o/infra:env/prod.tfvars@dev', match: m }]);
  const live = { sha: 'dfba9c5aaaa', behind: 3 };
  assert.deepStrictEqual(buildGrid(cfg, { lives: { 'o/ai|prod': live } }).rows[0].cells[1].live, live);
  assert.strictEqual(buildGrid(cfg, {}).rows[0].cells[0].live, null);

  const bad = (live) => validateConfig({ envs: ['dev'], repos: [{ repo: 'o/a', branches: { dev: 'dev' }, live }] });
  assert.deepStrictEqual(bad({ prod: { from: 'o/i:f@dev', match: '(x)' } }), ['repos[0].live.prod: "prod" is not in branches']);
  assert.deepStrictEqual(bad({ dev: { from: 'nope', match: '(x)' } }), ['repos[0].live.dev.from: must be owner/repo:path[@ref]']);
  assert.deepStrictEqual(bad({ dev: { from: 'o/i:f@dev', match: 'no group' } }), ['repos[0].live.dev.match: must be a regex with one (capture group) for the sha']);
}

// ── buildTimeline: every env branch's recent commits, newest first; env filter; live-pinned envs skipped ──
{
  const { buildTimeline } = require('./releases-core');
  const cfg = { envs: ['dev', 'prod'], repos: [
    { repo: 'o/a', label: 'front', branches: { dev: 'dev', prod: 'main' } },
    { repo: 'o/ai', branches: { dev: 'dev', prod: 'dev' }, live: { prod: { from: 'o/i:f@dev', match: '(x)' } } },
  ] };
  const c = (sha, date) => ({ sha, title: 't' + sha, date, url: 'u' + sha });
  const history = {
    'o/a|dev': [c('d2', '2026-09-24T10:00:00Z'), c('d1', '2026-09-20T10:00:00Z')],
    'o/a|prod': [c('p1', '2026-09-22T10:00:00Z')],
    'o/ai|dev': [c('a1', '2026-09-23T10:00:00Z')],
    'o/ai|prod': [c('a1', '2026-09-23T10:00:00Z')],
  };
  const all = buildTimeline(cfg, history);
  assert.deepStrictEqual(all.map(e => e.label + ':' + e.env + ':' + e.sha), ['front:dev:d2', 'ai:dev:a1', 'front:prod:p1', 'front:dev:d1']);
  assert.deepStrictEqual(buildTimeline(cfg, history, 'prod').map(e => e.sha), ['p1']);
  assert.deepStrictEqual(buildTimeline(cfg, {}), []);
}
// ── firstParentChain: merges on the branch, not what they brought along ──
{
  const { firstParentChain } = require('./releases-core');
  const n = (oid, parent) => ({ oid, parents: { nodes: parent ? [{ oid: parent }] : [] } });
  // m2 merged feature f1 (whose parent is m1); history order interleaves them
  const nodes = [n('m2', 'm1'), n('f1', 'm1'), n('m1', 'm0'), n('m0')];
  assert.deepStrictEqual(firstParentChain(nodes, 10).map(x => x.oid), ['m2', 'm1', 'm0']);
  assert.deepStrictEqual(firstParentChain(nodes, 2).map(x => x.oid), ['m2', 'm1']);
  assert.deepStrictEqual(firstParentChain([], 5), []);
}

// ── uses: an env with no deployment of its own that runs another env's ──
{
  const cfg = { envs: ['dev', 'alpha', 'prod'], repos: [{ repo: 'o/id', branches: { dev: 'dev', prod: 'main' }, uses: { alpha: 'dev' } }] };
  assert.deepStrictEqual(validateConfig(cfg), []);
  const cells = buildGrid(cfg, {}).rows[0].cells;
  assert.deepStrictEqual(cells[1], { env: 'alpha', uses: 'dev' });
  assert.strictEqual(requestsFor(cfg).commits.length, 2); // nothing fetched for a borrowed env
  const bad = (uses) => validateConfig({ envs: ['dev', 'alpha'], repos: [{ repo: 'o/a', branches: { dev: 'dev' }, uses }] });
  assert.deepStrictEqual(bad({ alpha: 'prod' }), ['repos[0].uses.alpha: "prod" has no branch in this repo']);
  assert.deepStrictEqual(bad({ dev: 'dev' }), ['repos[0].uses.dev: dev has its own branch']);
  assert.deepStrictEqual(bad({ qa: 'dev' }), ['repos[0].uses.qa: "qa" is not in envs']);
}
// ── promote that forks: dev feeds alpha AND prod, each with its own waiting count ──
{
  const cfg = { envs: ['dev', 'alpha', 'prod'], repos: [{ repo: 'o/f', branches: { dev: 'dev', alpha: 'alpha', prod: 'master' }, promote: [['dev', 'alpha'], ['dev', 'prod']] }] };
  assert.deepStrictEqual(validateConfig(cfg), []);
  assert.deepStrictEqual(requestsFor(cfg).compares.map(c => c.from + '>' + c.to), ['dev>alpha', 'dev>prod']);
  const dev = buildGrid(cfg, { compares: { 'o/f|dev>alpha': { to: 'alpha', ahead: 9 }, 'o/f|dev>prod': { to: 'prod', ahead: 30 } } }).rows[0].cells[0];
  assert.deepStrictEqual(dev.nexts.map(n => n.to + ':' + n.ahead), ['alpha:9', 'prod:30']);
  assert.strictEqual(dev.next.to, 'alpha');
  assert.strictEqual(buildGrid(cfg, {}).rows[0].cells[1].nexts.length, 0); // alpha feeds nothing
  assert.deepStrictEqual(validateConfig({ envs: ['dev'], repos: [{ repo: 'o/a', branches: { dev: 'dev' }, promote: [['dev']] }] }), ['repos[0].promote[0]: needs at least 2 envs']);
}
// ── timeline uses real deploy runs where CI deploys; merges (kind 'merge') only where it doesn't ──
{
  const { buildTimeline } = require('./releases-core');
  const cfg = { envs: ['dev', 'staging', 'prod'], repos: [
    { repo: 'o/a', branches: { dev: 'dev', staging: 'staging', prod: 'main' }, deploy: { dev: 'd.yml', staging: 's.yml', prod: 'manual' } },
  ] };
  const run = (sha, date, state) => ({ sha, date, state, title: 't' + sha, url: 'r' + sha, actor: 'ann' });
  const deploys = {
    'o/a|dev': { state: 'success', runs: [run('d2', '2026-09-24T10:00:00Z', 'success'), run('d1', '2026-09-23T10:00:00Z', 'failure')] },
    'o/a|staging': { state: 'partial', runs: [run('s1', '2026-09-22T10:00:00Z', 'failure')] },
  };
  const history = { 'o/a|dev': [{ sha: 'm1', date: '2026-09-24T09:00:00Z', title: 'merge' }], 'o/a|prod': [{ sha: 'p1', date: '2026-09-21T10:00:00Z', title: 'rel' }] };
  const t = buildTimeline(cfg, history, '', deploys);
  assert.deepStrictEqual(t.map(e => `${e.env}:${e.sha}:${e.kind}:${e.state || ''}`),
    ['dev:d2:deploy:success', 'dev:d1:deploy:failure', 'staging:s1:deploy:partial', 'prod:p1:merge:']);
  // a CI workflow that has never worked isn't the deploy: fall back to merges
  const dead = buildTimeline(cfg, history, 'dev', { 'o/a|dev': { state: 'dead', runs: [run('x', '2026-09-24T10:00:00Z', 'failure')] } });
  assert.deepStrictEqual(dead.map(e => e.kind + ':' + e.sha), ['merge:m1']);
}
// ── releasePlan: which PRs a release to these envs means, and which envs ship by hand ──
{
  const { releasePlan, releaseTargets } = require('./releases-core');
  const cfg = { envs: ['dev', 'alpha', 'staging', 'prod'], repos: [
    { repo: 'o/front', label: 'frontend', branches: { dev: 'dev', alpha: 'alpha', prod: 'master' }, promote: [['dev', 'alpha'], ['dev', 'prod']] },
    { repo: 'o/chat', branches: { staging: 'staging', prod: 'prod-one' }, promote: ['staging', 'prod'] },
    { repo: 'o/auth', branches: { dev: 'main', prod: 'main' }, deploy: { dev: 'd.yml', prod: 'manual' } },
    { repo: 'o/ai', branches: { dev: 'dev', prod: 'dev' }, deploy: { prod: 'manual' }, live: { prod: { from: 'o/i:f@dev', match: '(x)' } } },
    { repo: 'o/lib', branches: { dev: 'dev' } },
  ] };
  assert.deepStrictEqual(releaseTargets(cfg), ['alpha', 'prod']);
  const p = releasePlan(cfg, ['prod']);
  assert.deepStrictEqual(p.prs, [
    { repo: 'o/front', label: 'frontend', env: 'prod', source: 'dev', target: 'master', deploy: null },
    { repo: 'o/chat', label: 'chat', env: 'prod', source: 'staging', target: 'prod-one', deploy: null },
  ]);
  assert.deepStrictEqual(p.manual.map(m => m.repo + ':' + m.env + ':' + m.branch + ':' + !!m.live), ['o/auth:prod:main:false', 'o/ai:prod:dev:true']);
  assert.deepStrictEqual(releasePlan(cfg, ['alpha']).prs.map(x => x.repo + ' ' + x.source + '→' + x.target), ['o/front dev→alpha']);
  assert.deepStrictEqual(releasePlan(cfg, ['alpha']).manual, []);
}
// ── newDeployFailures: only a transition into red, never a first sighting or a failed fetch ──
{
  const { newDeployFailures } = require('./releases-core');
  const prev = { a: { state: 'success' }, b: { state: 'failure' }, c: { state: 'running' }, d: { state: 'unknown' } };
  const next = { a: { state: 'failure' }, b: { state: 'failure' }, c: { state: 'failure' }, d: { state: 'failure' }, e: { state: 'failure' }, f: { state: 'success' } };
  assert.deepStrictEqual(newDeployFailures(prev, next), ['a', 'c']);
  assert.deepStrictEqual(newDeployFailures(null, next), []);
}

// ── release waves: config releaseOrder (labels or repo names), unlisted repos last ──
{
  const { releaseWaves, versionAtLeast } = require('./releases-core');
  const cfg = { releaseOrder: [['backend', 'o/id'], ['chat']], repos: [] };
  const rows = [{ repo: 'o/front', label: 'frontend' }, { repo: 'o/back', label: 'backend' }, { repo: 'o/chat', label: 'chat' }, { repo: 'o/id', label: 'identity' }, { repo: 'o/x', label: 'x' }];
  assert.deepStrictEqual(releaseWaves(cfg, rows).map(w => w.map(r => r.label)), [['backend', 'identity'], ['chat'], ['frontend', 'x']]);
  assert.deepStrictEqual(releaseWaves({ repos: [] }, rows.slice(0, 2)).map(w => w.length), [2], 'no order: one wave');
  assert.ok(versionAtLeast('1.96.0', '1.96.0') && versionAtLeast('1.100.1', '1.96.0') && !versionAtLeast('1.95.9', '1.96.0'));
  assert.ok(versionAtLeast('1.0.0', undefined), 'no minimum set');
  assert.deepStrictEqual(validateConfig({ envs: ['dev'], repos: [], releaseOrder: 'nope' }), ['releaseOrder: must be a list of waves (lists of repo labels or names)']);
}
{
  const { manualLeft } = require('./releases-core');
  const cfg = { repos: [
    { repo: 'o/ai', branches: { prod: 'dev' }, live: { prod: { from: 'o/infra:env/prod.tfvars@dev', match: '(x)' } } },
    { repo: 'o/jobs', branches: { prod: 'master' }, deployUrl: { prod: 'https://jenkins/jobs' } },
    { repo: 'o/media', branches: { prod: 'master' } },
    { repo: 'o/chat', branches: { staging: 'staging' } },
  ] };
  const left = manualLeft(cfg, [{ repo: 'o/chat', label: 'chat', env: 'staging', target: 'staging', deploy: null }, { repo: 'o/web', label: 'web', env: 'prod', target: 'master', deploy: 'd.yml' }],
    [{ repo: 'o/ai', label: 'ai', env: 'prod', branch: 'dev' }, { repo: 'o/jobs', label: 'jobs', env: 'prod', branch: 'master' }, { repo: 'o/media', label: 'media', env: 'prod', branch: 'master' }],
    { 'o/ai|prod': { behind: 3, compareUrl: 'c' }, 'o/media|prod': { behind: 0 } });
  assert.deepStrictEqual(left.map(x => [x.label, x.why, x.url]), [
    ['chat', 'merged, deploy by hand', 'https://github.com/o/chat/tree/staging'],
    ['ai', '3 commits not live', 'https://github.com/o/infra/edit/dev/env/prod.tfvars'],
    ['jobs', 'never confirmed deployed', 'https://jenkins/jobs'],
  ]); // media is live already; web deploys by CI
  assert.deepStrictEqual(validateConfig({ envs: ['prod'], repos: [{ repo: 'o/x', branches: { prod: 'm' }, deployUrl: { prod: 'http://x' } }] }), ['repos[0].deployUrl.prod: must be an https:// link']);
}
{
  // every hand-deployed repo of the release's envs is a hand stop (a PR step or not); one the release lists already isn't doubled
  const { handRepos } = require('./releases-core');
  const cfg = { repos: [
    { repo: 'o/lambda', label: 'lambda', branches: { dev: 'dev', prod: 'main' }, deploy: { prod: 'manual' }, promote: ['dev', 'prod'] },
    { repo: 'o/infra', label: 'infra', branches: { prod: 'dev' }, deploy: { prod: 'manual' } },
    { repo: 'o/api', label: 'api', branches: { dev: 'dev', prod: 'main' }, deploy: { prod: 'd.yml' } },
    { repo: 'o/chat', label: 'chat', branches: { dev: 'dev', alpha: 'alpha' }, deploy: { alpha: 'manual' } },
  ] };
  assert.deepStrictEqual(handRepos(cfg, ['prod'], [{ repo: 'o/infra', env: 'prod' }]), [{ repo: 'o/lambda', label: 'lambda', env: 'prod', branch: 'main', manual: true }]);
  assert.deepStrictEqual(handRepos(cfg, ['alpha'], []).map(x => x.label), ['chat']);
}
{
  const { runHas } = require('./releases-core');
  const ra = { running: true, id: 'p', rels: { p: { status: 'running' }, a: { status: 'stopped' } } };
  assert.deepStrictEqual([runHas(ra, 'p'), runHas(ra, 'a'), runHas(ra, 'x'), runHas({ running: true, id: 'p' }, 'p'), runHas({ ...ra, running: false }, 'p')], [true, false, false, true, false]);
}
{ // a refused merge that's only a required check still running: wait, don't stop
  const { checkRunning } = require('./releases-core');
  assert.strictEqual(checkRunning('Required status check "Production Build" is in progress. (405)'), 'Production Build');
  assert.strictEqual(checkRunning('Required status check "build" is expected. (405)'), 'build');
  assert.strictEqual(checkRunning('Pull Request is not mergeable (405)'), null);
}
{ // a push the deploy workflow's paths filter skips: nothing to deploy
  const { deployTriggered } = require('./releases-core');
  const wf = "on:\n  push:\n    branches: [main]\n    paths:\n      - 'server/**'\n      - package.json\n  workflow_dispatch:\njobs:\n  x:\n    paths: [nope]\n";
  assert.strictEqual(deployTriggered(wf, ['.github/workflows/semgrep.yml']), false);
  assert.strictEqual(deployTriggered(wf, ['server/a/b.js']), true);
  assert.strictEqual(deployTriggered(wf, ['package.json']), true);
  assert.strictEqual(deployTriggered("on:\n  push:\n    branches: [main]\n    paths-ignore: ['docs/**', '*.md']\n", ['docs/x.md', 'README.md']), false);
  assert.strictEqual(deployTriggered("on:\n  push:\n    branches: [main]\n    paths-ignore: ['docs/**']\n", ['src/a.js']), true);
  assert.strictEqual(deployTriggered("on:\n  push:\n    branches: [main]\n", ['x']), true, 'no filter');
  assert.strictEqual(deployTriggered(wf, []), true, 'no file list: assume it deploys');
}
{ // deployState: the newest run decides
  const { deployState } = require('./releases-core');
  assert.strictEqual(deployState([]), 'none');
  assert.strictEqual(deployState([{ status: 'waiting' }]), 'waiting', 'parked on required reviewers');
  assert.strictEqual(deployState([{ status: 'in_progress' }, { status: 'completed', conclusion: 'failure' }]), 'running', 'a re-run after a failure is running, not failed');
  assert.strictEqual(deployState([{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'failure' }]), 'success');
  assert.strictEqual(deployState([{ status: 'completed', conclusion: 'cancelled' }]), 'failure');
}
{ // polling cadence: a closed board only slows what nobody can see (refresh, stray scan); badge + ping keep pace
  const { releasePeriods } = require('./releases-core');
  const S = 1000, M = 60 * S;
  assert.deepStrictEqual(releasePeriods({ modalOpen: true }), { refresh: 5 * M, deploys: 60 * S, ping: 30 * S, stray: 90 * S });
  assert.deepStrictEqual(releasePeriods({ modalOpen: false }), { refresh: 15 * M, deploys: 60 * S, ping: 30 * S, stray: 5 * M });
  assert.deepStrictEqual(releasePeriods(), releasePeriods({ modalOpen: false }), 'defaults = closed, nothing in flight');
  assert.strictEqual(releasePeriods({ modalOpen: true, deploying: true }).deploys, 10 * S);
  assert.strictEqual(releasePeriods({ modalOpen: false, deploying: true }).deploys, 10 * S, "the footer badge follows a running deploy with the board closed too");
  assert.strictEqual(releasePeriods({ modalOpen: true, inFlight: true }).ping, 15 * S);
  assert.strictEqual(releasePeriods({ modalOpen: false, inFlight: true }).ping, 15 * S, 'a release in flight pings fast even when closed');
  assert.strictEqual(releasePeriods({ modalOpen: false, inFlight: true }).refresh, 15 * M, 'inFlight only touches ping');
}
{ // dev holds: lift on time, or on a green deploy that carries the held commit
  const { holdActive, activeHolds, HOLD_MS } = require('./releases-core');
  const at = '2026-11-02T10:00:00Z', t = Date.parse(at);
  const h = { id: 'a', repo: 'o/f', branch: 'dev', sha: 's1', at, until: new Date(t + HOLD_MS).toISOString() };
  assert.ok(holdActive(h, null, t + 1000), 'no deploy data: holds until it runs out');
  assert.ok(!holdActive(h, null, t + HOLD_MS), 'runs out');
  assert.ok(!holdActive(h, { runs: [{ sha: 's1', state: 'success', started: '2026-11-02T09:59:00Z' }] }, t + 1000), "the held commit's own green run lifts it");
  assert.ok(holdActive(h, { runs: [{ sha: 's1', state: 'failure', started: at }] }, t + 1000), 'a red deploy keeps holding');
  assert.ok(holdActive(h, { runs: [{ sha: 's0', state: 'success', started: '2026-11-02T09:50:00Z' }] }, t + 1000), 'an older run finishing late does not lift it');
  assert.ok(!holdActive(h, { runs: [{ sha: 's2', state: 'success', started: '2026-11-02T10:05:00Z' }] }, t + 1000), 'someone merged anyway: a later green run carries it too');
  const cfg = { repos: [{ repo: 'o/f', branches: { dev: 'dev', prod: 'master' } }] };
  const deploys = { 'o/f|dev': { runs: [{ sha: 's1', state: 'success', started: at }] } };
  assert.deepStrictEqual(activeHolds([h, { ...h, id: 'b', repo: 'o/x' }], cfg, deploys, t + 1000).map(x => x.id), ['b']);
}
{ // deployJobsState: a deploy is done when its own jobs are; the ClickUp bookkeeping jobs after it don't count
  const { deployJobsState } = require('./releases-core');
  const J = (name, status, conclusion = null) => ({ name, status, conclusion });
  assert.strictEqual(deployJobsState([J('build-and-deploy', 'completed', 'success'), J('clickup-sweep / ClickUp status', 'in_progress')]), 'success');
  assert.strictEqual(deployJobsState([J('build-and-deploy', 'in_progress'), J('clickup-released / ClickUp status', 'queued')]), 'running');
  assert.strictEqual(deployJobsState([J('build-and-deploy', 'completed', 'failure'), J('clickup-released / ClickUp status', 'completed', 'skipped')]), 'failure');
  assert.strictEqual(deployJobsState([J('plan', 'completed', 'success'), J('apply', 'completed', 'skipped'), J('prod / apply', 'in_progress')]), 'running');
  assert.strictEqual(deployJobsState([J('clickup-released / ClickUp status', 'in_progress')]), 'running', 'only bookkeeping jobs: not done');
  assert.strictEqual(deployJobsState([]), 'running');
}
// release: false — on the board (its compares are read) but never in a release plan or the release targets
{
  const { releasePlan: plan, releaseTargets: targets } = require('./releases-core');
  const cfg = { envs: ['dev', 'prod'], repos: [{ repo: 'o/web', branches: { dev: 'dev', prod: 'master' }, promote: ['dev', 'prod'] },
    { repo: 'o/app', release: false, branches: { dev: 'dev', prod: 'master' }, promote: ['dev', 'prod'] }] };
  assert.deepStrictEqual(validateConfig(cfg), []);
  assert.deepStrictEqual(plan(cfg, ['prod']).prs.map(p => p.repo), ['o/web']);
  assert.strictEqual(requestsFor(cfg).compares.length, 2);
  assert.deepStrictEqual(targets({ envs: ['dev', 'prod'], repos: [cfg.repos[1]] }), []);
  assert.ok(validateConfig({ ...cfg, repos: [{ ...cfg.repos[1], release: 'no' }] }).length);
}
{
  const { pauseActive, pauseDefaultUntil } = require('./releases-core');
  const t = new Date(2026, 10, 24, 22, 0).getTime();
  assert.strictEqual(new Date(pauseDefaultUntil(t)).getTime(), new Date(2026, 10, 25, 18, 0).getTime());
  assert.strictEqual(new Date(pauseDefaultUntil(new Date(2026, 10, 25, 1, 0).getTime())).getTime(), new Date(2026, 10, 25, 18, 0).getTime());
  const p = { by: 'a', until: new Date(t + 1000).toISOString() };
  assert.strictEqual(pauseActive(p, t), true);
  assert.strictEqual(pauseActive(p, t + 1000), false);
  assert.strictEqual(pauseActive(null, t), false);
}
{
  const { pauseExempt, pauseRead, pauseWriteCheck, pauseLiftCheck, pauseWhen } = require('./releases-core');
  const n0 = new Date(2026, 10, 24, 21).getTime();
  assert.strictEqual(pauseWhen(new Date(2026, 10, 25, 18).toISOString(), n0), 'Wed 18:00');
  assert.match(pauseWhen(new Date(2026, 11, 8, 18).toISOString(), n0), /8 Dec/);
  const t = Date.UTC(2026, 10, 24, 20), live = { by: 'ann', at: '2026-11-24T19:00:00.000Z', until: new Date(t + 3600e3).toISOString(), note: 'freeze' };
  // a rollback restores prod, a standalone repo's own PR is not a product release: both merge while paused
  assert.strictEqual(pauseExempt({ head: 'rollback/2026-11-24-01' }), true);
  assert.strictEqual(pauseExempt({ head: 'dev', standalone: true, releaseId: null }), true);
  assert.strictEqual(pauseExempt({ head: 'dev', standalone: true, releaseId: '2026-11-24-01' }), false);
  assert.strictEqual(pauseExempt({ head: 'release/x' }), false);
  // an unreadable pause.json never seen before is unknown (fail closed); seen before → the last one seen
  assert.deepStrictEqual(pauseRead({ error: 'HTTP 502' }, null, false, t), { unknown: 'HTTP 502' });
  assert.deepStrictEqual(pauseRead({ error: 'HTTP 502' }, live, true, t), { pause: live });
  assert.deepStrictEqual(pauseRead({ data: live }, null, false, t), { pause: live });
  // an expired pause reads as none (so release.paused fires null when it runs out)
  assert.deepStrictEqual(pauseRead({ data: live }, null, false, t + 7200e3), { pause: null });
  // pausing over a teammate's live pause is refused; over your own it replaces it
  assert.match(pauseWriteCheck(live, 'bob', t), /already paused by @ann/);
  assert.strictEqual(pauseWriteCheck(live, 'ANN', t), null);
  assert.strictEqual(pauseWriteCheck(null, 'bob', t), null);
  // Resume lifts only the pause the user saw: a newer one set meanwhile stays
  assert.strictEqual(pauseLiftCheck(live, live.at, t), null);
  assert.match(pauseLiftCheck({ ...live, at: '2026-11-24T19:30:00.000Z' }, live.at, t), /changed/);
  assert.strictEqual(pauseLiftCheck(live, undefined, t), null);
  assert.strictEqual(pauseLiftCheck(null, live.at, t), null);
}
{
  // a newer candidate replaces the pending release nobody finished signing, and leaves everything else alone
  const { supersedePlan } = require('./releases-core');
  const gradedAt = Date.parse('2026-12-16T01:00:00Z'), old = '2026-12-15T09:00:00Z', sources = { 'o/front': 'dev' };
  const rel = (o = {}, r = {}) => ({ id: 'r1', status: 'pending', openedAt: old, repos: [{ repo: 'o/front', source: 'dev', pr: { number: 1 }, ...r }], ...o });
  const plan = (...items) => { const p = supersedePlan(items, { gradedAt, sources }); return [p.open, p.close.map(m => m.id)]; };
  assert.deepStrictEqual(plan(), [true, []]);
  assert.deepStrictEqual(plan(rel()), [true, ['r1']]);
  assert.deepStrictEqual(plan(rel(), rel({ id: 'a1', env: 'alpha' })), [true, ['r1']], 'alpha is never judged on its own');
  assert.deepStrictEqual(plan(rel({ openedAt: '2026-12-16T05:00:00Z' })), [false, []], 'opened after the candidate was tested: already acted on');
  assert.deepStrictEqual(plan(rel({ openedAt: '2026-12-16T05:00:00Z', status: 'deployed' })), [false, []]);
  assert.deepStrictEqual(plan(rel({ openedAt: '2026-12-16T05:00:00Z', status: 'cancelled' })), [true, []]);
  assert.deepStrictEqual(plan(rel({}, { mergeSha: 'm' }), rel({ id: 'r2' })), [false, []], 'part of it is in prod: finish it');
  assert.deepStrictEqual(plan(rel({ kind: 'hotfix' })), [false, []]);
  assert.deepStrictEqual(plan(rel({ kind: 'rollback' })), [false, []]);
  assert.deepStrictEqual(plan(rel({}, { source: 'fix/login' })), [false, []], 'a custom branch is not in the candidate');
}
{
  const { needsApproval, approvals } = require('./releases-core');
  assert.ok(needsApproval('At least 1 approving review is required by reviewers with write access. (405)'));
  assert.ok(!needsApproval('Pull Request is not mergeable (405)'));
  const rv = (login, state) => ({ user: { login }, state });
  assert.strictEqual(approvals([rv('bob', 'APPROVED'), rv('bob', 'COMMENTED'), rv('al', 'APPROVED')], 'Al'), 1);
  assert.strictEqual(approvals([rv('bob', 'APPROVED'), rv('bob', 'CHANGES_REQUESTED')], 'al'), 0);
}
console.log('releases-core: all passed');
