"""CLI: python -m zetheta_dex.run --steps 1000 --seed 7 --out outputs"""
from __future__ import annotations

import argparse
import json
import os

from .simulation import SimConfig, run_simulation, summarize
from .visualization import build_dashboard


def main() -> None:
    ap = argparse.ArgumentParser(description="Run the hybrid order book + AMM simulation")
    ap.add_argument("--steps", type=int, default=1000)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--out", default="outputs")
    ap.add_argument("--no-router", action="store_true", help="send noise flow to the book only")
    ap.add_argument("--no-shock", action="store_true")
    a = ap.parse_args()
    cfg = SimConfig(steps=a.steps, seed=a.seed, use_router=not a.no_router,
                    shock_step=None if a.no_shock else min(600, a.steps * 3 // 5))
    res = run_simulation(cfg)
    os.makedirs(a.out, exist_ok=True)
    res.to_csv(os.path.join(a.out, "timeseries.csv"))
    with open(os.path.join(a.out, "summary.json"), "w") as f:
        json.dump(summarize(res), f, indent=2)
    build_dashboard(res, a.out)
    print(json.dumps(summarize(res), indent=2))
    print(f"\nWrote charts, timeseries.csv, summary.json and dashboard.html to {a.out}/")


if __name__ == "__main__":
    main()
