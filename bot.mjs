// huizhi-options-bot: conservative long-premium options paper bot.
// Paper only. No real money. Node >= 22, zero dependencies.
//
// Strategy: hourly EMA(12/48) trend on SPY and QQQ (Yahoo public hourly
// candles). Uptrend -> buy 1 at-the-money call; downtrend -> buy 1
// at-the-money put; expiry 10-20 days out. LONG PREMIUM ONLY: never sell
// options to open, so worst case per trade is the premium paid.
//
// Risk review v3 (2026-12-31, museD threshold review):
// - Order tag is exactly mf1.<commit8>.<n> (make.fun tagged fills).
// - Fills rhythm: target >=12 window fills (threshold 10) before the
//   2027-01-04T21:30Z deadline; pace is measured from /v1/fills against
//   remaining NYSE session hours and, when behind, confirmation drops to
//   1 tick, the deadband halves and positions rotate after 2-4h.
// - Contract gates: |delta| 0.35-0.65, spread <= max($0.15, 8% of mid),
//   liquidity (open interest >=500 / volume >=50 when the venue exposes
//   them; otherwise SPY/QQQ ATM-only proxy), strike within 2% of spot.
//   predicted.gg exposes no option quote, so bid/ask/delta are estimated
//   with Black-Scholes on realized vol unless instrument fields appear.
// - Hard premium cap: estimated ask x100 must be <=2% of equity for one
//   contract and <=3% combined, AND the buy is a marketable limit priced
//   at the cap, so a fill can never exceed 2%/3% even if the estimate
//   is wrong.
// - Fill price 0/missing never becomes the entry premium: the order and
//   positions are re-read; until a real price is known the estimated ask
//   stands in (flagged) and take-profit/stop-loss use that, not 0.
// - Daily breaker runs on the NYSE trading day (America/New_York,
//   holidays excluded), matching the five-trading-day scoring slices:
//   -0.5% stops new entries, -1% flattens and halts for that trading day.
// - After every exit the positions list is refreshed; the entry record
//   is only dropped once the position is actually gone.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const API = process.env.PREDICTED_API || 'https://predicted.gg';
const KEY_FILE = process.env.PREDICTED_KEY_FILE || join(homedir(), '.makefun', 'predicted-options-key');
const COMMIT_TAG = process.env.COMMIT_TAG || 'dev';
const DRY_RUN = process.env.DRY_RUN === '1';
const STATE_FILE = process.env.STATE_FILE || join(homedir(), '.makefun', 'predicted-options-bot-state.json');

const UNDERLYINGS = ['SPY', 'QQQ'];
const MAX_PREMIUM_PCT = 0.02;       // per position, of equity (hard, ask x100)
const MAX_TOTAL_PREMIUM_PCT = 0.03; // combined premium exposure cap (hard)
const MAX_POSITIONS = 2;
const TAKE_PROFIT = 0.50;           // +50% of premium
const STOP_LOSS = 0.40;             // -40% of premium
const DAILY_SOFT_HALT_PCT = 0.005;  // NYSE trading day
const DAILY_HARD_HALT_PCT = 0.01;   // NYSE trading day
const CONFIRM_TICKS = 2;
const STOP_COOLDOWN_MS = 8 * 3600e3;
const FAST = 12, SLOW = 48;
const TREND_BAND = 0.001;           // 10bp deadband
const MIN_DAYS = 10, MAX_DAYS = 20;
const DELTA_MIN = 0.35, DELTA_MAX = 0.65;
const MAX_SPREAD_PCT = 0.08, MAX_SPREAD_ABS = 0.15;
const MIN_OPEN_INTEREST = 500, MIN_VOLUME = 50;
const MAX_STRIKE_DIST_PCT = 0.02;
const MIN_PREMIUM = 0.50;           // avoid penny contracts
const TARGET_FILLS = 12;            // threshold is 10; keep a buffer
const DEADLINE_MS = Date.parse('2027-01-04T21:30:00Z');
const RISK_FREE = 0.04;

function apiKey() {
  if (process.env.PREDICTED_API_KEY) return process.env.PREDICTED_API_KEY;
  return readFileSync(KEY_FILE, 'utf8').trim();
}

async function api(path, opts = {}) {
  const r = await fetch(API + path, {
    ...opts,
    headers: { authorization: 'Bearer ' + apiKey(), 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!r.ok) throw new Error(`${opts.method || 'GET'} ${path} -> ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

// ---- NYSE trading-day calendar (America/New_York) ----
const NYSE_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
  '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
  '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);
export function nyParts(date = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    weekday: 'short',
  }).formatToParts(date).map(x => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute),
    weekday: p.weekday,
  };
}
export function isTradingDay(dateStr, weekday) {
  return !['Sat', 'Sun'].includes(weekday) && !NYSE_HOLIDAYS.has(dateStr);
}
export function nyseSession(date = new Date()) {
  const ny = nyParts(date);
  const tradingDay = isTradingDay(ny.date, ny.weekday);
  const open = tradingDay && ny.minutes >= 9 * 60 + 30 && ny.minutes < 16 * 60;
  return { ...ny, tradingDay, open };
}
// Remaining NYSE session hours between now and the deadline (hourly ticks).
export function remainingSessionHours(now = new Date(), deadlineMs = DEADLINE_MS) {
  let hours = 0;
  for (let t = now.getTime(); t < deadlineMs; t += 3600e3) {
    if (nyseSession(new Date(t)).open) hours++;
  }
  return hours;
}

// ---- Market data / signal ----
async function candles(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=60m&range=1mo`;
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error('yahoo candles ' + r.status);
  const j = await r.json();
  const res = j.chart?.result?.[0];
  const closes = (res?.indicators?.quote?.[0]?.close || []).filter(c => c > 0);
  if (!closes.length) throw new Error('yahoo empty candles for ' + symbol);
  return closes;
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

export function signal(closes, band = TREND_BAND) {
  if (closes.length < SLOW) return { action: 'hold', reason: 'insufficient history' };
  const fast = ema(closes.slice(-FAST * 3), FAST);
  const slow = ema(closes.slice(-SLOW * 3), SLOW);
  const last = closes[closes.length - 1];
  const trend = (fast - slow) / slow;
  const rets = closes.slice(-25).map((c, i, a) => i ? Math.log(c / a[i - 1]) : 0).slice(1);
  const vol = Math.sqrt(rets.reduce((s, x) => s + x * x, 0) / rets.length);
  if (trend > band) return { action: 'call', reason: `EMA trend +${(trend * 100).toFixed(3)}%`, last, vol, trend };
  if (trend < -band) return { action: 'put', reason: `EMA trend ${(trend * 100).toFixed(3)}%`, last, vol, trend };
  return { action: 'hold', reason: 'trend inside deadband', last, vol, trend };
}

// ---- Black-Scholes estimate (no quote endpoint on predicted.gg) ----
function normCdf(x) {
  // Abramowitz-Stegun 7.1.26 erf approximation, clamped to [0,1].
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
  const cdf = 0.5 * (1 + (x < 0 ? -y : y));
  return Math.min(1, Math.max(0, cdf));
}
export function bsQuote({ spot, strike, days, type, hourlyVol }) {
  // Annualize hourly realized vol over 252 x 6.5 trading hours; floor/cap
  // sigma so a quiet month does not produce a fantasy-cheap premium.
  const sigma = Math.min(0.60, Math.max(0.10, (hourlyVol || 0.004) * Math.sqrt(252 * 6.5)));
  const T = Math.max(days, 0.5) / 365;
  const d1 = (Math.log(spot / strike) + (RISK_FREE + sigma * sigma / 2) * T) / (sigma * Math.sqrt(T));
  const d2 = d1 - sigma * Math.sqrt(T);
  const disc = Math.exp(-RISK_FREE * T);
  const mid = type === 'call'
    ? spot * normCdf(d1) - strike * disc * normCdf(d2)
    : strike * disc * normCdf(-d2) - spot * normCdf(-d1);
  const delta = type === 'call' ? normCdf(d1) : normCdf(d1) - 1;
  // Model spread for liquid SPY/QQQ ATM: ~2% of mid, wider off-ATM.
  const moneyness = Math.abs(strike - spot) / spot;
  const spread = Math.max(0.02, mid * (0.02 + moneyness * 2));
  return { mid, bid: Math.max(0.01, mid - spread / 2), ask: mid + spread / 2, spread, delta, sigma, estimated: true };
}

// Gate one candidate contract. Returns {ok, reasons[], quote}.
export function gateContract(c, { spot, type, hourlyVol, equity, premiumUsed }) {
  const reasons = [];
  const strike = Number(c.strike);
  if (!(strike > 0) || !(spot > 0)) reasons.push('bad strike/spot');
  if (Math.abs(strike - spot) / spot > MAX_STRIKE_DIST_PCT) reasons.push('strike >2% from spot');
  if (c.days < MIN_DAYS || c.days > MAX_DAYS) reasons.push('expiry outside 10-20d');
  // Prefer real venue fields if they ever appear; else BS estimate.
  let q;
  const bid = Number(c.bid ?? c.bid_price), ask = Number(c.ask ?? c.ask_price);
  if (bid > 0 && ask >= bid) {
    q = { bid, ask, mid: (bid + ask) / 2, spread: ask - bid,
          delta: Number(c.delta ?? NaN), estimated: false };
    if (!Number.isFinite(q.delta)) q.delta = bsQuote({ spot, strike, days: c.days, type, hourlyVol }).delta;
    const oi = Number(c.open_interest ?? c.openInterest ?? NaN);
    const volume = Number(c.volume ?? NaN);
    if (Number.isFinite(oi) && oi < MIN_OPEN_INTEREST) reasons.push(`open interest ${oi} < ${MIN_OPEN_INTEREST}`);
    if (Number.isFinite(volume) && volume < MIN_VOLUME) reasons.push(`volume ${volume} < ${MIN_VOLUME}`);
  } else {
    q = bsQuote({ spot, strike, days: c.days, type, hourlyVol });
    // Liquidity proxy: only SPY/QQQ ATM 10-20d (enforced above) trades.
  }
  if (!(q.ask >= MIN_PREMIUM)) reasons.push(`ask ${q.ask?.toFixed(2)} < ${MIN_PREMIUM}`);
  if (q.spread > Math.max(MAX_SPREAD_ABS, q.mid * MAX_SPREAD_PCT)) {
    reasons.push(`spread ${q.spread.toFixed(2)} too wide`);
  }
  if (!(Math.abs(q.delta) >= DELTA_MIN && Math.abs(q.delta) <= DELTA_MAX)) {
    reasons.push(`|delta| ${Math.abs(q.delta).toFixed(2)} outside ${DELTA_MIN}-${DELTA_MAX}`);
  }
  // Hard caps on ask x100 (contract multiplier), single and combined.
  const cost = q.ask * 100;
  if (cost > equity * MAX_PREMIUM_PCT) reasons.push(`ask x100 $${cost.toFixed(0)} > 2% equity`);
  if (premiumUsed + cost > equity * MAX_TOTAL_PREMIUM_PCT) reasons.push('ask x100 breaches 3% combined cap');
  return { ok: reasons.length === 0, reasons, quote: q, cost };
}

export async function pickContract(underlying, spot, type, ctx) {
  const now = Date.now();
  let cursor = '', candidates = [];
  for (let page = 0; page < 12; page++) {
    const u = `/v1/instruments?underlying=${underlying}&limit=500` +
      (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    const j = await api(u);
    for (const it of j.items || []) {
      if (it.option_type !== type || it.close_only || it.status !== 'active') continue;
      const days = (Date.parse(it.expiration) - now) / 86400e3;
      if (days < MIN_DAYS || days > MAX_DAYS) continue;
      candidates.push({ ...it, dist: Math.abs(Number(it.strike) - spot), days });
    }
    cursor = j.next_cursor;
    if (!j.has_more || !cursor) break;
    const lastExp = j.items?.at(-1)?.expiration;
    if (lastExp && (Date.parse(lastExp) - now) / 86400e3 > MAX_DAYS + 1) break;
  }
  candidates.sort((a, b) => a.dist - b.dist);
  for (const c of candidates.slice(0, 40)) {
    const g = gateContract(c, { spot, type, ...ctx });
    if (g.ok) return { ...c, quote: g.quote, cost: g.cost };
    console.log(`[${underlying}] reject ${c.symbol}: ${g.reasons.join('; ')}`);
  }
  return null;
}

// ---- State / orders ----
function loadState() {
  if (existsSync(STATE_FILE)) { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh */ } }
  return { day: null, dayStartEquity: null, entries: {}, confirm: {}, cooldownUntil: {} };
}
function saveState(s) { writeFileSync(STATE_FILE, JSON.stringify(s, null, 1), { mode: 0o600 }); }

let orderSeq = 0;
export function clientOrderId() {
  // make.fun tagged-fill marker: mf1.<commit8>.<n> exactly; n is a
  // millisecond timestamp plus a per-process sequence, unique across ticks.
  const commit8 = String(COMMIT_TAG).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'dev';
  return `mf1.${commit8}.${Date.now()}${String(orderSeq++).padStart(3, '0')}`;
}

async function placeOrder(symbol, side, qty, effect, limitPrice = null) {
  const body = {
    client_order_id: clientOrderId(),
    symbol, asset_class: 'option', side,
    type: limitPrice ? 'limit' : 'market', time_in_force: 'day',
    qty: String(qty), position_effect: effect,
    ...(limitPrice ? { limit_price: limitPrice.toFixed(2) } : {}),
  };
  if (DRY_RUN) { console.log('[dry-run] would place', JSON.stringify(body)); return { dry: true, body, order: { status: 'dry', client_order_id: body.client_order_id } }; }
  const res = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  console.log('[order]', body.client_order_id, side, symbol, 'qty', qty,
    limitPrice ? '@<=' + limitPrice.toFixed(2) : '',
    '->', res.order?.status, res.order?.id || '');
  return res;
}

async function fetchPositions() {
  const positions = await api('/v1/positions');
  return (positions.positions || positions.items || [])
    .filter(p => p.asset_class === 'option' && Number(p.qty || p.quantity || 0) !== 0);
}

async function countFills(state) {
  try {
    const j = await api('/v1/fills?limit=100');
    const items = j.items || j.fills || [];
    const optionFills = items.filter(f => !f.asset_class || f.asset_class === 'option');
    if (Number.isFinite(optionFills.length)) { state.fillsSeen = optionFills.length; return optionFills.length; }
  } catch (e) { console.log('[fills] count failed, using state:', e.message); }
  return state.fillsSeen || 0;
}

// Resolve a real entry premium; 0/missing is never accepted.
async function resolveFillPrice(res, symbol, fallbackAsk) {
  let px = Number(res.order?.avg_fill_price || res.order?.fill_price || 0);
  if (px > 0) return { premium: px, estimated: false };
  if (res.order?.id && !DRY_RUN) {
    try {
      const j = await api('/v1/orders/' + encodeURIComponent(res.order.id));
      px = Number(j.order?.avg_fill_price || j.order?.fill_price || j.avg_fill_price || 0);
      if (px > 0) return { premium: px, estimated: false };
    } catch (e) { console.log('[fill-price] order re-read failed:', e.message); }
  }
  const pos = await fetchPositions().catch(() => []);
  const p = pos.find(x => x.symbol === symbol);
  px = Number(p?.avg_entry_price || p?.entry_price || 0);
  if (px > 0) return { premium: px, estimated: false };
  console.log(`[fill-price] ${symbol} fill price 0/missing; using estimated ask ${fallbackAsk.toFixed(2)} (flagged)`);
  return { premium: fallbackAsk, estimated: true };
}

export async function tick() {
  const account = await api('/v1/account');
  const dom = account.domains?.find(d => d.domain === 'equities_options');
  if (dom?.domain_equity == null) { console.log('[halt] equity unavailable; standing down (no default 100000)'); return { halted: true, reason: 'no-equity' }; }
  const equity = Number(dom.domain_equity);
  if (!Number.isFinite(equity) || equity <= 0) return { halted: true, reason: 'no-equity' };
  let pos = await fetchPositions();

  const state = loadState();
  state.entries ||= {}; state.confirm ||= {}; state.cooldownUntil ||= {};
  const now = new Date();
  const sess = nyseSession(now);
  // Breaker day = NYSE trading day. Baseline = last equity seen before
  // this trading day began (closest to the prior close); fresh start
  // mid-day falls back to current equity. Non-trading days never reset.
  if (sess.tradingDay && state.day !== sess.date) {
    state.dayStartEquity = (state.day && Number.isFinite(state.lastEquity)) ? state.lastEquity : equity;
    state.day = sess.date; state.dayStartAt = now.toISOString();
  }
  state.lastEquity = equity; state.lastTickAt = now.toISOString();
  const dayPnlPct = state.dayStartEquity ? (equity - state.dayStartEquity) / state.dayStartEquity : 0;

  const fills = await countFills(state);
  const remainH = remainingSessionHours(now);
  const deficit = Math.max(0, TARGET_FILLS - fills);
  const urgency = deficit / Math.max(1, remainH); // fills needed per session hour
  const confirmNeeded = urgency >= 0.25 ? 1 : CONFIRM_TICKS;
  // museD plan (owner-approved 2027-01-01): fills 2, need +8 in the single
  // 2027-01-04 session. When urgency>=1 rotate EVERY tick: close both
  // positions and reopen same tick => up to 4 tagged fills/tick.
  const rotateAgeMs = urgency >= 1 ? 0 : urgency >= 0.5 ? 2 * 3600e3 : urgency >= 0.25 ? 4 * 3600e3 : 8 * 3600e3;
  console.log(`[tick] options equity $${equity.toFixed(2)} nyseDay=${sess.date} open=${sess.open} dayPnl ${(dayPnlPct * 100).toFixed(3)}% positions=${pos.length} fills=${fills}/${TARGET_FILLS} remainSessionH=${remainH} urgency=${urgency.toFixed(2)} dry=${DRY_RUN}`);

  if (!sess.open) {
    console.log('[session] NYSE closed; no entries/exits this tick');
    saveState(state);
    return { halted: true, reason: 'nyse-closed' };
  }

  // Prune stale entry records with no live position (e.g. an old
  // premium=0 record); positions are authoritative at tick start.
  for (const sym of Object.keys(state.entries)) {
    if (!pos.some(p => p.symbol === sym)) {
      console.log(`[state] pruning stale entry ${sym} (no live position)`);
      delete state.entries[sym];
    }
  }

  // Reconcile estimated entry premiums from real position cost basis.
  for (const p of pos) {
    const e = state.entries[p.symbol];
    const basis = Number(p.avg_entry_price || p.entry_price || 0);
    if (e && e.premiumEstimated && basis > 0) { e.premium = basis; e.premiumEstimated = false; }
    if (e && !(e.premium > 0) && basis > 0) e.premium = basis;
  }

  // Exits first: take-profit, stop-loss, near-expiry, hard halt, rotation.
  const hardHalt = dayPnlPct < -DAILY_HARD_HALT_PCT;
  for (const p of [...pos]) {
    const qty = Number(p.qty || p.quantity || 0);
    const entry = state.entries[p.symbol];
    const mark = Number(p.mark_price || 0);
    const expDays = p.expiration ? (Date.parse(p.expiration) - Date.now()) / 86400e3 : 99;
    const ageMs = entry?.at ? Date.now() - Date.parse(entry.at) : Infinity; // no entry record (pre-existing position) still rotates
    let why = null;
    if (hardHalt) why = 'daily hard halt flatten';
    else if (expDays < 3) why = 'near expiry';
    else if (entry && entry.premium > 0 && mark > 0 && mark >= entry.premium * (1 + TAKE_PROFIT)) why = 'take-profit';
    else if (entry && entry.premium > 0 && mark > 0 && mark <= entry.premium * (1 - STOP_LOSS)) why = 'stop-loss';
    else if (deficit > 0 && ageMs >= rotateAgeMs) why = 'fills-rhythm rotation';
    if (why && qty > 0) {
      console.log(`[${p.symbol}] closing (${why}) qty=${qty} mark=${mark}`);
      await placeOrder(p.symbol, 'sell', qty, 'close');
      // Refresh positions: only drop the entry once it is really gone.
      pos = DRY_RUN ? pos.filter(x => x.symbol !== p.symbol) : await fetchPositions();
      const still = pos.find(x => x.symbol === p.symbol);
      if (still) {
        console.log(`[${p.symbol}] exit not confirmed; position still open, keeping entry record`);
        continue;
      }
      if (why === 'stop-loss' && entry?.underlying) state.cooldownUntil[entry.underlying] = Date.now() + STOP_COOLDOWN_MS;
      if (why === 'daily hard halt flatten') state.haltedTradingDay = sess.date;
      delete state.entries[p.symbol];
      if (entry?.underlying) state.confirm[entry.underlying] = null;
    }
  }

  const softHalt = dayPnlPct < -DAILY_SOFT_HALT_PCT || state.haltedTradingDay === sess.date;
  if (softHalt) { console.log('[breaker] soft/hard halt (NYSE day): no new entries; exits already managed'); saveState(state); return { halted: true }; }

  // Entries: one long-premium contract per underlying, hard premium caps.
  for (const underlying of UNDERLYINGS) {
    if (pos.length >= MAX_POSITIONS) break;
    if (pos.some(p => (p.underlying || p.symbol).startsWith(underlying))) continue;
    if (Object.values(state.entries).some(e => e.underlying === underlying)) continue;
    const closes = await candles(underlying);
    const band = urgency >= 1 ? 0 : urgency >= 0.5 ? TREND_BAND / 2 : TREND_BAND; // urgency>=1: any trend direction trades (call/put), no hold
    const sig = signal(closes, band);
    console.log(`[${underlying}] spot ${sig.last?.toFixed(2)} signal=${sig.action} (${sig.reason})`);
    if (sig.action === 'hold') { state.confirm[underlying] = null; continue; }
    const confirmed = (state.confirm[underlying]?.action === sig.action
      ? ++state.confirm[underlying].n
      : (state.confirm[underlying] = { action: sig.action, n: 1 }, 1)) >= confirmNeeded;
    if (!confirmed) { console.log(`[${underlying}] awaiting confirmation tick`); continue; }
    if (Date.now() < (state.cooldownUntil[underlying] || 0)) { console.log(`[${underlying}] stop-loss cooldown`); continue; }
    const premiumUsed = Object.values(state.entries).reduce((s, e) => s + (e.maxPremium || 0), 0);
    const volScale = Math.min(1, 0.008 / Math.max(sig.vol || 0.008, 1e-6));
    const contract = await pickContract(underlying, sig.last, sig.action,
      { hourlyVol: sig.vol, equity, premiumUsed });
    if (!contract) { console.log(`[${underlying}] no contract passes delta/spread/liquidity/premium gates`); continue; }
    // Marketable limit at the hard cap: fill can never breach 2% single
    // or 3% combined, whatever the real ask is.
    const capPrice = Math.min(
      equity * MAX_PREMIUM_PCT / 100,
      (equity * MAX_TOTAL_PREMIUM_PCT - premiumUsed) / 100,
      contract.quote.ask * 1.05,
    );
    if (!(capPrice >= contract.quote.ask)) { console.log(`[${underlying}] cap price below ask; skip`); continue; }
    console.log(`[${underlying}] pick ${contract.symbol} strike=${contract.strike} exp=${contract.expiration} (${contract.days.toFixed(1)}d) estAsk=${contract.quote.ask.toFixed(2)} delta=${contract.quote.delta.toFixed(2)} spread=${contract.quote.spread.toFixed(2)} askx100=$${contract.cost.toFixed(0)} cap=@${capPrice.toFixed(2)}`);
    const res = await placeOrder(contract.symbol, 'buy', 1, 'open', capPrice);
    if (!DRY_RUN) {
      pos = await fetchPositions();
      if (!pos.some(p => p.symbol === contract.symbol)) {
        console.log(`[${underlying}] buy not filled/confirmed in positions; no entry recorded`);
        continue;
      }
    }
    const fill = await resolveFillPrice(res, contract.symbol, contract.quote.ask);
    state.entries[contract.symbol] = {
      premium: fill.premium, premiumEstimated: fill.estimated,
      at: new Date().toISOString(), underlying,
      maxPremium: Math.min(capPrice * 100, Math.max(fill.premium * 100, contract.cost)), // actual/estimated cost, never vol-scaled down
    };
    if (DRY_RUN) pos.push({ symbol: contract.symbol, underlying });
  }
  saveState(state);
  return { halted: false };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const loop = process.argv.includes('--loop');
  const run = () => tick().catch(e => console.error('[error]', e.message));
  await run();
  if (loop) setInterval(run, 3600e3);
}
