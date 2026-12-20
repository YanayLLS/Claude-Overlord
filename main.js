const { app, BrowserWindow, WebContentsView, ipcMain, dialog, shell, Notification, clipboard, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { spawn, exec, execSync } = require('child_process');
const net = require('net');
// One Overlord: take the single-instance lock before any heavy require, so a launch that hangs in one
// can't leave each relaunch stuck beside it (see the second-instance handler below).
// A copy pointed at its own state dir (tests, a scratch instance) is a different app: it must not
// take the lock, or the user's real launch would be handed to it and show its empty roster.
if (!process.env.OVERLORD_STATE_DIR && !app.requestSingleInstanceLock()) { app.quit(); return; }
// A half-finished install hangs inside require('node-pty') instead of throwing: check the unpacked
// files against app.asar's header first, and say so (install-check.js).
if (app.isPackaged) {
  const ic = require('./install-check');
  let broken = null;
  try { broken = ic.checkInstall(require('original-fs'), process.resourcesPath); } catch (e) { console.error('install check failed:', e); }
  if (broken) {
    // overlord.log, which the full logger (flog, further down) hasn't opened yet.
    const log = (line) => { try { fs.appendFileSync(path.join(process.env.OVERLORD_STATE_DIR || path.join(os.homedir(), '.overlord'), 'overlord.log'), `[${new Date().toISOString()}] ${line}\n`); } catch {} };
    log(`install incomplete (v${app.getVersion()}): ${broken.missing.length} missing, ${broken.wrongSize.length} wrong size under app.asar.unpacked, first: ${[...broken.missing, ...broken.wrongSize].slice(0, 3).join(', ')}`);
    app.whenReady().then(async () => {
      const installer = ic.pendingInstaller(fs, process.env.LOCALAPPDATA);
      const { message, detail } = ic.brokenInstallMessage(broken, app.getVersion(), installer);
      // Quit is the default (Enter, Esc, closing the box): Reinstall runs an installer, so it takes a click.
      const response = dialog.showMessageBoxSync({
        type: 'error', title: 'Overlord', message, detail, noLink: true, defaultId: 0, cancelId: 0,
        buttons: ['Quit', installer ? 'Reinstall' : 'Open downloads'],
      });
      log(`install incomplete: dialog answered ${response === 1 ? (installer ? 'Reinstall, ran ' + installer : 'Open downloads') : 'Quit'}`);
      if (response === 1) {
        if (installer) spawn(installer, [], { detached: true, stdio: 'ignore' }).unref();
        else await shell.openExternal('https://github.com/yanayLLS/overlord/releases/latest');
      }
      app.quit();
    });
    return;
  }
}
let autoUpdater = null; // electron-updater: packaged builds only, loaded on app ready (setupAutoUpdater)
const pty = require('node-pty');
const wt = require('./worktree');
const wtPorts = require('./worktree-ports');
const holders = require('./worktree-holders');
const { planRedirect, planShellRedirect } = require('./feature-redirect');
const nodeReq = require('./node-req');
const featureEnvLib = require('./feature-env');
const agentFeature = require('./agent-feature');
const pc = require('./peer-core');
const wc = require('./watch-core');
const timelineCore = require('./timeline-core');
const { createRegistry } = require('./browser/registry');
const { localPort } = require('./browser/view-wiring');
const { createCaptureHost, makeCaptureWindow } = require('./browser/capture-host');
const { createMcpServer } = require('./mcp/server');
const { createApi, ApiError, newToken } = require('./api-core');
const { createApiServer } = require('./api-server');
const { keepAwake, dueToSleep } = require('./cpu-saver-core');
let focusedAgentId = null; // the agent open in the window (focusAgent): CPU saving never puts it to sleep
// Messages after which an agent may have just become sleepable (a turn ended, a tool or dialog cleared).
// Declared up here: send() runs from the first line of startup.
const SLEEP_TRIGGERS = new Set(['status', 'permClear', 'toolDone', 'toolsClear', 'compacting', 'crashCleared']);
let _saveSweepQueued = false;
function queueSaveSweep() {
  if (_saveSweepQueued) return;
  _saveSweepQueued = true;
  setTimeout(() => { _saveSweepQueued = false; cpuSaveSweep(); }, 0); // after the message's own state change lands; it checks the setting
}
let localApi = null, localApiServer = null; // the local API (Settings → Local API); send() feeds it, so declared before any send
const { writeAgentConfig, settingsFlags, removeAgentConfig, askFile } = require('./mcp/agent-config');
const { spareFits } = require('./spare-core');
const { createPreviewController } = require('./preview-pane');
const { sessionUrlFor, createClaudeChat, partitionFor: claudeWebPartition, isAuthUrl, signInWithChromeJs, EXT_ORIGIN, LOGIN_PORT, jarsForOrgs, webCookies } = require('./claude-chat');
let claudeChat = null;
const { createPtyClient, pipePathFor, hostLauncher } = require('./pty-client');
const { createTermPane, termPaneKeys } = require('./term-pane');
const { startKillGuard } = require('./kill-guard');
const { agentShell } = require('./shell-core');
const { scanCatalog, BUILTINS } = require('./catalog-core');
const bscan = require('./builtins-scan');
const { mdArgs } = require('./docs-core');
const createDocs = require('./docs-main');
const LAUNCH_T0 = Date.now(); // double-click on an .md → how long until it is on screen (overlord.log)

// One Overlord. A second launch (double-clicking an .md file registers us as its opener) hands
// its arguments to the running instance and exits, instead of starting a second app with its
// own agents and pty host. The lock itself is taken at the top of this file.
app.on('second-instance', (_e, argv, cwd) => {
  const paths = mdArgs(argv, cwd);
  if (docs && paths.length) docs.openPaths(paths, { t0: Date.now() }); else focusMainWindow();
});
// A restart must not replay the document the app was launched with (it would come back selected
// and the roster would open on Docs every time); open documents are restored from settings anyway.
function relaunchArgs() { return process.argv.slice(1).filter(a => !mdArgs([a], process.cwd()).length); }
function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  try { app.focus({ steal: true }); } catch {}
}

// Another app asked (agent_focus): Windows refuses focus to a background process, so the window goes
// topmost for a moment, which lifts it above the caller, then focuses.
function raiseOverOtherApps() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  focusMainWindow();
  mainWindow.setAlwaysOnTop(true);
  mainWindow.moveTop();
  mainWindow.focus();
  setTimeout(() => { if (!mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(false); }, 300);
}

// ── Constants ──────────────────────────────────────────
const JSONL_POLL_MS = 1000;
const JSONL_FALLBACK_MS = 5000;
const RECOVER_DAYS = 7; // how far back to rebuild the agent list from transcripts when state is lost
const TOOL_DONE_DELAY_MS = 300;
const PERMISSION_TIMER_MS = 7000;
// TEXT_IDLE_DELAY_MS removed — turn_duration is the authoritative "done" signal
const PREVIEW_MAX = 200;
const PROMPT_HISTORY_MAX = 50;
const PROMPT_BRIEF_MAX = 150;
const TITLE_MODEL = 'claude-haiku-4-5-20251001';
// Tools that don't imply the agent is blocked waiting on the user, so they don't
// trigger the permission timer. AskUserQuestion is NOT here: it blocks on the user,
// so it should surface as "needs you" (permission) rather than stay 'active'.
const EXEMPT = new Set(['Task', 'Agent', 'CronCreate', 'CronDelete', 'CronList']);
const SPINNER_DEBOUNCE_MS = 150;
const MAX_CRASH_RETRIES = 3;
const CRASH_RESUME_DELAY_MS = 2000;
// Watchdog: an 'active' agent whose transcript hasn't grown in this long, with no
// tool pending, has really finished — flip it to 'waiting' even if we never saw a
// turn_duration event (e.g. terminal detached, or the process died at the prompt).
const STATUS_STUCK_MS = 90000;
const USAGE_POLL_MS = 60000;
const USAGE_TIMEOUT_MS = 15000;
const USAGE_STALE_MS = 60 * 60 * 1000; // 1 hour — fetch even when idle if data older than this
const CREDENTIALS_PATH = path.join(os.homedir(), '.claude', '.credentials.json');
const SERVER_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})\b[^\s)>\]'"]*/g;

const AGENT_NAMES = [
  'Ada', 'Atlas', 'Blake', 'Cairo', 'Cleo', 'Dash', 'Eden', 'Felix',
  'Gaia', 'Halo', 'Iris', 'Jade', 'Kai', 'Leo', 'Luna', 'Max',
  'Noel', 'Nova', 'Onyx', 'Pax', 'Quinn', 'Ravi', 'Rex', 'Rio',
  'Ruby', 'Sage', 'Sky', 'Sol', 'Tara', 'Uri', 'Vale', 'Wren',
  'Zara', 'Ash', 'Bay', 'Cass', 'Dex', 'Echo', 'Fern', 'Gray',
  'Hart', 'Ivy', 'Juno', 'Kit', 'Lark', 'Mars', 'Neve', 'Oak',
  'Pearl', 'Rune', 'Storm', 'Thorn', 'Vex', 'Wolf', 'Yara', 'Zen',
  'Amber', 'Briar', 'Cedar', 'Drift', 'Ember', 'Flint', 'Glen', 'Hawk',
  'Jet', 'Koda', 'Lynx', 'Mika', 'Nash', 'Opal', 'Pike',
  'Rain', 'Slate', 'Teal', 'Vega', 'Wilde', 'Xen', 'Zephyr',
];

// ── Auto-updater ──────────────────────────────────────────
let _updateReady = false; // a downloaded update waits to install on the next quit
function setupAutoUpdater() {
  ({ autoUpdater } = require('electron-updater'));
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-available', info => {
    logToRenderer(`Update available: v${info.version}`);
    send({ type: 'updateAvailable', version: info.version });
  });
  autoUpdater.on('update-downloaded', async info => {
    _updateReady = true;
    logToRenderer(`Update downloaded: v${info.version} — ready to install`);
    send({ type: 'updateDownloaded', version: info.version, changes: await releaseChanges(app.getVersion(), info.version) });
  });
  autoUpdater.on('error', err => {
    logToRenderer(`Auto-updater error: ${err.message}`);
  });
}

// Commit subjects between two release tags, for the update button's hover. Release
// bodies are empty, so ask GitHub's compare API (public repo, no auth); [] on any failure.
async function releaseChanges(from, to) {
  try {
    const r = await fetch(`https://api.github.com/repos/YanayLLS/Claude-Overlord/compare/v${from}...v${to}`);
    if (!r.ok) return [];
    const j = await r.json();
    return (j.commits || []).map(c => c.commit.message.split('\n')[0]).reverse();
  } catch { return []; }
}

// ── Git self-update (source checkouts) ────────────────
// Packaged builds update through electron-updater above. People who run the
// repo directly via start.bat get nothing from that, so offer them a pull.
const { needsInstall, npmRewriteOnly, resolveVersionConflicts } = require('./update-core');
const { buildBehindQuery, parseBehind } = require('./pr-behind');
const { durationStats, runningWorkflows, checksEta, checkSummary } = require('./pr-eta');
const prGate = require('./pr-gate');
const { sessionSwitchKind } = require('./resume-core');
const { interruptedBy } = require('./interrupt-core');
const { promptKey, recordHasPrompt, linesHavePrompt, findSessionFile, ownedByAnother } = require('./follow-core');
const { applyBgRecord, busyBgCount } = require('./bg-core');
const { unsettledJobFor } = require('./daemon-jobs');
const { applyAskRecord, liveTurnIn, dialogAtEnd } = require('./ask-core');
const { themeOf, titleBarColors } = require('./theme-core');
// 'waiting' only when at the prompt AND no background shell/agent is still going
const shownStatus = (a) => (a.isWaiting && !busyBgCount(a.bgTasks, a.fullText) ? 'waiting' : 'active'); // background shells alone don't count: the CLI calls that turn done
const { parseState } = require('./state-core');
const { scanSessions, mergeRecovered, listSessions } = require('./recover-core');
const { makeSender, cliFrozen } = require('./send-queue');
const { normalizePasteText } = require('./paste-core');
const { KBD_SRC, hwndOf, cscPath, kbdExeName, kbdPowershell } = require('./kbd-core');
const { migrateLegacy } = require('./state-dir');
const APP_DIR = __dirname;
let gitUpdateBusy = false;

function gitCmd(args, timeout = 30000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: APP_DIR, timeout, windowsHide: true, shell: process.platform === 'win32' },
      (err, stdout, stderr) => resolve({
        ok: !err,
        out: String(stdout || '').trim(),
        err: String(stderr || err && err.message || '').trim(),
      }));
  });
}

function isGitCheckout() {
  if (app.isPackaged) return false; // packaged builds use electron-updater
  try { return fs.existsSync(path.join(APP_DIR, '.git')); } catch { return false; }
}

// Fetch master and report how far behind/ahead we are. Never mutates the tree.
async function checkGitUpdate() {
  if (!isGitCheckout() || gitUpdateBusy) return;
  const f = await gitCmd(['fetch', 'origin', 'master', '--quiet']);
  if (!f.ok) return; // offline or no remote — stay quiet, try again next tick
  const behind = await gitCmd(['rev-list', '--count', 'HEAD..origin/master']);
  const ahead = await gitCmd(['rev-list', '--count', 'origin/master..HEAD']);
  if (!behind.ok || !ahead.ok) return;
  const log = await gitCmd(['log', '--format=%s', '-n', '30', 'HEAD..origin/master']);
  send({
    type: 'gitUpdate',
    behind: Number(behind.out) || 0,
    ahead: Number(ahead.out) || 0,
    changes: log.ok && log.out ? log.out.split('\n') : [],
  });
}

// What this checkout has to push (uncommitted files, commits not on origin/master), for the top bar's push button.
// Local refs only (checkGitUpdate does the fetch), so it's cheap enough to run every 20 s.
const pushCore = require('./push-core');
async function gitLocalState() {
  const [st, ahead, behind, head, origin] = await Promise.all([
    gitCmd(['status', '--porcelain']), gitCmd(['rev-list', '--count', 'origin/master..HEAD']), gitCmd(['rev-list', '--count', 'HEAD..origin/master']),
    gitCmd(['show', 'HEAD:package.json']), gitCmd(['show', 'origin/master:package.json'])]);
  if (!st.ok || !ahead.ok) return null;
  const ver = (r) => { try { return JSON.parse(r.out).version; } catch { return ''; } };
  return { dirty: st.out ? st.out.split('\n').length : 0, ahead: Number(ahead.out) || 0, behind: Number(behind.out) || 0, headVer: ver(head), originVer: ver(origin),
    log: (await gitCmd(['log', '--format=%s', '-n', '20', 'origin/master..HEAD'])).out.split('\n').filter(Boolean) };
}
let gitPushBusy = false;
async function checkGitLocal() {
  if (!isGitCheckout() || gitPushBusy) return;
  const s = await gitLocalState(); if (!s) return;
  send({ type: 'gitLocal', ...s, summary: pushCore.pushSummary(s), plan: pushCore.pushPlan(s) });
}
// Only commits: merge origin/master if it moved on (a version-only clash resolves itself, anything else aborts), bump the
// patch version if no commit did, push. Uncommitted files go to headless Claude (claude -p, low priority) in this folder.
// The button stays busy until done; a toast says what happened.
async function doGitPush() {
  if (!isGitCheckout() || gitPushBusy) return;
  gitPushBusy = true;
  try {
    await gitCmd(['fetch', 'origin', 'master', '--quiet']);
    const s = await gitLocalState(); if (!s) return;
    const plan = pushCore.pushPlan(s);
    if (plan === 'push') {
      const fail = (m) => send({ type: 'toast', text: 'Push failed: ' + String(m).split('\n')[0].slice(0, 160) });
      if (s.behind) {
        const m = await gitCmd(['merge', '--no-edit', 'origin/master']);
        if (!m.ok) {
          const u = await gitCmd(['diff', '--name-only', '--diff-filter=U']);
          const pj = path.join(APP_DIR, 'package.json');
          const fixed = u.out === 'package.json' && resolveVersionConflicts(fs.readFileSync(pj, 'utf8'));
          if (fixed) { fs.writeFileSync(pj, fixed); await gitCmd(['add', 'package.json']); }
          if (!fixed || !(await gitCmd(['commit', '--no-edit'])).ok) { await gitCmd(['merge', '--abort']); return fail('your commits conflict with master in ' + (u.out || 'some files').split('\n').join(', ')); }
        }
      }
      const head = await gitCmd(['show', 'HEAD:package.json']); let headVer = ''; try { headVer = JSON.parse(head.out).version; } catch {}
      const to = pushCore.bumpTo(headVer, s.originVer);
      if (to) {
        const pj = path.join(APP_DIR, 'package.json');
        fs.writeFileSync(pj, fs.readFileSync(pj, 'utf8').replace(/("version":\s*")[^"]+"/, `$1${to}"`));
        const c = await gitCmd(['commit', '-m', `chore: bump version to ${to}`, '--', 'package.json']);
        if (!c.ok) return fail(c.err);
      }
      const r = await gitCmd(['push', 'origin', 'HEAD:master'], 60000);
      if (!r.ok) return fail(r.err);
      send({ type: 'toast', text: `Pushed ${pushCore.pushSummary(s)} as v${to || headVer}` });
    } else if (plan === 'agent') {
      const busy = [...agents.values()].filter(a => !a.archived && !a.sleeping && holders.insideDir(a.cwd, APP_DIR) && shownStatus(a) === 'active').map(a => a.agentName);
      const exe = claudeBinary(); if (!exe) { send({ type: 'toast', text: 'Push needs Claude Code installed' }); return; }
      const r = await new Promise((resolve) => {
        const c = execFile(exe, ['-p', pushCore.agentPrompt({ ...s, busy }), '--permission-mode', 'bypassPermissions', '--model', 'sonnet'],
          { cwd: APP_DIR, timeout: 15 * 60e3, windowsHide: true, maxBuffer: 8 << 20 }, (err, out, se) => resolve({ ok: !err, out: String(out || '').trim(), err: String(se || (err && err.message) || '').trim() }));
        try { c.stdin.end(); os.setPriority(c.pid, os.constants.priority.PRIORITY_LOW); } catch {} // an open stdin stalls claude -p
      });
      const last = (r.ok ? r.out : r.err).split('\n').filter(l => l.trim() && !/^I (AM|NEED)\b/.test(l.trim())).pop() || ''; // a CLAUDE.md done marker isn't news
      send({ type: 'toast', text: (r.ok ? '' : 'Push failed: ') + last.slice(0, 200) });
    }
  } finally { gitPushBusy = false; checkGitLocal(); }
}

// Fast-forward only: it either applies cleanly or refuses, and can never leave
// a half-merged tree with conflict markers for the user to discover later.
async function doGitPull() {
  if (!isGitCheckout()) return;
  if (gitUpdateBusy) return;
  gitUpdateBusy = true;
  const fail = (m) => { gitUpdateBusy = false; send({ type: 'gitUpdateResult', ok: false, error: m }); };
  try {
    // Undo what our own npm install rewrote last time, so it can't block this pull.
    for (const f of ['package.json', 'package-lock.json']) {
      const d = await gitCmd(['diff', '--quiet', 'HEAD', '--', f]);
      if (d.ok) continue; // unchanged
      const head = await gitCmd(['show', 'HEAD:' + f]);
      let work = ''; try { work = fs.readFileSync(path.join(APP_DIR, f), 'utf8'); } catch {}
      if (head.ok && npmRewriteOnly(f, head.out, work)) await gitCmd(['checkout', 'HEAD', '--', f]);
    }
    // Uncommitted edits and unpushed commits don't block. git merge keeps local
    // edits and refuses up front (touching nothing) when an incoming commit
    // changes an edited file. Unpushed commits get a merge commit; a conflict
    // is aborted, so the tree is never left with conflict markers.
    const before = await gitCmd(['rev-parse', 'HEAD']);
    send({ type: 'gitUpdateProgress', text: 'Pulling…' });
    // --autostash carries uncommitted edits (agents' work in progress) across.
    const merge = await gitCmd(['merge', '--no-edit', '--autostash', 'origin/master']);
    let mergeOk = merge.ok;
    if (!mergeOk) { // a version-bump-only clash in package.json resolves itself
      const u = await gitCmd(['diff', '--name-only', '--diff-filter=U']);
      if (u.ok && u.out === 'package.json') {
        const pj = path.join(APP_DIR, 'package.json');
        const fixed = resolveVersionConflicts(fs.readFileSync(pj, 'utf8'));
        if (fixed) {
          fs.writeFileSync(pj, fixed);
          mergeOk = (await gitCmd(['add', 'package.json'])).ok && (await gitCmd(['commit', '--no-edit'])).ok;
        }
      }
    }
    if (!mergeOk) {
      const conflicted = await gitCmd(['diff', '--name-only', '--diff-filter=U']);
      await gitCmd(['merge', '--abort']); // also puts the autostash back
      return fail('Your unpushed commits conflict with this update' + (conflicted.out ? ' in ' + conflicted.out.split('\n').join(', ') : '') + '. Nothing changed.');
    }
    // The edits touched the same lines as the update: git left conflict markers
    // and kept the edits in the stash. Go back to where we were, edits intact.
    const marked = await gitCmd(['diff', '--name-only', '--diff-filter=U']);
    if (marked.ok && marked.out) {
      await gitCmd(['reset', '--hard', before.out]);
      await gitCmd(['stash', 'pop']);
      return fail('Uncommitted edits to ' + marked.out.split('\n').join(', ') + ' clash with this update. Nothing changed.');
    }
    const after = await gitCmd(['rev-parse', 'HEAD']);
    if (before.out === after.out) return fail('Already up to date.');

    const changed = await gitCmd(['diff', '--name-only', before.out, after.out]);
    if (changed.ok && needsInstall(changed.out.split('\n'))) {
      send({ type: 'gitUpdateProgress', text: 'Installing dependencies…' });
      const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      const install = await new Promise((resolve) => {
        execFile(npm, ['install', '--no-save'], { cwd: APP_DIR, timeout: 300000, windowsHide: true, shell: process.platform === 'win32' },
          (err, so, se) => resolve({ ok: !err, err: String(se || err && err.message || '') }));
      });
      if (!install.ok) {
        // The code is already updated, so don't pretend nothing happened — tell
        // them exactly what to run before restarting.
        return fail('Updated, but npm install failed. Run it manually, then restart.\n' + install.err.slice(0, 300));
      }
    }
    send({ type: 'gitUpdateProgress', text: 'Restarting…' });
    // before-quit already hands running agents to detached processes that the
    // next launch reattaches, so a relaunch is a supported path, not a kill.
    quitBecause('restart after pulling a new Overlord version (update button)');
    forceQuit = true; // this restart was explicitly asked for — skip the close prompt
    _restarting = true;
    setTimeout(() => { app.relaunch({ args: relaunchArgs() }); app.quit(); }, 400);
  } catch (e) {
    fail(e.message);
  }
}

function pickAgentName() {
  const used = new Set();
  for (const [, a] of agents) if (a.agentName) used.add(a.agentName);
  const avail = AGENT_NAMES.filter(n => !used.has(n));
  if (avail.length > 0) return avail[Math.floor(Math.random() * avail.length)];
  // All names used — pick a random name with numeric suffix
  const base = AGENT_NAMES[Math.floor(Math.random() * AGENT_NAMES.length)];
  for (let i = 2; ; i++) { const name = base + i; if (!used.has(name)) return name; }
}

// Model family detection for cost tracking (pricing computed in renderer)
function modelFamily(model) {
  if (!model) return 'sonnet';
  if (model.includes('fable')) return 'fable';
  if (model.includes('opus')) return 'opus';
  if (model.includes('haiku')) return 'haiku';
  return 'sonnet';
}

// Credentials for api.anthropic.com: an API key if one is exported, otherwise
// the OAuth token Claude Code's /login already wrote to disk. OAuth goes on
// Authorization: Bearer with its own beta header — not x-api-key.
// ponytail: no refresh-token flow — Claude Code refreshes on its own use, and
// this only needs a read-only GET. Add one if the "expired" path ever nags.
function anthropicAuthHeaders() {
  const base = { 'anthropic-version': '2023-06-01' };
  if (process.env.ANTHROPIC_API_KEY) return { ...base, 'x-api-key': process.env.ANTHROPIC_API_KEY };
  const token = getApiKey(); // the /login OAuth access token, same one fetchUsage() uses
  if (!token) return null;
  return { ...base, 'authorization': `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' };
}

// The model picker is this list, nothing else — no hardcoded models, so one
// Anthropic ships tomorrow appears without an app release. API order is kept
// (newest first); [1m] variants aren't API ids, so they're gone.
const EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'];
async function fetchModels() {
  const fail = (error) => send({ type: 'models', models: [], error });
  const headers = anthropicAuthHeaders();
  if (!headers) return fail('Not logged in — run /login in any agent, then restart the app.');
  try {
    const resp = await fetch('https://api.anthropic.com/v1/models?limit=100', { headers });
    if (!resp.ok) return fail(`Model list failed: HTTP ${resp.status}`);
    const j = await resp.json();
    const models = (j.data || [])
      .filter(m => m.id && m.id.startsWith('claude-'))
      .map(m => ({ id: m.id, label: m.display_name || m.id, family: modelFamily(m.id),
                   efforts: EFFORT_LADDER.filter(l => m.capabilities?.effort?.[l]?.supported) }));
    if (!models.length) return fail('API returned no models.');
    send({ type: 'models', models });
  } catch (e) {
    fail('Model list failed: ' + (e.message || 'network error').slice(0, 120));
  }
}

// User's default model for new sessions (set via /model in Claude Code)
function defaultModel() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf-8'));
    if (s.model) return s.model;
  } catch {}
  return null;
}

// OVERLORD_STATE_DIR sandboxes a test instance: own state/accounts, so it never
// restores (and never kills) the sessions of a concurrently running install.
// One icon for every surface. Source runs (start.bat) read assets/icon.ico; a release build embeds that
// same file in the exe (package.json build.icon), and the shell can't read inside app.asar, so it uses the exe.
const APP_ICON = app.isPackaged ? process.execPath : path.join(__dirname, 'assets', 'icon.ico');
const APP_ID = 'com.overlord.claude';
const STATE_DIR = process.env.OVERLORD_STATE_DIR || path.join(os.homedir(), '.overlord');
// The state used to live in ~/.pixel-agents, from before the app was called
// Overlord. First launch after the rename carries the config across; the old
// directory is left intact so a rollback still finds it.
if (!process.env.OVERLORD_STATE_DIR) {
  const n = migrateLegacy(path.join(os.homedir(), '.pixel-agents'), STATE_DIR);
  if (n) console.log(`[Overlord] migrated ${n} file(s) from ~/.pixel-agents to ~/.overlord`);
}
const STATE_FILE = path.join(STATE_DIR, 'overlord-state.json');
// Written just before an update install stops every agent; the next launch tells the cut-off ones to carry on.
const UPDATE_MARK = path.join(STATE_DIR, 'update-continue');
// Settings live in the state file too, but they also get their own copy: the agent
// list is rewritten on every prompt, title and window move, and config that took
// real work to set up (watched PR repos, workflows, bookmarks) should not share a
// blast radius with it.
const SETTINGS_FILE = path.join(STATE_DIR, 'overlord-settings.json');
const CLAUDE_JSON = path.join(os.homedir(), '.claude.json');

// Runs before claude launches. Also: every worktree of a repo you trust is trusted
// too, so no agent sits parked on Claude's "trust this folder?" prompt. `extra` is
// [{ repo, path }] for worktree folders not in settings. One read, at most one write.
const { inheritTrust } = require('./trust-core');
let _claudeJsonGuard = null; // what the last pass saw: nothing to do again until the file or the worktree list changes
function protectClaudeConfig(extra = []) {
  try {
    const guard = extra.length ? null : `${fs.statSync(CLAUDE_JSON).mtimeMs}|${fs.statSync(CLAUDE_JSON).size}|${JSON.stringify(settings.worktrees || [])}|${settings.remoteControl !== false}`;
    if (guard && guard === _claudeJsonGuard) return; // ~/.claude.json is multi-MB on a heavy user; this ran on every spawn
    const data = JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf-8'));
    let changed = false;
    if (!data.hasCompletedOnboarding) {
      data.hasCompletedOnboarding = true; changed = true;
      console.log('[Overlord] Restored hasCompletedOnboarding in ~/.claude.json');
    }
    for (const w of [...(settings.worktrees || []), ...extra]) {
      if (inheritTrust(data, w.repo, w.path)) changed = true;
    }
    // The phone's "session ready" push is a Claude Code tip capped by this counter.
    // Every agent is on Remote Control, so spend the cap instead of a push per agent.
    // ponytail: a new tip key from Anthropic lets one push through, then this re-caps it.
    if (settings.remoteControl !== false && data.remoteControlReadyPushCount !== 9999) {
      data.remoteControlReadyPushCount = 9999; data.remoteControlReadyPushKey ??= 'v1'; changed = true;
    }
    if (changed) fs.writeFileSync(CLAUDE_JSON, JSON.stringify(data, null, 2));
    _claudeJsonGuard = guard; // only a pass that read and wrote cleanly is skipped next time
  } catch {}
}
const ACCOUNTS_PATH = path.join(STATE_DIR, 'accounts.json');
const LOG_FILE = path.join(STATE_DIR, 'overlord.log');
// GitHub calls per feature: one log line every 10 minutes names who spent the rate limit (gh-meter.js)
const ghMeter = require('./gh-meter').createGhMeter();
setInterval(() => { const l = ghMeter.report(); if (l) flog(l); }, 10 * 60e3).unref();

// Append-only diagnostic log so failures (worktree setup, git, PR, crashes) leave a
// readable trail on disk instead of vanishing into a truncated toast. Path is printed
// on startup; open it from any worktree's "Setup failed" menu too.
// Memory of every process the app runs, in MB, for the log: what was growing before a death is the whole clue.
function memorySummary() {
  try { const out = {}; for (const p of app.getAppMetrics()) { const k = p.type === 'Tab' ? 'renderer' : p.type.toLowerCase(); out[k + (out[k] ? p.pid : '')] = Math.round(p.memory.privateBytes / 1024); } out.mainHeap = Math.round(process.memoryUsage().heapUsed / 1048576); return out; } catch (e) { return { err: String(e) }; }
}
const LOG_ROTATE_BYTES = 5 * 1024 * 1024; // overlord.log grew without bound (a line per status change)
let _flogN = 0;
function flog(...args) {
  const msg = args.map(a => (typeof a === 'string' ? a : (a && a.stack) || JSON.stringify(a))).join(' ');
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  if (++_flogN % 200 === 0) { try { if (fs.statSync(LOG_FILE).size > LOG_ROTATE_BYTES) fs.renameSync(LOG_FILE, LOG_FILE + '.1'); } catch {} }
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.appendFileSync(LOG_FILE, line); } catch {}
  try { process.stdout.write(line); } catch {}
}
// Why the app went down. Every path that quits says so first; an agent's shell command that names a process
// killer is written down as it starts, so a run that ends with no quit line still shows who was doing what.
// RUN_MARK lives while the app runs: finding it at start means the last run was killed or crashed.
let quitWhy = null;
// The native crash dump (Electron's own, kept on disk, never uploaded): a hard crash leaves no JS trace at all.
try { require('electron').crashReporter.start({ uploadToServer: false }); } catch {}
// Each agent-browser call is written down before it runs (synchronously, so it survives a crash it causes).
function loggedActions(id, actions) {
  if (!actions) return actions;
  const a = agents.get(id), who = `agent ${id} "${String((a && a.title) || '').slice(0, 40)}"`;
  return new Proxy(actions, { get: (t, k) => typeof t[k] !== 'function' ? t[k] : (...args) => {
    flog(`${who} browser.${String(k)} ${JSON.stringify(args).slice(0, 160)}`);
    return t[k](...args);
  } });
}
function quitBecause(why) { quitWhy = why; flog('quit asked: ' + why); }
const RUN_MARK = path.join(STATE_DIR, 'running.mark');
const KILLER_RE = /taskkill|Stop-Process|\bpkill\b|\bkillall\b|\bkill\s+-?\d|process\.kill|wmic\s+process|port\.js\s+kill|Stop-Computer|Restart-Computer|\bshutdown\b|electron\.exe|overlord\.exe/i;
function noteShell(id, a, tn, inp) {
  const cmd = (tn === 'Bash' || tn === 'PowerShell') && inp && typeof inp.command === 'string' ? inp.command : '';
  if (cmd && KILLER_RE.test(cmd)) flog(`agent ${id} "${String(a.title || '').slice(0, 40)}" ran a process command: ${cmd.replace(/\s+/g, ' ').slice(0, 400)}`);
}
try {
  if (!process.env.OVERLORD_STATE_DIR) {
    if (fs.existsSync(RUN_MARK)) flog(`previous run (${fs.readFileSync(RUN_MARK, 'utf8')}) ended without quitting: killed, crashed or the machine went down. Look above for "ran a process command", "quit asked" and the last "browser." lines; a native crash leaves a dump in ${(() => { try { return app.getPath("crashDumps"); } catch { return "the crashDumps folder"; } })()}.`);
    fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(RUN_MARK, `pid ${process.pid}, started ${new Date().toISOString()}`);
  }
} catch {}
process.on('exit', (code) => { flog(`exit code=${code} why=${quitWhy || 'none recorded'}`); if (!process.env.OVERLORD_STATE_DIR) { try { fs.rmSync(RUN_MARK, { force: true }); } catch {} } });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => { quitBecause('signal ' + sig + ' from outside the app'); app.quit(); });
process.on('uncaughtException', (e) => flog('uncaughtException:', e));
process.on('unhandledRejection', (e) => flog('unhandledRejection:', e));
// Freeze trail: the main loop held up 300ms+ (the window's own long tasks come in as perfLog).
{ let t = Date.now(); setInterval(() => { const lag = Date.now() - t - 100; t = Date.now(); if (lag > 300) flog(`main stalled ${lag}ms agents=${agents.size}`); }, 100).unref(); }
try { require('./stall-prof').startStallProfiler(flog); } catch (e) { flog('stall profiler: ' + e.message); } // temporary: names what a stall ran

let mainWindow = null;
// Nobody can see the window (minimized, hidden to tray): background ticks that only feed the
// screen — stats fallback, PR/CI watch, port probes — skip, and catch up on the first tick after.
const appQuiet = () => { try { return !!mainWindow && !mainWindow.isDestroyed() && (mainWindow.isMinimized() || !mainWindow.isVisible()); } catch { return false; } };
let browserRegistry = null;
let browserLogins = null; const { createLogins, wireLogins } = require('./browser/logins');
let browserCaptureHost = null; // its hidden window would keep the app alive after the main window closes
let mcpServer = null;
let preview = null;
let docs = null; // markdown documents (docs-main.js)
let termPane = null; // Terminals pane: dev-script windows as tabs (term-pane.js)
// Agent terminals live in pty-host.js, a process of their own, so an app restart
// doesn't kill the Claude sessions inside them. Until it's connected (or if it
// can't start) agents fall back to in-process ptys, which die with the app.
const _ptyPipe = pipePathFor(STATE_DIR);
const ptyHost = createPtyClient({ pipePath: _ptyPipe, launchHost: hostLauncher(path.join(__dirname, 'pty-host.js'), _ptyPipe) });
let _ptyHostReady = Promise.resolve(false);
const agentPty = () => (ptyHost.connected ? ptyHost : pty);
let _restarting = false; // an app restart, not a close: every agent stays alive in the host

// CLI flags binding one agent to its own embedded browser, and denying the
// Chrome-extension MCP server that relays to whatever machine has the extension
// paired. Never throws: a failure here degrades to "this agent spawns without a
// browser", it must never block agent creation.
// browser:false is the app-quit detached spawn — the MCP port dies with the app,
// but the deny rule still has to travel with it.
// A question's full input, saved by the agent's AskUserQuestion hook (mcp/agent-config.js): the chat's card reads its
// previews from it while the question is open (the transcript has it only once answered).
const askWatched = new Set();
function watchAsk(id) {
  if (askWatched.has(id)) return; askWatched.add(id);
  const file = askFile(id), dir = path.dirname(file);
  try {
    fs.watch(dir, (_ev, name) => {
      if (name !== 'ask.json') return;
      let input; try { input = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
      const a = agents.get(id); if (!a) return;
      a.askInput = input; send({ type: 'askInput', id, input });
    }).on('error', function () { this.close(); askWatched.delete(id); }); // the folder went with the agent: an uncaught EPERM otherwise
  } catch {}
}
function agentClaudeFlags(id, { browser = true, cwd = null } = {}) {
  setImmediate(() => watchAsk(id)); // the config folder exists once the flags below are written
  try {
    if (!browser) return settingsFlags(id);
    if (!mcpServer || !mcpServer.port()) {
      console.log(`[Overlord] Browser MCP not ready for agent ${id} — spawning with deny rule only`);
      return settingsFlags(id);
    }
    // A feature agent's edits in a repo's main checkout are redirected into the feature's worktree there (onFeatureEdit).
    const editHook = !!(cwd && findWorktree(cwd) && findWorktree(cwd).feature);
    return writeAgentConfig({ id, port: mcpServer.port(), token: mcpServer.mintToken(id), editHook }).flags;
  } catch (e) {
    console.log(`[Overlord] Browser config failed for agent ${id}: ${e.message}`);
    return '';
  }
}
// Remote Control: the session shows in the Claude mobile app / claude.ai/code. A new chat
// gets no name, so the CLI titles it from the first message. A resume registers a new
// remote session that the CLI names "<host>-adj-noun" and never retitles, so it gets the
// agent's title. The flag takes an optional value, so it goes right after `claude`, where
// the next token is always another flag, never the prompt. cmd.exe line: no quotes/%^&|<>!.
// force: this one chat is remote-controllable although the Settings toggle is off (the composer's "Remote control").
function claudeBin(name, force) {
  if (settings.remoteControl === false && !force) return 'claude';
  const n = String(name || '').replace(/["%^&|<>!\r\n]/g, '').trim().slice(0, 80);
  return n ? `claude --remote-control "${n}"` : 'claude --remote-control';
}
// The toggle also reaches running agents: type /remote-control into each idle one with an
// empty input line, then answer the menu it opens. Off→on shows an "Enable Remote Control"
// confirm (Enter); a connected session shows Disconnect / Show QR / Continue with Continue
// selected (Up Up Enter). Esc when it's already in the wanted state. A busy agent is
// retried by the interval once its turn ends.
function syncRemoteControl() {
  const want = settings.remoteControl !== false;
  for (const [id, a] of agents) {
    const t = terminals.get(id);
    if (!t || a.rc === want || (a.rcForce && !want) || a._rcSyncing || !a.claudeReady || !a.isWaiting || a.crashed || inputBuffers.get(id)) continue;
    a._rcSyncing = true;
    try { t.write('/remote-control\r'); } catch { a._rcSyncing = false; continue; }
    setTimeout(() => {
      const tail = termBufText(id).slice(-6000).replace(/\x1b\[[0-9;?]*[a-zA-Z]|\s+/g, '');
      const isOn = tail.lastIndexOf('Disconnectthissession') > tail.lastIndexOf('EnableRemoteControl');
      const keys = isOn === want ? '\x1b' : want ? '\r' : '\x1b[A\x1b[A';
      try { t.write(keys); if (keys.startsWith('\x1b[A')) setTimeout(() => { try { t.write('\r'); } catch {} }, 400); } catch {}
      setTimeout(() => { a.rc = want; a.rcTitle = undefined; a._rcSyncing = false; }, 1000); // a new remote session: syncRemoteTitle names it
    }, 1500);
  }
}
// The remote session (Claude app / claude.ai/code) keeps the CLI's own name: "<host>-adj-noun"
// when Remote Control was switched on mid-chat, or the first prompt. Only /rename retitles it,
// so type /rename <Overlord's title> into an idle agent whenever the two differ. The CLI then
// writes a custom-title equal to the ai-title, which readSessionTitle doesn't count as custom.
function syncRemoteTitle() {
  for (const [id, a] of agents) {
    const t = terminals.get(id);
    const title = String(a.title || '').replace(/[\r\n]/g, ' ').trim();
    if (!t || !a.rc || !title || a.rcTitle === title || a._rcSyncing || !a.claudeReady || !a.isWaiting || a.permSent || a.ptyPerm || a.crashed || inputBuffers.get(id)) continue;
    try { t.write(`/rename ${title}\r`); a.rcTitle = title; } catch {}
  }
}
setInterval(() => { syncRemoteControl(); syncRemoteTitle(); }, 5000);
const agents = new Map();
const terminals = new Map();
// The size the renderer last asked for, per agent. A respawned pty (resume, crash
// restart) starts at 120x30; without re-applying this the agent keeps drawing for
// 120 columns inside a wider xterm and the terminal looks broken until the next
// resize happens to change the size. Self-check: term-size-core.test.js
const lastTermSize = new Map();
let lastAnyTermSize = null; // the most recent size any terminal asked for: what a brand-new agent's pty should start at
function spawnSize(id) { const sz = lastTermSize.get(id) || lastAnyTermSize; return sz && sz.cols > 0 && sz.rows > 0 ? { cols: sz.cols, rows: sz.rows } : { cols: 120, rows: 30 }; }
function applyLastTermSize(id, proc) { const sz = lastTermSize.get(id); if (sz && sz.cols > 0 && sz.rows > 0) { try { proc.resize(sz.cols, sz.rows); } catch {} } }
const watchers = new Map();
const polls = new Map();
const permTimers = new Map();
const serverPorts = new Map(); // agentId -> Map(port -> url)
const serverPortAt = new Map(); // 'agentId:port' -> when it was announced; a probe leaves a port alone for its first 30 s
const externalServers = new Map(); // worktree path -> { port, url }: something listens on its port without a pty of ours (started outside, or outlived a restart)
function portListening(port) { return new Promise(res => { let done = false; const fin = v => { if (done) return; done = true; try { sock.destroy(); } catch {} res(v); }; const sock = net.connect({ port, host: '127.0.0.1' }); sock.setTimeout(800); sock.once('connect', () => fin(true)); sock.once('error', () => fin(false)); sock.once('timeout', () => fin(false)); }); }
// The truth check, every 20 s: a worktree port that answers shows as running, one that goes quiet shows as not running;
// an agent's remembered port that no longer answers is dropped from the roster and the island.
// The listening process's command line, to tell whose server holds a worktree's port (Windows; elsewhere: unknown).
function portOwnerCmd(port) {
  if (process.platform !== 'win32') return Promise.resolve('');
  return new Promise((resolve) => execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true, timeout: 10000 }, (e, out) => {
    const line = !e && String(out).split(/\r?\n/).find((l) => l.includes(`:${port} `) && l.includes('LISTENING'));
    const pid = line && line.trim().split(/\s+/).pop();
    if (!pid) return resolve('');
    execFile('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`], { windowsHide: true, timeout: 15000 }, (e2, cmd) => resolve(e2 ? '' : String(cmd).trim()));
  }));
}
const portOwnedElsewhere = async (w) => wtPorts.ownedElsewhere(await portOwnerCmd(w.port), w.path, [wt.WT_ROOT, ...(settings.worktrees || []).map((x) => x.path)]);
let probeBusy = false;
async function probeServers() {
  if (probeBusy || appQuiet()) return; probeBusy = true;
  try {
    for (const w of settings.worktrees || []) {
      if (!w.path || !w.port || devServers.has(w.path)) continue;
      const up = await portListening(w.port), known = externalServers.get(w.path);
      if (up && !known && (await portOwnedElsewhere(w))) continue; // another worktree's server on this port: not this card's
      if (up && !known) { const cfg = projectConfig(w.repo); const url = fillPort((cfg && cfg.urlTemplate) || 'http://localhost:{port}', w.port); externalServers.set(w.path, { port: w.port, url }); send({ type: 'wtServer', path: w.path, running: true, port: w.port, url }); }
      else if (!up && known) { externalServers.delete(w.path); send({ type: 'wtServer', path: w.path, running: false }); }
    }
    for (const [id, ports] of [...serverPorts]) {
      for (const port of [...ports.keys()]) {
        if (Date.now() - (serverPortAt.get(id + ':' + port) || 0) < 30000) continue;
        if (await portListening(port)) continue;
        ports.delete(port); serverPortAt.delete(id + ':' + port); send({ type: 'serverRemoved', id, port });
      }
      if (!ports.size) serverPorts.delete(id);
    }
    // An open pane whose local server stopped shuts, as Claude's preview does when its server stops.
    for (const [id, ag] of agents) {
      const port = localPort(ag.pageUrl);
      if (!port || !browserRegistry || !browserRegistry.has(id) || await portListening(port)) continue;
      await new Promise(r => setTimeout(r, 3000)); // a dev server restarting (vite, nodemon) is back within a blink
      if (browserRegistry.has(id) && localPort(ag.pageUrl) === port && !(await portListening(port))) browserRegistry.close(id);
    }
  } catch {}
  probeBusy = false;
}
setTimeout(probeServers, 6000); setInterval(probeServers, 20000);
const knownJsonlFiles = new Map(); // projectDir -> Set<filePath>
const pendingClearAgents = new Set(); // agentIds that recently ran /clear — used to correctly assign new JSONL files
// Terminal output kept for the mobile remote and a renderer-reload replay (last TERM_BUFFER_MAX chars).
// A chunk list, not one string: `s += d; s = s.slice(-MAX)` copied ~2 MB (UTF-16) per pty chunk once an
// agent passed the cap — 30-60 chunks/s on a busy one. Chunks are joined only when the text is read.
const termBuffers = new Map(); // agentId -> { chunks: string[], len }
function termBufAppend(id, d) {
  let b = termBuffers.get(id);
  if (!b) { b = { chunks: [], len: 0 }; termBuffers.set(id, b); }
  b.chunks.push(d); b.len += d.length;
  while (b.chunks.length > 1 && b.len - b.chunks[0].length >= TERM_BUFFER_MAX) b.len -= b.chunks.shift().length;
}
function termBufText(id) {
  const b = termBuffers.get(id);
  if (!b) return '';
  if (b.chunks.length > 1) b.chunks = [b.chunks.join('')];
  if (b.chunks[0].length > TERM_BUFFER_MAX) b.chunks[0] = b.chunks[0].slice(-TERM_BUFFER_MAX);
  b.len = b.chunks[0].length;
  return b.chunks[0];
}
function termBufSet(id, s) { termBuffers.set(id, { chunks: [s], len: s.length }); }
const devServers = new Map(); // worktree path -> { proc, port, url, repo } (per-worktree dev server pty)

// /clear submitted: zero the context bar now. The new JSONL only appears on the next
// prompt, and reassignAgentToFile() (which resets the rest of stats) runs then.
// When an agent's Claude process started: background subagents launched before it died with the old one, so the
// Chat view drops their "running" chips. An adopted pty (Overlord restarted around a live Claude) keeps its old start.
function noteProcStart(id, proc, adopted) {
  if (!proc._at && !adopted) proc._at = Date.now();
  if (proc._at) send({ type: 'procStart', id, at: proc._at });
}
function markClear(id) {
  pendingClearAgents.add(id);
  const a = agents.get(id);
  if (a) { a.stats.ctxTok = 0; send({ type: 'stats', id, stats: a.stats }); }
}
// A submitted line that moves the agent to a different session file. /resume lands in the
// picked chat's existing JSONL — followPrompts() finds it from the next prompt.
function markSessionSwitch(id, line) {
  // "/resume <id>" (the Chat view's session list) names the file: Claude appends to it in place, so no new file
  // shows up to follow. Follow it once Claude has really resumed it (the file grows), reading on from there; the chat
  // reloads its history. Not within 10 s: the CLI never switched, so the agent stays where it is.
  const m = /^\s*\/resume\s+([0-9a-f-]{36})\s*$/i.exec(line || ''), a = agents.get(id);
  const file = m && a && a.jsonlFile && path.join(path.dirname(a.jsonlFile), m[1] + '.jsonl');
  if (file && file !== a.jsonlFile && fs.existsSync(file)) {
    let start = 0; try { start = fs.statSync(file).size; } catch {}
    const t0 = Date.now(), look = setInterval(() => {
      let size = start; try { size = fs.statSync(file).size; } catch {}
      if (!agents.has(id) || Date.now() - t0 > 10000) return clearInterval(look);
      if (size <= start) return;
      clearInterval(look);
      reassignAgentToFile(id, file, size);
      send({ type: 'timelineData', id, events: getFullTimeline(id), reset: true });
    }, 400);
    return;
  }
  if (sessionSwitchKind(line)) markClear(id);
}
// Follow the prompt: remember what was submitted; if it doesn't show up in the agent's
// watched transcript, followPrompts() looks for the file it did land in.
// 2 MB: hooks can inject 100+ KB of context right after a prompt; only user records are parsed.
const FOLLOW_AFTER_MS = 4000, FOLLOW_GIVE_UP_MS = 60000, FOLLOW_TAIL_BYTES = 2 * 1024 * 1024;
function notePrompt(id, text) {
  const a = agents.get(id), key = promptKey(text);
  if (a && key) a.pendingPrompt = { key, at: Date.now() };
}
function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, n = Math.min(bytes, size), buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    return { size, start: size - n, text: buf.toString('utf-8') };
  } finally { fs.closeSync(fd); }
}
// ponytail: only files touched since the submit are read, only their last 64 KB, and only
// for a prompt still missing after 4 s — the normal case costs nothing.
// Files in the agent's project dir touched since `since`, other than its own.
function touchedSince(a, since) {
  const dir = path.dirname(a.jsonlFile), out = [];
  let names = []; try { names = fs.readdirSync(dir); } catch { return out; }
  for (const f of names) {
    if (!f.endsWith('.jsonl')) continue;
    const file = path.join(dir, f);
    if (file === a.jsonlFile) continue;
    try { if (fs.statSync(file).mtimeMs >= since - 2000) out.push(file); } catch {}
  }
  return out;
}
function followPrompts() {
  const now = Date.now();
  for (const [id, a] of agents) {
    // Its watched transcript doesn't exist (a fresh agent that /resumed another chat, before or
    // across an app restart): Claude stamps every record it writes with the process's own
    // session_id — the id Overlord launched it with — so the file carrying it is the agent's.
    // Also when it exists but holds no prompt or reply: a resumed agent with /remote-control on writes only its
    // bridge file (hooks, "remote-control is active") under the launch id, while the chat goes on in the old file.
    if (!a.archived && a._turnFile !== a.jsonlFile && (!a._sidScanAt || now - a._sidScanAt > 15000)) {
      a._sidScanAt = now;
      // ponytail: head re-read every 15 s until the first turn lands, then never again for this file
      if (transcriptKindOf(a.jsonlFile) === 'chat') a._turnFile = a.jsonlFile; // a headless `claude -p` file it was wrongly bound to is not its own
      const stamp = `"session_id":"${a.sessionId}"`;
      const hit = a._turnFile !== a.jsonlFile && touchedSince(a, a.createdAt || 0).find(file => { try { return readTail(file, 64 * 1024).text.includes(stamp); } catch { return false; } }); // the id is on nearly every record
      if (hit) {
        a.pendingPrompt = null;
        console.log(`[Overlord] ${path.basename(hit)} carries agent ${id}'s session id — following it`);
        reassignAgentToFile(id, hit, readTail(hit, 64 * 1024).start);
        send({ type: 'timelineData', id, events: getFullTimeline(id), reset: true }); // the chat drops the empty file's view
        continue;
      }
    }
    const p = a.pendingPrompt;
    if (!p || now - p.at < FOLLOW_AFTER_MS) continue;
    if (now - p.at > FOLLOW_GIVE_UP_MS) { a.pendingPrompt = null; continue; }
    for (const file of touchedSince(a, p.at)) {
      if (ownedByAnother(agents, id, file)) continue;
      let tail; try { tail = readTail(file, FOLLOW_TAIL_BYTES); } catch { continue; }
      if (!linesHavePrompt(tail.text.split('\n'), p.key, p.at)) continue;
      a.pendingPrompt = null;
      console.log(`[Overlord] prompt landed in ${path.basename(file)} — agent ${id} follows it`);
      reassignAgentToFile(id, file, tail.start); // read from the tail, not the whole history
      break;
    }
  }
}
const TERM_BUFFER_MAX = 1_000_000; // ~10k lines — matches xterm scrollback so a reload can restore the whole visible history
const REMOTE_PORT = 7778;
let nextId = 1;

const lastStatusSent = new Map();
const lastStatsSent = new Map(); // agentId -> JSON of the stats last sent, by any path — the 5 s fallback skips unchanged ones
function send(data) {
  if (data.type === 'stats') lastStatsSent.set(data.id, JSON.stringify(data.stats));
  // Status trail: each change of an agent's dot, with the code line that caused it — the
  // evidence for "why does this row show the wrong state" (see ~/.overlord/overlord.log).
  if (data.type === 'status') { const a = agents.get(data.id); if (a) data.bg = busyBgCount(a.bgTasks, a.fullText); } // background shells/agents running: the renderer's quiet-terminal check mustn't call it idle
  if (data.type === 'status' && lastStatusSent.get(data.id) !== data.status) {
    const a = agents.get(data.id);
    flog(`status ${data.id} "${(a?.title || '').slice(0, 30)}" ${lastStatusSent.get(data.id) || '-'} -> ${data.status} tools=${a?.toolIds?.size ?? '?'} bg=${a?.bgTasks?.size ?? 0} at ${(new Error().stack.split('\n')[2] || '').trim().replace(/^at /, '')}`);
    lastStatusSent.set(data.id, data.status);
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('msg', data);
  if (localApi) localApi.publish(data); // the local API's events are the renderer's messages, translated (api-core.js)
  if (SLEEP_TRIGGERS.has(data.type)) queueSaveSweep(); // CPU saving: a turn ended, a tool or dialog cleared → check at once
}
function logToRenderer(...args) {
  const msg = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
  console.log(msg);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('main-log', msg);
}

// What the renderer may see of the settings:
// the ClickUp API token stays in the main process, only its presence is reported.
// The header is 44 CSS px; the window buttons Windows draws over it are device px, so scale them with the UI zoom.
function titleBarOverlay(theme) { return { ...titleBarColors(theme), height: Math.round(44 * (settings.zoom || 100) / 100) }; }
function publicSettings() { const { clickupToken, dictationKey, prCache, actionsCache, apiToken, apiWebhooks, ...rest } = settings; return { ...rest, clickupHasToken: !!clickupToken, dictationHasKey: !!dictationKey }; }
function sendFullState() {
  send({ type: 'settings', settings: publicSettings() });
  sendApiState();
  for (const [p, sv] of devServers) send({ type: 'wtServer', path: p, running: true, port: sv.port, url: sv.url });
  for (const [p, sv] of externalServers) send({ type: 'wtServer', path: p, running: true, port: sv.port, url: sv.url });
  if (lastClickup.fetchedAt || lastClickup.error) send({ type: 'clickupList', ...lastClickup }); // a reloaded renderer gets the raids back at once
  // Last good PR / Actions lists (persisted), so the badges paint at once on launch or reload instead of after the next poll.
  if (settings.prCache) send({ type: 'prList', ...settings.prCache, error: null });
  if (settings.actionsCache) send({ type: 'actionsList', runs: settings.actionsCache, error: null });
  for (const [id, a] of agents) {
    send({ type: 'agentCreated', id, cwd: a.cwd, sessionId: a.sessionId, title: a.title, customName: a.customName || false, createdAt: a.createdAt, agentName: a.agentName, archived: a.archived || false, archivedAt: a.archivedAt || null, account: a.account || null, runAs: (terminals.has(id) && a.runAs) || null, procAt: (terminals.get(id) && terminals.get(id)._at) || null, chatHides: a.chatHides || [] });
    if (a.sleeping) send({ type: 'sleeping', id, on: true });
    if (a.lastPrompt) send({ type: 'prompt', id, text: a.lastPrompt });
    if (a.promptHistory.length) send({ type: 'promptHistory', id, prompts: [...a.promptHistory] });
    if (a.lastText) send({ type: 'preview', id, text: a.lastText });
    if (a.title) send({ type: 'title', id, text: a.title, customName: a.customName || false });
    send({ type: 'status', id, status: shownStatus(a) });
    for (const [tid, st] of a.toolStatuses) {
      send({ type: 'toolStart', id, toolId: tid, status: st, name: a.toolNames.get(tid) });
      const subs = a.subToolIds.get(tid);
      const names = a.subToolNames.get(tid);
      if (subs && names) { for (const stid of subs) { const sn = names.get(stid) || ''; send({ type: 'subToolStart', id, parentToolId: tid, toolId: stid, status: fmtTool(sn, {}), name: sn }); } }
    }
    send({ type: 'stats', id, stats: a.stats });
    // Replay buffered terminal output so a renderer reload (Ctrl+Shift+R) restores scrollback
    // instead of showing a blank terminal. Renderer's termData handler lazily builds the xterm.
    const tbuf = termBufText(id);
    if (tbuf) send({ type: 'termData', id, data: tbuf });
    const ports = serverPorts.get(id);
    if (ports) { for (const [port, url] of ports) send({ type: 'serverDetected', id, port, url }); }
    if (a.cronCount > 0) send({ type: 'looping', id, active: true, count: a.cronCount });
    if (a.compacting) send({ type: 'compacting', id, active: true });
  }
  if (lastUsage) send({ type: 'usage', usage: lastUsage });
  if (lastUsageCost) send({ type: 'usageCost', cost: lastUsageCost, tokens: lastUsageTokens, shares: lastUsageShares });
  send({ type: 'accountInfo', ...getCurrentAccountInfo() });
  if (remoteServer) sendPeersState(); // only meaningful once the server picked its port
  // Replay peer messages still awaiting approval so a renderer reload keeps them visible
  for (const [aid, q] of peerApprovalQueue) {
    for (const env of q) send({ type: 'peerMsgPending', id: aid, msgId: env.id, fromPeer: env.fromPeer, fromAgent: env.fromAgent, fromUser: env.fromUser, text: env.text });
  }
  fetchUsage();
}

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
function claudeDir(projectPath) {
  return path.join(PROJECTS_DIR, projectPath.replace(/[^a-zA-Z0-9]/g, '-'));
}

// All process cleanup is async — sync wmic/taskkill calls used to block the main
// process (and the whole UI) for seconds per call. wmic is also removed on newer
// Windows 11 builds, so process lookup goes through PowerShell CIM instead.
function killProcessTreeAsync(pid) {
  if (!pid) return Promise.resolve();
  return new Promise(resolve => {
    if (process.platform === 'win32') {
      exec(`taskkill /PID ${pid} /T /F`, { windowsHide: true }, () => resolve());
    } else {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      resolve();
    }
  });
}

// pid → start time (ms). One PowerShell spawn for all pids; missing/failed → absent.
function processStartTimes(pids) {
  const ids = pids.filter(Boolean);
  if (!ids.length || process.platform !== 'win32') return Promise.resolve(new Map());
  const ps = `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { $_.Id.ToString() + '|' + $_.StartTime.ToUniversalTime().ToString('o') }`;
  return new Promise(resolve => execFile('powershell', ['-NoProfile', '-Command', ps], { timeout: 20000, windowsHide: true }, (err, out) => {
    const m = new Map();
    for (const line of String(out || '').split(/[\r\n]+/)) { const [pid, t] = line.split('|'); const ms = Date.parse(t); if (pid && ms) m.set(+pid, ms); }
    resolve(m);
  }));
}

// One process-table scan, then kill every PID whose command line contains any of
// the given substrings. Batching N session ids into one scan matters on restore:
// one PowerShell spawn instead of N wmic spawns.
function killProcessesByCmdline(substrings) {
  const subs = (substrings || []).filter(Boolean);
  if (!subs.length) return Promise.resolve();
  return new Promise(resolve => {
    if (process.platform === 'win32') {
      const ps = "Get-CimInstance Win32_Process | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.CommandLine }";
      execFile('powershell', ['-NoProfile', '-Command', ps], { timeout: 20000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out) => {
        if (err || !out) return resolve();
        const kills = [];
        for (const line of out.split(/[\r\n]+/)) {
          const sep = line.indexOf('|');
          if (sep < 1) continue;
          const pid = parseInt(line.slice(0, sep), 10);
          const cmdline = line.slice(sep + 1);
          if (!pid || pid === process.pid) continue;
          if (subs.some(s => cmdline.includes(s))) {
            kills.push(new Promise(r => exec(`taskkill /PID ${pid} /F`, { windowsHide: true }, () => r())));
          }
        }
        Promise.all(kills).then(() => resolve());
      });
    } else {
      Promise.all(subs.map(s => new Promise(r => exec(`pkill -f "${s}"`, () => r())))).then(() => resolve());
    }
  });
}

// ── Performance popover: per-agent memory/CPU ──────────
// One CIM scan of every process; perf-core.js walks each agent's tree from its shell pid.
// ponytail: a PowerShell spawn per sample (~0.5s CPU) — fine at the popover's 5s poll,
// swap for a native module if it ever needs to run continuously.
const { parseProcLines, agentUsage } = require('./perf-core');
const PERF_PS = "Get-CimInstance Win32_Process | ForEach-Object { '' + $_.ProcessId + '|' + $_.ParentProcessId + '|' + $_.WorkingSetSize + '|' + ($_.KernelModeTime + $_.UserModeTime) + '|' + $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }) + '|' + $_.Name + '|' + $_.CommandLine }";
let perfPrev = null, perfPrevAt = 0, perfBusy = false;
function samplePerf() {
  if (process.platform !== 'win32') { send({ type: 'perfUsage', error: 'Windows only for now' }); return; }
  if (perfBusy) return;
  perfBusy = true;
  execFile('powershell', ['-NoProfile', '-Command', PERF_PS], { timeout: 20000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, out) => {
    perfBusy = false;
    if (err || !out) { send({ type: 'perfUsage', error: 'Process scan failed' }); return; }
    const now = Date.now();
    // A stale baseline (popover closed a while) would average CPU over minutes — restart it.
    const prev = now - perfPrevAt < 30000 ? perfPrev : null;
    const roots = [...terminals].map(([id, t]) => ({ id, pid: t && t.pid })).filter(r => r.pid);
    const { rows, cpuByPid } = agentUsage(parseProcLines(out), roots, prev, now - perfPrevAt, os.cpus().length);
    perfPrev = cpuByPid; perfPrevAt = now;
    for (const r of rows) for (const g of r.top) g.cmd = (g.cmd || '').slice(0, 300);
    let appMem = 0;
    try { for (const m of app.getAppMetrics()) appMem += m.memory.workingSetSize * 1024; } catch {}
    send({ type: 'perfUsage', rows, total: os.totalmem(), free: os.freemem(), appMem });
  });
}

function killSessionProcessesAsync(sessionId) {
  if (!sessionId) return Promise.resolve();
  return stopDaemonJobs([sessionId]).then(() => killProcessesByCmdline([sessionId]));
}

// Sessions Claude Code's daemon still runs as background jobs get `claude stop` before
// Overlord runs them: killing the daemon's worker by pid just makes it respawn one, and
// Overlord's --resume then runs alongside it (two copies, double the usage).
const DAEMON_JOBS_DIR = path.join(os.homedir(), '.claude', 'jobs');
function stopDaemonJobs(sessionIds) {
  const shorts = sessionIds.map(s => unsettledJobFor(DAEMON_JOBS_DIR, s)).filter(Boolean);
  return Promise.all(shorts.map(short => new Promise(res => {
    flog(`[Overlord] stopping Claude Code background job ${short} so only Overlord runs that session`);
    exec(`claude stop ${short}`, { timeout: 30000, windowsHide: true }, (err) => {
      if (err) flog(`[Overlord] claude stop ${short} failed: ${err.message}`);
      res();
    });
  })));
}

// ── Server URL detection ──────────────────────────────
// Scans tool output (JSONL) and raw terminal stream for localhost URLs.
function scanForServers(id, text) {
  if (!text || typeof text !== 'string') return;
  let match;
  SERVER_URL_RE.lastIndex = 0;
  while ((match = SERVER_URL_RE.exec(text)) !== null) {
    const url = match[0];
    const port = parseInt(match[1], 10);
    if (port < 1024 || port > 65535) continue;
    let ports = serverPorts.get(id);
    if (!ports) { ports = new Map(); serverPorts.set(id, ports); }
    if (!ports.has(port)) {
      const normalUrl = `http://localhost:${port}`;
      ports.set(port, normalUrl); serverPortAt.set(id + ':' + port, Date.now());
      console.log(`[Overlord] Server detected for agent ${id}: ${normalUrl}`);
      send({ type: 'serverDetected', id, port, url: normalUrl });
      // Point this agent's own browser at its dev server — once something asks for that browser.
      // Creating it here gave every agent that ever started a dev server a hidden Chromium renderer
      // running the dev app (HMR socket and all, ~100-300 MB) for the agent's whole life.
      if (browserRegistry) browserRegistry.prime(id, normalUrl);
    }
  }
}

function killPortProcess(port) {
  try {
    if (process.platform === 'win32') {
      const out = execSync(`netstat -ano | findstr LISTENING | findstr :${port}`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
      const pids = new Set();
      for (const line of out.split('\n')) {
        const m = line.trim().match(/:(\d+)\s.*LISTENING\s+(\d+)/);
        if (m && parseInt(m[1]) === port) pids.add(parseInt(m[2]));
      }
      for (const pid of pids) { try { execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' }); } catch {} }
    } else {
      execSync(`lsof -ti tcp:${port} | xargs kill -9`, { stdio: 'ignore' });
    }
  } catch {}
}

function clearServers(id) {
  const ports = serverPorts.get(id);
  if (ports && ports.size > 0) {
    serverPorts.delete(id);
    send({ type: 'serversClear', id });
  }
}


// Inline ghost-text autocomplete: complete the partial prompt the user is
// typing into a live agent's terminal. Replies with a `ghost` message the
// renderer overlays. Silent (empty suggestion) on no creds / error / timeout.
async function ghostComplete(id, reqId, prefix, context) {
  const auth = anthropicAuthHeaders();
  const reply = (suggestion) => send({ type: 'ghost', id, reqId, suggestion });
  if (!auth || !prefix) return reply('');
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 2500);
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: TITLE_MODEL, max_tokens: 48,
        system: 'You are an inline autocomplete for prompts a developer types to a coding agent (Claude Code). Given the recent terminal output and the current partial line, output ONLY the text that should continue the current line after the cursor. No quotes, no explanation, one line, at most ~12 words. If you cannot confidently continue, output nothing.',
        messages: [{ role: 'user', content: `Recent terminal output:\n${context || '(none)'}\n\nCurrent line so far:\n${prefix}\n\nContinuation:` }],
      }),
    });
    clearTimeout(to);
    if (!resp.ok) return reply('');
    const data = await resp.json();
    reply(data.content?.[0]?.text || '');
  } catch { reply(''); }
}

// Chat view: when the CLI drew no suggestion after a turn, guess the user's next message from the last exchange.
// Replies `nextSuggest` with '' on no creds / error / timeout / no confident guess.
async function suggestNext({ id, key, prompt, reply }) {
  const auth = anthropicAuthHeaders();
  const done = (text) => {
    let t = String(text || '').trim().split('\n')[0].replace(/^["']|["']$/g, '').slice(0, 120);
    if (t === '-' || /\b(predict|the agent|the user|more context|next message)\b/i.test(t)) t = ''; // Haiku talking about the task, not a message
    send({ type: 'nextSuggest', id, key, text: t });
  };
  if (!auth || !reply) return done('');
  try {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, signal: AbortSignal.timeout(6000),
      body: JSON.stringify({
        model: TITLE_MODEL, max_tokens: 40,
        system: 'You predict the next message a developer will send to their coding agent (Claude Code). Output ONLY that message: short, in the user\'s voice, at most ~10 words, no quotes. If the agent asked a question, answer it the way the user most likely would (e.g. "yes, push"). If there is no likely next message (e.g. the agent just reported it is done and asked nothing), output exactly: -  Never explain, never comment on the task or ask for context.',
        messages: [{ role: 'user', content: `User's last message:\n${String(prompt || '').slice(-1500)}\n\nAgent's reply:\n${String(reply).slice(-4000)}\n\nUser's next message:` }],
      }),
    });
    done(resp.ok ? (await resp.json()).content?.[0]?.text : '');
  } catch { done(''); }
}

// Check if text is a system/internal message rather than a real user prompt
const SYSTEM_MSG_RE = /^<(?:command-name|local-command|system-reminder|task-notification|user-prompt-submit-hook|antml:)/;
// A transcript line that means the turn moved on (the user answered, a tool finished, the model spoke)
function movesTurn(line) { try { return /^(assistant|user|progress)$/.test(JSON.parse(line).type); } catch { return false; } }
// Claude's input box is up. Spaces arrive as cursor moves, so the stripped text has none;
// in bypass mode the footer shows "shift+tab to cycle" instead of "? for shortcuts".
const CLAUDE_READY_RE = new RegExp(String.raw`Welcome back|Try\s*["']|` + require('./chat-core').INPUT_BOX_RE.source); // a resumed CLI has no "Try" hint, and a narrow one only its mode line
function isSystemMessage(text) { return SYSTEM_MSG_RE.test(text.trim()); }
// Claude Code appends reminder-only user records while idle (e.g. after /rename) — not a turn start
function isReminderOnly(text) { return text.trim().startsWith('<system-reminder>'); }

function getLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}

// ── WebSocket protocol (minimal, text frames only) ──
function wsHandshake(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return null; }
  // RFC 6455 magic GUID — clients validate Sec-WebSocket-Accept against this
  // exact constant; anything else fails the browser handshake.
  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  return socket;
}

function wsEncodeFrame(text) {
  const data = Buffer.from(text, 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  return Buffer.concat([header, data]);
}

function wsDecodeFrame(buffer) {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let payloadLen = buffer[1] & 0x7f;
  let offset = 2;
  if (payloadLen === 126) {
    if (buffer.length < 4) return null;
    payloadLen = buffer.readUInt16BE(2);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buffer.length < 10) return null;
    payloadLen = Number(buffer.readUInt32BE(6));
    offset = 10;
  }
  const maskLen = masked ? 4 : 0;
  const totalLen = offset + maskLen + payloadLen;
  if (buffer.length < totalLen) return null;
  let payload;
  if (masked) {
    const mask = buffer.slice(offset, offset + 4);
    payload = Buffer.alloc(payloadLen);
    for (let i = 0; i < payloadLen; i++) {
      payload[i] = buffer[offset + 4 + i] ^ mask[i % 4];
    }
  } else {
    payload = buffer.slice(offset, offset + payloadLen);
  }
  return { opcode, data: payload.toString('utf8'), totalLen };
}

function setPrompt(id, a, text) {
  // Skip system/internal messages — they're not real user prompts
  if (isSystemMessage(text)) return;
  text = String(text).replace(/<\/?pasted_content(?:\s+id="[^"]*")?>\n?/g, '').trim(); // a long paste's wrapper isn't part of it
  a.lastPrompt = text.length > PREVIEW_MAX ? text.slice(0, PREVIEW_MAX) + '\u2026' : text;
  const brief = text.length > PROMPT_BRIEF_MAX ? text.slice(0, PROMPT_BRIEF_MAX) : text;
  a.promptHistory.push(brief);
  if (a.promptHistory.length > PROMPT_HISTORY_MAX) a.promptHistory.shift();
  send({ type: 'prompt', id, text: a.lastPrompt });
  send({ type: 'promptHistory', id, prompts: [...a.promptHistory] });
}

// ── Spinner text extraction from raw PTY data ──────────
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]|\x1b[78]|\x1b\[\?[0-9;]*[hl]/g;
const spinnerDebounce = new Map();
// A question or permission dialog on the agent's screen — a sub-agent's tool, or a dangerous command
// under bypassPermissions — never reaches the parent's transcript. Live output only (the
// reattach replay isn't scanned). It clears when you answer in that terminal or the turn moves.
const PTY_PERM_TOOL = 'pty-permission';
function watchScreen(id, d) {
  const a = agents.get(id); if (!a) return;
  const text = d.replace(ANSI_RE, '');
  // Live turn timer on screen: the turn is running even if the transcript is quiet (a long
  // tool call is written only once the model finishes generating it) — the watchdog waits.
  if (liveTurnIn(text)) a.liveTurnAt = Date.now();
  a._screenTail = ((a._screenTail || '') + text).slice(-3000); // kept while flagged too: readLines asks if the dialog is still up
  if (a.ptyPerm) return;
  // Judge the screen, not the stream: a /resume or resize redraw replays old dialogs. Check every
  // 0.4 s while output flows; a dialog counts when two checks in a row see it at the bottom.
  if (!a._screenTimer) a._screenTimer = setTimeout(() => flagDialog(id), 400);
}
function flagDialog(id) {
  const a = agents.get(id); if (!a) return;
  a._screenTimer = null;
  if (a.ptyPerm) return;
  const kind = dialogAtEnd(a._screenTail);
  const confirmed = kind && a._dialogSeen === kind;
  a._dialogSeen = kind;
  if (kind && !confirmed) a._screenTimer = setTimeout(() => flagDialog(id), 400); // look again even if output stopped
  if (!confirmed) return;
  const ask = kind === 'ask';
  a._dialogSeen = null;
  a.ptyPerm = kind; a.permSent = true;
  showPtyPerm(id, a);
  notifyPermission(id, a);
}
// The flagged dialog as a waiting tool in the renderer (again after a toolsClear wiped it).
function showPtyPerm(id, a) {
  const ask = a.ptyPerm === 'ask';
  send({ type: 'toolStart', id, toolId: PTY_PERM_TOOL, status: ask ? 'Waiting for your answer' : 'Waiting for your permission', name: ask ? 'AskUserQuestion' : 'Permission' });
  send({ type: 'perm', id, ask });
}
// A flagged screen dialog the transcript moved past: cleared once it is gone from the bottom of the screen.
function recheckPtyPerm(id) {
  const a = agents.get(id); if (!a || a._ptyRecheck) return;
  a._ptyRecheck = setTimeout(() => {
    a._ptyRecheck = null;
    if (!a.ptyPerm) return;
    if (dialogAtEnd(a._screenTail)) return recheckPtyPerm(id);
    clearPtyPerm(id, a);
    if (a.permSent) { a.permSent = false; send({ type: 'permClear', id }); }
  }, 1500);
}
function clearPtyPerm(id, a) {
  if (!a?.ptyPerm) return;
  a.ptyPerm = false; a._screenTail = '';
  send({ type: 'toolDone', id, toolId: PTY_PERM_TOOL });
}
function extractSpinnerText(id, data) {
  const stripped = data.replace(ANSI_RE, '');
  const parts = stripped.split(/[\r\n]/);
  for (let i = parts.length - 1; i >= 0; i--) {
    const t = parts[i].trim();
    if (!t || t.length < 3 || t.length > 120) continue;
    const cp = t.codePointAt(0);
    // Braille spinner chars (U+2800-U+28FF), * prefix, or ✻ (U+273B) / ❯ (U+276F)
    if ((cp >= 0x2800 && cp <= 0x28FF) || t[0] === '*' || cp === 0x273B || cp === 0x276F) {
      let text = t.replace(/^.\s*/, '').trim();
      if (text && text.length > 1) {
        // Completion messages like "Sautéed for 36s" or "Cooked for 2m 44s" mean the turn is done — clear spinner
        if (timelineCore.spinnerDone(text)) {
          const a = agents.get(id);
          if (a) {
            if (a.spinnerText) { a.spinnerText = ''; send({ type: 'spinnerText', id, text: '' }); }
            // No status flip here: Claude repaints old "done" lines on resize/reattach, so a
            // mid-turn agent would read as done. turn_duration + the status watchdog decide.
          }
          return;
        }
        // The CLI repaints only the shimmering letters of its verb, so a chunk can hold a fragment ("ai"). A whole
        // spinner line is "Verb…" alone or before its "(1m 4s · esc to interrupt)"; anything else is a partial repaint, or
        // a "* bullet…" in the reply.
        if (!/^\p{Lu}[^…]{0,40}…(\s*\(|\s*$)/u.test(text)) return;
        if (t[0] === '*' && !/…\s*\(/.test(text)) return; // a "*" line without its timer is a Markdown bullet
        text = text.replace(/\s*\(.*$/, ''); // just the verb: Overlord draws its own elapsed time and token count
        const a = agents.get(id);
        if (a && a.spinnerText !== text) {
          a.spinnerText = text;
          // Don't flip waiting→active from spinner text alone — JSONL tool_use events are authoritative
          clearTimeout(spinnerDebounce.get(id));
          spinnerDebounce.set(id, setTimeout(() => {
            spinnerDebounce.delete(id);
            send({ type: 'spinnerText', id, text });
          }, SPINNER_DEBOUNCE_MS));
        }
        return;
      }
    }
  }
}

function fmtTool(name, input) {
  const b = (p) => typeof p === 'string' ? path.basename(p) : '';
  switch (name) {
    case 'Read': return `Reading ${b(input.file_path)}`;
    case 'Edit': return `Editing ${b(input.file_path)}`;
    case 'Write': return `Writing ${b(input.file_path)}`;
    case 'Bash': { const c = input.command || ''; return `Running: ${c.length > 30 ? c.slice(0, 30) + '\u2026' : c}`; }
    case 'Glob': return 'Searching files';
    case 'Grep': return 'Searching code';
    case 'WebFetch': return 'Fetching web content';
    case 'WebSearch': return 'Searching the web';
    case 'Task': case 'Agent': { const d = typeof input.description === 'string' ? input.description : ''; return d ? `Subtask: ${d.length > 40 ? d.slice(0, 40) + '\u2026' : d}` : 'Running subtask'; }
    case 'AskUserQuestion': return 'Waiting for your answer';
    case 'CronCreate': { const p = typeof input.prompt === 'string' ? input.prompt : ''; return p ? `Scheduling: ${p.length > 40 ? p.slice(0, 40) + '\u2026' : p}` : 'Scheduling loop'; }
    case 'CronDelete': return 'Stopping loop';
    case 'CronList': return 'Listing loops';
    default: return `Using ${name}`;
  }
}

// ── Timeline parsing ──────────────────────────────────
let timelineAgentId = null;
const TIMELINE_MAX_EVENTS = 1000;
const parseLineForTimeline = (line) => timelineCore.parseLineForTimeline(line, fmtTool, isSystemMessage);

// The Chat view's mic: the page records a take and sends it here as a 16 kHz WAV; whisper.js turns it into text,
// which goes back as a 'dictation' message for the take's id. 'dictateSetup' installs the engine the first time (the
// mic shows its progress) and loads it, so the take after is quick; 'dictateWarm' reloads it as each take starts (it
// unloads after 5 idle minutes). With a cloud key in Settings (settings.dictationKey) takes go there and nothing installs.
const WHISPER_DIR = () => path.join(app.getPath('userData'), 'whisper');
function dictateSetup() {
  const w = require('./whisper');
  if (settings.dictationKey) return send({ type: 'dictation', setup: true, ready: true });
  if (w.installed(WHISPER_DIR())) { send({ type: 'dictation', setup: true, ready: true }); return w.warm(WHISPER_DIR()).catch(() => {}); } // loads while you talk
  w.warm(WHISPER_DIR(), (pct) => send({ type: 'dictation', setup: true, pct }))
    .then(() => send({ type: 'dictation', setup: true, ready: true }), (e) => send({ type: 'dictation', setup: true, error: e.message }));
}
// Loads the installed engine 30 s after launch, so the first take of the session isn't 2-3 s slow. It unloads after
// 5 idle minutes like any other time, freeing the GPU memory (~1 GB).
app.whenReady().then(() => setTimeout(() => { if (!settings.dictationKey && require('./whisper').installed(WHISPER_DIR())) require('./whisper').warm(WHISPER_DIR()).catch(() => {}); }, 30000));
function dictateTake(msg) {
  const say = (t, text) => send({ type: 'dictation', take: msg.take, t, text });
  const w = require('./whisper'), wav = Buffer.from(msg.wav), hint = String(msg.hint || '').slice(0, 600);
  try { fs.writeFileSync(path.join(WHISPER_DIR(), 'last-take.wav'), wav); } catch {} // the last take only, to replay when words come out wrong; gone at quit
  (settings.dictationKey ? w.transcribeCloud(settings.dictationKey, wav, hint) : w.transcribe(WHISPER_DIR(), wav, hint)).then((text) => say('final', text), (e) => say('error', e.message));
}

// A Chat view prompt with images in place: its text and image paths go into the agent's prompt one after another, so
// Claude turns each path into its [Image #N] right where the user put it; then Enter in its own write (the TUI
// swallows an Enter written with a paste). Image parts must be existing image files.
// Messages handed to an agent's CLI (the Chat view, a quest): one at a time per agent, images first then the text as
// one paste, text left in its box erased in turn (send-queue.js).
const cliSend = makeSender({ getTerm: (id) => { const t = terminals.get(id); return t && !t._ovShell ? t : null; }, writeChunked: (t, s) => writePtyChunked(t, s),
  isImage: (p) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(p) && fs.existsSync(p), log: (m) => console.log('[Overlord] ' + m), isReady: (id, o) => !!(o && o.intoDialog) || cliReady(id) }); // an answer typed into a question's own text field goes into the dialog
// A chat message must arrive. It waits for the CLI to be at its prompt (not loading, not crashed, no dialog: a paste and
// Enter into "Make auto mode your default?" or a permission would answer it), stays tracked until the transcript has it,
// goes again into the next CLI if this one dies first, and comes back to the chat's box when no CLI ever takes it.
function cliReady(id) {
  const a = agents.get(id); if (!a || a.archived || !a.claudeReady || a.ptyPerm) return false;
  return !a.cliMenu; // the page's screen check (cliMenu): a full-screen menu is up
}
const sentNorm = (t) => String(t || '').replace(/<\/?pasted_content[^>]*>/g, '').replace(/\[image #\d+\]\s*/gi, '').replace(/\s+/g, ' ').trim().toLowerCase();
const sentKey = (t) => sentNorm(t).slice(0, 40);
const unconfirmed = new Map(); // agent id → [{ key, at, done, resend }]: handed to its CLI, not in the transcript yet
function chatDeliver(id, text, parts, erase, onSubmit, intoDialog = false) {
  wakeAgent(id); // asleep (CPU saving): the send waits for the resumed CLI
  const e = { key: sentKey(parts ? parts.filter(p => p.text).map(p => p.text).join('') : text), at: 0, done: false, tries: 0 };
  const failed = () => { e.done = true; flog('send to agent ' + id + ' failed: no CLI took it'); send({ type: 'sendFailed', id, text: parts ? parts.map(p => p.text || p.image || '').join('') : text }); };
  const opts = { intoDialog, still: () => !e.done, onFail: failed, onSent: () => {
    send({ type: 'cliSent', id });
    if (intoDialog) return; // an answer: the transcript has it as the question's result, not a message
    // the Chat view's messages are followed like typed ones: an agent bound to the wrong transcript (a headless
    // `claude -p` taken for its /clear) moves to the file its message lands in, instead of sitting at "Sending…"
    notePrompt(id, parts ? parts.filter(p => p.text).map(p => p.text).join('') : text);
    e.at = Date.now(); const l = unconfirmed.get(id) || []; if (!l.includes(e)) l.push(e); unconfirmed.set(id, l.slice(-20));
    // Idle and still not in the transcript: its Enter was lost (common right after a resume). Enter again; on an empty
    // box that's nothing. 4 s, not 10: the transcript has a sent message within a second or two.
    const t0 = terminals.get(id);
    setTimeout(() => { const a = agents.get(id); if (!e.done && a && a.isWaiting && terminals.get(id) === t0 && cliReady(id)) { flog('agent ' + id + ': a sent message not in the transcript after 4s idle - Enter again'); try { t0.write('\r'); } catch {} } }, 4000);
    // Still not there: the CLI froze (2026-11-30: one sat 50 min showing idle, every message typed into it lost). Restart
    // it like a crash: the resume tells Claude, and this message goes again into the new CLI (resendUnconfirmed).
    setTimeout(() => { const a = agents.get(id); let mtimeMs = 0; try { mtimeMs = fs.statSync(a.jsonlFile).mtimeMs; } catch {}
      if (e.done || !a || terminals.get(id) !== t0 || !cliFrozen({ now: Date.now(), sentAt: e.at, liveTurnAt: a.liveTurnAt, mtimeMs })) return;
      flog('agent ' + id + ': CLI frozen (a sent message unanswered 30s, no turn timer, quiet transcript) - restarting it');
      a._frozen = true; killPty(t0); }, 30000);
  } };
  e.resend = () => { if (e.done || ++e.tries > 3) return; if (parts) cliSend.parts(id, parts, 0, opts); else cliSend.prompt(id, text, 0, onSubmit, opts); };
  if (parts) cliSend.parts(id, parts, erase, opts); else cliSend.prompt(id, text, erase, onSubmit, opts);
}
// The transcript has a message of yours: the ones it holds are delivered (several queued mid-turn can arrive as one).
function confirmSent(id, text, ts) {
  const l = unconfirmed.get(id); if (!l) return;
  const n = sentNorm(text), at = Date.parse(ts) || Date.now();
  for (const e of l) if (!e.done && at >= e.at - 5000 && (!e.key || n.includes(e.key))) { e.done = true; if (!e.key) break; }
  unconfirmed.set(id, l.filter(e => !e.done));
}
// Esc: stops the sends, then the Esc itself once no paste is half-written; the page hears when it's out.
function cliCancel(id, esc = true) {
  const ag = agents.get(id); if (ag && ag.ptyPerm) { clearPtyPerm(id, ag); ag.permSent = false; send({ type: 'permClear', id }); } // as an Esc typed into the terminal does
  unconfirmed.delete(id); // taken back: never sent again
  cliSend.cancel(id, esc, () => send({ type: 'cliEscSent', id }));
}
// Its CLI died: what it took but never wrote down goes again, into the next one.
function resendUnconfirmed(id) {
  const l = unconfirmed.get(id); if (!l || !l.length) return;
  unconfirmed.delete(id);
  const live = l.filter(e => !e.done && Date.now() - e.at < 30 * 60e3);
  if (live.length) flog('agent ' + id + ': CLI exited with ' + live.length + ' sent message(s) not in the transcript - sending again once it is back');
  for (const e of live) e.resend();
}

// A subagent's own steps for the Chat view: Claude Code keeps each one's transcript beside the session
// (<session>/subagents/agent-<id>.jsonl, its .meta.json naming the Agent call that started it).
function agentSteps({ id, toolId, agentId }) {
  const a = agents.get(id); if (!a || !a.jsonlFile) return;
  const dir = path.join(a.jsonlFile.replace(/\.jsonl$/, ''), 'subagents');
  let file = agentId && /^\w+$/.test(agentId) ? path.join(dir, `agent-${agentId}.jsonl`) : '';
  try {
    if (!file || !fs.existsSync(file)) {
      file = '';
      for (const f of fs.readdirSync(dir)) if (f.endsWith('.meta.json')) { try { if (JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).toolUseId === toolId) { file = path.join(dir, f.replace(/\.meta\.json$/, '.jsonl')); break; } } catch {} }
    }
  } catch {}
  const events = [];
  if (file) try { for (const l of fs.readFileSync(file, 'utf8').split('\n')) { if (!l.trim()) continue; const e = parseLineForTimeline(l); if (e) events.push(...e.filter(x => x.type !== 'prompt' && x.type !== 'mode')); } } catch {}
  let model = ''; // the model its own transcript says answered (an Agent call without `model` inherits the parent's)
  if (file) try { const m = [...fs.readFileSync(file, 'utf8').matchAll(/"model":"(claude-[^"]+)"/g)].pop(); if (m) model = m[1]; } catch {}
  send({ type: 'agentSteps', id, toolId, events: events.slice(-200), model });
}
// The tail of a background shell's output (the CLI streams it to <tmp>/claude/…/tasks/<id>.output). Only those files.
function bgTail({ id, file }) {
  const f = typeof file === 'string' ? path.resolve(file) : '';
  const ok = f.endsWith('.output') && f.toLowerCase().startsWith(path.join(os.tmpdir(), 'claude').toLowerCase()) && fs.existsSync(f);
  let text = '';
  if (ok) try { const st = fs.statSync(f), n = Math.min(st.size, 16384), buf = Buffer.alloc(n), fd = fs.openSync(f, 'r'); try { fs.readSync(fd, buf, 0, n, st.size - n); } finally { fs.closeSync(fd); } text = buf.toString('utf8'); } catch {}
  send({ type: 'bgTail', id, file, text, ok });
}

// A file named in a reply ("main.js:2032", "src/a/b.ts:12"): as written, under the agent's folder, or the one git file
// whose path ends with it. Returns '' when it can't be pinned down.
function resolveRef(cwd, file, cb) {
  if (typeof file !== 'string' || !file || typeof cwd !== 'string') return cb('');
  const f = file.replace(/\\/g, '/').replace(/^~(?=\/)/, () => os.homedir().replace(/\\/g, '/')); // "~\.claude\plans\x.md", as the CLI shows a plan's file
  for (const p of [f, path.join(cwd, f)]) { try { if (path.isAbsolute(p) && fs.statSync(p).isFile()) return cb(p); } catch {} }
  const pick = (files) => { const low = '/' + f.toLowerCase(), hits = files.filter(x => ('/' + x.toLowerCase()).endsWith(low)); cb(hits.length ? path.join(cwd, hits.sort((a, b) => a.length - b.length)[0]) : ''); };
  const hit = chatFileCache.get(cwd);
  if (hit && Date.now() - hit.at < 30000) return pick(hit.files);
  execFile('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd, timeout: 10000, maxBuffer: 64 << 20, windowsHide: true }, (err, out) => {
    const files = err ? [] : String(out).split('\n').map(s => s.trim()).filter(Boolean);
    chatFileCache.set(cwd, { at: Date.now(), files }); pick(files);
  });
}
// ponytail: NUL byte in the first 8 KB = binary; same heuristic git uses.
function isBinaryFile(p) {
  try { const fd = fs.openSync(p, 'r'); try { const b = Buffer.alloc(8192); return b.subarray(0, fs.readSync(fd, b, 0, b.length, 0)).includes(0); } finally { fs.closeSync(fd); } } catch { return false; }
}
// Markdown opens in Overlord's own viewer; binaries with their default app; anything else at the line in VS Code (code --goto), else with the default app.
function openFileAt({ cwd, file, line }) {
  resolveRef(cwd, file, (p) => {
    if (!p) return send({ type: 'toast', text: `Couldn't find ${file}` });
    if (docs && /\.(md|markdown)$/i.test(p)) return docs.openPaths([p]);
    if (isBinaryFile(p)) return shell.openPath(p).catch(() => {}); // video, image, pdf...: the app Windows uses for it
    execFile('code', ['--goto', `${p}:${Math.max(1, parseInt(line, 10) || 1)}`], { shell: true, windowsHide: true, timeout: 15000 }, (err) => { if (err) shell.openPath(p); });
  });
}
// A few lines around it, for the hover peek; with all, the whole file (capped), for the changes panel's Whole file.
function filePeek({ cwd, file, line, seq, all: whole }) {
  resolveRef(cwd, file, (p) => {
    let lines = [], start = 0;
    if (p && !isBinaryFile(p)) try { const all = fs.readFileSync(p, 'utf8').split(/\r?\n/), n = Math.max(1, parseInt(line, 10) || 1); if (whole) { start = 1; lines = all.slice(0, 5000).map(s => s.slice(0, 500)); } else { start = Math.max(1, n - 4); lines = all.slice(start - 1, n + 6).map(s => s.slice(0, 300)); } } catch {}
    send({ type: 'filePeek', seq, path: p, start, line: parseInt(line, 10) || 0, lines });
  });
}

// @file suggestions for the Chat view's composer: the folder's git files (tracked + untracked, not ignored),
// listed once per 30 s per folder, best matches first (chat-core.js matchFiles).
const chatFileCache = new Map();
function chatFiles({ id, cwd, q, seq }) {
  if (typeof cwd !== 'string' || !cwd) return;
  const reply = (files) => send({ type: 'chatFiles', id, seq, files: require('./chat-core').matchFiles(files, q) });
  const hit = chatFileCache.get(cwd);
  if (hit && Date.now() - hit.at < 30000) return reply(hit.files);
  execFile('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd, timeout: 10000, maxBuffer: 64 << 20, windowsHide: true }, (err, out) => {
    const files = err ? [] : String(out).split('\n').map(s => s.trim()).filter(Boolean);
    chatFileCache.set(cwd, { at: Date.now(), files });
    reply(files);
  });
}

// A link's title for the Chat view, as a browser tab would show it: a GitHub PR or issue through gh (private repos too),
// any other public https page's <title>. ClickUp pages need a login, so their names come from clickupTask instead.
// Never localhost or a private address: links in replies are looked up without a click.
const linkTitles = new Map(); // url → title ('' when there's none)
function linkTitle({ url }) {
  if (typeof url !== 'string' || !/^https:\/\//.test(url) || url.length > 2000) return;
  if (linkTitles.has(url)) return send({ type: 'linkTitle', url, title: linkTitles.get(url) });
  let host = ''; try { host = new URL(url).hostname; } catch { return; }
  const done = (t) => { t = String(t || '').replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|#39);/gi, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()] || (e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : m))).replace(/\s+/g, ' ').trim().slice(0, 140); linkTitles.set(url, t); send({ type: 'linkTitle', url, title: t }); };
  if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1|0\.)/i.test(host) || !host.includes('.') || /clickup\.com$/i.test(host)) return done('');
  const gh = host === 'github.com' && /^\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)/.exec(new URL(url).pathname);
  if (gh) return execFile('gh', ['api', `repos/${gh[1]}/${gh[2]}/${gh[3] === 'pull' ? 'pulls' : 'issues'}/${gh[4]}`, '--jq', '.title'], { timeout: 10000, windowsHide: true }, (e, out) => done(e ? '' : out));
  fetch(url, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'Mozilla/5.0 Overlord' } })
    .then(r => r.ok && /html/i.test(r.headers.get('content-type') || '') ? r.text() : '')
    .then(h => { const m = /<title[^>]*>([^<]{1,400})<\/title>/i.exec(String(h).slice(0, 300000)); done(m ? m[1] : ''); })
    .catch(() => done(''));
}

// The Chat view's /resume list: the agent's other sessions in its project dir, named as Claude names them
// (a /rename or ai-title beats the first prompt). The CLI's own picker is a full-screen dialog the chat can't show.
function chatSessions({ id }) {
  const a = agents.get(id); if (!a || !a.jsonlFile) return;
  const list = listSessions(path.dirname(a.jsonlFile), { exclude: path.basename(a.jsonlFile, '.jsonl') })
    .map(({ file, ...x }) => { const n = readSessionTitle(file); return { ...x, title: n.custom || n.ai || x.title }; });
  send({ type: 'chatSessions', id, sessions: list });
}

// Switching agents asks for this each time, and a session file can be 100+ MB: parse only its end (enough for the last
// TIMELINE_MAX_EVENTS), and keep the result until the file changes.
const tlCache = new Map(); // id → { file, size, mtimeMs, events }
function getFullTimeline(id) {
  const a = agents.get(id);
  if (!a || !a.jsonlFile || !fs.existsSync(a.jsonlFile)) return [];
  try {
    // Only what the live watcher has read: the lines after it reach the chat as timelineEvents, so reading them here too
    // showed them twice (a pasted image appeared two times).
    const st = fs.statSync(a.jsonlFile), c = tlCache.get(id), end = timelineCore.watchedEnd(st.size, a.fileOffset, a.lineBuffer);
    if (c && c.file === a.jsonlFile && c.size === end && c.mtimeMs === st.mtimeMs) return c.events;
    let events = [];
    for (let want = 16 << 20; ; want *= 4) {
      const from = Math.max(0, end - want);
      events = timelineFrom(readRange(a.jsonlFile, from, end), from > 0);
      if (!from || events.length >= TIMELINE_MAX_EVENTS) break;
    }
    tlCache.set(id, { file: a.jsonlFile, size: end, mtimeMs: st.mtimeMs, events });
    return events;
  } catch { return []; }
}
function readRange(file, from, to) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(to - from); fs.readSync(fd, b, 0, b.length, from); return b.toString('utf-8'); } finally { fs.closeSync(fd); }
}
function timelineFrom(content, cut) {
    const all = content.split('\n'); if (cut) all.shift(); // the first line was cut through
    // Only the branch the CLI is on; the ones you left with a reply ride on the message that replaced them (its versions).
    const { lines, alts } = timelineCore.branches(all.filter(l => l.trim()));
    const parseAll = (ls) => ls.flatMap(l => parseLineForTimeline(l) || []);
    const events = [];
    for (const line of lines) {
      const parsed = parseLineForTimeline(line);
      if (!parsed) continue;
      const u = alts.size && (/"uuid":"([^"]+)"/.exec(line) || [])[1], alt = u && alts.get(u), p = alt && parsed.find(e => e.type === 'prompt' || e.type === 'command');
      if (p) p.alts = alt.map(parseAll).filter(x => x.length);
      events.push(...parsed);
    }
    // Return last N events if too many
    return events.length > TIMELINE_MAX_EVENTS ? events.slice(-TIMELINE_MAX_EVENTS) : events;
}

function globalSearch(query) {
  if (!query || query.length < 2) return [];
  const q = query.toLowerCase();
  const results = [];
  const MAX_RESULTS = 100;
  const CONTEXT_CHARS = 120;
  for (const [id, a] of agents) {
    if (results.length >= MAX_RESULTS) break;
    if (!a.jsonlFile || !fs.existsSync(a.jsonlFile)) continue;
    try {
      const content = fs.readFileSync(a.jsonlFile, 'utf-8');
      const lines = content.split('\n');
      for (const line of lines) {
        if (results.length >= MAX_RESULTS) break;
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          let texts = [];
          let role = '';
          if (r.type === 'assistant' && Array.isArray(r.message?.content)) {
            role = 'assistant';
            for (const b of r.message.content) {
              if (b.type === 'text' && b.text) texts.push(b.text);
              else if (timelineCore.isNarration(b)) texts.push(b.thinking.trim());
            }
          } else if (r.type === 'user') {
            role = 'user';
            const c = r.message?.content;
            if (Array.isArray(c)) {
              for (const b of c) {
                if (b.type === 'text' && b.text) texts.push(b.text);
              }
            } else if (typeof c === 'string') texts.push(c);
          }
          for (const txt of texts) {
            const idx = txt.toLowerCase().indexOf(q);
            if (idx === -1) continue;
            const start = Math.max(0, idx - 40);
            const end = Math.min(txt.length, idx + q.length + CONTEXT_CHARS - 40);
            let snippet = txt.slice(start, end).replace(/[\n\r]+/g, ' ');
            if (start > 0) snippet = '\u2026' + snippet;
            if (end < txt.length) snippet += '\u2026';
            results.push({
              agentId: id,
              agentName: a.agentName || '',
              title: a.title || '',
              cwd: a.cwd || '',
              role,
              snippet,
              matchIdx: idx,
              ts: r.timestamp || null,
            });
            break; // one match per message block
          }
        } catch {}
      }
    } catch {}
  }
  return results;
}

// ── State persistence ─────────────────────────────────
let settings = { zoom: 100, bypassPermissions: true, notifications: true, notificationSound: true, prNotifications: true, planBudget: 100, englishOnFocus: true, peersEnabled: false, peerName: null, peerCode: null, peers: [] };

// restoreAgents() runs on the renderer's did-finish-load, but saves fire earlier
// (window move/resize, a crash-time close). Saving before the restore writes an
// empty agent list over the real one, and the save after that copies the empty
// file over the .bak too — both copies of the user's agents gone.
let _stateRestored = false;

function saveState() {
  if (!_stateRestored) return;
  const agentEntries = [];
  for (const [id, a] of agents) {
    const wasActive = !a.isWaiting;
    let jsonlSize = 0;
    try { jsonlSize = fs.statSync(a.jsonlFile).size; } catch {}
    const termProc = terminals.get(id);
    agentEntries.push({ chatHides: a.chatHides || [], cwd: a.cwd, sessionId: a.sessionId, lastPrompt: a.lastPrompt, lastText: a.lastText, title: a.title, aiTitle: a.aiTitle || '', rcTitle: a.rcTitle, customName: a.customName || false, createdAt: a.createdAt, wasActive, jsonlSize, pid: termProc?.pid || null, ptyKey: termProc?.key || null, mcpToken: termProc?.key && mcpServer ? mcpServer.mintToken(id) : null, agentName: a.agentName, account: a.account || null, runAs: termProc && a.runAs ? a.runAs : null, runLog: a.runLog || [], sessions: a.sessions || [], stats: a.stats, promptHistory: a.promptHistory, cronCount: a.cronCount, archived: a.archived || false, archivedAt: a.archivedAt || null, termSize: lastTermSize.get(a.id) || null, pageUrl: a.pageUrl || null, servers: [...(serverPorts.get(a.id) || [])] });
  }
  const state = { agents: agentEntries, settings };
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    writeDurable(STATE_FILE + '.tmp', JSON.stringify(state, null, 2));
    // Rotate by rename, never by copy. NTFS journals the rename but not the file
    // data, so copying the old file here re-wrote .bak inside the same unflushed
    // window as the new one — a hard reset then zero-filled BOTH and every agent,
    // bookmark and setting was gone. A rename leaves .bak pointing at bytes that
    // were fsynced on an earlier save, so it survives the same power cut.
    try { fs.renameSync(STATE_FILE, STATE_FILE + '.bak'); } catch {}
    fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
  } catch (e) { console.log('[Overlord] Failed to save state:', e.message); }
  saveSettingsCopy();
}

// Third copy of just the settings, written only when they actually change. Rare
// writes mean a much smaller window in which a power cut can catch this file
// mid-flight, so it outlives the state file it was copied from.
let _lastSettingsJson = null;
function saveSettingsCopy() {
  try {
    const js = JSON.stringify(settings, null, 2);
    if (js === _lastSettingsJson) return;
    writeDurable(SETTINGS_FILE + '.tmp', js);
    fs.renameSync(SETTINGS_FILE + '.tmp', SETTINGS_FILE);
    _lastSettingsJson = js;
  } catch (e) { console.log('[Overlord] Failed to save settings copy:', e.message); }
}

function loadSettingsCopy() {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
    return (s && typeof s === 'object' && !Array.isArray(s)) ? s : null;
  } catch { return null; }
}

// fs.writeFileSync alone only hands the bytes to the OS cache; on an unclean
// shutdown the file comes back the right size and full of NULs. fsync before the
// rename is what makes the save actually survive a reboot.
function writeDurable(file, data) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

let recoveryNote = null; // surfaced as a toast once the renderer is up

function loadState() {
  let damaged = false;
  for (const file of [STATE_FILE, STATE_FILE + '.bak']) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf-8'); } catch { continue; } // missing is fine
    const parsed = parseState(raw);
    if (parsed) {
      if (file !== STATE_FILE) flog('[Overlord] state file unusable — recovered agents and settings from .bak');
      // A .bak can be a save or two behind; anything the settings copy knows that
      // it doesn't is newer, so fill the gaps rather than losing that config.
      const copy = loadSettingsCopy();
      if (copy) parsed.settings = { ...copy, ...parsed.settings };
      return parsed;
    }
    // Damaged. Park it under .corrupt so the next save can't overwrite the only
    // copy, and so there's something left to recover from by hand.
    damaged = true;
    try { fs.renameSync(file, file + '.corrupt'); } catch {}
    flog(`[Overlord] state file ${file} unreadable — kept as ${path.basename(file)}.corrupt`);
  }
  // Both copies unreadable — but only when one actually existed. A first launch has
  // nothing to recover, and importing every recent session there would be noise.
  if (!damaged) return { agents: [], settings: {} };
  // The settings copy is written only on change, so it usually survives whatever
  // killed the state file — watched PR repos, workflows and bookmarks come back
  // without the user re-entering them.
  const state = { agents: [], settings: loadSettingsCopy() || {} };
  if (state.settings.bookmarks) flog('[Overlord] state lost — settings restored from overlord-settings.json');
  try {
    const n = mergeRecovered(state, scanSessions(path.join(os.homedir(), '.claude', 'projects'), RECOVER_DAYS));
    if (n) recoveryNote = `State file was damaged — restored ${n} agent${n === 1 ? '' : 's'} from Claude's transcripts (archived).`;
    flog(`[Overlord] state lost — rebuilt ${n} agents from transcripts`);
  } catch (e) { flog(`[Overlord] transcript recovery failed: ${e.message}`); }
  return state;
}

// worldEnabled arrived in 1.78; a settings file from before then has only worldView. The renderer already reads
// the old flag as the new one, so main must too, or the ClickUp raids stay silent until the user re-ticks the box.
function settleWorldFlag() { if (settings.worldEnabled === undefined && settings.worldView !== undefined) settings.worldEnabled = !!settings.worldView; }
function restoreAgents(state) {
  const savedSz = state && state.settings && state.settings.lastTermSize; if (savedSz && savedSz.cols > 0) lastAnyTermSize = savedSz; // settings survive parseState; a top-level field would not
  if (!state) state = loadState();
  if (!settings._merged) { settings = { ...settings, ...state.settings }; settings._merged = true; settleWorldFlag(); }
  const saved = state.agents;
  settleCloudOnBoot();
  _stateRestored = true; // from here on the in-memory agent list is the truth; saving is safe
  if (saved.length === 0) return;

  // ── Phase 1: Instant — create agent entries from saved metadata (no I/O) ──
  // Restore all agents regardless of whether they were active or idle when the app closed.
  // Active agents' orphan processes will be cleaned up in Phase 2.
  const restoredNames = new Set();
  const agentEntries = []; // { id, entry } pairs for phase 2
  for (const entry of saved) {
    const { cwd, sessionId, lastPrompt, lastText, title, customName, createdAt } = entry;
    if (!cwd || !sessionId) continue; // skip corrupted entries
    const ownFile = path.join(claudeDir(cwd), `${sessionId}.jsonl`);
    const jsonlFile = findSessionFile(PROJECTS_DIR, ownFile) || ownFile; // in a worktree it entered: without it the agent would start a blank session
    const id = nextId++;
    if (entry.termSize && entry.termSize.cols > 0) lastTermSize.set(id, entry.termSize); // spawn at the size this terminal had last time

    let agentName = entry.agentName || null;
    if (!agentName || restoredNames.has(agentName)) agentName = null;

    // Restore stats from saved state if available (avoids JSONL re-parse)
    const savedStats = entry.stats || { inTok: 0, outTok: 0, cacheTok: 0, cacheRead: 0, ctxTok: 0, turns: 0, durMs: 0, tools: {}, files: 0, modelFamily: 'sonnet' };
    const agent = {
      id, sessionId, cwd, jsonlFile,
      fileOffset: 0, lineBuffer: '',
      toolIds: new Set(), toolStatuses: new Map(), toolNames: new Map(),
      subToolIds: new Map(), subToolNames: new Map(),
      isWaiting: true, permSent: false, hadTools: false, turnTools: 0, claudeReady: false,
      lastText: lastText || '', lastPrompt: lastPrompt || '', title: title || '', aiTitle: entry.aiTitle || '', rcTitle: entry.rcTitle, customName: customName || false,
      promptHistory: entry.promptHistory || [], chatHides: Array.isArray(entry.chatHides) ? entry.chatHides : [], titlePending: false, createdAt: createdAt || Date.now(),
      crashCount: 0, cronCount: entry.cronCount || 0, compacting: false, orphanAlive: false, agentName: agentName, spinnerText: '',
      archived: entry.archived || false, archivedAt: entry.archivedAt || null, account: entry.account || null, runAs: entry.runAs || null,
      runLog: Array.isArray(entry.runLog) ? entry.runLog : [], sessions: Array.isArray(entry.sessions) ? entry.sessions : [], // which logins it ran on and when, every session it had: per-agent usage %
      stats: savedStats, pageUrl: entry.pageUrl || '', // the page its browser showed, reopened when you next focus it
    };
    // ponytail: one sync JSONL read per agent, only until aiTitle is in saved state
    if (!agent.customName && !agent.aiTitle) agent.title = agent.aiTitle = readSessionTitle(jsonlFile).ai;
    agents.set(id, agent);
    if (entry.mcpToken && mcpServer) mcpServer.mintToken(id, entry.mcpToken);
    if (!agent.agentName) agent.agentName = pickAgentName();
    restoredNames.add(agent.agentName);
    agentEntries.push({ id, entry });
    // Register JSONL immediately (Phase 1) to prevent scanForNewJsonlFiles from reassigning stale files
    registerKnownJsonl(path.dirname(jsonlFile), jsonlFile);
    console.log(`[Overlord] Restored agent ${id}: session=${sessionId} cwd=${cwd}`);
  }

  // Pre-register ALL existing JSONL files in each project dir to prevent stale files
  // from being mistakenly treated as "new" by scanForNewJsonlFiles after restart
  const seenDirs = new Set();
  for (const { entry } of agentEntries) {
    const dir = claudeDir(entry.cwd);
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    try {
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => path.join(dir, f));
      for (const file of files) registerKnownJsonl(dir, file);
    } catch {}
  }

  // ── Phase 2: Async — kill orphans in one sweep, parse JSONL, pre-warm terminals ──
  protectClaudeConfig();
  // Spawns wait on this from now, not from when the sweep starts: opening an agent during the pty host's attach
  // loop awaited the old resolved promise, spawned Claude, then the sweep killed it by its session id (a "crash").
  let sweepDone; _restoreSweep = new Promise(r => { sweepDone = r; });
  (async () => {
    // Kill saved orphan PIDs + anything still holding a session lock — one process
    // scan for all agents instead of one wmic call per agent. All terminal spawns
    // wait on _restoreSweep so the sweep can never kill a freshly spawned claude.
    // Agents whose Claude is still running in the pty host (app restart) get
    // reattached, not swept: killing them is exactly what the host exists to avoid.
    const live = new Set((await _ptyHostReady) ? (await ptyHost.list().catch(() => [])).map(p => p.key) : []);
    const survivors = agentEntries.filter(({ entry }) => entry.ptyKey && live.has(entry.ptyKey));
    const fresh = agentEntries.filter(x => !survivors.includes(x));
    const paneKeys = termPaneKeys(STATE_DIR); // the Terminals pane's dev servers are not orphans
    for (const key of live) if (!paneKeys.has(key) && !survivors.some(({ entry }) => entry.ptyKey === key)) ptyHost.kill(key); // a spare or closed agent nobody will reattach
    const startTimes = await processStartTimes(survivors.map(({ entry }) => entry.pid));
    for (const { id, entry } of survivors) {
      const proc = await ptyHost.attach(entry.ptyKey).catch(() => null);
      const ag = agents.get(id);
      if (!proc || !ag) continue;
      // Its servers came through the restart with it; the first probe drops any that did not.
      if (Array.isArray(entry.servers) && entry.servers.length) serverPorts.set(id, new Map(entry.servers.filter(x => Array.isArray(x) && x.length === 2 && Number.isFinite(x[0]))));
      try { ag.fileOffset = fs.statSync(ag.jsonlFile).size; } catch {} // doSpawnTerminal starts the watcher: don't re-read the whole transcript
      // Same Claude process: its background shells/agents are still running — rebuild the
      // ledger from this process's records only (earlier processes' tasks died unreported).
      // Same pass finds a question still waiting on the user.
      ag.bgTasks = new Set(); ag.askIds = new Set();
      // Mid-turn comes from the transcript too (the model's last message didn't end the turn) —
      // the saved wasActive flag just carries whatever the previous instance believed.
      const since = startTimes.get(entry.pid) || Infinity;
      let midTurn = false;
      try {
        for (const l of fs.readFileSync(ag.jsonlFile, 'utf-8').split('\n')) {
          if (!/toolUseResult|task-notification|teammate-message|tool_result|turn_duration|"type":"assistant"|AskUserQuestion|ExitPlanMode/.test(l)) continue;
          try {
            const r = JSON.parse(l);
            // end_turn = the model finished; turns woken by a teammate message write no turn_duration
            if (r.type === 'assistant' && r.message?.model !== '<synthetic>') { midTurn = r.message?.stop_reason !== 'end_turn'; const t = (r.message?.content || []).filter(b => b.type === 'text' && b.text).pop(); if (t) ag.fullText = t.text; } // not the resume placeholder; the last reply: "I AM WORKING" keeps its shells/monitors counted
            else if (r.type === 'system' && r.subtype === 'turn_duration') midTurn = false;
            if (Date.parse(r.timestamp) >= since) { applyBgRecord(ag.bgTasks, r); applyAskRecord(ag.askIds, r); }
          } catch {}
        }
      } catch {}
      ag.isWaiting = !midTurn;
      doSpawnTerminal(id, proc);
      send({ type: 'status', id, status: shownStatus(ag) });
      for (const tid of ag.askIds) { ag.isWaiting = false; ag.toolIds.add(tid); ag.toolNames.set(tid, 'AskUserQuestion'); send({ type: 'toolStart', id, toolId: tid, status: 'Waiting for your answer', name: 'AskUserQuestion' }); }
      if (ag.askIds.size) { ag.permSent = true; send({ type: 'perm', id, ask: true }); }
    }
    const sweep = (async () => {
      await Promise.all(fresh.map(({ entry }) => killProcessTreeAsync(entry.pid)));
      await stopDaemonJobs(fresh.map(({ entry }) => entry.sessionId));
      await killProcessesByCmdline(fresh.map(({ entry }) => entry.sessionId));
      // Sessions swept — spawnTerminal can skip its own kill pass for these agents.
      for (const { id } of fresh) { const ag = agents.get(id); if (ag) ag._sessionCleaned = true; }
    })();
    sweep.then(sweepDone, sweepDone);
    // Cut off by the crash / restart (their Claude didn't survive): they carry on by themselves.
    const cut = [];
    for (const { id } of fresh) {
      const ag = agents.get(id);
      let tail = ''; try { tail = readTail(ag.jsonlFile, FOLLOW_TAIL_BYTES).text; } catch {}
      const why = ag && !ag.archived && interruptedBy(tail);
      if (why) cut.push({ id, why });
    }
    let updated = false; try { updated = Date.now() - fs.statSync(UPDATE_MARK).mtimeMs < 30 * 60e3; fs.unlinkSync(UPDATE_MARK); } catch {}
    // No asking: the prewarm spawn's ready detector sends the nudge, so a PC restart picks the work back up unattended.
    for (const { id } of cut) agents.get(id)._crashNudge = cutOffNudge(updated ? 'Overlord was updated' : 'Overlord or the PC went down');
    await sweep;
    for (const { id, entry } of agentEntries) {
      const agent = agents.get(id);
      if (!agent) continue; // closed while we were killing

      // If no saved stats, rebuild from JSONL (legacy state files)
      if (!entry.stats && fs.existsSync(agent.jsonlFile)) {
        try {
          const content = fs.readFileSync(agent.jsonlFile, 'utf-8');
          const lines = content.split('\n').filter(l => l.trim()), seenU = new Set();
          for (const line of lines) {
            try {
              const r = JSON.parse(line);
              if (r.type === 'assistant' && timelineCore.freshUsage(r.message, seenU)) {
                if (r.message.model) { agent.stats.modelFamily = modelFamily(r.message.model); agent.stats.model = r.message.model; }
                if (r.effort) agent.stats.effort = r.effort;
                const u = r.message.usage;
                agent.stats.inTok += u.input_tokens || 0;
                agent.stats.outTok += u.output_tokens || 0;
                agent.stats.ctxTok = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
                agent.stats.cacheTok += u.cache_creation_input_tokens || 0;
                agent.stats.cacheRead += u.cache_read_input_tokens || 0;
              }
              if (r.type === 'assistant' && Array.isArray(r.message?.content)) {
                for (let b of r.message.content) {
                  if (timelineCore.isNarration(b)) b = { type: 'text', text: b.thinking.trim() }; // narration = reply text
                  if (b.type === 'text' && b.text) {
                    agent.lastText = b.text.length > PREVIEW_MAX ? b.text.slice(0, PREVIEW_MAX) + '\u2026' : b.text;
                  }
                  if (b.type === 'tool_use' && b.name) {
                    agent.stats.tools[b.name] = (agent.stats.tools[b.name] || 0) + 1;
                    if (b.input?.file_path && ['Read', 'Write', 'Edit'].includes(b.name)) agent.stats.files++;
                    if (b.name === 'CronCreate') agent.cronCount++;
                    if (b.name === 'CronDelete') agent.cronCount = Math.max(0, agent.cronCount - 1);
                  }
                }
              }
              if (r.type === 'user' && !r.isMeta && !r.isCompactSummary) {
                const c = r.message?.content;
                let pTxt = '';
                if (typeof c === 'string' && c.trim()) pTxt = c;
                else if (Array.isArray(c)) pTxt = c.filter(b => b.type === 'text').map(b => b.text || '').join('').trim();
                if (pTxt && !isSystemMessage(pTxt)) {
                  agent.lastPrompt = pTxt.length > PREVIEW_MAX ? pTxt.slice(0, PREVIEW_MAX) + '\u2026' : pTxt;
                  const brief = pTxt.length > PROMPT_BRIEF_MAX ? pTxt.slice(0, PROMPT_BRIEF_MAX) : pTxt;
                  agent.promptHistory.push(brief);
                  if (agent.promptHistory.length > PROMPT_HISTORY_MAX) agent.promptHistory.shift();
                }
              }
              if (r.type === 'system' && r.subtype === 'compact_boundary') {
                agent.stats.ctxTok = 0;
              }
              applyBgRecord(agent.bgTasks ||= new Set(), r);
              if (r.type === 'system' && r.subtype === 'turn_duration') {
                agent.stats.turns++;
                agent.stats.durMs += r.durationMs || 0;
                agent.stats.lastTurnAt = Date.parse(r.timestamp) || agent.stats.lastTurnAt || 0; // "Stale" filter
              }
            } catch {}
          }
          send({ type: 'stats', id, stats: agent.stats });
          send({ type: 'preview', id, text: agent.lastText });
        } catch {}
      }

      // Set fileOffset from actual file size for live watching
      try { agent.fileOffset = fs.statSync(agent.jsonlFile).size; } catch {}

      registerKnownJsonl(path.dirname(agent.jsonlFile), agent.jsonlFile);
      if (fs.existsSync(agent.jsonlFile) && !watchers.has(id) && !polls.has(id)) startWatch(id);

      // Pre-warm terminals in the background (staggered — concurrent `claude`
      // startups race-write ~/.claude.json) so clicking an agent connects instantly
      // instead of paying `claude --resume` cold-start on click. The old freeze that
      // killed pre-warming came from sync wmic kills, not from spawning itself.
      // CPU saving: nothing to warm. It sleeps until opened; one cut off mid-turn still resumes now.
      if (agent.archived) continue;
      if (settings.cpuSaving && !agent._crashNudge && id !== focusedAgentId && !terminals.has(id) && !spawningTerms.has(id)) { agent.sleeping = true; send({ type: 'sleeping', id, on: true }); }
      else queuePrewarm(id);
    }
    // After the resumes: warm a spare where the newest agent lives — likely where the next one goes.
    const newest = [...agents.values()].filter(a => !a.archived).sort((a, b) => b.createdAt - a.createdAt)[0];
    if (newest) _prewarmChain.then(() => scheduleSpare(newest.cwd));
  })().finally(() => sweepDone()); // failed before the sweep: spawns must not wait forever
}

// ── Terminal pre-warm queue ────────────────────────────
let _restoreSweep = Promise.resolve(); // resolves once startup orphan cleanup finished
const PREWARM_STAGGER_MS = 1500;
let _prewarmChain = Promise.resolve();
function queuePrewarm(id) {
  _prewarmChain = _prewarmChain.then(() => new Promise(res => {
    const a = agents.get(id);
    if (!a || a.archived || terminals.has(id) || spawningTerms.has(id)) return res();
    spawnTerminal(id);
    setTimeout(res, PREWARM_STAGGER_MS);
  }));
}

// node-pty on Windows implements kill() as ClosePseudoConsole() on a handle
// table with no lock, and destroy() is just another kill(). Killing a pty twice
// (or killing one that already exited) double-closes the HPCON and corrupts the
// process heap — Electron dies with 0xc0000374 and takes every agent with it.
// One kill per pty, never after exit.
function killPty(t) {
  if (!t || t._ovKilled) return;
  t._ovKilled = true;
  try { t.kill(); } catch {}
}

function handleTermExit(id, exitCode) {
  const a = agents.get(id);
  if (!a) return;
  terminals.delete(id);
  setRunAs(a, undefined);
  if (!a.archived) resendUnconfirmed(id); // they wait for the next CLI (auto-resume, restart); none comes → back to the box
  const hadBg = a.bgTasks?.size > 0;
  a.bgTasks?.clear(); // background shells/agents die with the Claude process
  a.claudeReady = false; // peer messages queue until a new pty shows Claude's prompt
  // A permission or question that was up died with it: no card, toast or "Needs you" left to answer into the next CLI.
  clrTimer(id, permTimers); clearPtyPerm(id, a); a.askIds?.clear();
  if (a.toolIds.size) { a.toolIds.clear(); a.toolStatuses.clear(); a.toolNames.clear(); a.subToolIds.clear(); a.subToolNames.clear(); send({ type: 'toolsClear', id }); }
  if (a.permSent) { a.permSent = false; send({ type: 'permClear', id }); }
  if (a._readyTimer) { clearTimeout(a._readyTimer); a._readyTimer = null; }
  // If we're retrying due to --resume failure, don't treat as crash or send termExit
  if (a._resumeFailed && a._resumeRetrying) { a._resumeRetrying = false; return; }
  if (a._accountRespawn) { a._accountRespawn = false; spawnTerminal(id); return; } // pinned to another login: resume on it
  // Archiving kills the pty on purpose. Without this, the non-zero exit reads as a crash
  // and auto-resume would respawn the terminal for the agent that was just archived.
  if (a.archived) return;
  // Crash = any non-zero exit. Claude dying at the prompt (not mid-tool) is still a crash;
  // the old `wasActive` gate silently let those through as a normal "[Session ended]".
  // A clean exit (user typed /exit, code 0) is still not a crash.
  const frozen = !!a._frozen; a._frozen = false; // Overlord killed a frozen CLI (chatDeliver): a crash, whatever the code
  const crashed = (exitCode !== 0 && exitCode !== undefined) || frozen;
  if (crashed) a.crashed = true; // watchdog must not flip a crashed card to 'waiting'
  // The why: exit code + what the CLI printed last (its error), with ANSI stripped.
  if (crashed) { const b = termBuffers.get(id), tail = b ? b.chunks.slice(-20).join('').slice(-1500) : ''; flog(`agent ${id} "${String(a.title || '').slice(0, 30)}" exited ${exitCode} after ${Math.round((Date.now() - (a._spawnAt || 0)) / 1000)}s: ${JSON.stringify(tail.replace(/\x1b\[[0-9;?<>=]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b./g, '').replace(/\s+/g, ' ').slice(-700))}`); }
  if (crashed && a.crashCount < MAX_CRASH_RETRIES) {
    a.crashCount++;
    a._crashNudge = frozen ? cutOffNudge('Your Claude process froze') : !a.isWaiting || hadBg; // died mid-turn or with background work → tell the resumed Claude to carry on
    console.log(`[Overlord] Agent ${id} crashed (exit ${exitCode}), auto-resuming (${a.crashCount}/${MAX_CRASH_RETRIES})`);
    send({ type: 'termData', id, data: `\r\n\x1b[33m[Crashed — auto-resuming ${a.crashCount}/${MAX_CRASH_RETRIES}...]\x1b[0m\r\n` });
    send({ type: 'crashed', id, crashCount: a.crashCount, maxRetries: MAX_CRASH_RETRIES });
    setTimeout(() => {
      if (!agents.has(id)) return;
      spawnTerminal(id);
    }, CRASH_RESUME_DELAY_MS);
  } else if (crashed) {
    console.log(`[Overlord] Agent ${id} crashed (exit ${exitCode}), max retries reached`);
    send({ type: 'termData', id, data: `\r\n\x1b[31m[Crashed — max retries (${MAX_CRASH_RETRIES}) reached. Use restart button to try again.]\x1b[0m\r\n` });
    send({ type: 'crashed', id, crashCount: a.crashCount, maxRetries: MAX_CRASH_RETRIES, fatal: true });
  } else {
    send({ type: 'termExit', id, code: exitCode });
  }
}


const cutOffNudge = (cause) => `${cause} and your session was cut off, so it was resumed. Your running tools, background shells and subagents were killed — check what finished, re-run what did not, and continue from where you left off.`;

function sendCrashNudge(id) {
  const a = agents.get(id), t = terminals.get(id);
  if (!a || !t || !a._crashNudge) return;
  const text = typeof a._crashNudge === 'string' ? a._crashNudge : cutOffNudge('Your Claude process crashed');
  a._crashNudge = false;
  t.write(text);
  setTimeout(() => { try { t.write('\r'); } catch {} }, 300); // separate Enter so Ink submits, not pastes
}

function safeCwd(cwd) {
  return (cwd && fs.existsSync(cwd)) ? cwd : os.homedir();
}

const spawningTerms = new Set(); // ids with an async pre-spawn kill in flight

function spawnTerminal(id) {
  if (terminals.has(id) || spawningTerms.has(id)) return; // already running/starting
  if ((agents.get(id) || {})._moving) return; // converting to a feature: it resumes in its new folder
  const a = agents.get(id);
  if (!a) return;
  a._spawnAt = Date.now(); // who started it: a CLI dying seconds after a spawn needs the spawner (crash log above)
  flog(`spawn agent ${id} "${String(a.title || '').slice(0, 30)}" crashed=${!!a.crashed} n=${a.crashCount || 0} live=${terminals.size} from ${(new Error().stack || '').split('\n').slice(2, 5).map(l => l.trim().replace(/^at /, '').replace(/\s*\(.*?main\.js:(\d+):\d+\)/, ':$1')).join(' < ')}`);
  protectClaudeConfig(); // keep hasCompletedOnboarding set before each `claude` launch

  // If an orphaned Claude process is still writing, don't spawn a conflicting --resume.
  // Show a message and wait for it to finish (detected via turn_duration in JSONL watcher).
  if (a.orphanAlive) {
    send({ type: 'termData', id, data: '\x1b[33m[Agent is still running from previous session \u2014 waiting for current turn to finish...]\x1b[0m\r\n' });
    return;
  }

  // Kill any lingering session-lock holder without blocking the UI. Restore's bulk
  // sweep already covered this session once \u2014 skip the redundant pass then.
  if (a._sessionCleaned) {
    a._sessionCleaned = false;
    doSpawnTerminal(id);
    return;
  }
  spawningTerms.add(id);
  send({ type: 'termData', id, data: '\x1b[90m[Connecting\u2026]\x1b[0m\r\n' });
  (async () => {
    await _restoreSweep; // never race the startup sweep \u2014 it could kill our fresh claude
    if (a._sessionCleaned) a._sessionCleaned = false; // sweep covered us while waiting
    else await killSessionProcessesAsync(a.sessionId);
    spawningTerms.delete(id);
    if (agents.has(id) && !terminals.has(id)) doSpawnTerminal(id);
  })();
}

// Plain shell in the agent's cwd (no Claude), for running commands after it exits.
// Bypasses handleTermExit on purpose: leaving the shell is never a crash.
function spawnShell(id) {
  const a = agents.get(id);
  if (!a) return;
  const sh = agentShell();
  try {
    const proc = agentPty().spawn(sh, [], { name: 'xterm-256color', ...spawnSize(id), cwd: safeCwd(a.cwd), env: cleanAgentEnv({}) });
    proc._ovShell = true; // no Claude here: an image paste types its path instead of Alt+V
    terminals.set(id, proc);
    applyLastTermSize(id, proc);
    send({ type: 'termData', id, data: '\r\n\x1b[90m[Plain shell — type exit to leave]\x1b[0m\r\n' });
    proc.onData((d) => {
      try { send({ type: 'termData', id, data: d }); } catch {}
      termBufAppend(id, d);
    });
    proc.onExit((e) => { proc._ovKilled = true; terminals.delete(id); send({ type: 'termExit', id, code: e?.exitCode }); });
  } catch (e) {
    send({ type: 'termData', id, data: `\r\n\x1b[31mFailed to start shell: ${e.message}\x1b[0m\r\n` });
  }
}

// attached: a pty still running in the host from before an app restart.
function doSpawnTerminal(id, attached) {
  const a = agents.get(id);
  if (!a) return;
  const hasJsonl = fs.existsSync(a.jsonlFile);
  const skip = settings.bypassPermissions ? ' --dangerously-skip-permissions' : '';
  const useResume = hasJsonl && !a._resumeFailed;
  const feat = featureAgentArgs(a.cwd);
  if (useResume && !attached) a.rcTitle = a.title; // the launch flag names the remote session (syncRemoteTitle)
  const claudeCmd = (useResume ? `${claudeBin(a.title, a.rcForce)} --resume ${a.sessionId}${skip}` : `${claudeBin()} --session-id ${a.sessionId}${skip}`) + feat.flags + agentClaudeFlags(id, { cwd: a.cwd });
  const sh = agentShell();
  // /c, not /k: /k left cmd.exe alive after Claude died, so the pty never exited and
  // crashes went unnoticed (no auto-resume). /c exits with Claude's own exit code.
  const args = process.platform === 'win32' ? `/c ${claudeCmd}` : ['-c', claudeCmd];
  const acctEnv = attached ? {} : agentAccountEnv(a);
  if (!acctEnv) return spawnAfterAgentLogin(id);
  try {
    const proc = attached || agentPty().spawn(sh, args, { name: 'xterm-256color', ...spawnSize(id), cwd: safeCwd(a.cwd), env: cleanAgentEnv({ ...feat.env, ...acctEnv }) });
    terminals.set(id, proc);
    if (a.sleeping) { a.sleeping = false; a._idleSince = 0; send({ type: 'sleeping', id, on: false }); }
    noteProcStart(id, proc, !!attached);
    // ponytail: an adopted pty's Remote Control state is unknown; assume the setting. Toggling off/on fixes a stray one.
    if (!attached || a.rc === undefined) a.rc = settings.remoteControl !== false;
    if (a._readyTimer) { clearTimeout(a._readyTimer); a._readyTimer = null; }
    if (attached) {
      // Same Claude process as before the restart: it's already at its prompt or mid-turn.
      a.claudeReady = true;
      if (a.runAs) send({ type: 'agentRunAs', id, runAs: a.runAs }); // same process, same login as before the restart
      a._resumeHandled = true; // its boot output is long gone — nothing to scan for resume errors
      termBufSet(id, (proc.replay || '').slice(-TERM_BUFFER_MAX));
      if (proc.replay) send({ type: 'termData', id, data: proc.replay });
      // The replay starts mid-stream; a size change makes Claude repaint the whole screen.
      const sz = spawnSize(id);
      try { proc.resize(sz.cols, Math.max(1, sz.rows - 1)); } catch {}
      setTimeout(() => { try { proc.resize(sz.cols, sz.rows); } catch {} }, 150);
    } else {
      setRunAs(a, a.account || loadAccounts().activeLabel || null); // the account chip shows what it really runs on
      a.bgTasks?.clear(); a._loginMove = false; // a new Claude process: the old one's background tasks died with it, and it starts on the active login
      applyLastTermSize(id, proc);
      a.claudeReady = false; // respawn: wait for Claude's prompt again before injecting peer messages
    }
    // Flush any input that arrived before PTY was ready
    const queued = pendingTermInput.get(id);
    if (queued && queued.length > 0) {
      pendingTermInput.delete(id);
      for (const d of queued) handleTermInput(id, d);
    }
    let resumeErrorBuf = '';
    proc.onData((d) => {
      try { send({ type: 'termData', id, data: d }); scanForServers(id, d); extractSpinnerText(id, d); watchScreen(id, d); } catch {}
      termBufAppend(id, d); // for the mobile remote and a reload replay
      // Claude boot banner seen → ready after a settle delay (see the matching
      // detector in createAgent for the reasoning).
      if (!a.claudeReady && !a._readyTimer) {
        const probe = (a._readyBuf || '') + d.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|[\x00-\x08\x0b-\x1f\x7f]/g, '');
        if (CLAUDE_READY_RE.test(probe)) {
          a._readyBuf = '';
          a._readyTimer = setTimeout(() => {
            a._readyTimer = null; a.claudeReady = true;
            // Resumed after a crash at the prompt: nothing else will clear 'resuming' until the next turn
            if (a.crashed) { a.crashed = false; send({ type: 'crashCleared', id }); send({ type: 'status', id, status: shownStatus(a) }); } // Claude is back at its prompt: the window's "Crashed — auto-resuming" line goes, nudge or not (with a nudge it waited for the transcript to move, and an agent that died looking busy kept the line after a good resume)
            sendCrashNudge(id); flushPeerMsgs(id);
          }, 4000);
        } else {
          a._readyBuf = probe.slice(-256);
        }
      }
      // Detect resume errors and retry
      if (!a._resumeHandled) {
        resumeErrorBuf += d;
        if (resumeErrorBuf.length > 4096) resumeErrorBuf = resumeErrorBuf.slice(-2048);
        const clean = resumeErrorBuf.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
        if (!a._onboardingHandled && /Choose the text style|Let's get started/i.test(clean)) {
          a._onboardingHandled = true;
          console.log(`[Overlord] Onboarding screen detected for agent ${id} — auto-selecting theme and restarting`);
          protectClaudeConfig();
          killPty(proc);
          setTimeout(() => { if (agents.has(id)) { terminals.delete(id); spawnTerminal(id); } }, 1000);
        } else if (useResume && !a._resumeFailed && /No conversation found with session ID/i.test(clean)) {
          a._resumeFailed = true;
          a._resumeRetrying = true;
          a._resumeHandled = true;
          resumeErrorBuf = '';
          console.log(`[Overlord] --resume failed for agent ${id} (session not found), retrying with --session-id`);
          send({ type: 'termData', id, data: '\r\n\x1b[33m[Session expired — starting fresh conversation...]\x1b[0m\r\n' });
          killPty(proc);
          setTimeout(() => { if (agents.has(id)) { terminals.delete(id); spawnTerminal(id); } }, 500);
        } else if (/session.{0,5}id.{0,30}already in use/i.test(clean)) {
          const retries = a._lockRetries || 0;
          if (retries < 5) {
            a._lockRetries = retries + 1;
            a._resumeRetrying = true;
            resumeErrorBuf = '';
            const delay = 2000 * a._lockRetries;
            console.log(`[Overlord] Session lock busy for agent ${id}, retry ${a._lockRetries}/5 in ${delay}ms`);
            send({ type: 'termData', id, data: `\r\n\x1b[33m[Session locked — retrying in ${delay / 1000}s (${a._lockRetries}/5)...]\x1b[0m\r\n` });
            killPty(proc);
            setTimeout(() => {
              if (!agents.has(id)) return;
              terminals.delete(id);
              killSessionProcessesAsync(a.sessionId).then(() => { if (agents.has(id)) spawnTerminal(id); });
            }, delay);
          } else {
            a._resumeHandled = true;
            console.log(`[Overlord] Session lock retries exhausted for agent ${id}`);
            send({ type: 'termData', id, data: '\r\n\x1b[31m[Session lock stuck — click to retry manually.]\x1b[0m\r\n' });
          }
        }
      }
    });
    proc.onExit((e) => { proc._ovKilled = true; if (!proc._ovSlept) handleTermExit(id, e?.exitCode); }); // put to sleep: not a crash, and a woken CLI may already be in terminals
  } catch (e) {
    console.log(`[Overlord] Failed to spawn terminal for agent ${id}:`, e.message);
    send({ type: 'termData', id, data: `\r\n\x1b[31mFailed to start terminal: ${e.message}\x1b[0m\r\n` });
  }
  startWatch(id);
}

// ── Agent lifecycle ────────────────────────────────────
// ── Warm spare ─────────────────────────────────────────
// `claude` needs ~1s to boot. Keep one already booted in the last folder an agent
// was created in; the next new agent there adopts it and is typeable at once.
// ponytail: one spare for the most recent folder; per-project spares if people hop folders a lot.
const SPARE_DELAY_MS = 5000; // after a launch — concurrent claude startups race-write ~/.claude.json
// A booted claude is 250-400 MB. One that nobody adopted within this long is dropped; the next
// launch re-warms one. (Before: it sat there for the rest of the day.)
const SPARE_TTL_MS = 10 * 60 * 1000;
const SPARE_BUF_MAX = 256 * 1024; // what's replayed into the adopting terminal; an idle claude repaints its status line forever
let spare = null; // { id, sessionId, cwd, key, proc, buf, bornAt, exited, adopted, ttl }
let _spareTimer = null;
function spareKey(cwd) {
  return `${!!settings.bypassPermissions}|${settings.remoteControl !== false}|${featureAgentArgs(cwd).flags}|${(mcpServer && mcpServer.port()) || 0}`;
}
function dropSpare() {
  if (!spare) return;
  const s = spare; spare = null; clearTimeout(s.ttl);
  if (!s.exited) killPty(s.proc);
  if (mcpServer) mcpServer.revokeToken(s.id);
  removeAgentConfig(s.id);
}
function scheduleSpare(cwd) {
  clearTimeout(_spareTimer);
  _spareTimer = setTimeout(() => {
    if (spareFits(spare, cwd, spareKey(cwd))) return;
    dropSpare();
    const id = nextId++;
    const sessionId = crypto.randomUUID();
    const feat = featureAgentArgs(cwd);
    const skip = settings.bypassPermissions ? ' --dangerously-skip-permissions' : '';
    const cmd = `${claudeBin()} --session-id ${sessionId}${skip}${feat.flags}${agentClaudeFlags(id, { cwd })}`;
    const shell = agentShell();
    const args = process.platform === 'win32' ? `/c ${cmd}` : ['-c', cmd];
    try {
      const s = { id, sessionId, cwd, key: spareKey(cwd), buf: '', bornAt: Date.now(), exited: false, adopted: false };
      s.proc = agentPty().spawn(shell, args, { name: 'xterm-256color', ...spawnSize(id), cwd: safeCwd(cwd), env: cleanAgentEnv(feat.env) });
      s.proc.onData((d) => { if (!s.adopted) { s.buf += d; if (s.buf.length > SPARE_BUF_MAX * 2) s.buf = s.buf.slice(-SPARE_BUF_MAX); } });
      s.proc.onExit(() => { s.exited = true; if (spare === s) dropSpare(); });
      s.ttl = setTimeout(() => { if (spare === s) { flog('spare expired unadopted'); dropSpare(); } }, SPARE_TTL_MS);
      spare = s;
    } catch (e) { flog('spare spawn failed:', e); }
  }, SPARE_DELAY_MS);
}
function takeSpare(cwd) {
  if (!spareFits(spare, cwd, spareKey(cwd))) return null;
  const s = spare; spare = null; s.adopted = true; clearTimeout(s.ttl);
  return s;
}

// argPrompt: submitted by claude itself at boot — instant and never lost, unlike the
// typed initialPrompt. Must already be shell-safe (see fixRunPlan). A spare is already
// running, so it can't take one.
// team: turn on agent teams (only the team dialog's lead needs teammates)
function createAgent(folderPath, initialPrompt, argPrompt, noSubmit, _unused, quiet, opts) { // quiet: opens in the background, the user stays where they are
  const cwd = folderPath || os.homedir();
  protectClaudeConfig();
  const tele = opts && opts.teleport && cloudCore.ID_OK.test(opts.teleport) ? opts.teleport : null; // resumes a cloud session: claude picks the session id itself
  const forceRc = !!(opts && opts.rc) && settings.remoteControl === false; // composer "Remote control" with the global toggle off
  const warm = argPrompt || tele || forceRc ? null : takeSpare(cwd);
  const sessionId = warm ? warm.sessionId : crypto.randomUUID();
  const id = warm ? warm.id : nextId++;
  const agent = {
    id, sessionId, cwd,
    jsonlFile: path.join(claudeDir(cwd), `${sessionId}.jsonl`),
    fileOffset: 0, lineBuffer: '',
    toolIds: new Set(), toolStatuses: new Map(), toolNames: new Map(),
    subToolIds: new Map(), subToolNames: new Map(),
    isWaiting: false, permSent: false, hadTools: false, turnTools: 0, claudeReady: false,
    lastText: '', lastPrompt: '', title: '', customName: false,
    promptHistory: [], titlePending: false, createdAt: Date.now(),
    crashCount: 0, cronCount: 0, compacting: false, agentName: pickAgentName(), spinnerText: '',
    archived: false, rc: settings.remoteControl !== false || forceRc, rcForce: forceRc || undefined, // a spare only fits when spawned under the same setting (spareKey)
    stats: { inTok: 0, outTok: 0, cacheTok: 0, cacheRead: 0, ctxTok: 0, turns: 0, durMs: 0, tools: {}, files: 0, modelFamily: modelFamily(defaultModel()), model: defaultModel() || undefined },
  };
  agents.set(id, agent);

  const skip = settings.bypassPermissions ? ' --dangerously-skip-permissions' : '';
  const feat = featureAgentArgs(cwd);
  const claudeCmd = `${claudeBin(undefined, forceRc)} ${tele ? `--teleport ${tele}` : `--session-id ${sessionId}`}${skip}${feat.flags}${agentClaudeFlags(id, { cwd })}${argPrompt ? ` "${argPrompt}"` : ''}`;
  const shell = agentShell();
  const shellArgs = process.platform === 'win32' ? `/c ${claudeCmd}` : ['-c', claudeCmd];
  send({ type: 'agentCreated', id, cwd, sessionId, createdAt: agent.createdAt, agentName: agent.agentName, quiet: !!quiet });
  send({ type: 'stats', id, stats: agent.stats });
  if (!quiet) { send({ type: 'focused', id }); focusedAgentId = id; }

  const agentEnv = cleanAgentEnv(feat.env);
  try {
    const proc = warm ? warm.proc : agentPty().spawn(shell, shellArgs, { name: 'xterm-256color', ...spawnSize(id), cwd: safeCwd(cwd), env: agentEnv });
    terminals.set(id, proc);
    noteProcStart(id, proc, false);
    applyLastTermSize(id, proc);
    let promptSent = !initialPrompt || noSubmit;
    // noSubmit (prefix start): type it once, the moment claude paints its ❯ prompt — claude queues keys typed while it
    // finishes booting (echo lags ~0.5s), so no delay or retry (a retry lands twice).
    const pre = noSubmit && initialPrompt ? { probe: '', done: false } : null;
    // A spare that finished booting is already sitting at its prompt — the `>`
    // probe below never sees a fresh prompt paint, so send the prompt now.
    if (!promptSent && warm && Date.now() - warm.bornAt > 3000) {
      promptSent = true;
      setTimeout(() => { try { writeInitialPrompt(proc, initialPrompt); } catch {} }, 100);
    }
    const onData = (d) => {
      try { send({ type: 'termData', id, data: d }); scanForServers(id, d); extractSpinnerText(id, d); watchScreen(id, d); } catch {}
      termBufAppend(id, d); // for the mobile remote and a reload replay
      // Claude boot banner seen → ready to inject queued peer messages after a
      // short settle (the banner paints before the input handler accepts keys;
      // injecting at banner-time silently drops the paste). Strip ANSI FIRST
      // and test before trimming — the banner often arrives inside one large
      // chunk, and trimming raw bytes discarded the phrase before the test.
      // Deliberately NOT the `>`-prompt heuristic: a cmd.exe prompt matches
      // that too, and injecting into a shell would execute the message.
      if (!agent.claudeReady && !agent._readyTimer) {
        const probe = (agent._readyBuf || '') + d.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|[\x00-\x08\x0b-\x1f\x7f]/g, '');
        if (CLAUDE_READY_RE.test(probe)) {
          agent._readyBuf = '';
          agent._readyTimer = setTimeout(() => { agent._readyTimer = null; agent.claudeReady = true; flushPeerMsgs(id); }, 4000);
        } else {
          agent._readyBuf = probe.slice(-256);
        }
      }
      if (pre && !pre.done) {
        // ❯ or any of claude's ready phrases, matched across chunk boundaries
        pre.probe = (pre.probe + squashTerm(d)).slice(-512);
        if (pre.probe.includes('❯') || CLAUDE_READY_RE.test(pre.probe)) { pre.done = true; try { proc.write(initialPrompt); } catch {} }
      }
      // Detect Claude ready prompt and send the initial prompt
      if (!promptSent) {
        const clean = d.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
        if (/❯|>\s*$/.test(clean)) { // Claude's prompt is ❯ now; `>` alone never matched, so prompts waited for the 8s fallback
          promptSent = true;
          setTimeout(() => { try { writeInitialPrompt(proc, initialPrompt); } catch {} }, 300);
        }
      }
    };
    proc.onData(onData);
    // Replay what the spare painted while idle — minus its boot-time terminal queries (XTVERSION, DA, DSR, kitty ?u,
    // OSC ?): xterm would answer them now, long after boot, and claude reads the late replies as keys that wipe the prompt.
    if (warm && warm.buf) onData(warm.buf.replace(/\x1b\[(?:[>=]?[0-9;]*c|[56]n|>[0-9]*q|\?u)|\x1b\][0-9]+;\?(?:\x07|\x1b\\)/g, ''));
    proc.onExit((e) => { proc._ovKilled = true; if (!proc._ovSlept) handleTermExit(id, e?.exitCode); });
    // Fallback: send prompt after timeout if ready-detection didn't fire
    if (initialPrompt) {
      setTimeout(() => { if (!promptSent) { promptSent = true; try { writeInitialPrompt(proc, initialPrompt); } catch {} } }, 8000);
    }
  } catch (e) {
    console.log(`[Overlord] Failed to spawn agent ${id}:`, e.message);
    send({ type: 'termData', id, data: `\r\n\x1b[31mFailed to start: ${e.message}\x1b[0m\r\n` });
  }
  saveState();
  registerKnownJsonl(claudeDir(cwd), agent.jsonlFile);

  const poll = setInterval(() => {
    if (fs.existsSync(agent.jsonlFile)) { clearInterval(poll); startWatch(id); }
  }, JSONL_POLL_MS);
  polls.set(id, poll);
  scheduleSpare(cwd); // the next new agent here starts instantly
  return id;
}

function closeAgent(id) {
  const a = agents.get(id);
  if (!a) return;
  const w = watchers.get(id); if (w) { w.close(); watchers.delete(id); }
  const p = polls.get(id); if (p) { clearInterval(p); polls.delete(id); }
  try { fs.unwatchFile(a.jsonlFile); } catch {}
  clrTimer(id, permTimers);
  lastNotifyTimes.delete(id);
  clearServers(id);
  pendingClearAgents.delete(id);
  inputBuffers.delete(id);
  pendingTermInput.delete(id);
  inBracketedPaste.delete(id);
  bracketedPasteBuffers.delete(id);
  termBuffers.delete(id); lastStatsSent.delete(id);
  pendingPeerMsgs.delete(id);
  peerApprovalQueue.delete(id);
  const t = terminals.get(id); if (t) { killPty(t); terminals.delete(id); }
  stopDaemonJobs([a.sessionId]); // same as archive: don't leave it running in Claude Code's daemon
  if (preview) preview.onAgentClosed(id);
  if (browserRegistry) browserRegistry.destroy(id);
  if (mcpServer) mcpServer.revokeToken(id);
  removeAgentConfig(id);
  agents.delete(id); tlCache.delete(id);
  send({ type: 'agentClosed', id });
  saveState();
}

function archiveAgent(id) {
  const a = agents.get(id);
  if (!a || a.archived) return;
  a.archived = true; a.sleeping = false; // archived is its own kind of stopped; unarchive resumes it
  a.archivedAt = Date.now(); // Ctrl+Shift+T reopens the newest first, across restarts (reopen-core.js)
  // Kill pty + watchers to free resources; keep agent metadata + jsonl intact.
  const w = watchers.get(id); if (w) { try { w.close(); } catch {} watchers.delete(id); }
  const p = polls.get(id); if (p) { clearInterval(p); polls.delete(id); }
  try { fs.unwatchFile(a.jsonlFile); } catch {}
  clrTimer(id, permTimers);
  clearServers(id);
  inputBuffers.delete(id);
  pendingTermInput.delete(id);
  inBracketedPaste.delete(id);
  bracketedPasteBuffers.delete(id);
  termBuffers.delete(id); lastStatsSent.delete(id);
  const t = terminals.get(id); if (t) { killPty(t); terminals.delete(id); }
  // A session handed to Claude Code's daemon outlives the pty: stop it too, or the
  // closed agent keeps working (and billing) where nobody sees it.
  stopDaemonJobs([a.sessionId]);
  // Archiving reclaims resources — a view is a whole renderer process. The token
  // and temp config stay: the agent can be unarchived and ensure() is lazy.
  if (preview) preview.onAgentClosed(id);
  if (browserRegistry) browserRegistry.destroy(id);
  send({ type: 'agentArchived', id, archivedAt: a.archivedAt });
  saveState();
}

function unarchiveAgent(id) {
  const a = agents.get(id);
  if (!a || !a.archived) return;
  a.archived = false;
  // Reset runtime state so resume starts clean.
  a.fileOffset = 0;
  a.lineBuffer = '';
  a.isWaiting = true;
  a.crashCount = 0;
  a._resumeFailed = false;
  a._resumeHandled = false;
  a._resumeRetrying = false;
  send({ type: 'agentUnarchived', id });
  try { if (fs.existsSync(a.jsonlFile)) { a.fileOffset = fs.statSync(a.jsonlFile).size; startWatch(id); } } catch {}
  spawnTerminal(id);
  saveState();
}

// ── CPU saving (cpu-saver-core.js) ─────────────────────
// Its Claude closes; card, transcript watcher and terminal history stay. wakeAgent (opening it, a message,
// a key) runs `claude --resume` on the same session, and doSpawnTerminal clears `sleeping`.
function sleepAgent(id) {
  const a = agents.get(id), t = terminals.get(id);
  if (!a || !t) return;
  t._ovSlept = true; // its onExit skips handleTermExit: not a crash, and the woken CLI may already be in terminals
  a.sleeping = true; a._idleSince = 0; a.claudeReady = false;
  a._sessionCleaned = true; // Overlord closed it itself: no stray process holds the session, so waking skips the ~10 s process scan
  if (a._readyTimer) { clearTimeout(a._readyTimer); a._readyTimer = null; }
  send({ type: 'termData', id, data: '\r\n\x1b[90m[CPU saving: Claude closed while idle. Opening this agent resumes the session.]\x1b[0m\r\n' });
  killPty(t); terminals.delete(id);
  flog(`agent ${id} "${String(a.title || '').slice(0, 30)}" asleep (CPU saving)`);
  send({ type: 'sleeping', id, on: true });
  saveState();
}
function wakeAgent(id) {
  const a = agents.get(id);
  if (a && a.sleeping && !a.archived) spawnTerminal(id);
}
function cpuSaveSweep() {
  if (!settings.cpuSaving) return;
  const list = [];
  for (const [id, a] of agents) {
    const t = terminals.get(id);
    list.push({ id, a, why: keepAwake(a, {
      focused: id === focusedAgentId, hasTerm: !!t, shell: !!(t && t._ovShell),
      unsent: !!((unconfirmed.get(id) || []).length || (pendingPeerMsgs.get(id) || []).length || (pendingTermInput.get(id) || []).length),
    }) });
  }
  for (const id of dueToSleep(list, Date.now())) sleepAgent(id);
}
// Checked the moment something could make an agent sleepable (send(), focusAgent: queueSaveSweep); the
// interval is the fallback.
setInterval(cpuSaveSweep, 3000);

// ── JSONL watching ─────────────────────────────────────
function startWatch(id) {
  const a = agents.get(id); if (!a) return;
  const exists = fs.existsSync(a.jsonlFile);
  logToRenderer(`[startWatch] Agent ${id}: watching ${a.jsonlFile} (exists: ${exists})`);
  // Clean up any existing watchers before creating new ones
  const w = watchers.get(id); if (w) { try { w.close(); } catch {} watchers.delete(id); }
  try { fs.unwatchFile(a.jsonlFile); } catch {}
  const p = polls.get(id); if (p) { clearInterval(p); polls.delete(id); }
  try { watchers.set(id, fs.watch(a.jsonlFile, () => readLines(id))); } catch {}
  try { fs.watchFile(a.jsonlFile, { interval: JSONL_POLL_MS }, () => readLines(id)); } catch {}
  // fs.watch + watchFile (a libuv stat thread) already notice within JSONL_POLL_MS; this main-thread
  // stat is only the belt-and-braces fallback, so it runs 5× slower than before.
  const interval = setInterval(() => { if (!agents.has(id)) { clearInterval(interval); try { fs.unwatchFile(a.jsonlFile); } catch {} return; } readLines(id); }, JSONL_FALLBACK_MS);
  polls.set(id, interval);
  readLines(id);
}

// The agent entered or left a worktree mid-chat: the CLI moved its transcript (same session, same content) to that
// folder's project dir. Read on from where we were; without this the chat went blank and its status froze.
function followMovedTranscript(id) {
  const a = agents.get(id); if (!a || a._moving || fs.existsSync(a.jsonlFile)) return false;
  const to = findSessionFile(PROJECTS_DIR, a.jsonlFile); if (!to) return false;
  console.log(`[Overlord] agent ${id}'s transcript moved to ${to}`);
  try { fs.unwatchFile(a.jsonlFile); } catch {}
  a.jsonlFile = to;
  registerKnownJsonl(path.dirname(to), to);
  if (id === timelineAgentId) send({ type: 'timelineData', id, events: getFullTimeline(id) }); // opened while the file was away: it got an empty chat
  startWatch(id);
  return true;
}

function readLines(id) {
  const a = agents.get(id); if (!a) return;
  if (followMovedTranscript(id)) return; // startWatch read it
  try {
    const st = fs.statSync(a.jsonlFile);
    if (st.size < a.fileOffset) { a.fileOffset = 0; a.lineBuffer = ''; } // file truncated/replaced
    if (st.size <= a.fileOffset) {
      // No new data — flush buffered partial line if it's valid JSON (handles race where trailing \n hasn't been written yet)
      if (a.lineBuffer.trim()) { try { JSON.parse(a.lineBuffer); const line = a.lineBuffer; a.lineBuffer = ''; parseLine(id, line); } catch {} }
      return;
    }
    const buf = Buffer.alloc(st.size - a.fileOffset);
    const fd = fs.openSync(a.jsonlFile, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, a.fileOffset); } finally { fs.closeSync(fd); }
    a.fileOffset = st.size;
    const text = a.lineBuffer + buf.toString('utf-8');
    const lines = text.split('\n'); a.lineBuffer = lines.pop() || '';
    if (a.crashed && lines.some(timelineCore.isLiveLine)) { a.crashed = false; send({ type: 'crashCleared', id }); } // it's writing again: resumed (the window kept "Crashed — auto-resuming" after a restart)
    // Only turn progress ends a pending ask/permission — queued notifications, attachments etc. do not
    // Another subagent's progress isn't an answer to the dialog on screen (answering it goes through handleTermInput).
    // A dialog still at the bottom of the screen isn't answered by the main thread moving on: a background sub-agent's
    // prompt stays up while the main turn writes its reply and ends. Look again once the screen has settled.
    const moved = !a.askIds?.size && lines.some(l => movesTurn(l) && !(a.ptyPerm && /"type":"progress"/.test(l)));
    if (moved && a.ptyPerm && dialogAtEnd(a._screenTail)) recheckPtyPerm(id);
    else if (moved) { clrTimer(id, permTimers); clearPtyPerm(id, a); if (a.permSent) { a.permSent = false; logToRenderer(`[ASKDBG] agent ${id}: batch of ${lines.length} line(s) cleared perm at ${new Date().toISOString()} :: ${lines.filter(l=>l.trim()).map(l=>{try{const r=JSON.parse(l);const c=r.message?.content;return r.type+(Array.isArray(c)?'['+c.map(b=>b.name||b.type).join(',')+']':'');}catch{return 'unparsed';}}).join(' | ')}`); send({ type: 'permClear', id }); } }
    for (const line of lines) { if (line.trim()) parseLine(id, line); }
  } catch (e) { logToRenderer(`[readLines] Agent ${id} error: ${e.message} — file: ${a.jsonlFile}`); }
}

function parseLine(id, line) {
  const a = agents.get(id); if (!a) return;
  let branched = false;
  try {
    const r = JSON.parse(line);
    // A prompt whose parent came before this turn: you rewound or took a message back, so the chat redraws from the branch now in use.
    if (r.uuid && !r.isSidechain) {
      const seen = a.turnUuids ||= new Set();
      if (timelineCore.isPromptRec(r)) { if (r.parentUuid && seen.size && !seen.has(r.parentUuid)) branched = true; seen.clear(); }
      seen.add(r.uuid);
    }
    if (a.pendingPrompt && recordHasPrompt(r, a.pendingPrompt.key, a.pendingPrompt.at)) a.pendingPrompt = null;
    // Ledger moved while at the prompt (e.g. a background task finished) → re-show status
    if (applyBgRecord(a.bgTasks ||= new Set(), r) && a.isWaiting) { send({ type: 'status', id, status: shownStatus(a) }); moveIfIdle(id); } // last background task done: may move logins now
    // Esc: an interrupted turn writes no turn_duration, only this note — the agent is back at the prompt.
    // A turn the API failed (login expired, overload) writes none either: its error entry ends it.
    if ((r.type === 'user' || r.isApiErrorMessage) && !a.isWaiting) {
      const c = r.message && r.message.content, t = typeof c === 'string' ? c : Array.isArray(c) ? ((c.find(b => b.type === 'text') || {}).text || '') : '';
      if (r.isApiErrorMessage || /^\[Request interrupted by user/.test(t)) {
        clrTimer(id, permTimers);
        if (a.toolIds.size > 0) { a.toolIds.clear(); a.toolStatuses.clear(); a.toolNames.clear(); a.subToolIds.clear(); a.subToolNames.clear(); send({ type: 'toolsClear', id }); }
        a.isWaiting = true; a.permSent = false; a.spinnerText = '';
        send({ type: 'spinnerText', id, text: '' });
        send({ type: 'status', id, status: shownStatus(a) });
      }
    }
    // An injected peer message counts as delivered once any record shows it, wrapped or queued (peer-core).
    confirmPeerInjection(a, pc.injectedPromptOf(r));
    // Session rename. Claude Code persists /rename as a custom-title line, and
    // agents that rename themselves append the same line — so this is the one
    // source that covers both, and it's what /resume displays.
    if (r.type === 'custom-title' && r.customTitle) {
      a.rcTitle = r.customTitle; // the CLI renamed itself (or was renamed from the phone): the remote already shows it
      if (r.customTitle === a.aiTitle) return; // Overlord's own /rename to the ai-title (syncRemoteTitle): not a custom name
      if (r.customTitle !== a.title) {
        a.title = r.customTitle;
        a.customName = true;
        send({ type: 'title', id, text: a.title, customName: true });
        saveState();
      }
      return;
    }
    // Claude Code's auto-generated chat name — replaces Overlord's own
    // prompt/summary titles, but never an explicit custom name.
    if (r.type === 'ai-title' && r.aiTitle) {
      a.aiTitle = r.aiTitle;
      if (!a.customName && a.title !== r.aiTitle) {
        a.title = r.aiTitle;
        send({ type: 'title', id, text: a.title });
        saveState();
      }
      return;
    }
    if (r.type === 'assistant' && r.message?.model === '<synthetic>' && !r.isApiErrorMessage) return; // the CLI's "No response requested." placeholder on resume (timeline-core.js)
    if (r.type === 'assistant') {
      a._limitHit = !!r.isApiErrorMessage && /limit|rate/i.test((r.error || '') + ' ' + JSON.stringify(r.message?.content || '')); // ponytail: same test as chat-ui's limit card
      if (a._limitHit) moveIfIdle(id);
      // Extract usage/model regardless of content format (matches restore logic)
      if (r.message?.model) { a.stats.modelFamily = modelFamily(r.message.model); a.stats.model = r.message.model; }
      if (r.effort) a.stats.effort = r.effort; // Claude Code stamps the live /effort level on each assistant entry
      const u = timelineCore.freshUsage(r.message, a._usageIds ||= new Set());
      if (u) { a.stats.inTok += u.input_tokens || 0; a.stats.outTok += u.output_tokens || 0; a.stats.ctxTok = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0); a.stats.cacheTok += u.cache_creation_input_tokens || 0; a.stats.cacheRead += u.cache_read_input_tokens || 0; send({ type: 'stats', id, stats: a.stats }); }
    }
    if (r.type === 'assistant' && Array.isArray(r.message?.content)) {
      const blocks = r.message.content.map(b => timelineCore.isNarration(b) ? { type: 'text', text: b.thinking.trim() } : b); // narration = reply text
      for (const b of blocks) { if (b.type === 'text' && b.text) { a.lastText = b.text.length > PREVIEW_MAX ? b.text.slice(0, PREVIEW_MAX) + '\u2026' : b.text; send({ type: 'preview', id, text: a.lastText }); a.fullText = b.text; scanPeerReply(id, a, b.text); scanPeerSend(id, a, b.text); scanWhenDone(id, a, b.text); } }
      if (blocks.some(b => b.type === 'tool_use')) {
        a.isWaiting = false; a.hadTools = true;
        send({ type: 'status', id, status: 'active' });
        let nonExempt = false;
        for (const b of blocks) {
          if (b.type === 'tool_use' && b.id) {
            const tn = b.name || '', inp = b.input || {}, st = fmtTool(tn, inp);
            a.toolIds.add(b.id); a.toolStatuses.set(b.id, st); a.toolNames.set(b.id, tn); a.turnTools++;
            noteShell(id, a, tn, inp);
            a.stats.tools[tn] = (a.stats.tools[tn] || 0) + 1;
            if (inp.file_path && ['Read', 'Write', 'Edit'].includes(tn)) a.stats.files++;
            if (!EXEMPT.has(tn)) nonExempt = true;
            if (tn === 'CronCreate') { a.cronCount++; send({ type: 'looping', id, active: true, count: a.cronCount }); }
            if (tn === 'CronDelete') { a.cronCount = Math.max(0, a.cronCount - 1); send({ type: 'looping', id, active: a.cronCount > 0, count: a.cronCount }); }
            send({ type: 'toolStart', id, toolId: b.id, status: st, name: tn, file: inp.file_path || inp.notebook_path || '' }); // the path lets the Docs column follow .md edits
          }
        }
        // These tools always block on a human choice — flag now, don't wait out the timer.
        // They also block under bypassPermissions, which startPermTimer skips.
        if (applyAskRecord(a.askIds ||= new Set(), r) && a.askIds.size) {
          clrTimer(id, permTimers); a.permSent = true; send({ type: 'perm', id, ask: true }); notifyPermission(id, a);
        } else if (nonExempt) startPermTimer(id);
      }
      // The model ended its turn. Turns woken by a teammate message never write turn_duration,
      // so this is the turn-end signal for them (turn_duration still does the full reset).
      if (r.message?.stop_reason === 'end_turn' && !a.isWaiting && !a.askIds?.size) {
        a.isWaiting = true; a.permSent = false; clrTimer(id, permTimers);
        send({ type: 'status', id, status: shownStatus(a) });
      }
    } else if (r.type === 'user') {
      const c = r.message?.content;
      if (Array.isArray(c)) {
        if (c.some(b => b.type === 'tool_result')) {
          for (const b of c) {
            if (b.type === 'tool_result' && b.tool_use_id) {
              const tid = b.tool_use_id, cn = a.toolNames.get(tid);
              // Scan Bash tool output for localhost server URLs
              if (cn === 'Bash' && typeof b.content === 'string') scanForServers(id, b.content);
              if (cn === 'Task' || cn === 'Agent') { a.subToolIds.delete(tid); a.subToolNames.delete(tid); }
              a.toolIds.delete(tid); a.toolStatuses.delete(tid); a.toolNames.delete(tid);
              setTimeout(() => send({ type: 'toolDone', id, toolId: tid }), TOOL_DONE_DELAY_MS);
            }
          }
          if (a.toolIds.size === 0) { a.hadTools = false; }
          if (applyAskRecord(a.askIds ||= new Set(), r) && !a.askIds.size) { a.permSent = false; send({ type: 'permClear', id }); }
        } else {
          const txt = c.filter(b => b.type === 'text').map(b => b.text || '').join('').trim();
          if (!isReminderOnly(txt) && !r.isMeta && !r.isCompactSummary) { // not a skill's own instructions
            if (txt) { setPrompt(id, a, txt); confirmSent(id, txt, r.timestamp); }
            clrActivity(id); a.hadTools = false; a.turnTools = 0;
          }
        }
      } else if (typeof c === 'string' && c.trim() && !isReminderOnly(c) && !r.isMeta && !r.isCompactSummary) {
        setPrompt(id, a, c);
        confirmSent(id, c, r.timestamp);
        clrActivity(id); a.hadTools = false; a.turnTools = 0;
      }
    } else if (r.type === 'system' && r.subtype === 'compact_boundary') {
      // Context was compacted — reset ctxTok so bar reflects the reduction immediately
      // (next assistant message will set the real post-compact value)
      a.stats.ctxTok = 0;
      a.compacting = false;
      send({ type: 'stats', id, stats: a.stats });
      send({ type: 'compacting', id, active: false });
    } else if (r.type === 'system' && r.subtype === 'turn_duration') {
      clrTimer(id, permTimers);
      a.stats.turns++; a.stats.durMs += r.durationMs || 0;
      a.askIds?.clear();
      a.stats.lastTurnAt = Date.parse(r.timestamp) || Date.now(); // "Stale" filter
      send({ type: 'stats', id, stats: a.stats });
      if (a.toolIds.size > 0) { a.toolIds.clear(); a.toolStatuses.clear(); a.toolNames.clear(); a.subToolIds.clear(); a.subToolNames.clear(); send({ type: 'toolsClear', id }); if (a.ptyPerm) showPtyPerm(id, a); }
      a.isWaiting = true; a.permSent = !!a.ptyPerm; a.hadTools = false; a.turnTools = 0; a.crashCount = 0; a.peerAutoSends = 0; // a sub-agent's dialog on screen outlives the turn
      // The renderer drops its verb only on 'waiting'; with background agents still running the status stays active.
      if (a.spinnerText) { a.spinnerText = ''; send({ type: 'spinnerText', id, text: '' }); }
      // Orphaned process finished its turn — safe to spawn a real terminal now
      if (a.orphanAlive) {
        a.orphanAlive = false;
        console.log(`[Overlord] Orphaned Claude for agent ${id} finished — ready for terminal`);
        send({ type: 'termData', id, data: '\x1b[32m[Previous session turn completed. Click to reconnect.]\x1b[0m\r\n' });
      }
      send({ type: 'status', id, status: shownStatus(a) });
      flushPeerMsgs(id);
      fireWatches(id, a);
      moveIfIdle(id);
      if (a.closeWhenDone) setImmediate(() => closeAgent(id)); // close_self (mcp/tools.js); after watchers got the handoff
    } else if (r.type === 'progress') {
      const ptid = r.parentToolUseID, d = r.data;
      if (ptid && d) {
        if (d.type === 'bash_progress' || d.type === 'mcp_progress') {
          if (a.toolIds.has(ptid)) startPermTimer(id);
          // Scan bash/mcp progress output for localhost server URLs (background tasks like npm run dev)
          if (d.type === 'bash_progress') { const pt = d.output || d.content || d.text || ''; if (pt) scanForServers(id, pt); }
        }
        if (d.type === 'agent_progress' && a.toolIds.has(ptid)) {
          startPermTimer(id);
          const ptn = a.toolNames.get(ptid);
          if (ptn === 'Task' || ptn === 'Agent') {
            const msg = d.message, mt = msg?.type, inner = msg?.message, content = inner?.content;
            if (Array.isArray(content)) {
              if (mt === 'assistant') {
                for (const b of content) {
                  if (b.type === 'tool_use' && b.id) {
                    const tn = b.name || '', st = fmtTool(tn, b.input || {});
                    let subs = a.subToolIds.get(ptid); if (!subs) { subs = new Set(); a.subToolIds.set(ptid, subs); } subs.add(b.id);
                    let names = a.subToolNames.get(ptid); if (!names) { names = new Map(); a.subToolNames.set(ptid, names); } names.set(b.id, tn);
                    send({ type: 'subToolStart', id, parentToolId: ptid, toolId: b.id, status: st, name: tn });
                  }
                }
              } else if (mt === 'user') {
                for (const b of content) {
                  if (b.type === 'tool_result' && b.tool_use_id) {
                    const subs = a.subToolIds.get(ptid); if (subs) subs.delete(b.tool_use_id);
                    const names = a.subToolNames.get(ptid); if (names) names.delete(b.tool_use_id);
                    setTimeout(() => send({ type: 'subToolDone', id, parentToolId: ptid, toolId: b.tool_use_id }), TOOL_DONE_DELAY_MS);
                  }
                }
              }
            }
          }
        }
      }
    }
  } catch {}
  // Emit timeline events for the focused agent
  if (id === timelineAgentId && branched) send({ type: 'timelineData', id, events: getFullTimeline(id) });
  else if (id === timelineAgentId) {
    const tlEvents = parseLineForTimeline(line);
    if (tlEvents) for (const ev of tlEvents) send({ type: 'timelineEvent', id, event: ev });
  }
}

// ── JSONL file scanning (detect /clear, session switches) ──
function registerKnownJsonl(projectDir, filePath) {
  let known = knownJsonlFiles.get(projectDir);
  if (!known) {
    // First time seeing this dir — seed with all existing JSONL files to avoid false detections
    known = new Set();
    try {
      for (const f of fs.readdirSync(projectDir)) {
        if (f.endsWith('.jsonl')) known.add(path.join(projectDir, f));
      }
    } catch {}
    knownJsonlFiles.set(projectDir, known);
  }
  known.add(filePath);
}

// A transcript holding a prompt or a reply (its first 256 KB), not only hooks and bookkeeping.
function transcriptKindOf(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try { const buf = Buffer.alloc(Math.min(256 * 1024, fs.fstatSync(fd).size)); fs.readSync(fd, buf, 0, buf.length, 0); return require('./chat-core').transcriptKind(buf.toString('utf-8')); }
    finally { fs.closeSync(fd); }
  } catch { return 'none'; }
}

function scanForNewJsonlFiles() {
  // Group agents by projectDir
  const byDir = new Map(); // projectDir -> [agentId, ...]
  for (const [id, a] of agents) {
    const dir = path.dirname(a.jsonlFile); // not its cwd's: in a worktree it entered, a /clear writes there
    let arr = byDir.get(dir); if (!arr) { arr = []; byDir.set(dir, arr); }
    arr.push(id);
  }
  for (const [dir, ids] of byDir) {
    let files;
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => path.join(dir, f)); } catch { continue; }
    let known = knownJsonlFiles.get(dir);
    if (!known) { known = new Set(); knownJsonlFiles.set(dir, known); }
    for (const file of files) {
      if (known.has(file)) continue;
      known.add(file);
      if ([...agents.values()].some(a => a.sessionId === path.basename(file, '.jsonl'))) continue; // an agent's own session, moved here by EnterWorktree
      // New JSONL found — find which agent ran /clear
      // A headless `claude -p` (the release advisor, a script) writes here too: following it froze the agent's
      // chat on that one-shot answer while its real session went on. Never an agent's new chat.
      const kind = transcriptKindOf(file);
      if (kind === 'headless') continue;
      let targetId = null;
      const candidates = [];
      for (const id of ids) {
        if (!terminals.has(id)) continue;
        const ag = agents.get(id);
        if (!ag) continue;
        candidates.push(id);
      }
      if (candidates.length === 1) {
        targetId = candidates[0];
        // Not after a /clear, a file with no prompt or reply yet isn't a new chat: /remote-control writes its own
        // bridge file (hooks, "remote-control is active") while the conversation goes on in the old one, and
        // following it blanked the card and froze the Chat view. Looked at again on the next scan.
        // ponytail: re-reads a bridge file's head every scan; it stays a few KB.
        if (!pendingClearAgents.has(targetId) && kind === 'none') { known.delete(file); continue; }
      } else if (candidates.length > 1) {
        // Primary: use pendingClearAgents to identify which agent ran /clear
        for (const id of candidates) {
          if (pendingClearAgents.has(id)) { targetId = id; pendingClearAgents.delete(id); break; }
        }
        // No fallback — when multiple agents share a CWD and we can't
        // identify which one ran /clear, skip reassignment to avoid
        // pointing the wrong agent at someone else's JSONL file.
        if (targetId === null) {
          console.log(`[Overlord] New JSONL ${path.basename(file)} in shared dir with ${candidates.length} candidates — skipping (no pending /clear match)`);
        }
      }
      if (targetId !== null) {
        console.log(`[Overlord] New JSONL detected: ${path.basename(file)}, reassigning agent ${targetId}`);
        reassignAgentToFile(targetId, file);
      }
    }
  }
}


// Newest chat names from a session's JSONL: user /rename (custom-title) and
// Claude's auto-generated ai-title. '' when absent (e.g. a fresh /clear session).
function readSessionTitle(file) {
  const scan = (text) => {
    let custom = '', ai = '';
    for (const line of text.split('\n')) {
      if (!line.includes('"custom-title"') && !line.includes('"ai-title"')) continue;
      try {
        const r = JSON.parse(line);
        if (r.type === 'custom-title' && r.customTitle) custom = r.customTitle;
        else if (r.type === 'ai-title' && r.aiTitle) ai = r.aiTitle;
      } catch {}
    }
    return { custom: custom === ai ? '' : custom, ai }; // custom === ai: Overlord's own /rename (syncRemoteTitle)
  };
  // Claude re-writes the names near the end on every resume/turn — the tail almost always
  // has them, so a 100 MB transcript isn't read in full just to name the card.
  try { const t = readTail(file, 256 * 1024); const n = scan(t.text); if (n.custom || n.ai || t.start === 0) return n; } catch {}
  try { return scan(fs.readFileSync(file, 'utf-8')); } catch { return { custom: '', ai: '' }; }
}

function reassignAgentToFile(id, newFilePath, startAt = 0) {
  const a = agents.get(id); if (!a) return;
  // Stop old watchers
  const w = watchers.get(id); if (w) { try { w.close(); } catch {} watchers.delete(id); }
  const p = polls.get(id); if (p) { clearInterval(p); polls.delete(id); }
  try { fs.unwatchFile(a.jsonlFile); } catch {}
  // Clear activity
  clrTimer(id, permTimers);
  a.toolIds.clear(); a.toolStatuses.clear(); a.toolNames.clear();
  a.subToolIds.clear(); a.subToolNames.clear();
  a.isWaiting = false; a.permSent = false; a.hadTools = false; a.turnTools = 0;
  send({ type: 'toolsClear', id });
  // Reset stats (new session = fresh context)
  const oldModel = a.stats.modelFamily;
  a.stats = { inTok: 0, outTok: 0, cacheTok: 0, cacheRead: 0, ctxTok: 0, turns: 0, durMs: 0, tools: {}, files: 0, modelFamily: oldModel };
  send({ type: 'stats', id, stats: a.stats });
  // Reset title, prompt, preview for new session. On /resume, Claude forks a new
  // JSONL that already carries the resumed chat's name — adopt it as a sticky title
  // so the card shows which chat you're back in. /clear's file has no title yet.
  const { custom, ai } = readSessionTitle(newFilePath);
  a.aiTitle = ai;
  if (custom || ai) {
    a.title = custom || ai;
    a.customName = !!custom;
    send({ type: 'title', id, text: a.title, customName: a.customName });
  } else if (!a.customName) {
    a.title = '';
    send({ type: 'title', id, text: '' });
  }
  a.lastPrompt = '';
  a.lastText = '';
  a.promptHistory = [];
  send({ type: 'prompt', id, text: '' });
  send({ type: 'preview', id, text: '' });
  send({ type: 'promptHistory', id, prompts: [] });
  // After /clear, agent is idle at prompt — mark as waiting (done)
  a.isWaiting = true;
  send({ type: 'status', id, status: shownStatus(a) });
  // Switch to new file
  const newSessionId = path.basename(newFilePath, '.jsonl');
  for (const c of Object.values(settings.prClaims || {})) if (c.session === a.sessionId) c.session = newSessionId; // its PRs stay its own
  if (a.sessionId) (a.sessions ||= []).push(a.sessionId); // its earlier spend stays its own
  a.sessionId = newSessionId;
  a.chatHides = []; // what the chat hid belonged to the old session
  send({ type: 'sessionChanged', id, sessionId: newSessionId }); // the page files drafts and hidden messages by session
  a.jsonlFile = newFilePath;
  a.fileOffset = startAt; // >0: a followed prompt in a long transcript — skip its history (partial first line is dropped)
  a.lineBuffer = '';
  saveState();
  // Start watching new file
  startWatch(id);
}

// ── Timers ─────────────────────────────────────────────
function clrTimer(id, map) { const t = map.get(id); if (t) { clearTimeout(t); map.delete(id); } }
function clrActivity(id) { const a = agents.get(id); if (!a) return; a.toolIds.clear(); a.toolStatuses.clear(); a.toolNames.clear(); a.subToolIds.clear(); a.subToolNames.clear(); a.isWaiting = false; a.permSent = false; clrTimer(id, permTimers); send({ type: 'toolsClear', id }); send({ type: 'status', id, status: 'active' }); }
// startWaitTimer removed — status:'waiting' now comes exclusively from turn_duration (authoritative)
function startPermTimer(id) { if (settings.bypassPermissions) return; clrTimer(id, permTimers); permTimers.set(id, setTimeout(() => { permTimers.delete(id); const a = agents.get(id); if (!a) return; let ne = false; for (const tid of a.toolIds) { if (!EXEMPT.has(a.toolNames.get(tid) || '')) { ne = true; break; } } if (ne) { a.permSent = true; send({ type: 'perm', id }); notifyPermission(id, a); } }, PERMISSION_TIMER_MS)); }

const lastNotifyTimes = new Map(); // per-agent throttle
const NOTIFY_THROTTLE_MS = 3000;

function notifyPermission(id, a) {
  if (!settings.notifications) return;
  const now = Date.now();
  if (now - (lastNotifyTimes.get(id) || 0) < NOTIFY_THROTTLE_MS) return;
  lastNotifyTimes.set(id, now);
  // Flash taskbar if window not focused
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
    mainWindow.flashFrame(true);
  }
  // Desktop notification
  if (Notification.isSupported()) {
    const title = a.title || 'Agent ' + id;
    let toolName = '';
    for (const tid of a.toolIds) {
      if (!EXEMPT.has(a.toolNames.get(tid) || '')) { toolName = a.toolStatuses.get(tid) || a.toolNames.get(tid) || ''; break; }
    }
    const n = new Notification({ title: 'Needs approval', body: `${title}${toolName ? ': ' + toolName : ''}`, silent: !settings.notificationSound });
    n.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
        send({ type: 'focusFromNotification', id });
      }
    });
    n.show();
  }
}

// ── PR notifications ───────────────────────────────────
const { execFile } = require('child_process');
const PR_REPO_RE = /^[\w.-]+\/[\w.-]+$/;

// A GUI-launched Electron app inherits the PATH explorer.exe had at login, so a gh
// installed since then stays invisible until reboot. Prepend its install dir so the
// bare `gh` spawns below resolve without one.
function repairGhPath() {
  if (process.platform !== 'win32') return null;
  const dirs = [
    'C:\\Program Files\\GitHub CLI',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'GitHub CLI'),
  ];
  const cur = (process.env.PATH || '').split(';');
  for (const d of dirs) {
    if (!d || cur.includes(d)) continue;
    try {
      if (fs.existsSync(path.join(d, 'gh.exe'))) {
        process.env.PATH = d + ';' + process.env.PATH;
        return d;
      }
    } catch {}
  }
  return null;
}
repairGhPath();

// ── First-run setup: git + Claude Code ─────────────────
// A fresh PC may have neither, and every agent is a `claude` session in a git repo.
// Same stale-PATH problem as gh, so a tool on disk gets prepended, not reinstalled.
const { SETUP_TOOLS, findTool, missingTools, progressLine } = require('./setup-core');
function setupState() {
  // ponytail: Windows only — mac/linux install from the docs; add a probe if asked
  if (process.platform !== 'win32') return { type: 'setupState', missing: [], loggedIn: true };
  for (const t of SETUP_TOOLS) {
    const dir = findTool(t, process.env, fs.existsSync);
    if (dir && dir !== 'path') process.env.PATH = dir + ';' + process.env.PATH;
  }
  return { type: 'setupState', missing: missingTools(process.env, fs.existsSync),
    loggedIn: !!(getApiKey() || ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'].some(k => process.env[k])), installing: _setupInstalling, line: _setupLine };
}
let _setupInstalling = null; // tool id while its installer runs
let _setupLine = ''; // its latest output step, so a renderer reload picks it up
function installSetupTool(id) {
  const tool = SETUP_TOOLS.find(t => t.id === id);
  if (!tool || _setupInstalling) return;
  _setupInstalling = id;
  _setupLine = 'Starting installer…';
  send({ type: 'setupProgress', id, line: _setupLine });
  // Both installers run silent; Git's UAC prompt still shows with the console hidden.
  // Their output is streamed to the card as the current step, at most 4×/s.
  let out = '', sentAt = 0, done = false;
  const proc = spawn(tool.cmd, { shell: true, windowsHide: true });
  const onData = (d) => {
    out = (out + d).slice(-4000);
    const line = progressLine(out);
    if (!line || line === _setupLine || Date.now() - sentAt < 250) return;
    sentAt = Date.now(); _setupLine = line;
    send({ type: 'setupProgress', id, line });
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  const killer = setTimeout(() => proc.kill(), 600000);
  const finish = (why) => {
    if (done) return; done = true;
    clearTimeout(killer);
    _setupInstalling = null; _setupLine = '';
    const st = setupState();
    const ok = !st.missing.includes(id);
    let error = null;
    if (!ok) {
      error = progressLine(out) || why || 'not found after install';
      flog(`setup: ${id} install failed (${why || 'exit 0'}): ${out.slice(-1000)}`);
    } else {
      _authStatusChecked = false; // claude just appeared — let the account probe retry
    }
    send({ type: 'setupDone', id, ok, error, url: tool.url }); // the card offers the download page, never pops it
    send(st);
  };
  proc.on('error', (e) => finish(e.message));
  proc.on('close', (code) => finish(code ? `installer exited with code ${code}` : null));
}

// cmd.exe reports a missing binary as "is not recognized"; a direct spawn reports
// ENOENT. Both mean gh is absent, which is not the auth failure we used to claim.
// The code drives which one-click fix the renderer offers.
function ghErrCode(err) {
  const m = (err && err.message) || String(err || '');
  if (/not recognized|ENOENT|cannot find/i.test(m)) return 'missing';
  if (/gh auth login|not logged in|authentication token|HTTP 401/i.test(m)) return 'auth';
  return null;
}
function ghErr(err) {
  const m = (err && err.message) || String(err || '');
  const c = ghErrCode(err);
  if (c === 'missing') return 'GitHub CLI (gh) is not installed.';
  if (c === 'auth') return 'GitHub CLI is not logged in.';
  return m;
}
function prKey(repo, number) { return `${repo}#${number}`; }
// Returns keys present now but not in the seen set.
function diffNewPRKeys(currentKeys, seenKeys) {
  const seen = new Set(seenKeys);
  return currentKeys.filter(k => !seen.has(k));
}

// Map a GraphQL StatusCheckRollup.state to 'pass' | 'fail' | 'pending' | 'none'.
function rollupState(s) {
  if (!s) return 'none';
  if (s === 'SUCCESS') return 'pass';
  if (s === 'PENDING' || s === 'EXPECTED') return 'pending';
  return 'fail'; // FAILURE, ERROR
}

let prTimer = null;
let prSeenSeeded = false;
let prGhErrorLogged = false;
let ghLogin = null;

// Login of the authenticated gh user, cached after first lookup.
function fetchGhLogin() {
  return new Promise((resolve) => {
    if (ghLogin) return resolve(ghLogin);
    execFile('gh', ['api', 'user', '--jq', '.login'],
      { timeout: 15000, windowsHide: true, shell: process.platform === 'win32' }, (err, stdout) => {
        const v = err ? '' : stdout.trim();
        ghLogin = v || null; // only cache a real login; retry next poll if it failed
        resolve(v);
      });
  });
}

// One GraphQL call for ALL watched repos (one gh process, not one per repo).
// Returns { prs, failed[], error? }. Parses stdout even on non-zero exit so a
// single bad repo (null alias + GraphQL error) doesn't lose the others.
function fetchAllPRs(repos) {
  return new Promise((resolve) => {
    const valid = repos.filter(r => PR_REPO_RE.test(r));
    if (!valid.length) return resolve({ prs: [], failed: [] });
    const parts = valid.map((r, i) => {
      const [owner, name] = r.split('/');
      return `r${i}: repository(owner:${JSON.stringify(owner)}, name:${JSON.stringify(name)}) { `
        // ponytail: `first:` limits set the GraphQL point cost (12/poll at these; 40 at 100/20/20/50). Raise if a repo tops 30 open PRs.
        + `pullRequests(states: OPEN, first: 30) { nodes { number title url isDraft createdAt `
        + `author { __typename login } reviewDecision mergeable mergeStateStatus headRefName headRefOid baseRefName isCrossRepository `
        + `reviewRequests(first: 10) { nodes { requestedReviewer { __typename ... on User { login } } } } `
        + `latestReviews(first: 10) { nodes { author { login } state } } `
        + `commits(last: 1) { totalCount nodes { commit { statusCheckRollup { state `
        + `contexts(first: 30) { nodes { __typename ... on StatusContext { context state } ... on CheckRun { name status conclusion startedAt checkSuite { workflowRun { createdAt workflow { name } } } } } } } } } } } } }`;
    });
    const query = `query {\n${parts.join('\n')}\n}`;
    let out = '', errbuf = '', proc, done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(to); resolve(v); };
    try {
      ghMeter.meter('graphql', new Error().stack);
      proc = spawn('gh', ['api', 'graphql', '-F', 'query=@-'], { windowsHide: true, shell: process.platform === 'win32' });
    } catch (e) { return resolve({ prs: [], failed: valid, error: ghErr(e), errorCode: ghErrCode(e) }); }
    const to = setTimeout(() => { try { proc.kill(); } catch {} finish({ prs: [], failed: valid, error: 'timeout' }); }, 25000);
    proc.on('error', (e) => finish({ prs: [], failed: valid, error: ghErr(e), errorCode: ghErrCode(e) }));
    proc.stdout.on('data', d => out += d);
    proc.stderr.on('data', d => errbuf += d);
    proc.on('close', () => {
      let json;
      // With shell:true a missing gh fails via cmd.exe's stderr, not an 'error' event.
      try { json = JSON.parse(out); } catch {
        const e = { message: (errbuf || 'gh graphql failed').trim().slice(0, 200) };
        return finish({ prs: [], failed: valid, error: ghErr(e), errorCode: ghErrCode(e) });
      }
      const data = json.data || {};
      const prs = [], extra = [], failed = [];
      valid.forEach((r, i) => {
        const node = data['r' + i];
        if (!node) { failed.push(r); return; }
        for (const pr of (node.pullRequests && node.pullRequests.nodes) || []) {
          // PRs into prod are the Releases board's (signatures, waves, deploys): not listed here
          if (typeof releases !== 'undefined' && releases.isProdPr(r, pr.baseRefName)) continue;
          const mine = !!ghLogin && pr.author && pr.author.login === ghLogin;
          const rollup = pr.commits && pr.commits.nodes[0] && pr.commits.nodes[0].commit.statusCheckRollup;
          const requested = !!ghLogin && ((pr.reviewRequests && pr.reviewRequests.nodes) || [])
            .some(n => n.requestedReviewer && n.requestedReviewer.login === ghLogin);
          const reviews = (pr.latestReviews && pr.latestReviews.nodes) || [];
          const approvedBy = reviews.filter(r => r.state === 'APPROVED' && r.author).map(r => r.author.login);
          const changesBy = reviews.filter(r => r.state === 'CHANGES_REQUESTED' && r.author).map(r => r.author.login);
          // Drafts and others' PRs that anyone has approved aren't mine to act on: they only show in the menu's "All open" view.
          // One approval is enough — a PR a teammate already approved isn't waiting on me.
          // Changes requested: waiting on its author, until they re-request my review.
          const approvedByMe = !!ghLogin && approvedBy.includes(ghLogin);
          const list = pr.isDraft || (!mine && (approvedBy.length || (changesBy.length && !requested))) ? extra : prs;
          list.push({
            key: prKey(r, pr.number), isDraft: !!pr.isDraft, approvedByMe, repo: r, number: pr.number, title: pr.title, url: pr.url,
            author: (pr.author && pr.author.login) || '', bot: !!pr.author && pr.author.__typename === 'Bot',
            reviewDecision: pr.reviewDecision || '', mine,
            // Per-check summary when GitHub gave us the checks; the rollup only as a fallback (it says FAILURE while a rerun is still going).
            ...(rollup && rollup.contexts && rollup.contexts.nodes && rollup.contexts.nodes.length ? checkSummary(rollup.contexts.nodes) : { checks: rollupState(rollup && rollup.state), failed: 0 }),
            running: runningWorkflows(rollup && rollup.contexts && rollup.contexts.nodes),
            mergeable: pr.mergeable || 'UNKNOWN', mergeState: pr.mergeStateStatus || '',
            requested, createdAt: pr.createdAt || '', approvedBy, changesBy,
            headRef: pr.headRefName || '', headSha: pr.headRefOid || '', baseRef: pr.baseRefName || '', isCrossRepository: !!pr.isCrossRepository,
            commitCount: (pr.commits && pr.commits.totalCount) || 0,
          });
        }
      });
      // Every alias null + GraphQL errors = the query itself was rejected; say why instead of "couldn't reach".
      const gqlErr = !prs.length && failed.length === valid.length && json.errors && json.errors[0] && json.errors[0].message;
      finish(gqlErr ? { prs, failed, error: 'GitHub: ' + String(gqlErr).slice(0, 200) } : { prs, extra, failed });
    });
    try { proc.stdin.write(query); proc.stdin.end(); } catch {}
  });
}

// Second GraphQL call: how many commits each PR branch trails its base by.
// Best-effort — any failure resolves to {} and the rows just omit the badge.
function fetchBehind(prs) {
  return new Promise((resolve) => {
    const q = buildBehindQuery(prs);
    if (!q) return resolve({});
    let out = '', proc, done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(to); resolve(v); };
    try {
      ghMeter.meter('graphql', new Error().stack);
      proc = spawn('gh', ['api', 'graphql', '-F', 'query=@-'], { windowsHide: true, shell: process.platform === 'win32' });
    } catch { return resolve({}); }
    const to = setTimeout(() => { try { proc.kill(); } catch {} finish({}); }, 25000);
    proc.on('error', () => finish({}));
    proc.stdout.on('data', d => out += d);
    proc.stderr.on('data', () => {});
    proc.on('close', () => {
      let json; try { json = JSON.parse(out); } catch { return finish({}); }
      finish(parseBehind(json, q.keys));
    });
    try { proc.stdin.write(q.query); proc.stdin.end(); } catch {}
  });
}

// Median duration of each workflow's recent successful runs, per repo, cached
// for 10 minutes — it only feeds the "~N min left" estimate on running checks.
const wfDurations = {};
async function fetchWorkflowDurations(repo) {
  const c = wfDurations[repo];
  if (c && Date.now() - c.at < 10 * 60000) return c.by;
  // Params as flags: an '&' in the URL would be split by cmd.exe (gh runs with shell: true on Windows).
  const res = await ghJson(['api', '-X', 'GET', `/repos/${repo}/actions/runs`, '-f', 'status=success', '-F', 'per_page=50']);
  if (res.error) return (c && c.by) || {};
  const by = durationStats(res.data && res.data.workflow_runs);
  wfDurations[repo] = { at: Date.now(), by };
  return by;
}

// Which teams must approve each PR (repo rulesets' required reviewers, per base branch) and who is in them: pr-gate.js.
// Both cached for 15 min; a failed lookup keeps the last answer, and with none the PR is treated as not gated.
const GATE_TTL = 15 * 60000;
const gateRules = new Map(); // 'repo@base' → { at, ids: [team id] | null }
const gateTeams = new Map(); // org → { at, teams: Map(id → { slug, members }) | null }
async function prGateFor(prs) {
  const now = Date.now();
  const keys = [...new Set(prs.filter(p => p.baseRef).map(p => p.repo + '@' + p.baseRef))];
  await Promise.all(keys.map(async (k) => {
    const c = gateRules.get(k);
    if (c && now - c.at < GATE_TTL) return;
    const at = k.lastIndexOf('@'), repo = k.slice(0, at), base = k.slice(at + 1);
    const res = await ghJson(['api', `/repos/${repo}/rules/branches/${encodeURIComponent(base)}`]);
    gateRules.set(k, { at: now, ids: res.error ? (c ? c.ids : null) : prGate.requiredTeamIds(res.data) });
  }));
  const orgs = [...new Set(keys.filter(k => (gateRules.get(k).ids || []).length).map(k => k.split('/')[0]))];
  await Promise.all(orgs.map(async (org) => {
    const c = gateTeams.get(org);
    if (c && now - c.at < GATE_TTL) return;
    const res = await ghGraphql(prGate.orgTeamsQuery(org));
    gateTeams.set(org, { at: now, teams: (!res.error && prGate.parseOrgTeams(res.data)) || (c ? c.teams : null) });
  }));
  return (p) => {
    const ids = (gateRules.get(p.repo + '@' + p.baseRef) || {}).ids;
    const teams = ids && ids.length && (gateTeams.get(p.repo.split('/')[0]) || {}).teams;
    if (!teams) return null;
    const found = ids.map(id => teams.get(id));
    return found.every(Boolean) ? found : null; // a team we can't see: don't guess who may approve
  };
}

// Stamp mute/snooze/archive state from settings onto the PR list.
function applyPrFlags(prs) {
  const muted = new Set(settings.prMuted || []);
  const mutedRepos = new Set(settings.prMutedRepos || []);
  const archived = new Set(settings.prArchived || []);
  const auto = new Set(settings.prAutoMerge || []);
  if (settings.prAutoMergeAlways) { // panel's "Always": every PR of mine gets armed, new ones too
    const n = auto.size;
    for (const p of prs) if (p.mine && !p.isDraft && !p.isCrossRepository && !archived.has(p.key)) auto.add(p.url);
    if (auto.size !== n) settings.prAutoMerge = [...auto];
  }
  const nowMs = Date.now();
  const snoozes = settings.prSnoozed || {};
  for (const k of Object.keys(snoozes)) if (snoozes[k] <= nowMs) delete snoozes[k]; // drop expired
  settings.prSnoozed = snoozes;
  prs.forEach(p => {
    p.muted = muted.has(p.key);
    p.repoMuted = mutedRepos.has(p.repo);
    p.snoozed = snoozes[p.key] > nowMs;
    p.archived = archived.has(p.key);
    p.snoozeUntil = snoozes[p.key] || 0;
    p.autoMerge = auto.has(p.url);
    p.autoPhase = p.autoMerge ? autoPhaseOf(p) : null;
    p.autoReason = p.autoPhase === 'stuck' ? autoFixReason.get(p.url) || '' : '';
  });
}

// "Fix & merge" on my PR ("I'm gone, land it"): red or conflicting → one Fix agent (it loops until green, actions-core.js
// fixPrPlan); behind → update the branch; green → merge. Runs here, not as GitHub's auto-merge, so the release
// gate (SOC2) and teammates' holds still apply. ponytail: only while Overlord runs.
const autoFixAgents = new Map(); // url → 'starting' while its fixer spawns, 'failed' if it couldn't; the fixer itself is the PR's claim (prClaimFor)
const autoNudged = new Map(); // url → the red head sha its idle claimant was already sent back to
const autoUpdatedSha = new Map(); // url → head sha we already asked GitHub to update
const autoMerging = new Set(); // urls whose merge call is in flight
const autoFixReason = new Map(); // url → why its fixer couldn't start
function autoPhaseOf(p) {
  const f = autoFixAgents.get(p.url);
  return autoPhase(p, { fixing: f === 'starting' || !!prClaimFor(p.url), fixFailed: f === 'failed', merging: autoMerging.has(p.url), held: !!releases.holdOn(p.repo, p.baseRef), keepGreen: !!settings.prAutoNoMerge });
}
// The PR row, the panel's "Auto-merge all" and the local API's pr_auto_merge all arm/disarm through here.
function setPrAutoMerge(urls, on) {
  urls = (urls || []).filter(u => typeof u === 'string' && u.startsWith('https://github.com/'));
  if (!urls.length) return [];
  const s = new Set(settings.prAutoMerge || []);
  for (const u of urls) {
    if (on) s.add(u); else s.delete(u);
    if (autoFixAgents.get(u) === 'failed') { autoFixAgents.delete(u); autoFixReason.delete(u); }
  }
  settings.prAutoMerge = [...s]; saveState(); pollPRs();
  return urls;
}
// "Auto-merge all": my open PRs that can be armed (same rule as the row's Auto-merge button)
function prAutoMergeable(prs) { return (prs || []).filter(p => p.mine && !p.isDraft && !p.isCrossRepository && !p.archived && !p.autoMerge); }
function runAutoMerge(prs, failedRepos = []) {
  const armed = settings.prAutoMerge || [];
  if (!armed.length || !_stateRestored) return; // agents (and so PR claims) not back yet
  const keep = [];
  // One merge per base at a time, oldest PR first: two merges into one base at once make the second fail (base moved).
  const baseOf = (p) => p.repo + '#' + p.baseRef;
  const busy = new Set(prs.filter(p => autoMerging.has(p.url)).map(baseOf));
  const num = (u) => +((u.match(/\/pull\/(\d+)/) || [])[1] || 0);
  for (const url of [...armed].sort((x, y) => num(x) - num(y))) {
    const p = prs.find(x => x.url === url);
    if (!p) { if (failedRepos.some(r => url.toLowerCase().includes('/' + r.toLowerCase() + '/'))) keep.push(url); continue; } // closed/merged, unless its repo just failed to load
    keep.push(url);
    const name = `${p.repo.split('/')[1]} #${p.number}`;
    const conflict = p.mergeable === 'CONFLICTING' || p.mergeState === 'DIRTY';
    if (conflict || p.checks === 'fail') {
      const fixer = autoFixAgents.get(url);
      if (fixer === 'starting' || fixer === 'failed') continue; // on its way, or can't (re-arm retries)
      const owner = prClaimFor(url);
      if (owner) { nudgeClaimant(owner, p); continue; } // an agent already holds this PR (survives restarts)
      autoFixAgents.set(url, 'starting');
      fixPr(p, { quiet: true }).then(id => { const ok = typeof id === 'number'; if (ok) autoFixAgents.delete(url); else { autoFixAgents.set(url, 'failed'); autoFixReason.set(url, (id && id.error) || 'Fix agent didn\'t start'); } })
        .catch(e => { autoFixAgents.delete(url); send({ type: 'toast', text: `Auto-fix ${name} failed: ${e.message || e}` }); });
      continue;
    }
    if (p.mergeState === 'BEHIND' && ENV_BRANCH.test(p.headRef || '')) continue; // alpha → dev: updating would merge dev into alpha (row: "Behind")
    if (p.mergeState === 'BEHIND' && autoUpdatedSha.get(url) !== p.headSha) {
      autoUpdatedSha.set(url, p.headSha);
      execFile('gh', ['pr', 'update-branch', url], { timeout: 30000, windowsHide: true, shell: process.platform === 'win32' }, (err, _o, stderr) => {
        if (err) send({ type: 'toast', text: `Auto-merge: couldn't update ${name}: ${ghErr({ message: ((stderr || '') + err.message).trim() })}` });
      });
      continue;
    }
    if (settings.prAutoNoMerge) continue; // panel's Merge switch off: kept green and up to date, never merged
    const green = (p.checks === 'pass' || p.checks === 'none') && ['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(p.mergeState); // UNSTABLE: an older run of a now-green check still counts on GitHub; the panel calls it mergeable too
    if (!green || releases.holdOn(p.repo, p.baseRef) || busy.has(baseOf(p))) continue;
    busy.add(baseOf(p));
    keep.pop();
    autoMerging.add(url);
    mergePrNow(url).finally(() => autoMerging.delete(url));
  }
  if (keep.length !== armed.length) { settings.prAutoMerge = keep; saveState(); }
}

function mergePrNow(url) { // → a promise of the error text, null once merged
  // prod release PRs merge only with two release approvers' signatures (SOC2)
  return releases.mergeGate(url).then((gate) => new Promise((done) => {
    if (!gate.ok) { const error = 'Blocked: ' + gate.reason; send({ type: 'prActionError', url, error }); return done(error); }
    if (gate.warn) send({ type: 'toast', text: gate.warn });
    execFile('gh', ['pr', 'merge', url, '--merge'],
      { timeout: 30000, windowsHide: true, shell: process.platform === 'win32' }, (err, _o, stderr) => {
        const error = err ? ghErr({ message: ((stderr || '') + err.message).trim() }) : null;
        done(error);
        if (error) { send({ type: 'prActionError', url, error }); return; }
        pollPRs(); // merged PR drops from the list
      });
  })).catch((e) => { const error = 'Merge check failed: ' + (e.message || e); send({ type: 'prActionError', url, error }); return error; });
}
function approvePrNow(url) { // → a promise of the error text, null once approved
  return new Promise((done) => execFile('gh', ['pr', 'review', url, '--approve'],
    { timeout: 15000, windowsHide: true, shell: process.platform === 'win32' }, (err, _o, stderr) => {
      const error = err ? ghErr({ message: ((stderr || '') + err.message).trim() }) : null;
      done(error);
      if (error) { send({ type: 'prActionError', url, error }); return; }
      pollPRs(); // approved PR now drops from the list
    }));
}

// Every caller (timers, the watch, ~15 PR actions) shares one poll: while one runs, more requests just queue a single
// re-run after it, so a burst of clicks or overlapping timers can't stack GraphQL polls.
let prPolling = null, prPollAgain = false, prExtra = []; // prExtra: drafts and others' approved PRs (the menu's "All open"), for pr_list
function pollPRs() {
  if (prPolling) { prPollAgain = true; return prPolling; }
  return prPolling = (async () => {
    try { do { prPollAgain = false; await pollPRsOnce(); } while (prPollAgain); } finally { prPolling = null; }
  })();
}
async function pollPRsOnce() {
  const cfg = settings.prSettings;
  if (!cfg || !cfg.enabled || !Array.isArray(cfg.repos) || cfg.repos.length === 0) return;
  const paused = gqlAllow('any', await gqlBudget()).pausedUntil;
  if (paused) { send({ type: 'prList', prs: null, error: gqlPausedText(paused), errorCode: 'ratelimit' }); return; }
  await fetchGhLogin();
  const res = await fetchAllPRs(cfg.repos);
  if (res.error && /rate limit/i.test(res.error)) { const p = gqlAllow('any', await gqlBudget(true)).pausedUntil; if (p) res.error = gqlPausedText(p); }
  const failedRepos = res.failed || [];
  const validCount = cfg.repos.filter(r => PR_REPO_RE.test(r)).length;
  if (res.prs.length === 0 && (res.error || failedRepos.length >= validCount)) {
    // Total failure — keep last known list in renderer, don't notify.
    const emsg = res.error || ('Couldn\'t reach: ' + failedRepos.join(', '));
    if (!prGhErrorLogged) { console.log('[Overlord] PR poll failed:', emsg); prGhErrorLogged = true; }
    send({ type: 'prList', prs: null, error: emsg, errorCode: res.errorCode || null });
    return;
  }
  if (failedRepos.length && !prGhErrorLogged) {
    console.log('[Overlord] PR poll: some repos failed:', failedRepos.join(', '));
    prGhErrorLogged = true;
  }
  if (!failedRepos.length) prGhErrorLogged = false;
  // Others' PRs only a team I'm not in can approve go to "All open" — before the new-PR toasts below.
  Object.assign(res, prGate.applyGates(res.prs, res.extra, await prGateFor(res.prs.concat(res.extra || [])), ghLogin));
  const prs = res.prs;
  const currentKeys = prs.map(p => p.key);
  applyPrFlags(prs);
  const seen = settings.prSeen || [];
  if (!prSeenSeeded && seen.length === 0) {
    // First run with no history: seed silently, no toasts for pre-existing PRs.
    prSeenSeeded = true;
  } else {
    for (const k of diffNewPRKeys(currentKeys, seen)) {
      const pr = prs.find(p => p.key === k);
      if (!pr || pr.muted || pr.repoMuted || pr.snoozed || pr.archived) continue; // muted/snoozed/archived doesn't notify
      notifyNewPR(pr);
    }
  }
  // Notify when MY PR's review state changes (approved / changes requested).
  const prevDecisions = settings.prDecisions || {};
  for (const p of prs) {
    if (!p.mine || p.muted || p.repoMuted || p.snoozed || p.archived) continue;
    const prev = prevDecisions[p.key];
    if (prev === undefined) continue; // no prior state — a new PR, not a transition
    if (p.reviewDecision === 'APPROVED' && prev !== 'APPROVED') notifyPrDecision(p, 'approved');
    else if (p.reviewDecision === 'CHANGES_REQUESTED' && prev !== 'CHANGES_REQUESTED') notifyPrDecision(p, 'changes');
  }
  settings.prDecisions = {};
  for (const p of prs) settings.prDecisions[p.key] = p.reviewDecision;
  settings.prSeen = currentKeys;
  // Drop mutes for PRs that are no longer open (merged/closed) — keeps the list tidy.
  settings.prMuted = (settings.prMuted || []).filter(k => currentKeys.includes(k));
  settings.prArchived = (settings.prArchived || []).filter(k => currentKeys.includes(k));
  prSeenSeeded = true;
  settings.prCache = { prs, failedRepos };
  prExtra = res.extra || [];
  saveState();
  // Show the list now; "commits behind" and the checks ETA take a call per PR, so they follow.
  send({ type: 'prList', prs, extraPrs: res.extra || [], error: null, failedRepos });
  const behind = await fetchBehind(prs);
  prs.forEach(p => { p.behindBy = behind[p.key] ?? null; });
  for (const p of prs) {
    p.checksEta = null;
    if (p.checks === 'pending' && p.running.length) p.checksEta = checksEta(p.running, await fetchWorkflowDurations(p.repo));
  }
  runAutoMerge(prs, failedRepos); // before the stamp: the row shows the phase this poll just started
  applyPrFlags(prs); // a mute/archive clicked while we awaited must not be reverted
  send({ type: 'prList', prs, extraPrs: res.extra || [], error: null, failedRepos });
}

function notifyNewPR(pr) {
  if (!Notification.isSupported() || settings.prNotifications === false) return;
  const n = new Notification({ title: `New PR · ${pr.repo}`, body: `#${pr.number} ${pr.title}`, silent: true });
  n.on('click', () => shell.openExternal(pr.url).catch(() => {}));
  n.show();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(true);
}

function notifyPrDecision(pr, kind) {
  if (!Notification.isSupported() || settings.prNotifications === false) return;
  const title = kind === 'approved' ? `✅ PR approved · ${pr.repo}` : `📝 Changes requested · ${pr.repo}`;
  const n = new Notification({ title, body: `#${pr.number} ${pr.title}`, silent: true });
  n.on('click', () => shell.openExternal(pr.url).catch(() => {}));
  n.show();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(true);
}

// Between full polls, a free ETag check every PR_WATCH_MS (pr-watch.js) notices any PR change — an approval, a merge,
// a new PR — and polls at once, so the panel updates within seconds instead of at the next interval. A second check per
// repo ("owner/name#runs") watches its pull_request Actions runs, since checks finishing don't touch the PR itself; and
// every PR_CHECK_WATCH_MS each open PR's head commit ("owner/name@sha#checks" / "#status") catches CI from outside Actions.
// ponytail: unchanged answers are free; a change costs one request, and the full poll it triggers is budgeted below.
// If GitHub's secondary (per-minute) limit ever bites, slow PR_CHECK_WATCH_MS first.
const PR_WATCH_MS = 10e3, PR_CHECK_WATCH_MS = 30e3;
// Nobody at the PC for AWAY_S (system idle, any app): background GitHub polling rests — PR timers and watch here,
// the Releases board's loops via away. The first tick after you're back catches up.
const AWAY_S = 15 * 60;
const userAway = () => { try { return powerMonitor.getSystemIdleTime() > AWAY_S; } catch { return false; } };
let ghToken = null, prWatchTimer = null, prCheckWatchTimer = null;
const ghTokenGet = () => ghToken ? Promise.resolve(ghToken) : new Promise((res, rej) =>
  exec('gh auth token', { windowsHide: true, timeout: 10000 }, (err, out) => { const t = (out || '').trim(); if (err || !t) return rej(err || new Error('no token')); res(ghToken = t); }));
const prWatchGet = async (key, etag) => {
  if (ghCache.blockedUntil()) return null; // rate limited: wait for the reset with everyone else
  const [at, what] = key.split('#'), [repo, sha] = at.split('@');
  const url = what === 'runs' ? 'actions/runs?event=pull_request&per_page=20'
    : what === 'checks' ? `commits/${sha}/check-runs?per_page=50` : what === 'status' ? `commits/${sha}/status`
    : 'pulls?state=all&sort=updated&direction=desc&per_page=1';
  const r = await meteredFetch(`https://api.github.com/repos/${repo}/${url}`, {
    headers: { Authorization: `Bearer ${await ghTokenGet()}`, Accept: 'application/vnd.github+json', ...(etag ? { 'If-None-Match': etag } : {}) },
    signal: AbortSignal.timeout(8000),
  });
  if (r.status === 401) ghToken = null; // rotated by gh auth: fetch it again next tick
  ghCache.noteResponse(r, r.status === 403 || r.status === 429 ? await r.json().catch(() => null) : null);
  return { status: r.status, etag: r.headers.get('etag') };
};
// Triggered polls spend GraphQL points (~20 each): at most one per PR_WATCH_GAP_MS (changes in the gap share it), and
// only as gql-budget.js allows (70%+ of the hourly GraphQL limit left, ≤30 an hour); otherwise the regular poll covers it.
const PR_WATCH_GAP_MS = 20e3;
let prWatchLastPoll = 0, prWatchPending = null, prTriggeredAt = [], prRegularAt = 0;
// The GraphQL budget (gql-budget.js): /rate_limit is free, cached for 15s so every GraphQL caller can consult it.
const { gqlAllow } = require('./gql-budget');
let gqlState = null, gqlStateAt = 0;
async function gqlBudget(force) {
  if (force || Date.now() - gqlStateAt > 15e3) { try { gqlState = await graphqlLeft(); gqlStateAt = Date.now(); } catch {} }
  return gqlState;
}
const gqlPausedText = (until) => `GitHub's GraphQL limit is used up (it's shared by every gh tool on your account, agents too) — PRs resume at ${new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
async function graphqlLeft() {
  const r = await fetch('https://api.github.com/rate_limit', { headers: { Authorization: `Bearer ${await ghTokenGet()}` }, signal: AbortSignal.timeout(8000) });
  return (await r.json()).resources.graphql;
}
const prWatchPoll = () => {
  if (prWatchPending) return;
  prWatchPending = setTimeout(async () => {
    prWatchPending = null;
    if (!gqlAllow('triggered', await gqlBudget(), { triggeredAt: prTriggeredAt }).ok) return; // the regular poll still comes
    prWatchLastPoll = Date.now();
    prTriggeredAt = [...prTriggeredAt.filter(t => Date.now() - t < 3600e3), Date.now()];
    pollPRs();
  }, Math.max(0, prWatchLastPoll + PR_WATCH_GAP_MS - Date.now()));
};
// A key that just changed rests a minute: during CI the runs/check lists change every tick, and each change is a paid
// call that can only feed a triggered poll budgeted at 30 an hour anyway.
const PR_WATCH_PAID_GAP_MS = 60e3;
const prWatch = require('./pr-watch').createPrWatch({ get: prWatchGet, onChange: prWatchPoll, paidGapMs: PR_WATCH_PAID_GAP_MS });
const prCheckWatch = require('./pr-watch').createPrWatch({ get: prWatchGet, onChange: prWatchPoll, paidGapMs: PR_WATCH_PAID_GAP_MS });

function armPrTimer() {
  if (prTimer) { clearInterval(prTimer); prTimer = null; }
  if (prWatchTimer) { clearInterval(prWatchTimer); prWatchTimer = null; }
  if (prCheckWatchTimer) { clearInterval(prCheckWatchTimer); prCheckWatchTimer = null; }
  const cfg = settings.prSettings;
  if (!cfg || !cfg.enabled) return;
  const sec = Math.max(30, Number(cfg.intervalSec) || 60);
  pollPRs();
  prTimer = setInterval(async () => { if (userAway() && !(settings.prAutoMerge || []).length) return; if (gqlAllow('regular', await gqlBudget(), { lastRegular: prRegularAt }).ok) { prRegularAt = Date.now(); pollPRs(); } }, sec * 1000);
  prWatchTimer = setInterval(() => { const c = settings.prSettings; if (c && c.enabled && !userAway() && !appQuiet()) prWatch.tick((c.repos || []).filter(r => PR_REPO_RE.test(r)).flatMap(r => [r, r + '#runs'])); }, PR_WATCH_MS);
  prCheckWatchTimer = setInterval(() => {
    if (userAway() || appQuiet()) return;
    const heads = ((settings.prCache && settings.prCache.prs) || []).filter(p => p.headSha && PR_REPO_RE.test(p.repo || ''));
    prCheckWatch.tick(heads.flatMap(p => [`${p.repo}@${p.headSha}#checks`, `${p.repo}@${p.headSha}#status`]));
  }, PR_CHECK_WATCH_MS);
}

// ── GitHub Actions tracking ───────────────────────────
const { runState, nextPollDelay, diffNewFailures, fixRunPlan, fixPrPlan, autoPhase, ENV_BRANCH, prClaimKey, prOwner, prClaim, prRelease, REPO_RE: WF_REPO_RE } = require('./actions-core');
const { git: gitIn, checkoutInfo, aheadOf, aheadSummary } = require('./branch-ahead');
const WF_FILE_RE = /^[\w.-]+\.ya?ml$/i;
let actionsTimer = null;
let actionsGhErrorLogged = false;

function wfKey(repo, file) { return `${repo}/${file}`; }

// Keep only entries that survive a round trip through the two regexes — this is
// the trust boundary for strings that get spliced into a gh api path.
function sanitizeWorkflows(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).reduce((acc, w) => {
    const repo = String((w && w.repo) || '').trim();
    const file = String((w && w.file) || '').trim();
    if (!WF_REPO_RE.test(repo) || !WF_FILE_RE.test(file)) return acc;
    const k = wfKey(repo, file);
    if (seen.has(k)) return acc;
    seen.add(k);
    acc.push({ repo, file, name: String((w && w.name) || '').slice(0, 120) });
    return acc;
  }, []);
}

// One GraphQL call via stdin (no shell quoting of the query). Resolves { data } or { error, errorCode }.
async function ghGraphql(query, timeout = 30000) {
  const paused = gqlAllow('other', await gqlBudget()).pausedUntil; // release board, sign ping: stop only at the floor
  if (paused) return { error: gqlPausedText(paused), errorCode: 'ratelimit' };
  return ghGraphqlRaw(query, timeout);
}
function ghGraphqlRaw(query, timeout) {
  ghMeter.meter('graphql', new Error().stack);
  return new Promise((resolve) => {
    let out = '', errbuf = '', proc, done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(to); resolve(v); };
    try { proc = spawn('gh', ['api', 'graphql', '-F', 'query=@-'], { windowsHide: true, shell: process.platform === 'win32' }); }
    catch (e) { return resolve({ error: ghErr(e), errorCode: ghErrCode(e) }); }
    const to = setTimeout(() => { try { proc.kill(); } catch {} finish({ error: 'timeout' }); }, timeout);
    proc.on('error', (e) => finish({ error: ghErr(e), errorCode: ghErrCode(e) }));
    proc.stdout.on('data', d => out += d);
    proc.stderr.on('data', d => errbuf += d);
    proc.on('close', () => {
      try { const j = JSON.parse(out); if (j.data) return finish({ data: j.data }); } catch {}
      const e = { message: (errbuf || out || 'gh graphql failed').trim().slice(0, 200) };
      finish({ error: ghErr(e), errorCode: ghErrCode(e) });
    });
    proc.stdin.end(query);
  });
}

// Every repo the user can see, with when its newest PR was opened, in one query per 100 repos
// (the same call count the plain REST listing took). Archived repos are left out: no new PRs there.
let repoListCache = null; // { at, msg }
async function listReposWithLastPr() {
  const aff = '[OWNER, COLLABORATOR, ORGANIZATION_MEMBER]';
  const repos = [], lastPr = {};
  let after = null;
  for (let page = 0; page < 20; page++) { // ponytail: 2000-repo ceiling, raise if someone sees more
    const res = await ghGraphql(`query { viewer { repositories(first: 100${after ? `, after: ${JSON.stringify(after)}` : ''}, `
      + `affiliations: ${aff}, ownerAffiliations: ${aff}, isArchived: false, orderBy: {field: PUSHED_AT, direction: DESC}) { `
      + `pageInfo { hasNextPage endCursor } nodes { nameWithOwner `
      + `pullRequests(first: 1, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { createdAt } } } } } }`);
    if (res.error) return repos.length ? { repos, lastPr } : res;
    const conn = res.data.viewer.repositories;
    for (const n of conn.nodes || []) {
      if (!n || lastPr[n.nameWithOwner] !== undefined) continue;
      repos.push(n.nameWithOwner);
      const pr = n.pullRequests && n.pullRequests.nodes && n.pullRequests.nodes[0];
      lastPr[n.nameWithOwner] = pr ? Date.parse(pr.createdAt) || 0 : 0;
    }
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return { repos, lastPr };
}

function ghJsonRaw(args, timeout = 20000) {
  ghMeter.meter(args[0] === 'api' && args.includes('graphql') ? 'graphql' : 'rest', new Error().stack);
  return new Promise((resolve) => {
    execFile('gh', args, { timeout, windowsHide: true, shell: process.platform === 'win32', maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err && !stdout) return resolve({ error: ghErr(err), errorCode: ghErrCode(err) });
        try { resolve({ data: JSON.parse(stdout) }); }
        catch (e) { resolve({ error: ghErr(err || e), errorCode: ghErrCode(err || e) }); }
      });
  });
}

// The Releases config in a local clone of its repo (any worktree): { path, edited }. edited =
// the file has changes that aren't on origin/<ref> yet (uncommitted, or in unpushed/unmerged
// commits) — then the board shows it over GitHub's copy. null when no checkout has the file.
async function releasesFindLocal(repo, rel, ref) {
  const infos = (await Promise.all(localCheckoutDirs().map(checkoutInfo))).filter(Boolean);
  let found = null;
  for (const i of infos) {
    if (i.repo.toLowerCase() !== repo.toLowerCase()) continue;
    const list = await gitIn(i.dir, ['worktree', 'list', '--porcelain']);
    const trees = list ? list.split(/\r?\n/).filter(l => l.startsWith('worktree ')).map(l => l.slice(9)) : [i.dir];
    for (const t of trees) {
      const p = path.join(t, rel);
      if (!fs.existsSync(p)) continue;
      const [dirty, ahead] = await Promise.all([
        gitIn(t, ['status', '--porcelain', '--', rel]),
        gitIn(t, ['log', '--format=%h', `origin/${ref || 'HEAD'}..HEAD`, '--', rel]),
      ]);
      if (dirty || ahead) return { path: p, edited: true };
      found = found || { path: p, edited: false };
    }
  }
  return found;
}
// Plain GETs revalidate with ETags (a 304 is free) and a rate-limited answer pauses REST until the reset: gh-cache.js.
// the cache's REST fetches count too: a 304 is free, anything else costs a call
const meteredFetch = (url, opts) => { const stack = new Error().stack; return fetch(url, opts).then(r => { ghMeter.meter(r.status === 304 ? 'free' : 'rest', stack); return r; }); };
const ghCache = require('./gh-cache').createGhCache({ run: ghJsonRaw, fetch: meteredFetch, token: () => ghTokenGet(), onUnauthorized: () => { ghToken = null; } });
const ghJson = ghCache.ghJson;
const releases = require('./releases-main')({ send, ghJson, ghGraphql, stateDir: STATE_DIR, findLocal: releasesFindLocal,
  away: userAway,
  startAgent: (cwd, prompt) => createAgent(cwd, null, prompt),
  fixRun: (run) => fixActionRun(run),
  fixPr: (pr) => fixPr(pr),
  // the ClickUp release ticket whose name ends with `suffix`, in list `listId` (this user's ClickUp token)
  clickupFindTask: async (listId, suffix) => {
    if (!settings.clickupToken || !/^\d+$/.test(String(listId))) return null;
    const r = await fetch(`https://api.clickup.com/api/v2/list/${listId}/task?include_closed=true&order_by=created&reverse=false&page=0`, { headers: { Authorization: settings.clickupToken } }).catch(() => null);
    if (!r || !r.ok) return null;
    const j = await r.json().catch(() => ({}));
    const t = (j.tasks || []).find(x => String(x.name || '').endsWith(suffix));
    return t ? { url: t.url, name: t.name } : null;
  },
  notify: (title, body, url, onClick) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, silent: true });
    n.on('click', () => {
      if (!onClick) return shell.openExternal(url).catch(() => {});
      if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); }
      onClick();
    });
    n.show();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(true);
  },
  whoami: async () => ({ github: await fetchGhLogin(), clickup: settings.clickupToken ? (await clickupWhoAmI(settings.clickupToken).catch(() => ({}))).id || null : null }) }); // Releases board — self-contained, see releases-*.js

// Latest run on any branch for one workflow. per_page=1 keeps it to a single
// row; a workflow that has never run comes back with an empty list, not an error.
async function fetchWorkflowRun(w) {
  const base = { key: wfKey(w.repo, w.file), repo: w.repo, file: w.file, name: w.name || w.file };
  const res = await ghJson(['api', `/repos/${w.repo}/actions/workflows/${w.file}/runs?per_page=1`], undefined, { paidGapMs: 30e3 }); // polled every 10 s while running: a changed answer is reused 30 s
  if (res.error) {
    return { ...base, state: 'none', error: res.error, errorCode: res.errorCode || null,
      url: `https://github.com/${w.repo}/actions/workflows/${w.file}` };
  }
  const run = (res.data && res.data.workflow_runs && res.data.workflow_runs[0]) || null;
  const actorOf = (r) => (r.actor && r.actor.login) || (r.triggering_actor && r.triggering_actor.login) || '';
  if (!run) {
    return { ...base, state: 'none', url: `https://github.com/${w.repo}/actions/workflows/${w.file}` };
  }
  return {
    ...base,
    // run.name is the workflow's own `name:` from GitHub — the alias the user sees
    // there. It wins over anything we cached at add-time, which may just be the file.
    name: run.name || w.name || w.file,
    state: runState(run),
    conclusion: run.conclusion || '',
    status: run.status || '',
    branch: run.head_branch || '',
    actor: actorOf(run),
    // false ONLY when we know the login and it differs — an unresolved login
    // leaves this undefined, which the badge treats as mine (fails loud).
    mine: ghLogin ? actorOf(run) === ghLogin : undefined,
    event: run.event || '',
    sha: run.head_sha || '',
    runNumber: run.run_number || 0,
    title: run.display_title || run.head_commit && run.head_commit.message || '',
    startedAt: run.run_started_at || run.created_at || '',
    updatedAt: run.updated_at || '',
    url: run.html_url || `https://github.com/${w.repo}/actions/workflows/${w.file}`,
  };
}

// "Fix" on a failed run: a fix/ci-N worktree off the failed branch, with an agent
// told to read the failed log and fix it. Clicking again reuses that worktree.
async function fixActionRun(run) { return startFixAgent(fixRunPlan, run); }

// "Fix" on a PR with failing checks: a normal agent in the repo's checkout (no worktree) that
// pushes fixes to the PR until its checks are green (actions-core.js fixPrPlan).
// → the fixing agent's id. One agent per PR: if one already holds it (prClaimFor) that one is the answer, and the
// Fix button opens it instead of starting another.
async function fixPr(pr, { quiet = false, open = false } = {}) {
  const owner = prClaimFor(pr && pr.url);
  if (owner) {
    if (open) { send({ type: 'focused', id: owner.id }); focusedAgentId = owner.id; send({ type: 'toast', text: `@${owner.agentName || 'An agent'} is already on #${pr.number}` }); }
    return owner.id;
  }
  const id = await startFixAgent(fixPrPlan, pr, quiet);
  const a = typeof id === 'number' && agents.get(id), key = prClaimKey(pr && pr.url);
  if (a && key) { prClaim(prClaims(), key, a.sessionId, sessionLive); saveState(); }
  return id;
}
const prClaims = () => settings.prClaims || (settings.prClaims = {}); // key → { session, at }; saved with settings, so restarts keep it
const sessionAgent = (s) => { for (const a of agents.values()) if (a.sessionId === s && !a.archived) return a; return null; };
const sessionLive = (s) => !_stateRestored || !!sessionAgent(s); // before agents are restored nobody is dead yet
function prClaimFor(url) { const key = prClaimKey(url), s = key && prOwner(prClaims(), key, sessionLive); return s ? sessionAgent(s) : null; } // → the open agent holding this PR
// The holder is idle while its PR is red (a new failure, a new conflict): send it back once per head sha rather
// than start a second agent. A holder mid-turn or on a permission prompt is left alone.
function nudgeClaimant(a, p) {
  if (!a.isWaiting || a.permSent || autoNudged.get(p.url) === p.headSha) return;
  autoNudged.set(p.url, p.headSha);
  const what = [(p.mergeable === 'CONFLICTING' || p.mergeState === 'DIRTY') && 'conflicts', p.checks === 'fail' && 'has failing checks'].filter(Boolean).join(' and ');
  queuePeerInjection(a.id, { id: 'automerge-' + Date.now(), hop: 0, header: `Overlord auto-merge: ${p.url} ${what} (head ${String(p.headSha || '').slice(0, 7)}). You hold this PR: get it mergeable and green. If you can't, call pr_release so another agent takes it.` });
}
// pr_claim / pr_release from any agent (mcp/tools.js)
const prClaimsApi = {
  claim(agentId, ref) {
    const a = agents.get(agentId), key = prClaimKey(ref);
    if (!a || !key) return { error: `Not a PR: "${ref}". Pass its url or owner/repo#number.` };
    const r = prClaim(prClaims(), key, a.sessionId, sessionLive);
    if (!r.ok) { const o = sessionAgent(r.owner); return { error: `@${(o && o.agentName) || 'another agent'} is already working on this PR. Leave it to them.` }; }
    saveState(); return { text: 'Claimed. No other agent will be sent to this PR until you call pr_release or your session closes.' };
  },
  release(agentId, ref) {
    const a = agents.get(agentId), key = prClaimKey(ref);
    if (!a || !key) return { error: `Not a PR: "${ref}".` };
    if (!prRelease(prClaims(), key, a.sessionId)) return { text: 'You did not hold this PR.' };
    saveState(); return { text: 'Released.' };
  },
  ...prActions(),
};
// The PRs panel's buttons for agents (mcp pr_*) and the local API. Each → a result, or { error }.
function prActions() {
  const known = () => [...((settings.prCache || {}).prs || []), ...prExtra.map(p => ({ ...p, extra: true }))];
  // A PR Overlord lists: open, in a watched repo. One just opened isn't polled yet, so poll once before giving up.
  async function find(ref) {
    const key = prClaimKey(ref);
    if (!key) return { error: `Not a PR: "${ref}". Pass its url or owner/repo#number.` };
    let p = known().find(x => String(x.url).toLowerCase() === key);
    if (!p) { await pollPRs(); p = known().find(x => String(x.url).toLowerCase() === key); }
    return p ? { p } : { error: `${ref} is not in Overlord's PR list: it is closed, or its repo is not watched (PR settings).` };
  }
  const row = (p) => {
    const holder = prClaimFor(p.url);
    return { url: p.url, repo: p.repo, number: p.number, title: p.title, author: p.author, mine: !!p.mine, draft: !!p.isDraft,
      checks: p.checks, failed: p.failed || 0, mergeable: p.mergeable, mergeState: p.mergeState, reviewDecision: p.reviewDecision,
      reviewRequested: !!p.requested, behindBy: p.behindBy ?? null, autoMerge: !!p.autoMerge, autoPhase: p.autoPhase || null,
      hidden: p.archived ? 'archived' : p.muted ? 'muted' : p.snoozed ? 'snoozed' : null, heldBy: holder ? holder.agentName || `agent ${holder.id}` : null };
  };
  return {
    list: ({ mine } = {}) => ({ prs: known().filter(p => !mine || p.mine).map(row) }),
    async autoMerge(refs, on) {
      const urls = [];
      for (const ref of refs) {
        const r = await find(ref); if (r.error) return r;
        if (on && r.p.extra && r.p.isDraft) return { error: `${r.p.url} is a draft: mark it ready (gh pr ready) first.` };
        if (on && r.p.isCrossRepository) return { error: `${r.p.url} comes from a fork: Overlord can't push fixes to it.` };
        urls.push(r.p.url);
      }
      return { urls: setPrAutoMerge(urls, on) };
    },
    async merge(ref) { const r = await find(ref); if (r.error) return r; const error = await mergePrNow(r.p.url); return error ? { error } : { merged: r.p.url }; },
    async approve(ref) { const r = await find(ref); if (r.error) return r; const error = await approvePrNow(r.p.url); return error ? { error } : { approved: r.p.url }; },
    async fix(ref) {
      const r = await find(ref); if (r.error) return r;
      const id = await fixPr(r.p, { quiet: true });
      if (typeof id !== 'number') return { error: (id && id.error) || 'The fix agent did not start.' };
      const a = agents.get(id); return { agentId: id, agent: (a && a.agentName) || null };
    },
    // The watched-repo list (PR settings), as the local API's pr_repos_*: add switches watching on; release repos stay.
    repos({ add = [], remove = [] } = {}) {
      const lc = (r) => r.toLowerCase(), c = settings.prSettings || {}, cur = [...(c.repos || [])], locked = releases.releaseRepos();
      const bad = [...add, ...remove].find(r => !PR_REPO_RE.test(r)); if (bad) return { error: `not owner/name: ${bad}` };
      const lock = locked.find(r => remove.some(x => lc(x) === lc(r))); if (lock) return { error: `${lock} is a release repo: the whole team watches it` };
      if (add.length || remove.length) {
        const drop = new Set(remove.map(lc)), repos = cur.filter(r => !drop.has(lc(r)));
        for (const r of add) if (!repos.some(x => lc(x) === lc(r))) repos.push(r);
        savePrSettings({ ...c, enabled: add.length ? true : !!c.enabled, repos });
      }
      const s = settings.prSettings || {};
      return { enabled: !!s.enabled, repos: [...(s.repos || [])], locked };
    },
    async hide(ref, how, undo, hours) {
      if (!['archive', 'mute', 'snooze'].includes(how)) return { error: 'how must be archive, mute or snooze' };
      const r = await find(ref); if (r.error) return r;
      handleIpc({ type: (undo ? 'un' + how : how) + 'Pr', key: r.p.key, untilMs: Date.now() + (Number(hours) > 0 ? Number(hours) : 24) * 3600e3 });
      return { url: r.p.url, hidden: undo ? null : how };
    },
  };
}

// Fix chat (the chat's ⋯ menu): the chat as shown and its terminal (pictured offscreen from the renderer's buffer
// HTML, so the user sees nothing) are saved, and a new agent in Overlord's repo finds why they differ and fixes the
// renderer.
async function fixChat(msg) {
  if (app.isPackaged) return send({ type: 'toast', text: 'Fix chat needs Overlord run from its source checkout' });
  const a = agents.get(msg.id); if (!a || !mainWindow) return;
  const dir = path.join(os.tmpdir(), 'overlord-fixchat', String(Date.now())); fs.mkdirSync(dir, { recursive: true });
  const f = (n) => path.join(dir, n);
  const z = mainWindow.webContents.getZoomFactor(); // rects are CSS px, capturePage wants DIP (app zoom)
  const shot = async (r, n) => fs.writeFileSync(f(n), (await mainWindow.webContents.capturePage({ x: Math.round(r.x * z), y: Math.round(r.y * z), width: Math.round(r.width * z), height: Math.round(r.height * z) })).toPNG());
  await shot(msg.rect, 'chat.png');
  if (msg.rowRect) await shot(msg.rowRect, 'list-row.png');
  // Main's real state (from the transcript + PTY) next to what the list and the chat show.
  const real = { shown: shownStatus(a), isWaiting: !!a.isWaiting, bgTasks: a.bgTasks ? a.bgTasks.size : 0, askIds: a.askIds ? a.askIds.size : 0, permSent: !!a.permSent,
    tools: [...(a.toolIds || [])].map(t => a.toolNames.get(t) || '?'), spinnerText: a.spinnerText || '', claudeReady: !!a.claudeReady, crashed: a.crashed || null };
  fs.writeFileSync(f('state.json'), JSON.stringify({ main: real, renderer: msg.state || null }, null, 2));
  const page = `<!doctype html><meta charset="utf-8"><body style="margin:0;overflow:hidden;background:${msg.bg}"><pre style="margin:0;padding:8px;display:inline-block;color:${msg.fg};font:13px/1.2 'Cascadia Mono',Consolas,monospace">${msg.cli || ''}</pre></body>`;
  fs.writeFileSync(f('cli.html'), page); fs.writeFileSync(f('cli.txt'), msg.cliText || ''); fs.writeFileSync(f('chat.html'), msg.chatHtml || '');
  const w = new BrowserWindow({ show: false, width: Math.ceil((msg.cols || 120) * 8 + 24), height: Math.ceil((msg.rows || 40) * 15.6 + 24), webPreferences: { offscreen: true } });
  try { await w.loadFile(f('cli.html')); await new Promise(r => setTimeout(r, 300)); fs.writeFileSync(f('cli.png'), (await w.webContents.capturePage()).toPNG()); } finally { w.destroy(); }
  const p = (n) => f(n).replace(/\\/g, '/');
  const prompt = [
    `Overlord's chat view renders agent "${a.title || a.agentName || 'Agent'}" differently from its terminal. Find why and fix the renderer.`,
    `- Terminal (the truth): ${p('cli.png')}, its text (last 400 rows): ${p('cli.txt')}`,
    `- Chat view as shown: ${p('chat.png')}, its DOM: ${p('chat.html')}`,
    a.jsonlFile ? `- Transcript: ${a.jsonlFile.replace(/\\/g, '/')}` : '',
    `- State: ${p('state.json')} (main = real state from transcript/PTY; renderer = what the agent list (list) and chat (chatBusy, tools) show)${msg.rowRect ? `, its list row: ${p('list-row.png')}` : ''}`,
    `Also check the status: does the list row and the chat show the agent as working / waiting / needing input exactly when it really is (main state, transcript tail, terminal)? A mismatch (e.g. list says idle while it works, or the chat shows a running turn that ended) is a bug: find its root cause (index.html agentStatus/silent, main.js shownStatus and status sends, chat-ui.js busy) and fix it too.`,
    `Look at both pictures and list every difference: missing, extra or wrong text, state, options, colours, layout. Find each one's root cause in the renderer (chat-ui.js, chat-core.js, timeline-core.js, chat.css, index.html) and fix it so this case renders like the terminal from now on. Pure logic gets a test in chat-core.test.js or timeline-core.test.js.`,
    `That agent is live: never type into, resume or fork its session. Other agents edit this repo: commit only your own lines, bump package.json, don't push.`,
  ].filter(Boolean).join('\n');
  fs.writeFileSync(f('prompt.md'), prompt);
  // argPrompt: claude submits it at boot - a prompt typed into a warm spare got lost. Shell-safe: no quotes, tmp path has no spaces.
  createAgent(APP_DIR, null, `Read ${p('prompt.md')} and do what it says.`);
}

async function startFixAgent(planFor, target, quiet) {
  // The last actions poll already walked every checkout; rescan only if it missed this repo.
  const wts = (settings.worktrees || []).map(w => w.path);
  let plan = planFor(target, lastCheckoutInfos || [], wts);
  if (plan.error) plan = planFor(target, (await Promise.all(localCheckoutDirs().map(checkoutInfo))).filter(Boolean), wts);
  if (plan.error && target && target.repo && await findOrCloneCheckout(target.repo)) {
    plan = planFor(target, (await Promise.all(localCheckoutDirs().map(checkoutInfo))).filter(Boolean), wts);
  }
  if (plan.error) { send({ type: 'toast', text: plan.error }); return { error: plan.error }; }
  if (!plan.branch) return createAgent(plan.repoDir, null, plan.prompt, false, undefined, quiet); // PR fix: no worktree
  // Reuse by folder, not by settings entry: an earlier click (or another checkout of the
  // same repo) may have made it without a matching entry, and git refuses to re-add it.
  let dir = wt.worktreePath(plan.repoDir, wt.safeBranch(plan.branch));
  if (!fs.existsSync(dir)) {
    // createWorktree fetches its base — that covers a sha, not an origin/<branch> ref.
    if (plan.startPoint.startsWith('origin/')) await gitIn(plan.repoDir, ['fetch', 'origin', plan.base, '--quiet'], 60000);
    // Keep the repo's defaultBase — a one-off fix shouldn't change where features start.
    const prevBase = (projectConfig(plan.repoDir) || {}).defaultBase;
    dir = (await doCreateWorktree({ repo: plan.repoDir, branch: plan.branch, base: plan.startPoint })).path;
    projectConfig(plan.repoDir).defaultBase = prevBase || 'dev'; saveState();
  }
  protectClaudeConfig([{ repo: plan.repoDir, path: dir }]);
  return createAgent(dir, null, plan.prompt, false, undefined, quiet);
}

// The local checkouts Overlord already knows about: every agent's cwd plus every
// feature worktree. No new setting — a repo you never open can't have work waiting.
function localCheckoutDirs() {
  const dirs = new Set();
  for (const a of agents.values()) if (a.cwd) dirs.add(a.cwd);
  for (const w of settings.worktrees || []) if (w.path) dirs.add(w.path);
  for (const d of settings.knownProjects || []) dirs.add(d);
  return [...dirs].filter(d => fs.existsSync(d));
}

// A repo Overlord has no project for: look for it beside the ones it knows (C:\Work\*),
// else clone it there. Either way it becomes a project in the sidebar. Returns its dir or null.
async function findOrCloneCheckout(repo) {
  if (!WF_REPO_RE.test(repo)) return null;
  const roots = [...new Set(localCheckoutDirs().filter(d => !findWorktree(d)).map(d => path.dirname(d)))];
  let found = null;
  for (const root of roots) {
    let names = [];
    try { names = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch { continue; }
    const infos = await Promise.all(names.map(n => checkoutInfo(path.join(root, n))));
    const hit = infos.find(i => i && i.repo.toLowerCase() === repo.toLowerCase() && !findWorktree(i.dir));
    if (hit) { found = hit.dir; break; }
  }
  if (!found) {
    const root = roots[0] || os.homedir();
    const dest = path.join(root, repo.split('/')[1]);
    if (fs.existsSync(dest)) return null; // a different folder already has that name — don't touch it
    send({ type: 'toast', text: `Cloning ${repo} into ${dest}…` });
    if (await gitIn(root, ['clone', `https://github.com/${repo}.git`, dest], 10 * 60 * 1000) === null || !fs.existsSync(dest)) {
      send({ type: 'toast', text: `Couldn't clone ${repo}` });
      return null;
    }
    found = dest;
  }
  settings.knownProjects = [...new Set([...(settings.knownProjects || []), found])];
  saveState();
  send({ type: 'settings', settings: publicSettings() });
  return found;
}

// Hang an { count, title } badge on each row: how far your local branches run
// ahead of the branch that workflow last deployed. That gap is the PR you owe.
let lastCheckoutInfos = null; // fixActionRun reuses the poll's scan
async function annotateAhead(rows) {
  const targets = rows.filter(r => !r.error && r.branch);
  if (!targets.length) return;
  const infos = (await Promise.all(localCheckoutDirs().map(checkoutInfo))).filter(Boolean);
  lastCheckoutInfos = infos;
  if (!infos.length) return;
  const now = Date.now();
  await Promise.all(targets.map(async (r) => {
    // Same branch checked out twice (repo + worktree) counts once. A checkout
    // sitting ON the deploy branch is skipped — no PR to open from dev to dev.
    const seen = new Set();
    const mine = infos.filter(i => i.repo.toLowerCase() === r.repo.toLowerCase()
      && i.branch && i.branch !== r.branch && !seen.has(i.branch) && seen.add(i.branch));
    const counts = [];
    for (const i of mine) {
      const n = await aheadOf(i.dir, r.branch, now);
      if (n) counts.push({ branch: i.branch, count: n });
    }
    r.ahead = aheadSummary(counts, r.branch);
  }));
}

async function pollActions() {
  const cfg = settings.actionsSettings;
  const wfs = sanitizeWorkflows(cfg && cfg.workflows);
  if (!cfg || !cfg.enabled || !wfs.length) return [];
  await fetchGhLogin(); // needed to tell my failed deploys from everyone else's
  const rows = await Promise.all(wfs.map(fetchWorkflowRun));
  const failed = rows.filter(r => r.error);
  if (failed.length === rows.length) {
    // Every workflow failed — almost always gh missing/logged out, not N bad repos.
    const emsg = failed[0].error;
    if (!actionsGhErrorLogged) { console.log('[Overlord] Actions poll failed:', emsg); actionsGhErrorLogged = true; }
    send({ type: 'actionsList', runs: null, error: emsg, errorCode: failed[0].errorCode || null });
    return rows;
  }
  actionsGhErrorLogged = false;
  try { await annotateAhead(rows); } catch (e) { console.log('[Overlord] Ahead-count failed:', e.message); }
  // Notify only on the transition into failure — a run that was already red last
  // poll has been reported once, and a first sighting isn't a transition at all.
  const prevStates = settings.actionsStates || {};
  for (const r of diffNewFailures(rows, prevStates)) notifyActionFailed(r);
  settings.actionsStates = {};
  for (const r of rows) if (!r.error) settings.actionsStates[r.key] = r.state;
  settings.actionsCache = rows;
  saveState();
  send({ type: 'actionsList', runs: rows, error: null });
  return rows;
}

function notifyActionFailed(r) {
  if (!Notification.isSupported()) return;
  const n = new Notification({
    title: `❌ Action failed · ${r.repo}`,
    body: `${r.name || r.file}${r.branch ? ' · ' + r.branch : ''}`,
    silent: true,
  });
  n.on('click', () => shell.openExternal(r.url).catch(() => {}));
  n.show();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(true);
}

// setTimeout, not setInterval: the delay depends on what the last poll saw, so
// a deploy in flight is picked up every 10s and an idle board every intervalSec.
let lastActionsRows = [];
let actionsGen = 0; // re-arming bumps it, so a tick still awaiting its poll doesn't start a second chain
function armActionsTimer() {
  if (actionsTimer) { clearTimeout(actionsTimer); actionsTimer = null; }
  const gen = ++actionsGen;
  const cfg = settings.actionsSettings;
  if (!cfg || !cfg.enabled) return;
  const tick = async () => {
    let rows = lastActionsRows;
    // nobody at the PC: rest like the PR watch, at the last pace, so the first tick back catches up. Minimised still
    // polls: that is when a failed run's notification matters.
    if (!userAway()) {
      try { rows = lastActionsRows = await pollActions(); } catch (e) { console.log('[Overlord] Actions poll error:', e.message); }
    }
    const c = settings.actionsSettings;
    if (gen !== actionsGen || !c || !c.enabled) return;
    actionsTimer = setTimeout(tick, nextPollDelay(rows, c.intervalSec));
  };
  tick();
}

// ── Transcript export ─────────────────────────────────
async function exportTranscript(id) {
  const a = agents.get(id);
  if (!a) return;
  if (!fs.existsSync(a.jsonlFile)) return;
  const content = await fs.promises.readFile(a.jsonlFile, 'utf-8');
  const lines = content.split('\n').filter(l => l.trim());
  const turns = [];
  for (const line of lines) {
    try {
      const r = JSON.parse(line);
      if (r.type === 'user') {
        const c = r.message?.content;
        let txt = '';
        if (typeof c === 'string') txt = c.trim();
        else if (Array.isArray(c)) txt = c.filter(b => b.type === 'text').map(b => b.text || '').join('\n').trim();
        if (txt) turns.push({ role: 'user', text: txt });
      } else if (r.type === 'assistant' && Array.isArray(r.message?.content)) {
        const texts = [], tools = [];
        for (const b of r.message.content) {
          if (b.type === 'text' && b.text) texts.push(b.text);
          else if (timelineCore.isNarration(b)) texts.push(b.thinking.trim());
          else if (b.type === 'tool_use') tools.push(b.name || 'unknown');
        }
        if (texts.length || tools.length) turns.push({ role: 'assistant', text: texts.join('\n'), tools });
      }
    } catch {}
  }
  const title = a.title || 'Untitled session';
  const stats = a.stats;
  const fmtDur = (ms) => { const s = Math.floor(ms / 1000); if (s < 60) return s + 's'; const m = Math.floor(s / 60); if (m < 60) return m + 'm ' + (s % 60) + 's'; return Math.floor(m / 60) + 'h ' + (m % 60) + 'm'; };
  let md = `# ${title}\n\n`;
  md += `**Project:** ${a.cwd}  \n`;
  md += `**Session:** ${a.sessionId}  \n`;
  md += `**Turns:** ${stats.turns} | **Duration:** ${fmtDur(stats.durMs)} | **Tokens:** ${(stats.inTok + stats.outTok).toLocaleString()}\n\n`;
  if (Object.keys(stats.tools).length > 0) {
    md += `## Tool Usage\n\n| Tool | Count |\n|------|-------|\n`;
    for (const [name, count] of Object.entries(stats.tools).sort((x, y) => y[1] - x[1])) md += `| ${name} | ${count} |\n`;
    md += '\n';
  }
  md += `## Conversation\n\n`;
  for (const t of turns) {
    if (t.role === 'user') md += `### User\n\n${t.text}\n\n`;
    else {
      md += `### Assistant`;
      if (t.tools && t.tools.length) md += ` *(used: ${t.tools.join(', ')})*`;
      md += `\n\n${t.text}\n\n`;
    }
  }
  const safeName = title.replace(/[^a-zA-Z0-9 ]/g, '').replace(/\s+/g, '-').toLowerCase();
  const defaultName = (safeName || 'session-export') + '.md';
  dialog.showSaveDialog(mainWindow, { title: 'Export Transcript', defaultPath: defaultName, filters: [{ name: 'Markdown', extensions: ['md'] }] })
    .then(r => { if (!r.canceled && r.filePath) fs.writeFileSync(r.filePath, md, 'utf-8'); });
}

// ── Usage polling (via API rate-limit headers) ────────
let usageInFlight = false;
// ── ClickUp raids ─────────────────────────────────────
// Tickets assigned to the signed-in user, on the boards they picked, in a "failed qa" status
// (or whatever the filter says) are raids on the island. The personal API token is the
// login: it identifies the user (GET /user) and authorises the polls. Everything the world
// needs is normalised by clickup-core; this section only does the I/O.
const cu = require('./clickup-core');
const mc = require('./mention-core');
let clickupMembersCache = null; // { at, members } for @-mentions
const CLICKUP_API = 'https://api.clickup.com/api/v2';
const CLICKUP_TIMEOUT_MS = 20000;
let clickupTimer = null, clickupInFlight = false, clickupSeeded = false, clickupErrorLogged = false;
let lastClickup = { tasks: [], error: null, fetchedAt: 0 };

function clickupCfg() {
  const c = settings.clickupSettings || {};
  // Raids only exist in the World game, so they are off (no polling) while it is.
  return { enabled: !!c.enabled && !!settings.worldEnabled, teamId: String(c.teamId || ''), lists: cu.sanitizeLists(c.lists), statuses: Array.isArray(c.statuses) && c.statuses.length ? c.statuses : ['failed qa'],
    fightStatuses: Array.isArray(c.fightStatuses) ? c.fightStatuses : ['in development'], platformMap: cu.sanitizePlatformMap(c.platformMap),
    intervalSec: Math.max(30, Number(c.intervalSec) || 60), onlyMine: c.onlyMine !== false, user: c.user && c.user.id ? c.user : null, platformField: String(c.platformField || 'platform') };
}
// One JSON GET. Resolves { status, json } or rejects with a message fit for the settings panel.
function clickupGet(path, token) { return clickupReq('GET', path, token); }
function clickupReq(method, path, token, body) {
  return new Promise((resolve, reject) => {
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), CLICKUP_TIMEOUT_MS);
    const headers = { authorization: token, accept: 'application/json' }; if (body !== undefined) headers['content-type'] = 'application/json';
    fetch(CLICKUP_API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl.signal })
      .then(async (r) => { clearTimeout(to); let json = null; try { json = await r.json(); } catch {} if (r.status === 401) return reject(new Error('Token rejected (401)')); if (r.status === 429) return reject(new Error('Rate limited (429) — try again in a minute')); if (r.status >= 400) return reject(new Error((json && (json.err || json.error)) || ('HTTP ' + r.status))); resolve({ status: r.status, json }); })
      .catch((e) => { clearTimeout(to); reject(new Error(e && e.name === 'AbortError' ? 'Timed out' : (e && e.message) || 'Network error')); });
  });
}
async function clickupWhoAmI(token) { const { json } = await clickupGet('/user', token); const u = json && json.user; if (!u || u.id == null) throw new Error('No user in reply'); return { id: String(u.id), username: u.username || '', email: u.email || '' }; }
async function clickupTeams(token) { const { json } = await clickupGet('/team', token); return ((json && json.teams) || []).filter(t => t && t.id).map(t => ({ id: String(t.id), name: t.name || '' })); }
// Spaces, then per space its folders (which carry their lists inline) and folderless lists.
async function clickupTree(token, teamId) {
  const { json } = await clickupGet(`/team/${encodeURIComponent(teamId)}/space?archived=false`, token);
  const spaces = (json && json.spaces) || [], foldersBySpace = {}, listsBySpace = {};
  for (const sp of spaces) {
    if (!sp || !sp.id) continue;
    const fo = await clickupGet(`/space/${encodeURIComponent(sp.id)}/folder?archived=false`, token); foldersBySpace[sp.id] = (fo.json && fo.json.folders) || [];
    const li = await clickupGet(`/space/${encodeURIComponent(sp.id)}/list?archived=false`, token); listsBySpace[sp.id] = (li.json && li.json.lists) || [];
  }
  return cu.buildTree(spaces, foldersBySpace, {}, listsBySpace);
}
// Every page of the watched lists for the signed-in user, then the status filter locally.
async function clickupTasks(token, cfg) {
  const out = [], listIds = cfg.lists.map(l => l.id), me = cfg.onlyMine && cfg.user ? cfg.user.id : null;
  for (let page = 0; page < 20; page++) {
    const { json } = await clickupGet(cu.taskQuery(cfg.teamId, listIds, page, me), token);
    const rows = (json && json.tasks) || [];
    for (const raw of rows) { const t = cu.normalizeTask(raw, { platformField: cfg.platformField }); if (!t) continue; const phase = cu.phaseOf(t.status, cfg.statuses, cfg.fightStatuses); if (!phase) continue; if (me && !cu.assignedTo(t, me)) continue; t.phase = phase; out.push(t); }
    if (rows.length < 100 || (json && json.last_page)) break;
  }
  return out;
}
function notifyRaid(t) {
  if (!settings.notifications || !Notification.isSupported()) return;
  const n = new Notification({ title: `⚔ Raid · ${t.priority.toUpperCase()}${t.platforms.length ? ' · ' + t.platforms.join(', ') : ''}`, body: t.name, silent: true });
  n.on('click', () => shell.openExternal(t.url).catch(() => {}));
  n.show();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(true);
}
async function pollClickup() {
  const cfg = clickupCfg(), token = settings.clickupToken;
  if (clickupInFlight || !cfg.enabled || !token || !cfg.teamId || !cfg.user || !cfg.lists.length) return;
  clickupInFlight = true;
  try {
    const tasks = await clickupTasks(token, cfg);
    const d = cu.diffRaids(tasks, settings.clickupSeen, Date.now(), clickupSeeded);
    settings.clickupSeen = d.seen; clickupSeeded = true;
    for (const t of d.spawned) if (t.priority === 'high' || t.priority === 'urgent') notifyRaid(t);
    lastClickup = { tasks: tasks.map(t => ({ ...t, since: d.seen[t.id] })), error: null, fetchedAt: Date.now() };
    clickupErrorLogged = false;
    saveState();
  } catch (e) {
    lastClickup = { ...lastClickup, error: e.message || String(e) };
    if (!clickupErrorLogged) { clickupErrorLogged = true; console.log('[Overlord] ClickUp poll failed:', lastClickup.error); }
  }
  clickupInFlight = false;
  send({ type: 'clickupList', ...lastClickup });
}
function armClickupTimer() {
  if (clickupTimer) { clearInterval(clickupTimer); clickupTimer = null; }
  const cfg = clickupCfg();
  if (!cfg.enabled) { if (lastClickup.tasks.length || lastClickup.error) { lastClickup = { tasks: [], error: null, fetchedAt: 0 }; send({ type: 'clickupList', ...lastClickup }); } return; }
  pollClickup();
  clickupTimer = setInterval(pollClickup, cfg.intervalSec * 1000);
}

let usageHeadersLogged = false; // log the rate-limit header names once, not every poll
// Set before any programmatic quit so the close confirmation doesn't block it.
let forceQuit = false;
const { parseModelWeekly, parseOauthUsage, carryModelWeekly, appendUsageSample, usageMeters, stampWindowCosts, pastUnstamped, applyBackfill, ranOnActive, agentShares } = require('./usage-core');
const { scanCosts, sumCost, sumTokens, sumCostBy, KEEP_MS: COST_KEEP_MS } = require('./api-cost');
// What each meter's current window would have cost at API prices, from every transcript on this machine.
// The transcript walk (every .jsonl under ~/.claude/projects, stat'd one by one) runs at most every
// COST_SCAN_MS; the per-meter sums from the cached rows are cheap and follow every usage poll.
const COST_SCAN_MS = 10 * 60 * 1000;
// Each meter's % split across agents: their $ share of the window's spend on the active login (api-cost.js rows by session).
// Spend by an agent that ran on another login that time belongs to that login's meter, so it is left out; sessions no
// agent of ours owns (a CLI in a terminal) go under '' and count as the active login.
function computeAgentShares(usage, now) {
  const bySid = new Map(), active = loadAccounts().activeLabel || null;
  for (const a of agents.values()) for (const s of [...(a.sessions || []), a.sessionId]) if (s) bySid.set(s, a);
  const out = {};
  for (const m of usageMeters(usage)) {
    const end = m.reset > now ? m.reset : now;
    const by = sumCostBy(end - m.span, now, m.key.startsWith('m:') ? m.key.slice(2) : '', (sid, t) => {
      const a = bySid.get(sid);
      return !a ? '' : ranOnActive(a.runLog, a.account, t, active) ? String(a.id) : null;
    });
    out[m.key] = agentShares(by, m.pct);
  }
  return out;
}
let lastUsageShares = null;
let lastUsageCost = null, lastUsageTokens = null, costScanning = false, lastCostScanAt = 0;
async function sendUsageCost(usage) {
  if (costScanning) return;
  costScanning = true;
  try {
    const now = Date.now();
    if (now - lastCostScanAt >= COST_SCAN_MS) { lastCostScanAt = now; await scanCosts(path.join(os.homedir(), '.claude', 'projects'), now, path.join(STATE_DIR, 'cost-cache.json')); } // kept on disk: a restart reads only what's new
    const cost = {}, tokens = {};
    for (const m of usageMeters(usage)) {
      const end = m.reset > now ? m.reset : now, model = m.key.startsWith('m:') ? m.key.slice(2) : '';
      cost[m.key] = sumCost(end - m.span, now, model);
      tokens[m.key] = sumTokens(end - m.span, now, model);
    }
    lastUsageCost = cost; lastUsageTokens = tokens;
    lastUsageShares = computeAgentShares(usage, now);
    send({ type: 'usageCost', cost, tokens, shares: lastUsageShares });
    // Each window's $ rides in the history, so past weeks/sessions keep their "100% = $X" after the transcripts age out.
    stampWindowCosts(loadUsageHistory()[usageAccountKey()], usageMeters(usage), now, sumCost, now - COST_KEEP_MS, sumTokens);
    backfillUsageCosts();
  } catch (e) { console.log('[Overlord] API cost scan failed:', e.message); }
  finally { costScanning = false; }
}
// Usage readings over time, per account (one login's limits say nothing about another's), for the meter charts.
const USAGE_HISTORY_FILE = path.join(STATE_DIR, 'usage-history.json');
let usageHistory = null; // { [account]: [{ t, h, w, 'm:<model>' }] }, loaded on first use
// The active saved account first: a switch only swaps the credentials file, and `claude auth status`
// keeps reporting the previous login's email (it reads ~/.claude.json), which mixed two accounts' history.
function usageAccountKey(label) {
  const data = loadAccounts(), acct = data.accounts.find(a => a.label === (label || data.activeLabel));
  if (label && label !== data.activeLabel) return acct ? acct.email || acct.label : null;
  return acct?.email || acct?.label || getAccountEmail() || 'default';
}
// Another login's reading (usage bar viewing it): its own history, so its charts fill in too.
function recordAccountUsage(label, usage) {
  const key = usageAccountKey(label);
  if (!key || !usage || label === loadAccounts().activeLabel) return;
  const all = loadUsageHistory(), before = (all[key] || []).length;
  all[key] = appendUsageSample(all[key], usage, usage.fetchedAt || Date.now());
  if (all[key].length !== before) saveUsageHistory();
}
function loadUsageHistory() {
  if (!usageHistory) { try { usageHistory = JSON.parse(fs.readFileSync(USAGE_HISTORY_FILE, 'utf8')) || {}; } catch { usageHistory = {}; } }
  return usageHistory;
}
function recordUsage(usage) {
  sendUsageCost(usage);
  const all = loadUsageHistory(), key = usageAccountKey();
  const before = (all[key] || []).length;
  all[key] = appendUsageSample(all[key], usage, usage.fetchedAt);
  // A poll inside the 10-min spacing only refreshes the newest sample in memory; the file is
  // rewritten when a sample is added (<= 6 writes an hour), so at most 10 min of readings can be lost.
  if (all[key].length === before) return;
  saveUsageHistory();
}
function saveUsageHistory() {
  // ponytail: plain write, a torn file only loses chart history, never state
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(USAGE_HISTORY_FILE, JSON.stringify(loadUsageHistory())); } catch (e) { console.log('[Overlord] Failed to save usage history:', e.message); }
}
// Once per run: past windows (every account) older than the live scan get their $ from a low-priority
// child that streams all transcripts. Windows with nothing on this machine are stamped $0, so not retried.
let usageBackfillStarted = false;
function backfillUsageCosts() {
  if (usageBackfillStarted) return;
  usageBackfillStarted = true;
  const todo = Object.values(loadUsageHistory()).flatMap(pts => pastUnstamped(pts, Date.now()));
  if (!todo.length) return;
  const child = require('child_process').fork(path.join(__dirname, 'usage-backfill.js'), [], { stdio: 'ignore' });
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch {}
  child.on('message', (sums) => {
    applyBackfill(todo, sums);
    saveUsageHistory();
    send({ type: 'usageStamped' });
    console.log('[Overlord] Usage $ and tokens backfilled for', todo.length, 'windows');
  });
  child.on('error', (e) => console.log('[Overlord] Usage backfill failed:', e.message));
  child.send({ root: path.join(os.homedir(), '.claude', 'projects'), wins: todo.map(({ start, end, model }) => ({ start, end, model })) });
}
let lastUsage = null;

// Your claude.ai login from Chrome, handed over by chrome-extension/ (Google SSO stays in your own browser). Loopback only,
// from the extension's fixed origin only, write-only: it lands in the jar of each Overlord account whose organization
// it belongs to, and that account's Claude chat reloads signed in. Self-check of the pure parts: claude-chat.test.js
function startClaudeLoginServer() {
  const orgOf = (creds) => creds?.claudeAiOauth?.organizationUuid || null;
  const srv = http.createServer((req, res) => {
    const done = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method !== 'POST' || req.url !== '/claude-login' || req.headers.origin !== EXT_ORIGIN) return done(403, { error: 'forbidden' });
    let raw = ''; req.on('data', (c) => { raw += c; if (raw.length > 256 * 1024) req.destroy(); });
    req.on('end', async () => {
      try {
        const { cookies, orgs } = JSON.parse(raw);
        let mainCreds = null; try { mainCreds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')); } catch {}
        const accounts = [{ key: getAccountEmail(), org: orgOf(mainCreds) }, ...loadAccounts().accounts.map((a) => ({ key: a.label, org: orgOf(a.credentials) }))];
        const jars = jarsForOrgs(orgs, accounts), list = webCookies(cookies), sk = (list.find((c) => c.name === 'sessionKey') || {}).value;
        if (!sk) return done(400, { error: 'no claude.ai login' });
        for (const key of jars) {
          const partition = claudeWebPartition(key), ses = require('electron').session.fromPartition(partition);
          const had = (await ses.cookies.get({ url: 'https://claude.ai/', name: 'sessionKey' }))[0];
          if (had && had.value === sk) continue; // the extension re-sends every 5 minutes: same login, nothing to do
          for (const c of list) await ses.cookies.set(c).catch((e) => flog(`claude login: cookie ${c.name}: ${e.message}`));
          flog(`claude login from Chrome → ${key}`);
          if (claudeChat) claudeChat.reloadPartition(partition);
        }
        done(200, { accounts: jars.length });
      } catch (e) { done(400, { error: e.message }); }
    });
  });
  srv.on('error', (e) => flog(`claude login server: ${e.message}`)); // port taken (a second Overlord): the extension reaches the first
  srv.listen(LOGIN_PORT, '127.0.0.1');
}
function getApiKey() {
  try {
    const creds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
    return creds?.claudeAiOauth?.accessToken || null;
  } catch { return null; }
}

// ── Account switching ─────────────────────────────────
function loadAccounts() {
  try {
    if (!fs.existsSync(ACCOUNTS_PATH)) return { accounts: [], activeLabel: null };
    return JSON.parse(fs.readFileSync(ACCOUNTS_PATH, 'utf8'));
  } catch { return { accounts: [], activeLabel: null }; }
}

function saveAccountsFile(data) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(ACCOUNTS_PATH, JSON.stringify(data, null, 2));
}

function getAccountMeta() {
  try {
    const creds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
    const oauth = creds?.claudeAiOauth;
    if (!oauth) return {};
    return {
      subscriptionType: oauth.subscriptionType || null,
      rateLimitTier: oauth.rateLimitTier || null,
    };
  } catch { return {}; }
}

// `claude auth status` spawns the whole CLI (~1-3s) — never run it synchronously,
// it used to freeze the app during startup. Fetch in background, push accountInfo
// to the renderer when it lands.
let _cachedAuthStatus = null;
let _authStatusChecked = false;
function refreshAuthStatus(force) {
  if (_authStatusChecked && !force) return Promise.resolve();
  _authStatusChecked = true;
  return new Promise(resolve => {
    execFile('claude', ['auth', 'status'], { timeout: 15000, windowsHide: true, shell: process.platform === 'win32' }, (err, stdout) => {
      if (!err) {
        try {
          _cachedAuthStatus = JSON.parse(stdout.trim());
          send({ type: 'accountInfo', ...getCurrentAccountInfo() });
        } catch {}
      }
      resolve();
    });
  });
}

function getAccountEmail() {
  if (!_cachedAuthStatus) refreshAuthStatus();
  return _cachedAuthStatus?.email || null;
}

function getCurrentAccountInfo() {
  const data = loadAccounts();
  const meta = getAccountMeta();
  const email = getAccountEmail();
  const hasCredentials = !!getApiKey();
  return {
    activeLabel: data.activeLabel || null,
    email,
    meta,
    hasCredentials,
    accounts: data.accounts.map(a => ({ label: a.label, email: a.email, meta: a.meta, signedIn: a.label === data.activeLabel ? hasCredentials : !acctCore.needsSignIn(data, a) })),
  };
}

async function switchAccount(label, auto) {
      // A saved token near expiry makes the CLI refresh it right after the swap, which the credential
      // guard below would take for the old login's refresh and undo, leaving a revoked refresh token.
      // Mint a fresh one first so the new login runs for hours without refreshing. Before the load below:
      // nothing may await between reading accounts.json and writing it back (see saveMinted).
      const pre = findAccount(loadAccounts(), label), so = pre?.credentials?.claudeAiOauth;
      if (so?.refreshToken && !acctCore.validToken(so, Date.now())) {
        try { await acctCore.mintUsageToken(pre); saveMinted(pre); } catch (e) { flog('switch: refresh of saved login failed:', e.message); }
      }
      // Labels drift: a save under a stale activeLabel once put mrnadel's token under mrnadel2, so both bars
      // read one login. Ask the server whose each token is (before the load below: no await after it).
      let curCreds = null; try { curCreds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')); } catch {}
      const [curWho, targetWho] = await Promise.all([acctCore.profileEmail(curCreds?.claudeAiOauth?.accessToken),
        acctCore.profileEmail(findAccount(loadAccounts(), label)?.credentials?.claudeAiOauth?.accessToken)]);
      const data = loadAccounts();
      const target = data.accounts.find(a => a.label === label);
      if (!target) return;
      // Save the current login under the account it really is (a login the CLI blanked after a
      // failed refresh is not saved over the last good copy)
      const curLabel = curWho ? acctCore.labelOf(data, curWho) : data.activeLabel;
      const curIdx = data.accounts.findIndex(a => a.label === curLabel);
      if (curIdx >= 0 && curCreds?.claudeAiOauth?.accessToken) { data.accounts[curIdx].credentials = curCreds; data.accounts[curIdx].meta = getAccountMeta(); }
      if (acctCore.needsSignIn(data, target, targetWho)) {
        flog('switch:', label, 'needs a sign-in: holds', targetWho ? 'a login of ' + targetWho : 'no login');
        saveAccountsFile(data);
        if (!auto) signInAs(target);
        return;
      }
      const fromLabel = curLabel || data.activeLabel;
      fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(target.credentials, null, 2));
      data.activeLabel = target.label;
      saveAccountsFile(data);
      _cachedAuthStatus = null;
      lastUsage = null;
      send({ type: 'accountInfo', ...getCurrentAccountInfo() });
      send({ type: 'usage', usage: null });
      moveAgentsToLogin();
      // Saved creds carry a refresh token — only open the browser if the CLI says they're dead.
      refreshAuthStatus(true).then(() => {
      if (_cachedAuthStatus?.loggedIn || auto) { guardCreds(fromLabel, target.credentials?.claudeAiOauth?.accessToken); fetchUsage(); return; } // auto: never pop a browser unasked
      signInAs(target);
      });
}
// `claude auth login` in the browser; whichever account is signed in is saved under its own label.
function signInAs(target) {
      send({ type: 'toast', text: `Sign in as ${target.label} in the browser` });
      const hint = /^[a-z0-9_.+-]+@[a-z0-9.-]+$/i.test(target.email || '') ? ['--email', target.email] : []; // goes through a shell
      const switchLoginProc = spawn('claude', ['auth', 'login', ...hint], { shell: true, stdio: 'ignore', detached: true });
      switchLoginProc.unref();
      let switchPrevToken = getApiKey();
      const switchCheckInterval = setInterval(() => {
        const newToken = getApiKey();
        if (newToken && newToken !== switchPrevToken) {
          clearInterval(switchCheckInterval);
          _cachedAuthStatus = null;
          Promise.all([acctCore.profileEmail(newToken), refreshAuthStatus(true)]).then(([who]) => {
            const switchData = loadAccounts();
            const lbl = (who && acctCore.labelOf(switchData, who)) || (who ? null : target.label);
            if (who && lbl !== target.label) send({ type: 'toast', text: `Signed in as ${who}, not ${target.label}` });
            const switchIdx = switchData.accounts.findIndex(a => a.label === lbl);
            if (switchIdx >= 0) {
              try { switchData.accounts[switchIdx].credentials = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')); } catch {}
              switchData.accounts[switchIdx].meta = getAccountMeta();
              switchData.accounts[switchIdx].email = who || getAccountEmail();
              delete switchData.accounts[switchIdx].usageToken;
              const from = switchData.activeLabel;
              switchData.activeLabel = lbl;
              saveAccountsFile(switchData);
              if (from !== lbl) { lastUsage = null; send({ type: 'usage', usage: null }); moveAgentsToLogin(); guardCreds(from, newToken); } // the switch happens here
            }
            send({ type: 'accountInfo', ...getCurrentAccountInfo() });
            fetchUsage();
          });
        }
      }, 1000);
      setTimeout(() => clearInterval(switchCheckInterval), 120000);
}

// ── Auto-switch: the active login nears a limit (session, week or a model cap) → the saved login
// with the most room, so agents keep working. Each agent on the main login restarts on it at its
// next idle moment (or now, if the limit already stopped it), resuming the same chat.
const { pickSwitchTarget } = require('./usage-core');
let autoSwitching = false;
async function maybeAutoSwitch(usage) {
  const data = loadAccounts();
  if (autoSwitching || !data.activeLabel || data.accounts.length < 2 || !pickSwitchTarget(usage, [])) return; // unsaved login: a switch would lose it
  autoSwitching = true;
  try {
    const others = []; // one at a time: each read may rotate and save that login's refresh token
    for (const a of data.accounts) if (a.label !== data.activeLabel && !acctCore.needsSignIn(data, a)) others.push({ label: a.label, usage: await accountUsage(a.label).catch(() => null) });
    const to = pickSwitchTarget(usage, others);
    if (!to) return;
    flog('auto-switch:', data.activeLabel, '->', to, JSON.stringify(usage));
    send({ type: 'toast', text: `⇄ ${data.activeLabel} near its limit — agents moved to ${to}` });
    switchAccount(to, true).catch(e => flog('auto-switch failed:', e));
  } finally { autoSwitching = false; }
}
// Claude caches its token, so a credentials swap only reaches a running agent through a restart.
function moveAgentsToLogin() {
  for (const [id, a] of agents) if (!a.account && terminals.has(id)) { a._loginMove = true; moveIfIdle(id); }
}
function moveIfIdle(id) {
  const a = agents.get(id), t = terminals.get(id), m = t && acctCore.loginMove(a);
  if (!m) return;
  a._loginMove = false;
  if (m.nudge) a._crashNudge = 'The usage limit stopped you, so Overlord moved you to another account and resumed this chat.'
    + (m.nudge === 'limit+bg' ? ' Your background shells and subagents were killed — check what finished, re-run what did not, and continue.' : ' Continue from where you left off.');
  else if (a._resumeNudge) a._crashNudge = a._resumeNudge; // the chat asked for the move mid-task (account_use / account_switch)
  a._resumeNudge = null;
  a._accountRespawn = true; killPty(t);
  if (![...agents.values()].some(x => x._loginMove)) unguardCreds();
}
// An agent still on the old login refreshing its token writes that login back into the credentials file,
// which would undo the switch for every later spawn. Until the last agent has moved, such a write is
// folded into the old account (its rotated refresh token must be kept) and the new login put back.
// ponytail: an hour cap, the new login's token was minted with an hour+ left so it doesn't refresh itself meanwhile.
let credGuard = null;
function guardCreds(fromLabel, token) {
  unguardCreds();
  if (!fromLabel || !token || ![...agents.values()].some(x => x._loginMove)) return;
  credGuard = { fromLabel, token, timer: setTimeout(unguardCreds, 3600000) };
  fs.watchFile(CREDENTIALS_PATH, { interval: 2000 }, checkCreds);
}
function unguardCreds() {
  if (!credGuard) return;
  clearTimeout(credGuard.timer); fs.unwatchFile(CREDENTIALS_PATH, checkCreds); credGuard = null;
}
async function checkCreds() {
  if (!credGuard) return;
  let cur; try { cur = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')); } catch { return; }
  if (!cur?.claudeAiOauth?.accessToken || cur.claudeAiOauth.accessToken === credGuard.token) return;
  const g = credGuard, who = await acctCore.profileEmail(cur.claudeAiOauth.accessToken);
  if (credGuard !== g) return;
  credGuard.token = cur.claudeAiOauth.accessToken;
  const data = loadAccounts(), owner = (who && acctCore.labelOf(data, who)) || credGuard.fromLabel;
  if (owner === data.activeLabel) { const me = findAccount(data, owner); if (me) { me.credentials = cur; saveAccountsFile(data); } return; } // its own refresh
  const from = findAccount(data, owner), to = findAccount(data, data.activeLabel);
  if (!from || !to?.credentials) return unguardCreds();
  from.credentials = cur; saveAccountsFile(data);
  fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(to.credentials, null, 2));
  credGuard.token = to.credentials.claudeAiOauth?.accessToken;
  flog('credentials reverted to', owner, 'by an old-login refresh; put', data.activeLabel, 'back');
}

// The login an agent's running claude was started on: { label } (label null = an unsaved main login), null = not running.
// a.account / activeLabel say where it should run; until an idle restart moves it the two differ (index.html agentLogin).
function setRunAs(a, label) {
  const v = label === undefined ? null : { label };
  if (JSON.stringify(a.runAs || null) === JSON.stringify(v)) return;
  a.runAs = v; send({ type: 'agentRunAs', id: a.id, runAs: v });
  if (v) { const log = a.runLog ||= []; if (!log.length || log[log.length - 1].l !== v.label) { log.push({ t: Date.now(), l: v.label }); if (log.length > 30) log.shift(); } } // which login each stretch of spend belongs to
}
// ── Agents pinned to another saved login (account-core.js) ──
const acctCore = require('./account-core');
const findAccount = (data, label) => data.accounts.find(x => x.label === label);
// Env for an agent's claude: {} = Overlord's own login, null = pinned but no token yet.
// The token comes from the login's saved refresh token, with all its scopes: the 1-year setup token (agentToken)
// is inference-only, so artifacts and other claude.ai tools of a pinned chat still ran as the main login.
// It lives ~8h: the agent restarts onto a fresh one at an idle moment before it runs out.
function agentAccountEnv(a) {
  if (!a.account) return {};
  const acct = findAccount(loadAccounts(), a.account), oauth = acct?.credentials?.claudeAiOauth;
  const full = acctCore.validToken(oauth, Date.now());
  if (full) { renewPinned(a, oauth.expiresAt); return { CLAUDE_CODE_OAUTH_TOKEN: full }; }
  if (oauth?.refreshToken && !a._mintFailed) return null; // spawnAfterAgentLogin mints one first
  const t = acctCore.validToken(acct?.agentToken, Date.now());
  return t ? { CLAUDE_CODE_OAUTH_TOKEN: t } : null;
}
// ponytail: timer lost when Overlord restarts with the agent still running; it then runs to the token's expiry.
function renewPinned(a, expiresAt) {
  clearTimeout(a._renewTimer);
  a._renewTimer = setTimeout(() => { if (a.account && agents.get(a.id) === a) { a._loginMove = true; moveIfIdle(a.id); } }, Math.max(60000, expiresAt - Date.now() - 2 * 3600000));
}
let _pinMint = Promise.resolve(); // one mint at a time: each rotates the login's refresh token
function mintPinned(label) {
  return (_pinMint = _pinMint.catch(() => {}).then(async () => {
    const acct = findAccount(loadAccounts(), label);
    if (acctCore.validToken(acct?.credentials?.claudeAiOauth, Date.now())) return; // another agent just minted
    await acctCore.mintUsageToken(acct); saveMinted(acct);
  }));
}
// The browser sign-in `claude setup-token` does, minting a 1-year token for that login.
let _agentLogin = null; // one at a time
function loginAgentToken(label) {
  if (_agentLogin) return _agentLogin;
  const acct = findAccount(loadAccounts(), label);
  if (!acct) return Promise.resolve(false);
  _agentLogin = new Promise((resolve) => {
    let login = null;
    const finish = (ok) => { clearTimeout(timer); server.close(); _agentLogin = null; resolve(ok); };
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://localhost');
      if (u.pathname !== '/callback') { res.writeHead(404); return res.end(); }
      const code = u.searchParams.get('code');
      if (!login || u.searchParams.get('state') !== login.state || !code) { res.writeHead(400); res.end('Sign-in failed. Try again from Overlord.'); return finish(false); }
      try {
        const tok = await acctCore.exchangeCode(login, code);
        const data = loadAccounts(), cur = findAccount(data, label);
        if (cur) { cur.agentToken = tok; saveAccountsFile(data); }
        res.writeHead(302, { location: acctCore.SUCCESS_URL }); res.end();
        finish(true);
      } catch (e) { flog('agent token exchange failed:', e); res.writeHead(500); res.end('Sign-in failed: ' + e.message); finish(false); }
    });
    const timer = setTimeout(() => finish(false), 5 * 60000);
    server.listen(0, '127.0.0.1', () => { login = acctCore.newLogin(server.address().port, acct.email); shell.openExternal(login.url).catch(() => finish(false)); });
  });
  return _agentLogin;
}
function spawnAfterAgentLogin(id) {
  const a = agents.get(id);
  if (findAccount(loadAccounts(), a.account)?.credentials?.claudeAiOauth?.refreshToken && !a._mintFailed) {
    mintPinned(a.account).catch((e) => { flog(`agent ${id}: token for ${a.account} failed:`, e.message); a._mintFailed = true; })
      .then(() => { if (agents.has(id) && !terminals.has(id)) doSpawnTerminal(id); });
    return;
  }
  send({ type: 'termData', id, data: `\x1b[33m[Sign in as ${a.account} in the browser to run this agent on that account\u2026]\x1b[0m\r\n` });
  loginAgentToken(a.account).then((ok) => {
    if (!agents.has(id) || terminals.has(id)) return;
    if (!ok) { // back to the main login rather than looping on the browser
      a.account = null; saveState();
      send({ type: 'agentAccount', id, account: null });
      send({ type: 'termData', id, data: '\x1b[31m[Sign-in failed \u2014 running on the main account]\x1b[0m\r\n' });
    }
    doSpawnTerminal(id);
  });
}
// A mint awaits the network, and the accounts.json read before it is stale by then: saving that copy put
// back an activeLabel switched meanwhile, flipping the main login back (usage polls of the other login did,
// right after a chat's account_switch). Re-read and write only the minted account's tokens.
function saveMinted(acct) {
  const d = loadAccounts(), f = findAccount(d, acct.label);
  if (f) { f.credentials = acct.credentials; f.usageToken = acct.usageToken; saveAccountsFile(d); }
}
// Asks the profile endpoint who each live token belongs to (the CLI's and every saved one) and files
// them back under the right logins, the CLI's login becoming the active one. See reconcileLogins.
let _reconciling = null;
function reconcileLogins() {
  if (_reconciling) return _reconciling;
  return (_reconciling = (async () => {
    const now = Date.now(), cli = getApiKey(), toks = new Set(cli ? [cli] : []);
    for (const a of loadAccounts().accounts) for (const t of [a.credentials?.claudeAiOauth, a.usageToken]) if (t?.accessToken && t.expiresAt > now) toks.add(t.accessToken);
    const who = {};
    for (const t of toks) { const e = await acctCore.profileEmail(t); if (e) who[t] = e; }
    if (credGuard) return false; // agents still on the old login rewrite the credentials file meanwhile
    const data = loadAccounts(), from = data.activeLabel; // re-read: nothing awaits between here and the save
    if (!acctCore.reconcileLogins(data, cli && who[cli], who)) return false;
    flog('logins reconciled: active', from, '->', data.activeLabel);
    saveAccountsFile(data);
    lastUsage = null;
    send({ type: 'accountInfo', ...getCurrentAccountInfo() });
    return true;
  })().catch((e) => { flog('reconcile logins failed:', e); return false; }).finally(() => { _reconciling = null; }));
}

// Another login's usage, read with an 8h token from its saved refresh token.
async function accountUsage(label) {
  const data = loadAccounts(), acct = findAccount(data, label);
  if (!acct) return null;
  // The active login's saved refresh token is the CLI's: minting from it would revoke the CLI's copy.
  if (label === data.activeLabel) return requestOauthUsage(getApiKey());
  let t = acctCore.validToken(acct.usageToken, Date.now()), minted = false;
  if (!t) { t = await acctCore.mintUsageToken(acct); minted = true; }
  if (!_ownTokens.has(t)) {
    const who = await acctCore.profileEmail(t);
    if (who && acctCore.labelOf(loadAccounts(), who) !== label) throw new Error(`${label}'s saved login is ${who}: sign in again`);
    if (who) _ownTokens.add(t);
  }
  if (minted) saveMinted(acct);
  return requestOauthUsage(t);
}
const _ownTokens = new Set(); // ponytail: grows by one per 8h token per login; fine for an app restarted weekly

// Usage comes from the OAuth usage endpoint first (one GET, every bucket incl. per-model caps,
// no tokens spent — what Claude Code's /usage screen reads). It is undocumented, so any failure
// falls back to the 1-token header probe below, which only sees the buckets of the model it calls.
let usageEndpointFailed = false; // log the fallback once, not every poll
let _usageKey = null; // CLI token of the last usage read
function fetchUsage() {
  if (usageInFlight) return;
  const apiKey = getApiKey();
  if (!apiKey) {
    console.log('[Overlord] No API key found in credentials');
    return;
  }
  usageInFlight = true;
  let ready = Promise.resolve();
  if (apiKey !== _usageKey) { // first read, or the CLI's login changed under us: check who it really is first
    if (_usageKey) refreshAuthStatus(true);
    _usageKey = apiKey;
    ready = reconcileLogins();
  }
  ready.then(() => requestOauthUsage(apiKey)).then((usage) => {
    usageInFlight = false;
    usage.fetchedAt = Date.now();
    lastUsage = usage;
    recordUsage(usage);
    send({ type: 'usage', usage });
    console.log('[Overlord] Usage fetched:', JSON.stringify(usage));
    maybeAutoSwitch(usage).catch(e => flog('auto-switch failed:', e));
  }, (e) => {
    if (!usageEndpointFailed) { usageEndpointFailed = true; console.log('[Overlord] Usage endpoint ' + e.message + ' — falling back to the header probe'); }
    fetchUsageFromHeaders(apiKey);
  });
}
// One GET of the usage endpoint; rejects on anything but a parsed 200.
function requestOauthUsage(token) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.anthropic.com',
      path: '/api/oauth/usage',
      method: 'GET',
      headers: { 'authorization': `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'accept': 'application/json' },
      timeout: USAGE_TIMEOUT_MS,
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let usage = null;
        if (res.statusCode === 200) { try { usage = parseOauthUsage(JSON.parse(data)); } catch {} }
        if (usage) resolve(usage); else reject(new Error('gave ' + res.statusCode));
      });
    });
    req.on('error', (e) => reject(new Error('error: ' + e.message)));
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.end();
  });
}
// The original probe: a 1-token Haiku call whose rate-limit response headers carry the unified buckets.
function fetchUsageFromHeaders(apiKey) {
  const body = JSON.stringify({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 1,
    messages: [{ role: 'user', content: '.' }]
  });
  const req = https.request({
    hostname: 'api.anthropic.com',
    path: '/v1/messages',
    method: 'POST',
    headers: {
      'authorization': `Bearer ${apiKey}`,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    },
    timeout: USAGE_TIMEOUT_MS,
  }, (res) => {
    let data = '';
    res.on('data', (chunk) => { data += chunk; });
    res.on('end', () => {
      usageInFlight = false;
      const headers = res.headers;
      const usage = {};
      const h5 = parseFloat(headers['anthropic-ratelimit-unified-5h-utilization']);
      const d7 = parseFloat(headers['anthropic-ratelimit-unified-7d-utilization']);
      if (!isNaN(h5)) usage.hourly = +(h5 * 100).toFixed(1);
      if (!isNaN(d7)) usage.weekly = +(d7 * 100).toFixed(1);
      // Grab reset timestamps
      const r5 = headers['anthropic-ratelimit-unified-5h-reset'];
      const r7 = headers['anthropic-ratelimit-unified-7d-reset'];
      if (r5) usage.hourlyReset = parseInt(r5, 10) * 1000;
      if (r7) usage.weeklyReset = parseInt(r7, 10) * 1000;
      // Per-model weekly caps (Fable, Opus, …) — discovered by header shape, so a
      // new model tier shows up without a code change. See usage-core.js.
      const modelWeekly = parseModelWeekly(headers);
      if (modelWeekly.length) usage.modelWeekly = modelWeekly;
      if (!usageHeadersLogged) {
        usageHeadersLogged = true;
        const rl = Object.keys(headers).filter(k => k.toLowerCase().startsWith('anthropic-ratelimit-'));
        console.log('[Overlord] Rate-limit headers:', JSON.stringify(rl));
      }
      if (Object.keys(usage).length > 0) {
        usage.fetchedAt = Date.now();
        lastUsage = carryModelWeekly(usage, lastUsage, usage.fetchedAt);
        recordUsage(usage);
        send({ type: 'usage', usage });
        console.log('[Overlord] Usage fetched:', JSON.stringify(usage));
        maybeAutoSwitch(usage).catch(e => flog('auto-switch failed:', e));
      } else {
        console.log('[Overlord] No rate-limit headers in response');
      }
    });
  });
  req.on('error', (e) => {
    usageInFlight = false;
    console.log('[Overlord] Usage fetch error:', e.message);
  });
  req.on('timeout', () => {
    usageInFlight = false;
    req.destroy();
    console.log('[Overlord] Usage fetch timed out');
  });
  req.write(body);
  req.end();
}

// ── @Mention detection + context injection ─────────────
const inputBuffers = new Map(); // agentId -> string buffer
const pendingTermInput = new Map(); // agentId -> array of strings queued pre-spawn
const inBracketedPaste = new Set(); // agentIds currently inside a bracketed paste
const bracketedPasteBuffers = new Map(); // agentId -> accumulated paste content
const LONG_PASTE_THRESHOLD = 500; // chars above which paste is saved to a temp file

function findMentions(text) {
  const re = /@([A-Za-z][A-Za-z0-9]*)/g;
  const found = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(text)) !== null) {
    const name = m[1];
    for (const [id, a] of agents) {
      if (a.agentName && a.agentName.toLowerCase() === name.toLowerCase() && !seen.has(id)) {
        seen.add(id);
        found.push({ id, agent: a, raw: m[0] });
        break;
      }
    }
  }
  return found;
}

function buildMentionContext(mentions) {
  const blocks = [];
  for (const { agent: a } of mentions) {
    const status = a.isWaiting ? 'idle' : (a.toolIds.size > 0 ? 'active' : 'idle');
    const toolList = [...a.toolStatuses.values()].join(', ') || 'none';
    const turns = a.stats?.turns || 0;
    const tokIn = a.stats?.inTok || 0;
    const tokOut = a.stats?.outTok || 0;
    const lines = [
      `[Context for @${a.agentName}]`,
      `- Status: ${status}`,
    ];
    if (a.title) lines.push(`- Task: ${a.title}`);
    if (a.lastPrompt) lines.push(`- Last prompt: ${a.lastPrompt}`);
    if (a.lastText) lines.push(`- Last response: ${a.lastText}`);
    lines.push(`- Current tools: ${toolList}`);
    lines.push(`- Project: ${a.cwd}`);
    lines.push(`- Session: ${a.sessionId}`);
    lines.push(`- Transcript file: ${a.jsonlFile}`);
    lines.push(`- Turns: ${turns}, Tokens: ${tokIn + tokOut} (${tokIn} in + ${tokOut} out)`);
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

// ── Picker catalog: Claude's real built-ins (read from its binary once per version) + "new" marks ──
const BUILTINS_FILE = path.join(STATE_DIR, 'claude-builtins.json'); // { key, items }
const SEEN_FILE = path.join(STATE_DIR, 'catalog-seen.json');        // { "type:name": firstSeenMs }
let claudeBuiltins = null, builtinsScanning = false;
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function claudeBinary() {
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude'];
  const dirs = [path.join(os.homedir(), '.local', 'bin'), ...String(process.env.PATH || '').split(path.delimiter)];
  for (const d of dirs) for (const n of names) { try { const p = fs.realpathSync(path.join(d, n)); if (fs.statSync(p).isFile()) return p; } catch {} }
  return null;
}
// Rescans only when the binary changed (Claude updated); calls done() when a rescan changed the list.
function refreshClaudeBuiltins(done) {
  if (builtinsScanning) return;
  const exe = claudeBinary(); if (!exe) return;
  let key; try { const st = fs.statSync(exe); key = `2|${exe}|${st.size}|${st.mtimeMs}`; } catch { return; }
  if (!claudeBuiltins) claudeBuiltins = readJson(BUILTINS_FILE);
  if (claudeBuiltins && claudeBuiltins.key === key) return;
  builtinsScanning = true;
  bscan.scanClaudeBinary(exe).then((found) => {
    claudeBuiltins = { key, items: bscan.mergeBuiltins(found, BUILTINS) };
    // offline: keep the list but not the key, so the next picker open tries the changelog again
    return claudeSince(claudeBuiltins.items).then((items) => { if (items) claudeBuiltins.items = items; else claudeBuiltins.key = ''; });
  }).then(() => {
    try { fs.writeFileSync(BUILTINS_FILE, JSON.stringify(claudeBuiltins)); } catch {}
    flog(`picker: ${claudeBuiltins.items.length} built-in commands read from ${exe}`);
    done();
  }).catch((e) => flog(`picker: built-in scan failed: ${e.message}`)).finally(() => { builtinsScanning = false; });
}
// Which Claude version added each command (first mention in the public changelog) and when that version shipped
// (npm). ~2.5 MB, fetched only when the binary changed. Offline → null (the picker falls back to first-seen dates).
const CC_CHANGELOG = 'https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md';
const CC_NPM = 'https://registry.npmjs.org/@anthropic-ai/claude-code';
async function claudeSince(items) {
  try {
    const [md, npm] = await Promise.all([fetch(CC_CHANGELOG).then(r => r.ok ? r.text() : ''), fetch(CC_NPM).then(r => r.ok ? r.json() : {})]);
    return md ? bscan.stampSince(items, md, npm.time) : null;
  } catch (e) { flog(`picker: changelog fetch failed: ${e.message}`); return null; }
}
function sendCatalog(cwd) {
  if (!claudeBuiltins) claudeBuiltins = readJson(BUILTINS_FILE);
  const seen = readJson(SEEN_FILE) || {}, before = Object.keys(seen).length;
  const items = bscan.markNew(scanCatalog(cwd || os.homedir(), os.homedir(), claudeBuiltins?.items || BUILTINS), seen, Date.now(), cwd);
  if (Object.keys(seen).length !== before) { try { fs.writeFileSync(SEEN_FILE, JSON.stringify(seen)); } catch {} }
  send({ type: 'catalog', cwd, items });
}

// Resolves once the last piece is written (the send queue sends Esc only after a paste is fully in).
function writePtyChunked(proc, data, chunkSize = 1024) {
  return new Promise((resolve) => {
    if (data.length <= chunkSize) { proc.write(data); return resolve(); }
    let offset = 0;
    (function next() {
      if (offset >= data.length) return resolve();
      proc.write(data.slice(offset, offset + chunkSize));
      offset += chunkSize;
      if (offset < data.length) setTimeout(next, 8); else resolve();
    })();
  });
}

function savePasteToFile(content) {
  const file = path.join(os.tmpdir(), `overlord-paste-${Date.now()}.txt`);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

// Clipboard text delivered as a real bracketed paste: multi-line content has to
// land as one prompt rather than submitting a line at a time, and going through
// handleTermInput keeps the >500-char temp-file path applying to it too.
// A quest's ticket into a Claude terminal: the whole text as one paste straight to the pty, and Enter only after
// the last chunk has landed. An Enter in the same write as the paste end is swallowed by the TUI, and the human
// paste path would spill a long ticket into a temp file the agent then has to read.
function sendPromptToTerm(t, text) {
  const paste = '\x1b[200~' + String(text).replace(/\r\n?/g, '\n') + '\x1b[201~';
  writePtyChunked(t, paste);
  setTimeout(() => { try { t.write('\r'); } catch {} }, Math.ceil(paste.length / 1024) * 8 + 120);
}
const squashTerm = (s) => String(s).replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\s+/g, '');
function writeInitialPrompt(proc, p) { if (p.includes('\x1b[200~')) sendPromptToTerm(proc, p.replace(/\x1b\[20[01]~/g, '')); else proc.write(p + '\r'); }
function pasteTextToTerm(id, text) {
  handleTermInput(id, '\x1b[200~' + normalizePasteText(text) + '\x1b[201~');
}

function handleTermInput(id, data, shown) {
  // Answering an on-screen dialog: any key for a permission prompt (focus in/out excluded);
  // for a question only Enter, Esc or a number — arrow keys just move through the options.
  { const a = agents.get(id);
    const answered = a?.ptyPerm === 'ask' ? (data.includes('\r') || data === '\x1b' || /^\d$/.test(data)) : (a?.ptyPerm && !/^\x1b\[[IO]$/.test(data));
    // A question the transcript holds open (askIds) ends with its tool_result: a number only ticks a pick-several box or
    // steps to the next tab, so the agent still needs you (it read "active" while waiting on the answer).
    if (answered) { clearPtyPerm(id, a); if (!a.askIds?.size) { a.permSent = false; send({ type: 'permClear', id }); } } }
  const t = terminals.get(id);
  if (!t) {
    // PTY not yet spawned — queue input, flushed after spawn. A key for an agent asleep (CPU saving) wakes it;
    // a terminal's focus in/out report does not.
    if (!/^\x1b\[[IO]$/.test(data)) wakeAgent(id);
    const q = pendingTermInput.get(id) || [];
    q.push(data);
    // cap queue to prevent unbounded growth if spawn never happens
    if (q.length > 1024) q.shift();
    pendingTermInput.set(id, q);
    return;
  }
  let buf = inputBuffers.get(id) || '';

  // Bracketed paste — accumulate full content to check length before sending.
  if (data.includes('\x1b[200~')) {
    const openIdx = data.indexOf('\x1b[200~') + 6;
    const closeIdx = data.indexOf('\x1b[201~');
    if (closeIdx !== -1) {
      // Complete paste in single chunk. The pasted content joins the line
      // buffer so a later Enter still scans it for @mentions (peer messages
      // pasted then submitted used to silently miss the scan).
      const content = data.slice(openIdx, closeIdx);
      if (content.length > LONG_PASTE_THRESHOLD) {
        const filePath = savePasteToFile(content);
        t.write(filePath);
      } else {
        writePtyChunked(t, data);
      }
      inputBuffers.set(id, buf + content);
    } else {
      // Multi-chunk paste — start accumulating, don't write yet
      inBracketedPaste.add(id);
      bracketedPasteBuffers.set(id, data.slice(openIdx));
    }
    return;
  }
  if (inBracketedPaste.has(id)) {
    const closeIdx = data.indexOf('\x1b[201~');
    if (closeIdx !== -1) {
      const content = (bracketedPasteBuffers.get(id) || '') + data.slice(0, closeIdx);
      inBracketedPaste.delete(id);
      bracketedPasteBuffers.delete(id);
      if (content.length > LONG_PASTE_THRESHOLD) {
        const filePath = savePasteToFile(content);
        t.write(filePath);
      } else {
        writePtyChunked(t, '\x1b[200~' + content + '\x1b[201~');
      }
      inputBuffers.set(id, buf + content);
    } else {
      bracketedPasteBuffers.set(id, (bracketedPasteBuffers.get(id) || '') + data);
      if (data.length === 1) { // safety: single char means paste mode ended unexpectedly
        inBracketedPaste.delete(id);
        bracketedPasteBuffers.delete(id);
        t.write(data);
      }
    }
    return;
  }

  // Multi-char paste or chunk containing Enter — pass straight through.
  // Mention scanning only happens on interactive single-char Enter to avoid
  // mangling pasted text that contains @ symbols (emails, decorators, etc.).
  if (data.length > 1 && data.includes('\r')) {
    const full = buf + data;
    const lastCR = full.lastIndexOf('\r');
    const remainder = full.slice(lastCR + 1);
    // A pasted or phone-sent line with a remote mention is a peer message too —
    // send it and swallow the chunk instead of submitting it locally. The
    // pattern is strict (@Agent@<connected-peer-name>), so ordinary pasted
    // text never matches.
    const remoteM = pc.parseRemoteMentions(full.slice(0, lastCR), mentionTargetNames());
    if (remoteM.length > 0) {
      sendRemoteMentionMessages(id, full.slice(0, lastCR), remoteM);
      t.write('\x15');
      inputBuffers.set(id, remainder);
      return;
    }
    markSessionSwitch(id, full.slice(0, lastCR));
    notePrompt(id, data.length > LONG_PASTE_THRESHOLD ? '' : full.slice(0, lastCR));
    { const ag = agents.get(id); if (ag) ag.peerHopBase = 0; } // human-submitted line resets the agent-chain budget
    const renameMatch = full.slice(0, lastCR).match(/^\s*\/rename\s+(.+?)\s*$/);
    if (renameMatch) { const a = agents.get(id); if (a) { a.title = renameMatch[1]; a.customName = true; send({ type: 'title', id, text: a.title, customName: true }); saveState(); } }
    if (data.length > LONG_PASTE_THRESHOLD) {
      const filePath = savePasteToFile(data);
      t.write(filePath);
    } else {
      writePtyChunked(t, data);
    }
    inputBuffers.set(id, remainder);
    return;
  }

  // Single-char handling
  if (data === '\r') {
    // What is really in the prompt box (sent by the renderer on Enter) beats the typed-key buffer, which misses
    // word deletes, selection erases and Esc-clears — a deleted @Name used to still attach its context.
    if (typeof shown === 'string') buf = shown;
    // Detect /clear or /resume — both move the agent to a different JSONL file
    markSessionSwitch(id, buf);
    notePrompt(id, buf);
    const renameM = buf.match(/^\s*\/rename\s+(.+?)\s*$/);
    if (renameM) { const a = agents.get(id); if (a) { a.title = renameM[1]; a.customName = true; send({ type: 'title', id, text: a.title, customName: true }); saveState(); } }
    // Enter pressed — a line with a remote mention (@Agent@peer) is a message
    // TO the peer, not a prompt for this agent: send it over the peer socket,
    // clear the typed line, and never submit it locally.
    const remote = pc.parseRemoteMentions(buf, mentionTargetNames());
    if (remote.length > 0) {
      sendRemoteMentionMessages(id, buf, remote);
      t.write('\x15'); // Ctrl+U — wipe the line from the local input box
      inputBuffers.set(id, '');
      return;
    }
    { const ag = agents.get(id); if (ag) ag.peerHopBase = 0; } // human prompt resets the agent-chain budget
    const mentions = findMentions(buf);
    if (mentions.length > 0) {
      const ctx = buildMentionContext(mentions);
      sendPromptToTerm(t, '\n\n' + ctx); // appended at the caret, then Enter in its own write — the TUI swallows an Enter written with the text
    } else {
      t.write('\r');
    }
    inputBuffers.set(id, '');
    return;
  }

  if (data === '\x7f' || data === '\b') {
    // Backspace — trim buffer
    buf = buf.slice(0, -1);
    inputBuffers.set(id, buf);
    t.write(data);
    return;
  }

  if (data === '\x03' || data === '\x15') {
    // Ctrl+C or Ctrl+U — clear buffer
    inputBuffers.set(id, '');
    t.write(data);
    return;
  }

  if (data.startsWith('\x1b')) {
    // Escape sequence (arrows, etc) — pass through, don't buffer
    t.write(data);
    return;
  }

  // Printable char — buffer + pass through
  buf += data;
  inputBuffers.set(id, buf);
  t.write(data);
}

// ── Window activity tracking (gates usage polling) ─────
let _windowFocused = true;
let _lastActivity = Date.now();
const IDLE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes of no IPC = idle
function isUserActive() { return _windowFocused && (Date.now() - _lastActivity < IDLE_THRESHOLD_MS); }

// ── IPC ────────────────────────────────────────────────
// ── Worktrees & per-worktree dev servers ──────────────
function projectConfig(repo) { return (settings.projects || {})[repo] || null; }

// Fill a URL template's port token. Supports {port} and arithmetic {port+1}/{port-1} so
// repos whose openable app runs at base+N (e.g. back-office's vite client at base+1, with
// the API on base) can point the link at the right port.
function fillPort(template, base) {
  return String(template || 'http://localhost:{port}')
    .replace(/\{port([+-]\d+)?\}/g, (_, off) => String(Number(base) + (off ? parseInt(off, 10) : 0)));
}

// Ensure the project has a runnable config, filling any missing fields from detection.
// Merges (doesn't overwrite) so an existing partial config — e.g. just {defaultBase} that
// createFeature wrote — still gets a devCommand/urlTemplate so the server can start.
function ensureProjectConfig(repo, base) {
  const g = wt.detectDevCommand(repo);
  const cur = projectConfig(repo) || {};
  settings.projects = settings.projects || {};
  const cfg = settings.projects[repo] = {
    devCommand: cur.devCommand || g.devCommand,
    urlTemplate: cur.urlTemplate || g.urlTemplate,
    basePort: cur.basePort || 5170,
    portStep: cur.portStep || 10,
    seedFiles: cur.seedFiles || g.seedFiles,
    defaultBase: base || cur.defaultBase || 'dev',
  };
  return cfg;
}
function findWorktree(p) { return (settings.worktrees || []).find(w => w.path === p) || null; }

// Sticky base port per worktree, allocated GLOBALLY across all repos so two worktrees
// (even in different repos of the same feature) never share a port. portStep (default 10)
// leaves room for a repo's secondary ports (BFF, client) as PORT+1, PORT+2.
// A port something already listens on is skipped too: a removed worktree's server can outlive its settings entry.
async function nextBasePort(repo) {
  const cfg = projectConfig(repo) || {};
  const base = Number(cfg.basePort) || 5170;
  const step = Number(cfg.portStep) || 10;
  const used = new Set((settings.worktrees || []).filter(w => w.port).map(w => w.port));
  const listening = new Set();
  for (let port = base; port < base + 100 * step; port += step) {
    if (used.has(port)) continue;
    if (!(await portListening(port))) break;
    listening.add(port);
  }
  return wtPorts.pickBasePort({ base, step, used, listening });
}

// A feature agent is about to edit a file (its edit hook asked, see mcp/agent-config.js). A file in a
// repo's main checkout would land on whatever branch that checkout is on, outside the feature: make
// the feature's worktree in that repo if it has none (it joins the feature card) and deny the edit
// with the same file's path in the worktree. One creation per repo at a time; parallel edits share it.
const featureJoins = new Map(); // `${feature}|${repo}` -> Promise<worktree entry>
async function onFeatureEdit(agentId, input) {
  const a = agents.get(agentId);
  const file = input && (input.file_path || input.notebook_path);
  const command = input && typeof input.command === 'string' ? input.command : '';
  if (!a || (!file && !command)) return {};
  const repos = [...new Set([...(settings.knownProjects || []), ...Object.keys(settings.projects || {}), ...(settings.lastFeatureRepos || [])])]
    .filter(r => { try { return fs.statSync(path.join(r, '.git')).isDirectory(); } catch { return false; } }); // a main checkout, not a folder or a worktree
  const ctx = { cwd: a.cwd, worktrees: settings.worktrees || [], repos };
  const plan = file ? planRedirect({ file, ...ctx }) : planShellRedirect({ command, ...ctx });
  if (!plan) return {};
  let member = plan.member;
  if (!member) {
    const key = `${plan.feature}|${plan.repo.toLowerCase()}`;
    if (!featureJoins.has(key)) {
      const base = (projectConfig(plan.repo) || {}).defaultBase || 'dev';
      featureJoins.set(key, doCreateWorktree({ repo: plan.repo, branch: plan.branch, base, feature: plan.feature })
        .then((entry) => {
          flog(`feature ${plan.feature}: ${path.basename(plan.repo)} joined (agent ${agentId} edited ${file})`);
          send({ type: 'featureRepoAdded', id: agentId, feature: plan.feature, repo: plan.repo, path: entry.path, branch: entry.branch });
          return entry;
        })
        .finally(() => featureJoins.delete(key)));
    }
    const SLOW = Symbol('slow');
    try { member = await Promise.race([featureJoins.get(key), new Promise(r => setTimeout(() => r(SLOW), 8000))]); }
    catch (e) { flog(`feature ${plan.feature}: could not add ${plan.repo}:`, e); return {}; } // let the edit through rather than block the agent
    if (member === SLOW) { // big repo: fetch + checkout outlast the hook. Hold the agent off instead of letting the call through.
      const dest = wt.worktreePath(plan.repo, wt.safeBranch(plan.branch));
      return { deny: `Overlord is creating ${path.basename(plan.repo)}'s worktree for feature "${plan.feature}" at ${dest}. `
        + `Do not touch its main checkout (${plan.repo}); wait a few seconds and do this there instead.` };
    }
  }
  if (!file) { // a shell command that would change the main checkout
    flog(`feature ${plan.feature}: stopped agent ${agentId} changing ${plan.repo} from the shell: ${command.slice(0, 200)}`);
    return { deny: `${path.basename(plan.repo)} is part of feature "${plan.feature}" in its own worktree on branch ${member.branch}. `
      + `Don't change its main checkout (${plan.repo}): run this in ${member.path} instead (same paths inside it). Reading the main checkout is fine.` };
  }
  const target = path.join(member.path, plan.rel);
  return { deny: `${path.basename(plan.repo)} is part of feature "${plan.feature}" now, in its own worktree on branch ${member.branch}. `
    + `Do not edit its main checkout (${plan.repo}): make this change in ${target} instead, and do all further work in that repo under ${member.path}.` };
}

// The machine's `node -v` (not Electron's own Node), cached 15 s.
let _nodeV = null;
function installedNode() {
  if (_nodeV && Date.now() - _nodeV.at < 15000) return _nodeV.p;
  const p = new Promise((resolve) => execFile('node', ['-v'], { windowsHide: true, timeout: 10000 }, (e, out) => resolve(e ? '' : String(out).trim())));
  _nodeV = { at: Date.now(), p };
  return p;
}
async function repoCheck(repo) { const [req, v] = await Promise.all([nodeReq.nodeRequirement(repo), installedNode()]); return { repo, node: nodeReq.checkNode(req, v) }; }

// Background folder deletions by lower-cased path, so re-creating a just-removed worktree
// waits for its old folder to go instead of colliding with it halfway.
const pendingRemovals = new Map();
// The one delete path for a worktree's folder (and branch): a plain Remove and a cleanup waiting on a merged PR.
function deleteWorktreeFolder({ repo, path: dest, branch }, deleteBranch) {
  const key = dest.toLowerCase();
  // Orphaned dev servers / test runs an agent left in the folder outlive its pty and lock it.
  const job = holders.releaseDir(dest)
    .then(pids => { if (pids.length) flog(`worktree ${dest}: stopped ${pids.length} process(es) holding it: ${pids.join(', ')}`); })
    .then(() => wt.removeWorktree({ repo, dest, branch, deleteBranch: !!deleteBranch }))
    .catch(e => { flog('removeWorktree cleanup failed:', e); send({ type: 'toast', text: `Cleanup of ${branch} folder failed — remove it manually` }); })
    .finally(() => { if (pendingRemovals.get(key) === job) pendingRemovals.delete(key); });
  pendingRemovals.set(key, job);
  return job;
}

// Closed worktrees whose branch had an open PR (wt-cleanup.js): folder and branch go once that PR merges.
const wtCleanup = require('./wt-cleanup');

// Remove a feature's worktree: its dev server and agents stop, it leaves the sidebar, its folder goes in the background.
// msg: { path, deleteBranch, defer: { pr, slug } (folder and branch wait for that PR to merge), deleteFolder (also an adopted one) }.
function removeWorktreeEntry(msg) {
  const entry = findWorktree(msg.path);
  if (!entry) return { removed: false };
  stopDevServer(msg.path);
  for (const [id, a] of agents) { if (holders.insideDir(a.cwd, msg.path)) closeAgent(id); } // also agents working in a subfolder
  // Optimistic: drop from state + UI now so it feels instant; deleting node_modules
  // (thousands of files) is slow, so run the actual git worktree removal in the background.
  settings.worktrees = (settings.worktrees || []).filter(w => w.path !== msg.path);
  saveState();
  send({ type: 'settings', settings: publicSettings() });
  if (entry.adopted && !msg.deleteFolder) { send({ type: 'toast', text: `${path.basename(entry.path)} left the feature; folder kept` }); return { removed: true, folder: 'kept' }; }
  const d = msg.defer; // { pr, slug }: its branch has an open PR, so the folder and branch wait for the merge
  if (d && Number(d.pr) > 0 && wtCleanup.prQueryArgs(d.slug, entry.branch)) {
    settings.pendingCleanups = wtCleanup.addPending(settings.pendingCleanups, { repo: entry.repo, path: entry.path, branch: entry.branch, slug: d.slug, pr: Number(d.pr), at: Date.now() });
    saveState();
    send({ type: 'toast', text: `${entry.branch}: deleted when PR #${Number(d.pr)} merges` });
    return { removed: true, folder: 'after-merge' };
  }
  deleteWorktreeFolder(entry, msg.deleteBranch);
  return { removed: true, folder: 'deleting' };
}
// { path: { pr, slug } } for each worktree whose branch has an open PR; the Remove dialog words itself from it.
async function openPrFor(entry) {
  if (!entry || !entry.branch) return null;
  const info = await checkoutInfo(entry.path).catch(() => null);
  const args = info && wtCleanup.prQueryArgs(info.repo, entry.branch);
  if (!args) return null;
  const res = await ghJson(args, 10000);
  const pr = wtCleanup.openPrOf(res && res.data);
  return pr ? { pr, slug: info.repo } : null;
}
async function worktreeRemovePlan(paths) {
  const plans = {};
  await Promise.all(paths.map(async (p) => {
    const entry = findWorktree(p);
    if (!entry || entry.adopted) return;
    const plan = await openPrFor(entry);
    if (plan) plans[p] = plan;
  }));
  return plans;
}
// Safe-to-delete badge per worktree (wt-status.js): dirty / unpushed / open (pushed, not in base) / merged.
const wtStatusLib = require('./wt-status');
const wtStatuses = {}; // path -> { level, dirty, unpushed, ahead, pr? }
let wtStatusBusy = null;
// One worktree after another: a handful of git calls each, never a burst. paths: only these (default all).
function refreshWorktreeStatus(paths) {
  if (wtStatusBusy) return wtStatusBusy.then(() => refreshWorktreeStatus(paths));
  wtStatusBusy = (async () => {
    const want = paths && new Set(paths.map(p => String(p).toLowerCase()));
    const list = (settings.worktrees || []).filter(w => !want || want.has(w.path.toLowerCase()));
    const out = {};
    for (const w of list) {
      if (!fs.existsSync(w.path) || w.status === 'setup') continue;
      const st = await wtStatusLib.worktreeStatus(w.path, w.base || 'dev').catch(() => ({ level: 'unknown' }));
      if (st.level === 'open') { const plan = await openPrFor(w).catch(() => null); if (plan) { st.pr = plan.pr; st.prUrl = `https://github.com/${plan.slug}/pull/${plan.pr}`; } }
      out[w.path] = wtStatuses[w.path] = st;
    }
    for (const p of Object.keys(wtStatuses)) if (!findWorktree(p)) delete wtStatuses[p];
    send({ type: 'worktreeStatus', statuses: out });
    return out;
  })().finally(() => { wtStatusBusy = null; });
  return wtStatusBusy;
}
const WT_STATUS_MS = 5 * 60e3;
// The badge's click: an agent already in these worktrees (newest first), or a new one in the first, is asked to
// commit, push and open a PR for each, so the worktrees can be removed. Returns { agentId, created }.
function shipWorktrees(paths) {
  const list = (paths || []).map(findWorktree).filter(Boolean);
  if (!list.length) throw new Error('no such worktree');
  const n = (k, one) => `${k} ${one}${k === 1 ? '' : 's'}`;
  const note = (st, base) => !st ? 'not checked yet'
    : st.level === 'dirty' ? n(st.dirty, 'uncommitted file') + (st.unpushed ? ', ' + n(st.unpushed, 'unpushed commit') : '')
    : st.level === 'unpushed' ? n(st.unpushed, 'unpushed commit')
    : st.level === 'open' ? (st.pr ? `PR #${st.pr} open` : `${n(st.ahead, 'commit')} not in ${base}, no PR`)
    : st.level === 'merged' ? 'already in ' + base : 'status unknown';
  const lines = list.map(w => `- ${path.basename(w.repo)}: ${w.path} (branch ${w.branch} -> ${w.base || 'dev'}): ${note(wtStatuses[w.path], w.base || 'dev')}`);
  const prompt = `Get ${list.length > 1 ? 'these worktrees' : 'this worktree'} ready to close: all work committed, pushed and in a PR into its base branch.\n${lines.join('\n')}\n`
    + 'Commit the uncommitted work (ask me first about anything that looks like it should not be kept), push, and open a PR for each branch that has none. Reply with the PR links.';
  const pick = [...agents.values()].filter(a => !a.archived && list.some(w => holders.insideDir(a.cwd, w.path))).sort((a, b) => b.id - a.id)[0];
  if (pick) {
    chatDeliver(pick.id, prompt);
    send({ type: 'focusFromNotification', id: pick.id });
    return { agentId: pick.id, created: false };
  }
  return { agentId: createAgent(list[0].path, prompt), created: true };
}
let cleanupBusy = false;
async function checkPendingCleanups() {
  const list = settings.pendingCleanups || [];
  if (cleanupBusy || !list.length) return;
  cleanupBusy = true;
  try {
    for (const p of list) {
      const inUse = !!(settings.worktrees || []).find(w => w.path.toLowerCase() === String(p.path).toLowerCase());
      const args = wtCleanup.prQueryArgs(p.slug, p.branch);
      const res = inUse || !args ? null : await ghJson(args, 15000);
      const verdict = wtCleanup.cleanupVerdict(res && res.data, p, inUse || !args);
      if (verdict === 'wait') continue;
      settings.pendingCleanups = (settings.pendingCleanups || []).filter(x => x !== p);
      saveState();
      if (verdict === 'delete') {
        deleteWorktreeFolder(p, true);
        send({ type: 'toast', text: `${p.branch}: PR #${p.pr} merged, branch and worktree deleted` });
      }
    }
  } finally { cleanupBusy = false; }
}
const CLEANUP_CHECK_MS = 10 * 60e3;
let cleanupTimer = null;
function armCleanupTimer() {
  if (cleanupTimer) return;
  setTimeout(checkPendingCleanups, 60e3); // after the boot rush
  cleanupTimer = setInterval(checkPendingCleanups, CLEANUP_CHECK_MS);
  setTimeout(() => refreshWorktreeStatus(), 20e3);
  setInterval(() => refreshWorktreeStatus(), WT_STATUS_MS);
}
// startPoint: branch from this commit instead of base (base stays the PR target). install false: the caller installs later.
async function doCreateWorktree({ repo, branch, base, feature, startPoint, install = true }) {
  branch = wt.safeBranch(branch); // git forbids spaces/special chars in branch names
  const pending = pendingRemovals.get(wt.worktreePath(repo, branch).toLowerCase());
  if (pending) await pending;
  const made = await wt.createWorktree({ repo, branch, base: startPoint || base });
  const dest = made.dest;
  branch = made.branch;
  const known = (settings.worktrees || []).find(w => w.path.toLowerCase() === dest.toLowerCase());
  if (known) { // already listed: join it to this feature, unless it belongs to another one
    if (feature && known.feature && known.feature !== feature) throw new Error(`the ${branch} worktree of ${path.basename(repo)} already belongs to feature "${known.feature}"`);
    known.feature = feature || known.feature || null;
    saveState(); send({ type: 'settings', settings: publicSettings() });
    send({ type: 'toast', text: `${path.basename(repo)}: using the existing ${branch} worktree` });
    return known;
  }
  ensureProjectConfig(repo, base);
  const cfg = projectConfig(repo);
  const seeds = (cfg && cfg.seedFiles) ? cfg.seedFiles : wt.detectSeedFiles(repo);
  wt.copySeedFiles(repo, dest, seeds);
  const entry = { path: dest, repo, branch, base, port: await nextBasePort(repo), status: 'setup', feature: feature || null, autostart: true };
  settings.worktrees = settings.worktrees || [];
  settings.worktrees.push(entry);
  saveState();
  send({ type: 'settings', settings: publicSettings() });
  send({ type: 'toast', text: made.adopted ? `${path.basename(repo)}: using the existing ${branch} worktree` : `Created worktree ${branch}` });
  if (install) installWorktree(entry);
  return entry;
}

// A worktree made outside Overlord (e.g. by an agent's own git worktree add) becomes a feature as-is:
// same folder, branch and files. It gets a port, a dev server and the feature card like any other.
// adopted: removing it later only unregisters it; the folder was never Overlord's to delete.
async function featureFromWorktree(dir, name) {
  name = String(name || '').trim();
  if (!name) throw new Error('feature name is required');
  if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir)) throw new Error(`not a folder: ${dir}`);
  const [registered, branch] = await Promise.all([
    wt.registeredWorktrees(dir).catch(() => []),
    wt.git(dir, ['branch', '--show-current'], 15000).then(s => s.trim()).catch(() => ''),
  ]);
  const t = wt.adoptTarget(dir, registered, branch);
  if (t.error) throw new Error(t.error);
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const repo = Object.keys(settings.projects || {}).find(k => same(k, t.repo)) || t.repo; // reuse its dev-server config
  const known = (settings.worktrees || []).find(w => same(w.path, dir));
  if ((settings.worktrees || []).some(w => w !== known && w.feature === name && same(w.repo, repo))) throw new Error(`feature "${name}" already has a ${path.basename(repo)} worktree`);
  if (known) {
    if (known.feature && known.feature !== name) throw new Error(`already in feature "${known.feature}"`);
    known.feature = name; saveState(); send({ type: 'settings', settings: publicSettings() });
    return known;
  }
  const base = (projectConfig(repo) || {}).defaultBase || 'dev';
  ensureProjectConfig(repo, base);
  const entry = { path: dir, repo, branch: t.branch, base, port: await nextBasePort(repo), status: 'setup', feature: name, autostart: true, adopted: true };
  settings.worktrees = settings.worktrees || [];
  settings.worktrees.push(entry);
  saveState();
  send({ type: 'settings', settings: publicSettings() });
  installWorktree(entry); // deps are likely in already, so this is quick; then it starts the server
  return entry;
}

// ── Convert an agent to a feature ──────────────────────────────────────
// Its transcript text with its subagents' (their edits are its own).
// ponytail: only the current session; edits made before a /clear live in an older file and are not seen.
function agentTranscriptText(a) {
  let t = ''; try { t = fs.readFileSync(a.jsonlFile, 'utf8'); } catch {}
  const sub = path.join(path.dirname(a.jsonlFile), a.sessionId, 'subagents');
  try { for (const f of fs.readdirSync(sub)) if (f.endsWith('.jsonl')) t += '\n' + fs.readFileSync(path.join(sub, f), 'utf8'); } catch {}
  return t;
}
// What converting agent id would move: per repo, its changed files (and which another agent shares).
async function agentFeaturePlan(id) {
  const a = agents.get(id);
  if (!a) throw new Error(`no agent ${id}`);
  if ((findWorktree(a.cwd) || {}).feature) throw new Error('This agent is already in a feature');
  const others = [];
  for (const [oid, o] of agents) if (oid !== id) others.push(...agentFeature.editedFiles(agentTranscriptText(o)));
  return agentFeature.planForAgent({
    git: (dir, args) => wt.git(dir, args, 30000), cwd: a.cwd, others,
    files: agentFeature.editedFiles(agentTranscriptText(a)),
    skipRoot: (r) => !!(findWorktree(r) || {}).feature, // never pull work out of another feature
  });
}
const planSummary = (p) => ({ cwd: p.cwd, repos: p.moves.map(m => ({ repo: m.main, path: m.root, branch: m.branch || null, files: [...m.tracked, ...m.untracked], shared: m.shared })) });

// Converts: a worktree per repo branched at the checkout's HEAD, the agent's uncommitted files moved
// in, its session moved along, then it resumes there. All or nothing; the checkouts change last.
async function agentToFeature(id, name) {
  name = String(name || '').trim();
  const a = agents.get(id);
  if (!a) throw new Error(`no agent ${id}`);
  if (!name) throw new Error('feature name is required');
  if (a._moving) throw new Error('Already converting');
  if (terminals.has(id) && !a.isWaiting && !a.sleeping) throw new Error('The agent is working. Convert it when it is idle.');
  if ((settings.worktrees || []).some(w => w.feature === name)) throw new Error(`Feature "${name}" already exists`);
  const branch = wt.safeBranch(name);
  const plan = await agentFeaturePlan(id);
  for (const m of plan.moves) {
    const taken = await wt.git(m.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], 15000).then(() => true, () => false);
    if (taken) throw new Error(`${path.basename(m.main)} already has a branch "${branch}"`);
  }
  const t = terminals.get(id), wasRunning = !!t;
  a._moving = true;
  if (t) { t._ovSlept = true; a.claudeReady = false; a._sessionCleaned = true; killPty(t); terminals.delete(id); } // its exit is not a crash
  try {
    const made = await agentFeature.convert({
      git: (dir, args) => wt.git(dir, args, 60000),
      moves: plan.moves,
      makeWorktree: async (m) => {
        const e = await doCreateWorktree({ repo: m.main, branch, feature: name, startPoint: m.head, install: false,
          base: (projectConfig(m.main) || {}).defaultBase || m.branch || 'dev' });
        e.movedFrom = m.root;
        return e.path;
      },
      dropWorktree: async (m, dest) => {
        settings.worktrees = (settings.worktrees || []).filter(w => w.path !== dest);
        await wt.removeWorktree({ repo: m.main, dest, branch, deleteBranch: true });
      },
    });
    const cwd = agentFeature.nearestDir(agentFeature.newCwd(a.cwd, made)) || made[0].dest;
    const from = a.jsonlFile, to = agentFeature.moveSession({ jsonlFile: from, sessionId: a.sessionId, toDir: claudeDir(cwd) });
    try { fs.unwatchFile(from); } catch {}
    a.cwd = cwd; a.jsonlFile = to;
    saveState();
    send({ type: 'settings', settings: publicSettings() });
    send({ type: 'agentCwd', id, cwd, feature: name });
    startWatch(id);
    for (const m of made) { const e = findWorktree(m.dest); if (e) installWorktree(e); }
    a._moving = false;
    if (wasRunning) spawnTerminal(id);
    return { feature: name, branch, cwd, repos: made.map(m => ({ repo: m.main, path: m.dest, moved: [...m.tracked, ...m.untracked], shared: m.shared })) };
  } catch (e) {
    a._moving = false;
    saveState(); send({ type: 'settings', settings: publicSettings() });
    if (wasRunning) spawnTerminal(id); // back where it was, nothing moved
    throw e;
  }
}

// Install deps so the worktree is actually runnable. Runs in the background; the group
// card shows a "setup" state until done. seamless > watching npm scroll.
function installWorktree(entry) {
  const pm = wt.detectPackageManager(entry.path);
  if (!pm) { entry.status = 'ready'; saveState(); send({ type: 'settings', settings: publicSettings() }); return; }
  const logPath = path.join(STATE_DIR, 'logs', `setup-${wt.slug(entry.branch)}-${wt.slug(path.basename(entry.repo))}.log`);
  entry.setupLog = logPath;
  delete entry.setupError;
  try { fs.mkdirSync(path.dirname(logPath), { recursive: true }); fs.writeFileSync(logPath, `# ${pm} install in ${entry.path}\n# started ${new Date().toISOString()}\n\n`); } catch {}
  const append = d => { try { fs.appendFileSync(logPath, d); } catch {} };
  send({ type: 'toast', text: `Setting up ${entry.branch} — installing dependencies…` });

  // Attempt install; on failure retry once with --legacy-peer-deps (repos like frontline
  // have peer conflicts that need it) — which also covers a transient npm crash.
  const attempt = (extraArgs, isRetry) => {
    append(`\n# ${pm} install ${extraArgs.join(' ')} ${isRetry ? '(retry)' : ''}\n`);
    const args = pm === 'npm' ? ['install', '--no-audit', '--no-fund', ...extraArgs] : ['install', ...extraArgs];
    const [cmd, ...lead] = wt.pmCommand(pm);
    const proc = spawn(cmd, [...lead, ...args], { cwd: entry.path, windowsHide: true, shell: process.platform === 'win32' });
    proc.stdout && proc.stdout.on('data', append);
    proc.stderr && proc.stderr.on('data', append);
    proc.on('exit', (code) => {
      append(`\n# exit code ${code}\n`);
      if (code === 0) {
        entry.status = 'ready'; saveState(); send({ type: 'settings', settings: publicSettings() });
        // Auto-start the dev server once deps are in, so a new feature/worktree comes up
        // ready to open in the browser without a second click.
        if (entry.autostart && projectConfig(entry.repo) && projectConfig(entry.repo).devCommand) {
          const url = fillPort(projectConfig(entry.repo).urlTemplate, entry.port);
          send({ type: 'toast', text: `${entry.branch} ready — starting server at ${url}` });
          startDevServer(entry.path);
        } else {
          send({ type: 'toast', text: `${entry.branch} ready` });
        }
      } else if (!isRetry) {
        flog(`Setup for ${entry.branch}: ${pm} install exited ${code}, retrying with --legacy-peer-deps`);
        attempt(pm === 'npm' ? ['--legacy-peer-deps'] : [], true);
      } else {
        let reason = null; try { reason = wt.setupFailReason(fs.readFileSync(logPath, 'utf8')); } catch {}
        entry.status = 'failed'; if (reason) entry.setupError = reason; saveState(); send({ type: 'settings', settings: publicSettings() });
        flog(`Setup failed for ${entry.branch} (${path.basename(entry.repo)}): install exited ${code}${reason ? ' - ' + reason : ''}. Log: ${logPath}`);
        send({ type: 'toast', text: `${path.basename(entry.repo)} setup failed${reason ? ': ' + reason : ` (exit ${code})`}` });
      }
    });
    proc.on('error', (e) => {
      append(`\n# spawn error: ${e.stack || e.message}\n`);
      if (!isRetry) { attempt(pm === 'npm' ? ['--legacy-peer-deps'] : [], true); return; }
      entry.status = 'failed'; saveState(); send({ type: 'settings', settings: publicSettings() });
      flog(`Setup spawn error for ${entry.branch}: ${e.message}. Log: ${logPath}`);
      send({ type: 'toast', text: `${entry.branch} setup failed: ${e.message}` });
    });
  };
  attempt([], false);
}

// Does this checkout's dev tooling read env var `name`? (package.json scripts + scripts/*.{js,mjs,cjs}), cached 5 min.
const _readsCache = new Map();
function scriptsRead(dir, name) {
  const k = dir + '|' + name, c = _readsCache.get(k);
  if (c && Date.now() - c.at < 300000) return c.v;
  let v = false;
  try {
    const files = [path.join(dir, 'package.json'), ...fs.readdirSync(path.join(dir, 'scripts')).filter(f => /\.(m|c)?js$/.test(f)).map(f => path.join(dir, 'scripts', f))];
    v = files.some(f => { try { return fs.readFileSync(f, 'utf8').includes(name); } catch { return false; } });
  } catch {}
  _readsCache.set(k, { at: Date.now(), v });
  return v;
}
const serverUrl = (p) => (devServers.get(p) || externalServers.get(p) || {}).url || null;
function featureEnvFor(entry) {
  return featureEnvLib.featureEnv({ entry, worktrees: settings.worktrees || [], running: serverUrl, reads: (_repo, name) => scriptsRead(entry.path, name), base: process.env });
}

function startDevServer(p) {
  const entry = findWorktree(p);
  if (!entry) return;
  let cfg = projectConfig(entry.repo);
  if (!cfg || !cfg.devCommand) { cfg = ensureProjectConfig(entry.repo, entry.base); saveState(); send({ type: 'settings', settings: publicSettings() }); }
  if (!cfg.devCommand) { send({ type: 'toast', text: 'No dev command detected — set one in Configure dev server' }); return; }
  // Upgrade a stale generic URL template to the detected one (e.g. back-office's openable app
  // is the vite client at base+1, not the API on base). Only touches the plain default, so a
  // custom template the user set is preserved.
  if (!cfg.urlTemplate || cfg.urlTemplate === 'http://localhost:{port}') {
    const g = wt.detectDevCommand(entry.repo);
    if (g.urlTemplate && g.urlTemplate !== cfg.urlTemplate) { cfg.urlTemplate = g.urlTemplate; saveState(); send({ type: 'settings', settings: publicSettings() }); }
  }
  if (devServers.has(p)) return;
  const url = fillPort(cfg.urlTemplate, entry.port);
  const logPath = path.join(STATE_DIR, 'logs', `server-${wt.slug(entry.branch)}-${wt.slug(path.basename(entry.repo))}.log`);
  entry.serverLog = logPath;
  // In a feature: its sibling servers' URLs, and e.g. Designs' FL_BACK_URL pointed at this feature's own backend.
  const fenv = featureEnvFor(entry);
  const linkLines = fenv.links.map(l => `# ${l.name}=${l.url}  (this feature's ${l.repo})\n`).join('');
  try { fs.mkdirSync(path.dirname(logPath), { recursive: true }); fs.writeFileSync(logPath, `# ${cfg.devCommand}\n# cwd ${entry.path}  PORT=${entry.port}\n${linkLines}# started ${new Date().toISOString()}\n\n`); } catch {}
  const append = d => { try { fs.appendFileSync(logPath, d); } catch {} };
  const shell2 = agentShell();
  const shellArgs = process.platform === 'win32' ? ['/c', cfg.devCommand] : ['-c', cfg.devCommand];
  const env = { ...process.env, PORT: String(entry.port), PORT_BASE: String(entry.port), ...fenv.env };
  try {
    const proc = pty.spawn(shell2, shellArgs, { name: 'xterm-256color', cols: 120, rows: 30, cwd: entry.path, env });
    const startedAt = Date.now();
    let tail = '';
    proc.onData(d => { append(d); tail = (tail + d).slice(-1500); });
    proc.onExit((e) => {
      append(`\n# exited (code ${e && e.exitCode}) after ${Math.round((Date.now() - startedAt) / 1000)}s\n`);
      devServers.delete(p);
      send({ type: 'wtServer', path: p, running: false });
      // A server that dies within a few seconds never really started — surface why + point at the log.
      if (Date.now() - startedAt < 5000) {
        const line = tail.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim().split('\n').filter(Boolean).pop();
        flog(`Dev server for ${entry.branch}/${path.basename(entry.repo)} exited early. Log: ${logPath}`);
        send({ type: 'toast', text: `${path.basename(entry.repo)} server stopped: ${line || 'exited immediately'} — see server log in ⋮` });
      }
    });
    devServers.set(p, { proc, port: entry.port, url, repo: entry.repo, links: fenv.links });
    send({ type: 'wtServer', path: p, running: true, port: entry.port, url });
    send({ type: 'toast', text: fenv.links.length ? `Starting ${path.basename(entry.repo)} at ${url} · using this feature's ${fenv.links.map(l => l.repo).join(', ')}` : `Starting server: ${url}` });
    // A sibling front-end already running without this server: it needs a restart to use it (not done for you).
    if (entry.feature) for (const w of settings.worktrees || []) {
      const s = w.feature === entry.feature && w.path !== p && devServers.get(w.path);
      if (s && featureEnvFor(w).links.some(l => !(s.links || []).some(x => x.name === l.name && x.url === l.url)))
        send({ type: 'toast', text: `Restart ${path.basename(w.repo)}'s server to use this feature's ${path.basename(entry.repo)}` });
    }
  } catch (e) {
    append(`\n# spawn error: ${e.message}\n`);
    send({ type: 'toast', text: 'Failed to start server: ' + e.message });
  }
}

function stopDevServer(p) {
  const s = devServers.get(p);
  if (s) { killPty(s.proc); killPortProcess(s.port); devServers.delete(p); }
  const ext = externalServers.get(p); if (ext) { killPortProcess(ext.port); externalServers.delete(p); } // stop also covers a server we only found listening
  send({ type: 'wtServer', path: p, running: false });
}

// If cwd is a worktree in a feature, give the agent tool-access to its sibling repos
// (--add-dir) and a system-prompt note about them, plus env vars. Returns claude flags + env.
// Overlord agents must be TOP-LEVEL Claude sessions. If Overlord itself was
// launched from inside a Claude session (npm start in a Claude terminal, a
// test harness), the inherited session markers make the CLI treat agents as
// child sessions and silently disable transcript saving — which kills all of
// Overlord's JSONL-based tracking (status, prompts, stats, peer scanning).
function cleanAgentEnv(extra) {
  const env = { ...process.env, ...extra };
  delete env.CLAUDE_CODE_CHILD_SESSION;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_PID;
  delete env.CLAUDECODE;
  return env;
}

function featureAgentArgs(cwd) {
  const notes = [];
  let addDirs = '';
  const env = {};
  const self = findWorktree(cwd);
  if (self && self.feature) {
    const siblings = (settings.worktrees || []).filter(w => w.feature === self.feature && w.path !== cwd && fs.existsSync(w.path));
    env.OVERLORD_FEATURE = self.feature;
    env.OVERLORD_FEATURE_BRANCH = self.branch || '';
    env.OVERLORD_FEATURE_REPOS = siblings.map(w => `${path.basename(w.repo)}=${w.path}`).join(';');
    notes.push(`This folder is a worktree of feature "${self.feature}" (branch ${self.branch}). When the task needs another repo, `
      + `edit its files at their usual path with your Edit/Write tools: Overlord then gives that repo a worktree on the same branch and tells you its path; work there from then on. `
      + `Never change a repo's main checkout from the shell (no sed, git commit or git checkout there).`);
    const moved = (settings.worktrees || []).filter(w => w.feature === self.feature && w.movedFrom);
    if (moved.length) notes.push(`This conversation was moved into the feature together with its uncommitted work. Earlier messages name the old folders; `
      + `use the new ones from now on: ${moved.map(w => `${w.movedFrom} -> ${w.path}`).join('; ')}.`);
    if (siblings.length) {
      const list = siblings.map(w => `${path.basename(w.repo)} (${w.path})`).join('; ');
      notes.push(`This git worktree is part of feature "${self.feature}" on branch ${self.branch}, spanning multiple repos. `
        + `Sibling repos in the same feature (same branch) are: ${list}. They are already in your allowed directories — `
        + `read and edit files in them when the task spans repos.`);
      addDirs = ' ' + siblings.map(w => `--add-dir "${w.path}"`).join(' ');
    }
  }
  // Agents learn how to message other agents through Overlord — but only when
  // the Peers toggle is on (read at spawn time; toggling later applies to
  // newly started agents).
  if (settings.peersEnabled) notes.push('Overlord peer messaging: when the user asks you to send or forward a message to another agent, '
    + 'end your reply with a line: PEER-SEND AgentName@target: followed by the message you compose (it may continue to the end of your reply). '
    + 'Use the peer machine name as target, for an agent on a teammates machine (for one in this same Overlord use agent_message, below). '
    + 'Only do this when the user asks you to message another agent. Never use SendMessage or teammate mentions for another Overlord\'s peer machine.');
  // Claude Code's own SendMessage only reaches agents whose Claude is running: one CPU saving put to sleep was unreachable.
  notes.push('Messaging another agent in this Overlord: use the agent_message tool of the overlord-browser MCP (agent_list shows their names), '
    + 'not SendMessage or PEER-SEND. It wakes an agent that is asleep. Only when the user asks you to message that agent. '
    + 'An agent that agent_list does not show (one on the user\'s other PC, or another session on their Claude account, '
    + 'shown as Remote Control or cloud): find it with ListAgents and message it with SendMessage.');
  // An agent's own /login is undone by Overlord's credential guard, so a chat stuck on the wrong account switches here.
  notes.push('Claude account: when work must happen as another Claude account (an artifact must belong to another email, '
    + 'the user says to use another account), call account_use of the overlord-browser MCP yourself: it moves only this chat (account_list shows the saved ones). '
    + 'account_switch changes the login of the whole app: only when the main login hit its usage limit or the user asks to switch Overlord itself. '
    + 'Never /login and never ask the user to: Overlord undoes it.');
  notes.push('Overlord agent watch: when the user asks you to do something once another agent in this Overlord is done, '
    + 'end your reply with a line: WHEN-DONE @AgentName: followed by what to do then (it may continue to the end of your reply). '
    + 'Overlord sends it back to you, with the final message of that agent, when its turn ends. One-shot: write it again to keep watching.');
  const note = notes.join(' ').replace(/"/g, "'").replace(/[\r\n]+/g, ' ').replace(/%/g, 'pct');
  return { flags: `${addDirs}${note ? ` --append-system-prompt "${note}"` : ''}`, env };
}

function handleIpc(msg) {
  if (releases.handle(msg)) return;
  if (docs && docs.handle(msg)) return;
  if (termPane && /^tp:/.test(msg.type || '')) return termPane.handle(msg);
  switch (msg.type) {
    case 'createAgent': createAgent(msg.cwd, msg.prompt, undefined, !!msg.prefill, undefined, undefined, msg.remote ? { rc: true } : undefined); break;
    case 'cloudRepoCheck': cloudRepoCheck(msg.cwd).then(r => send({ type: 'cloudRepoCheck', ...r })); break;
    case 'startCloudChat': if (msg.cwd && String(msg.prompt || '').trim()) startCloudChat(msg.cwd, String(msg.prompt).trim(), ''); break;
    case 'teleportCloudChat': try { teleportCloudChat(msg.id); } catch (e) { send({ type: 'toast', text: 'Teleport failed: ' + e.message }); } break;
    case 'removeCloudChat': cloudRemove(msg.id); break;
    case 'fixChat': fixChat(msg).catch(e => { flog('fixChat failed:', e); send({ type: 'toast', text: 'Fix chat failed: ' + (e.message || 'error') }); }); break;
    case 'listBranches': {
      Promise.all([wt.listBranches(msg.repo), wt.listWorktrees(msg.repo).catch(() => [])])
        .then(([branches, worktrees]) => send({ type: 'branchList', repo: msg.repo, branches, worktrees, error: null }))
        .catch(e => send({ type: 'branchList', repo: msg.repo, branches: null, error: e.message }));
      break;
    }
    case 'detectProject': {
      const guess = wt.detectDevCommand(msg.repo);
      send({ type: 'projectDetected', repo: msg.repo, guess, existing: projectConfig(msg.repo) });
      break;
    }
    case 'saveProjects': {
      settings.knownProjects = Array.isArray(msg.dirs) ? [...new Set(msg.dirs.filter(d => typeof d === 'string'))] : [];
      saveState();
      break;
    }
    case 'saveProjectConfig': {
      const c = msg.config || {};
      settings.projects = settings.projects || {};
      settings.projects[msg.repo] = {
        devCommand: String(c.devCommand || ''),
        urlTemplate: String(c.urlTemplate || 'http://localhost:{port}'),
        basePort: Math.max(1024, Number(c.basePort) || 5170),
        portStep: Math.max(1, Number(c.portStep) || 10),
        seedFiles: Array.isArray(c.seedFiles) ? c.seedFiles.map(String) : ['.env', '.env.local', '.certs'],
      };
      saveState();
      send({ type: 'settings', settings: publicSettings() });
      break;
    }
    case 'createWorktree': {
      doCreateWorktree({ repo: msg.repo, branch: msg.branch, base: msg.base || 'dev', feature: msg.feature || null })
        .catch(e => { flog('createWorktree failed:', e); send({ type: 'toast', text: 'Worktree failed: ' + (e.message || 'error') }); });
      break;
    }
    case 'createFeature': {
      const name = String(msg.name || '').trim();
      const repos = Array.isArray(msg.repos) ? msg.repos : [];
      if (!name || !repos.length) break;
      // Remember choices for next time: each repo's base + the set of repos used.
      settings.projects = settings.projects || {};
      for (const r of repos) {
        settings.projects[r.repo] = { ...(settings.projects[r.repo] || {}), defaultBase: r.base || 'dev' };
      }
      settings.lastFeatureRepos = repos.map(r => r.repo);
      saveState();
      send({ type: 'settings', settings: publicSettings() });
      for (const r of repos) {
        doCreateWorktree({ repo: r.repo, branch: name, base: r.base || 'dev', feature: name })
          .catch(e => { flog(`createFeature ${name} / ${r.repo} failed:`, e); send({ type: 'toast', text: `Feature ${name} — ${path.basename(r.repo)} failed: ${e.message || 'error'}` }); });
      }
      break;
    }
    case 'agentFeaturePlan': {
      agentFeaturePlan(msg.id)
        .then(p => send({ type: 'agentFeaturePlan', id: msg.id, plan: planSummary(p), busy: terminals.has(msg.id) && !agents.get(msg.id).isWaiting }))
        .catch(e => send({ type: 'agentFeaturePlan', id: msg.id, error: e.message || 'error' }));
      break;
    }
    case 'agentToFeature': {
      agentToFeature(msg.id, msg.name)
        .then(r => send({ type: 'toast', text: `${r.feature}: agent moved, ${r.repos.reduce((n, x) => n + x.moved.length, 0)} file(s) with it` }))
        .catch(e => { flog('agentToFeature failed:', e); send({ type: 'toast', text: 'Convert failed: ' + (e.message || 'error') }); });
      break;
    }
    case 'featureFromWorktree': {
      featureFromWorktree(msg.path, msg.name)
        .then(e => send({ type: 'toast', text: `${e.feature}: ${path.basename(e.path)} joined as-is` }))
        .catch(e => send({ type: 'toast', text: 'Feature failed: ' + (e.message || 'error') }));
      break;
    }
    case 'startFeatureServers': { // backends first, so the front-ends after them get wired to them
      const members = (settings.worktrees || []).filter(w => w.feature === msg.feature && !devServers.has(w.path) && !externalServers.has(w.path));
      // A repo with nothing to run (e.g. a schema repo) is skipped, not an error for the whole batch.
      const hasCmd = w => { const c = projectConfig(w.repo); return !!((c && c.devCommand) || wt.detectDevCommand(w.repo).devCommand); };
      const runnable = members.filter(hasCmd), skipped = members.filter(w => !hasCmd(w));
      for (const w of featureEnvLib.startOrder(runnable)) startDevServer(w.path);
      if (skipped.length) send({ type: 'toast', text: `No dev command, skipped: ${skipped.map(w => path.basename(w.repo)).join(', ')}` });
      break;
    }
    case 'repoChecks': { // the New feature / Add repo rows: does this machine have the Node each repo needs?
      const repos = (Array.isArray(msg.repos) ? msg.repos : []).filter(r => typeof r === 'string').slice(0, 50);
      Promise.all(repos.map(repoCheck)).then(list => send({ type: 'repoChecks', checks: list }));
      break;
    }
    case 'installNode': { // one click from a "Needs Node N" row: the install runs where you can watch it (UAC prompts there)
      _nodeV = null;
      if (process.platform === 'win32' && termPane) {
        try { termPane.open({ name: 'Install Node', cwd: os.homedir(), mode: '/k', line: 'winget install --id OpenJS.NodeJS.LTS --source winget --accept-package-agreements --accept-source-agreements' }); send({ type: 'toast', text: `Installing Node LTS (needs ${Number(msg.major) || 'newer'}+) in the Terminals pane` }); }
        catch (e) { shell.openExternal('https://nodejs.org/en/download'); }
      } else shell.openExternal('https://nodejs.org/en/download');
      break;
    }
    case 'removeWorktree': {
      removeWorktreeEntry(msg);
      break;
    }
    case 'worktreeStatus': { // a menu or Remove dialog opened: fresh badges for these worktrees (all when no paths)
      const paths = Array.isArray(msg.paths) ? msg.paths.filter(p => typeof p === 'string').slice(0, 50) : null;
      refreshWorktreeStatus(paths).catch(() => {});
      break;
    }
    case 'shipWorktrees': { // badge click: an agent commits, pushes and opens the PRs
      const paths = (Array.isArray(msg.paths) ? msg.paths : []).filter(p => typeof p === 'string').slice(0, 50);
      try { const r = shipWorktrees(paths); if (!r.created) send({ type: 'toast', text: 'Asked the agent to open the PR' }); }
      catch (e) { send({ type: 'toast', text: e.message }); }
      break;
    }
    case 'worktreeRemovePlan': {
      const paths = (Array.isArray(msg.paths) ? msg.paths : []).filter(p => typeof p === 'string').slice(0, 50);
      worktreeRemovePlan(paths).catch(() => ({})).then(plans => send({ type: 'worktreeRemovePlan', reqId: msg.reqId, plans }));
      break;
    }
    case 'openSetupLog': {
      const entry = findWorktree(msg.path);
      const p = entry && entry.setupLog;
      if (p && fs.existsSync(p)) shell.openPath(p).catch(() => {});
      else send({ type: 'toast', text: 'No setup log yet' });
      break;
    }
    case 'retrySetup': {
      const entry = findWorktree(msg.path);
      if (entry) { entry.status = 'setup'; saveState(); send({ type: 'settings', settings: publicSettings() }); installWorktree(entry); }
      break;
    }
    case 'openServerLog': {
      const entry = findWorktree(msg.path);
      const lp = entry && entry.serverLog;
      if (lp && fs.existsSync(lp)) shell.openPath(lp).catch(() => {});
      else send({ type: 'toast', text: 'No server log yet — start the server first' });
      break;
    }
    case 'startDevServer': startDevServer(msg.path); break;
    case 'stopDevServer': stopDevServer(msg.path); break;
    case 'restartDevServer':
      stopDevServer(msg.path);
      // Give the OS a moment to release the port before the command rebinds it —
      // strictPort dev servers (vite) fail hard if it's still held.
      setTimeout(() => startDevServer(msg.path), 600);
      break;
    case 'createPr': {
      const entry = findWorktree(msg.path);
      if (!entry) break;
      send({ type: 'toast', text: `Creating PR for ${entry.branch}…` });
      execFile('gh', ['pr', 'create', '--base', entry.base, '--head', entry.branch, '--fill'],
        { cwd: entry.path, timeout: 60000, windowsHide: true, shell: process.platform === 'win32' },
        (err, stdout, stderr) => {
          if (err) { send({ type: 'toast', text: 'PR failed: ' + ghErr({ message: (stderr || err.message || '').split('\n').find(Boolean) || 'error' }) }); return; }
          const url = String(stdout || '').trim().split('\n').filter(Boolean).pop() || '';
          send({ type: 'toast', text: 'PR created: ' + url });
          if (/^https?:\/\//.test(url)) shell.openExternal(url).catch(() => {});
          try { pollPRs(); } catch {}
        });
      break;
    }
    case 'closeAgent': closeAgent(msg.id); break;
    case 'archiveAgent': archiveAgent(msg.id); break;
    case 'unarchiveAgent': unarchiveAgent(msg.id); break;
    case 'renameAgent': { const a = agents.get(msg.id); const t = terminals.get(msg.id); if (a) { a.title = msg.name; a.customName = true; send({ type: 'title', id: msg.id, text: msg.name, customName: true }); saveState(); if (t && !msg.quiet) { t.write(`/rename ${msg.name}\r`); a.rcTitle = msg.name; } } break; } // quiet: Overlord-side name only, no /rename typed into the terminal
    case 'clearCustomName': { const a = agents.get(msg.id); if (a) { a.customName = false; a.title = a.aiTitle || ''; send({ type: 'title', id: msg.id, text: a.title, customName: false }); saveState(); } break; }
    // Resume the SAME session after a crash — spawnTerminal re-attaches with
    // `claude --resume <sessionId>`, keeping the conversation. restartAgent (below)
    // throws the chat away and creates a fresh agent, so it can't serve this.
    case 'resumeAgent': {
      const a = agents.get(msg.id);
      if (a && !terminals.has(msg.id)) {
        a.crashCount = 0; a.crashed = false; a._resumeFailed = false;
        send({ type: 'crashCleared', id: msg.id });
        spawnTerminal(msg.id);
      }
      break;
    }
    case 'shellAgent': {
      if (agents.has(msg.id) && !terminals.has(msg.id)) spawnShell(msg.id);
      break;
    }
    case 'restartAgent': {
      const a = agents.get(msg.id);
      if (a) {
        const c = a.cwd;
        const savedTitle = a.title || '';
        const savedCustomName = a.customName;
        const savedAgentName = a.agentName;
        closeAgent(msg.id);
        const newId = createAgent(c);
        const na = agents.get(newId);
        if (na && savedAgentName) { na.agentName = savedAgentName; send({ type: 'agentNameChanged', id: newId, agentName: savedAgentName }); }
        if (savedTitle && na) {
          na.title = savedTitle;
          na.customName = savedCustomName;
          send({ type: 'title', id: newId, text: savedTitle, customName: savedCustomName });
          saveState();
        }
        send({ type: 'focusFromNotification', id: newId });
      }
      break;
    }
    case 'focusAgent':
      focusedAgentId = msg.id; queueSaveSweep(); // the agent you left sleeps now if it's idle
      spawnTerminal(msg.id); // also wakes it from CPU saving
      { const ag = agents.get(msg.id), id = msg.id, url = ag && ag.pageUrl, port = localPort(url); // a local page comes back only while its server runs, like Claude's preview
        if (url && browserRegistry && !browserRegistry.has(id)) (port ? portListening(port) : Promise.resolve(true)).then((up) => {
          if (!up) { if (ag.pageUrl === url) ag.pageUrl = null; return; }
          if (!browserRegistry.has(id) && ag.pageUrl === url) browserRegistry.actionsFor(id)?.navigate(url).catch(() => {});
        }); }
      if (preview) preview.setAgent(msg.id);
      send({ type: 'focused', id: msg.id });
      break;
    case 'previewToggle': if (preview) (msg.visible ? preview.show() : preview.hide()); break;
    case 'claudeChatShow': { // the renderer's #conversation rectangle, or none: hide
      const a = msg.id != null && agents.get(msg.id), b = msg.bounds;
      if (a && (!a._cc || Date.now() - a._cc.at > 10000)) a._cc = { at: Date.now(), url: sessionUrlFor(a) }; // ponytail: re-read at most every 10 s (resize storms)
      const url = settings.claudeChat && a && b && b.width > 0 && a._cc.url;
      if (!claudeChat) break;
      if (!url) { claudeChat.hide(); send({ type: 'claudeChat', id: msg.id, ok: false }); break; }
      const z = mainWindow.webContents.getZoomFactor();
      const acct = a.account || getAccountEmail();
      claudeChat.show(msg.id, url, { x: Math.round(b.x * z), y: Math.round(b.y * z), width: Math.round(b.width * z), height: Math.round(b.height * z) }, claudeWebPartition(acct));
      const vw = claudeChat._views.get(msg.id);
      if (vw) { const saved = /@/.test(acct || '') ? null : findAccount(loadAccounts(), acct); vw.view._email = saved ? saved.email || null : acct;
        let creds = saved && saved.credentials; if (!saved) try { creds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')); } catch {}
        vw.view._org = creds?.claudeAiOauth?.organizationUuid || ''; } // the Chrome login must be this organization's
      send({ type: 'claudeChat', id: msg.id, ok: true, url });
      break;
    }
    case 'previewSetBounds': if (preview && msg.bounds) { const z = mainWindow.webContents.getZoomFactor(), b = msg.bounds; preview.setBounds({ x: b.x * z, y: b.y * z, width: b.width * z, height: b.height * z }); } break; // CSS px -> DIP (app zoom)
    case 'previewLoad': if (preview) preview.load(msg.url); break;
    case 'previewReload': if (preview) preview.reload(); break;
    case 'previewOcclude': if (preview) preview.occlude(!!msg.on); break;
    case 'reclaimFocus':
      if (msg.click) { if (mainWindow && !mainWindow.isDestroyed()) { flog('focus: a click in the window found the keyboard held elsewhere; handed back'); mainWindow.webContents.focus(); } } // see index.html
      else if (preview) preview.reclaimFocus(!!msg.typing);
      break;
    case 'previewSetDevice': if (preview) preview.setDevice(msg.device); break;
    case 'previewSendErrors': if (preview) preview.sendErrors(msg.id); break;
    case 'previewClearErrors': if (preview) preview.clearErrors(msg.id); break;
    case 'termInput': handleTermInput(msg.id, msg.data, msg.prompt); break;
    case 'ghostComplete': ghostComplete(msg.id, msg.reqId, msg.prefix, msg.context); break;
    case 'stopLoop': { const a = agents.get(msg.id); if (a) { a.cronCount = 0; send({ type: 'looping', id: msg.id, active: false, count: 0 }); } const t = terminals.get(msg.id); if (t) t.write('\x03'); break; }
    case 'compactAgent': { const a = agents.get(msg.id); const t = terminals.get(msg.id); if (a && t && a.isWaiting) { a.compacting = true; send({ type: 'compacting', id: msg.id, active: true }); t.write('/compact\r'); } break; }
    case 'termResize': { if (msg.cols > 0 && msg.rows > 0) { lastTermSize.set(msg.id, { cols: msg.cols, rows: msg.rows }); lastAnyTermSize = { cols: msg.cols, rows: msg.rows }; settings.lastTermSize = lastAnyTermSize; } const t = terminals.get(msg.id); if (t) try { t.resize(msg.cols, msg.rows); } catch {} break; }
    case 'browseFolder':
      dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], title: 'Select Project Folder' })
        .then(r => { if (!r.canceled && r.filePaths[0]) send({ type: 'folderSelected', path: r.filePaths[0] }); });
      break;
    case 'browseFeatureRepo':
      dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], title: 'Select a git repo for this feature' })
        .then(async r => {
          if (r.canceled || !r.filePaths[0]) return;
          const dir = r.filePaths[0];
          let root = null;
          try { root = await wt.repoRoot(dir); } catch {}
          if (!root) { send({ type: 'toast', text: 'Not a git repository: ' + dir }); return; }
          send({ type: 'featureRepoAdded', repo: root });
        });
      break;
    case 'openUrl': { const url = msg.url; if (typeof url === 'string' && /^(?:https?|file):\/\//.test(url)) shell.openExternal(url).catch(() => {}); break; }
    case 'savePrSettings': savePrSettings(msg.prSettings || {}); break;
    case 'listRepos': {
      // Cached 10 min: opening the PR settings pane again costs nothing; "Refresh list" forces.
      if (!msg.force && repoListCache && Date.now() - repoListCache.at < 10 * 60000) { send({ type: 'repoList', ...repoListCache.msg }); break; }
      listReposWithLastPr().then(res => {
        const out = res.error ? { repos: null, lastPr: {}, error: res.error, errorCode: res.errorCode || null } : { repos: res.repos, lastPr: res.lastPr, error: null };
        if (!res.error) repoListCache = { at: Date.now(), msg: out };
        send({ type: 'repoList', ...out });
      });
      break;
    }
    case 'saveActionsSettings': {
      const a = msg.actionsSettings || {};
      settings.actionsSettings = {
        enabled: !!a.enabled,
        workflows: sanitizeWorkflows(a.workflows),
        intervalSec: Math.max(30, Number(a.intervalSec) || 60),
      };
      saveState();
      send({ type: 'settings', settings: publicSettings() });
      armActionsTimer();
      break;
    }
    case 'listWorkflows': {
      const repo = String(msg.repo || '').trim();
      if (!WF_REPO_RE.test(repo)) { send({ type: 'workflowList', repo, workflows: null, error: 'Invalid repo' }); break; }
      ghJson(['api', '--paginate', `/repos/${repo}/actions/workflows?per_page=100`], 30000).then((res) => {
        if (res.error) { send({ type: 'workflowList', repo, workflows: null, error: res.error, errorCode: res.errorCode || null }); return; }
        const workflows = ((res.data && res.data.workflows) || [])
          .filter(w => w && typeof w.path === 'string')
          .map(w => ({ file: w.path.split('/').pop(), name: w.name || '', state: w.state || '' }))
          .filter(w => WF_FILE_RE.test(w.file));
        send({ type: 'workflowList', repo, workflows, error: null });
      });
      break;
    }
    case 'pollActionsNow': armActionsTimer(); break;
    case 'perfSample': samplePerf(); break;
    case 'perfLog': flog(String(msg.text || '').slice(0, 500)); break;
    case 'ramSample': send({ type: 'ramUsage', total: os.totalmem(), free: os.freemem() }); break;
    case 'fixActionRun': fixActionRun(msg.run || {}).catch(e => { flog('fixActionRun failed:', e); send({ type: 'toast', text: 'Fix failed: ' + (e.message || 'error') }); }); break;
    case 'fixPr': fixPr(msg.pr || {}, { open: true }).catch(e => { flog('fixPr failed:', e); send({ type: 'toast', text: 'Fix failed: ' + (e.message || 'error') }); }); break;
    case 'saveClickupSettings': {
      const c = msg.clickupSettings || {}, prev = clickupCfg();
      settings.clickupSettings = {
        enabled: !!c.enabled,
        teamId: String(c.teamId || prev.teamId || '').replace(/\D/g, ''),
        lists: cu.sanitizeLists(c.lists),
        statuses: cu.parseStatusFilter(Array.isArray(c.statuses) ? c.statuses.join(',') : c.statuses).slice(0, 20),
        fightStatuses: cu.parseStatusFilter(Array.isArray(c.fightStatuses) ? c.fightStatuses.join(',') : c.fightStatuses).slice(0, 20),
        platformMap: cu.sanitizePlatformMap(c.platformMap),
        intervalSec: Math.max(30, Number(c.intervalSec) || 60),
        onlyMine: c.onlyMine !== false,
        user: prev.user,
        platformField: prev.platformField,
      };
      if (!settings.clickupSettings.statuses.length) settings.clickupSettings.statuses = ['failed qa'];
      const next = clickupCfg();
      // A different board set or filter re-seeds silently: nothing there counts as a fresh raid.
      if (next.teamId !== prev.teamId || next.onlyMine !== prev.onlyMine || JSON.stringify(next.lists.map(l => l.id)) !== JSON.stringify(prev.lists.map(l => l.id)) || JSON.stringify(next.statuses) !== JSON.stringify(prev.statuses) || JSON.stringify(next.fightStatuses) !== JSON.stringify(prev.fightStatuses)) { clickupSeeded = false; settings.clickupSeen = {}; }
      saveState();
      send({ type: 'settings', settings: publicSettings() });
      armClickupTimer();
      break;
    }
    case 'clickupConnect': {
      // The pasted token is the login: verify it, remember who it belongs to and which
      // workspaces it can see. An empty token signs out.
      const token = String(msg.token || '').trim();
      if (!token) { settings.clickupToken = null; settings.clickupSettings = { ...(settings.clickupSettings || {}), user: null, enabled: false }; settings.clickupSeen = {}; clickupSeeded = false; saveState(); armClickupTimer(); send({ type: 'settings', settings: publicSettings() }); send({ type: 'clickupAuth', user: null, teams: [], error: null }); break; }
      (async () => {
        try {
          const user = await clickupWhoAmI(token), teams = await clickupTeams(token);
          const c = settings.clickupSettings || {};
          const teamId = teams.some(t => t.id === String(c.teamId || '')) ? String(c.teamId) : (teams[0] ? teams[0].id : '');
          if (!c.user || c.user.id !== user.id) { settings.clickupSeen = {}; clickupSeeded = false; }
          settings.clickupToken = token;
          settings.clickupSettings = { ...c, user, teamId };
          saveState();
          send({ type: 'settings', settings: publicSettings() });
          send({ type: 'clickupAuth', user, teams, error: null });
          armClickupTimer();
        } catch (e) { send({ type: 'clickupAuth', user: null, teams: [], error: e.message || String(e) }); }
      })();
      break;
    }
    case 'clickupBoards': {
      const token = settings.clickupToken, cfg = clickupCfg();
      if (!token || !cfg.teamId) { send({ type: 'clickupBoards', tree: null, error: 'Connect a ClickUp token first' }); break; }
      clickupTree(token, cfg.teamId).then(tree => send({ type: 'clickupBoards', tree, error: null })).catch(e => send({ type: 'clickupBoards', tree: null, error: e.message || String(e) }));
      break;
    }
    case 'clickupTask': {
      // The quest scroll: the ticket's body, fetched only when asked for.
      const id = String(msg.id || '').replace(/[^\w-]/g, ''), token = settings.clickupToken;
      if (!id || !token) { send({ type: 'clickupTask', id, task: null, error: 'Not signed in' }); break; }
      clickupGet(`/task/${encodeURIComponent(id)}?include_markdown_description=true`, token).then(({ json }) => {
        const t = cu.normalizeTask(json, { platformField: clickupCfg().platformField }); if (!t) throw new Error('No task in reply');
        const fields = (Array.isArray(json.custom_fields) ? json.custom_fields : []).map(f => ({ name: f && f.name || '', values: cu.fieldLabels(f) })).filter(f => f.name && f.values.length);
        send({ type: 'clickupTask', id, task: { ...t, markdown: String(json.markdown_description || json.description || json.text_content || ''), due: Number(json.due_date) || 0, updated: Number(json.date_updated) || 0,
          attachments: (Array.isArray(json.attachments) ? json.attachments : []).filter(a => a && typeof a.url === 'string' && /^https:\/\//.test(a.url)).map(a => ({ id: String(a.id || ''), title: String(a.title || ''), url: a.url, thumb: [a.thumbnail_medium, a.thumbnail_small, a.thumbnail_large].find(u => typeof u === 'string' && /^https:\/\//.test(u)) || '', mime: String(a.mimetype || ''), ext: String(a.extension || '').toLowerCase(), size: Number(a.size) || 0 })), creator: json.creator && (json.creator.username || json.creator.email) || '', fields }, error: null });
      }).catch(e => send({ type: 'clickupTask', id, task: null, error: e.message || String(e) }));
      break;
    }
    case 'clickupComments': {
      // The quest's conversation: top-level comments, and the replies of any thread that has them.
      const id = String(msg.id || '').replace(/[^\w-]/g, ''), token = settings.clickupToken;
      if (!id || !token) { send({ type: 'clickupComments', id, comments: null, error: 'Not signed in' }); break; }
      (async () => {
        try {
          const norm = (c) => { const parts = []; for (const b of Array.isArray(c.comment) ? c.comment : []) { if (!b) continue; const at = b.attachment || (b.type === 'attachment' && b.attributes && b.attributes.attachment); if (at && typeof at.url === 'string') { parts.push({ t: 'file', url: at.url, title: String(at.title || ''), mime: String(at.mimetype || ''), ext: String(at.extension || '').toLowerCase(), thumb: [at.thumbnail_medium, at.thumbnail_small].find(u => typeof u === 'string') || '' }); continue; } if (b.type === 'tag' || b.type === 'user_mention' || (b.text && /^@/.test(b.text) && b.attributes && b.attributes.link)) { parts.push({ t: 'mention', text: String(b.text || (b.user && '@' + b.user.username) || '@') }); continue; } if (typeof b.text === 'string') parts.push({ t: 'text', text: b.text, bold: !!(b.attributes && b.attributes.bold), code: !!(b.attributes && b.attributes.code), link: b.attributes && typeof b.attributes.link === 'string' ? b.attributes.link : '' }); }
            return { id: String(c.id), text: String(c.comment_text || ''), parts, user: c.user ? { id: String(c.user.id || ''), name: c.user.username || c.user.email || '?', color: c.user.color || '', pic: c.user.profilePicture || '' } : { id: '', name: '?', color: '', pic: '' }, date: Number(c.date) || 0, replyCount: Number(c.reply_count) || 0, resolved: !!c.resolved, replies: [] }; };
          const { json } = await clickupGet(`/task/${encodeURIComponent(id)}/comment`, token);
          const comments = ((json && json.comments) || []).map(norm).sort((a, b) => a.date - b.date);
          for (const c of comments.slice(0, 40)) if (c.replyCount > 0) { try { const r = await clickupGet(`/comment/${encodeURIComponent(c.id)}/reply`, token); c.replies = ((r.json && r.json.comments) || []).map(norm).sort((a, b) => a.date - b.date); } catch (e) { c.replies = []; c.replyError = e.message; } }
          send({ type: 'clickupComments', id, comments, error: null });
        } catch (e) { send({ type: 'clickupComments', id, comments: null, error: e.message || String(e) }); }
      })();
      break;
    }
    case 'clickupMembers': {
      // Who can be @-mentioned: the members of the signed-in workspace, cached a while.
      const token = settings.clickupToken, cfg = clickupCfg();
      if (!token || !cfg.teamId) { send({ type: 'clickupMembers', members: [], error: 'Not signed in' }); break; }
      if (clickupMembersCache && Date.now() - clickupMembersCache.at < 600000) { send({ type: 'clickupMembers', members: clickupMembersCache.members, error: null }); break; }
      clickupGet('/team', token).then(({ json }) => { const team = ((json && json.teams) || []).find(t => String(t.id) === cfg.teamId) || ((json && json.teams) || [])[0]; const members = mc.normalizeMembers(team); clickupMembersCache = { at: Date.now(), members }; send({ type: 'clickupMembers', members, error: null }); })
        .catch(e => send({ type: 'clickupMembers', members: [], error: e.message || String(e) }));
      break;
    }
    case 'clickupComment': {
      // A new comment on the task, or a reply inside a thread, posted as the signed-in user. With mentions it goes
      // up as blocks (text and tag blocks with user ids), so ClickUp renders and notifies them; if the API will
      // not take blocks, the plain text goes instead, mentions as @names.
      const id = String(msg.id || '').replace(/[^\w-]/g, ''), replyTo = String(msg.replyTo || '').replace(/[^\w-]/g, ''), token = settings.clickupToken;
      const parts = Array.isArray(msg.parts) ? msg.parts.slice(0, 200) : null, built = parts ? mc.toBlocks(parts) : null;
      const text = (built ? built.text : String(msg.text || '')).trim().slice(0, 20000);
      if (!id || !token || !text) { send({ type: 'clickupCommentPosted', id, error: !text ? 'Nothing to send' : 'Not signed in' }); break; }
      const path = replyTo ? `/comment/${encodeURIComponent(replyTo)}/reply` : `/task/${encodeURIComponent(id)}/comment`;
      const plain = () => clickupReq('POST', path, token, { comment_text: text, notify_all: true });
      const rich = built && built.hasMention ? clickupReq('POST', path, token, { comment: built.blocks, notify_all: true }) /* blocks only: sent with comment_text too, ClickUp appends the plain copy after the rich one */.then(r => { if (!r.json || (!r.json.id && !r.json.hist_id)) throw new Error('no comment in reply'); return r; }).catch(() => plain()) : plain();
      rich.then(() => { send({ type: 'clickupCommentPosted', id, error: null }); handleIpc({ type: 'clickupComments', id }); })
        .catch(e => send({ type: 'clickupCommentPosted', id, error: e.message || String(e) }));
      break;
    }
    case 'clickupStatuses': {
      // The statuses a ticket may take come from its own board; every board defines its own set.
      const listId = String(msg.listId || '').replace(/\D/g, ''), token = settings.clickupToken;
      if (!listId || !token) { send({ type: 'clickupStatuses', listId, statuses: null, error: 'Not signed in' }); break; }
      clickupGet(`/list/${encodeURIComponent(listId)}`, token).then(({ json }) => send({ type: 'clickupStatuses', listId, statuses: ((json && json.statuses) || []).map(st => ({ status: String(st.status || ''), color: String(st.color || ''), type: String(st.type || ''), order: Number(st.orderindex) || 0 })).filter(st => st.status).sort((a, b) => a.order - b.order), error: null }))
        .catch(e => send({ type: 'clickupStatuses', listId, statuses: null, error: e.message || String(e) }));
      break;
    }
    case 'clickupSetStatus': {
      const id = String(msg.id || '').replace(/[^\w-]/g, ''), status = String(msg.status || '').slice(0, 100), token = settings.clickupToken;
      if (!id || !token || !status) { send({ type: 'clickupStatusSet', id, status, error: 'Not signed in' }); break; }
      clickupReq('PUT', `/task/${encodeURIComponent(id)}`, token, { status }).then(() => { send({ type: 'clickupStatusSet', id, status, error: null }); setTimeout(() => pollClickup(), 800); /* the raid follows the ticket */ })
        .catch(e => send({ type: 'clickupStatusSet', id, status, error: e.message || String(e) }));
      break;
    }
    case 'pollClickupNow': armClickupTimer(); break;
    case 'chatFiles': chatFiles(msg); break;
    case 'chatSessions': chatSessions(msg); break;
    case 'linkTitle': linkTitle(msg); break;
    case 'suggestNext': suggestNext(msg); break;
    // The Chat view's composer: a screenshot pasted there is saved to a file (as the terminal's Alt+V does) and its path
    // returned; the image goes to the agent only when the prompt is sent, in the place its [Image #N] tag holds.
    case 'saveClipboardImage': {
      let p = '';
      const dir = path.join(os.tmpdir(), 'overlord-clipboard');
      if (msg.data && msg.data.length) { fs.mkdirSync(dir, { recursive: true }); p = path.join(dir, `paste-${Date.now()}.${/^[a-z0-9]{1,5}$/i.test(msg.ext || '') ? msg.ext : 'png'}`); fs.writeFileSync(p, Buffer.from(msg.data)); } // the image itself
      const img = p ? null : clipboard.readImage();
      if (img && !img.isEmpty()) { fs.mkdirSync(dir, { recursive: true }); p = path.join(dir, `paste-${Date.now()}.png`); fs.writeFileSync(p, img.toPNG()); }
      send({ type: 'clipboardImageSaved', id: msg.id, seq: msg.seq, path: p.replace(/\\/g, '/') });
      break;
    }
    case 'agentSteps': agentSteps(msg); break;
    case 'openFileAt': openFileAt(msg); break;
    case 'filePeek': filePeek(msg); break;
    // The Chat view's Revert file (after the user confirmed): back to HEAD, staged and working copy; then a fresh diff.
    // The Chat view's "Undo this turn's edits" (after the user confirmed): every edit put back, or none (chat-core undoEdits).
    case 'undoTurn': {
      const cwd = typeof msg.cwd === 'string' ? msg.cwd : '', edits = Array.isArray(msg.edits) ? msg.edits : [];
      const abs = (f) => path.isAbsolute(f) ? f : path.join(cwd, f), files = new Map();
      for (const e of edits) { const f = abs(String(e.file || '')); if (!files.has(f)) { try { files.set(f, fs.readFileSync(f, 'utf8')); } catch { files.set(f, null); } } }
      // A file with Windows line ends: the edit's text is matched with them.
      const crlf = (f, s) => files.get(f) && files.get(f).includes('\r\n') && !String(s).includes('\r') ? String(s).replace(/\n/g, '\r\n') : String(s);
      const r = require('./chat-core').undoEdits(new Map([...files].filter(([, c]) => c != null)), edits.map(e => { const f = abs(String(e.file || '')); return { file: f, old: crlf(f, e.old), new: crlf(f, e.new), all: !!e.all }; }));
      if (r.error) { send({ type: 'toast', text: `Couldn't undo: ${r.error}` }); break; }
      try { for (const [f, c] of r.files) if (c !== files.get(f)) fs.writeFileSync(f, c); send({ type: 'toast', text: `Undid ${edits.length} edit${edits.length > 1 ? 's' : ''} in ${r.files.size} file${r.files.size > 1 ? 's' : ''}`, redo: { cwd, edits: edits.map(e => ({ file: e.file, old: e.new, new: e.old, all: !!e.all })) } }); } // the toast's Redo applies them back
      catch (e) { send({ type: 'toast', text: `Couldn't undo: ${e.message}` }); }
      break;
    }
    case 'gitRevertFile': {
      const cwd = typeof msg.cwd === 'string' ? msg.cwd : '', f = typeof msg.file === 'string' ? msg.file : '';
      if (!cwd || !f || f.includes('..') || path.isAbsolute(f)) break;
      let before = null; try { before = fs.readFileSync(path.join(cwd, f), 'utf8'); } catch {} // kept for Undo
      // A new (untracked) file has nothing to go back to: Revert deletes it (same confirm, same Undo).
      if (msg.untracked) {
        try { fs.unlinkSync(path.join(cwd, f)); send({ type: 'gitReverted', id: msg.id, cwd, file: f, content: before, after: null, deleted: true }); }
        catch (e) { send({ type: 'toast', text: `Couldn't delete ${f}: ${e.message}` }); }
        break;
      }
      execFile('git', ['restore', '--source=HEAD', '--staged', '--worktree', '--', f], { cwd, timeout: 15000, windowsHide: true }, (err) => {
        if (err) send({ type: 'toast', text: `Couldn't revert ${f}: ${String(err.message).split('\n')[0].slice(0, 120)}` });
        else { let after = null; try { after = fs.readFileSync(path.join(cwd, f), 'utf8'); } catch {} send({ type: 'gitReverted', id: msg.id, cwd, file: f, content: before, after }); }
      });
      break;
    }
    // Undo of a Revert file: the content from just before it, written back (only inside that folder), and only if the
    // file is still exactly as the revert left it, so a change made since (by the agent or you) is never overwritten.
    case 'restoreFileContent': {
      const cwd = typeof msg.cwd === 'string' ? msg.cwd : '', f = typeof msg.file === 'string' ? msg.file : '';
      if (!cwd || !f || f.includes('..') || path.isAbsolute(f) || typeof msg.content !== 'string') break;
      const p = path.join(cwd, f);
      let now = null; try { now = fs.readFileSync(p, 'utf8'); } catch {}
      if (now !== (msg.after ?? null)) { send({ type: 'toast', text: `Not undone: ${f} has changed since the revert` }); break; }
      try { fs.writeFileSync(p, msg.content, 'utf8'); } catch (e) { send({ type: 'toast', text: `Couldn't undo: ${e.message}` }); }
      break;
    }
    case 'bgTail': bgTail(msg); break;
    case 'chatSend': chatDeliver(msg.id, '', Array.isArray(msg.parts) ? msg.parts : [], +msg.erase || 0); break;
    case 'cliMenu': { const ag = agents.get(msg.id); if (ag) ag.cliMenu = !!msg.on; break; }
    case 'cliErase': cliSend.erase(msg.id, +msg.n || 0); break;
    case 'chatHides': { const a = agents.get(msg.id); if (a && Array.isArray(msg.hides)) { a.chatHides = msg.hides.filter(r => r && Number.isFinite(r.from) && Number.isFinite(r.until)).slice(-200).map(r => ({ from: r.from, until: r.until })); saveState(); } break; } // what an edit or Esc took out of the chat // leftover text in an agent's CLI box, in turn with its sends
    case 'dictate': dictateTake(msg); break;
    case 'dictateSetup': dictateSetup(); break;
    case 'dictateWarm': if (!settings.dictationKey && require('./whisper').installed(WHISPER_DIR())) require('./whisper').warm(WHISPER_DIR()).catch(() => {}); break;
    case 'dictateRemove': { const n = require('./whisper').remove(WHISPER_DIR()); send({ type: 'dictation', setup: true, reset: true, toast: n ? `Speech engine removed (${(n / 1e9).toFixed(1)} GB freed)` : 'Speech engine is not installed' }); break; }
    case 'questPrompt': { let text = String(msg.text || '').slice(0, 200000);
      // @Name from the chat works as typed in the terminal (see the input-buffer path): it adds that agent's context
      // below the message, wherever it sits; the message stays with this agent.
      if (!msg.intoDialog) {
        const mentions = findMentions(text).filter(m => m.id !== msg.id);
        if (mentions.length) text += '\n\n' + buildMentionContext(mentions);
      }
      chatDeliver(msg.id, text, null, +msg.erase || 0, () => markSessionSwitch(msg.id, text), !!msg.intoDialog); break; } // a /clear or /resume is followed once really sent, not when queued // in turn with the agent's other sends; a /resume or /clear among them is followed
    case 'apiCopy': { // Settings → Local API copy buttons that hold the token
      const port = localApi && localApiServer ? localApiServer.port() : 0;
      if (!port) break;
      const tok = settings.apiToken || '';
      clipboard.writeText(msg.what === 'mcpConfig'
        ? JSON.stringify({ mcpServers: { overlord: { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${tok}` } } } }, null, 2)
        : tok);
      break;
    }
    case 'apiRetry': if (settings.apiEnabled && !localApiServer) startLocalApi(); break;
    case 'apiOpenLog': shell.openPath(LOG_FILE); break;
    case 'apiNewToken': settings.apiToken = newToken(); saveState(); apiRotated = true; if (localApiServer) { stopLocalApi(); startLocalApi(); } else sendApiState(); break; // a restart also drops streams opened with the old one
    case 'cliCancel': cliCancel(msg.id, msg.esc !== false); break; // Esc: what the chat hasn't handed over yet stays with it // a quest handed to a running agent lands as one pasted prompt
    case 'killServer': {
      const port = msg.port;
      if (typeof port !== 'number' || port < 1024 || port > 65535) break;
      killPortProcess(port);
      // Remove from all agents' server maps and notify renderer
      for (const [id, ports] of serverPorts) {
        if (ports.has(port)) {
          ports.delete(port);
          if (ports.size === 0) serverPorts.delete(id);
          send({ type: 'serverRemoved', id, port });
        }
      }
      break;
    }
    case 'restartServer': {
      const port = msg.port;
      if (typeof port !== 'number' || port < 1024 || port > 65535) break;
      killPortProcess(port);
      // Keep the badge — the dev server watcher should auto-restart it
      break;
    }
    case 'catalog': { const cwd = typeof msg.cwd === 'string' ? msg.cwd : ''; sendCatalog(cwd); refreshClaudeBuiltins(() => sendCatalog(cwd)); break; }
    case 'openFolder': { const p = msg.path; if (typeof p === 'string' && fs.existsSync(p)) shell.openPath(p).catch(() => {}); break; }
    case 'openBookmark': {
      const p = msg.path;
      if (typeof p !== 'string' || !fs.existsSync(p)) { send({ type: 'toast', text: 'Bookmark not found: ' + p }); break; }
      shell.openPath(p).catch(() => {});
      break;
    }
    case 'showInFolder': {
      if (typeof msg.cwd === 'string') { resolveRef(msg.cwd, msg.path, (p) => p ? shell.showItemInFolder(p) : send({ type: 'toast', text: `Couldn't find ${msg.path}` })); break; } // a chat file ref, maybe relative to the agent's folder
      const p = msg.path;
      if (typeof p !== 'string' || !fs.existsSync(p)) { send({ type: 'toast', text: 'Not found: ' + p }); break; }
      shell.showItemInFolder(p);
      break;
    }
    case 'addBookmark':
      // Windows/Linux can't show a combined file+directory picker, so the caller picks a mode.
      dialog.showOpenDialog(mainWindow, msg.dir
        ? { properties: ['openDirectory'], title: 'Bookmark a folder' }
        : { properties: ['openFile'], title: 'Bookmark a file', filters: [{ name: 'All Files', extensions: ['*'] }] })
        .then(r => {
          if (r.canceled || !r.filePaths[0]) return;
          const p = r.filePaths[0];
          settings.bookmarks = settings.bookmarks || [];
          if (settings.bookmarks.some(b => b.path === p)) return;
          settings.bookmarks.push({ path: p, name: path.basename(p) || p });
          saveState();
          send({ type: 'settings', settings: publicSettings() });
        });
      break;
    case 'removeBookmark':
      settings.bookmarks = (settings.bookmarks || []).filter(b => b.path !== msg.path);
      saveState();
      send({ type: 'settings', settings: publicSettings() });
      break;
    case 'renameBookmark': {
      const b = (settings.bookmarks || []).find(x => x.path === msg.path);
      const name = typeof msg.name === 'string' ? msg.name.trim() : '';
      if (!b || !name) break;
      b.name = name;
      saveState();
      send({ type: 'settings', settings: publicSettings() });
      break;
    }
    case 'openFile': {
      let p = typeof msg.path === 'string' ? msg.path : '';
      if (!p) break;
      // Parse optional :line:col suffix
      const lc = p.match(/^(.+?):(\d+)(?::(\d+))?$/);
      let line, col;
      if (lc) { p = lc[1]; line = lc[2]; col = lc[3]; }
      // Resolve relative paths against the agent's cwd
      if (!path.isAbsolute(p)) {
        const a = agents.get(msg.id);
        if (a) p = path.resolve(a.cwd, p);
      }
      if (!fs.existsSync(p)) break;
      shell.openPath(p).catch(() => {});
      break;
    }
    case 'pasteImage': {
      const img = clipboard.readImage();
      const pt = terminals.get(msg.id);
      if (img.isEmpty() && msg.alt && pt && !pt._ovShell) { pt.write('\x1bv'); break; } // Claude says "no image" itself
      if (img.isEmpty()) {
        // No bitmap on clipboard — likely a file reference (e.g. image file copied from Explorer).
        // Fall through to file-path paste logic.
        msg.type = 'pasteFiles';
        handleIpc(msg);
        break;
      }
      const dir = path.join(os.tmpdir(), 'overlord-clipboard');
      fs.mkdirSync(dir, { recursive: true });
      const filename = `paste-${Date.now()}.png`;
      const filePath = path.join(dir, filename);
      fs.writeFileSync(filePath, img.toPNG());
      const insertPath = filePath.replace(/\\/g, '/');
      const t = terminals.get(msg.id);
      if (t && !t._ovShell) {
        // Claude turns a bracket-pasted image path into [Image #N] in ~30ms; Alt+V
        // makes it read the clipboard itself (~1s). The file also backs the hover preview:
        // the renderer binds it to the new tag it sees on screen (sent first, so it snapshots before the tag lands).
        send({ type: 'imagePasted', id: msg.id, path: insertPath, tagged: true });
        t.write('\x1b[200~' + insertPath + '\x1b[201~');
        break;
      }
      handleTermInput(msg.id, insertPath + ' ');
      send({ type: 'imagePasted', id: msg.id, path: insertPath });
      break;
    }
    case 'pasteFiles': {
      let filePaths = [];
      if (process.platform === 'win32') {
        // Try CF_HDROP first (Explorer's primary format for file copy)
        try {
          const buf = clipboard.readBuffer('CF_HDROP');
          if (buf && buf.length > 20) {
            const pFiles = buf.readUInt32LE(0);
            const fWide = buf.readUInt32LE(16);
            const raw = fWide
              ? buf.slice(pFiles).toString('utf16le')
              : buf.slice(pFiles).toString('ascii');
            filePaths = raw.split('\0').filter(p => p.length > 0);
          }
        } catch (_) {}
        // Fallback: FileNameW (single-file format, some apps use this)
        if (filePaths.length === 0) {
          try {
            const buf = clipboard.readBuffer('FileNameW');
            if (buf && buf.length > 0) {
              const raw = buf.toString('utf16le');
              filePaths = raw.split('\0').filter(p => p.length > 0);
            }
          } catch (_) {}
        }
      } else {
        // macOS/Linux: clipboard may contain file URIs
        const text = clipboard.readText();
        if (text) {
          filePaths = text.split('\n')
            .map(l => l.trim())
            .filter(l => l.startsWith('file://'))
            .map(l => decodeURIComponent(l.replace('file://', '')));
        }
      }
      // Keep only paths that exist on disk (files or directories)
      filePaths = filePaths.filter(p => {
        try { fs.statSync(p); return true; } catch (_) { return false; }
      });
      // No file on the clipboard. The renderer only routes here when its own
      // DataTransfer came back empty, and Chromium empties it whenever the
      // clipboard read loses a race — delayed rendering (Office, RDP bridges),
      // a clipboard manager holding it open, a source app that has since quit.
      // The text is almost always still there, and this is a fresh OS-level
      // read rather than the snapshot taken at event time, so it finds it.
      // Never return silently here: the renderer has already preventDefault'd,
      // so dropping out means the paste vanishes with nothing to show for it.
      if (filePaths.length === 0) {
        const clip = clipboard.readText();
        if (clip) { pasteTextToTerm(msg.id, clip); break; }
        flog(`[Overlord] paste: no files, image or text on the clipboard (agent ${msg.id})`);
        break;
      }
      const text = filePaths
        .map(p => p.replace(/\\/g, '/'))
        .map(p => p.includes(' ') ? `"${p}"` : p)
        .join(' ');
      handleTermInput(msg.id, text);
      break;
    }
    case 'dropPaths': {
      const folders = [], filePaths = [];
      for (const p of (msg.paths || [])) {
        try { if (fs.statSync(p).isDirectory()) { folders.push(p); continue; } } catch {}
        filePaths.push(p);
      }
      for (const f of folders) createAgent(f);
      if (filePaths.length > 0 && msg.activeAgent && terminals.has(msg.activeAgent)) {
        const text = filePaths.map(p => p.includes(' ') ? `"${p}"` : p).join(' ');
        handleTermInput(msg.activeAgent, text);
      }
      break;
    }
    case 'exportTranscript': exportTranscript(msg.id).catch(e => console.log('[Overlord] Export failed:', e.message)); break;
    case 'saveSettings':
      Object.assign(settings, msg.settings); saveState();
      if ('worldEnabled' in msg.settings) armClickupTimer();
      if ('remoteControl' in msg.settings) syncRemoteControl();
      if (msg.settings.prAutoMergeAlways || 'prAutoNoMerge' in msg.settings) pollPRs();
      if ('apiEnabled' in msg.settings) { if (settings.apiEnabled) startLocalApi(); else { stopLocalApi(); sendApiState(); } }
      if ('cpuSaving' in msg.settings) { if (!settings.cpuSaving) { for (const [id, a] of agents) if (a.sleeping) queuePrewarm(id); } else for (const a of agents.values()) a._idleSince = 0; } // off: everyone back up, staggered
      if ('terminalsInApp' in msg.settings && termPane) try { termPane.sync(); } catch {}
      if (msg.settings.englishOnFocus) kbdHelper(() => {}); // build the helper now so the next focus switches at once
      if ('dictationKey' in msg.settings) { settings.dictationKey = String(msg.settings.dictationKey || '').trim() || null; saveState(); send({ type: 'settings', settings: publicSettings() }); send({ type: 'dictation', setup: true, reset: true, toast: settings.dictationKey ? 'Dictation: cloud' : 'Dictation: this computer' }); } // the mic re-checks the engine on its next click
      break;
    case 'uiZoom': // the header scales with the UI, so the native window buttons must too
      settings.zoom = Math.max(60, Math.min(200, Number(msg.zoom) || 100));
      if (mainWindow && !mainWindow.isDestroyed()) { try { mainWindow.setTitleBarOverlay(titleBarOverlay(settings.theme)); } catch {} }
      break;
    case 'setTheme': // the window buttons Windows draws over the header follow the theme
      if (mainWindow && !mainWindow.isDestroyed()) { try { mainWindow.setTitleBarOverlay(titleBarOverlay(msg.theme)); mainWindow.setBackgroundColor(themeOf(msg.theme).bg); } catch {} }
      break;
    case 'peersEnable': {
      settings.peersEnabled = !!msg.enabled;
      saveState();
      if (settings.peersEnabled) startPeerClients(); else stopAllPeers();
      sendPeersState();
      break;
    }
    case 'setPeerName': {
      const n = pc.sanitizePeerName(msg.name);
      if (n) { settings.peerName = n; saveState(); }
      sendPeersState();
      break;
    }
    case 'addPeer': {
      const r = pc.normalizePeer({ host: msg.host, port: msg.port, code: msg.code });
      if (!r.ok) { send({ type: 'toast', text: '✕ ' + r.error }); break; }
      settings.peers = Array.isArray(settings.peers) ? settings.peers : [];
      const dup = settings.peers.find(p => p.host === r.peer.host && p.port === r.peer.port);
      if (dup) dup.code = r.peer.code; else settings.peers.push(r.peer);
      saveState();
      if (settings.peersEnabled) dialPeer(r.peer);
      sendPeersState();
      break;
    }
    case 'removePeer': {
      settings.peers = (settings.peers || []).filter(p => !(p.host === msg.host && p.port === msg.port));
      saveState();
      for (const c of [...peerConns]) if (c.cfg && c.cfg.host === msg.host && c.cfg.port === msg.port) closePeerConn(c);
      const d = peerDialers.get(msg.host + ':' + msg.port);
      if (d) { clearTimeout(d.timer); peerDialers.delete(msg.host + ':' + msg.port); }
      sendPeersState();
      break;
    }
    case 'peerSend': {
      const conn = findPeerConn(msg.peerName);
      if (!conn) { send({ type: 'toast', text: `✕ Not connected to ${msg.peerName}` }); break; }
      let user = ''; try { user = os.userInfo().username; } catch {}
      const a = agents.get(msg.fromId);
      const env = pc.buildEnvelope({ toAgent: msg.toAgent, fromAgent: (a && a.agentName) || '', fromPeer: myPeerName(), fromUser: user, text: msg.text, hop: 0 });
      const v = checkEnvelope(env);
      if (!v.ok) { send({ type: 'toast', text: '✕ ' + v.error }); break; }
      sendPeerEnvelope(conn, env, conn.name);
      break;
    }
    case 'getPeersState': sendPeersState(); break;
    case 'peerMsgApprove': resolvePeerMsg(msg.agentId, msg.msgId, true); break;
    case 'peerMsgDismiss': resolvePeerMsg(msg.agentId, msg.msgId, false); break;
    case 'chatSend': chatSendText(msg.to || {}, msg.text); break;
    case 'chatTypingPing': { const { conns, group } = chatTargets(msg.to || {}); for (const c of conns) wsSendPeer(c, { type: 'peerTyping', groupId: group ? group.id : undefined }); break; }
    case 'chatRead': { const { conns } = chatTargets(msg.to || {}); for (const c of conns) wsSendPeer(c, { type: 'peerChatRead', ids: msg.ids }); break; }
    case 'chatSendFilePath': chatSendFile(msg.to || {}, String(msg.filePath || '')); break;
    case 'pickChatFile': {
      const to = msg.to || {};
      dialog.showOpenDialog(mainWindow, { properties: ['openFile'], title: 'Send file to peer' })
        .then(r => { if (!r.canceled && r.filePaths[0]) chatSendFile(to, r.filePaths[0]); })
        .catch(() => {});
      break;
    }
    case 'createGroup': createChatGroup(msg.name, msg.members); break;
    case 'chatOpenFile': {
      const p = String(msg.path || '');
      let known = false;
      for (const arr of Object.values(chats().peers)) if (arr.some(x => x.file && x.file.path === p)) known = true;
      for (const g of Object.values(chats().groups)) if ((g.msgs || []).some(x => x.file && x.file.path === p)) known = true;
      if (known) shell.openPath(p);
      break;
    }
    case 'relaunch': if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reloadIgnoringCache(); break;
    // quit, not exit: exit skips before-quit, so nothing would get saved for the reattach.
    case 'fullRestart': quitBecause('full restart asked from the window (restart button or shortcut)'); forceQuit = true; _restarting = true; app.relaunch({ args: relaunchArgs() }); app.quit(); break;
    // The host runs from the app's own files, so it has to go before the installer replaces them.
    // the pty host is Overlord.exe too: the installer can't replace Overlord until it's gone, so wait for it to exit
    case 'installUpdate': quitBecause('install update asked from the window'); try { fs.writeFileSync(UPDATE_MARK, ''); } catch {} forceQuit = true; ptyHost.stopAndWait(5000).catch(() => {}).then(() => autoUpdater && autoUpdater.quitAndInstall()); break;
    case 'checkGitUpdate': checkGitUpdate(); break;
    case 'gitPull': doGitPull(); break;
    case 'gitPush': doGitPush(); break;
    case 'approvePr': {
      const url = msg.url;
      if (typeof url !== 'string' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.test(url)) break;
      approvePrNow(url);
      break;
    }
    case 'pollPrsNow': pollPRs(); break;
    case 'getModels': fetchModels(); break;
    case 'installSetupTool': installSetupTool(msg.id); break;
    case 'setupRecheck': send(setupState()); break;
    case 'installGh': {
      if (process.platform !== 'win32') { shell.openExternal('https://cli.github.com').catch(() => {}); break; }
      send({ type: 'toast', text: 'Installing GitHub CLI…' });
      execFile('winget', ['install', '--id', 'GitHub.cli', '-e', '--source', 'winget',
        '--accept-package-agreements', '--accept-source-agreements'],
        { timeout: 300000, windowsHide: true, shell: true }, (err) => {
          // winget puts gh on the machine PATH, which this already-running process
          // won't see — repairGhPath finds it so no restart is needed.
          const dir = repairGhPath();
          if (err && !dir) {
            send({ type: 'toast', text: 'Install failed — opening cli.github.com' });
            shell.openExternal('https://cli.github.com').catch(() => {});
            return;
          }
          ghLogin = null;
          send({ type: 'toast', text: 'GitHub CLI installed' });
          send({ type: 'ghReady' });
          pollPRs();
        });
      break;
    }
    case 'ghAuthLogin': {
      // gh auth login is interactive and prints a one-time code, so it needs a real
      // console — the detached stdio:'ignore' spawn used for `claude` would hide it.
      try {
        const p = process.platform === 'win32'
          ? spawn('cmd', ['/c', 'start', '', 'cmd', '/k', 'gh auth login --web'], { detached: true, stdio: 'ignore' })
          : spawn('sh', ['-c', 'gh auth login --web'], { detached: true, stdio: 'ignore' });
        p.unref();
      } catch (e) { send({ type: 'toast', text: 'Could not start gh auth login' }); break; }
      ghLogin = null; // drop the cached login so the next poll re-reads it
      send({ type: 'toast', text: 'Finish login in the terminal window…' });
      // The browser flow finishes out-of-band, so watch for the login to land and
      // recover on our own rather than making the user hit reload.
      let tries = 0;
      const authWatch = setInterval(async () => {
        if (++tries > 40) return clearInterval(authWatch); // ~2 min
        ghLogin = null;
        if (await fetchGhLogin()) {
          clearInterval(authWatch);
          send({ type: 'toast', text: 'Logged in to GitHub' });
          send({ type: 'ghReady' });
          pollPRs();
        }
      }, 3000);
      break;
    }
    case 'muteRepo': {
      if (typeof msg.repo === 'string') {
        const s = new Set(settings.prMutedRepos || []); s.add(msg.repo);
        settings.prMutedRepos = [...s]; saveState(); pollPRs();
      }
      break;
    }
    case 'unmuteRepo': {
      if (typeof msg.repo === 'string') {
        settings.prMutedRepos = (settings.prMutedRepos || []).filter(r => r !== msg.repo);
        saveState(); pollPRs();
      }
      break;
    }
    case 'snoozePr': {
      if (typeof msg.key === 'string' && typeof msg.untilMs === 'number' && msg.untilMs > Date.now()) {
        const s = settings.prSnoozed || {}; s[msg.key] = msg.untilMs;
        settings.prSnoozed = s; saveState(); pollPRs();
      }
      break;
    }
    case 'unsnoozePr': {
      if (typeof msg.key === 'string') {
        const s = settings.prSnoozed || {}; delete s[msg.key];
        settings.prSnoozed = s; saveState(); pollPRs();
      }
      break;
    }
    case 'mutePr': {
      if (typeof msg.key === 'string') {
        const s = new Set(settings.prMuted || []); s.add(msg.key);
        settings.prMuted = [...s]; saveState(); pollPRs();
      }
      break;
    }
    case 'unmutePr': {
      if (typeof msg.key === 'string') {
        settings.prMuted = (settings.prMuted || []).filter(k => k !== msg.key);
        saveState(); pollPRs();
      }
      break;
    }
    // Archive is local-only: it hides the PR from Overlord, GitHub is untouched.
    case 'archivePr': {
      if (typeof msg.key === 'string') {
        const s = new Set(settings.prArchived || []); s.add(msg.key);
        settings.prArchived = [...s]; saveState(); pollPRs();
      }
      break;
    }
    case 'unarchivePr': {
      if (typeof msg.key === 'string') {
        settings.prArchived = (settings.prArchived || []).filter(k => k !== msg.key);
        saveState(); pollPRs();
      }
      break;
    }
    case 'mergePr': {
      const url = msg.url;
      if (typeof url !== 'string' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.test(url)) break;
      mergePrNow(url);
      break;
    }
    case 'setPrAutoMerge': setPrAutoMerge(msg.urls || [msg.url], !!msg.on); break;
    case 'getTimeline': { const evts = getFullTimeline(msg.id); send({ type: 'timelineData', id: msg.id, events: evts }); const ag = agents.get(msg.id); if (ag && ag.askInput) send({ type: 'askInput', id: msg.id, input: ag.askInput }); break; } // a reload: the open question's previews too
    case 'globalSearch': { const results = globalSearch(msg.query); send({ type: 'searchResults', query: msg.query, results }); break; }
    case 'setTimelineAgent': timelineAgentId = msg.id ?? null; break;
    case 'fetchUsage': fetchUsage(); break;
    case 'getUsageHistory': { // since: only what the caller will draw (the hover tip needs 8 days, the modal all 60)
      const since = Number(msg.since) || 0;
      const label = msg.label || '';
      send({ type: 'usageHistory', since, label, points: (loadUsageHistory()[usageAccountKey(label)] || []).filter(p => p.t >= since) });
      break;
    }
    case 'setAgentAccount': { // pin an agent to another saved login; the active login = unpin
      const a = agents.get(msg.id);
      if (!a) break;
      const data = loadAccounts();
      const label = msg.label && msg.label !== data.activeLabel && findAccount(data, msg.label) ? msg.label : null;
      if ((a.account || null) === label) break;
      a.account = label; saveState();
      send({ type: 'agentAccount', id: a.id, account: label });
      const t = terminals.get(a.id);
      if (t) { a._crashNudge = !a.isWaiting; a._accountRespawn = true; killPty(t); } // resume the same chat on the new login
      break;
    }
    case 'fetchAccountUsage':
      accountUsage(msg.label).then(usage => { recordAccountUsage(msg.label, usage); send({ type: 'accountUsage', label: msg.label, usage }); }, (e) => { flog('account usage failed:', e); send({ type: 'accountUsage', label: msg.label, usage: null }); });
      break;
    case 'getAccountInfo': send({ type: 'accountInfo', ...getCurrentAccountInfo() }); break;
    case 'saveAccount': {
      const data = loadAccounts();
      let creds;
      try { creds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')); } catch { break; }
      const meta = getAccountMeta();
      const email = getAccountEmail();
      const label = msg.label || email || `Account ${data.accounts.length + 1}`;
      const entry = { label, email, meta, credentials: creds };
      const idx = data.accounts.findIndex(a => (email && a.email === email) || a.label === label);
      if (idx >= 0) data.accounts[idx] = { ...data.accounts[idx], ...entry }; // keeps its agent/usage tokens
      else data.accounts.push(entry);
      data.activeLabel = label;
      saveAccountsFile(data);
      send({ type: 'accountInfo', ...getCurrentAccountInfo() });
      break;
    }
    case 'switchAccount': switchAccount(msg.label).catch(e => { flog('switch failed:', e); send({ type: 'toast', text: `Switch failed: ${e.message}` }); }); break;
    case 'addAccount': {
      // Auto-save current credentials before login flow
      const curData = loadAccounts();
      if (getApiKey() && curData.activeLabel) {
        try {
          const curCreds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
          const idx = curData.accounts.findIndex(a => a.label === curData.activeLabel);
          if (idx >= 0) { curData.accounts[idx].credentials = curCreds; curData.accounts[idx].meta = getAccountMeta(); curData.accounts[idx].email = getAccountEmail(); }
          saveAccountsFile(curData);
        } catch {}
      }
      // Run claude auth login — opens browser for OAuth
      const loginProc = spawn('claude', ['auth', 'login'], { shell: true, stdio: 'ignore', detached: true });
      loginProc.unref();
      // Watch credentials file for changes
      let prevToken = getApiKey();
      const checkInterval = setInterval(() => {
        const newToken = getApiKey();
        if (newToken && newToken !== prevToken) {
          clearInterval(checkInterval);
          _cachedAuthStatus = null;
          refreshAuthStatus(true).then(() => {
            const email = getAccountEmail();
            const data = loadAccounts();
            data.activeLabel = null;
            saveAccountsFile(data);
            send({ type: 'accountInfo', ...getCurrentAccountInfo() });
            send({ type: 'accountLoginComplete', email });
          });
        }
      }, 1000);
      // Stop watching after 2 minutes
      setTimeout(() => clearInterval(checkInterval), 120000);
      break;
    }
    case 'removeAccount': {
      const data = loadAccounts();
      data.accounts = data.accounts.filter(a => a.label !== msg.label);
      saveAccountsFile(data);
      send({ type: 'accountInfo', ...getCurrentAccountInfo() });
      break;
    }
    case 'logout': {
      const data = loadAccounts();
      if (data.activeLabel) {
        data.accounts = data.accounts.filter(a => a.label !== data.activeLabel);
      }
      data.activeLabel = null;
      saveAccountsFile(data);
      try { fs.unlinkSync(CREDENTIALS_PATH); } catch {}
      lastUsage = null;
      send({ type: 'accountInfo', ...getCurrentAccountInfo() });
      send({ type: 'usage', usage: null });
      break;
    }
    case 'getAgents': {
      sendFullState();
      break;
    }
  }
}
ipcMain.on('cmd', (_e, msg) => {
  _lastActivity = Date.now();
  handleIpc(msg);
});

// Periodically push stats + scan for new JSONL files (/clear detection)
// parseLine already sends stats as they change; this is the fallback, so only what differs from the
// last send goes out (every agent's stats every 5 s made the renderer rebuild its whole list each time).
setInterval(() => {
  if (!appQuiet()) {
    for (const [id, a] of agents) if (lastStatsSent.get(id) !== JSON.stringify(a.stats)) send({ type: 'stats', id, stats: a.stats });
  }
  scanForNewJsonlFiles();
  followPrompts();
}, 5000);

// Status watchdog — reconcile agents stuck on 'active'. The JSONL transcript is the
// ground truth for "is this agent actually working": if it hasn't grown in
// STATUS_STUCK_MS and no tool is pending, the turn ended without a turn_duration
// event (detached terminal, or process idle/dead at the prompt). Pending tools are
// left alone — a long-running Bash writes nothing meanwhile and isn't idle.
setInterval(() => {
  const now = Date.now();
  for (const [id, a] of agents) {
    if (a.archived || a.isWaiting || a.crashed || a.toolIds.size > 0) continue;
    if (now - (a.liveTurnAt || 0) < 30000) continue; // Claude's turn timer is still ticking on screen
    if (a.ptyPerm) continue; // a question / permission dialog is up — the turn is waiting on you, not over
    let mtimeMs;
    // No transcript yet (fresh agent, or /resume'd into another chat before its first prompt):
    // nothing has been written since it was created — without this it stayed 'active' forever.
    try { mtimeMs = fs.statSync(a.jsonlFile).mtimeMs; } catch { mtimeMs = a.createdAt || 0; }
    if (now - mtimeMs < STATUS_STUCK_MS) continue;
    a.isWaiting = true; a.permSent = false; clrTimer(id, permTimers);
    send({ type: 'status', id, status: shownStatus(a) });
  }
}, STATUS_STUCK_MS);

setInterval(() => flog('memory ' + JSON.stringify(memorySummary())), 10 * 60 * 1000);
// A pty host from an older build keeps running (agents live in it); once it's empty, swap in this build's.
setInterval(() => { if (ptyHost.stale) ptyHost.upgradeIfEmpty().then(ok => { if (ok) flog('pty host upgraded to the current build'); }); }, 60 * 1000);

// Periodically fetch usage — when user is active OR any agent is running OR data is stale
function hasActiveAgents() { for (const a of agents.values()) { if (!a.isWaiting) return true; } return false; }
function isUsageStale() { return !lastUsage || (Date.now() - lastUsage.fetchedAt > USAGE_STALE_MS); }
setInterval(() => { if (isUserActive() || hasActiveAgents() || isUsageStale()) fetchUsage(); }, USAGE_POLL_MS);

// ── Local API (api-core.js, api-server.js, docs/local-api.md) ──────────────
// Other programs on this machine drive Overlord: REST + SSE + webhooks + MCP on 127.0.0.1, behind a bearer token
// that ~/.overlord/api.json holds while it runs. Off until Settings → Local API turns it on; off = no port, no file,
// no webhooks firing.
const API_FILE = path.join(STATE_DIR, 'api.json');
const API_DEFAULT_PORT = 7790;
const TERM_ESC_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[78=>]/g;

// What the agent waits on you for: a dialog seen on its screen, or a tool the transcript left waiting.
function apiPending(a) {
  if (a.archived) return null;
  if (a.ptyPerm) return a.ptyPerm === 'ask' ? 'question' : 'permission';
  if (a.permSent) return a.askIds?.size ? 'question' : 'permission';
  return null;
}
// ── Cloud chats (cloud-core.js): a chat started in Claude's cloud. Saved in settings.cloudAgents, so it survives a restart;
// it has no agent entry, pty or worktree. The roster draws it from the settings message; cloudAgent / cloudAgentRemoved
// reach the renderer and the local API's cloud.* events.
const cloudCore = require('./cloud-core');
const CLOUD_MAX = 100, CLOUD_LAUNCH_MS = 90000, CLOUD_GRACE_MS = 2500;
const cloudRuns = new Map(); // cloud id → live launch pty
const cloudList = () => (settings.cloudAgents = Array.isArray(settings.cloudAgents) ? settings.cloudAgents : []);
function cloudTouch(c, patch) {
  Object.assign(c, patch, { updatedAt: Date.now() });
  saveState();
  send({ type: 'settings', settings: publicSettings() });
  send({ type: 'cloudAgent', cloudId: c.id, cloud: cloudCore.apiCloud(c) });
}
function cloudRemove(id) {
  const list = cloudList(), i = list.findIndex(c => c.id === id);
  if (i < 0) return false;
  const run = cloudRuns.get(id); if (run) { cloudRuns.delete(id); killPty(run); }
  list.splice(i, 1);
  saveState();
  send({ type: 'settings', settings: publicSettings() });
  send({ type: 'cloudAgentRemoved', cloudId: id });
  return true;
}
// Whether the folder has a GitHub origin (the cloud works on a clone of it).
function cloudRepoCheck(cwd) {
  return new Promise((resolve) => execFile('git', ['remote', 'get-url', 'origin'], { cwd: safeCwd(cwd), timeout: 8000, windowsHide: true }, (e, out) => {
    const remote = e ? '' : String(out).trim();
    resolve({ cwd, remote: remote || null, github: cloudCore.isGithubRemote(remote) });
  }));
}
// `claude --cloud "<prompt>"` needs a terminal, so it runs in a pty; the session link is read from its output and the
// process is let go a moment after. Without a link before it exits or CLOUD_LAUNCH_MS passes, the chat is failed.
function startCloudChat(cwd, prompt, title) {
  const list = cloudList();
  const c = cloudCore.newCloud({ id: 'cl_' + crypto.randomBytes(5).toString('hex'), cwd, prompt, title, now: Date.now() });
  list.unshift(c);
  while (list.length > CLOUD_MAX) list.pop();
  cloudTouch(c, {});
  const { cmd, env } = cloudCore.cloudLaunch(prompt);
  let out = '', done = false, grace = null;
  const finish = (patch) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(grace); const p = cloudRuns.get(c.id); cloudRuns.delete(c.id); if (p) killPty(p); if (cloudList().includes(c)) cloudTouch(c, patch); };
  const timer = setTimeout(() => finish({ status: 'failed', error: cloudCore.lastLine(out) || 'No session link from claude --cloud within 90 s' }), CLOUD_LAUNCH_MS);
  try {
    const shellArgs = process.platform === 'win32' ? `/c ${cmd}` : ['-c', cmd];
    const proc = agentPty().spawn(agentShell(), shellArgs, { name: 'xterm-256color', cols: 500, rows: 30, cwd: safeCwd(cwd), env: cleanAgentEnv(env) });
    cloudRuns.set(c.id, proc);
    proc.onData((d) => {
      if (done || grace) return;
      out = (out + d).slice(-20000);
      const s = cloudCore.parseCloudSession(out);
      if (s) { cloudTouch(c, { status: 'launched', sessionId: s.id, url: s.url, error: null }); grace = setTimeout(() => finish({}), CLOUD_GRACE_MS); }
    });
    proc.onExit(() => { if (!c.url) finish({ status: 'failed', error: cloudCore.lastLine(out) || 'claude --cloud ended without a session link' }); else finish({}); });
  } catch (e) { finish({ status: 'failed', error: e.message }); }
  return c;
}
// Teleport: the cloud session becomes a normal local agent (`claude --teleport <id>` in the folder).
function teleportCloudChat(id) {
  const c = cloudList().find(x => x.id === id);
  if (!c) throw new ApiError(404, `no cloud chat ${id}`);
  if (!c.sessionId || !cloudCore.ID_OK.test(c.sessionId)) throw new ApiError(409, 'this cloud chat has no session yet');
  const agentId = createAgent(c.cwd, undefined, undefined, false, undefined, false, { teleport: c.sessionId });
  cloudTouch(c, { teleportedAt: Date.now() });
  return { agentId, cloud: cloudCore.apiCloud(c) };
}
// Failed in a run a restart cut short: nothing is running them any more.
function settleCloudOnBoot() { for (const c of cloudList()) if (c.status === 'launching') { c.status = 'failed'; c.error = 'Overlord closed before the session link arrived'; } }

function apiAgent(a, full) {
  const pending = apiPending(a);
  const o = { id: a.id, name: a.agentName || '', title: a.title || '', cwd: a.cwd, status: shownStatus(a), pending, archived: !!a.archived, sleeping: !!a.sleeping, crashed: !!a.crashed, createdAt: a.createdAt, sessionId: a.sessionId, model: a.stats?.model || null };
  if (!full) return o;
  return { ...o, lastPrompt: a.lastPrompt || '', lastReply: a.fullText || a.lastText || '', spinner: a.spinnerText || '',
    tools: [...a.toolIds].map(t => ({ id: t, name: a.toolNames.get(t) || '', status: a.toolStatuses.get(t) || '' })),
    question: pending === 'question' ? (a.askInput || null) : null, stats: a.stats };
}
// The PR settings pane and the local API's pr_repos_* tools both save through here.
function savePrSettings(p) {
  settings.prSettings = {
    enabled: !!p.enabled,
    repos: Array.isArray(p.repos) ? p.repos.filter(r => PR_REPO_RE.test(r)) : [],
    intervalSec: Math.max(30, Number(p.intervalSec) || 60),
  };
  prSeenSeeded = false; // re-seed silently against the new repo set
  settings.prSeen = [];
  saveState();
  send({ type: 'settings', settings: publicSettings() });
  armPrTimer();
}
function apiHost() {
  const need = (id) => { if (!agents.has(id)) throw new ApiError(404, `no agent ${id}`); return id; };
  return {
    info: () => ({ version: app.getVersion(), agents: [...agents.values()].filter(a => !a.archived).length, peersEnabled: !!settings.peersEnabled, peersOnline: connectedPeerNames().length }),
    // Switches that change what an integration will see. bypassPermissions: agents start with
    // --dangerously-skip-permissions, so permission prompts (agent.pending kind permission) are rare.
    features: () => ({ cloudChats: true, peerChat: !!settings.peersEnabled, bypassPermissions: !!settings.bypassPermissions, remoteControl: settings.remoteControl !== false, cpuSaving: !!settings.cpuSaving, agentChainLimit: settings.agentChainLimit !== false }),
    getAgentRaw: (id) => agents.get(id) || null,
    cloudStart: async (cwd, prompt, title) => {
      let dir = false; try { dir = path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory(); } catch {}
      if (!dir) throw new ApiError(400, `not an absolute path to a folder: ${cwd}`);
      const repo = await cloudRepoCheck(cwd);
      const c = startCloudChat(cwd, prompt, title);
      return { cloud: cloudCore.apiCloud(c), github: repo.github, warning: repo.github ? null : 'This folder has no GitHub origin remote; the cloud session may fail to start.' };
    },
    cloudList: () => ({ cloudChats: cloudList().map(cloudCore.apiCloud) }),
    cloudTeleport: (id) => teleportCloudChat(id),
    cloudRemove: (id) => { if (!cloudRemove(id)) throw new ApiError(404, `no cloud chat ${id}`); return { ok: true }; },
    listAgents: (withArchived) => [...agents.values()].filter(a => withArchived || !a.archived).map(a => apiAgent(a, false)),
    getAgent: (id) => (agents.has(id) ? apiAgent(agents.get(id), true) : null),
    createAgent: (cwd, prompt, title, folder, remote) => {
      let dir = false; try { dir = path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory(); } catch {}
      if (!dir) throw new ApiError(400, `not an absolute path to a folder: ${cwd}`);
      const id = createAgent(cwd, prompt || undefined, undefined, false, undefined, false, remote ? { rc: true } : undefined);
      const a = title && agents.get(id);
      // Same as a user rename (renameAgent quiet): customName blocks Claude Code's ai-title and the prompt-as-name.
      if (a) { a.title = title; a.customName = true; send({ type: 'title', id, text: title, customName: true }); saveState(); }
      if (folder) send({ type: 'agentFolder', id, folder });
      return id;
    },
    send: (id, text, intoDialog) => { const t = String(text).slice(0, 200000); chatDeliver(need(id), t, null, 0, () => markSessionSwitch(id, t), intoDialog); },
    keys: (id, data) => handleTermInput(need(id), String(data)),
    interrupt: (id) => cliCancel(need(id)),
    archive: (id) => archiveAgent(need(id)),
    unarchive: (id) => unarchiveAgent(need(id)),
    wake: (id) => wakeAgent(need(id)),
    focus: (id) => { need(id); raiseOverOtherApps(); send({ type: 'focusFromNotification', id }); },
    close: (id) => closeAgent(need(id)),
    transcript: (id) => getFullTimeline(id),
    screen: (id) => termBufText(id).replace(TERM_ESC_RE, '').replace(/\r(?!\n)/g, '\n'),
    repoCheck: (repo) => repoCheck(repo),
    shipWorktrees: (paths) => shipWorktrees(paths),
    worktreeStatus: async (feature) => {
      const list = (settings.worktrees || []).filter(w => !feature || w.feature === feature);
      const st = await refreshWorktreeStatus(list.map(w => w.path));
      return list.map(w => ({ path: w.path, repo: w.repo, branch: w.branch, base: w.base || 'dev', feature: w.feature || null, ...(st[w.path] || wtStatuses[w.path] || { level: 'unknown' }) }));
    },
    agentToFeature: (id, name, dryRun) => { need(id); return (dryRun ? agentFeaturePlan(id).then(planSummary) : agentToFeature(id, name)).catch(e => { throw new ApiError(400, e.message); }); },
    featureFromWorktree: (p, name) => featureFromWorktree(p, name).catch(e => { throw new ApiError(400, e.message); }),
    featureRemove: (x) => removeWorktreeEntry(x),
    prAutoMerge: ({ urls, on, always, merge }) => {
      if (typeof merge === 'boolean') { settings.prAutoNoMerge = !merge; saveState(); send({ type: 'settings', settings: publicSettings() }); pollPRs(); }
      if (typeof always === 'boolean') { settings.prAutoMergeAlways = always; saveState(); send({ type: 'settings', settings: publicSettings() }); }
      if ((always === false || (typeof merge === 'boolean' && always === undefined)) && !urls) return { urls: [], ...(typeof always === 'boolean' && { always }), ...(typeof merge === 'boolean' && { merge }) }; // a switch alone arms nothing
      const res = { urls: setPrAutoMerge(urls || prAutoMergeable((settings.prCache || {}).prs).map(p => p.url), on) };
      if (typeof always === 'boolean') res.always = always;
      if (typeof merge === 'boolean') res.merge = merge;
      return res;
    },
    prList: (o) => prClaimsApi.list(o), prMerge: (pr) => prClaimsApi.merge(pr), prApprove: (pr) => prClaimsApi.approve(pr),
    releasePause: (on, until, note) => releases.agentApi.pause(on, until, note),
    prFix: (pr) => prClaimsApi.fix(pr), prHide: ({ pr, how, undo, hours }) => prClaimsApi.hide(pr, how, undo, hours),
    usage: () => ({ fetchedAt: (lastUsage && lastUsage.fetchedAt) || null, meters: usageMeters(lastUsage).map(m => ({ key: m.key, label: m.label, pct: m.pct, reset: m.reset || null, usd: lastUsageCost?.[m.key] ?? null, tokens: lastUsageTokens?.[m.key] ?? null })) }),
    accountList: () => { const d = loadAccounts(); return { main: d.activeLabel || null, accounts: d.accounts.map(x => ({ label: x.label, email: x.email || null, signedIn: x.label === d.activeLabel ? !!getApiKey() : !acctCore.needsSignIn(d, x) })) }; },
    agentAccount: (id, label) => { if (!findAccount(loadAccounts(), label)) throw new ApiError(404, `no saved login ${label}`); handleIpc({ type: 'setAgentAccount', id, label }); return { account: agents.get(id).account || null }; },
    accountToken: async (want) => {
      const t = loadAccounts().accounts.find(x => x.label.toLowerCase() === want.toLowerCase() || (x.email || '').toLowerCase() === want.toLowerCase());
      if (!t) throw new ApiError(404, `no saved login ${want}`);
      const now = () => Date.now(), get = () => findAccount(loadAccounts(), t.label);
      if (!acctCore.validToken(get()?.credentials?.claudeAiOauth, now()) && get()?.credentials?.claudeAiOauth?.refreshToken) await mintPinned(t.label).catch(() => {});
      const o = get()?.credentials?.claudeAiOauth, full = acctCore.validToken(o, now());
      if (full) return { label: t.label, token: full, expiresAt: o.expiresAt };
      const a = get()?.agentToken, long = acctCore.validToken(a, now());
      if (long) return { label: t.label, token: long, expiresAt: a.expiresAt || null };
      throw new ApiError(409, `${t.label} needs a new sign-in in Overlord's account menu`);
    },
    accountSwitch: async (label) => { if (!findAccount(loadAccounts(), label)) throw new ApiError(404, `no saved login ${label}`); await switchAccount(label); return { main: loadAccounts().activeLabel }; },
    prWatch: () => { const c = settings.prSettings || {}; return { enabled: !!c.enabled, repos: [...(c.repos || [])], locked: releases.releaseRepos() }; },
    setPrWatch: ({ enabled, repos }) => savePrSettings({ ...(settings.prSettings || {}), enabled, repos }),
    chatList: () => {
      const c = chats();
      return { peersEnabled: !!settings.peersEnabled, me: myPeerName(), online: connectedPeerNames(), conversations: [
        ...Object.entries(c.peers).map(([peer, m]) => ({ peer, count: m.length, last: m[m.length - 1] || null })),
        ...Object.values(c.groups).map(g => ({ group: g.id, name: g.name, members: g.members, count: (g.msgs || []).length, last: (g.msgs || []).slice(-1)[0] || null })),
      ] };
    },
    chatRead: (to) => (to.peer ? chats().peers[String(to.peer).toLowerCase()] : chats().groups[to.group]?.msgs) || null,
    chatSend: (to, text) => (to.group && !chats().groups[to.group] ? { error: 'no such group' } : chatSendText(to, text)),
    loadWebhooks: () => settings.apiWebhooks || [],
    saveWebhooks: (list) => { settings.apiWebhooks = list; saveState(); },
    fetch: (url, opts) => fetch(url, opts),
    log: flog,
  };
}
async function startLocalApi() {
  if (localApiServer) return;
  if (!settings.apiToken) { settings.apiToken = newToken(); saveState(); }
  const api = createApi(apiHost());
  const srv = createApiServer({ api, getToken: () => settings.apiToken, log: flog });
  localApiServer = srv;
  try {
    const port = await srv.start(+settings.apiPort || API_DEFAULT_PORT);
    if (localApiServer !== srv) { srv.stop(); return; } // switched off while it was starting
    apiError = '';
    localApi = api;
    const base = `http://127.0.0.1:${port}`;
    // The token file lives in the user's profile folder: other Windows users can't read it.
    fs.writeFileSync(API_FILE, JSON.stringify({ apiVersion: require('./api-core').API_VERSION, pid: process.pid, port, baseUrl: base + '/v1', mcpUrl: base + '/mcp', eventsUrl: base + '/v1/events', token: settings.apiToken }, null, 2), { mode: 0o600 });
    flog(`local API on ${base} (token in ${API_FILE})`);
  } catch (e) {
    if (localApiServer === srv) localApiServer = null;
    flog(`local API failed to start: ${e.message}`);
    apiError = e.code === 'EADDRINUSE' ? 'Port in use' : e.message; // Settings shows it with Retry and Log
    send({ type: 'toast', text: `✕ Local API failed to start: ${apiError}` });
  }
  sendApiState();
}
function stopLocalApi() {
  const srv = localApiServer;
  localApiServer = null; localApi = null;
  try { fs.rmSync(API_FILE, { force: true }); } catch {}
  if (srv) srv.stop().catch(() => {});
}
// tokenTail: the last 4 characters, so Settings can show which token is live; the token itself stays in main
// (as publicSettings), and apiCopy puts it on the clipboard. rotated: this state answers New token.
let apiRotated = false, apiError = '';
function sendApiState() {
  send({ type: 'apiState', enabled: !!settings.apiEnabled, running: !!localApi, port: localApi && localApiServer ? localApiServer.port() : 0, file: API_FILE, tokenTail: (settings.apiToken || '').slice(-4), rotated: apiRotated, error: settings.apiEnabled && !localApi ? apiError : '' });
  apiRotated = false;
}

// ── LAN peer server (/peer) ──────────────
let remoteServer = null;

function startRemoteServer() {
  // Pairing code gates /peer, the link to other Overlords. Generated once and
  // persisted. This runs after restoreAgents, so saveState() here writes the full
  // agent list, not an empty one.
  if (!settings.peerCode) { settings.peerCode = pc.generatePairingCode(); saveState(); }
  const server = http.createServer((req, res) => { res.writeHead(404); res.end('Not found'); });

  server.on('upgrade', (req, socket) => {
    let u;
    try { u = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
    if (u.pathname === '/peer') { handlePeerUpgrade(req, socket, u); return; }
    socket.destroy();
  });

  const tryListen = (port) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && port < REMOTE_PORT + 10) {
        console.log(`[Overlord] Port ${port} in use, trying ${port + 1}`);
        tryListen(port + 1);
      } else {
        console.log(`[Overlord] Remote server failed: ${err.message}`);
      }
    });
    server.listen(port, '0.0.0.0', () => {
      remotePort = port;
      remoteServer = server;
      console.log(`[Overlord] Peer server: http://${getLanIp()}:${port}`);
      startPeerClients();
      sendPeersState();
    });
  };
  tryListen(REMOTE_PORT);
}

// ── LAN peers: Overlord ↔ Overlord messaging ──────────
// Transport reuses the remote server (path /peer, same pairing code). Outbound
// dials are hand-rolled HTTP upgrades (stdlib only, like everything else here);
// client→server frames are masked per RFC 6455 (peer-core.js), server→client
// frames reuse the unmasked wsEncodeFrame above. Incoming messages are pasted
// into the target agent's input line WITHOUT submitting — a human presses
// Enter, so two agents can never ping-pong unattended.
let remotePort = REMOTE_PORT;
const peerConns = new Set(); // { ws, isClient, cfg, name, agents, helloDone, lastRecv, pingTimer }
const peerDialers = new Map(); // 'host:port' -> { timer, backoffMs }
const pendingPeerMsgs = new Map(); // agentId -> [envelope] queued while the agent works
const pendingPeerAcks = new Map(); // envelope id -> { peerName, toAgent, timer }
const seenPeerMsgIds = new Set(); // dedupe: both sides may hold a link each
const seenPeerMsgOrder = [];
const PEER_BACKOFF_MIN = 5000, PEER_BACKOFF_MAX = 60000;
const PEER_PING_MS = 25000, PEER_IDLE_MS = 90000, PEER_ACK_TIMEOUT_MS = 10000;

function checkEnvelope(env) { return pc.validateEnvelope(env, { chainLimit: settings.agentChainLimit !== false }); }
function myPeerName() {return pc.sanitizePeerName(settings.peerName) || pc.sanitizePeerName(os.hostname()) || 'overlord'; }
function connectedPeerNames() { const out = []; for (const c of peerConns) if (c.helloDone && c.name) out.push(c.name); return out; }
// Valid @Agent@<target> names: connected peers, plus 'me' / own peer name for
// delivering to another LOCAL agent. A real connected peer always wins the
// name; the local aliases only apply when no such peer exists. The whole
// messaging system is gated on the Peers toggle — disabled means no names
// match, so mention lines are just ordinary prompts.
function mentionTargetNames() { return settings.peersEnabled ? [...connectedPeerNames(), 'me', myPeerName()] : []; }
function isLocalMentionTarget(name) {
  if (findPeerConn(name)) return false;
  const n = String(name).toLowerCase();
  return n === 'me' || n === myPeerName().toLowerCase();
}
function findLocalAgentByName(name) {
  for (const [aid, ag] of agents) if (ag.agentName && !ag.archived && ag.agentName.toLowerCase() === String(name).toLowerCase()) return aid;
  return null;
}
function findPeerConn(name) { const n = String(name || '').toLowerCase(); for (const c of peerConns) if (c.helloDone && c.name && c.name.toLowerCase() === n) return c; return null; }
function wsSendPeer(conn, obj) { if (!conn || !conn.ws || conn.ws.destroyed) return; const s = JSON.stringify(obj); try { conn.ws.write(conn.isClient ? pc.wsEncodeFrameMasked(s) : wsEncodeFrame(s)); } catch {} }

function peerRoster() {
  const out = [];
  for (const [, a] of agents) { if (a.agentName && !a.archived) out.push({ agentName: a.agentName, title: a.title || '', status: a.isWaiting ? 'idle' : 'active' }); }
  return out;
}

function sanitizePeerNameList(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 64).map(n => pc.sanitizePeerName(n)).filter(Boolean);
}

function sanitizeRoster(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const a of list.slice(0, 100)) {
    if (!a || typeof a.agentName !== 'string' || !a.agentName) continue;
    out.push({ agentName: a.agentName.slice(0, 64), title: String(a.title || '').slice(0, 120), status: a.status === 'idle' ? 'idle' : 'active' });
  }
  return out;
}

function sendPeersState() {
  const cfgPeers = Array.isArray(settings.peers) ? settings.peers : [];
  const rows = cfgPeers.map(p => {
    const conn = [...peerConns].find(c => c.helloDone && c.cfg && c.cfg.host === p.host && c.cfg.port === p.port) || (p.name ? findPeerConn(p.name) : null);
    return { host: p.host, port: p.port, name: (conn && conn.name) || p.name || `${p.host}:${p.port}`, connected: !!conn, agents: conn ? conn.agents : [], knows: conn ? (conn.peerNames || []) : [] };
  });
  for (const c of peerConns) { // inbound-only peers (they added us, we never added them)
    if (!c.helloDone || c.cfg) continue;
    if (rows.some(r => r.name.toLowerCase() === (c.name || '').toLowerCase())) continue;
    rows.push({ host: '', port: 0, name: c.name, connected: true, inbound: true, agents: c.agents, knows: c.peerNames || [] });
  }
  send({ type: 'peersState', enabled: !!settings.peersEnabled, name: myPeerName(), code: settings.peerCode || '', lanIp: getLanIp(), port: remotePort, peers: rows });
}

// Roster push: poll-and-diff instead of hooking every agent mutation site.
let _lastRosterJson = '';
setInterval(() => {
  if (peerConns.size === 0) { _lastRosterJson = ''; return; }
  const json = JSON.stringify({ a: peerRoster(), p: connectedPeerNames() });
  if (json === _lastRosterJson) return;
  _lastRosterJson = json;
  const parsed = JSON.parse(json);
  for (const c of peerConns) if (c.helloDone) wsSendPeer(c, { type: 'peerAgents', agents: parsed.a, peers: parsed.p });
}, 5000);

function closePeerConn(conn) {
  if (!peerConns.has(conn)) return; // 'close' event after an explicit close
  peerConns.delete(conn);
  if (conn.pingTimer) clearInterval(conn.pingTimer);
  try { conn.ws.destroy(); } catch {}
  if (conn.helloDone) flog(`peer disconnected: ${conn.name}`);
  sendPeersState();
  if (conn.isClient && conn.cfg) schedulePeerRedial(conn.cfg);
}

function attachPeerSocket(ws, { isClient, cfg }) {
  const conn = { ws, isClient, cfg: cfg || null, name: null, agents: [], helloDone: false, lastRecv: Date.now(), pingTimer: null };
  peerConns.add(conn);
  let buf = Buffer.alloc(0);
  ws.on('data', (chunk) => {
    conn.lastRecv = Date.now();
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const frame = wsDecodeFrame(buf);
      if (!frame) break;
      buf = buf.slice(frame.totalLen);
      if (frame.opcode === 0x8) { closePeerConn(conn); return; }
      if (frame.opcode === 0x9) { // ping → pong (masked when we're the client side)
        try { ws.write(isClient ? pc.wsEncodeFrameMasked('', 0xA) : Buffer.from([0x8a, 0])); } catch {}
        continue;
      }
      if (frame.opcode === 0xA) continue; // pong — lastRecv already updated
      if (frame.opcode === 0x1) {
        try { handlePeerMsg(conn, JSON.parse(frame.data)); }
        catch (e) { flog('bad peer message:', e.message); }
      }
    }
  });
  ws.on('close', () => closePeerConn(conn));
  ws.on('error', () => closePeerConn(conn));
  conn.pingTimer = setInterval(() => {
    if (ws.destroyed || Date.now() - conn.lastRecv > PEER_IDLE_MS) { closePeerConn(conn); return; }
    if (isClient) { try { ws.write(pc.wsEncodePingMasked()); } catch {} }
  }, PEER_PING_MS);
  return conn;
}

function handlePeerUpgrade(req, socket, u) {
  if (!settings.peersEnabled) { socket.destroy(); return; }
  if (!pc.checkCode(settings.peerCode, u.searchParams.get('code'))) { socket.destroy(); return; }
  const ws = wsHandshake(req, socket);
  if (!ws) return;
  attachPeerSocket(ws, { isClient: false });
}

function handlePeerMsg(conn, msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'peerHello') {
    const name = pc.sanitizePeerName(msg.name);
    if (!name || name.toLowerCase() === myPeerName().toLowerCase()) { closePeerConn(conn); return; }
    // a same-direction duplicate for this name replaces the old link
    for (const c of [...peerConns]) { if (c !== conn && c.name && c.name.toLowerCase() === name.toLowerCase() && c.isClient === conn.isClient) closePeerConn(c); }
    conn.name = name;
    conn.agents = sanitizeRoster(msg.agents);
    conn.peerNames = sanitizePeerNameList(msg.peers);
    conn.helloDone = true;
    if (!conn.isClient) wsSendPeer(conn, { type: 'peerHello', name: myPeerName(), version: app.getVersion(), agents: peerRoster(), peers: connectedPeerNames() });
    flog(`peer connected: ${name}${conn.isClient ? ' (outbound)' : ' (inbound)'}`);
    sendPeersState();
    return;
  }
  if (!conn.helloDone) { closePeerConn(conn); return; } // hello must come first
  if (handlePeerChatMsg(conn, msg)) return;
  if (msg.type === 'peerAgents') { conn.agents = sanitizeRoster(msg.agents); conn.peerNames = sanitizePeerNameList(msg.peers); sendPeersState(); return; }
  if (msg.type === 'peerMessage') {
    const v = checkEnvelope(msg);
    if (!v.ok) { wsSendPeer(conn, { type: 'peerAck', id: (msg && typeof msg.id === 'string') ? msg.id.slice(0, 64) : '', status: 'rejected', error: v.error }); return; }
    if (seenPeerMsgIds.has(msg.id)) return; // duplicate over a second link
    seenPeerMsgIds.add(msg.id); seenPeerMsgOrder.push(msg.id);
    if (seenPeerMsgOrder.length > 1000) seenPeerMsgIds.delete(seenPeerMsgOrder.shift());
    msg.fromPeer = conn.name; // identity comes from the authenticated link, never the payload
    let target = null;
    for (const [id, a] of agents) { if (a.agentName && !a.archived && a.agentName.toLowerCase() === msg.toAgent.toLowerCase()) { target = id; break; } }
    if (target === null) { wsSendPeer(conn, { type: 'peerAck', id: msg.id, status: 'no-such-agent' }); return; }
    wsSendPeer(conn, { type: 'peerAck', id: msg.id, status: deliverPeerMessage(target, msg) });
    return;
  }
  if (msg.type === 'peerAck') {
    // approved/dismissed arrive later than the initial ack, after the human on
    // the other side decided — the pendingPeerAcks entry is already resolved.
    if (msg.status === 'approved' || msg.status === 'dismissed') {
      const who = `@${msg.toAgent || '?'} on ${conn.name}`;
      send({ type: 'toast', text: msg.status === 'approved' ? `✓ ${who} approved your message — delivered to their agent` : `✕ ${who} dismissed your message` });
      return;
    }
    const p = pendingPeerAcks.get(msg.id);
    if (!p) return;
    clearTimeout(p.timer); pendingPeerAcks.delete(msg.id);
    const who = `@${p.toAgent} on ${p.peerName}`;
    if (msg.status === 'pending') send({ type: 'toast', text: `✉ Sent to ${who} — awaiting their approval` });
    else if (msg.status === 'delivered') send({ type: 'toast', text: `✉ Delivered to ${who}` }); // older peer versions
    else if (msg.status === 'queued') send({ type: 'toast', text: `✉ Queued for ${who} — delivers when their agent is ready` }); // older peer versions
    else if (msg.status === 'no-such-agent') send({ type: 'toast', text: `✕ No agent named ${who}` });
    else send({ type: 'toast', text: `✕ ${who}: ${msg.error || msg.status || 'rejected'}` });
  }
}

// Incoming messages wait for HUMAN APPROVAL on the receiving side: they land
// in an approval queue, the recipient gets a notification + a review card on
// the agent, and only an explicit approve injects the message into the agent.
const peerApprovalQueue = new Map(); // agentId -> [envelope] awaiting approval

function deliverPeerMessage(agentId, env) {
  const a = agents.get(agentId);
  if (!a) return 'no-such-agent';
  const q = peerApprovalQueue.get(agentId) || [];
  q.push(env); if (q.length > 50) q.shift();
  peerApprovalQueue.set(agentId, q);
  notifyPeerMessage(agentId, env);
  send({ type: 'peerMsgPending', id: agentId, msgId: env.id, fromPeer: env.fromPeer, fromAgent: env.fromAgent, fromUser: env.fromUser, text: env.text });
  return 'pending';
}

function resolvePeerMsg(agentId, msgId, approve) {
  const q = peerApprovalQueue.get(agentId) || [];
  const i = q.findIndex(e => e.id === msgId);
  if (i === -1) return;
  const [env] = q.splice(i, 1);
  if (q.length === 0) peerApprovalQueue.delete(agentId);
  if (approve) queuePeerInjection(agentId, env);
  send({ type: 'peerMsgResolved', id: agentId, msgId: env.id });
  const conn = findPeerConn(env.fromPeer);
  if (conn) wsSendPeer(conn, { type: 'peerAck', id: env.id, status: approve ? 'approved' : 'dismissed', toAgent: env.toAgent });
  flog(`peer message ${env.id} ${approve ? 'approved' : 'dismissed'} for agent ${agentId}`);
}

// Approved messages inject only into a pty where Claude's prompt has been seen
// (claudeReady) — never into a booting or crashed shell, where auto-submitted
// text could hit cmd/powershell instead of Claude. Otherwise they queue and
// flush on the ready signal / turn-end hooks, with a force-flush fallback in
// case the prompt marker is never recognized.
function queuePeerInjection(agentId, env) {
  const a = agents.get(agentId);
  if (!a) return;
  if (!terminals.has(agentId) || !a.claudeReady || a.crashed) {
    wakeAgent(agentId); // asleep (CPU saving): resume it so the message lands
    const q = pendingPeerMsgs.get(agentId) || [];
    q.push(env); if (q.length > 50) q.shift();
    pendingPeerMsgs.set(agentId, q);
    setTimeout(() => {
      const a2 = agents.get(agentId);
      if (a2 && !a2.claudeReady && terminals.has(agentId) && !a2.crashed) { a2.claudeReady = true; flushPeerMsgs(agentId); }
    }, 15000);
    return;
  }
  injectPeerMessage(agentId, env);
}

// Bracketed paste (keeps embedded newlines from submitting early) followed by
// Enter — the message goes straight to the receiving Claude agent as a prompt.
// Loop-safe: an agent's OUTPUT can never trigger a peer send (only terminal
// input scanned by handleTermInput can), so two agents cannot ping-pong.
function injectPeerMessage(agentId, env) {
  flog(`peer message ${env.id} from ${env.fromPeer} injected into agent ${agentId}`);
  const a = agents.get(agentId);
  const t = terminals.get(agentId);
  if (!t) return;
  if (a) {
    // Chain budget: anything this agent sends after receiving a peer message
    // (PEER-REPLY or PEER-SEND) inherits hop+1, so automated back-and-forth is
    // bounded. A human-submitted prompt resets it to 0.
    a.peerHopBase = (Number(env.hop) || 0) + 1;
    // Return address so a PEER-REPLY line can route back; consumed by one reply.
    if (env.fromAgent) a.peerReplyTo = { peer: env.fromPeer, agent: env.fromAgent, hop: a.peerHopBase, local: !!env.local };
  }
  // Write straight to the pty, NOT through handleTermInput: injected content
  // must never enter the input scanner, or a message whose text contains an
  // @mention would bounce a duplicate send on the injected Enter. Always paste
  // the actual text (no temp-file spillover — that mechanism is for human
  // pastes); the TUI collapses a long paste visually but submits it in full.
  const text = env.header || pc.buildPeerHeader(env);
  const paste = '\x1b[200~' + text + '\x1b[201~';
  writePtyChunked(t, paste);
  const settleMs = Math.ceil(paste.length / 1024) * 8 + 80; // after the last chunk lands
  setTimeout(() => { try { t.write('\r'); } catch {} }, settleMs);
  // Delivery is VERIFIED, not assumed: the transcript is ground truth. If the
  // injected message doesn't appear there as a user prompt within a few
  // seconds, re-inject once; if that also fails, say so instead of losing it.
  if (a) {
    if (a._injectVerify) clearTimeout(a._injectVerify.timer);
    const attempt = Number(env._attempt) || 0;
    a._injectVerify = {
      envId: env.id,
      timer: setTimeout(() => {
        a._injectVerify = null;
        if (!agents.has(agentId) || !terminals.has(agentId)) return;
        if (attempt === 0) {
          flog(`peer message ${env.id} not confirmed in transcript after 12s — re-injecting`);
          env._attempt = 1;
          injectPeerMessage(agentId, env);
        } else {
          flog(`peer message ${env.id} delivery FAILED after retry`);
          send({ type: 'toast', text: `✕ Delivery to @${a.agentName || 'agent ' + agentId} could not be confirmed — check its terminal` });
        }
      }, 12000),
    };
  }
}

// Transcript confirmed the injected message arrived as a real prompt.
function confirmPeerInjection(a, txt) {
  if (a && a._injectVerify && typeof txt === 'string' && (txt.startsWith('[Peer message from') || txt.startsWith(wc.HEADER))) {
    clearTimeout(a._injectVerify.timer);
    a._injectVerify = null;
  }
}

// Scan an assistant text block for the PEER-REPLY marker and route it back to
// the last peer sender. Loop-safe twice over: each reply consumes peerReplyTo
// (one reply per incoming message), lands in the remote HUMAN's approval
// queue, and the hop counter hard-stops the chain at MAX_HOP.
function scanPeerReply(id, a, text) {
  if (!a.peerReplyTo) return;
  if (!settings.peersEnabled && !a.peerReplyTo.local) return; // agent_message (same Overlord) works with peers off
  const m = text.match(/^\s*PEER-REPLY:\s*(.+)$/m);
  if (!m || !m[1].trim()) return;
  const replyTo = a.peerReplyTo;
  a.peerReplyTo = null;
  let user = ''; try { user = os.userInfo().username; } catch {}
  const env = pc.buildEnvelope({ toAgent: replyTo.agent, fromAgent: a.agentName || '', fromPeer: myPeerName(), fromUser: user, text: m[1].trim(), hop: replyTo.hop });
  const v = checkEnvelope(env);
  if (!v.ok) {
    flog(`agent peer-reply blocked (${v.error})`);
    send({ type: 'toast', text: v.error === 'hop limit reached' ? '✕ Reply chain hit its limit — a human has to continue it' : `✕ Agent reply blocked: ${v.error}` });
    return;
  }
  // Local loopback: the message came from another agent on THIS machine —
  // same approval queue as everything else; hop counter still bounds the chain.
  if (replyTo.peer.toLowerCase() === myPeerName().toLowerCase() && !findPeerConn(replyTo.peer)) {
    const target = findLocalAgentByName(replyTo.agent);
    if (target === null || target === id) { send({ type: 'toast', text: `✕ Agent reply not delivered — no local agent named @${replyTo.agent}` }); return; }
    if (replyTo.local) { env.local = true; queuePeerInjection(target, env); send({ type: 'toast', text: `✉ ${a.agentName || 'Agent'} replied to @${replyTo.agent}` }); return; } // agent_message: no approval, as asked
    deliverPeerMessage(target, env);
    send({ type: 'toast', text: `✉ ${a.agentName || 'Agent'} replied to @${replyTo.agent} — awaiting your approval` });
    return;
  }
  const conn = findPeerConn(replyTo.peer);
  if (!conn) { send({ type: 'toast', text: `✕ Agent reply not sent — ${replyTo.peer} is offline` }); return; }
  sendPeerEnvelope(conn, env, conn.name);
  send({ type: 'toast', text: `✉ ${a.agentName || 'Agent'} replied to @${replyTo.agent} on ${replyTo.peer}` });
}

// Agent-initiated send: a PEER-SEND marker in an assistant text block. Taught
// via the spawn system prompt, so "send our findings to Zephyr" in plain
// English becomes a routed message. Remote targets still pass through the
// recipient's approval queue; local targets inject directly (same gate);
// hop inheritance + a per-turn cap keep agent↔agent chains bounded.
function scanPeerSend(id, a, text) {
  if (!settings.peersEnabled) return;
  const p = pc.parsePeerSendMarker(text);
  if (!p) return;
  a.peerAutoSends = (a.peerAutoSends || 0) + 1;
  if (a.peerAutoSends > 3) { flog(`agent ${id} PEER-SEND rate-capped this turn`); return; }
  let user = ''; try { user = os.userInfo().username; } catch {}
  const env = pc.buildEnvelope({ toAgent: p.agentName, fromAgent: a.agentName || '', fromPeer: myPeerName(), fromUser: user, text: p.text, hop: a.peerHopBase || 0 });
  const v = checkEnvelope(env);
  if (!v.ok) {
    send({ type: 'toast', text: v.error === 'hop limit reached' ? '✕ Agent message chain hit its limit — a human has to continue it' : `✕ Agent message blocked: ${v.error}` });
    return;
  }
  if (isLocalMentionTarget(p.target)) {
    const target = findLocalAgentByName(p.agentName);
    flog(`agent ${id} PEER-SEND → @${p.agentName} (local ${target === null ? 'NOT FOUND' : 'agent ' + target})`);
    if (target === null || target === id) { send({ type: 'toast', text: `✕ ${a.agentName || 'Agent'} tried to message @${p.agentName} (local) — no such agent` }); return; }
    deliverPeerMessage(target, env);
    send({ type: 'toast', text: `✉ ${a.agentName || 'Agent'} sent a message to @${p.agentName} — awaiting your approval` });
    return;
  }
  const conn = findPeerConn(p.target);
  flog(`agent ${id} PEER-SEND → @${p.agentName}@${p.target} (${conn ? 'sending' : 'NOT CONNECTED'})`);
  if (!conn) { send({ type: 'toast', text: `✕ ${a.agentName || 'Agent'} tried to message ${p.target} — not connected` }); return; }
  sendPeerEnvelope(conn, env, conn.name);
  send({ type: 'toast', text: `✉ ${a.agentName || 'Agent'} sent a message to @${p.agentName} on ${conn.name}` });
}

// WHEN-DONE watches: one-shot, in memory (lost on Overlord restart).
// ponytail: no persistence/UI; add when watches need to survive restarts or be cancelled.
let watches = []; // { watcherId, targetId, task }

function scanWhenDone(id, a, text) {
  const p = wc.parseWhenDone(text);
  if (!p) return;
  const targetId = findLocalAgentByName(p.agentName);
  if (targetId === null || targetId === id) { send({ type: 'toast', text: `✕ ${a.agentName || 'Agent'} can't watch @${p.agentName} — ${targetId === null ? 'no such agent' : 'that is itself'}` }); return; }
  const t = agents.get(targetId);
  flog(`agent ${id} WHEN-DONE → @${p.agentName} (agent ${targetId})`);
  if (t.isWaiting && wc.turnIsDone(t.fullText)) { injectWatch(id, t, p.task, true); return; }
  watches.push({ watcherId: id, targetId, task: p.task });
  send({ type: 'toast', text: `👁 ${a.agentName || 'Agent'} is waiting for @${p.agentName} to finish` });
}

function fireWatches(targetId, t) {
  if (!wc.turnIsDone(t.fullText)) return;
  const due = watches.filter(w => w.targetId === targetId);
  if (!due.length) return;
  watches = watches.filter(w => w.targetId !== targetId);
  for (const w of due) if (agents.has(w.watcherId)) injectWatch(w.watcherId, t, w.task, false);
}

function injectWatch(watcherId, t, task, alreadyIdle) {
  const name = t.agentName || 'agent';
  queuePeerInjection(watcherId, { id: 'watch-' + Date.now(), hop: 0, header: wc.buildWatchMessage(name, task, t.fullText, alreadyIdle) });
  send({ type: 'toast', text: `👁 @${name} is done — handed off to ${(agents.get(watcherId) || {}).agentName || 'its watcher'}` });
}

function flushPeerMsgs(id) {
  const q = pendingPeerMsgs.get(id);
  if (!q || q.length === 0) return;
  const a = agents.get(id);
  if (!a || !terminals.has(id) || !a.claudeReady || a.crashed) return; // not safe yet — a later ready/turn-end signal retries
  pendingPeerMsgs.delete(id);
  for (const env of q) injectPeerMessage(id, env);
}

function notifyPeerMessage(id, env) {
  if (!settings.notifications) return;
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) mainWindow.flashFrame(true);
  if (!Notification.isSupported()) return;
  const a = agents.get(id);
  const from = (env.fromAgent ? '@' + env.fromAgent + ' ' : '') + 'on ' + env.fromPeer;
  const n = new Notification({ title: `✉ Message from ${from} — click to review`, body: `For ${(a && (a.agentName || a.title)) || 'Agent ' + id}: ${env.text.slice(0, 120)}`, silent: !settings.notificationSound });
  n.on('click', () => { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); send({ type: 'focusFromNotification', id }); } });
  n.show();
}

function sendRemoteMentionMessages(id, text, remote) {
  const a = agents.get(id);
  let user = ''; try { user = os.userInfo().username; } catch {}
  // Strip the @Agent@peer tokens from the message body — on the receiving side
  // Claude Code's teams mode would intercept them as teammate DMs and swallow
  // the whole submission.
  const body = pc.stripRemoteMentions(text, mentionTargetNames()).trim() || text;
  for (const r of remote) {
    // @Agent@me (or own peer name): deliver to another LOCAL agent through the
    // same approval queue as remote messages — nothing runs until it is
    // approved on the target agent's ✉ badge.
    if (isLocalMentionTarget(r.peerName)) {
      const env = pc.buildEnvelope({ toAgent: r.agentName, fromAgent: (a && a.agentName) || '', fromPeer: myPeerName(), fromUser: user, text: body, hop: 0 });
      const target = findLocalAgentByName(r.agentName);
      flog(`peer mention: agent ${id} → @${r.agentName} (local ${target === null ? 'NOT FOUND' : 'agent ' + target})`);
      if (target === null) { send({ type: 'toast', text: `✕ No local agent named @${r.agentName}` }); continue; }
      if (target === id) { send({ type: 'toast', text: `✕ @${r.agentName} is this agent — not sent to itself` }); continue; }
      deliverPeerMessage(target, env);
      send({ type: 'toast', text: `✉ Sent to @${r.agentName} — approve it on their ✉ badge` });
      continue;
    }
    const conn = findPeerConn(r.peerName);
    flog(`peer mention: agent ${id} → @${r.agentName}@${r.peerName} (${conn ? 'sending' : 'NOT CONNECTED'})`);
    if (!conn) { send({ type: 'toast', text: `✕ Not connected to ${r.peerName}` }); continue; }
    const env = pc.buildEnvelope({ toAgent: r.agentName, fromAgent: (a && a.agentName) || '', fromPeer: myPeerName(), fromUser: user, text: body, hop: 0 });
    sendPeerEnvelope(conn, env, r.peerName);
  }
}

function sendPeerEnvelope(conn, env, peerName) {
  wsSendPeer(conn, env);
  const timer = setTimeout(() => {
    pendingPeerAcks.delete(env.id);
    send({ type: 'toast', text: `✕ No response from ${peerName} — message may not have arrived` });
  }, PEER_ACK_TIMEOUT_MS);
  pendingPeerAcks.set(env.id, { peerName, toAgent: env.toAgent, timer });
}

function peerKey(cfg) { return cfg.host + ':' + cfg.port; }

function schedulePeerRedial(cfg) {
  if (!settings.peersEnabled) return;
  if (!(settings.peers || []).some(p => p.host === cfg.host && p.port === cfg.port)) return; // peer was removed
  const key = peerKey(cfg);
  let d = peerDialers.get(key);
  if (!d) { d = { timer: null, backoffMs: PEER_BACKOFF_MIN }; peerDialers.set(key, d); }
  if (d.timer) return;
  d.timer = setTimeout(() => { d.timer = null; dialPeer(cfg); }, d.backoffMs);
  d.backoffMs = Math.min(PEER_BACKOFF_MAX, d.backoffMs * 2);
}

function dialPeer(cfg) {
  if (!settings.peersEnabled) return;
  const key = peerKey(cfg);
  for (const c of peerConns) if (c.isClient && c.cfg && peerKey(c.cfg) === key) return; // already connected outbound
  let d = peerDialers.get(key);
  if (!d) { d = { timer: null, backoffMs: PEER_BACKOFF_MIN }; peerDialers.set(key, d); }
  const wsKey = pc.makeWsKey();
  const req = http.request({
    host: cfg.host, port: cfg.port,
    path: '/peer?code=' + encodeURIComponent(cfg.code),
    headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': wsKey, 'Sec-WebSocket-Version': '13' },
    timeout: 8000,
  });
  req.on('upgrade', (res, socket) => {
    if (!pc.checkWsAccept(wsKey, res.headers['sec-websocket-accept'])) { socket.destroy(); schedulePeerRedial(cfg); return; }
    d.backoffMs = PEER_BACKOFF_MIN;
    const conn = attachPeerSocket(socket, { isClient: true, cfg });
    wsSendPeer(conn, { type: 'peerHello', name: myPeerName(), version: app.getVersion(), agents: peerRoster(), peers: connectedPeerNames() });
  });
  req.on('response', (res) => { flog(`peer dial ${key}: HTTP ${res.statusCode} instead of upgrade (wrong code, peers disabled, or old Overlord on the other side)`); req.destroy(); schedulePeerRedial(cfg); });
  req.on('timeout', () => req.destroy(new Error('peer dial timeout')));
  req.on('error', () => schedulePeerRedial(cfg));
  req.end();
}

function startPeerClients() {
  if (!settings.peersEnabled) return;
  for (const p of (settings.peers || [])) dialPeer(p);
}

function stopAllPeers() {
  for (const [, d] of peerDialers) clearTimeout(d.timer);
  peerDialers.clear();
  for (const c of [...peerConns]) {
    peerConns.delete(c); // delete first so closePeerConn's redial path never runs
    if (c.pingTimer) clearInterval(c.pingTimer);
    try { c.ws.destroy(); } catch {}
  }
  sendPeersState();
}

// ── Peer chat: human ↔ human, no agent involved ───────
// History persists in settings.chats (capped per conversation). DMs are keyed
// by lowercased peer name, groups by group id. Groups are fan-out only — the
// sender delivers to each member directly, so members only see each other's
// messages when they are mutually paired (the UI warns about missing pairs).
const chatFileRx = new Map(); // fileId -> { meta, from, chunks, bytes, timer }
const CHAT_DL_DIR = path.join(os.homedir(), 'Downloads', 'Overlord');
let _chatSaveTimer = null;

function chats() {
  if (!settings.chats || typeof settings.chats !== 'object') settings.chats = {};
  if (!settings.chats.peers) settings.chats.peers = {};
  if (!settings.chats.groups) settings.chats.groups = {};
  return settings.chats;
}
function chatSaveSoon() { clearTimeout(_chatSaveTimer); _chatSaveTimer = setTimeout(saveState, 1500); }
function chatStore(convo, m) {
  convo.push(m);
  if (convo.length > pc.CHAT_HISTORY_MAX) convo.splice(0, convo.length - pc.CHAT_HISTORY_MAX);
  chatSaveSoon();
}
function dmHistory(peerName) {
  const k = String(peerName).toLowerCase();
  if (!chats().peers[k]) chats().peers[k] = [];
  return chats().peers[k];
}
function groupEntry(gref) {
  const g = chats().groups;
  if (!g[gref.id]) g[gref.id] = { id: gref.id, name: gref.name, members: gref.members, msgs: [] };
  else { if (gref.name) g[gref.id].name = gref.name; if (gref.members && gref.members.length) g[gref.id].members = gref.members; }
  return g[gref.id];
}
function findOwnChatMsg(id) {
  for (const arr of Object.values(chats().peers)) { const m = arr.find(x => x.id === id && x.from === 'me'); if (m) return m; }
  for (const g of Object.values(chats().groups)) { const m = (g.msgs || []).find(x => x.id === id && x.from === 'me'); if (m) return m; }
  return null;
}
function markChatDelivered(id, byName) {
  const m = findOwnChatMsg(id); if (!m) return;
  m.deliveredBy = m.deliveredBy || [];
  if (!m.deliveredBy.includes(byName)) m.deliveredBy.push(byName);
  chatSaveSoon();
  send({ type: 'chatMsgStatus', id, deliveredBy: m.deliveredBy, readBy: m.readBy || [] });
}
function markChatRead(ids, byName) {
  for (const id of (Array.isArray(ids) ? ids : []).slice(0, 500)) {
    const m = findOwnChatMsg(id); if (!m) continue;
    m.readBy = m.readBy || [];
    if (!m.readBy.includes(byName)) m.readBy.push(byName);
    send({ type: 'chatMsgStatus', id, deliveredBy: m.deliveredBy || [], readBy: m.readBy });
  }
  chatSaveSoon();
}
function chatDedupe(id) {
  if (seenPeerMsgIds.has(id)) return true;
  seenPeerMsgIds.add(id); seenPeerMsgOrder.push(id);
  if (seenPeerMsgOrder.length > 1000) seenPeerMsgIds.delete(seenPeerMsgOrder.shift());
  return false;
}
function notifyChat(from, group, preview) {
  if (!settings.notifications) return;
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) mainWindow.flashFrame(true);
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: `💬 ${from}${group ? ' · ' + group.name : ''}`, body: String(preview || '').slice(0, 140), silent: !settings.notificationSound });
  n.on('click', () => { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); send({ type: 'chatOpenFromNotification', key: group ? { type: 'group', id: group.id } : { type: 'peer', id: from.toLowerCase() } }); } });
  n.show();
}

// Resolve a renderer target ({peer:name} or {group:id}) to live connections.
function chatTargets(to) {
  if (to && to.peer) { const c = findPeerConn(to.peer); return { conns: c ? [c] : [], group: null, missing: c ? [] : [String(to.peer)] }; }
  const g = to && to.group ? chats().groups[to.group] : null;
  if (!g) return { conns: [], group: null, missing: [] };
  const me = myPeerName().toLowerCase();
  const conns = [], missing = [];
  for (const mname of g.members || []) {
    if (String(mname).toLowerCase() === me) continue;
    const c = findPeerConn(mname);
    if (c) conns.push(c); else missing.push(mname);
  }
  return { conns, group: g, missing };
}

function chatSendText(to, text) {
  text = String(text || '').trim();
  if (!text) return { error: 'empty message' };
  const { conns, group, missing } = chatTargets(to);
  if (!conns.length) { const why = group ? 'No group members are online' : `${to.peer} is offline — message not sent`; send({ type: 'toast', text: '✕ ' + why }); return { error: why }; }
  const gref = group ? { id: group.id, name: group.name, members: group.members } : undefined;
  const wire = pc.buildChatMsg({ text, group: gref });
  const entry = { id: wire.id, from: 'me', text: wire.text, ts: wire.ts, deliveredBy: [], readBy: [] };
  if (group) chatStore(group.msgs, entry); else chatStore(dmHistory(conns[0].name), entry);
  for (const c of conns) wsSendPeer(c, wire);
  const key = group ? { type: 'group', id: group.id } : { type: 'peer', id: conns[0].name.toLowerCase() };
  send({ type: 'chatMsg', key, msg: entry });
  if (missing.length) send({ type: 'toast', text: `⚠ Not delivered to ${missing.join(', ')} (offline)` });
  return { conversation: key, message: entry, offline: missing };
}

async function chatSendFile(to, filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) throw new Error('not a file');
    if (st.size > pc.FILE_MAX_BYTES) { send({ type: 'toast', text: `✕ File too big (max ${Math.round(pc.FILE_MAX_BYTES / 1048576)} MB)` }); return; }
    const { conns, group, missing } = chatTargets(to);
    if (!conns.length) { send({ type: 'toast', text: '✕ Peer offline — file not sent' }); return; }
    const name = path.basename(filePath);
    const fileId = crypto.randomUUID();
    const gref = group ? { id: group.id, name: group.name, members: group.members } : undefined;
    const wire = pc.buildChatMsg({ file: { name, size: st.size, fileId }, group: gref });
    const entry = { id: wire.id, from: 'me', file: { name, size: st.size, path: filePath }, ts: wire.ts, deliveredBy: [], readBy: [] };
    if (group) chatStore(group.msgs, entry); else chatStore(dmHistory(conns[0].name), entry);
    const key = group ? { type: 'group', id: group.id } : { type: 'peer', id: conns[0].name.toLowerCase() };
    send({ type: 'chatMsg', key, msg: entry });
    const data = await fs.promises.readFile(filePath);
    for (const c of conns) {
      wsSendPeer(c, { type: 'peerFileStart', fileId, chatId: wire.id, name, size: st.size, ts: wire.ts, group: wire.group });
      for (let off = 0; off < data.length; off += pc.FILE_CHUNK_BYTES) {
        wsSendPeer(c, { type: 'peerFileChunk', fileId, seq: off / pc.FILE_CHUNK_BYTES, data: data.slice(off, off + pc.FILE_CHUNK_BYTES).toString('base64') });
        send({ type: 'chatFileProgress', id: wire.id, done: Math.min(off + pc.FILE_CHUNK_BYTES, data.length), total: data.length });
        await new Promise(r => setTimeout(r, 5)); // yield between chunks
      }
      wsSendPeer(c, { type: 'peerFileEnd', fileId });
    }
    send({ type: 'chatFileProgress', id: wire.id, done: data.length, total: data.length });
    if (missing.length) send({ type: 'toast', text: `⚠ File not delivered to ${missing.join(', ')} (offline)` });
  } catch (e) {
    flog('chatSendFile failed:', e.message);
    send({ type: 'toast', text: '✕ File send failed: ' + e.message });
  }
}

function createChatGroup(name, memberNames) {
  const members = [...new Set([myPeerName(), ...(Array.isArray(memberNames) ? memberNames.map(String) : [])])];
  const gref = { id: crypto.randomUUID().replace(/-/g, '').slice(0, 32), name: String(name || 'group').trim().slice(0, 64) || 'group', members };
  if (!pc.validateGroupRef(gref)) { send({ type: 'toast', text: '✕ A group needs a name and at least one other member' }); return; }
  groupEntry(gref);
  chatSaveSoon();
  for (const mname of members) {
    if (mname.toLowerCase() === myPeerName().toLowerCase()) continue;
    const c = findPeerConn(mname);
    if (c) wsSendPeer(c, { type: 'peerGroupInvite', group: gref });
  }
  send({ type: 'chatGroupAdded', group: gref });
}

// Incoming chat traffic — called from handlePeerMsg (conn.helloDone is guaranteed).
function handlePeerChatMsg(conn, msg) {
  if (msg.type === 'peerChat') {
    const v = pc.validateChatMsg(msg);
    if (!v.ok || msg.file) return; // file messages arrive via the transfer path only
    if (msg.group && !pc.validateGroupRef(msg.group)) return;
    if (chatDedupe(msg.id)) return;
    const entry = { id: msg.id, from: conn.name, text: msg.text, ts: Number(msg.ts) || Date.now(), readBy: [] };
    if (msg.group) chatStore(groupEntry(msg.group).msgs, entry); else chatStore(dmHistory(conn.name), entry);
    const key = msg.group ? { type: 'group', id: msg.group.id } : { type: 'peer', id: conn.name.toLowerCase() };
    send({ type: 'chatMsg', key, msg: entry, groupName: msg.group ? msg.group.name : undefined });
    notifyChat(conn.name, msg.group, msg.text);
    wsSendPeer(conn, { type: 'peerChatDelivered', id: msg.id });
    return true;
  }
  if (msg.type === 'peerChatDelivered') { markChatDelivered(String(msg.id || ''), conn.name); return true; }
  if (msg.type === 'peerChatRead') { markChatRead(msg.ids, conn.name); return true; }
  if (msg.type === 'peerTyping') {
    const key = msg.groupId ? { type: 'group', id: String(msg.groupId).slice(0, 64) } : { type: 'peer', id: conn.name.toLowerCase() };
    send({ type: 'chatTyping', key, name: conn.name });
    return true;
  }
  if (msg.type === 'peerGroupInvite') {
    if (!pc.validateGroupRef(msg.group)) return true;
    const ge = groupEntry(msg.group);
    chatSaveSoon();
    send({ type: 'chatGroupAdded', group: { id: ge.id, name: ge.name, members: ge.members } });
    send({ type: 'toast', text: `💬 ${conn.name} added you to group "${ge.name}"` });
    return true;
  }
  if (msg.type === 'peerFileStart') {
    const meta = { fileId: String(msg.fileId || '').slice(0, 64), chatId: String(msg.chatId || '').slice(0, 64), name: pc.sanitizeFileName(msg.name), size: Number(msg.size) || 0, ts: Number(msg.ts) || Date.now(), group: msg.group };
    if (!meta.fileId || !meta.chatId || meta.size <= 0 || meta.size > pc.FILE_MAX_BYTES) return true;
    if (meta.group && !pc.validateGroupRef(meta.group)) return true;
    if (chatFileRx.size >= 8) { flog('chat file rejected: too many concurrent transfers'); return true; }
    const rx = { meta, from: conn.name, chunks: [], bytes: 0, timer: setTimeout(() => chatFileRx.delete(meta.fileId), 5 * 60 * 1000) };
    chatFileRx.set(meta.fileId, rx);
    return true;
  }
  if (msg.type === 'peerFileChunk') {
    const rx = chatFileRx.get(msg.fileId);
    if (!rx || rx.from !== conn.name) return true;
    const buf = Buffer.from(String(msg.data || ''), 'base64');
    rx.bytes += buf.length;
    if (rx.bytes > rx.meta.size) { clearTimeout(rx.timer); chatFileRx.delete(msg.fileId); return true; }
    rx.chunks.push(buf);
    send({ type: 'chatFileProgress', id: rx.meta.chatId, done: rx.bytes, total: rx.meta.size });
    return true;
  }
  if (msg.type === 'peerFileEnd') {
    const rx = chatFileRx.get(msg.fileId);
    if (!rx || rx.from !== conn.name) return true;
    clearTimeout(rx.timer); chatFileRx.delete(msg.fileId);
    if (rx.bytes !== rx.meta.size) { flog(`chat file ${rx.meta.name}: size mismatch ${rx.bytes}/${rx.meta.size} — discarded`); return true; }
    if (chatDedupe(rx.meta.chatId)) return true;
    try {
      fs.mkdirSync(CHAT_DL_DIR, { recursive: true });
      let dest = path.join(CHAT_DL_DIR, rx.meta.name);
      const ext = path.extname(rx.meta.name), stem = path.basename(rx.meta.name, ext);
      for (let i = 1; fs.existsSync(dest); i++) dest = path.join(CHAT_DL_DIR, `${stem} (${i})${ext}`);
      fs.writeFileSync(dest, Buffer.concat(rx.chunks));
      const entry = { id: rx.meta.chatId, from: conn.name, file: { name: path.basename(dest), size: rx.meta.size, path: dest }, ts: rx.meta.ts, readBy: [] };
      if (rx.meta.group) chatStore(groupEntry(rx.meta.group).msgs, entry); else chatStore(dmHistory(conn.name), entry);
      const key = rx.meta.group ? { type: 'group', id: rx.meta.group.id } : { type: 'peer', id: conn.name.toLowerCase() };
      send({ type: 'chatMsg', key, msg: entry, groupName: rx.meta.group ? rx.meta.group.name : undefined });
      notifyChat(conn.name, rx.meta.group, `📎 ${entry.file.name}`);
      wsSendPeer(conn, { type: 'peerChatDelivered', id: rx.meta.chatId });
    } catch (e) { flog('chat file save failed:', e.message); }
    return true;
  }
  return false;
}

// ── Window ─────────────────────────────────────────────
let _boundsTimer = null;
function saveWindowBounds() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
  settings.isMaximized = mainWindow.isMaximized();
  if (!settings.isMaximized) settings.windowBounds = mainWindow.getBounds();
  clearTimeout(_boundsTimer);
  _boundsTimer = setTimeout(() => saveState(), 500);
}

// ── Keyboard to English on focus (Windows) ───────────────
// settings.englishOnFocus (default on): a focused Overlord posts WM_INPUTLANGCHANGEREQUEST
// to its own window via a helper exe compiled once from kbd-core.js's C# source
// (inbox csc.exe, ~1 s, in the background at startup). No csc → PowerShell Add-Type,
// ~1 s per focus. Nothing else touches the layout: switching back is the user's.
let _kbdExe; // undefined = not built yet, '' = csc missing (PowerShell fallback), else the exe path
let _kbdBuilding = null;
function kbdHelper(cb) {
  if (_kbdExe !== undefined) return cb(_kbdExe);
  if (_kbdBuilding) { _kbdBuilding.push(cb); return; }
  _kbdBuilding = [cb];
  const done = (exe) => { _kbdExe = exe; const l = _kbdBuilding; _kbdBuilding = null; for (const f of l) f(exe); };
  const exe = path.join(STATE_DIR, kbdExeName());
  if (fs.existsSync(exe)) return done(exe);
  const csc = cscPath(process.env.WINDIR || 'C:\\Windows', p => fs.existsSync(p));
  if (!csc) return done('');
  const cs = path.join(STATE_DIR, 'kbd-en.cs');
  try { fs.writeFileSync(cs, KBD_SRC); } catch { return done(''); }
  for (const f of fs.readdirSync(STATE_DIR)) if (/^kbd-en-[0-9a-f]{8}\.exe$/.test(f) && f !== path.basename(exe)) { try { fs.unlinkSync(path.join(STATE_DIR, f)); } catch {} } // a stale build
  execFile(csc, ['/nologo', '/optimize+', '/target:exe', '/out:' + exe, cs], { timeout: 60000, windowsHide: true }, (err, out, errOut) => {
    try { fs.unlinkSync(cs); } catch {}
    if (err || !fs.existsSync(exe)) { flog('[Overlord] keyboard helper build failed, using PowerShell:', (errOut || out || err?.message || '').toString().trim().slice(0, 300)); return done(''); }
    done(exe);
  });
}
function switchKeyboardToEnglish() {
  if (process.platform !== 'win32' || settings.englishOnFocus === false || !mainWindow || mainWindow.isDestroyed()) return;
  let hwnd; try { hwnd = hwndOf(mainWindow.getNativeWindowHandle()); } catch { return; }
  kbdHelper((exe) => {
    const onDone = (err) => { if (err) flog('[Overlord] keyboard switch failed:', err.message); };
    if (exe) execFile(exe, [hwnd], { timeout: 5000, windowsHide: true }, onDone);
    else execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', kbdPowershell(hwnd)], { timeout: 20000, windowsHide: true }, onDone);
  });
}

app.whenReady().then(() => {
  if (process.platform === 'win32' && settings.englishOnFocus !== false) setTimeout(() => kbdHelper(() => {}), 1500); // after the window is up; settings load first
  // PR heat only grows while someone's at the PC (any app): the renderer gets the system idle time.
  setInterval(() => send({ type: 'sysIdle', ms: powerMonitor.getSystemIdleTime() * 1000 }), 15e3);
  // Windows needs an explicit AppUserModelID or toast notifications silently no-op.
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
  // Load settings early (fast) so window bounds are correct, but defer heavy agent restoration
  const state = loadState();
  settings = { ...settings, ...state.settings }; settleWorldFlag();
  const bounds = settings.windowBounds || {};
  const opts = {
    width: bounds.width || 750, height: bounds.height || 800,
    minWidth: 500, minHeight: 400,
    title: 'Overlord',
    icon: APP_ICON,
    backgroundColor: themeOf(settings.theme).bg,
    // The app header is the title bar; Windows draws only its min/max/close buttons over it
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlay(settings.theme),
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  };
  if (bounds.x !== undefined && bounds.y !== undefined) { opts.x = bounds.x; opts.y = bounds.y; }
  mainWindow = new BrowserWindow(opts);
  // window.open from the renderer (e.g. an OSC 8 terminal link) → the real browser, never a bare Electron window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  // Show as soon as the page is painted — don't wait for agent restoration. Hooked
  // first, so a throw in the setup below can't leave a running app with no window,
  // and a page that never paints (GPU/driver trouble) still shows after 10s.
  mainWindow.once('ready-to-show', () => mainWindow.show());
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) { flog('ready-to-show never fired: showing window anyway'); mainWindow.show(); }
  }, 10000);
  mainWindow.webContents.on('did-fail-load', (_e, code, desc) => flog(`page failed to load: ${code} ${desc}`));
  // Windows takes the taskbar icon from the Start Menu shortcut sharing the app id (an older install's
  // icon, even when run from start.bat). Setting it on the window itself wins over that shortcut.
  if (process.platform === 'win32') mainWindow.setAppDetails({ appId: APP_ID, appIconPath: APP_ICON, appIconIndex: 0 });
  mainWindow.webContents.session.setPermissionRequestHandler((_wc, _permission, cb) => cb(true));
  require('./browser/jar-migrate').migrateJars({ session: require('electron').session, userData: app.getPath('userData'), target: 'persist:overlord-browser', log: flog }).catch(() => {});
  browserRegistry = createRegistry({
    // Sites see plain Chrome: with "Electron/…" in the user agent, a site that also ships a desktop app (Frontline) took
    // itself for that app, waited for its native login window and sat on its loader forever.
    makeView: (partition) => { const ua = (app.userAgentFallback || '').replace(/\s+(Electron|overlord)\/\S+/gi, ''); try { require('electron').session.fromPartition(partition).setUserAgent(ua); } catch {} const v = new WebContentsView({
      webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }, // the agent works the page while its pane is hidden: throttled, an app sat on its loader (rAF and timers stop for hidden views)
    }); v.webContents.setUserAgent(ua);
      // saved logins: typed once in any agent's page, filled in on that site's login page from then on (browser/logins.js)
      if (!browserLogins) browserLogins = createLogins({ file: path.join(STATE_DIR, 'browser-logins.json'), safeStorage: require('electron').safeStorage, log: flog });
      wireLogins(v.webContents, browserLogins, flog); return v; },
    attach: (view) => mainWindow.contentView.addChildView(view),
    detach: (view) => mainWindow.contentView.removeChildView(view),
    // One cookie jar for every agent, kept on disk, as in your own browser: log in to an app once and every agent,
    // now and after a restart, is logged in. (It was one jar per agent, so each new agent asked for the login again.)
    partitionFor: () => 'persist:overlord-browser',
    onErrorCount: (id, count, last) => send({ type: 'previewError', id, count, last }),
    onClosed: (id) => { const ag = agents.get(id); if (ag) ag.pageUrl = null; send({ type: 'previewClosed', id }); }, // browser_close: the pane shuts, and stays shut after a restart
    onNavigated: (id, url) => { const ag = agents.get(id); if (ag && /^https?:/.test(url || '')) ag.pageUrl = url; if (preview) preview.onAgentNavigated(id, url); }, // it sends previewLoaded
    // Screenshots of a hidden view: lent to an invisible window for the capture (see browser/capture-host.js).
    captureHost: browserCaptureHost = createCaptureHost({ makeWindow: () => makeCaptureWindow({ BrowserWindow, screen: require('electron').screen }) }),
    onRecovered: (id, reason, ok, url) => flog(ok ? `agent ${id} browser died (${reason}): recreated${url ? `, reloading ${url}` : ''}` : `agent ${id} browser died (${reason}) again: giving up for now`),
  });
  // ponytail: closeWhenDone is in memory; an Overlord restart mid-turn forgets it.
  const closeSelf = (id) => { const a = agents.get(id); if (!a) return false; a.closeWhenDone = true; return true; };
  // agent_list / agent_message (mcp/tools.js): one agent messaging another in this Overlord. Delivered like an approved peer
  // message (queuePeerInjection: wakes one CPU saving put to sleep, waits for its CLI, checks the transcript got it), no
  // approval - same Overlord, same user - and the hop budget it carries stops agents bouncing messages forever.
  const agentMessaging = {
    list: (fromId) => [...agents.values()].filter(a => !a.archived && a.id !== fromId && a.agentName)
      .map(a => ({ name: a.agentName, title: a.title || '', cwd: a.cwd, status: a.sleeping ? 'sleeping' : shownStatus(a) === 'active' ? 'working' : 'waiting' })),
    send: (fromId, name, text) => {
      const from = agents.get(fromId), to = findLocalAgentByName(name);
      if (to === null) throw new Error(`No agent named ${name} in this Overlord. agent_list shows them.`);
      if (to === fromId) throw new Error(`${name} is you.`);
      let user = ''; try { user = os.userInfo().username; } catch {}
      const env = pc.buildEnvelope({ toAgent: agents.get(to).agentName, fromAgent: (from && from.agentName) || '', fromPeer: myPeerName(), fromUser: user, text, hop: (from && from.peerHopBase) || 0 });
      const v = checkEnvelope(env);
      if (!v.ok) throw new Error(v.error === 'hop limit reached' ? 'Agent message chain hit its limit: a person has to continue it.' : `Not sent: ${v.error}`);
      env.local = true; // its PEER-REPLY comes straight back too, peers on or off (scanPeerReply)
      const asleep = !!agents.get(to).sleeping;
      flog(`agent ${fromId} agent_message -> @${env.toAgent} (agent ${to}${asleep ? ', asleep: waking it' : ''})`);
      queuePeerInjection(to, env);
      send({ type: 'toast', text: `✉ ${env.fromAgent || 'An agent'} sent a message to @${env.toAgent}` });
      return asleep ? `Sent. ${env.toAgent} was asleep (CPU saving): it is resuming and gets the message once ready, usually within a minute.` : `Sent to ${env.toAgent}.`;
    },
  };
  // account_list / account_use / account_switch (mcp/tools.js): a chat moving itself, or the main login as the account menu does.
  const findSaved = (want) => {
    const d = loadAccounts(), w = want.toLowerCase(), t = d.accounts.find(x => x.label.toLowerCase() === w || (x.email || '').toLowerCase() === w);
    if (!t) throw new Error(`No saved login ${want}. Saved: ${d.accounts.map(x => x.label).join(', ') || 'none'}. The user adds one in Overlord's account menu.`);
    return { d, t };
  };
  const agentAccounts = {
    list: (fromId) => { const d = loadAccounts(), a = agents.get(fromId); return { main: d.activeLabel || null, you: (a && a.account) || d.activeLabel || null, accounts: d.accounts.map(x => ({ label: x.label, email: x.email || null })) }; },
    // account_use: only this chat moves (pinned, as "Run as" in its menu does); the main login and every other agent stay.
    use: (fromId, want) => {
      const { d, t } = findSaved(want), a = agents.get(fromId);
      if (!a) throw new Error('Unknown agent.');
      const label = t.label === d.activeLabel ? null : t.label; // the main login = unpin
      if ((a.account || null) === label) return `You already run on ${t.label}.`;
      flog(`agent ${fromId} account_use -> ${t.label}`);
      a.account = label; saveState();
      send({ type: 'agentAccount', id: fromId, account: label });
      a._loginMove = true; a._resumeNudge = `Overlord moved this chat to the ${t.label} login as you asked. Continue the task.`;
      moveIfIdle(fromId);
      return `Only this chat moves to ${t.label}: you restart on it when this turn ends and the chat resumes. The main login and other agents stay as they are.`;
    },
    switchTo: async (fromId, want) => {
      const { d, t } = findSaved(want);
      const a = agents.get(fromId), pinned = a && a.account;
      flog(`agent ${fromId} account_switch -> ${t.label}`);
      if (pinned) { a.account = null; saveState(); send({ type: 'agentAccount', id: fromId, account: null }); }
      if (d.activeLabel === t.label) {
        if (!pinned) return `You already run on ${t.label}.`;
        a._loginMove = true; moveIfIdle(fromId); // pinned elsewhere: restart onto the main login
        return `Unpinned: you restart on ${t.label} when this turn ends.`;
      }
      if (a) a._resumeNudge = `Overlord switched the main login to ${t.label} as you asked. Continue the task.`;
      await switchAccount(t.label);
      if (loadAccounts().activeLabel !== t.label) return `${t.label} has no working saved login: a browser sign-in opened for the user. The switch happens once they sign in.`;
      send({ type: 'toast', text: `${(a && a.agentName) || 'An agent'} switched the login to ${t.label}` });
      return `Switched the main login to ${t.label}. You restart on it when this turn ends and this chat resumes.`;
    },
  };
  mcpServer = createMcpServer({ accounts: agentAccounts, onEditHook: onFeatureEdit, prClaims: prClaimsApi, closeSelf, releases: releases.agentApi, messaging: agentMessaging, resolveActions: (id) => (agents.has(id) ? loggedActions(id, browserRegistry.actionsFor(id)) : null), getTerminals: () => (termPane ? termPane.api : null) });
  mcpServer.start(settings.mcpPort).then(() => { settings.mcpPort = mcpServer.port(); }).catch((e) => console.log(`[Overlord] MCP server failed to start: ${e.message}`));
  if (settings.apiEnabled) startLocalApi();
  _ptyHostReady = ptyHost.connect().then(() => true, (e) => { flog(`pty host unavailable, agents won't survive a restart: ${e.message}`); return false; });
  termPane = createTermPane({ stateDir: STATE_DIR, ptyFactory: agentPty, ptyHost, send, log: flog, enabled: () => settings.terminalsInApp !== false });
  _ptyHostReady.then(() => termPane.start()).catch((e) => flog(`Terminals pane failed to start: ${e.message}`));
  // A scratch instance (own state dir: tests, verification runs) stays killable; the guard is for the user's real one.
  if (!process.env.OVERLORD_STATE_DIR) _ptyHostReady.then(() => startKillGuard({ getChildPids: () => app.getAppMetrics().map(m => m.pid), log: flog }));
  // Claude chat setting: claude.ai/code's own chat for the agent, over the chat pane (claude-chat.js). claude.ai takes only its
  // own login cookie, so each Overlord account has a jar of its own (signed in once, email filled in). Sign-in popups stay in
  // the app so the cookie lands there; other links go to the system browser.
  claudeChat = createClaudeChat({
    makeView: (partition) => { const ua = (app.userAgentFallback || '').replace(/\s+(Electron|overlord)\/\S+/gi, ''); const v = new WebContentsView({ webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true } });
      v.webContents.setUserAgent(ua);
      v.webContents.setWindowOpenHandler(({ url }) => { if (/[?&]overlord-signin=/.test(url)) { shell.openExternal(url); return { action: 'deny' }; } // the "Sign in with Chrome" button: chrome-extension/ hands that login back
      if (isAuthUrl(url)) return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 680, autoHideMenuBar: true, webPreferences: { partition } } }; if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
      v.webContents.on('did-finish-load', () => { if (!/\/login/.test(v.webContents.getURL())) return;
        v.webContents.executeJavaScript(signInWithChromeJs(v._org, v._email)).catch(() => {});
        const email = v._email; if (!email) return; // the account's address in the sign-in form
        v.webContents.executeJavaScript(`(()=>{const i=document.querySelector('input[type=email],input[name=email]');if(!i||i.value)return;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,${JSON.stringify(email)});i.dispatchEvent(new Event('input',{bubbles:true}));})()`).catch(() => {}); });
      return v; },
    attach: (v) => mainWindow.contentView.addChildView(v), detach: (v) => mainWindow.contentView.removeChildView(v),
  });
  startClaudeLoginServer();
  preview = createPreviewController({ window: mainWindow, registry: browserRegistry, send, writeToAgent: (id, text) => handleTermInput(id, text) });
  docs = createDocs({
    send, settings, saveState, log: flog, focusWindow: focusMainWindow,
    execPath: process.execPath, appPath: app.getAppPath(), isPackaged: app.isPackaged,
    showOpenDialog: (o) => dialog.showOpenDialog(mainWindow, o),
    showItemInFolder: (p) => shell.showItemInFolder(p), openPath: (p) => shell.openPath(p), openExternal: (u) => shell.openExternal(u),
    notesDir: path.join(STATE_DIR, 'notes'),
  });
  if (settings.isMaximized) mainWindow.maximize();
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.setMenuBarVisibility(false);
  // When the page's process dies (out of memory, a crash, killed), the window would otherwise sit blank while
  // main keeps polling into the void. Write down why, then load the page again: agents live in main, so a
  // reload brings everything back. A second death within a minute is left alone, so a page that dies on load
  // cannot loop.
  let lastRendererDeath = 0;
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    flog(`renderer gone: reason=${details.reason} exitCode=${details.exitCode} — ${JSON.stringify(memorySummary())}`);
    console.log(`[Overlord] Renderer gone (${details.reason}, exit ${details.exitCode})`);
    const now = Date.now(); if (now - lastRendererDeath < 60000) { flog('renderer died twice within a minute: not reloading again'); return; } lastRendererDeath = now;
    setTimeout(() => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadFile(path.join(__dirname, 'index.html')); }, 500);
  });
  mainWindow.webContents.on('unresponsive', () => flog('renderer unresponsive — ' + JSON.stringify(memorySummary())));
  mainWindow.webContents.on('responsive', () => flog('renderer responsive again'));
  // Restore agents after window is visible (heavy JSONL parsing + process cleanup)
  let _didRestore = false;
  // A chat visual (show_visual: a sandboxed srcdoc iframe) can't send its frame to another page: its HTML is the agent's.
  mainWindow.webContents.on('will-frame-navigate', (e) => { try { if (!e.isMainFrame && e.frame && /^about:srcdoc/.test(e.frame.url || '') && !/^about:/.test(e.url || '')) e.preventDefault(); } catch {} });
  // A page reload forgets the browser pane, but its native view stays drawn over the chat at the old bounds: hide it.
  // The reloaded page shows it again (previewToggle) if its pane is open.
  mainWindow.webContents.on('did-start-navigation', (e) => { if (e.isMainFrame && !e.isSameDocument && preview) preview.hide(); });
  mainWindow.webContents.on('did-finish-load', () => {
    releases.handle({ type: 'releasesClose' }); // a reloaded page has no Releases modal open: stop its live polling
    docs.restore(); // documents left open last time (or before a page reload) come back, unselected
    if (!_didRestore) {
      _didRestore = true;
      // PR and Actions checks go first: their gh calls are async, so they run while the
      // (synchronous, heavy) agent restore below parses every agent's history.
      armPrTimer();
      armActionsTimer();
      armCleanupTimer();
      restoreAgents(state);
      // Seed the settings copy at boot. Nothing else saves until the user changes
      // something, so on the launch right after an update — exactly when the old
      // state file is the only copy — there would otherwise be no second copy yet.
      saveSettingsCopy();
      startRemoteServer();
      armClickupTimer();
      // A document named on the command line (double-clicked in Explorer) is shown.
      const launchDocs = mdArgs(process.argv, process.cwd());
      if (launchDocs.length) docs.openPaths(launchDocs, { t0: LAUNCH_T0 });
    }
    // Runs on every load incl. renderer reload — repaints from in-memory state
    // so a reload (to pick up index.html changes) keeps all live sessions.
    sendFullState();
    send(setupState()); // a missing git/claude shows the setup card before anything else
    if (recoveryNote) { send({ type: 'toast', text: recoveryNote }); recoveryNote = null; }
  });
  mainWindow.on('focus', () => { mainWindow.flashFrame(false); _windowFocused = true; _lastActivity = Date.now(); fetchUsage(); switchKeyboardToEnglish(); if (Date.now() - _lastUpdateCheck > UPDATE_CHECK_MS) checkUpdatesNow(); send({ type: 'winFocus', focused: true }); });
  mainWindow.on('blur', () => { _windowFocused = false; send({ type: 'winFocus', focused: false }); });
  mainWindow.webContents.on('before-input-event', (_e, input) => {
    if (input.key === 'F12' && input.type === 'keyDown') {
      mainWindow.webContents.toggleDevTools();
    }
    // Ctrl+Alt+Shift+R: full app restart, caught in main so it works even when the renderer is stuck
    if (input.type === 'keyDown' && input.code === 'KeyR' && input.control && input.alt && input.shift) {
      _e.preventDefault();
      quitBecause('full restart asked by Ctrl+Alt+Shift+R'); forceQuit = true; _restarting = true; app.relaunch({ args: relaunchArgs() }); app.quit();
    }
  });
  mainWindow.on('resize', saveWindowBounds);
  mainWindow.on('move', saveWindowBounds);
  // Confirm before closing. showMessageBoxSync blocks the close event long enough
  // to answer it — the async variant would let the window close out from under us.
  mainWindow.on('close', (e) => {
    if (forceQuit) return; // relaunch / programmatic quit — already intended
    const live = [...agents.values()].filter(a => !a.archived).length;
    const detail = live
      ? `${live} agent${live === 1 ? '' : 's'} open. Active ones keep running in the background and reattach next launch.`
      : 'No agents are open.';
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'question',
      buttons: ['Close Overlord', 'Cancel'],
      defaultId: 1,
      cancelId: 1, // Esc / window-manager dismiss = don't close
      title: 'Close Overlord',
      message: 'Close Overlord?',
      detail,
      noLink: true,
    });
    if (choice !== 0) { e.preventDefault(); return; }
    quitBecause('window closed and the Close Overlord prompt was confirmed');
    forceQuit = true; // don't ask again on the quit that follows
  });
  mainWindow.on('closed', () => {
    saveState();
    mainWindow = null;
    if (browserCaptureHost) { try { browserCaptureHost.destroy(); } catch {} }
  });
  // Check for updates — only runs when packaged (not in dev, not in a sandboxed test instance)
  // Re-check so a long-running app catches new releases without a restart: every UPDATE_CHECK_MS,
  // plus on focus once that long has passed (every minute was 2 880 GitHub fetches a day; 5 min keeps the update button prompt).
  if (app.isPackaged && !process.env.OVERLORD_STATE_DIR) {
    setupAutoUpdater();
    setTimeout(() => { _lastUpdateCheck = Date.now(); autoUpdater.checkForUpdatesAndNotify(); }, 3000);
    _checkUpdates = () => autoUpdater.checkForUpdates().catch(() => {});
  } else if (isGitCheckout() && !process.env.OVERLORD_STATE_DIR) {
    // Source checkout: same idea, different mechanism — watch origin/master.
    setTimeout(() => { _lastUpdateCheck = Date.now(); checkGitUpdate(); }, 4000);
    _checkUpdates = checkGitUpdate;
    setTimeout(checkGitLocal, 6000); setInterval(checkGitLocal, 20000); // the push button
  }
  if (_checkUpdates) setInterval(checkUpdatesNow, UPDATE_CHECK_MS);
});
const UPDATE_CHECK_MS = 5 * 60 * 1000;
let _checkUpdates = null, _lastUpdateCheck = 0;
function checkUpdatesNow() { if (!_checkUpdates) return; _lastUpdateCheck = Date.now(); _checkUpdates(); }
app.on('before-quit', () => {
  flog(`quitting: ${quitWhy || 'no reason recorded: the window was closed with nothing to confirm, the OS asked, or a second quit'} restarting=${_restarting} agents=${agents.size}`);
  try { require('./whisper').stop(); fs.rmSync(path.join(WHISPER_DIR(), 'last-take.wav'), { force: true }); } catch {}
  clearTimeout(_spareTimer); dropSpare();
  try { releases.flush(); } catch {} // releases.json writes are debounced 2 s
  if (remoteServer) { try { remoteServer.close(); } catch {} }
  if (mcpServer) { try { mcpServer.stop(); } catch {} }
  stopLocalApi(); // its api.json goes with it: a client finding none knows Overlord's API is down
  if (termPane) { try { termPane.stop(); } catch {} } // its servers keep running in the pty host
  if (preview) { try { preview.destroy(); } catch {} }
  if (browserRegistry) { try { browserRegistry.destroyAll(); } catch {} }
  // Agents live on in the pty host. A restart keeps all of them; a real close
  // keeps only the ones mid-turn, so their work finishes and they reattach next launch.
  if (!_restarting) {
    let busy = 0;
    for (const [id, a] of agents) { const t = terminals.get(id); if (!t || !t.key) continue; if (a.isWaiting && !a.bgTasks?.size) killPty(t); else busy++; } // background work (shells too: a dev server) keeps it alive
    // An update installs on this quit only if the pty host (Overlord.exe too) can go with it: nothing mid-turn
    // left in it, so stop it now (the installer waits ~1.3s before it looks). With agents mid-turn, their work
    // wins: the update installs on a later quit, or from the update button.
    if (_updateReady && autoUpdater && autoUpdater.autoInstallOnAppQuit) {
      if (busy) { autoUpdater.autoInstallOnAppQuit = false; flog(`update not installed on quit: ${busy} agent(s) mid-turn in the pty host`); }
      else ptyHost.shutdown();
    }
  }
});
app.on('window-all-closed', () => { if (!quitWhy) quitBecause('the last window closed'); app.quit(); });
