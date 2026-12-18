import { Client, TablesDB, Functions, ExecutionMethod, Query } from 'node-appwrite';
import { getCryptoNews } from './news.js';

const DB_ID = 'frvp';

const ALLOWED_ORIGINS = new Set([
  'https://jiaxu09.github.io',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
]);

function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (origin.endsWith('.appwrite.network') || origin.endsWith('.cloud.appwrite.io')) return true;
  return false;
}

function corsHeaders(req) {
  const origin = req.headers['origin'] || req.headers['Origin'] || '';
  const headers = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
  if (!origin) {
    headers['Access-Control-Allow-Origin'] = '*';
  } else if (isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonRes(res, req, status, body) {
  return res.json(body, status, corsHeaders(req));
}

function rowData(row) {
  if (!row) return null;
  return row.data && typeof row.data === 'object' ? row.data : row;
}

function createClient(req) {
  const endpoint = process.env.APPWRITE_FUNCTION_API_ENDPOINT || 'https://sgp.cloud.appwrite.io/v1';
  const projectId = process.env.APPWRITE_FUNCTION_PROJECT_ID || '6b1700d7003bdf45157b';
  const apiKey = req.headers['x-appwrite-key'] || process.env.APPWRITE_API_KEY || '';
  const client = new Client().setEndpoint(endpoint).setProject(projectId);
  if (apiKey) client.setKey(apiKey);
  return client;
}

function createTablesClient(req) {
  return new TablesDB(createClient(req));
}

export default async ({ req, res, error }) => {
  if (req.method === 'OPTIONS') {
    return res.empty(204, corsHeaders(req));
  }
  if (req.method !== 'GET') {
    return jsonRes(res, req, 405, { error: 'Method not allowed' });
  }

  const path = req.path || '/';
  const query = req.query || {};

  try {
    if (path === '/api/health' || path === '/health') {
      return jsonRes(res, req, 200, { ok: true, backend: 'appwrite' });
    }

    if (path === '/api/version') {
      const tablesDB = createTablesClient(req);
      const page = await tablesDB.listRows({
        databaseId: DB_ID,
        tableId: 'alert_state',
        queries: [Query.equal('state_key', 'last_sync_ts'), Query.limit(1)],
        total: false,
        ttl: 30,
      });
      const row = rowData((page.rows || [])[0]);
      return jsonRes(res, req, 200, { version: row?.value || '0' });
    }

    if (path === '/api/cron-sync') {
      const expected = process.env.CRON_SHARED_SECRET || '';
      const provided = String(query.secret || req.headers['x-cron-secret'] || '');
      if (!expected || provided !== expected) {
        return jsonRes(res, req, 403, { error: 'Forbidden' });
      }
      // mode=digest -> daily UTC-close FRVP summary (see checkDailyDigestAlerts in frvp-sync).
      // Default (no mode) keeps the regular full-4h/1h-only sync behaviour.
      const mode = String(query.mode || '');
      const body = mode === 'digest' ? JSON.stringify({ digest: true }) : undefined;
      const functions = new Functions(createClient(req));
      const exec = await functions.createExecution({
        functionId: 'frvp-sync',
        async: true,
        xpath: '/', // frvp-sync decides full-4h vs 1h-only via last_full_4h_bucket (unless body.digest)
        body,
        method: ExecutionMethod.POST,
      });
      return jsonRes(res, req, 202, { ok: true, executionId: exec.$id, status: exec.status, mode: mode || 'sync' });
    }

    if (path === '/api/news') {
      try {
        return jsonRes(res, req, 200, await getCryptoNews());
      } catch (err) {
        error(`[news-api] Failed: ${err.message}`);
        return jsonRes(res, req, 502, { items: [], sources: ['Odaily', 'PANews'], error: '快讯源暂时不可用' });
      }
    }

    const tablesDB = createTablesClient(req);

    if (path === '/api/symbols') {
      const page = await tablesDB.listRows({
        databaseId: DB_ID,
        tableId: 'symbols',
        queries: [Query.orderAsc('sort_order'), Query.limit(100)],
        total: false,
        ttl: 300,
      });
      const rows = (page.rows || []).map(rowData).map((r) => ({
        id: r.id,
        symbol: r.symbol,
        label: r.label,
        source: r.source,
        includePrePost: Boolean(r.includePrePost),
      }));
      return jsonRes(res, req, 200, rows);
    }

    if (path === '/api/email-alerts') {
      const page = await tablesDB.listRows({
        databaseId: DB_ID,
        tableId: 'alerts',
        queries: [Query.orderDesc('sentAt'), Query.limit(10)],
        total: false,
        ttl: 30,
      });
      const items = (page.rows || []).map(rowData).map((r) => ({
        kind: r.kind,
        symbol: r.symbol,
        tf: r.tf,
        type: r.type,
        label: r.label,
        detail: r.detail || '',
        sentAt: new Date(Number(r.sentAt)).toISOString(),
      }));
      return jsonRes(res, req, 200, { items, updatedAt: new Date().toISOString() });
    }

    if (path === '/api/calendar') {
      const nowMs = Date.now();
      const page = await tablesDB.listRows({
        databaseId: DB_ID,
        tableId: 'calendar_events',
        queries: [
          Query.equal('country', '美国'),
          Query.greaterThanEqual('importance', 4),
          Query.greaterThan('time', nowMs),
          Query.orderAsc('time'),
          Query.limit(100),
        ],
        total: false,
        ttl: 60,
      });
      const events = (page.rows || []).map(rowData).map((r) => ({
        id: r.event_id,
        time: Number(r.time),
        country: r.country,
        importance: r.importance,
        title: r.title,
      }));
      return jsonRes(res, req, 200, { events });
    }

    if (path === '/api/ticker') {
      const symbolId = String(query.symbol || '').trim();
      if (!symbolId) {
        return jsonRes(res, req, 400, { error: 'Missing symbol parameter' });
      }
      const page = await tablesDB.listRows({
        databaseId: DB_ID,
        tableId: 'symbols',
        queries: [Query.equal('id', symbolId), Query.limit(1)],
        total: false,
        ttl: 300,
      });
      const sym = rowData((page.rows || [])[0]);
      if (!sym) {
        return jsonRes(res, req, 400, { error: 'Unknown symbol' });
      }
      if (sym.source === 'binance') {
        const r = await fetch(`https://data-api.binance.vision/api/v3/ticker/price?symbol=${encodeURIComponent(sym.symbol)}`);
        if (!r.ok) throw new Error(`binance ${r.status}`);
        const j = await r.json();
        return jsonRes(res, req, 200, { symbol: symbolId, price: Number(j.price), ts: Date.now() });
      }
      if (sym.source === 'yahoo') {
        const r = await fetch(
          `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym.symbol)}?interval=1m&range=1d`,
          { headers: { 'User-Agent': 'Mozilla/5.0' } }
        );
        if (!r.ok) throw new Error(`yahoo ${r.status}`);
        const j = await r.json();
        const price = j?.chart?.result?.[0]?.meta?.regularMarketPrice;
        if (price == null) throw new Error('no price in yahoo response');
        return jsonRes(res, req, 200, { symbol: symbolId, price: Number(price), ts: Date.now() });
      }
      return jsonRes(res, req, 400, { error: `Unsupported source: ${sym.source}` });
    }

    if (path === '/api/exchange-balances' || path === '/api/etf-flows') {
      const symbolId = String(query.symbol || '').trim();
      if (!symbolId) {
        return jsonRes(res, req, 400, { error: 'Invalid symbol parameter' });
      }
      const prefix = path === '/api/exchange-balances' ? 'exbal' : 'etf';
      const maxAgeMs = path === '/api/exchange-balances' ? 2 * 60 * 60 * 1000 : 36 * 60 * 60 * 1000;
      const page = await tablesDB.listRows({
        databaseId: DB_ID,
        tableId: 'market_cache',
        queries: [Query.equal('cache_key', `${prefix}:${symbolId}`), Query.limit(1)],
        total: false,
        ttl: 60,
      });
      const row = rowData((page.rows || [])[0]);
      if (!row || Date.now() - Number(row.updated_at) > maxAgeMs) {
        return jsonRes(res, req, 200, null);
      }
      const doc = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
      return jsonRes(res, req, 200, doc);
    }

    return jsonRes(res, req, 404, { error: 'API endpoint not found' });
  } catch (err) {
    error(`[frvp-api] Error on ${path}: ${err.stack || err.message}`);
    return jsonRes(res, req, 500, { error: err.message || 'Internal Server Error' });
  }
};
