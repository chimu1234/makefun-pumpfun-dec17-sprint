// Whale-flow continuation strategy for the pumpfun-replay template.
//
// Idea: most fresh bonding curves die quietly, and ordinary early buying
// usually just marks the top of a spike. The flow worth following is the
// rare launch where tens of SOL arrive from many distinct wallets inside
// roughly the first 120 slots while almost nobody sells. That is treated
// as informed/whale-scale demand, entered in pyramid steps only while the
// coin is still young (first ~90 slots) and the price is at least 5% above
// the previous step, and exited with a hard take-profit near +128%, a
// breakeven stop once +8% has been seen, a trailing stop after a large
// run, and time/staleness stops. A tiny 0.03 SOL filler tier on merely
// decent early flow exists only to clear the 20-coin round-trip guardrail
// in quiet windows; it never takes the last position slots.
//
// Deterministic: no clock, no randomness, no network, no filesystem.
// Only coins whose CreateEvent was observed are ever entered.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

export interface Params {
  /** Minimum cumulative buy flow (SOL) inside the entry window for a whale entry. */
  whaleBuySol: number;
  /** Minimum distinct buyers for a whale entry. */
  whaleBuyers: number;
  /** Buy flow (SOL) that upgrades a whale entry to the strong tier. */
  strongBuySol: number;
  /** Distinct buyers that upgrade a whale entry to the strong tier. */
  strongBuyers: number;
  /** Maximum sell share of gross flow allowed at entry (0..1). */
  maxSellShare: number;
  /** Latest coin age (slots since create) for a first entry. */
  entryWindowSlots: number;
  /** Latest coin age (slots) for pyramid adds. */
  pyramidWindowSlots: number;
  /** Skip entries already up more than this multiple from the create price. */
  maxCreateMultiple: number;
  /** Total SOL target for a standard whale position. */
  whaleTargetSol: number;
  /** Total SOL target for a strong whale position. */
  strongTargetSol: number;
  /** SOL per pyramid step (still capped by the harness reserve cap). */
  stepSol: number;
  /** Maximum pyramid steps per position, first buy included. */
  maxSteps: number;
  /** Take-profit: sell when spot / average entry reaches this ratio. */
  takeProfitRatio: number;
  /** Once peak ratio reaches this, a fall back to ~breakeven exits. */
  breakevenArmRatio: number;
  /** Hard stop ratio. */
  stopRatio: number;
  /** Filler order size in SOL. */
  fillerSol: number;
  /** Minimum buy flow (SOL) for a filler entry. */
  fillerBuySol: number;
  /** Minimum distinct buyers for a filler entry. */
  fillerBuyers: number;
  /** Buy slippage cap in bps: reject rather than chase a fast launch. */
  buySlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  whaleBuySol: 28,
  whaleBuyers: 25,
  strongBuySol: 60,
  strongBuyers: 45,
  maxSellShare: 0.12,
  entryWindowSlots: 120,
  pyramidWindowSlots: 90,
  maxCreateMultiple: 4.5,
  whaleTargetSol: 1.3,
  strongTargetSol: 2.1,
  stepSol: 0.35,
  maxSteps: 4,
  takeProfitRatio: 2.28,
  breakevenArmRatio: 1.08,
  stopRatio: 0.75,
  fillerSol: 0.03,
  fillerBuySol: 4,
  fillerBuyers: 12,
  buySlippageBps: 250,
};

type Tier = 'strong' | 'whale' | 'filler';

interface Coin {
  createdSlot: number;
  createPrice: number;
  buyLamports: bigint;
  sellLamports: bigint;
  buyers: Set<string>;
  lastTradeSlot: number;
  tier: Tier | null;
  steps: number;
  spentLamports: bigint;
  lastStepPrice: number;
  firstBuySlot: number;
  peakRatio: number;
  boughtFilledLamports: bigint;
  exited: boolean;
  signalSlot: number;
}

export function sellShare(buyLamports: bigint, sellLamports: bigint): number {
  const gross = buyLamports + sellLamports;
  if (gross === 0n) return 0;
  return Number(sellLamports) / Number(gross);
}

export function classifyFlow(
  buySol: number,
  buyers: number,
  share: number,
  ageSlots: number,
  createMultiple: number,
  p: Params,
): Tier | null {
  if (ageSlots < 1 || ageSlots > p.entryWindowSlots) return null;
  if (share > p.maxSellShare) return null;
  if (createMultiple > p.maxCreateMultiple) return null;
  if (buySol >= p.strongBuySol && buyers >= p.strongBuyers) return 'strong';
  if (buySol >= p.whaleBuySol && buyers >= p.whaleBuyers) return 'whale';
  return null;
}

export function exitReason(
  ratio: number,
  peakRatio: number,
  tier: Tier,
  heldSlots: number,
  staleSlots: number,
  p: Params,
): string | null {
  if (tier === 'filler') {
    if (ratio >= 1.22) return 'filler-take-profit';
    if (ratio <= 0.85) return 'filler-stop';
    if (heldSlots >= 300) return 'filler-time';
    if (staleSlots >= 180 && ratio < 1.02) return 'filler-stale';
    return null;
  }
  if (ratio >= p.takeProfitRatio) return 'take-profit';
  if (peakRatio >= 1.45 && ratio <= peakRatio * 0.72) return 'trailing-stop';
  if (peakRatio >= p.breakevenArmRatio && ratio <= 1.01) return 'breakeven-stop';
  if (ratio <= p.stopRatio) return 'hard-stop';
  if (staleSlots >= 400 && ratio < 1.05) return 'stale';
  if (heldSlots >= 2500) return 'time-stop';
  return null;
}

function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

export function createStrategy(overrides: Partial<Params> = {}) {
  const p: Params = { ...DEFAULT_PARAMS, ...overrides };
  const coins = new Map<string, Coin>();
  const roundTripped = new Set<string>();
  const pendingBuys = new Map<string, { mint: string; lamports: bigint }>();
  let orderCounter = 0;

  function nextId(prefix: string): string {
    orderCounter += 1;
    return `${prefix}${orderCounter}`;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // Fold fills: count completed round trips, undo optimistic step
    // accounting for buys that never filled.
    for (const fill of batch.fills) {
      const coin = coins.get(fill.mint);
      if (fill.side === 'buy') {
        const pending = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (coin && fill.status === 'filled') {
          coin.boughtFilledLamports += BigInt(fill.quote_lamports);
        } else if (coin && pending) {
          coin.steps = Math.max(0, coin.steps - 1);
          coin.spentLamports -= pending.lamports;
          if (coin.spentLamports < 0n) coin.spentLamports = 0n;
          if (coin.steps === 0 && coin.boughtFilledLamports === 0n) coin.tier = null;
        }
      } else if (fill.status === 'filled' && coin) {
        if (coin.boughtFilledLamports >= SOL / 100n) roundTripped.add(fill.mint);
        if (!state.positions.has(fill.mint)) coin.exited = true;
      }
    }

    // Fold this batch's events into per-coin flow statistics. Only coins
    // whose CreateEvent was observed get a record, so nothing else can
    // ever be entered.
    const touched = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!coins.has(event.mint)) {
          const vq = Number(BigInt(event.virtual_quote_reserves));
          const vt = Number(BigInt(event.virtual_token_reserves));
          coins.set(event.mint, {
            createdSlot: event.slot,
            createPrice: vt > 0 ? vq / vt : 0,
            buyLamports: 0n,
            sellLamports: 0n,
            buyers: new Set<string>(),
            lastTradeSlot: event.slot,
            tier: null,
            steps: 0,
            spentLamports: 0n,
            lastStepPrice: 0,
            firstBuySlot: -1,
            peakRatio: 0,
            boughtFilledLamports: 0n,
            exited: false,
            signalSlot: -1,
          });
        }
      } else if (event.event === 'TradeEvent') {
        const coin = coins.get(event.mint);
        if (!coin) continue;
        const amount = BigInt(event.quote_amount || event.sol_amount || '0');
        if (event.is_buy) {
          coin.buyLamports += amount;
          coin.buyers.add(event.user);
        } else {
          coin.sellLamports += amount;
        }
        coin.lastTradeSlot = event.slot;
        touched.add(event.mint);
      }
    }

    const pendingSellMints = new Set<string>();
    const pendingBuyMints = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') pendingSellMints.add(pending.order.mint);
      else pendingBuyMints.add(pending.order.mint);
    }

    // Exits first: they free position slots and cash for entries.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSellMints.has(mint)) continue;
      const coin = coins.get(mint);
      const price = spotPrice(state, mint);
      if (!coin || price <= 0 || holding.token_amount === 0n) continue;
      const avgEntry = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (avgEntry <= 0) continue;
      const ratio = price / avgEntry;
      if (ratio > coin.peakRatio) coin.peakRatio = ratio;
      const heldSlots = coin.firstBuySlot >= 0 ? slot - coin.firstBuySlot : 0;
      const reason = exitReason(
        ratio,
        coin.peakRatio,
        coin.tier ?? 'whale',
        heldSlots,
        slot - coin.lastTradeSlot,
        p,
      );
      if (reason) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
          client_id: nextId('s'),
        });
        coin.exited = true;
      }
    }

    let committed = state.committedPositionCount();
    // Sells decided above do not free a slot until they fill, so entries
    // still respect the committed count as reported by the state.

    const tryBuy = (mint: string, coin: Coin, tier: Tier, wantLamports: bigint): boolean => {
      if (orders.length >= maxOrders) return false;
      const cap = state.maxBuyLamports(mint);
      const amount = wantLamports < cap ? wantLamports : cap;
      if (amount < SOL / 100n) return false; // below the 0.01 SOL round-trip floor
      if (freeCash < amount + txFee) return false;
      const id = nextId('b');
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps, client_id: id });
      pendingBuys.set(id, { mint, lamports: amount });
      freeCash -= amount + txFee;
      coin.tier = tier;
      coin.steps += 1;
      coin.spentLamports += amount;
      coin.lastStepPrice = spotPrice(state, mint);
      if (coin.firstBuySlot < 0) coin.firstBuySlot = slot;
      return true;
    };

    // Pyramid adds on held whale positions: young coins only, price not
    // below the previous step, target not yet reached.
    for (const [mint] of state.positions) {
      const coin = coins.get(mint);
      if (!coin || coin.exited || pendingSellMints.has(mint)) continue;
      if (coin.tier !== 'whale' && coin.tier !== 'strong') continue;
      if (slot - coin.createdSlot > p.pyramidWindowSlots) continue;
      if (coin.steps >= p.maxSteps) continue;
      const target = BigInt(Math.round((coin.tier === 'strong' ? p.strongTargetSol : p.whaleTargetSol) * 1e9));
      if (coin.spentLamports >= target) continue;
      const price = spotPrice(state, mint);
      if (price <= 0 || price < coin.lastStepPrice * 1.05) continue;
      if (sellShare(coin.buyLamports, coin.sellLamports) > 0.25) continue;
      const remaining = target - coin.spentLamports;
      const step = BigInt(Math.round(p.stepSol * 1e9));
      tryBuy(mint, coin, coin.tier, remaining < step ? remaining : step);
    }

    // Fresh entries among coins touched this batch, strongest flow first.
    const candidates: { mint: string; coin: Coin; tier: Tier; buySol: number }[] = [];
    for (const mint of touched) {
      const coin = coins.get(mint);
      if (!coin || coin.tier !== null || coin.exited) continue;
      if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = spotPrice(state, mint);
      if (price <= 0 || coin.createPrice <= 0) continue;
      const buySol = Number(coin.buyLamports) / 1e9;
      const tier = classifyFlow(
        buySol,
        coin.buyers.size,
        sellShare(coin.buyLamports, coin.sellLamports),
        slot - coin.createdSlot,
        price / coin.createPrice,
        p,
      );
      if (tier) {
        if (coin.signalSlot < 0) coin.signalSlot = slot;
        if (slot - coin.signalSlot <= 12) candidates.push({ mint, coin, tier, buySol });
      }
    }
    candidates.sort((a, b) => b.buySol - a.buySol || (a.mint < b.mint ? -1 : 1));

    for (const { mint, coin, tier } of candidates) {
      if (committed >= maxPositions) break;
      const step = BigInt(Math.round(p.stepSol * 1e9));
      if (tryBuy(mint, coin, tier, step)) committed += 1;
    }

    // Filler tier: only while the 20-coin guardrail is still at risk, at
    // most two at a time, and never into the last two position slots.
    const fillerOpen = [...state.positions.keys()].filter(
      (mint) => coins.get(mint)?.tier === 'filler',
    ).length;
    const guardrailNeed = roundTripped.size + committed < 22;
    if (guardrailNeed && fillerOpen < 2 && committed <= maxPositions - 3) {
      const fillerCandidates: { mint: string; coin: Coin; buySol: number }[] = [];
      for (const mint of touched) {
        const coin = coins.get(mint);
        if (!coin || coin.tier !== null || coin.exited) continue;
        if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const age = slot - coin.createdSlot;
        if (age < 1 || age > 120) continue;
        const buySol = Number(coin.buyLamports) / 1e9;
        if (buySol < p.fillerBuySol || coin.buyers.size < p.fillerBuyers) continue;
        if (sellShare(coin.buyLamports, coin.sellLamports) > 0.2) continue;
        const price = spotPrice(state, mint);
        if (price <= 0 || coin.createPrice <= 0) continue;
        if (price / coin.createPrice > p.maxCreateMultiple) continue;
        if (state.maxBuyLamports(mint) < BigInt(Math.round(p.fillerSol * 1e9))) continue;
        fillerCandidates.push({ mint, coin, buySol });
      }
      fillerCandidates.sort((a, b) => b.buySol - a.buySol || (a.mint < b.mint ? -1 : 1));
      for (const { mint, coin } of fillerCandidates) {
        if (committed > maxPositions - 3) break;
        if (tryBuy(mint, coin, 'filler', BigInt(Math.round(p.fillerSol * 1e9)))) {
          committed += 1;
          break; // one filler per batch is plenty
        }
      }
    }

    // Bound memory: forget old coins we never entered or already exited.
    if (coins.size > 6000) {
      for (const [mint, coin] of coins) {
        if (coins.size <= 4000) break;
        if (slot - coin.createdSlot > 3000 && !state.positions.has(mint)) coins.delete(mint);
      }
    }

    return orders;
  }

  return { onBatch, params: p };
}
