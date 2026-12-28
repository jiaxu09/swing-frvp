import { createHash } from 'crypto';
import { createRequire } from 'module';
import { Query } from 'node-appwrite';
import { detectLiquidityTraps } from './liquidity_traps.js';
import { formatNzt, formatPrice, escapeHtml } from './format.js';

const require = createRequire(import.meta.url);
const {
  FRVP_DEFAULT_SWING_SIZE,
  FRVP_DEFAULT_ROW_SIZE,
  FRVP_DEFAULT_VA_PCT,
  computeAllBarsFRVP,
} = require('./frvp.cjs');

const DB_ID = 'frvp';

const TF_STEP_MS = {
  '15m': 15 * 60 * 1000,
  '1h': 3600 * 1000,
  '4h': 4 * 3600 * 1000,
  '1d': 24 * 3600 * 1000,
  '1w': 7 * 24 * 3600 * 1000,
};

const TRAP_PARAMS = {
  '1h': { pivotLen: 7, reclaimBars: 6, zThresh: 0.4, minSweepPct: 0.009, minReclaimPct: 0.004, cooldownBars: 7 },
  '4h': { pivotLen: 5, reclaimBars: 6, zThresh: -10, minSweepPct: 0.006, minReclaimPct: 0.003, cooldownBars: 5 },
  '1d': { pivotLen: 5, reclaimBars: 6, zThresh: -10, minSweepPct: 0.015, minReclaimPct: 0.0075, cooldownBars: 5 },
  '1w': { pivotLen: 3, reclaimBars: 6, zThresh: -10, minSweepPct: 0.02, minReclaimPct: 0.01, cooldownBars: 3 },
};

const TRAP_MAX_CATCHUP_MS = {
  '1h': 7 * 24 * 3600 * 1000,
  '4h': 14 * 24 * 3600 * 1000,
  '1d': 30 * 24 * 3600 * 1000,
  '1w': 60 * 24 * 3600 * 1000,
};

const FVG_MAX_CATCHUP_MS = {
  '1d': 30 * 24 * 3600 * 1000,
  '1w': 60 * 24 * 3600 * 1000,
};

const VA_MAX_CATCHUP_MS = 14 * 24 * 3600 * 1000;
const VA_DEFAULT_PCT_THRESHOLD = 3.5;
const VA_1H_MAX_CATCHUP_MS = 4 * 3600 * 1000; // 1h breakout check: only catch up within the last 4 bars
const VOLUME_SMA_LEN = 20;

function rowData(row) {
  if (!row) return null;
  return row.data && typeof row.data === 'object' ? row.data : row;
}

export function getClosedKlines(klines, tf, nowMs) {
  const step = TF_STEP_MS[tf];
  return (klines || []).filter((k) => {
    const endMs = tf === '1w' ? k.time + 7 * 24 * 3600 * 1000 - 1 : k.close_time != null ? k.close_time : k.time + step - 1;
    return endMs <= nowMs;
  });
}

// Network-level errors (`fetch failed`, timeouts, ECONNRESET) and 5xx are retried with backoff.
export function describeErr(e) {
  if (!e) return 'unknown error';
  const c = e.cause;
  const cause = c ? ` (cause: ${c.code || c.name || ''} ${c.message || ''})`.replace(/\s+\)/, ')') : '';
  return `${e.message || e}${cause}`;
}

const ALERT_PREFIX = '[FRVP Alert]';
let _mailTransporter;
function getMailTransporter() {
  if (_mailTransporter) return _mailTransporter;
  const nodemailer = require('nodemailer');
  _mailTransporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_PASSWORD },
  });
  return _mailTransporter;
}

// Sends an alert email via Gmail SMTP (replaces the old Telegram delivery).
// `kind` is a short category label used to build a consistent subject prefix,
// e.g. "[FRVP Alert] 诱多诱空信号 - BTC | 4h 诱多 (BULL_TRAP)".
async function sendTelegram({ subject, text }, kind = '') {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_PASSWORD;
  const to = process.env.TARGET_USER;
  if (!user || !pass || !to) {
    return { ok: false, status: 0, error: 'GMAIL_USER, GMAIL_PASSWORD or TARGET_USER not configured' };
  }
  const fullSubject = `${ALERT_PREFIX}${kind ? ` ${kind} - ` : ' '}${subject || ''}`.trim();
  try {
    const transporter = getMailTransporter();
    await transporter.sendMail({ from: user, to, subject: fullSubject, text: text || '' });
    return { ok: true, status: 200 };
  } catch (e) {
    return { ok: false, status: 0, error: describeErr(e) };
  }
}

async function loadStateMap(tablesDB, prefix) {
  const map = new Map();
  let cursor;
  do {
    const queries = [Query.startsWith('state_key', prefix), Query.limit(100)];
    if (cursor) queries.push(Query.cursorAfter(cursor));
    const page = await tablesDB.listRows({ databaseId: DB_ID, tableId: 'alert_state', queries, total: false });
    const rows = page.rows || [];
    for (const r of rows) {
      const d = rowData(r);
      map.set(d.state_key, d.value);
    }
    cursor = rows.length === 100 ? rows[rows.length - 1].$id : undefined;
  } while (cursor);
  return map;
}

async function upsertStateRows(tablesDB, entries, nowMs) {
  if (!entries.length) return;
  const rows = entries.map(([stateKey, value]) => ({
    $id: stateKey.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 36),
    state_key: stateKey,
    value: String(value),
    updated_at: nowMs,
  }));
  for (let i = 0; i < rows.length; i += 100) {
    await tablesDB.upsertRows({ databaseId: DB_ID, tableId: 'alert_state', rows: rows.slice(i, i + 100) });
  }
}

async function hasAlertSent(tablesDB, alertKey) {
  const page = await tablesDB.listRows({
    databaseId: DB_ID,
    tableId: 'alerts',
    queries: [Query.equal('alert_key', alertKey), Query.limit(1)],
    total: false,
  });
  return (page.rows || []).length > 0;
}

async function recordAlerts(tablesDB, records) {
  if (!records.length) return;
  const rows = records.map((r) => ({
    $id: 'al_' + createHash('sha1').update(r.alert_key).digest('hex').slice(0, 33),
    alert_key: r.alert_key,
    kind: r.kind,
    symbol: r.symbol,
    tf: r.tf,
    type: r.type,
    label: r.label,
    detail: r.detail,
    sentAt: r.sentAt,
  }));
  for (let i = 0; i < rows.length; i += 100) {
    await tablesDB.upsertRows({ databaseId: DB_ID, tableId: 'alerts', rows: rows.slice(i, i + 100) });
  }
}

/* ---------------- 1. Liquidity Trap Alerts ---------------- */

function buildTrapEmail(alerts, nowMs) {
  const summaryTags = [...new Set(alerts.map((a) => `${a.symbol} ${a.tf}`))].slice(0, 4).join(', ');
  const more = alerts.length > 4 ? ` 等${alerts.length}条` : '';
  const subject = `检测到 ${alerts.length} 个新信号 (${summaryTags}${more})`;

  const lines = ['触发模式: 定时自动检测 (Appwrite Function)', `检测时间: ${formatNzt(nowMs)}`, `新信号数: ${alerts.length}`, ''];
  for (const a of alerts) {
    const t = a.trap;
    const cnType = t.type === 'BULL_TRAP' ? '诱多 (BULL_TRAP)' : '诱空 (BEAR_TRAP)';
    const sweepPct = (((t.sweepExtreme - t.levelPrice) / t.levelPrice) * 100).toFixed(2);
    lines.push(
      `• [${a.symbol} | ${a.tf}] ${cnType}`,
      `  关键摆动位: ${formatPrice(t.levelPrice)} (${formatNzt(t.levelTime)})`,
      `  扫损极值:   ${formatPrice(t.sweepExtreme)} (${sweepPct > 0 ? '+' : ''}${sweepPct}%, ${formatNzt(t.sweepTime)})`,
      `  收回确认:   ${formatPrice(t.reclaimClose)} (${formatNzt(t.reclaimTime)}, ${t.note})`,
      ''
    );
  }

  const rowsHtml = alerts.map((a) => {
    const t = a.trap;
    const isBull = t.type === 'BULL_TRAP';
    const badgeColor = isBull ? '#d97706' : '#0891b2';
    const cnType = isBull ? '诱多 (BULL_TRAP)' : '诱空 (BEAR_TRAP)';
    const sweepPct = (((t.sweepExtreme - t.levelPrice) / t.levelPrice) * 100).toFixed(2);
    return `<tr>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(a.symbol)}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(a.tf)}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><span style="color:${badgeColor};font-weight:bold;">${escapeHtml(cnType)}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(formatPrice(t.levelPrice))}<br><span style="color:#6b7280;font-size:12px;">${escapeHtml(formatNzt(t.levelTime))}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(formatPrice(t.sweepExtreme))} (${sweepPct > 0 ? '+' : ''}${sweepPct}%)<br><span style="color:#6b7280;font-size:12px;">${escapeHtml(formatNzt(t.sweepTime))}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(formatPrice(t.reclaimClose))}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(formatNzt(t.reclaimTime))} (${escapeHtml(t.note)})</span></td>
    </tr>`;
  }).join('');

  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111827;max-width:760px;">
    <h2 style="margin:0 0 8px;">[FRVP 诱多/诱空信号] 发现 ${alerts.length} 个新信号</h2>
    <p style="margin:0 0 14px;color:#4b5563;font-size:14px;">触发模式: <b>定时自动检测 (Appwrite Function)</b> · 检测时间: ${escapeHtml(formatNzt(nowMs))}</p>
    <table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #e5e7eb;">
      <thead><tr style="background:#f9fafb;text-align:left;">
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">标的/周期</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">信号类型</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">关键摆动位</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">扫损极值</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">收回确认</th>
      </tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>`;

  return { subject, text: lines.join('\n'), html };
}

export async function checkTrapAlerts(tablesDB, klineMap, log, { only1h = false } = {}) {
  const nowMs = Date.now();
  const stateMap = await loadStateMap(tablesDB, 'trap_state:');
  const pendingAlerts = [];
  const seedUpdates = [];
  const baselineUpdates = [];

  for (const [symbolId, tfObj] of Object.entries(klineMap)) {
    // 1h liquidity trap (诱多/诱空) signals disabled per user request; keep 4h/1d/1w only (skip 15m intrabar feed).
    const tfs = (only1h ? ['1h'] : Object.keys(tfObj)).filter((tf) => tf !== '1h' && TRAP_PARAMS[tf] && TRAP_MAX_CATCHUP_MS[tf]);
    for (const tf of tfs) {
      const rawKlines = tfObj[tf];
      if (!rawKlines) continue;
      const closedKlines = getClosedKlines(rawKlines, tf, nowMs);
      if (closedKlines.length < 15) continue;

      const traps = detectLiquidityTraps(closedKlines, TRAP_PARAMS[tf]);
      const stateKey = `trap_state:${symbolId}:${tf}`;
      const existing = stateMap.get(stateKey);
      const latestClosedBarTime = closedKlines[closedKlines.length - 1].time;
      const maxReclaimTime = traps.length > 0 ? traps[traps.length - 1].reclaimTime : 0;

      if (existing == null) {
        const baseline = Math.max(latestClosedBarTime, maxReclaimTime);
        seedUpdates.push([stateKey, baseline]);
        log(`[trap-check] Seeded baseline ${stateKey} @ ${formatNzt(baseline)}`);
        continue;
      }

      const baselineTime = Number(existing) || 0;
      const minAllowedTime = Math.max(baselineTime, nowMs - TRAP_MAX_CATCHUP_MS[tf]);
      for (const t of traps) {
        if (t.reclaimTime <= minAllowedTime) continue;
        const key = `trap:${symbolId}:${tf}:${t.type}:${t.reclaimTime}:${Math.round(t.levelPrice * 100)}`;
        if (await hasAlertSent(tablesDB, key)) continue;
        pendingAlerts.push({ symbol: symbolId, tf, trap: t, key });
      }
      baselineUpdates.push([stateKey, Math.max(baselineTime, latestClosedBarTime, maxReclaimTime)]);
    }
  }

  await upsertStateRows(tablesDB, seedUpdates, nowMs);

  if (pendingAlerts.length === 0) {
    await upsertStateRows(tablesDB, baselineUpdates, nowMs);
    log('[trap-check] No new trap signals.');
    return { sent: 0 };
  }

  pendingAlerts.sort((a, b) => a.trap.reclaimTime - b.trap.reclaimTime);
  const delivery = await sendTelegram(buildTrapEmail(pendingAlerts, nowMs), '诱多诱空信号');
  if (!delivery.ok) {
    log(`[trap-check] Telegram delivery failed: ${delivery.status} ${delivery.error || ''}`);
    return { sent: 0, error: delivery.error };
  }

  await recordAlerts(
    tablesDB,
    pendingAlerts.map((a) => ({
      alert_key: a.key,
      kind: 'TRAP',
      symbol: a.symbol,
      tf: a.tf,
      type: a.trap.type,
      label: a.trap.type === 'BULL_TRAP' ? '诱多陷阱' : '诱空陷阱',
      detail: `关键摆动位 ${formatPrice(a.trap.levelPrice)}`,
      sentAt: nowMs,
    }))
  );
  await upsertStateRows(tablesDB, baselineUpdates, nowMs);
  log(`[trap-check] Sent Telegram message with ${pendingAlerts.length} alert(s).`);
  return { sent: pendingAlerts.length };
}

/* ---------------- 2. Candle + FVG Alerts ---------------- */

function detectFvgOnLastCandle(klines) {
  const n = klines.length;
  if (n < 3) return null;
  const i = n - 1;
  const left = klines[i - 2];
  const right = klines[i];
  if (right.low > left.high) {
    return { type: 'BULLISH_FVG', gapLow: left.high, gapHigh: right.low, leftTime: left.time, rightTime: right.time };
  }
  if (right.high < left.low) {
    return { type: 'BEARISH_FVG', gapLow: right.high, gapHigh: left.low, leftTime: left.time, rightTime: right.time };
  }
  return null;
}

function candleDirection(k) {
  if (k.close > k.open) return { cn: '阳线', en: 'BULLISH' };
  if (k.close < k.open) return { cn: '阴线', en: 'BEARISH' };
  return { cn: '十字线', en: 'FLAT' };
}

function buildFvgEmail(alerts, nowMs) {
  const summaryTags = [...new Set(alerts.map((a) => `${a.symbol} ${a.tf}`))].slice(0, 4).join(', ');
  const more = alerts.length > 4 ? ` 等${alerts.length}条` : '';
  const prefix = '✅ FVG 已收盘确认';
  const subject = `${prefix} 检测到 ${alerts.length} 个新信号 (${summaryTags}${more})`;

  const lines = ['触发模式: 定时自动检测 (Appwrite Function)', `检测时间: ${formatNzt(nowMs)}`, `新信号数: ${alerts.length}`, ''];
  for (const a of alerts) {
    const f = a.fvg;
    const cnType = f.type === 'BULLISH_FVG' ? '向上缺口 (Bullish FVG)' : '向下缺口 (Bearish FVG)';
    lines.push(
      `• [${a.symbol} | ${a.tf}] 收盘${a.candle.cn} + ${cnType}`,
      `  收盘K线:   O=${formatPrice(a.close.open)} H=${formatPrice(a.close.high)} L=${formatPrice(a.close.low)} C=${formatPrice(a.close.close)} (${formatNzt(f.rightTime)})`,
      `  FVG 区间:  ${formatPrice(f.gapLow)} ~ ${formatPrice(f.gapHigh)}`,
      ''
    );
  }

  const rowsHtml = alerts.map((a) => {
    const f = a.fvg;
    const isBull = f.type === 'BULLISH_FVG';
    const badgeColor = isBull ? '#16a34a' : '#dc2626';
    const cnType = isBull ? '向上缺口 (Bullish FVG)' : '向下缺口 (Bearish FVG)';
    const candleColor = a.candle.en === 'BULLISH' ? '#16a34a' : a.candle.en === 'BEARISH' ? '#dc2626' : '#6b7280';
    return `<tr>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(a.symbol)}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(a.tf)}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><span style="color:${candleColor};font-weight:bold;">${escapeHtml(a.candle.cn)}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><span style="color:${badgeColor};font-weight:bold;">${escapeHtml(cnType)}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(formatPrice(f.gapLow))} ~ ${escapeHtml(formatPrice(f.gapHigh))}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(formatPrice(a.close.close))}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(formatNzt(f.rightTime))}</span></td>
    </tr>`;
  }).join('');

  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111827;max-width:760px;">
    <h2 style="margin:0 0 8px;">${escapeHtml(prefix)} 发现 ${alerts.length} 个新信号</h2>
    <p style="margin:0 0 14px;color:#4b5563;font-size:14px;">触发模式: <b>定时自动检测 (Appwrite Function)</b> · 检测时间: ${escapeHtml(formatNzt(nowMs))}</p>
    <table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #e5e7eb;">
      <thead><tr style="background:#f9fafb;text-align:left;">
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">标的/周期</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">收盘K线</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">FVG 类型</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">缺口区间</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">收盘价</th>
      </tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>`;

  return { subject, text: lines.join('\n'), html };
}

export async function checkFvgAlerts(tablesDB, klineMap, log) {
  const nowMs = Date.now();
  const stateMap = await loadStateMap(tablesDB, 'fvg_state:');
  const pendingAlerts = [];
  const seedUpdates = [];
  const baselineUpdates = [];

  for (const [symbolId, tfObj] of Object.entries(klineMap)) {
    for (const tf of ['1d', '1w']) {
      const rawKlines = tfObj[tf];
      if (!rawKlines) continue;
      const closedKlines = getClosedKlines(rawKlines, tf, nowMs);
      if (closedKlines.length < 3) continue;

      const fvg = detectFvgOnLastCandle(closedKlines);
      const latestClosed = closedKlines[closedKlines.length - 1];
      const stateKey = `fvg_state:${symbolId}:${tf}`;
      const existing = stateMap.get(stateKey);
      const latestClosedBarTime = latestClosed.time;

      if (existing == null) {
        seedUpdates.push([stateKey, latestClosedBarTime]);
        log(`[fvg-check] Seeded baseline ${stateKey} @ ${formatNzt(latestClosedBarTime)}`);
        continue;
      }

      const baselineTime = Number(existing) || 0;
      const minAllowedTime = Math.max(baselineTime, nowMs - FVG_MAX_CATCHUP_MS[tf]);
      if (fvg && fvg.rightTime > minAllowedTime) {
        const key = `fvg:${symbolId}:${tf}:${fvg.type}:${fvg.rightTime}:${Math.round(fvg.gapLow * 100)}:${Math.round(fvg.gapHigh * 100)}`;
        if (!(await hasAlertSent(tablesDB, key))) {
          pendingAlerts.push({ symbol: symbolId, tf, fvg, candle: candleDirection(latestClosed), close: latestClosed, key });
        }
      }
      baselineUpdates.push([stateKey, Math.max(baselineTime, latestClosedBarTime)]);
    }
  }

  await upsertStateRows(tablesDB, seedUpdates, nowMs);

  if (pendingAlerts.length === 0) {
    await upsertStateRows(tablesDB, baselineUpdates, nowMs);
    log('[fvg-check] No new FVG signals.');
    return { sent: 0 };
  }

  pendingAlerts.sort((a, b) => a.fvg.rightTime - b.fvg.rightTime);
  const delivery = await sendTelegram(buildFvgEmail(pendingAlerts, nowMs), 'K线FVG信号');
  if (!delivery.ok) {
    log(`[fvg-check] Telegram delivery failed: ${delivery.status} ${delivery.error || ''}`);
    return { sent: 0, error: delivery.error };
  }

  await recordAlerts(
    tablesDB,
    pendingAlerts.map((a) => ({
      alert_key: a.key,
      kind: 'FVG',
      symbol: a.symbol,
      tf: a.tf,
      type: a.fvg.type,
      label: a.fvg.type === 'BULLISH_FVG' ? '看涨FVG' : '看跌FVG',
      detail: `缺口 ${formatPrice(a.fvg.gapLow)} - ${formatPrice(a.fvg.gapHigh)}`,
      sentAt: nowMs,
    }))
  );
  await upsertStateRows(tablesDB, baselineUpdates, nowMs);
  log(`[fvg-check] Sent Telegram message with ${pendingAlerts.length} alert(s).`);
  return { sent: pendingAlerts.length };
}

/* ---------------- 3. VA Breakout Alerts ---------------- */

function detectVaBreakout(kline, frvpSnap, pctThreshold) {
  if (!frvpSnap || frvpSnap.vah == null || frvpSnap.val == null) return null;
  const { open, close } = kline;
  const pctMove = ((close - open) / open) * 100;
  if (pctMove > pctThreshold && open <= frvpSnap.vah && close > frvpSnap.vah) {
    return { type: 'VAH_BREAK_UP', pctMove, level: frvpSnap.vah };
  }
  if (pctMove < -pctThreshold && open >= frvpSnap.val && close < frvpSnap.val) {
    return { type: 'VAL_BREAK_DOWN', pctMove, level: frvpSnap.val };
  }
  return null;
}

function detectVolumeVaBreakout(closedKlines, idx, frvpSnap) {
  if (!frvpSnap || frvpSnap.vah == null || frvpSnap.val == null) return null;
  if (idx < VOLUME_SMA_LEN) return null;
  const kline = closedKlines[idx];
  const { open, close, volume } = kline;
  if (volume == null) return null;
  let volSum = 0;
  for (let i = idx - VOLUME_SMA_LEN; i < idx; i++) {
    const v = closedKlines[i].volume;
    if (v == null) return null;
    volSum += v;
  }
  const avgVol = volSum / VOLUME_SMA_LEN;
  if (!(avgVol > 0) || volume <= avgVol) return null;
  const pctMove = ((close - open) / open) * 100;
  const volRatio = volume / avgVol;
  if (close > open && open <= frvpSnap.vah && close > frvpSnap.vah) {
    return { type: 'VOL_VAH_BREAK_UP', pctMove, level: frvpSnap.vah, volRatio };
  }
  if (close < open && open >= frvpSnap.val && close < frvpSnap.val) {
    return { type: 'VOL_VAL_BREAK_DOWN', pctMove, level: frvpSnap.val, volRatio };
  }
  return null;
}

function buildVaEmail(alerts, nowMs) {
  const summaryTags = [...new Set(alerts.map((a) => `${a.symbol} ${a.tf}`))].slice(0, 4).join(', ');
  const tfLabel = [...new Set(alerts.map((a) => a.tf))].map((x) => x.toUpperCase()).join('/');
  const more = alerts.length > 4 ? ` 等${alerts.length}条` : '';
  const subject = `检测到 ${alerts.length} 个新信号 (${summaryTags}${more})`;

  const describe = (b) => {
    if (b.type === 'VAH_BREAK_UP') return { cn: '大阳线收盘站上 VAH (VAH_BREAK_UP)', color: '#16a34a' };
    if (b.type === 'VAL_BREAK_DOWN') return { cn: '大阴线收盘跌破 VAL (VAL_BREAK_DOWN)', color: '#dc2626' };
    if (b.type === 'VOL_VAH_BREAK_UP') return { cn: '放量突破 VAH (VOL_VAH_BREAK_UP)', color: '#16a34a' };
    return { cn: '放量跌破 VAL (VOL_VAL_BREAK_DOWN)', color: '#dc2626' };
  };

  const lines = ['触发模式: 定时自动检测 (Appwrite Function)', `检测时间: ${formatNzt(nowMs)}`, `新信号数: ${alerts.length}`, ''];
  for (const a of alerts) {
    const b = a.breakout;
    const d = describe(b);
    const levelName = b.type.includes('VAH') ? 'VAH' : 'VAL';
    const volText = b.volRatio != null ? `  放量倍数: ${b.volRatio.toFixed(2)}x (vs 20bar均量)\n` : '';
    const oiTag = b.oiExchangeCount != null ? ` · ${b.oiExchangeCount}/3所` : '';
    const oiText = b.oiDirection
      ? `  聚合OI(Binance+OKX+Bybit): ${b.oiDirection === 'up' ? '增加 ⬆' : '减少 ⬇'} (${b.oiPctChange > 0 ? '+' : ''}${b.oiPctChange.toFixed(2)}%${oiTag})\n`
      : '';
    lines.push(
      `• [${a.symbol} | ${a.tf}] ${d.cn}`,
      `  ${a.tf.toUpperCase()} K线:   O=${formatPrice(a.kline.open)} C=${formatPrice(a.kline.close)} (${b.pctMove > 0 ? '+' : ''}${b.pctMove.toFixed(2)}%)`,
      `  ${levelName} 水平: ${formatPrice(b.level)} (${formatNzt(a.kline.time)})`,
      volText,
      oiText,
    );
  }

  const rowsHtml = alerts.map((a) => {
    const b = a.breakout;
    const d = describe(b);
    const levelName = b.type.includes('VAH') ? 'VAH' : 'VAL';
    const volCell = b.volRatio != null ? `${b.volRatio.toFixed(2)}x` : '-';
    const oiTag = b.oiExchangeCount != null ? ` · ${b.oiExchangeCount}/3所` : '';
    const oiCell = b.oiDirection != null ? `${b.oiDirection === 'up' ? '增加 ⬆' : '减少 ⬇'} (${b.oiPctChange > 0 ? '+' : ''}${b.oiPctChange.toFixed(2)}%${oiTag})` : '-';
    return `<tr>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(a.symbol)}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(a.tf)}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><span style="color:${d.color};font-weight:bold;">${escapeHtml(d.cn)}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><span style="color:${d.color};font-weight:bold;">${b.pctMove > 0 ? '+' : ''}${b.pctMove.toFixed(2)}%</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${levelName} = ${escapeHtml(formatPrice(b.level))}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(volCell)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(oiCell)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(formatPrice(a.kline.close))}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(formatNzt(a.kline.time))}</span></td>
    </tr>`;
  }).join('');

  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111827;max-width:760px;">
    <h2 style="margin:0 0 8px;">[FRVP ${escapeHtml(tfLabel)} Value Area 突破信号] 发现 ${alerts.length} 个新信号</h2>
    <p style="margin:0 0 14px;color:#4b5563;font-size:14px;">触发模式: <b>定时自动检测 (Appwrite Function)</b> · 检测时间: ${escapeHtml(formatNzt(nowMs))}</p>
    <table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #e5e7eb;">
      <thead><tr style="background:#f9fafb;text-align:left;">
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">标的/周期</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">信号类型</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">涨跌幅</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">突破水平</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">量能</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">聚合OI</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">收盘价</th>
      </tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>`;

  return { subject, text: lines.join('\n'), html };
}

// Computes the coin-denominated (BTC) aggregated OI change during the kline
// [barTimeMs, barTimeMs + stepMs). All three exchange maps (from
// fetchAggregatedOi) store point-in-time BTC OI snapshots at exact UTC
// boundaries, so start = exMap.get(barTimeMs) and end = exMap.get(barTimeMs + stepMs).
// Only exchanges that have both start and end snapshots are included in the
// summed totals, giving a true size-weighted aggregated OI % change without
// letting a missing exchange skew the result.
// Silently no-ops when no exchange has both boundaries, so OI is purely
// informational and never blocks an alert.
function attachOiInfo(breakout, oiMaps, barTimeMs, stepMs = 4 * 3600 * 1000) {
  if (!oiMaps || typeof oiMaps !== 'object') return;
  const endBarTimeMs = barTimeMs + stepMs;
  let totalStart = 0;
  let totalEnd = 0;
  let count = 0;
  for (const exMap of [oiMaps.binance, oiMaps.okx, oiMaps.bybit]) {
    if (!(exMap instanceof Map)) continue;
    const startOi = exMap.get(barTimeMs);
    const endOi = exMap.get(endBarTimeMs);
    if (startOi > 0 && endOi > 0) {
      totalStart += startOi;
      totalEnd += endOi;
      count++;
    }
  }
  if (count === 0 || !(totalStart > 0)) return;
  const pct = ((totalEnd - totalStart) / totalStart) * 100;
  breakout.oiDirection = pct >= 0 ? 'up' : 'down';
  breakout.oiPctChange = pct;
  breakout.oiExchangeCount = count;
}

export async function checkVaBreakoutAlerts(tablesDB, klineMap, log, pctThreshold = VA_DEFAULT_PCT_THRESHOLD, oiMaps = null, tf = '4h') {
  const nowMs = Date.now();
  const stateMap = await loadStateMap(tablesDB, 'va_state:');
  const pendingAlerts = [];
  const seedUpdates = [];
  const baselineUpdates = [];
  const catchupMs = tf === '1h' ? VA_1H_MAX_CATCHUP_MS : VA_MAX_CATCHUP_MS;

  for (const [symbolId, tfObj] of Object.entries(klineMap)) {
    const rawBars = tfObj[tf];
    if (!rawBars) continue;
    const closedKlines = getClosedKlines(rawBars, tf, nowMs);
    if (closedKlines.length < 1) continue;

    const latestIdx = closedKlines.length - 1;
    const latestClosed = closedKlines[latestIdx];
    const stateKey = `va_state:${symbolId}:${tf}`;
    const existing = stateMap.get(stateKey);
    const latestClosedBarTime = latestClosed.time;

    if (existing == null) {
      seedUpdates.push([stateKey, latestClosedBarTime]);
      log(`[va-check] Seeded baseline ${stateKey} @ ${formatNzt(latestClosedBarTime)}`);
      continue;
    }

    const baselineTime = Number(existing) || 0;
    const minAllowedTime = Math.max(baselineTime, nowMs - catchupMs);
    if (latestClosedBarTime > minAllowedTime) {
      const frvpSnaps = computeAllBarsFRVP(closedKlines, {
        swingSize: FRVP_DEFAULT_SWING_SIZE,
        rowSize: FRVP_DEFAULT_ROW_SIZE,
        valueAreaPct: FRVP_DEFAULT_VA_PCT,
        lowerKlines: getFrvpLowerKlines(tfObj, tf, nowMs),
      });
      const frvpSnap = frvpSnaps.find((s) => s.time === latestClosedBarTime) || frvpSnaps[frvpSnaps.length - 1];
      for (const b of [detectVaBreakout(latestClosed, frvpSnap, pctThreshold), detectVolumeVaBreakout(closedKlines, latestIdx, frvpSnap)]) {
        if (!b) continue;
        if (symbolId === 'BTC' && oiMaps) {
          attachOiInfo(b, oiMaps, latestClosedBarTime, tf === '1h' ? 3600 * 1000 : 4 * 3600 * 1000);
        }
        const key = `va:${symbolId}:${tf}:${b.type}:${latestClosedBarTime}:${Math.round(b.level * 100)}`;
        if (!(await hasAlertSent(tablesDB, key))) {
          pendingAlerts.push({ symbol: symbolId, tf, kline: latestClosed, breakout: b, key });
        }
      }
    }
    baselineUpdates.push([stateKey, Math.max(baselineTime, latestClosedBarTime)]);
  }

  await upsertStateRows(tablesDB, seedUpdates, nowMs);

  if (pendingAlerts.length === 0) {
    await upsertStateRows(tablesDB, baselineUpdates, nowMs);
    log(`[va-check] No new ${tf} VA breakout signals.`);
    return { sent: 0 };
  }

  pendingAlerts.sort((a, b) => a.kline.time - b.kline.time);
  const delivery = await sendTelegram(buildVaEmail(pendingAlerts, nowMs), 'VA突破信号');
  if (!delivery.ok) {
    log(`[va-check] Telegram delivery failed: ${delivery.status} ${delivery.error || ''}`);
    return { sent: 0, error: delivery.error };
  }

  await recordAlerts(
    tablesDB,
    pendingAlerts.map((a) => ({
      alert_key: a.key,
      kind: 'VA_BREAKOUT',
      symbol: a.symbol,
      tf: a.tf,
      type: a.breakout.type,
      label: a.breakout.type === 'VAH_BREAK_UP' ? '大阳线收盘站上 VAH'
        : a.breakout.type === 'VOL_VAH_BREAK_UP' ? '放量突破 VAH'
          : a.breakout.type === 'VOL_VAL_BREAK_DOWN' ? '放量跌破 VAL' : '大阴线收盘跌破 VAL',
      detail: `${a.breakout.pctMove > 0 ? '+' : ''}${a.breakout.pctMove.toFixed(2)}% · 水平 ${formatPrice(a.breakout.level)}`,
      sentAt: nowMs,
    }))
  );
  await upsertStateRows(tablesDB, baselineUpdates, nowMs);
  log(`[va-check] Sent Telegram message with ${pendingAlerts.length} alert(s).`);
  return { sent: pendingAlerts.length };
}

/* ---------------- 4. FRVP Swing / Zone State Alerts ---------------- */

const { computeSwingFRVP: _computeSwingFRVP } = require('./frvp.cjs');
export const FRVP_LOWER_TF = { '1h': null, '4h': '1h', '1d': '4h', '1w': '1d' };

// Prefer 15m intrabar klines for 4h FRVP when available (BTC), else fall back to FRVP_LOWER_TF.
export function getFrvpLowerKlines(tfObj, tf, nowMs) {
  if (tf === '4h' && Array.isArray(tfObj?.['15m']) && tfObj['15m'].length > 0) {
    const k15m = getClosedKlines(tfObj['15m'], '15m', nowMs);
    if (k15m.length > 0) return k15m;
  }
  const lowerTf = FRVP_LOWER_TF[tf];
  if (!lowerTf || !Array.isArray(tfObj?.[lowerTf])) return null;
  const bars = getClosedKlines(tfObj[lowerTf], lowerTf, nowMs);
  return bars.length > 0 ? bars : null;
}
const ZONE_LABEL = { ABOVE: '价格 > VAH', INSIDE: '价格在 VA 内', BELOW: '价格 < VAL' };
const ZONE_EMOJI = { ABOVE: '🟢', INSIDE: '🟡', BELOW: '🔴' };

function frvpZone(close, f) {
  if (close > f.vah) return 'ABOVE';
  if (close < f.val) return 'BELOW';
  return 'INSIDE';
}

function zoneTransitionText(from, to) {
  if (from === 'INSIDE' && to === 'ABOVE') return '上破 VAH';
  if (from === 'INSIDE' && to === 'BELOW') return '跌破 VAL';
  if (from === 'ABOVE' && to === 'INSIDE') return '跌回 VA';
  if (from === 'BELOW' && to === 'INSIDE') return '涨回 VA';
  if (from === 'BELOW' && to === 'ABOVE') return '从 VAL 下方直接站上 VAH';
  if (from === 'ABOVE' && to === 'BELOW') return '从 VAH 上方直接跌破 VAL';
  return `${from}→${to}`;
}

const r2 = (v) => Math.round(Number(v) * 100) / 100;

export async function checkFrvpStateAlerts(tablesDB, klineMap, log, { tfs = ['1h', '4h', '1d', '1w'] } = {}) {
  const nowMs = Date.now();
  const stateMap = await loadStateMap(tablesDB, 'frvp_state:');
  const bySymbol = new Map();
  const stateUpdates = [];
  const records = [];

  for (const [symbolId, tfObj] of Object.entries(klineMap)) {
    for (const tf of tfs) {
      const raw = tfObj[tf];
      if (!Array.isArray(raw) || raw.length < 60) continue;
      const closed = getClosedKlines(raw, tf, nowMs);
      if (closed.length < 60) continue;
      const lower = getFrvpLowerKlines(tfObj, tf, nowMs);
      let f;
      try {
        f = _computeSwingFRVP(closed, {
          swingSize: FRVP_DEFAULT_SWING_SIZE, rowSize: FRVP_DEFAULT_ROW_SIZE,
          valueAreaPct: FRVP_DEFAULT_VA_PCT, lowerKlines: lower,
        });
      } catch (e) { log(`[frvp-state] ${symbolId} ${tf} compute failed: ${e.message}`); continue; }
      if (!f || f.vah == null || f.val == null) continue;

      const last = closed[closed.length - 1];
      const cur = { h: r2(f.top), l: r2(f.bottom), z: frvpZone(last.close, f), t: last.time };
      const stateKey = `frvp_state:${symbolId}:${tf}`;
      const prevRaw = stateMap.get(stateKey);
      stateUpdates.push([stateKey, JSON.stringify(cur)]);
      if (prevRaw == null) { log(`[frvp-state] Seeded ${stateKey}`); continue; }
      let prev; try { prev = JSON.parse(prevRaw); } catch (_) { continue; }
      if (prev.t != null && cur.t <= prev.t) continue; // no new closed bar

      const events = [];
      if (prev.h !== cur.h) events.push({ type: 'SWING_HIGH', short: `${tf} 新 Swing High`, detail: `Swing High ${formatPrice(prev.h)} → ${formatPrice(cur.h)}` });
      if (prev.l !== cur.l) events.push({ type: 'SWING_LOW', short: `${tf} 新 Swing Low`, detail: `Swing Low ${formatPrice(prev.l)} → ${formatPrice(cur.l)}` });
      // VA zone-change alerts only for 4h and above (1h was too noisy)
      if (tf !== '1h' && prev.z !== cur.z) events.push({ type: `ZONE_${cur.z}`, short: `${tf} ${zoneTransitionText(prev.z, cur.z)}`, detail: `${ZONE_EMOJI[cur.z]} ${ZONE_LABEL[prev.z]} → ${ZONE_LABEL[cur.z]}` });
      if (!events.length) continue;

      if (!bySymbol.has(symbolId)) bySymbol.set(symbolId, []);
      bySymbol.get(symbolId).push({ tf, f, last, events });
      for (const ev of events) {
        records.push({
          alert_key: `frvp:${symbolId}:${tf}:${ev.type}:${cur.t}`, kind: 'FRVP_STATE', symbol: symbolId, tf,
          type: ev.type, label: ev.short, detail: ev.detail, sentAt: nowMs,
        });
      }
    }
  }

  let sent = 0;
  for (const [symbolId, items] of bySymbol) {
    const subject = `🔔 ${symbolId}｜` + items.flatMap((it) => it.events.map((e) => e.short)).join(' · ');
    const lines = [];
    for (const it of items) {
      lines.push(`【${it.tf}】收盘 ${formatPrice(it.last.close)} @ ${formatNzt(it.last.time)}`);
      for (const e of it.events) lines.push(`• ${e.detail}`);
      lines.push(`H ${formatPrice(it.f.top)} | VAH ${formatPrice(it.f.vah)} | POC ${formatPrice(it.f.poc)} | VAL ${formatPrice(it.f.val)} | L ${formatPrice(it.f.bottom)}`);
      lines.push('');
    }
    const delivery = await sendTelegram({ subject, text: lines.join('\n').trim() }, '摆动区域状态');
    if (!delivery.ok) {
      log(`[frvp-state] Email delivery failed for ${symbolId}: ${delivery.status} ${delivery.error || ''}`);
      // keep old state for this symbol so it retries next run
      for (let i = stateUpdates.length - 1; i >= 0; i--) if (stateUpdates[i][0].startsWith(`frvp_state:${symbolId}:`)) stateUpdates.splice(i, 1);
      for (let i = records.length - 1; i >= 0; i--) if (records[i].symbol === symbolId) records.splice(i, 1);
      continue;
    }
    sent++;
  }

  await recordAlerts(tablesDB, records);
  await upsertStateRows(tablesDB, stateUpdates, nowMs);
  log(sent ? `[frvp-state] Sent ${sent} Telegram message(s), ${records.length} event(s).` : '[frvp-state] No FRVP swing/zone changes.');
  return { sent, events: records.length };
}


/* ---------------- 4b. Daily Digest (UTC daily close vs 1h/4h/1d/1w FRVP) ---------------- */

export async function checkDailyDigestAlerts(tablesDB, klineMap, log, { tfs = ['1h', '4h', '1d', '1w'] } = {}) {
  const nowMs = Date.now();
  const lines = [`📊 FRVP 每日简报（UTC 收盘）`, formatNzt(nowMs), ''];
  let count = 0;

  for (const [symbolId, tfObj] of Object.entries(klineMap)) {
    const dailyRaw = tfObj['1d'];
    if (!Array.isArray(dailyRaw) || dailyRaw.length < 2) { log(`[digest] ${symbolId} no 1d data, skip`); continue; }
    const dailyClosed = getClosedKlines(dailyRaw, '1d', nowMs);
    if (!dailyClosed.length) { log(`[digest] ${symbolId} no closed 1d bar, skip`); continue; }
    const lastDaily = dailyClosed[dailyClosed.length - 1];
    const prevDaily = dailyClosed.length > 1 ? dailyClosed[dailyClosed.length - 2] : null;
    const price = lastDaily.close;
    const prevPrice = prevDaily ? prevDaily.close : null;
    const chgPct = prevPrice ? ((price - prevPrice) / prevPrice) * 100 : null;

    const rows = [];
    for (const tf of tfs) {
      const raw = tfObj[tf];
      if (!Array.isArray(raw) || raw.length < 60) continue;
      const closed = getClosedKlines(raw, tf, nowMs);
      if (closed.length < 60) continue;
      const lower = getFrvpLowerKlines(tfObj, tf, nowMs);
      let f;
      try {
        f = _computeSwingFRVP(closed, {
          swingSize: FRVP_DEFAULT_SWING_SIZE, rowSize: FRVP_DEFAULT_ROW_SIZE,
          valueAreaPct: FRVP_DEFAULT_VA_PCT, lowerKlines: lower,
        });
      } catch (e) { log(`[digest] ${symbolId} ${tf} compute failed: ${e.message}`); continue; }
      if (!f || f.vah == null || f.val == null) continue;
      const zoneToday = frvpZone(price, f);
      const zoneYday = prevPrice != null ? frvpZone(prevPrice, f) : null;
      rows.push({ tf, f, zoneToday, zoneYday });
    }
    if (!rows.length) continue;

    count++;
    const chgStr = chgPct != null ? ` (${chgPct >= 0 ? '+' : ''}${chgPct.toFixed(2)}% 较昨日)` : '';
    lines.push(`━━ ${symbolId} ｜ 1D收盘 ${formatPrice(price)}${chgStr} ｜ ${formatNzt(lastDaily.time)} ━━`);

    const h4 = rows.find((r) => r.tf === '4h');
    const h4Moved = h4 && h4.zoneYday != null && h4.zoneYday !== h4.zoneToday;
    if (h4Moved) {
      lines.push(`⚠️ 【4H 关键变化】${zoneTransitionText(h4.zoneYday, h4.zoneToday)}（${ZONE_EMOJI[h4.zoneYday]}${ZONE_LABEL[h4.zoneYday]} → ${ZONE_EMOJI[h4.zoneToday]}${ZONE_LABEL[h4.zoneToday]}）`);
      lines.push(`  VAH ${formatPrice(h4.f.vah)} | POC ${formatPrice(h4.f.poc)} | VAL ${formatPrice(h4.f.val)}`);
    }

    for (const r of rows) {
      const moved = r.zoneYday != null && r.zoneYday !== r.zoneToday;
      const emphasis = r.tf === '4h' && moved ? '⚠️ ' : '';
      const transition = moved
        ? ` (${zoneTransitionText(r.zoneYday, r.zoneToday)}: ${ZONE_EMOJI[r.zoneYday]}${ZONE_LABEL[r.zoneYday]} → ${ZONE_EMOJI[r.zoneToday]}${ZONE_LABEL[r.zoneToday]})`
        : r.zoneYday != null ? ' (与昨日持平)' : '';
      lines.push(`${emphasis}【${r.tf}】${ZONE_EMOJI[r.zoneToday]} ${ZONE_LABEL[r.zoneToday]}${transition}`);
      lines.push(`  H ${formatPrice(r.f.top)} | VAH ${formatPrice(r.f.vah)} | POC ${formatPrice(r.f.poc)} | VAL ${formatPrice(r.f.val)} | L ${formatPrice(r.f.bottom)}`);
    }
    lines.push('');
  }

  if (!count) { log('[digest] No symbols with sufficient data; nothing sent.'); return { sent: 0 }; }

  const subject = `📊 FRVP 每日简报（${count} 个标的）`;
  const delivery = await sendTelegram({ subject, text: lines.join('\n').trim() }, '每日简报');
  if (!delivery.ok) {
    log(`[digest] Email delivery failed: ${delivery.status} ${delivery.error || ''}`);
    return { sent: 0, error: delivery.error };
  }
  log(`[digest] Sent daily digest for ${count} symbol(s).`);
  return { sent: count };
}


/* ---------------- 5. Live (unclosed bar) FVG Alerts — matches Pine FVG_WAIT_CLOSE=false ---------------- */

function detectFvgAt(k, i) {
  if (i < 2) return null;
  const left = k[i - 2], right = k[i];
  if (right.low > left.high) return { type: 'BULLISH_FVG', gapLow: left.high, gapHigh: right.low };
  if (right.high < left.low) return { type: 'BEARISH_FVG', gapLow: right.high, gapHigh: left.low };
  return null;
}

export async function checkFvgLiveAlerts(tablesDB, klineMap, log, { tfs = ['1d', '1w'] } = {}) {
  const nowMs = Date.now();
  const stateMap = await loadStateMap(tablesDB, 'fvglive:');
  const msgs = [];
  const stateUpdates = [];
  for (const [symbolId, tfObj] of Object.entries(klineMap)) {
    for (const tf of tfs) {
      const raw = tfObj[tf];
      if (!Array.isArray(raw) || raw.length < 3) continue;
      const closedCount = getClosedKlines(raw, tf, nowMs).length;
      if (closedCount >= raw.length) continue; // no live bar
      const i = raw.length - 1;
      const bar = raw[i];
      const fvg = detectFvgAt(raw, i);
      const stateKey = `fvglive:${symbolId}:${tf}`;
      let prev = null; try { prev = JSON.parse(stateMap.get(stateKey) || 'null'); } catch (_) {}
      const sameBar = prev && prev.t === bar.time;
      const dir = (t) => (t === 'BULLISH_FVG' ? '看涨' : '看跌');
      if (fvg && !(sameBar && prev.active)) {
        msgs.push({ symbolId, stateKey, st: { t: bar.time, active: true, type: fvg.type, lo: fvg.gapLow, hi: fvg.gapHigh },
          subject: `⏳ ${symbolId}｜${tf} ${dir(fvg.type)} FVG（未收盘）${formatPrice(fvg.gapLow)}–${formatPrice(fvg.gapHigh)}`,
          text: `当前 ${tf} K线尚未收盘，收盘前价格回补缺口则失效。
开盘 ${formatNzt(bar.time)}
现价 ${formatPrice(bar.close)}  H ${formatPrice(bar.high)}  L ${formatPrice(bar.low)}` });
      } else if (!fvg && sameBar && prev.active) {
        msgs.push({ symbolId, stateKey, st: { ...prev, active: false },
          subject: `❌ ${symbolId}｜${tf} ${dir(prev.type)} FVG 已失效（收盘前被回补）`,
          text: `原缺口 ${formatPrice(prev.lo)}–${formatPrice(prev.hi)}
现价 ${formatPrice(bar.close)}  H ${formatPrice(bar.high)}  L ${formatPrice(bar.low)}` });
      }
    }
  }
  let sent = 0;
  for (const m of msgs) {
    const d = await sendTelegram({ subject: m.subject, text: m.text }, '实时FVG');
    if (!d.ok) { log(`[fvg-live] Email failed ${m.symbolId}: ${d.status} ${d.error || ''}`); continue; }
    stateUpdates.push([m.stateKey, JSON.stringify(m.st)]);
    sent++;
  }
  await upsertStateRows(tablesDB, stateUpdates, nowMs);
  log(sent ? `[fvg-live] Sent ${sent} live FVG message(s).` : '[fvg-live] No live FVG changes.');
  return { sent };
}


/* ---------------- 6. FVG Retrace (price returns into an unfilled FVG) ---------------- */

export async function checkFvgRetraceAlerts(tablesDB, klineMap, log, { tfs = ['1d', '1w'], lookback = 60 } = {}) {
  const nowMs = Date.now();
  const stateMap = await loadStateMap(tablesDB, 'fvgtap:');
  const msgs = [];
  for (const [symbolId, tfObj] of Object.entries(klineMap)) {
    for (const tf of tfs) {
      const raw = tfObj[tf];
      if (!Array.isArray(raw) || raw.length < 4) continue;
      const closed = getClosedKlines(raw, tf, nowMs);
      const curIsClosed = raw.length === closed.length;
      const cur = curIsClosed ? closed[closed.length - 1] : raw[raw.length - 1];
      const scanEnd = curIsClosed ? closed.length - 1 : closed.length;
      const stateKey = `fvgtap:${symbolId}:${tf}`;
      let tapped = []; try { tapped = JSON.parse(stateMap.get(stateKey) || '[]'); } catch (_) {}
      const newly = [];
      for (let i = Math.max(2, scanEnd - lookback); i < scanEnd; i++) {
        const fvg = detectFvgAt(closed, i);
        if (!fvg) continue;
        const bull = fvg.type === 'BULLISH_FVG';
        let filled = false;
        for (let j = i + 1; j < scanEnd && !filled; j++) {
          filled = bull ? closed[j].low <= fvg.gapLow : closed[j].high >= fvg.gapHigh;
        }
        if (filled) continue;
        // previous bars must not have entered the gap already (first retrace only)
        let enteredBefore = false;
        for (let j = i + 1; j < scanEnd && !enteredBefore; j++) {
          enteredBefore = bull ? closed[j].low <= fvg.gapHigh : closed[j].high >= fvg.gapLow;
        }
        if (enteredBefore) continue;
        const entered = bull ? cur.low <= fvg.gapHigh : cur.high >= fvg.gapLow;
        if (!entered) continue;
        const id = `${closed[i].time}:${fvg.type}`;
        if (tapped.includes(id)) continue;
        const fullyFilled = bull ? cur.low <= fvg.gapLow : cur.high >= fvg.gapHigh;
        newly.push(id);
        msgs.push({ symbolId, stateKey,
          subject: `🎯 ${symbolId}｜${tf} 回踩${bull ? '看涨' : '看跌'} FVG ${formatPrice(fvg.gapLow)}–${formatPrice(fvg.gapHigh)}${fullyFilled ? '（已穿透回补）' : ''}`,
          text: `现价 ${formatPrice(cur.close)}  本根 H ${formatPrice(cur.high)}  L ${formatPrice(cur.low)}\n` +
            `缺口确认K线开盘 ${formatNzt(closed[i].time)}\n` +
            (bull ? '看涨FVG：关注缺口内支撑/做多机会' : '看跌FVG：关注缺口内阻力/做空机会') +
            (fullyFilled ? '\n⚠️ 价格已穿过整个缺口，FVG 失效' : '') });
      }
      if (newly.length) msgs[msgs.length - 1].newState = JSON.stringify([...tapped, ...newly].slice(-50));
    }
  }
  const updates = [];
  let sent = 0;
  for (const m of msgs) {
    const d = await sendTelegram({ subject: m.subject, text: m.text }, 'FVG回踩');
    if (!d.ok) { log(`[fvg-tap] Email failed ${m.symbolId}: ${d.status}`); continue; }
    sent++;
    if (m.newState) updates.push([m.stateKey, m.newState]);
  }
  await upsertStateRows(tablesDB, updates, nowMs);
  log(sent ? `[fvg-tap] Sent ${sent} FVG retrace message(s).` : '[fvg-tap] No FVG retraces.');
  return { sent };
}

// ---- 4h VAH/VAL true-breakout pending-order alert (validated with 1h-exact & gap-adjusted audit) ----
// Rule: prev 4h close inside VA, current 4h close outside VA (levels from PREVIOUS bar's FRVP + 1h lowerKlines).
// Pending stop entry at level*(1±2% / 2.5%), SL = level, TP = 2R. Order valid 12 bars (48h).
// Only BTC survived 1h-exact / overnight-gap validation (SOXL & MU dropped; SILVER removed from tracked symbols).
const VA_TRUE_SYMBOLS = ['BTC'];
const VA_TRUE_PCTS = [2, 2.5];
const VA_TRUE_RR = 2;
const VA_TRUE_CATCHUP_MS = 16 * 3600 * 1000;
export async function checkVaTrueBreakoutAlerts(tablesDB, klineMap, log) {
  const nowMs = Date.now();
  let sent = 0;
  for (const symbolId of VA_TRUE_SYMBOLS) {
    const raw = klineMap[symbolId]?.['4h'];
    if (!Array.isArray(raw)) continue;
    const k = getClosedKlines(raw, '4h', nowMs);
    if (k.length < 62) continue;
    const lower = getFrvpLowerKlines(klineMap[symbolId], '4h', nowMs);
    const s = computeAllBarsFRVP(k, {
      swingSize: FRVP_DEFAULT_SWING_SIZE,
      rowSize: FRVP_DEFAULT_ROW_SIZE,
      valueAreaPct: FRVP_DEFAULT_VA_PCT,
      lowerKlines: lower || undefined,
    });
    const scanStart = Math.max(61, k.length - 3);
    for (let i = scanStart; i < k.length; i++) {
      const closeMs = k[i].close_time != null ? k[i].close_time : k[i].time + TF_STEP_MS['4h'] - 1;
      if (closeMs < nowMs - VA_TRUE_CATCHUP_MS) continue;
      const L = s[i - 1];
      if (!L || L.vah == null || L.val == null || L.vah <= L.val) continue;
      const pc = k[i - 1].close, c = k[i].close;
      if (!(pc <= L.vah && pc >= L.val)) continue;
      const dir = c > L.vah ? 1 : c < L.val ? -1 : 0;
      if (!dir) continue;
      const key = `vatrue:${symbolId}:4h:${dir > 0 ? 'UP' : 'DN'}:${k[i].time}`;
      if (await hasAlertSent(tablesDB, key)) continue;
      const lvl = dir > 0 ? L.vah : L.val;
      const side = dir > 0 ? '做多' : '做空';
      const orderLines = [];
      let hasActionable = false;
      for (const p of VA_TRUE_PCTS) {
        const ent = lvl * (1 + dir * p / 100), risk = Math.abs(ent - lvl), tp = ent + dir * VA_TRUE_RR * risk;
        const alreadyPast = dir > 0 ? c >= ent : c <= ent;
        if (alreadyPast) {
          orderLines.push(`• ${p}%：⚠️ 收盘已越过 ${formatPrice(ent)}（勿市价追单）`);
        } else {
          hasActionable = true;
          orderLines.push(`• ${p}%：挂单 ${formatPrice(ent)} | 止损 ${formatPrice(lvl)} | 止盈 ${formatPrice(tp)}（2R）`);
        }
      }
      if (!hasActionable) {
        log(`[va-true] Skipped ${key}: close ${formatPrice(c)} already past all trigger levels.`);
        continue;
      }
      const lines = [
        `【4h】收盘 ${formatPrice(c)} @ ${formatNzt(k[i].time)}`,
        `${dir > 0 ? '🟢 上破 VAH' : '🔴 跌破 VAL'} ${formatPrice(lvl)}（POC ${formatPrice(L.poc)}）`,
        '',
        `挂单方向：${side}（触价入场 / stop order）`,
        ...orderLines,
        '',
        `挂单有效期至 ${formatNzt(k[i].time + 4 * 3600e3 + 48 * 3600e3)}（12 根 4h）`,
        '若入场前 4h 收盘回到 VA 内，视为假突破，撤单。',
      ];
      const delivery = await sendTelegram({ subject: `🎯 ${symbolId}｜4h VA 真突破挂单（${side}）`, text: lines.join('\n') }, 'VA真突破挂单');
      if (!delivery.ok) { log(`[va-true] Email failed ${symbolId}: ${delivery.status} ${delivery.error || ''}`); continue; }
      await recordAlerts(tablesDB, [{ alert_key: key, kind: 'VA_TRUE', symbol: symbolId, tf: '4h', type: dir > 0 ? 'UP' : 'DN', label: `4h VA 真突破挂单 ${side}`, detail: lines[1], sentAt: nowMs }]);
      sent++;
      log(`[va-true] Sent ${key}`);
    }
  }
  if (!sent) log('[va-true] No new 4h VA breakout setups.');
  return { sent };
}

/* ---------------- 7. 4h FRVP VA Compression Alerts ---------------- */

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

function pctRank(sorted, val) {
  if (!sorted.length) return null;
  let count = 0;
  for (const x of sorted) if (x <= val) count++;
  return (count / sorted.length) * 100;
}

function buildVaCompressionEmail(alerts, nowMs) {
  const names = [...new Set(alerts.map((a) => a.symbol))];
  const subject = `${names.join(', ')}｜${alerts.length} 个新压缩信号`;
  const lines = [
    `检测到 ${alerts.length} 个新的 4h FRVP VA 压缩信号（${formatNzt(nowMs)}）：`,
    '',
  ];
  for (const a of alerts) {
    const dimLabel = a.dim === 'VA_WIDTH' ? 'VA宽度压缩' : '筹码集中度压缩(VA/Range)';
    const tierLabel = a.tier === 'P10' ? '🔴 严格压缩 (≤P10)' : '🟡 常规压缩 (≤P20)';
    lines.push(`【${a.symbol}】4h ${dimLabel} · ${tierLabel}`);
    lines.push(`  • 当前值：${a.curVal.toFixed(2)}%（历史 P${a.curPct.toFixed(1)}）`);
    lines.push(`  • 阀值参考：P10=${a.p10.toFixed(2)}% / P20=${a.p20.toFixed(2)}% / 中位=${a.p50.toFixed(2)}%`);
    lines.push(`  • 价格位置：${formatPrice(a.close)}（${a.posLabel}）`);
    lines.push(`  • VA 区间：VAL ${formatPrice(a.val)} | POC ${formatPrice(a.poc)} | VAH ${formatPrice(a.vah)}`);
    lines.push(`  • 摆动范围：${formatPrice(a.bottom)} ~ ${formatPrice(a.top)}（已持续 ${a.bars} 根 4h）`);
    lines.push(`  • 时间：${formatNzt(a.barTime)}`);
    lines.push('');
  }
  lines.push('说明：历史回测显示 4h VA 宽度 ≤ P20 时，未来 48h 突破 VA 概率显著提高，重点关注上下沿突破与假突破回收。');
  return { subject, text: lines.join('\n').trim() };
}

export async function checkVaCompressionAlerts(tablesDB, klineMap, log) {
  const nowMs = Date.now();
  const stateMap = await loadStateMap(tablesDB, 'va_comp_state:');
  const pendingAlerts = [];
  const seedUpdates = [];
  const stateUpdates = [];

  for (const [symbolId, tfObj] of Object.entries(klineMap)) {
    const raw = tfObj?.['4h'];
    if (!Array.isArray(raw)) continue;
    const closed = getClosedKlines(raw, '4h', nowMs);
    if (closed.length < 120) continue;

    const lower = getFrvpLowerKlines(tfObj, '4h', nowMs);

    const snaps = computeAllBarsFRVP(closed, {
      swingSize: FRVP_DEFAULT_SWING_SIZE,
      rowSize: FRVP_DEFAULT_ROW_SIZE,
      valueAreaPct: FRVP_DEFAULT_VA_PCT,
      lowerKlines: lower || undefined,
    });

    const valid = [];
    for (let i = 0; i < snaps.length; i++) {
      const s = snaps[i];
      if (!s || s.vah == null || s.val == null || s.poc == null || s.top == null || s.bottom == null) continue;
      if (!(s.vah > s.val && s.poc > 0 && s.top > s.bottom)) continue;
      valid.push({
        snap: s,
        close: closed[i].close,
        vaW: ((s.vah - s.val) / s.poc) * 100,
        vaRatio: ((s.vah - s.val) / (s.top - s.bottom)) * 100,
      });
    }
    if (valid.length < 120) continue;

    const vaWs = valid.map((v) => v.vaW).sort((a, b) => a - b);
    const vaRatios = valid.map((v) => v.vaRatio).sort((a, b) => a - b);
    const cur = valid[valid.length - 1];
    const s = cur.snap;

    let posLabel = 'VA内';
    if (cur.close > s.vah) posLabel = 'VAH上方';
    else if (cur.close < s.val) posLabel = 'VAL下方';

    const dims = [
      { dim: 'VA_WIDTH', val: cur.vaW, sorted: vaWs },
      { dim: 'VA_RATIO', val: cur.vaRatio, sorted: vaRatios },
    ];

    for (const d of dims) {
      const p10 = quantile(d.sorted, 0.10);
      const p20 = quantile(d.sorted, 0.20);
      const p50 = quantile(d.sorted, 0.50);
      const curPct = pctRank(d.sorted, d.val);
      const tier = d.val <= p10 ? 'P10' : d.val <= p20 ? 'P20' : 'NONE';
      const swingId = String(s.startTime || s.time);
      const stateKey = `va_comp_state:${symbolId}:${d.dim}`;
      const curStateVal = `${swingId}:${tier}`;
      const prevStateVal = stateMap.get(stateKey);

      if (prevStateVal == null) {
        seedUpdates.push([stateKey, curStateVal]);
        log(`[va-comp] Seeded baseline ${stateKey} = ${curStateVal}`);
        continue;
      }

      const [prevSwing, prevTier] = String(prevStateVal).split(':');
      const isNewAlert =
        tier !== 'NONE' && (
          prevTier === 'NONE' ||
          prevSwing !== swingId ||
          (tier === 'P10' && prevTier === 'P20')
        );

      stateUpdates.push([stateKey, curStateVal]);
      if (!isNewAlert) continue;

      const alertKey = `vacomp:${symbolId}:4h:${d.dim}:${swingId}:${tier}`;
      if (await hasAlertSent(tablesDB, alertKey)) continue;

      pendingAlerts.push({
        symbol: symbolId,
        dim: d.dim,
        tier,
        curVal: d.val,
        curPct,
        p10,
        p20,
        p50,
        close: cur.close,
        posLabel,
        vah: s.vah,
        val: s.val,
        poc: s.poc,
        top: s.top,
        bottom: s.bottom,
        bars: s.bars,
        barTime: s.time,
        alertKey,
      });
    }
  }

  await upsertStateRows(tablesDB, seedUpdates, nowMs);

  if (pendingAlerts.length === 0) {
    await upsertStateRows(tablesDB, stateUpdates, nowMs);
    log('[va-comp] No new 4h VA compression signals.');
    return { sent: 0 };
  }

  const delivery = await sendTelegram(buildVaCompressionEmail(pendingAlerts, nowMs), '4h VA压缩信号');
  if (!delivery.ok) {
    log(`[va-comp] Email delivery failed: ${delivery.status} ${delivery.error || ''}`);
    return { sent: 0, error: delivery.error || `HTTP ${delivery.status}` };
  }

  await recordAlerts(tablesDB, pendingAlerts.map((a) => ({
    alert_key: a.alertKey,
    kind: 'VA_COMP',
    symbol: a.symbol,
    tf: '4h',
    type: `${a.dim}_${a.tier}`,
    label: `4h ${a.dim === 'VA_WIDTH' ? 'VA宽度' : '筹码集中度'} ${a.tier}压缩`,
    detail: `当前 ${a.curVal.toFixed(2)}% (P${a.curPct.toFixed(1)}, P20=${a.p20.toFixed(2)}%) | ${a.posLabel}`,
    sentAt: nowMs,
  })));
  await upsertStateRows(tablesDB, stateUpdates, nowMs);
  log(`[va-comp] Sent email with ${pendingAlerts.length} alert(s).`);
  return { sent: pendingAlerts.length };
}
