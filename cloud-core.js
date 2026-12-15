// Cloud chats: a chat that runs in Claude's cloud (Claude Code on the web) instead of in a local pty. Pure helpers, no
// Electron: main.js runs `claude --cloud "<prompt>"` and hands the output here. Self-check: cloud-core.test.js
//
// What the CLI gives us (claude 2.1.345): `--cloud [description|session_id|url]` (`--remote` is its older name) creates a
// cloud session, but only from an interactive terminal; without one it can only send to an existing session. So the
// launch runs in a pty, and the session id / claude.ai/code link is read from what it prints. The CLI offers no status
// query, so a cloud chat is `launching` (process running, no link yet), `launched` (link seen) or `failed`. Never
// `running` or `done`: nothing here can know that.

const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const strip = (s) => String(s || '').replace(ANSI_RE, '');

const SESSION_ID = '(?:session|cse)_[A-Za-z0-9]+';
const URL_RE = new RegExp(`https://claude\\.ai/code/(${SESSION_ID})[^\\s"'<>)\\]]*`);
const ID_RE = new RegExp(`\\b((?:session|cse)_(?=[A-Za-z0-9]*\\d)[A-Za-z0-9]+)\\b`); // a bare id holds a digit: "session_id" in prose is not one
const ID_OK = /^(?:session|cse)_[A-Za-z0-9]+$/;

// Terminal output → { id, url } once the CLI has printed the session's link or id; null before that. A bare id gets the
// canonical link. (The pty is spawned wide, so a long link is not wrapped.)
function parseCloudSession(raw) {
  const text = strip(raw).replace(/\r/g, '');
  const u = URL_RE.exec(text);
  if (u) return { id: u[1], url: u[0] };
  const i = ID_RE.exec(text);
  return i ? { id: i[1], url: `https://claude.ai/code/${i[1]}` } : null;
}

// The last line the CLI printed, for a failure card ("Not logged in", "no GitHub app installed", ...).
function lastLine(raw) {
  const lines = strip(raw).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  return (lines[lines.length - 1] || '').slice(0, 300);
}

// The cloud runs on a GitHub clone of the repo, so the folder's origin must be on GitHub.
const isGithubRemote = (url) => /(^|[@/.])github\.com[:/]/i.test(String(url || '').trim());

// The prompt as the CLI's one argument. It travels in an env var and the shell expands it, so nothing in the text is
// parsed as shell syntax. cmd.exe expands %VAR% before it splits the line: quotes would end the argument, and a line
// break the command.
const PROMPT_ENV = 'OVERLORD_CLOUD_PROMPT';
function cloudLaunch(prompt, platform = process.platform) {
  const text = String(prompt || '').replace(/\0/g, '');
  if (platform === 'win32') {
    const flat = text.replace(/"/g, "'").replace(/\s*[\r\n]+\s*/g, ' ').trim();
    return { cmd: `claude --cloud "%${PROMPT_ENV}%"`, env: { [PROMPT_ENV]: flat } };
  }
  return { cmd: `claude --cloud "$${PROMPT_ENV}"`, env: { [PROMPT_ENV]: text.trim() } };
}

const STATUSES = ['launching', 'launched', 'failed'];
function newCloud({ id, cwd, prompt, title, now }) {
  return { id, cwd, prompt: String(prompt || ''), title: String(title || '').trim(), status: 'launching', sessionId: null, url: null, error: null, createdAt: now, updatedAt: now, teleportedAt: null };
}
const cloudTitle = (c) => (c.title || c.prompt || 'Cloud chat').replace(/\s+/g, ' ').trim().slice(0, 80);

// Public shape (local API, renderer).
const apiCloud = (c) => ({ id: c.id, cwd: c.cwd, title: cloudTitle(c), prompt: c.prompt, status: c.status, sessionId: c.sessionId || null, url: c.url || null, error: c.error || null, createdAt: c.createdAt, teleportedAt: c.teleportedAt || null });

module.exports = { strip, parseCloudSession, lastLine, isGithubRemote, cloudLaunch, newCloud, cloudTitle, apiCloud, ID_OK, STATUSES, PROMPT_ENV };
