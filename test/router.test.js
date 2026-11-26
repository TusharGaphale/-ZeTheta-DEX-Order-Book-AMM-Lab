import test from 'node:test';
import assert from 'node:assert/strict';
import { OrderBook } from '../src/orderbook.js';
import { ConstantProductPool } from '../src/amm.js';
import { HybridExchange, discoverPrice } from '../src/router.js';

function setup({ ammX = 100, ammY = 200000 } = {}) {
  const book = new OrderBook({ makerFeeBps: 5, takerFeeBps: 10, tickSize: 0.01 });
  const pool = new ConstantProductPool({ feeBps: 30 });
  pool.addLiquidity('lp', ammX, ammY);
  return { book, pool, ex: new HybridExchange({ book, pool }) };
}

test('smart route is never worse than either venue alone', () => {
  for (const qty of [0.5, 3, 12, 40]) {
    const { book, ex } = setup();
    for (let i = 1; i <= 6; i++) {
      book.submit({ trader: 'mm', side: 'sell', price: 2000 + i * 3, qty: 2 });
      book.submit({ trader: 'mm', side: 'buy', price: 2000 - i * 3, qty: 2 });
    }
    for (const side of ['buy', 'sell']) {
      const c = ex.compare(side, qty);
      const eps = 1e-9;
      if (c.clob.avgPrice !== null && c.clob.unfilled === 0)
        assert.ok(side === 'buy' ? c.smart.avgEffPrice <= c.clob.avgEffPrice + eps : c.smart.avgEffPrice >= c.clob.avgEffPrice - eps, `${side} ${qty} vs clob`);
      if (c.amm.avgPrice !== null && c.amm.unfilled === 0)
        assert.ok(side === 'buy' ? c.smart.avgEffPrice <= c.amm.avgEffPrice + eps : c.smart.avgEffPrice >= c.amm.avgEffPrice - eps, `${side} ${qty} vs amm`);
    }
  }
});

test('plan splits across venues when both are competitive', () => {
  const { book, ex } = setup();
  book.submit({ trader: 'mm', side: 'sell', price: 2001, qty: 1 });
  book.submit({ trader: 'mm', side: 'sell', price: 2004, qty: 1 });
  const p = ex.plan('buy', 5);
  assert.ok(p.split.clob > 0 && p.split.amm > 0, JSON.stringify(p.split));
  assert.equal(p.unfilled, 0);
});

test('execute matches the plan and mutates both venues', () => {
  const { book, pool, ex } = setup();
  book.submit({ trader: 'mm', side: 'sell', price: 2001, qty: 2 });
  const plan = ex.plan('buy', 4, { trader: 't' });
  const x0 = pool.x;
  const res = ex.executeMarket({ trader: 't', side: 'buy', qty: 4 });
  assert.ok(Math.abs(res.filled - 4) < 1e-6);
  assert.ok(Math.abs(res.avgPrice - plan.avgPrice) / plan.avgPrice < 1e-6);
  assert.ok(pool.x <= x0);
  assert.equal(book.bestAsk(), null);
});

test('amm-only fallback when the book is empty', () => {
  const { ex } = setup();
  const p = ex.plan('sell', 2);
  assert.equal(p.split.clob, 0);
  assert.ok(Math.abs(p.split.amm - 2) < 1e-6);
});

test('own resting orders are excluded from the plan', () => {
  const { book, ex } = setup();
  book.submit({ trader: 'me', side: 'sell', price: 1990, qty: 5 });
  const p = ex.plan('buy', 1, { trader: 'me' });
  assert.equal(p.split.clob, 0);
});

test('composite price sits between book mid and AMM spot, weighted by depth', () => {
  const { book, pool } = setup();
  book.submit({ trader: 'mm', side: 'buy', price: 2009, qty: 5 });
  book.submit({ trader: 'mm', side: 'sell', price: 2011, qty: 5 });
  const d = discoverPrice({ book, pool });
  const lo = Math.min(book.mid(), pool.price);
  const hi = Math.max(book.mid(), pool.price);
  assert.ok(d.price >= lo - 1e-9 && d.price <= hi + 1e-9);
  assert.ok(Math.abs(d.wBook + d.wAmm - 1) < 1e-9);
});
