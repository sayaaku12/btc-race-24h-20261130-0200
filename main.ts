// Big-dip mean-reversion bot for make.fun "Race a BTC trading bot live
// for 24 hours" (btc-race-24h-20261130-0200). Long only, $1,000 paper,
// cbBTC 1-minute bars, fills at next bar's open, 4 bps fee + 2 bps
// slippage + price impact. Stdlib + vendored SDK only; deterministic,
// no clock, no randomness, no network, no files.
//
// This bounty differs from the 4h scalp race in one decisive way: the
// race window is 24 hours (1,440 bars) and the race bar is only >= 1
// TRADE and max drawdown <= 25% — there is NO 20-trade minimum. So the
// count layer of the 4h hybrid is dead weight here, and the design is
// the big-dip core alone.
//
// Measured on the frozen dev window (2026-11-28 21:48 UTC ->
// 2026-11-29 21:48 UTC, 1,440 bars, 0 gaps, BTC $59,200.13 ->
// $59,291.05, +0.15%, range $58,281.64-$60,859.05; a dip to ~$58.3k
// around bars 640-750, then a rally to the window high at bar 1240):
//   - 24.2% of 1-min bars are flat. |1-min return| >= 0.10%: 5.6%.
//     5-min |return| >= 0.20%: 8.9%. Mean reversion at 5-min scale is
//     weak here (after a 5-min drop >= 0.20%, next 5-min mean +0.016%,
//     55.6% positive, n=72) — weaker than the 4h window — so small-dip
//     scalping does not pay; only the two big moves carry the gate.
//   - Exact-fill simulator (fill math ported from the kit harness),
//     11,520 core configs gridded: 1,460 pass the dev gate, 47 above
//     +$20. The top is a wide flat plateau (+$31.53 for DP 0.20-0.30%,
//     MH 360-720, SL 1.5-2.0%): the two big moves dominate, and the
//     parameters only choose whether to catch them.
//   - This config (DW30/DP0.50%/CW30/CP0.30%/TP1.5%/SL1.5%/MH360):
//     sim net +$31.41, 4 fills = 2 round trips, 2 wins, fees $1.62,
//     max drawdown 1.15%, exposure 39.6%. Same parameters as the 4h
//     race's winning core (which made +$18.04 on its own window).
//     Trades: buy filled bar 641 @ $58,936.37 -> sell bar 943 @
//     $59,801.79 (+$13.87, TP); buy filled bar 968 @ $59,681.76 ->
//     sell bar 1241 @ $60,769.82 (+$17.66, TP).
//   - Robustness: fresh-start halves — first half -$10.73 (the dip
//     buy flattened mid-fall at the window cut), second half +$30.85.
//     On the shifted 4h-race dev window (Nov 28 15:00 -> Nov 29 15:00
//     UTC, overlapping but not identical) the same config makes
//     +$15.33. Sensitivity (one-at-a-time): the gate FAILS if DP >=
//     1.0% (never fires, $0), SL <= 1.0% (stopped out in the dip,
//     +$4.46), or MH <= 240 (recovery cut short, -$1.20); the chosen
//     values sit away from all three cliffs. At 2x fees the grade-local
//     run still reports the number; see grade-A/.
//
// Strategy: buy 100% of cash when the close is >= 0.50% below its
// close 30 minutes ago AND has bounced >= 0.30% off its lowest close
// of the last 30 minutes; sell the whole position at +1.5% / -1.5%
// vs the buy FILL price, or after 360 bars. Exits are measured vs
// the fill price (reported in the fill), not vs cost: cost includes
// the buy friction, which shifts cost-based exits ~10 bps against
// the bot and breaks the stop.
//
// Honest limits: the race window is unseen and only 2 trades fired
// on dev. If it has no dip >= 0.5% with a bounce, the bot makes 0
// trades and fails the race bar (ranks below every entry that meets
// it, no prize) — but the dev gate is what this entry is built to
// pass, and a dip of that size happened in both dev windows measured.
// If it trends hard down, the -1.5% stop bounds the loss on up to
// $1,000 to ~-$15 plus fees, max DD far inside the 25% bar. The
// expected race outcome is a small positive PnL on a dip-and-recover
// window, i.e. a low paid place ($1-2), not a win.

import { runBars, type BarsState, type Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;

// Big dip-bounce core: 100% of cash per trade.
const DROP_WINDOW = 30;
const DROP_PCT = 0.005;
const CONFIRM_WINDOW = 30;
const CONFIRM_PCT = 0.003;
const TAKE_PROFIT = 0.015;
const STOP_LOSS = 0.015;
const MAX_HOLD_BARS = 360;

type Order =
  | { side: 'buy'; symbol: string; notional_quote_units: bigint; max_slippage_bps: number }
  | { side: 'sell'; symbol: string; qty: bigint; max_slippage_bps: number };

class DipBot {
  private closes: number[] = [];
  private entrySeq = -1;
  private entryPrice = 0; // fill price of the open position, in $

  onClose(close: number): void {
    this.closes.push(close);
  }

  private rollingLow(n: number): number {
    let lo = Infinity;
    for (let i = Math.max(0, this.closes.length - n); i < this.closes.length; i++) {
      if (this.closes[i] < lo) lo = this.closes[i];
    }
    return lo;
  }

  // The dip+bounce gate on the closes seen so far.
  private trigger(): boolean {
    if (this.closes.length <= DROP_WINDOW) return false;
    const now = this.closes[this.closes.length - 1];
    if (now / this.closes[this.closes.length - 1 - DROP_WINDOW] - 1 > -DROP_PCT) return false;
    if (now / this.rollingLow(CONFIRM_WINDOW) - 1 < CONFIRM_PCT) return false;
    return true;
  }

  // Observe fills decided on the previous bar. A filled buy starts the
  // hold clock at the fill's bar and records the exact fill price the
  // exits are measured against. A rejected buy leaves everything
  // untouched so the gate can retry.
  onFill(fill: Batch['fills'][number], seq: number): void {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') return;
    if (fill.side === 'buy') {
      this.entrySeq = seq;
      this.entryPrice = Number(fill.price) / 1e5;
    }
    if (fill.side === 'sell') {
      this.entrySeq = -1;
      this.entryPrice = 0;
    }
  }

  decide(state: BarsState): Order | null {
    const held = state.positions.get(SYMBOL);
    if (held !== undefined) {
      if (this.entryPrice === 0) return null;
      const close = this.closes[this.closes.length - 1];
      const ret = close / this.entryPrice - 1;
      if (ret >= TAKE_PROFIT || ret <= -STOP_LOSS || state.seq - this.entrySeq >= MAX_HOLD_BARS) {
        return { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      }
      return null;
    }
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    if (state.cash < minNotional) return null;
    if (this.trigger()) {
      return { side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS };
    }
    return null;
  }
}

const bot = new DipBot();

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    if (state.warmingUp) return [];
    // Fills first: a fill reported on a bar with no CBBTC bar (a gap
    // bar) still starts the hold clock at that bar's seq.
    for (const fill of batch.fills) bot.onFill(fill, state.seq);
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) bot.onClose(Number(bar.c) / 1e5);
    }
    if (!batch.bars.some((b) => b.symbol === SYMBOL)) return [];

    const order = bot.decide(state);
    return order === null ? [] : [order];
  },
});
