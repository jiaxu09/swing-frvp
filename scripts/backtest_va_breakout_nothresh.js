#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { computeAllBarsFRVP } = require('../web/frvp.js');

const DATA_DIR = path.join(__dirname, '..', 'data');
const SYMBOLS = ['BTC', 'GOLD', 'SILVER', 'CL', 'NVDA', 'GOOGL', 'MU', 'SOXL', 'SP500', 'XYZ100', 'QQQ'];
const HORIZONS = [1, 3, 5, 10, 20];

function loadKlines(symbol) {
  const p = path.join(DATA_DIR, symbol, 'klines_4h_full.json');
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function detectBreakout(k, frvp) {
  if (!frvp || frvp.vah == null || frvp.val == null) return null;
  const pctMove = ((k.close - k.open) / k.open) * 100;
  if (k.open <= frvp.vah && k.close > frvp.vah) return { type: 'UP', pctMove };
  if (k.open >= frvp.val && k.close < frvp.val) return { type: 'DOWN', pctMove };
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
    const row = { symbol, i, time: k.time, type: b.type, pctMove: b.pctMove };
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

function summarize(events, horizon) {
  const subset = events.filter((e) => e['fwd' + horizon] !== undefined);
  if (subset.length === 0) return { n: 0 };
  const avg = subset.reduce((s, e) => s + e['fwd' + horizon], 0) / subset.length;
  const winRate = subset.filter((e) => e['fwd' + horizon] > 0).length / subset.length;
  const median = subset.map((e) => e['fwd' + horizon]).sort((a, b) => a - b)[Math.floor(subset.length / 2)];
  return { n: subset.length, avgFwdPct: Number(avg.toFixed(3)), medianFwdPct: Number(median.toFixed(3)), winRate: Number(winRate.toFixed(3)) };
}

function main() {
  const allEvents = [];
  const perSymbol = {};
  for (const sym of SYMBOLS) {
    const ev = backtestSymbol(sym);
    if (!ev) { console.log(`[skip] ${sym}: no/short data`); continue; }
    perSymbol[sym] = ev;
    allEvents.push(...ev);
  }

  console.log('\n=== ANY-MAGNITUDE VA breakout (4H) — per symbol ===');
  for (const sym of SYMBOLS) {
    const ev = perSymbol[sym];
    if (!ev) continue;
    const up = ev.filter(e => e.type === 'UP').length;
    const down = ev.filter(e => e.type === 'DOWN').length;
    console.log(`\n${sym}: total events=${ev.length} (UP=${up}, DOWN=${down})`);
    for (const h of HORIZONS) {
      const s = summarize(ev, h);
      if (s.n === 0) continue;
      console.log(`  fwd${h}: n=${s.n} avg=${s.avgFwdPct}% median=${s.medianFwdPct}% win=${(s.winRate*100).toFixed(0)}%`);
    }
  }

  console.log('\n=== ANY-MAGNITUDE VA breakout (4H) — ALL SYMBOLS COMBINED ===');
  for (const h of HORIZONS) {
    const s = summarize(allEvents, h);
    console.log(`fwd${h}: n=${s.n} avg=${s.avgFwdPct}% median=${s.medianFwdPct}% win=${(s.winRate*100).toFixed(0)}%`);
  }

  console.log('\n=== ANY-MAGNITUDE VA breakout (4H) — ALL SYMBOLS EXCLUDING BTC ===');
  const nonBtc = allEvents.filter(e => e.symbol !== 'BTC');
  for (const h of HORIZONS) {
    const s = summarize(nonBtc, h);
    console.log(`fwd${h}: n=${s.n} avg=${s.avgFwdPct}% median=${s.medianFwdPct}% win=${(s.winRate*100).toFixed(0)}%`);
  }
}

main();
