# Python simulation toolkit (companion to the JavaScript implementation in README.md)

> **CONFIDENTIAL - Property of Zetheta Algorithms Private Limited**
> This repository contains proprietary code and trade secrets.
> Unauthorized access, use, or distribution is strictly prohibited.

Decentralized exchange **order book + AMM simulation**: limit order book (CLOB) with price-time priority,
constant-product liquidity pool, hybrid order router, price-discovery algorithms, and visualizations of order flow,
spread dynamics and impermanent loss.

*Educational prototype. Simulation only - no real-money trading, no financial advice, no KYC/AML.*

## What is implemented

| Objective (from project brief) | Where |
|---|---|
| Limit order book, price-time priority, limit / market / stop-limit, partial fills, self-trade prevention, maker/taker fees | `src/zetheta_dex/orderbook.py` |
| Liquidity pool mechanics (x*y=k, fees accrue to LPs, add/remove liquidity, LP shares) | `src/zetheta_dex/amm.py` |
| AMM integration: hybrid router splitting orders between book and pool at best marginal price | `src/zetheta_dex/router.py` |
| Price discovery: batch-auction clearing price, VWAP, microprice, pool-vs-book arbitrage | `src/zetheta_dex/price_discovery.py`, `orderbook.py` |
| Impermanent-loss calculations (closed form + simulated LP vs HODL with fee income) | `src/zetheta_dex/amm.py`, `simulation.py` |
| Agent-based simulation (market makers w/ volatility-driven spreads, noise flow, arbitrageur, LP) | `src/zetheta_dex/simulation.py` |
| Visualizations: depth chart, spread dynamics, order flow, price discovery, IL, routing cost | `src/zetheta_dex/visualization.py` -> `outputs/` |

## Quick start

```bash
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python -m pytest -q                                    # 73 tests
PYTHONPATH=src python -m zetheta_dex.run --steps 1000 --seed 7 --out outputs
# open outputs/dashboard.html
```

Options: `--no-router` (noise flow hits the book only), `--no-shock` (no price jump), `--steps N`, `--seed N`.
Outputs: PNG charts, `dashboard.html`, `timeseries.csv`, `summary.json`.

## Key formulas

* AMM swap (fee `f` on input): `out = R_out * a / (R_in + a)`, `a = in * (1 - f)`; fees stay in reserves so `k` grows.
* Impermanent loss (50/50 pool, no fees): `IL(r) = 2*sqrt(r)/(1 + r) - 1`, `r = P_now / P_entry` (r=2 -> -5.72%, r=4 -> -20%).
* Router: buy from the venue with the lowest all-in marginal price until it meets the other's; the AMM chunk size is
  found by bisection on the pool's marginal price.

## Not in this repo (see `docs/ARCHITECTURE_PYTHON.md`)
Solidity settlement contracts, libp2p network layer, Next.js/wagmi frontend, Kubernetes/Prometheus deployment from
the wider 15-day template. The matching/AMM logic here is the reference model those layers would implement.

## Security notes
No secrets in the repo (`.env` is git-ignored). Repository must stay **PRIVATE**; see `docs/GITHUB_SETUP.md`.
