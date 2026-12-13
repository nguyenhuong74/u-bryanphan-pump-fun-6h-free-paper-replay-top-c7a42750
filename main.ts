// Flat-Launch Scalper — a pump.fun 6h paper-replay bot.
//
// Idea, in one paragraph: on pump.fun the whole move of a new coin happens in
// its first seconds. The creator's opening buy and the first flurry of buyers
// push the price up ~17% (median) inside the create slot, and after that the
// price of a typical coin is flat to down: coins that already ran 30-100% in
// their first slots keep falling, and coins that never ran stay flat. A bot
// cannot buy the create price — orders fill two slots later and the size cap
// (1% of real SOL) is zero until real SOL arrives — so chasing the spike is
// buying the top. The only ground where the forward return is not negative
// is the set of launches that have NOT spiked yet. This bot therefore buys
// only flat launches: coins a few slots old whose price is still within 15%
// of its create price, that already hold at least 1 SOL of real reserve (so
// the 1% cap still allows a counted round trip), with a small, non-bundled
// opening crowd and a creator who has not sold. It risks a fixed small stake,
// takes profit fast (+15%), cuts losers fast (-12%), never holds past 15
// slots, and leaves at once when the creator sells. One buy per coin, no
// pyramiding, no partials: every extra order pays a fixed 105k-lamport tx
// fee, and on these small stakes that fee is the whole edge.
//
// A pace guard keeps the entry above the competition's guardrail (a round
// trip of at least 0.01 SOL on each of at least 20 coins): the bot counts its
// own counted coins against elapsed block time, and if it falls behind the
// pace it relaxes only the run-up cap, tier by tier, so a slow window still
// clears 20 coins while a busy window stays on the strict filter.
//
// Deterministic by construction: no clock, no randomness, no I/O. Iteration
// is over insertion-ordered maps fed by the batch stream, and every decision
// is a pure function of the hello message and the batches received so far
// (the hello/ batch/ orders/ slot flow of agent-fun/replay/v2).

import { BPS, LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Curve fee on a sale, protocol (95) + creator (30) bps. */
const CURVE_FEE_BPS = 125n;
/** 1 SOL in lamports, as a number for the small float-free thresholds below. */
const LAMPORTS = 1_000_000_000;

const PARAMS = {
  /** Youngest age (slots since CreateEvent) at which a coin may be bought. */
  minAge: 0,
  /** Oldest age at which a first buy may still be decided. */
  maxAge: 3,
  /** Lamports to aim for per coin (each buy is still capped at 1% of real SOL). */
  stakeLamports: 100_000_000n,
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: 5_000_000n,
  /** Real SOL reserve window at decision time. The 1 SOL floor matters: at
   *  1% of real reserve it is exactly the 0.01 SOL a counted round trip needs. */
  minRealSolLamports: 1_000_000_000n,
  maxRealSolLamports: 30_000_000_000n,
  /** Creator's own buys in the create slot, at most: a creator who funds the
   *  launch with several SOL is either completing it instantly or dumping. */
  maxDevBuyLamports: 2_500_000_000n,
  /** Distinct non-creator buyers seen before entry: at least one real buyer,
   *  at most three — a launch bundled by many wallets in its first slots is
   *  a coordinated dump waiting to happen. */
  minBuyers: 1,
  maxBuyers: 3,
  /** Lamports sold by others / lamports bought, as a ratio cap (10 = no cap). */
  maxSellRatio: 10,
  /** Largest single non-creator sell seen, as a share of the real SOL
   *  reserve before it (10 = no cap). */
  maxBigSell: 10,
  /** Price now over the create price, as a fraction: the strict tier buys
   *  only launches that have not run yet. */
  maxRunup: 0.15,
  /** Creator sold before entry: skip the coin. */
  skipDevSold: true,
  /** Exit when the position is worth this much over its cost (fraction). */
  takeProfit: 0.15,
  /** Exit when it is worth this much under its cost (fraction). */
  stopLoss: 0.12,
  /** Exit after holding this many slots. */
  maxHold: 15,
  /** Exit when the creator sells while held. */
  exitOnDevSell: true,
  /** Slippage allowed on buys; sells go out wide open. */
  buySlippageBps: 10_000,
  sellSlippageBps: 10_000,
  /** Guardrail pacing: counted coins wanted per 6 hours of block time.
   *  Set below the strict tier's natural rate (~29 per 6h on the dev
   *  window) so the relaxations only fire on a genuinely slow window,
   *  not on every ordinary one. */
  paceTargetCoins: 20,
  paceWindowSeconds: 21_600,
  /** Relax the run-up cap this far when the coin pace lags (tier 1, then 2). */
  relaxRunupTier1: 0.3,
  relaxRunupTier2: 0.6,
};

/** What the bot remembers about a launch's opening tape. */
interface Launch {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  /** Creator's own buys in the create slot. */
  devBuy: bigint;
  /** Distinct non-creator buyers seen so far. */
  buyers: Set<Pubkey>;
  /** Lamports bought / sold by non-creators so far. */
  bought: bigint;
  soldByOthers: bigint;
  /** Largest single non-creator sell, as a share of real SOL before it. */
  bigSell: number;
  /** The creator has sold at least once. */
  devSold: boolean;
  /** Trades seen on the curve. */
  trades: number;
}

/** A position the bot opened, with the state its exits need. */
interface Held {
  /** Slot the buy was decided on. */
  openedSlot: number;
  /** Tx fees the position's own fills have paid (added to its cost basis). */
  txPaid: bigint;
  /** Whether the creator had already sold when the position opened. */
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return gross - fee;
}

/** Compare two prices vq/vt without floats: true when a/b >= c/d. */
function priceAtLeast(aVq: bigint, aVt: bigint, bVq: bigint, bVt: bigint): boolean {
  return aVq * bVt >= bVq * aVt;
}

// ---------------------------------------------------------------- state

const launches = new Map<Pubkey, Launch>();
const held = new Map<Pubkey, Held>();
/** Mints with a sell already in flight. */
const selling = new Set<Pubkey>();
/** Mints already bought once: one entry per coin, ever. */
const entered = new Set<Pubkey>();
/** Mints whose buy filled for at least 0.01 SOL: the guardrail's coins. */
const countedCoins = new Set<Pubkey>();
/** Block time of the first event seen, and of the latest one. */
let firstTime: number | null = null;
let lastTime = 0;

/** Fold one batch's events into the launch book. */
function readEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      launches.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        vq0: BigInt(e.virtual_quote_reserves),
        vt0: BigInt(e.virtual_token_reserves),
        devBuy: 0n,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        bigSell: 0,
        devSold: false,
        trades: 0,
      });
    } else if (e.event === 'TradeEvent') {
      const launch = launches.get(e.mint);
      if (launch === undefined) continue;
      const sol = BigInt(e.sol_amount);
      launch.trades += 1;
      const isDev = e.user === launch.creator;
      if (e.is_buy) {
        launch.bought += sol;
        if (isDev && e.slot === launch.createSlot) launch.devBuy += sol;
        else if (!isDev) launch.buyers.add(e.user);
      } else if (isDev) {
        launch.devSold = true;
      } else {
        launch.soldByOthers += sol;
        const rqBefore = BigInt(e.real_quote_reserves) + sol;
        if (rqBefore > 0n) {
          const share = Number((sol * 1_000_000n) / rqBefore) / 1_000_000;
          if (share > launch.bigSell) launch.bigSell = share;
        }
      }
    } else {
      const launch = launches.get(e.mint);
      if (launch !== undefined) {
        // The curve completed: the replay closes any position in it, so the
        // launch is done and never bought again.
        entered.add(e.mint);
      }
    }
    if (e.block_time !== null) {
      if (firstTime === null) firstTime = e.block_time;
      if (e.block_time > lastTime) lastTime = e.block_time;
    }
  }
}

/** Which pace tier the bot is in: 0 while counted coins keep up with the
 *  target rate, 1 when behind by a quarter, 2 when behind by half. The
 *  tiers only relax the run-up cap and the minimum-buyer rule. */
function paceTier(): number {
  if (firstTime === null) return 0;
  const elapsed = Math.min(PARAMS.paceWindowSeconds, Math.max(0, lastTime - firstTime));
  if (elapsed < 600) return 0;
  const due = (PARAMS.paceTargetCoins * elapsed) / PARAMS.paceWindowSeconds;
  if (countedCoins.size >= due) return 0;
  if (countedCoins.size >= due / 2) return 1;
  return 2;
}

function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'buy') return true;
  }
  return false;
}

function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'sell') return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  readEvents(batch);
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
  for (const m of batch.marks) {
    marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
  }

  // Account for the fills that resolved since the last batch: track tx fees
  // against each position's cost basis, count counted coins, and drop held
  // entries the harness itself closed (a complete/flatten/writeoff fill).
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      held.delete(f.mint);
      selling.delete(f.mint);
      continue;
    }
    if (f.status === 'filled') {
      const h = held.get(f.mint);
      if (f.side === 'buy') {
        if (h === undefined) {
          const launch = launches.get(f.mint);
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            devSoldAtOpen: launch?.devSold ?? false,
          });
        } else {
          h.txPaid += BigInt(f.tx_fee_lamports);
        }
        if (BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) countedCoins.add(f.mint);
      } else if (h !== undefined) {
        h.txPaid += BigInt(f.tx_fee_lamports);
      }
    }
  }
  for (const mint of [...selling]) {
    if (!hasPendingSell(state, mint)) selling.delete(mint);
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) {
      held.delete(mint);
    }
  }

  // Exits first: take profit, stop loss, time limit, creator exit.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (selling.has(mint)) continue;
    const launch = launches.get(mint);
    let h = held.get(mint);
    if (h === undefined) {
      h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: launch?.devSold ?? false };
      held.set(mint, h);
    }
    let mk = marks.get(mint);
    if (mk === undefined) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      mk = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
    }
    const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
    const basis = pos.cost_lamports + h.txPaid;
    if (basis <= 0n) continue;
    let exit = false;
    // Compare value against basis with integer math: value >= basis * 1.15
    // becomes value * 100 >= basis * 115, and likewise for the stop.
    if (value * 100n >= basis * 115n) exit = true;
    if (value * 100n <= basis * 88n) exit = true;
    if (state.slot - h.openedSlot >= PARAMS.maxHold) exit = true;
    if (PARAMS.exitOnDevSell && launch !== undefined && launch.devSold && !h.devSoldAtOpen) exit = true;
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: PARAMS.sellSlippageBps });
    selling.add(mint);
  }

  // Entries: only coins that traded in this batch, in batch order, while
  // slots and cash last. A coin is decided once, in its first three slots.
  const tier = paceTier();
  const maxRunup = tier === 0 ? PARAMS.maxRunup : tier === 1 ? PARAMS.relaxRunupTier1 : PARAMS.relaxRunupTier2;
  const minBuyers = tier === 0 ? PARAMS.minBuyers : 0;
  const maxBuyers = tier === 2 ? 5 : PARAMS.maxBuyers;
  let free = state.freeCashLamports() - tx * BigInt(orders.length);
  // Positions committed by this reply's buys are not in state.pending yet,
  // so count them here or one reply could open past the cap.
  let open = state.committedPositionCount();
  const seen = new Set<Pubkey>();
  for (const e of batch.events) {
    if (orders.length >= cap) break;
    if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
    const mint = e.mint;
    if (seen.has(mint)) continue;
    seen.add(mint);
    if (entered.has(mint)) continue;
    const launch = launches.get(mint);
    if (launch === undefined) continue;
    const age = state.slot - launch.createSlot;
    if (age < PARAMS.minAge || age > PARAMS.maxAge) continue;
    if (open >= state.hello.caps.max_open_positions) break;
    if (hasPendingBuy(state, mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (PARAMS.skipDevSold && launch.devSold) continue;
    const rq = curve.real_quote_reserves;
    if (rq < PARAMS.minRealSolLamports || rq > PARAMS.maxRealSolLamports) continue;
    if (launch.devBuy > PARAMS.maxDevBuyLamports) continue;
    if (launch.buyers.size < minBuyers || launch.buyers.size > maxBuyers) continue;
    if (launch.bought > 0n && Number((launch.soldByOthers * 10n) / launch.bought) / 10 > PARAMS.maxSellRatio) continue;
    if (launch.bigSell > PARAMS.maxBigSell) continue;
    // Run-up check, in integers: price now over create price must stay
    // under 1 + maxRunup, i.e. vq/vt <= (1 + maxRunup) * vq0/vt0, which
    // cross-multiplied (both sides over 10000) is
    // vq0 * (10000 + runupBps) * vt >= vq * vt0 * 10000.
    const runupBps = Math.round(maxRunup * 10_000);
    if (!priceAtLeast(
      launch.vq0 * BigInt(10_000 + runupBps),
      launch.vt0 * 10_000n,
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
    )) {
      // Price ran past the cap: decide the coin now and never revisit it.
      entered.add(mint);
      continue;
    }
    const room = PARAMS.stakeLamports;
    const maxBuy = state.maxBuyLamports(mint);
    const amount = room < maxBuy ? room : maxBuy;
    if (amount < PARAMS.minBuyLamports) continue;
    if (free < amount + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: PARAMS.buySlippageBps });
    free -= amount + tx;
    open += 1;
    entered.add(mint);
  }
  return orders;
}

await runBot({ onBatch });


