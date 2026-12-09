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
  // partition: the claude.ai login of the agent's account (one cookie jar per Overlord account)
  function show(id, url, bounds, partition) {
    let v = views.get(id);
    if (v && (v.url !== url || v.partition !== partition)) { close(id); v = null; } // a new remote session (Remote Control toggled, /resume) or account
    if (!v) {
      v = { view: makeView(partition), url, partition }; v.view.webContents.loadURL(url).catch(() => {});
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
  // a fresh login landed in this jar: its pages load again, now signed in
  function reloadPartition(partition) { for (const v of views.values()) if (v.partition === partition) v.view.webContents.loadURL(v.url).catch(() => {}); }
  return { show, hide, close, reloadPartition, _views: views };
}

// claude.ai's web app signs in with its own cookie, never the CLI's OAuth token (it logs out on one), so each
// Overlord account keeps its own persistent jar and signs in there once.
const partitionFor = (account) => 'persist:claude-web-' + String(account || 'main').toLowerCase().replace(/[^a-z0-9]+/g, '-');
// sign-in popups (Google, Apple) stay in the app so the cookie lands in the account's jar; anything else opens outside
const isAuthUrl = (u) => /^https:\/\/([a-z0-9-]+\.)*(claude\.ai|claude\.com|anthropic\.com|google\.com|apple\.com)\//i.test(String(u || ''));

// ── Sign-in from Chrome (chrome-extension/) ──
// The extension posts your claude.ai cookies from Chrome and the organizations that login belongs to. It has a fixed id
// (the manifest's key), so only its Origin is taken.
const EXT_ORIGIN = 'chrome-extension://abdiebelpabkflgleedbodkipaikhhka';
const LOGIN_PORT = 47613;
// Which Overlord accounts that login is: the main login and every saved one whose organization is among orgs.
// accounts: [{ key, org }] (key = what an agent's jar is named by: its account label, or the main login's email).
function jarsForOrgs(orgs, accounts) {
  const set = new Set((orgs || []).filter(Boolean));
  return [...new Set(accounts.filter((a) => a.key && a.org && set.has(a.org)).map((a) => a.key))];
}
// Chrome's cookies → Electron's cookies.set details. Cloudflare's own are left out: they're bound to Chrome's
// browser and address, so Overlord passes its own challenge.
function webCookies(cookies) {
  return (cookies || []).filter((c) => c && c.name && /(^|\.)claude\.ai$/.test(String(c.domain || '')) && !/^(cf_|__cf)/.test(c.name)).map((c) => {
    const host = String(c.domain).replace(/^\./, '');
    return { url: `https://${host}${c.path || '/'}`, name: c.name, value: String(c.value), path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly,
      ...(['unspecified', 'no_restriction', 'lax', 'strict'].includes(c.sameSite) ? { sameSite: c.sameSite } : {}),
      ...(c.expirationDate ? { expirationDate: c.expirationDate } : {}), ...(c.hostOnly ? {} : { domain: c.domain }) };
  });
}

// The sign-in page gets a "Sign in with Chrome" button: it opens claude.ai in your browser (the window-open handler sends
// ?overlord-signin= there), and the extension hands that login back once it is this organization's, then closes the tab.
const signInWithChromeJs = (org, email) => `(()=>{if(document.getElementById('ovl-chrome'))return;const b=document.createElement('button');b.id='ovl-chrome';b.textContent='Sign in with Chrome';
b.style.cssText='position:fixed;left:50%;bottom:32px;transform:translateX(-50%);z-index:2147483647;padding:12px 22px;border-radius:10px;border:0;background:#d97757;color:#fff;font:600 15px system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.3)';
b.onclick=()=>{window.open('https://claude.ai/login?overlord-signin='+${JSON.stringify(encodeURIComponent(org || 'any'))});b.textContent=${JSON.stringify(email ? 'Sign in as ' + email + ' in Chrome' : 'Waiting for Chrome…')};};document.body.appendChild(b);})()`;

module.exports = { sessionUrlFrom, sessionUrlFor, createClaudeChat, partitionFor, isAuthUrl, signInWithChromeJs, EXT_ORIGIN, LOGIN_PORT, jarsForOrgs, webCookies };
