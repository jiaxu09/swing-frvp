#!/usr/bin/env node
// Export point-in-time 4h FRVP snapshots using the exact GitHub Pages defaults.
const fs = require("fs");
const path = require("path");
const { computeAllBarsFRVP } = require("../appwrite-functions/frvp-sync/src/frvp.cjs");
const src = path.join(__dirname, "data", "btcusdt_4h.json");
const out = path.join(__dirname, "data", "btcusdt_4h_frvp.json");
const raw = JSON.parse(fs.readFileSync(src, "utf8"));
const bars = raw.map((k) => ({
  time: k.t,
  close_time: k.t + 4 * 3600_000 - 1,
  open: k.o, high: k.h, low: k.l, close: k.c, volume: k.v,
}));
const snapshots = computeAllBarsFRVP(bars, { swingSize: 50, rowSize: 100, valueAreaPct: 70 });
fs.writeFileSync(out, JSON.stringify(snapshots));
console.log(`Saved ${snapshots.length} point-in-time FRVP snapshots to ${out}`);
