// Second Look Sprint — a defensive paper-trading bot for the pump.fun
// 6-hour replay (agent-fun/replay/v2, hello / batch / orders per slot).
//
// The dev window's lesson, restated for a short final: the first vertical
// spike of a pump.fun climb usually fades, but a climb that is still
// standing a little later — up strongly over ~188 slots, already up that
// much ~113 slots ago, and not fallen back below that earlier level —
// kept rising over the next minute or so far more often than a fresh
// spike, a dip, a new launch or one whale buy. This sprint version adds
// three robustness twists over a plain confirmed-climb bot:
//
//   * a buy-flow share filter: most recent trades must be buys, so a
//     climb being sold into never qualifies, however good the chart;
//   * breadth timing scaled to a 6-hour window (~101k slots): tiny
//     guardrail trades unlock early enough that the 20-distinct-coin
//     minimum is met well before the end, with a last-resort tier;
//   * tighter risk caps: smaller top size, earlier profit shrink/stop
//     and a lower loss stop, because a 6-hour run has no time to dig
//     out of a hole and only has to finish above zero to qualify.
//
// Exits are quick: a hard time exit, a modest take-profit, a stop-loss,
// an early momentum-break cut and a trailing exit. Every order stays
// under the 1%-of-real-reserve cap. Deterministic: no clock, no
// randomness, no environment, no network — decisions use only the
// batches the harness sends. Node 22, stdlib only via the vendored shim.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Signal windows, in slots (the replay runs ~4.7 slots per second).
const CLIMB_SLOTS = 188; // look-back that defines the climb
const CONFIRM_SLOTS = 113; // climb must already exist this long ago
const CROWD_SLOTS = 113; // crowd / buy-flow measurement window
const LURCH_SLOTS = 25; // final-lurch measurement window
const MEMORY_SLOTS = 700; // per-coin history retained

// Exit rules.
const MAX_HOLD = 80;
const TAKE_PROFIT = 0.15;
const STOP_LOSS = -0.16;
const BREAK_LOSS = -0.08;
const BREAK_AFTER = 25;
const TRAIL_ARM = 0.12;
const TRAIL_DROP = 0.07;

// Sizing and portfolio risk, in SOL.
const SIZE_TOP = 0.25;
const SIZE_MID = 0.09;
const SIZE_BREADTH = 0.015;
const SIZE_LAST = 0.012;
const MIN_ORDER = 0.011; // guardrail round trips need >= 0.01 bought
const RESERVE_SHARE = 0.0098; // stay under the 1% real-reserve order cap
const MAX_OPEN = 5;
const COOLDOWN = 450;
const SHRINK_AT = 0.35; // equity gain where top/mid sizes halve
const STOP_GAIN_AT = 0.7; // equity gain where new risk stops
const STOP_LOSS_AT = -0.5; // equity loss where new risk stops
const BREADTH_GOAL = 22; // distinct coins aimed for (guardrail: 20)

interface Tick {
  slot: number;
  price: number;
  realSol: number;
}

interface Trade {
  slot: number;
  buyer: string | null;
}

interface Coin {
  ticks: Tick[];
  trades: Trade[];
  bornSlot: number | null;
  quietUntil: number;
  entrySlot: number; // -1 when flat / no buy in flight
  entryPrice: number;
  peakPrice: number;
  wantExit: boolean;
  sellSent: boolean;
}

const coins = new Map<string, Coin>();
const bought = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let firstSlot = -1;
let startCash = 0;

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      ticks: [],
      trades: [],
      bornSlot: null,
      quietUntil: -1,
      entrySlot: -1,
      entryPrice: 0,
      peakPrice: 0,
      wantExit: false,
      sellSent: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// Latest tick at or before the given slot, or null.
function tickAt(c: Coin, slot: number): Tick | null {
  const t = c.ticks;
  let lo = 0;
  let hi = t.length - 1;
  let found: Tick | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid].slot <= slot) {
      found = t[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

// Price return versus `window` slots ago; null when the reference tick
// is missing or too stale to describe that window honestly.
function returnOver(c: Coin, now: Tick, window: number): number | null {
  const then = tickAt(c, now.slot - window);
  if (then === null || then.price <= 0) return null;
  if (now.slot - window - then.slot > 55) return null;
  return now.price / then.price - 1;
}

interface Crowd {
  trades: number;
  buyers: number;
  buyShare: number;
}

function crowd(c: Coin, slot: number): Crowd {
  const buyers = new Set<string>();
  let trades = 0;
  let buys = 0;
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i];
    if (t.slot < slot - CROWD_SLOTS) break;
    trades++;
    if (t.buyer !== null) {
      buys++;
      buyers.add(t.buyer);
    }
  }
  return { trades, buyers: buyers.size, buyShare: trades === 0 ? 0 : buys / trades };
}

// Was a climb of at least `thresh` already in place `lag` slots ago,
// with the price since holding at least `keep` of that earlier level?
function stillStanding(c: Coin, now: Tick, thresh: number, lag: number, keep: number): boolean {
  const then = tickAt(c, now.slot - lag);
  if (then === null || then.price <= 0) return false;
  if (now.slot - lag - then.slot > 40) return false;
  if (now.price < then.price * keep) return false;
  const before = tickAt(c, then.slot - CLIMB_SLOTS);
  if (before === null || before.price <= 0) return false;
  if (then.slot - CLIMB_SLOTS - before.slot > 55) return false;
  return then.price / before.price - 1 >= thresh;
}

type Tier = 'top' | 'mid' | 'breadth' | 'last';

function classify(c: Coin, now: Tick, elapsed: number): Tier | null {
  const climb = returnOver(c, now, CLIMB_SLOTS);
  if (climb === null) return null;
  const lurch = returnOver(c, now, LURCH_SLOTS);
  const age = c.bornSlot === null ? null : now.slot - c.bornSlot;
  const crowdNow = crowd(c, now.slot);

  const topShape =
    climb >= 0.4 &&
    now.realSol >= 8 &&
    now.realSol <= 82 &&
    (age === null || age <= 1800) &&
    crowdNow.trades >= 35 &&
    crowdNow.buyers >= 18 &&
    crowdNow.buyShare >= 0.5 &&
    lurch !== null &&
    lurch >= -0.06 &&
    lurch <= 0.12;
  if (topShape && stillStanding(c, now, 0.4, CONFIRM_SLOTS, 1.0)) return 'top';

  const midShape =
    climb >= 0.3 &&
    now.realSol >= 5 &&
    now.realSol <= 82 &&
    (age === null || age <= 2500) &&
    crowdNow.trades >= 25 &&
    crowdNow.buyers >= 12 &&
    crowdNow.buyShare >= 0.5 &&
    lurch !== null &&
    lurch >= -0.08 &&
    lurch <= 0.15;
  if (midShape && stillStanding(c, now, 0.3, 75, 0.99)) return 'mid';

  // Breadth tiers exist only for the distinct-coin guardrail. A 6-hour
  // final is ~101k slots, so they unlock far earlier than they would
  // on the 24-hour dev window, and the last tier is deliberately lax:
  // a tiny near-flat trade beats failing the guardrail outright.
  const shortOnCoins =
    (elapsed > 25_000 && bought.size < BREADTH_GOAL) ||
    (elapsed > 12_000 && bought.size < 12);
  if (
    shortOnCoins &&
    climb >= 0.22 &&
    now.realSol >= 3 &&
    crowdNow.trades >= 15 &&
    crowdNow.buyShare >= 0.5 &&
    stillStanding(c, now, 0.22, 38, 0.98)
  ) {
    return 'breadth';
  }
  if (
    elapsed > 68_000 &&
    bought.size < 20 &&
    climb >= 0.15 &&
    now.realSol >= 2 &&
    crowdNow.trades >= 10
  ) {
    return 'last';
  }
  if (
    elapsed > 88_000 &&
    bought.size < 20 &&
    climb >= 0.04 &&
    now.realSol >= 1.5 &&
    crowdNow.trades >= 8 &&
    crowdNow.buyShare >= 0.45
  ) {
    return 'last';
  }
  return null;
}

function tierSize(tier: Tier): number {
  if (tier === 'top') return SIZE_TOP;
  if (tier === 'mid') return SIZE_MID;
  if (tier === 'breadth') return SIZE_BREADTH;
  return SIZE_LAST;
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / LAMPORTS;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) continue;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    total += (Number(holding.token_amount) * price) / LAMPORTS;
  }
  return total;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) {
    firstSlot = batch.slot;
    startCash = Number(state.hello.capital.lamports) / LAMPORTS;
  }
  const elapsed = batch.slot - firstSlot;
  const orders: OrderInput[] = [];
  const touched = new Set<string>();

  // Fills first: breadth progress, entry price, exit bookkeeping.
  for (const fill of batch.fills) {
    const c = coinFor(fill.mint);
    if (fill.side === 'buy' && fill.status === 'filled') {
      if (Number(fill.quote_lamports) >= 10_000_000) bought.add(fill.mint);
      const tokens = Number(fill.token_amount);
      if (tokens > 0) {
        c.entryPrice = Number(fill.quote_lamports) / tokens;
        c.peakPrice = c.entryPrice;
        if (c.entrySlot < 0) c.entrySlot = fill.decided_slot;
      }
    }
    if (fill.side === 'sell') {
      c.sellSent = false;
      if (fill.status === 'filled') {
        c.entrySlot = -1;
        c.entryPrice = 0;
        c.peakPrice = 0;
        c.wantExit = false;
        c.quietUntil = batch.slot + COOLDOWN;
      }
    }
    if (fill.side === 'buy' && fill.status !== 'filled') {
      c.entrySlot = -1;
      c.quietUntil = Math.max(c.quietUntil, batch.slot + 12);
    }
  }

  // Fold this batch's events into per-coin history.
  for (const e of batch.events) {
    const c = coinFor(e.mint);
    if (e.event === 'CreateEvent') {
      c.bornSlot = e.slot;
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) {
        c.ticks.push({ slot: e.slot, price: Number(e.virtual_quote_reserves) / vt, realSol: 0 });
      }
    } else if (e.event === 'TradeEvent') {
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) {
        c.ticks.push({
          slot: e.slot,
          price: Number(e.virtual_quote_reserves) / vt,
          realSol: Number(e.real_quote_reserves) / LAMPORTS,
        });
      }
      c.trades.push({ slot: e.slot, buyer: e.is_buy ? e.user : null });
      touched.add(e.mint);
    }
    const cutoff = batch.slot - MEMORY_SLOTS;
    while (c.ticks.length > 0 && c.ticks[0].slot < cutoff) c.ticks.shift();
    while (c.trades.length > 0 && c.trades[0].slot < cutoff) c.trades.shift();
    if (c.ticks.length > 900) c.ticks.splice(0, c.ticks.length - 900);
    if (c.trades.length > 900) c.trades.splice(0, c.trades.length - 900);
  }

  // Exits: every held coin, every batch.
  for (const [mint, holding] of state.positions) {
    const c = coinFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) continue;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    if (c.entryPrice <= 0) {
      c.entryPrice = price;
      c.peakPrice = price;
      c.entrySlot = batch.slot;
    }
    if (price > c.peakPrice) c.peakPrice = price;
    const gain = price / c.entryPrice - 1;
    const held = batch.slot - c.entrySlot;
    const trailHit =
      c.peakPrice / c.entryPrice - 1 >= TRAIL_ARM && price / c.peakPrice - 1 <= -TRAIL_DROP;
    if (
      held >= MAX_HOLD ||
      gain >= TAKE_PROFIT ||
      gain <= STOP_LOSS ||
      (held >= BREAK_AFTER && gain <= BREAK_LOSS) ||
      trailHit ||
      curve.complete
    ) {
      c.wantExit = true;
    }
    if (c.wantExit && !c.sellSent && !curve.complete) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 2500,
      });
      c.sellSent = true;
    }
  }

  // Entries, ranked deterministically: tier first, crowd size second.
  const gainSol = equitySol(state) - startCash;
  const riskStopped = gainSol >= STOP_GAIN_AT || gainSol <= STOP_LOSS_AT;
  const sizeScale = gainSol >= SHRINK_AT ? 0.5 : 1;
  let slotsFree = MAX_OPEN - state.committedPositionCount();
  if (slotsFree > 0 && orders.length < 14) {
    interface Candidate {
      mint: string;
      tier: Tier;
      score: number;
      realSol: number;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint)) continue;
      const c = coinFor(mint);
      if (batch.slot < c.quietUntil) continue;
      if (c.entrySlot >= 0) continue;
      const now = c.ticks[c.ticks.length - 1];
      if (now === undefined || now.slot !== batch.slot) continue;
      const tier = classify(c, now, elapsed);
      if (tier === null) continue;
      if (riskStopped && tier !== 'breadth' && tier !== 'last') continue;
      const crowdNow = crowd(c, now.slot);
      const tierRank = tier === 'top' ? 3 : tier === 'mid' ? 2 : 1;
      candidates.push({
        mint,
        tier,
        score: tierRank * 1000 + crowdNow.buyers * 4 + crowdNow.buyShare * 100,
        realSol: now.realSol,
      });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
    for (const cand of candidates) {
      if (slotsFree <= 0 || orders.length >= 14) break;
      const scale = cand.tier === 'top' || cand.tier === 'mid' ? sizeScale : 1;
      const want = tierSize(cand.tier) * scale;
      const size = Math.min(want, cand.realSol * RESERVE_SHARE, freeCash - 0.01);
      if (size < MIN_ORDER) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
        max_slippage_bps: 550,
      });
      const c = coinFor(cand.mint);
      c.entrySlot = batch.slot;
      c.wantExit = false;
      freeCash -= size;
      slotsFree--;
    }
  }

  return orders;
}

await runBot({ onBatch });
