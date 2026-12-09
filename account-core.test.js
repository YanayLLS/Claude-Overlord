// Run: node account-core.test.js
const assert = require('assert');
const { validToken, applyRefresh, newLogin, refreshScope } = require('./account-core');

const H = 3600000;
assert.strictEqual(validToken(null, 0), null);
assert.strictEqual(validToken({ accessToken: 'a', expiresAt: 2 * H }, 0), 'a');
assert.strictEqual(validToken({ accessToken: 'a', expiresAt: H - 1 }, 0), null); // dies within the hour: re-mint

const acct = { credentials: { claudeAiOauth: { refreshToken: 'old' } } };
assert.strictEqual(applyRefresh(acct, { access_token: 'new', refresh_token: 'rot', expires_in: 100 }, 1000), 'new');
assert.deepStrictEqual(acct.usageToken, { accessToken: 'new', expiresAt: 101000 });
assert.strictEqual(acct.credentials.claudeAiOauth.refreshToken, 'rot'); // rotated token kept
applyRefresh(acct, { access_token: 'n2', expires_in: 1 }, 0);
assert.strictEqual(acct.credentials.claudeAiOauth.refreshToken, 'rot'); // no rotation: old one stays

const l = newLogin(5555, 'a@b.c'), u = new URL(l.url);
assert.strictEqual(u.searchParams.get('redirect_uri'), 'http://localhost:5555/callback');
assert.strictEqual(u.searchParams.get('scope'), 'user:inference');
assert.strictEqual(u.searchParams.get('login_hint'), 'a@b.c');
assert.strictEqual(u.searchParams.get('state'), l.state);
assert.ok(!newLogin(1).url.includes('login_hint'));
console.log('account-core ok');

// Refresh asks for the login's own scopes; the server rejects any other set.
assert.strictEqual(refreshScope({ scopes: ['user:inference', 'user:plugins'] }), 'user:inference user:plugins');
assert.ok(refreshScope({}).includes('user:inference'));

// A refresh also freshens the saved login's access token, so switching to it works without a re-login.
{
  const a = { credentials: { claudeAiOauth: { accessToken: 'stale', expiresAt: 0, refreshToken: 'r' } } };
  applyRefresh(a, { access_token: 'fresh', expires_in: 10 }, 0);
  assert.strictEqual(a.credentials.claudeAiOauth.accessToken, 'fresh');
  assert.strictEqual(a.credentials.claudeAiOauth.expiresAt, 10000);
}

// loginMove: when an agent on the main login restarts onto a newly switched login, and what it's told.
{
  const { loginMove } = require('./account-core');
  const bg = new Set(['x']);
  assert.strictEqual(loginMove({ _loginMove: false, isWaiting: true }), null);
  assert.deepStrictEqual(loginMove({ _loginMove: true, isWaiting: true, bgTasks: new Set() }), { nudge: null }); // idle, nothing running: quiet
  assert.strictEqual(loginMove({ _loginMove: true, isWaiting: false }), null); // mid-turn: wait
  assert.strictEqual(loginMove({ _loginMove: true, isWaiting: true, bgTasks: bg }), null); // background work: wait for it
  assert.deepStrictEqual(loginMove({ _loginMove: true, _limitHit: true }), { nudge: 'limit' });
  assert.deepStrictEqual(loginMove({ _loginMove: true, _limitHit: true, bgTasks: bg }), { nudge: 'limit+bg' }); // stopped anyway: go, say what died
}

// The CLI is really logged in as another saved login (a /login, a lost refresh): that login is the active one.
{
  const { reconcileLogins } = require('./account-core');
  const d = () => ({ activeLabel: 'b', accounts: [{ label: 'a', email: 'a@x' }, { label: 'b', email: 'b@x' }] });
  let x = d(); assert.strictEqual(reconcileLogins(x, 'A@x', {}), true); assert.strictEqual(x.activeLabel, 'a');
  x = d(); assert.strictEqual(reconcileLogins(x, 'b@x', {}), false); // already right
  x = d(); assert.strictEqual(reconcileLogins(x, 'c@x', {}), false); // unsaved login: leave it
  x = d(); assert.strictEqual(reconcileLogins(x, null, {}), false);
}

// Crossed saved logins (the bug: both bars showed one login): each token goes back to its owner.
{
  const { reconcileLogins } = require('./account-core');
  const c = (t) => ({ claudeAiOauth: { accessToken: t, refreshToken: 'r' + t } });
  const x = { activeLabel: 'b', accounts: [
    { label: 'a', email: 'a@x', credentials: c('B1'), usageToken: { accessToken: 'A2' } },
    { label: 'b', email: 'b@x', credentials: c('A1'), usageToken: { accessToken: 'A1' } },
  ] };
  const who = { A1: 'a@x', A2: 'a@x', B1: 'B@x' };
  assert.strictEqual(reconcileLogins(x, 'a@x', who), true);
  assert.strictEqual(x.activeLabel, 'a');
  assert.strictEqual(x.accounts[0].credentials.claudeAiOauth.accessToken, 'A1');
  assert.strictEqual(x.accounts[0].usageToken.accessToken, 'A2'); // its own: kept
  assert.strictEqual(x.accounts[1].credentials.claudeAiOauth.accessToken, 'B1');
  assert.strictEqual(x.accounts[1].usageToken, undefined); // a's token, b has no other: dropped, re-minted from B1
  assert.strictEqual(reconcileLogins(x, 'a@x', who), false); // settled
  // unknown owners (expired, offline) are left alone
  const y = { activeLabel: 'a', accounts: [{ label: 'a', email: 'a@x', credentials: c('Z') }] };
  assert.strictEqual(reconcileLogins(y, null, {}), false);
  assert.strictEqual(y.accounts[0].credentials.claudeAiOauth.accessToken, 'Z');
}

// labelOf: the saved login an email is, by email (case-insensitive) or by label when no email is saved.
{
  const { labelOf } = require('./account-core');
  const d = { accounts: [{ label: 'a@x' }, { label: 'main', email: 'B@x' }] };
  assert.strictEqual(labelOf(d, 'A@X'), 'a@x');
  assert.strictEqual(labelOf(d, 'b@x'), 'main');
  assert.strictEqual(labelOf(d, 'c@x'), null);
  assert.strictEqual(labelOf(d, null), null);
}

// needsSignIn: a saved login with no credentials (reconcileLogins dropped another login's) or with another account's.
{
  const { needsSignIn } = require('./account-core');
  const cred = { claudeAiOauth: { accessToken: 'T' } }, d = { accounts: [{ label: 'a@x', credentials: cred }, { label: 'b@x' }] };
  assert.strictEqual(needsSignIn(d, d.accounts[0], 'a@x'), false);
  assert.strictEqual(needsSignIn(d, d.accounts[0], null), false); // offline: trust what is saved
  assert.strictEqual(needsSignIn(d, d.accounts[0], 'b@x'), true);
  assert.strictEqual(needsSignIn(d, d.accounts[1], null), true);
}
