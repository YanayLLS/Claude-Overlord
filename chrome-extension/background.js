// Hands your claude.ai login in Chrome to Overlord on this PC (127.0.0.1 only), so Overlord's Claude chat opens signed in.
// Sends when the extension starts, when the claude.ai login changes, and every 5 minutes (Overlord may have been closed).
// Overlord's side: claudeLoginServer in main.js, claude-chat.js (jarsForOrgs, webCookies).
const OVERLORD = 'http://127.0.0.1:47613/claude-login';

// Tabs opened by Overlord's "Sign in with Chrome" button (claude.ai/login?overlord-signin=<org>): closed once their login reached
// Overlord. A tab waiting on another organization's login stays open for you to switch accounts.
const waiting = new Map(); // tabId -> org ('any': whichever)
chrome.tabs.onUpdated.addListener((tabId, info) => {
  const m = info.url && /^https:\/\/claude\.ai\/.*[?&]overlord-signin=([^&#]+)/.exec(info.url);
  if (m) { waiting.set(tabId, decodeURIComponent(m[1])); soon(); }
});
chrome.tabs.onRemoved.addListener((tabId) => waiting.delete(tabId));

async function push() {
  const cookies = await chrome.cookies.getAll({ domain: 'claude.ai' });
  if (!cookies.some((c) => c.name === 'sessionKey')) return; // signed out in Chrome
  // the organizations this login belongs to: Overlord matches them to its accounts
  let orgs = [];
  try { const r = await fetch('https://claude.ai/api/organizations', { credentials: 'include' }); if (r.ok) orgs = (await r.json()).map((o) => o.uuid).filter(Boolean); } catch {}
  const last = cookies.find((c) => c.name === 'lastActiveOrg');
  if (last && !orgs.includes(last.value)) orgs.push(last.value);
  try {
    const r = await fetch(OVERLORD, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cookies, orgs }) });
    if (r.ok) for (const [tabId, org] of waiting) if (org === 'any' || orgs.includes(org)) { waiting.delete(tabId); chrome.tabs.remove(tabId).catch(() => {}); }
  } catch {} // Overlord not running: the next alarm retries
}

let timer = null;
const soon = () => { clearTimeout(timer); timer = setTimeout(push, 1500); }; // a sign-in sets several cookies at once
chrome.runtime.onInstalled.addListener(soon);
chrome.runtime.onStartup.addListener(soon);
chrome.cookies.onChanged.addListener(({ cookie }) => { if (cookie.name === 'sessionKey' && /(^|\.)claude\.ai$/.test(cookie.domain)) soon(); });
chrome.alarms.create('push', { periodInMinutes: 5 });
chrome.alarms.onAlarm.addListener(push);
