"""Agent-based simulation of a hybrid CLOB + AMM venue.

Agents
  * Market makers  - re-quote a ladder around the fundamental each step; the
                     half-spread widens with realised volatility.
  * Noise traders  - random market orders (routed via the hybrid router or
                     straight to the book) and occasional passive limit orders.
  * Arbitrageur    - aligns the AMM pool price with the order-book touch.
  * LP             - owns the pool; value is tracked vs HODL for IL analysis.

Everything is seeded, so runs are reproducible.

CONFIDENTIAL - Property of Zetheta Algorithms Private Limited.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

from .amm import ConstantProductPool, impermanent_loss
from .orderbook import OrderBook, OrderType, Side
from .price_discovery import arbitrage_pool_vs_book
from .router import HybridRouter


@dataclass
class SimConfig:
    steps: int = 1000
    seed: int = 7
    start_price: float = 2000.0
    step_vol: float = 0.0015          # per-step log-return sigma of the fundamental
    pool_base: float = 500.0          # 500 ETH + 1,000,000 USDC at the start price
    pool_fee: float = 0.003
    maker_fee_bps: float = 0.0
    taker_fee_bps: float = 10.0
    mm_levels: int = 8
    mm_size: float = 3.0
    mm_tick_bps: float = 1.5          # spacing between ladder levels
    mm_min_half_spread_bps: float = 4.0
    mm_vol_mult: float = 1.0          # half-spread = max(min, mult * ewma_vol)
    noise_rate: float = 3.0           # expected market orders per step
    noise_size_median: float = 1.0
    noise_limit_prob: float = 0.8     # passive limit orders per step (Bernoulli rate)
    use_router: bool = True           # noise market orders use the hybrid router
    shock_step: int | None = 600      # one-off fundamental jump to illustrate IL
    shock_pct: float = 0.15
    snapshot_steps: tuple[int, ...] = ()


@dataclass
class SimResult:
    config: SimConfig
    rows: dict[str, list[float]] = field(default_factory=dict)
    depth_snapshots: dict[int, dict] = field(default_factory=dict)
    router: HybridRouter | None = None
    book: OrderBook | None = None
    pool: ConstantProductPool | None = None
    lp_initial: dict = field(default_factory=dict)
    routed: dict = field(default_factory=lambda: {"book": 0.0, "amm": 0.0, "improvement_bps": []})

    def arr(self, key: str) -> np.ndarray:
        return np.asarray(self.rows[key], dtype=float)

    def to_csv(self, path: str) -> None:
        keys = list(self.rows)
        with open(path, "w") as f:
            f.write(",".join(keys) + "\n")
            for i in range(len(self.rows[keys[0]])):
                f.write(",".join(f"{self.rows[k][i]:.8g}" for k in keys) + "\n")


def _snapshot(book: OrderBook, pool: ConstantProductPool, depth: int = 25) -> dict:
    return {"bids": book.levels(Side.BUY, depth), "asks": book.levels(Side.SELL, depth),
            "pool_base": pool.base, "pool_quote": pool.quote, "pool_fee": pool.fee}


def run_simulation(cfg: SimConfig | None = None) -> SimResult:
    cfg = cfg or SimConfig()
    rng = np.random.default_rng(cfg.seed)
    book = OrderBook(cfg.maker_fee_bps, cfg.taker_fee_bps)
    pool = ConstantProductPool(cfg.pool_base, cfg.pool_base * cfg.start_price, cfg.pool_fee)
    router = HybridRouter(book, pool)
    res = SimResult(cfg, {k: [] for k in (
        "step", "fundamental", "best_bid", "best_ask", "mid", "spread_bps", "pool_price", "ewma_vol_bps",
        "buy_vol", "sell_vol", "net_flow", "n_trades", "bid_depth_1pct", "ask_depth_1pct",
        "pool_depth_1pct", "lp_value", "hodl_value", "il_theory", "lp_vs_hodl", "fees_quote_equiv",
        "arb_profit")})
    lp_base0, lp_quote0 = pool.base, pool.quote
    res.lp_initial = {"base": lp_base0, "quote": lp_quote0, "price": pool.price}

    fundamental = cfg.start_price
    ewma_var = (cfg.step_vol) ** 2
    arb_total = 0.0
    last_mm_ids: list[int] = []

    for t in range(cfg.steps):
        # 1. fundamental moves (GBM + optional jump)
        ret = rng.normal(-0.5 * cfg.step_vol ** 2, cfg.step_vol)
        if cfg.shock_step is not None and t == cfg.shock_step:
            ret += math.log(1 + cfg.shock_pct)
        fundamental *= math.exp(ret)
        ewma_var = 0.94 * ewma_var + 0.06 * ret ** 2
        vol_bps = math.sqrt(ewma_var) * 1e4

        # 2. market makers re-quote a ladder; spread widens with volatility
        for oid in last_mm_ids:
            book.cancel(oid)
        last_mm_ids = []
        half = max(cfg.mm_min_half_spread_bps, cfg.mm_vol_mult * vol_bps) / 1e4
        for lvl in range(cfg.mm_levels):
            off = half + lvl * cfg.mm_tick_bps / 1e4
            size = cfg.mm_size * rng.uniform(0.6, 1.4)
            for side, sign in ((Side.BUY, -1), (Side.SELL, 1)):
                price = round(fundamental * (1 + sign * off), 2)
                o, _ = book.limit(f"mm{lvl % 3}", side, size, price)
                last_mm_ids.append(o.id)

        # 3. noise flow
        buy_vol = sell_vol = 0.0
        n_trades = 0
        n_orders = rng.poisson(cfg.noise_rate)
        drift_bias = 0.5 + 0.5 * np.tanh((fundamental / max(pool.price, 1e-9) - 1) * 50)  # mild momentum
        for _ in range(n_orders):
            side = Side.BUY if rng.random() < drift_bias else Side.SELL
            qty = float(rng.lognormal(math.log(cfg.noise_size_median), 0.8))
            if cfg.use_router:
                ex = router.execute(f"noise{rng.integers(1000)}", side, qty)
                for leg in ex.legs:
                    n_trades += 1
                    if side is Side.BUY:
                        buy_vol += leg.qty
                    else:
                        sell_vol += leg.qty
                    res.routed[leg.venue] += leg.qty
                bo = router.book_only(side, qty)
                if bo.qty >= qty - 1e-9 and ex.qty > 0:
                    sign = -1 if side is Side.BUY else 1
                    res.routed["improvement_bps"].append(sign * (ex.avg_price - bo.avg_price) / bo.avg_price * 1e4)
            else:
                _, trades = book.market(f"noise{rng.integers(1000)}", side, qty)
                for tr in trades:
                    n_trades += 1
                    if side is Side.BUY:
                        buy_vol += tr.qty
                    else:
                        sell_vol += tr.qty
        if rng.random() < cfg.noise_limit_prob and book.mid():
            side = Side.BUY if rng.random() < 0.5 else Side.SELL
            ref = book.mid()
            px = round(ref * (1 + (-1 if side is Side.BUY else 1) * rng.uniform(-0.0002, 0.0012)), 2)
            _, trades = book.limit(f"retail{rng.integers(1000)}", side, float(rng.lognormal(0, 0.6)), px)
            for tr in trades:
                n_trades += 1
                if tr.taker_side is Side.BUY:
                    buy_vol += tr.qty
                else:
                    sell_vol += tr.qty

        # 4. arbitrageur aligns pool and book
        arb = arbitrage_pool_vs_book(book, pool)
        arb_total += arb.profit_quote

        # 5. record
        mid = book.mid() or float("nan")
        bb, ba = book.best_bid(), book.best_ask()
        band = fundamental * 0.01
        bid_d = sum(q for p, q in book.levels(Side.BUY) if p >= fundamental - band)
        ask_d = sum(q for p, q in book.levels(Side.SELL) if p <= fundamental + band)
        # base purchasable from the pool before price moves +1% (fee-less approximation)
        pool_d = pool.base - math.sqrt(pool.k / (pool.price * 1.01))
        lp_val = pool.position_value("genesis", fundamental)
        hodl = lp_base0 * fundamental + lp_quote0
        fees_eq = pool.fees_quote + pool.fees_base * fundamental
        row = dict(step=t, fundamental=fundamental, best_bid=bb or float("nan"), best_ask=ba or float("nan"),
                   mid=mid, spread_bps=book.spread_bps() or float("nan"), pool_price=pool.price,
                   ewma_vol_bps=vol_bps, buy_vol=buy_vol, sell_vol=sell_vol, net_flow=buy_vol - sell_vol,
                   n_trades=n_trades, bid_depth_1pct=bid_d, ask_depth_1pct=ask_d, pool_depth_1pct=pool_d,
                   lp_value=lp_val, hodl_value=hodl, il_theory=impermanent_loss(fundamental / res.lp_initial["price"]),
                   lp_vs_hodl=lp_val / hodl - 1, fees_quote_equiv=fees_eq, arb_profit=arb_total)
        for k, v in row.items():
            res.rows[k].append(v)
        if t in cfg.snapshot_steps:
            res.depth_snapshots[t] = _snapshot(book, pool)

    res.depth_snapshots[cfg.steps - 1] = _snapshot(book, pool)
    res.router, res.book, res.pool = router, book, pool
    return res


def summarize(res: SimResult) -> dict:
    spread = res.arr("spread_bps")
    gap = np.abs(res.arr("pool_price") / res.arr("fundamental") - 1) * 1e4
    book_gap = np.abs(res.arr("mid") / res.arr("fundamental") - 1) * 1e4
    imp = res.routed["improvement_bps"]
    pool = res.pool
    return {
        "steps": res.config.steps,
        "trades": len(res.book.trades),
        "mean_spread_bps": float(np.nanmean(spread)),
        "p95_spread_bps": float(np.nanpercentile(spread, 95)),
        "mean_book_mid_error_bps": float(np.nanmean(book_gap)),
        "mean_pool_price_error_bps": float(np.nanmean(gap)),
        "final_fundamental": float(res.arr("fundamental")[-1]),
        "final_pool_price": float(pool.price),
        "volume_routed_book": res.routed["book"],
        "volume_routed_amm": res.routed["amm"],
        "mean_router_improvement_bps_vs_book_only": float(np.mean(imp)) if imp else 0.0,
        "lp_vs_hodl_final_pct": float(res.arr("lp_vs_hodl")[-1] * 100),
        "il_theory_final_pct": float(res.arr("il_theory")[-1] * 100),
        "fees_earned_quote_equiv": float(res.arr("fees_quote_equiv")[-1]),
        "arbitrageur_profit_quote": float(res.arr("arb_profit")[-1]),
    }
