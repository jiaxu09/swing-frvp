const BINANCE_URL = 'https://data-api.binance.vision/api/v3/klines';
const YAHOO_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const MS_PER_DAY = 24 * 3600 * 1000;
const MS_PER_4H = 4 * 3600 * 1000;
const TARGET_WEEKLY_BARS = 350;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpGetJson(url, userAgent = 'frvp-fetcher/1.0', maxRetries = 4) {
  let lastErr;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': userAgent },
        signal: AbortSignal.timeout(20000),
      });
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status}`);
        await sleep(Math.min(1000 * 2 ** attempt, 15000));
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries - 1) {
        await sleep(Math.min(1000 * 2 ** attempt, 15000));
      }
    }
  }
  throw new Error(`Failed after ${maxRetries} retries: ${lastErr?.message || lastErr}`);
}

export async function fetchBinanceInterval(symbol, interval, startMs, endMs) {
  const out = [];
  let cursor = startMs;
  const limit = 1000;
  while (cursor < endMs) {
    const qs = new URLSearchParams({
      symbol,
      interval,
      startTime: String(cursor),
      endTime: String(endMs),
      limit: String(limit),
    });
    const rows = await httpGetJson(`${BINANCE_URL}?${qs.toString()}`);
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const r of rows) {
      out.push({
        time: Number(r[0]),
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5]),
        close_time: Number(r[6]),
      });
    }
    const nextCursor = Number(rows[rows.length - 1][6]) + 1;
    if (nextCursor <= cursor || rows.length < limit) break;
    cursor = nextCursor;
    await sleep(150);
  }
  return out;
}

export function aggregateWeekly(dailyKlines) {
  const weeks = new Map();
  const sorted = [...dailyKlines].sort((a, b) => a.time - b.time);
  for (const bar of sorted) {
    const dt = new Date(bar.time);
    // getUTCDay(): 0=Sun, 1=Mon..6=Sat -> Monday=0..Sunday=6
    const weekday = (dt.getUTCDay() + 6) % 7;
    const mondayMs = bar.time - weekday * MS_PER_DAY;
    const acc = weeks.get(mondayMs);
    if (!acc) {
      weeks.set(mondayMs, {
        time: mondayMs,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume ?? 0,
        close_time: bar.close_time,
      });
    } else {
      acc.high = Math.max(acc.high, bar.high);
      acc.low = Math.min(acc.low, bar.low);
      acc.close = bar.close;
      acc.volume += bar.volume ?? 0;
      acc.close_time = bar.close_time;
    }
  }
  return [...weeks.values()].sort((a, b) => a.time - b.time);
}

async function fetchYahooChart(symbol, interval, range = '1y', includePrePost = false) {
  const qs = new URLSearchParams({ interval, range });
  if (includePrePost) qs.set('includePrePost', 'true');
  const url = `${YAHOO_URL}${encodeURIComponent(symbol)}?${qs.toString()}`;
  const payload = await httpGetJson(url, 'Mozilla/5.0');
  const result = payload?.chart?.result?.[0];
  if (!result) throw new Error(`Empty Yahoo result for ${symbol}`);
  return {
    meta: result.meta || {},
    tsList: result.timestamp || [],
    quote: result.indicators?.quote?.[0] || {},
  };
}

async function yahooTo1h(symbol, includePrePost) {
  const { tsList, quote } = await fetchYahooChart(symbol, '1h', '6mo', includePrePost);
  const out = [];
  for (let i = 0; i < tsList.length; i++) {
    const o = quote.open?.[i];
    const h = quote.high?.[i];
    const l = quote.low?.[i];
    const c = quote.close?.[i];
    const v = quote.volume?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    const t = Math.floor((Number(tsList[i]) * 1000) / 3600000) * 3600000;
    out.push({ time: t, open: Number(o), high: Number(h), low: Number(l), close: Number(c), volume: v != null ? Number(v) : 0, close_time: t + 3600000 - 1 });
  }
  return out.sort((a, b) => a.time - b.time);
}

async function yahooTo4h(symbol, includePrePost) {
  const { tsList, quote } = await fetchYahooChart(symbol, '1h', '1y', includePrePost);
  const buckets = new Map();
  for (let i = 0; i < tsList.length; i++) {
    const o = quote.open?.[i];
    const h = quote.high?.[i];
    const l = quote.low?.[i];
    const c = quote.close?.[i];
    const v = quote.volume?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    const tMs = Number(tsList[i]) * 1000;
    const bucketMs = Math.floor(tMs / MS_PER_4H) * MS_PER_4H;
    const vol = v != null ? Number(v) : 0;
    const acc = buckets.get(bucketMs);
    if (!acc) {
      buckets.set(bucketMs, {
        time: bucketMs,
        open: Number(o),
        high: Number(h),
        low: Number(l),
        close: Number(c),
        volume: vol,
        close_time: bucketMs + MS_PER_4H - 1,
      });
    } else {
      acc.high = Math.max(acc.high, Number(h));
      acc.low = Math.min(acc.low, Number(l));
      acc.close = Number(c);
      acc.volume += vol;
    }
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

function formatDateInTz(ms, tzName) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tzName,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day));
}

async function yahooTo1d(symbol, range = '10y') {
  const { meta, tsList, quote } = await fetchYahooChart(symbol, '1d', range, false);
  const tzName = meta.exchangeTimezoneName || 'UTC';
  const byDay = new Map();
  for (let i = 0; i < tsList.length; i++) {
    const o = quote.open?.[i];
    const h = quote.high?.[i];
    const l = quote.low?.[i];
    const c = quote.close?.[i];
    const v = quote.volume?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    const dayUtcMs = formatDateInTz(Number(tsList[i]) * 1000, tzName);
    const vol = v != null ? Number(v) : 0;
    const acc = byDay.get(dayUtcMs);
    if (!acc) {
      byDay.set(dayUtcMs, {
        time: dayUtcMs,
        open: Number(o),
        high: Number(h),
        low: Number(l),
        close: Number(c),
        volume: vol,
        close_time: dayUtcMs + MS_PER_DAY - 1,
      });
    } else {
      acc.high = Math.max(acc.high, Number(h));
      acc.low = Math.min(acc.low, Number(l));
      acc.close = Number(c);
      acc.volume += vol;
    }
  }
  return [...byDay.values()].sort((a, b) => a.time - b.time);
}

export async function fetchSymbolKlines(entry, { months = 12, only1h = false } = {}) {
  const nowMs = Date.now();
  // Anchor rolling lookback windows to UTC midnight so hourly runs don't drop
  // the oldest bar every hour and bust upload content hashes during idle hours.
  const todayUtcMs = Math.floor(nowMs / MS_PER_DAY) * MS_PER_DAY;
  const startMs = todayUtcMs - months * 30 * MS_PER_DAY;
  const start1hMs = todayUtcMs - 120 * MS_PER_DAY;
  const start15mMs = todayUtcMs - 45 * MS_PER_DAY;
  const result = {};

  if (entry.source === 'binance') {
    if (only1h) {
      const [k15m, k1h] = await Promise.all([
        fetchBinanceInterval(entry.symbol, '15m', start15mMs, nowMs).catch(() => []),
        fetchBinanceInterval(entry.symbol, '1h', start1hMs, nowMs),
      ]);
      if (k15m.length > 0) result['15m'] = k15m;
      result['1h'] = k1h;
      return result;
    }
    const start1wMs = todayUtcMs - TARGET_WEEKLY_BARS * 7 * MS_PER_DAY;
    const [k15m, k1h, k4h, k1dFull] = await Promise.all([
      fetchBinanceInterval(entry.symbol, '15m', start15mMs, nowMs).catch(() => []),
      fetchBinanceInterval(entry.symbol, '1h', start1hMs, nowMs),
      fetchBinanceInterval(entry.symbol, '4h', startMs, nowMs),
      fetchBinanceInterval(entry.symbol, '1d', start1wMs, nowMs),
    ]);
    if (k15m.length > 0) result['15m'] = k15m;
    result['1h'] = k1h;
    result['4h'] = k4h;
    result['1d'] = k1dFull.filter((b) => b.time >= startMs);
    result['1w'] = aggregateWeekly(k1dFull).slice(-TARGET_WEEKLY_BARS);
    return result;
  }

  if (entry.source === 'yahoo') {
    if (only1h) {
      const k1h = await yahooTo1h(entry.symbol, Boolean(entry.includePrePost)).catch(() => []);
      if (k1h.length > 0) result['1h'] = k1h.filter((b) => b.time >= start1hMs);
      return result;
    }
    const [k4h, k1dFull, k1h] = await Promise.all([
      yahooTo4h(entry.symbol, Boolean(entry.includePrePost)),
      yahooTo1d(entry.symbol),
      yahooTo1h(entry.symbol, Boolean(entry.includePrePost)).catch(() => []),
    ]);
    if (k1h.length > 0) result['1h'] = k1h.filter((b) => b.time >= start1hMs);
    result['4h'] = k4h.filter((b) => b.time >= startMs);
    result['1d'] = k1dFull.filter((b) => b.time >= startMs);
    result['1w'] = aggregateWeekly(k1dFull).slice(-TARGET_WEEKLY_BARS);
    return result;
  }

  throw new Error(`Unsupported source: ${entry.source}`);
}


// Recent daily + weekly bars (~90 days) for hourly FVG alert checks. Not uploaded to Storage.
export async function fetchRecentDailyWeekly(entry) {
  const nowMs = Date.now();
  let d1 = [];
  if (entry.source === 'binance') d1 = await fetchBinanceInterval(entry.symbol, '1d', nowMs - 95 * MS_PER_DAY, nowMs);
  else if (entry.source === 'yahoo') d1 = await yahooTo1d(entry.symbol, '3mo');
  return { '1d': d1, '1w': aggregateWeekly(d1) };
}


// ---- Aggregated BTC Open Interest (Binance + OKX + Bybit, all BTC-denominated) ----
// Used for BTC VA breakout alerts (4h and 1h) to show whether aggregated OI
// is rising or falling alongside a breakout. Best-effort: each exchange call
// is isolated with catch so one exchange failing doesn't break the others.
//
// All three endpoints return point-in-time coin-denominated (BTC) OI snapshots
// keyed by exact UTC timestamp `ts` (ms). For a kline covering [barTime, barTime + step),
// the bar's OI change is (oi[barTime + step] - oi[barTime]) / oi[barTime].
function bucketBy(ms, stepMs) {
  return Math.floor(ms / stepMs) * stepMs;
}

async function fetchBinanceOiHist(symbol, period, stepMs, limit) {
  const qs = new URLSearchParams({ symbol, period, limit: String(limit) });
  const rows = await httpGetJson(`https://fapi.binance.com/futures/data/openInterestHist?${qs.toString()}`);
  if (!Array.isArray(rows)) return new Map();
  const out = new Map();
  for (const r of rows) {
    const ts = Number(r.timestamp);
    const oi = Number(r.sumOpenInterest);
    if (!Number.isFinite(ts) || !Number.isFinite(oi)) continue;
    out.set(bucketBy(ts, stepMs), oi);
  }
  return out;
}

// Uses OKX's coin-denominated open-interest-history endpoint:
// row = [ts, oiContracts, oiCcy (BTC), oiUsd].
// Always fetches 1H granularity and keeps only exact boundary timestamps
// (ts % stepMs === 0) so 4h snapshots sit on 00:00/04:00/... UTC, matching
// Binance & Bybit's point-in-time snapshot convention.
async function fetchOkxOiHist(baseAsset, stepMs, limit) {
  const perBucket = Math.max(1, Math.round(stepMs / (3600 * 1000)));
  const qs = new URLSearchParams({
    instId: `${baseAsset}-USDT-SWAP`,
    period: '1H',
    limit: String(Math.min(100, limit * perBucket + 1)),
  });
  const payload = await httpGetJson(`https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?${qs.toString()}`);
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const out = new Map();
  for (const r of rows) {
    const ts = Number(r[0]);
    const oiCcy = Number(r[2]);
    if (!Number.isFinite(ts) || !Number.isFinite(oiCcy)) continue;
    if (ts % stepMs !== 0) continue;
    out.set(ts, oiCcy);
  }
  return out;
}

async function fetchBybitOiHist(symbol, period, stepMs, limit) {
  const qs = new URLSearchParams({ category: 'linear', symbol, intervalTime: period, limit: String(limit) });
  const payload = await httpGetJson(`https://api.bybit.com/v5/market/open-interest?${qs.toString()}`);
  const rows = Array.isArray(payload?.result?.list) ? payload.result.list : [];
  const out = new Map();
  for (const r of rows) {
    const ts = Number(r.timestamp);
    const oi = Number(r.openInterest);
    if (!Number.isFinite(ts) || !Number.isFinite(oi)) continue;
    out.set(bucketBy(ts, stepMs), oi);
  }
  return out;
}

// Returns { binance: Map, okx: Map, bybit: Map } of
// Map<boundaryTsMs, oiBtc> for whichever of Binance/OKX/Bybit succeeded
// (a failed exchange yields an empty Map, never throws).
// All three series are coin-denominated (BTC).
// tf: '1h' or '4h' (default '4h').
export async function fetchAggregatedOi(baseAsset = 'BTC', tf = '4h', limit = 30) {
  const is1h = tf === '1h';
  const stepMs = is1h ? 3600 * 1000 : MS_PER_4H;
  const period = is1h ? '1h' : '4h';
  const [binance, okx, bybit] = await Promise.all([
    fetchBinanceOiHist(`${baseAsset}USDT`, period, stepMs, limit).catch(() => new Map()),
    fetchOkxOiHist(baseAsset, stepMs, limit).catch(() => new Map()),
    fetchBybitOiHist(`${baseAsset}USDT`, period, stepMs, limit).catch(() => new Map()),
  ]);
  return { binance, okx, bybit };
}

export async function fetchAggregatedOi4h(baseAsset = 'BTC', limit = 30) {
  return fetchAggregatedOi(baseAsset, '4h', limit);
}
