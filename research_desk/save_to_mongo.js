#!/usr/bin/env node
/**
 * Persist Research Desk daily/weekly reports & trials into MongoDB (SwingTrader).
 * Reads a JSON payload from stdin: { kind: "daily" | "weekly" | "backfill_trials", ... }
 */
require("dotenv").config({ path: "/home/jiaxu/Projects/FRVP/.env" });
const { getDb, closeDb } = require("/home/jiaxu/Projects/FRVP/lib/mongo");

async function main() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) throw new Error("Empty stdin payload");
  const payload = JSON.parse(raw);

  const db = await getDb();

  if (payload.kind === "daily") {
    const doc = payload.report;
    await db.collection("research_daily_reports").updateOne(
      { run_id: doc.run_id },
      { $set: doc },
      { upsert: true }
    );
    if (Array.isArray(payload.trials) && payload.trials.length > 0) {
      const ops = payload.trials.map((t) => ({
        updateOne: {
          filter: { trial_id: t.trial_id },
          update: { $set: t },
          upsert: true,
        },
      }));
      await db.collection("research_trials").bulkWrite(ops, { ordered: false });
    }
    console.log(`[mongo] Saved daily report (${doc.run_id}) + ${payload.trials?.length || 0} trials`);
  } else if (payload.kind === "weekly") {
    const doc = payload.report;
    await db.collection("research_weekly_reports").updateOne(
      { week_key: doc.week_key },
      { $set: doc },
      { upsert: true }
    );
    console.log(`[mongo] Saved weekly report (${doc.week_key})`);
  } else if (payload.kind === "backfill_trials") {
    if (Array.isArray(payload.trials) && payload.trials.length > 0) {
      const ops = payload.trials.map((t) => ({
        updateOne: {
          filter: { trial_id: t.trial_id },
          update: { $set: t },
          upsert: true,
        },
      }));
      await db.collection("research_trials").bulkWrite(ops, { ordered: false });
    }
    console.log(`[mongo] Backfilled ${payload.trials?.length || 0} trials`);
  } else {
    throw new Error(`Unknown kind: ${payload.kind}`);
  }
}

main()
  .catch((err) => {
    console.error("[mongo] Error:", err.message);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
