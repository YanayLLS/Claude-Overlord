// Pure helpers for parsing Anthropic rate-limit headers. Self-check: usage-core.test.js

// Per-model weekly limits arrive as anthropic-ratelimit-unified-7d-<model>-utilization.
// Matched by shape rather than by a hardcoded model name: the model tiers change
// (opus → fable → whatever is next) and a hardcoded name silently shows nothing
// the day it moves. Whatever the account actually has a weekly cap on shows up.
const MODEL_7D_RE = /^anthropic-ratelimit-unified-7d-([a-z0-9.-]+)-utilization$/i;

// Returns [{ model, pct, reset }] sorted by model, for whatever per-model weekly
// limits the headers report. reset is ms since epoch, or 0 when absent.
function parseModelWeekly(headers) {
  const h = headers || {};
  const out = [];
  for (const key of Object.keys(h)) {
    const m = key.toLowerCase().match(MODEL_7D_RE);
    if (!m) continue;
    const pct = parseFloat(h[key]);
    if (isNaN(pct)) continue;
    const resetRaw = h[`anthropic-ratelimit-unified-7d-${m[1]}-reset`];
    const resetSec = parseInt(resetRaw, 10);
    out.push({
      model: m[1],
      pct: +(pct * 100).toFixed(1),
      reset: isNaN(resetSec) ? 0 : resetSec * 1000,
    });
  }
  return out.sort((a, b) => a.model.localeCompare(b.model));
}

// The OAuth usage endpoint (what Claude Code's /usage screen reads) returns every bucket
// in one JSON: five_hour / seven_day with utilization already in percent and an ISO
// resets_at, plus a "limits" list whose weekly_scoped entries carry a per-model cap
// (scope.model.display_name, e.g. "Fable"). Returns the same shape the header probe
// produces, or null when the JSON has neither of the two main buckets.
function parseOauthUsage(json) {
  const j = json || {};
  const iso = s => { const t = Date.parse(s || ''); return isNaN(t) ? 0 : t; };
  const pct = v => (v == null || isNaN(+v)) ? null : +(+v).toFixed(1);
  const usage = {};
  const h5 = j.five_hour && pct(j.five_hour.utilization), d7 = j.seven_day && pct(j.seven_day.utilization);
  if (h5 != null) { usage.hourly = h5; const r = iso(j.five_hour.resets_at); if (r) usage.hourlyReset = r; }
  if (d7 != null) { usage.weekly = d7; const r = iso(j.seven_day.resets_at); if (r) usage.weeklyReset = r; }
  const modelWeekly = [];
  for (const l of Array.isArray(j.limits) ? j.limits : []) {
    if (!l || l.kind !== 'weekly_scoped') continue;
    const name = l.scope && l.scope.model && (l.scope.model.display_name || l.scope.model.id);
    const p = pct(l.percent); if (!name || p == null) continue;
    modelWeekly.push({ model: String(name).toLowerCase(), pct: p, reset: iso(l.resets_at) });
  }
  if (modelWeekly.length) usage.modelWeekly = modelWeekly.sort((a, b) => a.model.localeCompare(b.model));
  const extra = parseExtraUsage(j);
  if (extra) usage.extra = extra;
  return (usage.hourly != null || usage.weekly != null) ? usage : null;
}

// Extra usage (paid credits that carry on past 100%): { left } in USD, left null when uncapped/unknown.
// null when it's off. "spend" money is { amount_minor, exponent }; extra_usage is the older shape.
// ponytail: the enabled shape is a guess (only seen disabled); verify fields once an account has it on.
function parseExtraUsage(j) {
  const money = m => m && m.amount_minor != null ? m.amount_minor / 10 ** (m.exponent ?? 2) : null;
  const s = j && j.spend, e = j && j.extra_usage;
  if (s && s.enabled) {
    const bal = money(s.balance), lim = money(s.limit) ?? money(s.cap), used = money(s.used) || 0;
    return { left: bal != null ? bal : lim != null ? Math.max(0, lim - used) : null };
  }
  if (e && e.is_enabled) {
    const div = 10 ** (e.decimal_places ?? 2);
    return { left: e.monthly_limit != null ? Math.max(0, (e.monthly_limit - (e.used_credits || 0)) / div) : null };
  }
  return null;
}

// "fable" -> "Fable" for the row label. Model ids are lowercase in headers.
function modelLabel(model) {
  const s = String(model || '');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

// The header fallback only sees the probed model's buckets, so a fetch that took it drops the
// per-model caps it can't see. Keep the last known ones until their reset passes.
function carryModelWeekly(next, prev, now) {
  if (!next || (next.modelWeekly && next.modelWeekly.length)) return next;
  const kept = ((prev && prev.modelWeekly) || []).filter(m => !m.reset || m.reset > now);
  if (kept.length) next.modelWeekly = kept;
  return next;
}

// ── Usage history: every meter's % per sample, one sample per 10 min, 60 days kept ──
const USAGE_SAMPLE_MS = 10 * 60000;
const USAGE_KEEP_MS = 60 * 86400000;
// Meter keys: 'h' session, 'w' week, 'm:<model>' a per-model weekly cap. '<key>@' holds that
// meter's reset time, so past sessions/weeks can be cut exactly where the API reset them.
function usageSample(usage, now) {
  const p = { t: now };
  for (const m of usageMeters(usage)) { p[m.key] = m.pct; if (m.reset) p[m.key + '@'] = m.reset; }
  return p;
}
// The newest sample always carries the latest reading; older ones stay >= 10 min apart.
function appendUsageSample(hist, usage, now) {
  if (!usage || (usage.hourly == null && usage.weekly == null)) return hist;
  const pts = (hist || []).filter(p => p.t > now - USAGE_KEEP_MS);
  const point = usageSample(usage, now);
  if (pts.length >= 2 && now - pts[pts.length - 2].t < USAGE_SAMPLE_MS) pts[pts.length - 1] = point;
  else pts.push(point);
  return pts;
}

// The meters a usage reading has, each with its reset window, so any of them can be charted.
const H5 = 5 * 3600000, D7 = 7 * 86400000;
function usageMeters(usage) {
  if (!usage) return [];
  const out = [];
  if (usage.hourly != null) out.push({ key: 'h', label: 'Session', pct: usage.hourly, reset: usage.hourlyReset || 0, span: H5 });
  if (usage.weekly != null) out.push({ key: 'w', label: 'Week', pct: usage.weekly, reset: usage.weeklyReset || 0, span: D7 });
  for (const m of usage.modelWeekly || []) out.push({ key: 'm:' + m.model, label: modelLabel(m.model), pct: m.pct, reset: m.reset || usage.weeklyReset || 0, span: D7 });
  return out;
}

// A meter's windows, oldest first: one per reset time seen in the history, plus the current
// one. Each is { start, end, last } where last is the final reading inside it (null if none).
function usageWindows(points, key, span, currentReset, now) {
  const ends = new Set();
  for (const p of points || []) if (p[key + '@']) ends.add(Math.round(p[key + '@'] / 60000) * 60000);
  const cur = currentReset > now ? Math.round(currentReset / 60000) * 60000 : now;
  ends.add(cur);
  return [...ends].sort((a, b) => a - b).filter(e => e <= cur).map(end => {
    const start = end - span;
    let last = null, usd = null, tok = null;
    // A reading belongs to the window its own reset names, so after an early (mid-week) reset the
    // old window ends at its last reading instead of picking up the new window's. No reset stored: by time.
    for (const p of points || []) {
      if (p[key] == null || !(p[key + '@'] ? Math.round(p[key + '@'] / 60000) * 60000 === end : p.t > start && p.t <= end)) continue;
      last = p[key]; usd = p[key + '$'] ?? null; tok = p[key + '#'] ?? null;
    }
    return { start, end, last, usd, tok };
  }).filter((w, i, all) => w.last != null || i === all.length - 1);
}

// What a full 100% of a window is worth at API prices, from what it cost to reach pct.
// The point of it: two weeks both "at 100%" can be different sizes, and this shows it.
// ponytail: counts this machine's transcripts only, every login's; use elsewhere, or two logins at once, skews it.
// Upgrade path: drop transcripts of agents pinned to another login (main.js agentAccountEnv).
function usageCapacity(usd, pct) {
  return !(usd > 0) || !(pct >= 10) ? null : usd / pct * 100;
}

// The fullest meter of a reading (session, week or a per-model cap), 0 when none.
function usagePeak(usage) { return Math.max(0, ...usageMeters(usage).map(m => m.pct)); }
// Auto-switch: once the active login's fullest meter reaches `at`%, the saved login with the most
// room left (its fullest meter lowest, and under `at`); null = stay put.
function pickSwitchTarget(active, others, at = 99) {
  if (usagePeak(active) < at) return null;
  let best = null;
  for (const o of others) { const p = o.usage ? usagePeak(o.usage) : 100; if (p < at && (!best || p < best.p)) best = { label: o.label, p }; }
  return best ? best.label : null;
}

// Ended windows (reset <= now; an idle account's last week counts too) whose last history point has no '<key>$' or '<key>#' (tokens) yet: [{ p, key, start, end, model }].
// Grouped by reset rounded to the minute, as usageWindows does (resets_at jitters by milliseconds).
function pastUnstamped(points, now) {
  const out = [];
  if (!points || !points.length) return out;
  const keys = new Set();
  for (const p of points) for (const k in p) if (k !== 't' && !/[@$#]$/.test(k)) keys.add(k);
  for (const key of keys) {
    const span = key === 'h' ? H5 : D7, model = key.startsWith('m:') ? key.slice(2) : '';
    const round = r => Math.round(r / 60000);
    const lastOf = new Map();
    for (const p of points) if (p[key] != null && p[key + '@'] && p[key + '@'] <= now) lastOf.set(round(p[key + '@']), p);
    for (const p of lastOf.values()) if (p[key + '$'] == null || p[key + '#'] == null) out.push({ p, key, start: p[key + '@'] - span, end: p.t, model });
  }
  return out;
}

// Writes '<key>$' and '<key>#' (the window's $ and tokens so far) onto history points: the newest point always, and the
// last point of each past window once. costFn / tokFn(start, end, model) read the transcripts, so
// windows that started before `since` (older than the scanned transcripts) are left for the backfill.
function stampWindowCosts(points, meters, now, costFn, since = -Infinity, tokFn) {
  if (!points || !points.length) return;
  const newest = points[points.length - 1];
  for (const m of meters) {
    if (newest[m.key] == null) continue;
    const start = (m.reset > now ? m.reset : now) - m.span, model = m.key.startsWith('m:') ? m.key.slice(2) : '';
    newest[m.key + '$'] = costFn(start, now, model);
    if (tokFn) newest[m.key + '#'] = tokFn(start, now, model);
  }
  for (const w of pastUnstamped(points, now)) {
    if (w.start < since) continue;
    if (w.p[w.key + '$'] == null) w.p[w.key + '$'] = costFn(w.start, w.end, w.model);
    if (tokFn && w.p[w.key + '#'] == null) w.p[w.key + '#'] = tokFn(w.start, w.end, w.model);
  }
}

// Stamps the deep backfill's result ({ usd, tok } per window of pastUnstamped). A stored $ stays. When the transcripts
// now add up to less than it (old ones deleted since), their token count is partial: stamped 0 = unknown.
function applyBackfill(wins, { usd, tok }) {
  wins.forEach((w, i) => {
    const had = w.p[w.key + '$'];
    if (had == null) w.p[w.key + '$'] = +usd[i].toFixed(2);
    w.p[w.key + '#'] = had != null && usd[i] < had * 0.95 ? 0 : tok[i];
  });
}

// 950, 1.5k, 45.2M, 1.23B
function fmtTokens(n) { return n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n); }

// SVG of one meter's % across its window [start, end]: line + area, a dashed "on pace"
// diagonal, time ticks (hours for a session, weekdays for a week), a dot on the latest reading.
function usageChartSvg(points, key, start, end, W = 280, H = 110) {
  const L = 30, R = 8, T = 8, B = 18, pw = W - L - R, ph = H - T - B;
  const x = t => L + ((t - start) / (end - start)) * pw;
  const y = v => T + ph - (Math.min(v, 100) / 100) * ph;
  const f = n => n.toFixed(1);
  let s = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Usage over this window">`;
  for (const v of [0, 50, 100]) {
    s += `<line x1="${L}" x2="${L + pw}" y1="${f(y(v))}" y2="${f(y(v))}" class="uc-grid"/>`
      + `<text x="${L - 5}" y="${f(y(v) + 3)}" text-anchor="end" class="uc-axis">${v}%</text>`;
  }
  if (end - start > 86400000) {
    const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    // Calendar days, split at midnight: the window itself starts at the reset hour.
    for (let t = start, next; t < end; t = next) {
      const d = new Date(t);
      next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      const stop = Math.min(next, end);
      if (next < end) s += `<line x1="${f(x(next))}" x2="${f(x(next))}" y1="${T}" y2="${T + ph}" class="uc-grid"/>`;
      if (stop - t >= 43200000) s += `<text x="${f(x((t + stop) / 2))}" y="${H - 5}" text-anchor="middle" class="uc-axis">${DAYS[d.getDay()]}</text>`;
    }
  } else {
    for (let t = Math.ceil(start / 3600000) * 3600000; t < end; t += 3600000) {
      s += `<text x="${f(x(t))}" y="${H - 5}" text-anchor="middle" class="uc-axis">${String(new Date(t).getHours()).padStart(2, '0')}:00</text>`;
    }
  }
  s += `<line x1="${f(x(start))}" y1="${f(y(0))}" x2="${f(x(end))}" y2="${f(y(100))}" class="uc-pace"/>`;
  const pts = (points || []).filter(p => p.t >= start && p.t <= end && p[key] != null);
  if (pts.length) {
    const line = pts.map(p => `${f(x(p.t))},${f(y(p[key]))}`).join(' L');
    s += `<path d="M${f(x(pts[0].t))},${f(y(0))} L${line} L${f(x(pts[pts.length - 1].t))},${f(y(0))} Z" class="uc-area"/>`;
    s += `<path d="M${line}" class="uc-line"/>`;
  }
  return s + '</svg>';
}

// Fill gradient for one meter's bar: each slice of the used % is colored by how fast it was used,
// accent at (or under) an even pace across the window, linearly redder up to 3x pace and beyond.
function usageFillGradient(points, key, start, end, pct, now) {
  if (!(pct > 0)) return null;
  const pts = (points || []).filter(p => p.t > start && p.t < now && p[key] != null && p[key] <= pct).map(p => ({ t: p.t, v: p[key] }));
  pts.unshift({ t: start, v: 0 }); pts.push({ t: now, v: pct });
  const pace = 100 / (end - start), stops = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], dv = b.v - a.v;
    if (dv <= 0 || b.t <= a.t) continue;
    // Heat = how far the running total is ahead of an even pace at that moment (20 points ahead → fully red).
    // Not the slice's burn rate: idle hours are skipped, so every working hour looked like 3x pace.
    const heat = Math.round(Math.max(0, Math.min(1, (b.v - (b.t - start) * pace) / 20)) * 100);
    const c = `color-mix(in srgb, var(--red) ${heat}%, var(--accent))`;
    stops.push(`${c} ${(a.v / pct * 100).toFixed(1)}%`, `${c} ${(b.v / pct * 100).toFixed(1)}%`);
  }
  return stops.length ? `linear-gradient(90deg, ${stops.join(', ')})` : null;
}

// Did an agent's claude run on the active login at time t? runLog = [{ t, l }]: the login each start ran on
// (l null = the unsaved main login, which counts as active). Before its first entry it ran on the earliest one,
// and an agent with no log yet on its pinned login. An agent that switched logins mid-way splits cleanly at t.
function ranOnActive(runLog, pinned, t, active) {
  let l = runLog && runLog.length ? runLog[0].l : (pinned || null);
  for (const e of runLog || []) { if (e.t <= t) l = e.l; else break; }
  return l == null || l === active;
}

// One meter's pct split by $ share: { [agentId]: pct, '': what no agent of ours ran }. by = Map agentId -> $.
// Shares of the whole window's $ times its pct, not per-poll deltas: a delta of 0.05 would round away at 0.1 resolution.
function agentShares(by, pct) {
  let tot = 0; for (const v of by.values()) tot += v;
  const out = {};
  if (!(tot > 0) || !(pct > 0)) return out;
  for (const [k, v] of by) if (v > 0) out[k] = +(pct * v / tot).toFixed(3);
  return out;
}

// "0.05%" for a tiny share, "<0.01%" under that, whole numbers once it is big.
function fmtShare(v) { return v < 0.005 ? '<0.01%' : v < 1 ? v.toFixed(2) + '%' : v < 10 ? v.toFixed(1) + '%' : Math.round(v) + '%'; }

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { usagePeak, pickSwitchTarget, parseModelWeekly, parseOauthUsage, parseExtraUsage, modelLabel, carryModelWeekly, appendUsageSample, usageMeters, usageWindows, usageCapacity, pastUnstamped, stampWindowCosts, applyBackfill, fmtTokens, usageChartSvg, usageFillGradient, ranOnActive, agentShares, fmtShare, MODEL_7D_RE };
}
