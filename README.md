# pump-sprint-20261213

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Kkajasd/pump-sprint-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Kkajasd/pump-sprint-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

**Second Look Sprint** — a deterministic paper-trading bot for make.fun's
`pumpfun-replay/v2` harness, ranked by net PnL on 10 paper SOL over a fresh
6-hour pump.fun replay. No real funds are ever touched.

## Strategy

The first vertical spike of a pump.fun climb usually fades. What survived
on the published dev window was the *second* look: a coin already up at
least 40% over ~188 slots, whose uptrend was already in place 113 slots
earlier and whose price has not fallen back below that earlier level,
kept rising over the next minute or so far more often than a fresh spike,
a dip, a new launch or a one-off whale buy — all of which bled. This
sprint version adds:

- **A buy-flow filter.** Most recent trades must be buys, so a climb being
  sold into never qualifies, however good the chart looks. A real crowd
  (many trades, many distinct buyers), a young curve, healthy real
  reserves and no vertical final lurch are also required.
- **Breadth timing scaled to 6 hours.** Tiny guardrail trades unlock
  early enough that the 20-distinct-coin minimum is met well before the
  end of a ~101k-slot window, with a last-resort tier near the close.
- **Tiered sizing and quick exits.** Confirmed climbs get the largest
  orders, weaker confirmations smaller ones; every order stays under the
  1%-of-real-reserve cap. Exits: a hard time exit (~80 slots), a +15%
  take-profit, a −16% stop-loss, an early momentum-break cut and a
  trailing exit. New risk shrinks after a solid gain, stops after a large
  gain, and stops after a deep loss (tiny breadth trades excepted).

On the kit's dev window (24 h, `grade-local --driver process`) this
configuration finished at about **+0.17 SOL** over 71 round trips on 55
distinct coins, max drawdown ~0.6%, guardrails compliant, and the two
executions reproduced byte-for-byte. The final window is a fresh 6 hours,
so that number is a sanity check, not a promise.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout (hello / batch /
reply / done) through the vendored shim in `vendor/makefun-bot.ts`.
Node 22.18+; no dependencies, no network, no clock, no randomness — the
same input always produces the same orders.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
