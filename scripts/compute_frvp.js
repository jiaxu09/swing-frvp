#!/usr/bin/env node
/**
 * Precompute per-bar FRVP snapshots for BTC (4h, 1d, 1w) from MongoDB klines
 * and upsert them into MongoDB (`SwingTrader.frvp_snapshots`).
 *
 * Usage: node scripts/compute_frvp.js
 */
const { DB_NAME, getDb, closeDb } = require('../lib/mongo');
const {
  FRVP_DEFAULT_SWING_SIZE,
  FRVP_DEFAULT_ROW_SIZE,
  FRVP_DEFAULT_VA_PCT,
  computeAllBarsFRVP,
} = require('../web/frvp.js');

const SYMBOL = 'BTC';
const TIMEFRAMES = ['4h', '1d', '1w'];
const BATCH_SIZE = 1000;

async function main() {
  const db = await getDb();
  const klinesCol = db.collection(process.env.MONGODB_KLINES_COLLECTION || 'klines');
  const frvpCol = db.collection(process.env.MONGODB_FRVP_COLLECTION || 'frvp_snapshots');

  await frvpCol.createIndex(
    { symbol: 1, timeframe: 1, time: 1 },
    { unique: true, name: 'uniq_frvp_symbol_tf_time' }
  );

  for (const tf of TIMEFRAMES) {
    const klines = await klinesCol
      .find(
        { symbol: SYMBOL, timeframe: tf },
        { projection: { _id: 0, time: 1, open: 1, high: 1, low: 1, close: 1, volume: 1, close_time: 1 } }
      )
      .sort({ time: 1 })
      .toArray();

    if (klines.length === 0) {
      console.warn(`No klines found in MongoDB for ${SYMBOL} ${tf}, skipping`);
      continue;
    }

    const snapshots = computeAllBarsFRVP(klines, {
      swingSize: FRVP_DEFAULT_SWING_SIZE,
      rowSize: FRVP_DEFAULT_ROW_SIZE,
      valueAreaPct: FRVP_DEFAULT_VA_PCT,
    });

    const ops = snapshots.map((snap) => ({
      updateOne: {
        filter: { symbol: SYMBOL, timeframe: tf, time: snap.time },
        update: { $set: { symbol: SYMBOL, timeframe: tf, ...snap } },
        upsert: true,
      },
    }));

    for (let i = 0; i < ops.length; i += BATCH_SIZE) {
      await frvpCol.bulkWrite(ops.slice(i, i + BATCH_SIZE), { ordered: false });
    }

    console.log(`Saved ${snapshots.length} ${SYMBOL} ${tf} FRVP snapshots -> ${DB_NAME}.frvp_snapshots`);
  }
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error('FRVP computation failed:', err.message);
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}
