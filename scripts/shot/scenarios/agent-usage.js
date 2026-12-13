// Per-agent share of the week meter: chip on each card, "by agent" list in the usage modal.
//   npx electron scripts/shot/run.js scripts/shot/scenarios/agent-usage.js <outDir>
module.exports = async ({ inject, js, shot, wait }) => {
  const now = Date.now(), H = 3600000;
  for (const [id, name, title] of [[1, 'Raven', 'Feature UI styling'], [2, 'Briar', 'Fix PR list sort'], [3, 'Falcon', 'Flow editor side menu']]) {
    await inject({ type: 'agentCreated', id, cwd: 'C:/Work/overlord', sessionId: 's' + id, title, customName: true, agentName: name, createdAt: now - id * H });
    await inject({ type: 'status', id, status: 'waiting' });
  }
  await inject({ type: 'usage', usage: { hourly: 12, hourlyReset: now + 3 * H, weekly: 41.3, weeklyReset: now + 3 * 86400000, fetchedAt: now } });
  await inject({ type: 'usageCost', cost: { h: 20, w: 310 }, tokens: { h: 4_300_000, w: 452_000_000 }, shares: { w: { 1: 18.4, 2: 0.05, 3: 0.004, '': 22.8 }, h: { 1: 9, 2: 3 } } });
  await wait(500);
  await shot('cards'); await js(`focusAgent(1); true`); await wait(500); await shot('chip');
  await js(`openUsageModal('w'); true`);
  await wait(500);
  await shot('modal');
};
