#!/usr/bin/env node
/**
 * Check all configured symbols (or a subset via --symbols) in MongoDB for
 * newly confirmed liquidity traps (BULL_TRAP / BEAR_TRAP) and email alerts
 * via scripts/send_email.py.
 *
 * Key guarantees:
 *   1. Evaluates ONLY fully closed candles (ignores live mid-bar fluctuations).
 *   2. Uses the exact same detector (web/liquidity_traps.js) and per-timeframe
 *      TRAP_PARAMS as the web UI.
 *   3. Deduplicates sent alerts in MongoDB (`trap_alerts` + `trap_alert_state`)
 *      so each signal is emailed at most once, and the very first run/seed
 *      does not spam historical signals.
 *   4. Only marks an alert as notified AFTER email delivery succeeds.
 *
 * Usage:
 *   node scripts/check_trap_alerts.js [--symbols BTC,GOLD] [--mode timer|boot] [--seed] [--dry-run]
 */
require('dotenv').config();
const path = require('path');
const { spawnSync } = require('child_process');
const { getDb, closeDb } = require('../lib/mongo');
const { detectLiquidityTraps } = require('../web/liquidity_traps.js');

const TRAP_PARAMS = {
  '1h': { pivotLen: 7, reclaimBars: 6, zThresh: 0.4, minSweepPct: 0.009, minReclaimPct: 0.004, cooldownBars: 7 },
  '4h': { pivotLen: 5, reclaimBars: 6, zThresh: -10, minSweepPct: 0.006, minReclaimPct: 0.003, cooldownBars: 5 },
  '1d': { pivotLen: 5, reclaimBars: 6, zThresh: -10, minSweepPct: 0.015, minReclaimPct: 0.0075, cooldownBars: 5 },
  '1w': { pivotLen: 3, reclaimBars: 6, zThresh: -10, minSweepPct: 0.02, minReclaimPct: 0.01, cooldownBars: 3 },
};

const TF_STEP_MS = {
  '1h': 3600 * 1000,
  '4h': 4 * 3600 * 1000,
  '1d': 24 * 3600 * 1000,
  '1w': 7 * 24 * 3600 * 1000,
};

// Catch-up window if machine was powered off (e.g. overnight or weekend).
const MAX_CATCHUP_AGE_MS = {
  '1h': 7 * 24 * 3600 * 1000,
  '4h': 14 * 24 * 3600 * 1000,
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

function makeAlertKey(symbol, tf, trap) {
  return `${symbol}:${tf}:${trap.type}:${trap.reclaimTime}:${Math.round(trap.levelPrice * 100)}`;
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
  const prefix = isBoot ? '[FRVP 开机补测]' : '[FRVP 诱多/诱空信号]';
  const subject = `${prefix} 检测到 ${alerts.length} 个新信号 (${summaryTags}${more})`;

  const lines = [
    `触发模式: ${isBoot ? '开机联网补测（检查关机期间新信号）' : '定时自动检测'}`,
    `检测时间: ${formatNzt(nowMs)}`,
    `新信号数: ${alerts.length}`,
    '',
  ];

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

  const rowsHtml = alerts
    .map((a) => {
      const t = a.trap;
      const isBull = t.type === 'BULL_TRAP';
      const badgeColor = isBull ? '#d97706' : '#0891b2';
      const cnType = isBull ? '诱多 (BULL_TRAP)' : '诱空 (BEAR_TRAP)';
      const sweepPct = (((t.sweepExtreme - t.levelPrice) / t.levelPrice) * 100).toFixed(2);
      return `
        <tr>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(a.symbol)}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(a.tf)}</span></td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><span style="color:${badgeColor};font-weight:bold;">${escapeHtml(cnType)}</span></td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(formatPrice(t.levelPrice))}<br><span style="color:#6b7280;font-size:12px;">${escapeHtml(formatNzt(t.levelTime))}</span></td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(formatPrice(t.sweepExtreme))} (${sweepPct > 0 ? '+' : ''}${sweepPct}%)<br><span style="color:#6b7280;font-size:12px;">${escapeHtml(formatNzt(t.sweepTime))}</span></td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(formatPrice(t.reclaimClose))}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(formatNzt(t.reclaimTime))} (${escapeHtml(t.note)})</span></td>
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
          <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">关键摆动位</th>
          <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">扫损极值</th>
          <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">收回确认</th>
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
  const alertsCol = db.collection('trap_alerts');
  const stateCol = db.collection('trap_alert_state');

  await alertsCol.createIndex({ key: 1 }, { unique: true, name: 'uniq_trap_alert_key' });

  let symbols = await symbolsCol.find({}, { projection: { _id: 0 } }).sort({ order: 1 }).toArray();
  if (opts.symbols) {
    const wanted = new Set(opts.symbols);
    symbols = symbols.filter((s) => wanted.has(s.id));
  }

  const pendingAlerts = [];
  const stateUpdates = [];

  for (const sym of symbols) {
    const timeframes = sym.source === 'binance' ? ['1h', '4h', '1d', '1w'] : ['4h', '1d', '1w'];

    for (const tf of timeframes) {
      const rawKlines = await klinesCol
        .find({ symbol: sym.id, timeframe: tf }, { projection: { _id: 0, time: 1, open: 1, high: 1, low: 1, close: 1, volume: 1, close_time: 1 } })
        .sort({ time: 1 })
        .toArray();

      const closedKlines = getClosedKlines(rawKlines, tf, nowMs);
      if (closedKlines.length < 15) continue;

      const traps = detectLiquidityTraps(closedKlines, TRAP_PARAMS[tf]);
      const stateId = `${sym.id}:${tf}`;
      const existingState = await stateCol.findOne({ _id: stateId });
      const latestClosedBarTime = closedKlines[closedKlines.length - 1].time;
      const maxReclaimTime = traps.length > 0 ? traps[traps.length - 1].reclaimTime : 0;

      // Initialize baseline on first run (or explicit --seed) without spamming historical traps.
      if (opts.seed || !existingState) {
        const baselineTime = Math.max(maxReclaimTime, latestClosedBarTime);
        if (!opts.dryRun) {
          await stateCol.updateOne(
            { _id: stateId },
            { $set: { symbol: sym.id, timeframe: tf, baselineTime, updatedAt: new Date(nowMs) } },
            { upsert: true }
          );
        }
        console.log(`[trap-check] Seeded baseline ${stateId} @ ${formatNzt(baselineTime)} (traps=${traps.length})`);
        continue;
      }

      const baselineTime = existingState.baselineTime || 0;
      const minAllowedTime = Math.max(baselineTime, nowMs - MAX_CATCHUP_AGE_MS[tf]);

      const candidates = traps.filter((t) => t.reclaimTime > minAllowedTime);
      for (const t of candidates) {
        const key = makeAlertKey(sym.id, tf, t);
        const alreadySent = await alertsCol.findOne({ key }, { projection: { _id: 1 } });
        if (!alreadySent) {
          pendingAlerts.push({ symbol: sym.id, label: sym.label, tf, trap: t, key });
        }
      }

      stateUpdates.push({ stateId, symbol: sym.id, tf, newBaseline: Math.max(baselineTime, maxReclaimTime) });
    }
  }

  if (opts.seed) {
    console.log('[trap-check] Baseline initialization complete.');
    return;
  }

  if (pendingAlerts.length === 0) {
    console.log(`[trap-check] No new traps (${opts.mode}) across ${symbols.length} symbol(s).`);
    return;
  }

  pendingAlerts.sort((a, b) => a.trap.reclaimTime - b.trap.reclaimTime);
  const payload = buildEmailPayload(pendingAlerts, opts.mode, nowMs);

  if (opts.dryRun) {
    console.log('[trap-check] DRY RUN — would send email:');
    console.log('Subject:', payload.subject);
    console.log(payload.text);
    return;
  }

  const delivery = sendEmail(payload);
  if (!delivery.ok) {
    if (delivery.unconfigured) {
      console.log(`[trap-check] Email not delivered (SMTP unconfigured); leaving ${pendingAlerts.length} alert(s) pending.`);
    } else {
      console.error(`[trap-check] Email delivery failed (exit ${delivery.status}); leaving ${pendingAlerts.length} alert(s) pending.`);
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
          type: a.trap.type,
          levelPrice: a.trap.levelPrice,
          sweepExtreme: a.trap.sweepExtreme,
          reclaimClose: a.trap.reclaimClose,
          reclaimTime: a.trap.reclaimTime,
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
  console.log(`[trap-check] Recorded ${pendingAlerts.length} sent alert(s).`);
}

main()
  .catch((err) => {
    console.error('[trap-check] Failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
