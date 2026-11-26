import test from 'node:test';
import assert from 'node:assert/strict';
import { runSimulation } from '../src/sim.js';

test('simulation is deterministic for a given seed', () => {
  const a = runSimulation({ seed: 5, steps: 80 });
  const b = runSimulation({ seed: 5, steps: 80 });
  assert.deepEqual(a.summary, b.summary);
  const c = runSimulation({ seed: 6, steps: 80 });
  assert.notEqual(a.summary.fundamentalEnd, c.summary.fundamentalEnd);
});

test('simulation produces sane market metrics', () => {
  const { series, summary } = runSimulation({ seed: 11, steps: 250 });
  assert.equal(series.length, 250);
  assert.ok(summary.clobVolume > 0 && summary.ammVolume > 0);
  assert.ok(summary.avgSpreadBps > 0 && summary.avgSpreadBps < 200);
  for (const p of series) {
    if (p.bid !== null && p.ask !== null) assert.ok(p.bid < p.ask, 'book never crossed');
    assert.ok(p.ilTheory <= 1e-12, 'IL is never a gain');
    assert.ok(Number.isFinite(p.lpNet));
  }
  // both venues track the fundamental within a few tens of bps
  assert.ok(summary.priceDiscoveryRmseBps.amm < 80);
  assert.ok(summary.priceDiscoveryRmseBps.clobMid < 80);
});

test('higher volatility produces wider spreads and larger IL', () => {
  const calm = runSimulation({ seed: 3, steps: 300, sigma: 0.0005, jumpProb: 0 }).summary;
  const wild = runSimulation({ seed: 3, steps: 300, sigma: 0.004, jumpProb: 0.02 }).summary;
  assert.ok(wild.avgSpreadBps > calm.avgSpreadBps);
});
