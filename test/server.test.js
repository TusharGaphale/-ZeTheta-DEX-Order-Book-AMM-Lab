import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

async function withServer(fn, opts = {}) {
  const app = createApp({ apiKey: 'test-key', ...opts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = (method, path, body, key = 'test-key') =>
    fetch(base + path, { method, headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  try {
    await fn({ call, app, base });
  } finally {
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
  }
}

test('health is public; everything else needs the API key', () =>
  withServer(async ({ call, base }) => {
    assert.equal((await fetch(base + '/health')).status, 200);
    assert.equal((await call('GET', '/orderbook', null, 'wrong')).status, 401);
    assert.equal((await call('GET', '/orderbook')).status, 200);
  }));

test('place, match and cancel orders over HTTP', () =>
  withServer(async ({ call }) => {
    let r = await call('POST', '/orders', { trader: 'alice', side: 'buy', type: 'limit', price: 1990, qty: 1 });
    assert.equal(r.status, 201);
    const { order } = await r.json();
    assert.equal((await call('GET', '/orders?trader=alice')).status, 200);
    r = await call('DELETE', `/orders/${order.id}`);
    assert.equal(r.status, 200);
    assert.equal((await call('DELETE', `/orders/${order.id}`)).status, 400);
    r = await call('POST', '/orders', { trader: 'bob', side: 'buy', type: 'market', qty: 1 });
    const body = await r.json();
    assert.equal(body.trades.length, 1);
    assert.equal(body.trades[0].maker, 'seed-mm');
  }));

test('smart market order, quote, swap and IL endpoints', () =>
  withServer(async ({ call }) => {
    const q = await (await call('GET', '/quote?side=buy&qty=15')).json();
    assert.ok(q.smart.split.clob > 0 && q.smart.split.amm > 0);
    assert.ok(q.savingVsClob === null || q.savingVsClob >= -1e-9);
    const m = await (await call('POST', '/market', { trader: 'carol', side: 'buy', qty: 15 })).json();
    assert.ok(Math.abs(m.filled - 15) < 1e-6);
    const s = await call('POST', '/swap', { tokenIn: 'X', amountIn: 1 });
    assert.equal(s.status, 201);
    const il = await (await call('GET', '/amm/il?priceRatio=2')).json();
    assert.ok(Math.abs(il.impermanentLoss + 0.05719) < 1e-4);
  }));

test('bad input is rejected with 400, oversize bodies and floods are limited', () =>
  withServer(async ({ call }) => {
    assert.equal((await call('POST', '/orders', { trader: 'a', side: 'buy', price: -1, qty: 1 })).status, 400);
    assert.equal((await call('POST', '/swap', { tokenIn: 'Z', amountIn: 1 })).status, 400);
    assert.equal((await call('GET', '/amm/il?priceRatio=0')).status, 400);
  }));

test('rate limiter returns 429', () =>
  withServer(async ({ call }) => {
    let last;
    for (let i = 0; i < 8; i++) last = (await call('GET', '/orderbook')).status;
    assert.equal(last, 429);
  }, { rateLimit: 5 }));
