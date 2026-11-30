/**
 * Read calendar JSON (`{ updatedAt, events }`) from stdin (`fetch_calendar.py --stdout`)
 * and upsert into MongoDB (`SwingTrader.calendar_events`).
 */
const { DB_NAME, getDb, closeDb } = require('../lib/mongo');

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const raw = (await readStdin()).trim();
  if (!raw) return;

  const payload = JSON.parse(raw);
  const events = Array.isArray(payload.events) ? payload.events : [];
  if (events.length === 0) return;

  const db = await getDb();
  const col = db.collection('calendar_events');
  await col.createIndex({ id: 1, time: 1 }, { unique: true, name: 'uniq_event_id_time' });

  const ops = events.map((ev) => ({
    updateOne: {
      filter: { id: ev.id, time: ev.time },
      update: { $set: { ...ev, updatedAt: payload.updatedAt || Date.now() } },
      upsert: true,
    },
  }));

  await col.bulkWrite(ops, { ordered: false });
  console.log(`Saved ${events.length} US macro events -> ${DB_NAME}.calendar_events`);
}

main()
  .catch((err) => {
    console.error('Failed to save calendar to MongoDB:', err.message);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
