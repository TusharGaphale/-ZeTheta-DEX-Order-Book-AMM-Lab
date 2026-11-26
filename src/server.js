// Dependency-free REST + Server-Sent-Events API on node:http.
// Auth: `x-api-key` header (DEX_API_KEY env, or a random key printed at start-up).
// Rate limit: 120 requests / minute / (key, ip).
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { OrderBook, OrderError } from './orderbook.js';
import { ConstantProductPool, AmmError, impermanentLoss } from './amm.js';
import { HybridExchange, discoverPrice } from './router.js';

const MAX_BODY = 64 * 1024;

export function createApp({ apiKey = process.env.DEX_API_KEY || randomBytes(16).toString('hex'), seed = true, rateLimit = 120 } = {}) {
  const book = new OrderBook({ makerFeeBps: 5, takerFeeBps: 10, tickSize: 0.01 });
  const pool = new ConstantProductPool({ feeBps: 30 });
  const exchange = new HybridExchange({ book, pool });
  if (seed) {
    pool.addLiquidity('seed-lp', 100, 200000);
    for (let i = 1; i <= 5; i++) {
      book.submit({ trader: 'seed-mm', side: 'buy', type: 'limit', price: 2000 - i * 2, qty: 2 });
      book.submit({ trader: 'seed-mm', side: 'sell', type: 'limit', price: 2000 + i * 2, qty: 2 });
    }
  }
  const clients = new Set();
  book.on((ev) => {
    const data = `event: ${ev.type}\ndata: ${JSON.stringify(ev.trade ?? ev.order)}\n\n`;
    for (const res of clients) res.write(data);
  });

  const hits = new Map();
  const keyBuf = Buffer.from(apiKey);

  const send = (res, code, body) => {
    const s = JSON.stringify(body);
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
    res.end(s);
  };

  const readJson = (req) =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new OrderError('body too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {});
        } catch {
          reject(new OrderError('invalid JSON'));
        }
      });
    });

  const authorized = (req) => {
    const given = Buffer.from(String(req.headers['x-api-key'] || ''));
    return given.length === keyBuf.length && timingSafeEqual(given, keyBuf);
  };

  const limited = (req) => {
    const id = `${req.headers['x-api-key']}|${req.socket.remoteAddress}`;
    const now = Date.now();
    const arr = (hits.get(id) || []).filter((t) => now - t < 60000);
    arr.push(now);
    hits.set(id, arr);
    return arr.length > rateLimit;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    try {
      if (path === '/health') return send(res, 200, { ok: true });
      if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
      if (limited(req)) return send(res, 429, { error: 'rate limit exceeded' });

      if (req.method === 'GET' && path === '/orderbook')
        return send(res, 200, book.snapshot(Number(url.searchParams.get('depth')) || 10));
      if (req.method === 'GET' && path === '/trades')
        return send(res, 200, book.trades.slice(-(Number(url.searchParams.get('limit')) || 50)));
      if (req.method === 'GET' && path === '/orders')
        return send(res, 200, book.openOrders(url.searchParams.get('trader') || undefined));
      if (req.method === 'GET' && path === '/amm')
        return send(res, 200, {
          reserves: { x: pool.x, y: pool.y },
          price: pool.price,
          k: pool.k,
          feeBps: pool.feeBps,
          volumeX: pool.volumeX,
          reference: discoverPrice({ book, pool }),
        });
      if (req.method === 'GET' && path === '/amm/il') {
        const r = Number(url.searchParams.get('priceRatio'));
        if (!(r > 0)) return send(res, 400, { error: 'priceRatio must be > 0' });
        return send(res, 200, { priceRatio: r, impermanentLoss: impermanentLoss(r) });
      }
      if (req.method === 'GET' && path === '/quote') {
        const side = url.searchParams.get('side');
        const qty = Number(url.searchParams.get('qty'));
        if (!['buy', 'sell'].includes(side) || !(qty > 0)) return send(res, 400, { error: 'side and qty required' });
        return send(res, 200, exchange.compare(side, qty));
      }
      if (req.method === 'GET' && path === '/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write(': connected\n\n');
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }

      if (req.method === 'POST' && path === '/orders') {
        const b = await readJson(req);
        const r = book.submit(b);
        return send(res, 201, r);
      }
      if (req.method === 'DELETE' && path.startsWith('/orders/')) {
        const o = book.cancel(decodeURIComponent(path.slice(8)));
        return send(res, 200, o);
      }
      if (req.method === 'POST' && path === '/market') {
        const b = await readJson(req);
        if (!['smart', 'clob', 'amm'].includes(b.venue ?? 'smart')) throw new OrderError('venue must be smart, clob or amm');
        if (!b.trader || !['buy', 'sell'].includes(b.side) || !(Number(b.qty) > 0)) throw new OrderError('trader, side and qty required');
        return send(res, 201, exchange.executeMarket({ trader: b.trader, side: b.side, qty: Number(b.qty), venue: b.venue ?? 'smart' }));
      }
      if (req.method === 'POST' && path === '/swap') {
        const b = await readJson(req);
        if (!['X', 'Y'].includes(b.tokenIn)) throw new AmmError('tokenIn must be X or Y');
        return send(res, 201, pool.swapExactIn(b.tokenIn, Number(b.amountIn), Number(b.minOut) || 0));
      }
      if (req.method === 'POST' && path === '/liquidity/add') {
        const b = await readJson(req);
        return send(res, 201, pool.addLiquidity(String(b.provider), Number(b.x), Number(b.y)));
      }
      if (req.method === 'POST' && path === '/liquidity/remove') {
        const b = await readJson(req);
        return send(res, 200, pool.removeLiquidity(String(b.provider), Number(b.shares)));
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof OrderError || e instanceof AmmError) return send(res, 400, { error: e.message });
      console.error(e);
      return send(res, 500, { error: 'internal error' });
    }
  });

  return { server, book, pool, exchange, apiKey };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT) || 3000;
  const { server, apiKey } = createApp();
  server.listen(port, '127.0.0.1', () => {
    console.log(`DEX API listening on http://127.0.0.1:${port}`);
    if (!process.env.DEX_API_KEY) console.log(`Generated API key (set DEX_API_KEY to fix it): ${apiKey}`);
  });
}
