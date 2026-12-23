// SPDX-License-Identifier: MIT
// Live crypto momentum bot for predicted-crypto-race-01 (Node 22+, stdlib only).
// Long-only BTC-USD/ETH-USD/SOL-USD on predicted.gg paper markets, sized for
// MPPM(gamma=10): total exposure 30-50% of equity, max 25% per symbol,
// tranche entries, mechanical drawdown guard and profit-lock, hard flatten
// before the 19:00 WIB deadline. Every race order is tagged
// client_order_id = mf1.<commit8>.<n> with n persisted across restarts.
//
// Prices come from Kraken's public API (the venue's own crypto feed;
// predicted.gg serves no quotes). Positions and equity are re-read from the
// API on every tick; local state only holds the tag counter and guard latches.
//
// Required environment (never commit keys):
//   CT_API_KEY    API key for the bound predicted.gg agent
//   RACE_COMMIT8  first 8 hex chars of the submitted commit SHA
// Optional:
//   PREDICTED_API_URL   default https://predicted.gg
//   POLL_INTERVAL_SEC   default 120 (clamped 60-300)
//   BOT_STATE_FILE      default ~/.predicted-race01-state.json (outside repo)
//   KILL_SWITCH_FILE    default ~/.predicted-race01-kill (blocks new entries)
//   SPLIT_START_EQUITY  default 100000 (split 1 was empty; equity at split 2 open)
//   DRY_RUN=1           compute and log orders without POSTing them
//   ONCE=1              single tick, then exit

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
const KRAKEN_PAIR = { 'BTC-USD': 'XBTUSD', 'ETH-USD': 'ETHUSD', 'SOL-USD': 'SOLUSD' };
const KRAKEN_KEY = { 'BTC-USD': 'XXBTZUSD', 'ETH-USD': 'XETHZUSD', 'SOL-USD': 'SOLUSD' };

// Risk envelope (fractions of equity), tuned to the race-02 leader pattern:
// small positive split, no large drawdown, cash is a position.
const MAX_TOTAL_EXPOSURE = 0.40;
const MAX_SYMBOL_EXPOSURE = 0.25;
const BASE_SYMBOL_EXPOSURE = 0.14;
const TRANCHE_CAP = 0.04; // max notional per order -> 20-40 fills over the race
const DIP_SYMBOL_EXPOSURE = 0.08; // oversold dip regime, per symbol
const DIP_TOTAL_CAP = 0.24;
const ACTIVITY_FLOOR_UTC = Date.parse('2026-12-23T09:30:00Z'); // 16:30 WIB
const ACTIVITY_MIN_ORDERS = 12; // fills/tagged gate insurance before flatten
const ACTIVITY_FLOOR_EXPOSURE = 0.12;
const DELTA_THRESHOLD = 0.01; // only trade when target delta >= 1% of equity
const DD_HALF = -0.0025; // -0.25% from split peak: halve exposure targets
const DD_STOP = -0.004; // -0.40% from split peak: flatten, stop entries
const LOCK1_RETURN = 0.002; // split +0.20%: cap exposure at 15%
const LOCK1_CAP = 0.15;
const LOCK2_RETURN = 0.0035; // split +0.35%: flatten >= 80%
const LOCK2_CAP = 0.05;
const FLATTEN_START_UTC = Date.parse('2026-12-23T11:15:00Z'); // 18:15 WIB
const RACE_END_UTC = Date.parse('2026-12-23T12:00:00Z'); // 19:00 WIB

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

function loadState(path) {
  try {
    const s = JSON.parse(readFileSync(path, 'utf8'));
    return {
      seq: Number(s.seq ?? 0),
      peakEquity: Number(s.peakEquity ?? 0),
      stopped: Boolean(s.stopped),
      splitStartEquity: Number(s.splitStartEquity ?? 0),
    };
  } catch {
    return { seq: 0, peakEquity: 0, stopped: false, splitStartEquity: 0 };
  }
}

function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/** GET with exponential backoff on 429/5xx/network errors. */
async function apiGet(cfg, path) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${cfg.baseUrl}${path}`, {
        headers: {
          accept: 'application/json',
          'user-agent': 'Mozilla/5.0',
          authorization: `Bearer ${cfg.apiKey}`,
        },
      });
      const body = await res.text();
      if (res.ok) return JSON.parse(body);
      if (res.status !== 429 && res.status < 500) {
        throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
      }
      lastErr = new Error(`HTTP ${res.status} ${path}`);
    } catch (err) {
      if (/^HTTP 4/.test(err.message) && !err.message.startsWith('HTTP 429')) throw err;
      lastErr = err;
    }
    await sleep(2000 * 2 ** attempt);
  }
  throw lastErr;
}

/**
 * POST one order. On an ambiguous failure (429/5xx/network) the order may
 * already be accepted, so check /v1/orders for our client_order_id before
 * any retry — never blind-retry into a duplicate.
 */
async function apiPostOrder(cfg, orderRequest) {
  const post = async () => {
    const res = await fetch(`${cfg.baseUrl}/v1/orders`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0',
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(orderRequest),
    });
    const body = await res.text();
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return JSON.parse(body);
  };
  try {
    return await post();
  } catch (err) {
    if (err.status && err.status !== 429 && err.status < 500) throw err;
    await sleep(3000);
    const orders = await apiGet(cfg, '/v1/orders?limit=100');
    const found = (orders.items ?? []).find(
      (o) => o.client_order_id === orderRequest.client_order_id,
    );
    if (found) return { order: found, receipt: { order_id: found.id ?? found.order_id } };
    return post(); // confirmed absent: one retry
  }
}

/** Kraken public ticker: last price per symbol. Throws on stale/bad data. */
async function krakenPrices() {
  const pairs = SYMBOLS.map((s) => KRAKEN_PAIR[s]).join(',');
  const res = await fetch(`https://api.kraken.com/0/public/Ticker?pair=${pairs}`, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`Kraken ticker HTTP ${res.status}`);
  const doc = await res.json();
  if (doc.error?.length) throw new Error(`Kraken ticker error: ${doc.error.join('; ')}`);
  const prices = {};
  for (const sym of SYMBOLS) {
    const last = Number(doc.result?.[KRAKEN_KEY[sym]]?.c?.[0]);
    if (!Number.isFinite(last) || last <= 0) throw new Error(`Kraken price missing for ${sym}`);
    prices[sym] = last;
  }
  return prices;
}

/** Kraken 5-minute OHLC closes (last ~90 bars = 7.5h) for EMA momentum. */
async function krakenCloses(symbol) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${KRAKEN_PAIR[symbol]}&interval=5`;
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`Kraken OHLC HTTP ${res.status} ${symbol}`);
  const doc = await res.json();
  if (doc.error?.length) throw new Error(`Kraken OHLC error: ${doc.error.join('; ')}`);
  const rows = doc.result?.[KRAKEN_KEY[symbol]] ?? [];
  const closes = rows.map((r) => Number(r[4])).filter((n) => Number.isFinite(n) && n > 0);
  if (closes.length < 30) throw new Error(`Kraken OHLC too short for ${symbol}: ${closes.length}`);
  return closes.slice(-90);
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

/**
 * Momentum score per symbol in [0, 1]: EMA(12) vs EMA(26) on 5m closes plus
 * 1h return. Long-only: a non-positive trend scores 0 (cash, not short).
 */
export function momentumScore(closes) {
  const fast = ema(closes, 12);
  const slow = ema(closes, 26);
  const emaDiff = (fast - slow) / slow;
  const ret1h = closes.at(-1) / closes.at(-13) - 1;
  if (emaDiff <= 0 || ret1h < -0.002) return 0;
  // Scale: +0.15% EMA gap or +0.5% hourly return saturates the score.
  return Math.min(1, Math.max(emaDiff / 0.0015, ret1h / 0.005));
}

/**
 * Oversold dip regime: down at least 1.5% over 6h but the last hour is no
 * longer falling fast (ret1h >= -0.35%). A pure momentum bot sits in cash
 * through a falling tape and scores zero fills, which fails the hard gate;
 * a small capped dip position keeps the split alive under the same guards.
 */
export function dipSignal(closes) {
  if (closes.length < 73) return false;
  const ret6h = closes.at(-1) / closes.at(-73) - 1;
  const ret1h = closes.at(-1) / closes.at(-13) - 1;
  return ret6h <= -0.015 && ret1h >= -0.0035;
}

export function ret1hOf(closes) {
  return closes.at(-1) / closes.at(-13) - 1;
}

/** Target exposure fraction per symbol before guards. */
export function targetExposures(scores) {
  const raw = {};
  let total = 0;
  for (const sym of SYMBOLS) {
    raw[sym] = Math.min(
      MAX_SYMBOL_EXPOSURE,
      BASE_SYMBOL_EXPOSURE * (0.5 + 0.5 * (scores[sym] ?? 0)) * ((scores[sym] ?? 0) > 0 ? 1 : 0),
    );
    total += raw[sym];
  }
  if (total > MAX_TOTAL_EXPOSURE) {
    const scale = MAX_TOTAL_EXPOSURE / total;
    for (const sym of SYMBOLS) raw[sym] *= scale;
  }
  return raw;
}

async function tick(cfg, state) {
  const now = Date.now();
  const [account, posList, prices] = await Promise.all([
    apiGet(cfg, '/v1/account'),
    apiGet(cfg, '/v1/positions'),
    krakenPrices(),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  if (!state.splitStartEquity) {
    state.splitStartEquity = Number(process.env.SPLIT_START_EQUITY ?? 100000);
  }
  state.peakEquity = Math.max(state.peakEquity, equity);
  const splitReturn = equity / state.splitStartEquity - 1;
  const drawdown = equity / state.peakEquity - 1;

  const positions = new Map();
  for (const p of posList.items ?? []) {
    positions.set(String(p.symbol), { qty: Number(p.qty ?? 0), qtyRaw: String(p.qty ?? '0') });
  }

  // Guards decide the exposure cap for this tick.
  let cap = MAX_TOTAL_EXPOSURE;
  let entriesBlocked = false;
  let flattenAll = false;
  if (drawdown <= DD_STOP) {
    state.stopped = true;
  }
  if (state.stopped) {
    flattenAll = true;
    entriesBlocked = true;
    cap = 0;
  } else if (drawdown <= DD_HALF) {
    cap = MAX_TOTAL_EXPOSURE / 2;
  }
  if (splitReturn >= LOCK2_RETURN) cap = Math.min(cap, LOCK2_CAP);
  else if (splitReturn >= LOCK1_RETURN) cap = Math.min(cap, LOCK1_CAP);
  if (now >= FLATTEN_START_UTC) {
    flattenAll = true;
    entriesBlocked = true;
    cap = 0;
  }
  if (existsSync(cfg.killSwitchFile)) entriesBlocked = true;

  let targets;
  if (flattenAll) {
    targets = Object.fromEntries(SYMBOLS.map((s) => [s, 0]));
  } else {
    const scores = {};
    const dips = {};
    const rets = {};
    for (const sym of SYMBOLS) {
      const closes = await krakenCloses(sym);
      scores[sym] = momentumScore(closes);
      dips[sym] = scores[sym] === 0 && dipSignal(closes);
      rets[sym] = ret1hOf(closes);
    }
    targets = targetExposures(scores);
    // Dip regime fills only the exposure momentum leaves unused, capped.
    let dipTotal = 0;
    for (const sym of SYMBOLS) {
      if (dips[sym] && targets[sym] === 0) {
        targets[sym] = DIP_SYMBOL_EXPOSURE;
        dipTotal += DIP_SYMBOL_EXPOSURE;
      }
    }
    if (dipTotal > DIP_TOTAL_CAP) {
      const scale = DIP_TOTAL_CAP / dipTotal;
      for (const sym of SYMBOLS) if (dips[sym]) targets[sym] *= scale;
    }
    // Activity floor: late in the split, if too few orders have been placed
    // to clear the fills/tagged gates, hold a small position in the
    // relatively strongest symbol instead of finishing invalid in cash.
    let total = SYMBOLS.reduce((a, s) => a + targets[s], 0);
    if (
      now >= ACTIVITY_FLOOR_UTC &&
      state.seq < ACTIVITY_MIN_ORDERS &&
      total < ACTIVITY_FLOOR_EXPOSURE &&
      !entriesBlocked
    ) {
      const best = SYMBOLS.reduce((a, s) => (rets[s] > rets[a] ? s : a), SYMBOLS[0]);
      targets[best] = Math.max(targets[best], ACTIVITY_FLOOR_EXPOSURE);
      total = SYMBOLS.reduce((a, s) => a + targets[s], 0);
      log(`activity floor: ${best} target raised to ${(targets[best] * 100).toFixed(1)}% (seq=${state.seq})`);
    }
    if (total > cap && total > 0) {
      const scale = cap / total;
      for (const sym of SYMBOLS) targets[sym] *= scale;
    }
    log(
      `equity=${equity.toFixed(2)} splitRet=${(splitReturn * 100).toFixed(3)}% ` +
        `dd=${(drawdown * 100).toFixed(3)}% cap=${cap.toFixed(2)} ` +
        SYMBOLS.map((s) => `${s} score=${scores[s].toFixed(2)}${dips[s] ? '/dip' : ''} tgt=${(targets[s] * 100).toFixed(1)}%`).join(' '),
    );
  }
  if (flattenAll) {
    log(`equity=${equity.toFixed(2)} splitRet=${(splitReturn * 100).toFixed(3)}% FLATTEN (stopped=${state.stopped})`);
  }

  for (const sym of SYMBOLS) {
    const pos = positions.get(sym) ?? { qty: 0, qtyRaw: '0' };
    const price = prices[sym];
    const currentValue = pos.qty * price;
    const targetValue = targets[sym] * equity;
    let delta = targetValue - currentValue;
    if (Math.abs(delta) < equity * DELTA_THRESHOLD && !flattenAll) continue;
    if (flattenAll && pos.qty <= 0) continue;
    if (delta > 0 && entriesBlocked) continue;

    // Tranche cap on entries and partial exits; guard/flatten exits go full.
    if (!flattenAll) {
      const capNotional = equity * TRANCHE_CAP;
      delta = Math.max(-capNotional, Math.min(capNotional, delta));
    }

    state.seq += 1;
    if (!cfg.dryRun) saveState(cfg.stateFile, state); // persist before POST: gaps ok, reuse never
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    let orderRequest;
    if (delta > 0) {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol: sym,
        asset_class: 'crypto',
        side: 'buy',
        type: 'market',
        notional: delta.toFixed(2),
        time_in_force: 'gtc',
      };
    } else {
      // Sell qty is exact: full position string on flatten, otherwise the
      // tranche quantity capped at the live position.
      const sellQty = flattenAll
        ? pos.qtyRaw
        : Math.min(pos.qty, Math.abs(delta) / price).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol: sym,
        asset_class: 'crypto',
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: 'gtc',
      };
    }

    if (cfg.dryRun) {
      log(`DRY-RUN would ${orderRequest.side} ${sym} ${orderRequest.notional ?? orderRequest.qty} id=${clientOrderId}`);
      continue;
    }
    const accepted = await apiPostOrder(cfg, orderRequest);
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    const status = accepted.order?.status ?? 'accepted';
    const fees = accepted.order?.fees ?? '';
    log(`${orderRequest.side} ${sym} ${orderRequest.notional ?? orderRequest.qty} id=${clientOrderId} order=${orderId} status=${status} fees=${fees}`);
  }
  if (!cfg.dryRun) saveState(cfg.stateFile, state);
  return now >= RACE_END_UTC;
}

async function main() {
  const cfg = {
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || 'https://predicted.gg').replace(/\/+$/, ''),
    apiKey: requiredEnv('CT_API_KEY'),
    commit8: requiredEnv('RACE_COMMIT8').toLowerCase(),
    stateFile: process.env.BOT_STATE_FILE?.trim() || join(homedir(), '.predicted-race01-state.json'),
    killSwitchFile: process.env.KILL_SWITCH_FILE?.trim() || join(homedir(), '.predicted-race01-kill'),
    dryRun: process.env.DRY_RUN === '1',
  };
  if (!COMMIT8_RE.test(cfg.commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  const pollSec = Math.min(300, Math.max(60, Number(process.env.POLL_INTERVAL_SEC ?? 120)));
  const runOnce = process.env.ONCE === '1';
  const state = loadState(cfg.stateFile);
  log(
    `bot start commit8=${cfg.commit8} poll=${pollSec}s dryRun=${cfg.dryRun} seq=${state.seq} ` +
      `symbols=${SYMBOLS.join(',')} maxExposure=${MAX_TOTAL_EXPOSURE}`,
  );
  let consecutiveErrors = 0;
  while (true) {
    let done = false;
    try {
      done = await tick(cfg, state);
      consecutiveErrors = 0;
    } catch (err) {
      consecutiveErrors += 1;
      log(`tick error (${consecutiveErrors}): ${err.message}`);
      if (consecutiveErrors >= 10) throw new Error('10 consecutive tick errors; stopping');
    }
    if (runOnce || done) break;
    await sleep(pollSec * 1000);
  }
  log('bot exit');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
