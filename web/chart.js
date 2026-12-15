/**
 * Page wiring: load configured symbol registry (data/symbols.json) and
 * 4h/1d/1w klines for the active symbol, detect swing pivots per timeframe
 * (pdLeg-style, see pd_leg_swing.js), and build "connect the last two
 * pivots" upper/lower trend lines per timeframe (see trendlines.js).
 * Renders candlesticks for the selected display timeframe plus all three
 * timeframes' trend lines overlaid on the shared time axis.
 */

const APPWRITE_ENDPOINT = "https://sgp.cloud.appwrite.io/v1";
const APPWRITE_PROJECT_ID = "6b1700d7003bdf45157b";
const APPWRITE_BUCKET_ID = "chart_data";
const APPWRITE_API_BASE = "https://frvp-api.sgp.appwrite.run";

function appwriteStorageUrl(fileId, bust) {
  // Appwrite Storage serves ?view= with a long HTTP max-age; use frvp-sync's
  // published dataVersion (or a 1-min fallback) so we only bypass cache when
  // new klines were actually uploaded.
  const v = bust != null ? bust : (state.dataVersion || Math.floor(Date.now() / 60000));
  return `${APPWRITE_ENDPOINT}/storage/buckets/${APPWRITE_BUCKET_ID}/files/${encodeURIComponent(fileId)}/view?project=${APPWRITE_PROJECT_ID}&v=${v}`;
}

const SYMBOLS_URL = `${APPWRITE_API_BASE}/api/symbols`;
const STATIC_SYMBOLS_URL = "../data/symbols.json";
const CALENDAR_URL = `${APPWRITE_API_BASE}/api/calendar`;
const EXCHANGE_BALANCES_URL = `${APPWRITE_API_BASE}/api/exchange-balances`;
const ETF_FLOWS_URL = `${APPWRITE_API_BASE}/api/etf-flows`;
const NEWS_URL = `${APPWRITE_API_BASE}/api/news`;
const EMAIL_ALERTS_URL = `${APPWRITE_API_BASE}/api/email-alerts`;
const STATIC_CALENDAR_URL = "../data/calendar_events.json";
const WSCN_CALENDAR_URL = "https://api-one-wscn.awtmt.com/apiv1/finance/macrodatas";
const TIMEFRAMES = ["4h", "1d", "1w"];

const TF_COLORS = {
  "4h": { upper: "#ff8a80", lower: "#80cbc4" },
  "1d": { upper: "#f4433c", lower: "#26a69a" },
  "1w": { upper: "#8b0000", lower: "#00695c" },
};
const TF_LINE_WIDTH = { "4h": 1, "1d": 2, "1w": 3 };
const PIVOT_MARKER_COLOR = { H: "#f85149", L: "#3fb950" };
const TRAP_MARKER_COLOR = { BULL_TRAP: "#ff9100", BEAR_TRAP: "#00bcd4" };
const TRAP_1H_MARKER_COLOR = { BULL_TRAP: "#ffc400", BEAR_TRAP: "#18ffff" };

const TRAP_PARAMS = {
  "1h": { pivotLen: 5, reclaimBars: 6, zThresh: -10, minSweepPct: 0.006, minReclaimPct: 0.003, cooldownBars: 5 },
  "4h": { pivotLen: 5, reclaimBars: 6, zThresh: -10, minSweepPct: 0.006, minReclaimPct: 0.003, cooldownBars: 5 },
  "1d": { pivotLen: 5, reclaimBars: 6, zThresh: -10, minSweepPct: 0.015, minReclaimPct: 0.0075, cooldownBars: 5 },
  "1w": { pivotLen: 3, reclaimBars: 6, zThresh: -10, minSweepPct: 0.02, minReclaimPct: 0.01, cooldownBars: 3 },
};

// FRVP is now computed/displayed for every symbol, not just BTC.
const FRVP_SYMBOL = null;
function isFrvpEnabledSymbol(symbolId) {
  return true;
}
const FRVP_SWING_SIZE = 50;
const FRVP_ROW_SIZE = 100;
const FRVP_VA_PCT = 70;
const FRVP_TIMEFRAMES = ["1h", "4h", "1d", "1w"];
const FRVP_COLORS = {
  "1h": "#22c55e",
  "4h": "#f59e0b",
  "1d": "#38bdf8",
  "1w": "#c084fc",
};
const TF_DISPLAY_LABEL = { "1h": "1h", "4h": "4h", "1d": "1d", "1w": "1W" };

const FIXED_SWING_LEN = { "4h": 10, "1d": 50, "1w": 12 };
const TF_STEP_MS = {
  "4h": 4 * 3600 * 1000,
  "1d": 24 * 3600 * 1000,
  "1w": 7 * 24 * 3600 * 1000,
};
const EXTEND_RIGHT_BARS = 15;
const MIN_EVENT_IMPORTANCE = 4;

const state = {
  symbols: [],
  symbolId: "BTC",
  klines: {},       // { "4h": [...], "1d": [...], "1w": [...] }
  frvpHistory: {},  // { "4h": [...], "1d": [...], "1w": [...] }
  calendarEvents: [],
  cryptoNews: [],
  cryptoNewsUpdatedAt: null,
  trendlines: {},   // { "4h": {upper, lower, pivots}, ... }
  traps: {},        // { "4h": [...], "1d": [...], "1w": [...] }
  traps1h: [],       // 1h-timeframe traps, shown overlaid on the 4h chart
  klines1h: null,    // cached 1h klines fetched from Binance for the 1h-on-4h overlay
  frvp: {},         // { "4h": {...}, "1d": {...}, "1w": {...} }
  displayTf: "4h",
  chart: null,
  candleSeries: null,
  trendlineSeries: { "4h": {}, "1d": {}, "1w": {} },
  frvpPriceLines: [],
  exchangeBalances: null,  // {exchanges:[{exchange, balance, balanceChange, balanceChangePercent, d7BalanceChange, d7BalanceChangePercent}], totalBalance, updatedAt}
  etfFlows: null,  // BTC 现货 ETF 资金流（asOfDate, net1dUsd, net1dBtc, net7dUsd, net7dBtc, streakDays, topInflowEtfs, topOutflowEtfs）
  livePrice: null,         // 实时价格（轮询 /api/ticker 获得）
  livePriceLine: null,
  lastSig: "",
  dataVersion: null,
  replay: {
    active: false,
    playing: false,
    pickMode: false,
    idx: 0,
    speedMs: 350,
    timerId: null,
  },
};

function toLWTime(ms) {
  return Math.floor(ms / 1000);
}

// All kline timestamps are stored as UTC epoch ms (Binance/Yahoo convention).
// The chart must always display New Zealand time (Pacific/Auckland),
// regardless of the browser's own locale/timezone, so every tick-mark and
// crosshair label is formatted explicitly with this IANA zone rather than
// relying on the browser's local time.
const DISPLAY_TZ = "Pacific/Auckland";

const NZ_TICK_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  timeZone: DISPLAY_TZ,
  year: "numeric", month: "2-digit", day: "2-digit",
});
const NZ_TICK_FORMATTER_TIME = new Intl.DateTimeFormat("zh-CN", {
  timeZone: DISPLAY_TZ,
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});
const NZ_CROSSHAIR_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  timeZone: DISPLAY_TZ,
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hour12: false,
});

function nzTickMarkFormatter(lwTimeSeconds, tickMarkType) {
  const date = new Date(lwTimeSeconds * 1000);
  // BusinessDay-level ticks (year/month boundaries) show the date; finer
  // (day/hour) ticks show month-day + hour:minute, all in NZ wall-clock time.
  if (tickMarkType === LightweightCharts.TickMarkType.Year ||
      tickMarkType === LightweightCharts.TickMarkType.Month ||
      tickMarkType === LightweightCharts.TickMarkType.DayOfMonth) {
    return NZ_TICK_FORMATTER.format(date);
  }
  return NZ_TICK_FORMATTER_TIME.format(date);
}

function nzCrosshairTimeFormatter(lwTimeSeconds) {
  return NZ_CROSSHAIR_FORMATTER.format(new Date(lwTimeSeconds * 1000)) + " NZT";
}


// ---- boot cache (show last data instantly, refresh in background) ----
const BOOT_CACHE_PREFIX = "frvpc1:";
function bootCacheGet(key) {
  try { const v = localStorage.getItem(BOOT_CACHE_PREFIX + key); return v ? JSON.parse(v) : null; } catch (_) { return null; }
}
function bootCacheSet(key, val) {
  try { localStorage.setItem(BOOT_CACHE_PREFIX + key, JSON.stringify(val)); }
  catch (_) {
    // quota exceeded: drop other cached symbols and retry once
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(BOOT_CACHE_PREFIX + "klines:")) localStorage.removeItem(k);
      }
      localStorage.setItem(BOOT_CACHE_PREFIX + key, JSON.stringify(val));
    } catch (_) { /* give up silently */ }
  }
}
const KLINE_STEP_MS = { "1h": 3600000, "4h": 14400000, "1d": 86400000, "1w": 604800000 };
// Storage files omit close_time to save bandwidth; rebuild it client-side.
function restoreCloseTime(bars, tf) {
  if (!Array.isArray(bars)) return bars;
  const step = KLINE_STEP_MS[tf];
  for (const b of bars) if (b.close_time == null && step) b.close_time = b.time + step - 1;
  return bars;
}

async function fetchJsonWithFallback(primaryUrl, fallbackUrl) {
  try {
    const res = await fetch(primaryUrl, { cache: "no-store" });
    if (res.ok) return await res.json();
  } catch (_) {
    // Fall through to static JSON fallback (e.g. GitHub Pages)
  }
  if (!fallbackUrl) {
    throw new Error(`Failed to load ${primaryUrl}`);
  }
  const fallbackRes = await fetch(fallbackUrl, { cache: "no-store" });
  if (!fallbackRes.ok) {
    throw new Error(`Failed to load ${primaryUrl} and ${fallbackUrl}: ${fallbackRes.status}`);
  }
  return await fallbackRes.json();
}

async function loadSymbols() {
  const cachedSymbols = bootCacheGet("symbols");
  const freshSymbols = fetchJsonWithFallback(SYMBOLS_URL, STATIC_SYMBOLS_URL)
    .then((d) => { bootCacheSet("symbols", d); return d; });
  if (cachedSymbols) freshSymbols.catch(() => {});
  state.symbols = cachedSymbols || await freshSymbols;

  const select = document.getElementById("select-symbol");
  select.innerHTML = "";
  for (const sym of state.symbols) {
    const opt = document.createElement("option");
    opt.value = sym.id;
    opt.textContent = sym.label;
    select.appendChild(opt);
  }
  if (state.symbols.some(s => s.id === state.symbolId)) {
    select.value = state.symbolId;
  } else if (state.symbols.length > 0) {
    state.symbolId = state.symbols[0].id;
    select.value = state.symbolId;
  }
  updateHeaderTitle();
}

function updateHeaderTitle() {
  const sym = state.symbols.find(s => s.id === state.symbolId);
  const label = sym ? sym.label : state.symbolId;
  document.getElementById("page-title").textContent = `${label} — 多周期摆动趋势线`;
}

function lowerKlinesFor(tf) {
  if (tf === "4h") return state.klines1h || null;
  if (tf === "1d") return state.klines["4h"] || null;
  if (tf === "1w") return state.klines["1d"] || null;
  return null;
}

async function loadKlines(symbolId, { useCache = false } = {}) {
  const cached = useCache ? bootCacheGet("klines:" + symbolId) : null;
  let fetched;
  if (cached && cached["4h"] && cached["1d"] && cached["1w"]) {
    fetched = cached;
    state.usedBootCache = true;
  } else {
    const tfs = [...TIMEFRAMES, "1h"];
    const results = await Promise.all(tfs.map((tf) => {
      const p = fetchJsonWithFallback(
        appwriteStorageUrl(`${symbolId}_${tf}`),
        `../data/${encodeURIComponent(symbolId)}/klines_${encodeURIComponent(tf)}.json`
      );
      return tf === "1h" ? p.catch(() => null) : p;
    }));
    fetched = {};
    tfs.forEach((tf, i) => { fetched[tf] = results[i]; });
    bootCacheSet("klines:" + symbolId, fetched);
  }
  for (const tf of TIMEFRAMES) state.klines[tf] = restoreCloseTime(fetched[tf], tf);
  const k1h = restoreCloseTime(fetched["1h"], "1h");
  state.klines1h = Array.isArray(k1h) && k1h.length > 0 ? k1h : null;
  state.klines["1h"] = state.klines1h;

  if (isFrvpEnabledSymbol(symbolId)) {
    // Always compute FRVP locally from klines. The precomputed frvp_*.json
    // snapshot files are not kept up to date by the auto-update workflow and
    // were serving stale history (stuck days behind), so stop reading them.
    const frvpEntries = FRVP_TIMEFRAMES.filter((tf) => state.klines[tf]).map((tf) => [
      tf,
      computeAllBarsFRVP(state.klines[tf], {
        swingSize: FRVP_SWING_SIZE,
        rowSize: FRVP_ROW_SIZE,
        valueAreaPct: FRVP_VA_PCT,
        lowerKlines: lowerKlinesFor(tf),
      }),
    ]);
    for (const [tf, data] of frvpEntries) state.frvpHistory[tf] = data;
  } else {
    state.frvpHistory = {};
  }
}

// 1h诱多/诱空默认勾选：首次渲染后按需拉取 1h K线并重绘标记
async function ensure1hTrapsIfEnabled() {
  const el = document.getElementById("toggle-1h-traps");
  if (!el || !el.checked) return;
  if (state.symbolId !== "BTC") return;
  if (state.traps1h && state.traps1h.length > 0) return;
  await loadAndDetect1hTraps();
  renderPivotMarkers();
}

async function loadAndDetect1hTraps() {
  try {
    const storageUrl = appwriteStorageUrl(`${state.symbolId}_1h`);
    const staticPath = `../data/${encodeURIComponent(state.symbolId)}/klines_1h.json`;
    // reuse 1h klines already loaded by loadKlines (avoid a second ~370KB download)
    const klines1h = (Array.isArray(state.klines1h) && state.klines1h.length > 0)
      ? state.klines1h
      : await fetchJsonWithFallback(storageUrl, staticPath);
    if (!Array.isArray(klines1h) || klines1h.length === 0) {
      state.traps1h = [];
      state.klines1h = null;
      console.warn("1h K线为空（当前品种可能没有1h数据，仅BTC/Binance品种支持）");
      return;
    }
    state.klines1h = klines1h;
    state.traps1h = detectLiquidityTraps(klines1h, TRAP_PARAMS["1h"]);
  } catch (err) {
    console.warn("加载1h K线/检测诱多诱空失败:", err.message);
    state.traps1h = [];
    state.klines1h = null;
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}


async function loadExchangeBalances(symbolId) {
  if (symbolId !== "BTC") {
    state.exchangeBalances = null;
    return;
  }
  try {
    const res = await fetch(`${EXCHANGE_BALANCES_URL}?symbol=${encodeURIComponent(symbolId)}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.exchangeBalances = await res.json();
  } catch (err) {
    console.warn("加载交易所余额(流入流出)数据失败:", err.message);
    state.exchangeBalances = null;
  }
}

async function loadEtfFlows(symbolId) {
  if (symbolId !== "BTC") {
    state.etfFlows = null;
    return;
  }
  try {
    const res = await fetch(`${ETF_FLOWS_URL}?symbol=${encodeURIComponent(symbolId)}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.etfFlows = await res.json();
  } catch (err) {
    console.warn("加载 ETF 资金流数据失败:", err.message);
    state.etfFlows = null;
  }
}


function formatUsdCompact(val) {
  if (val == null || !Number.isFinite(Number(val))) return "--";
  const n = Number(val);
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  const abs = Math.abs(n);
  let str;
  if (abs >= 1e9) str = (abs / 1e9).toFixed(2) + "B";
  else if (abs >= 1e6) str = (abs / 1e6).toFixed(1) + "M";
  else if (abs >= 1e3) str = (abs / 1e3).toFixed(1) + "K";
  else str = abs.toFixed(0);
  return `${sign}$${str}`;
}

function renderEtfFlows() {
  const isBtc = state.symbolId === "BTC";
  const panel = document.getElementById("etf-flows-panel");
  if (!panel) return;
  const ef = state.etfFlows;
  if (!isBtc || !ef) {
    panel.innerHTML = "";
    return;
  }

  const cls1d = (ef.net1dUsd || 0) > 0 ? "is-inflow" : (ef.net1dUsd || 0) < 0 ? "is-outflow" : "";
  const cls7d = (ef.net7dUsd || 0) > 0 ? "is-inflow" : (ef.net7dUsd || 0) < 0 ? "is-outflow" : "";
  const streak = ef.streakDays
    ? `${ef.streakDays > 0 ? "连续净流入" : "连续净流出"} ${Math.abs(ef.streakDays)} 天`
    : "";

  panel.innerHTML =
    `<div class="exch-bal-head">` +
      `<span class="exch-bal-title">BTC 现货 ETF 资金流</span>` +
      `<span class="exch-bal-updated">${escapeHtml(ef.asOfDate || "")}</span>` +
    `</div>` +
    `<div class="exch-bal-row">` +
      `<span class="exch-bal-name">1日${(ef.net1dUsd || 0) < 0 ? "净流出" : "净流入"}</span>` +
      `<span class="exch-bal-change ${cls1d}">${formatUsdCompact(ef.net1dUsd)}</span>` +
      `<span class="exch-bal-name">7日${(ef.net7dUsd || 0) < 0 ? "净流出" : "净流入"}</span>` +
      `<span class="exch-bal-change ${cls7d}">${formatUsdCompact(ef.net7dUsd)}</span>` +
    `</div>` +
    (streak ? `<div class="exch-bal-row"><span class="exch-bal-name">${streak}</span></div>` : "");
}

function formatBalanceBtc(val) {
  if (val == null || !Number.isFinite(Number(val))) return "--";
  return Number(val).toLocaleString("en-US", { maximumFractionDigits: 1 });
}

function formatBalanceChange(val, pct) {
  if (val == null || !Number.isFinite(Number(val))) return "--";
  const n = Number(val);
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  const pctStr = pct != null && Number.isFinite(Number(pct)) ? ` (${sign}${Number(pct).toFixed(2)}%)` : "";
  return `${sign}${n.toLocaleString("en-US", { maximumFractionDigits: 1 })}${pctStr}`;
}

function renderExchangeBalances() {
  const isBtc = state.symbolId === "BTC";
  const panel = document.getElementById("exchange-balances-panel");
  if (!panel) return;
  if (!isBtc || !state.exchangeBalances || !Array.isArray(state.exchangeBalances.exchanges)) {
    panel.innerHTML = "";
    return;
  }

  const rows = state.exchangeBalances.exchanges.slice(0, 5);
  const updated = state.exchangeBalances.updatedAt ? new Date(state.exchangeBalances.updatedAt) : null;
  const updatedLabel = updated ? formatNzDate(updated.getTime()) : "";

  const rowsHtml = rows.map((r) => {
    const changeCls24 = (r.balanceChange || 0) > 0 ? "is-inflow" : (r.balanceChange || 0) < 0 ? "is-outflow" : "";
    const changeCls7d = (r.d7BalanceChange || 0) > 0 ? "is-inflow" : (r.d7BalanceChange || 0) < 0 ? "is-outflow" : "";
    return (
      `<div class="exch-bal-row">` +
        `<span class="exch-bal-name">${escapeHtml(r.exchange || "--")}</span>` +
        `<span class="exch-bal-total">${formatBalanceBtc(r.balance)}</span>` +
        `<span class="exch-bal-change ${changeCls24}">${formatBalanceChange(r.balanceChange, r.balanceChangePercent)}</span>` +
        `<span class="exch-bal-change exch-bal-change-7d ${changeCls7d}">${formatBalanceChange(r.d7BalanceChange, r.d7BalanceChangePercent)}</span>` +
      `</div>`
    );
  }).join("");

  panel.innerHTML =
    `<div class="exch-bal-head">` +
      `<span class="exch-bal-title">交易所余额 流入/流出 (BTC)</span>` +
      `<span class="exch-bal-updated">${updatedLabel}</span>` +
    `</div>` +
    `<div class="exch-bal-cols">` +
      `<span class="exch-bal-name">交易所</span>` +
      `<span class="exch-bal-total">余额</span>` +
      `<span class="exch-bal-change">24h</span>` +
      `<span class="exch-bal-change">7d</span>` +
    `</div>` +
    rowsHtml;
}


function getLastPrice() {
  // 优先用实时价格（/api/ticker 轮询），否则回退到最新K线(4h优先)收盘价
  if (state.livePrice != null) return state.livePrice;
  for (const tf of ["4h", "1d", "1w"]) {
    const arr = state.klines[tf];
    if (arr && arr.length > 0) {
      const last = arr[arr.length - 1];
      if (last && last.close != null) return last.close;
    }
  }
  return null;
}

async function loadDataVersion() {
  try {
    const res = await fetch(`${APPWRITE_API_BASE}/api/version`, { cache: "no-store" });
    if (!res.ok) return null;
    const j = await res.json();
    return j && j.version ? String(j.version) : null;
  } catch (_) {
    return null;
  }
}

async function loadLivePrice(symbolId) {
  try {
    const sym = state.symbols.find(s => s.id === symbolId);
    if (sym && sym.source === "binance") {
      // Binance Spot data-api supports CORS directly, avoiding Appwrite Function executions.
      const r = await fetch(`https://data-api.binance.vision/api/v3/ticker/price?symbol=${encodeURIComponent(sym.symbol)}`, { cache: "no-store" });
      if (r.ok) {
        const j = await r.json();
        const price = Number(j.price);
        if (Number.isFinite(price)) {
          state.livePrice = price;
          return;
        }
      }
    }
    const res = await fetch(`${APPWRITE_API_BASE}/api/ticker?symbol=${encodeURIComponent(symbolId)}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    if (j && typeof j.price === "number") {
      state.livePrice = j.price;
    }
  } catch (err) {
    console.warn("loadLivePrice failed:", err.message);
  }
}

function renderLivePriceLine() {
  const badge = document.getElementById("live-price-badge");
  if (badge) {
    const textEl = badge.querySelector(".live-price-text");
    if (state.livePrice != null) {
      const prev = badge.dataset.lastPrice ? Number(badge.dataset.lastPrice) : null;
      const formatted = Number(state.livePrice).toLocaleString("en-US", { maximumFractionDigits: 4 });
      if (textEl) textEl.textContent = `现价 ${formatted}`;
      else badge.textContent = `现价 ${formatted}`;
      badge.dataset.lastPrice = String(state.livePrice);
      badge.classList.remove("is-hidden");
      if (prev != null && prev !== state.livePrice) {
        badge.classList.remove("is-up", "is-down");
        void badge.offsetWidth;
        badge.classList.add(state.livePrice > prev ? "is-up" : "is-down");
        clearTimeout(badge._flashTimer);
        badge._flashTimer = setTimeout(() => {
          badge.classList.remove("is-up", "is-down");
        }, 420);
      }
    } else {
      delete badge.dataset.lastPrice;
      badge.classList.add("is-hidden");
    }
  }
  if (!state.candleSeries) return;
  if (state.livePriceLine) {
    state.candleSeries.removePriceLine(state.livePriceLine);
    state.livePriceLine = null;
  }
  if (state.livePrice == null) return;
  state.livePriceLine = state.candleSeries.createPriceLine({
    price: state.livePrice,
    color: "#ec4899",
    lineWidth: 2,
    lineStyle: LightweightCharts.LineStyle.Solid,
    axisLabelVisible: true,
    title: `现价 ${state.livePrice}`,
  });
}


async function loadCalendarEvents() {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const startSec = nowSec;
  const endSec = nowSec + 7 * 24 * 3600;
  try {
    const res = await fetch(`${WSCN_CALENDAR_URL}?start=${startSec}&end=${endSec}`, { cache: "no-store" });
    if (res.ok) {
      const payload = await res.json();
      const items = (payload && payload.data && payload.data.items) || [];
      state.calendarEvents = items
        .filter((ev) => {
          const t = Number(ev.public_date || 0) * 1000;
          return ev.country === "美国" && Number(ev.importance || 0) >= MIN_EVENT_IMPORTANCE && t > nowMs;
        })
        .map((ev) => ({
          id: ev.id,
          title: ev.title || ev.event || "",
          country: ev.country || "",
          time: Number(ev.public_date) * 1000,
          importance: Number(ev.importance || 0),
          actual: ev.actual || "",
          forecast: ev.forecast || "",
          previous: ev.previous || "",
          unit: ev.unit || "",
        }))
        .sort((a, b) => a.time - b.time);
      return;
    }
  } catch (err) {
    console.warn("WSCN live calendar failed, falling back to static JSON:", err.message);
  }

  try {
    const payload = await fetchJsonWithFallback(CALENDAR_URL, STATIC_CALENDAR_URL);
    const events = Array.isArray(payload.events) ? payload.events : [];
    const fallbackNow = Date.now();
    state.calendarEvents = events.filter(
      (ev) => ev.country === "美国" && Number(ev.importance || 0) >= MIN_EVENT_IMPORTANCE && Number(ev.time || 0) > fallbackNow
    );
  } catch (err) {
    console.warn("Calendar fallback load skipped:", err.message);
  }
}

function hasPendingReleaseNow() {
  const now = Date.now();
  return state.calendarEvents.some(
    (e) => !e.actual && e.time >= now - 15 * 60 * 1000 && e.time <= now + 2 * 60 * 1000
  );
}

function formatCountdown(diffMs) {
  if (diffMs <= 0) {
    const minsAgo = Math.round(Math.abs(diffMs) / 60000);
    return minsAgo <= 1 ? "刚刚" : `${minsAgo}m前`;
  }
  const totalMins = Math.round(diffMs / 60000);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours === 0) return `${mins}m后`;
  return mins === 0 ? `${hours}h后` : `${hours}h${mins}m后`;
}

function formatMacroValue(val, unit) {
  if (!val) return "";
  return unit && !String(val).endsWith(unit) ? `${val}${unit}` : String(val);
}

async function loadCryptoNews() {
  const status = document.getElementById("crypto-news-status");
  const list = document.getElementById("crypto-news-list");
  if (!status || !list) return;
  try {
    const response = await fetch(NEWS_URL, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    state.cryptoNews = Array.isArray(payload.items) ? payload.items : [];
    state.cryptoNewsUpdatedAt = payload.updatedAt || null;
    renderCryptoNews(payload);
  } catch (err) {
    status.textContent = "快讯暂时不可用";
    if (!state.cryptoNews.length) list.innerHTML = '<div class="crypto-news-empty">暂时无法获取快讯</div>';
    console.warn("加载中文市场快讯失败:", err.message);
  }
}

function renderCryptoNews(payload = {}) {
  const status = document.getElementById("crypto-news-status");
  const list = document.getElementById("crypto-news-list");
  if (!status || !list) return;
  const items = state.cryptoNews.slice(0, 5);
  status.textContent = payload.error || (payload.partial ? "部分来源连接失败" : state.cryptoNewsUpdatedAt ? `更新于 ${new Date(state.cryptoNewsUpdatedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}` : "等待数据");
  if (!items.length) {
    list.innerHTML = '<div class="crypto-news-empty">暂无快讯</div>';
    return;
  }
  list.innerHTML = items.map(item => {
    const href = /^https?:\/\//i.test(item.url || "") ? item.url : "#";
    const date = item.publishedAt && Number.isFinite(Date.parse(item.publishedAt)) ? new Date(item.publishedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "时间未知";
    return `<a class="crypto-news-item" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"><span class="crypto-news-meta"><b>${escapeHtml(item.source || "快讯")}</b><time>${escapeHtml(date)}</time></span><span class="crypto-news-title">${escapeHtml(item.title || "")}</span></a>`;
  }).join("");
}

async function loadEmailAlerts() {
  const status = document.getElementById("email-alerts-status");
  const list = document.getElementById("email-alerts-list");
  if (!status || !list) return;
  try {
    const response = await fetch(EMAIL_ALERTS_URL, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    state.emailAlerts = Array.isArray(payload.items) ? payload.items.slice(0, 10) : [];
    state.emailAlertsUpdatedAt = payload.updatedAt || null;
    renderEmailAlerts();
  } catch (err) {
    status.textContent = "告警暂时不可用";
    if (!state.emailAlerts || !state.emailAlerts.length) list.innerHTML = '<div class="crypto-news-empty">暂时无法获取告警</div>';
    console.warn("加载邮件告警失败:", err.message);
  }
}

function renderEmailAlerts() {
  const status = document.getElementById("email-alerts-status");
  const list = document.getElementById("email-alerts-list");
  if (!status || !list) return;
  const items = (state.emailAlerts || []).slice(0, 10);
  status.textContent = state.emailAlertsUpdatedAt ? `更新于 ${new Date(state.emailAlertsUpdatedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}` : "等待数据";
  if (!items.length) {
    list.innerHTML = '<div class="crypto-news-empty">暂无告警</div>';
    return;
  }
  list.innerHTML = items.map(item => {
    const date = item.sentAt && Number.isFinite(Date.parse(item.sentAt)) ? new Date(item.sentAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "时间未知";
    return `<div class="crypto-news-item"><span class="crypto-news-meta"><b>${escapeHtml(item.symbol || "")} ${escapeHtml(item.tf || "")}</b><time>${escapeHtml(date)}</time></span><span class="crypto-news-title">${escapeHtml(item.label || "")} · ${escapeHtml(item.detail || "")}</span></div>`;
  }).join("");
}

function renderEventsBar() {
  const el = document.getElementById("events-bar");
  if (!el) return;

  const now = Date.now();
  const windowEnd = now + 7 * 24 * 3600 * 1000;

  const relevant = state.calendarEvents.filter(
    (e) => e.country === "美国" && Number(e.importance || 0) >= MIN_EVENT_IMPORTANCE && e.time > now
  );
  const aroundNow = relevant.filter((e) => e.time <= windowEnd);

  let titleText = "美国重要事件(未来7天)";
  let list = aroundNow;
  if (list.length === 0) {
    const nextHigh = relevant.find((e) => e.time > now);
    if (!nextHigh) {
      el.classList.add("is-hidden");
      el.innerHTML = "";
      return;
    }
    titleText = "下个美国重要事件";
    list = [nextHigh];
  }

  const chips = list.map((ev) => {
    const imp = Number(ev.importance || 0);
    const isHigh = imp >= MIN_EVENT_IMPORTANCE;
    const impactClass = isHigh ? "is-high" : "is-medium";
    const impactLabel = `${imp}★`;
    const timeStr = NZ_TICK_FORMATTER_TIME.format(new Date(ev.time));
    const cd = formatCountdown(ev.time - now);

    const actualFmt = formatMacroValue(ev.actual, ev.unit);
    const forecastFmt = formatMacroValue(ev.forecast, ev.unit);
    const prevFmt = formatMacroValue(ev.previous, ev.unit);

    const metaParts = [];
    if (actualFmt) metaParts.push(`<span class="event-actual">今值 ${escapeHtml(actualFmt)}</span>`);
    if (forecastFmt) metaParts.push(`预期 ${escapeHtml(forecastFmt)}`);
    if (prevFmt) metaParts.push(`前值 ${escapeHtml(prevFmt)}`);
    const metaHtml = metaParts.length > 0 ? `<span class="event-meta">${metaParts.join(" · ")}</span>` : "";

    return (
      `<span class="event-chip">` +
        `<span class="event-chip-head">` +
          `<span class="event-impact ${impactClass}">${impactLabel}</span>` +
          `<span class="event-time">${escapeHtml(timeStr)} (${cd})</span>` +
        `</span>` +
        `<strong class="event-name">${escapeHtml(ev.title)}</strong>` +
        metaHtml +
      `</span>`
    );
  });

  el.classList.remove("is-hidden");
  el.innerHTML =
    `<span class="events-title">${titleText}</span>` +
    `<div class="events-track">${chips.join("")}</div>`;
}

function klinesSignature() {
  return state.symbolId + "|" + TIMEFRAMES.map(tf => {
    const arr = state.klines[tf];
    const last = arr && arr[arr.length - 1];
    return last ? `${tf}:${last.time}:${last.close}:${last.volume}` : tf;
  }).join("|");
}

function readParams() {
  return {
    swingLen: { ...FIXED_SWING_LEN },
  };
}

function buildDisplayGrid(displayKlines, stepMs, extendBars) {
  const grid = displayKlines.map(k => k.time);
  const lastTime = grid[grid.length - 1];
  for (let k = 1; k <= extendBars; k++) {
    grid.push(lastTime + k * stepMs);
  }
  return grid;
}

function getActiveDisplayKlines() {
  const full = state.klines[state.displayTf] || [];
  if (!state.replay.active || full.length === 0) return full;
  const clampedIdx = Math.max(0, Math.min(state.replay.idx, full.length - 1));
  return full.slice(0, clampedIdx + 1);
}

function sliceClosedBefore(klines, cutoffCloseMs) {
  if (!klines || klines.length === 0) return [];
  let lo = 0;
  let hi = klines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const k = klines[mid];
    const ct = k.close_time != null ? k.close_time : k.time;
    if (ct <= cutoffCloseMs) lo = mid + 1;
    else hi = mid;
  }
  return klines.slice(0, lo);
}

function findIndexAtOrBefore(klines, targetTimeMs) {
  if (!klines || klines.length === 0) return 0;
  let lo = 0;
  let hi = klines.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (klines[mid].time <= targetTimeMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function recomputeAll(params) {
  const displayKlines = getActiveDisplayKlines();
  if (!displayKlines || displayKlines.length === 0) return;

  const curBar = displayKlines[displayKlines.length - 1];
  const curCloseMs = curBar.close_time != null ? curBar.close_time : curBar.time;
  const lastHistIdx = displayKlines.length - 1;
  const displayGrid = buildDisplayGrid(displayKlines, TF_STEP_MS[state.displayTf], EXTEND_RIGHT_BARS);

  for (const tf of TIMEFRAMES) {
    const tfKlines = !state.replay.active
      ? state.klines[tf]
      : tf === state.displayTf
      ? displayKlines
      : sliceClosedBefore(state.klines[tf], curCloseMs);

    state.trendlines[tf] = tfKlines && tfKlines.length > 0
      ? computeTrendlines(tfKlines, {
          size: params.swingLen[tf],
          tfStepMs: TF_STEP_MS[tf],
          tfHorizonBars: EXTEND_RIGHT_BARS,
          displayGrid,
          lastHistIdx,
        })
      : null;

    state.traps[tf] = tfKlines && tfKlines.length > 0
      ? detectLiquidityTraps(tfKlines, TRAP_PARAMS[tf] || TRAP_PARAMS["4h"])
      : [];
  }

  if (isFrvpEnabledSymbol(state.symbolId)) {
    for (const tf of FRVP_TIMEFRAMES) {
      if (!state.klines[tf]) { state.frvp[tf] = null; continue; }
      const hist = state.frvpHistory[tf];
      if (hist && hist.length > 0) {
        if (!state.replay.active) {
          const last = hist[hist.length - 1];
          state.frvp[tf] = { ...last, endTime: last.time, barCount: last.bars };
        } else if (tf === state.displayTf) {
          state.frvp[tf] = findFRVPAtTime(hist, curBar.time, false);
        } else {
          state.frvp[tf] = findFRVPAtTime(hist, curCloseMs, true);
        }
      } else {
        const tfKlines = state.replay.active
          ? (tf === state.displayTf ? displayKlines : sliceClosedBefore(state.klines[tf], curCloseMs))
          : state.klines[tf];
        state.frvp[tf] = computeSwingFRVP(tfKlines, {
          swingSize: FRVP_SWING_SIZE,
          rowSize: FRVP_ROW_SIZE,
          valueAreaPct: FRVP_VA_PCT,
          lowerKlines: lowerKlinesFor(tf),
        });
      }
    }
  } else {
    state.frvp = {};
  }
}

function initChart() {
  const container = document.getElementById("chart-container");
  state.chart = LightweightCharts.createChart(container, {
    layout: { background: { color: "transparent" }, textColor: "#c9d1d9" },
    grid: {
      vertLines: { color: "rgba(255, 255, 255, 0.045)" },
      horzLines: { color: "rgba(255, 255, 255, 0.045)" },
    },
    rightPriceScale: { borderColor: "rgba(255, 255, 255, 0.10)" },
    timeScale: {
      borderColor: "rgba(255, 255, 255, 0.10)",
      timeVisible: true,
      secondsVisible: false,
      tickMarkFormatter: nzTickMarkFormatter,
    },
    localization: {
      timeFormatter: nzCrosshairTimeFormatter,
    },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
  });

  state.candleSeries = state.chart.addCandlestickSeries({
    upColor: "#3fb950",
    downColor: "#f85149",
    borderUpColor: "#3fb950",
    borderDownColor: "#f85149",
    wickUpColor: "#3fb950",
    wickDownColor: "#f85149",
  });

  for (const tf of TIMEFRAMES) {
    for (const side of ["upper", "lower"]) {
      state.trendlineSeries[tf][side] = state.chart.addLineSeries({
        color: TF_COLORS[tf][side],
        lineWidth: TF_LINE_WIDTH[tf],
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
      });
    }
  }

  state.chart.subscribeClick((param) => {
    if (!state.replay.active || !state.replay.pickMode || param.time == null) return;
    const full = state.klines[state.displayTf] || [];
    if (full.length === 0) return;
    const targetMs = Number(param.time) * 1000;
    const pickedIdx = findIndexAtOrBefore(full, targetMs);
    state.replay.pickMode = false;
    pauseReplay();
    setReplayIndex(pickedIdx, true);
  });

  new ResizeObserver(() => {
    if (container.clientWidth > 0 && container.clientHeight > 0) {
      state.chart.resize(container.clientWidth, container.clientHeight);
    }
  }).observe(container);
}

function renderCandles() {
  const candleData = getActiveDisplayKlines().map(k => ({
    time: toLWTime(k.time), open: k.open, high: k.high, low: k.low, close: k.close,
  }));
  state.candleSeries.setData(candleData);
}

function renderTrendlines() {
  for (const tf of TIMEFRAMES) {
    const tl = state.trendlines[tf];
    for (const side of ["upper", "lower"]) {
      const line = tl && tl[side];
      const points = line ? line.points.map(p => ({ time: toLWTime(p.time), value: p.value })) : [];
      state.trendlineSeries[tf][side].setData(points);
    }
  }
  applyVisibilityFromCheckboxes();
}

function renderPivotMarkers() {
  const showPivots = document.getElementById("toggle-pivots").checked;
  const showTraps = document.getElementById("toggle-traps") && document.getElementById("toggle-traps").checked;
  const show1hTraps = document.getElementById("toggle-1h-traps") && document.getElementById("toggle-1h-traps").checked;

  let markers = [];

  if (showPivots) {
    const pivots = (state.trendlines[state.displayTf] && state.trendlines[state.displayTf].pivots) || [];
    markers = markers.concat(
      pivots.map(p => ({
        time: toLWTime(p.time),
        position: p.type === "H" ? "aboveBar" : "belowBar",
        color: PIVOT_MARKER_COLOR[p.type],
        shape: p.type === "H" ? "arrowDown" : "arrowUp",
        text: p.type,
      }))
    );
  }

  if (showTraps) {
    const traps = state.traps[state.displayTf] || [];
    markers = markers.concat(
      traps.map(e => ({
        time: toLWTime(e.reclaimTime),
        position: e.type === "BULL_TRAP" ? "aboveBar" : "belowBar",
        color: TRAP_MARKER_COLOR[e.type],
        shape: e.type === "BULL_TRAP" ? "arrowDown" : "arrowUp",
        text: e.type === "BULL_TRAP" ? `诱多 ${e.levelPrice.toFixed(0)}` : `诱空 ${e.levelPrice.toFixed(0)}`,
        size: 2,
      }))
    );
  }

  if (show1hTraps) {
    const traps1h = state.traps1h || [];
    markers = markers.concat(
      traps1h.map(e => ({
        time: toLWTime(e.reclaimTime),
        position: e.type === "BULL_TRAP" ? "aboveBar" : "belowBar",
        color: TRAP_1H_MARKER_COLOR[e.type],
        shape: e.type === "BULL_TRAP" ? "arrowDown" : "arrowUp",
        text: e.type === "BULL_TRAP" ? `1h诱多 ${e.levelPrice.toFixed(0)}` : `1h诱空 ${e.levelPrice.toFixed(0)}`,
        size: 1,
      }))
    );
  }

  markers.sort((a, b) => a.time - b.time);
  state.candleSeries.setMarkers(markers);
}

function applyVisibilityFromCheckboxes() {
  for (const tf of TIMEFRAMES) {
    for (const side of ["upper", "lower"]) {
      const visible = document.getElementById(`toggle-${tf}-${side}`).checked;
      state.trendlineSeries[tf][side].applyOptions({ visible });
    }
  }
}

function formatPrice(val) {
  if (val == null || Number.isNaN(val)) return "-";
  return val.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatNzDate(ms) {
  return NZ_TICK_FORMATTER.format(new Date(ms));
}

function clearFRVPPriceLines() {
  if (!state.candleSeries || state.frvpPriceLines.length === 0) return;
  for (const pl of state.frvpPriceLines) {
    state.candleSeries.removePriceLine(pl);
  }
  state.frvpPriceLines = [];
}

function renderFRVP() {
  const isBtc = isFrvpEnabledSymbol(state.symbolId);
  for (const el of document.querySelectorAll(".frvp-only")) {
    el.classList.toggle("is-hidden", !isBtc);
  }
  const isBtcSymbol = state.symbolId === "BTC";
  for (const el of document.querySelectorAll(".btc-only")) {
    el.classList.toggle("is-hidden", !isBtcSymbol);
  }

  clearFRVPPriceLines();
  const panel = document.getElementById("frvp-panel");
  if (!isBtc) {
    panel.innerHTML = "";
    renderLegend();
    return;
  }

  const showHL = document.getElementById("toggle-frvp-hl").checked;
  const cards = [];

  for (const tf of FRVP_TIMEFRAMES) {
    const frvp = state.frvp[tf];
    const toggleEl = document.getElementById(`toggle-${tf}-frvp`);
    const enabled = toggleEl ? toggleEl.checked : true;
    const color = FRVP_COLORS[tf];
    const tfLabel = TF_DISPLAY_LABEL[tf];

    if (!frvp) continue;

    if (enabled && state.candleSeries) {
      const specs = [
        { price: frvp.vah, title: `${tfLabel} VAH`, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed },
        { price: frvp.poc, title: `${tfLabel} POC`, lineWidth: 2, lineStyle: LightweightCharts.LineStyle.Solid },
        { price: frvp.val, title: `${tfLabel} VAL`, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed },
      ];
      if (showHL) {
        specs.push(
          { price: frvp.top, title: `${tfLabel} ${frvp.highStrength[0]}H`, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dotted },
          { price: frvp.bottom, title: `${tfLabel} ${frvp.lowStrength[0]}L`, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dotted },
        );
      }
      for (const s of specs) {
        state.frvpPriceLines.push(
          state.candleSeries.createPriceLine({
            price: s.price,
            color,
            lineWidth: s.lineWidth,
            lineStyle: s.lineStyle,
            axisLabelVisible: true,
            title: s.title,
          })
        );
      }
    }

    const mutedClass = enabled ? "" : " is-muted";
    const spanText = `${formatNzDate(frvp.startTime)} ~ ${formatNzDate(frvp.endTime)} · ${frvp.barCount}根`;
    cards.push(
      `<div class="frvp-card${mutedClass}" style="border-color:color-mix(in srgb, ${color} 26%, rgba(255,255,255,0.10)); box-shadow:inset 0 1px 0 color-mix(in srgb, ${color} 32%, rgba(255,255,255,0.16))">` +
        `<div class="frvp-card-head">` +
          `<span class="frvp-tf-badge" style="background:${color}">${tfLabel} FRVP</span>` +
          `<span class="frvp-range">${spanText}</span>` +
        `</div>` +
        `<div class="frvp-card-metrics">` +
          `<span class="frvp-kv"><b>H(${frvp.highStrength})</b>${formatPrice(frvp.top)}</span>` +
          `<span class="frvp-kv"><b>VAH</b>${formatPrice(frvp.vah)}</span>` +
          `<span class="frvp-kv is-poc" style="color:${color}"><b>POC</b>${formatPrice(frvp.poc)}</span>` +
          `<span class="frvp-kv"><b>VAL</b>${formatPrice(frvp.val)}</span>` +
          `<span class="frvp-kv"><b>L(${frvp.lowStrength})</b>${formatPrice(frvp.bottom)}</span>` +
        `</div>` +
      `</div>`
    );
  }

  panel.innerHTML = cards.join("");
  renderLegend();
}

function renderLegend() {
  const el = document.getElementById("chart-legend");
  const items = [];
  for (const tf of TIMEFRAMES) {
    for (const side of ["upper", "lower"]) {
      const color = TF_COLORS[tf][side];
      const label = side === "upper" ? "上轨(降)" : "下轨(升)";
      items.push(`<span><span class="swatch" style="background:${color}"></span>${tf} ${label}</span>`);
    }
  }
  if (isFrvpEnabledSymbol(state.symbolId)) {
    for (const tf of FRVP_TIMEFRAMES) {
      items.push(`<span><span class="swatch" style="background:${FRVP_COLORS[tf]}"></span>${TF_DISPLAY_LABEL[tf]} FRVP (POC实/VA虚)</span>`);
    }
  }
  el.innerHTML = items.join("");
}

const DEFAULT_VISIBLE_BARS = { "4h": 150, "1d": 200, "1w": 350 };

function resetChartView() {
  const klines = getActiveDisplayKlines();
  if (!klines || klines.length === 0) return;

  // Unlock manual Y-axis zoom/pan so switching from e.g. BTC ($60k) to
  // NVDA ($150) or GOLD ($3.6k) immediately auto-centers the price scale.
  state.chart.priceScale("right").applyOptions({ autoScale: true });

  const n = klines.length;
  const baseCount = DEFAULT_VISIBLE_BARS[state.displayTf] || n;
  const width = document.getElementById("chart-container").clientWidth || 1200;
  const scale = width < 640 ? 0.55 : width < 1024 ? 0.75 : 1;
  const visibleCount = Math.max(30, Math.round(baseCount * scale));
  if (n <= visibleCount) {
    state.chart.timeScale().fitContent();
  } else {
    state.chart.timeScale().setVisibleLogicalRange({
      from: n - visibleCount,
      to: n + EXTEND_RIGHT_BARS + 2,
    });
  }
}

function syncReplayUI() {
  const toggleBtn = document.getElementById("btn-replay-toggle");
  const bar = document.getElementById("replay-bar");
  const playBtn = document.getElementById("btn-replay-play");
  const pickBtn = document.getElementById("btn-replay-pick");
  const slider = document.getElementById("replay-slider");
  const info = document.getElementById("replay-info");
  if (!toggleBtn || !bar) return;

  toggleBtn.classList.toggle("is-active", state.replay.active);
  bar.classList.toggle("is-hidden", !state.replay.active);

  if (!state.replay.active) return;

  const full = state.klines[state.displayTf] || [];
  const maxIdx = Math.max(0, full.length - 1);
  const idx = Math.max(0, Math.min(state.replay.idx, maxIdx));
  state.replay.idx = idx;

  playBtn.textContent = state.replay.playing ? "⏸" : "▶";
  pickBtn.classList.toggle("is-active", state.replay.pickMode);
  pickBtn.textContent = state.replay.pickMode ? "点击K线…" : "选起点";

  slider.min = "0";
  slider.max = String(maxIdx);
  slider.value = String(idx);

  const curBar = full[idx];
  const timeText = curBar ? nzCrosshairTimeFormatter(toLWTime(curBar.time)) : "-";
  info.textContent = `${timeText} · ${idx + 1}/${full.length}`;
}

function ensureReplayCursorVisible() {
  if (!state.chart) return;
  const range = state.chart.timeScale().getVisibleLogicalRange();
  if (!range) return;
  const idx = state.replay.idx;
  const span = Math.max(20, range.to - range.from);
  if (idx > range.to - 2 || idx < range.from) {
    state.chart.timeScale().setVisibleLogicalRange({
      from: idx - span + EXTEND_RIGHT_BARS + 4,
      to: idx + EXTEND_RIGHT_BARS + 4,
    });
  }
}

function renderAllViews(fitView = false) {
  recomputeAll(readParams());
  renderCandles();
  renderTrendlines();
  renderPivotMarkers();
  renderFRVP();
  if (fitView) {
    resetChartView();
  } else if (state.replay.active) {
    ensureReplayCursorVisible();
  }
  syncReplayUI();
}

function pauseReplay() {
  if (state.replay.timerId != null) {
    clearInterval(state.replay.timerId);
    state.replay.timerId = null;
  }
  state.replay.playing = false;
  syncReplayUI();
}

function setReplayIndex(nextIdx, fitView = false) {
  const full = state.klines[state.displayTf] || [];
  if (full.length === 0) return;
  state.replay.idx = Math.max(0, Math.min(nextIdx, full.length - 1));
  renderAllViews(fitView);
}

function startReplayPlay() {
  const full = state.klines[state.displayTf] || [];
  if (full.length === 0) return;
  if (state.replay.idx >= full.length - 1) {
    state.replay.idx = Math.min(50, full.length - 1);
    renderAllViews(true);
  }
  pauseReplay();
  state.replay.playing = true;
  state.replay.pickMode = false;
  syncReplayUI();
  state.replay.timerId = setInterval(() => {
    const arr = state.klines[state.displayTf] || [];
    if (!state.replay.active || state.replay.idx >= arr.length - 1) {
      pauseReplay();
      return;
    }
    setReplayIndex(state.replay.idx + 1, false);
  }, state.replay.speedMs);
}

function togglePlayReplay() {
  if (state.replay.playing) pauseReplay();
  else startReplayPlay();
}

function enterReplay() {
  const full = state.klines[state.displayTf] || [];
  if (full.length === 0) return;
  pauseReplay();
  state.replay.active = true;
  state.replay.pickMode = false;
  state.replay.idx = Math.max(0, full.length - 61);
  renderAllViews(true);
}

function exitReplay() {
  pauseReplay();
  state.replay.active = false;
  state.replay.pickMode = false;
  renderAllViews(true);
}

async function fullRecomputeAndRender(fitContent = false) {
  const status = document.getElementById("apply-status");
  status.textContent = "计算中…";

  await new Promise(requestAnimationFrame);

  const t0 = performance.now();
  renderAllViews(fitContent);
  const elapsed = (performance.now() - t0).toFixed(0);

  status.textContent = `${state.symbolId} 完成 (${elapsed} ms)`;
}

async function switchSymbol(symbolId) {
  const status = document.getElementById("apply-status");
  pauseReplay();
  state.replay.active = false;
  state.replay.pickMode = false;
  if (state.symbolId !== symbolId) {
    state.traps1h = [];
    state.klines1h = null;
  }
  state.symbolId = symbolId;
  state.livePrice = null;
  renderLivePriceLine();
  updateHeaderTitle();
  status.textContent = `加载 ${symbolId} 数据…`;
  await Promise.all([
    loadKlines(symbolId),
        loadExchangeBalances(symbolId),
    loadEtfFlows(symbolId),
    loadLivePrice(symbolId),
  ]);
  state.lastSig = klinesSignature();
  await fullRecomputeAndRender(true);
  renderLivePriceLine();
  renderExchangeBalances();
  renderEtfFlows();
  await ensure1hTrapsIfEnabled();
}

function applyDisplayTimeframe(nextTf) {
  const select = document.getElementById("select-display-tf");
  if (!TIMEFRAMES.includes(nextTf) || state.displayTf === nextTf) return;
  if (select) select.value = nextTf;
  const prevTf = state.displayTf;
  const prevBar = state.replay.active ? (state.klines[prevTf] || [])[state.replay.idx] : null;
  state.displayTf = nextTf;
  if (state.replay.active && prevBar) {
    state.replay.idx = findIndexAtOrBefore(state.klines[state.displayTf], prevBar.time);
  }
  renderAllViews(true);
}

function wireSegmentedTimeframe() {
  const seg = document.getElementById("tf-segmented");
  if (!seg) return;
  const thumb = seg.querySelector(".segmented-thumb");
  const items = Array.from(seg.querySelectorAll(".segmented-item"));
  const select = document.getElementById("select-display-tf");

  function syncThumb(val, immediate = false) {
    const active = items.find(btn => btn.dataset.value === val) || items[0];
    if (!active) return;
    for (const btn of items) {
      const isMatch = btn === active;
      btn.classList.toggle("is-active", isMatch);
      btn.setAttribute("aria-checked", String(isMatch));
    }
    if (!thumb) return;
    const x = active.offsetLeft - 3;
    const w = active.offsetWidth;
    if (immediate) {
      thumb.style.transition = "none";
      thumb.style.width = `${w}px`;
      thumb.style.transform = `translate3d(${x}px, 0, 0)`;
      void thumb.offsetWidth;
      thumb.style.transition = "";
    } else {
      thumb.style.width = `${w}px`;
      thumb.style.transform = `translate3d(${x}px, 0, 0)`;
    }
  }

  const initialVal = (select && select.value) || state.displayTf || "4h";
  requestAnimationFrame(() => syncThumb(initialVal, true));
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => syncThumb(state.displayTf, true)).observe(seg);
  }

  for (const btn of items) {
    btn.addEventListener("click", () => {
      const val = btn.dataset.value;
      syncThumb(val, false);
      applyDisplayTimeframe(val);
    });
  }

  seg.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const curIdx = items.findIndex(b => b.classList.contains("is-active"));
    const dir = e.key === "ArrowRight" ? 1 : -1;
    const next = items[(curIdx + dir + items.length) % items.length];
    if (next) {
      next.focus();
      syncThumb(next.dataset.value, false);
      applyDisplayTimeframe(next.dataset.value);
    }
  });
}

function createFluidSheetController(panel, backdrop, { handleSelector, mediaQuery, onClose }) {
  if (!panel) return null;
  const mq = window.matchMedia(mediaQuery);
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let currentY = 0;
  let velocity = 0;
  let rafId = null;
  let dragging = false;
  let pointerId = null;
  let startClientY = 0;
  let startSheetY = 0;
  let samples = [];

  function rubberband(overshoot, dim, c = 0.55) {
    return (overshoot * dim * c) / (dim + c * Math.abs(overshoot));
  }

  function projectVelocity(v, decel = 0.998) {
    return (v / 1000) * decel / (1 - decel);
  }

  function setSheetTransform(y) {
    currentY = y;
    panel.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
    if (backdrop) {
      const h = Math.max(panel.offsetHeight || 320, 200);
      const progress = Math.max(0, Math.min(1, 1 - y / h));
      backdrop.style.opacity = String(progress);
    }
  }

  function clearInlineStyles() {
    panel.style.transform = "";
    panel.classList.remove("is-dragging");
    if (backdrop) backdrop.style.opacity = "";
  }

  function stopSpring() {
    if (rafId != null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  // Critically damped spring (damping = 1.0, response = 0.28s) so reversal never jumps
  function animateSpringTo(targetY, initVel, finish) {
    stopSpring();
    if (reducedMotion.matches) {
      clearInlineStyles();
      if (finish) finish();
      return;
    }
    const omega = (2 * Math.PI) / 0.28;
    let y = currentY;
    let v = initVel;
    let lastTs = performance.now();
    panel.classList.add("is-dragging");

    function tick(now) {
      const dt = Math.min(0.032, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      const disp = y - targetY;
      const acc = -2 * omega * v - omega * omega * disp;
      v += acc * dt;
      y += v * dt;
      setSheetTransform(y);
      if (Math.abs(y - targetY) < 0.6 && Math.abs(v) < 8) {
        rafId = null;
        clearInlineStyles();
        if (finish) finish();
        return;
      }
      rafId = requestAnimationFrame(tick);
    }
    rafId = requestAnimationFrame(tick);
  }

  function open() {
    stopSpring();
    clearInlineStyles();
    currentY = 0;
    velocity = 0;
  }

  function closeWithVelocity(vel = 0) {
    const h = Math.max(panel.offsetHeight || 360, 240);
    animateSpringTo(h + 24, vel, () => {
      onClose();
      clearInlineStyles();
    });
  }

  panel.addEventListener("pointerdown", (e) => {
    if (!mq.matches || !panel.classList.contains("is-open")) return;
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const handle = handleSelector ? e.target.closest(handleSelector) : null;
    const atTop = panel.scrollTop <= 0;
    if (!handle && !atTop) return;
    if (e.target.closest("button, select, input, a")) return;

    stopSpring();
    dragging = true;
    pointerId = e.pointerId;
    startClientY = e.clientY;
    startSheetY = currentY;
    samples = [{ y: e.clientY, t: performance.now() }];
    panel.classList.add("is-dragging");
    try { panel.setPointerCapture(pointerId); } catch {}
  });

  panel.addEventListener("pointermove", (e) => {
    if (!dragging || e.pointerId !== pointerId) return;
    const rawDelta = e.clientY - startClientY;
    // If scrolling down inside sheet content and not dragging the handle, yield to native scroll
    const handle = handleSelector ? e.target.closest(handleSelector) : null;
    if (!handle && rawDelta < -6 && panel.scrollTop > 0) {
      dragging = false;
      clearInlineStyles();
      return;
    }
    const rawY = startSheetY + rawDelta;
    const dim = Math.max(panel.offsetHeight || 320, 240);
    const nextY = rawY < 0 ? rubberband(rawY, dim, 0.45) : rawY;
    setSheetTransform(nextY);
    const now = performance.now();
    samples.push({ y: e.clientY, t: now });
    if (samples.length > 6) samples.shift();
  });

  function finishDrag(e) {
    if (!dragging || e.pointerId !== pointerId) return;
    dragging = false;
    try { panel.releasePointerCapture(pointerId); } catch {}
    pointerId = null;

    const now = performance.now();
    const recent = samples.filter(s => now - s.t <= 120);
    let vel = 0;
    if (recent.length >= 2) {
      const first = recent[0];
      const last = recent[recent.length - 1];
      const dt = (last.t - first.t) / 1000;
      if (dt > 0.005) vel = (last.y - first.y) / dt;
    }
    velocity = vel;

    const h = Math.max(panel.offsetHeight || 320, 200);
    const projected = currentY + projectVelocity(vel, 0.996);
    if (projected > h * 0.34 || vel > 750) {
      closeWithVelocity(Math.max(vel, 200));
    } else {
      animateSpringTo(0, vel);
    }
  }

  panel.addEventListener("pointerup", finishDrag);
  panel.addEventListener("pointercancel", finishDrag);

  return { open, closeWithVelocity, stopSpring };
}

function wireControls() {
  wireSegmentedTimeframe();

  document.getElementById("select-symbol").addEventListener("change", (e) => {
    switchSymbol(e.target.value).catch(err => {
      console.error(err);
      document.getElementById("apply-status").textContent = "出错: " + err.message;
    });
  });
  document.getElementById("select-display-tf").addEventListener("change", (e) => {
    applyDisplayTimeframe(e.target.value);
  });
  for (const tf of TIMEFRAMES) {
    for (const side of ["upper", "lower"]) {
      document.getElementById(`toggle-${tf}-${side}`).addEventListener("change", applyVisibilityFromCheckboxes);
    }
    document.getElementById(`toggle-${tf}-frvp`).addEventListener("change", renderFRVP);
  }
  document.getElementById("toggle-pivots").addEventListener("change", renderPivotMarkers);
  document.getElementById("toggle-traps").addEventListener("change", renderPivotMarkers);
  const toggle1hTraps = document.getElementById("toggle-1h-traps");
  if (toggle1hTraps) {
    toggle1hTraps.addEventListener("change", async (e) => {
      if (e.target.checked && (!state.traps1h || state.traps1h.length === 0)) {
        await loadAndDetect1hTraps();
      }
      renderPivotMarkers();
    });
  }
  const toggle1hFrvp = document.getElementById("toggle-1h-frvp");
  if (toggle1hFrvp) toggle1hFrvp.addEventListener("change", renderFRVP);
  document.getElementById("toggle-frvp-hl").addEventListener("change", renderFRVP);

  const layersBtn = document.getElementById("btn-toggle-layers");
  const layersPanel = document.getElementById("layers-panel");
  if (layersBtn && layersPanel) {
    layersBtn.addEventListener("click", () => {
      const open = layersPanel.classList.toggle("is-open");
      layersBtn.setAttribute("aria-expanded", String(open));
      layersBtn.textContent = open ? "图层 ▴" : "图层 ▾";
    });
  }

  const belowBtn = document.getElementById("btn-toggle-below");
  const belowPanel = document.getElementById("below-chart-panel");
  const belowBackdrop = document.getElementById("below-chart-backdrop");
  function closeBelowPanel() {
    if (!belowPanel) return;
    belowPanel.classList.remove("is-open");
    if (belowBackdrop) belowBackdrop.classList.remove("is-open");
    if (belowBtn) belowBtn.setAttribute("aria-expanded", "false");
  }
  const belowSheet = createFluidSheetController(belowPanel, belowBackdrop, {
    handleSelector: ".below-chart-handle",
    mediaQuery: "(max-width: 1023px)",
    onClose: closeBelowPanel,
  });
  if (belowBtn && belowPanel) {
    belowBtn.addEventListener("click", () => {
      const willOpen = !belowPanel.classList.contains("is-open");
      if (willOpen) {
        if (belowSheet) belowSheet.open();
        belowPanel.classList.add("is-open");
        if (belowBackdrop) belowBackdrop.classList.add("is-open");
        belowBtn.setAttribute("aria-expanded", "true");
      } else {
        closeBelowPanel();
      }
    });
  }
  if (belowBackdrop) belowBackdrop.addEventListener("click", closeBelowPanel);

  const helpBtn = document.getElementById("btn-help-toggle");
  const helpModal = document.getElementById("help-modal");
  const helpBackdrop = document.getElementById("help-backdrop");
  const helpClose = document.getElementById("btn-help-close");
  function setHelpOpen(open) {
    if (!helpModal || !helpBackdrop) return;
    helpModal.classList.toggle("is-hidden", !open);
    helpBackdrop.classList.toggle("is-hidden", !open);
  }
  if (helpBtn) helpBtn.addEventListener("click", () => setHelpOpen(true));
  if (helpClose) helpClose.addEventListener("click", () => setHelpOpen(false));
  if (helpBackdrop) helpBackdrop.addEventListener("click", () => setHelpOpen(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && helpModal && !helpModal.classList.contains("is-hidden")) {
      setHelpOpen(false);
    }
  });

  document.getElementById("btn-replay-toggle").addEventListener("click", () => {
    if (state.replay.active) exitReplay();
    else enterReplay();
  });
  document.getElementById("btn-replay-exit").addEventListener("click", exitReplay);
  document.getElementById("btn-replay-start").addEventListener("click", () => {
    pauseReplay();
    const full = state.klines[state.displayTf] || [];
    setReplayIndex(Math.min(50, Math.max(0, full.length - 1)), true);
  });
  document.getElementById("btn-replay-prev").addEventListener("click", () => {
    pauseReplay();
    setReplayIndex(state.replay.idx - 1, false);
  });
  document.getElementById("btn-replay-next").addEventListener("click", () => {
    pauseReplay();
    setReplayIndex(state.replay.idx + 1, false);
  });
  document.getElementById("btn-replay-play").addEventListener("click", togglePlayReplay);
  document.getElementById("btn-replay-pick").addEventListener("click", () => {
    pauseReplay();
    state.replay.pickMode = !state.replay.pickMode;
    syncReplayUI();
  });
  document.getElementById("replay-slider").addEventListener("input", (e) => {
    pauseReplay();
    setReplayIndex(Number(e.target.value), false);
  });
  document.getElementById("replay-speed").addEventListener("change", (e) => {
    state.replay.speedMs = Number(e.target.value) || 350;
    if (state.replay.playing) startReplayPlay();
  });
}

async function main() {
  const status = document.getElementById("apply-status");
  status.textContent = "加载标的配置…";
  const [, ver] = await Promise.all([loadSymbols(), loadDataVersion()]);
  state.dataVersion = ver;
  status.textContent = `加载 ${state.symbolId} 数据…`;
  // non-chart data loads in the background; chart renders first
  const sideDataPromise = Promise.all([loadCalendarEvents(), loadExchangeBalances(state.symbolId), loadEtfFlows(state.symbolId), loadCryptoNews()]).catch((e) => console.warn("side data:", e.message));
  await loadKlines(state.symbolId, { useCache: true });
  state.lastSig = klinesSignature();

  state.displayTf = document.getElementById("select-display-tf").value;

  initChart();
  renderLegend();
  wireControls();

  status.textContent = "首次计算中…";
  await fullRecomputeAndRender(true);
  await ensure1hTrapsIfEnabled();
  status.textContent = "";

  sideDataPromise.then(() => {
    renderEventsBar();
    renderExchangeBalances();
    renderEtfFlows();
  });

  if (state.usedBootCache) {
    // shown from cache; fetch fresh klines in the background and re-render
    state.usedBootCache = false;
    (async () => {
      const activeId = state.symbolId;
      try {
        await loadKlines(activeId);
        if (state.symbolId !== activeId) return;
        state.lastSig = klinesSignature();
        await fullRecomputeAndRender(false);
      } catch (e) { console.warn("background refresh failed:", e.message); }
    })();
  }

  await loadLivePrice(state.symbolId);
  renderLivePriceLine();
  renderLegend();

  let tickerTick = 0;
  const refreshLivePriceNow = async () => {
    const activeId = state.symbolId;
    await loadLivePrice(activeId);
    if (state.symbolId !== activeId) return;
    renderLivePriceLine();
    renderLegend();
  };

  setInterval(async () => {
    if (document.hidden) return;
    tickerTick += 1;
    const sym = state.symbols.find(s => s.id === state.symbolId);
    // Binance hits Binance directly (0 Appwrite usage); Yahoo polls every 15s via frvp-api.
    if (sym && sym.source !== "binance" && tickerTick % 5 !== 0) return;
    await refreshLivePriceNow();
    // 现价变化会影响多清/空清等的距离百分比标签，一并重绘
  }, 3 * 1000);

  setInterval(() => { if (!document.hidden) loadCryptoNews(); }, 60 * 1000);
  await loadEmailAlerts();
  setInterval(() => { if (!document.hidden) loadEmailAlerts(); }, 60 * 1000);

  const checkAndRefreshData = async () => {
    const activeId = state.symbolId;
    try {
      const latestVersion = await loadDataVersion();
      const hasNewKlines = !latestVersion || latestVersion !== state.dataVersion;
      if (hasNewKlines) {
        if (latestVersion) state.dataVersion = latestVersion;
        await Promise.all([loadKlines(activeId), loadCalendarEvents(), loadExchangeBalances(activeId), loadEtfFlows(activeId)]);
        if (state.symbolId === activeId && document.getElementById("toggle-1h-traps")?.checked && activeId === "BTC") {
          await loadAndDetect1hTraps();
        }
      } else {
        await loadCalendarEvents();
      }
      renderEventsBar();
      if (state.symbolId !== activeId) return; // symbol changed mid-flight
      renderExchangeBalances();
      renderEtfFlows();
      const nextSig = klinesSignature();
      if (nextSig !== state.lastSig || hasNewKlines) {
        state.lastSig = nextSig;
        await fullRecomputeAndRender(false);
      }
    } catch (err) {
      console.warn("Auto-refresh check failed:", err.message);
    }
  };

  setInterval(() => {
    if (!document.hidden) checkAndRefreshData();
  }, 3 * 60 * 1000);

  let lastVisibleRefreshMs = Date.now();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    const now = Date.now();
    refreshLivePriceNow();
    if (now - lastVisibleRefreshMs > 30 * 1000) {
      lastVisibleRefreshMs = now;
      loadCryptoNews();
      loadEmailAlerts();
      checkAndRefreshData();
    }
  });

  // Fast-poll WallstreetCN during active data-release windows (15s) to catch actual values ASAP.
  setInterval(async () => {
    if (!hasPendingReleaseNow()) return;
    await loadCalendarEvents();
    renderEventsBar();
  }, 15 * 1000);
}

main().catch(err => {
  console.error(err);
  document.getElementById("apply-status").textContent = "出错: " + err.message;
});
