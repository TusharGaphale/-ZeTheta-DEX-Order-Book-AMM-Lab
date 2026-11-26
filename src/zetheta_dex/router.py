"""Hybrid router: splits a market order between the order book and the AMM pool.

Greedy best-marginal-price algorithm: repeatedly take liquidity from whichever
venue currently offers the better all-in marginal price (taker/swap fees
included). For a convex AMM curve plus a stepwise book this is optimal.

CONFIDENTIAL - Property of Zetheta Algorithms Private Limited.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from .amm import ConstantProductPool
from .orderbook import EPS, OrderBook, Side


@dataclass
class Leg:
    venue: str  # "book" | "amm"
    qty: float  # base units
    quote: float  # quote notional (excluding book taker fee)


@dataclass
class Execution:
    side: Side
    qty_requested: float
    legs: list[Leg] = field(default_factory=list)
    book_fee: float = 0.0

    @property
    def qty(self) -> float:
        return sum(l.qty for l in self.legs)

    @property
    def quote(self) -> float:
        return sum(l.quote for l in self.legs)

    @property
    def all_in_quote(self) -> float:
        """Quote cost (buy) or proceeds (sell) after book taker fee."""
        return self.quote + self.book_fee if self.side is Side.BUY else self.quote - self.book_fee

    @property
    def avg_price(self) -> float:
        return self.all_in_quote / self.qty if self.qty > EPS else float("nan")

    def venue_qty(self, venue: str) -> float:
        return sum(l.qty for l in self.legs if l.venue == venue)


class HybridRouter:
    def __init__(self, book: OrderBook, pool: ConstantProductPool):
        self.book = book
        self.pool = pool

    # ------------------------------------------------------------ planning
    def plan(self, side: Side, qty: float) -> Execution:
        pool = self.pool.copy()
        levels = self.book.levels(side.opposite)
        tf = self.book.taker_fee
        ex = Execution(side, qty)
        remaining = qty
        i = 0
        lvl_left = levels[0][1] if levels else 0.0
        while remaining > EPS:
            has_book = i < len(levels)
            if has_book:
                bp = levels[i][0]
                eff_book = bp * (1 + tf) if side is Side.BUY else bp * (1 - tf)
            if side is Side.BUY:
                amm_p = pool.marginal_buy_price()
                book_better = has_book and eff_book <= amm_p
            else:
                amm_p = pool.marginal_sell_price()
                book_better = has_book and eff_book >= amm_p
            if book_better:
                take = min(remaining, lvl_left)
                ex.legs.append(Leg("book", take, take * bp))
                ex.book_fee += take * bp * tf
                remaining -= take
                lvl_left -= take
                if lvl_left <= EPS:
                    i += 1
                    lvl_left = levels[i][1] if i < len(levels) else 0.0
                continue
            # AMM chunk: up to the point its marginal price meets the next book level
            if side is Side.BUY:
                chunk = remaining if not has_book else pool.buy_base_to_marginal_price(eff_book, remaining)
                chunk = chunk if chunk > EPS else min(remaining, 1e-9 * pool.base)
                chunk = min(chunk, pool.base * (1 - 1e-9))  # pool can never be drained
                if chunk <= EPS:
                    break  # no liquidity left anywhere
                ex.legs.append(Leg("amm", chunk, pool.buy_base(chunk)))
            else:
                chunk = remaining if not has_book else pool.sell_base_to_marginal_price(eff_book, remaining)
                chunk = chunk if chunk > EPS else min(remaining, 1e-9 * pool.base)
                ex.legs.append(Leg("amm", chunk, pool.sell_base(chunk)))
            remaining -= chunk
        return ex

    def book_only(self, side: Side, qty: float) -> Execution:
        filled, notional = self.book.quote_market(side, qty)
        ex = Execution(side, qty, [Leg("book", filled, notional)] if filled > EPS else [])
        ex.book_fee = notional * self.book.taker_fee
        return ex

    def amm_only(self, side: Side, qty: float) -> Execution:
        pool = self.pool.copy()
        if side is Side.BUY:
            if qty >= pool.base:
                return Execution(side, qty)
            return Execution(side, qty, [Leg("amm", qty, pool.buy_base(qty))])
        return Execution(side, qty, [Leg("amm", qty, pool.sell_base(qty))])

    # ------------------------------------------------------------ execution
    def execute(self, trader: str, side: Side, qty: float) -> Execution:
        plan = self.plan(side, qty)
        book_qty = plan.venue_qty("book")
        ex = Execution(side, qty)
        if book_qty > EPS:
            _, trades = self.book.market(trader, side, book_qty)
            filled = sum(t.qty for t in trades)
            notional = sum(t.qty * t.price for t in trades)
            if filled > EPS:
                ex.legs.append(Leg("book", filled, notional))
                ex.book_fee += sum(t.taker_fee for t in trades)
        for leg in plan.legs:
            if leg.venue != "amm":
                continue
            quote = self.pool.buy_base(leg.qty) if side is Side.BUY else self.pool.sell_base(leg.qty)
            ex.legs.append(Leg("amm", leg.qty, quote))
        return ex
