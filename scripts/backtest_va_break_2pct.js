// Backtest: VAH/VAL breakout classified by 2% excursion.
// After a close breaks out of VA (prev close inside), watch up to WIN bars:
//   - price reaches level*(1±2%) first  -> TRUE breakout: stop-entry at that price, SL = level, TP = 2R
//   - close returns inside VA first      -> FAKE breakout: fade at that close, SL = extreme, TP = POC
// Levels use previous bar's FRVP (no lookahead). Usage: node backtest_va_break_2pct.js <days> <tf:1h|4h> <pct>
const { computeAllBarsFRVP } = require('../appwrite-functions/frvp-sync/src/frvp.cjs');
const DAYS = Number(process.argv[2] || 1095);
const TF = process.argv[3] || '1h';
const PCT = Number(process.argv[4] || 2) / 100;
const FEE = 0.001;
const RR = Number(process.argv[5] || 2);
const BODYF = process.argv[7] || 'none'; // none | body | close | both
const VOLF = process.argv[6] || 'none'; // none | brk | trig | both
const volOk = (k, i) => { if (i < 20) return false; let a = 0; for (let x = i - 20; x < i; x++) a += k[x].volume; return k[i].volume > a / 20; };
const WIN = TF === '1h' ? 24 : 12;
const HOLD = TF === '1h' ? 48 : 24;

async function fetchKlines() {
  const fs = require('fs'), cf = `/tmp/btc1h_${DAYS}.json`;
  if (fs.existsSync(cf) && Date.now() - fs.statSync(cf).mtimeMs < 6 * 3600e3) return JSON.parse(fs.readFileSync(cf));
  const res = await _fetch(); fs.writeFileSync(cf, JSON.stringify(res)); return res;
}
async function _fetch() {
  const out = []; let start = Date.now() - DAYS * 86400e3;
  while (true) {
    const r = await fetch(`https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=1000&startTime=${start}`);
    const j = await r.json(); if (!Array.isArray(j) || !j.length) break;
    for (const k of j) out.push({ time: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], close_time: k[6] });
    start = j.at(-1)[0] + 3600e3; if (j.length < 1000) break;
  }
  return out.filter((b) => b.close_time < Date.now());
}
function agg(k, ms) {
  const o = [];
  for (const b of k) { const t = Math.floor(b.time / ms) * ms; const a = o.at(-1);
    if (a && a.time === t) { a.high = Math.max(a.high, b.high); a.low = Math.min(a.low, b.low); a.close = b.close; a.volume += b.volume; }
    else o.push({ time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, close_time: t + ms - 1 }); }
  return o.filter((b) => b.close_time < Date.now());
}
function sim(k, i, dir, sl, tp, maxBars, sameBarStart) {
  for (let j = sameBarStart ? i : i + 1; j < Math.min(k.length, i + 1 + maxBars); j++) {
    const b = k[j];
    if (dir > 0 ? b.low <= sl : b.high >= sl) return { exit: sl, j };
    if (dir > 0 ? b.high >= tp : b.low <= tp) return { exit: tp, j };
  }
  const j = Math.min(k.length - 1, i + maxBars); return { exit: k[j].close, j };
}
function stats(name, tr) {
  if (!tr.length) return console.log(`${name}: no trades`);
  const w = tr.filter((t) => t.ret > 0), l = tr.filter((t) => t.ret <= 0);
  let eq = 1, pk = 1, dd = 0; for (const t of tr) { eq *= 1 + t.ret; pk = Math.max(pk, eq); dd = Math.max(dd, 1 - eq / pk); }
  const avg = (a) => a.reduce((s, t) => s + t.ret, 0) / (a.length || 1);
  console.log(`${name}: n=${tr.length} win=${(w.length / tr.length * 100).toFixed(1)}% avgWin=${(avg(w) * 100).toFixed(2)}% avgLoss=${(avg(l) * 100).toFixed(2)}% exp=${(avg(tr) * 100).toFixed(3)}% total=${((eq - 1) * 100).toFixed(1)}% maxDD=${(dd * 100).toFixed(1)}%`);
}

(async () => {
  const k1 = await fetchKlines();
  const k = TF === '4h' ? agg(k1, 4 * 3600e3) : k1;
  const s = computeAllBarsFRVP(k);
  // 4h zone context for 1h runs
  let zone = new Array(k.length).fill(null);
  if (TF === '1h') {
    const k4 = agg(k1, 4 * 3600e3), s4 = computeAllBarsFRVP(k4); let p = -1;
    for (let i = 0; i < k.length; i++) { while (p + 1 < k4.length && k4[p + 1].close_time <= k[i].close_time) p++;
      const f = s4[p]; if (p < 60 || !f || f.vah == null) continue; const c = k[i].close;
      zone[i] = c > f.vah ? 'ABOVE' : c < f.val ? 'BELOW' : 'INSIDE'; }
  }
  console.log(`TF=${TF} bars=${k.length} ${new Date(k[0].time).toISOString().slice(0, 10)} -> ${new Date(k.at(-1).time).toISOString().slice(0, 10)} threshold=${PCT * 100}%`);
  const fake = [], tru = []; let nB = 0, nNone = 0, busyTrue = -1, busyFake = -1;
  for (let i = 60; i < k.length - 1; i++) {
    const L = s[i - 1]; if (!L || L.vah == null || L.val == null || L.vah <= L.val) continue;
    const pc = k[i - 1].close, c = k[i].close;
    if (!(pc <= L.vah && pc >= L.val)) continue;
    const dir = c > L.vah ? 1 : c < L.val ? -1 : 0; if (!dir) continue;
    nB++;
    const lvl = dir > 0 ? L.vah : L.val, trig = lvl * (1 + dir * PCT);
    const useClose = BODYF === 'close' || BODYF === 'both';
    const closeAlreadyPast = !useClose && (dir > 0 ? c >= trig : c <= trig);
    let ext = dir > 0 ? k[i].high : k[i].low, done = false;
    for (let j = i + 1; j <= Math.min(k.length - 2, i + WIN) && !done; j++) {
      const b = k[j];
      const reached = useClose ? (dir > 0 ? b.close >= trig : b.close <= trig) : (!closeAlreadyPast && (dir > 0 ? b.high >= trig : b.low <= trig));
      if (reached) { // TRUE: stop-entry at trig (or close) after bar i
        if (i <= busyTrue) { done = true; break; }
        const vb = volOk(k, i), vt = volOk(k, j);
        if ((VOLF === 'brk' && !vb) || (VOLF === 'trig' && !vt) || (VOLF === 'both' && !(vb && vt))) { done = true; break; }
        if (BODYF === 'body' || BODYF === 'both') { const bb = k[i], rng = bb.high - bb.low, body = bb.close - bb.open;
          if (!(rng > 0 && Math.abs(body) / rng >= 0.5 && Math.sign(body) === dir)) { done = true; break; } }
        const ent = useClose ? b.close : (dir > 0 ? Math.max(b.open, trig) : Math.min(b.open, trig));
        const risk = Math.abs(ent - lvl);
        // Check entry bar SL conservatively when stop-entry fills intrabar
        if (!useClose && (dir > 0 ? b.low <= lvl : b.high >= lvl)) {
          tru.push({ ret: dir * (lvl - ent) / ent - FEE, z: zone[j], d: dir }); busyTrue = j; done = true; break;
        }
        const r = sim(k, j, dir, lvl, ent + dir * RR * risk, HOLD, false);
        tru.push({ ret: dir * (r.exit - ent) / ent - FEE, z: zone[j], d: dir }); busyTrue = r.j; done = true; break;
      }
      ext = dir > 0 ? Math.max(ext, b.high) : Math.min(ext, b.low);
      if (dir > 0 ? b.close < lvl : b.close > lvl) { // FAKE: back inside before trig
        if (i > busyFake) {
          const e = b.close, sl = ext, tp = L.poc;
          if ((dir > 0 && tp < e && sl > e) || (dir < 0 && tp > e && sl < e)) {
            const r = sim(k, j, -dir, sl, tp, HOLD, false);
            fake.push({ ret: -dir * (r.exit - e) / e - FEE, z: zone[j], d: -dir }); busyFake = r.j;
          }
        }
        done = true;
      }
    }
    if (!done) nNone++;
  }
  console.log(`breakouts=${nB} true(>=${PCT * 100}%)=${tru.length} fake=${fake.length} unresolved=${nNone}`);
  stats('TRUE-follow (stop entry @2%, SL=level, TP=2R)', tru);
  stats('FAKE-fade (to POC)', fake);
  stats('COMBINED', [...tru, ...fake]);
  if (TF === '1h') for (const z of ['INSIDE', 'ABOVE', 'BELOW']) {
    console.log(`-- 4h zone ${z} --`);
    stats('  TRUE', tru.filter((t) => t.z === z)); stats('  FAKE', fake.filter((t) => t.z === z));
  }
  console.log(`BTC buy&hold ${((k.at(-1).close / k[0].close - 1) * 100).toFixed(1)}%`);
})();
