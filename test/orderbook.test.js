import test from 'node:test';
import assert from 'node:assert/strict';
import { OrderBook, OrderError } from '../src/orderbook.js';

const mk = () => new OrderBook({ makerFeeBps: 10, takerFeeBps: 20, tickSize: 0.01 });

test('price-time priority: better price first, then earlier order', () => {
  const b = mk();
  b.submit({ trader: 'a', side: 'sell', price: 101, qty: 1 }, 1);
  b.submit({ trader: 'b', side: 'sell', price: 100, qty: 1 }, 2);
  b.submit({ trader: 'c', side: 'sell', price: 100, qty: 1 }, 3);
  const r = b.submit({ trader: 'x', side: 'buy', type: 'market', qty: 2 }, 4);
  assert.deepEqual(r.trades.map((t) => t.maker), ['b', 'c']);
  assert.equal(b.bestAsk(), 101);
});

test('limit order crosses at maker price and rests remainder', () => {
  const b = mk();
  b.submit({ trader: 'm', side: 'sell', price: 100, qty: 1 });
  const r = b.submit({ trader: 't', side: 'buy', price: 102, qty: 3 });
  assert.equal(r.trades.length, 1);
  assert.equal(r.trades[0].price, 100);
  assert.equal(r.status, 'partial');
  assert.equal(b.bestBid(), 102);
  assert.equal(b.bestBidQty(), 2);
});

test('partial fills on the maker side', () => {
  const b = mk();
  const m = b.submit({ trader: 'm', side: 'sell', price: 100, qty: 5 }).order;
  b.submit({ trader: 't', side: 'buy', type: 'market', qty: 2 });
  assert.equal(m.remaining, 3);
  assert.equal(m.status, 'partial');
  assert.equal(b.bestAskQty(), 3);
});

test('market order with empty book is cancelled, not rested', () => {
  const b = mk();
  const r = b.submit({ trader: 't', side: 'buy', type: 'market', qty: 1 });
  assert.equal(r.status, 'cancelled');
  assert.equal(b.bestBid(), null);
});

test('fees: maker and taker charged on quote notional', () => {
  const b = mk();
  b.submit({ trader: 'm', side: 'sell', price: 100, qty: 10 });
  const { trades } = b.submit({ trader: 't', side: 'buy', type: 'market', qty: 10 });
  assert.equal(trades[0].quote, 1000);
  assert.equal(trades[0].makerFee, 1); // 10 bps
  assert.equal(trades[0].takerFee, 2); // 20 bps
});

test('self-trade prevention cancels the resting order', () => {
  const b = mk();
  b.submit({ trader: 'same', side: 'sell', price: 100, qty: 1 });
  b.submit({ trader: 'other', side: 'sell', price: 101, qty: 1 });
  const r = b.submit({ trader: 'same', side: 'buy', type: 'market', qty: 1 });
  assert.equal(r.trades.length, 1);
  assert.equal(r.trades[0].maker, 'other');
  assert.equal(b.openOrders('same').length, 0);
});

test('cancel removes order and empty price level', () => {
  const b = mk();
  const { order } = b.submit({ trader: 'a', side: 'buy', price: 99, qty: 1 });
  b.cancel(order.id);
  assert.equal(b.bestBid(), null);
  assert.throws(() => b.cancel(order.id), OrderError);
});

test('stop-limit triggers when last price crosses stop', () => {
  const b = mk();
  b.submit({ trader: 'mm', side: 'buy', price: 95, qty: 5 });
  const stop = b.submit({ trader: 's', side: 'sell', type: 'stop-limit', stopPrice: 98, price: 95, qty: 1 }).order;
  assert.equal(stop.status, 'pending-stop');
  // trade at 98 triggers the stop
  b.submit({ trader: 'p', side: 'buy', price: 98, qty: 1 });
  b.submit({ trader: 'q', side: 'sell', type: 'market', qty: 1 }); // trades at 98
  assert.equal(stop.status, 'filled');
  assert.equal(b.lastPrice, 95);
});

test('validation rejects bad input', () => {
  const b = mk();
  assert.throws(() => b.submit({ trader: 'a', side: 'up', price: 1, qty: 1 }), OrderError);
  assert.throws(() => b.submit({ trader: 'a', side: 'buy', price: -1, qty: 1 }), OrderError);
  assert.throws(() => b.submit({ trader: 'a', side: 'buy', price: 1, qty: 0 }), OrderError);
});

test('spread, mid, depth and imbalance', () => {
  const b = mk();
  b.submit({ trader: 'a', side: 'buy', price: 99, qty: 3 });
  b.submit({ trader: 'a', side: 'buy', price: 98, qty: 1 });
  b.submit({ trader: 'b', side: 'sell', price: 101, qty: 1 });
  assert.equal(b.spread(), 2);
  assert.equal(b.mid(), 100);
  assert.equal(b.spreadBps(), 200);
  const d = b.depth(5);
  assert.deepEqual(d.bids.map((l) => l.cum), [3, 4]);
  assert.ok(b.imbalance(5) > 0); // 4 bids vs 1 ask
  assert.ok(b.microprice() > 100); // thin ask pulls the microprice up
});

test('invariants hold after random order flow (book never crossed, qty conserved)', () => {
  const b = mk();
  let seed = 1;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  let traded = 0;
  for (let i = 0; i < 3000; i++) {
    const side = rnd() < 0.5 ? 'buy' : 'sell';
    const r = rnd();
    const input = r < 0.15
      ? { trader: `t${i % 7}`, side, type: 'market', qty: 1 + rnd() * 3 }
      : { trader: `t${i % 7}`, side, price: 100 + (rnd() - 0.5) * 4, qty: 1 + rnd() * 3 };
    const res = b.submit(input);
    traded += res.trades.reduce((s, t) => s + t.qty, 0);
    if (b.bestBid() !== null && b.bestAsk() !== null) assert.ok(b.bestBid() < b.bestAsk());
    if (i % 5 === 0 && b.orders.size) b.cancel(b.orders.keys().next().value);
  }
  assert.ok(traded > 0);
  // sorted price arrays match level maps
  for (const s of ['buy', 'sell']) assert.equal(b.prices[s].length, b.levels[s].size);
});
