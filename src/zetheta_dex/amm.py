"""Constant-product AMM (x*y=k) liquidity pool and impermanent-loss maths.

Price is quote-per-base. Swap fees are charged on the input token and stay in
the reserves (Uniswap-v2 style), so they accrue to LPs and k grows over time.

CONFIDENTIAL - Property of Zetheta Algorithms Private Limited.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field


def impermanent_loss(price_ratio: float) -> float:
    """IL of a 50/50 constant-product position vs HODL, ignoring fees.

    price_ratio = P_now / P_entry. Returns a value <= 0 (e.g. r=2 -> -5.72%).
    """
    if price_ratio <= 0:
        raise ValueError("price_ratio must be positive")
    return 2 * math.sqrt(price_ratio) / (1 + price_ratio) - 1


def il_breakeven_fee_income(price_ratio: float) -> float:
    """Fee income (as fraction of HODL value) needed to offset IL at this ratio."""
    return -impermanent_loss(price_ratio)


@dataclass
class ConstantProductPool:
    base: float
    quote: float
    fee: float = 0.003
    total_shares: float = 0.0
    shares: dict[str, float] = field(default_factory=dict)
    fees_base: float = 0.0   # cumulative fees collected, denominated in base
    fees_quote: float = 0.0  # cumulative fees collected, denominated in quote
    volume_quote: float = 0.0

    def __post_init__(self):
        if self.base <= 0 or self.quote <= 0:
            raise ValueError("reserves must be positive")
        if not 0 <= self.fee < 1:
            raise ValueError("fee must be in [0, 1)")
        if self.total_shares == 0:
            self.total_shares = math.sqrt(self.base * self.quote)
            self.shares = {"genesis": self.total_shares}

    # ------------------------------------------------------------ views
    @property
    def k(self) -> float:
        return self.base * self.quote

    @property
    def price(self) -> float:
        """Spot price (quote per base)."""
        return self.quote / self.base

    def marginal_buy_price(self) -> float:
        """Price per base for an infinitesimal buy, fee included."""
        return self.price / (1 - self.fee)

    def marginal_sell_price(self) -> float:
        """Price per base received for an infinitesimal sell, fee included."""
        return self.price * (1 - self.fee)

    def copy(self) -> "ConstantProductPool":
        return ConstantProductPool(self.base, self.quote, self.fee, self.total_shares,
                                   dict(self.shares), self.fees_base, self.fees_quote, self.volume_quote)

    # ------------------------------------------------------------ quoting
    def quote_in_for_base_out(self, base_out: float) -> float:
        """Quote that must be paid to receive `base_out` base (fee included)."""
        if not 0 <= base_out < self.base:
            raise ValueError("base_out exceeds reserves")
        return self.quote * base_out / ((self.base - base_out) * (1 - self.fee))

    def quote_out_for_base_in(self, base_in: float) -> float:
        a = base_in * (1 - self.fee)
        return self.quote * a / (self.base + a)

    # ------------------------------------------------------------ swaps
    def buy_base(self, base_out: float) -> float:
        """Buy `base_out` base paying quote. Returns quote paid."""
        q_in = self.quote_in_for_base_out(base_out)
        self.fees_quote += q_in * self.fee
        self.quote += q_in
        self.base -= base_out
        self.volume_quote += q_in
        return q_in

    def sell_base(self, base_in: float) -> float:
        """Sell `base_in` base receiving quote. Returns quote received."""
        q_out = self.quote_out_for_base_in(base_in)
        self.fees_base += base_in * self.fee
        self.base += base_in
        self.quote -= q_out
        self.volume_quote += q_out
        return q_out

    def buy_base_to_marginal_price(self, target: float, cap: float) -> float:
        """Largest base amount (<= cap) buyable while marginal buy price stays <= target."""
        if self.marginal_buy_price() >= target:
            return 0.0
        cap = min(cap, self.base * (1 - 1e-9))
        probe = self.copy()
        probe.buy_base(cap)
        if probe.marginal_buy_price() <= target:
            return cap
        lo, hi = 0.0, cap
        for _ in range(80):
            mid = (lo + hi) / 2
            p = self.copy()
            p.buy_base(mid)
            if p.marginal_buy_price() <= target:
                lo = mid
            else:
                hi = mid
        return lo

    def sell_base_to_marginal_price(self, target: float, cap: float) -> float:
        """Largest base amount (<= cap) sellable while marginal sell price stays >= target."""
        if self.marginal_sell_price() <= target:
            return 0.0
        probe = self.copy()
        probe.sell_base(cap)
        if probe.marginal_sell_price() >= target:
            return cap
        lo, hi = 0.0, cap
        for _ in range(80):
            mid = (lo + hi) / 2
            p = self.copy()
            p.sell_base(mid)
            if p.marginal_sell_price() >= target:
                lo = mid
            else:
                hi = mid
        return lo

    # ------------------------------------------------------------ liquidity
    def add_liquidity(self, provider: str, base: float, quote: float) -> tuple[float, float, float]:
        """Deposit at the pool ratio (excess of either token is not taken).

        Returns (base_used, quote_used, shares_minted).
        """
        if base <= 0 or quote <= 0:
            raise ValueError("amounts must be positive")
        frac = min(base / self.base, quote / self.quote)
        b_used, q_used = frac * self.base, frac * self.quote
        minted = frac * self.total_shares
        self.base += b_used
        self.quote += q_used
        self.total_shares += minted
        self.shares[provider] = self.shares.get(provider, 0.0) + minted
        return b_used, q_used, minted

    def remove_liquidity(self, provider: str, shares: float) -> tuple[float, float]:
        if shares <= 0 or shares > self.shares.get(provider, 0.0) + 1e-12:
            raise ValueError("insufficient shares")
        frac = shares / self.total_shares
        b, q = frac * self.base, frac * self.quote
        self.base -= b
        self.quote -= q
        self.total_shares -= shares
        self.shares[provider] -= shares
        return b, q

    def position_value(self, provider: str, external_price: float) -> float:
        """Mark-to-market value (in quote) of a provider's share of reserves."""
        frac = self.shares.get(provider, 0.0) / self.total_shares
        return frac * (self.base * external_price + self.quote)
