/**
 * "Connect the dots" trend-line detection from SMC-style swing pivots.
 *
 * For a given timeframe's klines and a swing-pivot `size` parameter:
 *   1. Runs detectPdLegPivots(klines, size) to get confirmed 'H' and 'L' pivots.
 *   2. Connects the most recent 2 'H' pivots (upper) and most recent 2 'L' pivots (lower).
 *   3. Caps future extension to the timeframe's own horizon (`tfHorizonBars` of
 *      its own `tfStepMs` past `lastBar.time`) and, when upper/lower converge in
 *      the future, truncates shortly past the intersection apex.
 *   4. Projects points onto `displayGrid` and emits EVERY future slot after
 *      `lastHistIdx` using constant per-bar-index slope, so Lightweight Charts'
 *      index-based time axis renders a dead-straight line with zero kinks.
 */

const _detectPdLegPivots =
  typeof detectPdLegPivots === "function"
    ? detectPdLegPivots
    : require("./pd_leg_swing.js").detectPdLegPivots;

function computeTrendlines(klines, params) {
  const size = params.size;
  const pivots = _detectPdLegPivots(klines, size);

  const highs = pivots.filter(p => p.type === "H");
  const lows = pivots.filter(p => p.type === "L");

  const lastBar = klines[klines.length - 1];
  const tfStepMs = params.tfStepMs || 0;
  const tfHorizonBars = params.tfHorizonBars != null ? params.tfHorizonBars : 15;

  // Prefer anchored tangent lines (mimics manual drawing); fall back to the
  // legacy "connect last two pivots" line when no valid tangent exists.
  const upperRaw = buildTangentLine(klines, highs, "upper") || buildRawLine(highs);
  const lowerRaw = buildTangentLine(klines, lows, "lower") || buildRawLine(lows);

  let maxEndTime = tfStepMs > 0 ? lastBar.time + tfHorizonBars * tfStepMs : lastBar.time;

  const apex = computeApex(upperRaw, lowerRaw);
  if (apex && tfStepMs > 0) {
    const latestAnchorTime = Math.max(upperRaw.p2.time, lowerRaw.p2.time);
    if (apex.time > latestAnchorTime && apex.time > lastBar.time) {
      maxEndTime = Math.min(maxEndTime, apex.time + 2 * tfStepMs);
    }
  }

  const displayGrid = params.displayGrid || null;
  const lastHistIdx = params.lastHistIdx != null ? params.lastHistIdx : (displayGrid ? displayGrid.length - 1 : 0);

  const upper = upperRaw ? projectLine(upperRaw, lastBar, maxEndTime, displayGrid, lastHistIdx) : null;
  const lower = lowerRaw ? projectLine(lowerRaw, lastBar, maxEndTime, displayGrid, lastHistIdx) : null;

  return { upper, lower, pivots, apex };
}

function buildRawLine(pivotList) {
  if (pivotList.length < 2) return null;
  const p1 = pivotList[pivotList.length - 2];
  const p2 = pivotList[pivotList.length - 1];
  if (p2.time === p1.time) return null;
  const slope = (p2.price - p1.price) / (p2.time - p1.time);
  return {
    p1: { time: p1.time, price: p1.price },
    p2: { time: p2.time, price: p2.price },
    slope,
  };
}

/**
 * Anchored tangent trend line.
 *  - lower: anchor = lowest low since the 2nd-to-last L pivot; the line from the
 *    anchor with the MINIMUM slope to any later low is the support tangent
 *    (no later low is below it). Valid only if slope > 0.
 *  - upper: mirrored with highs, MAXIMUM slope, valid only if slope < 0.
 * Minimum is anchor + 1 tangent point; `touches` (within TANGENT_TOUCH_TOL)
 * is reported as a strength indicator.
 */
const TANGENT_MIN_GAP_BARS = 3;   // tangent point must be >= 3 bars after anchor
const TANGENT_TOUCH_TOL = 0.0015; // 0.15% counts as a touch

function buildTangentLine(klines, pivotList, side) {
  const n = klines.length;
  if (n < 10) return null;
  const isLower = side === "lower";
  const val = (k) => (isLower ? k.low : k.high);

  // Search window starts at the 2nd-to-last pivot of this side (or 100 bars back).
  let from = Math.max(0, n - 100);
  if (pivotList.length >= 2) from = pivotList[pivotList.length - 2].barIndex;
  else if (pivotList.length === 1) from = pivotList[0].barIndex;

  // Anchor = extreme of the window (exclude the still-forming last bar).
  const last = n - 2;
  let a = from;
  for (let i = from; i <= last; i++) {
    if (isLower ? val(klines[i]) < val(klines[a]) : val(klines[i]) > val(klines[a])) a = i;
  }
  const pa = val(klines[a]), ta = klines[a].time;

  let best = null, bestSlope = null;
  for (let j = a + TANGENT_MIN_GAP_BARS; j <= last; j++) {
    const s = (val(klines[j]) - pa) / (klines[j].time - ta);
    if (bestSlope === null || (isLower ? s < bestSlope : s > bestSlope)) { bestSlope = s; best = j; }
  }
  if (best === null) return null;
  if (isLower ? bestSlope <= 0 : bestSlope >= 0) return null;

  let touches = 1;
  for (let j = a + 1; j <= last; j++) {
    const lineVal = pa + bestSlope * (klines[j].time - ta);
    if (Math.abs(val(klines[j]) - lineVal) / lineVal <= TANGENT_TOUCH_TOL) touches++;
  }
  const p2 = klines[best];
  return {
    p1: { time: ta, price: pa },
    p2: { time: p2.time, price: val(p2) },
    slope: bestSlope,
    touches,
    mode: "tangent",
  };
}

function computeApex(upper, lower) {
  if (!upper || !lower) return null;
  const denom = upper.slope - lower.slope;
  if (Math.abs(denom) < 1e-18) return null;
  const tApex = (lower.p2.price - upper.p2.price + upper.slope * upper.p2.time - lower.slope * lower.p2.time) / denom;
  const pApex = upper.p2.price + upper.slope * (tApex - upper.p2.time);
  return { time: tApex, price: pApex };
}

/**
 * Project a raw 2-point line onto [p1.time .. maxEndTime] on `displayGrid`.
 * All future slots (> lastHistIdx) up to `endIdx` are emitted explicitly so
 * Lightweight Charts creates one equal-width bar slot per step, and values
 * are interpolated linearly in grid-index space so the visual slope on screen
 * stays strictly constant across p1 -> p2 -> future margin.
 */
function projectLine(raw, lastBar, maxEndTime, displayGrid, lastHistIdx) {
  const { p1, p2, slope } = raw;
  const valueAtCalendar = (t) => p2.price + slope * (t - p2.time);

  if (displayGrid && displayGrid.length > 0) {
    const startLimit = Math.max(p1.time, displayGrid[0]);
    const endLimit = Math.min(maxEndTime, displayGrid[displayGrid.length - 1]);

    const startIdx = lowerBound(displayGrid, startLimit);
    const endIdx = upperBound(displayGrid, endLimit) - 1;

    if (startIdx >= displayGrid.length || endIdx < 0 || endIdx <= startIdx) {
      return null;
    }

    const valStart = valueAtCalendar(displayGrid[startIdx]);
    const p2IdxRaw = lowerBound(displayGrid, p2.time);
    const hasMidAnchor = p2IdxRaw > startIdx && p2IdxRaw <= endIdx;
    const anchorIdx = hasMidAnchor ? p2IdxRaw : endIdx;
    const valAnchor = valueAtCalendar(displayGrid[anchorIdx]);
    const barSlope = (valAnchor - valStart) / (anchorIdx - startIdx);
    const valueAtIdx = (idx) => valStart + barSlope * (idx - startIdx);

    const points = [{ time: displayGrid[startIdx], value: valStart }];

    if (hasMidAnchor && p2IdxRaw <= lastHistIdx) {
      points.push({ time: displayGrid[p2IdxRaw], value: valueAtIdx(p2IdxRaw) });
    }

    const futureStart = Math.max(startIdx + 1, lastHistIdx + 1);
    if (futureStart <= endIdx) {
      for (let idx = futureStart; idx <= endIdx; idx++) {
        points.push({ time: displayGrid[idx], value: valueAtIdx(idx) });
      }
    } else if (!hasMidAnchor || p2IdxRaw < endIdx) {
      points.push({ time: displayGrid[endIdx], value: valueAtIdx(endIdx) });
    }

    return { p1, p2, slope, barSlope, points };
  }

  const points = [
    { time: p1.time, value: p1.price },
    { time: p2.time, value: p2.price },
  ];
  const endTime = Math.max(lastBar.time, maxEndTime);
  if (endTime > p2.time) {
    points.push({ time: endTime, value: valueAtCalendar(endTime) });
  }
  return { p1, p2, slope, points };
}

function lowerBound(arr, target) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(arr, target) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

if (typeof module !== "undefined" && module.exports) {
  const existing = module.exports || {};
  module.exports = Object.assign(existing, { computeTrendlines, buildRawLine, buildTangentLine, computeApex, projectLine });
}
