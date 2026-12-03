// Run: node claude-chat.test.js
const assert = require('assert');
const { sessionUrlFrom, createClaudeChat, partitionFor, isAuthUrl } = require('./claude-chat');
assert.strictEqual(partitionFor('Me@X.com'), 'persist:claude-web-me-x-com');
assert.strictEqual(partitionFor(null), 'persist:claude-web-main');
assert(isAuthUrl('https://accounts.google.com/o/oauth2') && isAuthUrl('https://claude.ai/login') && !isAuthUrl('https://github.com/x') && !isAuthUrl('https://evil.com/claude.ai/'));

assert.strictEqual(sessionUrlFrom('{"type":"user"}'), null);
assert.strictEqual(sessionUrlFrom('{"type":"bridge-session","bridgeSessionId":"cse_018E6NA3r7"}\n{"bridgeSessionId":"cse_NEWER1"}'), 'https://claude.ai/code/session_NEWER1');

const log = [];
const mk = () => { const v = { n: log.length, webContents: { loadURL: async (u) => log.push('load ' + u), close: () => log.push('close') }, setBounds: () => {} }; return v; };
const cc = createClaudeChat({ makeView: mk, attach: () => log.push('attach'), detach: () => log.push('detach'), keep: 2 });
const b = { x: 0, y: 0, width: 10, height: 10 };
cc.show(1, 'u1', b); cc.show(1, 'u1', b);
assert.deepStrictEqual(log, ['load u1', 'attach']); // same agent again: no reload, no re-attach
cc.show(2, 'u2', b); cc.show(3, 'u3', b);
assert.deepStrictEqual([...cc._views.keys()], [2, 3]); // oldest dropped past keep
cc.show(3, 'u3b', b);
assert.strictEqual(cc._views.get(3).url, 'u3b'); // a new remote session replaces the view
cc.show(3, 'u3b', b, 'p2');
assert.strictEqual(cc._views.get(3).partition, 'p2'); // another account's login replaces it too
console.log('claude-chat ok');
