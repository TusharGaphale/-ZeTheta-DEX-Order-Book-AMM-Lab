// Constant-product AMM (x * y = k) with LP shares, fees and impermanent-loss maths.
// Token "X" is the base asset (e.g. ETH), token "Y" the quote asset (e.g. USDC).
// Price = Y per X. Fees stay in the reserves, so k grows with volume and LPs
// capture them when they withdraw.
import { EPS } from './util.js';

export class AmmError extends Error {}

export class ConstantProductPool {
  constructor({ feeBps = 30 } = {}) {
    this.feeBps = feeBps;
    this.x = 0;
    this.y = 0;
    this.totalShares = 0;
    this.shares = new Map();
    this.feesX = 0; // cumulative fees charged, in X
    this.feesY = 0; // cumulative fees charged, in Y
    this.volumeX = 0;
    this.swapCount = 0;
  }

  get fee() {
    return this.feeBps / 1e4;
  }
  get k() {
    return this.x * this.y;
  }
  get price() {
    return this.y / this.x;
  }
  clone() {
    const c = new ConstantProductPool({ feeBps: this.feeBps });
    Object.assign(c, { x: this.x, y: this.y, totalShares: this.totalShares });
    c.shares = new Map(this.shares);
    return c;
  }

  // ---------- liquidity ----------
  addLiquidity(provider, dx, dy) {
    if (!(dx > 0) || !(dy > 0)) throw new AmmError('amounts must be > 0');
    let usedX = dx;
    let usedY = dy;
    let minted;
    if (this.totalShares === 0) {
      minted = Math.sqrt(dx * dy);
    } else {
      const ratio = Math.min(dx / this.x, dy / this.y); // keep the pool ratio
      usedX = ratio * this.x;
      usedY = ratio * this.y;
      minted = ratio * this.totalShares;
    }
    this.x += usedX;
    this.y += usedY;
    this.totalShares += minted;
    this.shares.set(provider, (this.shares.get(provider) || 0) + minted);
    return { usedX, usedY, shares: minted };
  }

  removeLiquidity(provider, shares) {
    const held = this.shares.get(provider) || 0;
    if (!(shares > 0) || shares > held + EPS) throw new AmmError('insufficient shares');
    const frac = shares / this.totalShares;
    const outX = this.x * frac;
    const outY = this.y * frac;
    this.x -= outX;
    this.y -= outY;
    this.totalShares -= shares;
    this.shares.set(provider, held - shares);
    return { x: outX, y: outY };
  }

  position(provider) {
    const s = this.shares.get(provider) || 0;
    const frac = this.totalShares ? s / this.totalShares : 0;
    return { shares: s, fraction: frac, x: this.x * frac, y: this.y * frac };
  }

  // ---------- swaps ----------
  getAmountOut(tokenIn, amountIn) {
    const f = 1 - this.fee;
    const eff = amountIn * f;
    if (tokenIn === 'X') return (this.y * eff) / (this.x + eff);
    if (tokenIn === 'Y') return (this.x * eff) / (this.y + eff);
    throw new AmmError('tokenIn must be X or Y');
  }

  getAmountIn(tokenOut, amountOut) {
    const f = 1 - this.fee;
    if (tokenOut === 'X') {
      if (amountOut >= this.x) throw new AmmError('insufficient liquidity');
      return (this.y * amountOut) / (this.x - amountOut) / f;
    }
    if (tokenOut === 'Y') {
      if (amountOut >= this.y) throw new AmmError('insufficient liquidity');
      return (this.x * amountOut) / (this.y - amountOut) / f;
    }
    throw new AmmError('tokenOut must be X or Y');
  }

  _apply(tokenIn, amountIn, amountOut) {
    const spotBefore = this.price;
    const fee = amountIn * this.fee;
    if (tokenIn === 'X') {
      this.x += amountIn;
      this.y -= amountOut;
      this.feesX += fee;
      this.volumeX += amountIn;
    } else {
      this.y += amountIn;
      this.x -= amountOut;
      this.feesY += fee;
      this.volumeX += amountOut;
    }
    this.swapCount++;
    const baseQty = tokenIn === 'X' ? amountIn : amountOut;
    const quoteQty = tokenIn === 'X' ? amountOut : amountIn;
    const execPrice = quoteQty / baseQty; // Y per X, fee included
    return {
      tokenIn,
      tokenOut: tokenIn === 'X' ? 'Y' : 'X',
      amountIn,
      amountOut,
      fee,
      side: tokenIn === 'Y' ? 'buy' : 'sell', // from the trader's view of the base asset
      baseQty,
      quoteQty,
      execPrice,
      spotBefore,
      spotAfter: this.price,
      priceImpact: Math.abs(execPrice - spotBefore) / spotBefore,
    };
  }

  swapExactIn(tokenIn, amountIn, minOut = 0) {
    if (!(amountIn > 0)) throw new AmmError('amountIn must be > 0');
    const out = this.getAmountOut(tokenIn, amountIn);
    if (out < minOut) throw new AmmError('slippage: output below minimum');
    return this._apply(tokenIn, amountIn, out);
  }

  swapExactOut(tokenOut, amountOut, maxIn = Infinity) {
    if (!(amountOut > 0)) throw new AmmError('amountOut must be > 0');
    const need = this.getAmountIn(tokenOut, amountOut);
    if (need > maxIn) throw new AmmError('slippage: input above maximum');
    return this._apply(tokenOut === 'X' ? 'Y' : 'X', need, amountOut);
  }

  // Base-asset depth available before the *marginal* price moves by `pct`.
  depthWithin(pct = 0.01) {
    const up = this.x - Math.sqrt(this.k / (this.price * (1 + pct)));
    const down = Math.sqrt(this.k / (this.price * (1 - pct))) - this.x;
    return { buy: Math.max(up, 0), sell: Math.max(down, 0) };
  }
}

// Impermanent loss for a constant-product LP when price changes by `r = p1/p0`.
// Returns a value <= 0, e.g. r = 2 -> -5.719%. Excludes fees.
export function impermanentLoss(r) {
  if (!(r > 0)) throw new AmmError('price ratio must be > 0');
  return (2 * Math.sqrt(r)) / (1 + r) - 1;
}

// Compare an LP position to simply holding the deposited tokens.
export function lpVsHodl({ x0, y0, x1, y1, price1 }) {
  const lp = x1 * price1 + y1;
  const hodl = x0 * price1 + y0;
  return { lpValue: lp, hodlValue: hodl, netVsHodl: lp / hodl - 1 };
}
