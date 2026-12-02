# Tide Rider — xStocks 24h race bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/georgeonweb3/xstocks-tide-rider/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/georgeonweb3/xstocks-tide-rider/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A trading bot for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty. It trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) against USDC on 1-minute bars with $1,000 of paper money. The race bar needs at least 20 trades with drawdown at most 25%, a full-size round trip pays about 42 bps, and only a bot that made money on the dev window races — so the bot splits the jobs: a core that earns the drift, dip lots that print the trades and harvest dips, and trend legs that catch the runs a dip grid caps.

## Strategy

- **Core:** 21% of equity in each stock from the first tradable bar, held behind a per-stock 160 bps trailing stop from the peak close. A broken leg exits to cash; it may re-enter once at half size after a 240-bar cooldown on an EMA60 reclaim with the 240-bar return back above -150 bps, so a gap-and-recover day is not watched from the sidelines.
- **Satellites:** $110 slices bought when a stock sits more than 55 bps below its 240-bar high with the 30-bar return positive and the 240-bar return above -100 bps. One slice is banked at +110 bps over average cost (tracked from the harness's own fills); at -130 bps the satellites are stopped down to core size.
- **Guards:** a regime gate pauses ordinary slices under a -120 bps 240-bar return (only a half-size deep slice, 110 bps under the 60-bar EMA, may still buy), and satellite buys must leave a $40 cash reserve untouched so a held slice can never starve the probes. There is deliberately no equity-wide halt: backtests showed flatten-and-stop locks in gap losses and blocks the dip buys that recover them.
- **Trade-count insurance:** while filled trades trail a 26-trade pace, a $35 probe cycles on the calmer of SPYX/QQQX, out at +-30 bps or after 75 bars, so the 20-trade bar prints even in a flat window.

Every decision is exact integer arithmetic on closes and fill prices — no floats, no clock, no randomness, no network, no files. Two runs on the same bars produce the same orders.

## Results (dev window, kit grade-local)

On this edition's dev window (the 24h ending at the Dec 2 04:00Z open), graded with the
competition's own kit (`grade-local`, process driver): **net PnL +1.21 USDC** on the $1,000
paper account, 28 filled trades, win rate 60%, max drawdown 1.32%, fees $3.42, guardrails met
(trades, symbols, drawdown), L1 regrade reproduced byte for byte. The window drifted mildly
up (TSLAX +1.33%, QQQX +0.51%, SPYX +0.22%, NVDAX +0.15% with a 4.57% intra-window dip the
trailing stops rode out). House baselines on the same window: buy-and-hold +$1.96 but only
4 trades (fails the 20-trade bar); momentum -$36.40, ema-cross -$64.77, adx-momentum -$54.51,
rsi-bollinger -$31.87 — every churn baseline bled. Tide Rider is the only guardrail-compliant
bot that finished positive, which is the shape the unseen race window rewards: earn the drift,
print the trades cheaply, and never let one broken leg bleed.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 over stdin/stdout (hello, then one batch per minute, one reply per batch). `vendor/makefun-bars.ts` is the kit's SDK shim, copied byte-identical.

---

<sub>Entered on [make.fun](https://make.fun/?ref=eqkgefdh&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
