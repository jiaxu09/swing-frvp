/**
 * One-time / idempotent seed for `symbols` and `calendar_events` collections
 * from the existing local JSON files into MongoDB.
 *
 * Usage: node scripts/seed_mongo.js
 */
const fs = require('fs');
const path = require('path');
const { DB_NAME, getDb, closeDb } = require('../lib/mongo');

const DATA_DIR = path.resolve(__dirname, '..', 'data');

async function main() {
  const db = await getDb();

  // 1. Seed symbols
  const symbolsPath = path.join(DATA_DIR, 'symbols.json');
  if (fs.existsSync(symbolsPath)) {
    const symbols = JSON.parse(fs.readFileSync(symbolsPath, 'utf8'));
    const col = db.collection('symbols');
    await col.createIndex({ id: 1 }, { unique: true, name: 'uniq_symbol_id' });
    const ops = symbols.map((sym, idx) => ({
      updateOne: {
        filter: { id: sym.id },
        update: { $set: { ...sym, order: idx } },
        upsert: true,
      },
    }));
    if (ops.length > 0) {
      await col.bulkWrite(ops, { ordered: false });
    }
    console.log(`Seeded ${symbols.length} symbols -> ${DB_NAME}.symbols`);
  }

  // 2. Seed calendar_events
  const calPath = path.join(DATA_DIR, 'calendar_events.json');
  if (fs.existsSync(calPath)) {
    const payload = JSON.parse(fs.readFileSync(calPath, 'utf8'));
    const events = Array.isArray(payload.events) ? payload.events : [];
    const col = db.collection('calendar_events');
    await col.createIndex({ id: 1, time: 1 }, { unique: true, name: 'uniq_event_id_time' });
    if (events.length > 0) {
      const ops = events.map((ev) => ({
        updateOne: {
          filter: { id: ev.id, time: ev.time },
          update: { $set: { ...ev, updatedAt: payload.updatedAt || Date.now() } },
          upsert: true,
        },
      }));
      await col.bulkWrite(ops, { ordered: false });
    }
    console.log(`Seeded ${events.length} calendar events -> ${DB_NAME}.calendar_events`);
  }
}

main()
  .catch((err) => {
    console.error('Seed failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
