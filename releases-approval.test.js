// Run: node releases-approval.test.js — alpha PRs need one approval: the prod signature gives it, and a Release all stopped on one goes on by itself. Fake GitHub, no network.
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const ticks = []; const realInterval = global.setInterval; // the background loop, fired by hand
global.setInterval = (fn, ms) => { if (ms === 15000) { ticks.push(fn); return { unref() {} }; } return realInterval(fn, ms); };
let skew = 0; const realNow = Date.now; Date.now = () => realNow() + skew;
{ const p = require.resolve('./flag-release'); require.cache[p] = { id: p, filename: p, loaded: true, exports: { ...require('./flag-release'), createFlagRelease: () => ({ preview: async () => ({ error: 'off' }) }) } }; } // never the real gh
const createReleases = require('./releases-main');
const REFUSED = 'At least 1 approving review is required by reviewers with write access.';
const config = { envs: ['dev', 'alpha', 'prod'], repos: [{ repo: 'o/front', label: 'frontend', branches: { dev: 'dev', alpha: 'alpha', prod: 'master' }, promote: [['dev', 'alpha'], ['dev', 'prod']] }] };
const members = [{ login: 'alice' }, { login: 'bob' }], at = new Date(realNow() - 3600e3).toISOString();

function world({ me, prodStatus = 'pending', signedBy = [], releaseAll = null }) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overlord-appr-')), log = [], files = new Map(); let n = 0;
  const pr = (num, base, id) => ({ number: num, html_url: 'https://github.com/o/front/pull/' + num, title: 't', body: `<!-- release-id:${id} -->`, state: 'open', merged: false, mergeable: true,
    head: { ref: 'overlord/promote-dev-to-' + base, sha: 'h' + num, repo: { full_name: 'o/front' } }, base: { ref: base }, user: { login: 'alice' }, requested_reviewers: [], reviews: [] });
  const prs = { 1: pr(1, 'master', '2026-01-01-02'), 2: pr(2, 'alpha', '2026-01-01-01') };
  const man = (id, env, num, target, o = {}, r = {}) => files.set(`releases/${id}.json`, { sha: 's' + n++, text: JSON.stringify({ schema: 1, id, kind: 'release', env, status: 'pending', openedAt: at, updatedAt: at, openedBy: { login: 'alice' }, manual: [],
    repos: [{ repo: 'o/front', label: 'frontend', source: 'dev', target, pr: { number: num, url: prs[num].html_url }, mergeSha: null, closed: false, signers: ['alice'], deploy: null, ...r }], ...o }) });
  man('2026-01-01-01', 'alpha', 2, 'alpha');
  man('2026-01-01-02', 'prod', 1, 'master', { status: prodStatus, signedBy }, prodStatus === 'deployed' ? { mergeSha: 'm', changes: [] } : {});
  const input = (args) => JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8'));
  const gh = async (args) => {
    const a = args.join(' '); let m;
    if (/contents\/releases\?ref=main$/.test(a)) return { data: [...files].map(([p, f]) => ({ name: p.split('/')[1], path: p, sha: f.sha })) };
    if ((m = a.match(/-X PUT .*contents\/(releases\/[\d-]+\.json)/))) { const b = input(args), sha = 's' + n++; files.set(m[1], { sha, text: Buffer.from(b.content, 'base64').toString() }); return { data: { content: { sha } } }; }
    if ((m = a.match(/contents\/(releases\/[\d-]+\.json)/))) { const f = files.get(m[1]); return { data: { sha: f.sha, content: Buffer.from(f.text).toString('base64') } }; }
    if (/teams\/.*\/members /.test(a)) return { data: members };
    if ((m = a.match(/-X POST repos\/o\/front\/pulls\/(\d)\/reviews/))) { log.push('approve ' + m[1]); prs[m[1]].reviews.push({ user: { login: me }, state: 'APPROVED', commit_id: 'h' + m[1], submitted_at: at }); return { data: { id: 1 } }; }
    if ((m = a.match(/pulls\/(\d)\/reviews/))) return { data: prs[m[1]].reviews };
    if ((m = a.match(/pulls\/(\d)\/requested_reviewers/))) { log.push(`ask ${m[1]} ${input(args).reviewers}`); prs[m[1]].requested_reviewers = [{ login: 'x' }]; return { data: {} }; }
    if ((m = a.match(/-X PUT repos\/o\/front\/pulls\/(\d)\/merge/))) {
      if (!prs[m[1]].reviews.length) return { data: { message: REFUSED, status: '405' } };
      log.push('merge ' + m[1]); Object.assign(prs[m[1]], { state: 'closed', merged: true, merge_commit_sha: 'm' + m[1], merged_at: at }); return { data: { sha: 'm' + m[1] } };
    }
    if ((m = a.match(/^api repos\/o\/front\/pulls\/(\d)$/))) return { data: prs[m[1]] };
    if (/-X GET repos\/o\/front\/pulls /.test(a)) { const base = a.match(/base=(\S+)/)[1]; return { data: Object.values(prs).filter(p => p.state === 'open' && p.base.ref === base) }; }
    if (/contents\//.test(a)) return { data: { message: 'Not Found', status: '404' } };
    return { data: {} };
  };
  fs.writeFileSync(path.join(stateDir, 'releases.json'), JSON.stringify({ source: 'o/front:cfg/releases.json', cache: { config, releaseAll, approvers: { isApprover: true, me, members, loadedAt: realNow() },
    toSign: [{ repo: 'o/front', label: 'frontend', number: 1 }], history: { items: [...files.values()].map(f => JSON.parse(f.text)) } } }));
  const from = ticks.length;
  const r = createReleases({ send: () => {}, ghJson: gh, ghGraphql: async () => ({ error: 'off' }), stateDir, away: () => true, whoami: async () => ({ github: me, clickup: null }) });
  return { r, log, prs, tick: ticks[from] };
}
const until = async (ok) => { for (let i = 0; i < 80 && !ok(); i++) await new Promise(x => setTimeout(x, 50)); };
const stopped = () => ({ running: false, status: 'stopped', id: '2026-01-01-01', rels: { '2026-01-01-01': { id: '2026-01-01-01', env: 'alpha', status: 'stopped', detail: `frontend: GitHub refused the merge (${REFUSED} (405)) — nothing after it was merged`,
  items: { frontend: { s: 'held', why: `GitHub refused the merge: ${REFUSED} (405)` } } } } });

(async () => {
  // bob signs a release alice opened: his machine never ran it, its alpha PR is approved with it
  const a = world({ me: 'bob' });
  a.r.agentApi.sign();
  await until(() => a.log.includes('approve 2'));
  assert.ok(a.log.includes('approve 1') && a.log.includes('approve 2'), a.log.join());

  // alice's alpha stopped for an approval (prod is out): bob is asked once; nothing merges; his approval carries it on
  const b = world({ me: 'alice', prodStatus: 'deployed', releaseAll: stopped() });
  b.tick(); await until(() => b.log.length);
  assert.deepStrictEqual(b.log, ['ask 2 bob']);
  skew += 61e3; b.tick(); await new Promise(x => setTimeout(x, 300));
  assert.deepStrictEqual(b.log, ['ask 2 bob']);
  b.prs[2].reviews.push({ user: { login: 'bob' }, state: 'APPROVED', submitted_at: at });
  skew += 61e3; b.tick(); await until(() => b.log.includes('merge 2'));
  assert.deepStrictEqual(b.log, ['ask 2 bob', 'merge 2']);

  // stopped on bob's machine, who signed the prod release it came with: that covers it, no one is asked
  const c = world({ me: 'bob', prodStatus: 'deployed', signedBy: [{ login: 'bob' }], releaseAll: stopped() });
  c.tick(); await until(() => c.log.includes('merge 2'));
  assert.deepStrictEqual(c.log, ['approve 2', 'merge 2']);
  // a run stopped for another reason is left alone
  const s = stopped(); s.rels['2026-01-01-01'].detail = 'Stopped by you';
  const d = world({ me: 'bob', prodStatus: 'deployed', signedBy: [{ login: 'bob' }], releaseAll: s });
  d.tick(); await new Promise(x => setTimeout(x, 300));
  assert.deepStrictEqual(d.log, []);
  console.log('releases-approval: all passed');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
