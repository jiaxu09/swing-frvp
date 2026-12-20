#!/usr/bin/env node
/**
 * Diagnostic: step through pdLeg/pdTrailing for a symbol+timeframe and
 * print every leg flip (new swing high/low confirmed), so we can compare
 * against what TradingView shows on-screen.
 */
const path = require('path');
const frvp = require(path.join(__dirname, '../web/frvp.js'));

async function main() {
  const symbol = process.argv[2] || 'XYZ100';
  const tf = process.argv[3] || '4h';
  const size = Number(process.argv[4] || 50);

  const res = await fetch(`http://localhost:8000/api/klines?symbol=${symbol}&tf=${tf}`);
  const klines = await res.json();
  console.log(`Loaded ${klines.length} ${tf} bars for ${symbol}, swingSize=${size}`);

  // Re-implement the same stepping loop as computeAllBarsFRVP but log flips.
  const s = {
    leg: 0, prevLeg: 0, top: undefined, bottom: undefined,
    lastTopTime: undefined, lastBottomTime: undefined,
    lastTopIdx: 0, lastBottomIdx: 0, trendBias: 0,
    swingHighPrice: undefined, swingLowPrice: undefined,
    prevSwingHighPrice: undefined, prevSwingLowPrice: undefined,
    swingHighCrossed: false, swingLowCrossed: false, prevClose: undefined,
  };

  function fmt(t) { return new Date(t).toISOString(); }

  for (let i = 0; i < klines.length; i++) {
    const k = klines[i];
    if (s.top === undefined || k.high >= s.top) { s.top = k.high; s.lastTopTime = k.time; s.lastTopIdx = i; }
    if (s.bottom === undefined || k.low <= s.bottom) { s.bottom = k.low; s.lastBottomTime = k.time; s.lastBottomIdx = i; }

    if (size >= 1 && i >= size) {
      let winHighest = -Infinity, winLowest = Infinity;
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
        console.log(`[${i}] NEW SWING LOW  confirmed @ idx=${i - size} time=${fmt(klines[i - size].time)} low=${klines[i - size].low} (confirmed by bar idx=${i} ${fmt(k.time)})`);
      } else {
        s.top = klines[i - size].high;
        s.lastTopTime = klines[i - size].time;
        s.lastTopIdx = i - size;
        console.log(`[${i}] NEW SWING HIGH confirmed @ idx=${i - size} time=${fmt(klines[i - size].time)} high=${klines[i - size].high} (confirmed by bar idx=${i} ${fmt(k.time)})`);
      }
    }
    s.prevClose = k.close;
  }

  console.log('--- FINAL STATE ---');
  console.log('top:', s.top, 'at', fmt(s.lastTopTime), 'idx', s.lastTopIdx);
  console.log('bottom:', s.bottom, 'at', fmt(s.lastBottomTime), 'idx', s.lastBottomIdx);
  console.log('startIdx (min of the two):', Math.min(s.lastTopIdx, s.lastBottomIdx));
  console.log('startTime:', fmt(klines[Math.min(s.lastTopIdx, s.lastBottomIdx)].time));
}

main().catch((e) => { console.error(e); process.exit(1); });
