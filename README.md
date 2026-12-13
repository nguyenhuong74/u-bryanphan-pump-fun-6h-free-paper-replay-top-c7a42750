# Flat-Launch Scalper

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/nguyenhuong74/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/nguyenhuong74/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

**Flat-Launch Scalper** is a deterministic paper-trading bot for the
[“Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)”](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
competition. It trades 10 SOL of paper money on a live 6-hour pump.fun
replay and is scored on net PnL.

## The strategy

On pump.fun the whole move of a new coin happens in its first seconds: the
creator's opening buy and the first buyers push the price up ~17% (median)
inside the create slot, and after that a typical coin is flat to down.
Coins that already ran 30–100% in their first slots keep falling; coins
that never ran stay flat. A bot cannot buy the create price — orders fill
two slots later and the size cap (1% of real SOL) is zero until real SOL
arrives — so chasing the spike is buying the top.

This bot therefore buys **only flat launches**:

- **Age 0–3 slots** since the `CreateEvent`, decided once, never revisited.
- **Price still within 15% of its create price** — it has not spiked yet.
- **At least 1 SOL of real reserve**, so the 1% size cap still allows a
  0.01 SOL buy (the size a counted round trip needs).
- **A small, real opening crowd:** 1–3 distinct non-creator buyers. A
  launch bundled by many wallets in its first slots is a coordinated dump
  waiting to happen.
- **A restrained creator:** the creator's own buys in the create slot are
  at most 2.5 SOL, and the creator has not sold before entry.

Each position risks a fixed **0.10 SOL** (capped at 1% of the coin's real
SOL reserve), one buy per coin, no pyramiding, no partials — every extra
order pays a fixed 105,000-lamport tx fee, and on these small stakes that
fee is the whole edge.

## Exits

A position is sold whole on the first of:

- **Take profit +15%** over its cost (curve fees included),
- **Stop loss −12%** under its cost,
- **Time limit:** 15 slots held,
- **Creator exit:** the creator sells while the bot holds.

## Guardrail pacing

The competition requires a round trip of at least 0.01 SOL on each of at
least 20 coins. The bot counts its own counted coins against elapsed block
time (target: 30 coins per 6 hours). If it falls behind pace it relaxes
only the run-up cap, tier by tier (15% → 30% → 60%), so a slow window
still clears 20 coins while a busy window stays on the strict filter.

## Run it

The bot speaks `agent-fun/replay/v2` on stdin/stdout (a `hello`, then one
`batch` per slot, then `done`) and answers each batch with one `reply`
carrying its orders. It needs Node 22+ and nothing to install:

```sh
node main.ts
```

It reads only the batches the harness sends plus the code shipped in this
repository. It is deterministic: no clock, no randomness, no network, no
I/O beyond stdin/stdout, so two runs produce byte-identical action logs.

## Layout

- `main.ts` — the whole strategy (entry filter, exits, pacing).
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored unchanged.
- `.makefun/owner.json` — the claim file naming the payout wallet.
- `LICENSE` — MIT.
