"""Matplotlib charts + a self-contained HTML dashboard.

CONFIDENTIAL - Property of Zetheta Algorithms Private Limited.
"""
from __future__ import annotations

import base64
import html
import os

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

from .amm import il_breakeven_fee_income, impermanent_loss  # noqa: E402
from .orderbook import Side  # noqa: E402
from .router import HybridRouter  # noqa: E402
from .simulation import SimResult, summarize  # noqa: E402

BLUE, ORANGE, GREEN, RED, GREY = "#2a6f97", "#e08a1e", "#3a9d5d", "#c8453b", "#8a8f98"
plt.rcParams.update({"figure.dpi": 110, "axes.spines.top": False, "axes.spines.right": False,
                     "axes.grid": True, "grid.alpha": 0.25, "font.size": 9})


def _save(fig, out_dir, name):
    path = os.path.join(out_dir, name)
    fig.tight_layout()
    fig.savefig(path, dpi=140)
    plt.close(fig)
    return path


def plot_depth(res: SimResult, out_dir: str) -> str:
    snap = res.depth_snapshots[max(res.depth_snapshots)]
    fig, ax = plt.subplots(figsize=(8, 4.2))
    for side, color in (("bids", GREEN), ("asks", RED)):
        lv = snap[side]
        if not lv:
            continue
        px = np.array([p for p, _ in lv]); cum = np.cumsum([q for _, q in lv])
        ax.step(px, cum, where="post", color=color, label=f"Order book {side}")
        ax.fill_between(px, cum, step="post", color=color, alpha=0.15)
    # AMM implied depth: base obtainable if price moves to p (fee-less)
    b, q = snap["pool_base"], snap["pool_quote"]
    k, p0 = b * q, q / b
    bids, asks = snap["bids"], snap["asks"]
    lo, hi = bids[-1][0], asks[-1][0]
    xs = np.linspace(lo, hi, 200)
    amm = np.where(xs >= p0, b - np.sqrt(k / np.maximum(xs, 1e-9)), np.sqrt(k / np.maximum(xs, 1e-9)) - b)
    ax.plot(xs, amm, "--", color=BLUE, label="AMM implied depth (x·y=k)")
    ax.axvline(p0, color=BLUE, lw=0.8, ls=":")
    ax.set_xlabel("Price (USDC per ETH)"); ax.set_ylabel("Cumulative size (ETH)")
    ax.set_title("Depth chart: limit order book vs AMM liquidity")
    ax.legend(loc="upper center", ncol=3, frameon=False)
    return _save(fig, out_dir, "depth_chart.png")


def plot_spread(res: SimResult, out_dir: str) -> str:
    t = res.arr("step")
    fig, ax = plt.subplots(figsize=(8, 3.8))
    sp = res.arr("spread_bps")
    ax.plot(t, sp, color=BLUE, lw=0.8, label="Quoted spread (bps)")
    ax.plot(t, np.convolve(np.nan_to_num(sp), np.ones(25) / 25, mode="same"), color=ORANGE, lw=1.6, label="25-step average")
    ax.set_xlabel("Step"); ax.set_ylabel("Spread (bps)")
    ax2 = ax.twinx(); ax2.grid(False)
    ax2.plot(t, res.arr("ewma_vol_bps"), color=GREY, lw=1, alpha=0.8, label="EWMA volatility (bps/step)")
    ax2.set_ylabel("Volatility (bps)")
    if res.config.shock_step is not None:
        ax.axvline(res.config.shock_step, color=RED, ls="--", lw=0.8)
        ax.annotate("price shock", (res.config.shock_step, np.nanmax(sp)), color=RED, fontsize=8, xytext=(4, -10), textcoords="offset points")
    h1, l1 = ax.get_legend_handles_labels(); h2, l2 = ax2.get_legend_handles_labels()
    ax.legend(h1 + h2, l1 + l2, loc="upper left", frameon=False, ncol=3)
    ax.set_title("Spread dynamics: market makers widen quotes as volatility rises")
    return _save(fig, out_dir, "spread_dynamics.png")


def plot_order_flow(res: SimResult, out_dir: str) -> str:
    t = res.arr("step")
    fig, (a, b) = plt.subplots(2, 1, figsize=(8, 5), sharex=True, gridspec_kw={"height_ratios": [1.2, 1]})
    a.bar(t, res.arr("buy_vol"), color=GREEN, width=1.0, label="Buy-initiated volume")
    a.bar(t, -res.arr("sell_vol"), color=RED, width=1.0, label="Sell-initiated volume")
    a.set_ylabel("Taker volume (ETH)"); a.legend(frameon=False, ncol=2, loc="upper left")
    a.set_title("Order flow: taker volume and cumulative imbalance")
    b.plot(t, np.cumsum(res.arr("net_flow")), color=BLUE, lw=1.3, label="Cumulative net flow (buys − sells)")
    b.axhline(0, color=GREY, lw=0.8)
    b.set_xlabel("Step"); b.set_ylabel("ETH"); b.legend(frameon=False, loc="upper left")
    return _save(fig, out_dir, "order_flow.png")


def plot_price_discovery(res: SimResult, out_dir: str) -> str:
    t = res.arr("step")
    fig, (a, b) = plt.subplots(2, 1, figsize=(8, 5), sharex=True, gridspec_kw={"height_ratios": [2, 1]})
    a.plot(t, res.arr("fundamental"), color="black", lw=1.4, label="Fundamental (unobserved)")
    a.plot(t, res.arr("mid"), color=BLUE, lw=0.9, label="Order-book mid")
    a.plot(t, res.arr("pool_price"), color=ORANGE, lw=0.9, label="AMM spot price")
    a.set_ylabel("Price (USDC)"); a.legend(frameon=False, ncol=3, loc="upper left")
    a.set_title("Price discovery across venues")
    b.plot(t, (res.arr("mid") / res.arr("fundamental") - 1) * 1e4, color=BLUE, lw=0.7, label="Book mid error")
    b.plot(t, (res.arr("pool_price") / res.arr("fundamental") - 1) * 1e4, color=ORANGE, lw=0.7, label="AMM error")
    b.axhline(0, color=GREY, lw=0.8); b.set_ylabel("Error vs fundamental (bps)"); b.set_xlabel("Step")
    b.legend(frameon=False, ncol=2, loc="upper left")
    return _save(fig, out_dir, "price_discovery.png")


def plot_impermanent_loss(res: SimResult, out_dir: str) -> str:
    fig, (a, b) = plt.subplots(1, 2, figsize=(10, 4))
    r = np.linspace(0.1, 6, 400)
    a.plot(r, [impermanent_loss(x) * 100 for x in r], color=RED, lw=1.8)
    for x in (0.5, 1.25, 2, 4):
        a.plot([x], [impermanent_loss(x) * 100], "o", color=RED, ms=4)
        a.annotate(f"{impermanent_loss(x) * 100:.1f}%", (x, impermanent_loss(x) * 100), xytext=(4, -10), textcoords="offset points", fontsize=8)
    a.axhline(0, color=GREY, lw=0.8)
    ratio = res.arr("fundamental") / res.lp_initial["price"]
    a.plot(ratio, res.arr("il_theory") * 100, color=BLUE, lw=3, alpha=0.5, label="Simulated path")
    a.set_xlabel("Price ratio P_now / P_entry"); a.set_ylabel("Impermanent loss (%)")
    a.set_title("IL curve (no fees)"); a.legend(frameon=False, loc="lower right")
    t = res.arr("step")
    b.plot(t, res.arr("il_theory") * 100, color=RED, lw=1.2, label="IL (theory, no fees)")
    b.plot(t, res.arr("lp_vs_hodl") * 100, color=GREEN, lw=1.4, label="Actual LP vs HODL (with fees)")
    fee_pct = (res.arr("lp_vs_hodl") - res.arr("il_theory")) * 100
    b.fill_between(t, res.arr("il_theory") * 100, res.arr("lp_vs_hodl") * 100, color=GREEN, alpha=0.15, label="Fee income")
    b.axhline(0, color=GREY, lw=0.8)
    b.set_xlabel("Step"); b.set_ylabel("% of HODL value"); b.set_title("LP performance vs holding")
    b.legend(frameon=False, loc="lower left")
    return _save(fig, out_dir, "impermanent_loss.png")


def plot_routing(res: SimResult, out_dir: str) -> str:
    router = HybridRouter(res.book, res.pool)
    sizes = np.geomspace(0.5, 60, 14)
    fig, axs = plt.subplots(1, 2, figsize=(10, 4), sharey=False)
    for ax, side in zip(axs, (Side.BUY, Side.SELL)):
        mid = res.book.mid() or res.pool.price
        series = {"Book only": [], "AMM only": [], "Hybrid router": []}
        for q in sizes:
            for name, ex in (("Book only", router.book_only(side, q)), ("AMM only", router.amm_only(side, q)),
                             ("Hybrid router", router.plan(side, q))):
                ok = ex.qty >= q - 1e-9
                series[name].append(abs(ex.avg_price / mid - 1) * 1e4 if ok else np.nan)
        for (name, ys), c in zip(series.items(), (GREY, ORANGE, BLUE)):
            ax.plot(sizes, ys, marker="o", ms=3, color=c, lw=2.2 if name.startswith("Hybrid") else 1.2, label=name)
        ax.set_xscale("log"); ax.set_xlabel("Order size (ETH)"); ax.set_ylabel("All-in cost vs mid (bps)")
        ax.set_title(f"{side.value.capitalize()} execution cost"); ax.legend(frameon=False)
    fig.suptitle("Hybrid routing: order book + AMM beats either venue alone (gaps = size exceeds liquidity)", fontsize=9)
    return _save(fig, out_dir, "routing_comparison.png")


def build_dashboard(res: SimResult, out_dir: str) -> dict[str, str]:
    os.makedirs(out_dir, exist_ok=True)
    charts = {
        "Depth": plot_depth(res, out_dir), "Spread": plot_spread(res, out_dir),
        "Order flow": plot_order_flow(res, out_dir), "Price discovery": plot_price_discovery(res, out_dir),
        "Impermanent loss": plot_impermanent_loss(res, out_dir), "Routing": plot_routing(res, out_dir),
    }
    s = summarize(res)
    rows = "".join(f"<tr><td>{html.escape(k)}</td><td>{v:,.4f}</td></tr>" if isinstance(v, float)
                   else f"<tr><td>{html.escape(k)}</td><td>{v}</td></tr>" for k, v in s.items())
    imgs = ""
    for title, path in charts.items():
        b64 = base64.b64encode(open(path, "rb").read()).decode()
        imgs += f'<section><h2>{html.escape(title)}</h2><img alt="{html.escape(title)}" src="data:image/png;base64,{b64}"></section>'
    page = f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DEX Order Book + AMM Simulation</title>
<style>body{{font:15px/1.5 system-ui,sans-serif;max-width:980px;margin:0 auto;padding:16px;color:#1d2330;background:#fff}}
img{{max-width:100%;height:auto}}table{{border-collapse:collapse}}td{{padding:3px 14px 3px 0;border-bottom:1px solid #e5e7eb}}
.conf{{background:#fff4e0;border:1px solid #e0b46a;padding:8px 12px;border-radius:6px;font-size:13px}}
@media(prefers-color-scheme:dark){{body{{background:#14171c;color:#e6e8ec}}.conf{{background:#2b2417;border-color:#6b5320}}td{{border-color:#2d3340}}}}</style></head>
<body><p class="conf"><b>CONFIDENTIAL</b> - Property of Zetheta Algorithms Private Limited. Educational prototype; testnet/simulation only, no financial advice.</p>
<h1>Decentralized Order Book + AMM Simulation</h1><h2>Summary statistics</h2><table>{rows}</table>{imgs}</body></html>"""
    path = os.path.join(out_dir, "dashboard.html")
    open(path, "w").write(page)
    charts["dashboard"] = path
    return charts
