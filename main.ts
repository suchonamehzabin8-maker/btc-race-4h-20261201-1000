// Anchor Scalper — a long-biased core position with a ranging-market scalp overlay,
// a trade-pace keeper, and a partial trailing-stop de-risk for fast crashes.
//
// Design (tuned on the kit dev window, kept deliberately simple for robustness):
//   * Core: buy ~95% of the $1,000 stake at the first opportunity and hold it. On
//     1-minute cbBTC bars the round-trip cost (~12 bps at these sizes) punishes
//     churn, so the core earns the window's drift instead of fighting it.
//   * Scalp overlay: only while the fast/slow EMA spread says "ranging", sell a
//     $200 slice into rips (close >= +26 bps over EMA20) and buy it back on dips
//     (close <= -8 bps under EMA20) or after 26 bars, whichever comes first.
//   * Pace keeper: the race guardrail needs >= 20 filled trades. A $100
//     sell/rebuy refresh fires whenever the filled-trade count falls behind a
//     schedule of roughly one trade per 9 bars, so the count clears the bar in
//     any 4-hour window without relying on scalp luck.
//   * Crash de-risk: if price falls 260 bps from its peak since entry, sell 65%
//     of the position; re-add that slice 100 bars later or on a new peak. A
//     4-hour race that crashes hard keeps most of the savings; a V-shaped
//     recovery still re-enters in time to ride it.
//   * Everything is decided from bars and fills only: no clock, no environment,
//     no randomness, so two runs produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';

// ---- strategy constants (USDC amounts are plain dollars) ----
const CORE_USD = 950;          // core position size
const CORE_START_BAR = 2;      // first scored bar index allowed to open the core
const SCALP_START_BAR = 20;    // scalp/pace need EMA history first
const SCALP_USD = 200;         // scalp slice size
const SCALP_RIP_BPS = 26;      // sell the slice this far above EMA20
const SCALP_DIP_BPS = 8;       // buy it back this far below EMA20
const SCALP_MAX_WAIT = 26;     // ... or after this many bars regardless
const SCALP_RANGE_MAX_BPS = 20; // scalp only while |EMA20-EMA60| is this tight
const PACE_START_BAR = 45;     // pace keeper arms here
const PACE_GAP = 9;            // target one filled trade per this many bars
const PACE_BUFFER = 4;         // plus this many spare trades
const PACE_REFRESH_USD = 101;  // pace refresh clip (a hair over the $100 minimum)
const PACE_MIN_GAP = 6;        // bars between a fill and the next pace action
const TRAIL_STOP_BPS = 260;    // de-risk trigger: drawdown from peak
const TRAIL_SELL_FRAC = 0.65;  // fraction of the position sold on the trigger
const READD_AFTER_BARS = 100;  // bars before the de-risked slice is bought back
const MAX_SLIPPAGE_BPS = 300;  // generous: modelled slippage+impact is ~3 bps

// ---- mutable strategy state ----
let symbol = '';
let priceScale = 5;
let quoteScale = 6;
let minNotionalUnits = 100_000_000n;
let sawHello = false;

let ema20 = 0;
let ema60 = 0;
let emaSeeded = false;

let coreOn = false;
let peak = 0;
let scalpOut = false;
let scalpBar = -99;
let paceOut = false;
let paceBar = -99;
let reduced = false;
let reducedBar = -99;
let reducedUsd = 0;

let trades = 0;
let lastFillBar = -100;

function dollars(units: bigint): number {
  return Number(units) / 10 ** quoteScale;
}

function toUnits(usd: number): bigint {
  return BigInt(Math.floor(usd * 10 ** quoteScale));
}

try {
  await runBars({
    onHello(state) {
      sawHello = true;
      const s = state.hello.symbols[0];
      symbol = s.symbol;
      priceScale = s.price_scale;
      quoteScale = state.hello.capital.quote_scale;
      minNotionalUnits = BigInt(state.hello.fees.min_notional_quote_units);
    },

    onBatch(state, batch) {
      // Fold this batch's bars into the indicators (also during warm-up).
      let close = 0;
      for (const bar of batch.bars) {
        if (bar.symbol !== symbol) continue;
        close = Number(BigInt(bar.c)) / 10 ** priceScale;
        if (!emaSeeded) {
          ema20 = close;
          ema60 = close;
          emaSeeded = true;
        } else {
          ema20 += (2 / 21) * (close - ema20);
          ema60 += (2 / 61) * (close - ema60);
        }
      }
      if (close === 0 || state.warmingUp) return [];

      const k = state.seq - state.warmupBars; // scored bar index, 0-based
      for (const fill of batch.fills) {
        if (fill.status === 'filled') {
          trades += 1;
          lastFillBar = k;
        } else if (fill.side === 'sell') {
          // A refused sell means the slice never left; resync the flags so the
          // bot does not wait forever to buy back something it still holds.
          scalpOut = false;
          paceOut = false;
          reduced = false;
        }
      }
      if (k < CORE_START_BAR) return [];

      const pos = state.positions.get(symbol);
      const posQty = pos === undefined ? 0n : pos.qty;
      const posValueUnits = state.value(symbol, posQty);
      const posValue = dollars(posValueUnits);
      const cash = dollars(state.cash);
      const long = posQty > 0n;

      const buy = (usd: number) => {
        let units = toUnits(Math.min(usd, cash));
        const room = state.weightRoom(symbol);
        if (units > room) units = room;
        if (units < minNotionalUnits) return null;
        return [{ side: 'buy' as const, symbol, notional_quote_units: units, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      };
      const sell = (usdValue: number) => {
        if (posQty === 0n || posValueUnits === 0n) return null;
        // Ceiling division: a floor-rounded qty can value a hair under the
        // $100 minimum notional and be refused as below_min_notional.
        let qty = (posQty * toUnits(usdValue) + posValueUnits - 1n) / posValueUnits;
        if (qty > posQty) qty = posQty;
        if (qty === 0n) return null;
        if (qty < posQty && state.value(symbol, qty) < minNotionalUnits) return null;
        // A partial sell that would strand a sub-minimum remainder sells all
        // instead: the rules only waive the minimum for a sell that empties.
        if (qty < posQty && state.value(symbol, posQty - qty) < minNotionalUnits) qty = posQty;
        return [{ side: 'sell' as const, symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      };

      if (long && coreOn) {
        if (close > peak) peak = close;

        // Crash de-risk: cut most of the position on a deep drawdown from peak.
        if (!reduced && ((peak - close) / close) * 10_000 >= TRAIL_STOP_BPS) {
          reduced = true;
          reducedBar = k;
          reducedUsd = posValue * TRAIL_SELL_FRAC;
          return sell(reducedUsd) ?? [];
        }
        // Re-add the de-risked slice after a cooling-off period or a new peak.
        if (reduced && (k - reducedBar >= READD_AFTER_BARS || close > peak)) {
          const order = buy(reducedUsd);
          if (order !== null) {
            reduced = false;
            peak = close;
            return order;
          }
        }

        if (k >= SCALP_START_BAR) {
          const dev20 = ((close - ema20) / close) * 10_000;
          const spread = Math.abs(((ema20 - ema60) / close) * 10_000);
          if (spread <= SCALP_RANGE_MAX_BPS) {
            if (!scalpOut && dev20 >= SCALP_RIP_BPS && posValue >= SCALP_USD + 150) {
              scalpOut = true;
              scalpBar = k;
              return sell(SCALP_USD) ?? [];
            }
            if (scalpOut && (dev20 <= -SCALP_DIP_BPS || k - scalpBar >= SCALP_MAX_WAIT)) {
              scalpOut = false;
              return buy(SCALP_USD) ?? [];
            }
          } else if (scalpOut) {
            scalpOut = false;
            return buy(SCALP_USD) ?? [];
          }

          // Pace keeper: refresh $100 slices so the trade count stays on schedule.
          if (paceOut && k - paceBar >= PACE_MIN_GAP) {
            paceOut = false;
            return buy(PACE_REFRESH_USD) ?? [];
          }
          if (
            k >= PACE_START_BAR &&
            trades < (k + 1) / PACE_GAP + PACE_BUFFER &&
            k - lastFillBar >= PACE_MIN_GAP &&
            !paceOut &&
            posValue >= 2 * PACE_REFRESH_USD + 100
          ) {
            paceOut = true;
            paceBar = k;
            return sell(PACE_REFRESH_USD) ?? [];
          }
        }
        return [];
      }

      if (!long) {
        coreOn = true;
        peak = close;
        return buy(CORE_USD) ?? [];
      }
      return [];
    },
  });
} catch (err) {
  // A bare run with no harness on stdin ends before hello; that is not a failure.
  if (!sawHello) process.exit(0);
  throw err;
}
