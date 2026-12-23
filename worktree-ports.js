// Worktree dev-server ports. Settings alone don't know a port is taken: a removed worktree's server can still listen on it.

// First port from base up, in steps, that no worktree holds and nothing listens on.
function pickBasePort({ base, step, used, listening }) {
  let port = base;
  while (used.has(port) || listening.has(port)) port += step;
  return port;
}

// Sign-in on the dev auth server only accepts a repo's first ten port slots (auth-server LOCAL_WORKTREE_PORTS: 5170-5260).
const SIGN_IN_SLOTS = 10;
const canSignIn = (port, { base, step }) => port < base + SIGN_IN_SLOTS * step;

// Ports held by worktrees that have something to run, so a schema repo doesn't use up a sign-in slot.
const heldPorts = (worktrees, hasCommand, exceptPath) =>
  new Set(worktrees.filter((w) => w.port && w.path !== exceptPath && hasCommand(w)).map((w) => w.port));

const keepsPort = (port, { base, step, used }) => !!port && canSignIn(port, { base, step }) && !used.has(port);

const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
// The listener's command line names a worktree folder (or the worktrees root) but not this worktree's: another worktree's server,
// possibly one Overlord no longer lists. A command line naming no worktree stays this worktree's.
function ownedElsewhere(cmd, worktreePath, roots) {
  const c = norm(cmd);
  return !c.includes(norm(worktreePath) + '/') && roots.some((p) => c.includes(norm(p) + '/'));
}

module.exports = { pickBasePort, canSignIn, heldPorts, keepsPort, ownedElsewhere };
