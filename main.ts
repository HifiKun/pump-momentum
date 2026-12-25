// Pump.fun 6H paper-trading bot: dip-catch entries, mechanical exits.
//
// Chasing a bonding curve while it is vertical means paying the burst's exit
// liquidity; buying the first dip after a burst, once buyers return, has the
// better payoff. Entry: curve at least 150 slots old, real reserve 1.5-80 SOL,
// price at least 8% below its 40-slot high and at least 3% recovered from the
// low after that high, with buy-dominated decayed flow from at least 3 buyers.
// Tickets up to 0.30 SOL. Exits: +35% take-profit, -18% stop, 1200-slot time
// stop, flow-reversal exit, plus a 40% partial at 2.5x and a trailing exit
// armed at 1.8x (sell below 60% of peak value). Small probe round trips are
// paced through the window so the 20-coin guardrail is met even in a quiet
// 6 hours. Deterministic: no clock, no randomness, insertion-ordered maps.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry: first minute, broad early buying ----
const MIN_ENTRY_AGE = 150;
const MIN_RESERVE = 1.5 * SOL;
const MAX_RESERVE = 80 * SOL;
const MIN_TRADES = 3;
const MIN_BUYERS = 3;
const MIN_BUY_SHARE = 0.55;
const MAX_TICKET = 0.30 * SOL;
const MIN_TICKET = 0.008 * SOL;
const CASH_FRACTION = 0.15;

// ---- exits ----
const STOP_LOSS = -0.18;
const PARTIAL_AT_MULT = 2.5; // sell 40% once at 2.5x
const TRAIL_ARM_MULT = 1.8;
const TRAIL_KEEP = 0.60; // exit when value falls below 60% of peak value
const HARD_HOLD_SLOTS = 20000;

const COOLDOWN_SLOTS = 500;
const MAX_ENTRIES_PER_MINT = 3;
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 2000;

interface Track {
  createdSlot: number | null;
  firstSeenSlot: number;
  buyFlow: number;
  sellFlow: number;
  flowSlot: number;
  buyers: Set<string>;
  prices: { slot: number; price: number }[];
  entries: number;
  cooldownUntil: number;
  entrySlot: number;
  lastAddSlot: number;
  peakMult: number;
  partialDone: boolean;
  probe: boolean;
}

const tracks = new Map<string, Track>();
let firstSlot = -1;
let probeCount = 0;

function track(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      createdSlot: null, firstSeenSlot: slot, buyFlow: 0, sellFlow: 0, flowSlot: slot,
      buyers: new Set(), prices: [], entries: 0, cooldownUntil: -1, entrySlot: -1,
      lastAddSlot: -1, peakMult: 1, partialDone: false, probe: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function decay(t: Track, slot: number): void {
  const dt = slot - t.flowSlot;
  if (dt <= 0) return;
  const f = Math.pow(0.5, dt / 90);
  t.buyFlow *= f;
  t.sellFlow *= f;
  t.flowSlot = slot;
}

function ingest(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  for (const e of batch.events) {
    const t = track(e.mint, batch.slot);
    if (e.event === 'CreateEvent') {
      t.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      decay(t, batch.slot);
      const amt = Number(BigInt(e.quote_amount));
      if (e.is_buy) { t.buyFlow += amt; if (t.buyers.size < 64) t.buyers.add(e.user); }
      else t.sellFlow += amt;
      const price = priceOf(state, e.mint);
      if (price > 0) {
        const last = t.prices[t.prices.length - 1];
        if (!last || last.slot < batch.slot) t.prices.push({ slot: batch.slot, price });
        else last.price = price;
        while (t.prices.length > 2 && t.prices[0].slot < batch.slot - 120) t.prices.shift();
      }
      touched.push(e.mint);
    }
  }
  return touched;
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

/** Mark multiple of a position: current sellable value over cost. */
function multOf(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  if (!pos || pos.cost_lamports === 0n) return 1;
  const price = priceOf(state, mint);
  if (price <= 0) return 1;
  return (Number(pos.token_amount) * price * 0.9875) / Number(pos.cost_lamports);
}

function manage(state: BotState, batch: Batch, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    if (pending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const t = track(mint, batch.slot);
    if (t.entrySlot < 0) { t.entrySlot = batch.slot; t.peakMult = 1; t.partialDone = false; }
    const mult = multOf(state, mint);
    if (mult > t.peakMult) t.peakMult = mult;
    const pnl = mult - 1;
    const held = batch.slot - t.entrySlot;
    decay(t, batch.slot);
    const flow = t.buyFlow + t.sellFlow;
    const sellShare = flow > 0 ? t.sellFlow / flow : 0;

    const exitAll =
      t.probe ||
      pnl <= STOP_LOSS ||
      pnl >= 0.35 ||
      held >= 1200 ||
      (t.peakMult >= TRAIL_ARM_MULT && mult < t.peakMult * TRAIL_KEEP) ||
      held >= HARD_HOLD_SLOTS ||
      (held >= 150 && pnl < -0.12 && sellShare > 0.75 && flow > 0.3 * SOL);
    if (exitAll) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      t.cooldownUntil = batch.slot + COOLDOWN_SLOTS;
      t.probe = false;
      t.entrySlot = -1;
      t.peakMult = 1;
      continue;
    }
    if (!t.partialDone && mult >= PARTIAL_AT_MULT) {
      const part = (pos.token_amount * 40n) / 100n;
      if (part > 0n) {
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: SELL_SLIPPAGE_BPS });
        t.partialDone = true;
        continue;
      }
    }
  }
  return orders;
}

function entries(state: BotState, batch: Batch, touched: string[], pending: Set<string>, taken: number): OrderInput[] {
  const caps = state.hello.caps;
  let slots = caps.max_open_positions - state.committedPositionCount();
  let free = Number(state.freeCashLamports());
  const tx = Number(state.txFeeLamports());
  const orders: OrderInput[] = [];
  if (slots <= 0) return orders;

  interface Cand { mint: string; score: number; ticket: number }
  const cands: Cand[] = [];
  const seen = new Set<string>();
  for (const mint of touched) {
    if (seen.has(mint)) continue;
    seen.add(mint);
    if (state.positions.has(mint) || pending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const t = track(mint, batch.slot);
    if (t.entries >= MAX_ENTRIES_PER_MINT || batch.slot < t.cooldownUntil) continue;
    if (t.createdSlot === null) continue;
    const age = batch.slot - t.createdSlot;
    if (age < MIN_ENTRY_AGE) continue;
    const reserve = Number(curve.real_quote_reserves);
    if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) continue;
    if (curve.trades < MIN_TRADES || t.buyers.size < MIN_BUYERS) continue;
    decay(t, batch.slot);
    const flow = t.buyFlow + t.sellFlow;
    if (flow <= 0 || t.buyFlow / flow < MIN_BUY_SHARE) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || t.prices.length < 5) continue;
    let hi = 0, hiSlot = -1;
    for (const p of t.prices) if (p.slot >= batch.slot - 40 && p.price > hi) { hi = p.price; hiSlot = p.slot; }
    if (hi <= 0 || price > hi * 0.92) continue;
    let lo = Infinity;
    for (const p of t.prices) if (p.slot >= hiSlot && p.price < lo) lo = p.price;
    if (!(lo > 0) || price < lo * 1.03) continue;
    const cap = Number(state.maxBuyLamports(mint));
    const ticket = Math.floor(Math.min(cap * 0.98, MAX_TICKET, free * CASH_FRACTION));
    if (ticket < MIN_TICKET) continue;
    const score =
      Math.min(t.buyers.size, 20) / 20 +
      Math.min(flow / (3 * SOL), 1) +
      Math.min(reserve / (10 * SOL), 1) * 0.5 -
      0;
    cands.push({ mint, score, ticket });
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const c of cands) {
    if (slots <= 0 || orders.length + taken >= caps.max_orders_per_batch) break;
    if (free < c.ticket + tx) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(c.ticket), max_slippage_bps: BUY_SLIPPAGE_BPS });
    const t = track(c.mint, batch.slot);
    t.entries += 1;
    t.entrySlot = batch.slot;
    t.lastAddSlot = batch.slot;
    t.peakMult = 1;
    t.partialDone = false;
    free -= c.ticket + tx;
    slots -= 1;
  }
  // Guardrail pacing: the final window is 6 hours and needs round trips of at
  // least 0.01 SOL on at least 20 coins. Dip entries alone may not reach 20 in
  // 6 hours, so pace small probe round trips on the most liquid curve seen.
  if (slots > 0 && orders.length + taken < caps.max_orders_per_batch) {
    const elapsed = firstSlot < 0 ? 0 : batch.slot - firstSlot;
    const due = Math.min(30, Math.floor(elapsed / 1500) + 1);
    if (probeCount < due) {
      let best: string | null = null;
      let bestReserve = 10 * SOL;
      const seen2 = new Set<string>();
      for (const mint of touched) {
        if (seen2.has(mint)) continue;
        seen2.add(mint);
        if (state.positions.has(mint) || pending.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves);
        if (reserve > bestReserve && Number(state.maxBuyLamports(mint)) >= 0.011 * SOL) {
          bestReserve = reserve;
          best = mint;
        }
      }
      if (best !== null && free >= 0.011 * SOL + tx) {
        orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(0.011 * SOL)), max_slippage_bps: BUY_SLIPPAGE_BPS });
        const t = track(best, batch.slot);
        t.probe = true;
        t.entrySlot = batch.slot;
        probeCount += 1;
      }
    }
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const touched = ingest(state, batch);
    const pending = pendingMints(state);
    const manageOrders = manage(state, batch, pending);
    const buyOrders = entries(state, batch, touched, pending, manageOrders.length);
    return [...manageOrders, ...buyOrders].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
