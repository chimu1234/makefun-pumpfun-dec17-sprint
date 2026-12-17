import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PARAMS,
  classifyFlow,
  createStrategy,
  exitReason,
  sellShare,
} from '../strategy.ts';

const P = DEFAULT_PARAMS;
const MINT = '11111111111111111111111111111111';

test('sellShare measures the sell side of gross flow', () => {
  assert.equal(sellShare(0n, 0n), 0);
  assert.equal(sellShare(90n, 10n), 0.1);
  assert.equal(sellShare(50n, 50n), 0.5);
});

test('classifyFlow only accepts whale-scale early flow', () => {
  // Strong: tens of SOL, many buyers, few sells, young coin.
  assert.equal(classifyFlow(65, 50, 0.05, 40, 2.8, P), 'strong');
  // Standard whale.
  assert.equal(classifyFlow(30, 26, 0.1, 90, 3.0, P), 'whale');
  // Ordinary early flow is not a signal.
  assert.equal(classifyFlow(6, 20, 0.05, 30, 1.5, P), null);
  // One wallet spraying is not broad demand.
  assert.equal(classifyFlow(65, 3, 0.0, 30, 2.0, P), null);
  // Heavy selling disqualifies.
  assert.equal(classifyFlow(65, 50, 0.4, 30, 2.0, P), null);
  // Too old: late flow is somebody else's exit.
  assert.equal(classifyFlow(65, 50, 0.05, 121, 2.0, P), null);
  // Already up too far from the create price: that is the top.
  assert.equal(classifyFlow(65, 50, 0.05, 30, 5.0, P), null);
});

test('exitReason implements take-profit, breakeven, trailing and stops', () => {
  assert.equal(exitReason(2.3, 2.3, 'whale', 100, 0, P), 'take-profit');
  assert.equal(exitReason(1.0, 1.15, 'whale', 100, 0, P), 'breakeven-stop');
  assert.equal(exitReason(1.05, 1.6, 'whale', 100, 0, P), 'trailing-stop');
  assert.equal(exitReason(0.6, 0.9, 'whale', 100, 0, P), 'hard-stop');
  assert.equal(exitReason(1.05, 1.08, 'whale', 100, 0, P), null);
  assert.equal(exitReason(1.31, 1.31, 'filler', 10, 0, P), 'filler-take-profit');
  assert.equal(exitReason(0.79, 1.0, 'filler', 10, 0, P), 'filler-stop');
  assert.equal(exitReason(1.1, 1.1, 'filler', 401, 0, P), 'filler-time');
});

function fakeState(overrides: Record<string, unknown> = {}) {
  const curves = new Map();
  return {
    hello: { caps: { max_orders_per_batch: 16, max_open_positions: 5 } },
    slot: 0,
    curves,
    positions: new Map(),
    pending: new Map(),
    txFeeLamports: () => 105_000n,
    freeCashLamports: () => 10_000_000_000n,
    committedPositionCount: () => 0,
    maxBuyLamports: () => 500_000_000n,
    ...overrides,
  };
}

function createEvent(slot: number) {
  return {
    event: 'CreateEvent',
    mint: MINT,
    slot,
    virtual_quote_reserves: '30000000000',
    virtual_token_reserves: '1073000000000000',
  };
}

function tradeEvent(slot: number, user: string, sol: number, isBuy = true) {
  return {
    event: 'TradeEvent',
    mint: MINT,
    slot,
    user,
    is_buy: isBuy,
    quote_amount: String(Math.round(sol * 1e9)),
    sol_amount: String(Math.round(sol * 1e9)),
  };
}

test('a whale-flow launch produces a first pyramid step', () => {
  const strategy = createStrategy();
  const state = fakeState();
  state.curves.set(MINT, {
    mint: MINT,
    complete: false,
    virtual_quote_reserves: 55_000_000_000n,
    virtual_token_reserves: 800_000_000_000_000n,
    real_quote_reserves: 25_000_000_000n,
  });
  const events: unknown[] = [createEvent(100)];
  for (let i = 0; i < 26; i += 1) {
    events.push(tradeEvent(110, `buyer${i}xxxxxxxxxxxxxxxxxxxxxxxxxx`.slice(0, 32), 1.6));
  }
  const orders = strategy.onBatch(state as never, { slot: 110, events, fills: [] } as never);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  assert.equal(orders[0].mint, MINT);
});

test('a coin whose CreateEvent was never seen is never entered', () => {
  const strategy = createStrategy();
  const state = fakeState();
  state.curves.set(MINT, {
    mint: MINT,
    complete: false,
    virtual_quote_reserves: 55_000_000_000n,
    virtual_token_reserves: 800_000_000_000_000n,
    real_quote_reserves: 25_000_000_000n,
  });
  const events: unknown[] = [];
  for (let i = 0; i < 26; i += 1) {
    events.push(tradeEvent(110, `buyer${i}xxxxxxxxxxxxxxxxxxxxxxxxxx`.slice(0, 32), 1.6));
  }
  const orders = strategy.onBatch(state as never, { slot: 110, events, fills: [] } as never);
  assert.equal(orders.length, 0);
});

test('ordinary flow only earns a tiny filler step, and only with free slots', () => {
  const strategy = createStrategy();
  const state = fakeState();
  state.curves.set(MINT, {
    mint: MINT,
    complete: false,
    virtual_quote_reserves: 34_000_000_000n,
    virtual_token_reserves: 950_000_000_000_000n,
    real_quote_reserves: 4_000_000_000n,
  });
  const events: unknown[] = [createEvent(100)];
  for (let i = 0; i < 12; i += 1) {
    events.push(tradeEvent(120, `buyer${i}xxxxxxxxxxxxxxxxxxxxxxxxxx`.slice(0, 32), 0.45));
  }
  const orders = strategy.onBatch(state as never, { slot: 120, events, fills: [] } as never);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  if (orders[0].side === 'buy') assert.equal(orders[0].quote_lamports, 30_000_000n);
});
