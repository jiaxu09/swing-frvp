/**
 * Upsert K-line bars into MongoDB (`SwingTrader.klines` by default).
 *
 * Modes:
 *   1. Default: reads local data/<SYMBOL>/klines_<TF>.json files.
 *   2. --stdin: reads NDJSON lines from stdin (`fetch_klines.py --stdout`)
 *      and writes directly to MongoDB without creating local JSON files.
 *
 * Usage:
 *   node scripts/save_klines_to_mongo.js
 *   python3 data/fetch_klines.py --stdout | node scripts/save_klines_to_mongo.js --stdin
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { DB_NAME, getDb, closeDb } = require('../lib/mongo');

const COLLECTION_NAME = process.env.MONGODB_KLINES_COLLECTION || 'klines';
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const TIMEFRAMES = ['4h', '1d', '1w'];
const BATCH_SIZE = 1000;

async function upsertInBatches(collection, ops) {
  let matched = 0;
  let modified = 0;
  let upserted = 0;

  for (let i = 0; i < ops.length; i += BATCH_SIZE) {
    const batch = ops.slice(i, i + BATCH_SIZE);
    const res = await collection.bulkWrite(batch, { ordered: false });
    matched += res.matchedCount || 0;
    modified += res.modifiedCount || 0;
    upserted += res.upsertedCount || 0;
  }

  return { matched, modified, upserted };
}

function buildOps(sym, tf, bars) {
  return bars.map((bar) => ({
    updateOne: {
      filter: { symbol: sym.id, timeframe: tf, time: bar.time },
      update: {
        $set: {
          symbol: sym.id,
          ticker: sym.symbol,
          source: sym.source,
          timeframe: tf,
          time: bar.time,
          datetime: new Date(bar.time),
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
          close_time: bar.close_time ?? null,
        },
      },
      upsert: true,
    },
  }));
}

async function syncFromStdin(collection) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let totalBars = 0;
  let totalUpserted = 0;
  let totalModified = 0;

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const { symbol: sym, klines } = JSON.parse(trimmed);
    for (const tf of TIMEFRAMES) {
      const bars = klines && klines[tf];
      if (!Array.isArray(bars) || bars.length === 0) continue;
      const { upserted, modified } = await upsertInBatches(collection, buildOps(sym, tf, bars));
      totalBars += bars.length;
      totalUpserted += upserted;
      totalModified += modified;
      console.log(`${sym.id} ${tf}: ${bars.length} bars (upserted: ${upserted}, modified: ${modified})`);
    }
  }

  return { totalBars, totalUpserted, totalModified };
}

async function syncFromFiles(collection) {
  const symbolsPath = path.join(DATA_DIR, 'symbols.json');
  const symbols = JSON.parse(fs.readFileSync(symbolsPath, 'utf8'));
  let totalBars = 0;
  let totalUpserted = 0;
  let totalModified = 0;

  for (const sym of symbols) {
    for (const tf of TIMEFRAMES) {
      const filePath = path.join(DATA_DIR, sym.id, `klines_${tf}.json`);
      if (!fs.existsSync(filePath)) continue;

      const bars = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!Array.isArray(bars) || bars.length === 0) continue;

      const { upserted, modified } = await upsertInBatches(collection, buildOps(sym, tf, bars));
      totalBars += bars.length;
      totalUpserted += upserted;
      totalModified += modified;
      console.log(`${sym.id} ${tf}: ${bars.length} bars (upserted: ${upserted}, modified: ${modified})`);
    }
  }

  return { totalBars, totalUpserted, totalModified };
}

async function main() {
  const fromStdin = process.argv.includes('--stdin');
  const db = await getDb();
  const collection = db.collection(COLLECTION_NAME);

  await collection.createIndex(
    { symbol: 1, timeframe: 1, time: 1 },
    { unique: true, name: 'uniq_symbol_tf_time' }
  );

  const { totalBars, totalUpserted, totalModified } = fromStdin
    ? await syncFromStdin(collection)
    : await syncFromFiles(collection);

  const totalInDb = await collection.countDocuments();
  console.log(`\nDone. Processed ${totalBars} bars -> upserted: ${totalUpserted}, modified: ${totalModified}.`);
  console.log(`Total documents in ${DB_NAME}.${COLLECTION_NAME}: ${totalInDb}`);
}

main()
  .catch((err) => {
    console.error('Failed to save klines to MongoDB:', err.message);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
