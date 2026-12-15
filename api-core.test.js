const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createApi, toEvent, wants, tokenOk, hostOk, webhookUrlOk, sign, TOOLS, EVENT_TYPES } = require('./api-core');

function fakeHost(over = {}) {
  const agents = new Map([[1, { id: 1, name: 'Ada', status: 'waiting', pending: null, archived: false, lastReply: '' }]]);
  const calls = [];
  let saved = [];
  const host = {
    agents, calls,
    info: () => ({ version: '9.9.9', agents: agents.size }),
    features: () => ({ peerChat: true }),
    getAgentRaw: (id) => (agents.has(id) ? { fullText: 'full ' + id } : null),
    listAgents: () => [...agents.values()],
    getAgent: (id) => agents.get(id) || null,
    createAgent: (cwd, prompt, title, folder, remote) => { calls.push(['create', cwd, prompt, title, ...(folder ? [folder] : []), ...(remote ? ['remote'] : [])]); return 7; },
    send: (id, text, intoDialog) => calls.push(['send', id, text, intoDialog]),
    keys: (id, data) => calls.push(['keys', id, data]),
    interrupt: (id) => calls.push(['interrupt', id]),
    archive: () => {}, unarchive: () => {}, close: () => {}, wake: (id) => calls.push(['wake', id]),
    transcript: () => [{ type: 'prompt' }, { type: 'text' }, { type: 'turn' }],
    screen: () => 'abcdef',
    chatList: () => ({ conversations: [] }),
    chatRead: (to) => (to.peer === 'bob' ? [{ text: 'hi' }] : null),
    chatSend: (to, text) => (to.peer === 'bob' ? { id: 'm1', text } : { error: 'offline' }),
    loadWebhooks: () => saved, saveWebhooks: (l) => { saved = l; },
    fetch: async () => ({ status: 200 }), log: () => {},
    ...over,
  };
  return host;
}

test('auth helpers: bearer compare, loopback Host, webhook URL', () => {
  assert.ok(tokenOk('Bearer abc', 'abc'));
  assert.ok(!tokenOk('Bearer abd', 'abc'));
  assert.ok(!tokenOk('abc', 'abc'));
  assert.ok(!tokenOk('Bearer abc', ''));
  assert.ok(hostOk('127.0.0.1:7790', 7790) && hostOk('localhost:7790', 7790));
  assert.ok(!hostOk('evil.com:7790', 7790) && !hostOk('127.0.0.1:1', 7790) && !hostOk(undefined, 7790));
  assert.ok(webhookUrlOk('http://127.0.0.1:5000/hook') && webhookUrlOk('http://localhost/x'));
  assert.ok(!webhookUrlOk('https://example.com/x') && !webhookUrlOk('http://10.0.0.2/x') && !webhookUrlOk('http://u:p@localhost/x') && !webhookUrlOk('nope'));
  assert.match(sign('s', 'b'), /^sha256=[0-9a-f]{64}$/);
});

test('renderer messages map to public events; terminal bytes do not', () => {
  assert.deepStrictEqual(toEvent({ type: 'perm', id: 3, ask: true }), { type: 'agent.pending', agentId: 3, kind: 'question' });
  assert.deepStrictEqual(toEvent({ type: 'preview', id: 1, text: 'cut…' }, () => ({ fullText: 'whole' })).text, 'whole');
  assert.strictEqual(toEvent({ type: 'termData', id: 1, data: 'x' }), null);
  assert.ok(wants(['agent.'], 'agent.status') && wants(['agent.status'], 'agent.status') && wants([], 'chat.message'));
  assert.ok(!wants(['agent.status'], 'agent.pending') && !wants(['chat.'], 'agent.status'));
});

test('a repo joining a feature mid-task is a public event', () => {
  assert.deepStrictEqual(toEvent({ type: 'featureRepoAdded', id: 4, feature: 'Model update', repo: 'C:/Work/back-office', path: 'C:/wt/back-office/Model-update', branch: 'Model-update' }),
    { type: 'feature.repo_added', agentId: 4, feature: 'Model update', repo: 'C:/Work/back-office', path: 'C:/wt/back-office/Model-update', branch: 'Model-update' });
});

test('agent_create passes an optional folder name through, trimmed', async () => {
  const host = fakeHost(); const api = createApi(host);
  await api.call('agent_create', { cwd: 'C:/Work', title: 'Fix', folder: ' Bug fixes ' });
  assert.deepStrictEqual(host.calls, [['create', 'C:/Work', '', 'Fix', 'Bug fixes']]);
});

test('agent_create passes an optional title through, trimmed', async () => {
  const host = fakeHost(); const api = createApi(host);
  assert.deepStrictEqual(await api.call('agent_create', { cwd: 'C:/Work', prompt: '/ultra-fix-bug x', title: '  Bug 123abc  ' }), { agentId: 7 });
  await api.call('agent_create', { cwd: 'C:/Work' });
  assert.deepStrictEqual(host.calls, [['create', 'C:/Work', '/ultra-fix-bug x', 'Bug 123abc'], ['create', 'C:/Work', '', '']]);
  await assert.rejects(api.call('agent_create', { cwd: 'C:/Work', title: 5 }), { status: 400 });
});

test('agent_create passes an optional remote flag through, only when true', async () => {
  const host = fakeHost(); const api = createApi(host);
  await api.call('agent_create', { cwd: 'C:/Work', remote: true });
  await api.call('agent_create', { cwd: 'C:/Work', remote: false });
  assert.deepStrictEqual(host.calls, [['create', 'C:/Work', '', '', 'remote'], ['create', 'C:/Work', '', '']]);
  await assert.rejects(api.call('agent_create', { cwd: 'C:/Work', remote: 'yes' }), { status: 400 });
});

test('agent_to_feature converts, or only plans with dryRun, and needs a name to convert', async () => {
  const calls = [];
  const api = createApi(fakeHost({ agentToFeature: async (id, name, dry) => { calls.push([id, name, dry]); return { ok: true }; } }));
  await api.call('agent_to_feature', { agentId: 3, name: 'XR' });
  await api.call('agent_to_feature', { agentId: 3, dryRun: true });
  assert.deepStrictEqual(calls, [[3, 'XR', false], [3, '', true]]);
  await assert.rejects(api.call('agent_to_feature', { agentId: 3 }), { status: 400 });
});
test('agentRunAs becomes agent.account', () => {
  assert.deepStrictEqual(toEvent({ type: 'agentRunAs', id: 2, runAs: { label: 'work' } }), { type: 'agent.account', agentId: 2, running: true, account: 'work' });
  assert.deepStrictEqual(toEvent({ type: 'agentRunAs', id: 2, runAs: null }), { type: 'agent.account', agentId: 2, running: false, account: null });
});
test('agentCwd becomes agent.moved', () => {
  assert.deepStrictEqual(toEvent({ type: 'agentCwd', id: 2, cwd: 'C:/wt/web/XR', feature: 'XR' }), { type: 'agent.moved', agentId: 2, cwd: 'C:/wt/web/XR', feature: 'XR' });
});
test('feature_from_worktree hands the folder and name to the host', async () => {
  const api = createApi(fakeHost({ featureFromWorktree: async (p, name) => ({ path: p, feature: name, adopted: true }) }));
  assert.deepStrictEqual(await api.call('feature_from_worktree', { path: 'C:/Work/Designs-xr', name: 'XR' }), { path: 'C:/Work/Designs-xr', feature: 'XR', adopted: true });
  await assert.rejects(api.call('feature_from_worktree', { path: 'C:/Work/Designs-xr' }), { status: 400 });
});
test('repo_check reports the Node a repo needs against this machine', async () => {
  const api = createApi(fakeHost({ repoCheck: async (repo) => ({ repo, node: { ok: false, need: 24, have: '20.20.0', source: '.nvmrc' } }) }));
  assert.deepStrictEqual(await api.call('repo_check', { repo: 'C:/Work/Designs' }), { repo: 'C:/Work/Designs', node: { ok: false, need: 24, have: '20.20.0', source: '.nvmrc' } });
  await assert.rejects(api.call('repo_check', {}), { status: 400 });
});

test('worktree_status passes the feature filter to the host', async () => {
  const seen = [];
  const api = createApi(fakeHost({ worktreeStatus: async (f) => { seen.push(f); return [{ path: 'C:/wt/a', level: 'merged' }]; } }));
  assert.deepStrictEqual(await api.call('worktree_status', { feature: 'XR' }), [{ path: 'C:/wt/a', level: 'merged' }]);
  await api.call('worktree_status', {});
  assert.deepStrictEqual(seen, ['XR', null]);
});

test('worktree_ship sends the paths, or a feature\'s unmerged worktrees, to the host', async () => {
  const shipped = [];
  const api = createApi(fakeHost({
    shipWorktrees: (p) => { shipped.push(p); return { agentId: 3, created: false }; },
    worktreeStatus: async () => [{ path: 'C:/wt/a', level: 'merged' }, { path: 'C:/wt/b', level: 'dirty' }],
  }));
  assert.deepStrictEqual(await api.call('worktree_ship', { paths: ['C:/wt/x'] }), { agentId: 3, created: false });
  await api.call('worktree_ship', { feature: 'XR' });
  assert.deepStrictEqual(shipped, [['C:/wt/x'], ['C:/wt/b']]);
  await assert.rejects(api.call('worktree_ship', {}), { status: 400 });
});

test('PR watchlist: list, add (turns notifications on, no duplicates), remove (release repos stay)', async () => {
  let w = { enabled: false, repos: ['acme/web'], locked: ['acme/api'] };
  const api = createApi(fakeHost({ prWatch: () => w, setPrWatch: (s) => { w = { ...w, ...s }; } }));
  assert.deepStrictEqual(await api.call('pr_repos_list', {}), { enabled: false, repos: ['acme/web'], locked: ['acme/api'] });
  const added = await api.call('pr_repos_add', { repos: ['ACME/web', 'acme/app', 'acme/app'] });
  assert.deepStrictEqual(added, { enabled: true, repos: ['acme/web', 'acme/app'], locked: ['acme/api'] });
  await assert.rejects(api.call('pr_repos_add', { repos: ['not a repo'] }), { status: 400 });
  await assert.rejects(api.call('pr_repos_remove', { repos: ['Acme/API'] }), { status: 409 });
  assert.deepStrictEqual((await api.call('pr_repos_remove', { repos: ['acme/WEB'] })).repos, ['acme/app']);
  await assert.rejects(api.call('pr_repos_remove', { repos: ['acme/nope'] }), { status: 404 });
});

test('pr_auto_merge: all of mine by default, explicit urls, cancel, rejects non-PR urls', async () => {
  const calls = [];
  const api = createApi(fakeHost({ prAutoMerge: (a) => { calls.push(a); return { urls: a.urls || ['all'] }; } }));
  assert.deepStrictEqual(await api.call('pr_auto_merge', {}), { urls: ['all'] });
  const u = 'https://github.com/acme/web/pull/7';
  await api.call('pr_auto_merge', { urls: [u], on: false });
  assert.deepStrictEqual(calls, [{ urls: undefined, on: true }, { urls: [u], on: false }]);
  await assert.rejects(api.call('pr_auto_merge', { urls: ['https://evil.com/x'] }), { status: 400 });
  await api.call('pr_auto_merge', { always: true });
  assert.deepStrictEqual(calls[2], { urls: undefined, on: true, always: true });
  await assert.rejects(api.call('pr_auto_merge', { always: 'yes' }), { status: 400 });
  await api.call('pr_auto_merge', { merge: false });
  assert.deepStrictEqual(calls[3], { urls: undefined, on: true, merge: false });
  await assert.rejects(api.call('pr_auto_merge', { merge: 'no' }), { status: 400 });
});

test('pr_list / pr_merge / pr_approve / pr_fix / pr_hide reach the host; a host { error } is 409', async () => {
  const calls = [];
  const api = createApi(fakeHost({
    prList: (o) => (calls.push(['list', o]), { prs: [] }),
    prMerge: async (pr) => ({ error: 'Blocked: ' + pr }), prApprove: async (pr) => ({ approved: pr }),
    prFix: async () => ({ agentId: 3 }), prHide: async (x) => (calls.push(['hide', x]), { url: x.pr, hidden: x.how }),
  }));
  assert.deepStrictEqual(await api.call('pr_list', {}), { prs: [] });
  await assert.rejects(api.call('pr_merge', { pr: 'o/r#1' }), { status: 409, message: 'Blocked: o/r#1' });
  assert.deepStrictEqual(await api.call('pr_approve', { pr: 'o/r#2' }), { approved: 'o/r#2' });
  assert.deepStrictEqual(await api.call('pr_fix', { pr: 'o/r#3' }), { agentId: 3 });
  await api.call('pr_hide', { pr: 'o/r#4', how: 'mute' });
  await assert.rejects(api.call('pr_hide', { pr: 'o/r#4', how: 'delete' }), { status: 400 });
  assert.deepStrictEqual(calls, [['list', { mine: false }], ['hide', { pr: 'o/r#4', how: 'mute' }]]);
});

test('release_pause reaches the host; a refusal is 409', async () => {
  const calls = [];
  const api = createApi(fakeHost({ releasePause: async (on, until, note) => { calls.push([on, until, note]); if (note === 'x') throw new Error('only release approvers can pause releases'); return on ? { by: 'me', until } : null; } }));
  assert.deepStrictEqual(await api.call('release_pause', { on: true, until: '2026-11-25T16:00:00Z', note: 'n' }), { pause: { by: 'me', until: '2026-11-25T16:00:00Z' } });
  assert.deepStrictEqual(await api.call('release_pause', { on: false }), { pause: null });
  await assert.rejects(api.call('release_pause', { on: true, note: 'x' }), { status: 409 });
  const past = createApi(fakeHost({ releasePause: async () => { throw new Error('the pause must end in the future'); } }));
  await assert.rejects(past.call('release_pause', { on: true, until: '2020-01-01T00:00:00Z' }), { status: 400 });
  assert.deepStrictEqual(calls[1], [false, undefined, undefined]);
});

test('account_list / account_switch reach the host', async () => {
  const calls = [];
  const api = createApi(fakeHost({
    accountList: () => ({ main: 'a', accounts: [{ label: 'a', email: 'a@x' }] }),
    accountSwitch: async (l) => (calls.push(l), { main: l }),
  }));
  assert.deepStrictEqual(await api.call('account_list', {}), { main: 'a', accounts: [{ label: 'a', email: 'a@x' }] });
  assert.deepStrictEqual(await api.call('account_switch', { label: 'b' }), { main: 'b' });
  assert.deepStrictEqual(calls, ['b']);
});

test('account_token hands a saved login token to a local app', async () => {
  const api = createApi(fakeHost({ accountToken: async (l) => ({ label: l, token: 't', expiresAt: 5 }) }));
  assert.deepStrictEqual(await api.call('account_token', { label: 'b' }), { label: 'b', token: 't', expiresAt: 5 });
  await assert.rejects(api.call('account_token', {}), { status: 400 });
});

test('usage_get reads the usage meters from the host', async () => {
  const usage = { fetchedAt: 5, meters: [{ key: 'w', label: 'Week', pct: 41, reset: 9, usd: 3, tokens: 1000 }] };
  const api = createApi(fakeHost({ usage: () => usage }));
  assert.deepStrictEqual(await api.call('usage_get', {}), usage);
});

test('agent_account pins one agent through the host', async () => {
  const calls = [];
  const api = createApi(fakeHost({ agentAccount: (id, l) => (calls.push([id, l]), { account: l }) }));
  assert.deepStrictEqual(await api.call('agent_account', { agentId: 1, label: 'b' }), { account: 'b' });
  assert.deepStrictEqual(calls, [[1, 'b']]);
});

test('publish numbers events, keeps them for replay, filters by type', () => {
  const api = createApi(fakeHost());
  api.publish({ type: 'status', id: 1, status: 'active' });
  api.publish({ type: 'termData', id: 1, data: 'x' });
  api.publish({ type: 'chatMsg', key: { type: 'peer', id: 'bob' }, msg: { text: 'hi' } });
  assert.deepStrictEqual(api.since(0).map(e => e.seq), [1, 2]);
  assert.deepStrictEqual(api.since(0, ['chat.']).map(e => e.type), ['chat.message']);
  assert.deepStrictEqual(api.since(1).map(e => e.seq), [2]);
  assert.deepStrictEqual(api.since(999).map(e => e.seq), [1, 2]); // a client from a previous run
});

test('agent_ask refuses an agent that already waits on you', async () => {
  const h = fakeHost(), api = createApi(h);
  h.agents.get(1).pending = 'permission';
  await assert.rejects(api.call('agent_ask', { agentId: 1, text: 'hi' }), { status: 409, message: /answer it first/ });
  assert.strictEqual(h.calls.length, 0);
});

test('call validates arguments against the schema', async () => {
  const api = createApi(fakeHost());
  await assert.rejects(api.call('agent_get', {}), { status: 400, message: /missing argument: agentId/ });
  await assert.rejects(api.call('agent_get', { agentId: '1' }), { status: 400, message: /must be a number/ });
  await assert.rejects(api.call('agent_get', { agentId: 1, x: 1 }), { status: 400, message: /unknown argument/ });
  await assert.rejects(api.call('agent_get', { agentId: 9 }), { status: 404 });
  await assert.rejects(api.call('nope', {}), { status: 404 });
  await assert.rejects(api.call('permission_answer', { agentId: 1, decision: 'maybe' }), { status: 400, message: /one of/ });
  assert.strictEqual((await api.call('agent_get', { agentId: 1 })).name, 'Ada');
});

test('permission and question answers only go to an agent that waits on one', async () => {
  const h = fakeHost(), api = createApi(h);
  await assert.rejects(api.call('permission_answer', { agentId: 1, decision: 'allow' }), { status: 409 });
  h.agents.get(1).pending = 'permission';
  await api.call('permission_answer', { agentId: 1, decision: 'deny' });
  await api.call('permission_answer', { agentId: 1, option: 2 });
  await assert.rejects(api.call('question_answer', { agentId: 1, options: [1] }), { status: 409, message: /waits on a permission/ });
  h.agents.get(1).pending = 'question';
  await api.call('question_answer', { agentId: 1, options: [2, 1] });
  await api.call('question_answer', { agentId: 1, text: 'Postgres' });
  await assert.rejects(api.call('question_answer', { agentId: 1 }), { status: 400 });
  assert.deepStrictEqual(h.calls, [['keys', 1, '\x1b'], ['keys', 1, '2'], ['keys', 1, '2'], ['keys', 1, '1'], ['send', 1, 'Postgres', true]]);
});

test('agent_ask waits for the turn its message starts, then returns the reply', async () => {
  const h = fakeHost(), api = createApi(h);
  const p = api.call('agent_ask', { agentId: 1, text: 'what is 2+2?' });
  assert.deepStrictEqual(h.calls[0], ['send', 1, 'what is 2+2?', false]);
  api.publish({ type: 'status', id: 1, status: 'waiting' }); // an earlier turn ending: not ours yet
  api.publish({ type: 'prompt', id: 1, text: 'what is 2+2?' });
  h.agents.get(1).lastReply = '4';
  api.publish({ type: 'status', id: 1, status: 'waiting' });
  assert.deepStrictEqual(await p, { agentId: 1, reply: '4', status: 'waiting', done: true });
});

test('agent_ask returns early when the agent stops for a permission', async () => {
  const api = createApi(fakeHost());
  const p = api.call('agent_ask', { agentId: 1, text: 'run it' });
  api.publish({ type: 'status', id: 1, status: 'active' });
  api.publish({ type: 'perm', id: 1, ask: false });
  const r = await p;
  assert.strictEqual(r.done, false); assert.strictEqual(r.pending, 'permission');
});

test('events_poll returns buffered events at once, or the next one to arrive', async () => {
  const api = createApi(fakeHost());
  api.publish({ type: 'status', id: 1, status: 'active' });
  assert.strictEqual((await api.call('events_poll', { since: 0 })).events.length, 1);
  const p = api.call('events_poll', { since: 1, types: ['agent.closed'], timeoutSec: 5 });
  api.publish({ type: 'status', id: 1, status: 'waiting' });
  api.publish({ type: 'agentClosed', id: 1 });
  assert.deepStrictEqual((await p).events.map(e => e.type), ['agent.closed']);
});

test('webhooks: loopback only, signed delivery, persisted without leaking the secret in list', async () => {
  const got = [];
  const h = fakeHost({ fetch: async (url, o) => { got.push({ url, o }); return { status: 204 }; } });
  const api = createApi(h);
  await assert.rejects(api.call('webhook_add', { url: 'https://example.com/hook' }), { status: 400 });
  const w = await api.call('webhook_add', { url: 'http://127.0.0.1:5000/hook', types: ['agent.status'] });
  assert.ok(w.secret);
  assert.ok(!('secret' in (await api.call('webhook_list')).webhooks[0]));
  api.publish({ type: 'agentClosed', id: 1 }); // filtered out
  api.publish({ type: 'status', id: 1, status: 'active' });
  await new Promise(r => setImmediate(r));
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0].o.headers['x-overlord-signature'], sign(w.secret, got[0].o.body));
  assert.strictEqual(JSON.parse(got[0].o.body).type, 'agent.status');
  assert.strictEqual(h.loadWebhooks().length, 1); // persisted: survives a restart
  await api.call('webhook_remove', { id: w.id });
  assert.strictEqual(h.loadWebhooks().length, 0);
});

test('peer chat: exactly one target, offline is a conflict', async () => {
  const api = createApi(fakeHost());
  await assert.rejects(api.call('chat_send', { text: 'x' }), { status: 400 });
  await assert.rejects(api.call('chat_send', { peer: 'bob', group: 'g', text: 'x' }), { status: 400 });
  await assert.rejects(api.call('chat_send', { peer: 'eve', text: 'x' }), { status: 409, message: 'offline' });
  assert.strictEqual((await api.call('chat_send', { peer: 'bob', text: 'yo' })).id, 'm1');
  assert.deepStrictEqual((await api.call('chat_read', { peer: 'bob' })).messages, [{ text: 'hi' }]);
});

test('overlord_capabilities lists every tool and event, with transports and feature switches', async () => {
  const c = await createApi(fakeHost()).call('overlord_capabilities');
  assert.deepStrictEqual(c.tools.map(t => t.name), TOOLS.map(t => t.name));
  assert.ok(c.events.some(e => e.type === 'agent.pending' && e.description));
  assert.deepStrictEqual(Object.keys(c.transports), ['rest', 'mcp', 'sse', 'webhooks']);
  assert.deepStrictEqual(c.features, { peerChat: true });
  assert.strictEqual(c.overlord.version, '9.9.9');
});

test('CPU saving: sleeping shows as an event, agent_wake resumes it and says whether it slept', async () => {
  assert.deepStrictEqual(toEvent({ type: 'sleeping', id: 2, on: true }), { type: 'agent.sleeping', agentId: 2, sleeping: true });
  const h = fakeHost(), api = createApi(h);
  h.agents.get(1).sleeping = true;
  assert.deepStrictEqual(await api.call('agent_wake', { agentId: 1 }), { woke: true });
  assert.deepStrictEqual(h.calls, [['wake', 1]]);
  h.agents.get(1).archived = true;
  await assert.rejects(api.call('agent_wake', { agentId: 1 }), { status: 409 });
});

// CLAUDE.md "Local API coverage": a tool or event added in code but not in the integration guide fails here.
test('docs/local-api.md documents every tool and every event type', () => {
  for (const f of ['local-api.md', 'integrating-with-overlord.md']) {
    const doc = fs.readFileSync(path.join(__dirname, 'docs', f), 'utf8');
    const missing = [...TOOLS.map(t => t.name), ...EVENT_TYPES.map(e => e.type)].filter(n => !doc.includes('`' + n + '`'));
    assert.deepStrictEqual(missing, [], 'add these to docs/' + f);
  }
});

test('MCP: tools/list and tools/call share the REST tools; errors come back as isError', async () => {
  const api = createApi(fakeHost());
  const list = await api.mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(list.result.tools.some(t => t.name === 'agent_ask'));
  const ok = await api.mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agents_list', arguments: {} } });
  assert.strictEqual(ok.result.structuredContent.agents[0].name, 'Ada');
  const bad = await api.mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agent_get', arguments: { agentId: 9 } } });
  assert.strictEqual(bad.result.isError, true);
  assert.strictEqual((await api.mcp({ jsonrpc: '2.0', id: 4, method: 'x' })).error.code, -32601);
});

test('agent_focus shows that agent in the Overlord window; an unknown agent is a 404', async () => {
  const h = fakeHost({ focus: (id) => h.calls.push(['focus', id]) }), api = createApi(h);
  assert.deepStrictEqual(await api.call('agent_focus', { agentId: 1 }), { ok: true });
  assert.deepStrictEqual(h.calls, [['focus', 1]]);
  await assert.rejects(api.call('agent_focus', { agentId: 99 }), { status: 404 });
});

test('feature_remove hands the worktree, branch, folder and PR wait to the host', async () => {
  let got;
  const api = createApi(fakeHost({ featureRemove: (x) => { got = x; return { removed: true, folder: 'after-merge' }; } }));
  assert.deepStrictEqual(await api.call('feature_remove', { path: 'C:/w/fix-a', deleteBranch: true, deleteFolder: true, defer: { pr: '12', slug: 'o/r' } }), { removed: true, folder: 'after-merge' });
  assert.deepStrictEqual(got, { path: 'C:/w/fix-a', deleteBranch: true, deleteFolder: true, defer: { pr: 12, slug: 'o/r' } });
  await assert.rejects(api.call('feature_remove', {}), { status: 400 });
});

test('cloud chats: start, list, teleport and remove go through the host; cloud events are public', async () => {
  const chats = [{ id: 'cl_1', cwd: 'C:/r', status: 'launching' }, { id: 'cl_2', cwd: 'C:/r', status: 'launched' }];
  const h = fakeHost({
    cloudStart: async (cwd, prompt, title) => { h.calls.push(['cloudStart', cwd, prompt, title]); return { cloud: chats[0], github: false, warning: 'no GitHub origin' }; },
    cloudList: () => ({ cloudChats: chats }),
    cloudTeleport: (id) => { h.calls.push(['teleport', id]); return { agentId: 9, cloud: chats[1] }; },
    cloudRemove: (id) => { h.calls.push(['remove', id]); return { ok: true }; },
  }), api = createApi(h);
  const r = await api.call('cloud_start', { cwd: 'C:/r', prompt: '  fix it  ', title: ' T ' });
  assert.strictEqual(r.warning, 'no GitHub origin');
  assert.deepStrictEqual(h.calls[0], ['cloudStart', 'C:/r', 'fix it', 'T']);
  await assert.rejects(api.call('cloud_start', { cwd: 'C:/r', prompt: '   ' }), { status: 400 });
  await assert.rejects(api.call('cloud_start', { cwd: 'C:/r' }), { status: 400 });
  assert.strictEqual((await api.call('cloud_list', {})).cloudChats.length, 2);
  await assert.rejects(api.call('cloud_teleport', { cloudId: 'nope' }), { status: 404 });
  await assert.rejects(api.call('cloud_teleport', { cloudId: 'cl_1' }), { status: 409 }); // not launched yet
  assert.strictEqual((await api.call('cloud_teleport', { cloudId: 'cl_2' })).agentId, 9);
  assert.deepStrictEqual(await api.call('cloud_remove', { cloudId: 'cl_2' }), { ok: true });
  assert.deepStrictEqual(toEvent({ type: 'cloudAgent', cloudId: 'cl_2', cloud: { status: 'launched' } }), { type: 'cloud.agent', cloudId: 'cl_2', cloud: { status: 'launched' } });
  assert.deepStrictEqual(toEvent({ type: 'cloudAgentRemoved', cloudId: 'cl_2' }), { type: 'cloud.removed', cloudId: 'cl_2' });
});
