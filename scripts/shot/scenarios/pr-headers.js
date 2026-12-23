// PRs panel: one repo band at a time stays on top while its rows scroll, and the next one pushes it out.
//   npx electron scripts/shot/run.js scripts/shot/scenarios/pr-headers.js <outDir>
const { BrowserWindow } = require('electron');
module.exports = async ({ inject, js, shot, wait }) => {
  const win = BrowserWindow.getAllWindows()[0];
  const press = async (keyCode, modifiers = []) => { for (const type of ['keyDown', ...(keyCode === 'Enter' ? ['char'] : []), 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: type === 'char' ? '\r' : keyCode, modifiers }); await wait(60); };
  const repos = ['org/web', 'org/a-repo-with-a-really-long-name-that-goes-on-and-on-until-it-no-longer-fits-in-the-band-of-the-pull-requests-panel', 'org/api', 'org/muted-repo', 'org/micro-server'];
  let n = 1; const prs = [];
  for (const repo of repos) for (let i = 0; i < 8; i++, n++) prs.push({ url: `https://github.com/${repo}/pull/${n}`, key: `${repo}#${n}`, repo, number: n, title: `build(deps): bump package-${n} from 1.0.0 to 2.0.0 in the npm-minor-patch group`, mine: i === 0, author: i ? 'dependabot' : 'me', requested: i > 0, repoMuted: repo === 'org/muted-repo', snoozed: repo === 'org/web' && i > 5, snoozeUntil: Date.now() + 7200e3, headRef: `dependabot/npm_and_yarn/dev/package-${n}`, baseRef: 'dev', createdAt: new Date(Date.now() - 7200e3).toISOString(), mergeable: 'MERGEABLE', mergeState: 'BLOCKED', checks: 'pass', reviewDecision: 'REVIEW_REQUIRED' });
  await inject({ type: 'settings', settings: {} });
  await js(`window.releasesUi = Object.assign(window.releasesUi || {}, { holds: () => [{ id: 'h', repo: '${repos[1]}', branch: 'dev', mine: true, by: 'me', sha: 'abcdef1', title: 'My deploy', until: new Date(Date.now() + 3600e3).toISOString() }], holdBranches: () => [] }); true`);
  await inject({ type: 'prList', prs });
  await js(`togglePrDropdown(); true`); await wait(300); await shot('pr-headers-top');
  // How many bands overlap at each scroll position, and whether what is drawn at the band's spot is the band.
  const check = async (name) => console.log('CHECK', name, await js(`(() => { const d = document.getElementById('pr-dropdown'), head = d.querySelector('.pr-dhead'); let worst = 0, under = 0, stuck = 0, steps = 0;
    for (let y = 0; y <= d.scrollHeight - d.clientHeight; y += 7) { d.scrollTop = y; steps++;
      const edge = head.getBoundingClientRect().bottom, bands = [...d.querySelectorAll('.pr-group-header')].map(b => b.getBoundingClientRect()).filter(r => r.bottom > edge + 1).sort((a, b) => a.top - b.top);
      for (let i = 1; i < bands.length; i++) if (bands[i].top < bands[i - 1].bottom - 1) worst++;
      const top = bands[0]; if (top && top.top < edge + 6) { stuck++; if (top.top >= edge && !document.elementFromPoint(top.left + 60, top.top + 12).closest('.pr-group-header')) under++; } }
    return JSON.stringify({ steps, stuck, overlaps: worst, coveredByRows: under, headH: head.offsetHeight, sideways: d.scrollWidth - d.clientWidth }); })()`));
  await check('wide');
  const to = (i, dy) => js(`(() => { const d = document.getElementById('pr-dropdown'); d.scrollTop = d.querySelectorAll('.pr-group')[${i}].offsetTop + ${dy}; })(); true`);
  await to(1, 60); await wait(200); await shot('pr-headers-long-name');
  await to(2, -50); await wait(200); await shot('pr-headers-handover');
  await to(4, 100); await wait(200); await shot('pr-headers-muted-and-last');
  // Fold from the stuck band by keyboard: the band stays in view and keeps the focus.
  await to(2, 200);
  console.log('FOLD', await js(`(() => { const d = document.getElementById('pr-dropdown'), b = d.querySelectorAll('.pr-gtoggle')[2], k = b.dataset.band; b.focus({ preventScroll: true }); b.click(); const a = document.activeElement, r = a.getBoundingClientRect();
    return JSON.stringify({ sameGroupFocused: !!k && a.dataset.band === k, expanded: a.getAttribute('aria-expanded'), fromTop: Math.round(r.top - d.getBoundingClientRect().top) }); })()`));
  await wait(200); await shot('pr-headers-folded');
  // Neighbouring folded bands: neither may paint over the other (rects can't tell, look at the shot).
  await js(`togglePrRepo('org/web'); togglePrRepo('${repos[1]}'); document.getElementById('pr-dropdown').scrollTop = 0; document.activeElement.blur(); true`); await shot('pr-headers-folded-neighbours');
  await js(`togglePrRepo('org/web'); togglePrRepo('${repos[1]}'); true`);
  // Real keys: Tab through the panel; the focused control is never under the title bar or a band, and mute keeps the focus.
  win.webContents.debugger.attach(); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }); // an offscreen window has no focus of its own, so no focus ring
  await js(`togglePrRepo('org/api'); document.getElementById('pr-dropdown').scrollTop = 0; document.querySelector('#pr-dropdown .pr-gtoggle').focus(); true`);
  const covered = () => js(`(() => { const a = document.activeElement, r = a.getBoundingClientRect(), d = document.getElementById('pr-dropdown'); if (!d.contains(a)) return 'left the panel'; const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return a === at || a.contains(at) || at?.contains(a) ? '' : (a.dataset.band || a.className); })()`);
  const bad = []; let tabs = 0;
  for (; tabs < 60; tabs++) { await press('Tab'); const c = await covered(); if (c === 'left the panel') break; if (c) bad.push(tabs + ':' + c); }
  const back = Math.min(tabs, 40); for (let i = 0; i < back; i++) { await press('Tab', ['shift']); const c = await covered(); if (c && c !== 'left the panel') bad.push('back ' + i + ':' + c); }
  console.log('TAB', JSON.stringify({ tabs, coveredFocus: bad }));
  await js(`document.querySelectorAll('#pr-dropdown .pr-gtoggle')[2].focus(); true`); await press('Tab'); await shot('pr-headers-focus');
  const was = await js(`document.activeElement.dataset.band`); await press('Enter'); await wait(500);
  console.log('MUTE', JSON.stringify({ was, now: await js(`document.activeElement.dataset.band + ' = ' + document.activeElement.getAttribute('aria-label')`), inView: await js(`(() => { const r = document.activeElement.getBoundingClientRect(), d = document.getElementById('pr-dropdown'), b = d.getBoundingClientRect(); return r.top >= d.querySelector('.pr-dhead').getBoundingClientRect().bottom && r.bottom <= b.bottom; })()`), covered: await covered() }));
  await shot('pr-headers-muted-by-key');
  // A background refresh while a stuck band has the keyboard focus must not move the list.
  await js(`document.querySelectorAll('#pr-dropdown .pr-gtoggle')[1].focus(); true`); await press('Tab'); await press('Tab', ['shift']); await to(1, 200);
  const spot = () => js(`document.getElementById('pr-dropdown').scrollTop + ' ' + document.activeElement.dataset.band + ' ring=' + document.activeElement.matches(':focus-visible')`);
  const before = await spot(); await inject({ type: 'prList', prs }); await wait(100); const after = await spot();
  console.log('REFRESH', JSON.stringify({ still: before === after, before, after }));
  // A real mouse click folds without leaving the mute button showing once the pointer is gone; Tab still shows it.
  const at = await js(`(() => { const d = document.getElementById('pr-dropdown'); d.scrollTop = 0; const r = d.querySelector('.pr-gname').getBoundingClientRect(); return [r.left + 10, r.top + 8].map(Math.round); })()`);
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, x: at[0], y: at[1], button: 'left', clickCount: 1 });
  await wait(100); win.webContents.sendInputEvent({ type: 'mouseMove', x: 900, y: 200 }); await wait(150);
  const mute = () => js(`getComputedStyle(document.querySelector('#pr-dropdown .pr-repo-mute')).opacity + ' on ' + document.activeElement.dataset.band + ' expanded=' + document.querySelector('#pr-dropdown .pr-gtoggle').getAttribute('aria-expanded')`);
  console.log('MOUSE', await mute()); await press('Tab'); console.log('THEN TAB', await mute());
  await js(`togglePrRepo('org/web'); true`);
  await js(`document.querySelector('#pr-dropdown .pr-gtoggle').focus(); true`); await shot('pr-headers-focus-fold'); await press('Enter');
  console.log('ENTER', await js(`document.activeElement.dataset.band + ' expanded=' + document.activeElement.getAttribute('aria-expanded')`)); await press('Enter');
  // The narrowest window, and the light theme.
  await js(`setTheme('light'); true`); await to(1, 60); await wait(200); await shot('pr-headers-light');
  win.setSize(500, 820); await wait(400); await js(`document.getElementById('pr-dropdown').style.display = 'none'; togglePrDropdown(); true`); await wait(300);
  await check('500px'); await to(1, 60); await wait(200); await shot('pr-headers-500px');
};
