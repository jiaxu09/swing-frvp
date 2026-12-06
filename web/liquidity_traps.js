/**
 * Liquidity trap detector (bull traps / bear traps) -- v2, pivot-based.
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

function detectSwingPivots(klines, pivotLen = 3) {
  const n = klines.length;
  const pivots = [];
  for (let i = pivotLen; i < n - pivotLen; i++) {
    const hi = klines[i].high;
    const lo = klines[i].low;
    let isHigh = true;
    let isLow = true;
    for (let j = i - pivotLen; j <= i + pivotLen; j++) {
      if (j === i) continue;
      if (klines[j].high >= hi) isHigh = false;
      if (klines[j].low <= lo) isLow = false;
      if (!isHigh && !isLow) break;
    }
    if (isHigh) pivots.push({ index: i, time: klines[i].time, type: 'H', price: hi });
    if (isLow) pivots.push({ index: i, time: klines[i].time, type: 'L', price: lo });
  }
  return pivots;
}

function detectLiquidityTraps(klines, opts = {}) {
  const pivotLen = opts.pivotLen != null ? opts.pivotLen : 3;
  const reclaimBars = opts.reclaimBars != null ? opts.reclaimBars : 6;
  const zThresh = opts.zThresh != null ? opts.zThresh : -10;
  const minSweepPct = opts.minSweepPct != null ? opts.minSweepPct : 0.0025;
  const minReclaimPct = opts.minReclaimPct != null ? opts.minReclaimPct : 0.001;
  const cooldownBars = opts.cooldownBars != null ? opts.cooldownBars : 3;

  const n = klines.length;
  const z = volumeZScores(klines, 20);
  const pivots = detectSwingPivots(klines, pivotLen);

  const highPivots = pivots.filter(p => p.type === 'H');
  const lowPivots = pivots.filter(p => p.type === 'L');

  function latestConfirmedPivot(pivotList, i) {
    let best = null;
    for (const p of pivotList) {
      if (p.index >= i) break;
      if (p.index + pivotLen > i) continue;
      best = p;
    }
    return best;
  }

  const events = [];
  let lastBullSweepIdx = -Infinity;
  let lastBearSweepIdx = -Infinity;

  for (let i = pivotLen; i < n; i++) {
    const bar = klines[i];

    const priorHighPivot = latestConfirmedPivot(highPivots, i);
    if (priorHighPivot && i - lastBullSweepIdx > cooldownBars) {
      const level = priorHighPivot.price;
      if (bar.high > level * (1 + minSweepPct)) {
        let reclaimed = null;
        if (bar.close < level * (1 - minReclaimPct)) {
          reclaimed = { bar, idx: i, note: 'same-bar reclaim' };
        } else {
          for (let j = i + 1; j <= Math.min(i + reclaimBars, n - 1); j++) {
            if (klines[j].close < level * (1 - minReclaimPct) && z[j] >= zThresh) {
              reclaimed = { bar: klines[j], idx: j, note: `reclaimed bar+${j - i}` };
              break;
            }
          }
        }
        if (reclaimed) {
          events.push({
            type: 'BULL_TRAP',
            levelIndex: priorHighPivot.index, levelPrice: level, levelTime: priorHighPivot.time,
            sweepIndex: i, sweepTime: bar.time, sweepExtreme: bar.high,
            reclaimIndex: reclaimed.idx, reclaimTime: reclaimed.bar.time, reclaimClose: reclaimed.bar.close,
            volumeZ: z[reclaimed.idx], note: reclaimed.note,
          });
          lastBullSweepIdx = i;
        }
      }
    }

    const priorLowPivot = latestConfirmedPivot(lowPivots, i);
    if (priorLowPivot && i - lastBearSweepIdx > cooldownBars) {
      const level = priorLowPivot.price;
      if (bar.low < level * (1 - minSweepPct)) {
        let reclaimed = null;
        if (bar.close > level * (1 + minReclaimPct)) {
          reclaimed = { bar, idx: i, note: 'same-bar reclaim' };
        } else {
          for (let j = i + 1; j <= Math.min(i + reclaimBars, n - 1); j++) {
            if (klines[j].close > level * (1 + minReclaimPct) && z[j] >= zThresh) {
              reclaimed = { bar: klines[j], idx: j, note: `reclaimed bar+${j - i}` };
              break;
            }
          }
        }
        if (reclaimed) {
          events.push({
            type: 'BEAR_TRAP',
            levelIndex: priorLowPivot.index, levelPrice: level, levelTime: priorLowPivot.time,
            sweepIndex: i, sweepTime: bar.time, sweepExtreme: bar.low,
            reclaimIndex: reclaimed.idx, reclaimTime: reclaimed.bar.time, reclaimClose: reclaimed.bar.close,
            volumeZ: z[reclaimed.idx], note: reclaimed.note,
          });
          lastBearSweepIdx = i;
        }
      }
    }
  }

  events.sort((a, b) => a.sweepIndex - b.sweepIndex);

  const deduped = [];
  for (const e of events) {
    const dup = deduped.find(d =>
      d.type === e.type &&
      Math.abs(d.reclaimIndex - e.reclaimIndex) <= 2 &&
      Math.abs(d.levelPrice - e.levelPrice) / d.levelPrice < 0.005
    );
    if (dup) {
      if (e.sweepIndex < dup.sweepIndex) {
        dup.sweepIndex = e.sweepIndex;
        dup.sweepTime = e.sweepTime;
        dup.sweepExtreme = e.sweepExtreme;
      }
      continue;
    }
    deduped.push(e);
  }
  return deduped;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { detectLiquidityTraps, volumeZScores, detectSwingPivots };
}
