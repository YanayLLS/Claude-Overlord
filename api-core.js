// Local API: other programs on this machine drive Overlord. One tool list served three ways (api-server.js):
// REST (POST /v1/<tool>), MCP (POST /mcp) and events (GET /v1/events as SSE, or webhooks). Nothing here touches
// Electron: main.js hands in `host`, the few functions that reach agents and peer chat, and feeds every renderer
// message to publish(). Self-check: api-core.test.js

const crypto = require('crypto');

const API_VERSION = 1;
const RING_MAX = 1000;            // events kept for SSE resume (Last-Event-ID) and events_poll
const WEBHOOK_MAX = 20;
const WEBHOOK_RETRIES = [1000, 5000, 25000];
const WEBHOOK_QUEUE_MAX = 200;    // ponytail: a dead receiver drops its oldest undelivered events past this
const ASK_TIMEOUT_MAX_S = 3600;
const MCP_PROTOCOL = '2025-06-18';

// ── Auth ──────────────────────────────────────────────
const newToken = () => crypto.randomBytes(32).toString('base64url');
function tokenOk(header, token) {
  const m = /^Bearer\s+(\S+)$/i.exec(String(header || ''));
  if (!m || !token) return false;
  const a = Buffer.from(m[1]), b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// DNS rebinding: a page on evil.com that resolves to 127.0.0.1 still sends Host: evil.com.
const hostOk = (host, port) => new RegExp(`^(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}$`, 'i').test(String(host || ''));

// Webhooks only go to this machine: the API is for local programs, and a token holder must not turn agent
// transcripts into an outbound feed.
function webhookUrlOk(u) {
  let x; try { x = new URL(u); } catch { return false; }
  return x.protocol === 'http:' && /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(x.hostname) && !x.username && !x.password;
}
const sign = (secret, body) => 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

// ── Events: renderer message → public event ──────────
// The renderer protocol is internal and chatty (termData is every byte of every terminal); this is the stable,
// documented subset. host gives the agent object for fields the raw message lacks. A new feature's state change gets
// a row here (CLAUDE.md, "Local API coverage"); overlord_capabilities lists this table as is.
// [renderer message type, public type, description, map]
const EVENTS = [
  ['agentCreated', 'agent.created', 'An agent started. Fields: agentId, cwd, name, sessionId.', (m) => ({ agentId: m.id, cwd: m.cwd, name: m.agentName, sessionId: m.sessionId })],
  ['agentClosed', 'agent.closed', 'An agent was closed for good. Fields: agentId.', (m) => ({ agentId: m.id })],
  ['agentArchived', 'agent.archived', 'An agent was archived. Fields: agentId.', (m) => ({ agentId: m.id })],
  ['agentUnarchived', 'agent.unarchived', 'An archived agent came back. Fields: agentId.', (m) => ({ agentId: m.id })],
  ['status', 'agent.status', 'An agent went active (working) or waiting (idle at its prompt). Fields: agentId, status.', (m) => ({ agentId: m.id, status: m.status })],
  ['perm', 'agent.pending', 'An agent now waits on you. Fields: agentId, kind (permission | question).', (m) => ({ agentId: m.id, kind: m.ask ? 'question' : 'permission' })],
  ['permClear', 'agent.pending_cleared', 'What the agent waited on was answered. Fields: agentId.', (m) => ({ agentId: m.id })],
  ['askInput', 'agent.question', 'The full input of a question an agent asks (questions, options, previews). Fields: agentId, input.', (m) => ({ agentId: m.id, input: m.input })],
  ['prompt', 'agent.prompt', 'A prompt reached an agent\'s transcript. Fields: agentId, text.', (m) => ({ agentId: m.id, text: m.text })],
  ['preview', 'agent.message', 'An agent wrote a message. Fields: agentId, text.', (m, a) => ({ agentId: m.id, text: (a && a.fullText) || m.text })],
  ['title', 'agent.title', 'An agent\'s title changed. Fields: agentId, title.', (m) => ({ agentId: m.id, title: m.text })],
  ['toolStart', 'agent.tool_start', 'An agent started a tool call. Fields: agentId, toolId, tool, status.', (m) => ({ agentId: m.id, toolId: m.toolId, tool: m.name, status: m.status })],
  ['toolDone', 'agent.tool_done', 'A tool call finished. Fields: agentId, toolId.', (m) => ({ agentId: m.id, toolId: m.toolId })],
  ['sleeping', 'agent.sleeping', 'CPU saving closed an idle agent\'s CLI (sleeping true), or it was resumed (false). Fields: agentId, sleeping.', (m) => ({ agentId: m.id, sleeping: !!m.on })],
  ['crashed', 'agent.crashed', 'An agent\'s CLI crashed. Fields: agentId.', (m) => ({ agentId: m.id })],
  ['sendFailed', 'agent.send_failed', 'A message for an agent could not be delivered. Fields: agentId, text.', (m) => ({ agentId: m.id, text: m.text })],
  ['agentRunAs', 'agent.account', 'The Claude login an agent runs on changed: its CLI started, restarted on another login, or stopped. Fields: agentId, running, account (saved login label; null when not running or on an unsaved main login).', (m) => ({ agentId: m.id, running: !!m.runAs, account: (m.runAs && m.runAs.label) || null })],
  ['agentCwd', 'agent.moved', 'An agent moved to another folder (converted to a feature: it now works in the feature\'s worktree). Fields: agentId, cwd, feature.', (m) => ({ agentId: m.id, cwd: m.cwd, feature: m.feature || null })],
  ['featureRepoAdded', 'feature.repo_added', 'An agent in a feature edited a repo the feature did not have yet, so that repo got the feature\'s worktree and joined it. Fields: agentId, feature, repo, path, branch.', (m) => ({ agentId: m.id, feature: m.feature, repo: m.repo, path: m.path, branch: m.branch })],
  ['cloudAgent', 'cloud.agent', 'A cloud chat (a chat run in Claude\'s cloud) was started or changed. Fields: cloudId, cloud ({ id, cwd, title, prompt, status, sessionId, url, error, createdAt, teleportedAt }). status: launching (claude --cloud is starting it) | launched (the session exists, link in url; the CLI offers no progress, so Overlord cannot tell running from done) | failed (error says why). teleportedAt is set once it was brought to a local agent.', (m) => ({ cloudId: m.cloudId, cloud: m.cloud })],
  ['cloudAgentRemoved', 'cloud.removed', 'A cloud chat card was removed from Overlord (the cloud session itself is untouched). Fields: cloudId.', (m) => ({ cloudId: m.cloudId })],
  ['worktreeStatus', 'worktree.status', 'Worktrees were checked for whether they are safe to delete (every 5 minutes, and when a menu or Remove dialog opens). Fields: statuses ({ path: { level, dirty, unpushed, ahead, pr } }). level: dirty (uncommitted files: removing loses them) | unpushed (commits on no remote: removing loses them) | open (pushed, not in base yet; pr when one is open) | merged (all of it is in origin/<base>, squash and rebase merges included: safe to remove) | unknown.', (m) => ({ statuses: m.statuses || {} })],
  ['releasePause', 'release.paused', 'Prod releases were paused (pause set) or resumed (pause null), by you or a teammate. Fields: pause ({ by, at, until, note } or null).', (m) => ({ pause: m.pause || null })],
  ['chatMsg', 'chat.message', 'A peer-chat message was sent or received. Fields: conversation ({type: peer | group, id}), group, message.', (m) => ({ conversation: m.key, group: m.groupName, message: m.msg })],
];
const EVENT_BY_SOURCE = new Map(EVENTS.map(([src, type, , map]) => [src, { type, map }]));
const EVENT_TYPES = EVENTS.map(([, type, description]) => ({ type, description }));
function toEvent(msg, agentOf) {
  const e = msg && EVENT_BY_SOURCE.get(msg.type);
  return e ? { type: e.type, ...e.map(msg, msg.id !== undefined && agentOf ? agentOf(msg.id) : null) } : null;
}
// "agent." matches every agent event, "agent.status" just that one; none = everything.
const wants = (filter, type) => !filter || !filter.length || filter.some(f => f === type || (f.endsWith('.') && type.startsWith(f)));
const parseFilter = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map(s => String(s).trim()).filter(Boolean);

// ── Tools ─────────────────────────────────────────────
const S = (description, extra) => ({ type: 'string', description, ...extra });
const N = (description, extra) => ({ type: 'number', description, ...extra });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const AGENT = { agentId: N('Agent id, from agents_list.') };
const TO = { peer: S('Peer Overlord name, for a direct message.'), group: S('Group id, for a group conversation.') };

const TOOLS = [
  ['overlord_capabilities', 'What this Overlord can do: every tool with its input schema, every event type, how to connect (REST, MCP, SSE, webhooks), limits, and which optional features are switched on. Call it first when integrating.', obj({})],
  ['overlord_info','Overlord version, API version, and counts of agents and connected peers.', obj({})],
  ['agents_list', 'Every agent: id, name, title, folder, status (active | waiting), what it is pending on (permission | question | null), archived.', obj({ includeArchived: { type: 'boolean', description: 'Also list archived agents. Default false.' } })],
  ['agent_get', 'One agent in full: the agents_list fields plus its last prompt, last reply, open tools and an open question\'s input.', obj(AGENT, ['agentId'])],
  ['agent_create', 'Start a new agent in a folder, optionally with a first prompt. Returns its id.', obj({ cwd: S('Absolute folder path the agent works in.'), prompt: S('First prompt, submitted once the agent is ready.'), title: S('Chat name, shown from the start and kept: automatic naming never replaces it, the user can still rename it.'), folder: S('Sidebar folder (by name) the agent goes in, inside its project. Made when missing.'), remote: { type: 'boolean', description: 'true: this chat is remote-controllable (Claude app, claude.ai/code) even when the Remote Control setting is off.' } }, ['cwd'])],
  ['agent_send', 'Send an agent a message (a prompt), as typing it in its chat. Queued until the agent is at its prompt; returns at once. Failure arrives as an agent.send_failed event.', obj({ ...AGENT, text: S('The message.') }, ['agentId', 'text'])],
  ['agent_ask', 'Ask an agent something and wait for its answer: sends the message, waits for the turn to end, returns the reply. Returns early with pending set when the agent stops to ask for a permission or answer.', obj({ ...AGENT, text: S('The question or task.'), timeoutSec: N('Give up after this long. Default 600, max 3600.') }, ['agentId', 'text'])],
  ['agent_transcript', 'An agent\'s conversation as structured events (prompt, text, tool, turn, ...), oldest first.', obj({ ...AGENT, limit: N('Last N events. Default 100, max 2000.') }, ['agentId'])],
  ['agent_screen', 'The raw tail of an agent\'s terminal output with escape codes removed: what its dialog shows when it waits on you.', obj({ ...AGENT, chars: N('How much of the tail. Default 4000, max 50000.') }, ['agentId'])],
  ['permission_answer', 'Answer the permission prompt an agent waits on. allow = Yes, allow_always = Yes and don\'t ask again, deny = No (Esc). option picks a menu number directly instead.', obj({ ...AGENT, decision: S('allow | allow_always | deny', { enum: ['allow', 'allow_always', 'deny'] }), option: N('1-based menu number, instead of decision.') }, ['agentId'])],
  ['question_answer', 'Answer the question an agent waits on (AskUserQuestion / plan approval). options: one 1-based choice per question, in order. text: a typed answer instead.', obj({ ...AGENT, options: { type: 'array', items: { type: 'number' }, description: 'One 1-based option number per question.' }, text: S('Free-text answer, typed into the question.') }, ['agentId'])],
  ['agent_keys', 'Raw keystrokes into an agent\'s terminal (e.g. "\\u001b[B" down arrow, "\\r" Enter, "\\u001b" Esc). For dialogs the other tools don\'t cover.', obj({ ...AGENT, keys: S('Characters to type, escape sequences included.') }, ['agentId', 'keys'])],
  ['agent_interrupt', 'Esc: stop what the agent is doing and drop messages still queued for it.', obj(AGENT, ['agentId'])],
  ['agent_archive', 'Archive an agent: its process stops, its chat is kept.', obj(AGENT, ['agentId'])],
  ['agent_unarchive', 'Bring an archived agent back.', obj(AGENT, ['agentId'])],
  ['agent_focus', 'Show an agent to the user: brings the Overlord window to the front with that agent chat open, as clicking it in the roster.', obj(AGENT, ['agentId'])],
  ['agent_wake', 'Resume an agent that CPU saving put to sleep (its CLI closed while idle), without sending it anything. agent_send and agent_ask wake it on their own.', obj(AGENT, ['agentId'])],
  ['agent_close', 'Close an agent for good (its transcript file stays on disk).', obj(AGENT, ['agentId'])],
  ['cloud_start', 'Start a chat in Claude\'s cloud (Claude Code on the web) instead of locally, as the new-chat dialog\'s Cloud toggle: runs `claude --cloud "<prompt>"` in the folder and reads the session link from its output. Returns at once with the cloud chat (status launching); watch cloud.agent events for launched | failed. The folder should have a GitHub origin remote: without one the call still goes through, with warning set. A cloud chat is not an agent: no terminal, no worktree, not in agents_list.', obj({ cwd: S('Absolute folder path (a git repo) the cloud session works on.'), prompt: S('What the cloud session should do.'), title: S('Card name. Default: the prompt.') }, ['cwd', 'prompt'])],
  ['cloud_list', 'Every cloud chat: id, cwd, title, prompt, status (launching | launched | failed), sessionId, url (claude.ai/code link), error, createdAt, teleportedAt.', obj({})],
  ['cloud_teleport', 'Bring a launched cloud chat to this machine, as its Teleport to local button: starts a normal local agent running `claude --teleport <session>` in the chat\'s folder. Returns { agentId, cloud }.', obj({ cloudId: S('Cloud chat id, from cloud_list.') }, ['cloudId'])],
  ['cloud_remove', 'Remove a cloud chat\'s card from Overlord. The cloud session itself is left alone.', obj({ cloudId: S('Cloud chat id, from cloud_list.') }, ['cloudId'])],
  ['chat_list', 'Peer chat (people on other Overlords): the conversations, each with its last message, and which peers are online.', obj({})],
  ['chat_read', 'Messages of one peer-chat conversation, oldest first.', obj({ ...TO, limit: N('Last N messages. Default 50.') })],
  ['chat_send', 'Send a peer-chat message to a peer or group.', obj({ ...TO, text: S('The message.') }, ['text'])],
  ['events_poll', 'Events after a sequence number, waiting up to timeoutSec for one to arrive. For clients that can\'t hold an SSE stream (e.g. MCP).', obj({ since: N('Last seq you saw; 0 for what is buffered.'), types: { type: 'array', items: { type: 'string' }, description: 'Event types, or prefixes ending in "." (e.g. "agent."). Default all.' }, timeoutSec: N('Default 25, max 60.') })],
  ['webhook_add', 'Register a URL on this machine (http://127.0.0.1 or localhost) that gets each event POSTed as JSON, signed with X-Overlord-Signature: sha256=HMAC(secret, body). Returns the secret once.', obj({ url: S('http://127.0.0.1:<port>/<path>'), types: { type: 'array', items: { type: 'string' }, description: 'Event types or prefixes. Default all.' } }, ['url'])],
  ['agent_to_feature', 'Convert a plain agent into a feature: every repo it edited gets a worktree on a new branch named after the feature, branched at that checkout\'s HEAD (so its commits come along); its uncommitted files move there out of the checkout (files another agent also edited are copied and stay); the agent resumes in its worktree with its conversation. All or nothing. Only when the agent is idle. dryRun returns what would move.', obj({ ...AGENT, name: S('Feature name (also the branch name, made git-safe).'), dryRun: { type: 'boolean', description: 'Only report what would move: { cwd, repos: [{ repo, path, branch, files, shared }] }.' } }, ['agentId'])],
  ['feature_from_worktree', 'Turn an existing git worktree (any folder, made outside Overlord too) into a feature as-is: same folder, branch and files; it gets a port, installs deps and starts its dev server. Removing it later unregisters it and keeps the folder. Returns the worktree entry.', obj({ path: S('Absolute path of the worktree folder.'), name: S('Feature name.') }, ['path', 'name'])],
  ['feature_remove', 'Remove a feature worktree as its Remove button does: its dev server and agents stop, it leaves the sidebar, and its folder (and branch, with deleteBranch) is deleted in the background, or once the PR in defer merges. deleteFolder also deletes a worktree that came from feature_from_worktree.', obj({ path: S('Absolute path of the worktree folder.'), deleteBranch: { type: 'boolean', description: 'Also delete its branch.' }, deleteFolder: { type: 'boolean', description: 'Delete the folder even when the worktree was made outside Overlord.' }, defer: { type: 'object', description: '{ pr: number, slug: "owner/repo" }: wait for this PR to merge before deleting.' } }, ['path'])],
  ['repo_check', 'Whether this machine can set up a repo: the Node major it needs (from .nvmrc, .node-version, engines.node or a locked package) against the installed one. node.ok false means its worktree install will likely fail.', obj({ repo: S('Absolute path of the repo (its main checkout).') }, ['repo'])],
  ['worktree_status', 'Whether each worktree is safe to delete: checks them now (fetches origin/<base> at most every 5 minutes). Returns [{ path, repo, branch, base, feature, level, dirty, unpushed, ahead, pr }]. level: dirty (uncommitted files: removing loses them) | unpushed (commits on no remote: removing loses them) | open (pushed, not in base yet; pr when one is open) | merged (all of it is in origin/<base>, squash and rebase merges included: safe to remove) | unknown.', obj({ feature: S('Only this feature\'s worktrees. Default all.') })],
  ['worktree_ship', 'Get worktrees ready to remove: an agent already working in one of them (the newest), or a new agent in the first, is asked to commit, push and open a PR into its base for each. Same as clicking a worktree\'s status badge. Returns { agentId, created }.', obj({ paths: { type: 'array', items: { type: 'string' }, description: 'Worktree paths.' }, feature: S('Instead of paths: every worktree of this feature not yet merged.') })],
  ['pr_repos_list', 'The PR watchlist: GitHub repos whose open PRs the PRs panel shows. enabled: PR notifications on. locked: release repos the whole team watches; they can\'t be removed.', obj({})],
  ['pr_repos_add', 'Watch more repos for PRs (owner/name), as ticking them in the PR settings. Turns PR notifications on. Returns the watchlist.', obj({ repos: { type: 'array', items: { type: 'string' }, description: 'Repos as owner/name.' } }, ['repos'])],
  ['pr_repos_remove', 'Stop watching repos for PRs. A release repo (locked) is refused. Returns the watchlist.', obj({ repos: { type: 'array', items: { type: 'string' }, description: 'Repos as owner/name.' } }, ['repos'])],
  ['pr_auto_merge', 'Fix & merge PRs, as the PRs panel\'s Auto-merge: Overlord keeps each one green and merges it. No urls: every open PR of yours that can be armed ("Auto-merge all"). on false cancels. Returns the urls changed.', obj({ urls: { type: 'array', items: { type: 'string' }, description: 'PR urls (https://github.com/owner/name/pull/N). Default: all of yours.' }, on: { type: 'boolean', description: 'Default true.' }, always: { type: 'boolean', description: 'The panel\'s "Always" tick: true keeps every PR of yours armed, new ones too; false unticks it.' }, merge: { type: 'boolean', description: 'The panel\'s Merge switch: false keeps armed PRs green (fixes red checks and conflicts) but never updates or merges them; true merges once green (default).' } })],
  ['usage_get', 'The usage meters of the main Claude login, as the usage window shows them. Fields: fetchedAt, meters [{ key, label, pct, reset, usd, tokens }]; usd and tokens are this window\'s total from this machine\'s transcripts at API prices.', obj({})],
  ['account_list', 'The Claude logins saved in Overlord (label, email) and which one is the main login every unpinned agent runs on.', obj({})],
  ['account_switch', 'Switch the main Claude login to a saved one, as the account menu does. Each agent on the main login restarts on it at its next idle moment, resuming its chat.', obj({ label: S('Saved login label (account_list).') }, ['label'])],
  ['agent_account', 'Run one agent on a saved Claude login, as its "Run as" menu does; the main login and other agents stay. The main login label unpins it. It restarts on it at once, resuming its chat.', obj({ ...AGENT, label: S('Saved login label (account_list).') }, ['agentId', 'label'])],
  ['account_token', 'A fresh Claude token of a saved login (label or email), for a local app running claude as that login. Fields: label, token, expiresAt.', obj({ label: S('Saved login label or email (account_list).') }, ['label'])],
  ['pr_list', 'Open PRs in the watched repos, as the PRs panel lists them (drafts and others\' approved PRs too): checks, mergeable state, review decision, auto-merge phase, hidden state and the agent holding it.', obj({ mine: { type: 'boolean', description: 'Only your PRs.' } })],
  ['pr_merge', 'Merge a PR now, as the row\'s Merge button. The release gate (prod PRs need two signatures) still applies.', obj({ pr: S('PR url or owner/repo#number.') }, ['pr'])],
  ['pr_approve', 'Approve a PR as you on GitHub, as the row\'s Approve button.', obj({ pr: S('PR url or owner/repo#number.') }, ['pr'])],
  ['pr_fix', 'Send an agent to fix a PR\'s failing checks or conflicts, as the row\'s Fix button. If an agent already holds it, that one is returned.', obj({ pr: S('PR url or owner/repo#number.') }, ['pr'])],
  ['release_pause', 'Pause prod releases for the whole team (no release opens by itself, none merges) until a time, or resume them. Release approvers only.', obj({ on: { type: 'boolean', description: 'true pauses, false resumes.' }, until: S('When the pause ends (ISO time). Default 18:00 the next day.'), note: S('Why, shown to the team.') }, ['on'])],
  ['pr_hide', 'Archive, mute or snooze a PR in Overlord (GitHub is untouched); undo shows it again.', obj({ pr: S('PR url or owner/repo#number.'), how: S('archive | mute | snooze', { enum: ['archive', 'mute', 'snooze'] }), undo: { type: 'boolean', description: 'Show it again.' }, hours: N('Snooze length. Default 24.') }, ['pr', 'how'])],
  ['webhook_list', 'Registered webhooks (no secrets), with delivery failure counts.', obj({})],
  ['webhook_remove', 'Remove a webhook.', obj({ id: S('Webhook id.') }, ['id'])],
].map(([name, description, inputSchema]) => ({ name, description, inputSchema }));

const PR_REPO_RE = /^[\w.-]+\/[\w.-]+$/, lc = (s) => String(s).toLowerCase();

class ApiError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (m) => new ApiError(400, m), missing = (m) => new ApiError(404, m), conflict = (m) => new ApiError(409, m);
// A PR action's { error } (not listed, gh refused, release gate) → 409 with its text.
const prDone = async (r) => { r = await r; if (r && r.error) throw conflict(r.error); return r; };

// Arguments against the schema: required present, declared types, nothing unknown.
function checkArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw bad('arguments must be a JSON object');
  const { properties, required } = tool.inputSchema;
  for (const k of Object.keys(args)) if (!properties[k]) throw bad(`unknown argument: ${k}`);
  for (const k of required) if (args[k] === undefined || args[k] === null || args[k] === '') throw bad(`missing argument: ${k}`);
  for (const [k, v] of Object.entries(args)) {
    const p = properties[k], t = Array.isArray(v) ? 'array' : typeof v;
    if (t !== p.type) throw bad(`${k} must be a ${p.type}`);
    if (p.enum && !p.enum.includes(v)) throw bad(`${k} must be one of ${p.enum.join(', ')}`);
    if (t === 'array' && p.items && v.some(x => typeof x !== p.items.type)) throw bad(`${k} must hold ${p.items.type}s`);
  }
}
const clamp = (v, def, max) => Math.max(1, Math.min(max, Number.isFinite(v) ? Math.floor(v) : def));

// host: { info, features, getAgentRaw(id), listAgents(includeArchived), getAgent(id), createAgent(cwd, prompt, title, folder, remote), send(id, text, intoDialog),
//   keys(id, data), interrupt(id), archive(id), unarchive(id), close(id), transcript(id), screen(id),
//   chatList(), chatRead(to), chatSend(to, text), loadWebhooks(), saveWebhooks(list), fetch, log }
function createApi(host) {
  const ring = [];
  let seq = 0;
  const subs = new Set(); // fn(event) — SSE streams, pollers, asks
  let hooks = (host.loadWebhooks() || []).filter(h => h && h.id && webhookUrlOk(h.url)).map(h => ({ ...h, failures: h.failures || 0 }));
  const queues = new Map(); // hook id → { items: [], busy }

  function publish(msg) {
    let ev; try { ev = toEvent(msg, host.getAgentRaw); } catch { return null; }
    if (!ev) return null;
    ev = { seq: ++seq, at: new Date().toISOString(), ...ev };
    ring.push(ev); if (ring.length > RING_MAX) ring.shift();
    for (const fn of [...subs]) { try { fn(ev); } catch {} }
    for (const h of hooks) if (wants(h.types, ev.type)) enqueue(h, ev);
    return ev;
  }
  const subscribe = (fn) => { subs.add(fn); return () => subs.delete(fn); };
  // A seq past ours: the client saw a previous Overlord run (seq restarts at 1) — give it everything buffered.
  const since = (n, filter) => { if (n > seq) n = 0; return ring.filter(e => e.seq > n && wants(filter, e.type)); };

  // ── webhooks: one in flight per hook, in order, retried, then dropped ──
  function enqueue(h, ev) {
    const q = queues.get(h.id) || { items: [], busy: false };
    queues.set(h.id, q);
    q.items.push(ev); if (q.items.length > WEBHOOK_QUEUE_MAX) q.items.shift();
    if (!q.busy) drain(h, q);
  }
  async function drain(h, q) {
    q.busy = true;
    while (q.items.length && hooks.includes(h)) {
      const ev = q.items.shift(), body = JSON.stringify(ev);
      let ok = false;
      for (let i = 0; i <= WEBHOOK_RETRIES.length && !ok && hooks.includes(h); i++) {
        if (i) await new Promise(r => setTimeout(r, WEBHOOK_RETRIES[i - 1]));
        try {
          const r = await host.fetch(h.url, { method: 'POST', body, signal: AbortSignal.timeout(10000),
            headers: { 'content-type': 'application/json', 'x-overlord-event': ev.type, 'x-overlord-signature': sign(h.secret, body) } });
          ok = r.status >= 200 && r.status < 300;
        } catch {}
      }
      const before = h.failures;
      h.failures = ok ? 0 : h.failures + 1;
      if (!ok) host.log(`api webhook ${h.id} dropped ${ev.type} #${ev.seq} after ${WEBHOOK_RETRIES.length + 1} tries`);
      if ((before === 0) !== (h.failures === 0)) persistHooks();
    }
    q.busy = false;
  }
  const persistHooks = () => host.saveWebhooks(hooks.map(({ id, url, types, secret, failures, createdAt }) => ({ id, url, types, secret, failures, createdAt })));

  // ── agent_ask: send, then wait for the end of the turn that message started ──
  function ask(id, text, timeoutSec) {
    const a = host.getAgent(id); if (!a) throw missing(`no agent ${id}`);
    if (a.archived) throw conflict(`agent ${id} is archived`);
    if (a.pending) throw conflict(`agent ${id} waits on a ${a.pending}: answer it first (permission_answer / question_answer)`);
    const ms = clamp(timeoutSec, 600, ASK_TIMEOUT_MAX_S) * 1000;
    return new Promise((resolve) => {
      let started = false, timer;
      const done = (extra) => { clearTimeout(timer); off(); const now = host.getAgent(id) || {}; resolve({ agentId: id, reply: now.lastReply || '', status: now.status || 'closed', ...extra }); };
      // started: our prompt reached the transcript, or the agent went busy — a waiting status after that ends the turn.
      const off = subscribe((ev) => {
        if (ev.agentId !== id) return;
        if (ev.type === 'agent.prompt' || (ev.type === 'agent.status' && ev.status === 'active')) started = true;
        else if (ev.type === 'agent.status' && ev.status === 'waiting' && started) done({ done: true });
        else if (ev.type === 'agent.pending' && started) done({ done: false, pending: ev.kind });
        else if (ev.type === 'agent.closed') done({ done: false, error: 'agent closed' });
        else if (ev.type === 'agent.send_failed') done({ done: false, error: 'message not delivered: no CLI took it' });
      });
      timer = setTimeout(() => done({ done: false, timedOut: true }), ms);
      host.send(id, text, false);
    });
  }

  function needAgent(id) { const a = host.getAgent(id); if (!a) throw missing(`no agent ${id}`); return a; }
  function needPending(id, kind) {
    const a = needAgent(id);
    if (a.pending !== kind) throw conflict(`agent ${id} is not waiting on a ${kind}${a.pending ? ` (it waits on a ${a.pending})` : ''}`);
    return a;
  }
  const target = (args) => {
    if (!!args.peer === !!args.group) throw bad('give exactly one of peer or group');
    return args.peer ? { peer: args.peer } : { group: args.group };
  };
  const pause = (ms) => new Promise(r => setTimeout(r, ms));

  const HANDLERS = {
    // Built from the same tables call() and publish() use, so it can't list a tool or event that doesn't exist.
    overlord_capabilities: () => ({
      overlord: { version: String(host.info().version || '') },
      apiVersion: API_VERSION,
      auth: { scheme: 'Bearer', header: 'Authorization: Bearer <token>', tokenFile: '~/.overlord/api.json', note: 'Read port and token from the file on every connect; it exists only while the API runs.' },
      transports: {
        rest: { call: 'POST /v1/<tool> with the arguments as a JSON body', tools: 'GET /v1/tools', health: 'GET /v1/health (no token)', errors: { 400: 'bad arguments', 401: 'missing or wrong token', 404: 'no such agent, conversation or tool', 409: 'the agent is not in a state that allows it' } },
        mcp: { url: '/mcp', transport: 'Streamable HTTP, stateless, JSON responses', protocolVersion: MCP_PROTOCOL, events: 'events_poll' },
        sse: { url: '/v1/events', filter: '?types=<type or prefix.>,...', resume: 'Last-Event-ID header or ?since=<seq>', buffered: RING_MAX },
        webhooks: { add: 'webhook_add', urls: 'http://127.0.0.1, localhost or [::1] only', signature: 'X-Overlord-Signature: sha256=<hex HMAC-SHA256(secret, raw body)>', eventHeader: 'X-Overlord-Event', retriesMs: WEBHOOK_RETRIES, max: WEBHOOK_MAX },
      },
      features: host.features(),
      limits: { askTimeoutMaxSec: ASK_TIMEOUT_MAX_S, eventsBuffered: RING_MAX, webhooks: WEBHOOK_MAX },
      tools: TOOLS,
      events: EVENT_TYPES,
    }),
    overlord_info: () => ({ ...host.info(), apiVersion: API_VERSION }),
    agents_list: (x) => ({ agents: host.listAgents(!!x.includeArchived) }),
    agent_get: (x) => needAgent(x.agentId),
    agent_create: (x) => ({ agentId: host.createAgent(x.cwd, x.prompt || '', String(x.title || '').trim().slice(0, 200), String(x.folder || '').trim().slice(0, 80), x.remote === true) }),
    agent_send: (x) => { const a = needAgent(x.agentId); if (a.archived) throw conflict(`agent ${x.agentId} is archived`); host.send(x.agentId, x.text, false); return { queued: true }; },
    agent_ask: (x) => ask(x.agentId, x.text, x.timeoutSec),
    agent_transcript: (x) => { needAgent(x.agentId); const ev = host.transcript(x.agentId) || []; return { events: ev.slice(-clamp(x.limit, 100, 2000)), total: ev.length }; },
    agent_screen: (x) => { needAgent(x.agentId); const t = host.screen(x.agentId) || ''; return { text: t.slice(-clamp(x.chars, 4000, 50000)) }; },
    permission_answer: (x) => {
      needPending(x.agentId, 'permission');
      if (x.option === undefined && !x.decision) throw bad('give decision or option');
      if (x.option !== undefined && !(Number.isInteger(x.option) && x.option >= 1 && x.option <= 9)) throw bad('option must be 1-9');
      host.keys(x.agentId, x.option !== undefined ? String(x.option) : { allow: '1', allow_always: '2', deny: '\x1b' }[x.decision]);
      return { sent: true };
    },
    question_answer: async (x) => {
      needPending(x.agentId, 'question');
      if (!!x.options === (x.text !== undefined)) throw bad('give exactly one of options or text');
      if (x.text !== undefined) { host.send(x.agentId, x.text, true); return { sent: true }; }
      if (!x.options.length || x.options.some(n => !(Number.isInteger(n) && n >= 1 && n <= 9))) throw bad('options must be numbers 1-9');
      // One number per question: the CLI moves to the next question after each. A screen with a submit tab waits for Enter.
      for (const [i, n] of x.options.entries()) { if (i) await pause(400); host.keys(x.agentId, String(n)); }
      return { sent: true };
    },
    agent_keys: (x) => { needAgent(x.agentId); host.keys(x.agentId, x.keys); return { sent: true }; },
    agent_interrupt: (x) => { needAgent(x.agentId); host.interrupt(x.agentId); return { sent: true }; },
    agent_archive: (x) => { needAgent(x.agentId); host.archive(x.agentId); return { ok: true }; },
    agent_unarchive: (x) => { needAgent(x.agentId); host.unarchive(x.agentId); return { ok: true }; },
    agent_focus: (x) => { needAgent(x.agentId); host.focus(x.agentId); return { ok: true }; },
    agent_wake: (x) => { const a = needAgent(x.agentId); if (a.archived) throw conflict(`agent ${x.agentId} is archived`); const was = !!a.sleeping; host.wake(x.agentId); return { woke: was }; },
    agent_close: (x) => { needAgent(x.agentId); host.close(x.agentId); return { ok: true }; },
    cloud_start: async (x) => {
      const prompt = String(x.prompt || '').trim();
      if (!prompt) throw bad('prompt must not be empty');
      return host.cloudStart(x.cwd, prompt.slice(0, 20000), String(x.title || '').trim().slice(0, 200));
    },
    cloud_list: () => host.cloudList(),
    cloud_teleport: async (x) => {
      const c = (host.cloudList().cloudChats || []).find(c => c.id === x.cloudId);
      if (!c) throw missing(`no cloud chat ${x.cloudId}`);
      if (c.status !== 'launched') throw conflict(`cloud chat ${x.cloudId} is ${c.status}: it can be teleported once launched`);
      return host.cloudTeleport(x.cloudId);
    },
    cloud_remove: (x) => host.cloudRemove(x.cloudId),
    chat_list: () => host.chatList(),
    chat_read: (x) => { const m = host.chatRead(target(x)); if (!m) throw missing('no such conversation'); return { messages: m.slice(-clamp(x.limit, 50, 2000)) }; },
    chat_send: (x) => { const r = host.chatSend(target(x), x.text); if (r.error) throw conflict(r.error); return r; },
    events_poll: (x) => new Promise((resolve) => {
      const filter = parseFilter(x.types);
      let from = Number.isFinite(x.since) ? x.since : 0; if (from > seq) from = 0;
      const now = since(from, filter);
      if (now.length) return resolve({ events: now, seq });
      const timer = setTimeout(() => { off(); resolve({ events: [], seq }); }, clamp(x.timeoutSec, 25, 60) * 1000);
      const off = subscribe((ev) => { if (ev.seq > from && wants(filter, ev.type)) { clearTimeout(timer); off(); resolve({ events: [ev], seq }); } });
    }),
    webhook_add: (x) => {
      if (!webhookUrlOk(x.url)) throw bad('url must be http://127.0.0.1, localhost or [::1] (this machine only)');
      if (hooks.length >= WEBHOOK_MAX) throw conflict(`at most ${WEBHOOK_MAX} webhooks`);
      const h = { id: crypto.randomUUID(), url: x.url, types: parseFilter(x.types), secret: newToken(), failures: 0, createdAt: new Date().toISOString() };
      hooks.push(h); persistHooks();
      return { id: h.id, url: h.url, types: h.types, secret: h.secret };
    },
    agent_to_feature: (x) => { const id = Number(x.agentId); if (!x.dryRun && !x.name) throw new ApiError(400, 'name is required'); return host.agentToFeature(id, x.name ? String(x.name) : '', !!x.dryRun); },
    feature_from_worktree: (x) => { if (!x.path || !x.name) throw new ApiError(400, 'path and name are required'); return host.featureFromWorktree(String(x.path), String(x.name)); },
    feature_remove: (x) => { if (!x.path) throw new ApiError(400, 'path is required'); return host.featureRemove({ path: String(x.path), deleteBranch: !!x.deleteBranch, deleteFolder: !!x.deleteFolder, defer: x.defer && { pr: Number(x.defer.pr), slug: String(x.defer.slug || '') } }); },
    worktree_ship: async (x) => {
      let paths = Array.isArray(x.paths) ? x.paths.map(String) : [];
      if (!paths.length && x.feature) paths = (await host.worktreeStatus(String(x.feature))).filter(w => w.level !== 'merged').map(w => w.path);
      if (!paths.length) throw new ApiError(400, x.feature ? 'nothing to ship: every worktree is merged' : 'paths or feature is required');
      try { return host.shipWorktrees(paths); } catch (e) { throw new ApiError(404, e.message); }
    },
    worktree_status: (x) => host.worktreeStatus(x.feature ? String(x.feature) : null),
    repo_check: (x) => { if (!x.repo) throw new ApiError(400, 'repo is required'); return host.repoCheck(String(x.repo)); },
    pr_repos_list: () => host.prWatch(),
    pr_repos_add: (x) => {
      const bad1 = x.repos.find(r => !PR_REPO_RE.test(r)); if (bad1) throw bad(`not owner/name: ${bad1}`);
      const w = host.prWatch(), have = new Set(w.repos.map(lc)), repos = [...w.repos];
      for (const r of x.repos) if (!have.has(lc(r))) { have.add(lc(r)); repos.push(r); }
      host.setPrWatch({ enabled: true, repos });
      return host.prWatch();
    },
    pr_repos_remove: (x) => {
      const w = host.prWatch(), drop = new Set(x.repos.map(lc));
      const lock = w.locked.find(r => drop.has(lc(r))); if (lock) throw conflict(`${lock} is a release repo: the whole team watches it`);
      const none = x.repos.find(r => !w.repos.some(h => lc(h) === lc(r))); if (none) throw missing(`not watched: ${none}`);
      host.setPrWatch({ enabled: w.enabled, repos: w.repos.filter(r => !drop.has(lc(r))) });
      return host.prWatch();
    },
    pr_auto_merge: (x) => {
      if (x.urls !== undefined && (!Array.isArray(x.urls) || x.urls.some(u => !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(u)))) throw bad('urls must be GitHub PR urls');
      if (x.always !== undefined && typeof x.always !== 'boolean') throw bad('always must be a boolean');
      if (x.merge !== undefined && typeof x.merge !== 'boolean') throw bad('merge must be a boolean');
      const a = { urls: x.urls, on: x.on !== false };
      if (x.always !== undefined) a.always = x.always;
      if (x.merge !== undefined) a.merge = x.merge;
      return host.prAutoMerge(a);
    },
    usage_get: () => host.usage(),
    account_list: () => host.accountList(),
    account_switch: (x) => host.accountSwitch(x.label),
    account_token: (x) => host.accountToken(x.label),
    agent_account: (x) => { needAgent(x.agentId); return host.agentAccount(x.agentId, x.label); },
    pr_list: (x) => host.prList({ mine: x.mine === true }),
    pr_merge: (x) => prDone(host.prMerge(x.pr)),
    pr_approve: (x) => prDone(host.prApprove(x.pr)),
    pr_fix: (x) => prDone(host.prFix(x.pr)),
    pr_hide: (x) => prDone(host.prHide(x)),
    release_pause: async (x) => ({ pause: await host.releasePause(x.on, x.until, x.note).catch(e => { throw /must end in the future|not a time/.test(e.message) ? bad(e.message) : conflict(e.message); }) }),
    webhook_list: () => ({ webhooks: hooks.map(({ secret, ...h }) => h) }),
    webhook_remove: (x) => { const n = hooks.length; hooks = hooks.filter(h => h.id !== x.id); if (hooks.length === n) throw missing('no such webhook'); queues.delete(x.id); persistHooks(); return { ok: true }; },
  };

  async function call(name, args = {}) {
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) throw missing(`no tool ${name}`);
    checkArgs(tool, args);
    return HANDLERS[name](args);
  }

  // MCP JSON-RPC (stateless Streamable HTTP, one JSON response per POST — as mcp/server.js).
  async function mcp(msg) {
    const { id, method, params } = msg || {};
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') return ok({ protocolVersion: MCP_PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'overlord', version: String(host.info().version || '') } });
    if (method === 'ping') return ok({});
    if (method === 'tools/list') return ok({ tools: TOOLS });
    if (method === 'tools/call') {
      try { const r = await call((params || {}).name, (params || {}).arguments || {}); return ok({ content: [{ type: 'text', text: JSON.stringify(r, null, 2) }], structuredContent: r }); }
      catch (e) { return ok({ content: [{ type: 'text', text: e.message || 'error' }], isError: true }); }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  return { publish, subscribe, since, call, mcp, tools: TOOLS, seq: () => seq };
}

module.exports = { createApi, TOOLS, EVENT_TYPES, ApiError, toEvent, wants, parseFilter, tokenOk, hostOk, webhookUrlOk, sign, newToken, API_VERSION };
