// Safe-to-delete badges: a feature with a dirty, a PR-open and a merged worktree, one fully merged feature, and its Remove dialog.
//   npx electron scripts/shot/run.js scripts/shot/scenarios/wt-safe.js <outDir>
module.exports = async ({ inject, js, shot, wait }) => {
  const W = 'C:/Users/me/.overlord/worktrees';
  const wt = (repo, branch, feature, port) => ({ path: `${W}/${repo}/${branch}`, repo: `C:/Work/${repo}`, branch, base: 'dev', port, status: 'ready', feature });
  await inject({ type: 'settings', settings: {
    knownProjects: ['C:/Work/overlord'],
    worktrees: [
      wt('frontline.io-web', 'Self-service', 'Self service', 5170), wt('back-office', 'Self-service', 'Self service', 5180), wt('identity-server', 'Self-service', 'Self service', 5190),
      wt('frontline.io-web', 'Model-update', 'Model update', 5200), wt('Designs', 'Model-update', 'Model update', 5210),
    ],
    projects: {},
  } });
  let id = 0;
  for (const [cwd, title] of [[`${W}/frontline.io-web/Self-service`, 'Signup flow'], [`${W}/back-office/Self-service`, 'Plans API'], [`${W}/identity-server/Self-service`, 'Tenant claims'], [`${W}/frontline.io-web/Model-update`, 'Model upload'], [`${W}/Designs/Model-update`, 'Viewer'], ['C:/Work/overlord', 'Feature UI']]) {
    id++;
    await inject({ type: 'agentCreated', id, cwd, sessionId: 's' + id, title, customName: true, agentName: 'A' + id, createdAt: Date.now() - id * 3600000 });
    await inject({ type: 'status', id, status: 'idle' });
  }
  await inject({ type: 'worktreeStatus', statuses: {
    [`${W}/frontline.io-web/Self-service`]: { level: 'dirty', dirty: 3, unpushed: 2, ahead: 5 },
    [`${W}/back-office/Self-service`]: { level: 'open', dirty: 0, unpushed: 0, ahead: 4, pr: 812 },
    [`${W}/identity-server/Self-service`]: { level: 'merged', dirty: 0, unpushed: 0, ahead: 2 },
    [`${W}/frontline.io-web/Model-update`]: { level: 'merged', dirty: 0, unpushed: 0, ahead: 0 },
    [`${W}/Designs/Model-update`]: { level: 'merged', dirty: 0, unpushed: 0, ahead: 3 },
  } });
  await wait(600);
  await shot('wt-safe-list');
  await js(`showConfirm('Remove "Self service"? Agents close, 3 worktree(s) deleted.', losesWork(featureMembers('Self service')) ? 'Remove anyway' : 'Remove', 'Delete branches', removeRows(featureMembers('Self service'))); true`);
  await wait(300);
  await shot('wt-safe-remove');
};
