import test from 'node:test';
import assert from 'node:assert/strict';
import { ConstantProductPool, impermanentLoss, lpVsHodl, AmmError } from '../src/amm.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} !~ ${b}`);

test('first deposit mints sqrt(x*y) shares; price is y/x', () => {
  const p = new ConstantProductPool({ feeBps: 30 });
  const r = p.addLiquidity('lp', 100, 200000);
  close(r.shares, Math.sqrt(100 * 200000));
  close(p.price, 2000);
});

test('swap keeps k non-decreasing and fee stays in the pool', () => {
  const p = new ConstantProductPool({ feeBps: 30 });
  p.addLiquidity('lp', 100, 200000);
  const k0 = p.k;
  const r = p.swapExactIn('X', 1);
  assert.ok(p.k > k0);
  close(r.fee, 0.003);
  assert.ok(r.amountOut < 2000); // below spot because of impact + fee
});

test('zero-fee swap matches the closed form', () => {
  const p = new ConstantProductPool({ feeBps: 0 });
  p.addLiquidity('lp', 100, 200000);
  const out = p.getAmountOut('X', 10);
  close(out, (200000 * 10) / 110);
});

test('swapExactOut inverts swapExactIn', () => {
  const p = new ConstantProductPool({ feeBps: 30 });
  p.addLiquidity('lp', 100, 200000);
  const need = p.getAmountIn('X', 2);
  close(p.getAmountOut('Y', need), 2, 1e-9);
});

test('price impact grows with trade size', () => {
  const p = new ConstantProductPool({ feeBps: 30 });
  p.addLiquidity('lp', 100, 200000);
  const small = p.clone().swapExactIn('X', 0.1).priceImpact;
  const big = p.clone().swapExactIn('X', 10).priceImpact;
  assert.ok(big > small * 10);
});

test('slippage protection and liquidity guard', () => {
  const p = new ConstantProductPool({ feeBps: 30 });
  p.addLiquidity('lp', 100, 200000);
  assert.throws(() => p.swapExactIn('X', 1, 1e9), AmmError);
  assert.throws(() => p.swapExactOut('X', 100), AmmError);
});

test('add/remove liquidity round-trips proportionally', () => {
  const p = new ConstantProductPool({ feeBps: 30 });
  p.addLiquidity('a', 100, 200000);
  p.addLiquidity('b', 50, 100000);
  const pos = p.position('b');
  close(pos.fraction, 1 / 3);
  const out = p.removeLiquidity('b', pos.shares);
  close(out.x, 50);
  close(out.y, 100000);
});

test('impermanent loss formula: known values', () => {
  close(impermanentLoss(1), 0);
  close(impermanentLoss(2), -0.057190958, 1e-6);
  close(impermanentLoss(4), -0.2, 1e-9);
  close(impermanentLoss(0.5), impermanentLoss(2), 1e-12); // symmetric in log-price
  close(impermanentLoss(1.25), -0.006191950, 1e-6);
});

test('simulated pool IL matches the formula (fee-free)', () => {
  const p = new ConstantProductPool({ feeBps: 0 });
  p.addLiquidity('lp', 100, 200000);
  const { x: x0, y: y0 } = p.position('lp');
  // arbitrage the pool to external price 3000
  const target = 3000;
  const newX = Math.sqrt(p.k / target);
  p.swapExactOut('X', p.x - newX); // buy X out of the pool until its price hits the target
  close(p.price, target, 1e-6);
  const pos = p.position('lp');
  const r = lpVsHodl({ x0, y0, x1: pos.x, y1: pos.y, price1: target });
  close(r.netVsHodl, impermanentLoss(target / 2000), 1e-6);
  assert.ok(newX > 0);
});

test('fees can offset impermanent loss', () => {
  const p = new ConstantProductPool({ feeBps: 30 });
  p.addLiquidity('lp', 100, 200000);
  const { x: x0, y: y0 } = p.position('lp');
  for (let i = 0; i < 200; i++) {
    p.swapExactIn('X', 1);
    p.swapExactIn('Y', 2000);
  }
  const pos = p.position('lp');
  const r = lpVsHodl({ x0, y0, x1: pos.x, y1: pos.y, price1: p.price });
  assert.ok(r.netVsHodl > 0, 'round-trip volume at flat price earns pure fees');
});
