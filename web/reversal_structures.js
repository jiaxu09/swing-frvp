/**
 * Classic top/bottom reversal structure detector (price-action + volume).
 * JS port of scripts/detect_reversal_structures.py — logic must stay in sync.
 */

function volumeZScores(klines, lookback = 20) {
  const n = klines.length;
  const z = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const start = Math.max(0, i - lookback);
    const window = klines.slice(start, i).map(k => k.volume);
    if (window.length < 3) continue;
    const mu = window.reduce((a, b) => a + b, 0) / window.length;
    const variance = window.reduce((a, b) => a + (b - mu) * (b - mu), 0) / window.length;
    const sd = Math.sqrt(variance) || 1e-9;
    z[i] = (klines[i].volume - mu) / sd;
  }
  return z;
}

function detectReversalStructures(klines, opts = {}) {
  const zThresh = opts.zThresh != null ? opts.zThresh : 2.0;
  const lookback = opts.lookback != null ? opts.lookback : 12;
  const confirmBars = opts.confirmBars != null ? opts.confirmBars : 3;
  const minRetracePct = opts.minRetracePct != null ? opts.minRetracePct : 0.015;

  const n = klines.length;
  const z = volumeZScores(klines, 20);
  const events = [];

  for (let i = lookback; i < n; i++) {
    if (z[i] < zThresh) continue;
    const bar = klines[i];

    let recentHigh = -Infinity;
    let recentHighIdx = i;
    for (let j = Math.max(0, i - lookback); j <= i; j++) {
      if (klines[j].high > recentHigh) {
        recentHigh = klines[j].high;
        recentHighIdx = j;
      }
    }
    const isBearBar = bar.close < bar.open;
    const dropPct = (recentHigh - bar.close) / recentHigh;
    if (isBearBar && dropPct >= minRetracePct && recentHighIdx <= i) {
      const end = Math.min(i + 1 + confirmBars, n);
      let confirmed = true;
      for (let j = i; j < end; j++) {
        if (klines[j].high > recentHigh) { confirmed = false; break; }
      }
      if (confirmed) {
        events.push({
          type: 'TOP',
          pivotIndex: recentHighIdx,
          pivotTime: klines[recentHighIdx].time,
          pivotPrice: recentHigh,
          triggerIndex: i,
          triggerTime: bar.time,
          triggerClose: bar.close,
          dropPct: dropPct * 100,
          volumeZ: z[i],
        });
      }
    }

    let recentLow = Infinity;
    for (let j = Math.max(0, i - lookback); j <= i; j++) {
      if (klines[j].low < recentLow) recentLow = klines[j].low;
    }
    const makesNewLow = bar.low <= recentLow * 1.0005;
    if (makesNewLow) {
      const end = Math.min(i + 1 + confirmBars, n);
      let held = true;
      for (let j = i; j < end; j++) {
        if (klines[j].low < recentLow * (1 - 0.003)) { held = false; break; }
      }
      if (held) {
        events.push({
          type: 'BOTTOM',
          pivotIndex: i,
          pivotTime: bar.time,
          pivotPrice: bar.low,
          triggerIndex: i,
          triggerTime: bar.time,
          triggerClose: bar.close,
          volumeZ: z[i],
        });
      }
    }
  }

  events.sort((a, b) => a.triggerIndex - b.triggerIndex);

  const deduped = [];
  for (const e of events) {
    const last = deduped[deduped.length - 1];
    if (last && last.type === e.type && e.triggerIndex - last.triggerIndex <= lookback) {
      if (e.volumeZ > last.volumeZ) deduped[deduped.length - 1] = e;
    } else {
      deduped.push(e);
    }
  }

  const continuationWindow = lookback * 2;
  const filtered = [];
  let lastTop = null;
  let lastBottom = null;
  for (const e of deduped) {
    if (e.type === 'TOP') {
      if (lastTop && (e.triggerIndex - lastTop.index) <= continuationWindow && e.pivotPrice <= lastTop.price) continue;
      lastTop = { price: e.pivotPrice, index: e.triggerIndex };
      filtered.push(e);
    } else {
      if (lastBottom && (e.triggerIndex - lastBottom.index) <= continuationWindow && e.pivotPrice >= lastBottom.price) continue;
      lastBottom = { price: e.pivotPrice, index: e.triggerIndex };
      filtered.push(e);
    }
  }
  return filtered;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { detectReversalStructures, volumeZScores };
}
