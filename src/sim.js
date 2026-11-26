// Agent-based market simulation: a hidden "fundamental" price drives
//   - market makers quoting a ladder on the CLOB (inventory-skewed, vol-aware spreads)
//   - retail + informed order flow (market orders go through the smart router)
//   - arbitrageurs that keep the AMM and CLOB aligned with the fundamental
//   - one LP in the AMM whose impermanent loss and fee income we track
import { EPS, round, makeRng } from './util.js';
import { OrderBook } from './orderbook.js';
import { ConstantProductPool, impermanentLoss } from './amm.js';
import { HybridExchange, discoverPrice } from './router.js';

export const DEFAULT_CONFIG = {
  seed: 42,
  steps: 600,
  startPrice: 2000,
  sigma: 0.0012, // per-step volatility of the fundamental
  jumpProb: 0.01,
  jumpSize: 0.015,
  tickSize: 0.05,
  makerFeeBps: 5,
  takerFeeBps: 10,
  ammFeeBps: 30,
  lpBase: 400, // base units the LP deposits at t=0
  mmCount: 2,
  mmLevels: 8,
  retailRate: 3, // average retail orders per step
  informedProb: 0.12,
  arbProb: 0.7,
};

export class MarketSimulation {
  constructor(cfg = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...cfg };
    const c = this.cfg;
    this.rng = makeRng(c.seed);
    this.t = 0;
    this.F = c.startPrice;
    this.book = new OrderBook({ makerFeeBps: c.makerFeeBps, takerFeeBps: c.takerFeeBps, tickSize: c.tickSize });
    this.pool = new ConstantProductPool({ feeBps: c.ammFeeBps });
    this.exchange = new HybridExchange({ book: this.book, pool: this.pool });
    this.pool.addLiquidity('lp', c.lpBase, c.lpBase * c.startPrice);
    this.lpEntry = { x0: c.lpBase, y0: c.lpBase * c.startPrice, p0: c.startPrice };

    this.mms = Array.from({ length: c.mmCount }, (_, i) => ({
      id: `mm${i + 1}`,
      baseHalf: 0.0006 + i * 0.0006, // half-spread as a fraction of price
      size: 2.5 + i,
      skew: 0.00004,
      inv: 0,
    }));
    this.series = [];
    this.tape = [];
    this.returns = [];
    this.cvd = 0;
    this._acc = this._blankAcc();

    this.book.on((ev) => {
      if (ev.type !== 'trade') return;
      const tr = ev.trade;
      for (const mm of this.mms) {
        if (tr.maker === mm.id) mm.inv += tr.takerSide === 'buy' ? -tr.qty : tr.qty;
        if (tr.taker === mm.id) mm.inv += tr.takerSide === 'buy' ? tr.qty : -tr.qty;
      }
      this._record('clob', tr.takerSide, tr.qty, tr.price);
    });
    // seed an initial book so the first retail orders have something to hit
    this._refreshQuotes(0);
  }

  _blankAcc() {
    return { clobBuy: 0, clobSell: 0, ammBuy: 0, ammSell: 0 };
  }

  _record(venue, side, qty, price) {
    const key = venue + (side === 'buy' ? 'Buy' : 'Sell');
    this._acc[key] += qty;
    this.cvd += side === 'buy' ? qty : -qty;
    this.tape.push({ t: this.t, venue, side, qty: round(qty, 6), price: round(price, 4) });
    if (this.tape.length > 400) this.tape.shift();
  }

  _vol() {
    const r = this.returns.slice(-30);
    if (r.length < 5) return this.cfg.sigma;
    const m = r.reduce((s, v) => s + v, 0) / r.length;
    return Math.sqrt(r.reduce((s, v) => s + (v - m) ** 2, 0) / r.length);
  }

  _refreshQuotes(ts) {
    const rng = this.rng;
    const vol = this._vol();
    for (const mm of this.mms) {
      for (const o of this.book.openOrders(mm.id)) this.book.cancel(o.id);
      const half = mm.baseHalf + 2 * vol; // widen when the market is volatile
      const center = this.F * (1 + 0.0004 * rng.normal()) - mm.inv * mm.skew * this.F;
      for (let i = 0; i < this.cfg.mmLevels; i++) {
        const off = half * (1 + i * 0.6);
        const size = mm.size * (0.7 + rng.next() * 0.6) * (1 + i * 0.35);
        this.book.submit({ trader: mm.id, side: 'buy', type: 'limit', price: center * (1 - off), qty: size }, ts);
        this.book.submit({ trader: mm.id, side: 'sell', type: 'limit', price: center * (1 + off), qty: size }, ts);
      }
    }
  }

  _retailFlow(ts) {
    const rng = this.rng;
    const c = this.cfg;
    const n = rng.poisson(c.retailRate);
    for (let i = 0; i < n; i++) {
      const mid = this.book.mid() ?? this.pool.price;
      const informed = rng.next() < c.informedProb;
      const side = informed ? (this.F > mid ? 'buy' : 'sell') : rng.next() < 0.5 ? 'buy' : 'sell';
      const qty = Math.min(8, round(rng.lognormal(Math.log(0.6), 0.8), 4));
      const trader = `r${this.t}_${i}`;
      if (rng.next() < 0.55 || informed) {
        const res = this.exchange.executeMarket({ trader, side, qty, venue: 'smart', ts });
        for (const f of res.fills) if (f.source === 'amm') this._record('amm', side, f.qty, f.price);
      } else {
        const away = rng.next() * 0.002 - 0.0004; // mostly passive, sometimes marketable
        const price = mid * (1 + (side === 'buy' ? -away : away));
        this.book.submit({ trader, side, type: 'limit', price, qty }, ts);
      }
    }
  }

  _arbitrage(ts) {
    const rng = this.rng;
    const pool = this.pool;
    const f = pool.fee;
    // 1) pool vs fundamental
    if (rng.next() < this.cfg.arbProb) {
      if (this.F > pool.price / (1 - f)) {
        const dx = pool.x - Math.sqrt(pool.k / (this.F * (1 - f)));
        if (dx > 1e-6) {
          const r = pool.swapExactOut('X', dx);
          this._record('amm', 'buy', r.baseQty, r.execPrice);
        }
      } else if (this.F < pool.price * (1 - f)) {
        const gross = (Math.sqrt(pool.k / (this.F / (1 - f))) - pool.x) / (1 - f);
        if (gross > 1e-6) {
          const r = pool.swapExactIn('X', gross);
          this._record('amm', 'sell', r.baseQty, r.execPrice);
        }
      }
    }
    // 2) pool vs CLOB (risk-free cross-venue arbitrage)
    const tf = this.book.takerFeeBps / 1e4;
    for (let i = 0; i < 4; i++) {
      const bid = this.book.bestBid();
      const ask = this.book.bestAsk();
      if (bid !== null && bid * (1 - tf) > pool.price / (1 - f) * 1.0001) {
        // buy from AMM, sell into bids
        const target = bid * (1 - tf) * (1 - f);
        const dx = Math.min(this.book.bestBidQty(), pool.x - Math.sqrt(pool.k / target));
        if (!(dx > 1e-6)) break;
        const r = pool.swapExactOut('X', dx);
        this._record('amm', 'buy', r.baseQty, r.execPrice);
        this.book.submit({ trader: 'arb', side: 'sell', type: 'market', qty: round(r.baseQty) }, ts);
      } else if (ask !== null && ask * (1 + tf) < pool.price * (1 - f) / 1.0001) {
        // buy from asks, sell into the AMM
        const target = (ask * (1 + tf)) / (1 - f);
        const dx = Math.min(this.book.bestAskQty(), (Math.sqrt(pool.k / target) - pool.x) / (1 - f));
        if (!(dx > 1e-6)) break;
        this.book.submit({ trader: 'arb', side: 'buy', type: 'market', qty: round(dx) }, ts);
        const r = pool.swapExactIn('X', dx);
        this._record('amm', 'sell', r.baseQty, r.execPrice);
      } else break;
    }
  }

  step() {
    const c = this.cfg;
    const rng = this.rng;
    this.t += 1;
    const ts = this.t;
    this._acc = this._blankAcc();

    const prevF = this.F;
    this.F *= Math.exp(c.sigma * rng.normal() - 0.5 * c.sigma * c.sigma);
    if (rng.next() < c.jumpProb) this.F *= 1 + (rng.next() < 0.5 ? -1 : 1) * (0.3 + 0.7 * rng.next()) * c.jumpSize;
    this.returns.push(Math.log(this.F / prevF));

    this._refreshQuotes(ts);
    this._retailFlow(ts);
    this._arbitrage(ts);

    const point = this._snapshot();
    this.series.push(point);
    return point;
  }

  _snapshot() {
    const { book, pool, F } = this;
    const mid = book.mid();
    const disc = discoverPrice({ book, pool });
    const pos = pool.position('lp');
    const { x0, y0, p0 } = this.lpEntry;
    const lpValue = pos.x * F + pos.y;
    const hodlValue = x0 * F + y0;
    const bd = book.depthWithin(0.01);
    const a = this._acc;
    const feeValue = (pool.feesX * F + pool.feesY) * pos.fraction;
    return {
      t: this.t,
      F,
      mid,
      bid: book.bestBid(),
      ask: book.bestAsk(),
      spreadBps: book.spreadBps(),
      amm: pool.price,
      composite: disc.price,
      wBook: disc.wBook,
      depthBid: bd.bid,
      depthAsk: bd.ask,
      imbalance: book.imbalance(5),
      clobBuy: a.clobBuy,
      clobSell: a.clobSell,
      ammBuy: a.ammBuy,
      ammSell: a.ammSell,
      cvd: this.cvd,
      mmInv: this.mms.reduce((s, m) => s + m.inv, 0),
      lpValue,
      hodlValue,
      ilTheory: impermanentLoss(F / p0),
      lpNet: lpValue / hodlValue - 1, // includes fees earned
      feeValue,
    };
  }

  summary() {
    const s = this.series;
    if (!s.length) return {};
    const avg = (arr) => arr.reduce((a, b) => a + b, 0) / (arr.length || 1);
    const valid = s.filter((p) => p.mid !== null);
    const rmseBps = (key) =>
      Math.sqrt(avg(valid.map((p) => ((p[key] - p.F) / p.F) ** 2))) * 1e4;
    const clobVol = s.reduce((a, p) => a + p.clobBuy + p.clobSell, 0);
    const ammVol = s.reduce((a, p) => a + p.ammBuy + p.ammSell, 0);
    const last = s[s.length - 1];
    return {
      steps: s.length,
      fundamentalStart: this.cfg.startPrice,
      fundamentalEnd: last.F,
      avgSpreadBps: avg(valid.map((p) => p.spreadBps)),
      maxSpreadBps: Math.max(...valid.map((p) => p.spreadBps)),
      clobVolume: clobVol,
      ammVolume: ammVol,
      ammSharePct: (ammVol / (clobVol + ammVol || 1)) * 100,
      priceDiscoveryRmseBps: { clobMid: rmseBps('mid'), amm: rmseBps('amm'), composite: rmseBps('composite') },
      lp: {
        ilTheoryPct: last.ilTheory * 100,
        netVsHodlPct: last.lpNet * 100, // IL + fees
        feeIncomeQuote: last.feeValue,
      },
      trades: this.book.trades.length,
      swaps: this.pool.swapCount,
    };
  }

  run(steps = this.cfg.steps) {
    for (let i = 0; i < steps; i++) this.step();
    return this;
  }
}

export function runSimulation(cfg = {}) {
  const sim = new MarketSimulation(cfg).run();
  return { config: sim.cfg, series: sim.series, tape: sim.tape, summary: sim.summary() };
}
