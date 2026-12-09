// Every distinct state the Releases panel can show, one PNG each (<tab>-<state>.png), for a design audit.
// The full set is longer than run.js's 90 s cap, so it runs in parts:
//   SHOT_PART=1 npx electron scripts/shot/run.js scripts/shot/scenarios/releases-states.js <outDir> 1440 900
//   (parts 1..4; SHOT_ONLY=<name substring> shoots just the matching states, any part)
// Each state starts from a freshly reloaded page with empty localStorage, so no picker / tab / fold state leaks.
module.exports = async ({ inject, js, shot, wait }) => {
  const now = Date.now(), M = 60000, H = 60 * M, D = 24 * H;
  const iso = (ago) => new Date(now - ago).toISOString();
  const gh = (p) => 'https://github.com/LLSLtd/' + p;
  const R = (l) => 'LLSLtd/' + l;
  let n = 0;
  const sha = () => ((0x9f3c120 + (++n) * 7919) >>> 0).toString(16).padStart(7, '0') + 'e1d2c3b4a5f60718293a4b5c6d7e8f90'.slice(0, 33);
  const clone = (o) => JSON.parse(JSON.stringify(o));

  // ── The board (Environments) ──
  const envs = ['dev', 'alpha', 'staging', 'prod'];
  const TITLES = ['fix: session token refresh races the logout', 'feat: annotations on shared screen', 'chore: bump @llsltd/dbschemas to 4.14.1',
    'fix(back-office): plan editor loses unsaved seats', 'feat: offline mode for the PC app installer', 'fix: Safari drops the media track after 30 s',
    'refactor: split the workspace settings page', 'feat(identity): SSO domain claim for enterprise workspaces', 'fix: AI chat answers in the wrong language'];
  const commit = (pr, ago, k = pr) => ({ sha: sha(), title: pr ? `#${pr} ${TITLES[k % TITLES.length]}` : 'chore: update deploy script', date: iso(ago), author: ['maya-r', 'dan-cohen', 'noa-s', 'alex-b'][k % 4], url: gh('x/commit/1') });
  const run = (state, ago, extra = {}) => ({ state, date: iso(ago), url: gh('x/actions/runs/1'), runNumber: 412, ...extra });
  const next = (to, ahead, behind = 0, extra = {}) => ({ to, ahead, behind, url: gh('x/compare'), backUrl: gh('x/compare/back'), ...extra });
  const cell = (env, pr, ago, extra = {}) => ({ env, branch: env === 'prod' ? 'main' : env, deploy: 'deploy.yml', commit: commit(pr, ago), run: run('success', ago), nexts: [], ...extra });
  const uses = (env) => ({ env, uses: 'dev' });
  const commitsList = (k) => Array.from({ length: k }, (_, i) => ({ sha: sha(), title: `#${1790 - i} ${TITLES[i % TITLES.length]}`, url: gh('frontend/commit/1') }));
  function gridRows() {
    n = 0;
    const app = [
      ['frontend', [cell('dev', 1756, 15 * M, { run: run('running', 2 * M), nexts: [next('alpha', 64, 0, { commits: commitsList(10) }), next('prod', 366, 1, { commits: commitsList(10) })] }), cell('alpha', 1543, 11 * D), cell('staging', 1245, 28 * D), cell('prod', 1748, 2 * H)]],
      ['backend', [cell('dev', 2469, 12 * M, { nexts: [next('alpha', 27), next('prod', 18, 0, { commits: commitsList(10).slice(0, 8) })] }), cell('alpha', 2410, 11 * D), cell('staging', 2030, 77 * D), cell('prod', 2464, 7 * H)]],
      ['pc-app', [cell('dev', 318, 3 * H, { nexts: [next('alpha', 4), next('prod', 9)] }), cell('alpha', 301, 6 * D), uses('staging'), cell('prod', 309, 4 * D, { run: run('partial', 4 * D, { failed: [{ job: 'release', step: 'Submit to the Microsoft Store' }] }) })]],
    ];
    const svc = [
      ['auth-server', 52, 4, 50], ['identity-server', 153, 15, 151], ['back-office', 427, 11, 423], ['frontline-io-AI', 66, 2, 65],
      ['AI-chat-front', 190, 5, 188, 165], ['remote-support-web', 561, 14, 555, 419], ['Websocket', 17, 2, 16], ['mediaserver', 11, 0, 10],
    ].map(([l, d, w, p, st]) => [l, [cell('dev', d, 32 * M, { nexts: [next('prod', w, l === 'back-office' ? 3 : 0)].concat(st ? [next('staging', w + 2)] : []) }), uses('alpha'), st ? cell('staging', st, 35 * D) : uses('staging'), cell('prod', p, D)]]);
    svc.push(['frontline-jobs', [cell('dev', 26, 32 * M, { run: run('failure', 32 * M, { failed: [{ job: 'deploy', step: 'push image' }] }), nexts: [next('prod', 2)] }), null, null, cell('prod', 25, 14 * D)]]);
    svc.push(['atlas-search', [cell('dev', 0, 39 * 7 * D, { deploy: 'manual', run: null }), uses('alpha'), uses('staging'), cell('prod', 0, 39 * 7 * D, { deploy: 'manual', run: null })]]);
    svc.push(['partlens-embed-lambda-customer-indexer', [cell('dev', 20, 33 * M, { nexts: [next('prod', 2)] }), uses('alpha'), uses('staging'),
      cell('prod', 19, D, { deploy: 'manual', run: null, live: { sha: 'bbbbbbb000', title: '#19 feat: index customer manuals by part number', date: iso(D), url: 'u', compareUrl: 'u', behind: 2, from: 'LLSLtd/release-config:live.json' } })]]);
    return [...app.map(([l, c]) => ({ repo: R(l), label: l, group: 'App', cells: c })), ...svc.map(([l, c]) => ({ repo: R(l), label: l, group: 'Services', cells: c }))];
  }
  const rows0 = gridRows();
  const ORDER = [['frontline-jobs', 'Websocket', 'mediaserver'], ['auth-server', 'identity-server', 'back-office', 'frontline-io-AI', 'backend'],
    ['atlas-search', 'partlens-embed-lambda-customer-indexer'], ['AI-chat-front', 'remote-support-web'], ['frontend', 'pc-app']];
  const configOf = (rows) => ({
    envs, releaseOrder: ORDER,
    releaseTicket: { repo: R('frontend') },
    repos: rows.map(r => ({
      repo: r.repo, label: r.label, group: r.group, branches: { dev: 'dev', alpha: 'alpha', staging: 'staging', prod: 'main' },
      promote: r.group === 'App' ? [['dev', 'alpha'], ['dev', 'prod']] : ['AI-chat-front', 'remote-support-web'].includes(r.label) ? [['dev', 'staging'], ['dev', 'prod']] : ['dev', 'prod'],
      deploy: { dev: 'deploy.yml', alpha: 'deploy.yml', staging: 'deploy.yml', prod: ['atlas-search', 'partlens-embed-lambda-customer-indexer'].includes(r.label) ? 'manual' : 'deploy.yml' },
    })),
  });
  const ME = 'alex-b';
  const av = (c) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="${c}"/><circle cx="24" cy="19" r="9" fill="#fff" opacity=".85"/><rect x="10" y="32" width="28" height="18" rx="9" fill="#fff" opacity=".85"/></svg>`)}#a`;
  const approvers = (x = {}) => ({ org: 'LLSLtd', team: 'release-approvers', exists: true, canEdit: true, me: ME, isApprover: true, meClickup: true,
    members: [['alex-b', '#5b7cfa'], ['maya-r', '#e0712c'], ['dan-cohen', '#2fa36b'], ['noa-s', '#a347c9']].map(([login, c]) => ({ login, avatar: av(c) })), ...x });

  // ── The nightly release candidate ──
  const evidence = { runUrl: gh('regression/actions/runs/9'), reportUrl: 'https://example.com/report', kind: 'nightly', runId: 123 };
  const shas = {
    [R('frontend')]: { sha: sha(), source: 'dev', target: 'main', tested: true }, [R('backend')]: { sha: sha(), source: 'dev', target: 'main', tested: true },
    [R('identity-server')]: { sha: sha(), source: 'dev', target: 'main', tested: true }, [R('remote-support-web')]: { sha: sha(), source: 'dev', target: 'main', tested: true },
    [R('auth-server')]: { sha: sha(), source: 'dev', target: 'main', tested: true }, [R('back-office')]: { sha: sha(), source: 'dev', target: 'main', tested: true },
    [R('mediaserver')]: { sha: sha(), source: 'dev', target: 'main', tested: false }, [R('frontline-jobs')]: { sha: sha(), source: 'dev', target: 'main', tested: false },
  };
  const it = (text, tag, key, more) => ({ text, tag, url: 'https://example.com/report#x', ...(key ? { key } : {}), ...(more ? { more } : {}) });
  const SHIP_RULES = [{ id: 'evidence', level: 'ship', text: 'Every module reported', items: [], total: 0 }, { id: 'critical', level: 'ship', text: 'No new critical failure', items: [], total: 0 },
    { id: 'minor', level: 'ship', text: 'No new minor failure', items: [], total: 0 }, { id: 'coverage', level: 'ship', text: 'Scenario counts held', items: [], total: 0 },
    { id: 'checks', level: 'ship', text: 'No suite turned red', items: [], total: 0 }, { id: 'age', level: 'ship', text: 'Evidence is 9 h old', items: [], total: 0 }];
  const HOLD_RULES = [
    { id: 'critical', level: 'hold', text: '2 new critical failures', total: 2, items: [it('Login with SSO redirects to a blank page after the consent screen', 'identity-server', 'c1'), it('Remote session drops after 30 s on Safari 18', 'remote-support-web', 'c2', 3)] },
    { id: 'evidence', level: 'hold', text: '3 modules did not report', total: 3, items: [it('Back office · Plans and seats'), it('Media server · Recording'), it('PC app · Offline installer')] },
    { id: 'spec', level: 'look', text: '1 product question', total: 1, items: [it('Should a guest see the recording banner before joining the call? The scenario expects it before, the app shows it after the guest joins.', 'frontend', 's1')] },
    { id: 'minor', level: 'look', text: '7 new minor failures', total: 7, items: [it('Workspace settings: saving the logo shows a stale preview', 'frontend', 'm1'), it('AI chat answers in English for a Hebrew question', 'AI-chat-front', 'm2'), it('Plan editor: seat count resets on tab switch', 'back-office', 'm3')] },
    { id: 'fixer', level: 'look', text: 'Fixer patched the app', total: 1, items: [it('frontend: guarded a null workspace in useFlags()', 'frontend')] },
    { id: 'checks', level: 'look', text: '2 suites turned red', total: 2, items: [it('auth-server · unit'), it('back-office · e2e')] },
    ...SHIP_RULES.filter(r => ['coverage', 'age'].includes(r.id)),
  ];
  const LOOK_RULES = [
    { id: 'minor', level: 'look', text: '2 new minor failures', total: 2, items: [it('Workspace settings: saving the logo shows a stale preview', 'frontend', 'm1'), it('AI chat answers in English for a Hebrew question', 'AI-chat-front', 'm2')] },
    { id: 'coverage', level: 'look', text: 'Ran fewer scenarios', total: 4, items: [it('Remote support · 212 → 198'), it('Back office · 88 → 80'), it('Identity · 64 → 61')] },
    ...SHIP_RULES.filter(r => !['minor', 'coverage'].includes(r.id)),
  ];
  const rcBase = { night: iso(9 * H), evidence, shas, blockers: [], flags: {} };
  const RC = {
    reading: { night: iso(9 * H) },
    running: { night: iso(3 * H), running: true, runUrl: evidence.runUrl },
    slow: { night: iso(8 * H), running: true, runUrl: evidence.runUrl },
    error: { night: iso(9 * H), error: "GitHub: the regression report artifact of run #9182 has expired (kept 7 days)" },
    released: { ...rcBase, level: 'ship', released: true, rules: SHIP_RULES },
    ship: { ...rcBase, level: 'ship', rules: SHIP_RULES, ai: null },
    look: { ...rcBase, level: 'look', rules: LOOK_RULES, ai: { text: 'Release after one check: two cosmetic failures are new tonight; coverage dipped because the remote-support runner restarted.' } },
    hold: { ...rcBase, level: 'hold', rules: HOLD_RULES, blockers: [{ key: 'c1' }, { key: 'c2' }, { key: 'm1' }], fixPr: { url: gh('regression/pull/88'), open: true, merged: false },
      ai: { text: "Don't release: SSO login breaks on identity-server and Safari remote sessions drop after 30 s. Both are new tonight." } },
  };
  RC.demo = { ...RC.ship, demo: true, rules: SHIP_RULES.map((r, i) => ({ ...r, id: 'demo' + i })), plan: [
    { label: 'frontend', target: 'main', ahead: 366, url: 'u' }, { label: 'backend', target: 'main', ahead: 18, url: 'u' }, { label: 'identity-server', target: 'main', error: 'branch protection: 1 review required', url: 'u' },
    { label: 'Websocket', target: 'main', ahead: 0, url: 'u' }, { label: 'mediaserver', target: 'main', ahead: 0, url: 'u' }] };
  const rcFixView = (ready) => ({ runId: 123, ready, rerunAt: null, states: ready
    ? { c1: { kind: 'green', causeKeys: ['c1'], url: gh('identity-server/pull/160'), by: 'fix agent' }, c2: { kind: 'review', causeKeys: ['c2'], url: gh('remote-support-web/pull/570'), text: 'changes the reconnect timer' }, m1: { kind: 'merged', causeKeys: ['m1'], url: 'u' } }
    : { c1: { kind: 'working', causeKeys: ['c1'], by: 'fix agent', text: 'reading the trace' }, c2: { kind: 'running', causeKeys: ['c2'], by: 'fix agent', text: 'running the Safari scenario' }, m1: { kind: 'red', causeKeys: ['m1'], url: 'u', text: 'still fails on the stale preview' } } });

  // ── Releases (history items / the release in flight) ──
  let prn = 2400;
  const pr = (l) => ({ number: ++prn, url: gh(l + '/pull/' + prn) });
  const repo = (l, x = {}) => ({ repo: R(l), label: l, source: 'dev', target: 'main', pr: pr(l), baseSha: sha(), headSha: sha(), mergeSha: null, mergedAt: null, closed: false, signers: [], deploy: null, ...x });
  const merged = (l, dep, x = {}) => repo(l, { mergeSha: sha(), mergedAt: iso(40 * M), deploy: dep, ...x });
  const ok = (ago = 30 * M) => ({ state: 'success', url: 'u', at: iso(ago) });
  const rel = (id, x = {}) => ({ id, kind: 'release', env: 'prod', status: 'pending', openedAt: iso(2 * H), updatedAt: iso(20 * M), openedBy: { login: 'maya-r' }, signedBy: [], manual: [], flags: null, repos: [], ...x });
  const CHANGES = [{ n: 1749, title: 'fix: session token refresh races the logout' }, { n: 1752, title: 'feat: annotations on shared screen' }, { n: 1755, title: 'fix(workspace): logo preview goes stale after save' }, { n: 1756, title: 'chore: bump @llsltd/dbschemas to 4.14.1' }];
  const pendingRepos = () => [
    repo('frontend', { health: { backMerge: { url: 'u', number: 2471, conflict: false } }, changes: CHANGES, ahead: 366 }),
    repo('backend', { health: { dbBump: { from: '4.12.0', to: '4.14.1', prod: [{ label: 'auth-server', version: '4.12.0' }, { label: 'backend', version: '4.14.1' }] } } }),
    repo('auth-server', { health: { fromSource: { n: 3, from: 'dev', titles: ['feat: rotate signing keys', 'fix: refresh cookie path', 'chore: logs'] } } }),
    repo('identity-server', { health: { checks: 'fail' } }),
    repo('back-office', { health: { conflict: true } }),
    repo('Websocket'), repo('pc-app'),
  ];
  const FLAGS = { blocked: [{ key: 'ai-chat-v2', why: 'On in prod for 3 workspaces: promote would turn it off' }], new: ['remote-annotations', 'pc-app-offline-mode'],
    changed: [{ key: 'media-recording', fields: ['enabled', 'plans'] }, { key: 'whiteboard', fields: ['FeaturesPage'] }, { key: 'sso-domains', fields: ['FeaturesPage'] }, { key: 'smart-glasses', fields: ['FeaturesPage'] }] };
  const historyItems = () => {
    prn = 2300;
    const t = (d, h = 0) => iso(d * D + h * H);
    return [
      rel('2026-11-16-1', { status: 'pending', openedAt: iso(2 * H), repos: pendingRepos() }),
      rel('2026-11-15-2', { kind: 'hotfix', status: 'deployed', openedAt: t(1, 3), openedBy: { login: 'dan-cohen' }, signedBy: [{ login: 'dan-cohen' }, { login: 'noa-s' }], repos: [merged('identity-server', ok(D))], ticket: { url: 'u', name: 'Release 2026-11-15-2' } }),
      rel('2026-11-15-1', { status: 'deployed', version: '5.42.0', openedAt: t(1, 9), signedBy: [{ login: 'maya-r' }, { login: 'alex-b' }], repos: ['frontend', 'backend', 'auth-server', 'Websocket', 'mediaserver'].map(l => merged(l, ok(D))), ticket: { url: 'u', name: 'Release v5.42.0' } }),
      rel('2026-11-14-1', { env: 'alpha', status: 'deployed', openedAt: t(2, 2), repos: ['frontend', 'backend', 'pc-app'].map(l => merged(l, ok(2 * D), { target: 'alpha' })) }),
      rel('2026-11-13-1', { status: 'deploy-failed', version: '5.41.2', openedAt: t(3, 5), signedBy: [{ login: 'maya-r' }, { login: 'noa-s' }], repos: [merged('frontend', ok(3 * D)), merged('frontline-jobs', { state: 'failure', url: 'u', at: t(3) })] }),
      rel('2026-11-12-2', { kind: 'standalone', status: 'deployed', openedAt: t(4, 1), openedBy: { login: 'noa-s' }, repos: [merged('pc-app', ok(4 * D))] }),
      rel('2026-11-12-1', { status: 'cancelled', openedAt: t(4, 6), cancelled: { by: 'maya-r', at: t(4, 5), never: ['frontend', 'backend'] }, repos: [repo('frontend', { closed: true }), repo('backend', { closed: true })] }),
      rel('2026-11-11-1', { status: 'partial', version: '5.41.0', openedAt: t(5, 4), cancelled: { by: 'alex-b', at: t(5, 2), never: ['back-office'] }, signedBy: [{ login: 'maya-r' }, { login: 'alex-b' }], repos: [merged('auth-server', ok(5 * D)), merged('identity-server', ok(5 * D)), repo('back-office', { closed: true })] }),
      rel('2026-11-10-1', { kind: 'rollback', rollbackOf: '2026-11-09-1', status: 'deployed', openedAt: t(6, 2), signedBy: [{ login: 'dan-cohen' }, { login: 'alex-b' }], repos: [merged('remote-support-web', ok(6 * D))] }),
      rel('2026-11-09-1', { status: 'deployed', version: '5.40.0', openedAt: t(7, 3), afterTheFact: true, repos: [merged('remote-support-web', ok(7 * D), { unsigned: true }), merged('AI-chat-front', ok(7 * D), { unsigned: true })] }),
      rel('2026-11-08-1', { env: 'staging', status: 'deployed', openedAt: t(8, 2), repos: [merged('AI-chat-front', ok(8 * D), { target: 'staging' }), merged('remote-support-web', ok(8 * D), { target: 'staging' })] }),
      rel('2026-11-06-1', { status: 'deployed', version: '5.39.1', openedAt: t(10, 4), signedBy: [{ login: 'maya-r' }], repos: [merged('backend', ok(10 * D), { lateSigners: ['noa-s'] }), merged('Websocket', ok(10 * D))] }),
      rel('2026-11-04-1', { status: 'abandoned', openedAt: t(12, 1), repos: [repo('mediaserver', { closed: true })] }),
      rel('2026-10-28-1', { status: 'deployed', version: '5.38.0', imported: true, openedAt: t(19, 2), repos: ['frontend', 'backend', 'identity-server', 'back-office', 'auth-server', 'frontline-io-AI'].map(l => merged(l, ok(19 * D))) }),
    ];
  };
  // finished releases only (no release in flight): the Release tab shows the candidate + picker
  const pastOnly = () => historyItems().slice(1);

  // ── Timeline: deploy runs on CI envs, merges on hand-deployed ones, over ~3 weeks ──
  function timelineResults(rows) {
    const history = {}, deploys = {};
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (const r of rows) for (const e of envs) {
      const k = `${r.repo}|${e}`, hand = r.label === 'atlas-search' || (e === 'prod' && r.label.startsWith('partlens'));
      const per = e === 'dev' ? 1.3 : e === 'prod' ? 3.5 : 6;
      const runs = [];
      for (let ago = rnd() * D; ago < 24 * D; ago += (0.4 + rnd() * 1.6) * per * D) {
        const x = rnd(), state = x < 0.08 ? 'failure' : x < 0.12 ? 'partial' : 'success';
        runs.push({ sha: sha(), title: `#${1000 + Math.floor(rnd() * 900)} ${TITLES[Math.floor(rnd() * TITLES.length)]}`, date: iso(ago), url: 'u', state, actor: ['maya-r', 'dan-cohen', 'noa-s'][Math.floor(rnd() * 3)] });
      }
      if (hand || r.cells.find(c => c && c.env === e && c.uses) || !r.cells.find(c => c && c.env === e)) history[k] = hand ? runs.slice(0, 2) : [];
      else { deploys[k] = { state: 'success', runs }; history[k] = runs; }
    }
    return { history, deploys };
  }

  const baseState = (x = {}) => {
    const rows = clone(rows0);
    return { source: 'LLSLtd/release-config:releases.json@main', updatedAt: iso(2 * M), config: configOf(rows), grid: { envs, rows }, rc: clone(RC.hold),
      history: { repo: 'LLSLtd/release-manifests', items: pastOnly() }, approvers: approvers(), appVersion: '9.4.0', ...x };
  };

  // ── Release run (the picker's Start: live per-PR results) ──
  prn = 2500;
  const rr = (l, env, x = {}) => ({ repo: R(l), label: l, env, source: 'dev', target: env === 'prod' ? 'main' : env, pr: pr(l), ahead: 12, status: 'ok', checks: 'pass', conflict: false, ...x });
  const runBlocked = () => ({ envs: ['alpha', 'prod'], startedAt: now - 6 * M, running: false, rows: [
    rr('frontend', 'prod', { status: 'blocked', ahead: 366, conflict: true, checks: 'fail', backMerge: { url: 'u', number: 2477, conflict: true }, advisory: ['lint', 'size-limit'], knownFailing: ['e2e-safari'] }),
    rr('identity-server', 'prod', { status: 'blocked', ahead: 15, dbschemas: { used: ['Workspace.ssoDomains', 'User.mfaPolicy'], shipped: '4.12.0', latest: '4.14.1' }, fromSource: { n: 4, from: 'dev', titles: ['feat: SSO domain claim', 'fix: consent copy', 'chore: deps'] } }),
    rr('frontline-jobs', 'prod', { status: 'blocked', ahead: 2, checks: 'fail', builds: 'none' }),
    rr('back-office', 'prod', { status: 'error', pr: null, ahead: 0, checks: null, conflict: null, error: 'GitHub API: 502 Bad Gateway while opening the release PR (dev → main)' }),
    rr('AI-chat-front', 'prod', { dbschemas: { otherLine: true, shipped: '3.9.0', latest: '4.14.1' } }),
    rr('backend', 'prod', { checks: 'pending', conflict: null }), rr('pc-app', 'prod', { checks: 'pending' }),
    rr('auth-server', 'prod'), rr('Websocket', 'prod'), rr('mediaserver', 'prod'), rr('remote-support-web', 'prod', { dbschemas: { shipped: '4.14.1', latest: '4.14.1' } }), rr('frontend', 'alpha', { ahead: 64 }),
    rr('atlas-search', 'prod', { status: 'nothing', pr: null }), rr('frontline-io-AI', 'prod', { closed: true }),
  ], manual: [{ repo: R('partlens-embed-lambda-customer-indexer'), label: 'partlens-embed-lambda-customer-indexer', env: 'prod' }],
    flags: { release: FLAGS }, signoff: { ok: false, count: 1, need: 2, signers: [{ login: ME }], gaps: [{ login: 'maya-r', missing: [{ label: 'frontend' }, { label: 'identity-server', older: true }] }] } });
  const runRunning = () => ({ envs: ['prod'], startedAt: now - 40000, running: true, rows: [
    rr('frontend', 'prod', { running: true, pr: null }), rr('backend', 'prod', { running: true, checks: 'pending', conflict: null }), rr('auth-server', 'prod', { running: true, pr: null }),
    rr('identity-server', 'prod'), rr('Websocket', 'prod'), rr('back-office', 'prod', { running: true, pr: null }),
  ], manual: [] });
  const runSigned = () => ({ envs: ['alpha', 'prod'], startedAt: now - 12 * M, running: false, rows: ['frontend', 'backend', 'auth-server', 'identity-server', 'Websocket'].map(l => rr(l, 'prod')).concat([rr('frontend', 'alpha'), rr('pc-app', 'alpha')]),
    manual: [], signoff: { ok: true, count: 2, need: 2, signers: [{ login: ME }, { login: 'maya-r' }], gaps: [] } });
  const runError = () => ({ envs: ['prod'], startedAt: now - 3 * M, running: false, rows: [
    rr('frontend', 'prod', { status: 'error', pr: null, checks: null, conflict: null, error: 'Resource not accessible by integration: the token cannot open PRs into main' }),
    rr('backend', 'prod', { status: 'error', pr: null, checks: null, conflict: null, error: 'dev and main have no common history' }),
    rr('Websocket', 'prod', { status: 'nothing', pr: null }), rr('mediaserver', 'prod', { status: 'nothing', pr: null }),
  ], manual: [] });

  // ── In-flight variants of the pending release ──
  const withItems = (first) => [first, ...pastOnly()];
  const mergedFlight = () => rel('2026-11-16-1', { status: 'merged', version: '5.43.0', openedAt: iso(70 * M), updatedAt: iso(5 * M), signedBy: [{ login: 'maya-r' }, { login: ME }], repos: [
    merged('frontline-jobs', ok(30 * M)), merged('Websocket', { state: 'success', skipped: true, url: 'u', at: iso(30 * M) }),
    merged('auth-server', ok(20 * M)), merged('identity-server', { state: 'in_progress', runUrl: 'u', startedAt: iso(4 * M), typicalMs: 9 * M }),
    merged('back-office', { state: 'waiting', awaiting: true, runUrl: 'u' }), merged('backend', { state: 'in_progress', runUrl: 'u', startedAt: iso(2 * M), typicalMs: 6 * M }),
    merged('frontend', { state: 'queued', runUrl: 'u' }), merged('pc-app', ok(10 * M)) ] });
  const healthOf = (items) => { const m = items[0], h = {}; for (const r of m.repos) if (r.label === 'auth-server') h[r.repo + '|' + r.mergeSha] = { ok: true, status: 200, url: 'u' }; else if (r.label === 'pc-app') h[r.repo + '|' + r.mergeSha] = { ok: false, status: 503, url: 'u' }; return h; };

  const S = []; // [part, name, () => ({ state, tab, steps, open, pre })]
  const add = (part, name, f) => S.push([part, name, f]);
  const click = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('no ${sel.replace(/'/g, '')}'); el.click(); return true; })()`;
  const hover = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('no ${sel.replace(/'/g, '')}'); el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); return true; })()`;
  const setSrc = (key, v) => `(() => { const el = document.querySelector('[data-src="${key}"]'); if (!el) throw new Error('no src ${key}'); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`;

  // ─── Part 1: Release tab — nightly candidate + picker ───
  for (const k of ['reading', 'running', 'slow', 'error', 'released', 'ship', 'demo', 'look', 'hold'])
    add(1, `release-rc-${k === 'slow' ? 'running-slow' : k}`, () => ({ state: baseState({ rc: clone(RC[k]) }), tab: 'release' }));
  add(1, 'release-rc-error-retrying', () => ({ state: baseState({ rc: { ...clone(RC.error), loading: true } }), tab: 'release' }));
  add(1, 'release-rc-hold-folds-open', () => ({ state: baseState(), tab: 'release', steps: [click('[data-act="rcMore"]'), click('[data-act="rcShas"]')] }));
  add(1, 'release-rc-ship-commits-open', () => ({ state: baseState({ rc: clone(RC.ship) }), tab: 'release', steps: [click('[data-act="rcShas"]')] }));
  add(1, 'release-rc-hold-armed', () => ({ state: baseState(), tab: 'release', steps: [click('[data-act="rcRelease"]')] }));
  add(1, 'release-rc-hold-fixing', () => ({ state: baseState({ rcFixView: rcFixView(false) }), tab: 'release' }));
  add(1, 'release-rc-hold-fix-ready', () => ({ state: baseState({ rcFixView: rcFixView(true) }), tab: 'release' }));
  add(1, 'release-rc-hold-rerunning', () => ({ state: baseState({ rcFixView: { ...rcFixView(true), rerunAt: now - 5 * M } }), tab: 'release' }));
  add(1, 'release-rc-refreshing', () => ({ state: baseState({ rc: { ...clone(RC.hold), loading: true } }), tab: 'release' }));
  add(1, 'release-rc-ai-pending', () => ({ state: baseState({ rc: { ...clone(RC.look), ai: null } }), tab: 'release' }));
  add(1, 'release-rc-ai-failed', () => ({ state: baseState({ rc: { ...clone(RC.look), ai: { error: 'Claude: overloaded (529)' } } }), tab: 'release' }));
  add(1, 'release-rc-flags-error', () => ({ state: baseState({ rc: { ...clone(RC.look), flags: { error: 'back office: 401 Unauthorized' }, ai: { error: 'timed out' } } }), tab: 'release' }));
  add(1, 'release-rc-not-approver', () => ({ state: baseState({ approvers: approvers({ isApprover: false, canEdit: false, me: 'guest-dev' }) }), tab: 'release' }));
  add(1, 'release-picker', () => ({ state: baseState({ rc: { off: true } }), tab: 'release' }));
  add(1, 'release-picker-all-envs', () => ({ state: baseState({ rc: { off: true } }), tab: 'release', steps: [click('[data-act="relToggle"][data-env="alpha"]'), click('[data-act="relToggle"][data-env="staging"]')] }));
  add(1, 'release-picker-no-env', () => ({ state: baseState({ rc: { off: true } }), tab: 'release', steps: [click('[data-act="relToggle"][data-env="prod"]')] }));
  add(1, 'release-picker-leftout', () => ({ state: baseState({ rc: { off: true } }), tab: 'release', steps: [click(`[data-act="relRepo"][data-repo="${R('frontline-jobs')}"]`), click(`[data-act="relRepo"][data-repo="${R('auth-server')}"]`)] }));
  add(1, 'release-picker-none-ticked', () => ({ state: baseState({ rc: { off: true } }), tab: 'release', steps: [click('[data-act="relReposAll"]')] }));

  // ─── Part 2: picker variants, hotfix, release run ───
  const brs = Array.from({ length: 14 }, (_, i) => ({ name: ['fix/sso-blank-page', 'fix/safari-media-track', 'feature/annotations', 'release/5.43', 'hotfix/logo-preview', 'dev', 'alpha', 'staging', 'chore/deps-nov', 'feature/offline-installer', 'fix/plan-editor-seats', 'spike/webrtc-sfu', 'renovate/react-19', 'feature/ai-chat-hebrew'][i],
    at: iso((i + 1) * 5 * H), by: ['maya-r', 'dan-cohen', 'noa-s', 'alex-b'][i % 4], pr: i % 3 === 0 ? { n: 1760 + i, base: 'dev' } : null }));
  const branches = Object.fromEntries(rows0.map(r => [r.repo, brs]));
  add(2, 'release-picker-advanced', () => ({ state: baseState({ rc: { off: true }, branches }), tab: 'release', steps: [click('[data-act="relAdv"]')] }));
  add(2, 'release-picker-advanced-custom', () => ({ state: baseState({ rc: { off: true }, branches }), tab: 'release', steps: [click('[data-act="relAdv"]'), setSrc(`${R('frontend')}|prod`, 'fix/sso-blank-page'), setSrc(`${R('identity-server')}|prod`, 'release/5.43')] }));
  add(2, 'release-picker-branch-menu', () => ({ state: baseState({ rc: { off: true }, branches }), tab: 'release', steps: [click('[data-act="relAdv"]'),
    `(() => { const el = document.querySelector('[data-src="${R('backend')}|prod"]'); el.value = 'fix'; el.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); return true; })()`] }));
  add(2, 'release-picker-branch-loading', () => ({ state: baseState({ rc: { off: true } }), tab: 'release', steps: [click('[data-act="relAdv"]'),
    `(() => { const el = document.querySelector('[data-src="${R('backend')}|prod"]'); el.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); return true; })()`] }));
  add(2, 'release-picker-watch-bell', () => ({ state: baseState({ rc: { off: true } }), tab: 'release', pre: `prSettings = { ...prSettings, enabled: true, repos: ['${R('frontend')}', '${R('backend')}'] }; true` }));
  add(2, 'release-picker-locked-version', () => ({ state: baseState({ rc: { off: true }, appVersion: '9.1.0', config: { ...configOf(clone(rows0)), minOverlord: '9.3.0' } }), tab: 'release' }));
  add(2, 'release-picker-locked-not-approver', () => ({ state: baseState({ rc: { off: true }, approvers: approvers({ isApprover: false, canEdit: false, me: 'guest-dev' }) }), tab: 'release' }));
  add(2, 'release-picker-join-pending', () => ({ state: baseState({ history: { repo: 'LLSLtd/release-manifests', items: historyItems() } }), tab: 'release', steps: [click('[data-act="releaseMenu"]')] }));
  add(2, 'release-picker-join-separate', () => ({ state: baseState({ history: { repo: 'LLSLtd/release-manifests', items: historyItems() } }), tab: 'release', steps: [click('[data-act="releaseMenu"]'), click('[data-act="relSep"]')] }));
  add(2, 'release-hotfix', () => ({ state: baseState({ rc: { off: true }, branches }), tab: 'release', steps: [click('[data-act="relHot"]')] }));
  add(2, 'release-hotfix-filled', () => ({ state: baseState({ rc: { off: true }, branches }), tab: 'release', steps: [click('[data-act="relHot"]'),
    click(`[data-act="relRepo"][data-repo="${R('identity-server')}"]`), click(`[data-act="relRepo"][data-repo="${R('frontend')}"]`), click(`[data-act="relRepo"][data-repo="${R('Websocket')}"]`),
    setSrc(`${R('identity-server')}|prod`, 'fix/sso-blank-page'), setSrc(`${R('Websocket')}|prod`, 'dev')] }));
  add(2, 'release-hotfix-ready', () => ({ state: baseState({ rc: { off: true }, branches }), tab: 'release', steps: [click('[data-act="relHot"]'),
    click(`[data-act="relRepo"][data-repo="${R('identity-server')}"]`), setSrc(`${R('identity-server')}|prod`, 'fix/sso-blank-page')] }));
  add(2, 'release-run-running', () => ({ state: baseState({ releaseRun: runRunning() }), tab: 'release' }));
  add(2, 'release-run-blocked', () => ({ state: baseState({ releaseRun: runBlocked() }), tab: 'release' }));
  add(2, 'release-run-blocked-ready-open', () => ({ state: baseState({ releaseRun: runBlocked() }), tab: 'release', steps: [click('[data-act="rrHealthy"]'), click('[data-act="flagCopy"]')] }));
  add(2, 'release-run-signed', () => ({ state: baseState({ releaseRun: runSigned() }), tab: 'release' }));
  add(2, 'release-run-signed-armed', () => ({ state: baseState({ releaseRun: runSigned() }), tab: 'release', steps: [click('[data-act="relMerge"]')] }));
  add(2, 'release-run-cancel-armed', () => ({ state: baseState({ releaseRun: runSigned() }), tab: 'release', steps: [click('[data-act="relCancel"]')] }));
  add(2, 'release-run-cancelling', () => ({ state: baseState({ releaseRun: runSigned(), cancelling: 'run' }), tab: 'release' }));
  add(2, 'release-run-signing', () => ({ state: baseState({ releaseRun: runBlocked(), signing: true }), tab: 'release' }));
  add(2, 'release-run-error', () => ({ state: baseState({ releaseRun: runError() }), tab: 'release' }));
  add(2, 'release-run-picker-open', () => ({ state: baseState({ releaseRun: runBlocked() }), tab: 'release', steps: [click('[data-act="releaseMenu"]')] }));

  // ─── Part 3: release in flight (cards), stray PRs, Release all ───
  const toSignOf = (m) => m.repos.filter(r => !r.mergeSha).map(r => ({ repo: r.repo, number: r.pr.number, label: r.label, url: r.pr.url, author: 'maya-r', count: 0, need: 2 }));
  add(3, 'release-inflight-unsigned', () => { const items = historyItems(); return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, toSign: toSignOf(items[0]) }), tab: 'release' }; });
  add(3, 'release-inflight-1of2-changes-open', () => { const items = historyItems(); items[0].signedBy = [{ login: 'maya-r' }]; items[0].repos[0].signedSha = 'aaaaaaa1'; return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, toSign: toSignOf(items[0]) }), tab: 'release', steps: [click('[data-act="histChanges"]')] }; });
  add(3, 'release-inflight-signed-ready', () => { const items = historyItems(); items[0].signedBy = [{ login: 'maya-r' }, { login: 'dan-cohen' }]; items[0].repos.forEach(r => { r.health = null; }); return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items } }), tab: 'release' }; });
  add(3, 'release-inflight-signed-held', () => { const items = historyItems(); items[0].signedBy = [{ login: 'maya-r' }, { login: 'dan-cohen' }]; return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items } }), tab: 'release' }; });
  add(3, 'release-inflight-armed', () => { const items = historyItems(); items[0].signedBy = [{ login: 'maya-r' }, { login: 'dan-cohen' }]; items[0].repos.forEach(r => { r.health = null; }); return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items } }), tab: 'release', steps: [click('[data-act="histMerge"]')] }; });
  add(3, 'release-inflight-row-merge-armed', () => { const items = historyItems(); items[0].signedBy = [{ login: 'maya-r' }, { login: 'dan-cohen' }]; return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items } }), tab: 'release', steps: [click(`[data-act="rowMerge"][data-repo="${R('frontend')}"]`)] }; });
  add(3, 'release-inflight-with-alpha', () => { const items = historyItems(); items[0].signedBy = [{ login: 'maya-r' }, { login: 'dan-cohen' }]; items[0].repos.forEach(r => { r.health = null; });
    items.splice(1, 0, rel('2026-11-16-2', { env: 'alpha', openedAt: iso(2 * H - 2 * M), repos: [repo('frontend', { target: 'alpha' }), repo('pc-app', { target: 'alpha' })] })); return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items } }), tab: 'release' }; });
  add(3, 'release-inflight-releaseall-running', () => { const m = mergedFlight(); m.status = 'pending'; m.repos.slice(5).forEach(r => { r.mergeSha = null; r.deploy = null; }); const items = withItems(m);
    return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, health: healthOf(items),
      releaseAll: { running: true, id: m.id, status: 'deploying', wave: 2, waves: 5, detail: 'identity-server, back-office', merged: ['frontline-jobs', 'Websocket', 'auth-server', 'identity-server', 'back-office'],
        items: { 'frontline-jobs': { s: 'deployed' }, Websocket: { s: 'deployed' }, 'auth-server': { s: 'deployed' }, 'identity-server': { s: 'deploying' }, 'back-office': { s: 'deploying', why: 'Waiting for a required reviewer on the prod environment' }, backend: { s: 'queued', wave: 2 }, frontend: { s: 'queued', wave: 5 }, 'pc-app': { s: 'held', why: 'its back-merge #2477 conflicts with main' } } },
      deployEta: { [m.id]: { etaMs: 23 * M, repos: { 'identity-server': { s: 'running', pct: 0.62, step: 'Build and push the docker image', leftMs: 4 * M } } } } }), tab: 'release' }; });
  add(3, 'release-inflight-releaseall-starting', () => { const items = historyItems(); items[0].signedBy = [{ login: 'maya-r' }, { login: 'dan-cohen' }];
    return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, releaseAll: { running: true, id: items[0].id, status: 'checking', detail: 'reading the open PRs', wave: 0, waves: 0, merged: [] } }), tab: 'release' }; });
  add(3, 'release-inflight-team-run', () => { const m = mergedFlight(); m.status = 'pending'; m.repos.slice(3).forEach(r => { r.mergeSha = null; r.deploy = null; }); const items = withItems(m);
    return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, teamRun: { by: 'maya-r', id: m.id, wave: 2, waves: 5, status: 'merging', detail: 'identity-server', merged: ['frontline-jobs', 'Websocket', 'auth-server'],
      items: { 'frontline-jobs': { s: 'deployed' }, Websocket: { s: 'deployed' }, 'auth-server': { s: 'deployed' }, 'identity-server': { s: 'merging' }, 'back-office': { s: 'queued', wave: 2 }, backend: { s: 'queued', wave: 2 }, frontend: { s: 'queued', wave: 5 }, 'pc-app': { s: 'queued', wave: 5 } } } }), tab: 'release' }; });
  add(3, 'release-inflight-deploying', () => { const items = withItems(mergedFlight()); return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, health: healthOf(items) }), tab: 'release' }; });
  add(3, 'release-inflight-deploy-failed', () => { const m = mergedFlight(); m.repos[3].deploy = { state: 'failure', url: 'u', at: iso(3 * M) }; m.repos[5].deploy = ok(2 * M); const items = withItems(m);
    return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, releaseAll: { running: false, id: m.id, status: 'stopped', detail: 'identity-server deploy failed', url: 'u', wave: 2, waves: 5, at: now - 2 * M, items: {} } }), tab: 'release' }; });
  add(3, 'release-inflight-interrupted', () => { const m = mergedFlight(); m.status = 'pending'; m.repos.slice(5).forEach(r => { r.mergeSha = null; r.deploy = null; }); m.repos.slice(3, 5).forEach(r => { r.deploy = ok(M); }); const items = withItems(m);
    return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, releaseAll: { running: false, id: m.id, status: 'interrupted', wave: 3, waves: 5, at: now - 9 * M, items: {} } }), tab: 'release' }; });
  add(3, 'release-inflight-relall-partial', () => { const m = mergedFlight(); m.repos.forEach(r => { r.deploy = ok(M); }); m.repos[6].mergeSha = null; m.repos[6].deploy = null; m.status = 'pending'; const items = withItems(m);
    return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, releaseAll: { running: false, id: m.id, status: 'partial', detail: '7 of 8 merged · frontend held: its back-merge conflicts', wave: 5, waves: 5, at: now - M, items: {} } }), tab: 'release' }; });
  add(3, 'release-inflight-hand-steps', () => { const m = rel('2026-11-16-1', { status: 'deployed', version: '5.43.0', openedAt: iso(3 * H), updatedAt: iso(H), signedBy: [{ login: 'maya-r' }, { login: ME }],
      repos: ['frontend', 'backend', 'auth-server'].map(l => merged(l, ok(H))), manual: [{ repo: R('atlas-search'), label: 'atlas-search', branch: 'main' }, { repo: R('partlens-embed-lambda-customer-indexer'), label: 'partlens-embed-lambda-customer-indexer', branch: 'main' }] });
    return { state: baseState({ rc: { off: true }, history: { repo: 'LLSLtd/release-manifests', items: withItems(m) } }), tab: 'release' }; });
  add(3, 'release-inflight-relall-done', () => { const m = mergedFlight(); m.repos.forEach(r => { r.deploy = ok(M); }); const items = withItems(m);
    return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, releaseAll: { running: false, id: m.id, status: 'done', detail: '8 repos in 5 waves · 41 min', wave: 5, waves: 5, at: now - M, items: {} } }), tab: 'release' }; });
  add(3, 'release-inflight-hotfix', () => { const m = rel('2026-11-16-1', { kind: 'hotfix', openedBy: { login: 'dan-cohen' }, signedBy: [{ login: 'dan-cohen' }], repos: [repo('identity-server', { source: 'fix/sso-blank-page', extraFromTarget: 0 })] });
    return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items: withItems(m) }, toSign: toSignOf(m) }), tab: 'release' }; });
  add(3, 'release-inflight-flags', () => { const m = mergedFlight(); m.flags = { release: FLAGS, missing: ['remote-annotations'] }; return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items: withItems(m) } }), tab: 'release', steps: [click('[data-act="flagCopy"]')] }; });
  add(3, 'release-inflight-flags-promoting', () => { const m = mergedFlight(); m.flags = { release: FLAGS }; return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items: withItems(m) }, flagPromo: { [m.id]: { text: 'Promoting flags…', tone: 'run' } } }), tab: 'release' }; });
  add(3, 'release-inflight-flags-failed', () => { const m = mergedFlight(); m.flags = { release: FLAGS }; return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items: withItems(m) }, flagPromo: { [m.id]: { text: 'Flags not promoted: did not finish in 60 s', tone: 'bad', act: 'promote', backup: 'flags-prod-2026-11-16T09-12.json' } } }), tab: 'release' }; });
  add(3, 'release-inflight-cancel-armed', () => { const items = historyItems(); return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items } }), tab: 'release', steps: [click('[data-act="relCancel"]')] }; });
  add(3, 'release-inflight-cancelling', () => { const items = historyItems(); return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, cancelling: items[0].id }), tab: 'release' }; });
  add(3, 'release-inflight-not-approver', () => { const items = historyItems(); items[0].signedBy = [{ login: 'maya-r' }]; return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, approvers: approvers({ isApprover: false, canEdit: false, me: 'guest-dev' }) }), tab: 'release' }; });
  add(3, 'release-stray-prs', () => ({ state: baseState({ rc: clone(RC.look), strayPrs: [
    { repo: R('back-office'), label: 'back-office', number: 431, url: 'u', title: 'Fix plan editor seats reset when switching tabs in the plan details drawer', head: 'fix/plan-editor-seats', base: 'main', source: 'dev', author: 'noa-s' },
    { repo: R('frontend'), label: 'frontend', number: 1761, url: 'u', title: 'Hotfix logo preview', head: 'hotfix/logo-preview', base: 'main', source: 'dev', author: 'dan-cohen' }] }), tab: 'release' }));

  // ─── Part 4: Environments, History, setup / loading, approvers, prompts, badge ───
  add(4, 'envs-board', () => ({ state: baseState() }));
  add(4, 'envs-board-tip', () => ({ state: baseState(), steps: [hover('.rl-cell.st-part')] }));
  add(4, 'envs-board-tip-uses', () => ({ state: baseState(), steps: [hover('.rl-uses[data-r]')] }));
  add(4, 'envs-board-drawer', () => ({ state: baseState(), steps: [click('.rl-cell[data-r="0"][data-c="0"]')] }));
  add(4, 'envs-board-drawer-failed', () => ({ state: baseState(), steps: [click('.rl-cell.st-bad')] }));
  add(4, 'envs-board-drawer-hand', () => ({ state: baseState(), steps: [click('.rl-cell.st-behind')] }));
  add(4, 'envs-board-edge-cells', () => { const st = baseState({ rateLimitedUntil: now + 25 * M, localOnly: 'C:\\Work\\release-config\\releases.json' }); const rs = st.grid.rows;
    rs[0].cells[1] = { ...rs[0].cells[1], loading: true }; rs[1].cells[2] = { ...rs[1].cells[2], missing: true, commit: null }; rs[3].cells[3] = { ...rs[3].cells[3], error: 'Not Found: branch protection read failed', commit: null };
    rs[4].cells[0].nexts = [next('prod', 0, 0, { loading: true })]; rs[5].cells[0].nexts = [next('prod', 0, 0, { error: 'compare failed' })]; rs[6].cells[3].run = run('cancelled', 3 * D); rs[7].cells[3].run = { state: 'dead', date: iso(D) };
    rs[8].cells[3].run = null; rs.splice(9, 0, { repo: R('ops-scripts'), label: 'ops-scripts', group: 'Services', note: 'Deployed by hand from the ops runbook: no branches to compare' });
    return { state: st }; });
  add(4, 'envs-timeline', () => ({ state: baseState({ results: timelineResults(rows0) }), steps: [click('[data-act="envView"][data-v="timeline"]')] }));
  add(4, 'envs-timeline-prod', () => ({ state: baseState({ results: timelineResults(rows0) }), steps: [click('[data-act="envView"][data-v="timeline"]'), click('[data-act="tlEnv"][data-env="prod"]')] }));
  add(4, 'envs-timeline-tip', () => ({ state: baseState({ results: timelineResults(rows0) }), steps: [click('[data-act="envView"][data-v="timeline"]'), `(() => { const el = [...document.querySelectorAll('.rl-tlx-mark')][14]; el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); return true; })()`] }));
  add(4, 'envs-timeline-loading', () => ({ state: baseState(), steps: [click('[data-act="envView"][data-v="timeline"]')] }));
  add(4, 'envs-timeline-empty', () => ({ state: baseState({ results: { history: {}, deploys: {} } }), steps: [click('[data-act="envView"][data-v="timeline"]')] }));
  add(4, 'history-list', () => ({ state: baseState({ history: { repo: 'LLSLtd/release-manifests', items: historyItems() } }), steps: [click('[data-act="tab"][data-tab="history"]')] }));
  add(4, 'history-card-open', () => ({ state: baseState(), steps: [click('[data-act="tab"][data-tab="history"]'), click('[data-act="histCard"][data-id="2026-11-15-1"]')] }));
  add(4, 'history-card-unsigned', () => ({ state: baseState(), steps: [click('[data-act="tab"][data-tab="history"]'), click('[data-act="histCard"][data-id="2026-11-09-1"]')] }));
  add(4, 'history-card-partial', () => ({ state: baseState(), steps: [click('[data-act="tab"][data-tab="history"]'), click('[data-act="histCard"][data-id="2026-11-11-1"]')] }));
  add(4, 'history-card-flags', () => { const items = pastOnly(); items[1].flags = { release: FLAGS }; return { state: baseState({ history: { repo: 'LLSLtd/release-manifests', items } }), steps: [click('[data-act="tab"][data-tab="history"]'), click('[data-act="histCard"][data-id="2026-11-15-1"]')] }; });
  add(4, 'history-rollback', () => ({ state: baseState(), steps: [click('[data-act="tab"][data-tab="history"]'), click('[data-act="histCard"][data-id="2026-11-11-1"]'), click('[data-act="histRollback"]')] }));
  add(4, 'history-filter-hotfix', () => ({ state: baseState(), steps: [click('[data-act="tab"][data-tab="history"]'), click('[data-act="histFilter"][data-f="hotfix"]')] }));
  add(4, 'history-loading', () => ({ state: baseState({ history: null }), steps: [click('[data-act="tab"][data-tab="history"]')] }));
  add(4, 'history-error', () => ({ state: baseState({ history: { error: 'LLSLtd/release-manifests: 404 Not Found (no access, or the repo was renamed)' } }), steps: [click('[data-act="tab"][data-tab="history"]')] }));
  add(4, 'history-empty', () => ({ state: baseState({ history: { repo: 'LLSLtd/release-manifests', items: [] } }), steps: [click('[data-act="tab"][data-tab="history"]')] }));
  add(4, 'loading', () => ({ state: { source: 'LLSLtd/release-config:releases.json@main', loading: true } }));
  add(4, 'setup-none', () => ({ state: { source: '' } }));
  add(4, 'setup-error', () => ({ state: { source: 'LLSLtd/release-config:releases.json@main', error: 'gh: HTTP 404 Not Found (LLSLtd/release-config:releases.json@main)', errorCode: 'notfound' } }));
  add(4, 'setup-problems', () => ({ state: { source: 'LLSLtd/release-config:releases.json@main', problems: ['repos[3] (LLSLtd/back-office): promote names env "qa", which is not in envs', 'repos[7]: missing "branches"', 'releaseOrder lists "websockets", which is no repo label'] } }));
  add(4, 'setup-editing', () => ({ state: baseState(), steps: [click('[data-act="editSource"]')] }));
  add(4, 'approvers', () => ({ state: baseState(), steps: [click('[data-act="apprMenu"]')] }));
  add(4, 'approvers-readonly', () => ({ state: baseState({ approvers: approvers({ canEdit: false, isApprover: false, me: 'guest-dev', meClickup: false }) }), steps: [click('[data-act="apprMenu"]')] }));
  add(4, 'approvers-too-few', () => ({ state: baseState({ approvers: approvers({ members: approvers().members.slice(0, 1) }) }), steps: [click('[data-act="apprMenu"]')] }));
  add(4, 'approvers-no-team', () => ({ state: baseState({ approvers: { org: 'LLSLtd', team: 'release-approvers', exists: false, me: ME, members: [] } }), steps: [click('[data-act="apprMenu"]')] }));
  add(4, 'approvers-loading', () => ({ state: baseState({ approvers: { me: ME } }), steps: [click('[data-act="apprMenu"]')] }));
  add(4, 'approvers-error', () => ({ state: baseState({ approvers: { org: 'LLSLtd', error: 'GitHub: read:org scope missing. Run gh auth refresh -s read:org', me: ME } }), steps: [click('[data-act="apprMenu"]')] }));
  add(4, 'sign-prompt', () => { const items = historyItems(); const t = toSignOf(items[0]); t.forEach(x => { x.count = 1; });
    return { open: false, state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, toSign: t, signPromptKey: 'k1',
      toSignReleases: [{ id: items[0].id, repos: items[0].repos.map((r, i) => ({ label: r.label, url: r.pr.url, number: r.pr.number, mine: i === 1, older: i === 2 })) }] }) }; });
  add(4, 'ready-prompt', () => { const items = historyItems(); items[0].openedBy = { login: ME }; items[0].signedBy = [{ login: ME }, { login: 'maya-r' }]; items[0].repos.forEach(r => { r.health = null; });
    return { open: false, state: baseState({ history: { repo: 'LLSLtd/release-manifests', items } }) }; });
  add(4, 'manual-wave-prompt', () => { const m = mergedFlight(); m.status = 'pending'; return { open: false, state: baseState({ history: { repo: 'LLSLtd/release-manifests', items: withItems(m) },
    releaseAll: { running: true, id: m.id, status: 'manual', wave: 3, waves: 5, items: {}, manualWave: [{ label: 'atlas-search', env: 'prod', url: 'u', why: 'Atlas UI › Deploy index', auto: true }, { label: 'partlens-embed-lambda-customer-indexer', env: 'prod', url: 'u', why: 'AWS console › Lambda › Deploy' }] } }) }; });
  add(4, 'manual-left-prompt', () => ({ open: false, state: baseState({ releaseAll: { running: false, status: 'done', doneAt: now - M, at: now - M, items: {}, manualLeft: [{ label: 'atlas-search', env: 'prod', url: 'u', why: 'Atlas UI › Deploy index' }, { label: 'partlens-embed-lambda-customer-indexer', env: 'prod', url: 'u', why: '2 commits not live' }] } }) }));
  add(4, 'badge-failing', () => ({ open: false, state: baseState() }));
  add(4, 'badge-to-sign', () => { const items = historyItems(); return { open: false, state: baseState({ history: { repo: 'LLSLtd/release-manifests', items }, toSign: toSignOf(items[0]) }) }; });
  add(4, 'badge-live', () => ({ open: false, state: baseState({ history: { repo: 'LLSLtd/release-manifests', items: withItems(mergedFlight()) } }) }));

  // ── runner ──
  const part = process.env.SHOT_PART, only = process.env.SHOT_ONLY;
  const list = S.filter(([p, name]) => only ? only.split(',').some(o => name.includes(o)) : String(p) === String(part || 1));
  async function fresh() {
    await js(`window.__old = 1; try { localStorage.clear(); } catch {} setTimeout(() => location.reload(), 0); true`);
    for (let k = 0; k < 200; k++) {
      await wait(40);
      try { if (await js(`!window.__old && !!(window.releasesUi && window.ReleasesCore) && document.readyState === 'complete'`)) break; } catch {}
    }
    await wait(250);
  }
  for (const [, name, f] of list) {
    await fresh();
    const c = f();
    if (c.pre) await js(c.pre);
    await inject({ type: 'releases', state: c.state, open: c.open !== false, ...(c.tab === 'release' ? { tab: 'release' } : {}) });
    await wait(200);
    try { for (const s of c.steps || []) { await js(s); await wait(150); } }
    catch (e) { console.log('STEP FAIL', name, String(e && e.message || e).slice(0, 200)); }
    if (c.open === false) await wait(300);
    await shot(name);
  }
};
