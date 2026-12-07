import { getCryptoNews } from './news.js';

const ALLOWED_ORIGINS = new Set([
  'https://jiaxu09.github.io',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
]);

function corsHeaders(request) {
  const headers = new Headers({
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  });
  const origin = request.headers.get('Origin');
  if (!origin) headers.set('Access-Control-Allow-Origin', '*');
  else if (ALLOWED_ORIGINS.has(origin)) headers.set('Access-Control-Allow-Origin', origin);
  return headers;
}

function jsonResponse(request, value, status = 200) {
  const headers = corsHeaders(request);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(value), { status, headers });
}

function legacyAlertFromKey(name) {
  const parts = name.split(':');
  const [kind, symbol, tf, type] = parts;
  const signalTime = Number(parts[4]);
  if (!symbol || !tf || !type || !Number.isFinite(signalTime) || signalTime <= 0) return null;

  const price = value => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? (parsed / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }) : '';
  };
  let label;
  let detail;
  let alertKind;
  if (kind === 'va' && parts.length >= 6) {
    alertKind = 'VA_BREAKOUT';
    label = type === 'VAH_BREAK_UP' ? '大阳线收盘站上 VAH'
      : type === 'VOL_VAH_BREAK_UP' ? '放量突破 VAH'
        : type === 'VOL_VAL_BREAK_DOWN' ? '放量跌破 VAL' : '大阴线收盘跌破 VAL';
    detail = `突破水平 ${price(parts[5])}`;
  } else if (kind === 'trap' && parts.length >= 6) {
    alertKind = 'TRAP';
    label = type === 'BULL_TRAP' ? '诱多陷阱' : '诱空陷阱';
    detail = `关键摆动位 ${price(parts[5])}`;
  } else if (kind === 'fvg' && parts.length >= 7) {
    alertKind = 'FVG';
    label = type === 'BULLISH_FVG' ? '看涨FVG' : '看跌FVG';
    detail = `缺口 ${price(parts[5])} - ${price(parts[6])}`;
  } else {
    return null;
  }

  return { kind: alertKind, symbol, tf, type, label, detail, sentAt: new Date(signalTime).toISOString() };
}

function normalizeAlert(key) {
  const value = key.metadata && typeof key.metadata === 'object'
    ? key.metadata
    : legacyAlertFromKey(key.name);
  if (!value || !value.symbol || !value.label) return null;
  const sentMs = typeof value.sentAt === 'number' ? value.sentAt : Date.parse(value.sentAt);
  if (!Number.isFinite(sentMs) || sentMs <= 0) return null;
  return { ...value, sentAt: new Date(sentMs).toISOString() };
}

async function listAlertKeys(kv, prefix) {
  const keys = [];
  let cursor;
  do {
    const page = await kv.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

async function getRecentEmailAlerts(env) {
  const groups = await Promise.all(['va:', 'trap:', 'fvg:'].map(prefix => listAlertKeys(env.FRVP_ALERTS_KV, prefix)));
  const items = groups.flat().map(normalizeAlert).filter(Boolean);
  items.sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt));
  return { items: items.slice(0, 10), updatedAt: new Date().toISOString() };
}

export async function handlePublicApiRequest(request, env, url) {
  if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }
  if (request.method !== 'GET') return null;

  if (url.pathname === '/api/news') {
    try {
      return jsonResponse(request, await getCryptoNews());
    } catch (error) {
      console.error('[news-api] Failed:', error.message);
      return jsonResponse(request, {
        items: [], sources: ['Odaily', 'PANews'], error: '快讯源暂时不可用',
      }, 502);
    }
  }

  if (url.pathname === '/api/email-alerts') {
    try {
      return jsonResponse(request, await getRecentEmailAlerts(env));
    } catch (error) {
      console.error('[email-alerts-api] Failed:', error.message);
      return jsonResponse(request, { items: [], error: '告警暂时不可用' }, 500);
    }
  }

  return null;
}
