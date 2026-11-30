// Dip-reversion BTC bot — make.fun "Race a BTC trading bot live for 24 hours"
// (btc-race-24h-20261130-0200).
//
// Idea: cbBTC mean-reverts after sharp short drops. The bot sits in cash and
// only buys a big dip that has already started to bounce, then rides the
// recovery to a fixed take-profit (or cuts it at a symmetric stop, or gives
// up after a long hold with no recovery). One position at a time, always
// all-in with the whole cash balance.
//
// Entry (flat only), judged on each 1-minute bar close:
//   dip:     the close is at least 0.50% below the close 30 bars ago
//   bounce:  the close is at least 0.30% above the lowest close of the
//            last 30 bars (the dip's low)
// Exit (while holding), judged against the buy's actual fill price:
//   take-profit +1.50%, stop-loss -1.50%, or 360 bars max hold.
// Every order carries a 100 bps max-slippage guard. No clock, no randomness,
// no network: every decision is a pure function of the bars seen, so two
// runs over the same window answer exactly the same.
//
// On the published dev window this fires twice: it buys the dip into the
// $58.3k low and rides the recovery to take-profit, then buys the next dip
// and rides that recovery to take-profit as well — two round trips, both
// winners, and nothing else.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy parameters (variant A).
const DIP_BARS = 30; // look back this many bars for the dip reference close
const DIP_BPS = 50; // entry needs a 0.50% fall from that reference close
const LOW_BARS = 30; // the bounce is measured off the low of these bars
const BOUNCE_BPS = 30; // entry needs a 0.30% recovery off that low
const TAKE_BPS = 150; // take-profit 1.50% above the buy fill price
const STOP_BPS = 150; // stop-loss 1.50% below the buy fill price
const MAX_HOLD_BARS = 360; // give up after this many bars in a trade
const MAX_SLIPPAGE_BPS = 100; // 1% guard on every order
const MIN_NOTIONAL = 1_000_000n; // $1, the harness minimum buy

const BPS = 10_000n;

// The parameters only make sense in a narrow band: the dip and the bounce
// must be real moves (over 0, under 100%), the exits must bracket the fill,
// the hold must be at least a bar, and the slippage guard must be one the
// harness accepts. Fail loudly at startup instead of trading on a typo.
function checkConfig(): void {
  const problems: string[] = [];
  if (DIP_BARS < 1) problems.push('DIP_BARS must be >= 1');
  if (LOW_BARS < 1) problems.push('LOW_BARS must be >= 1');
  for (const [name, bps] of [['DIP_BPS', DIP_BPS], ['BOUNCE_BPS', BOUNCE_BPS], ['TAKE_BPS', TAKE_BPS], ['STOP_BPS', STOP_BPS]] as const) {
    if (bps <= 0 || bps >= 10_000) problems.push(`${name} must be in (0, 10000)`);
  }
  if (MAX_HOLD_BARS < 1) problems.push('MAX_HOLD_BARS must be >= 1');
  if (MAX_SLIPPAGE_BPS < 0 || MAX_SLIPPAGE_BPS > 10_000) problems.push('MAX_SLIPPAGE_BPS must be in [0, 10000]');
  if (problems.length > 0) throw new Error(`bad bot config: ${problems.join('; ')}`);
}
checkConfig();

// Closes seen so far, oldest first, in the harness's raw price units.
const closes: bigint[] = [];

// The open trade, once its buy fill has been reported by the harness.
let openTrade: { fillPrice: bigint; fillSeq: number } | null = null;

// Lowest close of the last n bars (the current bar included).
function lowestOfLast(n: number): bigint {
  let low = closes[closes.length - 1];
  for (let i = closes.length - 2; i >= closes.length - n; i--) {
    if (closes[i] < low) low = closes[i];
  }
  return low;
}

// True when this close is a confirmed dip: down DIP_BPS from the close
// DIP_BARS ago, and up BOUNCE_BPS from the low of the last LOW_BARS bars.
// Needs DIP_BARS + 1 closes before it can say anything.
function entrySignal(close: bigint): boolean {
  if (closes.length <= DIP_BARS) return false;
  const reference = closes[closes.length - 1 - DIP_BARS];
  const low = lowestOfLast(LOW_BARS);
  const dipped = (reference - close) * BPS >= reference * BigInt(DIP_BPS);
  const bounced = (close - low) * BPS >= low * BigInt(BOUNCE_BPS);
  return dipped && bounced;
}

// Why the open trade should close on this bar, if it should: the
// take-profit, the stop-loss, or the hold running out — all judged against
// the buy's own fill price, never against a later mark.
function exitReason(close: bigint, seq: number): 'take-profit' | 'stop-loss' | 'max-hold' | null {
  if (openTrade === null) return null;
  if (openTrade.fillPrice <= 0n) throw new Error('open trade has no fill price');
  if (close * BPS >= openTrade.fillPrice * (BPS + BigInt(TAKE_BPS))) return 'take-profit';
  if (close * BPS <= openTrade.fillPrice * (BPS - BigInt(STOP_BPS))) return 'stop-loss';
  if (seq - openTrade.fillSeq >= MAX_HOLD_BARS) return 'max-hold';
  return null;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    closes.push(close);

    // Fold in this batch's fills first: a buy opens the trade (its exact
    // fill price anchors the exits), a sell closes it.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        openTrade = { fillPrice: BigInt(fill.price), fillSeq: state.seq };
      } else {
        openTrade = null;
      }
    }

    const held = state.positions.get(SYMBOL);
    const holding = held !== undefined && held.qty > 0n;

    // Holding: close on take-profit, stop-loss or max hold. A position
    // whose buy fill was never recorded still counts as holding: never
    // stack a second buy on top of it.
    if (holding) {
      if (openTrade !== null && exitReason(close, state.seq) !== null) {
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat: buy the dip only once the bounce has confirmed it.
    if (state.cash < MIN_NOTIONAL) return [];
    if (entrySignal(close)) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
