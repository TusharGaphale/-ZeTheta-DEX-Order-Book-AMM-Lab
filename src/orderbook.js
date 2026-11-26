// Central Limit Order Book (CLOB) matching engine.
// Price-time priority, limit / market / stop-limit orders, partial fills,
// self-trade prevention (cancel-resting), maker/taker fees, event stream.
import { EPS, round } from './util.js';

export class OrderError extends Error {}

const SIDES = new Set(['buy', 'sell']);
const TYPES = new Set(['limit', 'market', 'stop-limit']);

export class OrderBook {
  constructor({ makerFeeBps = 10, takerFeeBps = 20, tickSize = 0.01, maxTrades = 20000 } = {}) {
    Object.assign(this, { makerFeeBps, takerFeeBps, tickSize, maxTrades });
    this.levels = { buy: new Map(), sell: new Map() }; // price -> FIFO queue
    this.prices = { buy: [], sell: [] }; // buy: descending, sell: ascending
    this.orders = new Map(); // resting orders by id
    this.stops = []; // untriggered stop-limit orders
    this.trades = [];
    this.lastPrice = null;
    this._orderSeq = 0;
    this._tradeSeq = 0;
    this._listeners = new Set();
    this._inStops = false;
  }

  // ---------- events ----------
  on(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }
  _emit(ev) {
    for (const fn of this._listeners) fn(ev);
  }

  // ---------- order entry ----------
  submit(input, ts = Date.now()) {
    const o = this._normalize(input, ts);
    this._emit({ type: 'order', order: { ...o } });

    if (o.type === 'stop-limit') {
      if (!this._stopTriggered(o)) {
        o.status = 'pending-stop';
        this.stops.push(o);
        return { order: o, trades: [], status: o.status };
      }
      o.type = 'limit';
    }
    const trades = this._process(o, ts);
    const more = this._runStops(ts);
    return { order: o, trades: trades.concat(more), status: o.status };
  }

  _normalize(input, ts) {
    const { trader, side, type = 'limit', ioc = false } = input;
    if (!trader || typeof trader !== 'string') throw new OrderError('trader is required');
    if (!SIDES.has(side)) throw new OrderError('side must be buy or sell');
    if (!TYPES.has(type)) throw new OrderError('type must be limit, market or stop-limit');
    const qty = round(Number(input.qty));
    if (!Number.isFinite(qty) || qty <= 0) throw new OrderError('qty must be > 0');
    const o = {
      id: `o${++this._orderSeq}`,
      trader,
      side,
      type,
      qty,
      remaining: qty,
      filled: 0,
      ioc: Boolean(ioc) || type === 'market',
      ts,
      status: 'new',
      price: null,
      stopPrice: null,
    };
    if (type !== 'market') {
      const p = Number(input.price);
      if (!Number.isFinite(p) || p <= 0) throw new OrderError('price must be > 0');
      o.price = this._toTick(p);
    }
    if (type === 'stop-limit') {
      const s = Number(input.stopPrice);
      if (!Number.isFinite(s) || s <= 0) throw new OrderError('stopPrice must be > 0');
      o.stopPrice = this._toTick(s);
    }
    return o;
  }

  _toTick(p) {
    return round(Math.round(p / this.tickSize) * this.tickSize);
  }

  _process(o, ts) {
    const trades = this._match(o, ts);
    if (o.remaining <= EPS) {
      o.remaining = 0;
      o.status = 'filled';
    } else if (o.type === 'limit' && !o.ioc) {
      this._rest(o);
      o.status = o.filled > EPS ? 'partial' : 'open';
    } else {
      o.status = o.filled > EPS ? 'partial-cancelled' : 'cancelled';
    }
    return trades;
  }

  _match(taker, ts) {
    const opp = taker.side === 'buy' ? 'sell' : 'buy';
    const prices = this.prices[opp];
    const levels = this.levels[opp];
    const trades = [];
    while (taker.remaining > EPS && prices.length) {
      const p = prices[0];
      if (taker.type === 'limit') {
        if (taker.side === 'buy' ? p > taker.price + EPS : p < taker.price - EPS) break;
      }
      const queue = levels.get(p);
      while (taker.remaining > EPS && queue.length) {
        const maker = queue[0];
        if (maker.trader === taker.trader) {
          // self-trade prevention: cancel the resting order, keep matching
          queue.shift();
          this.orders.delete(maker.id);
          maker.status = 'cancelled-stp';
          this._emit({ type: 'cancel', order: { ...maker } });
          continue;
        }
        const qty = round(Math.min(taker.remaining, maker.remaining));
        const quote = round(p * qty);
        const trade = {
          id: `t${++this._tradeSeq}`,
          price: p,
          qty,
          quote,
          takerSide: taker.side,
          maker: maker.trader,
          taker: taker.trader,
          makerOrderId: maker.id,
          takerOrderId: taker.id,
          makerFee: round((quote * this.makerFeeBps) / 1e4),
          takerFee: round((quote * this.takerFeeBps) / 1e4),
          ts,
        };
        this.trades.push(trade);
        if (this.trades.length > this.maxTrades) this.trades.shift();
        this.lastPrice = p;
        trades.push(trade);
        maker.remaining = round(maker.remaining - qty);
        maker.filled = round(maker.filled + qty);
        taker.remaining = round(taker.remaining - qty);
        taker.filled = round(taker.filled + qty);
        if (maker.remaining <= EPS) {
          queue.shift();
          this.orders.delete(maker.id);
          maker.remaining = 0;
          maker.status = 'filled';
        } else {
          maker.status = 'partial';
        }
        this._emit({ type: 'trade', trade });
      }
      if (!queue.length) {
        levels.delete(p);
        prices.shift();
      }
    }
    return trades;
  }

  _rest(o) {
    const levels = this.levels[o.side];
    let q = levels.get(o.price);
    if (!q) {
      q = [];
      levels.set(o.price, q);
      this._insertPrice(o.side, o.price);
    }
    q.push(o);
    this.orders.set(o.id, o);
  }

  _insertPrice(side, price) {
    const arr = this.prices[side];
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const before = side === 'buy' ? arr[mid] > price : arr[mid] < price;
      if (before) lo = mid + 1;
      else hi = mid;
    }
    arr.splice(lo, 0, price);
  }

  _stopTriggered(o) {
    if (this.lastPrice === null) return false;
    return o.side === 'buy' ? this.lastPrice >= o.stopPrice : this.lastPrice <= o.stopPrice;
  }

  _runStops(ts) {
    if (this._inStops) return [];
    this._inStops = true;
    const out = [];
    try {
      let progress = true;
      while (progress) {
        progress = false;
        for (let i = 0; i < this.stops.length; i++) {
          const s = this.stops[i];
          if (this._stopTriggered(s)) {
            this.stops.splice(i, 1);
            s.type = 'limit';
            out.push(...this._process(s, ts));
            this._emit({ type: 'stop-triggered', order: { ...s } });
            progress = true;
            break;
          }
        }
      }
    } finally {
      this._inStops = false;
    }
    return out;
  }

  cancel(id) {
    const o = this.orders.get(id);
    if (o) {
      const q = this.levels[o.side].get(o.price);
      q.splice(q.indexOf(o), 1);
      if (!q.length) {
        this.levels[o.side].delete(o.price);
        const arr = this.prices[o.side];
        arr.splice(arr.indexOf(o.price), 1);
      }
      this.orders.delete(id);
      o.status = 'cancelled';
      this._emit({ type: 'cancel', order: { ...o } });
      return o;
    }
    const si = this.stops.findIndex((s) => s.id === id);
    if (si >= 0) {
      const [s] = this.stops.splice(si, 1);
      s.status = 'cancelled';
      this._emit({ type: 'cancel', order: { ...s } });
      return s;
    }
    throw new OrderError(`order ${id} not found`);
  }

  // ---------- market data ----------
  bestBid() {
    return this.prices.buy.length ? this.prices.buy[0] : null;
  }
  bestAsk() {
    return this.prices.sell.length ? this.prices.sell[0] : null;
  }
  levelQty(side, price) {
    const q = this.levels[side].get(price);
    return q ? round(q.reduce((s, o) => s + o.remaining, 0)) : 0;
  }
  bestBidQty() {
    return this.bestBid() === null ? 0 : this.levelQty('buy', this.bestBid());
  }
  bestAskQty() {
    return this.bestAsk() === null ? 0 : this.levelQty('sell', this.bestAsk());
  }
  spread() {
    const b = this.bestBid();
    const a = this.bestAsk();
    return b === null || a === null ? null : round(a - b);
  }
  mid() {
    const b = this.bestBid();
    const a = this.bestAsk();
    return b === null || a === null ? null : (a + b) / 2;
  }
  spreadBps() {
    const s = this.spread();
    const m = this.mid();
    return s === null ? null : (s / m) * 1e4;
  }
  // Size-weighted mid ("microprice"): leans toward the thinner side.
  microprice() {
    const b = this.bestBid();
    const a = this.bestAsk();
    if (b === null || a === null) return null;
    const bq = this.bestBidQty();
    const aq = this.bestAskQty();
    return (b * aq + a * bq) / (bq + aq);
  }
  depth(n = 10) {
    const side = (s) => {
      let cum = 0;
      return this.prices[s].slice(0, n).map((price) => {
        const q = this.levels[s].get(price);
        const qty = round(q.reduce((acc, o) => acc + o.remaining, 0));
        cum = round(cum + qty);
        return { price, qty, orders: q.length, cum };
      });
    };
    return { bids: side('buy'), asks: side('sell') };
  }
  // Base quantity resting within +/- pct of mid on each side.
  depthWithin(pct = 0.01) {
    const m = this.mid();
    if (m === null) return { bid: 0, ask: 0 };
    let bid = 0;
    let ask = 0;
    for (const p of this.prices.buy) {
      if (p < m * (1 - pct)) break;
      bid += this.levelQty('buy', p);
    }
    for (const p of this.prices.sell) {
      if (p > m * (1 + pct)) break;
      ask += this.levelQty('sell', p);
    }
    return { bid: round(bid), ask: round(ask) };
  }
  // (bidQty - askQty) / (bidQty + askQty) over top-n levels; +1 = all bids.
  imbalance(n = 5) {
    const d = this.depth(n);
    const b = d.bids.reduce((s, l) => s + l.qty, 0);
    const a = d.asks.reduce((s, l) => s + l.qty, 0);
    return b + a === 0 ? 0 : (b - a) / (b + a);
  }
  *iterLevels(side) {
    for (const p of this.prices[side]) yield [p, this.levels[side].get(p)];
  }
  openOrders(trader) {
    const out = [];
    for (const o of this.orders.values()) if (!trader || o.trader === trader) out.push(o);
    return out;
  }
  // Read-only market-order simulation (no state change).
  quoteMarket(side, qty, trader = null) {
    const opp = side === 'buy' ? 'sell' : 'buy';
    let remaining = qty;
    let cost = 0;
    for (const [price, queue] of this.iterLevels(opp)) {
      for (const o of queue) {
        if (o.trader === trader) continue;
        const take = Math.min(remaining, o.remaining);
        cost += take * price;
        remaining -= take;
        if (remaining <= EPS) break;
      }
      if (remaining <= EPS) break;
    }
    const filled = qty - Math.max(remaining, 0);
    const avgPrice = filled > 0 ? cost / filled : null;
    const m = this.mid();
    const slippageBps = avgPrice !== null && m ? (Math.abs(avgPrice - m) / m) * 1e4 : null;
    return { filled: round(filled), unfilled: round(Math.max(remaining, 0)), avgPrice, cost, slippageBps };
  }
  snapshot(n = 10) {
    return {
      ...this.depth(n),
      bestBid: this.bestBid(),
      bestAsk: this.bestAsk(),
      mid: this.mid(),
      spread: this.spread(),
      spreadBps: this.spreadBps(),
      lastPrice: this.lastPrice,
      imbalance: this.imbalance(n),
    };
  }
}
