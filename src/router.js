// Hybrid liquidity router + price discovery.
// A market order is split between the order book (CLOB) and the AMM pool so
// that every unit is filled at the cheapest *effective* price (fees included).
import { EPS, round } from './util.js';

export class HybridExchange {
  constructor({ book, pool }) {
    this.book = book;
    this.pool = pool;
  }

  // Flatten one side of the book into [{price, qty}], skipping `trader`'s own orders.
  _bookLevels(side, trader) {
    const out = [];
    for (const [price, queue] of this.book.iterLevels(side)) {
      let qty = 0;
      for (const o of queue) if (o.trader !== trader) qty += o.remaining;
      if (qty > EPS) out.push({ price, qty });
    }
    return out;
  }

  // Build a fill plan without touching any state.
  plan(side, qty, { trader = null, sources = ['clob', 'amm'] } = {}) {
    const useBook = sources.includes('clob');
    const useAmm = sources.includes('amm');
    const f = this.pool.fee;
    const tf = this.book.takerFeeBps / 1e4;
    const levels = useBook ? this._bookLevels(side === 'buy' ? 'sell' : 'buy', trader) : [];
    const pool = this.pool.clone();
    const fills = [];
    let remaining = qty;
    let li = 0;
    let guard = 0;

    while (remaining > EPS && guard++ < 10000) {
      const lvl = levels[li];
      const bookPx = lvl ? lvl.price : null;
      // effective marginal prices, fees included
      const bookEff = lvl ? (side === 'buy' ? bookPx * (1 + tf) : bookPx * (1 - tf)) : null;
      const poolEff = useAmm
        ? side === 'buy'
          ? pool.price / (1 - f)
          : pool.price * (1 - f)
        : null;

      const bookBetter =
        lvl && (poolEff === null || (side === 'buy' ? bookEff <= poolEff : bookEff >= poolEff));

      if (bookBetter) {
        const take = Math.min(remaining, lvl.qty);
        fills.push({ source: 'clob', qty: round(take), price: bookPx });
        lvl.qty -= take;
        remaining -= take;
        if (lvl.qty <= EPS) li++;
        continue;
      }
      if (!useAmm) break;

      // Fill from the pool until its marginal price reaches the next book level.
      let amount = remaining;
      if (lvl) {
        const k = pool.k;
        if (side === 'buy') {
          const pt = bookEff * (1 - f);
          amount = Math.min(remaining, pool.x - Math.sqrt(k / pt));
        } else {
          const pt = bookEff / (1 - f);
          amount = Math.min(remaining, (Math.sqrt(k / pt) - pool.x) / (1 - f));
        }
        if (!(amount > 1e-9)) {
          // pool is already at the book price; take the book level to guarantee progress
          const take = Math.min(remaining, lvl.qty);
          fills.push({ source: 'clob', qty: round(take), price: bookPx });
          lvl.qty -= take;
          remaining -= take;
          if (lvl.qty <= EPS) li++;
          continue;
        }
      }
      if (side === 'buy') {
        if (amount >= pool.x * 0.999999) amount = pool.x * 0.999999;
        const r = pool.swapExactOut('X', amount);
        fills.push({ source: 'amm', qty: round(r.baseQty), price: r.execPrice, quote: r.quoteQty });
        remaining -= r.baseQty;
      } else {
        const r = pool.swapExactIn('X', amount);
        fills.push({ source: 'amm', qty: round(r.baseQty), price: r.execPrice, quote: r.quoteQty });
        remaining -= r.baseQty;
      }
      if (!lvl) break; // single pass when the book is exhausted
    }

    const filled = fills.reduce((s, x) => s + x.qty, 0);
    const notional = fills.reduce((s, x) => s + (x.quote ?? x.qty * x.price), 0);
    // effective cost: CLOB fills also pay the taker fee (AMM prices already include theirs)
    const effNotional = fills.reduce(
      (s, x) => s + (x.quote ?? x.qty * x.price * (side === 'buy' ? 1 + tf : 1 - tf)),
      0,
    );
    return {
      side,
      requested: qty,
      filled: round(filled),
      unfilled: round(Math.max(qty - filled, 0)),
      avgPrice: filled > 0 ? notional / filled : null,
      avgEffPrice: filled > 0 ? effNotional / filled : null,
      notional,
      fills,
      split: {
        clob: round(fills.filter((x) => x.source === 'clob').reduce((s, x) => s + x.qty, 0)),
        amm: round(fills.filter((x) => x.source === 'amm').reduce((s, x) => s + x.qty, 0)),
      },
    };
  }

  // Compare smart routing with book-only and AMM-only execution.
  compare(side, qty, trader = null) {
    const smart = this.plan(side, qty, { trader });
    const clob = this.plan(side, qty, { trader, sources: ['clob'] });
    const amm = this.plan(side, qty, { trader, sources: ['amm'] });
    // saving is only meaningful when the alternative could fill the whole order
    const better = (a, b) =>
      a.avgEffPrice === null || b.avgEffPrice === null || b.unfilled > 0
        ? null
        : (side === 'buy' ? b.avgEffPrice - a.avgEffPrice : a.avgEffPrice - b.avgEffPrice) / b.avgEffPrice;
    return { smart, clob, amm, savingVsClob: better(smart, clob), savingVsAmm: better(smart, amm) };
  }

  // Execute a market order. venue: 'smart' | 'clob' | 'amm'
  executeMarket({ trader, side, qty, venue = 'smart', ts = Date.now() }) {
    const sources = venue === 'smart' ? ['clob', 'amm'] : [venue];
    const plan = this.plan(side, qty, { trader, sources });
    const fills = [];
    for (const f of plan.fills) {
      if (f.source === 'clob') {
        const res = this.book.submit({ trader, side, type: 'market', qty: f.qty }, ts);
        for (const t of res.trades) fills.push({ source: 'clob', qty: t.qty, price: t.price, quote: t.quote });
      } else {
        const r =
          side === 'buy' ? this.pool.swapExactOut('X', f.qty) : this.pool.swapExactIn('X', f.qty);
        fills.push({ source: 'amm', qty: r.baseQty, price: r.execPrice, quote: r.quoteQty });
      }
    }
    const filled = fills.reduce((s, x) => s + x.qty, 0);
    const notional = fills.reduce((s, x) => s + x.quote, 0);
    return {
      side,
      requested: qty,
      filled: round(filled),
      avgPrice: filled > 0 ? notional / filled : null,
      notional,
      fills,
    };
  }
}

// ---------- price discovery ----------
// Composite reference price: CLOB mid and AMM spot, weighted by how much
// liquidity each venue offers within +/- pct of the price. Thin venues count less.
export function discoverPrice({ book, pool, pct = 0.005 }) {
  const mid = book.mid();
  const amm = pool.price;
  if (mid === null) return { price: amm, wBook: 0, wAmm: 1, bookMid: null, amm };
  const bd = book.depthWithin(pct);
  const wBook = (bd.bid + bd.ask) * mid;
  const ad = pool.depthWithin(pct);
  const wAmm = (ad.buy + ad.sell) * amm;
  const total = wBook + wAmm;
  if (total <= 0) return { price: (mid + amm) / 2, wBook: 0.5, wAmm: 0.5, bookMid: mid, amm };
  return {
    price: (mid * wBook + amm * wAmm) / total,
    wBook: wBook / total,
    wAmm: wAmm / total,
    bookMid: mid,
    amm,
  };
}
