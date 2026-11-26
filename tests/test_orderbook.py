import pytest

from zetheta_dex import OrderBook, OrderType, Side, Status


def test_price_priority_then_time_priority():
    b = OrderBook(0, 0)
    o1, _ = b.limit("a", Side.SELL, 1, 101)
    o2, _ = b.limit("b", Side.SELL, 1, 100)
    o3, _ = b.limit("c", Side.SELL, 1, 100)
    _, trades = b.market("t", Side.BUY, 2)
    assert [t.maker_order for t in trades] == [o2.id, o3.id]  # best price, then earliest
    assert o1.status is Status.OPEN


def test_partial_fill_and_resting_remainder():
    b = OrderBook(0, 0)
    b.limit("m", Side.SELL, 3, 100)
    o, trades = b.limit("t", Side.BUY, 5, 100)
    assert sum(t.qty for t in trades) == 3
    assert o.status is Status.PARTIAL and o.remaining == 2
    assert b.best_bid() == 100 and b.best_ask() is None


def test_trade_executes_at_maker_price():
    b = OrderBook(0, 0)
    b.limit("m", Side.SELL, 1, 100)
    _, trades = b.limit("t", Side.BUY, 1, 105)
    assert trades[0].price == 100


def test_market_order_sweeps_levels_and_drops_remainder():
    b = OrderBook(0, 0)
    b.limit("m", Side.SELL, 1, 100)
    b.limit("m", Side.SELL, 1, 101)
    o, trades = b.market("t", Side.BUY, 5)
    assert [t.price for t in trades] == [100, 101]
    assert o.status is Status.CANCELLED and o.filled == 2
    assert b.best_ask() is None


def test_self_trade_prevention_cancels_resting():
    b = OrderBook(0, 0)
    mine, _ = b.limit("x", Side.SELL, 1, 100)
    other, _ = b.limit("y", Side.SELL, 1, 101)
    _, trades = b.market("x", Side.BUY, 1)
    assert mine.status is Status.CANCELLED
    assert trades[0].maker_trader == "y"


def test_cancel_and_cancel_trader():
    b = OrderBook()
    o, _ = b.limit("a", Side.BUY, 1, 99)
    assert b.cancel(o.id) and not b.cancel(o.id)
    assert b.best_bid() is None
    b.limit("a", Side.BUY, 1, 98); b.limit("a", Side.SELL, 1, 102)
    assert b.cancel_trader("a") == 2 and b.mid() is None


def test_invalid_orders_rejected():
    b = OrderBook()
    assert b.limit("a", Side.BUY, 0, 100)[0].status is Status.REJECTED
    assert b.limit("a", Side.BUY, 1, -5)[0].status is Status.REJECTED


def test_fees_in_quote():
    b = OrderBook(maker_fee_bps=5, taker_fee_bps=10)
    b.limit("m", Side.SELL, 2, 100)
    _, trades = b.market("t", Side.BUY, 2)
    assert trades[0].maker_fee == pytest.approx(0.1) and trades[0].taker_fee == pytest.approx(0.2)


def test_stop_limit_triggers_on_last_price():
    b = OrderBook(0, 0)
    b.limit("m", Side.BUY, 5, 95)
    b.limit("m", Side.SELL, 1, 100)
    b.market("t", Side.BUY, 1)  # last price 100
    stop, _ = b.submit("s", Side.SELL, OrderType.STOP_LIMIT, 2, price=94, stop_price=96)
    assert stop.status is Status.PENDING_STOP
    b.limit("m2", Side.SELL, 1, 96)
    b.limit("m3", Side.BUY, 1, 96)  # trade at 96 -> stop triggers and hits the 95 bid
    assert stop.status in (Status.OPEN, Status.PARTIAL, Status.FILLED) and stop.filled > 0


def test_spread_mid_microprice_and_levels():
    b = OrderBook()
    b.limit("m", Side.BUY, 1, 99); b.limit("m", Side.BUY, 2, 99); b.limit("m", Side.SELL, 4, 101)
    assert b.spread() == 2 and b.mid() == 100
    assert b.levels(Side.BUY) == [(99, 3)]
    assert 99 < b.microprice() < 101
