"""Price discovery: batch-auction clearing price, VWAP, and pool/book arbitrage.

CONFIDENTIAL - Property of Zetheta Algorithms Private Limited.
"""
from __future__ import annotations

from dataclasses import dataclass

from .amm import ConstantProductPool
from .orderbook import EPS, OrderBook, Side, Trade


def vwap(trades: list[Trade]) -> float | None:
    q = sum(t.qty for t in trades)
    return sum(t.qty * t.price for t in trades) / q if q > EPS else None


def batch_auction_clearing(bids: list[tuple[float, float]],
                           asks: list[tuple[float, float]]) -> tuple[float | None, float]:
    """Uniform-price call auction.

    bids/asks are (limit_price, qty). Chooses the price that maximises matched
    volume; ties are broken by minimum order imbalance, then by taking the
    midpoint of the remaining tied price range. Returns (price, volume).
    """
    prices = sorted({p for p, _ in bids} | {p for p, _ in asks})
    best = None  # (volume, -imbalance, price)
    candidates: list[tuple[float, float, float]] = []
    for p in prices:
        demand = sum(q for bp, q in bids if bp >= p)
        supply = sum(q for ap, q in asks if ap <= p)
        vol = min(demand, supply)
        candidates.append((vol, -abs(demand - supply), p))
    if not candidates:
        return None, 0.0
    best = max((c[0], c[1]) for c in candidates)
    tied = [c[2] for c in candidates if (c[0], c[1]) == best]
    if best[0] <= EPS:
        return None, 0.0
    return (min(tied) + max(tied)) / 2, best[0]


@dataclass
class ArbResult:
    base_moved: float = 0.0
    profit_quote: float = 0.0
    steps: int = 0


def arbitrage_pool_vs_book(book: OrderBook, pool: ConstantProductPool,
                           max_steps: int = 50) -> ArbResult:
    """Trade between pool and book until no profitable gap remains.

    Each step moves at most one book level, so the book is consumed in
    price-time order and the pool price converges to the book touch. This is
    the mechanism by which the two venues share one discovered price.
    """
    res = ArbResult()
    tf = book.taker_fee
    for _ in range(max_steps):
        bid, ask = book.levels(Side.BUY, 1), book.levels(Side.SELL, 1)
        did = False
        if bid:
            bp, bq = bid[0]
            target = bp * (1 - tf)  # net proceeds per base selling into the book
            if pool.marginal_buy_price() < target:
                qty = pool.buy_base_to_marginal_price(target, bq)
                if qty > 1e-9:
                    cost = pool.buy_base(qty)
                    _, trades = book.market("arb", Side.SELL, qty)
                    proceeds = sum(t.qty * t.price - t.taker_fee for t in trades)
                    res.profit_quote += proceeds - cost
                    res.base_moved += qty
                    did = True
        if not did and ask:
            ap, aq = ask[0]
            target = ap * (1 + tf)
            if pool.marginal_sell_price() > target:
                qty = pool.sell_base_to_marginal_price(target, aq)
                if qty > 1e-9:
                    proceeds = pool.sell_base(qty)
                    _, trades = book.market("arb", Side.BUY, qty)
                    cost = sum(t.qty * t.price + t.taker_fee for t in trades)
                    res.profit_quote += proceeds - cost
                    res.base_moved += qty
                    did = True
        if not did:
            break
        res.steps += 1
    return res
