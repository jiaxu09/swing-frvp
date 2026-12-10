/**
 * Fixed Range Volume Profile (FRVP) computed from the SMC [Robust] Pine Script's
 * LuxAlgo "Premium & Discount Zones + Strong/Weak Highs/Lows" swing logic
 * (`pdTrailing` + `pdLeg(size)`).
 *
 * Defaults match the user's specification:
 *   - swingSize = 50 (uniform across 4h, 1d, 1w)
 *   - rowSize = 100
 *   - valueAreaPct = 70
 *   - Range: from the earlier of Swing High / Swing Low to the bar being evaluated
 *     [min(lastTopIdx, lastBottomIdx) .. endIdx] (TradingView Extend Right)
 */

const FRVP_DEFAULT_SWING_SIZE = 50;
const FRVP_DEFAULT_ROW_SIZE = 100;
const FRVP_DEFAULT_VA_PCT = 70;

function createPdTrailingState() {
  return {
    leg: 0,
    prevLeg: 0,
    top: undefined,
    bottom: undefined,
    lastTopTime: undefined,
    lastBottomTime: undefined,
    lastTopIdx: 0,
    lastBottomIdx: 0,
    trendBias: 0,
    swingHighPrice: undefined,
    swingLowPrice: undefined,
    prevSwingHighPrice: undefined,
    prevSwingLowPrice: undefined,
    swingHighCrossed: false,
    swingLowCrossed: false,
    prevClose: undefined,
  };
}

function stepPdTrailingState(s, klines, i, size) {
  const k = klines[i];

  // pdUpdateTrailingExtremes()
  if (s.top === undefined || k.high >= s.top) {
    s.top = k.high;
    s.lastTopTime = k.time;
    s.lastTopIdx = i;
  }
  if (s.bottom === undefined || k.low <= s.bottom) {
    s.bottom = k.low;
    s.lastBottomTime = k.time;
    s.lastBottomIdx = i;
  }

  // pdLeg(size)
  if (size >= 1 && i >= size) {
    let winHighest = -Infinity;
    let winLowest = Infinity;
    for (let j = i - size + 1; j <= i; j++) {
      if (klines[j].high > winHighest) winHighest = klines[j].high;
      if (klines[j].low < winLowest) winLowest = klines[j].low;
    }
    const newLegHigh = klines[i - size].high > winHighest;
    const newLegLow = klines[i - size].low < winLowest;
    if (newLegHigh) s.leg = 0;
    else if (newLegLow) s.leg = 1;
  }

  const change = s.leg - s.prevLeg;
  s.prevLeg = s.leg;

  if (change !== 0) {
    if (change === 1) {
      s.bottom = klines[i - size].low;
      s.lastBottomTime = klines[i - size].time;
      s.lastBottomIdx = i - size;
      s.swingLowPrice = s.bottom;
      s.swingLowCrossed = false;
    } else {
      s.top = klines[i - size].high;
      s.lastTopTime = klines[i - size].time;
      s.lastTopIdx = i - size;
      s.swingHighPrice = s.top;
      s.swingHighCrossed = false;
    }
  }

  // ta.crossover(close, pdSwingHighPrice) / ta.crossunder(close, pdSwingLowPrice)
  if (
    s.swingHighPrice !== undefined &&
    s.prevSwingHighPrice !== undefined &&
    s.prevClose !== undefined &&
    s.prevClose <= s.prevSwingHighPrice &&
    k.close > s.swingHighPrice &&
    !s.swingHighCrossed
  ) {
    s.trendBias = 1;
    s.swingHighCrossed = true;
  }
  if (
    s.swingLowPrice !== undefined &&
    s.prevSwingLowPrice !== undefined &&
    s.prevClose !== undefined &&
    s.prevClose >= s.prevSwingLowPrice &&
    k.close < s.swingLowPrice &&
    !s.swingLowCrossed
  ) {
    s.trendBias = -1;
    s.swingLowCrossed = true;
  }

  s.prevClose = k.close;
  s.prevSwingHighPrice = s.swingHighPrice;
  s.prevSwingLowPrice = s.swingLowPrice;
}

function summarizePdState(s) {
  return {
    top: s.top,
    bottom: s.bottom,
    lastTopTime: s.lastTopTime,
    lastBottomTime: s.lastBottomTime,
    lastTopIdx: s.lastTopIdx,
    lastBottomIdx: s.lastBottomIdx,
    trendBias: s.trendBias,
    highStrength: s.trendBias === -1 ? "Strong" : "Weak",
    lowStrength: s.trendBias === 1 ? "Strong" : "Weak",
  };
}

/**
 * Port of `pdUpdateTrailingExtremes` + `pdLeg` + `pdTrendBias` from the
 * SMC [Robust] Pine Script. Returns the final swing high/low state at the
 * end of `klines`.
 */
function detectPdTrailingSwing(klines, size = FRVP_DEFAULT_SWING_SIZE) {
  const n = klines ? klines.length : 0;
  if (n === 0) return null;

  const s = createPdTrailingState();
  for (let i = 0; i < n; i++) {
    stepPdTrailingState(s, klines, i, size);
  }
  return summarizePdState(s);
}

/**
 * Bars used to distribute volume across price rows. When lower-timeframe
 * klines are supplied (TradingView-style intrabar resolution), use them for
 * the covered part of [startIdx..endIdx]; fall back to the base bars for
 * any portion before the lower-TF history begins.
 */
function collectVolumeBars(klines, startIdx, endIdx, lower) {
  if (!Array.isArray(lower) || lower.length === 0) return klines.slice(startIdx, endIdx + 1);
  const startT = klines[startIdx].time;
  const endBar = klines[endIdx];
  const nextT = endIdx + 1 < klines.length
    ? klines[endIdx + 1].time
    : (endBar.close_time != null ? endBar.close_time + 1 : Infinity);
  const lowFirst = lower[0].time;
  const out = [];
  for (let i = startIdx; i <= endIdx && klines[i].time < lowFirst; i++) out.push(klines[i]);
  const from = Math.max(startT, lowFirst);
  let lo = 0;
  let hi = lower.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (lower[m].time < from) lo = m + 1; else hi = m;
  }
  for (let j = lo; j < lower.length && lower[j].time < nextT; j++) out.push(lower[j]);
  return out;
}

function computeBarFRVPFromRange(klines, swing, endIdx, rowSize, valueAreaPct, lowerKlines) {
  const startIdx = Math.min(swing.lastTopIdx, swing.lastBottomIdx);
  const endBar = klines[endIdx];
  const startTime = klines[startIdx].time;
  const endTime = endBar.time;
  const barCount = endIdx - startIdx + 1;

  let minPrice = swing.bottom;
  let maxPrice = swing.top;
  for (let i = startIdx; i <= endIdx; i++) {
    if (klines[i].low < minPrice) minPrice = klines[i].low;
    if (klines[i].high > maxPrice) maxPrice = klines[i].high;
  }

  const base = {
    time: endTime,
    close_time: endBar.close_time != null ? endBar.close_time : endTime,
    startTime,
    endTime,
    startIdx,
    endIdx,
    bars: barCount,
    barCount,
    top: swing.top,
    bottom: swing.bottom,
    highStrength: swing.highStrength,
    lowStrength: swing.lowStrength,
    trendBias: swing.trendBias,
  };

  const priceSpan = maxPrice - minPrice;
  if (priceSpan <= 0 || rowSize < 1) {
    const mid = (minPrice + maxPrice) / 2;
    return { ...base, vah: maxPrice, poc: mid, val: minPrice };
  }

  const step = priceSpan / rowSize;
  const rows = new Float64Array(rowSize);
  let totalVolume = 0;

  const volumeBars = collectVolumeBars(klines, startIdx, endIdx, lowerKlines);
  for (const b of volumeBars) {
    const vol = b.volume || 0;
    if (vol <= 0) continue;
    totalVolume += vol;

    const range = b.high - b.low;
    if (range <= 0) {
      const idx = Math.min(rowSize - 1, Math.max(0, Math.floor((b.close - minPrice) / step)));
      rows[idx] += vol;
    } else {
      const firstRow = Math.max(0, Math.floor((b.low - minPrice) / step));
      const lastRow = Math.min(rowSize - 1, Math.floor((b.high - minPrice) / step));
      for (let r = firstRow; r <= lastRow; r++) {
        const rLow = minPrice + r * step;
        const rHigh = rLow + step;
        const overlap = Math.min(b.high, rHigh) - Math.max(b.low, rLow);
        if (overlap > 0) {
          rows[r] += vol * (overlap / range);
        }
      }
    }
  }

  if (totalVolume <= 0) {
    const mid = (minPrice + maxPrice) / 2;
    return { ...base, vah: maxPrice, poc: mid, val: minPrice };
  }

  let pocIdx = 0;
  for (let r = 1; r < rowSize; r++) {
    if (rows[r] > rows[pocIdx]) pocIdx = r;
  }

  const targetVol = totalVolume * (valueAreaPct / 100);
  let vaVol = rows[pocIdx];
  let lowIdx = pocIdx;
  let highIdx = pocIdx;

  while (vaVol < targetVol && (lowIdx > 0 || highIdx < rowSize - 1)) {
    const upVol = highIdx + 1 < rowSize ? rows[highIdx + 1] : -1;
    const dnVol = lowIdx - 1 >= 0 ? rows[lowIdx - 1] : -1;
    if (upVol >= dnVol) {
      highIdx++;
      vaVol += rows[highIdx];
    } else {
      lowIdx--;
      vaVol += rows[lowIdx];
    }
  }

  const round2 = (v) => Math.round(v * 100) / 100;
  const binMid = (idx) => round2(minPrice + (idx + 0.5) * step);

  return {
    ...base,
    vah: binMid(highIdx),
    poc: binMid(pocIdx),
    val: binMid(lowIdx),
  };
}

/**
 * Compute FRVP at the final bar of `klines`.
 */
function computeSwingFRVP(klines, options = {}) {
  const n = klines ? klines.length : 0;
  if (n === 0) return null;

  const swingSize = options.swingSize != null ? options.swingSize : FRVP_DEFAULT_SWING_SIZE;
  const rowSize = options.rowSize != null ? options.rowSize : FRVP_DEFAULT_ROW_SIZE;
  const valueAreaPct = options.valueAreaPct != null ? options.valueAreaPct : FRVP_DEFAULT_VA_PCT;

  const swing = detectPdTrailingSwing(klines, swingSize);
  return computeBarFRVPFromRange(klines, swing, n - 1, rowSize, valueAreaPct, options.lowerKlines);
}

/**
 * Compute per-bar FRVP snapshots for every bar `0 .. klines.length - 1`
 * (for Replay and offline JSON export).
 */
function computeAllBarsFRVP(klines, options = {}) {
  const n = klines ? klines.length : 0;
  if (n === 0) return [];

  const swingSize = options.swingSize != null ? options.swingSize : FRVP_DEFAULT_SWING_SIZE;
  const rowSize = options.rowSize != null ? options.rowSize : FRVP_DEFAULT_ROW_SIZE;
  const valueAreaPct = options.valueAreaPct != null ? options.valueAreaPct : FRVP_DEFAULT_VA_PCT;

  const s = createPdTrailingState();
  const out = new Array(n);

  for (let i = 0; i < n; i++) {
    stepPdTrailingState(s, klines, i, swingSize);
    const snap = computeBarFRVPFromRange(klines, summarizePdState(s), i, rowSize, valueAreaPct, options.lowerKlines);
    out[i] = {
      time: snap.time,
      close_time: snap.close_time,
      startTime: snap.startTime,
      bars: snap.bars,
      top: snap.top,
      bottom: snap.bottom,
      highStrength: snap.highStrength,
      lowStrength: snap.lowStrength,
      vah: snap.vah,
      poc: snap.poc,
      val: snap.val,
    };
  }
  return out;
}

/**
 * Binary search the latest FRVP snapshot at or before `targetMs`.
 * When `byCloseTime` is true (for higher timeframes during Replay), requires
 * `entry.close_time <= targetMs` so unclosed higher-TF bars never leak.
 */
function findFRVPAtTime(series, targetMs, byCloseTime = false) {
  if (!series || series.length === 0) return null;
  let lo = 0;
  let hi = series.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = byCloseTime ? series[mid].close_time : series[mid].time;
    if (t <= targetMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (ans < 0) return null;
  const item = series[ans];
  return {
    ...item,
    endTime: item.time,
    barCount: item.bars,
  };
}

if (typeof module !== "undefined" && module.exports) {
  const existing = module.exports || {};
  module.exports = Object.assign(existing, {
    FRVP_DEFAULT_SWING_SIZE,
    FRVP_DEFAULT_ROW_SIZE,
    FRVP_DEFAULT_VA_PCT,
    detectPdTrailingSwing,
    computeSwingFRVP,
    computeAllBarsFRVP,
    findFRVPAtTime,
  });
}
