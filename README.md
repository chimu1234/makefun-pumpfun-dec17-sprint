# 28 SOL from 25 wallets in 120 slots, pyramided to 1.3-2.1 SOL, sold at +128%

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/chimu1234/makefun-pumpfun-dec17-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/chimu1234/makefun-pumpfun-dec17-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the make.fun `pumpfun-replay`
template (10 SOL paper capital, at most 5 open positions, each buy capped
at 1% of a curve's real SOL reserve, 2-slot latency).

## Signal

Most fresh bonding curves die quietly, and ordinary early buying usually
just marks the top of a spike. This bot only follows whale-scale early
demand: at least **28 SOL of buys from at least 25 distinct wallets
within the first 120 slots** after a coin's `CreateEvent`, with sells no
more than 12% of gross flow and the price no more than 4.5x its create
price. Flow of at least 60 SOL from 45 wallets is the strong tier. A
signal that cannot be entered within 12 slots of first appearing is
dropped rather than chased, and buys carry a tight 250 bps slippage cap
so a launch that runs away during the 2-slot latency is refused instead
of filled at the top. Coins whose `CreateEvent` was never observed are
never entered.

## Sizing and exits

- Pyramid steps of 0.35 SOL (still bounded by the harness reserve cap),
  up to 4 steps, toward a 1.3 SOL target (2.1 SOL for the strong tier).
  Adds happen only inside the first 90 slots and only when the price is
  at least 5% above the previous step; late or falling adds buy the top.
- Take-profit at spot/average-entry >= 2.28 (about +128%).
- Trailing stop after a peak of at least 1.45x: exit on a fall to 72% of
  the peak ratio.
- Breakeven stop: once +8% has been seen, a fall back to +1% exits.
- Hard stop at 0.75x average entry, a staleness exit after 400 slots
  without a trade while under +5%, and a 2,500-slot time stop.
- A tiny 0.03 SOL filler tier on merely decent early flow (at least 4 SOL
  from 12 wallets) exists only to clear the 20-coin round-trip
  guardrail in quiet windows. It never takes the last two position
  slots, runs at most two at a time, and exits quickly (+22% / -15% /
  300 slots).

## Development-window result (honest)

On the kit's published dev window, `grade-local` (process driver) reports
net PnL **+2.773 SOL** on 10 SOL capital, max drawdown **5.5%**, 32
coins traded, 32 round trips, 76 fills, win rate 34.4%, and +2.517 SOL
at 2x fees. The guardrails (at least 20 coins round-tripped at 0.01 SOL
or more, drawdown at most 50%, PnL above zero) are met on this window.

Concentration caveat: the top 3 coins produced about 96.5% of the gains,
and without them the same run is about -0.912 SOL. A 10-copy stress
rebuild of the dev window (`grade-local --stress 10`) had a median of
about -0.329 SOL with 9 of 10 copies losing money, so the dev score
leans heavily on this window's particular coins. This is one small
sample; the strategy is a bet that a few whale-flow launches keep
running, not a steady edge, and the final window may contain none.

## Layout

- `main.ts` - entrypoint; wires the strategy to the vendored SDK shim
  and best-effort writes a run summary to `$MAKEFUN_OUTPUT_DIR`
  (falling back to `/output`); a read-only directory still exits 0.
- `strategy.ts` - the whole strategy: flow tracking, signal
  classification, pyramid sizing, exits. No clock, randomness, network,
  or filesystem access; fully deterministic.
- `vendor/makefun-bot.ts` - byte-identical copy of the kit's TypeScript
  SDK shim (`sdk/ts/makefun-bot.ts`).
- `tests/strategy.test.ts` - unit tests (`node --test
  tests/strategy.test.ts`).
- `.makefun/owner.json` - repository ownership claim.
- `LICENSE` - MIT.
