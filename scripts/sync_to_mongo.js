#!/usr/bin/env node
/**
 * Sync local data/ JSON files (symbols, klines, FRVP snapshots) into
 * MongoDB. Replaces the deleted save_klines_to_mongo.js + compute_frvp.js
 * scripts from before the (reverted) D1 migration -- this is the MongoDB
 * replacement for the removed D1 sync script, since server.js currently reads
 * from MongoDB (lib/mongo.js), not D1.
 *
 * Usage: node scripts/sync_to_mongo.js
 */
const fs = require('fs');
const path = require('path');
const { getDb, closeDb } = require('../lib/mongo');
const {
  FRVP_DEFAULT_SWING_SIZE,
  FRVP_DEFAULT_ROW_SIZE,
  FRVP_DEFAULT_VA_PCT,
  computeAllBarsFRVP,
} = require('../web/frvp.js');

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const TIMEFRAMES = ['1h', '4h', '1d', '1w'];
const FRVP_TIMEFRAMES = ['4h', '1d', '1w'];

async function syncSymbols(db, symbols) {
  const col = db.collection('symbols');
  const ops = symbols.map((s, i) => ({
    updateOne: {
      filter: { id: s.id },
      update: { $set: { id: s.id, symbol: s.symbol || s.id, source: s.source || '', order: i, label: s.label, includePrePost: s.includePrePost } },
      upsert: true,
    },
  }));
  if (ops.length) await col.bulkWrite(ops);
  console.log(`Synced ${symbols.length} symbols -> MongoDB`);
}

async function syncKlines(db, sym, tf, bars) {
  if (!Array.isArray(bars) || bars.length === 0) return 0;
  const col = db.collection('klines');
  const ops = bars.map((b) => ({
    updateOne: {
      filter: { symbol: sym.id, timeframe: tf, time: b.time },
      update: {
        $set: {
          symbol: sym.id, timeframe: tf, time: b.time,
          open: b.open, high: b.high, low: b.low, close: b.close,
          volume: b.volume ?? null, close_time: b.close_time ?? null,
        },
      },
      upsert: true,
    },
  }));
  for (let i = 0; i < ops.length; i += 500) {
    await col.bulkWrite(ops.slice(i, i + 500), { ordered: false });
  }
  return bars.length;
}

async function syncFrvp(db, sym, tf, bars) {
  const snapshots = computeAllBarsFRVP(bars, {
    swingSize: FRVP_DEFAULT_SWING_SIZE,
    rowSize: FRVP_DEFAULT_ROW_SIZE,
    valueAreaPct: FRVP_DEFAULT_VA_PCT,
  });
  if (!snapshots.length) return 0;
  const col = db.collection('frvp_snapshots');
  const ops = snapshots.map((snap) => ({
    updateOne: {
      filter: { symbol: sym.id, timeframe: tf, time: snap.time },
      update: {
        $set: {
          symbol: sym.id, timeframe: tf, time: snap.time,
          close_time: snap.close_time, startTime: snap.startTime,
          bars: snap.bars, top: snap.top, bottom: snap.bottom,
          highStrength: snap.highStrength, lowStrength: snap.lowStrength,
          vah: snap.vah ?? null, val: snap.val ?? null, poc: snap.poc ?? null,
        },
      },
      upsert: true,
    },
  }));
  for (let i = 0; i < ops.length; i += 500) {
    await col.bulkWrite(ops.slice(i, i + 500), { ordered: false });
  }
  return snapshots.length;
}

async function syncCalendar(db) {
  const calPath = path.join(DATA_DIR, 'calendar_events.json');
  if (!fs.existsSync(calPath)) return 0;
  const payload = JSON.parse(fs.readFileSync(calPath, 'utf8'));
  const events = Array.isArray(payload.events) ? payload.events : (Array.isArray(payload) ? payload : []);
  if (!events.length) return 0;
  const updatedAt = payload.updatedAt || Date.now();
  const col = db.collection('calendar_events');
  const ops = events.map((ev) => ({
    updateOne: {
      filter: { id: String(ev.id), time: ev.time },
      update: { $set: { id: String(ev.id), time: ev.time, country: ev.country || '', importance: ev.importance ?? 0, title: ev.title || '', updated_at: updatedAt } },
      upsert: true,
    },
  }));
  if (ops.length) await col.bulkWrite(ops, { ordered: false });
  return events.length;
}

async function main() {
  const symbolsPath = path.join(DATA_DIR, 'symbols.json');
  const symbols = JSON.parse(fs.readFileSync(symbolsPath, 'utf8'));
  const db = await getDb();

  await syncSymbols(db, symbols);

  let totalKlineBars = 0;
  let totalFrvpBars = 0;

  for (const sym of symbols) {
    for (const tf of TIMEFRAMES) {
      const filePath = path.join(DATA_DIR, sym.id, `klines_${tf}.json`);
      if (!fs.existsSync(filePath)) continue;
      const bars = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const count = await syncKlines(db, sym, tf, bars);
      totalKlineBars += count;
      if (count) console.log(`${sym.id} ${tf}: ${count} klines -> MongoDB`);

      if (FRVP_TIMEFRAMES.includes(tf) && bars.length) {
        const frvpCount = await syncFrvp(db, sym, tf, bars);
        totalFrvpBars += frvpCount;
        if (frvpCount) console.log(`${sym.id} ${tf}: ${frvpCount} FRVP snapshots -> MongoDB`);
      }
    }
  }

  const calCount = await syncCalendar(db);
  if (calCount) console.log(`${calCount} calendar events -> MongoDB`);

  console.log(`\nDone. ${totalKlineBars} kline bars, ${totalFrvpBars} FRVP snapshots synced to MongoDB.`);
  await closeDb();
}

main().catch((err) => {
  console.error('Failed to sync to MongoDB:', err.message);
  process.exitCode = 1;
});
