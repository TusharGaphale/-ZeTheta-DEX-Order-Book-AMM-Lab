import test from 'node:test';
import assert from 'node:assert/strict';
import { GossipNetwork, createIdentity, signOrder, verifyOrder } from '../src/p2p.js';

const order = (id, extra = {}) => signOrder(id, { side: 'buy', price: 2000, qty: 1, nonce: Math.random(), ts: Date.now(), ...extra });

test('signed order verifies; tampering is detected', () => {
  const id = createIdentity();
  const o = order(id);
  assert.equal(verifyOrder(o), true);
  assert.equal(verifyOrder({ ...o, qty: 999 }), false);
  assert.equal(verifyOrder({ ...o, sig: '00'.repeat(64) }), false);
});

test('an order gossiped from one node reaches every node', () => {
  const net = new GossipNetwork({ nodes: 25, degree: 4, fanout: 3 });
  const o = order(createIdentity());
  net.publish(0, o, 0);
  net.run();
  const c = net.coverage(o.hash, 0);
  assert.equal(c.fraction, 1);
  assert.ok(c.fullAtMs > 0);
});

test('duplicates are dropped and invalid messages are never forwarded', () => {
  const net = new GossipNetwork({ nodes: 10 });
  const id = createIdentity();
  const o = order(id);
  net.publish(0, o, 0);
  net.publish(0, o, 0);
  net.run();
  assert.ok(net.stats.duplicates > 0);
  const forged = { ...order(id), qty: 5 };
  net.publish(1, forged, 10);
  net.run();
  assert.equal(net.stats.invalid, 1);
  assert.equal(net.coverage(forged.hash).fraction, 0);
});

test('rate limiting stops a flooder but not honest traders', () => {
  const net = new GossipNetwork({ nodes: 12, rateLimit: 5, windowMs: 1000 });
  const spammer = createIdentity();
  const honest = createIdentity();
  const spam = Array.from({ length: 60 }, (_, i) => order(spammer, { nonce: i, ts: i }));
  spam.forEach((o, i) => net.publish(0, o, i));
  const good = order(honest);
  net.publish(3, good, 30);
  net.run();
  assert.ok(net.stats.rateLimited > 0);
  assert.equal(net.coverage(good.hash).fraction, 1);
  const accepted = spam.filter((o) => net.nodes[0].seen.has(o.hash)).length;
  assert.ok(accepted <= 5, `origin accepted ${accepted}`);
});

test('all nodes derive the same deterministic order sequence', () => {
  const net = new GossipNetwork({ nodes: 15 });
  const ids = Array.from({ length: 6 }, createIdentity);
  ids.forEach((id, i) => net.publish(i, order(id, { ts: 100 - i }), i));
  net.run();
  const ref = net.sequence(0).map((o) => o.hash).join();
  for (let n = 1; n < 15; n++) assert.equal(net.sequence(n).map((o) => o.hash).join(), ref);
});
