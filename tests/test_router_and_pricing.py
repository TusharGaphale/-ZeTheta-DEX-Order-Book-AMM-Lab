import random

import pytest

from zetheta_dex import (ConstantProductPool, HybridRouter, OrderBook, Side, arbitrage_pool_vs_book,
                         batch_auction_clearing, vwap)
from zetheta_dex.simulation import SimConfig, run_simulation


def make(seed=0):
    rnd = random.Random(seed)
    book = OrderBook(0, rnd.choice([0, 5, 10]))
    mid = 2000
    for i in range(6):
        book.limit("mm", Side.SELL, rnd.uniform(0.5, 3), mid + 1 + i * rnd.uniform(0.5, 3))
        book.limit("mm", Side.BUY, rnd.uniform(0.5, 3), mid - 1 - i * rnd.uniform(0.5, 3))
    base = rnd.uniform(50, 500)
    pool = ConstantProductPool(base, base * mid * rnd.uniform(0.99, 1.01), rnd.choice([0.001, 0.003, 0.01]))
    return book, pool


@pytest.mark.parametrize("seed", range(25))
@pytest.mark.parametrize("side", [Side.BUY, Side.SELL])
def test_hybrid_never_worse_than_single_venue(seed, side):
    book, pool = make(seed)
    r = HybridRouter(book, pool)
    qty = random.Random(seed).uniform(0.2, 12)
    h = r.plan(side, qty)
    assert h.qty == pytest.approx(qty, rel=1e-6)
    for alt in (r.book_only(side, qty), r.amm_only(side, qty)):
        if alt.qty >= qty - 1e-9:
            if side is Side.BUY:
                assert h.avg_price <= alt.avg_price * (1 + 1e-6)
            else:
                assert h.avg_price >= alt.avg_price * (1 - 1e-6)


def test_execute_matches_plan_and_updates_state():
    book, pool = make(3)
    r = HybridRouter(book, pool)
    plan = r.plan(Side.BUY, 8)
    base0 = pool.base
    ex = r.execute("t", Side.BUY, 8)
    assert ex.qty == pytest.approx(8, rel=1e-6)
    assert ex.avg_price == pytest.approx(plan.avg_price, rel=1e-6)
    assert pool.base == pytest.approx(base0 - plan.venue_qty("amm"), rel=1e-9)


def test_arbitrage_aligns_pool_with_book():
    book = OrderBook(0, 0)
    book.limit("mm", Side.BUY, 50, 2100); book.limit("mm", Side.SELL, 50, 2102)
    pool = ConstantProductPool(100, 200_000, 0.003)  # pool at 2000, book at ~2100
    res = arbitrage_pool_vs_book(book, pool)
    assert res.profit_quote > 0 and res.steps > 0
    assert pool.marginal_buy_price() >= 2100 * 0.999


def test_batch_auction_max_volume_and_tiebreak():
    p, v = batch_auction_clearing([(10, 5), (9, 5)], [(8, 4), (9, 4)])
    assert (p, v) == (9, 8)
    assert batch_auction_clearing([(5, 1)], [(6, 1)]) == (None, 0.0)


def test_vwap():
    book = OrderBook(0, 0)
    book.limit("m", Side.SELL, 1, 100); book.limit("m", Side.SELL, 3, 102)
    _, trades = book.market("t", Side.BUY, 4)
    assert vwap(trades) == pytest.approx(101.5)


def test_simulation_is_deterministic_and_sane():
    a = run_simulation(SimConfig(steps=150, seed=1, shock_step=80))
    b = run_simulation(SimConfig(steps=150, seed=1, shock_step=80))
    assert a.rows["mid"] == b.rows["mid"] and a.rows["lp_value"] == b.rows["lp_value"]
    import numpy as np
    assert np.nanmean(a.arr("spread_bps")) > 0
    assert abs(a.pool.price / a.arr("fundamental")[-1] - 1) < 0.02  # arbitrage keeps pool close
    assert a.pool.k > a.config.pool_base * a.config.pool_base * a.config.start_price  # fees grew k
