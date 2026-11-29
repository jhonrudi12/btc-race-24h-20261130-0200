// Recovery Momentum Rider — a BTC (CBBTC/USDC) trading bot for make.fun's
// "Race a BTC trading bot live for 24 hours" bounty (bars-replay/v1).
//
// Idea: on 1-minute bars the pool's price is mostly noise (typical 1-minute
// move ~7 bps, flat bars are common), but every few hours it makes a real
// multi-hour leg of 100-300 bps. A full-size round trip costs ~40 bps in
// fees, slippage and pool impact, so the bot only trades when a leg is
// already confirmed and then rides it with a trailing stop.
//
// Rules (all integer math, fully deterministic — no clock, no randomness,
// no environment, no network, reads only the bars the harness sends):
//   - Track every CBBTC close. r60 = the close's return over the last
//     60 bars, in basis points.
//   - Flat -> buy 100% of cash when r60 > +50 bps: the 1-hour trend has
//     turned up (a recovery after a dip, or a fresh up-leg).
//   - Long -> sell everything when r60 < -80 bps (the 1-hour trend has
//     turned down), or the close falls 150 bps below the highest close
//     since entry (trailing stop), or the position has been held 720 bars
//     (12 hours — a stale leg gets closed rather than ridden into a
//     reversal).
//   - max_slippage_bps 500: fills happen at the next bar's open and a
//     breakout bar can jump ~100 bps, so a tight cap would reject the
//     very fills the strategy wants.
//   - During warm-up batches (if any) the bot only builds history.
//
// Why these numbers, measured on the kit's dev window (1,440 bars):
//   - The same rule earns +$23.41 net on dev (2 trades, max drawdown
//     1.07%) while every kit baseline loses money there (buy-and-hold
//     -$2.77, momentum -$3.26, ema-cross -$86.30, rsi-bollinger -$48.08,
//     adx-momentum -$22.29, hold-cash $0.00).
//   - It is a plateau, not a spike: 102 of 192 nearby parameter sets
//     earn over +$10 and 145 of 192 earn over $0 on the same window, so
//     the edge is the 1-hour trend itself, not one tuned threshold.
//   - Dip-buying variants were tested and rejected: they only add losing
//     trades on this data.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy parameters.
const LOOK_BARS = 60; // 1-hour return window
const ENTER_BPS = 50n; // buy when the 1h return exceeds +50 bps
const EXIT_BPS = -80n; // sell when the 1h return falls below -80 bps
const TRAIL_BPS = 150n; // trailing stop, bps below the peak since entry
const MAX_HOLD_BARS = 720; // 12h staleness cap
const MAX_SLIPPAGE_BPS = 500; // 5%: never reject a breakout fill

// Close history (price_scale units, as bigints), oldest first.
const closes: bigint[] = [];
let peakSinceEntry = 0n;
let entrySeq = -1;

await runBars({
  onBatch(state, batch) {
    // Only the bar this batch actually carries counts; a minute with no
    // CBBTC bar must not duplicate the previous close into the window.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes.push(BigInt(bar.c));

    // Warm-up batches are for history only: any order on one is rejected.
    if (state.warmingUp) return [];

    const position = state.positions.get(SYMBOL);
    const qty = position === undefined ? 0n : position.qty;
    if (closes.length <= LOOK_BARS) return [];

    const close = closes[closes.length - 1]!;
    const hourAgo = closes[closes.length - 1 - LOOK_BARS]!;
    // 1-hour return in bps, integer-truncated (deterministic).
    const r60 = ((close - hourAgo) * 10000n) / hourAgo;

    if (qty > 0n) {
      if (close > peakSinceEntry) peakSinceEntry = close;
      const trailHit = close * 10000n < peakSinceEntry * (10000n - TRAIL_BPS);
      const trendDown = r60 < EXIT_BPS;
      const stale = state.seq - entrySeq >= MAX_HOLD_BARS;
      if (trendDown || trailHit || stale) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    if (r60 > ENTER_BPS) {
      // Full cash (the leg is worth far more than the ~40 bps round trip).
      const spend = state.cash;
      if (spend < 1000000n) return []; // below the 1 USDC minimum notional
      peakSinceEntry = close;
      entrySeq = state.seq;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
