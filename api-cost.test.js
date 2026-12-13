// Run: node api-cost.test.js
const assert = require('assert');
const { priceFor, usageCost, usageTokens, parseLine, windowCosts } = require('./api-cost');

// windowCosts: one pass over old transcripts, $ per window, a response counted once even if copied
{
  const os = require('os'), fs = require('fs'), path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-win-'));
  const row = (id, ts, model) => JSON.stringify({ type: 'assistant', timestamp: ts, requestId: id, message: { id, model, usage: { output_tokens: 1e6 } } });
  const a = row('a', '2026-01-01T01:00:00Z', 'claude-opus-4-6'), b = row('b', '2026-01-01T03:00:00Z', 'claude-fable-5-1');
  fs.writeFileSync(path.join(root, 'x.jsonl'), [a, b, ''].join('\n'));
  fs.writeFileSync(path.join(root, 'resumed.jsonl'), a + '\n');
  const T = Date.parse('2026-01-01T00:00:00Z'), H = 3600000;
  windowCosts(root, [{ start: T, end: T + 2 * H, model: '' }, { start: T, end: T + 5 * H, model: '' }, { start: T, end: T + 5 * H, model: 'fable' }])
    .then(r => { assert.deepStrictEqual(r, { usd: [25, 75, 50], tok: [1e6, 2e6, 1e6] }); fs.rmSync(root, { recursive: true, force: true }); console.log('api-cost windows ok'); });
}

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

// model ids resolve to the right price row
assert.strictEqual(priceFor('claude-opus-5-5').in, 4);
assert.strictEqual(priceFor('claude-opus-5').in, 5);
assert.strictEqual(priceFor('claude-opus-4-1-20250805').in, 15);
assert.strictEqual(priceFor('claude-opus-4-20250514').in, 15);
assert.strictEqual(priceFor('claude-opus-4-8').in, 5);
assert.strictEqual(priceFor('claude-fable-5-1').read, 0.25);
assert.strictEqual(priceFor('claude-fable-5').read, 1);
assert.strictEqual(priceFor('claude-sonnet-5').in, 2);
assert.strictEqual(priceFor('claude-sonnet-4-6').in, 3);
assert.strictEqual(priceFor('claude-haiku-4-5-20251001').in, 1);
assert.strictEqual(priceFor('<synthetic>'), null);

// 1M of each token kind on Opus 5.5: 4 in + 20 out + 0.2 read + 1h write 2x4 = 32.2
near(usageCost({ input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 1e6,
  cache_creation: { ephemeral_1h_input_tokens: 1e6, ephemeral_5m_input_tokens: 0 } }, 'claude-opus-5-5'), 32.2);
// no TTL breakdown -> 5-min write rate
near(usageCost({ cache_creation_input_tokens: 1e6 }, 'claude-opus-5'), 6.25);
near(usageCost({ output_tokens: 1e6, speed: 'fast' }, 'claude-opus-5'), 50);
assert.strictEqual(usageCost({ output_tokens: 5 }, '<synthetic>'), 0);

// transcript lines
const line = JSON.stringify({ type: 'assistant', requestId: 'r1', timestamp: '2026-09-27T14:04:47.197Z',
  message: { id: 'm1', model: 'claude-opus-5-5', usage: { output_tokens: 1e6 } } });
const r = parseLine(line);
assert.strictEqual(r.k, 'm1:r1'); near(r.c, 20); assert.strictEqual(r.n, 1e6);
assert.strictEqual(usageTokens({ input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 }), 10); assert.strictEqual(r.t, Date.parse('2026-09-27T14:04:47.197Z'));
assert.strictEqual(parseLine('{"type":"user","message":{"content":"usage assistant"}}'), null);
assert.strictEqual(parseLine('not json "usage" "assistant"'), null);
console.log('api-cost ok');

// Per-file cache entries for transcripts that aged out of the window are dropped, not just their rows.
{
  const os = require('os'), fs = require('fs'), path = require('path');
  const { scanCosts, _files, KEEP_MS } = require('./api-cost');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-cost-'));
  const old = path.join(root, 'old.jsonl'), fresh = path.join(root, 'fresh.jsonl');
  fs.writeFileSync(old, line + '\n'); fs.writeFileSync(fresh, line + '\n');
  const now = Date.now();
  (async () => {
    await scanCosts(root, now);
    assert.ok(_files.has(old) && _files.has(fresh));
    const stale = new Date(now - KEEP_MS - 86400000); fs.utimesSync(old, stale, stale);
    await scanCosts(root, now);
    assert.ok(!_files.has(old), 'aged-out transcript leaves the cache');
    assert.ok(_files.has(fresh));
    fs.rmSync(root, { recursive: true, force: true });
    console.log('api-cost prune ok');
  })();
}

// scanCosts keeps its per-file cache on disk: a new run (an app restart) reads only bytes written since.
{
  const os = require('os'), fs = require('fs'), path = require('path');
  const { scanCosts, sumCost, sumTokens, _files, _resetCache } = require('./api-cost');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-cache-')), cache = path.join(root, 'cache', 'cost.json'), f = path.join(root, 'p', 's.jsonl');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const now = Date.now(), ts = new Date(now - 60000).toISOString();
  const row = (id) => JSON.stringify({ type: 'assistant', timestamp: ts, requestId: id, message: { id, model: 'claude-opus-5-5', usage: { output_tokens: 1e6 } } });
  fs.writeFileSync(f, row('a') + '\n');
  process.once('beforeExit', () => (async () => { // after the tests above (they share the module cache)
    await scanCosts(root, now, cache);
    assert.ok(fs.existsSync(cache), 'cache written');
    _files.clear(); _resetCache();
    fs.appendFileSync(f, row('b') + '\n');
    await scanCosts(root, now, cache);
    assert.strictEqual(_files.get(f).rows.length, 2, 'row a from the cache, row b read fresh');
    assert.strictEqual(sumCost(now - 3600000, now, ''), 40);
    assert.strictEqual(sumTokens(now - 3600000, now, ''), 2e6); // tokens survive the disk cache
    fs.rmSync(root, { recursive: true, force: true }); console.log('api-cost cache ok');
  })().catch(e => { console.error(e); process.exit(1); }));
}

{
  const { sidOf } = require('./api-cost');
  const id = '0f1e2d3c-1111-4222-8333-444455556666';
  assert.strictEqual(sidOf('C:\\p\\proj\\' + id + '.jsonl'), id);
  assert.strictEqual(sidOf('/p/proj/' + id + '/subagents/agent-ab12.jsonl'), id); // a subagent counts for its parent session
  assert.strictEqual(sidOf('/p/proj/other.jsonl'), '');
  console.log('api-cost sid ok');
}
