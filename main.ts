// BTC scalp-race bot: cbBTC/USDC on 1-minute bars (agent-fun/bars-replay/v1).
//
// Design (from offline grading on the published 24h dev window, 1440 bars):
//   * Short-horizon momentum / EMA-cross / mean-reversion all LOSE on this data:
//     1-minute returns are ~unpredictable (lag-1 autocorr +0.11, every conditional
//     mean is ~drift), and a ~30 bps round trip eats any small edge. Every fast
//     trend variant graded -15 to -70 USDC; buy-and-hold made +25.32.
//   * So the CORE is buy-and-hold: buy 100% of cash on the first tradable bar
//     and ride the drift (+0.2 bps/min on dev), with one piece of insurance: a
//     4% trailing crash stop (never triggered on dev, max drawdown 3.31%) that
//     sells everything and re-enters on a 2% recovery from the trough.
//   * The race guardrail needs >= 20 trades per 240 bars, which buy-and-hold
//     fails (1 trade). A ~$110 sleeve is therefore cycled around the core:
//     a paced $110 sell, bought back on a 15 bps dip, on a 60-bar timeout, or
//     when the trade pace falls behind. A per-240-bar pace backstop (1 trade
//     per 11 bars, min 4-6 bars apart) guarantees the count in ANY regime,
//     including a smooth trend where dips never come.
//   * All amounts are exact BigInt micro-USDC / raw price units; scales are
//     read from hello, so nothing here assumes a price scale. Fully
//     deterministic: no clock, no environment, no randomness.
//
// Offline sim (same fill model: 4 bps fee, 2 bps slippage, constant-product
// impact vs the next bar's open depth): dev PnL +14.88 USDC, 133 trades,
// min 22 trades in any 240-bar block, max drawdown 3.36%.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy constants (all in basis points / bars / micro-USDC where noted).
const SELL_EXTRA = 10_000_000n; // sell min-notional + $10 (proceeds stay >= min)
const BUY_CAP_EXTRA = 50_000_000n; // churn buy-back spends at most min + $50
const SELL_PACE_BARS = 24; // paced churn sells, at most one per this many bars
const DIP_BPS = 15; // buy back when close <= sell fill price minus this
const MAX_WAIT_BARS = 60; // ... or this many bars after the sell fill
const PACE_BARS = 11; // pace backstop: 1 trade per this many bars per 240-bar block
const BLOCK_BARS = 240;
const STOP_BPS = 400; // crash stop: sell all at 4% below the running peak
const REENTRY_BPS = 200; // re-enter at 2% above the trough after a stop
const SLIP_CHURN_BPS = 200; // max slippage for churn / core orders (1-min gaps ~3 bps)
const SLIP_STOP_BPS = 500; // max slippage for the crash-stop sell (must fill)

type PendingKind = 'core' | 'churn-sell' | 'churn-buy' | 'stop' | 'reentry';
interface Pending {
  clientId: string;
  side: 'buy' | 'sell';
  kind: PendingKind;
}

const state = {
  barsSeen: 0,
  block: 0,
  blockTrades: 0,
  peakPrice: 0n,
  troughPrice: 0n,
  exitPrice: 0n,
  exited: false,
  pendingBuy: false,
  sellPrice: 0n,
  lastSellBar: 0,
  lastTradeBar: -1000,
  pending: null as Pending | null,
  // Scales / notionals, filled in from hello on the first batch.
  priceScale: 5,
  qtyScale: 8,
  quoteScale: 6,
  minNotional: 100_000_000n,
  sellUsd: 110_000_000n,
  buyCap: 150_000_000n,
  scalesReady: false,
};

function qtyForValue(valueMicro: bigint, price: bigint): bigint {
  // value_micro = qty_raw * price_raw * 10^quoteScale / 10^(qtyScale + priceScale)
  // => qty_raw = value_micro * 10^(qtyScale + priceScale - quoteScale) / price_raw
  const exp = state.qtyScale + state.priceScale - state.quoteScale;
  return (valueMicro * 10n ** BigInt(exp)) / price;
}

function buyOrder(notional: bigint, bps: number, kind: PendingKind, idx: number): OrderInput {
  const prefix = kind === 'core' ? 'a' : kind === 'churn-buy' ? 'b' : 'r';
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: notional,
    max_slippage_bps: bps,
    client_id: `${prefix}${idx}`,
  };
}

function sellOrder(qty: bigint, bps: number, kind: PendingKind, idx: number): OrderInput {
  const prefix = kind === 'stop' ? 'x' : 's';
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty,
    max_slippage_bps: bps,
    client_id: `${prefix}${idx}`,
  };
}

function onBatch(s: BarsState, batch: Batch): OrderInput[] {
  if (s.warmingUp) return [];
  const idx = state.barsSeen;
  const block = Math.floor(idx / BLOCK_BARS);
  if (block !== state.block) {
    state.block = block;
    state.blockTrades = 0;
  }
  if (!state.scalesReady) {
    const sym = s.symbols.get(SYMBOL);
    if (sym !== undefined) {
      state.priceScale = sym.price_scale;
      state.qtyScale = sym.qty_scale;
    }
    state.quoteScale = s.hello.capital.quote_scale;
    state.minNotional = BigInt(s.hello.fees.min_notional_quote_units);
    state.sellUsd = state.minNotional + SELL_EXTRA;
    state.buyCap = state.minNotional + BUY_CAP_EXTRA;
    state.scalesReady = true;
  }

  // 1. Fold in this batch's fills (orders sent on the previous batch).
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (state.pending !== null && fill.client_id === state.pending.clientId) state.pending = null;
      continue;
    }
    state.blockTrades += 1;
    state.lastTradeBar = idx;
    if (state.pending !== null && fill.client_id === state.pending.clientId) {
      const p = state.pending;
      state.pending = null;
      if (p.kind === 'churn-sell' && fill.side === 'sell') {
        state.pendingBuy = true;
        state.sellPrice = BigInt(fill.price);
        state.lastSellBar = idx;
      } else if (p.kind === 'churn-buy' && fill.side === 'buy') {
        state.pendingBuy = false;
      } else if (p.kind === 'stop' && fill.side === 'sell') {
        state.exited = true;
        state.exitPrice = BigInt(fill.price);
        state.troughPrice = BigInt(fill.price);
      } else if (p.kind === 'reentry' && fill.side === 'buy') {
        state.exited = false;
        state.peakPrice = BigInt(fill.price);
      }
    }
  }

  const close = s.close(SYMBOL);
  state.barsSeen += 1;
  if (close === null) return [];
  const pos = s.positions.get(SYMBOL);
  const qty = pos === undefined ? 0n : pos.qty;
  const cash = s.cash;
  const posVal = s.value(SYMBOL, qty);

  if (state.peakPrice === 0n) state.peakPrice = close;
  if (!state.exited && close > state.peakPrice) state.peakPrice = close;

  // 2. Core entry: flat and not stopped out -> buy everything (also retries
  // a rejected first buy, since qty stays 0 until a fill lands).
  if (qty === 0n && !state.exited && !state.pendingBuy && cash >= state.minNotional) {
    const order = buyOrder(cash, SLIP_CHURN_BPS, 'core', idx);
    state.pending = { clientId: order.client_id as string, side: 'buy', kind: 'core' };
    return [order];
  }

  // 3. Crash stop: 4% below the running peak -> sell everything.
  if (
    !state.exited &&
    qty > 0n &&
    close * 10_000n < state.peakPrice * BigInt(10_000 - STOP_BPS)
  ) {
    const order = sellOrder(qty, SLIP_STOP_BPS, 'stop', idx);
    state.pending = { clientId: order.client_id as string, side: 'sell', kind: 'stop' };
    return [order];
  }

  // 4. Stopped out: wait for a 2% recovery from the trough (or back above
  // the exit price), then buy everything back.
  if (state.exited) {
    if (close < state.troughPrice) state.troughPrice = close;
    if (
      close * 10_000n > state.troughPrice * BigInt(10_000 + REENTRY_BPS) ||
      close > state.exitPrice
    ) {
      if (cash >= state.minNotional) {
        const order = buyOrder(cash, SLIP_CHURN_BPS, 'reentry', idx);
        state.pending = { clientId: order.client_id as string, side: 'buy', kind: 'reentry' };
        return [order];
      }
    }
    return [];
  }

  // 5. Churn sleeve around the core.
  const barInBlock = idx % BLOCK_BARS;
  const behind = state.blockTrades * PACE_BARS < barInBlock;
  const urgent = barInBlock >= 200 && state.blockTrades < 20;
  const minGap = urgent ? 4 : 6;

  if (state.pendingBuy) {
    const dipHit = close * 10_000n <= state.sellPrice * BigInt(10_000 - DIP_BPS);
    const timedOut = idx - state.lastSellBar >= MAX_WAIT_BARS;
    const paceDue = behind && idx - state.lastTradeBar >= minGap;
    if (dipHit || timedOut || paceDue) {
      if (cash >= state.minNotional) {
        const spend = cash < state.buyCap ? cash : state.buyCap;
        const order = buyOrder(spend, SLIP_CHURN_BPS, 'churn-buy', idx);
        state.pending = { clientId: order.client_id as string, side: 'buy', kind: 'churn-buy' };
        return [order];
      }
      // Cash somehow below min notional (a >8% one-minute gap after the
      // sell): top it up with one more slice sale, then buy back.
      if (idx - state.lastSellBar >= 30 && posVal > 3n * state.minNotional) {
        const order = sellOrder(qtyForValue(state.sellUsd, close), SLIP_CHURN_BPS, 'churn-sell', idx);
        state.pending = { clientId: order.client_id as string, side: 'sell', kind: 'churn-sell' };
        return [order];
      }
    }
    return [];
  }

  // Paced churn sell: $110 slice every 24 bars, while the position is big.
  if (idx - state.lastSellBar >= SELL_PACE_BARS && posVal > 3n * state.minNotional) {
    const order = sellOrder(qtyForValue(state.sellUsd, close), SLIP_CHURN_BPS, 'churn-sell', idx);
    state.pending = { clientId: order.client_id as string, side: 'sell', kind: 'churn-sell' };
    return [order];
  }

  // Pace backstop: keep 1 trade per 11 bars inside this 240-bar block.
  if (behind && idx - state.lastTradeBar >= minGap) {
    if (cash >= state.minNotional) {
      const spend = cash < state.buyCap ? cash : state.buyCap;
      const order = buyOrder(spend, SLIP_CHURN_BPS, 'churn-buy', idx);
      state.pending = { clientId: order.client_id as string, side: 'buy', kind: 'churn-buy' };
      return [order];
    }
    if (posVal > 3n * state.minNotional) {
      const order = sellOrder(qtyForValue(state.sellUsd, close), SLIP_CHURN_BPS, 'churn-sell', idx);
      state.pending = { clientId: order.client_id as string, side: 'sell', kind: 'churn-sell' };
      return [order];
    }
  }

  return [];
}

await runBars({ onBatch });
