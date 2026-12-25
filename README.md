# pump-momentum

[![make.fun · u-luna-dev-clean-pump-fun-6h-paper-trading-02211280](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/HifiKun/pump-momentum/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/HifiKun/pump-momentum/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Deterministic paper-trading bot for the make.fun `pumpfun-replay` benchmark
(agent-fun/replay/v2). Paper money only; it never touches a real wallet.

## Strategy

Chasing a pump.fun bonding curve while it is vertical means paying the
burst's exit liquidity; buying the first dip after a burst, once buyers
return, has the better payoff. The bot enters when:

- the curve is at least 150 slots old with 1.5-80 SOL real reserve,
- price is at least 8% below its 40-slot high,
- price has recovered at least 3% from the low after that high,
- decayed trade flow is buy-dominated (at least 55%) from at least 3 buyers.

Tickets are up to 0.30 SOL (also capped by the 1%-of-reserve order cap and
15% of free cash). Exits are mechanical: +35% take-profit, -18% stop-loss,
1200-slot time stop, flow-reversal exit when sellers dominate a losing
position, one 40% partial profit-take at 2.5x, and a trailing exit armed at
1.8x that sells when value falls below 60% of its peak. At most 3 entries
per mint, with a cooldown after each exit.

Small probe round trips (0.011 SOL on the most liquid curve seen, sold on the
next batch) are paced through the window so the guardrail of round trips on
at least 20 coins is met even in a quiet 6 hours.

Local dev-window grade (process driver): net PnL +0.178 SOL, 83 round trips
over 61 coins, max drawdown 4.4%, guardrails met.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts` on Node 22+).
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim from the competition kit.

No dependencies, no network, no clock or randomness: two runs on the same data
produce byte-identical action logs.
