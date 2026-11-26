# Architecture

```
 traders ──► API / dashboard ──► HybridExchange (router) ──┬──► OrderBook (CLOB, off-chain matching)
                │                                           └──► ConstantProductPool (AMM)
                ▼
        P2P gossip network  ── signed orders, dedupe, rate limits ──► deterministic ordering (ts, hash)
                │
                ▼
        Settlement.sol (EIP-712 signed orders, atomic transfers, fees, pause) ◄── OrderBook.sol / TokenRegistry.sol
```

## Design decisions
- **Hybrid model**: matching off-chain for speed/cost, settlement on-chain for custody and trustlessness (dYdX-v3 style).
- **Matching**: per-price FIFO queues + sorted price arrays (binary-search insert, O(1) best price). Trades execute at the resting (maker) price.
- **Self-trade prevention**: cancel-resting.
- **Routing**: greedy by *effective* marginal price (book price ± taker fee vs. pool price ÷ (1−fee)); the pool is filled in closed form up to the next book level, so a split is optimal for constant-product pools.
- **Price discovery**: composite = Σ(venue price × liquidity within ±0.5%) / Σ liquidity. Simulation reports RMSE vs the hidden fundamental per venue.
- **Impermanent loss**: formula (fee-free) and measured LP value vs HODL (includes fees) are tracked separately.
- **P2P**: Ed25519-signed orders, hash dedupe, per-trader sliding-window limits, fanout gossip with simulated latency. Production would use libp2p gossipsub.

## Known limitations
- Simulation parameters are illustrative, not calibrated to real market data.
- Floating-point numbers in the JS engine; production would use integer/BigInt amounts.
- Single constant-product pool (no concentrated liquidity); no oracle-based stops; MEV commit-reveal is not implemented (EIP-712 orders + batch settlement are the extension points).
- Contracts uncompiled and unaudited; API keeps state in memory only (no PostgreSQL/Redis persistence).
- Rate limiter and auth are minimal (single shared key).
