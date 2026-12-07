// The top bar's push button for a source checkout: what's waiting to ship, and how a click ships it.
// 'push'  — committed work only, on top of origin/master, version bumped: a plain fast-forward push.
// 'agent' — anything that needs judgement (uncommitted files, a missing version bump, master moved on): an agent does it.
const verGt = (a, b) => {
  const p = (v) => String(v || '').split('.').map(n => parseInt(n, 10) || 0);
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

function pushPlan({ dirty = 0, ahead = 0, behind = 0, headVer = '', originVer = '' } = {}) {
  if (!dirty && !ahead) return 'none';
  if (dirty || behind || !verGt(headVer, originVer)) return 'agent';
  return 'push';
}

const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
function pushSummary({ dirty = 0, ahead = 0 } = {}) {
  return [dirty && plural(dirty, 'file'), ahead && plural(ahead, 'commit')].filter(Boolean).join(' · ');
}

function agentPrompt({ dirty = 0, ahead = 0, behind = 0, busy = [] } = {}) {
  const what = [dirty && plural(dirty, 'uncommitted file'), ahead && plural(ahead, 'unpushed commit'), behind && `master is ${plural(behind, 'commit')} ahead of us`].filter(Boolean).join(', ');
  return `Push the local Overlord work to master (${what}).\n`
    + '- Commit finished work in small commits with clear messages. Ask me first about anything that looks unfinished or should not be kept.'
    + (busy.length ? ` Agents still working in this folder: ${busy.join(', ')}. Leave the files they are editing uncommitted.` : '') + '\n'
    + '- Bump the package.json version per CLAUDE.md so the push makes a release.\n'
    + '- Merge origin/master first if it moved on, then push master. Reply with what was pushed, in one line.';
}

module.exports = { pushPlan, pushSummary, agentPrompt, verGt };
