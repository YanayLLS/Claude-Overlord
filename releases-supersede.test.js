// Run: node releases-supersede.test.js — a new candidate closes the unsigned pending release and opens its own, against a fake GitHub (no network).
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const stub = (file, exports) => { const p = require.resolve(file); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

const H = 3600e3, now = Date.now(), iso = (t) => new Date(t).toISOString();
const night = iso(now - 8 * H), OLD = '2026-01-01-01', ALPHA = '2026-01-01-02';
let graded = null;
stub('./rc-main', () => ({ compute: async () => graded, explain: async () => ({ text: 'ok' }) }));
stub('./flag-release', { ...require('./flag-release'), createFlagRelease: () => ({ preview: async () => ({ error: 'off' }) }) });
const createReleases = require('./releases-main');

const config = { envs: ['dev', 'alpha', 'prod'], repos: [{ repo: 'o/front', label: 'frontend', branches: { dev: 'dev', alpha: 'alpha', prod: 'master' }, promote: [['dev', 'alpha'], ['dev', 'prod']] }] };

async function scenario({ reviews = [], openedAt = iso(now - 24 * H), reviewsFail = false, closeFails = false }) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overlord-sup-'));
  const files = new Map(), prs = new Map(), log = [], toasts = [];
  let n = 100;
  const pull = (num, head, base, body) => prs.set(num, { number: num, html_url: 'u' + num, title: 'chore(release): promote dev to ' + base, state: 'open', merged: false, mergeable: true, body,
    head: { ref: head, sha: 'old', repo: { full_name: 'o/front' } }, base: { ref: base }, user: { login: 'alice' } });
  const man = (id, env, num, target) => files.set(`releases/${id}.json`, { sha: 's' + n++, text: JSON.stringify({ schema: 1, id, kind: 'release', env, status: 'pending', openedAt, openedBy: { login: 'alice' }, updatedAt: openedAt,
    repos: [{ repo: 'o/front', label: 'frontend', source: 'dev', target, pr: { number: num, url: 'u' + num }, mergeSha: null, closed: false, signers: ['alice'], deploy: null }], manual: [] }) });
  pull(1, 'overlord/promote-dev-to-master', 'master', `<!-- release-id:${OLD} -->`); man(OLD, 'prod', 1, 'master');
  pull(2, 'overlord/promote-dev-to-alpha', 'alpha', `<!-- release-id:${ALPHA} -->`); man(ALPHA, 'alpha', 2, 'alpha');
  const input = (args) => JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8'));
  const gh = async (args) => {
    const a = args.join(' '); let m;
    if (/contents\/releases\?ref=main$/.test(a)) return { data: [...files].map(([p, f]) => ({ name: p.split('/')[1], path: p, sha: f.sha })) };
    if ((m = a.match(/-X PUT .*contents\/(releases\/[\d-]+\.json)/))) {
      const b = input(args), cur = files.get(m[1]);
      if ((cur && cur.sha) !== b.sha) return { data: { message: 'does not match', status: '409' } };
      const sha = 's' + n++; files.set(m[1], { sha, text: Buffer.from(b.content, 'base64').toString() }); return { data: { content: { sha } } };
    }
    if ((m = a.match(/contents\/(releases\/[\d-]+\.json)/))) { const f = files.get(m[1]); return { data: { sha: f.sha, content: Buffer.from(f.text).toString('base64') } }; }
    if (a.includes('/pulls/1/reviews') && reviewsFail) return { error: 'HTTP 502' };
    if (/\/reviews /.test(a)) return { data: a.includes('/pulls/1/') ? reviews : [] };
    if ((m = a.match(/-X PATCH repos\/o\/front\/pulls\/(\d+)/))) {
      const b = input(args), p = prs.get(+m[1]);
      if (b.state === 'closed') { if (closeFails && +m[1] === 1) return { error: 'HTTP 500' }; log.push('close ' + m[1]); }
      Object.assign(p, b); return { data: p };
    }
    if ((m = a.match(/^api repos\/o\/front\/pulls\/(\d+)$/))) return { data: prs.get(+m[1]) };
    if (/-X GET repos\/o\/front\/pulls /.test(a)) { const base = a.match(/base=(\S+)/)[1]; return { data: [...prs.values()].filter(p => p.state === 'open' && p.base.ref === base) }; }
    if (/-X POST repos\/o\/front\/pulls /.test(a)) { const b = input(args), num = n++; pull(num, b.head, b.base, b.body); log.push('open ' + b.base); return { data: prs.get(num) }; }
    if (/-X PATCH .*git\/refs/.test(a)) return { data: { ref: 'x' } };
    if (/compare\/(master|alpha)\.\.\./.test(a)) return { data: { ahead_by: 1, files: [{ filename: 'a.js' }], commits: [{ parents: [{}], commit: { message: 'feat: x' } }] } };
    if (/compare\//.test(a)) return { data: { ahead_by: 0, files: [], commits: [] } };
    if (/teams\/.*\/members/.test(a)) return { data: [{ login: 'alice' }, { login: 'bob' }] };
    if (/contents\/|running|pause|holds/.test(a)) return { data: { message: 'Not Found', status: '404' } };
    return { data: {} };
  };
  const members = [{ login: 'alice' }, { login: 'bob' }];
  graded = { night, nightlyId: 7, level: 'ship', headline: 'h', released: false, unreleased: [], evidence: { runId: 7 }, shas: { 'o/front': { sha: 'tested', tested: true, source: 'dev', target: 'master' } } };
  fs.writeFileSync(path.join(stateDir, 'releases.json'), JSON.stringify({ source: 'o/front:cfg/releases.json', cache: { config, approvers: { isApprover: true, me: 'alice', members, loadedAt: now },
    rc: { flags: { nightlyId: 7, keys: [] } }, history: { items: [...files.values()].map(f => JSON.parse(f.text)) } } }));
  const r = createReleases({ send: (m) => { if (m.type === 'toast') toasts.push(m.text); }, ghJson: gh, ghGraphql: async () => ({ error: 'off' }), stateDir, whoami: async () => ({ github: 'alice', clickup: null }) });
  r.handle({ type: 'releasesRc' });
  const read = () => [...files.values()].map(f => JSON.parse(f.text));
  for (let i = 0; i < 60 && !(read().length >= 4); i++) await new Promise(x => setTimeout(x, 50));
  return { log, toasts, items: read(), id: (x) => read().find(m => m.id === x) };
}

(async () => {
  // opened yesterday, only its opener signed: closed with its alpha twin, then both envs opened again as new releases
  const a = await scenario({});
  assert.deepStrictEqual(a.log.slice(0, 2).sort(), ['close 1', 'close 2'], a.toasts.join(' | '));
  assert.deepStrictEqual(a.log.slice(2).sort(), ['open alpha', 'open master']);
  assert.strictEqual(a.id(OLD).status, 'cancelled');
  assert.strictEqual(a.id(OLD).cancelled.reason, 'superseded');
  assert.strictEqual(a.id(ALPHA).status, 'cancelled');
  assert.deepStrictEqual(a.items.filter(m => m.status === 'pending').map(m => m.env).sort(), ['alpha', 'prod']);
  // signed 2/2 on GitHub, though the record doesn't know yet: untouched
  const b = await scenario({ reviews: [{ user: { login: 'bob' }, state: 'APPROVED', submitted_at: iso(now) }] });
  assert.deepStrictEqual(b.log, []);
  // signatures unreadable: untouched
  assert.deepStrictEqual((await scenario({ reviewsFail: true })).log, []);
  // opened after the candidate was tested: untouched
  assert.deepStrictEqual((await scenario({ openedAt: iso(now - H) })).log, []);
  // the old PR would not close: nothing new opens
  assert.ok(!(await scenario({ closeFails: true })).log.some(x => x.startsWith('open')));
  console.log('releases-supersede: all passed');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
