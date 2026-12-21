// Renderer side of the Releases board: footer badge, modal grid, cell detail,
// setup screen. Self-contained — index.html only loads this file, its stylesheet,
// and forwards { type: 'releases' } messages to releasesUi.onMsg.
(function () {
  let state = null, open = false, sel = null; // sel = [rowIdx, cellIdx]
  let rbOpen = null, rbSkip = new Set(); // History: the release whose Rollback confirm is open, repos unticked
  let apprOpen = false, apprShown = false; // 👥 approvers panel: open?, already animated in?
  let relOpen = false, relSel = new Set(); // Release tab's picker: open?, chosen envs
  let tab = 'envs', envView = 'board', tlEnv = '', toToday = false; // tab: 'release' | 'envs' | 'history'; envView: 'board' | 'timeline'; tlEnv: timeline env filter, '' = all

  const core = document.createElement('script');
  core.src = './releases-core.js';
  core.onload = () => { renderBadge(); if (open) render(); };
  document.head.appendChild(core);

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const age = (iso) => (window.ReleasesCore ? ReleasesCore.age(iso) : '');
  const link = (url, text, cls = 'rl-link') => `<a class="${cls}" data-url="${esc(url)}">${text}</a>`;
  // one icon set for the whole panel
  const rcIc = (d, cls = '') => `<svg class="ic${cls}" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const RC_IC = {
    ship: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>',
    look: '<path d="M12 3.5 2.5 20h19z"/><path d="M12 10v4.5M12 17.2v.1"/>',
    hold: '<path d="M8.2 2.8h7.6l5.4 5.4v7.6l-5.4 5.4H8.2l-5.4-5.4V8.2z"/><path d="m9.2 9.2 5.6 5.6m0-5.6-5.6 5.6"/>',
    ask: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.7.4-1.1 1-1.1 1.8M12 16.7v.1"/>',
    out: '<path d="M8 16 16 8M9.5 8H16v6.5"/>',
    chev: '<path d="m9 6 6 6-6 6"/>',
    ai: '<path d="M12 3.5 13.9 9.6 20 11.5l-6.1 1.9L12 19.5l-1.9-6.1L4 11.5l6.1-1.9z"/>',
    report: '<path d="M5 20V11M12 20V4M19 20v-6"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/>',
    busy: '<path d="M12 3a9 9 0 1 0 9 9"/>',
    gap: '<circle cx="12" cy="12" r="9" stroke-dasharray="3 3.6"/><path d="M12 8v5M12 16.2v.1"/>',
    stop: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5h5v5h-5z"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    pr: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V11a4 4 0 0 0-4-4h-2"/>',
    // the rest of the panel: buttons, chips, prompts (monochrome strokes in currentColor, never emoji)
    rocket: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
    sign: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94z"/>',
    hand: '<path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>',
    bandage: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 6v12M18 6v12M10 10h.01M14 10h.01M10 14h.01M14 14h.01"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    warn: '<path d="M12 3.5 2.5 20h19z"/><path d="M12 10v4.5M12 17.2v.1"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    play: '<path d="M7 4.5v15l12-7.5z"/>',
    pause: '<path d="M9 5v14M15 5v14"/>',
    square: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
  };
  // an icon inside text or a button: 1em, so it follows the font size of wherever it sits
  const icon = (k) => rcIc(RC_IC[k], ' rl-i');

  const badge = document.createElement('div');
  badge.id = 'releases-badge';
  badge.title = "Releases — what's merged in each environment of each repo";
  badge.textContent = 'Releases';
  badge.onclick = (e) => { e.stopPropagation(); if (activeRelease(state)) { tab = 'release'; api.send({ type: 'releasesHistory' }); } show(true); };
  const chips = document.querySelector('.foot-chips');
  if (chips) chips.appendChild(badge);

  const overlay = document.createElement('div');
  overlay.id = 'rl-overlay';
  overlay.innerHTML = '<div id="rl-modal" role="dialog" aria-label="Releases"></div>';
  document.body.appendChild(overlay);
  const modal = overlay.firstChild;
  // a redraw between mouse-down and mouse-up replaces the button and the browser drops the click:
  // background updates wait while a button is held, then draw right after the click lands
  let ptrDown = false, drawLater = false;
  overlay.addEventListener('pointerdown', () => { ptrDown = true; });
  overlay.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches && e.target.matches('a[data-url]')) e.target.click(); }); // a link row has no href: Enter opens it
  const ptrUp = () => { if (!ptrDown) return; ptrDown = false; if (drawLater) { drawLater = false; setTimeout(render, 0); } };
  window.addEventListener('pointerup', ptrUp, true); window.addEventListener('pointercancel', ptrUp, true); window.addEventListener('blur', ptrUp);

  overlay.addEventListener('click', (e) => {
    // a click outside the approvers popover closes just the popover
    if (apprOpen && !e.target.closest('.rl-rel-pop, .rl-appr-btn')) {
      apprOpen = false;
      if (!e.target.closest('.rl-nav, [data-act="pauseMenu"]')) { render(); return; } // a tab click closes it and switches in one go
    }
    if (pauseMenu && !e.target.closest('.rl-pausepop, .rl-pause-btn')) {
      pauseMenu = false; pauseForm = null; render(); // and the click goes on to what it hit
    }
    if (armed && !e.target.closest('[data-act="relMerge"], [data-act="histMerge"], [data-act="relCancel"], [data-act="rowMerge"], [data-act="rowHand"], [data-act="queueAll"], [data-act="rcRelease"], [data-act="pauseLift"], [data-act="pauseResumeCancel"]')) { armed = null; render(); }
    if (e.target === overlay) return show(false);
    const a = e.target.closest('[data-url]');
    if (a) { e.stopPropagation(); return api.send({ type: 'openUrl', url: a.dataset.url }); }
    const act = e.target.closest('[data-act]');
    if (act) return actions[act.dataset.act](act);
    const cell = e.target.closest('.rl-cell');
    if (cell) {
      const k = [+cell.dataset.r, +cell.dataset.c];
      sel = sel && sel[0] === k[0] && sel[1] === k[1] ? null : k;
      render();
    }
  });
  overlay.addEventListener('change', (e) => {
    const i = e.target.closest && e.target.closest('[data-src]');
    if (!i) return;
    const v = i.value.trim();
    v ? relSrc.set(i.dataset.src, v) : relSrc.delete(i.dataset.src);
    render();
  });
  overlay.addEventListener('focusout', (e) => {
    if (e.target.dataset && e.target.dataset.pause != null) { if (drawLater) { drawLater = false; setTimeout(render, 0); } return; } // the pause inputs held a redraw while typed in
    if (!e.target.dataset || e.target.dataset.src == null) return;
    setTimeout(() => { if (document.activeElement !== brFor) brHide(); }, 120);
    if (drawLater) { drawLater = false; setTimeout(render, 0); }
  });
  // ── Branch box: a searchable list under the input (the native datalist can't be styled or searched) ──
  const brMenu = document.createElement('div');
  brMenu.className = 'rl-br-menu';
  document.body.appendChild(brMenu);
  let brFor = null, brHi = 0, brItems = [];
  // the branch table's sort: updated (newest first) by default; remembered
  let brSort = { k: 'at', dir: -1 }; try { brSort = JSON.parse(localStorage.getItem('rl-br-sort')) || brSort; } catch {}
  const BR_COLS = [['name', 'Branch'], ['at', 'Updated'], ['by', 'By'], ['pr', 'PR']];
  const brVal = { name: b => b.name.toLowerCase(), at: b => b.at || '', by: b => b.by.toLowerCase(), pr: b => (b.pr ? b.pr.n : 0) };
  const brMark = (b, q) => { const i = q ? b.toLowerCase().indexOf(q) : -1; return i < 0 ? esc(b) : esc(b.slice(0, i)) + '<b>' + esc(b.slice(i, i + q.length)) + '</b>' + esc(b.slice(i + q.length)); };
  function brShow(inp) {
    const repo = inp.dataset.src.split('|')[0], loaded = state && state.branches && state.branches[repo];
    // older Overlords cached plain names; a search matches the branch, its author or its PR number
    const all = (loaded || []).map(b => typeof b === 'string' ? { name: b, at: null, by: '', pr: null } : b).filter(b => b.name !== inp.dataset.target);
    const q = inp.value.trim().toLowerCase();
    const f = brVal[brSort.k] || brVal.at;
    const hits = (q ? all.filter(b => b.name.toLowerCase().includes(q) || b.by.toLowerCase().includes(q) || (b.pr && ('#' + b.pr.n).includes(q))) : all)
      .sort((a, b) => { const x = f(a), y = f(b); return (x < y ? -1 : x > y ? 1 : 0) * brSort.dir || a.name.localeCompare(b.name); });
    brItems = hits.slice(0, 80).map(b => b.name);
    brFor = inp; brHi = Math.max(0, Math.min(brHi, brItems.length - 1));
    const head = '<div class="rl-br-row rl-br-head">' + BR_COLS.map(([k, t]) => `<span data-brsort="${k}" class="${brSort.k === k ? 'on' : ''}">${t}${brSort.k === k ? (brSort.dir < 0 ? ' ↓' : ' ↑') : ''}</span>`).join('') + '</div>';
    brMenu.innerHTML = !loaded ? '<div class="rl-br-empty"><span class="rl-spin-dot"></span>Loading branches…</div>'
      : !hits.length ? head + `<div class="rl-br-empty">No branch matches “${esc(q)}”</div>`
      : head + hits.slice(0, 80).map((b, i) => `<div class="rl-br-row rl-br-opt${i === brHi ? ' hi' : ''}" data-br="${esc(b.name)}" title="${esc(b.name + (b.at ? `\nlast commit ${new Date(b.at).toLocaleString()} by ${b.by}` : '') + (b.pr ? `\nopen PR #${b.pr.n} → ${b.pr.base}` : ''))}">`
          + `<span class="rl-br-name">${brMark(b.name, q)}</span><span class="rl-br-at">${b.at ? esc(age(b.at)) : ''}</span><span class="rl-br-by">${brMark(b.by, q)}</span>`
          + `<span class="rl-br-pr">${b.pr ? `#${b.pr.n} <i>→ ${esc(b.pr.base)}</i>` : ''}</span></div>`).join('')
        + (hits.length > 80 ? `<div class="rl-br-empty">${hits.length - 80} more · type to narrow</div>` : '')
        + (state.branchesMore && state.branchesMore[repo] ? `<div class="rl-br-empty"><span class="rl-spin-dot"></span>Loading more branches… (${all.length} so far)</div>` : '');
    const r = inp.getBoundingClientRect(), w = Math.min(560, window.innerWidth - 24);
    brMenu.style.left = Math.max(12, Math.min(r.left, window.innerWidth - w - 12)) + 'px'; brMenu.style.top = (r.bottom + 4) + 'px'; brMenu.style.width = w + 'px';
    brMenu.classList.add('open');
    const hi = brMenu.querySelector('.hi'); if (hi) hi.scrollIntoView({ block: 'nearest' });
  }
  function brHide() { brMenu.classList.remove('open'); brFor = null; }
  function brPick(b) {
    const inp = brFor; if (!inp) return;
    inp.value = b; brHide();
    relSrc.set(inp.dataset.src, b);
    inp.blur(); render();
  }
  brMenu.addEventListener('mousedown', (e) => e.preventDefault()); // keep the input focused
  brMenu.addEventListener('click', (e) => {
    const h = e.target.closest('[data-brsort]');
    if (h) { const k = h.dataset.brsort; brSort = { k, dir: brSort.k === k ? -brSort.dir : (k === 'name' || k === 'by' ? 1 : -1) }; try { localStorage.setItem('rl-br-sort', JSON.stringify(brSort)); } catch {} brHi = 0; if (brFor) brShow(brFor); return; }
    const o = e.target.closest('[data-br]'); if (o) brPick(o.dataset.br);
  });
  overlay.addEventListener('focusin', (e) => { if (e.target.dataset && e.target.dataset.src != null) { brHi = 0; brShow(e.target); } });
  overlay.addEventListener('input', (e) => { const k = e.target.dataset && e.target.dataset.pause; if (k && pauseForm) { pauseForm[k] = e.target.value; if (k === 'custom') { const b = modal.querySelector('[data-act="pauseSet"]'); if (b) b.toggleAttribute('aria-disabled', !pauseUntil()); } } });
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.dataset && e.target.dataset.pause && pauseForm) { e.preventDefault(); actions.pauseSet(); return; }
    const opt = (e.key === 'ArrowDown' || e.key === 'ArrowUp') && e.target.closest && e.target.closest('.rl-pp-opt');
    if (!opt) return;
    e.preventDefault();
    const all = [...modal.querySelectorAll('.rl-pp-opt')], i = all.indexOf(opt), to = all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length];
    actions.pausePick(to); const again = modal.querySelector(`.rl-pp-opt[data-k="${to.dataset.k}"]`); if (again) again.focus();
  });
  overlay.addEventListener('input', (e) => { if (e.target.dataset && e.target.dataset.src != null) { brHi = 0; brShow(e.target); } });
  overlay.addEventListener('keydown', (e) => {
    if (!e.target.dataset || e.target.dataset.src == null) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); brHi = (brHi + (e.key === 'ArrowDown' ? 1 : -1) + brItems.length) % Math.max(1, brItems.length); brShow(e.target); }
    else if (e.key === 'Enter') { e.preventDefault(); if (brMenu.classList.contains('open') && brItems[brHi]) brPick(brItems[brHi]); else e.target.blur(); }
  });
  // double-click a cell: its deploy run on GitHub (hand-deployed: the live commit)
  overlay.addEventListener('dblclick', (e) => {
    const cell = e.target.closest('.rl-cell[data-r]'), row = cell && state && state.grid && state.grid.rows[cell.dataset.r], c = row && row.cells && row.cells[cell.dataset.c];
    const url = c && ((c.run && c.run.url) || deployInfo(c).url || (c.commit && c.commit.url));
    if (url) { getSelection().removeAllRanges(); api.send({ type: 'openUrl', url }); }
  });
  // Esc closes the detail drawer first, then the modal
  document.addEventListener('keydown', (e) => {
    if (!open || e.key !== 'Escape') return;
    e.stopPropagation();
    if (brMenu.classList.contains('open')) { brHide(); return; }
    if (armed) { armed = null; clearTimeout(armTimer); render(); return; } // Esc takes back a first click before it closes anything
    if (pauseMenu) { pauseMenu = false; pauseForm = null; render(); const b = modal.querySelector('[data-act="pauseMenu"]'); if (b) b.focus(); return; }
    if (apprOpen) { apprOpen = false; render(); } else if (relOpen && tab === 'release' && (activeRelease(state) || (state && state.releaseRun))) { relOpen = false; render(); } else if (sel) { sel = null; render(); } else show(false);
  }, true);

  const actions = {
    close: () => show(false),
    refresh: () => api.send({ type: 'releasesRefresh' }),
    rcRefresh: () => { if (!state || !state.rc || state.rc.loading) return; state = { ...state, rc: { ...state.rc, loading: true } }; if (armed === 'rc') { armed = null; clearTimeout(armTimer); } say('Reading the night again'); render(); api.send({ type: 'releasesRc' }); },
    rcRetry: () => actions.rcRefresh(), rcRetryAi: () => actions.rcRefresh(), rcRetryFlags: () => actions.rcRefresh(),
    rcMore: () => { rcOpen = !rcOpen; render(); },
    rrHealthy: () => { rrHealthy = !rrHealthy; render(); },
    flagCopy: (el) => { const id = el.dataset.id || ''; if (!flagCopyOpen.delete(id)) flagCopyOpen.add(id); render(); },
    flagBackup: (el) => { try { navigator.clipboard.writeText(el.dataset.v || ''); } catch {} el.textContent = '✓ Copied'; },
    rcShas: () => { rcShas = !rcShas; render(); },
    rcFix: () => { api.send({ type: 'releasesRcFix' }); },
    pauseMenu: () => {
      const strip = !pauseMenu && tab === 'release' && pausedNow(state) && modal.querySelector('.rl-pause-strip');
      if (strip) { (strip.querySelector('[data-act="pauseLift"]') || strip).focus(); flashStrip(); return; }
      apprOpen = false; pauseMenu = !pauseMenu; pauseShown = false; pauseAskedAt = 0; pauseLost = false; if (armed === 'resume') armed = null;
      pauseForm = pauseMenu && !pausedNow(state) ? (pauseDraft || { pick: 'tom', custom: localInput(new Date(ReleasesCore.pauseDefaultUntil())), note: '' }) : null;
      if (pauseForm) pauseDraft = null;
      render(); const n = pauseMenu && modal.querySelector('[data-pause="note"]'); if (n) n.focus();
    },
    pausePick: (el) => { if (!pauseForm || pauseBusy) return; pauseForm.pick = el.dataset.k; render(); const n = el.dataset.k === 'custom' && modal.querySelector('[data-pause="custom"]'); if (n) n.focus(); },
    pauseSet: () => { const until = pauseUntil(); if (!until || pauseBusy) return; if (document.activeElement && document.activeElement.dataset && document.activeElement.dataset.pause != null) document.activeElement.blur(); pauseBusy = { kind: 'set', at: Date.now() }; render(); api.send({ type: 'relPauseSet', until: until.toISOString(), note: pauseForm.note }); },
    pauseLift: () => {
      const p = pausedNow(state); if (!p || pauseBusy) return;
      if (armed !== 'resume') { arm('resume'); render(); const c = modal.querySelector('[data-act="pauseResumeCancel"]'); if (c) c.focus(); return; }
      if (Date.now() - armAt < 400) return; // a double click is not a confirmation
      armed = null; clearTimeout(armTimer); pauseBusy = { kind: 'lift', at: Date.now() }; render(); api.send({ type: 'relPauseLift', seenAt: p.at });
    },
    pauseResumeCancel: () => { armed = null; clearTimeout(armTimer); render(); const r = modal.querySelector('[data-act="pauseLift"]'); if (r) r.focus(); },
    rcMerge: (el) => { markBusy(el, 'Merging…'); render(); api.send({ type: 'releasesRcMerge' }); },
    rcCancel: () => { armed = null; clearTimeout(armTimer); say('Release cancelled'); render(); },
    // a Hold is released only on a second, deliberate click
    rcRelease: (el) => { if (!state.rc || state.rc.loading) return; if (state.rc.level === 'hold' && armed !== 'rc') return arm('rc'); if (armed === 'rc' && Date.now() - armAt < 400) return; /* a double click is not a confirmation */ armed = null; clearTimeout(armTimer); markBusy(el, 'Opening…'); render(); api.send({ type: 'releasesRcRelease' }); },
    editSource: () => { state = { ...(state || {}), editing: true }; render(); },
    saveSource: () => {
      const v = modal.querySelector('#rl-src-input').value;
      state = { ...(state || {}), editing: false };
      api.send({ type: 'releasesSetSource', source: v });
    },
    deselect: () => { sel = null; render(); },
    flagPromote: (el) => { const id = el.dataset.id; state = { ...state, flagPromo: { ...(state.flagPromo || {}), [id]: { text: 'Promoting flags…', tone: 'run' } } }; render(); api.send({ type: 'releasesPromoteFlags', id }); },
    // the Release tab's picker ("start another release")
    releaseMenu: () => { tab = 'release'; apprOpen = false; if (!relOpen) openPicker(); render(); },
    releaseClose: () => { relOpen = false; render(); },
  };
  // opens with your last env choice; a finished run (nothing left open) is history, not what it opens on: start fresh
  function openPicker() {
    relOpen = true; relSkip = new Set(); relSeparate = false; asked.clear();
    const run = state && state.releaseRun;
    if (run && !run.running && !run.rows.some(r => r.pr && !r.merged && !r.closed)) { state = { ...state, releaseRun: null }; api.send({ type: 'releasesClearRun' }); }
    // your last choice sticks (a close + reopen must never re-tick an env you unticked);
    // only the very first time does it start with every env but alpha (a new key, so everyone starts there once)
    if (state && state.config) {
      const targets = ReleasesCore.releaseTargets(state.config);
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem('rl-release-envs2') || 'null'); } catch {}
      relSel = new Set(Array.isArray(saved) ? saved.filter(e => targets.includes(e)) : targets.filter(e => e !== 'alpha')); // first time: everything but alpha
    }
  }
  Object.assign(actions, {
    apprMenu: () => { pauseMenu = false; apprOpen = !apprOpen; apprShown = false; if (apprOpen) api.send({ type: 'releasesApprovers' }); render(); },
    apprAdd: () => {
      localBusy.set('appr', { label: 'Adding…', at: Date.now() });
      const inp = modal.querySelector('#rl-appr-add');
      const login = inp && inp.value.trim().replace(/^@/, '');
      if (login) api.send({ type: 'releasesApproversEdit', kind: 'add', login });
    },
    apprRemove: (el) => { markBusy(el, 'Removing…'); render(); api.send({ type: 'releasesApproversEdit', kind: 'remove', login: el.dataset.login }); },
    apprCreate: (el) => { markBusy(el, 'Creating the team…'); render(); api.send({ type: 'releasesApproversEdit', kind: 'create' }); },
    relSign: (el) => { api.send({ type: 'releasesSign', lateId: el && el.dataset.late }); },
    // Release all merges to prod: the first click arms it (the button asks to confirm), a second within ARM_MS starts it
    relMerge: () => { if (armed !== 'run') return arm('run'); armed = null; startingAll(); api.send({ type: 'releasesMerge' }); render(); },
    relAllStop: (el) => { if (state && state.releaseAll) state = { ...state, releaseAll: { ...state.releaseAll, stopping: true } }; render(); api.send({ type: 'releasesReleaseAllStop' }); },
    relTakeOver: (el) => { startingAll(); render(); api.send({ type: 'releasesMergeRelease', id: el.dataset.id || null, force: true }); },
    relAllResume: (el) => { startingAll(); render(); api.send(el.dataset.id ? { type: 'releasesMergeRelease', id: el.dataset.id } : { type: 'releasesMerge' }); },
    // bell: add every repo of the release config the PRs panel isn't watching yet
    relWatch: () => {
      const missing = prsUnwatched();
      if (!missing || !missing.length) return;
      api.send({ type: 'savePrSettings', prSettings: { ...prSettings, repos: [...(prSettings.repos || []), ...missing] } });
      if (typeof showToast === 'function') showToast(`Watching ${missing.length} more repo${missing.length === 1 ? '' : 's'} in the PRs panel`);
      render();
    },
    relToggle: (el) => {
      const e = el.dataset.env; relSel.has(e) ? relSel.delete(e) : relSel.add(e);
      try { localStorage.setItem('rl-release-envs2', JSON.stringify([...relSel])); } catch {}
      render();
    },
    releaseGo: () => {
      if (relHot) {
        const picked = prodPlan().filter(p => !relSkip.has(p.repo));
        if (!picked.length || picked.some(p => !relSrc.get(`${p.repo}|prod`)) || busyLabel('release')) return;
        localBusy.set('release', { label: 'Starting…', at: Date.now() }); render();
        return api.send({ type: 'releasesRelease', envs: ['prod'], repos: picked.map(p => p.repo), of: picked.length, separate: true, hotfix: true,
          sources: Object.fromEntries(picked.map(p => [`${p.repo}|prod`, relSrc.get(`${p.repo}|prod`)])) });
      }
      if (!relSel.size) return;
      // runs in main without an agent; the panel turns into its live results. Unticked repos stay out
      const all = [...new Set(ReleasesCore.releasePlan(state.config, [...relSel]).prs.map(p => p.repo))];
      const repos = relSkip.size ? all.filter(r => !relSkip.has(r)) : null;
      if (repos && !repos.length) return;
      if (busyLabel('release')) return;
      localBusy.set('release', { label: 'Starting…', at: Date.now() }); render();
      const usual = new Map(ReleasesCore.releasePlan(state.config, [...relSel]).prs.map(p => [`${p.repo}|${p.env}`, p.source]));
      const sources = relAdv ? Object.fromEntries([...relSrc].filter(([k, b]) => b && usual.has(k) && b !== usual.get(k))) : null;
      api.send({ type: 'releasesRelease', envs: [...relSel], repos, of: all.length, separate: relSeparate, sources: sources && Object.keys(sources).length ? sources : null });
    },
    relOnly: (el) => { relSkip = new Set(ReleasesCore.releasePlan(state.config, [...relSel]).prs.map(p => p.repo).filter(r => r !== el.dataset.repo)); render(); },
    // the Board cell's "Release just this": the picker set to this repo and env
    relJust: (el) => { relSel = new Set([el.dataset.env]); relSkip = new Set(ReleasesCore.releasePlan(state.config, [el.dataset.env]).prs.map(p => p.repo).filter(r => r !== el.dataset.repo)); relOpen = true; tab = 'release'; sel = null; render(); },
    relSep: () => { relSeparate = !relSeparate; render(); },
    // 🩹 Hotfix: the picker switches to prod only, nothing ticked; back to the full release restores your envs
    relHot: () => {
      relHot = !relHot;
      if (relHot) { relSkip = new Set(prodPlan().map(p => p.repo)); askBranches(prodPlan()); }
      else { relSkip = new Set(); openPicker(); }
      render();
    },
    relAdv: () => {
      relAdv = !relAdv;
      try { localStorage.setItem('rl-rel-adv', relAdv ? '1' : '0'); } catch {}
      if (relAdv && state && state.config) askBranches(ReleasesCore.releasePlan(state.config, [...relSel]).prs);
      render();
    },
    // a pending release's "Add repos": the picker, adding to it
    relAddTo: (el) => { relSel = new Set([el.dataset.env || 'prod']); relSkip = new Set(); relSeparate = false; relOpen = true; tab = 'release'; render(); },
    relRepo: (el) => { const r = el.dataset.repo; relSkip.has(r) ? relSkip.delete(r) : relSkip.add(r); render(); },
    relReposAll: (el) => { if (el.dataset.on === '1') relSkip = new Set(); else relSkip = new Set(ReleasesCore.releasePlan(state.config, [...relSel]).prs.map(p => p.repo)); render(); },
    // Fix on a blocked row: an agent for that repo only — leave the modal to land on it
    // one agent for every blocked row — leave the modal to land on it
    fixDeploy: (el) => { showToastSafe('Starting a fix agent for that deploy…'); api.send({ type: 'releasesFixDeploy', key: el.dataset.key }); show(false); },
    // el.dataset.i = one row's Fix; none = Fix all
    relFix: (el) => { const i = el && el.dataset.i != null ? +el.dataset.i : undefined; api.send({ type: 'releasesFix', i }); relOpen = false; show(false); },
    relNew: () => { api.send({ type: 'releasesClearRun' }); },
    recheck: (el) => api.send({ type: 'releasesRecheck', id: el.dataset.id || null }),
    tab: (el) => { tab = el.dataset.tab; sel = null; toToday = tab === 'envs' && envView === 'timeline'; api.send({ type: 'releasesHistory' }); render(); },
    envView: (el) => { envView = el.dataset.v; sel = null; toToday = envView === 'timeline'; render(); },
    // history actions
    queueAll: (el) => { if (armed !== 'q:' + el.dataset.id) return arm('q:' + el.dataset.id); armed = null; api.send({ type: 'releasesQueueAll', id: el.dataset.id }); render(); },
    gotoRelease: () => { relOpen = false; tab = 'release'; api.send({ type: 'releasesHistory' }); render(); },
    rowToDev: (el) => { markBusy(el, 'Retargeting…'); render(); api.send({ type: 'releasesStrayFix', repo: el.dataset.repo, number: +el.dataset.n, how: 'retarget' }); },
    strayFix: (el) => { markBusy(el, el.dataset.how === 'close' ? 'Closing…' : 'Retargeting…'); render(); api.send({ type: 'releasesStrayFix', repo: el.dataset.repo, number: +el.dataset.n, how: el.dataset.how }); },
    histCard: (el) => { const id = el.dataset.id; openCards.has(id) ? openCards.delete(id) : openCards.add(id); render(); },
    histSort: (el) => { const k = el.dataset.k; histSort = { k, dir: histSort.k === k ? -histSort.dir : (k === 'release' || k === 'env' ? 1 : -1) }; try { localStorage.setItem('rl-hist-sort', JSON.stringify(histSort)); } catch {} render(); },
    histFilter: (el) => { histFilter = el.dataset.f; try { localStorage.setItem('rl-hist-filter', histFilter); } catch {} render(); },
    histChanges: (el) => { const k = el.dataset.key; openChanges.has(k) ? openChanges.delete(k) : openChanges.add(k); render(); },
    histRollback: (el) => { rbOpen = rbOpen === el.dataset.id ? null : el.dataset.id; rbSkip = new Set(); render(); },
    histRbRepo: (el) => { const r = el.dataset.repo; rbSkip.has(r) ? rbSkip.delete(r) : rbSkip.add(r); render(); },
    histRbGo: (el) => { markBusy(el, 'Opening rollback PRs…'); api.send({ type: 'releasesRollback', id: el.dataset.id, skip: [...rbSkip] }); rbOpen = null; render(); },
    // Cancel release: closes every open PR of it. Same two-click confirm as Release all
    // a repo of the release in flight: merge it now (two clicks), re-run its deploy, fix its checks, confirm a hand deploy
    busy: () => {},
    rowMerge: (el) => { const k = 'm:' + el.dataset.repo + '#' + el.dataset.n; if (armed !== k) return arm(k); armed = null; clearTimeout(armTimer); markBusy(el, 'Merging…'); render(); api.send({ type: 'releasesMergeOne', repo: el.dataset.repo, number: +el.dataset.n }); },
    rowRerun: (el) => { markBusy(el, 'Re-running…'); render(); api.send({ type: 'releasesRerunDeploy', repo: el.dataset.repo, number: +el.dataset.n }); },
    rowFix: (el) => { showToastSafe('Starting a fix agent…'); api.send({ type: 'releasesFixPr', repo: el.dataset.repo, number: +el.dataset.n }); show(false); },
    rowHand: (el) => { const k = 'h:' + el.dataset.repo; if (armed !== k) return arm(k); armed = null; clearTimeout(armTimer); markBusy(el, 'Recording…'); render(); api.send({ type: 'releasesConfirmHand', repo: el.dataset.repo, env: 'prod', label: el.dataset.label }); },
    relCancel: (el) => { const k = 'x:' + (el.dataset.id || 'run'); if (armed !== k) return arm(k); armed = null; if (state) state = { ...state, cancelling: el.dataset.id || 'run' }; api.send({ type: 'releasesCancel', id: el.dataset.id || null }); render(); },
    histMerge: (el) => { if (armed !== 'h:' + el.dataset.id) return arm('h:' + el.dataset.id); armed = null; startingAll(); api.send({ type: 'releasesMergeRelease', id: el.dataset.id }); render(); },
    histReload: () => { if (state) state = { ...state, history: null }; render(); api.send({ type: 'releasesHistory' }); },
    histImport: (el) => { markBusy(el, 'Importing past releases…'); render(); api.send({ type: 'releasesImport' }); },
    tlEnv: (el) => { tlEnv = el.dataset.env; render(); },
    cancelSource: () => { state = { ...(state || {}), editing: false }; render(); },
  });

  function show(on) {
    open = on;
    overlay.classList.toggle('open', on);
    api.send({ type: on ? 'releasesOpen' : 'releasesClose' });
    if (on) render();
  }

  // One cell = one env of one repo. Line 1: deploy dot, sha, age, and what's waiting for the
  // next env. Line 2: the commit title. Branch, author and deploy details live in tooltips.
  // Deploy status → the cell's colour (st-*) + a short label. The tooltip shows the same colour as a
  // small badge beside the label; the legend uses the same swatches.
  const DOT = { success: ['ok', 'Deployed'], failure: ['bad', 'Deploy failed'], partial: ['part', 'Deployed · a follow-up job failed'],
    running: ['run', 'Deploying now'], cancelled: ['off', 'Deploy cancelled'], never: ['off', 'Never deployed'] };
  function deployInfo(c) {
    // a pinned live commit beats everything else we could guess
    // manual = nothing deploys it on push (config says so, or its CI has never once worked)
    const manual = c.deploy === 'manual' || (c.run && c.run.state === 'dead');
    if (c.live && !c.live.error) {
      const how = manual ? 'Deployed by hand · ' : '';
      return { cls: manual && c.live.behind ? 'behind' : 'ok', manual, url: c.live.behind ? c.live.compareUrl : c.live.url,
        text: how + (c.live.behind ? `live: ${c.live.sha.slice(0, 7)} · ${c.live.behind} newer commit${c.live.behind === 1 ? '' : 's'} not deployed yet` : 'live: this commit') };
    }
    if (manual) return { cls: 'off', manual, text: 'Deployed by hand · no CI/CD, and nothing records which commit is live' };
    if (!c.deploy) return { cls: 'none', text: 'No deploy workflow' };
    if (!c.run) return { cls: 'off', text: 'Deploy status loading…' };
    const [cls, label] = DOT[c.run.state] || ['off', `Deploy ${c.run.state}`];
    // name what broke, e.g. "technical-pr-to-dev › Open (or reuse) the staging → dev technical PR"
    const why = (c.run.failed || []).map(f => f.job + (f.step ? ` › ${f.step}` : '')).join('; ');
    return { cls, manual: false, url: c.run.url, text: label + (c.run.date && c.run.state !== 'running' ? ` · ${age(c.run.date)} ago` : '') + (why ? ` · ${why}` : '') };
  }

  // PR number when the commit is a merge ("#933 fix: …"), else the short sha
  const refOf = (commit) => { const pr = (commit.title.match(/^#(\d+) /) || [])[1]; return pr ? '#' + pr : commit.sha.slice(0, 7); };

  function cellHtml(c, r, i) {
    if (!c) return '<div class="rl-empty"></div>';
    // no deployment of its own: say whose it runs instead of leaving a hole
    if (c.uses) {
      return `<div class="rl-uses" data-r="${r}" data-c="${i}">`
        + `<i style="--hue:${ENV_HUE[c.uses.toLowerCase()] || 'var(--dim)'}"></i></div>`;
    }
    const d = deployInfo(c);
    // a manually deployed env with a pinned commit shows THAT commit, not the branch tip
    const shown = c.live && !c.live.error ? c.live : c.commit;
    let top;
    if (c.loading) top = '<span class="rl-age">loading…</span>';
    else if (c.missing) top = '<span class="rl-bad">branch missing</span>';
    else if (c.error) top = `<span class="rl-bad" title="${esc(c.error)}">! error</span>`;
    else top = `<span class="rl-sha">${esc(refOf(shown))}</span><span class="rl-age">${esc(age(shown.date))}</span>`;
    let next = '';
    if (c.live && c.live.behind) next = `<span class="rl-next">${link(c.live.compareUrl, `<b>${c.live.behind}</b> not live`)}</span>`;
    // one count per step out of this env — a fork (dev → alpha, dev → prod) shows both
    else next = (c.nexts || []).map((n, k) => {
      const lead = k ? ' rl-next-more' : '';
      if (n.loading) return `<span class="rl-next zero${lead}">… ${esc(n.to)}</span>`;
      if (n.error) return `<span class="rl-next rl-bad${lead}">? ${esc(n.to)}</span>`;
      const back = n.behind ? `<span class="rl-next rl-back${n.ahead ? ' rl-next-more' : lead}" title="${esc(n.to)} has ${n.behind} commit${n.behind === 1 ? '' : 's'} this branch lacks — the release opens a back-merge first">${link(n.backUrl, `↩ <b>${n.behind}</b>`)}</span>` : '';
      if (!n.ahead) return back;
      return `<span class="rl-next${lead}">${link(n.url, `<b>${n.ahead}</b> → <span class="rl-to" style="--hue:${ENV_HUE[n.to.toLowerCase()] || 'var(--dim)'}">${esc(n.to)}</span>`)}</span>` + back;
    }).join('');
    const hand = d.manual ? '<svg class="rl-hand" viewBox="0 0 24 24" aria-label="manual deploy"><path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>' : '';
    const isSel = sel && sel[0] === r && sel[1] === i;
    return `<div class="rl-cell st-${d.cls}${isSel ? ' sel' : ''}" data-r="${r}" data-c="${i}"><div class="rl-top">${hand}${top}${next ? `<span class="rl-nexts">${next}</span>` : ''}</div></div>`;
  }

  const ENV_HUE = { dev: 'var(--accent)', alpha: 'var(--purple)', staging: 'var(--yellow)', prod: 'var(--green)', production: 'var(--green)' };
  const HUES = ['var(--accent)', 'var(--purple)', 'var(--cyan)', 'var(--yellow)', 'var(--green)'];

  const hueOf = (env, envs) => ENV_HUE[env.toLowerCase()] || HUES[envs.indexOf(env) % HUES.length];

  // Timeline tab, ClickUp-style: days run left→right, one lane per repo·env, each landing on that
  // env's branch is a pill at its moment. Same data the board's second pass already fetched —
  // no extra calls. Pills too close to their neighbour shrink to dots (hover for the rest).
  const DAY_MS = 864e5, DAY_W = 64, MAX_DAYS = 30, MIN_DAYS = 7;
  let tlMarks = []; // what each timeline dot stands for, by its data-i — read by the hover card

  // Hover card for a timeline dot: env + status badges and the time on top, the title, then
  // chips for PR, sha, branch and who. The app tooltip is text-only, so the dots bring their own.
  const tlTip = document.createElement('div');
  tlTip.id = 'rl-tlx-tip';
  document.body.appendChild(tlTip);
  const STATE_BADGE = { success: ['ok', 'Deployed'], failure: ['bad', 'Deploy failed'], partial: ['part', 'Deployed · side job failed'] };
  function tipHtml(e) {
    const [cls, label] = e.kind === 'merge' ? ['hand', 'Merged · deployed by hand'] : STATE_BADGE[e.state] || ['off', e.state];
    const when = new Date(e.date).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
    const pr = (e.title.match(/^#(\d+) /) || [])[1];
    return `<div class="tt-head"><span class="tt-env" style="--hue:${e.hue}">${esc(e.env)}</span><span class="tt-state ${cls}">${cls === 'hand' ? icon('hand') : ''}${esc(label)}</span>`
      + `<span class="tt-when">${esc(when)}</span></div>`
      + `<div class="tt-repo">${esc(e.label)}</div>`
      + `<div class="tt-title">${esc(e.title.replace(/^#\d+ /, ''))}</div>`
      + '<div class="tt-chips">' + (pr ? `<span class="tt-chip">#${esc(pr)}</span>` : '')
      + `<span class="tt-chip mono">${esc(e.sha.slice(0, 7))}</span><span class="tt-chip">⎇ ${esc(e.branch)}</span>`
      + (e.actor ? `<span class="tt-chip">@${esc(e.actor)}</span>` : '') + '</div>'
      + `<div class="tt-foot">${e.kind === 'merge' ? 'Go-live time unknown · click to open the commit' : 'Click to open the run on GitHub'}</div>`;
  }
  // Hover card for a board cell: env + deploy-status badges and age, the commit, chips, then
  // what's waiting / what's live / what failed.
  const CELL_BADGE = { behind: ['part', 'Deployed · behind'], ok: ['ok', 'Deployed'], bad: ['bad', 'Deploy failed'], part: ['part', 'Deployed · side job failed'], run: ['part', 'Deploying now'] };
  function cellTipHtml(row, c) {
    const envBadge = `<span class="tt-env" style="--hue:${ENV_HUE[c.env.toLowerCase()] || 'var(--dim)'}">${esc(c.env)}</span>`;
    if (c.uses) {
      return `<div class="tt-head">${envBadge}<span class="tt-state off">uses ${esc(c.uses)}</span></div>`
        + `<div class="tt-repo">${esc(row.label)}</div>`
        + `<div class="tt-title">No deployment of its own — ${esc(c.env)} runs ${esc(c.uses)}'s.</div>`;
    }
    const d = deployInfo(c), shown = c.live && !c.live.error ? c.live : c.commit;
    const [cls, label] = CELL_BADGE[d.cls] || ['off', d.manual ? 'Live version unknown' : (c.run ? 'Deploy ' + c.run.state : 'No CI status')];
    const runDate = c.run && c.run.date && c.run.state !== 'dead' ? `${age(c.run.date)} ago` : shown ? `${age(shown.date)} ago` : '';
    let h = `<div class="tt-head">${envBadge}<span class="tt-state ${cls}">${esc(label)}</span>`
      + (d.manual ? `<span class="tt-state hand">${icon('hand')}Manual</span>` : '') + `<span class="tt-when">${esc(runDate)}</span></div>`
      + `<div class="tt-repo">${esc(row.label)}</div>`;
    if (shown) {
      h += `<div class="tt-title">${esc(shown.title.replace(/^#\d+ /, ''))}</div>`
        + '<div class="tt-chips">'
        + `<span class="tt-chip mono">${esc(shown.sha.slice(0, 7))}</span><span class="tt-chip">⎇ ${esc(c.branch)}</span>`
        + (c.commit && c.commit.author ? `<span class="tt-chip">@${esc(c.commit.author)}</span>` : '') + '</div>';
    } else if (c.error || c.missing) h += `<div class="tt-title">${esc(c.missing ? 'Branch ' + c.branch + ' is missing' : c.error)}</div>`;
    const lines = [];
    if (c.live && !c.live.error) lines.push(`<b>Live</b> ${esc(c.live.sha.slice(0, 7))}${c.live.behind ? ` · <b class="warn">${c.live.behind}</b> newer not deployed` : ' · up to date'}`);
    for (const n of c.nexts || []) {
      if (n.loading) continue;
      lines.push(n.error ? `→ ${esc(n.to)}: can't compare` : n.ahead ? `<b class="warn">${n.ahead}</b> waiting → ${esc(n.to)}` : `✓ nothing waiting for ${esc(n.to)}`);
    }
    const dead = c.run && c.run.state === 'dead';
    if (dead) lines.push(`CI <span class="mono">${esc(c.deploy)}</span> has never succeeded — not how this env ships`);
    if (!dead) for (const f of (c.run && c.run.failed) || []) lines.push(`<span class="bad">✕ ${esc(f.job)}${f.step ? ' › ' + esc(f.step) : ''}</span>`);
    if (c.live && c.live.from) lines.push(`pinned in <span class="mono">${esc(c.live.from.split(':')[1] || c.live.from)}</span>`);
    if (c.live && c.live.confirmed) lines.push(`deployed by hand, confirmed by @${esc(c.live.confirmed.by || '?')} ${esc(age(c.live.confirmed.at))} ago`);
    if (lines.length) h += '<div class="tt-lines">' + lines.map(l => `<div>${l}</div>`).join('') + '</div>';
    return h;
  }

  overlay.addEventListener('mouseover', (ev) => {
    const m = ev.target.closest && ev.target.closest('.rl-tlx-mark, .rl-cell[data-r], .rl-uses[data-r]');
    if (!m) return;
    let html = '';
    if (m.classList.contains('rl-tlx-mark')) { if (tlMarks[m.dataset.i]) html = tipHtml(tlMarks[m.dataset.i]); }
    else {
      const row = state && state.grid && state.grid.rows[m.dataset.r], c = row && row.cells && row.cells[m.dataset.c];
      if (c) html = cellTipHtml(row, c);
    }
    if (!html) return;
    tlTip.innerHTML = html;
    tlTip.classList.add('show');
    const r = m.getBoundingClientRect(), w = tlTip.offsetWidth, h = tlTip.offsetHeight;
    const x = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2));
    const y = r.top - h - 10 >= 8 ? r.top - h - 10 : r.bottom + 10; // above the dot, or below when there's no room
    tlTip.style.left = x + 'px'; tlTip.style.top = y + 'px';
  });
  overlay.addEventListener('mouseout', (ev) => {
    const from = ev.target.closest && ev.target.closest('.rl-tlx-mark, .rl-cell[data-r], .rl-uses[data-r]');
    if (from && !(ev.relatedTarget && from.contains(ev.relatedTarget))) tlTip.classList.remove('show');
  });

  function timelineHtml(s) {
    tlMarks = [];
    const cfg = s.config, envs = cfg.envs, history = s.results && s.results.history;
    let h = '<div class="rl-tl-filter">'
      + [''].concat(envs).map(e => `<button data-act="tlEnv" data-env="${esc(e)}" class="${e === tlEnv ? 'on' : ''}">`
        + (e ? `<span class="rl-env" style="--hue:${hueOf(e, envs)}">${esc(e)}</span>` : 'All') + '</button>').join('') + '</div>';
    if (!history) return h + '<div class="rl-tl-empty">Loading history…</div>';
    const items = ReleasesCore.buildTimeline(cfg, history, tlEnv, s.results && s.results.deploys);
    if (!items.length) return h + '<div class="rl-tl-empty">Nothing landed here recently.</div>';

    const today = new Date(); today.setHours(0, 0, 0, 0);
    const end = today.getTime() + DAY_MS;
    const oldest = Math.min(...items.map(e => Date.parse(e.date)));
    const days = Math.max(MIN_DAYS, Math.min(MAX_DAYS, Math.ceil((end - oldest) / DAY_MS)));
    const start = end - days * DAY_MS;
    const xOf = (t) => (t - start) / DAY_MS * DAY_W;

    h += `<div class="rl-tlx" style="--dayw:${DAY_W}px; --days:${days}">`;
    // axis: one cell per day, weekends shaded, today marked
    h += '<div class="rl-tlx-head"><div class="rl-tlx-corner"></div><div class="rl-tlx-axis">';
    for (let i = 0; i < days; i++) {
      const d = new Date(start + i * DAY_MS), wk = d.getDay() === 0 || d.getDay() === 6, isToday = d.getTime() === today.getTime();
      h += `<div class="rl-tlx-day${wk ? ' wk' : ''}${isToday ? ' today' : ''}"><b>${d.getDate()}</b>${esc(d.toLocaleDateString([], { weekday: 'short' }))}</div>`;
    }
    h += '</div></div>';

    const nowX = xOf(Date.now());
    let group = null;
    // one lane per repo; each release is a dot in its env's colour — env, PR, title, time on hover
    for (const r of cfg.repos) {
      if (!r.branches) continue;
      const label = r.label || r.repo.split('/')[1];
      const lane = items.filter(e => e.repo === r.repo && Date.parse(e.date) >= start)
        .sort((x, y) => Date.parse(x.date) - Date.parse(y.date));
      if (!lane.length) continue;
      if ((r.group || '') !== group) { group = r.group || ''; if (group) h += `<div class="rl-tlx-group">${esc(group)}</div>`; }
      h += `<div class="rl-tlx-row"><div class="rl-tlx-label" title="${esc(r.repo)}"><span class="rl-tlx-repo">${esc(label)}</span></div>`
        + `<div class="rl-tlx-track"><i class="rl-tlx-now" style="left:${nowX}px"></i>`;
      lane.forEach((e) => {
        const kind = e.kind === 'merge' ? ' merge' : e.state === 'failure' ? ' fail' : e.state === 'partial' ? ' part' : '';
        tlMarks.push({ ...e, hue: hueOf(e.env, envs) });
        h += `<a class="rl-tlx-mark${kind}" data-url="${esc(e.url)}" data-i="${tlMarks.length - 1}" style="left:${xOf(Date.parse(e.date))}px; --hue:${hueOf(e.env, envs)}"></a>`;
      });
      h += '</div></div>';
    }
    return h + '</div>';
  }

  const TL_LEGEND = '<div class="rl-legend"><span><i class="rl-tlx-key"></i>deployed</span><span><i class="rl-tlx-key fail"></i>deploy failed</span>'
    + '<span><i class="rl-tlx-key part"></i>deployed, side job failed</span><span><i class="rl-tlx-key merge"></i>merged, deployed by hand</span>'
    + '<span>colour = env</span></div>';

  function gridHtml(g) {
    let h = `<div class="rl-grid" style="grid-template-columns:max-content repeat(${g.envs.length}, minmax(150px, 1fr))">`
      + '<div class="rl-colhead"></div>'
      + g.envs.map((e, i) => `<div class="rl-colhead"><span class="rl-env" style="--hue:${ENV_HUE[e.toLowerCase()] || HUES[i % HUES.length]}">${esc(e)}</span></div>`).join('');
    let group = null;
    g.rows.forEach((row, r) => {
      if (row.group !== group) { group = row.group; if (group) h += `<div class="rl-group">${esc(group)}</div>`; }
      h += `<div class="rl-label" title="${esc(row.repo)}">${link(`https://github.com/${row.repo}`, esc(row.label))}</div>`;
      h += row.note ? `<div class="rl-note">${esc(row.note)}</div>` : row.cells.map((c, i) => cellHtml(c, r, i)).join('');
    });
    return h + '</div>';
  }

  // Each item is one unbreakable unit; the row wraps between items, never inside one.
  const LEGEND_KEYS = [
    ['bad', '<i class="rl-sw st-bad"></i>failed'], ['part', '<i class="rl-sw st-part"></i>side job failed'], ['run', '<i class="rl-sw st-run"></i>deploying'],
    ['behind', '<i class="rl-sw st-behind"></i>behind'],
    ['hand', '<svg class="rl-hand" viewBox="0 0 24 24"><path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>by hand'],
    ['next', '<span class="rl-next"><b>12</b> → prod</span>to promote'], ['back', '<span class="rl-next rl-back">↩ <b>3</b></span>back-merge']];
  // the legend names only what is on the board right now
  function legendHtml(g) {
    const on = new Set();
    for (const row of g.rows) for (const c of row.cells || []) {
      if (!c || c.uses) continue;
      const d = deployInfo(c); on.add(d.cls); if (d.manual) on.add('hand');
      for (const n of c.nexts || []) { if (n.ahead) on.add('next'); if (n.behind) on.add('back'); }
    }
    const keys = LEGEND_KEYS.filter(([k]) => on.has(k));
    return keys.length ? '<div class="rl-legend">' + keys.map(([, h]) => `<span>${h}</span>`).join('') + '</div>' : '';
  }

  function detailHtml(grid) {
    const row = sel && grid.rows[sel[0]];
    const c = row && row.cells && row.cells[sel[1]];
    if (!c) return '';
    let h = `<div class="rl-detail"><button class="rl-x" data-act="deselect" title="Close"><svg class="ic" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg></button>`
      + `<h3>${esc(row.label)} · ${esc(c.env)} <span class="rl-mono">(${esc(c.branch)})</span></h3>`;
    const d = deployInfo(c);
    const fix = c.run && (c.run.state === 'failure' || c.run.state === 'partial') && c.run.runNumber
      ? ` <button class="rl-rr-fix" data-act="fixDeploy" data-key="${esc(row.repo + '|' + c.env)}" title="Agent reads the failed log and fixes it on a fix/ci branch">${icon('wrench')}Fix</button>` : '';
    h += `<div class="rl-dep-line"><i class="rl-dot ${d.cls}"></i>${d.url ? link(d.url, esc(d.text)) : esc(d.text)}${fix}</div>`;
    if (c.live && !c.live.error) {
      h += `<div>Live: ${link(c.live.url, `<span class="rl-mono">${esc(c.live.sha.slice(0, 7))}</span> ${esc(c.live.title)}`)}`
        + ` — ${esc(age(c.live.date))} ago <span class="rl-mono">(pinned in ${esc(c.live.from)})</span></div>`;
    } else if (c.live && c.live.error) h += `<div class="rl-bad">Live commit unknown: ${esc(c.live.error)}</div>`;
    if (c.commit) {
      h += `<div>${link(c.commit.url, `<span class="rl-mono">${esc(c.commit.sha.slice(0, 7))}</span> ${esc(c.commit.title)}`)}`
        + ` — ${esc(c.commit.author)}, ${esc(age(c.commit.date))} ago</div>`;
    }
    const relTargets = s0().config ? ReleasesCore.releaseTargets(s0().config) : [];
    const canRel = (s0().approvers || {}).isApprover;
    for (const n of c.nexts || []) {
      if (n.loading || n.error) continue;
      if (!n.ahead) { h += `<div style="margin-top:6px">Nothing waiting for ${esc(n.to)}.</div>`; continue; }
      if (canRel && relTargets.includes(n.to)) h += `<button class="rl-hist-btn rl-just" data-act="relJust" data-repo="${esc(row.repo)}" data-env="${esc(n.to)}" title="Open the release picker set to just ${esc(row.label)} → ${esc(n.to)}">${icon('rocket')}Release just ${esc(row.label)} → ${esc(n.to)}</button>`;
      h += `<div style="margin-top:6px">${n.ahead} commit${n.ahead === 1 ? '' : 's'} not yet in ${esc(n.to)} (newest first):</div><ul>`;
      if (!n.commits) h += '<li class="rl-age">loading…</li>';
      else for (const m of n.commits) h += `<li>${link(m.url, `<span class="rl-mono">${esc(m.sha.slice(0, 7))}</span> ${esc(m.title)}`)}</li>`;
      h += '</ul>';
      if (n.commits && n.ahead > n.commits.length) h += `<div>${link(n.url, `…and ${n.ahead - n.commits.length} more — compare on GitHub`)}</div>`;
    }
    return h + '</div>';
  }

  const EXAMPLE = `{
  "envs": ["dev", "staging", "prod"],
  "repos": [
    { "repo": "your-org/web",
      "branches": { "dev": "dev", "staging": "staging", "prod": "main" },
      "promote": ["dev", "staging", "prod"] },
    { "repo": "your-org/infra", "note": "Deployed by hand" }
  ]
}`;

  function setupHtml(s) {
    let h = '<div class="rl-setup">';
    if (s.error) h += `<div class="rl-bad">${esc(s.error)}</div>` + (typeof ghFixHtml === 'function' ? ghFixHtml(s.errorCode) : '');
    if (s.problems) h += '<div>The config has problems:</div><ul>' + s.problems.map(p => `<li>${esc(p)}</li>`).join('') + '</ul>';
    h += `<div style="margin-top:10px">Config source — <code>owner/repo:path/releases.json@branch</code> (shared with your team through GitHub) or an absolute path to a local <code>.json</code> file:</div>`
      + `<input id="rl-src-input" value="${esc(s.source)}" spellcheck="false">`
      + '<button data-act="saveSource">Save &amp; load</button>'
      + (s.grid ? ' <button data-act="cancelSource">Cancel</button>' : '')
      + '<div style="margin-top:10px">A config lists your environments in column order, then each repo with the branch it uses per environment. '
      + '<code>promote</code> is the path changes take; each step shows how many commits are waiting. <code>note</code> replaces the cells for repos that don\'t fit.</div>'
      + `<pre>${esc(EXAMPLE)}</pre></div>`;
    return h;
  }

  // First open, nothing cached yet: the board's shape, pulsing, instead of a bare "Loading…".
  function skeletonHtml() {
    const cols = 4, rows = 6;
    let h = `<div class="rl-grid rl-skel" style="grid-template-columns:max-content repeat(${cols}, 120px)"><div></div>`;
    for (let i = 0; i < cols; i++) h += '<div class="rl-colhead"><i style="width:40px"></i></div>';
    for (let r = 0; r < rows; r++) {
      h += '<div class="rl-label"><i style="width:90px"></i></div>';
      for (let i = 0; i < cols; i++) h += '<div class="rl-cell"><i style="width:70%"></i><i style="width:90%"></i></div>';
    }
    return h + '</div>';
  }

  const DONE = new Set(['deployed', 'merged-hand', 'hand-done', 'hand-live']);
  const isHotfixRow = (r) => ((state && state.history && state.history.items) || []).some(m => m.kind === 'hotfix' && m.repos.includes(r));
  // Row actions for a repo of a release in flight (approvers): merge now / fix its checks / re-run its deploy
  function rowActs(r, need, notDeployed = []) {
    const st = state || {}, a = st.approvers || {};
    if (!a.isApprover || st.teamRun) return '';
    const d = `data-repo="${esc(r.repo)}" data-n="${esc(r.pr.number)}"`;
    // Release all running here: a repo still queued for a later wave can ship now, out of order; the run skips it
    if (st.releaseAll && st.releaseAll.running) {
      const it = need && (st.releaseAll.items || {})[r.label];
      if (!it || it.s !== 'queued') return '';
      const k = 'm:' + r.repo + '#' + r.pr.number;
      return armed === k ? `<button class="rl-row-btn armed${notDeployed.length ? ' risky' : ''}" data-act="rowMerge" ${d}${notDeployed.length ? ` title="${esc(`Not deployed yet: ${notDeployed.join(', ')}. This one may depend on them.`)}"` : ''}>${notDeployed.length ? icon('warn') + 'Ship before them?' : 'Confirm: ship'}</button>`
        : `<button class="rl-row-btn" data-act="rowMerge" ${d} title="Merge and deploy it now instead of waiting for its wave">Ship now</button>`;
    }
    if (need) {
      const k = 'm:' + r.repo + '#' + r.pr.number;
      const toDev = r.source && r.source !== r.target && isHotfixRow(r) ? `<button class="rl-row-btn" data-act="rowToDev" ${d} title="${esc(`Retarget to ${r.source} (it ships with the next release) and cancel this hotfix release${r.extraFromTarget ? `. ⚠ Its branch would bring ${r.extraFromTarget} commits ${r.source} doesn't have (branched off ${r.target}): close it and reopen from ${r.source} instead if that's not wanted` : ''}`)}">↪ To ${esc(r.source)}${r.extraFromTarget ? ` ${icon('warn')}${r.extraFromTarget}` : ''}</button>` : '';
      return toDev + (r.health && r.health.checks === 'fail' ? `<button class="rl-row-btn" data-act="rowFix" ${d} title="Start an agent that gets this PR's checks green">${icon('wrench')}Fix</button>` : '')
        + (armed === k ? `<button class="rl-row-btn armed${notDeployed.length ? ' risky' : ''}" data-act="rowMerge" ${d}${notDeployed.length ? ` title="${esc(`Earlier waves aren't deployed yet: ${notDeployed.join(', ')}. This one may depend on them.`)}"` : ''}>${notDeployed.length ? `${icon('warn')}Merge before ${esc(notDeployed.length === 1 ? notDeployed[0] : notDeployed.length + ' earlier repos')} deploy?` : 'Confirm: merge'}</button>`
          : `<button class="rl-row-btn" data-act="rowMerge" ${d} title="Merge just this one now (needs the release signed; GitHub's own rules apply)">Merge</button>`);
    }
    if (r.mergeSha && r.deploy && r.deploy.state === 'failure') return `<button class="rl-row-btn" data-act="rowRerun" ${d} title="Re-run the failed jobs of its deploy">↻ Re-run deploy</button>`;
    return '';
  }
  // a release whose ticket repo deployed 15+ min ago but no ClickUp ticket turned up: say so (the ticket step
  // can't fail the deploy, so nothing else would). Returns the explanation, or ''.
  function ticketLate(st, m) {
    const t = st.config && st.config.releaseTicket;
    if ((m.env || 'prod') !== 'prod' || m.kind === 'standalone') return ''; // tickets come from prod deploys only
    const r = t && m.repos.find(x => x.repo === t.repo && x.deploy && x.deploy.state === 'success');
    if (!r || Date.now() - Date.parse(r.deploy.at || 0) < 15 * 60 * 1000) return '';
    return `${r.label} deployed ${age(r.deploy.at)} ago but no ClickUp release ticket was found for it (its deploy's "Open the ClickUp release ticket" step probably failed: check that run). Or you're not connected to ClickUp in Overlord's Settings, so Overlord can't look it up.`;
  }
  // the pending release (if any) a repo's open release PR already belongs to
  const s0 = () => state || {};
  function pendingWith(st, repo) {
    const m = ((st.history && st.history.items) || []).find(x => x.status === 'pending' && x.repos.some(r => r.repo === repo && !r.mergeSha && !r.closed));
    return m ? m.id : null;
  }
  // PRs into prod opened outside the release flow: listed, with the way to put each right (approvers)
  function strayHtml(st) {
    const xs = st.strayPrs || [];
    if (!xs.length) return '';
    const ap = (st.approvers || {}).isApprover;
    return `<div class="rl-stray"><div class="rl-stray-head">${icon('warn')}${xs.length} new PR${xs.length === 1 ? '' : 's'} into prod <span>Each becomes a release within ~2 min (a hotfix release if it isn't from ${esc(xs[0].source)}), so the signers see it. Or retarget it to ${esc(xs[0].source)} / close it now</span></div>`
      + xs.map(x => `<div class="rl-stray-row"><b>${esc(x.label)}</b>${link(x.url, '#' + x.number)}<span class="rl-stray-title" title="${esc(x.title)}">${esc(x.title)}</span>`
        + `<span class="rl-stray-br">${esc(x.head)} → ${esc(x.base)} · @${esc(x.author || '?')}</span>`
        + `<span class="rl-stray-wait" title="${ap ? 'Overlord turns it into a release on its own' : 'An approver\'s Overlord picks it up'}"><span class="rl-spin-dot"></span>${ap ? 'Adopting…' : 'Waiting'}</span>`
        + (ap ? `<button class="rl-row-btn show" data-act="strayFix" data-how="retarget" data-repo="${esc(x.repo)}" data-n="${esc(x.number)}" title="Change its base to ${esc(x.source)}">↪ To ${esc(x.source)}</button>`
          + `<button class="rl-row-btn show" data-act="strayFix" data-how="close" data-repo="${esc(x.repo)}" data-n="${esc(x.number)}">✕ Close</button>` : '') + '</div>').join('') + '</div>';
  }
  // ── The release in flight: one summary every surface reads (footer badge, Release tab card) ──
  // in flight = open PRs, or merged in the last 2 days and still settling. An old or imported record stuck
  // at 'merged' (its deploy result was never recorded) isn't a release in flight
  // a cancelled release is done, even when part of it merged (status partial): it never holds the tab
  const flight = (m) => m.status === 'pending' || (['merged', 'partial'].includes(m.status) && !m.cancelled && !m.imported && Date.now() - Date.parse(m.updatedAt || m.openedAt) < 2 * 86400e3);
  function activeRelease(st) {
    const items = (st && st.history && st.history.items) || [];
    return items.find(m => flight(m) && (m.env || 'prod') === 'prod') || items.find(flight) || null;
  }
  // where it stands and what has to happen next, in words: { phase, next, tone, act? }
  function releaseNext(st, m) {
    const ra = st.releaseAll, a = st.approvers || {}, me = String(a.me || '').toLowerCase();
    const team = (a.members || []).map(x => x.login);
    const open = m.repos.filter(r => !r.mergeSha && !r.closed);
    const relSigned = (m.signedBy || []).map(x => x.login);
    const signers = open.length ? team.filter(l => open.every(r => (r.signers || []).includes(l) || relSigned.includes(l))) : [];
    const signs = (m.env || 'prod') === 'prod';
    const failed = m.repos.filter(r => r.deploy && r.deploy.state === 'failure');
    const deploying = m.repos.filter(r => r.mergeSha && r.deploy && !['success', 'failure'].includes(r.deploy.state));
    const rr = ra && ra.rels && ra.rels[m.id], rw = rr || ra || {};
    if (ra && ra.running && ra.status === 'checking' && !ra.rels && ra.id === m.id) return { phase: 'starting Release all', next: '', tone: 'run' };
    if (ReleasesCore.runHas(ra, m.id)) return { phase: `wave ${rw.wave}/${rw.waves} ${ra.status === 'deploying' ? 'deploying' : ra.status === 'manual' ? 'waiting for a hand deploy' : 'merging'}`, next: ra.status === 'manual' ? 'deploy the hand step, then Deployed, continue' : `Release all is on it${etaOf(st, m.id) && etaOf(st, m.id).etaMs != null ? ` · ${minLeft(etaOf(st, m.id).etaMs)} until fully deployed` : ''}`, tone: 'run' };
    const tr = st.teamRun && ((st.teamRun.rels && st.teamRun.rels[m.id]) || st.teamRun);
    if (ReleasesCore.runHas(st.teamRun, m.id)) return { phase: `@${st.teamRun.by} is releasing (wave ${tr.wave}/${tr.waves})`, next: `watch here${etaOf(st, m.id) && etaOf(st, m.id).etaMs != null ? ` · ${minLeft(etaOf(st, m.id).etaMs)} until fully deployed` : ''}`, tone: 'run' };
    if (failed.length) return { phase: `${failed.map(r => r.label).join(', ')} deploy failed`, next: `Re-run or Fix ${failed.length === 1 ? 'its' : 'their'} deploy (row buttons)`, tone: 'bad' };
    if (open.length && signs && signers.length < 2) {
      const need = 2 - signers.length, iSigned = signers.some(l => l.toLowerCase() === me);
      const who = team.filter(l => !signers.includes(l)).map(l => '@' + l).join(' or ');
      return { phase: `${signers.length}/2 signed`, next: iSigned || !a.isApprover ? `${need} more signature${need === 1 ? '' : 's'} from ${who}` : 'sign it', tone: 'warn', act: !iSigned && a.isApprover ? 'sign' : null };
    }
    if (open.length && rr && rr.status === 'stopped' && ReleasesCore.needsApproval(rr.detail)) return { phase: 'waiting for an approval', next: 'a teammate approves the PR, then it goes on by itself', tone: 'warn' };
    if (open.length) return { phase: signs ? 'signed, ready' : 'ready', next: 'press Release all', tone: 'ok', act: 'release' };
    if (deploying.length) {
      const left = deploying.map(r => { const d = r.deploy; const el = d.startedAt ? Date.now() - Date.parse(d.startedAt) : 0; return d.typicalMs ? Math.max(0, d.typicalMs - el) : null; }).filter(x => x != null);
      const e = etaOf(st, m.id);
      if (e && e.etaMs != null) return { phase: `deploying ${deploying.map(r => r.label).join(', ')}`, next: `${minLeft(e.etaMs)} until fully deployed`, tone: 'run' };
      return { phase: `deploying ${deploying.map(r => r.label).join(', ')}`, next: left.length ? `about ${Math.max(1, Math.round(Math.max(...left) / 60000))} min left` : 'wait for the deploys', tone: 'run' };
    }
    return { phase: m.status, next: '', tone: '' };
  }
  const fmtMin = (ms) => ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.round(ms / 60000)}m`;
  // main's deploy ETA (state.deployEta[releaseId]): per repo { s, pct, step, leftMs }, and etaMs till every wave is deployed
  const etaOf = (st, id) => (st && st.deployEta && st.deployEta[id]) || null;
  const minLeft = (ms) => `~${Math.max(1, Math.round(ms / 60000))} min`;
  // a deploying repo against its last good run: a filling pill, the % and time left, the step it's on
  function etaPill(st, m, r) {
    const e = etaOf(st, m.id), x = e && e.repos[r.label];
    if (!x || x.s !== 'running' || x.pct == null) return '';
    const pct = Math.round(x.pct * 100);
    return `<a class="rl-item run rl-eta"${r.deploy && r.deploy.runUrl ? ` data-url="${esc(r.deploy.runUrl)}"` : ''} style="--p:${pct}%" title="${esc(`Compared with its last good deploy, step by step${x.step ? `. Now: ${x.step}` : ''}`)}">deploying ${pct}%${x.leftMs != null ? ` · ${minLeft(x.leftMs)} left` : ''}${x.step ? ` · ${esc(x.step.length > 28 ? x.step.slice(0, 28) + '…' : x.step)}` : ''}</a>`;
  }
  // a repo's deploy as a pill: running = a link to the run with elapsed / usual time; done = the result (+ health)
  function deployPill(r, st) {
    const d = r.deploy;
    if (!d) return relItemHtml({ s: 'merged-hand' });
    if (d.state === 'success' && d.skipped) return `<span class="rl-item ok" title="Its deploy workflow skips these files (paths filter): live as merged">no deploy needed ✓</span>`;
    if (d.state === 'success') {
      const h = st.health && st.health[r.repo + '|' + r.mergeSha];
      if (h && !h.ok) return `<a class="rl-item bad" data-url="${esc(h.url)}" title="Deployed, but its health check answered ${esc(h.status)}">deployed · unhealthy (${esc(h.status)})</a>`;
      return `<a class="rl-item ok"${d.url ? ` data-url="${esc(d.url)}"` : ''} title="${h ? 'Deployed and its health check answered OK' : 'Deploy run succeeded'}">${h ? 'live · healthy ✓' : 'deployed ✓'}</a>`;
    }
    if (d.state === 'failure') return `<a class="rl-item bad"${d.url ? ` data-url="${esc(d.url)}"` : ''} title="Open the failed deploy run">deploy failed ↗</a>`;
    if (d.awaiting) return `<a class="rl-item warn"${d.runUrl ? ` data-url="${esc(d.runUrl)}"` : ''} title="The deploy waits for a required reviewer: open the run → Review deployments">needs approval ↗</a>`;
    const el = d.startedAt ? Date.now() - Date.parse(d.startedAt) : null;
    return `<a class="rl-item run"${d.runUrl ? ` data-url="${esc(d.runUrl)}"` : ''} title="Open the deploy run">deploying${el != null ? ` ${fmtMin(el)}${d.typicalMs ? ` / ~${fmtMin(d.typicalMs)}` : ''}` : '…'}${d.runUrl ? ' ↗' : ''}</a>`;
  }
  // A repo's status in a Release all (state.releaseAll.items[label]), as a short coloured note
  function relItemHtml(it) {
    if (!it) return '';
    if (it.s === 'hand-live') return `<span class="rl-item" title="${esc((it.why || 'No commits since its last deploy') + ': not deployed or confirmed in this release')}">no changes · skipped</span>`;
    if (it.s === 'deploying' && it.why) return `<span class="rl-item warn" title="${esc(it.why)}">needs approval</span>`;
    if (it.s === 'failed' && it.why) return `<span class="rl-item bad" title="${esc(it.why)}">deploy failed · ↻ re-run</span>`;
    if (it.s === 'held' && ReleasesCore.needsApproval(it.why)) return `<span class="rl-item warn" title="${esc(it.why)}">needs approval</span>`;
    if (it.s === 'held') return `<span class="rl-item warn" title="${esc(it.why || '')}">waiting${it.why ? ': ' + esc(it.why.length > 34 ? it.why.slice(0, 34) + '…' : it.why) : ''}</span>`;
    const t = { queued: ['', `wave ${it.wave}`], merging: ['run', 'merging…'], merged: ['ok', 'merged · deploying…'], 'merged-hand': ['ok', 'merged ✓'],
      deploying: ['run', 'deploying…'], deployed: ['ok', 'deployed ✓'], failed: ['bad', 'deploy failed'], held: ['warn', 'waiting'],
      hand: ['', `wave ${it.wave} · by hand`], 'hand-wait': ['warn', 'deploy by hand…'], 'hand-done': ['ok', 'deployed by hand ✓'] }[it.s] || ['', it.s];
    return `<span class="rl-item ${t[0]}">${esc(t[1])}</span>`;
  }
  // What the release run found for a pending PR (shared through the release record)
  function histHealth(h) {
    const bits = [];
    if (h.backMerge) bits.push(`<span class="${h.backMerge.conflict ? 'bad' : 'warn'}">back-merge ${link(h.backMerge.url, '#' + h.backMerge.number)} ${h.backMerge.conflict ? 'conflicts' : 'first'}</span>`);
    if (h.conflict) bits.push('<span class="bad">conflict</span>');
    if (h.checks === 'fail') bits.push('<span class="bad">checks failing</span>');
    if (h.dbschemas) bits.push(`<span class="bad" title="Uses dbschemas fields its build doesn't ship">dbschemas: ${esc(h.dbschemas.join(', '))}</span>`);
    if (h.fromSource) bits.push(`<span class="warn" title="${esc('Already on ' + h.fromSource.from + ':\n' + h.fromSource.titles.join('\n'))}">${h.fromSource.n} commit${h.fromSource.n === 1 ? '' : 's'} from ${esc(h.fromSource.from)}</span>`);
    if (h.dbBump) bits.push(`<span class="warn" title="${esc((h.dbBump.prod || []).filter(x => x.version !== h.dbBump.to).map(x => `${x.label} ${x.version}`).join(', ') || 'rest of prod: unknown or same')}">dbschemas ${esc(h.dbBump.from)} → ${esc(h.dbBump.to)}</span>`);
    if (h.error) bits.push(`<span class="bad" title="${esc(h.error)}">error</span>`);
    return bits.length ? `<span class="rl-hist-health">${bits.join(' · ')}</span>` : '';
  }
  // The one Release all button (release results + History): ready = what merges now (any env);
  // waiting = prod PRs held back until the release is signed 2/2. Nothing ready → locked, saying who still has to sign what.
  // signoff: { count, need, signers: [login], gaps: [{ login, missing: [{ label, older }] }] }
  // A Sign button; "Signing…" and not clickable while main is signing (s.signing)
  function signBtn(s, cls, label, title, lateId) {
    return s && s.signing ? `<button class="${cls} locked" aria-disabled="true">${icon('sign')}Signing…</button>`
      : `<button class="${cls}" data-act="relSign"${lateId ? ` data-late="${esc(lateId)}"` : ''}${title ? ` title="${esc(title)}"` : ''}>${label}</button>`;
  }
  const RECHECK_BTN = (id, cls) => `<button class="${cls}" data-act="recheck"${id ? ` data-id="${esc(id)}"` : ''} title="Read every open PR again: conflicts, back-merges, dbschemas, checks. Runs by itself when a blocked PR's branch moves">${icon('refresh')}Re-check</button>`;
  // ✕ Cancel release (History card: its id; results popover: the run here). First click arms it.
  function cancelBtn(id, n, cls) {
    const k = 'x:' + (id || 'run');
    if (state && state.cancelling === (id || 'run')) return `<button class="${cls} locked" aria-disabled="true"><span class="rl-spin-dot"></span>Closing ${n} PR${n === 1 ? '' : 's'}…</button>`;
    return armed === k
      ? `<button class="${cls} armed-bad" data-act="relCancel"${id ? ` data-id="${esc(id)}"` : ''}>${icon('warn')}Confirm: close ${n} PR${n === 1 ? '' : 's'}</button>`
      : `<button class="${cls}" data-act="relCancel"${id ? ` data-id="${esc(id)}"` : ''} title="Call this release off: closes its ${n} open PR${n === 1 ? '' : 's'} (with a note). Merged ones stay merged">${icon('x')}Cancel release</button>`;
  }
  // optimistic: the progress line shows right on the confirming click; main's first update replaces it
  function startingAll() { if (state && !(state.releaseAll && state.releaseAll.running)) state = { ...state, releaseAll: { running: true, status: 'checking', detail: 'starting', wave: 0, waves: 0, merged: [] } }; }
  let armed = null, armTimer = null, armAt = 0;
  const live = document.createElement('div'); live.setAttribute('role', 'status'); live.setAttribute('aria-live', 'polite');
  live.style.cssText = 'position:fixed;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)'; document.body.appendChild(live);
  const say = (t) => { live.textContent = ''; setTimeout(() => { live.textContent = t; }, 30); };
  // ── Busy buttons: main marks a slow action busy (state.busy[key]); the click marks it locally at once to
  // bridge the round trip. After every render, a busy button shows a spinner + its label and is locked. ──
  const showToastSafe = (t) => { try { if (typeof showToast === 'function') showToast(t); } catch {} };
  const localBusy = new Map(); // key → { label, at }
  function keyOf(el) {
    const d = el.dataset, a = d.act;
    if (a === 'rowMerge') return `merge:${d.repo}#${d.n}`;
    if (a === 'rowRerun') return `rerun:${d.repo}#${d.n}`;
    if (a === 'rowToDev' || a === 'strayFix') return `stray:${d.repo}#${d.n}`;
    if (a === 'rowHand') return 'hand:' + d.repo;
    if (a === 'histRollback' || a === 'histRbGo') return 'rollback:' + d.id;
    if (a === 'histImport') return 'import';
    if (a === 'apprAdd' || a === 'apprRemove' || a === 'apprCreate') return 'appr';
    if (a === 'releaseGo') return 'release';
    if (a === 'relAllStop') return 'stop';
    if (a === 'recheck') return 'recheck';
    return null;
  }
  function markBusy(el, label) { const k = keyOf(el); if (k) localBusy.set(k, { label, at: Date.now() }); }
  function busyLabel(k) {
    const st = state || {};
    if (st.busy && st.busy[k]) return st.busy[k];
    if (k === 'stop' && st.releaseAll && st.releaseAll.stopping && st.releaseAll.running) return 'Stopping…';
    const l = localBusy.get(k);
    if (l && Date.now() - l.at < 4000) return l.label; // until main's own busy flag arrives
    localBusy.delete(k);
    return null;
  }
  function applyBusy(root) {
    for (const el of root.querySelectorAll('[data-act]')) {
      const k = keyOf(el), label = k && busyLabel(k);
      if (!label) continue;
      el.innerHTML = '<span class="rl-spin-dot"></span>' + esc(label);
      el.classList.add('locked', 'show'); el.setAttribute('aria-disabled', 'true'); el.dataset.act = 'busy';
    }
  }
  // The feature flags a prod release carries (flag-release.js), risk first: blocked, new, behaviour changes each a row;
  // flags whose only change is their Features-page card fold into one quiet row. The header says where the flags stand
  // (preview failed, not promoted, promoting, promoted) next to the one action that moves them.
  const flagCopyOpen = new Set(); // release ids whose folded Features-page row is open
  const CARD_ONLY = (c) => c.fields.length > 0 && c.fields.every(f => f === 'FeaturesPage'); // an unknown field counts as behaviour
  const FLAG_GLYPH = { blocked: '⊘', new: '+', behaviour: '~' };
  const flagWhy = (t) => { const x = String(t).replace(/^Flags( not promoted)?:\s*/i, ''); return /did not finish|timed? ?out/i.test(x) ? 'Timed out' : x; };
  function flagRow(kind, key, rest) {
    return `<div class="rl-flag-row ${kind}"><span class="rl-flag-g" aria-label="${kind}">${FLAG_GLYPH[kind]}</span><span class="rl-flag-key">${esc(key)}</span>${rest}</div>`;
  }
  function flagGroups(rel) { // { rows: the risk rows' html, copy: Features-page-only keys }
    if (!rel) return { rows: '', copy: [] };
    const behaviour = rel.changed.filter(c => !CARD_ONLY(c)), copy = rel.changed.filter(CARD_ONLY);
    const rows = [
      ...rel.blocked.map(b => flagRow('blocked', b.key, `<span class="rl-flag-why">${esc(b.why)}</span>`)),
      ...rel.new.map(k => flagRow('new', k, '')),
      ...behaviour.map(c => flagRow('behaviour', c.key, `<span class="rl-flag-fields">${c.fields.map(esc).join(' · ')}</span>`)),
    ].join('');
    return { rows, copy: copy.map(c => c.key), blocked: rel.blocked.length, fresh: rel.new.length, changed: behaviour.length };
  }
  function flagLines(s, id, rel, error, deployed = false) {
    const promo = (s.flagPromo || {})[id];
    const { rows, copy, blocked, fresh, changed } = flagGroups((promo && promo.review) || rel);
    const any = !!(rows || copy.length);
    if (!any && !promo && !error) return '';
    const running = promo && promo.tone === 'run', failed = promo && promo.tone !== 'ok' && !running;
    const st = running ? '<span class="rl-flag-st"><span class="rl-spin-dot"></span>Promoting</span>'
      : promo && promo.tone === 'ok' ? `<span class="rl-flag-st ok">✓ ${/nothing/i.test(promo.text) ? 'Nothing to promote' : 'Promoted'}</span>`
      : failed ? `<span class="rl-flag-st bad">✕ Promote failed</span><span class="rl-flag-st why" title="${esc(promo.text)}">${esc(flagWhy(promo.text))} · may be partly applied</span>`
      : error ? `<span class="rl-flag-st bad">${icon('warn')}Preview failed</span><span class="rl-flag-st why" title="${esc(error)}">${esc(flagWhy(error))} · flags unknown</span>`
      : rows ? [blocked && `<span class="rl-flag-st bad" title="Promote leaves ${blocked === 1 ? 'it' : 'them'} as prod has ${blocked === 1 ? 'it' : 'them'}">⊘ ${blocked} stay${blocked === 1 ? 's' : ''} as prod</span>`, fresh && `<span class="rl-flag-st new">+ ${fresh} new</span>`, changed && `<span class="rl-flag-st chg">~ ${changed} changed</span>`].filter(Boolean).join('')
      : copy.length ? '<span class="rl-flag-st ok">✓ No behaviour change</span>' : '';
    const act = !running && ((promo && promo.act === 'promote') || (!promo && deployed && any))
      ? `<button class="rl-flag-act go" data-act="flagPromote" data-id="${esc(id)}">${failed ? 'Retry' : 'Promote flags'}</button>` : '';
    const backup = failed && promo.backup ? `<button class="rl-flag-st backup" data-act="flagBackup" data-v="${esc(promo.backup)}" title="Copy · back office › Import restores prod from it">↺ <span class="rl-flag-key">${esc(promo.backup)}</span></button>` : '';
    const open = flagCopyOpen.has(id);
    const fold = !copy.length ? '' : `<button class="rl-flag-row copy" data-act="flagCopy" data-id="${esc(id)}" aria-expanded="${open}" title="No behaviour change on prod">`
      + `<span class="rl-flag-g" aria-hidden="true">${open ? '▾' : '▸'}</span><span class="rl-flag-lbl">Features page copy</span><span class="rl-flag-n">${copy.length}</span></button>`
      + (open ? `<div class="rl-flag-copy">${copy.map(k => `<span>${esc(k)}</span>`).join('')}</div>` : '');
    return `<div class="rl-flags${promo && promo.tone === 'ok' ? ' done' : ''}"><div class="rl-flags-head"><span class="rl-flags-t"><span class="rl-flags-i" aria-hidden="true">⚑</span>Flags</span>${st}${act || backup ? `<span class="rl-flags-acts">${act}${backup}</span>` : ''}</div>${rows}${fold}</div>`;
  }

  let relSkip = new Set(); // release picker: repos left out (all in by default, every time it opens)
  let relSeparate = false; // release picker: start a release of its own instead of adding to the pending one
  // Advanced mode: every repo of the picked envs (not only those with work waiting), each from a branch you pick
  let relAdv = false; try { relAdv = localStorage.getItem('rl-rel-adv') === '1'; } catch {}
  const relSrc = new Map(); // 'owner/repo|env' → source branch typed or picked (absent = its usual source)
  // Hotfix mode: prod only, just the repos you tick, each from the branch with the fix; its own hotfix release
  let relHot = false;
  const prodPlan = () => ReleasesCore.releasePlan(state.config, ['prod']).prs;
  const asked = new Set(); // repos whose branches were asked for since the picker opened (main caches them 10 min)
  const askBranches = (prs) => { for (const r of new Set(prs.map(p => p.repo))) if (!asked.has(r)) { asked.add(r); api.send({ type: 'releasesBranches', repo: r }); } };
  const openChanges = new Set(); // History rows whose "N changes" list is open
  const openCards = new Set(); // finished releases opened (they show as one line by default)
  // what a person scans for: the env (or hotfix), the version, when — the id is for the tooltip
  function relTitle(m) {
    const env = m.env || 'prod';
    if (m.kind === 'rollback') return `Rollback to ${m.rollbackOf}`;
    if (m.kind === 'hotfix' || m.kind === 'standalone') { const name = (r) => `${r.label || ''}${r.pr ? ' #' + r.pr.number : ''}`; return `${m.kind === 'hotfix' ? 'Hotfix' : 'Standalone'} · ${m.repos.length > 1 ? m.repos.map(r => r.label).join(', ') : name(m.repos[0] || {})}`; }
    return `${env[0].toUpperCase() + env.slice(1)} release${m.version ? ' · v' + m.version : ''}`;
  }
  function dayLabel(iso) {
    const d = new Date(iso), t = new Date(); const y = new Date(t); y.setDate(t.getDate() - 1);
    if (d.toDateString() === t.toDateString()) return 'Today';
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  }
  const hhmm = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  // merged PRs of hand-deployed repos nobody confirmed live since: merging didn't deploy them
  function handUnlive(m) {
    const lives = state && state.results && state.results.lives, cfg = state && state.config, env = m.env || 'prod';
    if (!lives || !cfg || m.imported) return [];
    const manual = (r) => (((cfg.repos || []).find(x => x.repo === r.repo) || {}).deploy || {})[env] === 'manual';
    return m.repos.filter(r => r.mergeSha && !r.deploy && manual(r)).filter(r => {
      const l = lives[`${r.repo}|${env}`];
      return !(l && !l.error && (l.behind === 0 || (l.confirmed && Date.parse(l.confirmed.at) >= Date.parse(r.mergedAt || m.openedAt))));
    });
  }
  // one status per release: a dot and a word
  function relStatus(m) {
    const live = m.repos.filter(r => r.mergeSha), failed = live.filter(r => r.deploy && r.deploy.state === 'failure');
    if (m.status === 'cancelled') return ['off', 'cancelled'];
    if (m.status === 'abandoned') return ['off', 'closed'];
    if (failed.length) return ['bad', `${failed.length} deploy failed`];
    if (m.status === 'partial') return ['warn', 'partly shipped'];
    if (m.status === 'pending') return ['warn', 'pending'];
    if (handUnlive(m).length) return ['warn', 'not deployed'];
    if (m.status === 'merged') return ['run', 'deploying'];
    return ['ok', 'deployed'];
  }
  // finished releases are a table: sortable columns, one row each; click a row to open it
  let histSort = { k: 'when', dir: -1 }; try { histSort = JSON.parse(localStorage.getItem('rl-hist-sort')) || histSort; } catch {}
  const signersOf = (m) => [...new Set((m.signedBy || []).map(x => x.login).concat(m.repos.flatMap(r => r.signers || [])))];
  const unsignedOf = (m) => m.repos.some(r => r.unsigned) && !m.imported;
  const SORTS = {
    when: (m) => Date.parse(m.openedAt) || 0,
    release: (m) => relCell(m).replace(/<[^>]*>/g, '').toLowerCase(), // what the column shows
    env: (m) => ['hotfix', 'standalone'].includes(m.kind) ? 'zz' + m.kind : (m.env || 'prod'),
    repos: (m) => m.repos.filter(r => r.mergeSha).length,
    signed: (m) => unsignedOf(m) ? -1 : signersOf(m).length,
    status: (m) => ['bad', 'warn', 'run', 'ok', 'off'].indexOf(relStatus(m)[0]),
  };
  const sortHist = (items) => { const f = SORTS[histSort.k] || SORTS.when; return items.sort((x, y) => { const a = f(x), b = f(y); return (a < b ? -1 : a > b ? 1 : 0) * histSort.dir || (SORTS.when(y) - SORTS.when(x)); }); };
  function histHead() {
    const th = (k, t, cls = '') => `<th class="${cls}${k && histSort.k === k ? ' on' : ''}"${k ? ` data-act="histSort" data-k="${k}" title="Sort by ${t.toLowerCase()}"` : ''}>${t}${k && histSort.k === k ? (histSort.dir < 0 ? ' ↓' : ' ↑') : ''}</th>`;
    return '<table class="rl-htab"><colgroup><col style="width:176px"><col><col style="width:84px"><col style="width:60px"><col style="width:200px"><col style="width:120px"><col style="width:80px"></colgroup><thead><tr>' + th('when', 'When') + th('release', 'Release') + th('env', 'Env') + th('repos', 'Repos', 'num')
      + th('signed', 'Signed by') + th('status', 'Status') + th('', 'Ticket') + '</tr></thead><tbody>';
  }
  // the Release cell: what it is at a glance — the version (or the hotfix PR) and which repos
  function relCell(m) {
    const names = esc(m.repos.map(r => r.label).join(', '));
    if (m.kind === 'rollback') return `<b>${icon('undo')}to ${esc(m.rollbackOf)}</b>`;
    if (['hotfix', 'standalone'].includes(m.kind)) { const r = m.repos[0] || {}; return `<b>${m.kind === 'hotfix' ? icon('bandage') : ''}${esc(r.label || '')}${r.pr ? ' #' + r.pr.number : ''}</b>`; }
    return m.version ? `<b>v${esc(m.version)}</b> <span class="rl-dim">${names}</span>` : `<span>${names}</span>`;
  }
  const whenLabel = (iso) => { const d = dayLabel(iso); return `${d === 'Today' || d === 'Yesterday' ? d : d.replace(/,/g, '')} ${hhmm(iso)}`; };
  function relRow(st, m, signers, open, live) {
    const [tone, word] = relStatus(m), env = m.env || 'prod';
    const small = ['hotfix', 'standalone'].includes(m.kind), dead = tone === 'off';
    const shipped = m.repos.filter(r => r.mergeSha).length;
    const signed = unsignedOf(m)
      ? `<span class="rl-hrow-warn" title="Merged with fewer than 2 approvers' signatures${m.afterTheFact ? ', on GitHub (outside Overlord)' : ''}">${icon('warn')}unsigned${m.afterTheFact ? ' (GitHub)' : ''}</span>`
      : env === 'prod' && m.kind !== 'standalone' && signers.length ? signers.map(x => '@' + esc(x)).join(', ') : '<span class="rl-dim">—</span>';
    return `<tr class="rl-hrow${small ? ' small' : ''}${dead ? ' dead' : ''}${open ? ' open' : ''}" data-act="${live ? 'gotoRelease' : 'histCard'}" data-id="${esc(m.id)}" title="Release ${esc(m.id)} · ${live ? 'in flight: click to open it on the Release tab' : `click to ${open ? 'close' : 'open'}`}">`
      + `<td class="rl-hrow-time" title="${esc(m.openedAt)}"><i class="rl-caret">${live ? '→' : open ? '▾' : '▸'}</i>${esc(whenLabel(m.openedAt))}</td>`
      + `<td class="rl-hrow-title" title="${esc(relTitle(m) + (small ? ' by @' + ((m.openedBy && m.openedBy.login) || '?') : '') + ' — ' + m.repos.map(r => r.label).join(', '))}">${relCell(m)}</td>`
      + `<td>${small ? `<span class="rl-dim">${m.kind}</span>` : `<span class="rl-env" style="--hue:${ENV_HUE[env.toLowerCase()] || 'var(--dim)'}">${esc(env)}</span>`}</td>`
      + `<td class="num" title="${esc(m.repos.map(r => r.label + (r.mergeSha ? '' : ' (not shipped)')).join(', '))}">${dead ? '<span class="rl-dim">—</span>' : shipped}</td>`
      + `<td class="rl-hrow-by">${signed}</td>`
      + `<td><span class="rl-hrow-st ${tone}"><i></i>${esc(word)}</span></td>`
      + `<td>${m.ticket ? `<a class="rl-hrow-ticket" data-url="${esc(m.ticket.url)}" title="${esc(m.ticket.name)}">ClickUp ↗</a>` : ''}</td>`
      + '</tr>';
  }
  let histFilter = 'all'; try { histFilter = localStorage.getItem('rl-hist-filter') || 'all'; } catch {}

  const ARM_MS = 6000;
  function arm(key) {
    armed = key; armAt = Date.now(); clearTimeout(armTimer);
    armTimer = setTimeout(() => { if (armed === 'rc') say('Release not confirmed'); armed = null; render(); }, ARM_MS);
    if (key === 'rc') say('Releasing a Hold: Enter confirms, Escape cancels');
    render();
  }
  function releaseAllBtn(s, { ready, waiting, signoff, attrs, lockedCls, armKey, held = [] }) {
    // a Release all is running here: this release is in it (nothing to press), or joins it (its waves go out alongside)
    const myId = (attrs.match(/data-id="([^"]+)"/) || [])[1];
    const running = s.releaseAll && s.releaseAll.running;
    if (running && (!myId || ReleasesCore.runHas(s.releaseAll, myId) || s.releaseAll.status === 'checking')) return '';
    const join = running && ready.length;
    // one Release all across the team: someone else's is running
    if (s.teamRun) return `<button class="${lockedCls} locked" aria-disabled="true" title="${esc(`@${s.teamRun.by} is running Release all: wave ${s.teamRun.wave}/${s.teamRun.waves}, ${s.teamRun.status}${s.teamRun.detail ? ' (' + s.teamRun.detail + ')' : ''}${(s.teamRun.merged || []).length ? '\nmerged: ' + s.teamRun.merged.join(', ') : ''}`)}">${icon('rocket')}Running on @${esc(s.teamRun.by)}'s Overlord · wave ${esc(s.teamRun.wave)}/${esc(s.teamRun.waves)}</button>`;
    const pz = pausedNow(s);
    const relItem = myId && ((s.history && s.history.items) || []).find(x => x.id === myId);
    const pauseHolds = relItem ? (relItem.env || 'prod') === 'prod' && (relItem.kind || 'release') !== 'rollback' : ready.some(r => r.env === 'prod');
    if (pz && pauseHolds) return `<button class="${lockedCls} locked" aria-disabled="true" title="${esc(pauseTip(pz))}">${icon('pause')}Release all</button>`;
    const so = signoff || { count: 0, need: 2, signers: [], gaps: [] };
    const signedLine = `the prod release is signed ${so.count}/${so.need}${so.signers.length ? ' (' + so.signers.map(l => '@' + l).join(', ') + ')' : ''}`;
    const gapLines = (so.gaps || []).map(g => `\n@${g.login} still to sign: ${g.missing.map(x => x.label + (x.older ? ' (new commits)' : '')).join(', ')}`).join('');
    const pr = (r) => `• ${r.label} ${r.env || 'prod'}${r.pr ? ' #' + r.pr.number : ''}`;
    const heldLines = held.length ? `\n\nWaiting:\n${held.map(h => `• ${h.label}: ${h.why}`).join('\n')}` : '';
    if (!ready.length) return waiting.length
      ? `<button class="${lockedCls} locked" aria-disabled="true" title="${esc(`Can't merge yet: ${signedLine}.${gapLines}${heldLines}`)}">${icon('lock')}Release all · needs signatures</button>`
      : held.length ? `<button class="${lockedCls} locked" aria-disabled="true" title="${esc(`Nothing can merge yet:${heldLines}`)}">${icon('lock')}Release all · ${held.length} waiting</button>` : '';
    const byEnv = {};
    for (const r of ready) byEnv[r.env || 'prod'] = (byEnv[r.env || 'prod'] || 0) + 1;
    const tip = `${Object.entries(byEnv).map(([e, n]) => `${n} ${e}`).join(' + ')}. Merges now, in release order (services → iframes → frontend), waiting for each wave's deploys; stops on a failed deploy:\n`
      + ready.map(pr).join('\n') + (waiting.length ? `\n\nHeld back: ${signedLine}:\n${waiting.map(pr).join('\n')}${gapLines}` : '') + heldLines;
    if (armed === armKey) {
      const waves = s.config ? ReleasesCore.releaseWaves(s.config, ready).length : 1;
      return `<button ${attrs.replace('class="', 'class="armed ')} title="${esc(tip)}">${icon('warn')}Confirm: merge ${ready.length} PR${ready.length === 1 ? '' : 's'} in ${waves} wave${waves === 1 ? '' : 's'}</button>`;
    }
    if (join && armed === 'q:' + myId) return `<button class="armed ${lockedCls}" data-act="queueAll" data-id="${esc(myId)}" title="${esc(tip)}">${icon('warn')}Confirm: add ${ready.length} PR${ready.length === 1 ? '' : 's'} to the run</button>`;
    if (join) return `<button class="${lockedCls}" data-act="queueAll" data-id="${esc(myId)}" title="${esc('Joins the running Release all: its waves go out alongside, from the next wave.\n' + tip)}">${icon('rocket')}Release all · ${ready.length} · alongside</button>`;
    // a prod release takes the other envs' releases opened with it (main: companions): one press ships both
    const items = (s.history && s.history.items) || [], me = myId && items.find(x => x.id === myId);
    const comp = me && (me.env || 'prod') === 'prod' ? [...new Set(items.filter(x => x.id !== myId && (x.env || 'prod') !== 'prod' && x.status === 'pending' && !x.cancelled
      && Math.abs(Date.parse(x.openedAt) - Date.parse(me.openedAt)) < 30 * 60e3).map(x => x.env))] : [];
    const plus = comp.length ? ' + ' + comp.join(' + ') : '';
    return `<button ${attrs} title="${esc(tip + (plus ? `

Also ships the ${comp.join(', ')} release opened with it, side by side` : ''))}">${icon('rocket')}Release all · ${ready.length}${plus}</button>`;
  }

  // Release all's live progress: which wave, merging or waiting for deploys, the outcome; Stop.
  function releaseAllHtml(s) {
    // mine, else a teammate's run in progress (shared through the release record: no Stop here, it's theirs)
    const own = s.releaseAll, team = !(own && own.running) && s.teamRun;
    const p = team ? { ...s.teamRun, running: true } : own;
    if (!p) return '';
    // a finished run's message goes stale once its release has nothing left open (merged since, by hand or on GitHub)
    const man = !p.running && p.id && ((s.history && s.history.items) || []).find(m => m.id === p.id);
    if (man && !man.repos.some(r => !r.mergeSha && !r.closed) && (p.status !== 'done' || /not merged/i.test(p.detail || '') || Date.now() - (p.at || 0) > 10 * 60 * 1000)) return '';
    const e = etaOf(s, p.id);
    const allItems = p.rels ? Object.values(p.rels).flatMap(r => Object.entries(r.items || {}).map(([l, x]) => [l, x, r.id])) : Object.entries(p.items || {}).map(([l, x]) => [l, x, p.id]);
    const named = allItems.filter(([, x]) => x.s !== 'held' || ReleasesCore.needsApproval(x.why)), its = named.map(([, x]) => x);
    const doneN = its.filter(x => DONE.has(x.s)).length;
    // a repo mid-deploy counts for how far its deploy is (vs its last good run), not 0 until it's done
    const part = named.reduce((n, [l, x, id]) => { const ei = etaOf(s, id); return n + (DONE.has(x.s) ? 1 : (ei && ei.repos[l] && ei.repos[l].s === 'running' && ei.repos[l].pct) || 0); }, 0);
    const pct = its.length ? Math.round(part / its.length * 100) : 0;
    const left = p.running && e && e.etaMs != null ? ` · ${minLeft(e.etaMs)} until every wave is deployed` : '';
    const what = p.running && p.status === 'checking' ? `Starting: ${esc(p.detail || '')}…`
      : p.running ? `Wave ${p.wave} of ${p.waves} · ${p.status === 'deploying' ? 'waiting for deploys' : p.status === 'manual' ? 'deploy by hand' : 'merging'}${p.detail ? `: <b>${esc(p.detail)}</b>` : ''}`
      : p.status === 'done' ? `Released ✓ <span class="rl-relall-sub">${esc(p.detail || '')}</span>`
      : p.status === 'partial' ? `Partly released <span class="rl-relall-sub">${esc(p.detail || '')}</span>`
      : p.status === 'interrupted' ? `Interrupted: Overlord closed at wave ${esc(p.wave)} of ${esc(p.waves)}`
      : ReleasesCore.needsApproval(p.detail) && !/failed/.test(p.detail) ? `Waiting for an approval: <b>${esc(allItems.filter(([, x]) => x.s === 'held' && ReleasesCore.needsApproval(x.why)).map(([l]) => l).join(', '))}</b> <span class="rl-relall-sub">· then it goes on by itself</span>`
      : `Stopped: ${p.url ? link(p.url, esc(p.detail || '')) : esc(p.detail || '')} <span class="rl-relall-sub">· next: ${/deploy failed/.test(p.detail || '') ? 'fix or re-run that deploy (its row), then Release all again: it picks up where it stopped' : /signature/.test(p.detail || '') ? 'get the release signed, then Release all' : 'fix what it names, then Release all again: merged repos are skipped'}</span>`;
    const cls = p.running ? 'running' : p.status === 'done' ? 'ok' : 'bad'; // partial = amber, like stopped
    return `<div class="rl-relall ${cls}"><div class="rl-relall-top">`
      + `<span class="rl-relall-icon">${p.running ? (p.status === 'checking' ? '<span class="rl-spin-dot"></span>' : icon('rocket')) : p.status === 'done' ? icon('check') : icon('pause')}</span>`
      + `<span class="rl-relall-what">${team ? `<span class="rl-relall-sub">@${esc(p.by)} ·</span> ` : ''}${what}</span>`
      + (p.status === 'interrupted' ? `<button class="rl-hist-btn go" data-act="relAllResume" data-id="${esc(p.id || '')}" title="Picks up with what is still open: merged PRs are skipped, a deploy still running is waited on first">${icon('play')}Resume</button>` : '')
      + (!p.running && p.lockBy ? `<button class="rl-hist-btn go" data-act="relTakeOver" data-id="${esc(p.id || '')}" title="Ignore @${esc(p.lockBy)}'s run and start here. Only if theirs is stuck">${icon('rocket')}Take over</button>` : '')
      + (p.running && !team ? '<button class="rl-hist-btn" data-act="relAllStop" title="Stops before the next merge. What already merged stays merged">' + icon('square') + 'Stop</button>' : '')
      + '</div>'
      + (its.length ? `<div class="rl-relall-prog"><div class="rl-relall-bar"><i style="width:${pct}%"></i></div><span>${doneN} of ${its.length} done${left}</span></div>` : '')
      + '</div>';
  }


  // ── History: every prod release from <org>/release-manifests, the pending one first ──
  const STATUS_CHIP = { pending: ['warn', 'pending'], merged: ['', 'merged · deploying'], deployed: ['ok', 'deployed ✓'],
    'deploy-failed': ['bad', 'deploy failed'], abandoned: ['', 'abandoned'], cancelled: ['', 'cancelled'], partial: ['bad', 'partial · cancelled'] };
  const shortSha = (x) => x ? esc(x.slice(0, 7)) : '—';
  function historyHtml(s, view = 'history') {
    const hs = s.history, now = view === 'now';
    let h = '<div class="rl-hist">' + (now ? strayHtml(s) + releaseAllHtml(s) : '');
    if (!now && hs && hs.items && hs.items.length) {
      const has = (k) => hs.items.some(m => k === 'hotfix' ? ['hotfix', 'standalone'].includes(m.kind) : (m.env || 'prod') === k && !['hotfix', 'standalone'].includes(m.kind));
      h += '<div class="rl-hist-filters">' + ['all', 'prod', 'alpha', 'staging', 'hotfix'].filter(k => k === 'all' || has(k))
        .map(k => `<button class="${histFilter === k ? 'on' : ''}" data-act="histFilter" data-f="${k}">${k === 'all' ? 'All' : k === 'hotfix' ? 'Hotfixes' : k[0].toUpperCase() + k.slice(1)}</button>`).join('') + '</div>';
    }
    if (now && (!hs || hs.error || !hs.items.length)) return h + '</div>'; // the Release tab: only a release in flight, never history's own states
    if (!hs) return h + '<div class="rl-tl-empty">Loading release history…</div></div>';
    if (hs.error) return h + `<div class="rl-rr-flag bad">Release history: ${esc(hs.error)}</div><button class="rl-hist-btn" data-act="histReload">Retry</button></div>`;
    if (!hs.items.length) {
      return h + '<div class="rl-hist-empty"><div class="rl-hist-empty-icon">' + icon('rocket') + '</div><b>No prod releases recorded yet</b>'
        + '<div>Every Release from now on is recorded here: what shipped, who signed, how it deployed, with a one-click rollback.</div>'
        + ((s.approvers || {}).isApprover ? '<button class="rl-hist-btn go" data-act="histImport">Import past releases from GitHub</button><div class="rl-hist-empty-note">Builds them from your merged release PRs.</div>' : '')
        + '</div></div>';
    }
    const a = s.approvers || {}, meL = (a.me || '').toLowerCase();
    const toSign = new Set((s.toSign || []).map(t => t.repo + '#' + t.number));
    // the release that's live now: the newest prod one that shipped something. Rolling back to it changes nothing,
    // and only its hand steps can be judged against what's live today
    const liveRel = hs.items.find(x => (x.env || 'prod') === 'prod' && x.kind !== 'rollback' && x.repos.some(r => r.mergeSha) && !['abandoned', 'cancelled'].includes(x.status));
    const lives = (s.results && s.results.lives) || {};
    let inTable = false;
    // the release in flight first (as a card), then the table of the rest
    for (let m of now ? hs.items : sortHist([...hs.items])) {
      // hand steps in this release's order not confirmed since it opened (nor already up to date)
      const handOpen = (liveRel && m.id === liveRel.id) ? (m.manual || []).filter(x => s.config && (s.config.releaseOrder || []).some(w => w.some(y => y === x.label || y.toLowerCase() === String(x.repo).toLowerCase())))
        .filter(x => { const l = lives[`${x.repo}|${m.env || 'prod'}`]; return !(l && !l.error && (l.behind === 0 || (l.confirmed && Date.parse(l.confirmed.at) >= Date.parse(m.openedAt)))); }).map(x => x.label) : [];
      let [cls, label] = STATUS_CHIP[m.status] || ['', m.status];
      if (m.status === 'merged' && !flight(m)) label = 'merged'; // its deploy result was never recorded: not "deploying" forever
      const handPr = ['deployed', 'merged', 'partial'].includes(m.status) ? handUnlive(m).map(r => r.label) : [];
      if (handPr.length) { cls = 'warn'; label = 'not deployed'; }
      else if (handOpen.length && ['deployed', 'merged'].includes(m.status)) { cls = 'warn'; label = `${label.replace(' ✓', '')} · ${handOpen.length} hand step${handOpen.length === 1 ? '' : 's'} to confirm`; }
      const pending = m.status === 'pending';
      // signed as one: while pending, a signer is someone on every still-open PR
      // who signed the release itself (Sign records it) counts on every PR of it, later ones too
      const relSigned = (m.signedBy || []).map(x => x.login);
      m = { ...m, repos: m.repos.map(r => ({ ...r, signers: [...new Set((r.signers || []).concat(relSigned))] })) };
      const openRepos = m.repos.filter(r => !r.mergeSha && !r.closed); // after: a PR that joined later carries those signatures
      const anyone = [...new Set(m.repos.flatMap(r => r.signers || []))];
      const signers = pending && openRepos.length ? anyone.filter(l => openRepos.every(r => (r.signers || []).includes(l))) : anyone;
      const env = m.env || 'prod', signs = env === 'prod'; // only prod is signed (SOC2); alpha / staging just merge
      const needsEye = handOpen.length || (m.status === 'deploy-failed' && liveRel && m.id === liveRel.id); // old failures stay folded
      const inFlight = !!(flight(m) || needsEye);
      if (now && !inFlight) continue; // the Release tab: what needs eyes; History: every release, in-flight ones as a row that opens the Release tab
      const cardOpen = now || rbOpen === m.id || openCards.has(m.id); // History: folded rows, open on click
      if (!now && histFilter !== 'all' && !(histFilter === 'hotfix' ? ['hotfix', 'standalone'].includes(m.kind) : (m.env || 'prod') === histFilter && !['hotfix', 'standalone'].includes(m.kind))) continue;
      if (!now) {
        if (!inTable) { inTable = true; h += histHead(); }
        h += relRow(s, m, signers, cardOpen && !inFlight, inFlight);
        if (!cardOpen || inFlight) continue;
        h += '<tr class="rl-hx"><td colspan="7">';
      }
      h += `<div class="rl-hist-card${pending ? ' pending' : ''}"><div class="rl-hist-top">`
        + `<b>${m.kind === 'hotfix' ? icon('bandage') : m.kind === 'rollback' ? icon('undo') : ''}${esc(relTitle(m))}</b><span class="rl-hist-id">${esc(m.id)}</span>`
        + (m.kind === 'rollback' ? `<span class="rl-rr-chip">restores ${esc(m.rollbackOf)}</span>` : '')
        + (m.imported ? '<span class="rl-rr-chip" title="Built from merged release PRs, before release manifests existed">imported</span>' : '')
        + (!m.imported && m.repos.some(r => r.unsigned) ? `<span class="rl-rr-chip bad" title="Merged with fewer than 2 approvers' signatures (e.g. on github.com): ${esc(m.repos.filter(r => r.unsigned).map(r => r.label).join(', '))}">${icon('warn')}merged unsigned</span>` : '')
        + (!m.repos.some(r => r.unsigned) && m.repos.some(r => (r.lateSigners || []).length) ? `<span class="rl-rr-chip warn" title="Signed after merging by ${esc([...new Set(m.repos.flatMap(r => r.lateSigners || []))].map(l => '@' + l).join(', '))}">${icon('sign')}signed late</span>` : '')
        + `<span class="rl-rr-chip ${cls}">${esc(label)}</span>`
        + (env !== 'prod' ? `<span class="rl-env" style="--hue:${ENV_HUE[env.toLowerCase()] || 'var(--dim)'}">${esc(env)}</span>` : '')
        + (pending && signs ? `<span class="rl-rr-chip ${signers.length >= 2 ? 'ok' : 'warn'}" title="The release is signed as one: a signature counts once it covers every open PR of it, and stays as more commits merge in">${icon('sign')}${signers.length}/2 signed</span>` : '')
        + (s.cancelling === m.id ? '<span class="rl-rr-chip warn"><span class="rl-spin-dot"></span>cancelling…</span>' : '')
        + (m.kind === 'standalone' ? '<span class="rl-rr-chip" title="A side product shipped on its own: approved by a teammate, not a signed release">standalone deploy</span>' : '')
        + (m.kind === 'hotfix' ? '<span class="rl-rr-chip warn" title="A PR into prod outside the release flow: its own release, needs its own 2 signatures">' + icon('bandage') + 'hotfix</span>' : '')
        + (m.afterTheFact && m.kind !== 'standalone' ? '<span class="rl-rr-chip bad" title="Merged into prod outside Overlord, recorded after the fact">merged outside Overlord</span>' : '')
        + (m.scope ? `<span class="rl-rr-chip" title="A release of some repos only: ${esc((m.scope.repos || []).join(', '))}">${esc((m.scope.repos || []).length)}${m.scope.of ? ' of ' + esc(m.scope.of) : ''} repos</span>` : '')
        + (m.version ? `<span class="rl-rr-chip" title="Frontend version this release shipped">v${esc(m.version)}</span>` : '')
        + (!m.ticket && ticketLate(s, m) ? `<span class="rl-rr-chip warn" title="${esc(ticketLate(s, m))}">${icon('warn')}no ClickUp ticket</span>` : '')
        + (m.ticket ? `<a class="rl-hist-ticket" data-url="${esc(m.ticket.url)}" title="${esc(m.ticket.name)}">ClickUp ticket ↗</a>` : '')
        + `<span class="rl-hist-when" title="${esc(m.openedAt)}">${age(m.openedAt) === 'now' ? 'just now' : esc(age(m.openedAt)) + ' ago'}</span></div>`
        + `<div class="rl-hist-who">Opened by ${m.openedBy ? '@' + esc(m.openedBy.login) : '?'}${signs && signers.length ? ' · signed by ' + signers.map(x => '@' + esc(x)).join(', ') : ''}</div>`;
      // the release at a glance: how many repos are where
      if (pending || m.status === 'merged' || m.status === 'partial') {
        const cnt = {};
        for (const r of m.repos) { if (r.closed && !r.mergeSha) continue; const k = !r.mergeSha ? 'open' : !r.deploy ? 'merged' : r.deploy.state === 'success' ? 'deployed' : r.deploy.state === 'failure' ? 'deploy failed' : 'deploying'; cnt[k] = (cnt[k] || 0) + 1; }
        const order = ['deployed', 'deploying', 'merged', 'deploy failed', 'open'];
        h += `<div class="rl-hist-summary">${order.filter(k => cnt[k]).map(k => `<span class="rl-sum-${k.replace(' ', '-')}"><b>${cnt[k]}</b> ${k}</span>`).join('<i>·</i>')}</div>`;
      }
      if (flight(m) || (m.status === 'deploy-failed' && (liveRel && m.id === liveRel.id)) || handOpen.length) {
        const nx = handOpen.length && !flight(m) && m.status !== 'deploy-failed' ? { phase: `${handOpen.length} hand step${handOpen.length === 1 ? '' : 's'} to confirm`, next: `deploy ${handOpen.join(', ')}, then ✓ Deployed`, tone: 'warn' } : releaseNext(s, m);
        const nextTxt = handOpen.length && !nx.next ? `confirm the hand step${handOpen.length === 1 ? '' : 's'}: ${handOpen.join(', ')} (✓ Deployed on the row)` : nx.next;
        if (nextTxt) h += `<div class="rl-next-line ${nx.tone}"><span>Next</span>${esc(nextTxt)}</div>`;
      }
      h += '<div class="rl-hist-repos">';
      const itemsOf = (ra) => ra && ((ra.rels && ra.rels[m.id] && ra.rels[m.id].items) || (!ra.rels && ra.id === m.id && ra.items));
      const liveItems = (s.releaseAll && s.releaseAll.running && itemsOf(s.releaseAll)) || itemsOf(s.teamRun) || itemsOf(s.releaseAll);
      // in release order, one group per wave (what everything depends on first, the frontend last), with
      // the hand-deployed steps in their wave: read top to bottom, it's the release's timeline
      const inOrderMan = (m.manual || []).filter(x => s.config && (s.config.releaseOrder || []).some(w => w.some(y => y === x.label || y.toLowerCase() === String(x.repo).toLowerCase()))).map(x => ({ ...x, hand: true }));
      const waves = s.config && window.ReleasesCore ? ReleasesCore.releaseWaves(s.config, m.repos.concat(inOrderMan)) : [m.repos];
      // a step's state from its repos: done / in progress / waiting / failed / not started
      const stOf = (r) => { const it = liveItems && liveItems[r.label]; if (it) return it.s; if (r.hand) return ''; if (r.mergeSha) return r.deploy ? (r.deploy.state === 'success' ? 'deployed' : r.deploy.state === 'failure' ? 'failed' : 'deploying') : handPr.includes(r.label) ? 'hand-wait' : 'merged-hand'; return ''; };
      const live = new Set(['merging', 'merged', 'deploying', 'hand-wait']);
      let notDeployed = []; // earlier waves' repos not deployed yet: merging past them warns
      waves.forEach((wave, wi) => {
      // a hand-deployed step nobody confirmed this run says nothing about the wave
      const ss = wave.filter(r => !r.hand || (liveItems && liveItems[r.label])).map(stOf);
      const wst = !ss.length ? 'todo' : ss.every(x => DONE.has(x)) ? 'done' : ss.some(x => x === 'failed') ? 'bad' : ss.some(x => live.has(x)) ? 'active' : ss.some(x => x === 'held') ? 'warn' : 'todo';
      const wsum = { done: flight(m) ? 'done' : '', bad: 'deploy failed', active: 'in progress', warn: `${ss.filter(x => x === 'held').length} waiting`, todo: '' }[wst];
      h += `<div class="rl-tl-step ${wst}"><i class="rl-tl-node">${wst === 'done' ? '✓' : wi + 1}</i><span class="rl-tl-name">${waves.length > 1 ? `Wave ${wi + 1}` : 'Repos'}</span>${wsum ? `<span class="rl-tl-sum">${esc(wsum)}</span>` : ''}</div><div class="rl-tl-rows ${wst}">`;
      for (const r of wave) {
        if (r.hand) {
          const it = liveItems && liveItems[r.label];
          const handDone = (it && (it.s === 'hand-done' || it.s === 'hand-live')) || !handOpen.includes(r.label);
          const handBtn = (['pending', 'merged', 'partial'].includes(m.status) || handOpen.includes(r.label)) && a.isApprover && !(it && (it.s === 'hand-done' || it.s === 'hand-live')) && !((liveRel && m.id === liveRel.id) && handDone) ? (armed === 'h:' + r.repo
            ? `<button class="rl-row-btn armed" data-act="rowHand" data-repo="${esc(r.repo)}" data-label="${esc(r.label)}">Confirm: deployed</button>`
            : `<button class="rl-row-btn" data-act="rowHand" data-repo="${esc(r.repo)}" data-label="${esc(r.label)}" title="Record ${esc(r.label)} as deployed now (its branch head goes live)">✓ Deployed</button>`) : '';
          h += `<div class="rl-hist-repo hand"><b>${esc(r.label)}</b><span></span><span class="rl-hist-sha"><span class="rl-hand">${icon('hand')}by hand</span></span><span class="rl-hist-state">${handBtn}${it ? relItemHtml(it) : (liveRel && m.id === liveRel.id) ? relItemHtml({ s: handDone ? 'hand-done' : 'hand-wait' }) : ''}</span></div>`;
          continue;
        }
        const need = pending && !r.mergeSha && !r.closed;
        const signed = (r.signers || []).length;
        const cmp = r.baseSha && (r.mergeSha || r.headSha) ? `https://github.com/${r.repo}/compare/${r.baseSha}...${r.mergeSha || r.headSha}` : null;
        const dep = handPr.includes(r.label) ? (a.isApprover ? (armed === 'h:' + r.repo
            ? `<button class="rl-row-btn armed" data-act="rowHand" data-repo="${esc(r.repo)}" data-label="${esc(r.label)}">Confirm: deployed</button>`
            : `<button class="rl-row-btn" data-act="rowHand" data-repo="${esc(r.repo)}" data-label="${esc(r.label)}" title="Merging didn't deploy it: record it as deployed once you have">✓ Deployed</button>`) : '')
          + '<span class="rl-hand">' + icon('hand') + 'deploy by hand</span>' : deployPill(r, s);
        const chKey = m.id + ':' + r.repo, chOpen = openChanges.has(chKey);
        h += `<div class="rl-hist-repo"><b>${esc(r.label)}</b>${link(r.pr.url, '#' + r.pr.number)}`
          + `<span class="rl-hist-sha">${r.changes && r.changes.length ? `<button class="rl-ch-btn${chOpen ? ' on' : ''}" data-act="histChanges" data-key="${esc(chKey)}" title="The PRs this release brought into ${esc(r.label)}">${r.changes.length} change${r.changes.length === 1 ? '' : 's'} ${chOpen ? '▴' : '▾'}</button>` : ''}${cmp ? `<span title="prod before → after">${link(cmp, shortSha(r.baseSha) + ' → ' + shortSha(r.mergeSha || r.headSha))}</span>` : ''}</span>`
          + `<span class="rl-hist-state">${rowActs(r, need, notDeployed)}${need && r.signedSha && r.headSha && r.signedSha !== r.headSha ? `<a class="rl-unsigned-new" data-url="${esc(`https://github.com/${r.repo}/compare/${r.signedSha}...${r.headSha}`)}" title="Commits that landed after the last signature: they ship without anyone signing them">+ since signed ↗</a>` : ''}${r.mergeSha ? etaPill(s, m, r) || (liveItems && liveItems[r.label] && liveItems[r.label].s === 'deploying' && !(r.deploy && ['success', 'failure'].includes(r.deploy.state)) ? relItemHtml(liveItems[r.label]) : dep) : liveItems && liveItems[r.label] ? relItemHtml(liveItems[r.label]) : r.closed && !r.mergeSha ? 'closed' : need ? (r.health ? histHealth(r.health) + ' ' : '') + (!signs ? '' : (() => { const miss = signers.length >= 2 ? [] : anyone.filter(l => !(r.signers || []).includes(l)); return miss.length ? `<span class="warn" title="Signed the rest of the release but not this PR's latest commit">${icon('sign')}needs ${miss.map(l => '@' + esc(l)).join(', ')}</span>` : icon('sign') + icon('check'); })()) + (toSign.has(r.repo + '#' + r.pr.number) ? ' · needs you' : '') : r.mergeSha ? dep : ''}</span></div>`;
        if (chOpen && r.changes) h += `<div class="rl-ch-list">${r.changes.map(c => `<div>${link(`https://github.com/${r.repo}/pull/${c.n}`, '#' + c.n)} ${esc(c.title)}</div>`).join('')}</div>`;
      }
      notDeployed = notDeployed.concat(wave.filter(r => !r.hand && !DONE.has(stOf(r))).map(r => r.label));
      h += '</div>';
      });
      h += '</div>';
      const manOther = (m.manual || []).filter(x => !inOrderMan.some(y => y.repo === x.repo));
      if (manOther.length) h += `<div class="rl-hist-man" title="${esc(manOther.map(x => x.label + (x.live && x.live.sha ? ': live ' + x.live.sha.slice(0, 7) : '')).join(' · '))}">Not in this release (deployed by hand): ${manOther.map(x => esc(x.label)).join(', ')}</div>`;
      if (m.warnings && m.warnings.length) h += `<div class="rl-hist-man bad">${icon('warn')}Not rolled back (data changes): ${m.warnings.map(w => esc(w.label) + ': ' + w.files.map(esc).join(', ')).join(' · ')}</div>`;
      if (m.flags && m.flags.missing && m.flags.missing.length) h += `<div class="rl-hist-man bad">Flags to seed: ${esc(m.flags.missing.join(', '))}</div>`;
      if ((m.env || 'prod') === 'prod' && (m.kind || 'release') === 'release') h += flagLines(s, m.id, m.flags && m.flags.release, null, m.status === 'deployed');
      // actions
      const acts = [];
      if (signs && pending && a.isApprover && m.repos.some(r => toSign.has(r.repo + '#' + r.pr.number))) acts.push(signBtn(s, 'rl-hist-btn go', icon('sign') + 'Sign'));
      // merged unsigned: sign it late (approves the merged PRs; marked late)
      else if (signs && !m.imported && a.isApprover && a.me && m.repos.some(r => r.unsigned && !(r.signers || []).some(l => l.toLowerCase() === String(a.me).toLowerCase())))
        acts.push(signBtn(s, 'rl-hist-btn', icon('sign') + 'Sign late', 'Approve its merged PRs now: counts as signed, marked late', m.id));
      // (an open back-merge doesn't hold a repo: Release all merges it first)
      // (failing checks don't hold a repo either: GitHub's branch protection decides; only a conflict does)
      const held = (r) => r.health && (r.health.backMerge && r.health.backMerge.conflict ? `its back-merge #${r.health.backMerge.number} conflicts` : r.health.conflict ? 'conflicts with its target' : null);
      if (pending && a.isApprover) acts.push(releaseAllBtn(s, {
        ready: !signs || signers.length >= 2 ? openRepos.filter(r => !held(r)) : [],
        waiting: !signs || signers.length >= 2 ? [] : openRepos, held: openRepos.filter(held).map(r => ({ label: r.label, why: held(r) })),
        signoff: { count: signers.length, need: 2, signers, gaps: anyone.filter(l => !signers.includes(l))
          .map(login => ({ login, missing: openRepos.filter(r => !(r.signers || []).includes(login)).map(r => ({ label: r.label })) })) },
        attrs: `class="rl-hist-btn" data-act="histMerge" data-id="${esc(m.id)}"`, lockedCls: 'rl-hist-btn', armKey: 'h:' + m.id }));
      if (pending && a.isApprover && (m.kind || 'release') === 'release' && !(s.releaseAll && s.releaseAll.running)) acts.push(`<button class="rl-hist-btn" data-act="relAddTo" data-env="${esc(m.env || 'prod')}" title="Open the release picker to add repos to this release">${icon('plus')}Add repos</button>`);
      if (pending && openRepos.length) acts.push(RECHECK_BTN(m.id, 'rl-hist-btn'));
      if (pending && a.isApprover && openRepos.length && !(s.releaseAll && s.releaseAll.running)) acts.push(cancelBtn(m.id, openRepos.length, 'rl-hist-btn'));
      if (m.cancelled) h += `<div class="rl-hist-man${m.status === 'partial' ? ' bad' : ''}">✕ ${m.cancelled.reason === 'superseded' ? 'Replaced by a newer release' : 'Cancelled by @' + esc(m.cancelled.by || '?')} · ${esc(age(m.cancelled.at))} ago`
        + (m.cancelled.never && m.cancelled.never.length ? ` · never shipped: ${esc(m.cancelled.never.join(', '))}` : '') + (m.status === 'partial' ? ' · the rest is live in prod' : '') + '</div>';
      if (!pending && !(liveRel && m.id === liveRel.id) && (m.env || 'prod') === 'prod' && !['abandoned', 'cancelled'].includes(m.status) && m.repos.some(r => r.mergeSha) && a.isApprover) {
        acts.push(`<button class="rl-hist-btn${rbOpen === m.id ? ' on' : ''}" data-act="histRollback" data-id="${esc(m.id)}" title="Puts prod back to exactly what this release shipped (as signed rollback PRs)">${icon('undo')}Roll back prod to this release</button>`);
      }
      if (acts.length) h += '<div class="rl-hist-acts">' + acts.join('') + '</div>';
      if (rbOpen === m.id) {
        h += '<div class="rl-hist-rb"><div>Open rollback PRs that put prod back exactly as this release left it. Each needs 2 approvers\' signatures, like any release.</div>';
        for (const r of m.repos.filter(x => x.mergeSha)) {
          h += `<label class="rl-hist-rb-repo"><input type="checkbox" data-act="histRbRepo" data-repo="${esc(r.repo)}"${rbSkip.has(r.repo) ? '' : ' checked'}>`
            + `<b>${esc(r.label)}</b><span>${esc(r.target)} → ${shortSha(r.mergeSha)}</span></label>`;
        }
        h += `<button class="rl-hist-btn danger" data-act="histRbGo" data-id="${esc(m.id)}">${icon('undo')}Open rollback PRs</button></div>`;
      }
      h += '</div>';
      if (!now) h += '</td></tr>';
    }
    return h + (inTable ? '</tbody></table>' : '') + '</div>';
  }

  // 👥 Release approvers: the GitHub team whose members may release and sign prod. Editing is up
  // to GitHub: team maintainers can add/remove here, everyone else sees the list.
  // Why Release is off for this person, and who can change that
  // Start release: approvers only (and a recent enough Overlord); for anyone else it stays visible, locked, saying why
  function startBtn(s, { hot = false, ok = true, prs = 0 } = {}) {
    const why = s.config && s.config.minOverlord && s.appVersion && !ReleasesCore.versionAtLeast(s.appVersion, s.config.minOverlord)
      ? `Update Overlord to ${s.config.minOverlord} or later to release (this is ${s.appVersion}): older versions miss release rules`
      : s.approvers && s.approvers.me && !s.approvers.isApprover ? releaseLockedTip(s.approvers) : null;
    if (why) return `<button class="go locked" aria-disabled="true" title="${esc(why)}">${icon('lock')}Start ${hot ? 'hotfix' : 'release'}</button>`;
    if (pausedNow(s) && (hot || relSel.has('prod'))) return pauseLockBtn(s, '', hot ? 'Start hotfix' : 'Start release');
    if (hot) return `<button class="go" data-act="releaseGo"${ok ? '' : ' disabled'}>${icon('bandage')}Start hotfix</button>`;
    return `<button class="go" data-act="releaseGo" title="Opens the release PRs and checks each one. Nothing merges until 2 approvers sign"${relSel.size ? '' : ' disabled'}>Start release${prs ? ` · ${prs} PR${prs === 1 ? '' : 's'}` : ''}</button>`;
  }
  function releaseLockedTip(a) {
    if (!a.exists) return 'Releasing needs a release approvers team. Open 👥 Approvers to create it.';
    const who = a.members.map(m => '@' + m.login).join(', ');
    return `Only release approvers can release: prod needs two of them to sign. You're @${a.me}, not on the team${who ? ` (${who})` : ''}. A team maintainer can add you in 👥 Approvers.`;
  }

  function approversHtml(s) {
    const a = s.approvers || {};
    let h = `<div class="rl-rel-pop rl-appr${apprShown ? ' still' : ''}"><div class="rl-rel-head"><span>Release approvers</span></div>`;
    apprShown = true;
    h += `<div class="rl-appr-note">Prod releases need <b>2</b> of these people: whoever opens the release, plus one approval (Sign). Overlord won't merge a prod release PR before that.</div>`;
    if (!a.org) h += '<div class="rl-rr-flag">Loading…</div>';
    else if (a.error) h += `<div class="rl-rr-flag bad">${esc(a.error)}</div>`;
    else if (!a.exists) {
      h += `<div class="rl-appr-note">There's no <code>${esc(a.org)}/${esc(a.team)}</code> team yet.</div>`
        + '<div class="rl-rel-actions"><button class="go" data-act="apprCreate">Create the approvers team</button></div>';
    } else {
      h += '<div class="rl-appr-list">' + (a.members.length ? a.members.map(m => `<div class="rl-appr-row">`
        + `<img src="${esc(m.avatar)}&s=48" alt=""><b>@${esc(m.login)}</b>${m.login.toLowerCase() === (a.me || '').toLowerCase() ? '<span class="rl-appr-you">you</span>' : ''}`
        + (a.canEdit ? `<button class="rl-appr-x" data-act="apprRemove" data-login="${esc(m.login)}" title="Remove @${esc(m.login)}">×</button>` : '') + '</div>').join('')
        : '<div class="rl-rr-flag">No approvers yet</div>') + '</div>';
      if (a.canEdit) h += '<div class="rl-appr-add"><input id="rl-appr-add" placeholder="GitHub username" spellcheck="false"><button data-act="apprAdd">Add</button></div>';
      else h += `<div class="rl-appr-note dim">Only maintainers of <code>${esc(a.team)}</code> can change the list${a.me ? ` (you're @${esc(a.me)}${a.isApprover ? ', an approver' : ''})` : ''}.</div>`;
      if (a.members.length && a.members.length < 2) h += '<div class="rl-rr-flag bad">Fewer than 2 approvers: no prod release can be signed.</div>';
    }
    if (a.me && !a.meClickup) h += '<div class="rl-appr-note dim">Connect ClickUp in Settings so your signature assigns you on the release ticket.</div>';
    return h + '</div>';
  }

  // The run's results: one row per release PR as it goes (open/reuse → back-merge → mergeable →
  // checks), a Fix on anything blocked, then the hand-deployed envs and the flag check.
  let rrHealthy = false; // run block: the folded ready rows are open
  function releaseResultsHtml(s) {
    const run = s.releaseRun;
    const prLink = (p, label) => p && p.url ? link(p.url, label) : '';
    const pending = !run.running && run.rows.some(r => r.pr && !r.merged && !r.closed && (r.checks === 'pending' || r.checks === 'none' || r.conflict === null));
    const isBad = (r) => !r.closed && (r.status === 'blocked' || r.status === 'error' || r.conflict === true || r.checks === 'fail');
    // every live row is one of: blocked (its full row, first), warn (a quiet line anyone must see), ready (green, folded), checking
    const warnOf = (r) => r.dbschemas && (r.dbschemas.otherLine || (r.dbschemas.used && r.dbschemas.used.length)) ? 'dbschemas old line' : '';
    const kindOf = (r) => isBad(r) ? 'bad' : r.running || !r.pr ? 'checking' : warnOf(r) ? 'warn' : r.checks === 'pass' && r.conflict === false ? 'ready' : 'checking';
    const live = run.rows.filter(r => !r.closed && r.status !== 'nothing'), by = (k) => live.filter(r => kindOf(r) === k);
    const bad = by('bad'), sum = (n, cls, label) => n ? `<span class="rl-rr-sum ${cls}">● ${n} ${label}</span>` : '';
    const summary = sum(bad.length, 'bad', 'blocked') + sum(by('warn').length, 'warn', 'to check') + sum(by('ready').length, 'ok', 'ready') + sum(by('checking').length, 'run', 'checking');
    const openNow = run.running ? [] : run.rows.filter(r => r.pr && !r.merged && !r.closed);
    let h = `<div class="rl-rel-pop rl-rr still"><div class="rl-rel-head"><span class="rl-rr-title">Release ${esc(run.envs.join(' + '))} · ${esc(age(new Date(run.startedAt).toISOString()))}</span>${summary}`
      + (run.running ? '<span class="rl-rr-spin">running…</span>' : pending ? '<span class="rl-rr-spin" title="Re-checking open PRs every minute">watching checks…</span>' : '')
      + (openNow.length ? RECHECK_BTN('', 'rl-rr-recheck') : '')
      + '</div><div class="rl-rr-rows">';
    const healthy = [], checking = [], warned = [];
    // compact: closed PRs and repos with nothing to release collapse into one line at the end
    const quiet = run.running ? [] : run.rows.filter(r => r.closed || r.status === 'nothing');
    // a row that became a release PR is on its release card below: only what didn't (blocked, error) stays here
    const items = (s.history && s.history.items) || [];
    const onCard = (r) => !run.running && r.pr && items.some(m => m.repos.some(x => x.repo === r.repo && x.pr && x.pr.number === r.pr.number));
    const order = run.rows.map((r, i) => [r, i]).sort((a, b) => (isBad(b[0]) ? 1 : 0) - (isBad(a[0]) ? 1 : 0));
    order.forEach(([r, i]) => {
      if (quiet.includes(r) || onCard(r)) return;
      const k = kindOf(r);
      if (k === 'ready') { healthy.push(r); return; }
      if (k === 'checking') { checking.push(r); return; }
      if (k === 'warn') { warned.push(r); return; }
      const env = `<span class="rl-env" style="--hue:${ENV_HUE[r.env.toLowerCase()] || 'var(--dim)'}">${esc(r.env)}</span>`;
      const bits = [];
      if (r.running && !r.pr) bits.push('<span class="rl-rr-chip">checking…</span>');
      if (r.status === 'nothing') bits.push('<span class="rl-rr-chip">nothing to release</span>');
      if (r.backMerge && r.backMerge.url) bits.push(`<span class="rl-rr-chip${r.backMerge.conflict ? ' bad' : ' warn'}" title="Back-merge ${esc(r.target)} → ${esc(r.source)}: merge it first">back-merge ${prLink(r.backMerge, '#' + r.backMerge.number)}${r.backMerge.conflict ? ' conflicts' : ' first'}</span>`);
      // the release is signed as one (count in the footer); a row only says who it's still missing
      if (r.env === 'prod' && run.signoff && !run.signoff.ok && !r.merged && !r.closed) {
        const gap = run.signoff.gaps.map(g => [g.login, g.missing.find(x => x.label === r.label)]).filter(([, x]) => x);
        if (gap.length) bits.push(`<span class="rl-rr-chip warn" title="Their signature on the release doesn't cover this PR yet">${icon('sign')}${gap.map(([l, x]) => '@' + esc(l) + (x.older ? ' (new commits)' : '')).join(', ')} to sign</span>`);
      }
      if (r.merged) bits.push('<span class="rl-rr-chip ok">merged ✓</span>');
      else if (r.closed) bits.push('<span class="rl-rr-chip">closed</span>');
      if (r.conflict === true) bits.push('<span class="rl-rr-chip bad">conflicts</span>');
      if (r.pr && r.conflict === null && !r.merged && !r.closed && !r.running) bits.push('<span class="rl-rr-chip" title="GitHub is still working out whether it merges cleanly">mergeable?</span>');
      if (r.checks === 'fail') bits.push('<span class="rl-rr-chip bad">checks failing</span>');
      if (r.checks === 'pending') bits.push('<span class="rl-rr-chip">checks running</span>');
      if (r.checks === 'pass') bits.push('<span class="rl-rr-chip ok">checks green</span>');
      // the source branch's own deploy is red (board: that env's last deploy run) — merging runs
      // the same build for the target, so it will likely fail there too. A warning, not a block.
      const srcRow = s.grid && s.grid.rows.find(x => x.repo === r.repo);
      const srcCell = srcRow && (srcRow.cells || []).find(c => c && c.branch === r.source && c.run);
      if (srcCell && srcCell.run.state === 'failure') {
        const what = (srcCell.run.failed || []).map(f => f.job + (f.step ? ' › ' + f.step : '')).join('; ') || 'its deploy';
        bits.push(`<span class="rl-rr-chip warn" title="${esc(r.source)}'s own deploy is failing, so the ${esc(r.env)} deploy will likely fail the same way: ${esc(what)}">${icon('warn')}${esc(r.source)} deploy failing</span>`);
      }
      // dbschemas: blocked when the release uses a field its build won't ship; otherwise info
      const d = r.dbschemas;
      if (d && d.used && d.used.length) bits.push(`<span class="rl-rr-chip bad" title="Added in dbschemas after ${esc(d.shipped)} — bump @llsltd/dbschemas to ${esc(d.latest)} before merging">✕ uses ${esc(d.used.join(', '))} but ships dbschemas ${esc(d.shipped)}</span>`);
      else if (d && d.otherLine) bits.push(`<span class="rl-rr-chip warn" title="Latest is ${esc(d.latest)}: a different major line, so fields can't be compared">dbschemas ${esc(d.shipped)} (old line)</span>`);
      else if (d && d.shipped && d.shipped !== d.latest) bits.push(`<span class="rl-rr-chip" title="${esc((d.newFields || []).join(', ') || 'no new fields')}">dbschemas ${esc(d.shipped)} · ${d.behind != null ? d.behind + ' change' + (d.behind === 1 ? '' : 's') + ' behind' : 'behind ' + esc(d.latest)}</span>`);
      else if (d && d.shipped) bits.push(`<span class="rl-rr-chip ok">dbschemas ${esc(d.shipped)}${d.via === 'latest' ? ' (latest at build)' : ''}</span>`);
      // a fix branch's release (Hotfix / Advanced): dev work riding along; a dbschemas version the rest of prod doesn't run
      if (r.fromSource) bits.push(`<span class="rl-rr-chip warn" title="${esc(`Already on ${r.fromSource.from}, so not just the fix:\n` + r.fromSource.titles.join('\n') + (r.fromSource.n > r.fromSource.titles.length ? `\n…and ${r.fromSource.n - r.fromSource.titles.length} more` : '') + `\n\nCut the fix branch from ${r.target} and cherry-pick only the fix (or it was merged to ${r.fromSource.from} too: then it's fine)`)}">${icon('warn')}${r.fromSource.n} commit${r.fromSource.n === 1 ? '' : 's'} from ${esc(r.fromSource.from)}</span>`);
      if (d && d.bump) { const off = (d.prodRepos || []).filter(x => x.version !== d.bump.to);
        bits.push(`<span class="rl-rr-chip warn" title="${esc(`Prod runs dbschemas ${d.bump.from} here; this ships ${d.bump.to}.` + (d.prodRepos ? (off.length ? `\nThe rest of prod stays on: ${off.map(x => `${x.label} ${x.version}`).join(', ')}` : '\nThe rest of prod already runs it.') : '') + `\nCheck the schema changes between them don't break what those repos read or write.`)}">${icon('warn')}dbschemas ${esc(d.bump.from)} → ${esc(d.bump.to)}${off.length ? ` · ${off.length} prod repo${off.length === 1 ? '' : 's'} on others` : ''}</span>`); }
      if (r.pr && !r.running && r.builds === 'none') bits.push('<span class="rl-rr-chip warn" title="No check on this PR builds or tests it, so nothing verifies it still builds after merging">' + icon('warn') + 'no CI build</span>');
      if (r.advisory && r.advisory.length) bits.push(`<span class="rl-rr-chip" title="Failing, but ${esc(r.target)}'s branch protection doesn't require them, so merging isn't blocked: ${esc(r.advisory.join(', '))}">${r.advisory.length} not required</span>`);
      if (r.knownFailing && r.knownFailing.length) bits.push(`<span class="rl-rr-chip" title="Also failing on ${esc(r.target)}: red before this release, so not counted">red before: ${esc(r.knownFailing.join(', '))}</span>`);
      if (r.error) bits.push(`<span class="rl-rr-chip bad" title="${esc(r.error)}">✕ ${esc(r.error.slice(0, 60))}</span>`);
      h += `<div class="rl-rr-row st-${esc(r.status || 'running')}"><div class="rl-rr-top"><b>${esc(r.label)}</b>${env}`
        + `<span class="rl-rr-branches">${esc(r.source)} → ${esc(r.target)}</span>`
        + (r.pr ? `<span class="rl-rr-pr">${prLink(r.pr, `#${r.pr.number}`)}${r.ahead ? ` · ${r.ahead} commits` : ''}</span>` : '')
        + (!r.running && (r.status === 'blocked' || r.status === 'error') ? `<button class="rl-rr-fix1" data-act="relFix" data-i="${i}" title="Start an agent that unblocks just ${esc(r.label)} ${esc(r.env)}">${icon('wrench')}Fix</button>` : '')
        + `</div><div class="rl-rr-bits">${bits.join('')}</div></div>`;
    });
    const line = (r, glyph, cls, chip) => `<div class="rl-rr-lite"><span class="rl-rr-g ${cls}" aria-hidden="true">${glyph}</span><b>${esc(r.label)}</b>${r.pr ? prLink(r.pr, `#${r.pr.number}`) : ''}${chip ? `<span class="rl-rr-chip ${cls}">${esc(chip)}</span>` : ''}</div>`;
    h += warned.map(r => line(r, icon('warn'), 'warn', warnOf(r))).join('');
    if (checking.length) h += `<div class="rl-rr-lite"><span class="rl-rr-g run" aria-hidden="true">◌</span><b>${checking.length} checking</b><span class="rl-rr-names">${esc(checking.slice(0, 6).map(r => r.label).join(', '))}${checking.length > 6 ? '…' : ''}</span></div>`;
    if (healthy.length) {
      const fold = healthy.length > 3;
      h += fold ? `<button class="rl-rr-fold" data-act="rrHealthy" aria-expanded="${rrHealthy}"><span aria-hidden="true">${rrHealthy ? '▾' : '▸'}</span><span class="rl-rr-ok">✓</span>${healthy.length} ready<span class="rl-rr-names">${esc(healthy.slice(0, 4).map(r => r.label).join(', '))}${healthy.length > 4 ? '…' : ''}</span></button>` : '';
      if (!fold || rrHealthy) h += healthy.map(r => line(r, '✓', 'ok', '')).join('');
    }
    h += '</div>';
    if (quiet.length) h += `<div class="rl-rr-quiet" title="${esc(quiet.map(r => `${r.label} ${r.env}: ${r.closed ? 'its PR was closed' : 'nothing to release'}`).join(' · '))}">${[['Nothing new', quiet.filter(r => !r.closed)], ['Closed', quiet.filter(r => r.closed)]].filter(([, l]) => l.length).map(([t, l]) => `<span><b>${t}</b> ${esc([...new Set(l.map(r => r.label))].join(', '))}</span>`).join('')}</div>`;
    if (run.manual.length) {
      h += '<div class="rl-rr-sub">Deployed by hand: nothing to PR</div>';
      for (const m of run.manual) {
        const row = s.grid && s.grid.rows.find(x => x.repo === m.repo);
        const cell = row && row.cells && row.cells[s.grid.envs.indexOf(m.env)];
        const live = cell && cell.live && !cell.live.error
          ? `live ${esc(cell.live.sha.slice(0, 7))}${cell.live.behind ? ` · <b>${cell.live.behind}</b> not live` : ' · up to date'}` : 'live commit unknown';
        h += `<div class="rl-rr-man">${icon('hand')}<b>${esc(m.label)}</b> <span class="rl-env" style="--hue:${ENV_HUE[m.env.toLowerCase()] || 'var(--dim)'}">${esc(m.env)}</span> <span>${live}</span></div>`;
      }
    }
    if (run.flags && (run.flags.release || run.flags.releaseError)) h += flagLines(s, '', run.flags.release, run.flags.releaseError);
    const blocked = run.running ? 0 : run.rows.filter(r => !r.closed && (r.status === 'blocked' || r.status === 'error')).length;
    const a = s.approvers || {};
    const meL = (a.me || '').toLowerCase();
    const open = run.running ? [] : run.rows.filter(r => r.pr && !r.merged && !r.closed);
    const toSign = a.isApprover ? new Set([...open.filter(r => r.env === 'prod' && r.signoff && !r.signoff.signers.some(x => x.login.toLowerCase() === meL)).map(r => r.repo + '#' + r.pr.number),
      ...(s.toSign || []).map(x => x.repo + '#' + x.number)]).size : 0;
    // what Release all would actually merge now, by env — and the prod PRs still waiting for signatures
    const relOk = !!(run.signoff && run.signoff.ok);
    const readyRows = open.filter(r => r.status === 'ok' && r.conflict === false && (r.env !== 'prod' || relOk));
    const unsignedProd = relOk ? [] : open.filter(r => r.env === 'prod');
    if (run.signoff) h += `<div class="rl-rr-flag${run.signoff.ok ? '' : ' bad'}">${icon('sign')}Prod release signed ${run.signoff.count}/${run.signoff.need}${run.signoff.count ? ' · ' + run.signoff.signers.map(x => '@' + esc(x.login)).join(', ') : ''}</div>`;
    // once the run is recorded as a release, it's managed in one place: the release card (shared with the team)
    const recorded = open.length && ((s.history && s.history.items) || []).some(m => m.repos.some(x => open.some(r => r.repo === x.repo && r.pr.number === x.pr.number)));
    // once the run is recorded as a release, the card below it signs, releases and cancels (shared with the team)
    h += '<div class="rl-rel-actions">'
      + (recorded ? '' : (toSign ? signBtn(s, 'rl-rr-sign', icon('sign') + 'Sign the release', `Approve every prod release PR as @${a.me}: your signature`) : '')
      + releaseAllBtn(s, { ready: readyRows, waiting: unsignedProd, signoff: run.signoff && { ...run.signoff, signers: run.signoff.signers.map(x => x.login) },
        attrs: 'class="rl-rr-merge" data-act="relMerge"', lockedCls: 'rl-rr-merge', armKey: 'run' })
      + (open.length && (s.approvers || {}).isApprover && !(s.releaseAll && s.releaseAll.running) ? cancelBtn('', open.length, 'rl-rr-cancel') : ''))
      + (blocked ? `<button class="rl-rr-fix" data-act="relFix" title="One agent unblocks every blocked row">${icon('wrench')}Fix all (${blocked})</button>` : '')
      // a new release only once this one's PRs are all merged or closed (Release again just reuses open PRs anyway)
      + (run.running || open.length ? '' : '<button data-act="relNew">New release</button>')
      + '</div></div>';
    return h;
  }

  // Repos in the release config the PRs panel doesn't watch yet; null when that panel is off.
  // prSettings is index.html's (a shared global), refreshed whenever main echoes the settings.
  // The repos the release map promotes: every teammate watches at least these for PRs.
  function releaseRepos() {
    return state && state.config && Array.isArray(state.config.repos) ? [...new Set(state.config.repos.filter(r => r.branches).map(r => r.repo))] : [];
  }
  // Missing release repos are added (and PR notifications turned on) as soon as both the release config and the
  // PR settings have loaded — prSettingsLoaded guards against overwriting repos with the empty startup default.
  function enforcePrWatch() {
    if (typeof prSettingsLoaded === 'undefined' || !prSettingsLoaded) return;
    const rel = releaseRepos(); if (!rel.length) return;
    const have = new Set((prSettings.repos || []).map(r => r.toLowerCase()));
    const missing = rel.filter(r => !have.has(r.toLowerCase()));
    if (!missing.length && prSettings.enabled) return;
    prSettings = { ...prSettings, enabled: true, repos: [...(prSettings.repos || []), ...missing] };
    selectedRepos = new Set(prSettings.repos);
    api.send({ type: 'savePrSettings', prSettings });
    if (typeof showToast === 'function') showToast(missing.length ? `Watching PRs on the ${missing.length} release repo${missing.length === 1 ? '' : 's'} you weren't watching` : 'PR notifications are on: the team watches the release repos');
  }
  function prsUnwatched() {
    if (typeof prSettings === 'undefined' || !prSettings.enabled || !state || !state.config) return null;
    const have = new Set((prSettings.repos || []).map(r => r.toLowerCase()));
    return [...new Set(state.config.repos.filter(r => r.branches).map(r => r.repo))].filter(r => !have.has(r.toLowerCase()));
  }

  // Release picker: one toggle per env the config promotes into, with what's waiting for it;
  // the footer says what the agent will do (PRs to open, hand-deployed envs to report).
  // the picker in Hotfix mode
  function hotfixPickerHtml(s) {
    const prs = prodPlan();
    const picked = prs.filter(p => !relSkip.has(p.repo)), missing = picked.filter(p => !relSrc.get(`${p.repo}|prod`));
    const fromDev = picked.filter(p => relSrc.get(`${p.repo}|prod`) === p.source);
    let h = '<div class="rl-rel-pop still"><div class="rl-rel-head"><span>' + icon('bandage') + 'Hotfix → <span class="rl-env" style="--hue:' + (ENV_HUE.prod || 'var(--dim)') + '">prod</span></span></div>'
      + '<div class="rl-rel-note">Ships just the repos you tick, each from the branch with the fix (usually one branched off prod). Its own release: it never joins the pending one, and needs its own 2 signatures.</div>'
      + '<div class="rl-rel-head rl-rel-repos-head"><span>Repos · fix branch</span></div><div class="rl-rel-repos">'
      + prs.map((p, i) => {
        const k = `${p.repo}|prod`, v = relSrc.get(k) || '', on = !relSkip.has(p.repo);
        return `<div class="rl-rel-repo-row adv"><button class="rl-rel-repo${on ? ' on' : ''}" data-act="relRepo" data-repo="${esc(p.repo)}"><i></i><b>${esc(p.label)}</b><span>${esc(p.target)}</span></button>`
          + `<input class="rl-rel-src${on && !v ? ' need' : v ? ' custom' : ''}" data-src="${esc(k)}" data-target="${esc(p.target)}" value="${esc(v)}" placeholder="Search branches…" autocomplete="off" spellcheck="false" title="${esc(`The branch ${p.label}'s fix is on: its PR goes into ${p.target}`)}">`
            + `<span></span></div>`;
      }).join('') + '</div>';
    if (fromDev.length) h += `<div class="rl-rr-flag warn">${icon('warn')}${fromDev.map(p => esc(p.label)).join(', ')} from ${esc(fromDev[0].source)}: that ships everything waiting there, not just a fix. A full release does that.</div>`;
    const why = !picked.length ? 'Tick the repos the fix is in' : missing.length ? `Pick the fix branch for ${missing.map(p => p.label).join(', ')}` : '';
    h += `<div class="rl-rel-sum">${why ? esc(why) : `${picked.length} hotfix PR${picked.length === 1 ? '' : 's'} into prod: ${esc(picked.map(p => `${p.label} (${relSrc.get(`${p.repo}|prod`)})`).join(', '))}`}</div>`
      + `<div class="rl-rel-actions"><button data-act="relHot">← Full release</button>${startBtn(s, { hot: true, ok: !why })}</div></div>`;
    return h;
  }

  function releasePickerHtml(s) {
    if (relHot) return hotfixPickerHtml(s);
    const cfg = s.config, targets = ReleasesCore.releaseTargets(cfg);
    const waiting = {};
    for (const row of (s.grid && s.grid.rows) || []) for (const c of row.cells || []) for (const n of (c && c.nexts) || []) {
      if (n.ahead) waiting[n.to] = (waiting[n.to] || 0) + n.ahead;
    }
    const fullPlan = ReleasesCore.releasePlan(cfg, [...relSel]);
    // the repos it would release: each one's waiting commits for the picked envs; untick to leave it out
    const repoWait = {};
    for (const row of (s.grid && s.grid.rows) || []) for (const c of row.cells || []) for (const n of (c && c.nexts) || []) {
      if (n.ahead && relSel.has(n.to)) repoWait[row.repo] = Math.max(repoWait[row.repo] || 0, n.ahead); // same dev commits to each env: not additive
    }
    const planRepos = [...new Map(fullPlan.prs.map(p => [p.repo, p])).values()].filter(p => repoWait[p.repo]);
    const plan = { prs: fullPlan.prs.filter(p => !relSkip.has(p.repo) && (relAdv || repoWait[p.repo])), manual: relSkip.size ? [] : fullPlan.manual }; // releasing some repos: the hand-deployed ones aren't part of it
    const unwatched = prsUnwatched();
    const bell = !unwatched ? ''
      : `<button class="rl-rel-bell${unwatched.length ? '' : ' done'}" data-act="relWatch" title="${unwatched.length
        ? `Watch PRs for the ${unwatched.length} release repo${unwatched.length === 1 ? '' : 's'} not in the PRs panel yet: ${esc(unwatched.map(r => r.split('/')[1]).join(', '))}`
        : 'Every release repo is already in the PRs panel'}"${unwatched.length ? '' : ' disabled'}>`
        + '<svg class="ic" viewBox="0 0 24 24"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>'
        + (unwatched.length ? `<i>${unwatched.length}</i>` : '') + '</button>';
    const advBtn = `<button class="rl-rel-adv${relAdv ? ' on' : ''}" data-act="relAdv" title="${relAdv ? 'Back to the usual release: what is waiting, from each repo\'s own source branch' : 'Pick any repo of these environments and the branch to release each from (a fix branched off prod, a prepared branch)'}">Advanced${relAdv ? ' ✓' : ''}</button>`;
    let h = `<div class="rl-rel-pop still"><div class="rl-rel-head"><span>Release to</span><span class="rl-rel-head-btns">${advBtn}${bell}</span></div><div class="rl-rel-envs">`;
    for (const e of targets) {
      h += `<button class="rl-rel-env${relSel.has(e) ? ' on' : ''}" data-act="relToggle" data-env="${esc(e)}">`
        + `<span class="rl-env" style="--hue:${ENV_HUE[e.toLowerCase()] || 'var(--dim)'}">${esc(e)}</span>`
        + `<span class="rl-rel-wait">${waiting[e] ? `<b>${waiting[e]}</b> waiting` : 'up to date'}</span></button>`;
    }
    h += '</div>';
    if (relSel.size && relAdv) {
      // every repo × env of the plan: tick it, and pick the branch it releases from (any branch; empty = its usual)
      askBranches(fullPlan.prs);
      const allOn = !fullPlan.prs.some(p => relSkip.has(p.repo));
      h += `<div class="rl-rel-head rl-rel-repos-head"><span>Repos · release from</span><button class="rl-rel-all" data-act="relReposAll" data-on="${allOn ? 0 : 1}">${allOn ? 'None' : 'All'}</button></div><div class="rl-rel-repos">`
        + fullPlan.prs.map((p, i) => {
          const k = `${p.repo}|${p.env}`, v = relSrc.get(k) || '', custom = v && v !== p.source;
          return `<div class="rl-rel-repo-row adv"><button class="rl-rel-repo${relSkip.has(p.repo) ? '' : ' on'}" data-act="relRepo" data-repo="${esc(p.repo)}">`
            + `<i></i><b>${esc(p.label)}</b><span>${repoWait[p.repo] ? `${repoWait[p.repo]} waiting` : ''}</span></button>`
            + `<input class="rl-rel-src${custom ? ' custom' : ''}" data-src="${esc(k)}" data-target="${esc(p.target)}" value="${esc(v)}" placeholder="${esc(p.source)}" autocomplete="off" spellcheck="false" title="${esc(`Branch to release ${p.label} into ${p.env} (${p.target}) from. Empty: ${p.source}`)}">`
            + `<span class="rl-rel-to">→ <span class="rl-env" style="--hue:${ENV_HUE[p.env.toLowerCase()] || 'var(--dim)'}">${esc(p.env)}</span></span></div>`;
        }).join('') + '</div>';
      const off = fullPlan.prs.filter(p => !relSkip.has(p.repo) && relSrc.get(`${p.repo}|${p.env}`) && relSrc.get(`${p.repo}|${p.env}`) !== p.source);
      if (off.length) h += `<div class="rl-rr-flag warn">${icon('warn')}From another branch: ${off.map(p => `${esc(p.label)} (${esc(relSrc.get(`${p.repo}|${p.env}`))})`).join(', ')}. Their usual source won't have it until the release's back-merge.</div>`;
    } else if (relSel.size && planRepos.length) {
      const allOn = !planRepos.some(p => relSkip.has(p.repo));
      const needed = earlierLeftOut(cfg, planRepos);
      h += `<div class="rl-rel-head rl-rel-repos-head"><span>Repos</span><button class="rl-rel-all" data-act="relReposAll" data-on="${allOn ? 0 : 1}">${allOn ? 'None' : 'All'}</button></div><div class="rl-rel-repos">`
        + planRepos.map(p => {
          const inRel = pendingWith(s, p.repo);
          return `<div class="rl-rel-repo-row"><button class="rl-rel-repo${relSkip.has(p.repo) ? '' : ' on'}" data-act="relRepo" data-repo="${esc(p.repo)}" title="${relSkip.has(p.repo) ? 'Left out of this release' : 'In this release'}">`
            + `<i></i><b>${esc(p.label)}</b><span>${inRel ? `<em title="Its release PR is already in pending release ${esc(inRel)}: picking it alone just joins that release">in ${esc(inRel.slice(5))}</em> · ` : ''}${needed.has(p.repo) ? `<em title="${esc(needed.get(p.repo))}">${icon('warn')}</em> ` : ''}${repoWait[p.repo]}</span></button>`
            + `<button class="rl-rel-only" data-act="relOnly" data-repo="${esc(p.repo)}" title="Release just ${esc(p.label)}">only</button></div>`;
        }).join('') + '</div>';
    }
    // a pending release of a picked env: what's picked joins it (or, on request, a release of its own)
    const pend = ((s.history && s.history.items) || []).find(m => m.status === 'pending' && relSel.has(m.env || 'prod') && (m.kind || 'release') === 'release');
    if (pend && relSel.size) h += `<div class="rl-rel-join${relSeparate ? ' off' : ''}">${relSeparate
      ? `Starts a <b>separate</b> release (release ${esc(pend.id)} is pending) <button data-act="relSep">add to it instead</button>`
      : `${icon('plus')}Adds to pending release <b>${esc(pend.id)}</b> (${pend.repos.filter(r => !r.mergeSha && !r.closed).length} open) <button data-act="relSep">start a separate one</button>`}</div>`;
    if (plan.manual.length) h += `<div class="rl-rel-note">${icon('hand')}${plan.manual.length} hand-deployed to report</div>`;
    h += ''
      + `<div class="rl-rel-actions">${activeRelease(s) || s.releaseRun ? '<button data-act="releaseClose">Cancel</button>' : ''}${pausedNow(s) ? pauseLockBtn(s, '', 'Hotfix') : `<button data-act="relHot" title="Patch prod with just a fix: pick the repos and the branch each fix is on">${icon('bandage')}Hotfix</button>`}${startBtn(s, { prs: plan.prs.length })}</div></div>`;
    return h;
  }
  // left-out repos earlier in the release order than something picked: Map repo → why it may be needed
  function earlierLeftOut(cfg, planRepos) {
    const out = new Map(), picked = planRepos.filter(p => !relSkip.has(p.repo)), left = planRepos.filter(p => relSkip.has(p.repo));
    if (!picked.length || !left.length || !cfg.releaseOrder) return out;
    const waveOf = (p) => cfg.releaseOrder.findIndex(w => w.some(x => x === p.label || x.toLowerCase() === p.repo.toLowerCase()));
    const lastPicked = Math.max(...picked.map(waveOf)), later = picked.filter(p => waveOf(p) === lastPicked).map(p => p.label).join(', ');
    for (const p of left) { const w = waveOf(p); if (w >= 0 && w < lastPicked) out.set(p.repo, `Left out, but earlier in the release order: ${later} may need it`); }
    return out;
  }

  // ── The Release tab: everything about the release in flight, in one place. A run in progress (or one
  // with rows that never became a release PR), then each release in flight as its card; the picker when
  // nothing is in flight, or on "Start another release" ──
  // The nightly release candidate: its grade, why, the report, and one button that opens the release pinned at
  // the commits the nightly tested. Rules that passed fold into one line; the ones that didn't stay open.
  let rcOpen = false, rcShas = false;
  const RC_LEVEL = { ship: ['ok', 'Ship'], look: ['warn', 'Look first'], hold: ['bad', 'Hold'] };
  // what a rule's rows are, in a few words; a rule with no rows says its own line
  const RC_GROUP = { evidence: 'Not tested', critical: 'Critical', minor: 'New failures', spec: 'Product questions', coverage: 'Ran fewer scenarios', checks: 'Suites turned red', fixer: 'Fixer patched the app' };
  // within a level, what a person has to act on comes first; how much was tested comes last
  const RC_ORDER = { critical: 0, spec: 1, minor: 2, fixer: 3, checks: 4, age: 5, evidence: 6, coverage: 7 };
  const RC_NAMES = { evidence: 1, coverage: 1, checks: 1 }; // rules whose rows are names (modules, suites): one line
  const rcLink = (cls, url, body, extra = '') => `<a class="${cls}" tabindex="0" role="link" data-url="${esc(url)}"${extra}>${body}</a>`;
  function rcCardHtml(s) {
    const c = s.rc;
    if (!c || c.off) return '';
    const day = c.night ? new Date(c.night).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }) : '';
    const runUrl = (c.evidence && c.evidence.runUrl) || c.runUrl;
    const runName = c.evidence && c.evidence.kind === 'verify' ? 'verify run' : c.manual ? 'manual run' : 'nightly run';
    const ago = c.night && (c.level || c.running) ? (c.running ? 'started ' : '') + age(c.night) + ' ago' : day;
    const when = [ago, c.manual ? 'Manual' : ''].filter(Boolean).map(esc).join(' · ');
    // when it ran is the way to the run it came from
    const slow = c.running && c.night && Date.now() - Date.parse(c.night) > 7 * 3600e3;
    const stamp = !when ? '' : runUrl ? rcLink(`rl-rc-day${slow ? ' slow' : ''}`, runUrl, when + rcIc(RC_IC.out), ` title="${slow ? 'Taking longer than a night usually does. ' : ''}${esc(day)}: open the ${runName} on GitHub" aria-label="${esc(when)}, ${esc(day)}, open the ${runName}"`) : `<span class="rl-rc-day" title="${esc(day)}">${when}</span>`;
    const head = (verdict) => `<div class="rl-rc-head">${verdict}${stamp}`
      + (c.error ? '' : `<button class="rl-rc-ref${c.loading ? ' spin' : ''}" data-act="rcRefresh" title="Read the night again" aria-label="Refresh"${c.loading ? ' aria-disabled="true" aria-busy="true"' : ''}>${rcIc(RC_IC.refresh)}</button>`) + '</div>';
    const word = (cls, icon, text) => `<span class="rl-rc-verdict ${cls}">${icon}${text}</span>`;
    const retry = (act) => c.loading ? `<button class="rl-rc-retry on" data-act="${act}" aria-disabled="true">${rcIc(RC_IC.busy, ' turn')}Retrying</button>` : `<button class="rl-rc-retry" data-act="${act}">Retry</button>`;
    const bars = '<div class="rl-rc-skel" aria-hidden="true"><i></i><i></i><i></i></div>'; // holds the card's shape while it reads
    if (c.error) return `<div class="rl-rc bad${c.loading ? ' busy' : ''}">${head(word('', rcIc(RC_IC.hold), "Can't read nightly"))}<div class="rl-rc-why note bad"><span>${esc(c.error)}</span>${retry('rcRetry')}</div></div>`;
    if (c.running) return `<div class="rl-rc">${head(word('run', rcIc(RC_IC.busy, ' turn'), 'Nightly running'))}</div>`;
    if (!c.level) return `<div class="rl-rc busy">${head(word('run', rcIc(RC_IC.busy, ' turn'), 'Reading nightly'))}${bars}</div>`;
    if (c.released) return `<div class="rl-rc done"><div class="rl-rc-head">${word('ship', rcIc(RC_IC.ship), 'Released')}${stamp}</div></div>`;
    const [cls, verdict] = RC_LEVEL[c.level];
    const hold = c.level === 'hold';
    const flagsBad = c.flags && c.flags.error;
    // a row: what broke, where (said once per run of rows), and that it opens the report
    // a blocker's fix agent, as a chip on its row: what it is doing, and where its PR is
    const fixV = s.rcFixView && c.evidence && s.rcFixView.runId === c.evidence.runId ? s.rcFixView : null;
    const CHIP = { queued: ['', 'Queued'], working: ['run', 'Fixing'], running: ['run', 'Testing'], green: ['ok', 'Ready'], review: ['warn', 'Needs review'], red: ['bad', 'Fix failed'], merged: ['ok', 'Merged'],
      fixed: ['ok', 'Fixed on dev'], elsewhere: ['', 'PR open'], pr: ['', 'PR'], 'needs-you': ['warn', 'Needs you'], declined: ['', 'Declined'], closed: ['', 'Closed'] };
    const chipHtml = (key) => {
      const st = fixV && Object.values(fixV.states).find(x => (x.causeKeys || []).includes(key)); if (!st || !CHIP[st.kind]) return '';
      const [tone, label] = CHIP[st.kind];
      const tip = esc([st.by ? 'by ' + st.by : '', st.text || ''].filter(Boolean).join(' · '));
      const inner = (st.kind === 'working' || st.kind === 'running' ? rcIc(RC_IC.busy, ' turn') : '') + label;
      return st.url ? rcLink(`rl-rc-chip ${tone}`, st.url, inner, tip ? ` title="${tip}"` : '') : `<span class="rl-rc-chip ${tone}"${tip ? ` title="${tip}"` : ''}>${inner}</span>`;
    };
    const itemHtml = (wrap) => (i, n, all) => {
      const tag = i.tag && !(n && all[n - 1].tag === i.tag) ? i.tag : '';
      const body = `<span class="rl-rc-txt${wrap ? ' wrap' : ''}">${esc(i.text)}</span>${tag ? `<span class="rl-rc-tag">${esc(tag)}</span>` : ''}`;
      const chip = i.key ? chipHtml(i.key) : '';
      const tip = esc(i.text + (i.tag ? ' · ' + i.tag : '') + (i.more ? ` · ${i.more} more with the same cause` : ''));
      const row = i.url ? rcLink('rl-rc-item', i.url, body + rcIc(RC_IC.out), ` title="${tip}" aria-label="${tip}"`) : `<div class="rl-rc-item" title="${tip}">${body}</div>`;
      return chip ? `<div class="rl-rc-itemwrap">${row}${chip}</div>` : row;
    };
    // names (modules, suites) are one line that opens the report; the full list is its tooltip
    const namesHtml = (r) => rcLink(`rl-rc-rule rl-rc-line ${r.level}`, c.evidence.reportUrl, `${rcIc(r.id === 'checks' ? RC_IC[r.level] : RC_IC.stop)}<span>${esc(RC_GROUP[r.id])}</span><span class="rl-rc-txt">${r.items.slice(0, 2).map(i => esc(i.text)).join(', ')}${r.total > 2 ? ` and ${r.total - 2} more` : ''}</span>${rcIc(RC_IC.out)}`,
      ` title="${esc(r.text + ': ' + r.items.map(i => i.text).join(', ') + (r.total > r.items.length ? '…' : ''))}" aria-label="${esc(r.text + ': ' + r.items.map(i => i.text).join(', ') + (r.total > r.items.length ? ' and more. Opens the report.' : '. Opens the report.'))}"`);
    // the rows a rule has beyond the ones shown: one quiet link to the report
    const restHtml = (r) => r.total > r.items.length && c.evidence ? rcLink('rl-rc-rest', c.evidence.reportUrl, `${r.total - r.items.length} more${rcIc(RC_IC.out)}`) : '';
    const ruleHtml = (r) => {
      const named = r.level !== 'ship' && r.items.length;
      if (named && RC_NAMES[r.id]) return `<div class="rl-rc-group lv-${r.level}">${namesHtml(r)}</div>`;
      const rows = !named ? '' : r.items.map(itemHtml(r.id === 'spec')).join('') + restHtml(r);
      return `<div class="rl-rc-group lv-${r.level}"><div class="rl-rc-rule ${r.level}" title="${esc(r.text)}">${rcIc(r.id === 'spec' ? RC_IC.ask : RC_IC[r.level])}<span>${esc((named && RC_GROUP[r.id]) || r.text)}</span>`
        + (flagsBad && r.id === 'minor' && named ? '<span class="rl-rc-sub" title="Feature flags could not be read, so failures of unreleased features are still counted here">may include unreleased features</span>' : '') + `</div>${rows}</div>`;
    };
    const lv = { hold: 0, look: 1 };
    const open = c.rules.filter(r => r.level !== 'ship').sort((x, y) => lv[x.level] - lv[y.level] || (RC_ORDER[x.id] ?? 9) - (RC_ORDER[y.id] ?? 9)), passed = c.rules.filter(r => r.level === 'ship');
    // each repo at the commit this candidate is, on the branch it leaves from; the row opens what the release adds
    const shas = Object.entries(c.shas || {});
    const shaRow = ([repo, v]) => rcLink('rl-rc-sha', `https://github.com/${repo}/${v.target ? `compare/${v.target}...${v.sha}` : `commit/${v.sha}`}`,
      `<span class="rl-rc-repo">${esc(repo.split('/')[1])}</span><span class="rl-rc-br">${esc(v.source || '')}</span><code>${esc(v.sha.slice(0, 7))}</code>${rcIc(RC_IC.out)}`,
      ` title="${esc(`${v.source || 'source'} at ${v.sha.slice(0, 7)}${v.target ? ' → ' + v.target : ''}: open what this release adds`)}"`);
    const tested = shas.filter(x => x[1].tested), untested = shas.filter(x => !x[1].tested);
    const repos = tested.map(shaRow).join('') + (untested.length ? `<div class="rl-rc-shahead" title="No suite tests these repos: each is pinned where its branch stood when the run started">No tests</div>` + untested.map(shaRow).join('') : '');
    const ai = c.ai || null, said = ai && ai.text;
    const can = s.approvers && s.approvers.isApprover;
    const left = armed === 'rc' ? Math.max(0, 1 - (Date.now() - armAt) / ARM_MS) : 0;
    const wait = c.loading ? ' aria-disabled="true" title="Reading the night again"' : '';
    const release = !can ? `<span class="rl-rc-lock">${rcIc(RC_IC.lock)}Approvers only</span>` : pausedNow(s) ? `<span class="rl-rc-lock paused" title="${esc(pauseTip(pausedNow(s)))}">${icon('pause')}Paused · ${esc(ReleasesCore.pauseWhen(pausedNow(s).until))}</span>` : hold
      ? (armed === 'rc' ? `<button class="rl-hist-btn rl-rc-cancel" data-act="rcCancel">Cancel</button><button class="rl-hist-btn rl-rc-any armed-bad" data-act="rcRelease" style="--left:${left.toFixed(3)};--ms:${Math.round(left * ARM_MS)}ms">Release despite Hold</button>`
        : `<button class="rl-hist-btn rl-rc-any${c.loading ? ' locked' : ''}" data-act="rcRelease" title="Ship the tested commits to alpha and prod"${wait}>${c.loading ? rcIc(RC_IC.busy, ' turn') : ''}Release anyway</button>`)
      : `<button class="rl-hist-btn go${c.loading ? ' locked' : ''}" data-act="rcRelease" title="Ship the tested commits to alpha and prod"${wait}>${c.loading ? rcIc(RC_IC.busy, ' turn') : rcIc(RC_IC.rocket)}Release</button>`;
    // Fix blockers until every blocker has an agent; Merge & re-run once their PRs are green
    const blockers = c.blockers || [], untouched = blockers.filter(b => !(fixV && fixV.states[b.key]));
    const fixBtn = !can || c.level === 'ship' || !blockers.length ? ''
      : fixV && fixV.ready && !fixV.rerunAt ? `<button class="rl-hist-btn go" data-act="rcMerge" title="Merge the approved fix PRs and re-run what failed">${rcIc(RC_IC.pr)}Merge &amp; re-run</button>`
      : untouched.length ? `<button class="rl-hist-btn${hold ? '' : ''}" data-act="rcFix" title="One agent fixes every blocking module on a branch frozen at the tested commits">${rcIc(RC_IC.ai)}Fix blockers</button>`
      : fixV && fixV.rerunAt ? `<span class="rl-rc-lock">${rcIc(RC_IC.busy, ' turn')}Re-running</span>` : '';
    const report = rcLink(`rl-hist-btn${hold && !(fixV && fixV.ready) ? ' go' : ''}`, c.evidence.reportUrl, rcIc(RC_IC.report) + 'Report');
    // the fixer's PR matters while it is still to be merged
    const fixer = c.fixPr && !c.fixPr.merged ? rcLink('rl-hist-btn', c.fixPr.url, rcIc(RC_IC.pr) + 'Auto-fix PR', ` title="The nightly fixer's pull request: ${c.fixPr.open ? 'open' : 'closed'}"`) : '';
    const fold = (act, on, label) => `<button class="rl-rc-fold${on ? ' on' : ''}" data-act="${act}" aria-expanded="${on}">${rcIc(RC_IC.chev)}${label}</button>`;
    const plan = c.demo && c.plan ? `<div class="rl-rc-group"><div class="rl-rc-rule ship">${rcIc(RC_IC.pr)}<span>Would open</span></div>`
      + c.plan.filter(x => x.error || x.ahead).map(x => rcLink('rl-rc-item', x.url, `<span class="rl-rc-txt">${esc(x.label)} → ${esc(x.target)}</span>${x.error ? `<span class="rl-rc-tag bad">${esc(x.error)}</span>` : ''}`, ' title="Open the comparison this pull request would carry"')).join('')
      + (c.plan.some(x => x.ahead === 0) ? `<div class="rl-rc-item dim"><span class="rl-rc-txt">Nothing new: ${c.plan.filter(x => x.ahead === 0).map(x => esc(x.label)).join(', ')}</span></div>` : '') + '</div>' : '';
    // the one line of AI wording, with its place held while it is written; a failed note says why. A clean Ship needs no line.
    const aiBad = ai && ai.error;
    const why = !open.length && !flagsBad && !aiBad ? ''
      : c.loading || (!ai && !c.demo) ? `<div class="rl-rc-why wait" aria-hidden="true">${rcIc(RC_IC.ai)}<i></i></div>`
      : said ? `<div class="rl-rc-why" title="AI wording. The grade comes from the rules below.">${rcIc(RC_IC.ai)}<span>${esc(said)}</span></div>`
      : aiBad && !flagsBad ? `<div class="rl-rc-why note quiet" title="${esc(ai.error)}">${rcIc(RC_IC.ai)}<span>AI note failed</span>${retry('rcRetry')}</div>` : '';
    // a failed flag read changes what the grade can be trusted to say: it sits right under the verdict
    const flags = flagsBad ? `<div class="rl-rc-why note" title="${esc('Feature flags: ' + c.flags.error + (aiBad ? '\nAI note: ' + ai.error : ''))}">${rcIc(RC_IC.gap)}<span>Couldn't read feature flags${aiBad ? ' or write the AI note' : ''}</span>${retry('rcRetry')}</div>` : '';
    return `<div class="rl-rc ${cls}${c.loading ? ' busy' : ''}"${c.loading ? ' aria-busy="true"' : ''}>${head(word('', rcIc(RC_IC[c.level]), verdict) + (c.demo ? '<span class="rl-rc-pill demo" title="A demo candidate: the same night shown as a clean one. Nothing is written to GitHub.">Demo</span>' : ''))}${why}${flags}`
      + (open.length || plan ? `<div class="rl-rc-rules">${open.map(ruleHtml).join('')}${plan}</div>` : '')
      + (!open.length && passed.length ? `<div class="rl-rc-rules sub ship">${passed.map(ruleHtml).join('')}</div>` : '')
      + `<div class="rl-rc-folds">${open.length && passed.length ? fold('rcMore', rcOpen, 'Passed') + (rcOpen ? `<div class="rl-rc-rules sub">${passed.map(ruleHtml).join('')}</div>` : '') : ''}`
      + `${shas.length ? fold('rcShas', rcShas, 'Commits') + (rcShas ? `<div class="rl-rc-shas">${repos}</div>` : '') : ''}</div>`
      + `<div class="rl-rc-acts">${hold ? report + fixBtn + fixer + '<span class="rl-rc-gap"></span>' + release : release + report + fixBtn + fixer}</div></div>`;
  }

  // Team-wide release pause (pause.json via releases-main setPause): a bar on top of the Release tab
  let pauseForm = null; // { until: 'YYYY-MM-DDTHH:mm' local, note } while the form is open
  let pauseBusy = null, pauseAskedAt = 0; // { kind: set | lift, at } until main answers (relPause changes, or pauseErr)
  // main's answer to Pause / Resume: the new pause (or none) closes the busy state; an error keeps the form and shows inline
  function pauseSettle() {
    if (!pauseBusy || !state) return;
    const err = state.pauseErr && state.pauseErr.at >= pauseBusy.at;
    const mine = pausedNow(state) && (!state.holdsMe || String(pausedNow(state).by).toLowerCase() === String(state.holdsMe).toLowerCase()); // who I am unknown: fall back to the time check
    const done = pauseBusy.kind === 'set' ? !!mine && Date.parse(pausedNow(state).at) >= pauseBusy.at - 60e3 : !pausedNow(state);
    if (!err && !done) return;
    pauseAskedAt = pauseBusy.at;
    if (err && pauseBusy.kind === 'set' && pausedNow(state)) { pauseDraft = pauseForm; pauseForm = null; pauseBusy = null; pauseAskedAt = 0; pauseShown = false; pauseLost = pausedNow(state).at; if (tab === 'release') { pauseMenu = false; setTimeout(() => flashStrip(), 0); } say(pauseTip(pausedNow(state))); return; } // someone paused first: show theirs
    if (!err) { if (pauseBusy.kind === 'set') pauseForm = null; pauseMenu = false; pauseFocusPill = true; say(pauseBusy.kind === 'set' ? 'Releases paused' : 'Releases resumed'); }
    else say((pauseBusy.kind === 'set' ? 'Pause failed: ' : 'Resume failed: ') + state.pauseErr.text);
    pauseBusy = null;
  }
  const pauseErrHtml = (s) => (!pauseBusy && s.pauseErr && s.pauseErr.at >= pauseAskedAt && pauseAskedAt ? `<div class="rl-pp-err" role="alert">${icon('warn')}<span>${esc(s.pauseErr.text)}</span></div>` : '');
  let stripFlash = null;
  function flashStrip() { const el = modal.querySelector('.rl-pause-strip'); if (!el) return; el.classList.add('flash'); clearTimeout(stripFlash); stripFlash = setTimeout(() => { const x = modal.querySelector('.rl-pause-strip'); if (x) x.classList.remove('flash'); }, 1500); }
  let pauseMenu = false, pauseShown = false, pauseFocusPill = false, pauseLost = false, pauseDraft = null;
  const pausedNow = (s) => (window.ReleasesCore && ReleasesCore.pauseActive(s.relPause) ? s.relPause : null);
  const pauseWho = (s, p) => (s && s.holdsMe && String(s.holdsMe).toLowerCase() === String(p.by).toLowerCase() ? 'You' : '@' + p.by);
  const pauseTip = (p) => `Releases paused by @${p.by} until ${ReleasesCore.pauseWhen(p.until)}${p.note ? ': ' + p.note : ''}`;
  const pauseLockBtn = (s, cls, label) => `<button class="${cls} locked" aria-disabled="true" aria-describedby="rl-pause-strip" title="${esc(pauseTip(pausedNow(s)))}">${icon('pause')}${label}</button>`;
  // the Release tab says why at the top (who, why); the header pill holds the end time and Resume
  function pauseStripHtml(s) {
    const p = pausedNow(s), can = s.approvers && s.approvers.isApprover;
    if (!p) return '';
    return `<div class="rl-pause-strip" id="rl-pause-strip" tabindex="-1" role="status" title="${esc(pauseTip(p))}">${icon('pause')}<b>Until ${esc(ReleasesCore.pauseWhen(p.until))}</b>`
      + `<span class="rl-ps-note">${esc(p.note || '')}${armed === 'resume' ? '' : `<span class="rl-ps-by">${p.note ? ' · ' : ''}${esc(pauseWho(s, p))}</span>`}</span>${can ? resumeActsHtml() : resumersHtml(s, p)}${pauseErrHtml(s)}</div>`;
  }
  const resumersHtml = (s, p) => { const others = ((s.approvers && s.approvers.members) || []).filter(m => m && m.login && m.login.toLowerCase() !== String(p.by).toLowerCase()).slice(0, 3); return `<span class="rl-rc-lock rl-ps-who" title="Release approvers can resume">${icon('lock')}${others.length ? 'Resume: ' + esc(others.map(m => '@' + m.login).join(' ')) : 'Approvers only'}</span>`; };
  const resumeActsHtml = () => (armed === 'resume' ? '<button class="rl-hist-btn" data-act="pauseResumeCancel">Cancel</button>' : '')
    + `<button class="rl-hist-btn${armed === 'resume' || pauseBusy ? ' go' : ''}" data-act="pauseLift"${pauseBusy ? ' aria-disabled="true" aria-busy="true"' : ''}>${pauseBusy ? '<span class="rl-spin-dot"></span>Resume' : icon('play') + 'Resume'}</button>`;
  // presets: the default end (pauseDefaultUntil: 18:00 the next day), Friday 18:00 and Monday 09:00 when later
  function pausePresets(now = new Date()) {
    const tom = new Date(ReleasesCore.pauseDefaultUntil(now.getTime()));
    const next = (dow, h) => { for (let i = 1; i <= 8; i++) { const d = new Date(now); d.setDate(d.getDate() + i); d.setHours(h, 0, 0, 0); if (d.getDay() === dow) return d; } };
    const out = [{ k: 'tom', label: tom.toDateString() === now.toDateString() ? 'Today' : 'Tomorrow', d: tom }];
    for (const [k, label, d] of [['fri', 'Friday', next(5, 18)], ['mon', 'Monday', next(1, 9)]]) if (d > tom && !out.some(x => x.d.toDateString() === d.toDateString())) out.push({ k, label, d });
    return out;
  }
  const localInput = (d) => new Date(d - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
  function pauseUntil() {
    if (!pauseForm) return null;
    if (pauseForm.pick === 'custom') { const d = pauseForm.custom ? new Date(pauseForm.custom) : null; return d && d > new Date() ? d : null; }
    const p = pausePresets().find(x => x.k === pauseForm.pick);
    return p ? p.d : null;
  }
  // header pill: approvers pause from it; while paused everyone sees the lock and its end there, on every tab
  function pausePillHtml(s) {
    const p = pausedNow(s), can = s.approvers && s.approvers.isApprover;
    if (!p && !can) return '';
    if (p && tab === 'release') return `<span class="rl-pause-btn paused quiet" role="status">${icon('pause')}<span>Paused</span></span>`; // the strip below holds it here
    return `<button class="rl-pause-btn${p ? ' paused' : ''}${pauseMenu ? ' on' : ''}" data-act="pauseMenu" aria-expanded="${pauseMenu}" aria-haspopup="dialog" title="${p ? esc(`Releases paused by @${p.by}${p.note ? ': ' + p.note : ''}`) : 'Pause releases'}">${icon('pause')}<span>${p ? 'Paused' : 'Pause'}</span></button>`;
  }
  function pausePopHtml(s) {
    const p = pausedNow(s), can = s.approvers && s.approvers.isApprover;
    let h = `<div class="rl-rel-pop rl-pausepop${pauseShown ? ' still' : ''}" role="dialog" aria-label="${p ? 'Releases paused' : 'Pause releases'}">`;
    pauseShown = true;
    if (p) {
      h += `<div class="rl-pp-lock">${icon('pause')}<b>Until ${esc(ReleasesCore.pauseWhen(p.until))}</b><span class="rl-pp-in">${esc(pauseWho(s, p))}</span></div>`
        + (p.note ? `<div class="rl-pp-note">${esc(p.note)}</div>` : '');
      h += can ? pauseErrHtml(s) + '<div class="rl-pp-acts">' + resumeActsHtml() + '</div>'
        : `<div class="rl-pp-acts start">${resumersHtml(s, p)}</div>`;
      return h + '</div>';
    }
    const f = pauseForm, busy = !!pauseBusy;
    h += '<div class="rl-pp-presets" role="radiogroup" aria-label="Until">'
      + pausePresets().map(x => `<button class="rl-pp-opt${f.pick === x.k ? ' on' : ''}" role="radio" aria-checked="${f.pick === x.k}" data-act="pausePick" data-k="${x.k}"${busy ? ' disabled' : ''}><i></i><span>${x.label}</span><span class="rl-pp-when">${esc(ReleasesCore.pauseWhen(x.d.toISOString()))}</span></button>`).join('')
      + `<button class="rl-pp-opt${f.pick === 'custom' ? ' on' : ''}" role="radio" aria-checked="${f.pick === 'custom'}" data-act="pausePick" data-k="custom"${busy ? ' disabled' : ''}><i></i><span>Custom</span></button>`
      + (f.pick === 'custom' ? `<input type="datetime-local" class="rl-pp-custom" data-pause="custom" value="${esc(f.custom)}" min="${localInput(new Date())}" aria-label="Paused until"${busy ? ' disabled' : ''}>` : '')
      + '</div>'
      + `<input class="rl-pp-why" data-pause="note" value="${esc(f.note)}" placeholder="Reason (optional)" maxlength="140" aria-label="Reason"${busy ? ' readonly' : ''}>`
      + pauseErrHtml(s)
      + `<div class="rl-pp-acts"><button class="rl-hist-btn" data-act="pauseMenu">Cancel</button><button class="rl-hist-btn go" data-act="pauseSet"${busy || !pauseUntil() ? ' aria-disabled="true"' : ''}${busy ? ' aria-busy="true"' : ''}>${busy ? '<span class="rl-spin-dot"></span>Pausing' : icon('pause') + 'Pause'}</button></div>`;
    return h + '</div>';
  }

  function releaseTabHtml(s) {
    const run = s.releaseRun, items = (s.history && s.history.items) || [];
    const recorded = (r) => items.some(m => m.repos.some(x => x.repo === r.repo && x.pr && r.pr && x.pr.number === r.pr.number));
    const showRun = run && (run.running || run.rows.some(r => !r.closed && ((r.pr && !r.merged && !recorded(r)) || r.status === 'blocked' || r.status === 'error')));
    const active = activeRelease(s);
    if (run && run.running) { relOpen = false; relHot = false; } // a run just started: its results take the picker's place
    // one suggestion at a time: while the candidate card offers a release, the picker waits behind "Start another release"
    const cardOffers = !!(s.rc && s.rc.level && !s.rc.released && !s.rc.off && !s.rc.error);
    if (!active && !showRun && !relOpen && !cardOffers) openPicker();
    let h = '<div class="rl-reltab">' + pauseStripHtml(s) + (active || showRun ? '' : rcCardHtml(s)) + (showRun ? releaseResultsHtml(s) : '') + historyHtml(s, 'now');
    if (relOpen) h += releasePickerHtml(s);
    else if (active || showRun || cardOffers) h += '<button class="rl-hist-btn rl-reltab-new" data-act="releaseMenu" title="Pick envs and repos for another release (or to add to the pending one)">' + icon('rocket') + 'Start another release</button>';
    return h + '</div>';
  }

  let kbNav = false; // last input was the keyboard: a redraw puts focus back (with its ring) only then
  document.addEventListener('keydown', (e) => { if (e.key === 'Tab' || e.key === 'Enter' || e.key === ' ') kbNav = true; }, true);
  document.addEventListener('pointerdown', () => { kbNav = false; }, true);
  function render() {
    const typing = document.activeElement && document.activeElement.dataset && (document.activeElement.dataset.src != null || document.activeElement.dataset.pause != null);
    if (ptrDown || typing) { drawLater = true; return; } // a redraw would drop the click / the box being typed in
    // a redraw replaces every element: the one that had focus gets it back (same action, or same link)
    const f = document.activeElement, had = f && modal.contains(f) && f.dataset ? (f.dataset.act ? `[data-act="${f.dataset.act}"]` : f.dataset.url ? `[data-url="${CSS.escape(f.dataset.url)}"]` : null) : null;
    renderNow(); if (open) applyBusy(modal);
    const pop = open && modal.querySelector('.rl-pausepop'), pill = pop && modal.querySelector('.rl-pause-btn');
    if (pop && pill) { const host = pop.offsetParent || modal, hr = host.getBoundingClientRect(), pr = pill.getBoundingClientRect(); pop.style.right = Math.max(8, hr.right - pr.right) + 'px'; pop.style.top = (pr.bottom - hr.top + 6) + 'px'; } // under its pill
    if (pauseFocusPill) { pauseFocusPill = false; const b = modal.querySelector('[data-act="pauseMenu"]'); if (b) b.focus({ preventScroll: true }); }
    if (had && !modal.contains(document.activeElement)) { const el = modal.querySelector(had) || (/rcCancel/.test(had) ? modal.querySelector('[data-act="rcRelease"]') : /rcRetry/.test(had) ? modal.querySelector('[data-act="rcRefresh"], [data-act^="rcRetry"]') : null); if (el && kbNav) el.focus({ preventScroll: true }); }
  }
  function renderNow() {
    tlTip.classList.remove('show');
    if (!open) return;
    const s = state || { source: '', loading: true };
    const upd = s.updatedAt ? `updated ${new Date(s.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
    let h = '<div class="rl-head"><h2>Releases</h2>'
      + `<button class="rl-src-btn" data-act="editSource" title="Release config: ${esc(s.source)} (click to change)">⚙</button>`
      + (s.rateLimitedUntil && s.rateLimitedUntil > Date.now() ? `<span class="rl-upd bad" title="GitHub's API limit (shared by every tool on your account) was hit: background updates pause until then. What you click still goes through.">GitHub limit: paused until ${new Date(s.rateLimitedUntil).toTimeString().slice(0, 5)}</span>` : '')
      + `<span class="rl-upd">${s.loading ? 'loading…' : esc(upd)}</span>`
      + (s.config ? pausePillHtml(s) : '')
      + (s.config ? `<button class="rl-appr-btn${apprOpen ? ' on' : ''}" data-act="apprMenu" title="Release approvers: releasing and merging prod needs two of them"><svg class="ic" viewBox="0 0 24 24"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`
        + `<span>${s.approvers && s.approvers.members ? s.approvers.members.length : ''}</span></button>` : '')
      + `<button data-act="refresh" class="${s.loading ? 'spin' : ''}" title="Refresh"><svg class="ic" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg></button>`
      + '<button data-act="close" title="Close (Esc)"><svg class="ic" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div>'
      + (s.grid && s.config ? '<div class="rl-nav">'
        + [['release', 'Release', 'The release in flight: sign, release, watch it deploy. Or start one'], ['envs', 'Environments', 'What\'s on each env'], ['history', 'History', 'Every past release']]
          .filter(([k]) => k !== 'release' || (window.ReleasesCore && ReleasesCore.releaseTargets(s.config).length))
          .map(([k, t, tip]) => `<button data-act="tab" data-tab="${k}" class="${tab === k ? 'on' : ''}" title="${tip}">${t}${k === 'release' && activeRelease(s) ? '<i class="rl-live-dot"></i>' : ''}</button>`).join('')
        + (tab === 'envs' ? `<div class="rl-seg"><button data-act="envView" data-v="board" class="${envView === 'board' ? 'on' : ''}">Board</button><button data-act="envView" data-v="timeline" class="${envView === 'timeline' ? 'on' : ''}">Timeline</button></div>` : '')
        + '</div>' : '')
      + '<div class="rl-body">';
    if (apprOpen && s.config) h += approversHtml(s);
    if (pauseMenu && s.config) h += pausePopHtml(s);
    const g = s.grid;
    if (s.editing || !g || s.error || s.problems) {
      h += (!g && s.loading && !s.error && !s.problems && !s.editing) ? skeletonHtml() : setupHtml(s);
    } else if (!window.ReleasesCore) {
      h += skeletonHtml();
    } else {
      // Header and footer stay put; only the board scrolls. The clicked cell's detail is a
      // drawer over the board's bottom edge, so opening it never resizes the modal.
      h += (tab === 'release' && s.config ? releaseTabHtml(s) + '</div><div class="rl-foot">'
        + `<div class="rl-legend"><span>${s.history && s.history.repo ? link('https://github.com/' + s.history.repo, esc(s.history.repo)) : 'release-manifests'}</span></div>`
        : tab === 'history' && s.config ? historyHtml(s) + '</div><div class="rl-foot">'
        + `<div class="rl-legend"><span>${s.history && s.history.repo ? link('https://github.com/' + s.history.repo, esc(s.history.repo)) : 'release-manifests'}</span></div>`
        : envView === 'timeline' && s.config ? timelineHtml(s) + '</div><div class="rl-foot">' + TL_LEGEND : gridHtml(g) + '</div>' + detailHtml(g) + '<div class="rl-foot">' + legendHtml(g))
        + (s.localOnly ? `<div class="rl-local" title="It isn't on GitHub yet, so teammates can't see this board. Commit and push it to share.">Local config, not pushed yet · <code>${esc(s.localOnly)}</code></div>` : '');
    }
    const prev = modal.querySelector('.rl-body'), top = prev ? prev.scrollTop : 0, left = prev ? prev.scrollLeft : 0;
    const prevRepos = modal.querySelector('.rl-rel-repos'), reposTop = prevRepos ? prevRepos.scrollTop : 0; // the picker's own repo list scrolls too
    const height = modal.offsetHeight;
    modal.innerHTML = h + '</div>';
    const body = modal.querySelector('.rl-body');
    if (body) { body.scrollTop = top; body.scrollLeft = left; }
    const repos = modal.querySelector('.rl-rel-repos'); if (repos) repos.scrollTop = reposTop;
    if (body && toToday && modal.querySelector('.rl-tlx')) { body.scrollLeft = body.scrollWidth; toToday = false; }
    // keep the clicked cell visible above the drawer
    const drawer = modal.querySelector('.rl-detail'), selCell = modal.querySelector('.rl-cell.sel');
    // freeze the modal at its pre-drawer height; the drawer's room comes out of the board's scroll
    if (!drawer) modal.style.height = '';
    else if (!modal.style.height && height) modal.style.height = height + 'px';
    if (body && drawer) {
      body.style.paddingBottom = drawer.offsetHeight + 'px';
      if (selCell) {
        const over = selCell.getBoundingClientRect().bottom - drawer.getBoundingClientRect().top + 8;
        if (over > 0) body.scrollTop += over;
      }
    }
    const addInp = modal.querySelector('#rl-appr-add');
    if (addInp) addInp.onkeydown = (e) => { if (e.key === 'Enter') actions.apprAdd(); };
    const inp = modal.querySelector('#rl-src-input');
    if (inp) inp.onkeydown = (e) => { if (e.key === 'Enter') actions.saveSource(); };
  }

  // Footer badge: plain "Releases" while every deploy is fine, red "Releases · N failing" when one isn't.
  function renderBadge() {
    const failed = window.ReleasesCore && state ? ReleasesCore.failedDeploys(state.grid) : [];
    badge.classList.toggle('alert', failed.length > 0);
    const running = ((state && state.grid && state.grid.rows) || []).reduce((n, r) => n + (r.cells || []).filter(c => c && c.run && c.run.state === 'running').length, 0);
    const toSign = (state && state.toSign) || [];
    badge.classList.toggle('sign', toSign.length > 0 && !failed.length);
    const act = activeRelease(state);
    const nx = act ? releaseNext(state, act) : null;
    badge.classList.toggle('live', !!act && !toSign.length && !failed.length);
    const pz = state && window.ReleasesCore && pausedNow(state);
    badge.classList.toggle('paused', !!pz && !failed.length && !toSign.length);
    badge.textContent = (pz && !toSign.length && !act && !failed.length) ? 'Releases · paused' : toSign.length ? `Releases · ${toSign.length} to sign` : act ? `${act.id.slice(5)} · ${nx.phase}` : 'Releases' + (failed.length ? ` · ${failed.length} failing` : '') + (running ? ` · ${running} deploying` : '');
    badge.title = act && !toSign.length ? `Release ${act.id}: ${nx.phase}${nx.next ? ' · next: ' + nx.next : ''}` : toSign.length ? `Prod release waiting for your signature: ${toSign.map(t => t.label + ' #' + t.number).join(', ')}`
      : failed.length ? `Deploy failing: ${failed.join(', ')}` : "Releases — what's merged in each environment of each repo";
  }

  // ── The big "sign this release" prompt: the moment a release waits on me, a centred window over
  // everything (the footer badge alone is easy to miss). "Later" hides it until the next new
  // thing to sign (another release, or a new commit on one). Remembered per machine.
  const signOverlay = document.createElement('div');
  signOverlay.id = 'rl-sign-overlay';
  document.body.appendChild(signOverlay);
  let promptDismissed = null;
  try { promptDismissed = localStorage.getItem('rl-sign-dismissed'); } catch {}
  signOverlay.addEventListener('click', (e) => {
    const a = e.target.closest('[data-sign]');
    const u = e.target.closest('[data-url]');
    if (u) { e.stopPropagation(); return api.send({ type: 'openUrl', url: u.dataset.url }); }
    if (!a && e.target !== signOverlay) return;
    const act = a ? a.dataset.sign : 'later';
    if (shownReady) { // the "signed, ready" prompt: Release all now, open it, or later
      readyDismissed = shownReady; try { localStorage.setItem('rl-ready-dismissed', readyDismissed); } catch {}
      if (act === 'release') { startingAll(); api.send({ type: 'releasesMergeRelease', id: shownReady.split('|')[0] }); tab = 'release'; show(true); }
      if (act === 'review') { tab = 'release'; show(true); }
      shownReady = null; signOverlay.classList.remove('open');
      return;
    }
    if (act === 'now') {
      // stays up showing "Signing…" until it's done; dismissed only if it worked (a failure brings it back)
      api.send({ type: 'releasesSign' });
      const btn = a.closest('button'); if (btn) { btn.innerHTML = '<span class="rl-spin-dot"></span>Signing…'; btn.disabled = true; }
      signWaiting = state && state.signPromptKey;
      return;
    }
    if (act === 'review') { tab = 'release'; show(true); }
    promptDismissed = state && state.signPromptKey; // any choice closes it until something new arrives
    try { localStorage.setItem('rl-sign-dismissed', promptDismissed || ''); } catch {}
    signOverlay.classList.remove('open');
  });
  let signWaiting = null; // the prompt's key while its "Sign" runs
  // one look for every prompt in that window: icon, title, a line, the repos, the buttons ([key, label, go?])
  const promptBox = ({ label, icon, title, sub, body, acts }) => `<div class="rl-sign-box" role="dialog" aria-label="${esc(label)}"><div class="rl-sign-icon">${icon}</div>`
    + `<h2>${title}</h2><div class="rl-sign-sub">${sub}</div>${body}`
    + `<div class="rl-sign-acts">${acts.map(([k, t, go]) => `<button${go ? ' class="go"' : ''} data-sign="${k}">${t}</button>`).join('')}</div></div>`;
  // The other half: my release just got its 2nd signature → the same window tells me it's ready, once per
  // release and set of signers ("Later" keeps it away until someone else signs); a release already under way
  // (a wave merged) is past this point, its card says what's next
  let readyDismissed = null, shownReady = null;
  try { readyDismissed = localStorage.getItem('rl-ready-dismissed'); } catch {}
  function readyPrompt() {
    const st = state, me = String(((st && st.approvers) || {}).me || '').toLowerCase();
    if (!me || st.teamRun || (st.releaseAll && st.releaseAll.running && st.releaseAll.status === 'checking')) return null;
    const m = ((st.history && st.history.items) || []).find(x => x.status === 'pending' && (x.env || 'prod') === 'prod'
      && x.openedBy && String(x.openedBy.login).toLowerCase() === me && !ReleasesCore.runHas(st.releaseAll, x.id) && !x.repos.some(r => r.mergeSha) && releaseNext(st, x).act === 'release');
    if (!m) return null;
    const signers = signersOf(m);
    const key = `${m.id}|${signers.slice().sort().join(',')}`;
    return key === readyDismissed ? null : { m, key, signers };
  }
  // the environments a release ships to, as env chips: prod, and alpha when its alpha step is pending too
  function signEnvs(repos) {
    const envs = [...new Set((repos || []).map(x => x.env).filter(Boolean))];
    if (((state.history && state.history.items) || []).some(m => m.status === 'pending' && m.env === 'alpha') && !envs.includes('alpha')) envs.push('alpha');
    return envs.map(e => ` <span class="rl-env" style="--hue:${ENV_HUE[e] || 'var(--dim)'}">${esc(e)}</span>`).join('');
  }
  function renderSignPrompt() {
    if (!((state && state.toSign) || []).length && !signWaiting) {
      const r = readyPrompt();
      if (r) {
        shownReady = r.key;
        const open = r.m.repos.filter(x => !x.mergeSha && !x.closed);
        return setOverlay(signOverlay, promptBox({ label: 'Release signed', icon: icon('check'), title: `Release ${esc(r.m.id)} is signed`,
          sub: `${r.signers.map(x => '@' + esc(x)).join(' · ')} · ${r.signers.length}/2`,
          body: '<div class="rl-sign-list">' + open.map(x => `<div class="rl-sign-row done"><b>${esc(x.label)}</b>${x.pr ? `<a data-url="${esc(x.pr.url)}">#${esc(x.pr.number)}</a>` : '<span></span>'}<span>✓ ready</span></div>`).join('') + '</div>',
          acts: [['later', 'Later'], ['review', 'Open'], ['release', icon('rocket') + 'Release all', true]] }));
      }
      if (shownReady && !r) { shownReady = null; signOverlay.classList.remove('open'); return; }
    }
    if (signWaiting) {
      if (state && state.signing) return; // still signing: leave the prompt as it is
      const left = (state && state.toSign) || [];
      if (!left.length) { promptDismissed = signWaiting; try { localStorage.setItem('rl-sign-dismissed', promptDismissed || ''); } catch {} signOverlay.classList.remove('open'); }
      signWaiting = null;
      signOverlay._html = null; // the click rewrote the Sign button in place: force a redraw, or an unchanged prompt keeps "Signing…" forever
    }
    const t = (state && state.toSign) || [];
    const key = state && state.signPromptKey;
    if (!t.length || !key || key === promptDismissed) {
      // once up, it stays until you answer it (Sign / Later / Review): a refresh that briefly sees
      // nothing to sign must not make it blink away and back
      if (signOverlay.classList.contains('open') && key !== promptDismissed) return;
      signOverlay.classList.remove('open'); return;
    }
    const by = [...new Set(t.map(x => x.author).filter(Boolean))];
    shownReady = null;
    setOverlay(signOverlay, promptBox({ label: 'Sign the release', icon: icon('sign'), title: 'Prod release waiting for your signature', sub: `${by.length ? by.map(x => '@' + esc(x)).join(', ') + ' · ' : ''}${esc(t[0].count)}/${esc(t[0].need)} signed`,
      // the release, whole: every repo in it; ✓ where my signature already covers it
      body: ((state.toSignReleases && state.toSignReleases.length) ? state.toSignReleases.map(r => (state.toSignReleases.length > 1 || /^\d/.test(r.id) ? `<div class="rl-sign-rel">Release ${esc(r.id)}${signEnvs(r.repos)}</div>` : '')
        + '<div class="rl-sign-list">' + r.repos.map(x => `<div class="rl-sign-row${x.mine ? ' done' : ''}"><b>${esc(x.label)}${x.target ? `<span class="rl-sign-dest" title="Merges into ${esc(x.target)}">→ ${esc(x.target)}</span>` : ''}</b><a data-url="${esc(x.url)}">#${esc(x.number)}</a>`
          + `<span>${x.mine ? '✓ signed' : x.older ? 'new commits since you signed' : 'needs your signature'}</span></div>`).join('') + '</div>').join('')
        : '<div class="rl-sign-list">' + t.map(x => `<div class="rl-sign-row"><b>${esc(x.label)}</b><a data-url="${esc(x.url)}">#${esc(x.number)}</a></div>`).join('') + '</div>'),
      acts: [['later', 'Later'], ['review', 'Review first'], ['now', icon('sign') + 'Sign the release', true]] }));
  }

  // After Release all: a popup with what still goes out by hand — each row opens where to do it.
  // Shown once per finished Release all (its doneAt), remembered per machine.
  const manualOverlay = document.createElement('div');
  manualOverlay.id = 'rl-manual-overlay';
  manualOverlay.className = 'rl-overlay';
  document.body.appendChild(manualOverlay);
  let manualSeen = null;
  try { manualSeen = localStorage.getItem('rl-manual-seen'); } catch {}
  manualOverlay.addEventListener('click', (e) => {
    const u = e.target.closest('[data-url]');
    if (u) return api.send({ type: 'openUrl', url: u.dataset.url });
    const go = e.target.closest('[data-manual-go]');
    if (go) { go.textContent = 'Continuing…'; go.disabled = true; return api.send({ type: 'releasesManualDone' }); }
    if (e.target.closest('[data-confirm]') && !(state.releaseAll && state.releaseAll.running)) { showToastSafe('Recording the hand deploys…'); api.send({ type: 'releasesManualConfirm' }); }
    const stp = e.target.closest('[data-manual-stop]');
    if (stp) { stp.innerHTML = '<span class="rl-spin-dot"></span>Stopping…'; stp.disabled = true; return api.send({ type: 'releasesReleaseAllStop' }); }
    if (state.releaseAll && state.releaseAll.running) return; // a paused wave stays up until it's deployed or stopped
    if (!e.target.closest('[data-close]') && e.target !== manualOverlay) return;
    manualSeen = String(state.releaseAll.doneAt);
    try { localStorage.setItem('rl-manual-seen', manualSeen); } catch {}
    manualOverlay.classList.remove('open');
  });
  function renderManualLeft() {
    const p = state && state.releaseAll;
    // Release all paused on a hand-deployed wave: the later waves wait for these
    if (p && p.running && p.manualWave && p.manualWave.length) {
      const auto = p.manualWave.some(x => x.auto);
      setOverlay(manualOverlay, '<div class="rl-sign-box" role="dialog" aria-label="Deploy by hand">'
        + `<div class="rl-sign-icon">${icon('hand')}</div><h2>Wave ${esc(p.wave)}/${esc(p.waves)}: deploy these by hand first</h2>`
        + '<div class="rl-sign-sub">The next waves depend on them. Click one to open where it is deployed.'
        + (auto ? ' Release all goes on by itself once they are live.' : '') + '</div>'
        + '<div class="rl-sign-list">' + p.manualWave.map(x => `<button class="rl-sign-row rl-manual-row" data-url="${esc(x.url)}" title="${esc(x.url)}">`
          + `<b>${esc(x.label)}</b><span class="rl-env" style="--hue:${ENV_HUE[x.env.toLowerCase()] || 'var(--dim)'}">${esc(x.env)}</span>`
          + `<span>${esc(x.why)}${x.auto ? ' · watching live' : ''} ↗</span></button>`).join('') + '</div>'
        + '<div class="rl-sign-acts"><button data-manual-stop>Stop release</button><button class="go" data-manual-go>Deployed, continue</button></div></div>');
      return;
    }
    const left = p && (p.status === 'done' || p.status === 'partial') && p.manualLeft;
    if (!left || !left.length || String(p.doneAt) === manualSeen) { manualOverlay.classList.remove('open'); return; }
    setOverlay(manualOverlay, '<div class="rl-sign-box" role="dialog" aria-label="Deploy by hand">'
      + '<div class="rl-sign-icon">' + icon('hand') + '</div><h2>Released: now deploy these by hand</h2>'
      + '<div class="rl-sign-sub">Merging doesn\'t ship them: no CI deploy. Click one to open where it\'s deployed.</div>'
      + '<div class="rl-sign-list">' + left.map(x => `<button class="rl-sign-row rl-manual-row" data-url="${esc(x.url)}" title="${esc(x.url)}">`
        + `<b>${esc(x.label)}</b><span class="rl-env" style="--hue:${ENV_HUE[x.env.toLowerCase()] || 'var(--dim)'}">${esc(x.env)}</span>`
        + `<span>${esc(x.why)} ↗</span></button>`).join('') + '</div>'
      + '<div class="rl-sign-acts"><button data-close>Later</button><button class="go" data-close data-confirm title="Records each branch as deployed: the next release only asks when there is something new">Deployed ✓</button></div></div>');
  }

  // Show a popup with this HTML; rebuild it only when the HTML changed (rebuilding on every state update
  // made it flicker, and a click landing mid-rebuild hit a button that no longer existed)
  function setOverlay(el, html) {
    if (el._html !== html) { el.innerHTML = html; el._html = html; }
    el.classList.add('open');
  }

  // a release PR or back-merge: one of the repo's env branches into another (the PRs panel's Fix skips their advisory checks)
  const isReleasePr = (repo, head, base) => {
    const r = state && state.config && (state.config.repos || []).find(x => x.repo.toLowerCase() === String(repo).toLowerCase());
    const envs = r && r.branches ? Object.values(r.branches) : [];
    // overlord/promote-<source>-to-<target>: the snapshot a release PR ships from (release-run.js snapshotRef)
    const snap = String(head).match(/^overlord\/promote-(.+)-to-(.+)$/);
    return (envs.includes(head) || !!(snap && envs.includes(snap[1]) && snap[2] === base)) && envs.includes(base);
  };
  // Dev holds still in force (releases-core.js holdActive), and the branches one can be put on: each repo's first env branch
  const holds = () => (window.ReleasesCore && state && state.config ? ReleasesCore.activeHolds(state.holds, state.config, state.results && state.results.deploys) : [])
    .map(h => ({ ...h, mine: !!state.holdsMe && h.by === state.holdsMe }));
  const holdBranches = () => ((state && state.config && state.config.repos) || []).map(r => ({ repo: r.repo, branch: Object.values(r.branches || {})[0] })).filter(x => x.branch);
  window.releasesUi = { releaseRepos, enforcePrWatch, isReleasePr, holds, holdBranches, onMsg(msg) { state = { ...msg.state, editing: state && state.editing && !msg.state.error ? state.editing : false }; enforcePrWatch(); renderBadge(); renderSignPrompt(); renderManualLeft(); if (brFor && document.activeElement === brFor) brShow(brFor); if (msg.tab) tab = 'release'; /* main only ever points at the release in flight */ pauseSettle(); if (msg.open && !open) show(true); render(); } };
  api.send({ type: 'releasesState' }); // a reloaded page has no state until main's next push (the PR panel's ⏸ needs the config)
})();
