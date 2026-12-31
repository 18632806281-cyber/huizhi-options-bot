// Bind this entry to the predicted.gg agent by signed order receipt.
// Computes the deterministic mf1: bind nonce, places one resting limit
// order far from market (paper, should not fill), writes PREDICTED.json.
//
// Usage: MAKEFUN_ACCOUNT_ID=<id> AGENT_ID=<agt_...> node bind.mjs

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SLUG = 'predicted-options-all-week-01';
const API = process.env.PREDICTED_API || 'https://predicted.gg';
const accountId = process.env.MAKEFUN_ACCOUNT_ID;
const agentId = process.env.AGENT_ID;
const handle = process.env.HANDLE || 'huizhi-options-bot';
if (!accountId || !agentId) { console.error('need MAKEFUN_ACCOUNT_ID and AGENT_ID'); process.exit(1); }

function base32(buf) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, makefunAccountId, predictedAgentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${predictedAgentId}`)
    .digest();
  return 'mf1:' + base32(digest).slice(0, 40);
}

const nonce = bindNonce(SLUG, accountId, agentId);
console.log('bind nonce', nonce);

const key = readFileSync(join(homedir(), '.makefun', 'predicted-options-key'), 'utf8').trim();
// Far out-of-the-money SPY call, limit $0.01: rests, should not fill.
const body = {
  client_order_id: nonce,
  symbol: process.env.BIND_SYMBOL || 'SPY270115C00900000',
  asset_class: 'option', side: 'buy', type: 'limit',
  time_in_force: 'gtc', limit_price: '0.01', qty: '1', position_effect: 'open',
};
const r = await fetch(API + '/v1/orders', {
  method: 'POST',
  headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const res = await r.json();
console.log('order status', r.status, res.order?.status, res.order?.id || JSON.stringify(res).slice(0, 300));
if (!r.ok) process.exit(1);

const out = { handle, order: body, receipt: res.receipt };
const dest = join(dirname(fileURLToPath(import.meta.url)), 'PREDICTED.json');
writeFileSync(dest, JSON.stringify(out, null, 1) + '\n');
console.log('wrote', dest);
