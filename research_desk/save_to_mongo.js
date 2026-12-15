#!/usr/bin/env node
/**
 * Persist Research Desk trials into MongoDB (SwingTrader).
 * Reads a JSON payload from stdin: { kind: "backfill_trials", trials: [...] }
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

  if (payload.kind === "backfill_trials") {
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
