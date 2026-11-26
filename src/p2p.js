// In-process P2P gossip network simulation for order propagation.
// Each node: validates signatures (real Ed25519), drops duplicates, rate-limits
// each trader, then forwards new orders to `fanout` random peers.
// Latency is simulated with a discrete-event queue, so runs are deterministic.
import { generateKeyPairSync, sign, verify, createHash, createPublicKey } from 'node:crypto';
import { makeRng } from './util.js';

export function createIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('hex');
  return { pub, privateKey, publicKey };
}

export function orderDigest(o) {
  const canon = JSON.stringify([o.trader, o.side, o.price, o.qty, o.nonce, o.ts]);
  return createHash('sha256').update(canon).digest();
}

export function signOrder(identity, order) {
  const o = { ...order, trader: identity.pub };
  const hash = orderDigest(o).toString('hex');
  const sig = sign(null, Buffer.from(hash, 'hex'), identity.privateKey).toString('hex');
  return { ...o, hash, sig };
}

export function verifyOrder(msg, publicKeyObjCache = new Map()) {
  try {
    if (!msg || !msg.hash || !msg.sig || !msg.trader) return false;
    if (!(msg.qty > 0) || !(msg.price > 0) || !['buy', 'sell'].includes(msg.side)) return false;
    if (orderDigest(msg).toString('hex') !== msg.hash) return false; // tampered
    let key = publicKeyObjCache.get(msg.trader);
    if (!key) {
      key = createPublicKey({ key: Buffer.from(msg.trader, 'hex'), format: 'der', type: 'spki' });
      publicKeyObjCache.set(msg.trader, key);
    }
    return verify(null, Buffer.from(msg.hash, 'hex'), key, Buffer.from(msg.sig, 'hex'));
  } catch {
    return false;
  }
}

export class GossipNetwork {
  constructor({ nodes = 20, degree = 4, fanout = 3, latency = [20, 120], rateLimit = 10, windowMs = 1000, seed = 7 } = {}) {
    this.rng = makeRng(seed);
    this.cfg = { fanout, latency, rateLimit, windowMs };
    this.now = 0;
    this.queue = [];
    this.stats = { sent: 0, delivered: 0, duplicates: 0, invalid: 0, rateLimited: 0 };
    this.nodes = Array.from({ length: nodes }, (_, i) => ({
      id: i,
      peers: new Set(),
      seen: new Set(),
      orders: [], // validated orders in arrival order
      arrivals: new Map(), // hash -> time first seen
      buckets: new Map(), // trader -> [timestamps]
    }));
    // ring + random chords => connected graph
    for (let i = 0; i < nodes; i++) this._link(i, (i + 1) % nodes);
    for (let i = 0; i < nodes; i++) {
      while (this.nodes[i].peers.size < degree) {
        const j = this.rng.int(0, nodes - 1);
        if (j !== i) this._link(i, j);
      }
    }
  }

  _link(a, b) {
    this.nodes[a].peers.add(b);
    this.nodes[b].peers.add(a);
  }

  _delay() {
    const [lo, hi] = this.cfg.latency;
    return lo + this.rng.next() * (hi - lo);
  }

  _send(from, to, msg) {
    this.stats.sent++;
    this.queue.push({ at: this.now + this._delay(), from, to, msg });
  }

  publish(originId, msg, at = this.now) {
    this.now = Math.max(this.now, at);
    this._receive(originId, null, msg, at);
  }

  _receive(nodeId, fromId, msg, at) {
    const n = this.nodes[nodeId];
    if (n.seen.has(msg.hash)) {
      this.stats.duplicates++;
      return;
    }
    if (!verifyOrder(msg)) {
      this.stats.invalid++;
      return;
    }
    // sliding-window rate limit per trader (anti-spam)
    const w = this.cfg.windowMs;
    const bucket = (n.buckets.get(msg.trader) || []).filter((t) => at - t < w);
    if (bucket.length >= this.cfg.rateLimit) {
      this.stats.rateLimited++;
      n.buckets.set(msg.trader, bucket);
      return;
    }
    bucket.push(at);
    n.buckets.set(msg.trader, bucket);

    n.seen.add(msg.hash);
    n.orders.push(msg);
    n.arrivals.set(msg.hash, at);
    this.stats.delivered++;

    const targets = [...n.peers].filter((p) => p !== fromId);
    for (let i = targets.length - 1; i > 0; i--) {
      const j = this.rng.int(0, i);
      [targets[i], targets[j]] = [targets[j], targets[i]];
    }
    for (const p of targets.slice(0, this.cfg.fanout)) this._send(nodeId, p, msg);
  }

  run() {
    while (this.queue.length) {
      this.queue.sort((a, b) => a.at - b.at);
      const ev = this.queue.shift();
      this.now = ev.at;
      this._receive(ev.to, ev.from, ev.msg, ev.at);
    }
    return this.stats;
  }

  // Fraction of nodes holding `hash`, and time (ms after publish) to reach 100%.
  coverage(hash, publishedAt = 0) {
    const have = this.nodes.filter((n) => n.seen.has(hash));
    const times = have.map((n) => n.arrivals.get(hash) - publishedAt);
    return {
      fraction: have.length / this.nodes.length,
      fullAtMs: have.length === this.nodes.length ? Math.max(...times) : null,
      medianMs: times.length ? times.sort((a, b) => a - b)[Math.floor(times.length / 2)] : null,
    };
  }

  // Deterministic ordering all honest nodes agree on: (timestamp, hash).
  sequence(nodeId) {
    return [...this.nodes[nodeId].orders].sort((a, b) => a.ts - b.ts || (a.hash < b.hash ? -1 : 1));
  }
}
