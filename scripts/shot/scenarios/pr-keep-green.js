// PRs panel: Fix & merge vs Keep green (header Merge switch off).
//   npx electron scripts/shot/run.js scripts/shot/scenarios/pr-keep-green.js <outDir>
module.exports = async ({ inject, js, shot, wait }) => {
  const now = Date.now(), M = 60000;
  const pr = (n, title, x) => ({ url: `https://github.com/LLSLtd/frontlineio-frontend/pull/${n}`, key: `LLSLtd/frontlineio-frontend#${n}`, repo: 'LLSLtd/frontlineio-frontend', number: n, title,
    mine: true, headRef: 'yanay-features', baseRef: 'dev', commits: 4, updatedAt: new Date(now - 54 * M).toISOString(), createdAt: new Date(now - 3 * 3600000).toISOString(),
    mergeable: 'MERGEABLE', mergeState: 'BLOCKED', checks: 'pending', reviewDecision: 'REVIEW_REQUIRED', autoMerge: true, ...x });
  const prs = [
    pr(2071, 'fix(anim-editor): groups from assemblies stand on their parts', { autoPhase: 'waiting' }),
    pr(2072, 'feat: feedback console log', { checks: 'fail', failed: 2, autoPhase: 'fixing' }),
    pr(2073, 'fix: flow runner keeps focus', { checks: 'pass', autoPhase: 'green' }),
    pr(2074, 'chore: bump deps', { checks: 'pending', autoMerge: false }),
    pr(2589, 'chore(merge): align dev with alpha', { headRef: 'alpha', checks: 'pass', mergeState: 'BEHIND', behindBy: 8, autoPhase: 'behind' }),
    pr(2075,'fix: approved and kept green', { checks: 'pass', mergeState: 'CLEAN', reviewDecision: 'APPROVED', approvedBy: ['maya-r'], autoPhase: 'green' }),
  ];
  const show = async (name, noMerge) => {
    await inject({ type: 'settings', settings: { prAutoNoMerge: noMerge, prAutoMergeAlways: false } });
    await inject({ type: 'prList', prs: noMerge ? prs : prs.map(p => p.autoPhase === 'green' ? { ...p, autoPhase: 'review' } : p) });
    await js(`(() => { const d = document.getElementById('pr-dropdown'); if (d.style.display === 'block') d.innerHTML = prDropdownHtml(); else togglePrDropdown(); })(); true`);
    await wait(400);
    await shot(name);
  };
  await show('pr-merge-on', false);
  await show('pr-keep-green', true);
};
