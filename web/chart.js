/**
 * Page wiring: load configured symbol registry (data/symbols.json) and
 * 4h/1d/1w klines for the active symbol, detect swing pivots per timeframe
 * (pdLeg-style, see pd_leg_swing.js), and build "connect the last two
 * pivots" upper/lower trend lines per timeframe (see trendlines.js).
 * Renders candlesticks for the selected display timeframe plus all three
 * timeframes' trend lines overlaid on the shared time axis.
 */

const SYMBOLS_URL = "/api/symbols";
const STATIC_SYMBOLS_URL = "../data/symbols.json";
const CALENDAR_URL = "/api/calendar";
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

const FRVP_SYMBOL = "BTC";
const FRVP_SWING_SIZE = 50;
const FRVP_ROW_SIZE = 100;
const FRVP_VA_PCT = 70;
const FRVP_COLORS = {
  "4h": "#f59e0b",
  "1d": "#38bdf8",
  "1w": "#c084fc",
};
const TF_DISPLAY_LABEL = { "4h": "4h", "1d": "1d", "1w": "1W" };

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
  trendlines: {},   // { "4h": {upper, lower, pivots}, ... }
  frvp: {},         // { "4h": {...}, "1d": {...}, "1w": {...} }
  displayTf: "4h",
  chart: null,
  candleSeries: null,
  trendlineSeries: { "4h": {}, "1d": {}, "1w": {} },
  frvpPriceLines: [],
  lastSig: "",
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
  state.symbols = await fetchJsonWithFallback(SYMBOLS_URL, STATIC_SYMBOLS_URL);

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

async function loadKlines(symbolId) {
  const entries = await Promise.all(
    TIMEFRAMES.map(async (tf) => {
      const apiPath = `/api/klines?symbol=${encodeURIComponent(symbolId)}&tf=${encodeURIComponent(tf)}`;
      const staticPath = `../data/${encodeURIComponent(symbolId)}/klines_${encodeURIComponent(tf)}.json`;
      return [tf, await fetchJsonWithFallback(apiPath, staticPath)];
    })
  );
  for (const [tf, data] of entries) state.klines[tf] = data;

  if (symbolId === FRVP_SYMBOL) {
    const frvpEntries = await Promise.all(
      TIMEFRAMES.map(async (tf) => {
        const apiPath = `/api/frvp?symbol=${encodeURIComponent(symbolId)}&tf=${encodeURIComponent(tf)}`;
        const staticPath = `../data/${encodeURIComponent(symbolId)}/frvp_${encodeURIComponent(tf)}.json`;
        try {
          const rows = await fetchJsonWithFallback(apiPath, staticPath);
          if (Array.isArray(rows) && rows.length > 0) return [tf, rows];
        } catch (err) {
          console.warn(`FRVP load fallback for ${tf}:`, err.message);
        }
        return [
          tf,
          computeAllBarsFRVP(state.klines[tf], {
            swingSize: FRVP_SWING_SIZE,
            rowSize: FRVP_ROW_SIZE,
            valueAreaPct: FRVP_VA_PCT,
          }),
        ];
      })
    );
    for (const [tf, data] of frvpEntries) state.frvpHistory[tf] = data;
  } else {
    state.frvpHistory = {};
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

function renderEventsBar() {
  const el = document.getElementById("events-bar");
  if (!el) return;

  const now = Date.now();
  const windowEnd = now + 24 * 3600 * 1000;

  const relevant = state.calendarEvents.filter(
    (e) => e.country === "美国" && Number(e.importance || 0) >= MIN_EVENT_IMPORTANCE && e.time > now
  );
  const aroundNow = relevant.filter((e) => e.time <= windowEnd);

  let titleText = "美国重要事件(未来24h)";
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
  }

  if (state.symbolId === FRVP_SYMBOL) {
    for (const tf of TIMEFRAMES) {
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
    layout: { background: { color: "#0d1117" }, textColor: "#c9d1d9" },
    grid: { vertLines: { color: "#21262d" }, horzLines: { color: "#21262d" } },
    rightPriceScale: { borderColor: "#30363d" },
    timeScale: {
      borderColor: "#30363d",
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
    state.chart.applyOptions({
      width: container.clientWidth,
      height: container.clientHeight,
    });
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
  if (!showPivots) {
    state.candleSeries.setMarkers([]);
    return;
  }
  const pivots = (state.trendlines[state.displayTf] && state.trendlines[state.displayTf].pivots) || [];
  const markers = pivots
    .slice()
    .sort((a, b) => a.time - b.time)
    .map(p => ({
      time: toLWTime(p.time),
      position: p.type === "H" ? "aboveBar" : "belowBar",
      color: PIVOT_MARKER_COLOR[p.type],
      shape: p.type === "H" ? "arrowDown" : "arrowUp",
      text: p.type,
    }));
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
  const isBtc = state.symbolId === FRVP_SYMBOL;
  for (const el of document.querySelectorAll(".frvp-only")) {
    el.classList.toggle("is-hidden", !isBtc);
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

  for (const tf of TIMEFRAMES) {
    const frvp = state.frvp[tf];
    const enabled = document.getElementById(`toggle-${tf}-frvp`).checked;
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
      `<div class="frvp-card${mutedClass}">` +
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
  if (state.symbolId === FRVP_SYMBOL) {
    for (const tf of TIMEFRAMES) {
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
  state.symbolId = symbolId;
  updateHeaderTitle();
  status.textContent = `加载 ${symbolId} 数据…`;
  await loadKlines(symbolId);
  state.lastSig = klinesSignature();
  await fullRecomputeAndRender(true);
}

function wireControls() {
  document.getElementById("select-symbol").addEventListener("change", (e) => {
    switchSymbol(e.target.value).catch(err => {
      console.error(err);
      document.getElementById("apply-status").textContent = "出错: " + err.message;
    });
  });
  document.getElementById("select-display-tf").addEventListener("change", (e) => {
    const prevTf = state.displayTf;
    const prevBar = state.replay.active ? (state.klines[prevTf] || [])[state.replay.idx] : null;
    state.displayTf = e.target.value;
    if (state.replay.active && prevBar) {
      state.replay.idx = findIndexAtOrBefore(state.klines[state.displayTf], prevBar.time);
    }
    renderAllViews(true);
  });
  for (const tf of TIMEFRAMES) {
    for (const side of ["upper", "lower"]) {
      document.getElementById(`toggle-${tf}-${side}`).addEventListener("change", applyVisibilityFromCheckboxes);
    }
    document.getElementById(`toggle-${tf}-frvp`).addEventListener("change", renderFRVP);
  }
  document.getElementById("toggle-pivots").addEventListener("change", renderPivotMarkers);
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
  await loadSymbols();

  status.textContent = `加载 ${state.symbolId} 数据…`;
  await Promise.all([loadKlines(state.symbolId), loadCalendarEvents()]);
  state.lastSig = klinesSignature();

  state.displayTf = document.getElementById("select-display-tf").value;

  initChart();
  renderLegend();
  renderEventsBar();
  wireControls();

  status.textContent = "首次计算中…";
  await fullRecomputeAndRender(true);

  setInterval(async () => {
    const activeId = state.symbolId;
    try {
      await Promise.all([loadKlines(activeId), loadCalendarEvents()]);
      renderEventsBar();
      if (state.symbolId !== activeId) return; // symbol changed mid-flight
      const nextSig = klinesSignature();
      if (nextSig !== state.lastSig) {
        state.lastSig = nextSig;
        await fullRecomputeAndRender(false);
      }
    } catch (err) {
      console.warn("Auto-refresh check failed:", err.message);
    }
  }, 60 * 1000);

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
