// Follow the prompt: the transcript an agent really writes to is the one its submitted
// prompt lands in. Covers /resume, /clear, rewind forks, spare adoption, crash respawns —
// every way Claude Code can move a session to another file ends with the next prompt
// being written to the real one. Self-check: follow-core.test.js

const fs = require('fs'), path = require('path');
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// Submitted line → match key, or null for things that aren't prompts (slash commands, blips).
function promptKey(text) {
  const k = norm(text);
  return k.length >= 3 && !k.startsWith('/') ? k.slice(0, 120) : null;
}

function userText(r) {
  const c = r.message?.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter(b => b.type === 'text').map(b => b.text || '').join(' ') : '';
}

// A transcript record that carries the submitted prompt (written after `since`).
function recordHasPrompt(r, key, since) {
  if (!r || r.type !== 'user' || !key) return false;
  if (since && Date.parse(r.timestamp) < since - 2000) return false;
  return norm(userText(r)).includes(key);
}

// Tail lines of one JSONL file → true if the prompt landed there.
function linesHavePrompt(lines, key, since) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"user"')) continue;
    try { if (recordHasPrompt(JSON.parse(lines[i]), key, since)) return true; } catch {}
  }
  return false;
}

// Is `file` the chat of another open card? Matching text is not ownership: a short reply, or a message copied between
// agents, sits in several chats, and following it put one agent's card on another's.
function ownedByAnother(agents, id, file) {
  const session = path.basename(file, '.jsonl');
  return [...agents].some(([other, a]) => other !== id && !a.archived && (a.sessionId === session || a.jsonlFile === file));
}

// Where a session's transcript is now. EnterWorktree / ExitWorktree make the CLI move it, under the same name, to the
// new folder's project dir. `file` itself when it is there, else the newest one of that name, else null.
function findSessionFile(projectsDir, file) {
  if (fs.existsSync(file)) return file;
  let best = null, at = -1, dirs = []; try { dirs = fs.readdirSync(projectsDir); } catch {}
  for (const d of dirs) {
    const f = path.join(projectsDir, d, path.basename(file));
    try { const m = fs.statSync(f).mtimeMs; if (m > at) { at = m; best = f; } } catch {}
  }
  return best;
}

module.exports = { promptKey, recordHasPrompt, linesHavePrompt, findSessionFile, ownedByAnother };
