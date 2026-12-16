// Feature cards: header + agents only; "N repos" opens the chips, + picks a repo, a failed setup always shows.
//   npx electron scripts/shot/run.js scripts/shot/scenarios/feature-compact.js <outDir>
module.exports = async ({ inject, js, shot, wait }) => {
  const W = 'C:/Users/me/.overlord/worktrees';
  const wt = (repo, branch, feature, port, o) => ({ path: `${W}/${repo}/${branch}`, repo: `C:/Work/${repo}`, branch, base: 'dev', port, status: 'ready', feature, ...o });
  const V = ['Vuforia-Migration', 'Vuforia Migration'], S = ['Self-service', 'Self service'];
  await inject({ type: 'settings', settings: {
    knownProjects: ['C:/Work/overlord'], agentPrefixes: ['/fix-bug'], agentPrefixDefault: '/fix-bug',
    worktrees: [wt('Designs', ...V, 5210), wt('dbschemas', ...V, 5170), wt('frontline.io-web', ...V, 5180),
      wt('frontline.io-web', ...S, 5220), wt('back-office', ...S, 5230), wt('identity-server', ...S, 5240), wt('Designs', ...S, 5250, { status: 'failed', setupError: 'Needs Node 22' })],
    projects: {},
  } });
  let id = 0;
  for (const [cwd, title, status] of [[`${W}/Designs/${V[0]}`, 'Import from Vuforia Editor (procedures, Captures, 3D models) - Storify', 'idle'], [`${W}/frontline.io-web/${S[0]}`, 'Signup flow', 'active'], [`${W}/frontline.io-web/${S[0]}`, 'Plans page', 'waiting'], [`${W}/back-office/${S[0]}`, 'Plans API', 'waiting'], ['C:/Work/overlord', 'Feature UI', 'idle']]) {
    id++;
    await inject({ type: 'agentCreated', id, cwd, sessionId: 's' + id, title, customName: true, agentName: 'A' + id, createdAt: Date.now() - id * 3600000 });
    await inject({ type: 'status', id, status });
  }
  const st = (level, o) => ({ level, dirty: 0, unpushed: 0, ahead: 0, ...o });
  await inject({ type: 'worktreeStatus', statuses: {
    [`${W}/Designs/${V[0]}`]: st('merged'), [`${W}/dbschemas/${V[0]}`]: st('merged'), [`${W}/frontline.io-web/${V[0]}`]: st('merged'),
    [`${W}/frontline.io-web/${S[0]}`]: st('dirty', { dirty: 3 }), [`${W}/back-office/${S[0]}`]: st('merged'), [`${W}/identity-server/${S[0]}`]: st('unpushed', { unpushed: 2, ahead: 2 }),
  } });
  for (const [p, port] of [[`${W}/Designs/${V[0]}`, 5210], [`${W}/identity-server/${S[0]}`, 5240]]) await inject({ type: 'wtServer', path: p, running: true, port, url: `https://lvh.me:${port}` });
  await wait(600);
  await shot('feature');
  await js(`document.querySelector('.feature-add').click(); true`);
  await shot('feature-add');
  await js(`closeGroupMenus(); document.querySelectorAll('.feature-summary').forEach((b, i) => document.querySelectorAll('.feature-summary')[i].click()); true`);
  await shot('feature-repos');
  await js(`document.querySelector('.repo-chip .rc-name').click(); true`);
  await shot('feature-chip-menu');
  await js(`closeGroupMenus(); reposOpen.clear(); agentFolders[${JSON.stringify(`${W}/back-office/${S[0]}`)}] = [{ id: 'f1', name: 'Billing', agents: [] }]; render(); true`);
  await shot('feature-folder-line');
  await js(`closeGroupMenus(); toggleGroup('feature:${V[1]}'); document.documentElement.dataset.theme = 'light'; true`);
  await shot('feature-collapsed-light');
  console.log(await js(`JSON.stringify([...document.querySelectorAll('.feature')].map(f => f.offsetHeight))`));
};
