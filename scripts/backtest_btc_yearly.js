#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { computeAllBarsFRVP } = require('../web/frvp.js');

const DATA_DIR = path.join(__dirname, '..', 'data');
const THRESH = 3.5;
const HORIZONS_BY_TF = { '4h': [5, 10], '1d': [5, 10] };

function loadKlines(tf) {
  const p = path.join(DATA_DIR, 'BTC', `klines_${tf}_full.json`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function detectBreakout(k, frvp) {
  if (!frvp || frvp.vah == null || frvp.val == null) return null;
  const pctMove = ((k.close - k.open) / k.open) * 100;
  if (k.open <= frvp.vah && k.close > frvp.vah) return { type: 'UP', pctMove };
  if (k.open >= frvp.val && k.close < frvp.val) return { type: 'DOWN', pctMove };
  return null;
}

function runTf(tf) {
  const klines = loadKlines(tf);
  const frvpSeries = computeAllBarsFRVP(klines);
  const horizons = HORIZONS_BY_TF[tf];
  const events = [];

  for (let i = 0; i < klines.length; i++) {
    const k = klines[i];
    const frvp = frvpSeries[i];
    const b = detectBreakout(k, frvp);
    if (!b || Math.abs(b.pctMove) < THRESH) continue;
    const row = { year: new Date(k.time).getUTCFullYear(), time: k.time, type: b.type, pctMove: b.pctMove };
    for (const h of horizons) {
      const j = i + h;
      if (j < klines.length) {
        const fwdRet = ((klines[j].close - k.close) / k.close) * 100;
        row['fwd' + h] = b.type === 'UP' ? fwdRet : -fwdRet;
      }
    }
    events.push(row);
  }

  const byYear = {};
  for (const e of events) {
    byYear[e.year] = byYear[e.year] || [];
    byYear[e.year].push(e);
  }

  console.log(`\n=== BTC ${tf} | pctMove>=${THRESH}% | total events=${events.length} ===`);
  const years = Object.keys(byYear).sort();
  for (const y of years) {
    const evs = byYear[y];
    const line = [`year=${y}`, `n=${evs.length}`];
    for (const h of horizons) {
      const subset = evs.filter((e) => e['fwd' + h] !== undefined);
      if (subset.length === 0) { line.push(`fwd${h}: n/a`); continue; }
      const avg = subset.reduce((s, e) => s + e['fwd' + h], 0) / subset.length;
      const winRate = subset.filter((e) => e['fwd' + h] > 0).length / subset.length;
      line.push(`fwd${h}: avg=${avg.toFixed(2)}% win=${(winRate * 100).toFixed(0)}% (n=${subset.length})`);
    }
    console.log(line.join(' | '));
  }

  for (const h of horizons) {
    const subset = events.filter((e) => e['fwd' + h] !== undefined);
    if (subset.length === 0) continue;
    const avg = subset.reduce((s, e) => s + e['fwd' + h], 0) / subset.length;
    const winRate = subset.filter((e) => e['fwd' + h] > 0).length / subset.length;
    console.log(`OVERALL fwd${h}: avg=${avg.toFixed(2)}% win=${(winRate * 100).toFixed(0)}% (n=${subset.length})`);
  }
}

runTf('4h');
runTf('1d');
