require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const { getDb } = require('./lib/mongo');

const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT_DIR = __dirname;
const WEB_DIR = path.join(ROOT_DIR, 'web');

const VALID_TIMEFRAMES = new Set(['1h', '4h', '1d', '1w']);

// Only fetch enough recent history per timeframe to render the chart —
// avoids reading the entire table (which was blowing through the D1 daily
// read quota) on every 60s auto-refresh poll.
const KLINES_WINDOW_MS = {
  '1h': 120 * 24 * 3600 * 1000,   // ~120 days of hourly candles
  '4h': 240 * 24 * 3600 * 1000,   // ~240 days of 4h candles
  '1d': 1000 * 24 * 3600 * 1000,  // ~3 years of daily candles
  '1w': 3000 * 24 * 3600 * 1000,  // ~8 years of weekly candles
};

// Tiny in-memory cache so repeated polls within the TTL window are served
// without hitting D1 again. Keyed by a caller-provided cache key.
const RESPONSE_CACHE_TTL_MS = 30 * 1000;
const responseCache = new Map();

async function cachedQuery(cacheKey, fn) {
  const now = Date.now();
  const cached = responseCache.get(cacheKey);
  if (cached && now - cached.ts < RESPONSE_CACHE_TTL_MS) {
    return cached.rows;
  }
  const rows = await fn();
  responseCache.set(cacheKey, { rows, ts: now });
  return rows;
}
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, statusCode, message) {
  sendJson(res, statusCode, { error: message });
}

function decodeXml(value = '') {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/<[^>]*>/g, '').trim();
}

function readXmlTag(xml, names) {
  for (const name of names) {
    const match = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'));
    if (match) return decodeXml(match[1]);
  }
  return '';
}

// shortcut: classify by headline only; upgrade to publisher severity tags when feeds expose them.
function isImportantCryptoNews(item) {
  const title = item.title || '';
  if (/hack|exploit|breach|黑客|攻击|被盗|安全漏洞|暂停提现|停止提现|破产|资不抵债|脱锚|脱钩|挤兑|清算危机/i.test(title)) return true;
  if (/(?:SEC|CFTC|美联储|央行|财政部|白宫|国会).{0,18}(?:批准|否决|宣布|决定|降息|加息|禁令|制裁|调查|起诉|法案|新规)|(?:批准|否决|宣布|决定|降息|加息|禁令|制裁|调查|起诉|法案|新规).{0,18}(?:SEC|CFTC|美联储|央行|财政部|白宫|国会)/i.test(title)) return true;
  if (/ETF/i.test(title) && /(?:批准|否决|获批|驳回|首批|上市|通过)/i.test(title)) return true;
  if (/(?:NSA|CISA|后量子|量子密码|密码学|cryptograph)/i.test(title) && /(?:威胁|风险|漏洞|攻击|联合声明|迁移|突破)/i.test(title)) return true;

  const marketWide = /BTC|比特币|ETH|以太坊|加密市场|全网/i.test(title);
  const sharpMove = /暴跌|暴涨|重挫|闪崩|急跌|急涨|大幅下跌|大幅上涨|创.{0,5}(?:新高|新低)|跌破|突破/i.test(title);
  const hasFivePercentMove = [...title.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].some(([, value]) => Number(value) >= 5);
  return marketWide && sharpMove && hasFivePercentMove;
}

async function getCryptoNews() {
  const feeds = [
    { source: 'Odaily', url: 'https://rss.odaily.news/rss/newsflash' },
    { source: 'PANews', url: 'https://rss.panewslab.com/zh/tvsq/rss' },
  ];
  const results = await Promise.allSettled(feeds.map(async ({ source, url }) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { 'user-agent': 'FRVP-News/1.0' } });
    if (!response.ok) throw new Error(`${source} HTTP ${response.status}`);
    const xml = await response.text();
    return [...xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map(([, , item]) => {
      const title = readXmlTag(item, ['title']);
      const linkTag = item.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
      const linkAttr = item.match(/<link\b[^>]*href=["']([^"']+)["']/i);
      const date = readXmlTag(item, ['pubDate', 'published', 'updated', 'dc:date']);
      const publishedMs = date ? Date.parse(date) : NaN;
      return { title, url: decodeXml(linkTag?.[1] || linkAttr?.[1] || ''), publishedAt: Number.isFinite(publishedMs) ? new Date(publishedMs).toISOString() : null, source };
    }).filter(item => item.title && item.url);
  }));
  const items = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  const byUrl = [...new Map(items.filter(isImportantCryptoNews).map(item => [item.url, item])).values()];
  byUrl.sort((a, b) => Date.parse(a.publishedAt || 0) - Date.parse(b.publishedAt || 0));
  const titleTokens = (title) => new Set((title.match(/[0-9]+(?:\.[0-9]+)?%?|[a-zA-Z]{2,}/g) || []).map(t => t.toLowerCase()));
  const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;
  const unique = [];
  for (const item of byUrl) {
    const itemTime = Date.parse(item.publishedAt || 0);
    const itemTokens = titleTokens(item.title);
    const isDuplicate = unique.some(kept => {
      if (Math.abs(Date.parse(kept.publishedAt || 0) - itemTime) > DUPLICATE_WINDOW_MS) return false;
      if (!itemTokens.size) return false;
      const keptTokens = titleTokens(kept.title);
      const overlap = [...itemTokens].filter(t => keptTokens.has(t)).length;
      return overlap / Math.min(itemTokens.size, keptTokens.size) >= 0.6;
    });
    if (!isDuplicate) unique.push(item);
  }
  unique.sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
  return { items: unique.slice(0, 30), updatedAt: new Date().toISOString(), sources: feeds.map(f => f.source), partial: results.some(result => result.status === 'rejected') };
}

async function handleApi(req, res, urlObj) {
  const { pathname, searchParams } = urlObj;
  if (pathname === '/api/news') {
    try {
      return sendJson(res, 200, await getCryptoNews());
    } catch (err) {
      return sendJson(res, 200, { items: [], sources: ['Odaily', 'PANews'], error: '快讯源暂时不可用' });
    }
  }

  if (pathname === '/api/email-alerts') {
    const rows = await cachedQuery('email-alerts', async () => {
      const db = await getDb();
      const limit = 10;
      const [va, trap, fvg] = await Promise.all([
        db.collection('va_breakout_alerts')
          .find({}, { projection: { _id: 0 } })
          .sort({ sentAt: -1 }).limit(limit).toArray()
          .then(rows => rows.map(r => ({
            kind: 'VA_BREAKOUT',
            symbol: r.symbol,
            tf: r.timeframe,
            label: r.type === 'VAH_BREAK_UP' ? '大阳线收盘站上 VAH' : '大阴线收盘跌破 VAL',
            detail: `${r.pctMove > 0 ? '+' : ''}${Number(r.pctMove).toFixed(2)}% · 水平 ${r.level}`,
            sentAt: r.sentAt,
          }))),
        db.collection('trap_alerts')
          .find({}, { projection: { _id: 0 } })
          .sort({ sentAt: -1 }).limit(limit).toArray()
          .then(rows => rows.map(r => ({
            kind: 'TRAP',
            symbol: r.symbol,
            tf: r.timeframe,
            label: r.type === 'BULL_TRAP' ? '诱多陷阱' : '诱空陷阱',
            detail: `扫荡 ${r.sweepExtreme} · 收回 ${r.reclaimClose}`,
            sentAt: r.sentAt,
          }))),
        db.collection('candle_fvg_alerts')
          .find({}, { projection: { _id: 0 } })
          .sort({ sentAt: -1 }).limit(limit).toArray()
          .then(rows => rows.map(r => ({
            kind: 'FVG',
            symbol: r.symbol,
            tf: r.timeframe,
            label: r.type === 'BULLISH_FVG' ? '看涨FVG' : '看跌FVG',
            detail: `缺口 ${r.gapLow} - ${r.gapHigh}`,
            sentAt: r.sentAt,
          }))),
      ]);
      return [...va, ...trap, ...fvg]
        .sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt))
        .slice(0, limit);
    });
    return sendJson(res, 200, { items: rows, updatedAt: new Date().toISOString() });
  }

  if (pathname === '/api/health') {
    const db = await getDb();
    await db.command({ ping: 1 });
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/symbols') {
    const rows = await cachedQuery('symbols', async () => {
      const db = await getDb();
      return db.collection('symbols').find({}, { projection: { _id: 0 } }).sort({ order: 1 }).toArray();
    });
    return sendJson(res, 200, rows);
  }

  if (pathname === '/api/klines') {
    const symbol = (searchParams.get('symbol') || '').trim();
    const tf = (searchParams.get('tf') || '').trim();
    if (!symbol || !VALID_TIMEFRAMES.has(tf)) {
      return sendError(res, 400, 'Invalid symbol or tf parameter');
    }
    const rows = await cachedQuery(`klines:${symbol}:${tf}`, async () => {
      const db = await getDb();
      return db.collection('klines')
        .find(
          { symbol, timeframe: tf, time: { $gte: Date.now() - KLINES_WINDOW_MS[tf] } },
          { projection: { _id: 0, time: 1, open: 1, high: 1, low: 1, close: 1, volume: 1, close_time: 1 } }
        )
        .sort({ time: 1 })
        .toArray();
    });
    return sendJson(res, 200, rows);
  }

  if (pathname === '/api/frvp') {
    const symbol = (searchParams.get('symbol') || '').trim();
    const tf = (searchParams.get('tf') || '').trim();
    if (!symbol || !VALID_TIMEFRAMES.has(tf)) {
      return sendError(res, 400, 'Invalid symbol or tf parameter');
    }
    const rows = await cachedQuery(`frvp:${symbol}:${tf}`, async () => {
      const db = await getDb();
      return db.collection('frvp_snapshots')
        .find(
          { symbol, timeframe: tf, time: { $gte: Date.now() - KLINES_WINDOW_MS[tf] } },
          { projection: { _id: 0, time: 1, vah: 1, val: 1, poc: 1, top: 1, bottom: 1, highStrength: 1, lowStrength: 1, bars: 1, startTime: 1, close_time: 1 } }
        )
        .sort({ time: 1 })
        .toArray();
    });
    return sendJson(res, 200, rows);
  }

  if (pathname === '/api/ticker') {
    const symbol = (searchParams.get('symbol') || '').trim();
    const db = await getDb();
    const sym = await db.collection('symbols').findOne({ id: symbol }, { projection: { _id: 0 } });
    if (!sym) {
      return sendError(res, 400, 'Unknown symbol');
    }
    try {
      if (sym.source === 'binance') {
        const r = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${encodeURIComponent(sym.symbol)}`);
        if (!r.ok) throw new Error(`binance ${r.status}`);
        const j = await r.json();
        return sendJson(res, 200, { symbol, price: Number(j.price), ts: Date.now() });
      }
      if (sym.source === 'yahoo') {
        const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym.symbol)}?interval=1m&range=1d`);
        if (!r.ok) throw new Error(`yahoo ${r.status}`);
        const j = await r.json();
        const price = j?.chart?.result?.[0]?.meta?.regularMarketPrice;
        if (price == null) throw new Error('no price in yahoo response');
        return sendJson(res, 200, { symbol, price: Number(price), ts: Date.now() });
      }
      return sendError(res, 400, `Unsupported source: ${sym.source}`);
    } catch (err) {
      return sendError(res, 502, `Ticker fetch failed: ${err.message}`);
    }
  }

  if (pathname === '/api/exchange-balances') {
    const symbol = (searchParams.get('symbol') || '').trim();
    if (!symbol) {
      return sendError(res, 400, 'Invalid symbol parameter');
    }
    const freshSince = Date.now() - 2 * 60 * 60 * 1000;
    const rows = await cachedQuery(`exbal:${symbol}`, async () => {
      const db = await getDb();
      return db.collection('exchange_balances')
        .find({ symbol, updated_at: { $gte: freshSince } }, { projection: { _id: 0, payload: 1, updated_at: 1 } })
        .toArray();
    });
    const doc = rows[0] ? (typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload) : null;
    return sendJson(res, 200, doc);
  }

  if (pathname === '/api/etf-flows') {
    const symbol = (searchParams.get('symbol') || '').trim();
    if (!symbol) {
      return sendError(res, 400, 'Invalid symbol parameter');
    }
    const freshSince = Date.now() - 36 * 60 * 60 * 1000;
    const rows = await cachedQuery(`etf:${symbol}`, async () => {
      const db = await getDb();
      return db.collection('etf_flows')
        .find({ symbol, updated_at: { $gte: freshSince } }, { projection: { _id: 0, payload: 1, updated_at: 1 } })
        .toArray();
    });
    const doc = rows[0] ? (typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload) : null;
    return sendJson(res, 200, doc);
  }

  if (pathname === '/api/calendar') {
    const rows = await cachedQuery('calendar', async () => {
      const db = await getDb();
      return db.collection('calendar_events')
        .find(
          { country: '美国', importance: { $gte: 4 }, time: { $gt: Date.now() } },
          { projection: { _id: 0, id: 1, time: 1, country: 1, importance: 1, title: 1 } }
        )
        .sort({ time: 1 })
        .toArray();
    });
    return sendJson(res, 200, { events: rows });
  }

  return sendError(res, 404, 'API endpoint not found');
}

function serveStatic(req, res, pathname) {
  if (pathname === '/') {
    res.writeHead(302, { Location: '/web/' });
    res.end();
    return;
  }

  let relPath = pathname;
  if (relPath.endsWith('/')) relPath += 'index.html';
  const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.join(ROOT_DIR, safePath);

  const inWeb = fullPath.startsWith(WEB_DIR + path.sep) || fullPath === WEB_DIR;
  const isRootIndex = fullPath === path.join(ROOT_DIR, 'index.html');
  if (!inWeb && !isRootIndex) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err.code === 'ENOENT' ? 'Not Found' : 'Internal Server Error');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (urlObj.pathname.startsWith('/api/')) {
      await handleApi(req, res, urlObj);
      return;
    }
    serveStatic(req, res, urlObj.pathname);
  } catch (err) {
    console.error('Request error:', err);
    if (!res.headersSent) {
      sendError(res, 500, 'Internal Server Error');
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`FRVP server listening on http://${HOST}:${PORT}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
