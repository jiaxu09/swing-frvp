// Service worker for Swing FRVP PWA.
// Strategy: cache-first for static app shell (HTML/CSS/JS/icons) so the UI
// installs and opens instantly; ALWAYS network for /api/* so chart data
// stays live and in sync with the web page (never served from cache).
const CACHE_NAME = "swing-frvp-shell-v4";
const APP_SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./chart.js",
  "./frvp.js",
  "./liquidity_traps.js",
  "./pd_leg_swing.js",
  "./reversal_structures.js",
  "./trendlines.js",
  "./favicon.svg",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (req.method !== "GET") return;

  // Data/API calls: never cache, always go live so prices/K线/快讯/FRVP stay in sync.
  // This must also cover same-origin ../data/*.json (klines, frvp, calendar_events,
  // symbols) — those are not under /api/ but are refreshed on a schedule and must
  // never be served stale from the Cache Storage.
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.includes("/data/") ||
    url.hostname === "frvp-api.sgp.appwrite.run" ||
    (url.hostname.endsWith(".cloud.appwrite.io") && url.pathname.includes("/storage/"))
  ) {
    event.respondWith(fetch(req, { cache: "no-store" }));
    return;
  }

  // Third-party CDN scripts (e.g. lightweight-charts): network-first, fall back to cache.
  if (url.origin !== self.location.origin) {
    event.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        return res;
      }).catch(() => caches.match(req))
    );
    return;
  }

  // App shell: cache-first, refresh cache in background from network.
  event.respondWith(
    caches.match(req).then((cached) => {
      const fetchPromise = fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return res;
      }).catch(() => cached);
      return cached || fetchPromise;
    })
  );
});
