// The account chip in the Chat composer: the login the agent runs on, a pending move, and the main login switching.
//   npx electron scripts/shot/run.js scripts/shot/scenarios/account-chip.js <outDir>
module.exports = async ({ inject, js, shot, wait }) => {
  await inject({ type: 'settings', settings: { knownProjects: ['C:/Work/overlord'], projects: {} } });
  const acc = (active) => ({ type: 'accountInfo', activeLabel: active, email: active === 'work' ? 'yanay@lls-ltd.com' : 'mrnadel@gmail.com', hasCredentials: true,
    accounts: [{ label: 'work', email: 'yanay@lls-ltd.com', signedIn: true }, { label: 'mrnadel', email: 'mrnadel@gmail.com', signedIn: true }] });
  await inject(acc('work'));
  const now = Date.now();
  await inject({ type: 'agentCreated', id: 1, cwd: 'C:/Work/overlord', sessionId: 's1', title: 'Account demo', customName: true, agentName: 'Jade', createdAt: now - 60000, runAs: { label: 'work' } });
  await inject({ type: 'stats', id: 1, stats: { model: 'claude-opus-5-5', effort: 'high', ctxTok: 32000, modelFamily: 'opus' } });
  await js(`focusAgent(1); switchTermTab('conversation'); true`);
  await inject({ type: 'termData', id: 1, data: '\r\n> \r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\r\n' });
  await inject({ type: 'timelineData', id: 1, events: [{ type: 'prompt', text: 'hey', ts: new Date(now - 50000).toISOString() }, { type: 'text', text: 'Hi.', ts: new Date(now - 40000).toISOString() }] });
  const chip = () => js(`((c) => c ? c.textContent + ' | ' + c.title : '')(document.querySelector('#chat-chips .chip.acct')) || 'NO CHIP'`);
  await wait(400); console.log('main:', await chip()); await shot('1-main');
  await inject({ type: 'agentAccount', id: 1, account: 'mrnadel' }); // account_use: pinned, still running on work
  await wait(300); console.log('pending:', await chip()); await shot('2-pending');
  await inject({ type: 'agentRunAs', id: 1, runAs: { label: 'mrnadel' } }); // restarted on it
  await wait(300); console.log('moved:', await chip()); await shot('3-moved');
  await inject({ type: 'agentAccount', id: 1, account: null }); await inject({ type: 'agentRunAs', id: 1, runAs: { label: 'work' } });
  await inject(acc('mrnadel')); // main login switched: unpinned agent moves at idle
  await wait(300); console.log('main switched:', await chip());
  await inject({ type: 'agentRunAs', id: 1, runAs: null }); // not running: shows where it starts next
  await wait(300); console.log('stopped:', await chip());
  await shot('3b-stopped');
  await js(`document.querySelector('#chat-chips .chip.acct').click(); true`);
  await wait(200); console.log('menu:', await js(`(document.getElementById('chat-acct-menu') || {}).textContent || 'NO MENU'`)); await shot('4-menu');
  // Narrower panes: hide the agent list so the composer really is w wide, then log what still shows.
  const probe = `(() => { const c = document.getElementById('chat-chips'), o = document.getElementById('term-order'), r = c.getBoundingClientRect(), mic = document.getElementById('chat-mic'), m = mic && mic.getBoundingClientRect();
    return o.offsetWidth + 'px | ' + [...c.children].filter(x => x.offsetWidth).map(x => x.innerText.trim() || x.className.replace('chip ', '')).join(' / ') + (m && Math.max(...[...c.children].filter(x => x.offsetWidth).map(x => x.getBoundingClientRect().right)) > m.left - 2 ? ' | OVERLAPS MIC' : '') + ' gap=' + (m ? Math.round(m.left - Math.max(...[...c.children].filter(x => x.offsetWidth).map(x => x.getBoundingClientRect().right))) : '?'); })()`;
  await js(`document.getElementById('chat-acct-menu')?.remove(); true`);
  for (const w of [700, 640, 580, 520, 460, 400, 340, 300]) { await js(`document.body.style.width = '${w + 660}px'; dispatchEvent(new Event('resize')); true`); await wait(300); console.log(w, await js(probe)); await shot('w' + w); }
};
