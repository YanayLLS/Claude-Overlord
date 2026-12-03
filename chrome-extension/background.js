// Hands your claude.ai login in Chrome to Overlord on this PC (127.0.0.1 only), so Overlord's Claude chat opens signed in.
// Sends when the extension starts, when the claude.ai login changes, and every 5 minutes (Overlord may have been closed).
// Overlord's side: claudeLoginServer in main.js, claude-chat.js (jarsForOrgs, webCookies).
const OVERLORD = 'http://127.0.0.1:47613/claude-login';

async function push() {
  const cookies = await chrome.cookies.getAll({ domain: 'claude.ai' });
  if (!cookies.some((c) => c.name === 'sessionKey')) return; // signed out in Chrome
  // the organizations this login belongs to: Overlord matches them to its accounts
  let orgs = [];
  try { const r = await fetch('https://claude.ai/api/organizations', { credentials: 'include' }); if (r.ok) orgs = (await r.json()).map((o) => o.uuid).filter(Boolean); } catch {}
  const last = cookies.find((c) => c.name === 'lastActiveOrg');
  if (last && !orgs.includes(last.value)) orgs.push(last.value);
  try { await fetch(OVERLORD, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cookies, orgs }) }); } catch {} // Overlord not running: the next alarm retries
}

let timer = null;
const soon = () => { clearTimeout(timer); timer = setTimeout(push, 1500); }; // a sign-in sets several cookies at once
chrome.runtime.onInstalled.addListener(soon);
chrome.runtime.onStartup.addListener(soon);
chrome.cookies.onChanged.addListener(({ cookie }) => { if (cookie.name === 'sessionKey' && /(^|\.)claude\.ai$/.test(cookie.domain)) soon(); });
chrome.alarms.create('push', { periodInMinutes: 5 });
chrome.alarms.onAlarm.addListener(push);
