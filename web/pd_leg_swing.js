/**
 * Port of the LuxAlgo-derived "Premium & Discount Zones" swing detection
 * (`pdLeg` in the SMC [Robust] Pine Script the user provided), NOT the
 * classic ta.pivothigh/pivotlow(len,len) symmetric-window algorithm used in
 * frvp_swing.js. This is a different, asymmetric test:
 *
 *   pdLeg(size):
 *     newLegHigh = high[size] > highest(high, size)   // over the size bars
 *                                                       // strictly AFTER
 *                                                       // index (i-size),
 *                                                       // i.e. bars
 *                                                       // (i-size+1..i)
 *     newLegLow  = low[size]  < lowest(low, size)
 *
 * In Pine, evaluated at "current" bar index i, `high[size]` reads the high
 * of bar (i - size), and `highest(size)` is the highest high over the most
 * recent `size` bars INCLUDING the current bar, i.e. bars (i-size+1 .. i).
 * So at bar i, a new leg-high is confirmed to have its peak at bar (i-size)
 * if that bar's high exceeds every bar from (i-size+1) to i.
 *
 * `ta.change(leg) != 0` fires pdStartOfNewLeg the bar leg flips value (i.e.
 * the first bar where newLegHigh XOR-like flips the leg state), which is
 * effectively "whichever of newLegHigh/newLegLow fires first after the
 * other was the last state" -- in practice, since newLegHigh forces leg=0
 * and newLegLow forces leg=1 and leg only updates on one of those being
 * true, a "new leg" event happens on any bar where newLegHigh is true while
 * leg was not already 0, or newLegLow is true while leg was not already 1.
 *
 * Confirmation lag: fixed at `size` bars (not `size` on each side like the
 * classic pivot). A peak at bar (i - size) is confirmed the moment bar i is
 * reached, i.e. exactly `size` bars after it -- half the lag of the
 * symmetric pivothigh/pivotlow(size,size) used elsewhere in this project.
 */

function detectPdLegPivots(klines, size) {
  const n = klines.length;
  const pivots = [];
  if (size < 1) return pivots;

  let leg = null; // 0 = bearish/just-had-a-high, 1 = bullish/just-had-a-low, null = not yet set

  // i is the "current" Pine bar index being evaluated; needs i - size >= 0
  // (to read high[size]/low[size]) and i - size + 1 >= 0 for the window,
  // i.e. i >= size.
  for (let i = size; i < n; i++) {
    const peakBarIdx = i - size;
    const peakHigh = klines[peakBarIdx].high;
    const peakLow = klines[peakBarIdx].low;

    // highest(high, size) / lowest(low, size) over bars (i-size+1 .. i)
    // inclusive of the current bar i.
    let windowHighest = -Infinity;
    let windowLowest = Infinity;
    for (let j = i - size + 1; j <= i; j++) {
      if (klines[j].high > windowHighest) windowHighest = klines[j].high;
      if (klines[j].low < windowLowest) windowLowest = klines[j].low;
    }

    const newLegHigh = peakHigh > windowHighest;
    const newLegLow = peakLow < windowLowest;

    // Pine assigns leg := 0 on newLegHigh, leg := 1 on newLegLow (newLegHigh
    // checked first in the ternary chain in pdLeg, so it takes priority if
    // both were somehow true in the same bar -- preserve that order).
    let newLeg = leg;
    if (newLegHigh) newLeg = 0;
    else if (newLegLow) newLeg = 1;

    if (newLeg !== leg) {
      // ta.change(leg) != 0 fires here
      if (newLeg === 0) {
        pivots.push({ barIndex: peakBarIdx, time: klines[peakBarIdx].time, type: 'H', price: peakHigh, confirmedAt: i });
      } else if (newLeg === 1) {
        pivots.push({ barIndex: peakBarIdx, time: klines[peakBarIdx].time, type: 'L', price: peakLow, confirmedAt: i });
      }
      leg = newLeg;
    }
  }

  return pivots;
}

if (typeof module !== "undefined" && module.exports) {
  const existing = module.exports || {};
  module.exports = Object.assign(existing, { detectPdLegPivots });
}
