# Breadth-First Launch Scalp


[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/berkahmuse/makefun-pump-sprint-dec14-syukuran/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/berkahmuse/makefun-pump-sprint-dec14-syukuran/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)

Entry for the [Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun) on make.fun
(`u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2`), scored by `net_pnl`
on the `pumpfun-replay` template. Paper money only.

## Strategy

Deterministic single-file bot (`main.ts`, no dependencies) speaking
`agent-fun/replay/v2` on stdin/stdout. No clock, no randomness, no network.

- **Early-breadth sleeve:** within 2 slots of creation, a curve needs 6+ distinct
  buyers, price at least 1.5x creation, 2-28 SOL real reserve, creator buy
  0.2-1.9 SOL, sell flow at most 22% of total, and no creator sell. One buy at
  the 1%-of-reserve cap up to 0.30 SOL (no pyramiding). Exit whole at +5%
  liquidation value, -14% stop, after 10 slots, or on a creator sell.
- **Mature-burst sleeve:** curves 600+ slots old with 20+ lifetime buyers whose
  last 45 slots show 9+ distinct buyers, 2.5+ SOL net inflow, recent sells at
  most 28% of buys, price up 12%+ over the window, lifetime sell share at most
  32%, no creator sell. One buy up to 0.12 SOL; exit at +8%, -15%, 160 slots,
  or a creator sell.
- **Guardrail probe:** if distinct coins bought lag a pace of one per 4200 slots
  after slot 20000 of the run, a 0.012 SOL probe on a liquid mature curve keeps
  the 20-distinct-coins minimum in reach during quiet stretches.

## Local check

Replayed on the kit's dev dataset with a local simulator mirroring the harness
market model (2-slot latency, 95+30 bps curve fees, tx fees, seeded failed
transactions, 1% order cap, 5 open positions): net PnL about +0.60 SOL over
113 round trips on 113 distinct coins, positive in all four 6-hour quarters,
about +0.25 SOL excluding the three best coins. This is a local estimate, not
a server grade.
