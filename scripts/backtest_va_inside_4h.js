// BTC 4h trading INSIDE the VA. Levels from previous bar's FRVP (no lookahead).
// A) EDGE fade: price inside VA, bar touches VAH/VAL (high>=VAH or low<=VAL) but CLOSES back inside -> fade at close, TP=POC, SL=edge*(1±buf).
// B) POC reversion: close inside VA but > X% away from POC toward an edge -> nothing (baseline skipped).
// C) NO TRADE baseline: compare with random-entry inside VA.
// Usage: node backtest_va_inside_4h.js <days> <slBufPct> <tp:poc|opp|half>
const fs = require('fs');
const { computeAllBarsFRVP } = require('../appwrite-functions/frvp-sync/src/frvp.cjs');
const DAYS = Number(process.argv[2] || 1095), BUF = Number(process.argv[3] || 0.5) / 100, TPM = process.argv[4] || 'poc';
const FEE = 0.001, HOLD = 24, H4 = 4 * 3600e3;
async function load() {
  const cf = `/tmp/btc1h_${DAYS}.json`; let k1;
  if (fs.existsSync(cf) && Date.now() - fs.statSync(cf).mtimeMs < 6 * 3600e3) k1 = JSON.parse(fs.readFileSync(cf));
  else { k1 = []; let st = Date.now() - DAYS * 86400e3;
    while (true) { const j = await (await fetch(`https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=1000&startTime=${st}`)).json();
      if (!Array.isArray(j) || !j.length) break; for (const x of j) k1.push({ time: x[0], open: +x[1], high: +x[2], low: +x[3], close: +x[4], volume: +x[5], close_time: x[6] });
      st = j.at(-1)[0] + 3600e3; if (j.length < 1000) break; }
    k1 = k1.filter((b) => b.close_time < Date.now()); fs.writeFileSync(cf, JSON.stringify(k1)); }
  const o = []; for (const b of k1) { const t = Math.floor(b.time / H4) * H4, a = o.at(-1);
    if (a && a.time === t) { a.high = Math.max(a.high, b.high); a.low = Math.min(a.low, b.low); a.close = b.close; a.volume += b.volume; }
    else o.push({ time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, close_time: t + H4 - 1 }); }
  return o.filter((b) => b.close_time < Date.now());
}
function exitSim(k, j, d, sl, tp) {
  let x; for (x = j + 1; x < Math.min(k.length, j + 1 + HOLD); x++) { const q = k[x];
    if (d > 0 ? q.low <= sl : q.high >= sl) return { ex: sl, x }; if (d > 0 ? q.high >= tp : q.low <= tp) return { ex: tp, x }; }
  x = Math.min(k.length - 1, j + HOLD); return { ex: k[x].close, x };
}
function st(name, tr) { if (!tr.length) return console.log(name, 'n=0');
  let eq = 1, pk = 1, dd = 0; for (const r of tr) { eq *= 1 + r; pk = Math.max(pk, eq); dd = Math.max(dd, 1 - eq / pk); }
  const w = tr.filter((r) => r > 0), l = tr.filter((r) => r <= 0), av = (a) => a.reduce((s, r) => s + r, 0) / (a.length || 1);
  console.log(`${name.padEnd(28)} n=${String(tr.length).padStart(3)} win=${(w.length / tr.length * 100).toFixed(0)}% avgW=${(av(w) * 100).toFixed(2)}% avgL=${(av(l) * 100).toFixed(2)}% exp=${(av(tr) * 100).toFixed(2)}% total=${((eq - 1) * 100).toFixed(1)}% DD=${(dd * 100).toFixed(1)}%`); }
(async () => {
  const k = await load(), s = computeAllBarsFRVP(k);
  const edge = { long: [], short: [] }, pocCross = [], width = [];
  let busyA = -1, busyB = -1;
  for (let i = 61; i < k.length - 1; i++) {
    const L = s[i - 1]; if (!L || L.vah == null || L.val == null || L.vah <= L.val || L.poc == null) continue;
    const b = k[i], pc = k[i - 1].close; width.push((L.vah - L.val) / L.poc);
    if (!(pc <= L.vah && pc >= L.val) || !(b.close <= L.vah && b.close >= L.val)) continue;
    // A) edge rejection
    if (i > busyA) {
      let d = 0; if (b.high >= L.vah && b.low > L.val) d = -1; else if (b.low <= L.val && b.high < L.vah) d = 1;
      if (d) { const e = b.close, sl = d > 0 ? L.val * (1 - BUF) : L.vah * (1 + BUF);
        const tp = TPM === 'opp' ? (d > 0 ? L.vah : L.val) : TPM === 'half' ? (L.poc + (d > 0 ? L.vah : L.val)) / 2 : L.poc;
        if ((d > 0 && tp > e * 1.003) || (d < 0 && tp < e * 0.997)) { const r = exitSim(k, i, d, sl, tp); (d > 0 ? edge.long : edge.short).push(d * (r.ex - e) / e - FEE); busyA = r.x; } }
    }
    // B) POC cross momentum: close crosses POC -> trade toward next edge, SL beyond opposite side of bar
    if (i > busyB) {
      const cu = pc < L.poc && b.close > L.poc, cd = pc > L.poc && b.close < L.poc;
      if (cu || cd) { const dd = cu ? 1 : -1, e = b.close, tp = cu ? L.vah : L.val, sl = cu ? b.low : b.high;
        if (Math.abs(tp - e) / e > 0.004 && Math.abs(e - sl) / e > 0.002) { const r = exitSim(k, i, dd, sl, tp); pocCross.push(dd * (r.ex - e) / e - FEE); busyB = r.x; } }
    }
  }
  width.sort((a, b) => a - b);
  console.log(`BTC 4h ${new Date(k[0].time).toISOString().slice(0, 10)}->${new Date(k.at(-1).time).toISOString().slice(0, 10)} buf=${BUF * 100}% tp=${TPM} VA width median=${(width[width.length >> 1] * 100).toFixed(1)}%`);
  st('A EDGE fade long (VAL)', edge.long); st('A EDGE fade short (VAH)', edge.short); st('A EDGE fade ALL', [...edge.long, ...edge.short]);
  st('B POC cross -> next edge', pocCross);
})();
