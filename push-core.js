// The top bar's push button for a source checkout: what's waiting to ship, and how a click ships it.
// 'push'  — committed work only: merge origin/master if it moved on, bump the version if no commit did, push. No Claude.
// 'agent' — uncommitted files need commit messages and a keep/leave call: headless Claude does it.
const verGt = (a, b) => {
  const p = (v) => String(v || '').split('.').map(n => parseInt(n, 10) || 0);
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

function pushPlan({ dirty = 0, ahead = 0 } = {}) {
  return dirty ? 'agent' : ahead ? 'push' : 'none';
}
// The patch bump a push needs when no commit raised the version above origin/master's ('' when one did).
function bumpTo(headVer, originVer) {
  if (verGt(headVer, originVer)) return '';
  const [a, b, c] = String(originVer || '0.0.0').split('.').map(n => parseInt(n, 10) || 0);
  return `${a}.${b}.${c + 1}`;
}

const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
function pushSummary({ dirty = 0, ahead = 0 } = {}) {
  return [dirty && plural(dirty, 'file'), ahead && plural(ahead, 'commit')].filter(Boolean).join(' · ');
}

function agentPrompt({ dirty = 0, ahead = 0, behind = 0, busy = [] } = {}) {
  const what = [dirty && plural(dirty, 'uncommitted file'), ahead && plural(ahead, 'unpushed commit'), behind && `master is ${plural(behind, 'commit')} ahead of us`].filter(Boolean).join(', ');
  return `Push the local Overlord work to master (${what}).\n`
    + 'No one will answer questions: decide yourself.\n'
    + '- Commit finished work in small commits with clear messages. Leave anything that looks unfinished or should not be kept uncommitted.'
    + (busy.length ? ` Agents still working in this folder: ${busy.join(', ')}. Leave the files they are editing uncommitted.` : '') + '\n'
    + '- Bump the package.json version per CLAUDE.md so the push makes a release.\n'
    + '- Merge origin/master first if it moved on, then push master. Never force-push. Your last line is what was pushed and what you left out, one short line.';
}

module.exports = { pushPlan, bumpTo, pushSummary, agentPrompt, verGt };
