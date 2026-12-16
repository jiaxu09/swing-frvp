// 4h VA true-breakout backtest on local data/<SYM>/klines_4h_full.json.
// Post-alert simulation: orders start after bar i close (j >= i+1), skip if close already past trig,
// gap-open fills/exits, and conservative entry-bar SL check. Usage: node scripts/backtest_va_true_local.js <pct> <rr>
const fs = require('fs');
const { computeAllBarsFRVP } = require('../appwrite-functions/frvp-sync/src/frvp.cjs');
const PCT = Number(process.argv[2] || 2) / 100, RR = Number(process.argv[3] || 2), FEE = 0.001, WIN = 12, HOLD = 24;

for (const sym of fs.readdirSync('data').filter((d) => fs.existsSync(`data/${d}/klines_4h_full.json`) || fs.existsSync(`data/${d}/klines_4h.json`))) {
  const f = fs.existsSync(`data/${sym}/klines_4h_full.json`) ? `data/${sym}/klines_4h_full.json` : `data/${sym}/klines_4h.json`;
  const k = JSON.parse(fs.readFileSync(f)).filter((b) => b.close_time == null || b.close_time < Date.now());
  const s = computeAllBarsFRVP(k), tr = []; let busy = -1;
  for (let i = 60; i < k.length - 1; i++) {
    const L = s[i - 1]; if (!L || L.vah == null || L.val == null || L.vah <= L.val) continue;
    const pc = k[i - 1].close, c = k[i].close; if (!(pc <= L.vah && pc >= L.val)) continue;
    const dir = c > L.vah ? 1 : c < L.val ? -1 : 0; if (!dir || i <= busy) continue;
    const lvl = dir > 0 ? L.vah : L.val, trig = lvl * (1 + dir * PCT);
    if (dir > 0 ? c >= trig : c <= trig) continue;
    for (let j = i + 1; j <= Math.min(k.length - 2, i + WIN); j++) {
      const b = k[j];
      if (dir > 0 ? b.high >= trig : b.low <= trig) {
        const ent = dir > 0 ? Math.max(b.open, trig) : Math.min(b.open, trig);
        const tp = ent + dir * RR * Math.abs(ent - lvl);
        let ex = null, x;
        if (dir > 0 ? b.low <= lvl : b.high >= lvl) { ex = dir > 0 ? Math.min(b.open, lvl) : Math.max(b.open, lvl); x = j; }
        for (x = j + 1; x < Math.min(k.length, j + 1 + HOLD) && ex == null; x++) {
          const q = k[x];
          if (dir > 0 ? q.low <= lvl : q.high >= lvl) { ex = dir > 0 ? Math.min(q.open, lvl) : Math.max(q.open, lvl); break; }
          if (dir > 0 ? q.high >= tp : q.low <= tp) { ex = dir > 0 ? Math.max(q.open, tp) : Math.min(q.open, tp); break; }
        }
        if (ex == null) { x = Math.min(k.length - 1, j + HOLD); ex = k[x].close; }
        tr.push(dir * (ex - ent) / ent - FEE); busy = x; break;
      }
      if (dir > 0 ? b.close < lvl : b.close > lvl) break;
    }
  }
  let eq = 1, pk = 1, dd = 0; for (const r of tr) { eq *= 1 + r; pk = Math.max(pk, eq); dd = Math.max(dd, 1 - eq / pk); }
  const w = tr.filter((r) => r > 0).length, exp = tr.reduce((a, r) => a + r, 0) / (tr.length || 1);
  const d = (t) => new Date(t).toISOString().slice(0, 10);
  console.log(`${sym.padEnd(7)} ${d(k[0].time)}->${d(k.at(-1).time)} bars=${k.length} n=${tr.length} win=${tr.length ? (w / tr.length * 100).toFixed(1) : 0}% exp=${(exp * 100).toFixed(2)}% total=${((eq - 1) * 100).toFixed(1)}% maxDD=${(dd * 100).toFixed(1)}% B&H=${((k.at(-1).close / k[0].close - 1) * 100).toFixed(0)}%`);
}
