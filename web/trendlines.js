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

  const upperRaw = buildRawLine(highs);
  const lowerRaw = buildRawLine(lows);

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
  module.exports = Object.assign(existing, { computeTrendlines, buildRawLine, computeApex, projectLine });
}
