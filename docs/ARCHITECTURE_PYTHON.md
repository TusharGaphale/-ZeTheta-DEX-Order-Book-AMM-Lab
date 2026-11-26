# Architecture (CONFIDENTIAL - Zetheta Algorithms Private Limited)

## Components
```
                +-------------------+
 trader order → |   HybridRouter    | → plan(): greedy best marginal price
                +---------+---------+
                          |
          +---------------+----------------+
          v                                v
   OrderBook (CLOB)                ConstantProductPool (AMM)
   heaps, price-time priority      x*y=k, fee in reserves, LP shares
          ^                                ^
          +---------- arbitrage_pool_vs_book ----------+   (one shared price)
```

## Data flow per simulation step
1. Fundamental price moves (GBM, optional jump).
2. Market makers cancel and re-quote an 8-level ladder; half-spread = max(min, k * EWMA vol).
3. Noise market orders go through the router (or book only); passive limit orders rest.
4. Arbitrageur trades pool vs book level by level until the gap is within fees.
5. Metrics recorded: spread, depths, flows, pool price, LP value vs HODL, fees.

## Design decisions
* **Price-time priority** via heaps keyed `(price, sequence)` with lazy deletion; `_resting` dict keeps depth queries O(live orders).
* **Self-trade prevention:** cancel-resting.
* **Execution price** is always the maker's price. Fees are quote-denominated.
* **Router optimality:** AMM marginal price is monotone in trade size and the book is a step function, so the greedy
  split is optimal; verified by a randomized property test (hybrid never worse than either venue alone).
* **IL accounting:** `lp_vs_hodl` includes fee income; `il_theory` is the fee-free closed form, so the gap is fee income.

## Mapping to the wider brief (not implemented here)
| Brief layer | Reference model here |
|---|---|
| Settlement.sol / OrderBook.sol | `OrderBook.submit`, trade + fee logic in `_execute` |
| TokenRegistry / pair factory | single ETH/USDC pair; pool is parameterised |
| P2P gossip (libp2p) | not implemented; single in-memory book |
| Frontend / WebSocket | charts + `dashboard.html` |
| Monitoring | `summary.json`, `timeseries.csv` |

## Known limitations
Single pair; constant-product only (no concentrated liquidity); no gas model; stop orders trigger on last trade;
simulated agents are simple and not calibrated to real markets.
