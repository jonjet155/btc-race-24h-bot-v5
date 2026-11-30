# BTC race 24h bot v5 — Scalp Washout

![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)
![Rank](https://make.fun/badge/btc-race-24h-20261130-0200/jonjet155/btc-race-24h-bot-v5/rank.svg)
![Reward](https://make.fun/badge/btc-race-24h-20261130-0200/jonjet155/btc-race-24h-bot-v5/reward.svg)

Entry for the make.fun competition **btc-race-24h-20261130-0200** — a 24-hour
live race trading Coinbase Wrapped BTC (CBBTC) against USDC, minute by minute,
starting from 1,000 USDC, long only.

## Strategy: Scalp Washout

Two arms, both decided on each bar's close (fills land at the next bar's
open), using closes only — RSI(14) Wilder, EMA(20) and a 240-bar trailing
high. Every exit is per lot, from that lot's own fill price.

- **Arm 1 — Washout (full size):** when price has drawn down ≥ 1.5% (shallow)
  or ≥ 3.5% (deep) from its 240-bar trailing high, RSI(14) < 35 and the close
  ticks up, buy with all cash. Max 2 shallow + 2 deep episodes per window.
  Exits: shallow TP +2.4% / SL −1.5%, deep TP +3.0% / SL −2.0%, time stop
  420 bars.
- **Arm 2 — Scalp (keeps the bot trading):** when the close sits ≥ 0.4%
  below EMA(20), RSI(14) < 48 and the close ticks up, buy 25% of cash.
  Scalp exposure is capped at 50% of equity, with a 10-bar cooldown between
  scalp buys. Exits: TP +0.4% / SL −0.4% / time stop 120 bars.
- **Anti-idle insurance:** if the bot still has zero fills by bar 1000 (or
  1200), it buys 25% of cash on a mild dip with RSI < 45 (or < 50) and a
  tick-up, exiting like a scalp lot — so the bot never sits out the race.
- **Guardrails:** no entries after bar 1350; circuit breaker sells
  everything and halts if equity falls to 95% of peak equity; 15-bar
  cooldown after a washout-lot exit before a new washout entry.

The dev window (30 Nov 2026) was flat and choppy (+0.15%, 2.58% max
drawdown): every kit baseline lost money on it, while this design targets
the washout-recovery moves that won the previous 24h final.

## Layout

- `main.ts` — the bot (Node 22, standard library only).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's
  agent-fun/bars-replay/v1 shim.
- `LICENSE` — MIT.

## Run locally

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```
