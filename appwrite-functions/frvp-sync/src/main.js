import { Client, TablesDB, Storage, Query } from 'node-appwrite';
import { InputFile } from 'node-appwrite/file';
import { createRequire } from 'module';
import { fetchSymbolKlines, fetchRecentDailyWeekly, fetchAggregatedOi4h, fetchAggregatedOi } from './fetch_klines.js';
import { checkTrapAlerts, checkFvgAlerts, checkVaBreakoutAlerts, checkFrvpStateAlerts, checkFvgLiveAlerts, checkFvgRetraceAlerts, checkVaTrueBreakoutAlerts, checkVaCompressionAlerts, checkDailyDigestAlerts, getClosedKlines, FRVP_LOWER_TF, describeErr } from './alerts.js';

const DB_ID = 'frvp';
const BUCKET_ID = 'chart_data';
const require = createRequire(import.meta.url);
const { computeAllBarsFRVP } = require('./frvp.cjs');

const r6 = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 1e6) / 1e6);

// Per-bar FRVP snapshots for backtesting -> Storage file frvp_{symbol}_{tf}.json
async function uploadFrvpSnapshots(storage, symId, tf, bars, lowerBars, now) {
  const snaps = computeAllBarsFRVP(bars, lowerBars && lowerBars.length ? { lowerKlines: lowerBars } : {}).map((s) => {
    // 1w bar close_time from aggregateWeekly is the last daily bar's close_time; use full Monday..Sunday end.
    const closeMs = tf === '1w' ? s.time + 7 * 24 * 3600 * 1000 - 1 : s.close_time;
    return {
      time: s.time,
      close_time: closeMs,
      closed: closeMs != null ? closeMs < now : false,
      startTime: s.startTime,
      bars: s.bars,
      top: r6(s.top), bottom: r6(s.bottom),
      highStrength: s.highStrength, lowStrength: s.lowStrength,
      vah: r6(s.vah), poc: r6(s.poc), val: r6(s.val),
    };
  });
  const fileId = `frvp_${symId}_${tf}`;
  try {
    await storage.deleteFile({ bucketId: BUCKET_ID, fileId });
  } catch (err) {
    if (err?.code !== 404) throw err;
  }
  await storage.createFile({
    bucketId: BUCKET_ID,
    fileId,
    file: InputFile.fromBuffer(Buffer.from(JSON.stringify(snaps), 'utf8'), `${fileId}.json`),
  });
  return snaps.length;
}
const WSCN_CALENDAR_URL = 'https://api-one-wscn.awtmt.com/apiv1/finance/macrodatas';

function rowData(row) {
  if (!row) return null;
  return row.data && typeof row.data === 'object' ? row.data : row;
}

async function uploadChartJson(storage, fileId, data) {
  try {
    await storage.deleteFile({ bucketId: BUCKET_ID, fileId });
  } catch (err) {
    if (err?.code !== 404) throw err;
  }
  // slim payload: drop close_time (client rebuilds it), round volume
  const slim = Array.isArray(data)
    ? data.map((b) => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: Math.round(Number(b.volume) * 1000) / 1000 }))
    : data;
  const buf = Buffer.from(JSON.stringify(slim), 'utf8');
  await storage.createFile({
    bucketId: BUCKET_ID,
    fileId,
    file: InputFile.fromBuffer(buf, `${fileId}.json`),
  });
}

async function syncCalendar(tablesDB, log) {
  const nowSec = Math.floor(Date.now() / 1000);
  const endSec = nowSec + 7 * 24 * 3600;
  const res = await fetch(`${WSCN_CALENDAR_URL}?start=${nowSec}&end=${endSec}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`WSCN HTTP ${res.status}`);
  const payload = await res.json();
  const items = payload?.data?.items || [];
  const nowMs = Date.now();
  const rows = [];
  for (const ev of items) {
    if (ev.country !== '美国' || Number(ev.importance || 0) < 4) continue;
    const pubSec = Number(ev.public_date || 0);
    if (!pubSec || pubSec <= nowSec) continue;
    const eid = String(ev.id);
    rows.push({
      $id: eid.slice(0, 36),
      event_id: eid,
      time: pubSec * 1000,
      country: ev.country,
      importance: Number(ev.importance),
      title: String(ev.title || ev.event || '').slice(0, 256),
      updated_at: nowMs,
    });
  }
  for (let i = 0; i < rows.length; i += 100) {
    await tablesDB.upsertRows({ databaseId: DB_ID, tableId: 'calendar_events', rows: rows.slice(i, i + 100) });
  }
  log(`[calendar] Synced ${rows.length} US macro event(s).`);
  return rows.length;
}

async function pingHealthcheck(suffix, log, body = '') {
  const url = process.env.HEALTHCHECK_URL;
  if (!url) return;
  try {
    await fetch(url.replace(/\/$/, '') + suffix, {
      method: body ? 'POST' : 'GET',
      body: body ? String(body).slice(0, 10000) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    log(`[healthcheck] ping${suffix || ' ok'}`);
  } catch (e) {
    log(`[healthcheck] ping failed: ${describeErr(e)}`);
  }
}

// Only report /fail after FAIL_STREAK_THRESHOLD consecutive failed runs; single blips go to /log
// (Healthchecks /log records the message without changing check status).
const FAIL_STREAK_THRESHOLD = 2;
async function reportHealth(tablesDB, failed, detail, log) {
  let streak = 0;
  try {
    const page = await tablesDB.listRows({
      databaseId: DB_ID, tableId: 'alert_state',
      queries: [Query.equal('state_key', 'hc_fail_streak'), Query.limit(1)], total: false,
    });
    const st = rowData((page.rows || [])[0]);
    if (st) streak = Number(st.value) || 0;
  } catch (_) {}
  streak = failed ? streak + 1 : 0;
  try {
    await tablesDB.upsertRows({
      databaseId: DB_ID, tableId: 'alert_state',
      rows: [{ $id: 'hc_fail_streak', state_key: 'hc_fail_streak', value: String(streak), updated_at: Date.now() }],
    });
  } catch (e) { log(`[healthcheck] streak save failed: ${describeErr(e)}`); }
  if (!failed) return pingHealthcheck('', log);
  const msg = `fail_streak=${streak}\n${detail}`;
  return pingHealthcheck(streak >= FAIL_STREAK_THRESHOLD ? '/fail' : '/log', log, msg);
}

export default async ({ req, res, log, error }) => {
  const endpoint = process.env.APPWRITE_FUNCTION_API_ENDPOINT || 'https://sgp.cloud.appwrite.io/v1';
  const projectId = process.env.APPWRITE_FUNCTION_PROJECT_ID || '6b1700d7003bdf45157b';
  const apiKey = req.headers['x-appwrite-key'] || process.env.APPWRITE_API_KEY || '';

  const client = new Client().setEndpoint(endpoint).setProject(projectId).setKey(apiKey);
  const tablesDB = new TablesDB(client);
  const storage = new Storage(client);

  const logs = [];
  const emit = (msg) => {
    logs.push(msg);
    log(msg);
  };

  try {
    const current4hBucket = Math.floor(Date.now() / (4 * 3600 * 1000));
    let last4hBucket = -1;
    try {
      const statePage = await tablesDB.listRows({
        databaseId: DB_ID,
        tableId: 'alert_state',
        queries: [Query.equal('state_key', 'last_full_4h_bucket'), Query.limit(1)],
        total: false,
      });
      const st = rowData((statePage.rows || [])[0]);
      if (st) last4hBucket = Number(st.value);
    } catch (_) {
      // Ignore lookup error and run full sync
    }

    let bodyObj = {};
    try {
      const raw = typeof req.bodyRaw === 'string' ? req.bodyRaw : '';
      if (raw.trim()) {
        bodyObj = JSON.parse(raw);
      }
    } catch (_) {
      // Ignore empty/non-JSON body on scheduled runs
    }

    const isDigest = req.query?.digest === '1' || bodyObj?.digest === true;
    const isFull =
      req.query?.full === '1' ||
      bodyObj?.full === true ||
      current4hBucket > last4hBucket ||
      isDigest;

    const symPage = await tablesDB.listRows({
      databaseId: DB_ID,
      tableId: 'symbols',
      queries: [Query.orderAsc('sort_order'), Query.limit(100)],
      total: false,
    });
    const symbols = (symPage.rows || []).map(rowData);
    emit(`[sync] Loaded ${symbols.length} symbols (mode=${isFull ? 'full-4h' : '1h-only'})`);

    const klineMap = {};
    for (const sym of symbols) {
      try {
        const tfData = await fetchSymbolKlines(sym, { months: 12, only1h: !isFull });
        klineMap[sym.id] = tfData;
        for (const [tf, bars] of Object.entries(tfData)) {
          if (!Array.isArray(bars) || bars.length === 0) continue;
          await uploadChartJson(storage, `${sym.id}_${tf}`, bars);
        }
        emit(`[sync] Uploaded ${sym.id}: ${Object.keys(tfData).join(',')}`);
      } catch (err) {
        emit(`[sync] WARNING ${sym.id} failed: ${describeErr(err)}`);
      }
    }

    const results = {};
    if (isFull) {
      try {
        results.calendar = await syncCalendar(tablesDB, emit);
      } catch (err) {
        emit(`[calendar] WARNING: ${describeErr(err)}`);
        results.calendar = { error: describeErr(err) };
      }
      try { results.trap = await checkTrapAlerts(tablesDB, klineMap, emit, { only1h: false }); } catch (e) { emit(`[trap] ERROR ${describeErr(e)}`); results.trap = { error: describeErr(e) }; }
      try { results.fvg = await checkFvgAlerts(tablesDB, klineMap, emit); } catch (e) { emit(`[fvg] ERROR ${describeErr(e)}`); results.fvg = { error: describeErr(e) }; }
      let btcOiMaps4h = null;
      try {
        btcOiMaps4h = await fetchAggregatedOi4h('BTC', 30);
        emit(`[va] Aggregated BTC OI buckets fetched: binance=${btcOiMaps4h.binance.size} okx=${btcOiMaps4h.okx.size} bybit=${btcOiMaps4h.bybit.size}`);
      } catch (e) {
        emit(`[va] WARNING aggregated OI fetch failed (alerts still proceed without OI tag): ${describeErr(e)}`);
      }
      try { results.va = await checkVaBreakoutAlerts(tablesDB, klineMap, emit, undefined, btcOiMaps4h); } catch (e) { emit(`[va] ERROR ${describeErr(e)}`); results.va = { error: describeErr(e) }; }
      try { results.vaTrue = await checkVaTrueBreakoutAlerts(tablesDB, klineMap, emit); } catch (e) { emit(`[va-true] ERROR ${describeErr(e)}`); results.vaTrue = { error: describeErr(e) }; }
      try { results.vaComp = await checkVaCompressionAlerts(tablesDB, klineMap, emit); } catch (e) { emit(`[va-comp] ERROR ${describeErr(e)}`); results.vaComp = { error: describeErr(e) }; }
      try { results.frvpState = await checkFrvpStateAlerts(tablesDB, klineMap, emit); } catch (e) { emit(`[frvp-state] ERROR ${describeErr(e)}`); results.frvpState = { error: describeErr(e) }; }
      await tablesDB.upsertRows({
        databaseId: DB_ID,
        tableId: 'alert_state',
        rows: [{
          $id: 'last_full_4h_bucket',
          state_key: 'last_full_4h_bucket',
          value: String(current4hBucket),
          updated_at: Date.now(),
        }],
      });
    } else {
      // 1h liquidity trap alerts disabled per user request; checkTrapAlerts({only1h:true}) is now a no-op, so skip it.
      try { results.frvpState = await checkFrvpStateAlerts(tablesDB, klineMap, emit, { tfs: ['1h'] }); } catch (e) { emit(`[frvp-state] ERROR ${describeErr(e)}`); results.frvpState = { error: describeErr(e) }; }
    }

    // 1h VA breakout alerts (2% threshold). Runs every invocation so each newly
    // closed 1h bar is checked promptly (1h-only mode in particular).
    {
      let btcOiMaps1h = null;
      try {
        btcOiMaps1h = await fetchAggregatedOi('BTC', '1h', 30);
        emit(`[va1h] Aggregated BTC OI buckets fetched: binance=${btcOiMaps1h.binance.size} okx=${btcOiMaps1h.okx.size} bybit=${btcOiMaps1h.bybit.size}`);
      } catch (e) {
        emit(`[va1h] WARNING aggregated OI fetch failed (alerts still proceed without OI tag): ${describeErr(e)}`);
      }
      try { results.va1h = await checkVaBreakoutAlerts(tablesDB, klineMap, emit, 2, btcOiMaps1h, '1h'); } catch (e) { emit(`[va1h] ERROR ${describeErr(e)}`); results.va1h = { error: describeErr(e) }; }
    }

    // Daily digest: runs once/day at UTC 00:10 via a dedicated Appwrite schedule that calls
    // this function with body {"digest": true}. Uses the latest closed 1D close price vs
    // 1h/4h/1d/1w FRVP value areas for every symbol.
    if (isDigest) {
      try { results.digest = await checkDailyDigestAlerts(tablesDB, klineMap, emit); }
      catch (e) { emit(`[digest] ERROR ${describeErr(e)}`); results.digest = { error: describeErr(e) }; }
    }

    // FVG live + retrace checks run every hour (1d/1w)
    {
      let fvgMap = klineMap;
      if (!isFull) {
        fvgMap = {};
        for (const sym of symbols) {
          try { fvgMap[sym.id] = await fetchRecentDailyWeekly(sym); }
          catch (err) { emit(`[fvg] WARNING ${sym.id} daily fetch failed: ${describeErr(err)}`); }
        }
      }
      try { results.fvgLive = await checkFvgLiveAlerts(tablesDB, fvgMap, emit); } catch (e) { emit(`[fvg-live] ERROR ${describeErr(e)}`); results.fvgLive = { error: describeErr(e) }; }
      try { results.fvgTap = await checkFvgRetraceAlerts(tablesDB, fvgMap, emit); } catch (e) { emit(`[fvg-tap] ERROR ${describeErr(e)}`); results.fvgTap = { error: describeErr(e) }; }
    }

    // FRVP snapshots run AFTER all alerts so they never delay alert delivery.
    // Failures here are logged only and do not fail the sync / healthcheck.
    {
      const snapNow = Date.now();
      let count = 0;
      for (const [symId, tfData] of Object.entries(klineMap)) {
        for (const [tf, bars] of Object.entries(tfData || {})) {
          if (!Array.isArray(bars) || bars.length === 0) continue;
          const lowerTf = FRVP_LOWER_TF[tf];
          const lowerBars = lowerTf && Array.isArray(tfData?.[lowerTf])
            ? getClosedKlines(tfData[lowerTf], lowerTf, snapNow)
            : null;
          try { count += await uploadFrvpSnapshots(storage, symId, tf, bars, lowerBars, snapNow); }
          catch (e) { emit(`[frvp-snap] WARNING ${symId}_${tf}: ${describeErr(e)}`); }
        }
      }
      emit(`[frvp-snap] Uploaded ${count} snapshot rows`);
    }

    await tablesDB.upsertRows({
      databaseId: DB_ID,
      tableId: 'alert_state',
      rows: [{
        $id: 'last_sync_ts',
        state_key: 'last_sync_ts',
        value: String(Date.now()),
        updated_at: Date.now(),
      }],
    });

    // Calendar is a non-critical external feed; its timeouts should not mark the sync as failed.
    const hadError = Object.entries(results).some(([k, r]) => k !== 'calendar' && r && typeof r === 'object' && r.error);
    const errDetail = Object.entries(results)
      .filter(([k, r]) => k !== 'calendar' && r && typeof r === 'object' && r.error)
      .map(([k, r]) => `${k}: ${r.error}`).join('\n');
    await reportHealth(tablesDB, hadError, errDetail, emit);
    return res.json({ ok: true, mode: isFull ? 'full-4h' : '1h-only', results, logs });
  } catch (err) {
    error(`[frvp-sync] Fatal error: ${err.stack || err.message}`);
    await reportHealth(tablesDB, true, `fatal: ${err.stack || describeErr(err)}`, emit);
    return res.json({ ok: false, error: describeErr(err), logs }, 500);
  }
};
