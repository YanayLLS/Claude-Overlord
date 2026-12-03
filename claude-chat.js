// Claude's own chat (claude.ai/code) in place of Overlord's chat pane, behind the "Claude chat" setting.
// An agent launched with --remote-control writes a `bridge-session` record ("bridgeSessionId":"cse_X")
// into its transcript; its page at claude.ai is /code/session_X. One native view per agent, kept for the
// last few agents so switching back doesn't reload; drawn over the #conversation rectangle the renderer sends.
// Self-check: claude-chat.test.js
const fs = require('fs');
const path = require('path');

// the newest bridge id in a transcript's text → its claude.ai page, or null
function sessionUrlFrom(text) {
  const all = [...String(text || '').matchAll(/"bridgeSessionId":"cse_([A-Za-z0-9]+)"/g)];
  return all.length ? `https://claude.ai/code/session_${all[all.length - 1][1]}` : null;
}

// The record sits in the agent's transcript, or (a resume with Remote Control on) in the bridge file under its launch id.
// ponytail: the first and last 256 KB of each file; a bridge record only mid-file of a huge transcript is missed
function ends(file, n = 256 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, read = (pos, len) => { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, pos); return b.toString('utf8'); };
    return size <= 2 * n ? read(0, size) : read(0, n) + '\n' + read(size - n, n);
  } finally { fs.closeSync(fd); }
}
function sessionUrlFor(a) {
  if (!a || !a.jsonlFile) return null;
  const files = [a.jsonlFile, a.sessionId && path.join(path.dirname(a.jsonlFile), a.sessionId + '.jsonl')].filter(Boolean);
  for (const f of files) { try { if (!fs.existsSync(f)) continue; const u = sessionUrlFrom(ends(f)); if (u) return u; } catch {} }
  return null;
}

function createClaudeChat({ makeView, attach, detach, keep = 4 }) {
  const views = new Map(); // agentId -> { view, url }, oldest first
  let shown = null;
  function hide() { if (shown) { try { detach(shown.view); } catch {} shown = null; } }
  function show(id, url, bounds) {
    let v = views.get(id);
    if (v && v.url !== url) { close(id); v = null; } // a new remote session (Remote Control toggled, /resume)
    if (!v) {
      v = { view: makeView(), url }; v.view.webContents.loadURL(url).catch(() => {});
      views.set(id, v);
      while (views.size > keep) close(views.keys().next().value);
    } else { views.delete(id); views.set(id, v); } // most recent last
    if (shown !== v) { hide(); attach(v.view); shown = v; }
    v.view.setBounds(bounds);
  }
  function close(id) {
    const v = views.get(id); if (!v) return;
    if (shown === v) hide();
    views.delete(id);
    try { v.view.webContents.close(); } catch {}
  }
  return { show, hide, close, _views: views };
}

module.exports = { sessionUrlFrom, sessionUrlFor, createClaudeChat };
