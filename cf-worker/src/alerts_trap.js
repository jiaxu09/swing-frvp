import { detectLiquidityTraps } from './liquidity_traps.js';
import { find } from './d1.js';
import { sendEmail } from './resend.js';
import { formatNzt, formatPrice, escapeHtml } from './format.js';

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

const MAX_CATCHUP_AGE_MS = {
  '1h': 7 * 24 * 3600 * 1000,
  '4h': 14 * 24 * 3600 * 1000,
  '1d': 30 * 24 * 3600 * 1000,
  '1w': 60 * 24 * 3600 * 1000,
};

function getClosedKlines(klines, tf, nowMs) {
  const step = TF_STEP_MS[tf];
  return klines.filter((k) => {
    const endMs = tf === '1w' ? k.time + 7 * 24 * 3600 * 1000 - 1 : k.close_time != null ? k.close_time : k.time + step - 1;
    return endMs <= nowMs;
  });
}

function makeAlertKey(symbol, tf, trap) {
  return `trap:${symbol}:${tf}:${trap.type}:${trap.reclaimTime}:${Math.round(trap.levelPrice * 100)}`;
}

function buildEmailPayload(alerts, nowMs) {
  const summaryTags = [...new Set(alerts.map((a) => `${a.symbol} ${a.tf}`))].slice(0, 4).join(', ');
  const more = alerts.length > 4 ? ` 等${alerts.length}条` : '';
  const prefix = '[FRVP 诱多/诱空信号]';
  const subject = `${prefix} 检测到 ${alerts.length} 个新信号 (${summaryTags}${more})`;

  const lines = [`触发模式: 定时自动检测 (Cloudflare Worker)`, `检测时间: ${formatNzt(nowMs)}`, `新信号数: ${alerts.length}`, ''];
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
    <h2 style="margin:0 0 8px;">${escapeHtml(prefix)} 发现 ${alerts.length} 个新信号</h2>
    <p style="margin:0 0 14px;color:#4b5563;font-size:14px;">触发模式: <b>定时自动检测 (Cloudflare Worker)</b> · 检测时间: ${escapeHtml(formatNzt(nowMs))}</p>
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

export async function checkTrapAlerts(env, log) {
  const nowMs = Date.now();
  const symbols = await find(env, 'symbols', {}, { sort: { sort_order: 1 } });
  const pendingAlerts = [];
  const kvBaselineUpdates = [];

  for (const sym of symbols) {
    const timeframes = sym.source === 'binance' ? ['1h', '4h', '1d', '1w'] : ['4h', '1d', '1w'];
    for (const tf of timeframes) {
      // Cap the read window per timeframe to a few multiples of the
      // catch-up window instead of reading the entire klines history on
      // every cron tick (pivot/reclaim detection never needs more than
      // this much lookback).
      const QUERY_WINDOW_MS = MAX_CATCHUP_AGE_MS[tf] * 2;
      const rawKlines = await find(env, 'klines', { symbol: sym.id, timeframe: tf }, {
        projection: { _id: 0, time: 1, open: 1, high: 1, low: 1, close: 1, volume: 1, close_time: 1 },
        sort: { time: 1 },
        extraWhere: 'time >= ?',
        extraParams: [nowMs - QUERY_WINDOW_MS],
      });
      const closedKlines = getClosedKlines(rawKlines, tf, nowMs);
      if (closedKlines.length < 15) continue;

      const traps = detectLiquidityTraps(closedKlines, TRAP_PARAMS[tf]);
      const stateKey = `trap_state:${sym.id}:${tf}`;
      const existingBaseline = await env.FRVP_ALERTS_KV.get(stateKey);
      const latestClosedBarTime = closedKlines[closedKlines.length - 1].time;
      const maxReclaimTime = traps.length > 0 ? traps[traps.length - 1].reclaimTime : 0;

      if (existingBaseline == null) {
        const baselineTime = Math.max(maxReclaimTime, latestClosedBarTime);
        await env.FRVP_ALERTS_KV.put(stateKey, String(baselineTime));
        log(`[trap-check] Seeded baseline ${stateKey} @ ${formatNzt(baselineTime)}`);
        continue;
      }

      const baselineTime = Number(existingBaseline) || 0;
      const minAllowedTime = Math.max(baselineTime, nowMs - MAX_CATCHUP_AGE_MS[tf]);
      const candidates = traps.filter((t) => t.reclaimTime > minAllowedTime);

      for (const t of candidates) {
        const key = makeAlertKey(sym.id, tf, t);
        const alreadySent = await env.FRVP_ALERTS_KV.get(key);
        if (!alreadySent) {
          pendingAlerts.push({ symbol: sym.id, tf, trap: t, key });
        }
      }
      kvBaselineUpdates.push({ stateKey, newBaseline: Math.max(baselineTime, maxReclaimTime) });
    }
  }

  if (pendingAlerts.length === 0) {
    log(`[trap-check] No new traps across ${symbols.length} symbol(s).`);
    return { sent: 0 };
  }

  pendingAlerts.sort((a, b) => a.trap.reclaimTime - b.trap.reclaimTime);
  const payload = buildEmailPayload(pendingAlerts, nowMs);
  const delivery = await sendEmail(env, payload);
  if (!delivery.ok) {
    log(`[trap-check] Email delivery failed: ${delivery.status} ${delivery.error || ''}`);
    return { sent: 0, error: delivery.error };
  }

  for (const a of pendingAlerts) {
    await env.FRVP_ALERTS_KV.put(a.key, '1', {
      expirationTtl: 60 * 60 * 24 * 120,
      metadata: {
        kind: 'TRAP', symbol: a.symbol, tf: a.tf, type: a.trap.type,
        label: a.trap.type === 'BULL_TRAP' ? '诱多陷阱' : '诱空陷阱',
        detail: `扫荡 ${a.trap.sweepExtreme} · 收回 ${a.trap.reclaimClose}`,
        sentAt: new Date(nowMs).toISOString(),
      },
    });
  }
  for (const u of kvBaselineUpdates) {
    await env.FRVP_ALERTS_KV.put(u.stateKey, String(u.newBaseline));
  }
  log(`[trap-check] Sent email with ${pendingAlerts.length} alert(s).`);
  return { sent: pendingAlerts.length };
}
