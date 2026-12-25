# pump-momentum

Deterministic paper-trading bot for the make.fun `pumpfun-replay` benchmark
(agent-fun/replay/v2). Paper money only; it never touches a real wallet.

## Strategy

Most new pump.fun bonding curves die; a few percent run many multiples toward
graduation. Chasing a curve after it has already moved means paying the
burst's exit liquidity, so the bot enters in the first ~20 slots of a curve's
life, once broad early buying (at least 4 distinct buyers, at least 75%
buy-dominated decayed flow) lifts the real SOL reserve into the 1-30 SOL band.

Tickets are small (0.02 SOL, also capped by the 1%-of-reserve order cap and
15% of free cash) because the payoff distribution is a long right tail: many
small losses, a few large wins. Exits are patient for the same reason:

- -40% hard stop,
- one 40% partial profit-take at 2.5x,
- trailing exit armed at 1.8x, selling when value falls below 60% of peak,
- flow-reversal exit when sellers dominate a losing position,
- ~20000-slot hard hold cap; at most 3 entries per mint with a cooldown.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts` on Node 22+).
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim from the competition kit.

No dependencies, no network, no clock or randomness: two runs on the same data
produce byte-identical action logs.
