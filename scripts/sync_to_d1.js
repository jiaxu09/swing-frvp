#!/usr/bin/env node
/**
 * Sync local data/ JSON files (symbols, klines, FRVP snapshots) into
 * Cloudflare D1, replacing the old save_klines_to_mongo.js + compute_frvp.js
 * MongoDB pipeline.
 *
 * Incremental by design: for each symbol/timeframe, only the already-synced
 * latest bar (re-upserted in case it wasn't fully closed yet) plus any newer
 * bars/snapshots are written, instead of rewriting full history every run.
 * This keeps each 4h Actions run's D1 write-row usage small instead of
 * burning through the daily quota on every sync (as a full resync does).
 *
 * Usage: node scripts/sync_to_d1.js
 *        node scripts/sync_to_d1.js --full   (force a full resync of all history)
 */
const fs = require('fs');
const path = require('path');
const d1 = require('../lib/d1');
const {
  FRVP_DEFAULT_SWING_SIZE,
  FRVP_DEFAULT_ROW_SIZE,
  FRVP_DEFAULT_VA_PCT,
  computeAllBarsFRVP,
} = require('../web/frvp.js');

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const TIMEFRAMES = ['1h', '4h', '1d', '1w'];
const FRVP_TIMEFRAMES = ['4h', '1d', '1w'];
// D1 (SQLite) caps bound parameters per statement at 100; keep well under
// that even for the widest table (klines, 9 columns per row).
const CHUNK_SIZE = 10; // rows per multi-row INSERT statement
const FORCE_FULL = process.argv.includes('--full');

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function syncSymbols(symbols) {
  const rows = symbols.map((s, i) => [s.id, s.symbol || s.id, s.source || '', i]);
  for (const part of chunk(rows, CHUNK_SIZE)) {
    const placeholders = part.map(() => '(?, ?, ?, ?)').join(', ');
    const params = part.flat();
    await d1.query(
      `INSERT INTO symbols (id, symbol, source, sort_order) VALUES ${placeholders}
       ON CONFLICT(id) DO UPDATE SET symbol = excluded.symbol, source = excluded.source, sort_order = excluded.sort_order`,
      params
    );
  }
  console.log(`Synced ${symbols.length} symbols -> D1`);
}

// Only re-upsert the already-synced latest bar (in case it wasn't fully
// closed yet) plus any bars newer than it, instead of rewriting the full
// history every run. Avoids burning through D1's daily write-row quota on
// every 4h Actions run.
async function getLastSyncedTime(table, symbol, timeframe) {
  if (FORCE_FULL) return null;
  const rows = await d1.query(
    `SELECT MAX(time) AS max_time FROM ${table} WHERE symbol = ? AND timeframe = ?`,
    [symbol, timeframe]
  );
  const maxTime = rows[0] && rows[0].max_time;
  return maxTime == null ? null : maxTime;
}

async function syncKlines(sym, tf, bars) {
  if (!Array.isArray(bars) || bars.length === 0) return 0;
  const sinceTime = await getLastSyncedTime('klines', sym.id, tf);
  const toSync = sinceTime == null ? bars : bars.filter((b) => b.time >= sinceTime);
  if (!toSync.length) return 0;
  const rows = toSync.map((b) => [sym.id, tf, b.time, b.open, b.high, b.low, b.close, b.volume ?? null, b.close_time ?? null]);
  for (const part of chunk(rows, CHUNK_SIZE)) {
    const placeholders = part.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    const params = part.flat();
    await d1.query(
      `INSERT INTO klines (symbol, timeframe, time, open, high, low, close, volume, close_time) VALUES ${placeholders}
       ON CONFLICT(symbol, timeframe, time) DO UPDATE SET
         open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close,
         volume = excluded.volume, close_time = excluded.close_time`,
      params
    );
  }
  return toSync.length;
}

async function syncFrvp(sym, tf, bars) {
  const snapshots = computeAllBarsFRVP(bars, {
    swingSize: FRVP_DEFAULT_SWING_SIZE,
    rowSize: FRVP_DEFAULT_ROW_SIZE,
    valueAreaPct: FRVP_DEFAULT_VA_PCT,
  });
  if (!snapshots.length) return 0;
  const sinceTime = await getLastSyncedTime('frvp_snapshots', sym.id, tf);
  const toSync = sinceTime == null ? snapshots : snapshots.filter((s) => s.time >= sinceTime);
  if (!toSync.length) return 0;
  const rows = toSync.map((snap) => [sym.id, tf, snap.time, snap.vah ?? null, snap.val ?? null, snap.poc ?? null]);
  for (const part of chunk(rows, CHUNK_SIZE)) {
    const placeholders = part.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
    const params = part.flat();
    await d1.query(
      `INSERT INTO frvp_snapshots (symbol, timeframe, time, vah, val, poc) VALUES ${placeholders}
       ON CONFLICT(symbol, timeframe, time) DO UPDATE SET vah = excluded.vah, val = excluded.val, poc = excluded.poc`,
      params
    );
  }
  return toSync.length;
}

async function syncCalendar() {
  const calPath = path.join(DATA_DIR, 'calendar_events.json');
  if (!fs.existsSync(calPath)) return 0;
  const payload = JSON.parse(fs.readFileSync(calPath, 'utf8'));
  const events = Array.isArray(payload.events) ? payload.events : [];
  if (!events.length) return 0;
  const updatedAt = payload.updatedAt || Date.now();
  const rows = events.map((ev) => [String(ev.id), ev.time, ev.country || '', ev.importance ?? 0, ev.title || '', updatedAt]);
  for (const part of chunk(rows, CHUNK_SIZE)) {
    const placeholders = part.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
    const params = part.flat();
    await d1.query(
      `INSERT INTO calendar_events (id, time, country, importance, title, updated_at) VALUES ${placeholders}
       ON CONFLICT(id, time) DO UPDATE SET country = excluded.country, importance = excluded.importance,
         title = excluded.title, updated_at = excluded.updated_at`,
      params
    );
  }
  return events.length;
}

async function main() {
  const symbolsPath = path.join(DATA_DIR, 'symbols.json');
  const symbols = JSON.parse(fs.readFileSync(symbolsPath, 'utf8'));
  await syncSymbols(symbols);

  let totalKlineBars = 0;
  let totalFrvpBars = 0;

  for (const sym of symbols) {
    for (const tf of TIMEFRAMES) {
      const filePath = path.join(DATA_DIR, sym.id, `klines_${tf}.json`);
      if (!fs.existsSync(filePath)) continue;
      const bars = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const count = await syncKlines(sym, tf, bars);
      totalKlineBars += count;
      if (count) console.log(`${sym.id} ${tf}: ${count} klines -> D1`);

      if (FRVP_TIMEFRAMES.includes(tf) && bars.length) {
        const frvpCount = await syncFrvp(sym, tf, bars);
        totalFrvpBars += frvpCount;
        if (frvpCount) console.log(`${sym.id} ${tf}: ${frvpCount} FRVP snapshots -> D1`);
      }
    }
  }

  const calCount = await syncCalendar();
  if (calCount) console.log(`${calCount} calendar events -> D1`);

  console.log(`\nDone. ${totalKlineBars} kline bars, ${totalFrvpBars} FRVP snapshots synced to D1.`);
}

main().catch((err) => {
  console.error('Failed to sync to D1:', err.message);
  process.exitCode = 1;
});
