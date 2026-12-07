import { find, findOne } from './d1.js';
import { sendEmail } from './resend.js';
import { formatNzt, formatPrice, escapeHtml } from './format.js';

const TIMEFRAME = '4h';
const TF_STEP_MS = 4 * 3600 * 1000;
const MAX_CATCHUP_AGE_MS = 14 * 24 * 3600 * 1000;
const DEFAULT_PCT_THRESHOLD = 3.5;
const VOLUME_SMA_LEN = 20;

function getClosedKlines(klines, nowMs) {
  return klines.filter((k) => {
    const endMs = k.close_time != null ? k.close_time : k.time + TF_STEP_MS - 1;
    return endMs <= nowMs;
  });
}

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

// Volume-confirmed breakout: no %-move threshold required, but the
// candle must break cleanly across VAH/VAL *and* its volume must exceed
// the 20-bar average volume (i.e. it's a "放量" candle), to filter out
// low-conviction noise breaks.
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
  const volSma20 = volSum / VOLUME_SMA_LEN;
  if (!(volume > volSma20)) return null;

  const pctMove = ((close - open) / open) * 100;
  if (open <= frvpSnap.vah && close > frvpSnap.vah) {
    return { type: 'VOL_VAH_BREAK_UP', pctMove, level: frvpSnap.vah, volume, volSma20 };
  }
  if (open >= frvpSnap.val && close < frvpSnap.val) {
    return { type: 'VOL_VAL_BREAK_DOWN', pctMove, level: frvpSnap.val, volume, volSma20 };
  }
  return null;
}

function makeAlertKey(symbol, tf, kline, breakout) {
  return `va:${symbol}:${tf}:${breakout.type}:${kline.time}:${Math.round(breakout.level * 100)}`;
}

function buildEmailPayload(alerts, nowMs) {
  const summaryTags = [...new Set(alerts.map((a) => `${a.symbol} ${a.tf}`))].slice(0, 4).join(', ');
  const more = alerts.length > 4 ? ` 等${alerts.length}条` : '';
  const prefix = '[FRVP 大K穿VA信号]';
  const subject = `${prefix} 检测到 ${alerts.length} 个新信号 (${summaryTags}${more})`;

  const typeLabel = (type) => {
    switch (type) {
      case 'VAH_BREAK_UP': return '大阳线突破VAH (VAH_BREAK_UP)';
      case 'VAL_BREAK_DOWN': return '大阴线跌破VAL (VAL_BREAK_DOWN)';
      case 'VOL_VAH_BREAK_UP': return '放量突破VAH (VOL_VAH_BREAK_UP)';
      case 'VOL_VAL_BREAK_DOWN': return '放量跌破VAL (VOL_VAL_BREAK_DOWN)';
      default: return type;
    }
  };
  const isUpType = (type) => type === 'VAH_BREAK_UP' || type === 'VOL_VAH_BREAK_UP';

  const lines = [`触发模式: 定时自动检测 (Cloudflare Worker)`, `检测时间: ${formatNzt(nowMs)}`, `新信号数: ${alerts.length}`, ''];
  for (const a of alerts) {
    const b = a.breakout;
    const cnType = typeLabel(b.type);
    lines.push(
      `• [${a.symbol} | ${a.tf}] ${cnType}`,
      `  涨跌幅: ${b.pctMove > 0 ? '+' : ''}${b.pctMove.toFixed(2)}%`,
      `  突破水平: ${formatPrice(b.level)}`,
      `  收盘价: ${formatPrice(a.kline.close)} (${formatNzt(a.kline.time)})`,
    );
    if (b.volume != null && b.volSma20 != null) {
      lines.push(`  成交量: ${b.volume.toFixed(2)} (SMA20: ${b.volSma20.toFixed(2)}, ${(b.volume / b.volSma20).toFixed(2)}x)`);
    }
    lines.push('');
  }

  const rowsHtml = alerts.map((a) => {
    const b = a.breakout;
    const isUp = isUpType(b.type);
    const badgeColor = isUp ? '#16a34a' : '#dc2626';
    const cnType = typeLabel(b.type);
    const volText = b.volume != null && b.volSma20 != null
      ? `${(b.volume / b.volSma20).toFixed(2)}x SMA20`
      : '-';
    return `<tr>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(a.symbol)}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(a.tf)}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><span style="color:${badgeColor};font-weight:bold;">${escapeHtml(cnType)}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${b.pctMove > 0 ? '+' : ''}${b.pctMove.toFixed(2)}%</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(formatPrice(b.level))}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(volText)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;"><b>${escapeHtml(formatPrice(a.kline.close))}</b><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(formatNzt(a.kline.time))}</span></td>
    </tr>`;
  }).join('');

  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111827;max-width:760px;">
    <h2 style="margin:0 0 8px;">${escapeHtml(prefix)} 发现 ${alerts.length} 个新信号</h2>
    <p style="margin:0 0 14px;color:#4b5563;font-size:14px;">触发模式: <b>定时自动检测 (Cloudflare Worker)</b> · 检测时间: ${escapeHtml(formatNzt(nowMs))}</p>
    <table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #e5e7eb;">
      <thead><tr style="background:#f9fafb;text-align:left;">
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">标的/周期</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">信号类型</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">涨跌幅</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">突破水平</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">量能</th>
        <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">收盘价</th>
      </tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>`;

  return { subject, text: lines.join('\n'), html };
}

export async function checkVaBreakoutAlerts(env, log, pctThreshold = DEFAULT_PCT_THRESHOLD) {
  const nowMs = Date.now();
  const symbolRows = await find(env, 'symbols', {}, { sort: { sort_order: 1 } });
  const symbols = symbolRows.map((s) => s.id);
  const pendingAlerts = [];
  const kvBaselineUpdates = [];

  // Only the most recent few closed 4h candles are ever relevant to this
  // check (it only looks at the latest closed bar) -- cap the read window
  // instead of pulling the whole klines history every run. Widened a bit
  // beyond 14 days so there are always >=20 prior closed bars to compute
  // the volume SMA20 for the volume-confirmed breakout check.
  const QUERY_WINDOW_MS = 20 * 24 * 3600 * 1000; // 20 days of 4h candles
  for (const symbol of symbols) {
    const rawKlines = await find(env, 'klines', { symbol, timeframe: TIMEFRAME }, {
      projection: { _id: 0, time: 1, open: 1, high: 1, low: 1, close: 1, close_time: 1, volume: 1 },
      sort: { time: 1 },
      extraWhere: 'time >= ?',
      extraParams: [nowMs - QUERY_WINDOW_MS],
    });
    const closedKlines = getClosedKlines(rawKlines, nowMs);
    if (closedKlines.length < 1) continue;

    const latestIdx = closedKlines.length - 1;
    const latestClosed = closedKlines[latestIdx];
    const stateKey = `va_state:${symbol}:${TIMEFRAME}`;
    const existingBaseline = await env.FRVP_ALERTS_KV.get(stateKey);
    const latestClosedBarTime = latestClosed.time;

    if (existingBaseline == null) {
      await env.FRVP_ALERTS_KV.put(stateKey, String(latestClosedBarTime));
      log(`[va-check] Seeded baseline ${stateKey} @ ${formatNzt(latestClosedBarTime)}`);
      continue;
    }

    const baselineTime = Number(existingBaseline) || 0;
    const minAllowedTime = Math.max(baselineTime, nowMs - MAX_CATCHUP_AGE_MS);

    if (latestClosedBarTime > minAllowedTime) {
      const frvpSnap = await findOne(env, 'frvp_snapshots', { symbol, timeframe: TIMEFRAME, time: latestClosedBarTime });
      const breakout = detectVaBreakout(latestClosed, frvpSnap, pctThreshold);
      if (breakout) {
        const key = makeAlertKey(symbol, TIMEFRAME, latestClosed, breakout);
        const alreadySent = await env.FRVP_ALERTS_KV.get(key);
        if (!alreadySent) {
          pendingAlerts.push({ symbol, tf: TIMEFRAME, kline: latestClosed, breakout, key });
        }
      }
      // Volume-confirmed breakout: independent of the %-move threshold, so
      // it can fire on its own, or alongside the pct-based breakout above
      // (they use distinct alert keys / types so both can be reported).
      const volBreakout = detectVolumeVaBreakout(closedKlines, latestIdx, frvpSnap);
      if (volBreakout) {
        const volKey = makeAlertKey(symbol, TIMEFRAME, latestClosed, volBreakout);
        const volAlreadySent = await env.FRVP_ALERTS_KV.get(volKey);
        if (!volAlreadySent) {
          pendingAlerts.push({ symbol, tf: TIMEFRAME, kline: latestClosed, breakout: volBreakout, key: volKey });
        }
      }
    }
    kvBaselineUpdates.push({ stateKey, newBaseline: Math.max(baselineTime, latestClosedBarTime) });
  }

  if (pendingAlerts.length === 0) {
    log(`[va-check] No new VA breakout signals across ${symbols.length} symbol(s).`);
    return { sent: 0 };
  }

  pendingAlerts.sort((a, b) => a.kline.time - b.kline.time);
  const payload = buildEmailPayload(pendingAlerts, nowMs);
  const delivery = await sendEmail(env, payload);
  if (!delivery.ok) {
    log(`[va-check] Email delivery failed: ${delivery.status} ${delivery.error || ''}`);
    return { sent: 0, error: delivery.error };
  }

  for (const a of pendingAlerts) {
    await env.FRVP_ALERTS_KV.put(a.key, '1', {
      expirationTtl: 60 * 60 * 24 * 120,
      metadata: {
        kind: 'VA_BREAKOUT', symbol: a.symbol, tf: a.tf, type: a.breakout.type,
        label: a.breakout.type === 'VAH_BREAK_UP' ? '大阳线收盘站上 VAH'
          : a.breakout.type === 'VOL_VAH_BREAK_UP' ? '放量突破 VAH'
            : a.breakout.type === 'VOL_VAL_BREAK_DOWN' ? '放量跌破 VAL' : '大阴线收盘跌破 VAL',
        detail: `${a.breakout.pctMove > 0 ? '+' : ''}${a.breakout.pctMove.toFixed(2)}% · 水平 ${a.breakout.level}`,
        sentAt: new Date(nowMs).toISOString(),
      },
    });
  }
  for (const u of kvBaselineUpdates) {
    await env.FRVP_ALERTS_KV.put(u.stateKey, String(u.newBaseline));
  }
  log(`[va-check] Sent email with ${pendingAlerts.length} alert(s).`);
  return { sent: pendingAlerts.length };
}
