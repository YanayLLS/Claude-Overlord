// Worktree dev-server ports. Settings alone don't know a port is taken: a removed worktree's server can still listen on it.

// First port from base up, in steps, that no worktree holds and nothing listens on.
function pickBasePort({ base, step, used, listening }) {
  let port = base;
  while (used.has(port) || listening.has(port)) port += step;
  return port;
}

const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
// The listener's command line names a worktree folder (or the worktrees root) but not this worktree's: another worktree's server,
// possibly one Overlord no longer lists. A command line naming no worktree stays this worktree's.
function ownedElsewhere(cmd, worktreePath, roots) {
  const c = norm(cmd);
  return !c.includes(norm(worktreePath) + '/') && roots.some((p) => c.includes(norm(p) + '/'));
}

module.exports = { pickBasePort, ownedElsewhere };
