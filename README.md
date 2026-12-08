# Pump.fun 6H Paper Bot — Clean-Pump Momentum

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/funtoons/pumpfun-6h-paper-bot-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/funtoons/pumpfun-6h-paper-bot-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only: 10 SOL,
at most 5 open positions, buys capped at 1% of a coin's real SOL reserve
per batch, fills 2 slots after the order.

## Strategy

Most new pump.fun curves die, and a pump that has already seen heavy
selling is distribution, not momentum. The bot buys only a "clean pump":
price 1.6–1.9× the create price within 10 minutes of creation, at least
10 distinct buyers, and at most 0.25 SOL of cumulative sell volume.
Stake is 0.07 SOL per coin (near the size cap at that reserve level);
scaling in over later batches tested worse, so it does not chase.

Exits are fast, because momentum here decays in minutes: take-profit at
1.8× cost, stop-loss at 0.7×, a 30% trailing stop once the mark reaches
1.2×, an exit when 1 SOL of sell volume lands within a minute, a stale
exit for a coin that stopped trading while losing, and a 15-minute hard
time exit. One entry per coin, never a re-entry.

Guardrails (a ≥0.01 SOL round trip on ≥20 coins, max drawdown ≤50%):
stakes sit well above the minimum and exposure is a small slice of the
10 SOL. The final window is 6 hours, so the bot tracks round-trip pace
(about 4 finished coins per elapsed hour); falling behind pace relaxes
the entry filter at minimum stake to secure the 20-coin bar, staying
ahead trades only clean pumps. A kill switch stops new risk if equity
falls to 8.5 SOL.

Deterministic: no clock, no randomness, no network. Time comes from
event timestamps in the batch data; candidate coins are scanned in a
stable sorted order. The two grading executions produce byte-identical
action logs.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's zero-dependency SDK shim, copied
  as the kit instructs
- `.makefun/owner.json` — wallet claim file
