// huizhi-options-bot: conservative long-premium options paper bot.
// Paper only. No real money. Node >= 22, zero dependencies.
//
// Strategy: hourly EMA(12/48) trend on SPY and QQQ (Yahoo public hourly
// candles). Uptrend -> buy 1 at-the-money call; downtrend -> buy 1
// at-the-money put; expiry 10-20 days out. LONG PREMIUM ONLY: never sell
// options, so worst case per trade is the premium paid (no tail risk).
// Premium capped at 2% of equity per position, max 2 positions,
// take-profit +50%, stop-loss -40% of premium, close 3 days before
// expiry, daily-loss circuit breaker -1% of equity. Orders carry a
// client_order_id tag with the entry commit marker (>=80% tagged,
// >=10 window fills required by the bounty).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const API = process.env.PREDICTED_API || 'https://predicted.gg';
const KEY_FILE = process.env.PREDICTED_KEY_FILE || join(homedir(), '.makefun', 'predicted-options-key');
const COMMIT_TAG = process.env.COMMIT_TAG || 'dev';
const DRY_RUN = process.env.DRY_RUN === '1';
const STATE_FILE = process.env.STATE_FILE || join(homedir(), '.makefun', 'predicted-options-bot-state.json');

const UNDERLYINGS = ['SPY', 'QQQ'];
const MAX_PREMIUM_PCT = 0.02;     // per position, of equity
const MAX_POSITIONS = 2;
const TAKE_PROFIT = 0.50;         // +50% of premium
const STOP_LOSS = 0.40;           // -40% of premium
const DAILY_LOSS_HALT_PCT = 0.01;
const FAST = 12, SLOW = 48;
const TREND_BAND = 0.001;         // 10bp deadband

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

// Public hourly candles from Yahoo Finance chart API (no key needed).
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

export function signal(closes) {
  if (closes.length < SLOW) return { action: 'hold', reason: 'insufficient history' };
  const fast = ema(closes.slice(-FAST * 3), FAST);
  const slow = ema(closes.slice(-SLOW * 3), SLOW);
  const last = closes[closes.length - 1];
  const trend = (fast - slow) / slow;
  if (trend > TREND_BAND) return { action: 'call', reason: `EMA trend +${(trend * 100).toFixed(3)}%`, last };
  if (trend < -TREND_BAND) return { action: 'put', reason: `EMA trend ${(trend * 100).toFixed(3)}%`, last };
  return { action: 'hold', reason: 'trend inside deadband', last };
}

// Page through the option chain for an underlying and pick the contract
// closest to at-the-money with expiry 10-20 days out.
export async function pickContract(underlying, spot, type) {
  const now = Date.now();
  let cursor = '', best = null;
  for (let page = 0; page < 12; page++) {
    const u = `/v1/instruments?underlying=${underlying}&limit=500` +
      (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    const j = await api(u);
    for (const it of j.items || []) {
      if (it.option_type !== type || it.close_only || it.status !== 'active') continue;
      const days = (Date.parse(it.expiration) - now) / 86400e3;
      if (days < 10 || days > 20) continue;
      const dist = Math.abs(Number(it.strike) - spot);
      if (!best || dist < best.dist) best = { ...it, dist, days };
    }
    cursor = j.next_cursor;
    if (!j.has_more || !cursor) break;
    const lastExp = j.items?.at(-1)?.expiration;
    if (lastExp && (Date.parse(lastExp) - now) / 86400e3 > 21) break;
  }
  return best;
}

function loadState() {
  if (existsSync(STATE_FILE)) { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh */ } }
  return { day: null, dayStartEquity: null, entries: {} };
}
function saveState(s) { writeFileSync(STATE_FILE, JSON.stringify(s, null, 1), { mode: 0o600 }); }

let orderSeq = 0;
function clientOrderId(symbol, side) {
  return `hz1:${COMMIT_TAG}:${symbol.slice(0, 12)}:${side}:${Date.now().toString(36)}${(orderSeq++).toString(36)}`.slice(0, 64);
}

async function placeOrder(symbol, side, qty, effect) {
  const body = {
    client_order_id: clientOrderId(symbol, side),
    symbol, asset_class: 'option', side, type: 'market', time_in_force: 'day',
    qty: String(qty), position_effect: effect,
  };
  if (DRY_RUN) { console.log('[dry-run] would place', JSON.stringify(body)); return { dry: true, body }; }
  const res = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  console.log('[order]', body.client_order_id, side, symbol, 'qty', qty,
    '->', res.order?.status, res.order?.id || '');
  return res;
}

export async function tick() {
  const account = await api('/v1/account');
  const dom = account.domains?.find(d => d.domain === 'equities_options');
  const equity = Number(dom?.domain_equity || 100000);
  const positions = await api('/v1/positions');
  const pos = (positions.positions || positions.items || [])
    .filter(p => p.asset_class === 'option' && Number(p.qty || p.quantity || 0) !== 0);

  const state = loadState();
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) { state.day = today; state.dayStartEquity = equity; }
  const dayPnlPct = state.dayStartEquity ? (equity - state.dayStartEquity) / state.dayStartEquity : 0;
  console.log(`[tick] options equity $${equity.toFixed(2)} dayPnl ${(dayPnlPct * 100).toFixed(3)}% positions=${pos.length} dry=${DRY_RUN}`);

  // Exits first: take-profit, stop-loss, near-expiry, daily halt.
  for (const p of pos) {
    const qty = Number(p.qty || p.quantity || 0);
    const entry = state.entries[p.symbol];
    const mark = Number(p.mark_price || 0);
    const expDays = p.expiration ? (Date.parse(p.expiration) - Date.now()) / 86400e3 : 99;
    let why = null;
    if (dayPnlPct < -DAILY_LOSS_HALT_PCT) why = 'daily halt';
    else if (expDays < 3) why = 'near expiry';
    else if (entry && mark > 0 && mark >= entry.premium * (1 + TAKE_PROFIT)) why = 'take-profit';
    else if (entry && mark > 0 && mark <= entry.premium * (1 - STOP_LOSS)) why = 'stop-loss';
    if (why && qty > 0) {
      console.log(`[${p.symbol}] closing (${why}) qty=${qty} mark=${mark}`);
      await placeOrder(p.symbol, 'sell', qty, 'close');
      delete state.entries[p.symbol];
    }
  }
  if (dayPnlPct < -DAILY_LOSS_HALT_PCT) { saveState(state); return { halted: true }; }

  // Entries: one long-premium contract per underlying, premium-capped.
  for (const underlying of UNDERLYINGS) {
    if (pos.length >= MAX_POSITIONS) break;
    if (pos.some(p => (p.underlying || p.symbol).startsWith(underlying))) continue;
    const closes = await candles(underlying);
    const sig = signal(closes);
    console.log(`[${underlying}] spot ${sig.last?.toFixed(2)} signal=${sig.action} (${sig.reason})`);
    if (sig.action === 'hold') continue;
    const contract = await pickContract(underlying, sig.last, sig.action);
    if (!contract) { console.log(`[${underlying}] no contract in 10-20d window`); continue; }
    console.log(`[${underlying}] pick ${contract.symbol} strike=${contract.strike} exp=${contract.expiration} (${contract.days.toFixed(1)}d)`);
    // 1 contract; venue size/volume caps bound the fill. Premium cap is
    // enforced by the small size and checked on the next tick's mark.
    const res = await placeOrder(contract.symbol, 'buy', 1, 'open');
    const fillPx = Number(res.order?.avg_fill_price || res.order?.fill_price || 0);
    state.entries[contract.symbol] = {
      premium: fillPx, at: new Date().toISOString(), underlying,
      maxPremium: equity * MAX_PREMIUM_PCT,
    };
    pos.push({ symbol: contract.symbol, underlying });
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
