// Run: node usage-core.test.js
const assert = require('assert');
const { parseModelWeekly, parseOauthUsage, modelLabel, carryModelWeekly } = require('./usage-core');

// ── carryModelWeekly: a header-probe fetch keeps the last known per-model caps until they reset
{
  const prev = { modelWeekly: [{ model: 'fable', pct: 6, reset: 2000 }, { model: 'opus', pct: 1, reset: 500 }] };
  assert.deepStrictEqual(carryModelWeekly({ weekly: 33 }, prev, 1000).modelWeekly, [{ model: 'fable', pct: 6, reset: 2000 }]);
  const fresh = { weekly: 33, modelWeekly: [{ model: 'fable', pct: 7, reset: 2000 }] };
  assert.strictEqual(carryModelWeekly(fresh, prev, 1000).modelWeekly[0].pct, 7); // fresh data wins
  assert.strictEqual(carryModelWeekly({ weekly: 1 }, null, 1000).modelWeekly, undefined);
}

// ── appendUsageSample: every meter, >= 10 min spacing, newest always latest, 8-day window
{
  const { appendUsageSample, usageMeters, usageChartSvg } = require('./usage-core');
  const M = 60000;
  let h = appendUsageSample([], { weekly: 10, hourly: 5, modelWeekly: [{ model: 'fable', pct: 6 }] }, 0);
  assert.deepStrictEqual(h[0], { t: 0, h: 5, w: 10, 'm:fable': 6 });
  // resets ride along, so past windows can be cut where the API reset them
  assert.strictEqual(appendUsageSample([], { hourly: 1, hourlyReset: 5000 }, 0)[0]['h@'], 5000);
  h = appendUsageSample(h, { weekly: 11 }, 1 * M);        // second point always appended
  h = appendUsageSample(h, { weekly: 12 }, 2 * M);        // < 10 min after the 1st -> replaces the newest
  assert.deepStrictEqual(h.map(p => p.w), [10, 12]);
  h = appendUsageSample(h, { weekly: 13 }, 11 * M);       // >= 10 min after the 1st -> kept
  assert.deepStrictEqual(h.map(p => p.w), [10, 12, 13]);
  assert.strictEqual(appendUsageSample(h, {}, 12 * M), h); // nothing to record -> unchanged
  assert.deepStrictEqual(appendUsageSample(h, { weekly: 1 }, 61 * 86400000).map(p => p.w), [1]); // old ones pruned
  assert.deepStrictEqual(usageMeters({ hourly: 1, weekly: 2, modelWeekly: [{ model: 'fable', pct: 3 }] }).map(m => m.key), ['h', 'w', 'm:fable']);
  const svg = usageChartSvg([{ t: 1000, w: 20 }, { t: 2000, w: 40 }], 'w', 0, 7 * 86400000);
  assert.ok(svg.startsWith('<svg') && svg.includes('uc-line') && svg.includes('Mon') || svg.includes('Thu'));
  assert.ok(usageChartSvg([{ t: 1000, h: 5 }], 'h', 0, 5 * 3600000).includes(':00'));
  assert.ok(!usageChartSvg([{ t: 1000, h: 5 }], 'w', 0, 1).includes('uc-line')); // no data for that meter
}

// ── week chart: day names sit on calendar days (not on 24h slots counted from the reset hour)
{
  const { usageChartSvg } = require('./usage-core');
  const start = new Date(2026, 11, 3, 9).getTime(), end = new Date(2026, 11, 10, 9).getTime(); // Thu 09:00 → Thu 09:00
  const svg = usageChartSvg([], 'w', start, end, 280, 110);
  const x = t => (30 + (t - start) / (end - start) * 242).toFixed(1);
  assert.ok(svg.includes(`x="${x(new Date(2026, 11, 8, 12).getTime())}" y="105" text-anchor="middle" class="uc-axis">Tue<`));
  const mid = x(new Date(2026, 11, 8).getTime());
  assert.ok(svg.includes(`<line x1="${mid}" x2="${mid}"`));              // Mon | Tue boundary
  assert.strictEqual((svg.match(/>Thu</g) || []).length, 1);             // the 9h tail has no room for a name
}

// ── usageWindows: one window per reset seen, final reading each, current one last
{
  const { usageWindows } = require('./usage-core');
  const H = 3600000, S = 5 * H;
  const pts = [
    { t: 1 * H, h: 10, 'h@': 5 * H }, { t: 4 * H, h: 40, 'h@': 5 * H },   // session ending at 5h
    { t: 9 * H, h: 20, 'h@': 12 * H },                                    // session ending at 12h
  ];
  const ws = usageWindows(pts, 'h', S, 20 * H, 13 * H);                   // current one ends at 20h, no data yet
  assert.deepStrictEqual(ws.map(w => [w.end / H, w.last]), [[5, 40], [12, 20], [20, null]]);
  assert.strictEqual(usageWindows([], 'w', 7 * 86400000, 0, 1000).length, 1); // no history: just "now"
  // early reset: the week due at 100h is reset at 50h; readings after it belong to the new week only
  const D = 100 * H, er = [{ t: 10 * H, w: 60, 'w@': D, 'w$': 300 }, { t: 49 * H, w: 80, 'w@': D, 'w$': 400 }, { t: 51 * H, w: 1, 'w@': 50 * H + D, 'w$': 5 }];
  assert.deepStrictEqual(usageWindows(er, 'w', D, 50 * H + D, 60 * H).map(w => [w.end / H, w.last, w.usd]), [[100, 80, 400], [150, 1, 5]]);
}

// ── usageWindows carries each window's $; usageCapacity turns $ + % into "100% = $X"
{
  const { usageWindows, usageCapacity, stampWindowCosts } = require('./usage-core');
  const H = 3600000, S = 5 * H;
  const pts = [{ t: 1 * H, h: 10, 'h@': 5 * H }, { t: 4 * H, h: 40, 'h@': 5 * H, 'h$': 20 }];
  assert.strictEqual(usageWindows(pts, 'h', S, 0, 6 * H)[0].usd, 20);
  assert.strictEqual(usageCapacity(20, 40), 50);
  assert.strictEqual(usageCapacity(1, 4), null);    // under 10% the rounding swamps it
  assert.strictEqual(usageCapacity(null, 40), null);
  assert.strictEqual(usageCapacity(0, 40), null);     // no transcripts for it (other device / model id mismatch)
  // stamping: newest point gets the live window $, each past window's last point is backfilled once
  const hist = [{ t: 1 * H, h: 10, 'h@': 5 * H }, { t: 4 * H, h: 40, 'h@': 5 * H }, { t: 9 * H, h: 20, 'h@': 12 * H }];
  const calls = [];
  const cost = (a, b, model) => { calls.push([a / H, b / H, model]); return b / H; };
  stampWindowCosts(hist, [{ key: 'h', span: S, reset: 12 * H }], 9 * H, cost);
  assert.deepStrictEqual(hist.map(p => p['h$']), [undefined, 4, 9]);
  assert.deepStrictEqual(calls, [[7, 9, ''], [0, 4, '']]);
  calls.length = 0;
  stampWindowCosts(hist, [{ key: 'h', span: S, reset: 12 * H }], 9 * H, cost);
  assert.deepStrictEqual(calls, [[7, 9, '']]);       // the past window is not recomputed
  // past windows still missing $, for the one-time deep backfill; reset jitter of a few ms is one window
  const { pastUnstamped } = require('./usage-core');
  const ps = [{ t: 1 * H, h: 10, 'h@': 5 * H + 3 }, { t: 4 * H, h: 40, 'h@': 5 * H }, { t: 9 * H, h: 20, 'h@': 12 * H }];
  assert.deepStrictEqual(pastUnstamped(ps, 9 * H).map(w => [w.key, w.start / H, w.end / H]), [['h', 0, 4]]);
  assert.strictEqual(pastUnstamped(ps, 13 * H).length, 2); // the last window ended too (idle account)
  ps[1]['h$'] = 0; ps[1]['h#'] = 0;                  // stamped, even with $0 (nothing on this machine)
  assert.strictEqual(pastUnstamped(ps, 9 * H).length, 0);
  stampWindowCosts([{ t: 1, 'm:fable': 5, 'm:fable@': 9 }], [{ key: 'm:fable', span: 5, reset: 9 }], 1, (a, b, m) => { assert.strictEqual(m, 'fable'); return 1; });
}

// ── parseModelWeekly ──────────────────────────────────
assert.deepStrictEqual(parseModelWeekly({}), []);
assert.deepStrictEqual(parseModelWeekly(null), []);

// the whole point: a per-model weekly cap is found without naming the model
assert.deepStrictEqual(
  parseModelWeekly({ 'anthropic-ratelimit-unified-7d-fable-utilization': '0.42' }),
  [{ model: 'fable', pct: 42, reset: 0 }]);
assert.deepStrictEqual(
  parseModelWeekly({ 'anthropic-ratelimit-unified-7d-opus-utilization': '0.075' }),
  [{ model: 'opus', pct: 7.5, reset: 0 }]);

// reset pairs up with its own model, and converts s -> ms
assert.deepStrictEqual(
  parseModelWeekly({
    'anthropic-ratelimit-unified-7d-fable-utilization': '0.5',
    'anthropic-ratelimit-unified-7d-fable-reset': '1700000000',
  }),
  [{ model: 'fable', pct: 50, reset: 1700000000000 }]);

// several models come back sorted, each with its own reset
assert.deepStrictEqual(
  parseModelWeekly({
    'anthropic-ratelimit-unified-7d-opus-utilization': '0.2',
    'anthropic-ratelimit-unified-7d-fable-utilization': '0.1',
    'anthropic-ratelimit-unified-7d-opus-reset': '1700000000',
  }),
  [
    { model: 'fable', pct: 10, reset: 0 },
    { model: 'opus', pct: 20, reset: 1700000000000 },
  ]);

// the account-wide weekly header must NOT be mistaken for a per-model one
assert.deepStrictEqual(parseModelWeekly({ 'anthropic-ratelimit-unified-7d-utilization': '0.3' }), []);
// nor the 5h window
assert.deepStrictEqual(parseModelWeekly({ 'anthropic-ratelimit-unified-5h-opus-utilization': '0.3' }), []);
// unparseable values are dropped, not rendered as NaN%
assert.deepStrictEqual(parseModelWeekly({ 'anthropic-ratelimit-unified-7d-fable-utilization': 'n/a' }), []);
// header casing is not guaranteed by HTTP
assert.deepStrictEqual(
  parseModelWeekly({ 'Anthropic-RateLimit-Unified-7d-Fable-Utilization': '0.6' }),
  [{ model: 'fable', pct: 60, reset: 0 }]);

// ── modelLabel ────────────────────────────────────────
assert.strictEqual(modelLabel('fable'), 'Fable');
assert.strictEqual(modelLabel('opus'), 'Opus');
assert.strictEqual(modelLabel(''), '');
assert.strictEqual(modelLabel(undefined), '');

// ── parseOauthUsage ──────────────────────────────────
{
  const j = { five_hour: { utilization: 32.0, resets_at: '2026-09-05T20:59:59.710172+00:00' }, seven_day: { utilization: 20.0, resets_at: '2026-09-10T12:59:59.710194+00:00' },
    limits: [{ kind: 'session', percent: 32 }, { kind: 'weekly_all', percent: 20 }, { kind: 'weekly_scoped', percent: 39, resets_at: '2026-09-10T12:59:59.710419+00:00', scope: { model: { id: null, display_name: 'Fable' } } }] };
  const u = parseOauthUsage(j);
  assert.strictEqual(u.hourly, 32); assert.strictEqual(u.weekly, 20);
  assert.strictEqual(u.hourlyReset, Date.parse('2026-09-05T20:59:59.710172+00:00'));
  assert.strictEqual(u.weeklyReset, Date.parse('2026-09-10T12:59:59.710194+00:00'));
  assert.deepStrictEqual(u.modelWeekly, [{ model: 'fable', pct: 39, reset: Date.parse('2026-09-10T12:59:59.710419+00:00') }]);
}
assert.strictEqual(parseOauthUsage({ limits: [] }), null); // nothing usable: the caller falls back to headers
assert.strictEqual(parseOauthUsage(null), null);
assert.deepStrictEqual(parseOauthUsage({ five_hour: { utilization: 5 }, seven_day: null }), { hourly: 5 }); // partial answers still count
{ const u = parseOauthUsage({ seven_day: { utilization: 1 }, limits: [{ kind: 'weekly_scoped', percent: 7, scope: { model: { id: 'opus-x', display_name: null } } }] }); assert.deepStrictEqual(u.modelWeekly, [{ model: 'opus-x', pct: 7, reset: 0 }]); }

// ── parseExtraUsage: credits left past 100%, null when off
{
  const { parseExtraUsage } = require('./usage-core');
  const usd = c => ({ amount_minor: c, currency: 'USD', exponent: 2 });
  assert.strictEqual(parseExtraUsage({ spend: { enabled: false, balance: null }, extra_usage: { is_enabled: false } }), null);
  assert.deepStrictEqual(parseExtraUsage({ spend: { enabled: true, balance: usd(25000) } }), { left: 250 });
  assert.deepStrictEqual(parseExtraUsage({ spend: { enabled: true, limit: usd(10000), used: usd(4000) } }), { left: 60 });
  assert.deepStrictEqual(parseExtraUsage({ spend: { enabled: true } }), { left: null });
  assert.deepStrictEqual(parseExtraUsage({ extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1000, decimal_places: 2 } }), { left: 40 });
  assert.strictEqual(parseOauthUsage({ seven_day: { utilization: 1 }, spend: { enabled: false } }).extra, undefined);
  assert.deepStrictEqual(parseOauthUsage({ seven_day: { utilization: 1 }, spend: { enabled: true, balance: usd(100) } }).extra, { left: 1 });
}

console.log('ok — all usage-core checks passed');

// ── usageFillGradient: each slice colored by how far the running total is ahead of an even pace
{
  const { usageFillGradient } = require('./usage-core');
  const H = 3600000, span = 5 * H;
  // pace 20%/h. At 1h: 10% (behind → calm). At 2h: 45% vs 40% expected → 5 ahead → 25% red
  const g = usageFillGradient([{ t: H, h: 10 }], 'h', 0, span, 45, 2 * H);
  assert.ok(g.includes('var(--red) 0%, var(--accent)) 0.0%'), g);
  assert.ok(g.includes('var(--red) 25%'), g);
  // a fast burst that stays on pace overall is not red (idle hours used to make every burst red)
  assert.ok(usageFillGradient([{ t: 3 * H, h: 0 }], 'h', 0, span, 70, 3.5 * H).includes('var(--red) 0%'));
  // 20+ points ahead → fully red
  assert.ok(usageFillGradient([], 'h', 0, span, 60, H).includes('var(--red) 100%'));
  assert.strictEqual(usageFillGradient([], 'h', 0, span, 0, H), null);
}

// ── pickSwitchTarget: the active login nears any limit → the saved login with the most room left
{
  const { usagePeak, pickSwitchTarget } = require('./usage-core');
  assert.strictEqual(usagePeak({ hourly: 20, weekly: 40, modelWeekly: [{ model: 'fable', pct: 95 }] }), 95);
  assert.strictEqual(usagePeak(null), 0);
  const full = { hourly: 99.2, weekly: 10 }, b = { label: 'b', usage: { hourly: 50, weekly: 30 } }, c = { label: 'c', usage: { hourly: 5, weekly: 20 } };
  assert.strictEqual(pickSwitchTarget({ hourly: 98.9, weekly: 89 }, [c]), null); // room left: stay
  assert.strictEqual(pickSwitchTarget(full, [b, c]), 'c'); // most room
  assert.strictEqual(pickSwitchTarget({ hourly: 1, weekly: 99 }, [b]), 'b'); // weekly counts too
  assert.strictEqual(pickSwitchTarget(full, [{ label: 'd', usage: { hourly: 10, weekly: 99.5 } }, { label: 'e', usage: null }]), null); // nowhere better
}

// per-agent share of a meter, across login switches
{
  const { ranOnActive, agentShares, fmtShare } = require('./usage-core');
  const log = [{ t: 100, l: 'A' }, { t: 200, l: 'B' }];
  assert.strictEqual(ranOnActive(log, null, 50, 'A'), true);   // before the log: earliest login
  assert.strictEqual(ranOnActive(log, null, 150, 'A'), true);
  assert.strictEqual(ranOnActive(log, null, 250, 'A'), false); // moved to B: its spend is B's
  assert.strictEqual(ranOnActive(log, null, 250, 'B'), true);
  assert.strictEqual(ranOnActive([], 'B', 250, 'A'), false);   // no log: pinned login
  assert.strictEqual(ranOnActive([], null, 250, 'A'), true);   // unpinned, unknown: the active one
  assert.strictEqual(ranOnActive([{ t: 1, l: null }], null, 5, 'A'), true); // unsaved main login
  assert.deepStrictEqual(agentShares(new Map([['1', 3], ['2', 1], ['', 4]]), 40), { 1: 15, 2: 5, '': 20 });
  assert.deepStrictEqual(agentShares(new Map(), 40), {});
  assert.deepStrictEqual(agentShares(new Map([['1', 1]]), 0), {});
  assert.strictEqual(fmtShare(0.05), '0.05%'); assert.strictEqual(fmtShare(0.001), '<0.01%');
  assert.strictEqual(fmtShare(3.14), '3.1%'); assert.strictEqual(fmtShare(42.4), '42%');
  console.log('usage shares ok');
}

// ── tokens ride next to each window's $
{
  const { usageWindows, stampWindowCosts, pastUnstamped, applyBackfill, fmtTokens } = require('./usage-core');
  const H = 3600000, S = 5 * H;
  const hist = [{ t: 4 * H, h: 40, 'h@': 5 * H, 'h$': 20 }, { t: 9 * H, h: 20, 'h@': 12 * H }];
  stampWindowCosts(hist, [{ key: 'h', span: S, reset: 12 * H }], 9 * H, () => 7, -Infinity, () => 500);
  assert.deepStrictEqual(hist.map(p => [p['h$'], p['h#']]), [[20, 500], [7, 500]]); // a stored $ is kept, tokens filled in
  assert.strictEqual(usageWindows(hist, 'h', S, 12 * H, 9 * H)[0].tok, 500);
  // old history: $ but no tokens still goes to the backfill
  assert.strictEqual(pastUnstamped([{ t: 4 * H, h: 40, 'h@': 5 * H, 'h$': 20 }], 9 * H).length, 1);
  const w = (p) => ({ p, key: 'h' }), a = {}, b = { 'h$': 20 }, c = { 'h$': 20 };
  applyBackfill([w(a), w(b), w(c)], { usd: [1.234, 20.001, 3], tok: [10, 11, 12] });
  assert.deepStrictEqual([a, b, c], [{ 'h$': 1.23, 'h#': 10 }, { 'h$': 20, 'h#': 11 }, { 'h$': 20, 'h#': 0 }]); // c: transcripts partly deleted, tokens unknown
  assert.deepStrictEqual([950, 1500, 45200000, 1234000000].map(fmtTokens), ['950', '1.5k', '45.2M', '1.23B']);
}
