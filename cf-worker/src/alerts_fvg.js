import { find } from './d1.js';
import { sendEmail } from './resend.js';
import { formatNzt, formatPrice, escapeHtml } from './format.js';

const TIMEFRAMES = ['1d', '1w'];
const TF_STEP_MS = { '1d': 24 * 3600 * 1000, '1w': 7 * 24 * 3600 * 1000 };
const MAX_CATCHUP_AGE_MS = { '1d': 30 * 24 * 3600 * 1000, '1w': 60 * 24 * 3600 * 1000 };
// Detection only ever looks at the last 3 closed candles -- cap the read
// window per timeframe instead of pulling the full klines history.
const QUERY_WINDOW_MS = { '1d': 90 * 24 * 3600 * 1000, '1w': 180 * 24 * 3600 * 1000 };

function getClosedKlines(klines, tf, nowMs) {
  const step = TF_STEP_MS[tf];
  return klines.filter((k) => {
    const endMs = tf === '1w' ? k.time + 7 * 24 * 3600 * 1000 - 1 : k.close_time != null ? k.close_time : k.time + step - 1;
    return endMs <= nowMs;
  });
}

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

function makeAlertKey(symbol, tf, fvg) {
  return `fvg:${symbol}:${tf}:${fvg.type}:${fvg.rightTime}:${Math.round(fvg.gapLow * 100)}:${Math.round(fvg.gapHigh * 100)}`;
}

function buildEmailPayload(alerts, nowMs) {
  const summaryTags = [...new Set(alerts.map((a) => `${a.symbol} ${a.tf}`))].slice(0, 4).join(', ');
  const more = alerts.length > 4 ? ` 等${alerts.length}条` : '';
  const prefix = '[FRVP 阳阴线+FVG 信号]';
  const subject = `${prefix} 检测到 ${alerts.length} 个新信号 (${summaryTags}${more})`;

  const lines = [`触发模式: 定时自动检测 (Cloudflare Worker)`, `检测时间: ${formatNzt(nowMs)}`, `新信号数: ${alerts.length}`, ''];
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
    <p style="margin:0 0 14px;color:#4b5563;font-size:14px;">触发模式: <b>定时自动检测 (Cloudflare Worker)</b> · 检测时间: ${escapeHtml(formatNzt(nowMs))}</p>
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

export async function checkFvgAlerts(env, log) {
  const nowMs = Date.now();
  const symbols = await find(env, 'symbols', {}, { sort: { sort_order: 1 } });
  const pendingAlerts = [];
  const kvBaselineUpdates = [];

  for (const sym of symbols) {
    for (const tf of TIMEFRAMES) {
      const rawKlines = await find(env, 'klines', { symbol: sym.id, timeframe: tf }, {
        projection: { _id: 0, time: 1, open: 1, high: 1, low: 1, close: 1, volume: 1, close_time: 1 },
        sort: { time: 1 },
        extraWhere: 'time >= ?',
        extraParams: [nowMs - QUERY_WINDOW_MS[tf]],
      });
      const closedKlines = getClosedKlines(rawKlines, tf, nowMs);
      if (closedKlines.length < 3) continue;

      const fvg = detectFvgOnLastCandle(closedKlines);
      const latestClosed = closedKlines[closedKlines.length - 1];
      const stateKey = `fvg_state:${sym.id}:${tf}`;
      const existingBaseline = await env.FRVP_ALERTS_KV.get(stateKey);
      const latestClosedBarTime = latestClosed.time;

      if (existingBaseline == null) {
        await env.FRVP_ALERTS_KV.put(stateKey, String(latestClosedBarTime));
        log(`[fvg-check] Seeded baseline ${stateKey} @ ${formatNzt(latestClosedBarTime)}`);
        continue;
      }

      const baselineTime = Number(existingBaseline) || 0;
      const minAllowedTime = Math.max(baselineTime, nowMs - MAX_CATCHUP_AGE_MS[tf]);

      if (fvg && fvg.rightTime > minAllowedTime) {
        const key = makeAlertKey(sym.id, tf, fvg);
        const alreadySent = await env.FRVP_ALERTS_KV.get(key);
        if (!alreadySent) {
          pendingAlerts.push({ symbol: sym.id, tf, fvg, candle: candleDirection(latestClosed), close: latestClosed, key });
        }
      }
      kvBaselineUpdates.push({ stateKey, newBaseline: Math.max(baselineTime, latestClosedBarTime) });
    }
  }

  if (pendingAlerts.length === 0) {
    log(`[fvg-check] No new candle+FVG signals across ${symbols.length} symbol(s).`);
    return { sent: 0 };
  }

  pendingAlerts.sort((a, b) => a.fvg.rightTime - b.fvg.rightTime);
  const payload = buildEmailPayload(pendingAlerts, nowMs);
  const delivery = await sendEmail(env, payload);
  if (!delivery.ok) {
    log(`[fvg-check] Email delivery failed: ${delivery.status} ${delivery.error || ''}`);
    return { sent: 0, error: delivery.error };
  }

  for (const a of pendingAlerts) {
    await env.FRVP_ALERTS_KV.put(a.key, '1', {
      expirationTtl: 60 * 60 * 24 * 120,
      metadata: {
        kind: 'FVG', symbol: a.symbol, tf: a.tf, type: a.fvg.type,
        label: a.fvg.type === 'BULLISH_FVG' ? '看涨FVG' : '看跌FVG',
        detail: `缺口 ${a.fvg.gapLow} - ${a.fvg.gapHigh}`,
        sentAt: new Date(nowMs).toISOString(),
      },
    });
  }
  for (const u of kvBaselineUpdates) {
    await env.FRVP_ALERTS_KV.put(u.stateKey, String(u.newBaseline));
  }
  log(`[fvg-check] Sent email with ${pendingAlerts.length} alert(s).`);
  return { sent: pendingAlerts.length };
}
