import { GossipNetwork, createIdentity, signOrder } from '../src/p2p.js';

const net = new GossipNetwork({ nodes: 30, degree: 4, fanout: 3, rateLimit: 10 });
const traders = Array.from({ length: 5 }, createIdentity);
const spammer = createIdentity();
const mk = (id, i) => signOrder(id, { side: i % 2 ? 'buy' : 'sell', price: 2000 + i, qty: 1, nonce: i, ts: i });

const honest = traders.flatMap((t, ti) => Array.from({ length: 4 }, (_, j) => mk(t, ti * 4 + j)));
honest.forEach((o, i) => net.publish(i % 30, o, i * 50));
for (let i = 0; i < 200; i++) net.publish(0, mk(spammer, 1000 + i), 10 + i);
net.run();

const cov = honest.map((o) => net.coverage(o.hash, o.ts * 50));
console.log(`Honest orders: ${honest.length}; reached all nodes: ${cov.filter((c) => c.fraction === 1).length}`);
console.log(`Median time to full coverage: ${Math.round(cov.map((c) => c.fullAtMs).sort((a, b) => a - b)[Math.floor(cov.length / 2)])} ms`);
console.log('Network stats:', net.stats);
