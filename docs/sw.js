const CACHE_NAME = "obd2-studio-v26";
const LOCAL_ASSETS = [
  "./",
  "./index.html",
  "./app.html",
  "./guide.html",
  "./manifest.json",
  "./icon.svg",
  "./css/app.css",
  "./profiles/catalog.json",
  "./js/obd-core.js",
  "./js/app-logger.js",
  "./js/storage.js",
  "./js/transports.js",
  "./js/state.js",
  "./js/dialogs.js",
  "./js/charts.js",
  "./js/connections.js",
  "./js/live-monitor.js",
  "./js/ecu-scanner.js",
  "./js/catalog-views.js",
  "./js/terminal.js",
  "./js/sessions.js",
  "./js/settings.js",
  "./js/app.js",
];
// Optional assets: absent inside Capacitor APK (sync-web.mjs skips downloads/) or external CDN
const OPTIONAL_ASSETS = [
  "./downloads/obd2-wifi-bridge.py",
  "https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js",
];

function cleanResponse(resp) {
  if (!resp || !resp.redirected) return resp;
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers: resp.headers,
  });
}

async function cacheAsset(cache, url) {
  const resp = await fetch(url, { redirect: "follow" });
  if (!resp || !resp.ok) {
    throw new Error(`Failed to cache ${url}: ${resp ? resp.status : "no response"}`);
  }
  await cache.put(url, cleanResponse(resp));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.all(LOCAL_ASSETS.map((url) => cacheAsset(cache, url)));
      for (const url of OPTIONAL_ASSETS) {
        try {
          await cacheAsset(cache, url);
        } catch (_) {
          // Optional asset; do not abort offline installation when absent (e.g. Capacitor APK)
        }
      }
    })()
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Nunca cachear llamadas al API, descargas binarias ni metadatos de versión
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.includes("/downloads/") ||
    url.pathname.endsWith("/app-meta.json") ||
    url.hostname === "api.github.com"
  ) {
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cleanResponse(cached);
      return fetch(event.request).then((resp) => {
        if (resp && resp.status === 200 && event.request.method === "GET") {
          const clean = cleanResponse(resp);
          const clone = clean.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, clone)).catch(() => {});
          return clean;
        }
        return resp;
      }).catch(() => cleanResponse(cached));
    })
  );
});
