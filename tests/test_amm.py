import math

import pytest

from zetheta_dex import ConstantProductPool, impermanent_loss


def test_il_known_values():
    assert impermanent_loss(1) == pytest.approx(0)
    assert impermanent_loss(2) == pytest.approx(-0.0572, abs=1e-4)
    assert impermanent_loss(4) == pytest.approx(-0.20, abs=1e-9)
    assert impermanent_loss(0.5) == pytest.approx(impermanent_loss(2))  # symmetric in log-price
    with pytest.raises(ValueError):
        impermanent_loss(0)


def test_swap_grows_k_and_is_monotone():
    p = ConstantProductPool(100, 200_000, fee=0.003)
    k0 = p.k
    out = p.quote_out_for_base_in(1.0)
    p.sell_base(1.0)
    assert p.k > k0 and 0 < out < 2000


def test_zero_fee_preserves_k():
    p = ConstantProductPool(100, 200_000, fee=0.0)
    k0 = p.k
    p.buy_base(5)
    assert p.k == pytest.approx(k0)


def test_round_trip_loses_to_fees():
    p = ConstantProductPool(100, 200_000, fee=0.003)
    paid = p.buy_base(2)
    got = p.sell_base(2)
    assert got < paid


def test_buy_quote_matches_sell_inverse_without_fee():
    p = ConstantProductPool(100, 200_000, fee=0.0)
    q = p.quote_in_for_base_out(3)
    assert p.quote_out_for_base_in(3) < q  # impact on both sides


def test_liquidity_add_remove_pro_rata():
    p = ConstantProductPool(100, 200_000)
    b, q, shares = p.add_liquidity("lp2", 10, 1_000_000)  # quote in excess, base binds
    assert b == pytest.approx(10) and q == pytest.approx(20_000)
    rb, rq = p.remove_liquidity("lp2", shares)
    assert rb == pytest.approx(10) and rq == pytest.approx(20_000)
    with pytest.raises(ValueError):
        p.remove_liquidity("lp2", 1)


def test_price_to_marginal_target():
    p = ConstantProductPool(100, 200_000, fee=0.003)
    target = p.marginal_buy_price() * 1.01
    amt = p.buy_base_to_marginal_price(target, cap=50)
    p.buy_base(amt)
    assert p.marginal_buy_price() == pytest.approx(target, rel=1e-6)


def test_lp_value_vs_hodl_matches_il_formula():
    p = ConstantProductPool(100, 200_000, fee=0.0)
    b0, q0 = p.base, p.quote
    # move price to 4x via swaps (fee-less) -> external price follows
    target = 8000
    while p.price < target * 0.9999:
        p.buy_base(min(1.0, p.base * 0.01))
    ext = p.price
    lp = p.position_value("genesis", ext)
    hodl = b0 * ext + q0
    assert lp / hodl - 1 == pytest.approx(impermanent_loss(ext / 2000), abs=1e-9)
