# ZeTheta DEX Order Book + AMM Lab

**CONFIDENTIAL - Property of Zetheta Algorithms Private Limited**
This repository contains proprietary code and trade secrets.
Unauthorized access, use, or distribution is strictly prohibited.

Educational prototype: simulation / testnet only, no real money, no financial advice, no KYC/AML.

## What is in here

| Objective | Where |
|---|---|
| Limit order book (price-time priority, limit / market / stop-limit, partial fills, self-trade prevention, maker-taker fees) | `src/orderbook.js` |
| Liquidity pool mechanics (x·y=k, LP shares, fees, add/remove liquidity, price impact) | `src/amm.js` |
| AMM + order book integration (smart order routing across both venues) | `src/router.js` |
| Price discovery (depth-weighted composite of CLOB mid and AMM spot, microprice, tracking-error metrics) | `src/router.js`, `src/sim.js` |
| Market simulation (market makers, retail/informed flow, arbitrageurs, LP) | `src/sim.js` |
| Visualisation: order flow, spread dynamics, depth, impermanent loss | `dist/dashboard.html` (built from `web/`) |
| P2P order propagation (gossip, signatures, dedupe, rate limiting) | `src/p2p.js` |
| REST + SSE API with API-key auth and rate limiting | `src/server.js` |
| On-chain settlement (EIP-712 signed orders), AMM pool, token registry | `contracts/` |

## Quick start (Node >= 20, no dependencies)

```bash
npm test                    # 40 tests
npm run simulate            # prints summary, writes output/simulation.json
npm run build:dashboard     # builds dist/dashboard.html - open it in a browser
npm run gossip              # P2P propagation demo
DEX_API_KEY=secret npm run api   # REST API on 127.0.0.1:3000
```

### API (header `x-api-key` required except `/health`)
`GET /orderbook /trades /orders?trader= /amm /amm/il?priceRatio= /quote?side=&qty= /stream (SSE)`
`POST /orders /market /swap /liquidity/add /liquidity/remove` · `DELETE /orders/:id`

### Smart contracts
```bash
cd contracts && npm install && npx hardhat test
```
The contracts have **not** been compiled or run yet (written without network access). Run the Hardhat tests and an independent security review before any deployment, and deploy to a testnet only.

## Key formulas
- AMM price = y/x; output = y·Δx(1−fee) / (x + Δx(1−fee)).
- Impermanent loss for price ratio r = P/P₀: `IL = 2√r/(1+r) − 1` (r=2 → −5.72%, r=4 → −20%).
- Spread (bps) = (ask − bid) / mid × 10⁴.

See `docs/ARCHITECTURE.md` for design decisions and limitations.
