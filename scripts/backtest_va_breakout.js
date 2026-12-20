#!/usr/bin/env node
/**
 * Backtest: "big candle breaks through 4H VAH/VAL, then trend continues".
 */
const fs = require('fs');
const path = require('path');
const { computeAllBarsFRVP } = require('../web/frvp.js');

const DATA_DIR = path.join(__dirname, '..', 'data');
const SYMBOLS = ['BTC', 'GOLD', 'SILVER', 'CL', 'NVDA', 'GOOGL', 'MU', 'SOXL', 'SP500', 'XYZ100', 'QQQ'];
const HORIZONS = [1, 3, 5, 10, 20];
const THRESHOLDS = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 6, 7, 8];

function loadKlines(symbol) {
  const p = path.join(DATA_DIR, symbol, 'klines_4h_full.json');
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function detectBreakout(k, frvp) {
  if (!frvp || frvp.vah == null || frvp.val == null) return null;
  const pctMove = ((k.close - k.open) / k.open) * 100;
  if (k.open <= frvp.vah && k.close > frvp.vah) return { type: 'UP', pctMove, level: frvp.vah };
  if (k.open >= frvp.val && k.close < frvp.val) return { type: 'DOWN', pctMove, level: frvp.val };
  return null;
}

function backtestSymbol(symbol) {
  const klines = loadKlines(symbol);
  if (!klines || klines.length < 60) return null;
  const frvpSeries = computeAllBarsFRVP(klines);
  const events = [];

  for (let i = 0; i < klines.length; i++) {
    const k = klines[i];
    const frvp = frvpSeries[i];
    const b = detectBreakout(k, frvp);
    if (!b) continue;
    const row = { symbol, i, time: k.time, type: b.type, pctMove: b.pctMove, close: k.close };
    for (const h of HORIZONS) {
      const j = i + h;
      if (j < klines.length) {
        const fwdRet = ((klines[j].close - k.close) / k.close) * 100;
        row['fwd' + h] = b.type === 'UP' ? fwdRet : -fwdRet;
      }
    }
    events.push(row);
  }
  return events;
}

function summarizeByThreshold(allEvents, horizon) {
  const rows = [];
  for (const th of THRESHOLDS) {
    const subset = allEvents.filter((e) => Math.abs(e.pctMove) >= th && e['fwd' + horizon] !== undefined);
    if (subset.length === 0) { rows.push({ th, n: 0 }); continue; }
    const avg = subset.reduce((s, e) => s + e['fwd' + horizon], 0) / subset.length;
    const winRate = subset.filter((e) => e['fwd' + horizon] > 0).length / subset.length;
    const median = subset.map((e) => e['fwd' + horizon]).sort((a, b) => a - b)[Math.floor(subset.length / 2)];
    rows.push({ th, n: subset.length, avgFwdPct: Number(avg.toFixed(3)), medianFwdPct: Number(median.toFixed(3)), winRate: Number(winRate.toFixed(3)) });
  }
  return rows;
}

function main() {
  const allEvents = [];
  const perSymbol = {};
  for (const sym of SYMBOLS) {
    const ev = backtestSymbol(sym);
    if (!ev) { console.log(`[skip] ${sym}: no/short data`); continue; }
    perSymbol[sym] = ev;
    allEvents.push(...ev);
    console.log(`[${sym}] total breakout candles (any size): ${ev.length}`);
  }

  console.log('\n=== Specific candles check (BTC 4H) ===');
  const targets = [
    { label: '03 Dec 2026 17:00 NZT', ms: Date.parse('2026-12-03T17:00:00+13:00') },
    { label: '20 Aug 2026 00:00 NZT', ms: Date.parse('2026-08-20T00:00:00+12:00') },
    { label: '06 Nov 2026 01:00 NZT', ms: Date.parse('2026-11-06T01:00:00+13:00') },
  ];
  const btcEvents = perSymbol['BTC'] || [];
  for (const t of targets) {
    const match = btcEvents.find((e) => Math.abs(e.time - t.ms) < 4 * 3600 * 1000);
    if (match) {
      console.log(`${t.label}: FOUND breakout type=${match.type} pctMove=${match.pctMove.toFixed(2)}% fwd5=${match.fwd5 != null ? match.fwd5.toFixed(2) + '%' : 'n/a'} fwd10=${match.fwd10 != null ? match.fwd10.toFixed(2) + '%' : 'n/a'}`);
    } else {
      console.log(`${t.label}: NOT a VAH/VAL-crossing breakout per current FRVP def`);
    }
  }

  console.log('\n=== BTC-only: threshold sweep (fwd5, fwd10) ===');
  console.log(JSON.stringify(summarizeByThreshold(btcEvents, 5), null, 2));
  console.log(JSON.stringify(summarizeByThreshold(btcEvents, 10), null, 2));

  console.log('\n=== ALL SYMBOLS combined: threshold sweep (fwd5, fwd10) ===');
  console.log(JSON.stringify(summarizeByThreshold(allEvents, 5), null, 2));
  console.log(JSON.stringify(summarizeByThreshold(allEvents, 10), null, 2));

  console.log('\n=== Per-symbol breakdown at pct>=3.5%, fwd10 ===');
  for (const sym of SYMBOLS) {
    const ev = perSymbol[sym];
    if (!ev) continue;
    const subset = ev.filter((e) => Math.abs(e.pctMove) >= 3.5 && e.fwd10 !== undefined);
    if (subset.length === 0) { console.log(`${sym}: 0 events at >=3.5%`); continue; }
    const avg = subset.reduce((s, e) => s + e.fwd10, 0) / subset.length;
    const winRate = subset.filter((e) => e.fwd10 > 0).length / subset.length;
    console.log(`${sym}: n=${subset.length} avgFwd10=${avg.toFixed(2)}% winRate=${(winRate * 100).toFixed(0)}%`);
  }

  fs.writeFileSync(path.join(__dirname, '..', 'data', 'backtest_va_breakout_events.json'), JSON.stringify(perSymbol));
  console.log('\nSaved raw events to data/backtest_va_breakout_events.json');
}

main();
