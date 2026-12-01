require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const { getDb, closeDb } = require('./lib/mongo');

const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT_DIR = __dirname;
const WEB_DIR = path.join(ROOT_DIR, 'web');

const VALID_TIMEFRAMES = new Set(['4h', '1d', '1w']);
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

async function handleApi(req, res, urlObj) {
  const { pathname, searchParams } = urlObj;
  const db = await getDb();

  if (pathname === '/api/health') {
    await db.command({ ping: 1 });
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/symbols') {
    const symbols = await db
      .collection('symbols')
      .find({}, { projection: { _id: 0, order: 0 } })
      .sort({ order: 1 })
      .toArray();
    return sendJson(res, 200, symbols);
  }

  if (pathname === '/api/klines') {
    const symbol = (searchParams.get('symbol') || '').trim();
    const tf = (searchParams.get('tf') || '').trim();
    if (!symbol || !VALID_TIMEFRAMES.has(tf)) {
      return sendError(res, 400, 'Invalid symbol or tf parameter');
    }
    const colName = process.env.MONGODB_KLINES_COLLECTION || 'klines';
    const docs = await db
      .collection(colName)
      .find(
        { symbol, timeframe: tf },
        {
          projection: {
            _id: 0,
            time: 1,
            open: 1,
            high: 1,
            low: 1,
            close: 1,
            volume: 1,
            close_time: 1,
          },
        }
      )
      .sort({ time: 1 })
      .toArray();
    return sendJson(res, 200, docs);
  }

  if (pathname === '/api/frvp') {
    const symbol = (searchParams.get('symbol') || '').trim();
    const tf = (searchParams.get('tf') || '').trim();
    if (!symbol || !VALID_TIMEFRAMES.has(tf)) {
      return sendError(res, 400, 'Invalid symbol or tf parameter');
    }
    const colName = process.env.MONGODB_FRVP_COLLECTION || 'frvp_snapshots';
    const docs = await db
      .collection(colName)
      .find(
        { symbol, timeframe: tf },
        { projection: { _id: 0, symbol: 0, timeframe: 0 } }
      )
      .sort({ time: 1 })
      .toArray();
    return sendJson(res, 200, docs);
  }

  if (pathname === '/api/calendar') {
    const events = await db
      .collection('calendar_events')
      .find(
        { country: '美国', importance: { $gte: 4 }, time: { $gt: Date.now() } },
        { projection: { _id: 0, updatedAt: 0 } }
      )
      .sort({ time: 1 })
      .toArray();
    return sendJson(res, 200, { events });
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

  // Only serve files inside web/ or root index.html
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
  process.on(sig, async () => {
    server.close();
    await closeDb().catch(() => {});
    process.exit(0);
  });
}
