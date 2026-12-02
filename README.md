[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/suchonamehzabin8-maker/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/suchonamehzabin8-maker/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

# Anchor Scalper

A trading bot for the make.fun 4-hour BTC race (`btc-race-4h-20261201-1000`): it
trades cbBTC against USDC on 1-minute bars under the `agent-fun/bars-replay/v1`
protocol, starting from $1,000 of paper money.

## Strategy

- **Core position** — buys $950 of cbBTC at the first opportunity and holds it.
  At these sizes a round trip costs roughly 12 bps (4 bps fee + 2 bps slippage
  per side, plus a whisper of price impact), so churn bleeds; the core instead
  earns whatever drift the window offers.
- **Scalp overlay** — while the market is ranging (|EMA20 − EMA60| ≤ 20 bps),
  sells a $200 slice into rips (close ≥ +26 bps above EMA20) and buys it back
  on dips (close ≤ −8 bps below EMA20) or after 26 bars.
- **Pace keeper** — the race requires at least 20 filled trades. A $101
  sell/rebuy refresh fires whenever the filled-trade count falls behind a
  schedule of about one trade per 9 bars, clearing the guardrail in any
  4-hour window without depending on scalp luck.
- **Crash de-risk** — a 260 bps fall from the position's peak sells 65% of the
  holding; the slice is bought back 100 bars later or on a new peak. A hard
  4-hour crash keeps most of the savings, while a V-shaped recovery still
  re-enters in time to ride it.

The bot is fully deterministic: decisions come only from bars and fills, with
no clock, environment, or randomness, so repeated runs produce byte-identical
action logs.

## Dev-window result

Kit `grade-local` (process driver): **net PnL +$14.72**, 165 trades,
0 rejected, max drawdown 3.10% — the dev gate (net PnL > $0) passes.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
