#!/usr/bin/env node
/**
 * Hourly BTC 4h Swing CVD/OI/FRVP analysis pipeline:
 *   1. Wait for local Magpie gateway (http://127.0.0.1:3425/v1) & network readiness (boot catch-up safe)
 *   2. Run /home/jiaxu/Projects/coinglass/tools/swing_cvd_oi_frvp.js --refresh --summary
 *   3. Send JSON to Magpie (google/models/gemini-4-hydrogen) to generate a concise trading plan
 *   4. Push the plan to Telegram via scripts/send_telegram.py
 */
const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const { execFileSync } = require("child_process");

const FRVP_DIR = path.resolve(__dirname, "..");
const SWING_SCRIPT = "/home/jiaxu/Projects/coinglass/tools/swing_cvd_oi_frvp.js";
const SEND_TG_SCRIPT = path.join(FRVP_DIR, "scripts", "send_telegram.py");
const BTC_DATA_DIR = path.join(FRVP_DIR, "data", "BTC");
const LATEST_PLAN_FILE = path.join(BTC_DATA_DIR, "latest_hourly_plan.txt");
const SESSION_FILE = path.join(BTC_DATA_DIR, "hourly_plan_session.json");
const POSITION_FILE = path.join(BTC_DATA_DIR, "hourly_plan_position.json");
const POS_TAG_RE = /<<<POSITION_JSON>>>([\s\S]*?)<<<END_POSITION>>>/;
const {
  FRVP_DEFAULT_SWING_SIZE,
  FRVP_DEFAULT_ROW_SIZE,
  FRVP_DEFAULT_VA_PCT,
  computeAllBarsFRVP,
} = require(path.join(FRVP_DIR, "appwrite-functions", "frvp-sync", "src", "frvp.cjs"));
const TF_STEP_MS = { "1h": 3600e3, "4h": 4 * 3600e3, "1d": 24 * 3600e3 };

const BASE_URL = (process.env.OPENAI_BASE_URL || "http://127.0.0.1:3425/v1").replace(/\/+$/, "");
const API_KEY = process.env.OPENAI_API_KEY || "magpie";
const MODELS = [...new Set(
  (process.env.BTC_PLAN_MODELS || `${process.env.BTC_PLAN_MODEL || "clewdr/claude-sonnet-5-5-thinking"},auto/gemini-4-hydrogen,aws-quick/smart,codex/gpt-6-luna`)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
)];
const WAIT_READY_SEC = Number(process.env.WAIT_READY_SEC || 120);
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 120000);
const SESSION_WINDOW_HOURS = Number(process.env.SESSION_WINDOW_HOURS || 24);
const DRY_RUN = process.argv.includes("--dry-run");
const RESET_SESSION = process.argv.includes("--reset-session");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function nzTimeStr(date = new Date()) {
  return date.toLocaleString("en-NZ", {
    timeZone: "Pacific/Auckland",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function httpJsonRequest(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 10000 } = {}) {
  const u = new URL(urlStr);
  const lib = u.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (body !== null) {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(body);
    }
    const req = lib.request(u, { method, headers: reqHeaders, timeout: timeoutMs }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        if (res.statusCode >= 400) {
          return reject(new Error(`HTTP ${res.statusCode}: ${raw.slice(0, 300)}`));
        }
        try {
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(new Error(`Invalid JSON (HTTP ${res.statusCode}): ${raw.slice(0, 200)}`));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`Request timeout (${timeoutMs}ms): ${urlStr}`)));
    req.on("error", reject);
    if (body !== null) req.end(body);
    else req.end();
  });
}

async function waitForMagpieReady(maxWaitSec) {
  const modelsUrl = `${BASE_URL}/models`;
  const deadline = Date.now() + maxWaitSec * 1000;
  let lastErr = null;
  while (Date.now() <= deadline) {
    try {
      const res = await httpJsonRequest(modelsUrl, {
        headers: { Authorization: `Bearer ${API_KEY}` },
        timeoutMs: 3000,
      });
      if (Array.isArray(res?.data)) return true;
    } catch (e) {
      lastErr = e;
    }
    await sleep(3000);
  }
  throw new Error(`Magpie gateway not ready at ${modelsUrl} after ${maxWaitSec}s (${lastErr?.message || "unknown"})`);
}

function fetchSwingSummaryJson() {
  let stdout;
  try {
    stdout = execFileSync(process.execPath, [SWING_SCRIPT, "--refresh", "--summary"], {
      cwd: FRVP_DIR,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      timeout: 120000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    const stderr = e.stderr ? String(e.stderr).slice(0, 500) : "";
    throw new Error(`swing_cvd_oi_frvp.js failed: ${e.message}${stderr ? " | " + stderr : ""}`);
  }
  const idx = stdout.indexOf("{");
  if (idx === -1) {
    throw new Error("swing_cvd_oi_frvp.js produced no JSON output");
  }
  const jsonText = stdout.slice(idx).trim();
  const parsed = JSON.parse(jsonText);
  return { jsonText, parsed };
}

function loadSessionTurns() {
  if (RESET_SESSION) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8"));
    const cutoff = Date.now() - SESSION_WINDOW_HOURS * 3600 * 1000;
    return Array.isArray(raw?.turns)
      ? raw.turns.filter((t) => t && Date.parse(t.timestampUtc) >= cutoff && t.compactSnapshot && t.assistantPlan)
      : [];
  } catch {
    return [];
  }
}

function saveSessionTurns(turns) {
  const cutoff = Date.now() - SESSION_WINDOW_HOURS * 3600 * 1000;
  const pruned = turns.filter((t) => Date.parse(t.timestampUtc) >= cutoff);
  fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
  fs.writeFileSync(
    SESSION_FILE,
    JSON.stringify({ windowHours: SESSION_WINDOW_HOURS, updatedAtUtc: new Date().toISOString(), turns: pruned }, null, 2),
    "utf8"
  );
  return pruned;
}

function loadPosition() {
  if (RESET_SESSION) return null;
  try {
    const p = JSON.parse(fs.readFileSync(POSITION_FILE, "utf8"));
    return p && (p.status === "OPEN" || p.status === "PENDING") ? p : null;
  } catch {
    return null;
  }
}

function savePosition(pos) {
  fs.mkdirSync(path.dirname(POSITION_FILE), { recursive: true });
  fs.writeFileSync(POSITION_FILE, JSON.stringify(pos || { status: "FLAT", updatedAtUtc: new Date().toISOString() }, null, 2), "utf8");
}

function extractPositionSignal(content) {
  const m = content.match(POS_TAG_RE);
  const clean = content.replace(POS_TAG_RE, "").trim();
  if (!m) return { clean, signal: null };
  try {
    const raw = m[1].replace(/```(json)?/g, "").trim();
    return { clean, signal: JSON.parse(raw) };
  } catch (e) {
    console.warn(`[warn] Position tag parse failed: ${e.message}`);
    return { clean, signal: null };
  }
}

const round2 = (x) => (Number.isFinite(Number(x)) ? Math.round(Number(x) * 100) / 100 : null);

function loadClosedKlines(tf, nowMs = Date.now()) {
  const file = path.join(BTC_DATA_DIR, `klines_${tf}.json`);
  if (!fs.existsSync(file)) return [];
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const step = TF_STEP_MS[tf];
  return (Array.isArray(raw) ? raw : []).filter((k) => {
    const endMs = k.close_time != null ? Number(k.close_time) : Number(k.time) + step - 1;
    return endMs <= nowMs;
  });
}

function classifyVaPosition(price, snap) {
  if (!snap || snap.vah == null || snap.val == null || snap.poc == null) return "unknown";
  if (price > snap.vah) return "above_vah";
  if (price < snap.val) return "below_val";
  return price >= snap.poc ? "inside_va_upper" : "inside_va_lower";
}

function isReversalCandle(bar, prevBar, dir) {
  const rng = bar.high - bar.low;
  if (!(rng > 0)) return false;
  const body = bar.close - bar.open;
  if (Math.sign(body) !== -dir) return false;
  const engulf = prevBar
    ? Math.abs(body) >= Math.abs(prevBar.close - prevBar.open) &&
      (dir > 0 ? bar.close < prevBar.open : bar.close > prevBar.open)
    : false;
  const wick = dir > 0 ? bar.high - Math.max(bar.open, bar.close) : Math.min(bar.open, bar.close) - bar.low;
  return engulf || wick / rng >= 0.45;
}

/**
 * Analyze strictly causal VA edge events using snapshots[i - 1] to evaluate bar k[i].
 */
function analyzeVaState(klines, snaps, tf, lookbackBars) {
  if (!klines || klines.length < 62 || !snaps || snaps.length !== klines.length) {
    return { status: "INSUFFICIENT_DATA" };
  }
  const lastIdx = klines.length - 1;
  const prevSnap = snaps[lastIdx - 1];
  const latestSnap = snaps[lastIdx];
  const lastBar = klines[lastIdx];
  const curPos = classifyVaPosition(lastBar.close, prevSnap);
  const start = Math.max(61, klines.length - lookbackBars);

  let latestBreak = null;
  for (let i = start; i <= lastIdx; i++) {
    const L = snaps[i - 1];
    if (!L || L.vah == null || L.val == null || L.vah <= L.val) continue;
    if (prevSnap?.startTime && L.startTime !== prevSnap.startTime) continue;
    const pc = klines[i - 1].close;
    const c = klines[i].close;
    if (!(pc <= L.vah && pc >= L.val)) continue;
    const dir = c > L.vah ? 1 : c < L.val ? -1 : 0;
    if (!dir) continue;
    latestBreak = { idx: i, dir, L };
  }

  if (latestBreak) {
    const { idx, dir, L } = latestBreak;
    const lvl = dir > 0 ? L.vah : L.val;
    let ext = dir > 0 ? klines[idx].high : klines[idx].low;
    let reEntryIdx = -1;
    for (let j = idx + 1; j <= lastIdx; j++) {
      const b = klines[j];
      ext = dir > 0 ? Math.max(ext, b.high) : Math.min(ext, b.low);
      if (dir > 0 ? b.close < lvl : b.close > lvl) {
        reEntryIdx = j;
        break;
      }
    }
    const barsSinceBreak = lastIdx - idx + 1;
    const extPct = round2(dir * ((ext - lvl) / lvl) * 100);
    const closePct = round2(dir * ((lastBar.close - lvl) / lvl) * 100);
    const trueExtThresh = tf === "4h" ? 2.0 : 1.0;
    const trueCloseThresh = tf === "4h" ? 1.5 : 0.6;

    if (reEntryIdx !== -1 && reEntryIdx - idx <= 6) {
      const rejBar = klines[reEntryIdx];
      const revOk = isReversalCandle(rejBar, klines[reEntryIdx - 1], dir);
      let pocReachedAfter = false;
      let extBreachedAfter = false;
      let retestRejection = null;
      for (let m = reEntryIdx + 1; m <= lastIdx; m++) {
        const mb = klines[m];
        const Lm = snaps[m - 1];
        if (dir > 0 ? mb.low <= L.poc : mb.high >= L.poc) pocReachedAfter = true;
        if (dir > 0 ? mb.high > ext : mb.low < ext) extBreachedAfter = true;
        if (Lm && Lm.vah != null && Lm.val != null) {
          const edgeNow = dir > 0 ? Lm.vah : Lm.val;
          const nearInner = dir > 0
            ? (mb.high >= edgeNow * 0.994 && mb.close < mb.open && mb.close <= edgeNow)
            : (mb.low <= edgeNow * 1.006 && mb.close > mb.open && mb.close >= edgeNow);
          if (nearInner) retestRejection = { time_nz: nzTimeStr(new Date(mb.time)), extreme: round2(dir > 0 ? mb.high : mb.low), close: round2(mb.close), edge: round2(edgeNow) };
        }
      }
      const barsSinceReentry = lastIdx - reEntryIdx;
      const stillActive = !pocReachedAfter && !extBreachedAfter && barsSinceReentry <= 6;
      if (barsSinceReentry <= 2 || stillActive) {
        return {
          status: barsSinceReentry <= 2 ? "FALSE_BREAKOUT_CONFIRMED" : (retestRejection ? "FALSE_BREAKOUT_RETEST_REJECTED" : "POST_FALSE_BREAKOUT_ACTIVE"),
          direction: dir > 0 ? "UP_FAILED_SHORT_BIAS" : "DOWN_FAILED_LONG_BIAS",
          edge: dir > 0 ? "VAH" : "VAL",
          anchor_level: round2(lvl),
          anchor_poc: round2(L.poc),
          anchor_opposite_edge: round2(dir > 0 ? L.val : L.vah),
          breakout_bar_utc: new Date(klines[idx].time).toISOString(),
          reentry_bar_utc: new Date(rejBar.time).toISOString(),
          reentry_bar_nz: nzTimeStr(new Date(rejBar.time)),
          wick_extreme: round2(ext),
          suggested_stop: round2(ext * (1 + dir * 0.003)),
          suggested_tp1_poc: round2(L.poc),
          reversal_candle_confirmed: revOk,
          retest_rejection: retestRejection,
          note: retestRejection
            ? `突破 ${dir > 0 ? "VAH" : "VAL"} ${round2(lvl)} 收回后，于 ${retestRejection.time_nz} 再次在 VA 内侧(${retestRejection.extreme})形成次高/次低拒绝且尚未触及 POC(${round2(L.poc)})`
            : `突破 ${dir > 0 ? "VAH" : "VAL"} ${round2(lvl)} 至 ${round2(ext)} 后在 ${reEntryIdx - idx} 根内收回 VA 内${revOk ? "（伴反转K线确认）" : "（未满足强反转K线，需结合CVD确认）"}`,
        };
      }
    }

    if (reEntryIdx === -1) {
      const isTrue =
        closePct > 0 &&
        ((barsSinceBreak >= 2 && closePct >= trueCloseThresh) ||
          (extPct >= trueExtThresh && closePct >= trueCloseThresh * 0.5));
      return {
        status: isTrue ? "TRUE_BREAKOUT_CONFIRMED" : "BREAKOUT_PENDING_CONFIRM",
        direction: dir > 0 ? "UP_LONG_BIAS" : "DOWN_SHORT_BIAS",
        edge: dir > 0 ? "VAH" : "VAL",
        anchor_level: round2(lvl),
        anchor_poc: round2(L.poc),
        breakout_bar_utc: new Date(klines[idx].time).toISOString(),
        bars_held_outside: barsSinceBreak,
        close_dist_pct: closePct,
        max_extension_pct: extPct,
        suggested_stop_trigger_entry: round2(lvl * (1 + dir * (tf === "4h" ? 0.02 : 0.008))),
        suggested_stop: round2(lvl),
        note: isTrue
          ? `已连续 ${barsSinceBreak} 根站稳 ${dir > 0 ? "VAH" : "VAL"} ${round2(lvl)} 外侧（最大推进 ${extPct}%），真突破成立`
          : `刚收盘站出 ${dir > 0 ? "VAH" : "VAL"} ${round2(lvl)}（偏离 ${closePct}%），等待站稳/2%推进确认或收回成假突破`,
      };
    }
  }

  // Check recent 2 closed bars for wick-rejection at VAH/VAL without closing outside
  for (let i = Math.max(61, lastIdx - 1); i <= lastIdx; i++) {
    const L = snaps[i - 1];
    const b = klines[i];
    if (!L || L.vah == null || L.val == null) continue;
    if (!(b.close <= L.vah && b.close >= L.val)) continue;
    const hitVah = b.high >= L.vah * 0.998 && b.low > L.val;
    const hitVal = b.low <= L.val * 1.002 && b.high < L.vah;
    if (hitVah && isReversalCandle(b, klines[i - 1], 1)) {
      return {
        status: "EDGE_REJECTION_CONFIRMED",
        direction: "VAH_REJECT_SHORT_BIAS",
        edge: "VAH",
        anchor_level: round2(L.vah),
        anchor_poc: round2(L.poc),
        wick_extreme: round2(b.high),
        suggested_stop: round2(Math.max(b.high, L.vah) * 1.003),
        suggested_tp1_poc: round2(L.poc),
        bar_utc: new Date(b.time).toISOString(),
        note: `影线测试 1H/4H VAH ${round2(L.vah)}（最高 ${round2(b.high)}）后收反转阴线回到 VA 内`,
      };
    }
    if (hitVal && isReversalCandle(b, klines[i - 1], -1)) {
      return {
        status: "EDGE_REJECTION_CONFIRMED",
        direction: "VAL_REJECT_LONG_BIAS",
        edge: "VAL",
        anchor_level: round2(L.val),
        anchor_poc: round2(L.poc),
        wick_extreme: round2(b.low),
        suggested_stop: round2(Math.min(b.low, L.val) * 0.997),
        suggested_tp1_poc: round2(L.poc),
        bar_utc: new Date(b.time).toISOString(),
        note: `影线测试 1H/4H VAL ${round2(L.val)}（最低 ${round2(b.low)}）后收反转阳线回到 VA 内`,
      };
    }
  }

  const distVahPct = prevSnap?.vah ? round2(((prevSnap.vah - lastBar.close) / lastBar.close) * 100) : null;
  const distValPct = prevSnap?.val ? round2(((lastBar.close - prevSnap.val) / lastBar.close) * 100) : null;
  const nearEdge = (distVahPct != null && Math.abs(distVahPct) <= 0.45) || (distValPct != null && Math.abs(distValPct) <= 0.45);
  return {
    status: curPos === "above_vah" || curPos === "below_val" ? "OUTSIDE_VA_CONTINUATION" : nearEdge ? "TESTING_VA_EDGE" : "INSIDE_MID_NO_EDGE",
    position_vs_prev_closed_va: curPos,
    prev_closed_frvp: prevSnap ? { vah: prevSnap.vah, poc: prevSnap.poc, val: prevSnap.val } : null,
    latest_closed_frvp: latestSnap ? { vah: latestSnap.vah, poc: latestSnap.poc, val: latestSnap.val } : null,
    dist_to_vah_pct: distVahPct,
    dist_to_val_pct: distValPct,
  };
}

function analyzeVaTrajectory(klines, snaps, lookbackBars) {
  if (!klines || klines.length <= lookbackBars + 61 || !snaps || snaps.length !== klines.length) {
    return { status: "INSUFFICIENT_DATA" };
  }
  const lastIdx = klines.length - 1;
  const cur = snaps[lastIdx];
  const prev = snaps[lastIdx - lookbackBars];
  if (!cur || !prev || cur.vah == null || prev.vah == null || !cur.poc || !prev.poc) {
    return { status: "INSUFFICIENT_DATA" };
  }
  const sameRange = cur.startTime === prev.startTime;
  const wCur = ((cur.vah - cur.val) / cur.poc) * 100;
  const wPrev = ((prev.vah - prev.val) / prev.poc) * 100;
  if (!sameRange) {
    return {
      status: "SWING_ANCHOR_SWITCHED",
      same_swing_range: false,
      prev_start_utc: new Date(prev.startTime).toISOString(),
      cur_start_utc: new Date(cur.startTime).toISOString(),
      width_cur_pct: round2(wCur),
      note: "波段锚点刚刚切换，禁止将新旧宽度差异误判为 VA 扩张或收缩",
    };
  }
  const dVahPct = ((cur.vah - prev.vah) / prev.vah) * 100;
  const dValPct = ((cur.val - prev.val) / prev.val) * 100;
  const dPocPct = ((cur.poc - prev.poc) / prev.poc) * 100;
  const dWidthPts = wCur - wPrev;

  let status = "NEUTRAL";
  let note = "VA 区间平稳移动";
  if (dWidthPts >= 1.0) {
    status = "VA_EXPANDING_TREND_START";
    note = `VA 宽度扩张 +${round2(dWidthPts)}pp（${round2(wPrev)}% -> ${round2(wCur)}%），新筹码打破旧区间，趋势启动信号`;
  } else if (dVahPct >= 0.2 && dValPct >= 0.2) {
    status = "HIGH_LEVEL_CHIP_STALL";
    note = `VAH(+${round2(dVahPct)}%) 与 VAL(+${round2(dValPct)}%) 同步上移，高位筹码钝化，警惕向 POC(${cur.poc}) 均值回归（慎追多）`;
  } else if (dVahPct <= -0.2 && dValPct <= -0.2) {
    status = "LOW_LEVEL_CHIP_STALL";
    note = `VAH(${round2(dVahPct)}%) 与 VAL(${round2(dValPct)}%) 同步下移，低位筹码钝化，警惕空头衰竭后向 POC(${cur.poc}) 反弹（慎追空）`;
  } else if (dWidthPts <= -0.5) {
    status = "VA_CONTRACTING_CONSOLIDATION";
    note = `VA 宽度收缩 ${round2(dWidthPts)}pp（${round2(wPrev)}% -> ${round2(wCur)}%），筹码向中轴集中蓄势，暂无单边趋势`;
  }

  return {
    status,
    same_swing_range: true,
    vah_change_pct: round2(dVahPct),
    val_change_pct: round2(dValPct),
    poc_change_pct: round2(dPocPct),
    width_prev_pct: round2(wPrev),
    width_cur_pct: round2(wCur),
    width_change_pts: round2(dWidthPts),
    note,
  };
}

function summarizeRecentEdgeHistory(klines, snaps, lookbackBars = 16) {
  if (!klines || klines.length < 64 || !snaps || snaps.length !== klines.length) return null;
  const lastIdx = klines.length - 1;
  const start = Math.max(61, klines.length - lookbackBars);
  const rejections = [];
  for (let i = start; i <= lastIdx; i++) {
    const L = snaps[i - 1];
    const b = klines[i];
    if (!L || L.vah == null || L.val == null) continue;
    const hitVah = b.high >= L.vah * 0.994 && b.close <= L.vah && b.close < b.open;
    const hitVal = b.low <= L.val * 1.006 && b.close >= L.val && b.close > b.open;
    if (hitVah) {
      let pocHit = false;
      for (let m = i + 1; m <= lastIdx; m++) if (klines[m].low <= L.poc) { pocHit = true; break; }
      rejections.push({ edge: "VAH", time_nz: nzTimeStr(new Date(b.time)), high: round2(b.high), close: round2(b.close), ref_vah: round2(L.vah), ref_poc: round2(L.poc), poc_hit_after: pocHit });
    } else if (hitVal) {
      let pocHit = false;
      for (let m = i + 1; m <= lastIdx; m++) if (klines[m].high >= L.poc) { pocHit = true; break; }
      rejections.push({ edge: "VAL", time_nz: nzTimeStr(new Date(b.time)), low: round2(b.low), close: round2(b.close), ref_val: round2(L.val), ref_poc: round2(L.poc), poc_hit_after: pocHit });
    }
  }
  const localHighs = [];
  const localLows = [];
  for (let i = start + 1; i <= lastIdx; i++) {
    const prevOkH = klines[i].high >= klines[i - 1].high;
    const nextOkH = i === lastIdx ? true : klines[i].high >= klines[i + 1].high;
    if (prevOkH && nextOkH) {
      if (i < lastIdx || (klines[i].high > klines[i - 1].high && klines[i].close < klines[i].high)) {
        localHighs.push({ idx: i, time_nz: nzTimeStr(new Date(klines[i].time)), price: round2(klines[i].high) });
      }
    }
    const prevOkL = klines[i].low <= klines[i - 1].low;
    const nextOkL = i === lastIdx ? true : klines[i].low <= klines[i + 1].low;
    if (prevOkL && nextOkL) {
      if (i < lastIdx || (klines[i].low < klines[i - 1].low && klines[i].close > klines[i].low)) {
        localLows.push({ idx: i, time_nz: nzTimeStr(new Date(klines[i].time)), price: round2(klines[i].low) });
      }
    }
  }
  let maxPeakPos = 0;
  for (let k = 1; k < localHighs.length; k++) {
    if (localHighs[k].price >= localHighs[maxPeakPos].price) maxPeakPos = k;
  }
  const postPeakHighs = localHighs.slice(maxPeakPos);
  let minTroughPos = 0;
  for (let k = 1; k < localLows.length; k++) {
    if (localLows[k].price <= localLows[minTroughPos].price) minTroughPos = k;
  }
  const postTroughLows = localLows.slice(minTroughPos);

  const lowerHighs = postPeakHighs.length >= 2 && postPeakHighs.every((h, idx) => idx === 0 || h.price < postPeakHighs[idx - 1].price);
  const higherLows = postTroughLows.length >= 2 && postTroughLows.every((l, idx) => idx === 0 || l.price > postTroughLows[idx - 1].price);
  let recentSwingLow = Infinity;
  let recentSwingHigh = -Infinity;
  for (let i = start; i <= lastIdx; i++) {
    recentSwingLow = Math.min(recentSwingLow, klines[i].low);
    recentSwingHigh = Math.max(recentSwingHigh, klines[i].high);
  }
  return {
    recent_edge_rejections: rejections.slice(-4),
    recent_1h_peaks: postPeakHighs.slice(-3).map(({ time_nz, price }) => ({ time_nz, price })),
    recent_1h_troughs: postTroughLows.slice(-3).map(({ time_nz, price }) => ({ time_nz, price })),
    structure_sequence: lowerHighs && !higherLows ? "DESCENDING_LOWER_HIGHS" : higherLows && !lowerHighs ? "ASCENDING_HIGHER_LOWS" : "MIXED",
    recent_range_high: round2(recentSwingHigh),
    recent_range_low: round2(recentSwingLow),
  };
}

function computeFrvpBreakoutContext(parsed, nowMs = Date.now()) {
  const k1h = loadClosedKlines("1h", nowMs);
  const k4h = loadClosedKlines("4h", nowMs);
  const k1d = loadClosedKlines("1d", nowMs);
  const s1h = k1h.length ? computeAllBarsFRVP(k1h, { swingSize: FRVP_DEFAULT_SWING_SIZE, rowSize: FRVP_DEFAULT_ROW_SIZE, valueAreaPct: FRVP_DEFAULT_VA_PCT }) : [];
  const s4h = k4h.length ? computeAllBarsFRVP(k4h, { swingSize: FRVP_DEFAULT_SWING_SIZE, rowSize: FRVP_DEFAULT_ROW_SIZE, valueAreaPct: FRVP_DEFAULT_VA_PCT, lowerKlines: k1h }) : [];
  const s1d = k1d.length ? computeAllBarsFRVP(k1d, { swingSize: FRVP_DEFAULT_SWING_SIZE, rowSize: FRVP_DEFAULT_ROW_SIZE, valueAreaPct: FRVP_DEFAULT_VA_PCT, lowerKlines: k4h }) : [];

  const va1h = analyzeVaState(k1h, s1h, "1h", 10);
  const va4h = analyzeVaState(k4h, s4h, "4h", 6);
  const traj1h = analyzeVaTrajectory(k1h, s1h, 24);
  const traj4h = analyzeVaTrajectory(k4h, s4h, 6);
  const edgeHistory1h = summarizeRecentEdgeHistory(k1h, s1h, 16);
  const latest1hSnap = s1h[s1h.length - 1] || null;
  const latest4hSnap = s4h[s4h.length - 1] || null;
  const latest1dSnap = s1d[s1d.length - 1] || null;
  const curPrice = Number(parsed?.current_price?.last_1h_close ?? parsed?.current_price?.close ?? k1h[k1h.length - 1]?.close);

  const live1h = parsed?.frvp?.["1h"] || (latest1hSnap ? { ...latest1hSnap, price_position: classifyVaPosition(curPrice, latest1hSnap) } : null);
  const live4h = parsed?.frvp?.["4h"] || (latest4hSnap ? { ...latest4hSnap, price_position: classifyVaPosition(curPrice, latest4hSnap) } : null);
  const live1d = parsed?.frvp?.["1d"] || (latest1dSnap ? { ...latest1dSnap, price_position: classifyVaPosition(curPrice, latest1dSnap) } : null);

  const shortShare3d = parsed?.derivatives_snapshot?.liquidation_heatmap?.range_3d?.short_share_pct;
  const tail = parsed?.recent_72h?.series_tail_12 || [];
  const tail4h = tail.slice(-4);
  const last4hFutCvd = tail4h.reduce((s, b) => s + (Number(b.fut_cvd_delta) || 0), 0);
  const recentOiDrop = tail.length >= 5 && Number(tail[tail.length - 1]?.oi_btc) < Number(tail[tail.length - 5]?.oi_btc);
  const recentPriceUp = tail.length >= 5 && Number(tail[tail.length - 1]?.close) > Number(tail[tail.length - 5]?.open);
  const recentShortCovering = recentOiDrop && recentPriceUp && last4hFutCvd > 0;
  const in1hMid = live1h && live1h.vah && live1h.val && curPrice < live1h.vah * 0.996 && curPrice > live1h.val * 1.004;
  const shortSqueezeVeto = Boolean(
    in1hMid && ((shortShare3d != null && shortShare3d >= 55) || recentShortCovering)
  );

  let regimeGuidance = "WAIT_AT_EDGE";
  if (va4h.status === "TRUE_BREAKOUT_CONFIRMED" || va4h.status === "BREAKOUT_PENDING_CONFIRM") {
    regimeGuidance = `4H_PRIMARY_${va4h.status}`;
  } else if (va1h.status === "FALSE_BREAKOUT_CONFIRMED" || va1h.status === "FALSE_BREAKOUT_RETEST_REJECTED" || va1h.status === "POST_FALSE_BREAKOUT_ACTIVE" || va1h.status === "EDGE_REJECTION_CONFIRMED" || va1h.status === "TRUE_BREAKOUT_CONFIRMED") {
    regimeGuidance = `1H_EDGE_SIGNAL_${va1h.status}`;
  } else if (edgeHistory1h?.structure_sequence === "DESCENDING_LOWER_HIGHS" && edgeHistory1h?.recent_edge_rejections?.some((r) => r.edge === "VAH")) {
    regimeGuidance = "POST_VAH_REJECTION_LOWER_HIGH_WATCH";
  } else if (edgeHistory1h?.structure_sequence === "ASCENDING_HIGHER_LOWS" && edgeHistory1h?.recent_edge_rejections?.some((r) => r.edge === "VAL")) {
    regimeGuidance = "POST_VAL_REJECTION_HIGHER_LOW_WATCH";
  } else if (live4h?.price_position?.startsWith("inside_") && va1h.status === "INSIDE_MID_NO_EDGE") {
    regimeGuidance = "MID_RANGE_NO_EDGE_STAY_FLAT";
  }

  const ga = parsed?.global_assets_context || null;
  const spotCvd72 = parsed?.recent_72h?.spot_cvd?.net_btc;
  const last4hSpotCvd = tail4h.reduce((s, b) => s + (Number(b.spot_cvd_delta) || 0), 0);
  const crossAssetFilter = {
    risk_regime: ga?.risk_regime || "UNKNOWN",
    equities_avg_24h_pct: ga?.equities_avg_24h_pct ?? null,
    equities_avg_4h_pct: ga?.equities_avg_4h_pct ?? null,
    eth_24h_pct: ga?.eth_24h_pct ?? null,
    eth_4h_pct: ga?.eth_4h_pct ?? null,
    eth_oi_24h_pct: ga?.eth_oi_24h_pct ?? null,
    btc_vol_24h_change_pct: ga?.btc_vol_24h_change_pct ?? null,
    btc_lagging_volume_divergence: ga?.btc_lagging_volume_divergence ?? false,
    spot_etf_net_1d_usd: ga?.spot_etf_flow?.net_1d_usd ?? null,
    spot_etf_net_7d_usd: ga?.spot_etf_flow?.net_7d_usd ?? null,
    spot_etf_streak_days: ga?.spot_etf_flow?.streak_days ?? null,
    spot_etf_bias: ga?.spot_etf_bias || "UNKNOWN",
    require_close_confirm_for_short: ga?.risk_regime === "RISK_ON",
    require_spot_confirm_for_long_breakout: Boolean(
      (ga?.btc_vol_24h_change_pct != null && ga.btc_vol_24h_change_pct < 0) &&
      (spotCvd72 != null && spotCvd72 < 0) &&
      last4hSpotCvd <= 0
    ),
    require_caution_for_long_on_etf_outflow: (ga?.spot_etf_flow?.streak_days ?? 0) <= -3,
  };

  const anchor4hSwitching = Boolean(
    live4h && latest4hSnap && (round2(live4h.swing_high) !== round2(latest4hSnap.top) || round2(live4h.swing_low) !== round2(latest4hSnap.bottom))
  );
  const traj4hEffective = anchor4hSwitching
    ? {
        status: "SWING_ANCHOR_SWITCHING_LIVE",
        same_swing_range: false,
        closed_range: `${latest4hSnap.top}->${latest4hSnap.bottom}`,
        live_range: `${live4h.swing_high}->${live4h.swing_low}`,
        note: "4H 实时未闭合 K 线正在切换波段锚点，注意区分已闭合 4H FRVP 与实时 4H FRVP 边界",
      }
    : traj4h;

  const macroBias =
    live1d?.price_position === "below_val" && (live4h?.price_position === "below_val" || live4h?.price_position === "inside_va_lower")
      ? "BEAR"
      : live1d?.price_position === "above_vah" && (live4h?.price_position === "above_vah" || live4h?.price_position === "inside_va_upper")
        ? "BULL"
        : "NEUTRAL";
  const expandingBull = (va4h.status === "TRUE_BREAKOUT_CONFIRMED" && va4h.direction === "UP_LONG_BIAS") ||
    (va1h.status === "TRUE_BREAKOUT_CONFIRMED" && va1h.direction === "UP_LONG_BIAS" && traj1h.status === "VA_EXPANDING_TREND_START");
  const expandingBear = (va4h.status === "TRUE_BREAKOUT_CONFIRMED" && va4h.direction === "DOWN_SHORT_BIAS") ||
    (va1h.status === "TRUE_BREAKOUT_CONFIRMED" && va1h.direction === "DOWN_SHORT_BIAS" && traj1h.status === "VA_EXPANDING_TREND_START");

  let trendCode = "RANGE_CONSOLIDATION";
  let trendLabel = "箱体震荡平衡（等待边界突破/拒绝）";
  if (expandingBull) {
    trendCode = "BULL_BREAKOUT_CONFIRMED";
    trendLabel = "多头真突破启动（VA 扩张向上）";
  } else if (expandingBear) {
    trendCode = "BEAR_BREAKOUT_CONFIRMED";
    trendLabel = "空头真突破延续（VA 扩张向下）";
  } else if (macroBias === "BEAR") {
    trendCode = traj1h.status === "HIGH_LEVEL_CHIP_STALL" ? "BEAR_MACRO_HIGH_STALL" : "BEAR_MACRO_RANGE";
    trendLabel = traj1h.status === "HIGH_LEVEL_CHIP_STALL"
      ? "宏观空头-反弹高位钝化（1H箱体震荡，防回落POC）"
      : "宏观空头-1H箱体震荡（反弹未破4H结构）";
  } else if (macroBias === "BULL") {
    trendCode = traj1h.status === "LOW_LEVEL_CHIP_STALL" ? "BULL_MACRO_LOW_STALL" : "BULL_MACRO_RANGE";
    trendLabel = traj1h.status === "LOW_LEVEL_CHIP_STALL"
      ? "宏观多头-回踩低位钝化（1H箱体震荡，防反弹POC）"
      : "宏观多头-1H箱体震荡";
  }
  const trendVerdict = {
    code: trendCode,
    label: trendLabel,
    macro_bias: macroBias,
    spot_confirm: spotCvd72 != null ? spotCvd72 > 0 : null,
  };

  return {
    trend_verdict: trendVerdict,
    regime_guidance: regimeGuidance,
    short_squeeze_veto: shortSqueezeVeto,
    short_squeeze_veto_reason: shortSqueezeVeto
      ? `现价处于 1H VA 腹地且存在轧空动能/上方空头燃料(3D空单清算=${shortShare3d ?? "?"}%, 近4h FutCVD=${round2(last4hFutCvd)})，严禁在未触及 VAH 确认假突破前逆势开空`
      : null,
    cross_asset_filter: crossAssetFilter,
    frvp_1h_closed: latest1hSnap ? { time_utc: new Date(latest1hSnap.time).toISOString(), vah: latest1hSnap.vah, poc: latest1hSnap.poc, val: latest1hSnap.val } : null,
    frvp_4h_closed: latest4hSnap ? { time_utc: new Date(latest4hSnap.time).toISOString(), vah: latest4hSnap.vah, poc: latest4hSnap.poc, val: latest4hSnap.val } : null,
    frvp_1h_live: live1h ? { vah: live1h.vah, poc: live1h.poc, val: live1h.val, pos: live1h.price_position } : null,
    frvp_4h_live: live4h ? { vah: live4h.vah, poc: live4h.poc, val: live4h.val, pos: live4h.price_position } : null,
    frvp_1d_live: live1d ? { vah: live1d.vah, poc: live1d.poc, val: live1d.val, pos: live1d.price_position } : null,
    va_event_1h: va1h,
    va_event_4h: va4h,
    va_trajectory_1h_24h: traj1h,
    va_trajectory_4h_24h: traj4hEffective,
    recent_edge_history_1h: edgeHistory1h,
    anchor_4h_switching: anchor4hSwitching,
    watch_levels: {
      "1h_vah": live1h?.vah ?? null,
      "1h_poc": live1h?.poc ?? null,
      "1h_val": live1h?.val ?? null,
      "4h_vah": live4h?.vah ?? null,
      "4h_poc": live4h?.poc ?? null,
      "4h_val": live4h?.val ?? null,
    },
  };
}

let CURRENT_EVENTS = [];

function makeLegs(zone, side, orderType = "LIMIT_RETEST") {
  const [a, b] = zone.map(Number).sort((x, y) => x - y);
  const order = orderType === "STOP_BREAKOUT"
    ? (side === "SHORT" ? [b, a] : [a, b])
    : (side === "SHORT" ? [a, b] : [b, a]);
  return order.map((p) => ({ price: p, filled: false }));
}

function maybeUpgrade4hTrail(s, frvpCtx, events) {
  if (!s || s.status !== "OPEN" || !frvpCtx) return;
  const macroBias = frvpCtx.trend_verdict?.macro_bias;
  const f4 = frvpCtx.frvp_4h_closed;
  const f4Live = frvpCtx.frvp_4h_live;
  const va4 = frvpCtx.va_event_4h;
  if (s.side === "SHORT") {
    const lvl = f4?.val ?? f4Live?.val ?? null;
    if (s.trail4hMode && lvl != null) s.trail4hLevel = lvl;
    if (macroBias === "BEAR") {
      // Require CLOSED 4H confirmation (never unclosed 4H bar) and at least TP1/BE before upgrading to 4H trail
      const broken4h = (va4?.status === "TRUE_BREAKOUT_CONFIRMED" && va4?.direction === "DOWN_SHORT_BIAS") ||
        (va4?.status === "OUTSIDE_VA_CONTINUATION" && va4?.position_vs_prev_closed_va === "below_val");
      if (broken4h && (s.tpsHit?.length || 0) >= 1 && lvl != null) {
        if (!s.trail4hMode) events.push(`顺 1D 空头且 4H 跌破 VAL(${lvl})，剩余底仓自动升级为 4H VAL 结构移动追踪模式`);
        s.trail4hMode = true;
        s.trail4hEdge = "VAL";
        s.trail4hLevel = lvl;
      }
    }
  } else if (s.side === "LONG") {
    const lvl = f4?.vah ?? f4Live?.vah ?? null;
    if (s.trail4hMode && lvl != null) s.trail4hLevel = lvl;
    if (macroBias === "BULL") {
      const broken4h = (va4?.status === "TRUE_BREAKOUT_CONFIRMED" && va4?.direction === "UP_LONG_BIAS") ||
        (va4?.status === "OUTSIDE_VA_CONTINUATION" && va4?.position_vs_prev_closed_va === "above_vah");
      if (broken4h && (s.tpsHit?.length || 0) >= 1 && lvl != null) {
        if (!s.trail4hMode) events.push(`顺 1D 多头且 4H 站上 VAH(${lvl})，剩余底仓自动升级为 4H VAH 结构移动追踪模式`);
        s.trail4hMode = true;
        s.trail4hEdge = "VAH";
        s.trail4hLevel = lvl;
      }
    }
  }
}

function processFills(state, parsed, nowMs = Date.now(), frvpCtx = null) {
  if (!state) return { state, events: [] };
  const events = [];
  const since = Date.parse(state.checkedFromUtc || state.openedAtUtc || state.placedAtUtc);
  // Include any bar whose close_time > since so fills occurring in the remaining minutes of the placement hour are never skipped.
  const bars = (parsed?.recent_72h?.series_tail_12 || []).filter((b) => Date.parse(b.time) + TF_STEP_MS["1h"] > since);
  const short = state.side === "SHORT";
  const orderType = state.orderType || "LIMIT_RETEST";
  const s = { ...state, legs: (state.legs || []).map((l) => ({ ...l })), tpsHit: [...(state.tpsHit || [])] };
  for (const b of bars) {
    const barOpenMs = Date.parse(b.time);
    const barClosed = barOpenMs + TF_STEP_MS["1h"] <= nowMs;
    const op = Number(b.open), hi = Number(b.high), lo = Number(b.low), cl = Number(b.close);
    if (s.status === "PENDING") {
      if (s.expiresAtUtc && barOpenMs >= Date.parse(s.expiresAtUtc)) {
        events.push(`挂单已超过有效期(${s.expiresAtUtc})，系统自动撤单`);
        return { state: null, events, closed: { ...s, closeReason: "EXPIRED", closedBarUtc: b.time } };
      }
      // Close-based VA re-entry invalidation is only evaluated on CLOSED 1H bars (never intra-hour wicks).
      if (barClosed && orderType === "STOP_BREAKOUT" && s.cancelLevel != null) {
        const invalidated = short ? cl > s.cancelLevel : cl < s.cancelLevel;
        if (invalidated) {
          events.push(`突破挂单入场前 ${b.time} 收盘(${cl})退回 VA 边界 ${s.cancelLevel} 内，视为假突破自动撤单`);
          return { state: null, events, closed: { ...s, closeReason: "VA_REENTRY_CANCEL", closedBarUtc: b.time } };
        }
      }
    }
    let newlyFilled = false;
    for (const l of s.legs) {
      if (l.filled) continue;
      const hit = orderType === "STOP_BREAKOUT"
        ? (short ? lo <= l.price : hi >= l.price)
        : (short ? hi >= l.price : lo <= l.price);
      if (hit) {
        const fillPrice = orderType === "STOP_BREAKOUT"
          ? (short ? Math.min(op, l.price) : Math.max(op, l.price))
          : (short ? Math.max(op, l.price) : Math.min(op, l.price));
        l.filled = true;
        l.fillPrice = round2(fillPrice);
        l.filledBarUtc = b.time;
        newlyFilled = true;
        events.push(`${orderType === "STOP_BREAKOUT" ? "突破触发单" : "回抽挂单"} ${l.price} 于 ${b.time} K线成交(按 ${l.fillPrice})`);
      }
    }
    const filled = s.legs.filter((l) => l.filled);
    if (filled.length && s.status === "PENDING") { s.status = "OPEN"; s.openedAtUtc = b.time; s.openedAtNz = nzTimeStr(new Date(barOpenMs)); }
    if (filled.length) {
      s.entry = +(filled.reduce((x, l) => x + (l.fillPrice ?? l.price), 0) / filled.length).toFixed(2);
      s.filledLegs = filled.length;
    }
    if (s.status === "OPEN" && s.stop != null && (short ? hi >= s.stop : lo <= s.stop)) {
      const stopExit = newlyFilled
        ? s.stop
        : (short ? Math.max(op, s.stop) : Math.min(op, s.stop));
      events.push(`止损 ${s.stop} 于 ${b.time} K线被触发(结算参考 ${round2(stopExit)})，仓位已平`);
      return { state: null, events, closed: { ...s, closeReason: "STOP", closedBarUtc: b.time } };
    }
    if (s.status === "OPEN") {
      maybeUpgrade4hTrail(s, frvpCtx, events);
      if (barClosed && s.trail4hMode && s.trail4hLevel != null) {
        const reclaimed = short ? cl > s.trail4hLevel : cl < s.trail4hLevel;
        if (reclaimed) {
          events.push(`1H 收盘(${cl})重回 4H ${s.trail4hEdge}(${s.trail4hLevel}) 内，4H 结构追踪底仓自动止盈平仓`);
          return { state: null, events, closed: { ...s, closeReason: "TRAIL_4H_RECLAIM", closedBarUtc: b.time } };
        }
      }
      let newlyHitFinalTp = false;
      const finalTp = s.targets?.length ? s.targets[s.targets.length - 1] : null;
      for (const tp of s.targets || []) {
        if (!s.tpsHit.includes(tp) && (short ? lo <= tp : hi >= tp)) {
          s.tpsHit.push(tp);
          if (tp === finalTp) newlyHitFinalTp = true;
          events.push(`目标 ${tp} 于 ${b.time} K线触及`);
        }
      }
      const tp1 = s.targets?.length ? s.targets[0] : null;
      if (tp1 != null && s.tpsHit.includes(tp1) && !s.beMoved && s.entry != null) {
        const betterBe = s.stop == null || (short ? s.entry < s.stop : s.entry > s.stop);
        if (betterBe) {
          s.stop = s.entry;
          s.beMoved = true;
          events.push(`触及 TP1(${tp1})，系统自动将止损推至保本价 ${s.entry}`);
        }
      }
      if (finalTp != null && s.tpsHit.includes(finalTp)) {
        if (s.trail4hMode) {
          if (newlyHitFinalTp) events.push(`目标 ${finalTp} 已触及（当前处于 4H ${s.trail4hEdge} 追踪模式，保留底仓继续持有）`);
        } else {
          events.push(`最终目标 ${finalTp} 已触及，仓位全部止盈平仓`);
          return { state: null, events, closed: { ...s, closeReason: "TAKE_PROFIT", closedBarUtc: b.time } };
        }
      }
    }
  }
  if (s.status === "OPEN") maybeUpgrade4hTrail(s, frvpCtx, events);
  if (bars.length) s.checkedFromUtc = bars[bars.length - 1].time;
  return { state: s, events };
}

function driftWarning(s, frvpCtx) {
  if (!s || s.stop == null || s.beMoved || s.trail4hMode || !frvpCtx?.frvp_1h_live) return null;
  const live1h = frvpCtx.frvp_1h_live;
  if (s.side === "SHORT" && live1h.vah != null && live1h.vah > s.stop) {
    return `⚠️【结构漂移告警】最新 1H VAH (${live1h.vah}) 已上移越过当前空单止损 ${s.stop}（开仓锚定VAH=${s.anchorFrvp?.vah1h ?? "?"}），旧止损保护已失效，必须立即重估是否平仓或重设结构失效位！`;
  }
  if (s.side === "LONG" && live1h.val != null && live1h.val < s.stop) {
    return `⚠️【结构漂移告警】最新 1H VAL (${live1h.val}) 已下移跌破当前多单止损 ${s.stop}（开仓锚定VAL=${s.anchorFrvp?.val1h ?? "?"}），旧止损保护已失效，必须立即重估是否平仓或重设结构失效位！`;
  }
  return null;
}

function stateBlock(s, curPrice, frvpCtx) {
  const events = CURRENT_EVENTS;
  const ev = events.length ? `- 本轮系统按K线检测到：${events.join("；")}` : "- 本轮系统未检测到新的成交/止损/目标事件";
  const drift = driftWarning(s, frvpCtx);
  if (s && s.status === "PENDING") {
    const kindLabel = s.orderType === "STOP_BREAKOUT" ? "条件突破触发单(STOP_BREAKOUT)" : "确认后回抽挂单(LIMIT_RETEST)";
    return [
      `【★ 系统仓位记录：挂单中（未成交 · ${kindLabel}）】`,
      `- ${s.side} 挂单区间 ${s.entryZone.join("-")}（分 ${s.legs.length} 笔：${s.legs.map((l) => l.price).join(" / ")}），止损 ${s.stop}，目标 ${JSON.stringify(s.targets)}，挂于 ${s.placedAtNz}`,
      ev,
      ...(drift ? [drift] : []),
      "- 尚未成交，严禁按持仓描述。若当前已变为 VA 中段无边界信号或原有前提失效，请果断输出 CANCEL 撤单。",
      ""
    ];
  }
  if (s && s.status === "OPEN") {
    const pnl = (((Number(curPrice) - s.entry) / s.entry) * 100 * (s.side === "SHORT" ? -1 : 1)).toFixed(2);
    const rest = (s.legs || []).filter((l) => !l.filled).map((l) => l.price);
    const legInfo = s.legs?.length ? `（已成交 ${s.filledLegs || 0}/${s.legs.length} 笔${rest.length ? `，未成交挂单 ${rest.join("/")}` : ""}）` : "";
    return [
      "【★ 系统仓位记录：持仓中（最优先管理）】",
      `- ${s.side} 成交均价 ${s.entry}${legInfo}，止损 ${s.stop}${s.beMoved ? "(已推保本)" : ""}，目标 ${JSON.stringify(s.targets)}${s.tpsHit?.length ? `，已触及 ${s.tpsHit.join("/")}` : ""}，当前价 ${curPrice}，浮动盈亏约 ${pnl}%`,
      ...(s.trail4hMode ? [`- 🚀【4H 结构追踪模式已激活】当前顺 1D 大势且 4H 已破位，底仓追踪线：1H 收盘不收回 4H ${s.trail4hEdge}(${s.trail4hLevel}) 之前勿因 1H 小反抽轻易全平！`] : []),
      ...(s.anchorFrvp ? [`- 开仓锚定 FRVP: 1H(VAL=${s.anchorFrvp.val1h}, POC=${s.anchorFrvp.poc1h}, VAH=${s.anchorFrvp.vah1h}) | 4H(VAL=${s.anchorFrvp.val4h}, POC=${s.anchorFrvp.poc4h}, VAH=${s.anchorFrvp.vah4h})`] : []),
      ev,
      ...(drift ? [drift] : []),
      "- 以上均价与成交笔数是系统按K线计算的权威值。请先客观判定当前 FRVP 边界真/假突破状态，再给出持仓决策：HOLD / ADJUST / CLOSE；本轮不得再开新仓。",
      ""
    ];
  }
  return [
    "【★ 系统仓位记录：空仓（无挂单、无持仓）】",
    ev,
    "- 严禁假设任何历史挂单已成交或自称持仓。若当前处于 VA 腹地无边界确认信号，主方案必须保持空仓观望（NONE），只给出边界触发条件；只有已确认边界真/假突破后才允许 PLACE 或 OPEN。",
    ""
  ];
}

function applyPositionSignal(state, signal, price, nzNow, frvpCtx) {
  const action = String(signal?.action || "NONE").toUpperCase();
  const now = new Date().toISOString();
  const side = String(signal?.side || "").toUpperCase();
  const validSide = side === "LONG" || side === "SHORT";
  const orderType = String(signal?.order_type || "LIMIT_RETEST").toUpperCase() === "STOP_BREAKOUT" ? "STOP_BREAKOUT" : "LIMIT_RETEST";
  const zone = Array.isArray(signal?.entry_zone) && signal.entry_zone.length === 2 && signal.entry_zone.every((x) => Number.isFinite(Number(x))) ? signal.entry_zone.map(Number) : null;
  const anchorFrvp = {
    vah1h: frvpCtx?.frvp_1h_live?.vah ?? null,
    poc1h: frvpCtx?.frvp_1h_live?.poc ?? null,
    val1h: frvpCtx?.frvp_1h_live?.val ?? null,
    vah4h: frvpCtx?.frvp_4h_live?.vah ?? null,
    poc4h: frvpCtx?.frvp_4h_live?.poc ?? null,
    val4h: frvpCtx?.frvp_4h_live?.val ?? null,
  };
  const rawTargets = Array.isArray(signal?.targets) ? signal.targets.map(Number).filter(Number.isFinite) : [];
  const sortedTargets = validSide
    ? [...rawTargets].sort((a, b) => (side === "SHORT" ? b - a : a - b))
    : rawTargets;
  const base = {
    stop: signal?.stop != null && Number.isFinite(Number(signal.stop)) ? Number(signal.stop) : null,
    targets: sortedTargets,
    note: signal?.note || "",
    updatedAtUtc: now
  };
  const status = state?.status || "FLAT";
  const validStopForPrice = (refLow, refHigh) => {
    if (base.stop == null || base.stop <= 0) return false;
    return side === "SHORT" ? base.stop > refHigh : base.stop < refLow;
  };
  if (action === "OPEN" && validSide && status !== "OPEN") {
    const p = Number(price);
    if (!validStopForPrice(p, p)) {
      console.warn(`[warn] OPEN ${side} ignored: invalid stop=${base.stop} vs price=${p}`);
      return state;
    }
    return { status: "OPEN", side, entry: p, legs: [], anchorFrvp, ...base, openedAtUtc: now, openedAtNz: nzNow, checkedFromUtc: now };
  }
  if (action === "PLACE" && validSide && zone && status !== "OPEN") {
    const [zLo, zHi] = [...zone].sort((x, y) => x - y);
    if (!validStopForPrice(zLo, zHi)) {
      console.warn(`[warn] PLACE ${side} ignored: invalid stop=${base.stop} vs zone=[${zLo},${zHi}]`);
      return state;
    }
    const curP = Number(price);
    if (orderType === "LIMIT_RETEST" && Number.isFinite(curP) && (side === "SHORT" ? zHi < curP : zLo > curP)) {
      console.warn(`[warn] PLACE LIMIT_RETEST ${side} [${zLo},${zHi}] already crossed by curPrice=${curP}; ignoring`);
      return state;
    }
    const cancelLevel = signal?.cancel_level != null && Number.isFinite(Number(signal.cancel_level)) ? Number(signal.cancel_level) : null;
    const ttlHours = Number(signal?.ttl_hours) > 0 ? Math.min(48, Number(signal.ttl_hours)) : (orderType === "STOP_BREAKOUT" ? 24 : 12);
    const expiresAtUtc = new Date(Date.now() + ttlHours * 3600e3).toISOString();
    return { status: "PENDING", side, orderType, cancelLevel, expiresAtUtc, entryZone: zone, legs: makeLegs(zone, side, orderType), anchorFrvp, ...base, placedAtUtc: now, placedAtNz: nzNow, checkedFromUtc: now };
  }
  if (action === "CANCEL" && status === "PENDING") return null;
  if (action === "CLOSE" && status === "OPEN") return null;
  if ((action === "HOLD" || action === "ADJUST") && status !== "FLAT") {
    let nextStop = state.stop;
    if (base.stop != null) {
      if (status === "PENDING") {
        nextStop = action === "ADJUST" ? base.stop : state.stop;
      } else if (status === "OPEN") {
        const isTighter = state.stop == null || (state.side === "SHORT" ? base.stop < state.stop : base.stop > state.stop);
        // Never allow HOLD to loosen stop, and never loosen past breakeven once beMoved is set
        if (action === "HOLD") {
          nextStop = state.stop;
        } else if (state.beMoved) {
          nextStop = isTighter ? base.stop : state.stop;
        } else {
          nextStop = base.stop;
        }
      }
    }
    const nextTargets = (action === "ADJUST" && base.targets.length) ? base.targets : state.targets;
    const next = { ...state, stop: nextStop, targets: nextTargets, note: base.note || state.note, updatedAtUtc: now };
    if (status === "PENDING") {
      if (signal?.order_type) next.orderType = orderType;
      if (signal?.cancel_level !== undefined) next.cancelLevel = signal.cancel_level != null && Number.isFinite(Number(signal.cancel_level)) ? Number(signal.cancel_level) : null;
      if (action === "ADJUST" && zone) {
        const [zLo, zHi] = [...zone].sort((x, y) => x - y);
        const effStop = next.stop;
        const stopOk = effStop != null && effStop > 0 && (state.side === "SHORT" ? effStop > zHi : effStop < zLo);
        if (stopOk) {
          next.entryZone = zone;
          next.legs = makeLegs(zone, state.side, next.orderType || "LIMIT_RETEST");
        } else {
          console.warn(`[warn] ADJUST PENDING zone ignored: invalid stop=${effStop} vs zone=[${zLo},${zHi}]`);
        }
      }
    }
    return next;
  }
  if (action === "NONE" && status === "PENDING") {
    console.warn("[warn] Position signal NONE while PENDING (use HOLD or CANCEL); keeping existing PENDING order");
  } else if (action !== "NONE") {
    console.warn(`[warn] Position signal ${action} ignored (system state=${status})`);
  }
  return state;
}

function buildCompactSnapshot(parsed, nzTime, frvpCtx) {
  const p = parsed?.current_price?.last_1h_close ?? parsed?.current_price?.close ?? "?";
  const f1h = parsed?.frvp?.["1h"] || {};
  const f4h = parsed?.frvp?.["4h"] || {};
  const d = parsed?.derivatives_snapshot || {};
  const legs = parsed?.orderflow_and_oi_by_leg || {};
  const s2n = legs.swing_low_to_now || {};
  const l1h = legs.last_1h_swing_high_to_now || {};
  const va1 = frvpCtx?.va_event_1h?.status || "?";
  const va4 = frvpCtx?.va_event_4h?.status || "?";
  const ga = parsed?.global_assets_context;
  const etfBiasShort = ga?.spot_etf_bias && ga.spot_etf_bias !== "UNKNOWN" ? `, ETF=${ga.spot_etf_bias}(连续${ga?.spot_etf_flow?.streak_days ?? "?"}天)` : "";
  const gaStr = ga
    ? ` | 跨资产=${ga.risk_regime}(ETH=${ga.eth_24h_pct}%, 美股均=${ga.equities_avg_24h_pct}%, BTC24h量=${ga.btc_vol_24h_change_pct}%${etfBiasShort})`
    : "";
  const tv = frvpCtx?.trend_verdict?.code ? ` | 趋势=${frvpCtx.trend_verdict.code}` : "";
  return [
    `时间=${nzTime} | 价格=${p}${tv} | 4H_FRVP(VAL=${f4h.val}, POC=${f4h.poc}, VAH=${f4h.vah}, pos=${f4h.price_position}, event=${va4})`,
    `1H_FRVP(VAL=${f1h.val}, POC=${f1h.poc}, VAH=${f1h.vah}, pos=${f1h.price_position}, event=${va1})${gaStr}`,
    `4H低点至今: FutCVD=${s2n.futures_cvd?.net_btc} SpotCVD=${s2n.spot_cvd?.net_btc} OI=${s2n.aggregated_oi?.change_pct}%(${s2n.aggregated_oi?.quadrant})`,
    `近1H高点至今: FutCVD=${l1h.futures_cvd?.net_btc} SpotCVD=${l1h.spot_cvd?.net_btc} OI=${l1h.aggregated_oi?.change_pct}%(${l1h.aggregated_oi?.quadrant})`,
    `基差=${d.perp_spot_basis_pct}% | CB溢价=${d.coinbase_premium_pct}% | 费率=${d.oi_weighted_funding_rate}% | 3D空头清算占比=${d.liquidation_heatmap?.range_3d?.short_share_pct}%`
  ].join("\n");
}

const SESSION_FULL_TURNS = Number(process.env.SESSION_FULL_TURNS || 1);
const SUMMARY_MAX_CHARS = Number(process.env.SUMMARY_MAX_CHARS || 350);

function summarizePlan(t) {
  const plan = t.assistantPlan || "";
  const sec = plan.match(/【2[^】]*】([\s\S]*?)(?=【3|$)/);
  const lines = (sec ? sec[1] : plan)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /偏向|方案|入场|止损|目标|TP|真突破|假突破/.test(l));
  let core = lines.join("\n");
  if (core.length > SUMMARY_MAX_CHARS) core = core.slice(0, SUMMARY_MAX_CHARS) + "…";
  const sig = t.positionSignal ? `\n仓位指令: ${JSON.stringify(t.positionSignal)}` : "";
  return `[历史轮次摘要]\n${core || "(无)"}${sig}`;
}

function buildMessages(summaryJsonText, parsed, historyTurns, position, frvpCtx) {
  const nowNz = nzTimeStr();
  const curPrice = parsed?.current_price?.last_1h_close ?? parsed?.current_price?.close ?? "N/A";
  const r4h = parsed?.swings?.["4h_pdLeg_50"]?.active_frvp_range;
  const swingDesc = r4h ? `4H Swing (${r4h.high_price} -> ${r4h.low_price})` : "4H Swing";
  const hasHistory = historyTurns.length > 0;
  const sysPrompt = [
    "你是资深 BTC 合约与 FRVP 订单流交易员，专精 4H/1H 波段结构、FRVP（VAL/POC/VAH 真假突破与边缘拒绝）、Aggregated Spot/Futures CVD、OI 四象限、清算热力图与盘口深度分析。",
    "核心交易铁律：",
    "1. 只依据提供的 JSON、系统预计算的 `FRVP_BREAKOUT_CONTEXT` 与历史记录分析，严禁编造数字。",
    "2. 【FRVP 边界优先】禁止在 VA 腹地（POC 附近）提前开单或预挂限价接飞刀！所有开仓必须围绕 VAH 或 VAL 边界的「真突破」或「假突破/拒绝」确认：",
    "   - 当 `4H` 处于 `inside_va_*` 时，优先等待 `1H VAH/VAL` 或 `4H POC/VAL/VAH` 边界测试后再出信号；未触及边界且处于 `INSIDE_MID_NO_EDGE` 时，空仓应输出 `NONE` 观望。",
    "   - **假突破/边缘拒绝（做反转）**：必须先看到价格刺破/收出 VAH 或 VAL 后，在 1~6 根 K 线内收盘重新回到 VA 内（且有反转K线或 CVD 背离/清算扫尾衰竭），才允许在确认后 `OPEN` 或在 VA 边界内侧回抽位挂 `LIMIT_RETEST`；严禁把 `LIMIT_RETEST` 盲目挂在 `VAH` 上方外侧或 `VAL` 下方外侧（否则真突破发生时会直接接满逆势亏损单）；止损放本次假突破实际极值外侧，TP1 首看同周期 `POC`。注意：`1H VAL` 假跌破收回是有效的多头扳机，即使 4H 宏观偏空也不得机械否决！",
    "   - **【避免机械死等旧边界（次高/次低结构）】**：若 `va_event_1h` 为 `FALSE_BREAKOUT_RETEST_REJECTED` / `POST_FALSE_BREAKOUT_ACTIVE`（说明前面刚在 VAH/VAL 发生假突破且尚未打到 POC），**无需等待价格再次刺破 VAH/VAL**，次高/次低回抽确认即可执行；若 `regime_guidance` 为 `POST_VAH_REJECTION_LOWER_HIGH_WATCH`（近期 `VAH` 已被多次拒绝、已打过一波 POC 且正在走出 `DESCENDING_LOWER_HIGHS` 高点下移），**严禁再把主方案死等在远方的 1H VAH**！此时主方案必须贴近当前结构：聚焦「反抽最近次高点 / 1H POC（若现价已跌破 POC）受阻且 FutCVD 转负做空」或「下破 `recent_range_low` / `VAL` 时的顺势 `STOP_BREAKOUT`」，且空单 TP1 必须低于入场价（不得把已跌破的 POC 写成空单止盈目标）；重新回到 VAH 仅作为备选防空剧本（反之 `POST_VAL_REJECTION_HIGHER_LOW_WATCH` 同理）。",
    "   - **真突破（做顺势）**：收盘站出 VAH/VAL 后，若要提前布局顺势突破，必须使用 `order_type: \"STOP_BREAKOUT\"`（配合 `cancel_level` 设在 VAH/VAL 边界，一旦入场前收盘退回 VA 内系统自动撤单），或等连续站稳外侧 / 4H 推进 >=1.5%~2% 后顺势跟进，止损放回被突破的 VAH/VAL，目标 >= 2R。",
    "3. 【跨资产 Risk-On 与订单流过滤（Filter，非否决）】",
    "   - 必须结合 `global_assets_context`（ETH/SOL 与 NVDA/SOXL/GOOGL/XAU 强弱、BTC 24h 成交量变化、现货 ETF 连续净流入/流出天数 `spot_etf_flow`/`spot_etf_bias`）与 `cross_asset_filter`：",
    "   - 当 `require_close_confirm_for_short=true`（外围强 Risk-On）时，**不禁止顺结构做空，但必须等 `VAH` 假突破收盘跌回 VA 内且 FutCVD 转负后再入场，严禁在 VAH 外侧提前挂盲空单**；",
    "   - 当 `require_spot_confirm_for_long_breakout=true`（BTC 24h 量缩且 SpotCVD 持续净流出）时，对 `VAH` 上破保持谨慎，需等待近端 `SpotCVD` 增量转正或放量突破再追多。",
    "   - **注意**：`CB 溢价` 长期处于负值属当前市场常态，BTC 在负溢价下仍可正常反弹，**严禁**将「CB 溢价收窄或翻正」作为做多入场或平空撤单的硬性前置条件，仅作辅助背景观察。",
    "4. 【FRVP 移动轨迹过滤（Trajectory）】结合 `va_trajectory_1h_24h` 与 `va_trajectory_4h_24h`：",
    "   - `HIGH_LEVEL_CHIP_STALL`（VAH/VAL 同步上移、高位筹码钝化）时，代表高位换手滞涨、易向 POC 均值回归，严禁追高做多；`LOW_LEVEL_CHIP_STALL` 时严禁低位追空；",
    "   - `VA_EXPANDING_TREND_START`（同波段内 VA 宽度扩张 >= +1pp）时代表趋势启动，可提高真突破顺势单信心；若显示 `SWING_ANCHOR_SWITCHED`，说明波段锚点刚切换，不得把新旧宽度差误判为收缩或扩张。",
    "5. 【轧空否决（Squeeze Veto）】当 `short_squeeze_veto=true`（VA 腹地且上方空头清算占比高或近4h `shorts_covering` 推升）时，严禁在 1H VAH 下方逆势开空或挂盲空单；必须等价格实际测试 VAH 确认假突破后再评估。",
    "6. 【独立客观复盘】每轮先独立判定当前最新的 `va_event_1h` 与 `va_event_4h`，严禁被前几轮主观观点锁定；若系统发出【结构漂移告警】或原假设已失效，必须果断 `CLOSE` / `CANCEL` / `ADJUST`。",
    "7. Telegram 纯文本简洁排版（禁用 Markdown 表格 `|---|` 与过多 `#`），总字数控制在 1300 字以内。",
    "8. 回复最末尾必须附加唯一一行机器可读仓位标记（不发给用户，数字不带逗号）：",
    '<<<POSITION_JSON>>>{"action":"OPEN|PLACE|HOLD|ADJUST|CANCEL|CLOSE|NONE","side":"LONG|SHORT","order_type":"STOP_BREAKOUT|LIMIT_RETEST","entry_zone":[下沿,上沿],"cancel_level":数字或null,"stop":数字,"targets":[数字],"note":"简短理由"}<<<END_POSITION>>>',
    "   - 仓位状态以【系统仓位记录】为准：空仓可用 `NONE`（推荐于无边界信号时）、`PLACE`（需明确 `order_type`）、`OPEN`（仅确认后立即市价）；挂单中可用 `HOLD`/`ADJUST`/`PLACE`/`CANCEL`/`OPEN`；持仓中只可用 `HOLD`/`ADJUST`/`CLOSE`。"
  ].join("\n");

  const messages = [{ role: "system", content: sysPrompt }];
  historyTurns.forEach((t, i) => {
    const full = i >= historyTurns.length - SESSION_FULL_TURNS;
    messages.push({ role: "user", content: `[24h 历史快照 ${t.nzTime}]\n${t.compactSnapshot}` });
    messages.push({ role: "assistant", content: full ? t.assistantPlan : summarizePlan(t) });
  });

  const roundLabel = `${nowNz} NZDT`;
  const trendLine = frvpCtx?.trend_verdict?.label ? `综合趋势判定：${frvpCtx.trend_verdict.label}（${frvpCtx.trend_verdict.code}）` : "";
  const userPrompt = [
    `当前本地时间：${nowNz} (Pacific/Auckland)，当前 BTC 价格：${curPrice}，核心框架：${swingDesc}（本轮时间标识「${roundLabel}」，正文标题请直接使用该时间，不要使用「第X轮」数字编号）`,
    ...(trendLine ? [trendLine] : []),
    "",
    "请基于以下最新系统预计算 `FRVP_BREAKOUT_CONTEXT` 与 `/btc-swing-json` 数据，输出本轮 BTC 4H Swing 交易方案：",
    ...stateBlock(position, curPrice, frvpCtx),
    "【★ 系统预计算 FRVP_BREAKOUT_CONTEXT（无未来函数严格因果快照）】",
    "```json",
    JSON.stringify(frvpCtx, null, 2),
    "```",
    "",
    ...(hasHistory
      ? [
          "【0. 上一轮复盘与仓位决策】",
          "- 对照最新 K 线与 `FRVP_BREAKOUT_CONTEXT`：上一轮预期是否兑现？若原挂单/持仓的前提已失效或触发漂移告警，应如何果断修正（CANCEL / CLOSE / ADJUST）？",
          ""
        ]
      : []),
    "【1. FRVP 边界（VAL/VAH）真假突破判定 + 轨迹与跨资产诊断】",
    "- 宏观与波段定位：1D 背景 + 4H/1H FRVP（VAH/POC/VAL 及位置）+ FRVP 24h 移动轨迹（`va_trajectory_1h_24h` / `4h_24h` 判断高位/低位钝化或 VA 扩张）+ 跨资产情绪与现货 ETF 资金流（`global_assets_context`，连续流出 `spot_etf_bias=PERSISTENT_OUTFLOW_WEAK_SPOT_DEMAND` 时降低做多信心）",
    "- 真/假突破裁决与过滤：明确当前属于 `真突破 / 假突破拒绝 / 待确认 / 腹地观望` 中的哪一类，并结合 `Spot/Futures CVD`、`OI 四象限`、3D/7D 清算簇与 `cross_asset_filter` 给出证据",
    "",
    "【2. 核心交易方案（围绕 VAH/VAL 边界执行）】",
    "- 当前偏向与是否开仓（若处于 VA 腹地无信号，明确空仓等待边界触发，输出 NONE）",
    "- 主方案（真突破或假突破确认剧本）：触发边界（VAH/VAL）、确认 K 线与订单流条件、订单类型（`STOP_BREAKOUT` 或确认后 `LIMIT_RETEST`/`OPEN`）、结构止损、TP1（首选 POC）/ TP2 / TP3、盈亏比",
    "- 备用方案（对侧边界或反向剧本）：触发区、确认条件、止损与目标",
    "",
    "【3. 本小时风控与盯盘触发点】",
    "- 列出 2-3 个围绕 `1H/4H VAH & VAL`、清算簇与近端 `SpotCVD / FutCVD` 量能变化的观察触发点。",
    "",
    "以下是最新 `/btc-swing-json` 数据：",
    "```json",
    summaryJsonText,
    "```"
  ].join("\n");

  messages.push({ role: "user", content: userPrompt });
  return messages;
}

const MODEL_MAX_BYTES = { "aws-quick/": Number(process.env.QUICK_MAX_PROMPT_BYTES || 56000) };

function messagesForModel(model, summaryJsonText, parsed, historyTurns, position, frvpCtx) {
  const prefix = Object.keys(MODEL_MAX_BYTES).find((p) => model.startsWith(p));
  let turns = historyTurns;
  let jsonStr = summaryJsonText;
  let messages = buildMessages(jsonStr, parsed, turns, position, frvpCtx);
  if (!prefix) return messages;
  const limit = MODEL_MAX_BYTES[prefix];
  const size = (m) => Buffer.byteLength(JSON.stringify(m), "utf8");
  while (size(messages) > limit && turns.length > 0) {
    turns = turns.slice(1);
    messages = buildMessages(jsonStr, parsed, turns, position, frvpCtx);
  }
  if (size(messages) > limit && parsed?.derivatives_snapshot?.funding_rate_history_8h) {
    const trimmed = {
      ...parsed,
      derivatives_snapshot: {
        ...parsed.derivatives_snapshot,
        funding_rate_history_8h: parsed.derivatives_snapshot.funding_rate_history_8h.slice(-6),
      },
    };
    jsonStr = JSON.stringify(trimmed, null, 2);
    messages = buildMessages(jsonStr, parsed, turns, position, frvpCtx);
  }
  console.log(`[ok] ${model} prompt budget: ${size(messages)}B / ${limit}B, history ${turns.length}/${historyTurns.length} turns`);
  return messages;
}

async function generatePlan(summaryJsonText, parsed, historyTurns, position, frvpCtx) {
  const errs = [];
  for (let i = 0; i < MODELS.length; i++) {
    const model = MODELS[i];
    const messages = messagesForModel(model, summaryJsonText, parsed, historyTurns, position, frvpCtx);
    try {
      const payload = JSON.stringify({ model, messages, temperature: 0.2 });
      const res = await httpJsonRequest(`${BASE_URL}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
        body: payload,
        timeoutMs: LLM_TIMEOUT_MS
      });
      const content = res?.choices?.[0]?.message?.content?.trim();
      if (!content) throw new Error("Magpie LLM returned empty content");
      return { content, usedModel: res?.model || model };
    } catch (e) {
      errs.push(`${model}: ${e.message}`);
      if (i < MODELS.length - 1) {
        console.warn(`[warn] Model ${model} failed (${e.message}), falling back to ${MODELS[i + 1]}...`);
      }
    }
  }
  throw new Error(`All models failed [${errs.join(" | ")}]`);
}

function sendTelegram(subject, body) {
  execFileSync("python3", [SEND_TG_SCRIPT, "--subject", subject, "--body", body], {
    cwd: FRVP_DIR,
    stdio: "inherit",
    timeout: 30000
  });
}

async function main() {
  const t0 = Date.now();
  console.log(`[${new Date().toISOString()}] Starting hourly BTC swing plan (models=${MODELS.join(" -> ")}, dryRun=${DRY_RUN})...`);

  await waitForMagpieReady(WAIT_READY_SEC);

  // Retry once on transient boot/network hiccup
  let swing;
  try {
    swing = fetchSwingSummaryJson();
  } catch (e) {
    console.warn(`[warn] First fetch failed (${e.message}), retrying in 5s...`);
    await sleep(5000);
    swing = fetchSwingSummaryJson();
  }

  const price = swing.parsed?.current_price?.last_1h_close ?? swing.parsed?.current_price?.close ?? "?";
  const bar1h = swing.parsed?.current_price?.last_1h_bar_utc || "";
  const bar4h = swing.parsed?.current_price?.last_4h_bar_utc || "";
  const r4h = swing.parsed?.swings?.["4h_pdLeg_50"]?.active_frvp_range;
  const swingRangeStr = r4h ? `${r4h.high_price}→${r4h.low_price}` : "4H Swing";
  const historyTurns = loadSessionTurns();
  const frvpCtx = computeFrvpBreakoutContext(swing.parsed);
  console.log(`[ok] Swing JSON fetched (price=${price}, 4h=${bar4h}, 1h=${bar1h}, historyTurns=${historyTurns.length}, bytes=${swing.jsonText.length})`);
  console.log(`[ok] FRVP context: guidance=${frvpCtx.regime_guidance}, 1h=${frvpCtx.va_event_1h?.status}, 4h=${frvpCtx.va_event_4h?.status}, squeezeVeto=${frvpCtx.short_squeeze_veto}`);

  const fill = processFills(loadPosition(), swing.parsed, Date.now(), frvpCtx);
  const position = fill.state;
  CURRENT_EVENTS = fill.events;
  fill.events.forEach((e) => console.log(`[ok] Fill check: ${e}`));
  console.log(`[ok] Position state: ${position ? `${position.status} ${position.side} ${position.status === "OPEN" ? "@" + position.entry : position.entryZone.join("-")}` : "FLAT"}`);
  const { content: rawContent, usedModel } = await generatePlan(swing.jsonText, swing.parsed, historyTurns, position, frvpCtx);
  const { clean: content, signal } = extractPositionSignal(rawContent);
  console.log(`[ok] Position tag: ${signal ? JSON.stringify(signal) : (POS_TAG_RE.test(rawContent) ? "PARSE_FAILED" : "MISSING")}`);
  const elapsedSec = Math.round((Date.now() - t0) / 1000);
  const nzNow = nzTimeStr();
  const newPosition = applyPositionSignal(position, signal, price, nzNow, frvpCtx);
  const posLabel = !newPosition
    ? (position || fill.closed ? "🔴已平仓/撤单" : "空仓")
    : newPosition.status === "PENDING"
      ? `⏳挂单(${newPosition.orderType === "STOP_BREAKOUT" ? "突破" : "回抽"}) ${newPosition.side} ${newPosition.entryZone.join("-")} SL ${newPosition.stop}`
      : `${position?.status === "OPEN" ? "持仓中" : "🟢新开仓"} ${newPosition.side}@${newPosition.entry} SL ${newPosition.stop}`;
  const roundLabel = `${nzNow} NZDT`;
  const subject = `${newPosition?.status === "OPEN" ? "📌" : "📊"} BTC 4H Swing ${newPosition?.status === "OPEN" ? "持仓/交易方案" : "交易方案"} ($${Number(price).toLocaleString("en-US")}) · ${roundLabel}`;
  const footer = `\n\n---\n模型: ${usedModel} | 轮次: ${roundLabel} | 仓位: ${posLabel} | 4H区间: ${swingRangeStr} | 最新K线: 4H ${bar4h} / 1H ${bar1h} | 耗时: ${elapsedSec}s\n⚠️ AI 辅助分析仅供参考，不构成投资建议。`;
  const fullBody = content + footer;

  console.log(`[ok] Plan generated by ${usedModel} in ${elapsedSec}s${DRY_RUN ? " (dry-run)" : ` -> ${LATEST_PLAN_FILE}`}`);

  if (DRY_RUN) {
    console.log("\n=== DRY RUN OUTPUT ===\n" + subject + "\n\n" + fullBody);
    return;
  }

  fs.mkdirSync(path.dirname(LATEST_PLAN_FILE), { recursive: true });
  fs.writeFileSync(LATEST_PLAN_FILE, `${subject}\n\n${fullBody}\n`, "utf8");

  sendTelegram(subject, fullBody);
  console.log("[ok] Sent to Telegram.");

  savePosition(newPosition);
  console.log(`[ok] Position updated: ${posLabel} (signal=${signal?.action || "none"}) -> ${POSITION_FILE}`);

  const savedTurns = saveSessionTurns([
    ...historyTurns,
    {
      timestampUtc: new Date().toISOString(),
      nzTime: nzNow,
      price,
      compactSnapshot: buildCompactSnapshot(swing.parsed, nzNow, frvpCtx),
      assistantPlan: content,
      positionSignal: signal || null
    }
  ]);
  console.log(`[ok] 24h rolling session updated (${savedTurns.length} turns) -> ${SESSION_FILE}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[fatal] ${err.stack || err.message}`);
    if (!DRY_RUN) {
      try {
        sendTelegram(
          `⚠️ BTC 4H Swing 策略任务失败 · ${nzTimeStr()}`,
          `错误: ${err.message}\n\n如为刚开机触发，请确认 Magpie 已启动（http://127.0.0.1:3425）且网络正常。`
        );
      } catch (tgErr) {
        console.error(`[fatal] Telegram error alert also failed: ${tgErr.message}`);
      }
    }
    process.exit(1);
  });
}

module.exports = {
  analyzeVaState,
  computeFrvpBreakoutContext,
  processFills,
  applyPositionSignal,
  driftWarning,
};
