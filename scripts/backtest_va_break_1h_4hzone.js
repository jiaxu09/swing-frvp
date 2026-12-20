// Backtest: 1h FRVP VAH/VAL true/false breakout entries (BTC). Only trades outside-VA events.
// Levels use the PREVIOUS bar's FRVP snapshot (no lookahead).
const { computeAllBarsFRVP } = require('../appwrite-functions/frvp-sync/src/frvp.cjs');
const DAYS = Number(process.argv[2] || 365);
const FEE = 0.001; // round trip 0.1%

async function fetchKlines() {
  const out = []; let start = Date.now() - DAYS * 86400e3;
  while (true) {
    const r = await fetch(`https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=1000&startTime=${start}`);
    const j = await r.json(); if (!Array.isArray(j) || !j.length) break;
    for (const k of j) out.push({ time: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], close_time: k[6] });
    start = j.at(-1)[0] + 3600e3; if (j.length < 1000) break;
  }
  return out.filter((b) => b.close_time < Date.now());
}

function sim(k, i, dir, entry, sl, tp, maxBars) {
  for (let j = i + 1; j < Math.min(k.length, i + 1 + maxBars); j++) {
    const b = k[j];
    const hitSl = dir > 0 ? b.low <= sl : b.high >= sl;
    const hitTp = dir > 0 ? b.high >= tp : b.low <= tp;
    if (hitSl) return { exit: sl, j }; // conservative: SL first
    if (hitTp) return { exit: tp, j };
  }
  const j = Math.min(k.length - 1, i + maxBars); return { exit: k[j].close, j };
}

function stats(name, tr) {
  if (!tr.length) return console.log(name, 'no trades');
  const w = tr.filter((t) => t.ret > 0); let eq = 1, peak = 1, dd = 0;
  for (const t of tr) { eq *= 1 + t.ret; peak = Math.max(peak, eq); dd = Math.max(dd, 1 - eq / peak); }
  const avgW = w.reduce((a, t) => a + t.ret, 0) / (w.length || 1);
  const l = tr.filter((t) => t.ret <= 0); const avgL = l.reduce((a, t) => a + t.ret, 0) / (l.length || 1);
  const exp = tr.reduce((a, t) => a + t.ret, 0) / tr.length;
  console.log(`${name}: n=${tr.length} win=${(w.length / tr.length * 100).toFixed(1)}% avgWin=${(avgW * 100).toFixed(2)}% avgLoss=${(avgL * 100).toFixed(2)}% exp/trade=${(exp * 100).toFixed(3)}% total=${((eq - 1) * 100).toFixed(1)}% maxDD=${(dd * 100).toFixed(1)}%`);
}

(async () => {
  const k = await fetchKlines();
  const s = computeAllBarsFRVP(k);
  const H4 = 4 * 3600e3, k4 = [];
  for (const b of k) { const t = Math.floor(b.time / H4) * H4; const a = k4.at(-1);
    if (a && a.time === t) { a.high = Math.max(a.high, b.high); a.low = Math.min(a.low, b.low); a.close = b.close; a.volume += b.volume; a.close_time = t + H4 - 1; }
    else k4.push({ time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, close_time: t + H4 - 1 }); }
  const s4 = computeAllBarsFRVP(k4);
  let p4 = -1; const zone4 = new Array(k.length).fill(null);
  for (let i = 0; i < k.length; i++) { while (p4 + 1 < k4.length && k4[p4 + 1].close_time <= k[i].close_time) p4++;
    const f = s4[p4]; if (p4 < 60 || !f || f.vah == null) continue; const c = k[i].close;
    zone4[i] = c > f.vah ? 'ABOVE' : c < f.val ? 'BELOW' : 'INSIDE'; }
  console.log(`bars=${k.length} ${new Date(k[0].time).toISOString().slice(0, 10)} -> ${new Date(k.at(-1).time).toISOString().slice(0, 10)}`);
  let nBreak = 0, nFake = 0;
  const fade = [], follow = [];
  let busyUntil = -1;
  for (let i = 2; i < k.length - 1; i++) {
    const L = s[i - 1]; if (!L || L.vah == null || L.val == null || L.vah <= L.val) continue;
    const pc = k[i - 1].close, c = k[i].close;
    const inside = pc <= L.vah && pc >= L.val;
    let dir = 0;
    if (inside && c > L.vah) dir = 1; else if (inside && c < L.val) dir = -1;
    if (!dir || i <= busyUntil) continue;
    nBreak++;
    const lvl = dir > 0 ? L.vah : L.val, poc = L.poc;
    // look up to 6 bars for re-entry (fake) or 3 closes held outside (true)
    let ext = dir > 0 ? k[i].high : k[i].low, outsideCount = 1, done = false;
    for (let j = i + 1; j <= Math.min(k.length - 2, i + 6) && !done; j++) {
      const b = k[j];
      ext = dir > 0 ? Math.max(ext, b.high) : Math.min(ext, b.low);
      const back = dir > 0 ? b.close < lvl : b.close > lvl;
      if (back) { // FAKE breakout -> fade toward POC, stop beyond extreme
        nFake++;
        const e = b.close, sl = ext, tp = poc;
        if ((dir > 0 && tp < e && sl > e) || (dir < 0 && tp > e && sl < e)) {
          const r = sim(k, j, -dir, e, sl, tp, 24);
          fade.push({ ret: (-dir) * (r.exit - e) / e - FEE, z: zone4[j], d: -dir }); busyUntil = r.j;
        }
        done = true;
      } else if (++outsideCount === 3) { // TRUE breakout -> follow, stop back at level, TP 2R
        const e = b.close, risk = Math.abs(e - lvl);
        if (risk > 0) {
          const r = sim(k, j, dir, e, lvl, e + dir * 2 * risk, 48);
          follow.push({ ret: dir * (r.exit - e) / e - FEE, z: zone4[j], d: dir }); busyUntil = r.j;
        }
        done = true;
      }
    }
  }
  console.log(`breakouts=${nBreak} fake(re-entry<=6h)=${nFake} (${(nFake / nBreak * 100).toFixed(1)}%)`);
  stats('FAKE-fade (to POC)', fade);
  stats('TRUE-follow (2R)', follow);
  stats('COMBINED', [...fade, ...follow]);
  for (const z of ['INSIDE', 'ABOVE', 'BELOW']) {
    console.log(`-- 4h zone ${z} --`);
    stats('  FAKE-fade', fade.filter((t) => t.z === z));
    stats('  TRUE-follow', follow.filter((t) => t.z === z));
    stats('  COMBINED', [...fade, ...follow].filter((t) => t.z === z));
  }
  console.log('-- trend-aligned (ABOVE->long only, BELOW->short only) --');
  stats('  ALIGNED', [...fade, ...follow].filter((t) => (t.z === 'ABOVE' && t.d > 0) || (t.z === 'BELOW' && t.d < 0)));
  const buyHold = (k.at(-1).close / k[0].close - 1) * 100;
  console.log(`BTC buy&hold ${buyHold.toFixed(1)}%`);
})();
