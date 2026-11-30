/**
 * Aggregate existing daily (1d) klines into weekly (1W) klines.
 *
 * Binance's native 1w candles are anchored to UTC Monday 00:00. We
 * replicate that here by grouping daily bars (also UTC-midnight-anchored,
 * per Binance 1d candle convention) into buckets of the Monday..Sunday week
 * their `time` (open time, ms) falls into, using UTC day-of-week math only
 * (no local-timezone shifting) so the result matches what Binance's own 1w
 * endpoint would return.
 *
 * Output format matches the existing klines_*.json files:
 *   { time, open, high, low, close, volume, close_time }
 * - time: open time of the Monday bar (ms)
 * - open: first daily bar's open in the week
 * - high: max of daily highs in the week
 * - low: min of daily lows in the week
 * - close: last daily bar's close in the week
 * - volume: sum of daily volumes in the week
 * - close_time: last daily bar's close_time in the week
 *
 * A partial trailing week (today's in-progress week, fewer than 7 daily
 * bars so far) is still emitted using whatever daily bars exist for it --
 * same "current bar still forming" semantics as the live 1h/4h/1d data.
 */

const fs = require("fs");
const path = require("path");

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function mondayOpenTimeUTC(ms) {
  const d = new Date(ms);
  const dow = d.getUTCDay(); // 0=Sun,1=Mon,...6=Sat
  const daysSinceMonday = (dow + 6) % 7; // Mon->0, Tue->1, ..., Sun->6
  const mondayMs = ms - daysSinceMonday * MS_PER_DAY;
  const md = new Date(mondayMs);
  return Date.UTC(md.getUTCFullYear(), md.getUTCMonth(), md.getUTCDate());
}

function aggregateWeekly(dailyKlines) {
  const weeks = new Map(); // mondayOpenMs -> accumulator

  for (const bar of dailyKlines) {
    const weekKey = mondayOpenTimeUTC(bar.time);
    let acc = weeks.get(weekKey);
    if (!acc) {
      acc = {
        time: weekKey,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: 0,
        close_time: bar.close_time,
      };
      weeks.set(weekKey, acc);
    }
    acc.high = Math.max(acc.high, bar.high);
    acc.low = Math.min(acc.low, bar.low);
    acc.close = bar.close; // daily bars are processed in time order -> last write wins
    acc.volume += bar.volume;
    acc.close_time = bar.close_time; // last write wins, same ordering assumption
  }

  return Array.from(weeks.values()).sort((a, b) => a.time - b.time);
}

function main() {
  const dataDir = path.join(__dirname, "..", "data");
  const dailyPath = path.join(dataDir, "klines_1d.json");
  const outPath = path.join(dataDir, "klines_1w.json");

  const daily = JSON.parse(fs.readFileSync(dailyPath, "utf8"));
  // defensive: ensure time order before aggregating (mirrors the lookup
  // logic's "last write wins" assumption above)
  daily.sort((a, b) => a.time - b.time);

  const weekly = aggregateWeekly(daily);

  const tmpPath = outPath + ".tmp";
  fs.writeFileSync(tmpPath, JSON.stringify(weekly));
  fs.renameSync(tmpPath, outPath);
  console.log(`Aggregated ${daily.length} daily bars -> ${weekly.length} weekly bars`);
  console.log("First weekly bar:", weekly[0]);
  console.log("Last weekly bar:", weekly[weekly.length - 1]);
}

if (require.main === module) {
  main();
}

module.exports = { aggregateWeekly, mondayOpenTimeUTC };
