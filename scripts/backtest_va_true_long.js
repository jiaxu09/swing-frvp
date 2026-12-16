// 4h VA true-breakout on ~2y history (Yahoo 1h range=730d -> 4h UTC buckets; Binance for BTC).
// Honest post-alert simulation: orders placed after bar i close (j >= i+1), skip if bar i close already
// crossed trig, gap-open fills & gap-open SL/TP exits, and conservative entry-bar SL check.
// Usage: node scripts/backtest_va_true_long.js <pct> <rr>
const fs = require('fs');
const { computeAllBarsFRVP } = require('../appwrite-functions/frvp-sync/src/frvp.cjs');
const PCT = Number(process.argv[2] || 2) / 100, RR = Number(process.argv[3] || 2), FEE = 0.001, WIN = 12, HOLD = 24, H4 = 4 * 3600e3;
const CACHE_TTL = 6 * 3600e3;
const syms = JSON.parse(fs.readFileSync('data/symbols.json'));

async function yahoo(sym) {
  const cf = `/tmp/y4h_${sym.replace(/[^A-Z0-9]/gi, '_')}.json`;
  if (fs.existsSync(cf) && Date.now() - fs.statSync(cf).mtimeMs < CACHE_TTL) return JSON.parse(fs.readFileSync(cf));
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1h&range=730d`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const j = await r.json(); const res = j.chart.result[0], q = res.indicators.quote[0], o = [];
  res.timestamp.forEach((t, i) => {
    if (q.close[i] == null) return;
    const ms = t * 1000, b = Math.floor(ms / H4) * H4, a = o.at(-1);
    if (a && a.time === b) { a.high = Math.max(a.high, q.high[i]); a.low = Math.min(a.low, q.low[i]); a.close = q.close[i]; a.volume += q.volume[i] || 0; }
    else o.push({ time: b, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] || 0, close_time: b + H4 - 1 });
  });
  const out = o.filter((b) => b.close_time < Date.now()); fs.writeFileSync(cf, JSON.stringify(out)); return out;
}

async function binance(sym) {
  const out = []; let st = Date.now() - 730 * 86400e3;
  while (true) {
    const j = await (await fetch(`https://api.binance.com/api/v3/klines?symbol=${sym}&interval=4h&limit=1000&startTime=${st}`)).json();
    if (!j.length) break;
    for (const k of j) out.push({ time: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], close_time: k[6] });
    st = j.at(-1)[0] + H4; if (j.length < 1000) break;
  }
  return out.filter((b) => b.close_time < Date.now());
}

function bt(k) {
  const s = computeAllBarsFRVP(k), tr = []; let busy = -1;
  for (let i = 60; i < k.length - 1; i++) {
    const L = s[i - 1]; if (!L || L.vah == null || L.val == null || L.vah <= L.val) continue;
    const pc = k[i - 1].close, c = k[i].close; if (!(pc <= L.vah && pc >= L.val)) continue;
    const dir = c > L.vah ? 1 : c < L.val ? -1 : 0; if (!dir || i <= busy) continue;
    const lvl = dir > 0 ? L.vah : L.val, trig = lvl * (1 + dir * PCT);
    if (dir > 0 ? c >= trig : c <= trig) continue; // skip if close already past trigger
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
        tr.push({ r: dir * (ex - ent) / ent - FEE, t: k[j].time }); busy = x; break;
      }
      if (dir > 0 ? b.close < lvl : b.close > lvl) break;
    }
  }
  return tr;
}

function st(tr) {
  let eq = 1, pk = 1, dd = 0; for (const x of tr) { eq *= 1 + x.r; pk = Math.max(pk, eq); dd = Math.max(dd, 1 - eq / pk); }
  const w = tr.filter((x) => x.r > 0).length;
  return `n=${String(tr.length).padStart(3)} win=${tr.length ? (w / tr.length * 100).toFixed(0) : 0}% exp=${(tr.reduce((a, x) => a + x.r, 0) / (tr.length || 1) * 100).toFixed(2)}% total=${((eq - 1) * 100).toFixed(1)}% DD=${(dd * 100).toFixed(1)}%`;
}

(async () => {
  for (const e of syms) {
    try {
      const k = e.source === 'binance' ? await binance(e.symbol) : await yahoo(e.symbol);
      if (k.length < 200) { console.log(e.id, 'insufficient', k.length); continue; }
      const tr = bt(k), mid = k[Math.floor(k.length / 2)].time, d = (t) => new Date(t).toISOString().slice(0, 10);
      console.log(`${e.id.padEnd(7)} ${d(k[0].time)}->${d(k.at(-1).time)} bars=${k.length} ALL ${st(tr)} | H1 ${st(tr.filter((x) => x.t < mid))} | H2 ${st(tr.filter((x) => x.t >= mid))} | B&H=${((k.at(-1).close / k[0].close - 1) * 100).toFixed(0)}%`);
    } catch (err) { console.log(e.id, 'ERR', err.message); }
  }
})();
