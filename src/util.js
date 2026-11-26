// Shared helpers: numeric tolerance, rounding, seeded RNG.
export const EPS = 1e-12;
export const round = (n, dp = 8) => {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
};
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Deterministic PRNG so simulations are reproducible from a seed.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeRng(seed) {
  const u = mulberry32(seed);
  return {
    next: u,
    normal() {
      let a = 0;
      while (a === 0) a = u();
      const b = u();
      return Math.sqrt(-2 * Math.log(a)) * Math.cos(2 * Math.PI * b);
    },
    int(lo, hi) {
      return lo + Math.floor(u() * (hi - lo + 1));
    },
    pick(arr) {
      return arr[Math.floor(u() * arr.length)];
    },
    poisson(lambda) {
      const L = Math.exp(-lambda);
      let k = 0;
      let p = 1;
      do {
        k++;
        p *= u();
      } while (p > L);
      return k - 1;
    },
    lognormal(mu, sigma) {
      return Math.exp(mu + sigma * this.normal());
    },
  };
}
