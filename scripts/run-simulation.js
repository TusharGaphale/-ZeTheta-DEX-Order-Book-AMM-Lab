// Usage: node scripts/run-simulation.js [steps] [seed]
import { writeFileSync, mkdirSync } from 'node:fs';
import { runSimulation } from '../src/sim.js';

const steps = Number(process.argv[2]) || 600;
const seed = Number(process.argv[3]) || 42;
const out = runSimulation({ steps, seed });
mkdirSync('output', { recursive: true });
writeFileSync('output/simulation.json', JSON.stringify(out));
const s = out.summary;
const f = (n, d = 2) => Number(n).toFixed(d);
console.log(`Simulation: ${s.steps} steps, seed ${seed}`);
console.log(`  Fundamental        ${f(s.fundamentalStart)} -> ${f(s.fundamentalEnd)}`);
console.log(`  Avg / max spread   ${f(s.avgSpreadBps)} / ${f(s.maxSpreadBps)} bps`);
console.log(`  Volume CLOB / AMM  ${f(s.clobVolume)} / ${f(s.ammVolume)} base  (AMM share ${f(s.ammSharePct)}%)`);
console.log(`  Price-discovery RMSE vs fundamental (bps): CLOB ${f(s.priceDiscoveryRmseBps.clobMid)}, AMM ${f(s.priceDiscoveryRmseBps.amm)}, composite ${f(s.priceDiscoveryRmseBps.composite)}`);
console.log(`  LP: IL (formula) ${f(s.lp.ilTheoryPct, 3)}%, net vs HODL incl. fees ${f(s.lp.netVsHodlPct, 3)}%, fee income ${f(s.lp.feeIncomeQuote)} quote`);
console.log('Wrote output/simulation.json');
