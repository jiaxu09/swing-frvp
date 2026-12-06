#!/usr/bin/env node
/**
 * Check BTC (or other configured symbols via --symbols) 4H candles for a
 * "big candle breaks through 4H Value Area" signal:
 *   - Big bullish candle (|close-open|/open > 3.5%, close > open) that
 *     CLOSES above the 4H VAH (open was at/below VAH, close is above it).
 *   - Big bearish candle (|close-open|/open > 3.5%, close < open) that
 *     CLOSES below the 4H VAL (open was at/above VAL, close is below it).
 *
 * VAH/VAL are read from the FRVP snapshot for the SAME closed 4H bar
 * (collection `frvp_snapshots`, matched by symbol+timeframe+time), which
 * represents the current Value Area as of that bar's close.
 *
 * Only evaluates fully closed 4H candles, and only the newest one that has
 * not been alerted on yet (dedup via MongoDB, same pattern as the other
 * check_*.js scripts in this project).
 *
 * Usage:
 *   node scripts/check_va_breakout_alerts.js [--symbols BTC] [--mode timer|boot] [--seed] [--dry-run] [--pct 3.5]
 */
require('dotenv').config();
const path = require('path');
const { spawnSync } = require('child_process');
const { getDb, closeDb } = require('../lib/mongo');

const TIMEFRAME = '4h';
const TF_STEP_MS = 4 * 3600 * 1000;
const MAX_CATCHUP_AGE_MS = 14 * 24 * 3600 * 1000;
const DEFAULT_PCT_THRESHOLD = 3.5;
// null => resolved at runtime from the `symbols` collection (all configured symbols).
const DEFAULT_SYMBOLS = null;

const NZ_FORMATTER = new Intl.DateTimeFormat('en-NZ', {
  timeZone: 'Pacific/Auckland',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatNzt(ms) {
  return NZ_FORMATTER.format(new Date(ms)) + ' NZT';
}

function formatPrice(v) {
  if (v == null || Number.isNaN(v)) return '-';
  return Number(v).toLocaleString('en-US', {
    minimumFractionDigits: v >= 100 ? 2 : 4,
    maximumFractionDigits: v >= 100 ? 2 : 4,
  });
}

function getClosedKlines(klines, nowMs) {
  return klines.filter((k) => {
    const endMs = k.close_time != null ? k.close_time : k.time + TF_STEP_MS - 1;
    return endMs <= nowMs;
  });
}

/**
 * Evaluate the newest closed 4H candle against the Value Area of the FRVP
 * snapshot for that SAME bar.
 */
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

function makeAlertKey(symbol, tf, kline, breakout) {
  return `${symbol}:${tf}:${breakout.type}:${kline.time}:${Math.round(breakout.level * 100)}`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildEmailPayload(alerts, mode, nowMs) {
  const isBoot = mode === 'boot';
  const summaryTags = [...new Set(alerts.map((a) => `${a.symbol} ${a.tf}`))].slice(0, 4).join(', ');
  const more = alerts.length > 4 ? ` 等${alerts.length}条` : '';
  const prefix = isBoot ? '[FRVP 开机补测]' : '[FRVP 大K穿VA信号]';
  const subject = `${prefix} 检测到 ${alerts.length} 个新信号 (${summaryTags}${more})`;

  const lines = [
    `触发模式: ${isBoot ? '开机联网补测（检查关机期间新信号）' : '定时自动检测'}`,
    `检测时间: ${formatNzt(nowMs)}`,
    `新信号数: ${alerts.length}`,
    '',
  ];

  for (const a of alerts) {
    const b = a.breakout;
    const cnType = b.type === 'VAH_BREAK_UP' ? '大阳线收盘站上 VAH' : '大阴线收盘跌破 VAL';
    lines.push(
      `• [${a.symbol} | ${a.tf}] ${cnType}`,
      `  收盘K线:   O=${formatPrice(a.kline.open)} H=${formatPrice(a.kline.high)} L=${formatPrice(a.kline.low)} C=${formatPrice(a.kline.close)} (${b.pctMove > 0 ? '+' : ''}${b.pctMove.toFixed(2)}%, ${formatNzt(a.kline.time)})`,
      `  突破水平:  ${formatPrice(b.level)} (${b.type === 'VAH_BREAK_UP' ? 'VAH' : 'VAL'})`,
      ''
    );
  }

  const rowsHtml = alerts
    .map((a) => {
      const b = a.breakout;
      const isUp = b.type === 'VAH_BREAK_UP';
      const badgeColor = isUp ? '#16a34a' : '#dc2626';
      const cnType = isUp ? '大阳线收盘站上 VAH' : '大阴线收盘跌破 VAL';
      return `
        <tr>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(a.symbol)}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(a.tf)}</span></td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><span style="color:${badgeColor};font-weight:bold;">${escapeHtml(cnType)}</span></td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${b.pctMove > 0 ? '+' : ''}${b.pctMove.toFixed(2)}%</td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(formatPrice(b.level))}</td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(formatPrice(a.kline.close))}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(formatNzt(a.kline.time))}</span></td>
        </tr>`;
    })
    .join('');

  const html = `
  <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111827;max-width:760px;">
    <h2 style="margin:0 0 8px;">${escapeHtml(prefix)} 发现 ${alerts.length} 个新信号</h2>
    <p style="margin:0 0 14px;color:#4b5563;font-size:14px;">
      触发模式: <b>${isBoot ? '开机联网补测' : '定时自动检测'}</b> · 检测时间: ${escapeHtml(formatNzt(nowMs))}
    </p>
    <table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #e5e7eb;">
      <thead>
        <tr style="background:#f9fafb;text-align:left;">
          <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">标的/周期</th>
          <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">信号类型</th>
          <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">涨跌幅</th>
          <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">突破水平</th>
          <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">收盘价</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>`;

  return { subject, text: lines.join('\n'), html };
}

function sendEmail(payload) {
  const scriptPath = path.join(__dirname, 'send_email.py');
  const res = spawnSync('/usr/bin/python3', [scriptPath, '--json-stdin'], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return { ok: res.status === 0, unconfigured: res.status === 3, status: res.status };
}

function parseArgs(argv) {
  const opts = { symbols: null, mode: 'timer', seed: false, dryRun: false, pct: DEFAULT_PCT_THRESHOLD };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seed') opts.seed = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (a === '--pct' && argv[i + 1]) opts.pct = parseFloat(argv[++i]);
    else if (a === '--symbols' && argv[i + 1]) {
      opts.symbols = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv);
  const nowMs = Date.now();
  const db = await getDb();
  const klinesCol = db.collection(process.env.MONGODB_KLINES_COLLECTION || 'klines');
  const frvpCol = db.collection(process.env.MONGODB_FRVP_COLLECTION || 'frvp_snapshots');
  const alertsCol = db.collection('va_breakout_alerts');
  const stateCol = db.collection('va_breakout_alert_state');

  await alertsCol.createIndex({ key: 1 }, { unique: true, name: 'uniq_va_breakout_alert_key' });

  let symbolRows = opts.symbols
    ? opts.symbols.map((id) => ({ id }))
    : await db.collection('symbols').find({}, { projection: { _id: 0 } }).sort({ order: 1 }).toArray();
  const symbols = symbolRows.map((s) => s.id);
  const pendingAlerts = [];
  const stateUpdates = [];

  for (const symbol of symbols) {
    const rawKlines = await klinesCol
      .find({ symbol, timeframe: TIMEFRAME }, { projection: { _id: 0, time: 1, open: 1, high: 1, low: 1, close: 1, close_time: 1 } })
      .sort({ time: 1 })
      .toArray();

    const closedKlines = getClosedKlines(rawKlines, nowMs);
    if (closedKlines.length < 1) continue;

    const latestClosed = closedKlines[closedKlines.length - 1];
    const stateId = `${symbol}:${TIMEFRAME}`;
    const existingState = await stateCol.findOne({ _id: stateId });
    const latestClosedBarTime = latestClosed.time;

    // Initialize baseline on first run (or explicit --seed) without spamming historical signals.
    if (opts.seed || !existingState) {
      const baselineTime = latestClosedBarTime;
      if (!opts.dryRun) {
        await stateCol.updateOne(
          { _id: stateId },
          { $set: { symbol, timeframe: TIMEFRAME, baselineTime, updatedAt: new Date(nowMs) } },
          { upsert: true }
        );
      }
      console.log(`[va-breakout-check] Seeded baseline ${stateId} @ ${formatNzt(baselineTime)}`);
      continue;
    }

    const baselineTime = existingState.baselineTime || 0;
    const minAllowedTime = Math.max(baselineTime, nowMs - MAX_CATCHUP_AGE_MS);

    if (latestClosedBarTime > minAllowedTime) {
      const frvpSnap = await frvpCol.findOne({ symbol, timeframe: TIMEFRAME, time: latestClosedBarTime });
      const breakout = detectVaBreakout(latestClosed, frvpSnap, opts.pct);
      if (breakout) {
        const key = makeAlertKey(symbol, TIMEFRAME, latestClosed, breakout);
        const alreadySent = await alertsCol.findOne({ key }, { projection: { _id: 1 } });
        if (!alreadySent) {
          pendingAlerts.push({ symbol, tf: TIMEFRAME, kline: latestClosed, breakout, key });
        }
      }
    }

    stateUpdates.push({ stateId, symbol, newBaseline: Math.max(baselineTime, latestClosedBarTime) });
  }

  if (opts.seed) {
    console.log('[va-breakout-check] Baseline initialization complete.');
    return;
  }

  if (pendingAlerts.length === 0) {
    console.log(`[va-breakout-check] No new VA breakout signals (${opts.mode}) across ${symbols.length} symbol(s).`);
    return;
  }

  pendingAlerts.sort((a, b) => a.kline.time - b.kline.time);
  const payload = buildEmailPayload(pendingAlerts, opts.mode, nowMs);

  if (opts.dryRun) {
    console.log('[va-breakout-check] DRY RUN — would send email:');
    console.log('Subject:', payload.subject);
    console.log(payload.text);
    return;
  }

  const delivery = sendEmail(payload);
  if (!delivery.ok) {
    if (delivery.unconfigured) {
      console.log(`[va-breakout-check] Email not delivered (SMTP unconfigured); leaving ${pendingAlerts.length} alert(s) pending.`);
    } else {
      console.error(`[va-breakout-check] Email delivery failed (exit ${delivery.status}); leaving ${pendingAlerts.length} alert(s) pending.`);
      process.exitCode = 1;
    }
    return;
  }

  // Record sent alerts and advance baselines ONLY after delivery succeeded.
  for (const a of pendingAlerts) {
    await alertsCol.updateOne(
      { key: a.key },
      {
        $setOnInsert: {
          key: a.key,
          symbol: a.symbol,
          timeframe: a.tf,
          type: a.breakout.type,
          pctMove: a.breakout.pctMove,
          level: a.breakout.level,
          closeTime: a.kline.time,
          sentAt: new Date(nowMs),
        },
      },
      { upsert: true }
    );
  }
  for (const s of stateUpdates) {
    await stateCol.updateOne(
      { _id: s.stateId },
      { $set: { symbol: s.symbol, timeframe: TIMEFRAME, baselineTime: s.newBaseline, updatedAt: new Date(nowMs) } },
      { upsert: true }
    );
  }
  console.log(`[va-breakout-check] Recorded ${pendingAlerts.length} sent alert(s).`);
}

main()
  .catch((err) => {
    console.error('[va-breakout-check] Failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
