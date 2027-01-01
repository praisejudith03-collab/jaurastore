/* J Aura Store - offline cache.
   Pages are network-first so a visitor with a connection always sees the
   newest store; when the connection drops, the last copy is served instead of
   an error. Saving is handled separately by js/net.js (outbox + retry). */
const VERSION = "jaura-v292";
const CORE = [
  "./",
  "./index.html",
  "./shop.html",
  "./deals.html",
  "./bestsellers.html",
  "./product.html",
  "./cart.html",
  "./checkout.html",
  "./order-complete.html",
  "./css/style.css?v=292",
  "./css/atelier.css?v=292",
  "./js/products-data.js?v=292",
  "./js/boot.js?v=292",
  "./js/i18n.js?v=292",
  "./js/net.js?v=292",
  "./js/meta-pixel.js?v=292",
  "./js/store.js?v=292",
  "./js/app.js?v=292",
  "./js/deals.js?v=292",
  "./images/brand/logo.jpg?v=292",
  "./images/brand/logo-emblem.png?v=292",
  "./images/brand/favicon.png?v=292",
  "./images/brand/apple-touch.png?v=292",
  "./images/brand/og-cover.jpg?v=292",
  // The same-origin favicon fallback. The 32/48/180/192 icons the <head>
  // points at are Supabase objects on another origin: they are immutable at
  // their key and served by that CDN, so the worker never precaches them.
  "./images/brand/favicon-16.png?v=292",
  "./static/logo.png",
  "./static/fonts/allura-latin-400-normal.woff2?v=292",
  "./static/fonts/cormorant-garamond-latin-400-normal.woff2?v=292",
  "./static/fonts/cormorant-garamond-latin-500-normal.woff2?v=292",
  "./static/fonts/cormorant-garamond-latin-600-normal.woff2?v=292",
  "./static/fonts/cormorant-garamond-latin-700-normal.woff2?v=292",
  "./static/fonts/cormorant-garamond-latin-400-italic.woff2?v=292",
  "./static/fonts/outfit-latin-300-normal.woff2?v=292",
  "./static/fonts/outfit-latin-400-normal.woff2?v=292",
  "./static/fonts/outfit-latin-500-normal.woff2?v=292",
  "./static/fonts/outfit-latin-600-normal.woff2?v=292",
];
const MAX_ASSETS = 140;

const OFFLINE_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>You are offline · J Aura Store</title>
<style>
body{margin:0;font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#3a2f28;background:#fdf7ec;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:32px}
.box{max-width:440px;text-align:center}
h1{font:400 30px/1.2 Georgia,serif;margin:0 0 12px}
p{color:#857059;margin:0 0 18px}
a{display:inline-block;background:#342922;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px}
</style></head><body><div class="box">
<h1>You are offline</h1>
<p>J Aura Store cannot reach the internet right now. Anything you already saved is safe — it will send itself the moment you are back online.</p>
<p><a href="./index.html">Try again</a></p>
</div></body></html>`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(VERSION)
      .then((c) => c.addAll(CORE).catch(() => null))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function trim(cache) {
  cache.keys().then((keys) => {
    if (keys.length <= MAX_ASSETS) return;
    return Promise.all(keys.slice(0, keys.length - MAX_ASSETS).map((k) => cache.delete(k)));
  });
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(VERSION);
  const hit = await cache.match(request);
  const network = fetch(request).then((res) => {
    if (res && res.ok) cache.put(request, res.clone()).then(() => trim(cache));
    return res;
  }).catch(() => null);
  if (hit) return hit;
  const res = await network;
  if (res) return res;
  return new Response("", { status: 504, statusText: "offline" });
}

async function networkFirst(request, fallbackHTML) {
  const cache = await caches.open(VERSION);
  try {
    const res = await fetch(request);
    if (res && res.ok) cache.put(request, res.clone()).then(() => trim(cache));
    return res;
  } catch (e) {
    const hit = await cache.match(request, { ignoreSearch: true });
    if (hit) return hit;
    if (fallbackHTML) {
      return new Response(OFFLINE_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    return new Response("", { status: 504, statusText: "offline" });
  }
}

// A tokened subresource (?v=NNN): the token is the immutability promise - that
// exact URL serves one build of the file forever, so the cached copy is always
// the right copy. Cache-first (with the HTTP Cache-Control: immutable header
// the server now sends, the browser disk cache usually answers before this
// worker is even asked), network only on the first miss.
async function cachedVersioned(request) {
  const cache = await caches.open(VERSION);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res && res.ok) cache.put(request, res.clone()).then(() => trim(cache));
  return res;
}

// A media subresource: anything the browser fetched as an image or a video,
// plus the same-origin /uploads/<key> links that proxy the Supabase bucket
// (the server 302s those to the public object URL, which is why a worker
// response for them comes back opaque and unusable).
function isMedia(request, url) {
  if (request.destination === "image" || request.destination === "video") return true;
  return String(url.pathname || "").indexOf("/uploads/") === 0;
}

// Only a good copy is worth serving: a cached error/opaque body would hide the
// photo the network could still deliver.
//
// AND ONLY A RECENT ONE. This is the ghost-image fix. A photo the owner
// deleted or replaced was still being handed to a customer's phone by a cache
// entry taken weeks earlier - the shop's network could say 404 and the device
// would keep showing the piece that no longer exists. A copy younger than
// MEDIA_MAX_AGE still answers instantly (that is what keeps the grid quick on
// a 4G phone), and anything older must be confirmed against the network
// first. If the network says the photo is gone, the stale entry is deleted and
// the browser's own fetch takes over; if the network is simply unreachable,
// the old copy is still better than a broken icon, so it is served.
const MEDIA_MAX_AGE = 5 * 60 * 1000;

async function cachedMedia(request) {
  const cache = await caches.open(VERSION);
  const hit = await cache.match(request);
  if (!hit) return null;
  if (!hit.ok) {
    cache.delete(request);
    return null;
  }
  if (freshEnough(hit, MEDIA_MAX_AGE)) return hit;
  try {
    const res = await fetch(request);
    if (res && res.ok) {
      cache.put(request, res.clone()).then(() => trim(cache));
      return res;
    }
    // The server answered and did NOT have the photo (a purge): stop serving
    // the ghost, let the page's own onerror fallback do its job.
    cache.delete(request);
    return null;
  } catch (e) {
    return hit;                    // offline: a stale photo beats a hole
  }
}

// How old a cached response is, from its own Date header (the browser stamps
// every response it stores). No parseable date counts as stale, which is the
// safe direction.
function freshEnough(res, maxAgeMs) {
  try {
    const when = Date.parse(res.headers.get("date") || "");
    if (!when) return false;
    return Date.now() - when < maxAgeMs;
  } catch (e) {
    return false;
  }
}

self.addEventListener("fetch", async (event) => {
  const req = event.request;
  if (req.method !== "GET") return;                       // writes go through the outbox
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;        // never cache third parties

  if (req.mode === "navigate") {
    event.respondWith(networkFirst(req, true));
    return;
  }
  if (url.pathname.indexOf("/api/") === 0) {
    // the catalogue is worth keeping so the shop still opens with no signal
    if (url.pathname.indexOf("/api/catalog") === 0) {
      // A forced refresh (the currency toggle sends ?_fresh=<ts>) must reach
      // the database. The worker steps aside entirely: no cached answer is
      // consulted, and the fresh one is not written into the cache under its
      // one-shot URL either. Every other catalogue read stays network-first
      // with the offline copy behind it.
      if (url.searchParams.has("_fresh")) return;
      event.respondWith(networkFirst(req, false));
    }
    return;
  }
  if (isMedia(req, url)) {
    // Photos and videos are the shop: never stand between one and the NETWORK
    // for long. A copy we already have is served while it is recent, an older
    // one is confirmed first (a deleted photo must not keep ghosting), and a
    // request we have no copy of falls through to the browser's own fetch,
    // which retries by itself. Answering here with a synthetic 504 (or an
    // opaque redirect body for /uploads) is what turned a photo that would
    // have loaded into a permanent broken icon.
    const hit = await cachedMedia(req);
    if (hit) event.respondWith(hit);
    return;
  }
  // Tokened subresources (css/style.css?v=NNN, js/store.js?v=NNN, the brand
  // icons, ...) are immutable for the life of the token: serve them from the
  // cache without a network round-trip. The HTML pages that reference them
  // are network-first and carry the fresh token on every release, so a
  // bumped token is fetched once and the old build is evicted with its cache
  // on activate.
  if (url.searchParams.get("v")) {
    event.respondWith(cachedVersioned(req));
    return;
  }
  event.respondWith(staleWhileRevalidate(req));
});
