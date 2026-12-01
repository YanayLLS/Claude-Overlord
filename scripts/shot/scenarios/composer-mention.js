// An @Name of another agent typed in the composer reads as the same chip as in the sent message.
//   npx electron scripts/shot/run.js scripts/shot/scenarios/composer-mention.js <outDir>
module.exports = async ({ inject, js, shot, wait }) => {
  await inject({ type: 'settings', settings: { knownProjects: ['C:/Work/overlord'], projects: {} } });
  const now = Date.now();
  await inject({ type: 'agentCreated', id: 1, cwd: 'C:/Work/overlord', sessionId: 's1', title: 'Main', customName: true, agentName: 'Raven', createdAt: now - 60000 });
  await inject({ type: 'agentCreated', id: 2, cwd: 'C:/Work/overlord', sessionId: 's2', title: 'Other', customName: true, agentName: 'Rune', createdAt: now - 60000 });
  await inject({ type: 'status', id: 1, status: 'waiting' });
  await js(`focusAgent(1); switchTermTab('conversation'); true`);
  await inject({ type: 'timelineData', id: 1, events: [
    { type: 'prompt', text: 'ask @Rune what it found', ts: new Date(now - 50000).toISOString() },
    { type: 'text', text: 'Asked.', ts: new Date(now - 40000).toISOString() },
  ] });
  await wait(300);
  await js(`const t = document.querySelector('#term-order textarea'); t.focus(); t.value = 'check with @Rune and @Nobody about the fix'; t.dispatchEvent(new Event('input', { bubbles: true })); true`);
  await wait(400);
  await shot('composer-mention');
  console.log(await js(`document.getElementById('chat-hl')?.outerHTML || 'no hl'`));
};
