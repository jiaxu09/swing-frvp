#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { computeAllBarsFRVP } = require('../web/frvp.js');

const DATA_DIR = path.join(__dirname, '..', 'data');
const SYMBOLS = ['BTC', 'GOLD', 'SILVER', 'CL', 'NVDA', 'GOOGL', 'MU', 'SOXL', 'SP500', 'XYZ100', 'QQQ'];
const ATR_PERIOD = 20;
const ATR_MULTS = [1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];
const HORIZONS_BY_TF = { '4h': [5, 10], '1d': [5, 10] };

function loadKlines(symbol, tf) {
  const p = path.join(DATA_DIR, symbol, `klines_${tf}_full.json`);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function computeAtrPctSeries(klines, period) {
  const n = klines.length;
  const trPct = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const k = klines[i];
    const prevClose = i > 0 ? klines[i - 1].close : k.open;
    const tr = Math.max(k.high - k.low, Math.abs(k.high - prevClose), Math.abs(k.low - prevClose));
    trPct[i] = (tr / prevClose) * 100;
  }
  const atrPct = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i < period) continue;
    let sum = 0;
    for (let j = i - period; j < i; j++) sum += trPct[j];
    atrPct[i] = sum / period;
  }
  return atrPct;
}

function detectBreakout(k, frvp) {
  if (!frvp || frvp.vah == null || frvp.val == null) return null;
  const pctMove = ((k.close - k.open) / k.open) * 100;
  if (k.open <= frvp.vah && k.close > frvp.vah) return { type: 'UP', pctMove };
  if (k.open >= frvp.val && k.close < frvp.val) return { type: 'DOWN', pctMove };
  return null;
}

function backtestSymbolTf(symbol, tf) {
  const klines = loadKlines(symbol, tf);
  if (!klines || klines.length < ATR_PERIOD + 10) return null;
  const frvpSeries = computeAllBarsFRVP(klines);
  const atrPctSeries = computeAtrPctSeries(klines, ATR_PERIOD);
  const horizons = HORIZONS_BY_TF[tf];
  const events = [];

  for (let i = 0; i < klines.length; i++) {
    const k = klines[i];
    const frvp = frvpSeries[i];
    const atrPct = atrPctSeries[i];
    if (atrPct == null) continue;
    const b = detectBreakout(k, frvp);
    if (!b) continue;
    const row = { symbol, time: k.time, type: b.type, pctMove: b.pctMove, atrPct, atrMultiple: Math.abs(b.pctMove) / atrPct };
    for (const h of horizons) {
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

function summarize(events, mult, horizon) {
  const subset = events.filter((e) => e.atrMultiple >= mult && e['fwd' + horizon] !== undefined);
  if (subset.length === 0) return { mult, n: 0 };
  const avg = subset.reduce((s, e) => s + e['fwd' + horizon], 0) / subset.length;
  const winRate = subset.filter((e) => e['fwd' + horizon] > 0).length / subset.length;
  return { mult, n: subset.length, avgFwdPct: Number(avg.toFixed(3)), winRate: Number(winRate.toFixed(3)) };
}

function main() {
  for (const tf of ['4h', '1d']) {
    console.log(`\n\n######## TIMEFRAME ${tf} (ATR period=${ATR_PERIOD}) ########`);
    const allEvents = [];
    const perSymbol = {};
    for (const sym of SYMBOLS) {
      const ev = backtestSymbolTf(sym, tf);
      if (!ev) { console.log(`[skip] ${sym}: no/short data`); continue; }
      perSymbol[sym] = ev;
      allEvents.push(...ev);
    }

    for (const h of HORIZONS_BY_TF[tf]) {
      console.log(`\n=== ALL SYMBOLS | ATR-multiple threshold sweep | fwd${h} ===`);
      console.log(JSON.stringify(ATR_MULTS.map((m) => summarize(allEvents, m, h)), null, 0));
    }

    console.log(`\n--- Per-symbol breakdown at ATR-multiple>=1.5, fwd10 ---`);
    for (const sym of SYMBOLS) {
      const ev = perSymbol[sym];
      if (!ev) continue;
      const s = summarize(ev, 1.5, HORIZONS_BY_TF[tf][1]);
      console.log(`${sym}: n=${s.n} avgFwd=${s.avgFwdPct ?? 'n/a'}% winRate=${s.winRate != null ? (s.winRate * 100).toFixed(0) + '%' : 'n/a'}`);
    }

    console.log(`\n--- Per-symbol breakdown at ATR-multiple>=2.0, fwd10 ---`);
    for (const sym of SYMBOLS) {
      const ev = perSymbol[sym];
      if (!ev) continue;
      const s = summarize(ev, 2.0, HORIZONS_BY_TF[tf][1]);
      console.log(`${sym}: n=${s.n} avgFwd=${s.avgFwdPct ?? 'n/a'}% winRate=${s.winRate != null ? (s.winRate * 100).toFixed(0) + '%' : 'n/a'}`);
    }
  }
}

main();
