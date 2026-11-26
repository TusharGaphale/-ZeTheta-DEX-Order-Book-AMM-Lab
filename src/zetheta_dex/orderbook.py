"""Central limit order book (CLOB) with price-time priority.

Supports limit, market and stop-limit orders, partial fills, self-trade
prevention (cancel-resting policy) and maker/taker fees (in quote currency).
Prices are quote-per-base (e.g. USDC per ETH); quantities are in base units.

CONFIDENTIAL - Property of Zetheta Algorithms Private Limited.
"""
from __future__ import annotations

import heapq
import itertools
from dataclasses import dataclass
from enum import Enum


class Side(str, Enum):
    BUY = "buy"
    SELL = "sell"

    @property
    def opposite(self) -> "Side":
        return Side.SELL if self is Side.BUY else Side.BUY


class OrderType(str, Enum):
    LIMIT = "limit"
    MARKET = "market"
    STOP_LIMIT = "stop_limit"


class Status(str, Enum):
    OPEN = "open"
    PARTIAL = "partial"
    FILLED = "filled"
    CANCELLED = "cancelled"
    REJECTED = "rejected"
    PENDING_STOP = "pending_stop"


@dataclass
class Order:
    id: int
    trader: str
    side: Side
    type: OrderType
    qty: float
    price: float | None = None
    stop_price: float | None = None
    ts: int = 0
    filled: float = 0.0
    status: Status = Status.OPEN

    @property
    def remaining(self) -> float:
        return self.qty - self.filled


@dataclass(frozen=True)
class Trade:
    id: int
    price: float
    qty: float
    taker_side: Side
    maker_order: int
    taker_order: int
    maker_trader: str
    taker_trader: str
    maker_fee: float
    taker_fee: float
    ts: int


EPS = 1e-12


class OrderBook:
    def __init__(self, maker_fee_bps: float = 0.0, taker_fee_bps: float = 10.0):
        self.maker_fee = maker_fee_bps / 1e4
        self.taker_fee = taker_fee_bps / 1e4
        self.orders: dict[int, Order] = {}
        self._bids: list[tuple[float, int, int]] = []  # (-price, seq, id)
        self._asks: list[tuple[float, int, int]] = []  # (price, seq, id)
        self._stops: list[Order] = []
        self._resting: dict[int, Order] = {}
        self._seq = itertools.count(1)
        self._oid = itertools.count(1)
        self._tid = itertools.count(1)
        self.last_price: float | None = None
        self.trades: list[Trade] = []

    # ------------------------------------------------------------ helpers
    def _heap(self, side: Side):
        return self._bids if side is Side.BUY else self._asks

    def _live(self, oid: int) -> Order | None:
        o = self.orders.get(oid)
        if o is not None and o.status in (Status.OPEN, Status.PARTIAL) and o.remaining > EPS:
            return o
        return None

    def _best(self, side: Side) -> Order | None:
        heap = self._heap(side)
        while heap:
            o = self._live(heap[0][2])
            if o is not None:
                return o
            heapq.heappop(heap)
        return None

    def _rest(self, o: Order) -> None:
        key = -o.price if o.side is Side.BUY else o.price
        heapq.heappush(self._heap(o.side), (key, o.ts, o.id))
        self._resting[o.id] = o

    # ------------------------------------------------------------ queries
    def best_bid(self) -> float | None:
        o = self._best(Side.BUY)
        return o.price if o else None

    def best_ask(self) -> float | None:
        o = self._best(Side.SELL)
        return o.price if o else None

    def mid(self) -> float | None:
        b, a = self.best_bid(), self.best_ask()
        return (a + b) / 2 if a is not None and b is not None else None

    def spread(self) -> float | None:
        b, a = self.best_bid(), self.best_ask()
        return a - b if a is not None and b is not None else None

    def spread_bps(self) -> float | None:
        s, m = self.spread(), self.mid()
        return s / m * 1e4 if s is not None and m else None

    def microprice(self) -> float | None:
        """Size-weighted mid: leans toward the side with less resting size."""
        bo, ao = self._best(Side.BUY), self._best(Side.SELL)
        if bo is None or ao is None:
            return None
        bq = sum(o.remaining for o in self._orders_at(Side.BUY, bo.price))
        aq = sum(o.remaining for o in self._orders_at(Side.SELL, ao.price))
        return (bo.price * aq + ao.price * bq) / (bq + aq)

    def _orders_at(self, side: Side, price: float):
        return [o for o in self._resting.values()
                if o.side is side and o.price == price and self._live(o.id)]

    def levels(self, side: Side, depth: int | None = None) -> list[tuple[float, float]]:
        """Aggregated (price, qty) levels, best first."""
        agg: dict[float, float] = {}
        for o in self._resting.values():
            if o.side is side and self._live(o.id):
                agg[o.price] = agg.get(o.price, 0.0) + o.remaining
        out = sorted(agg.items(), reverse=(side is Side.BUY))
        return out[:depth] if depth else out

    def quote_market(self, side: Side, qty: float) -> tuple[float, float]:
        """Dry run: (filled_qty, quote_notional) for a market order, fees excluded."""
        need, notional = qty, 0.0
        for price, lq in self.levels(side.opposite):
            take = min(need, lq)
            notional += take * price
            need -= take
            if need <= EPS:
                break
        return qty - need, notional

    # ------------------------------------------------------------ mutation
    def submit(self, trader: str, side: Side, type: OrderType, qty: float,
               price: float | None = None, stop_price: float | None = None) -> tuple[Order, list[Trade]]:
        o = Order(next(self._oid), trader, side, type, qty, price, stop_price, ts=next(self._seq))
        self.orders[o.id] = o
        if qty <= 0 or (type is OrderType.LIMIT and (price is None or price <= 0)) or \
                (type is OrderType.STOP_LIMIT and (price is None or price <= 0 or stop_price is None)):
            o.status = Status.REJECTED
            return o, []
        trades: list[Trade] = []
        if type is OrderType.STOP_LIMIT and not self._stop_triggered(o):
            o.status = Status.PENDING_STOP
            self._stops.append(o)
            return o, trades
        trades += self._execute(o)
        trades += self._process_stops()
        return o, trades

    def limit(self, trader, side, qty, price):
        return self.submit(trader, side, OrderType.LIMIT, qty, price)

    def market(self, trader, side, qty):
        return self.submit(trader, side, OrderType.MARKET, qty)

    def cancel(self, order_id: int) -> bool:
        o = self.orders.get(order_id)
        if o is None or o.status not in (Status.OPEN, Status.PARTIAL, Status.PENDING_STOP):
            return False
        if o.status is Status.PENDING_STOP:
            self._stops = [s for s in self._stops if s.id != order_id]
        o.status = Status.CANCELLED
        self._resting.pop(order_id, None)
        return True

    def cancel_trader(self, trader: str) -> int:
        ids = [o.id for o in list(self._resting.values()) + self._stops if o.trader == trader]
        return sum(self.cancel(i) for i in ids)

    # ------------------------------------------------------------ matching
    def _stop_triggered(self, o: Order) -> bool:
        if self.last_price is None:
            return False
        return self.last_price >= o.stop_price if o.side is Side.BUY else self.last_price <= o.stop_price

    def _process_stops(self) -> list[Trade]:
        out: list[Trade] = []
        progressed = True
        while progressed:
            progressed = False
            for s in list(self._stops):
                if self._stop_triggered(s):
                    self._stops.remove(s)
                    s.status = Status.OPEN
                    out += self._execute(s)
                    progressed = True
        return out

    def _execute(self, o: Order) -> list[Trade]:
        trades: list[Trade] = []
        opp = o.side.opposite
        while o.remaining > EPS:
            maker = self._best(opp)
            if maker is None:
                break
            if o.type is not OrderType.MARKET:
                crosses = o.price >= maker.price if o.side is Side.BUY else o.price <= maker.price
                if not crosses:
                    break
            if maker.trader == o.trader:  # self-trade prevention: cancel resting order
                maker.status = Status.CANCELLED
                self._resting.pop(maker.id, None)
                continue
            q = min(o.remaining, maker.remaining)
            notional = q * maker.price
            t = Trade(next(self._tid), maker.price, q, o.side, maker.id, o.id,
                      maker.trader, o.trader, notional * self.maker_fee, notional * self.taker_fee,
                      next(self._seq))
            maker.filled += q
            o.filled += q
            maker.status = Status.FILLED if maker.remaining <= EPS else Status.PARTIAL
            if maker.status is Status.FILLED:
                self._resting.pop(maker.id, None)
            self.last_price = maker.price
            trades.append(t)
            self.trades.append(t)
        if o.remaining <= EPS:
            o.status = Status.FILLED
        elif o.type is OrderType.MARKET:
            o.status = Status.CANCELLED  # unfilled remainder of a market order is dropped
        else:
            o.status = Status.PARTIAL if o.filled > 0 else Status.OPEN
            self._rest(o)
        return trades
