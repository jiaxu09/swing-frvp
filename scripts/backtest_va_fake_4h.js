// 4h VA FAKE-breakout fade variants (BTC). Usage: node backtest_va_fake_4h.js <days> <pct>
// Fake = 4h close broke VA (prev close inside), then a close back inside VA before price reached level*(1±pct).
// Variants: target poc|opp (opposite VA edge), stop ext (breakout extreme) | tight (level ±1%), filter none|rev (reversal candle).
const fs = require('fs');
const { computeAllBarsFRVP } = require('../appwrite-functions/frvp-sync/src/frvp.cjs');
const DAYS = Number(process.argv[2] || 1095), PCT = Number(process.argv[3] || 2) / 100;
const FEE = 0.001, WIN = 12, HOLD = 24, H4 = 4 * 3600e3;

async function load() {
  const cf = `/tmp/btc1h_${DAYS}.json`;
  let k1;
  if (fs.existsSync(cf) && Date.now() - fs.statSync(cf).mtimeMs < 6 * 3600e3) k1 = JSON.parse(fs.readFileSync(cf));
  else {
    k1 = []; let st = Date.now() - DAYS * 86400e3;
    while (true) {
      const j = await (await fetch(`https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=1000&startTime=${st}`)).json();
      if (!Array.isArray(j) || !j.length) break;
      for (const x of j) k1.push({ time: x[0], open: +x[1], high: +x[2], low: +x[3], close: +x[4], volume: +x[5], close_time: x[6] });
      st = j.at(-1)[0] + 3600e3; if (j.length < 1000) break;
    }
    k1 = k1.filter((b) => b.close_time < Date.now()); fs.writeFileSync(cf, JSON.stringify(k1));
  }
  const o = [];
  for (const b of k1) { const t = Math.floor(b.time / H4) * H4, a = o.at(-1);
    if (a && a.time === t) { a.high = Math.max(a.high, b.high); a.low = Math.min(a.low, b.low); a.close = b.close; a.volume += b.volume; }
    else o.push({ time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, close_time: t + H4 - 1 }); }
  return o.filter((b) => b.close_time < Date.now());
}

// reversal candle against breakout dir: engulfing or long wick (wick >= 50% of range on breakout side) with body against dir
function isRev(k, j, dir) {
  const b = k[j], p = k[j - 1], rng = b.high - b.low; if (!(rng > 0)) return false;
  const body = b.close - b.open; if (Math.sign(body) !== -dir) return false;
  const engulf = Math.abs(body) >= Math.abs(p.close - p.open) && (dir > 0 ? b.close < p.open : b.close > p.open);
  const wick = dir > 0 ? b.high - Math.max(b.open, b.close) : Math.min(b.open, b.close) - b.low;
  return engulf || wick / rng >= 0.5;
}

function run(k, s, target, stop, filter) {
  const tr = []; let busy = -1;
  for (let i = 60; i < k.length - 1; i++) {
    const L = s[i - 1]; if (!L || L.vah == null || L.val == null || L.vah <= L.val) continue;
    const pc = k[i - 1].close, c = k[i].close; if (!(pc <= L.vah && pc >= L.val)) continue;
    const dir = c > L.vah ? 1 : c < L.val ? -1 : 0; if (!dir || i <= busy) continue;
    const lvl = dir > 0 ? L.vah : L.val, trig = lvl * (1 + dir * PCT);
    let ext = dir > 0 ? k[i].high : k[i].low;
    for (let j = i; j <= Math.min(k.length - 2, i + WIN); j++) {
      const b = k[j];
      if (dir > 0 ? b.high >= trig : b.low <= trig) break; // became TRUE breakout
      ext = dir > 0 ? Math.max(ext, b.high) : Math.min(ext, b.low);
      if (j > i && (dir > 0 ? b.close < lvl : b.close > lvl)) {
        if (filter === 'rev' && !isRev(k, j, dir)) break;
        const e = b.close, d = -dir;
        const tp = target === 'opp' ? (dir > 0 ? L.val : L.vah) : L.poc;
        const sl = stop === 'tight' ? lvl * (1 + dir * 0.01) : ext;
        if (!((d > 0 && tp > e && sl < e) || (d < 0 && tp < e && sl > e))) break;
        let ex = null, x;
        for (x = j + 1; x < Math.min(k.length, j + 1 + HOLD); x++) {
          const q = k[x];
          if (d > 0 ? q.low <= sl : q.high >= sl) { ex = sl; break; }
          if (d > 0 ? q.high >= tp : q.low <= tp) { ex = tp; break; }
        }
        if (ex == null) { x = Math.min(k.length - 1, j + HOLD); ex = k[x].close; }
        tr.push({ r: d * (ex - e) / e - FEE, t: k[j].time }); busy = x; break;
      }
    }
  }
  return tr;
}
function st(tr) {
  if (!tr.length) return 'n=  0';
  let eq = 1, pk = 1, dd = 0; for (const x of tr) { eq *= 1 + x.r; pk = Math.max(pk, eq); dd = Math.max(dd, 1 - eq / pk); }
  const w = tr.filter((x) => x.r > 0), l = tr.filter((x) => x.r <= 0), avg = (a) => a.reduce((s, x) => s + x.r, 0) / (a.length || 1);
  return `n=${String(tr.length).padStart(3)} win=${(w.length / tr.length * 100).toFixed(0)}% avgW=${(avg(w) * 100).toFixed(2)}% avgL=${(avg(l) * 100).toFixed(2)}% exp=${(avg(tr) * 100).toFixed(2)}% total=${((eq - 1) * 100).toFixed(1)}% DD=${(dd * 100).toFixed(1)}%`;
}
(async () => {
  const k = await load(), s = computeAllBarsFRVP(k);
  console.log(`BTC 4h bars=${k.length} ${new Date(k[0].time).toISOString().slice(0, 10)} -> ${new Date(k.at(-1).time).toISOString().slice(0, 10)} pct=${PCT * 100}%`);
  for (const filter of ['none', 'rev']) for (const target of ['poc', 'opp']) for (const stop of ['ext', 'tight']) {
    console.log(`tgt=${target.padEnd(3)} stop=${stop.padEnd(5)} filter=${filter.padEnd(4)} ${st(run(k, s, target, stop, filter))}`);
  }
})();
