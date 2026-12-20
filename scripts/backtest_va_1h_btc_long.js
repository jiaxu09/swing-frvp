// Backtest 1h BTC VAH/VAL true-breakout over multi-year Binance history (2020-01..now).
// Honest simulation: post-close order placement (j >= i+1), skip if bar i close already passed trig,
// gap-open fill, conservative entry-bar SL check, SL-first on exit bars, year-by-year breakdown.
const fs = require('fs');
const { computeAllBarsFRVP } = require('../appwrite-functions/frvp-sync/src/frvp.cjs');

const START_MS = Date.UTC(Number(process.argv[2] || 2020), 0, 1);
const WIN = Number(process.argv[3] || 24);  // max 1h bars to wait for trigger
const HOLD = Number(process.argv[4] || 48); // max 1h bars to hold
const FEE = Number(process.argv[5] || 0.001);
const CACHE = `/tmp/btc1h_since_${START_MS}.json`;
const TTL = 12 * 3600e3;

async function fetchAll1h() {
  if (fs.existsSync(CACHE) && Date.now() - fs.statSync(CACHE).mtimeMs < TTL) {
    return JSON.parse(fs.readFileSync(CACHE));
  }
  const out = [];
  let st = START_MS;
  const now = Date.now();
  while (st < now) {
    const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=1000&startTime=${st}`);
    const j = await r.json();
    if (!Array.isArray(j) || !j.length) break;
    for (const x of j) out.push({ time: x[0], open: +x[1], high: +x[2], low: +x[3], close: +x[4], volume: +x[5], close_time: x[6] });
    const next = j.at(-1)[6] + 1;
    if (next <= st || j.length < 1000) break;
    st = next;
  }
  const closed = out.filter((b) => b.close_time < now);
  fs.writeFileSync(CACHE, JSON.stringify(closed));
  return closed;
}

function run(k, s, pct, rr) {
  const tr = [];
  let busy = -1;
  for (let i = 60; i < k.length - 1; i++) {
    const L = s[i - 1];
    if (!L || L.vah == null || L.val == null || L.vah <= L.val) continue;
    const pc = k[i - 1].close, c = k[i].close;
    if (!(pc <= L.vah && pc >= L.val)) continue;
    const d = c > L.vah ? 1 : c < L.val ? -1 : 0;
    if (!d || i <= busy) continue;
    const lv = d > 0 ? L.vah : L.val;
    const trig = lv * (1 + d * pct);
    if (d > 0 ? c >= trig : c <= trig) continue;

    for (let j = i + 1; j <= Math.min(k.length - 2, i + WIN); j++) {
      const b = k[j];
      if (d > 0 ? b.high >= trig : b.low <= trig) {
        const ent = d > 0 ? Math.max(b.open, trig) : Math.min(b.open, trig);
        const tp = ent + d * rr * Math.abs(ent - lv);
        let ex = null, x;
        if (d > 0 ? b.low <= lv : b.high >= lv) {
          ex = d > 0 ? Math.min(b.open, lv) : Math.max(b.open, lv);
          x = j;
        }
        for (x = j + 1; x < Math.min(k.length, j + 1 + HOLD) && ex == null; x++) {
          const q = k[x];
          if (d > 0 ? q.low <= lv : q.high >= lv) { ex = d > 0 ? Math.min(q.open, lv) : Math.max(q.open, lv); break; }
          if (d > 0 ? q.high >= tp : q.low <= tp) { ex = d > 0 ? Math.max(q.open, tp) : Math.min(q.open, tp); break; }
        }
        if (ex == null) { x = Math.min(k.length - 1, j + HOLD); ex = k[x].close; }
        tr.push({ r: d * (ex - ent) / ent - FEE, yr: new Date(k[j].time).getUTCFullYear() });
        busy = x;
        break;
      }
      if (d > 0 ? b.close < lv : b.close > lvlCheck(lv)) break;
    }
  }
  return tr;
}
function lvlCheck(v) { return v; }

function stats(tr) {
  if (!tr.length) return 'n=0';
  let eq = 1, pk = 1, dd = 0;
  for (const x of tr) { eq *= 1 + x.r; pk = Math.max(pk, eq); dd = Math.max(dd, 1 - eq / pk); }
  const w = tr.filter((x) => x.r > 0).length;
  const exp = tr.reduce((a, x) => a + x.r, 0) / tr.length;
  return `n=${String(tr.length).padStart(3)} win=${(w / tr.length * 100).toFixed(1)}% exp=${(exp * 100).toFixed(3)}% tot=${((eq - 1) * 100).toFixed(1)}% DD=${(dd * 100).toFixed(1)}%`;
}

(async () => {
  const t0 = Date.now();
  const k = await fetchAll1h();
  const t1 = Date.now();
  const s = computeAllBarsFRVP(k);
  const t2 = Date.now();
  console.log(`BTC 1h bars=${k.length} ${new Date(k[0].time).toISOString().slice(0, 10)}->${new Date(k.at(-1).time).toISOString().slice(0, 10)} (fetch=${((t1 - t0) / 1e3).toFixed(1)}s frvp=${((t2 - t1) / 1e3).toFixed(1)}s) fee=${(FEE * 100).toFixed(2)}%`);
  for (const pct of [0.005, 0.008, 0.01, 0.015, 0.02, 0.025]) {
    for (const rr of [1.5, 2, 3]) {
      const tr = run(k, s, pct, rr);
      console.log(`pct=${(pct * 100).toFixed(1).padEnd(3)}% rr=${String(rr).padEnd(3)} ${stats(tr)}`);
    }
  }
  console.log('\n--- Year-by-year for pct=1%, 1.5%, 2% (rr=2) ---');
  for (const pct of [0.01, 0.015, 0.02]) {
    const tr = run(k, s, pct, 2);
    const years = [...new Set(tr.map((x) => x.yr))].sort();
    console.log(`pct=${pct * 100}%: ` + years.map((y) => {
      const sub = tr.filter((x) => x.yr === y);
      let eq = 1; for (const x of sub) eq *= 1 + x.r;
      return `${y}(n=${sub.length}:${((eq - 1) * 100).toFixed(0)}%)`;
    }).join(' '));
  }
})();
