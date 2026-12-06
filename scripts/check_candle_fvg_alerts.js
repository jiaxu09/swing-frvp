#!/usr/bin/env node
/**
 * Check all configured symbols (or a subset via --symbols) in MongoDB for
 * newly closed 1D / 1W candles that form a Fair Value Gap (FVG, classic
 * 3-candle imbalance), and email alerts via scripts/send_email.py.
 *
 * Each alert reports:
 *   - Whether the newly closed candle is bullish (阳线) or bearish (阴线).
 *   - The FVG type (bullish / bearish) and its price gap range.
 *
 * Key guarantees (mirrors scripts/check_trap_alerts.js):
 *   1. Evaluates ONLY fully closed 1D / 1W candles.
 *   2. Deduplicates sent alerts in MongoDB (`candle_fvg_alerts` +
 *      `candle_fvg_alert_state`) so each signal is emailed at most once,
 *      and the very first run/seed does not spam historical signals.
 *   3. Only marks an alert as notified AFTER email delivery succeeds.
 *
 * Usage:
 *   node scripts/check_candle_fvg_alerts.js [--symbols BTC,GOLD] [--mode timer|boot] [--seed] [--dry-run]
 */
require('dotenv').config();
const path = require('path');
const { spawnSync } = require('child_process');
const { getDb, closeDb } = require('../lib/mongo');

const TIMEFRAMES = ['1d', '1w'];

const TF_STEP_MS = {
  '1d': 24 * 3600 * 1000,
  '1w': 7 * 24 * 3600 * 1000,
};

// Catch-up window if machine was powered off (e.g. overnight or weekend).
const MAX_CATCHUP_AGE_MS = {
  '1d': 30 * 24 * 3600 * 1000,
  '1w': 60 * 24 * 3600 * 1000,
};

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

function getClosedKlines(klines, tf, nowMs) {
  const step = TF_STEP_MS[tf];
  return klines.filter((k) => {
    const endMs =
      tf === '1w'
        ? k.time + 7 * 24 * 3600 * 1000 - 1
        : k.close_time != null
        ? k.close_time
        : k.time + step - 1;
    return endMs <= nowMs;
  });
}

/**
 * Classic 3-candle Fair Value Gap, evaluated with the newly closed candle
 * as the "right" candle of the triplet [i-2, i-1, i]:
 *   - Bullish FVG: low[i] > high[i-2]   (gap left below the up-move candle)
 *   - Bearish FVG: high[i] < low[i-2]   (gap left above the down-move candle)
 * Only returns a result for the LAST closed candle (i = length-1), since
 * this script only cares about alerting on the newest close.
 */
function detectFvgOnLastCandle(klines) {
  const n = klines.length;
  if (n < 3) return null;
  const i = n - 1;
  const left = klines[i - 2];
  const mid = klines[i - 1];
  const right = klines[i];

  if (right.low > left.high) {
    return {
      type: 'BULLISH_FVG',
      gapLow: left.high,
      gapHigh: right.low,
      leftTime: left.time,
      midTime: mid.time,
      rightTime: right.time,
    };
  }
  if (right.high < left.low) {
    return {
      type: 'BEARISH_FVG',
      gapLow: right.high,
      gapHigh: left.low,
      leftTime: left.time,
      midTime: mid.time,
      rightTime: right.time,
    };
  }
  return null;
}

function candleDirection(k) {
  if (k.close > k.open) return { cn: '阳线', en: 'BULLISH' };
  if (k.close < k.open) return { cn: '阴线', en: 'BEARISH' };
  return { cn: '十字线', en: 'FLAT' };
}

function makeAlertKey(symbol, tf, fvg) {
  return `${symbol}:${tf}:${fvg.type}:${fvg.rightTime}:${Math.round(fvg.gapLow * 100)}:${Math.round(fvg.gapHigh * 100)}`;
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
  const prefix = isBoot ? '[FRVP 开机补测]' : '[FRVP 阳阴线+FVG 信号]';
  const subject = `${prefix} 检测到 ${alerts.length} 个新信号 (${summaryTags}${more})`;

  const lines = [
    `触发模式: ${isBoot ? '开机联网补测（检查关机期间新信号）' : '定时自动检测'}`,
    `检测时间: ${formatNzt(nowMs)}`,
    `新信号数: ${alerts.length}`,
    '',
  ];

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

  const rowsHtml = alerts
    .map((a) => {
      const f = a.fvg;
      const isBull = f.type === 'BULLISH_FVG';
      const badgeColor = isBull ? '#16a34a' : '#dc2626';
      const cnType = isBull ? '向上缺口 (Bullish FVG)' : '向下缺口 (Bearish FVG)';
      const candleColor = a.candle.en === 'BULLISH' ? '#16a34a' : a.candle.en === 'BEARISH' ? '#dc2626' : '#6b7280';
      return `
        <tr>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(a.symbol)}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(a.tf)}</span></td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><span style="color:${candleColor};font-weight:bold;">${escapeHtml(a.candle.cn)}</span></td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><span style="color:${badgeColor};font-weight:bold;">${escapeHtml(cnType)}</span></td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(formatPrice(f.gapLow))} ~ ${escapeHtml(formatPrice(f.gapHigh))}</td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(formatPrice(a.close.close))}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(formatNzt(f.rightTime))}</span></td>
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
          <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">收盘K线</th>
          <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">FVG 类型</th>
          <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">缺口区间</th>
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
  const opts = { symbols: null, mode: 'timer', seed: false, dryRun: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seed') opts.seed = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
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
  const symbolsCol = db.collection('symbols');
  const alertsCol = db.collection('candle_fvg_alerts');
  const stateCol = db.collection('candle_fvg_alert_state');

  await alertsCol.createIndex({ key: 1 }, { unique: true, name: 'uniq_candle_fvg_alert_key' });

  let symbols = await symbolsCol.find({}, { projection: { _id: 0 } }).sort({ order: 1 }).toArray();
  if (opts.symbols) {
    const wanted = new Set(opts.symbols);
    symbols = symbols.filter((s) => wanted.has(s.id));
  }

  const pendingAlerts = [];
  const stateUpdates = [];

  for (const sym of symbols) {
    for (const tf of TIMEFRAMES) {
      const rawKlines = await klinesCol
        .find({ symbol: sym.id, timeframe: tf }, { projection: { _id: 0, time: 1, open: 1, high: 1, low: 1, close: 1, volume: 1, close_time: 1 } })
        .sort({ time: 1 })
        .toArray();

      const closedKlines = getClosedKlines(rawKlines, tf, nowMs);
      if (closedKlines.length < 3) continue;

      const fvg = detectFvgOnLastCandle(closedKlines);
      const latestClosed = closedKlines[closedKlines.length - 1];
      const stateId = `${sym.id}:${tf}`;
      const existingState = await stateCol.findOne({ _id: stateId });
      const latestClosedBarTime = latestClosed.time;

      // Initialize baseline on first run (or explicit --seed) without spamming historical signals.
      if (opts.seed || !existingState) {
        const baselineTime = latestClosedBarTime;
        if (!opts.dryRun) {
          await stateCol.updateOne(
            { _id: stateId },
            { $set: { symbol: sym.id, timeframe: tf, baselineTime, updatedAt: new Date(nowMs) } },
            { upsert: true }
          );
        }
        console.log(`[candle-fvg-check] Seeded baseline ${stateId} @ ${formatNzt(baselineTime)}`);
        continue;
      }

      const baselineTime = existingState.baselineTime || 0;
      const minAllowedTime = Math.max(baselineTime, nowMs - MAX_CATCHUP_AGE_MS[tf]);

      if (fvg && fvg.rightTime > minAllowedTime) {
        const key = makeAlertKey(sym.id, tf, fvg);
        const alreadySent = await alertsCol.findOne({ key }, { projection: { _id: 1 } });
        if (!alreadySent) {
          pendingAlerts.push({
            symbol: sym.id,
            label: sym.label,
            tf,
            fvg,
            candle: candleDirection(latestClosed),
            close: latestClosed,
            key,
          });
        }
      }

      stateUpdates.push({ stateId, symbol: sym.id, tf, newBaseline: Math.max(baselineTime, latestClosedBarTime) });
    }
  }

  if (opts.seed) {
    console.log('[candle-fvg-check] Baseline initialization complete.');
    return;
  }

  if (pendingAlerts.length === 0) {
    console.log(`[candle-fvg-check] No new candle+FVG signals (${opts.mode}) across ${symbols.length} symbol(s).`);
    return;
  }

  pendingAlerts.sort((a, b) => a.fvg.rightTime - b.fvg.rightTime);
  const payload = buildEmailPayload(pendingAlerts, opts.mode, nowMs);

  if (opts.dryRun) {
    console.log('[candle-fvg-check] DRY RUN — would send email:');
    console.log('Subject:', payload.subject);
    console.log(payload.text);
    return;
  }

  const delivery = sendEmail(payload);
  if (!delivery.ok) {
    if (delivery.unconfigured) {
      console.log(`[candle-fvg-check] Email not delivered (SMTP unconfigured); leaving ${pendingAlerts.length} alert(s) pending.`);
    } else {
      console.error(`[candle-fvg-check] Email delivery failed (exit ${delivery.status}); leaving ${pendingAlerts.length} alert(s) pending.`);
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
          type: a.fvg.type,
          candle: a.candle.en,
          gapLow: a.fvg.gapLow,
          gapHigh: a.fvg.gapHigh,
          closeTime: a.fvg.rightTime,
          sentAt: new Date(nowMs),
        },
      },
      { upsert: true }
    );
  }
  for (const s of stateUpdates) {
    await stateCol.updateOne(
      { _id: s.stateId },
      { $set: { symbol: s.symbol, timeframe: s.tf, baselineTime: s.newBaseline, updatedAt: new Date(nowMs) } },
      { upsert: true }
    );
  }
  console.log(`[candle-fvg-check] Recorded ${pendingAlerts.length} sent alert(s).`);
}

main()
  .catch((err) => {
    console.error('[candle-fvg-check] Failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
