/* Round 6 DOM check: best-seller label + stack, wave ribbons, shop
 * categories without a plaque, and wishlist-badge truthfulness (a stale
 * persisted id must never show a phantom count; a live wish must).
 *
 * Exit codes: 0 clean, 1 a contract broke, 3 jsdom missing (the pytest
 * wrapper skips locally and FAILS in CI, which installs jsdom).
 *
 * Run directly:  node tests/_round6_dom_check.mjs
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const require = createRequire(import.meta.url);

const candidates = [
  process.env.JA_JSDOM_DIR,
  join(ROOT, "node_modules"),
  join(process.cwd(), "node_modules"),
].filter(Boolean).map((dir) => (dir.endsWith("node_modules") ? dir : join(dir, "node_modules")));
let JSDOM = null;
for (const dir of candidates) {
  try { ({ JSDOM } = require(join(dir, "jsdom"))); break; } catch (err) { /* next */ }
}
if (!JSDOM) {
  console.error("SKIP: jsdom is not installed (npm install jsdom, or set JA_JSDOM_DIR)");
  process.exit(3);
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".woff2": "font/woff2" };
const server = createServer((req, res) => {
  const path = decodeURIComponent((req.url || "/").split("?")[0]);
  const file = normalize(join(ROOT, path === "/" ? "index.html" : path));
  try {
    const body = readFileSync(file);
    res.writeHead(200, { "content-type": TYPES[file.slice(file.lastIndexOf("."))] || "application/octet-stream" });
    res.end(body);
  } catch (err) { res.writeHead(404); res.end("not found"); }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = "http://127.0.0.1:" + server.address().port + "/";

const PRODUCT = {
  id: "jau-001", sku: "JAU001", slug: "beach-wear-set",
  name: "BEACH WEAR (4n1) Set", category: "beauty",
  priceNgn: 17000, compareNgn: 22000, priceCfa: 0,
  image: "images/products/jau-001-a.jpg", images: ["images/products/jau-001-a.jpg"],
  stock_available: 40, stock_status: "in", online: true,
  description: "A four in one set", badge: "bestseller", featured: true,
};
const CATALOG = { ok: true, products: [PRODUCT], meta: { count: 1, publishedCount: 1, hiddenCount: 0 }, homepageFeatured: {} };
const CATEGORIES = { ok: true, categories: [
  { id: "beauty", name: "Beauty & Personal Care", image: "images/products/jau-001-a.jpg", hidden: false },
  { id: "household", name: "Household items & kitchen equipment", image: "images/products/jau-001-a.jpg", hidden: false },
] };
function apiBody(url) {
  const u = String(url);
  if (u.includes("api/catalog")) return CATALOG;
  if (u.includes("api/categories")) return CATEGORIES;
  if (u.includes("api/site")) return { ok: true, site: { cfaRate: 0.44, store_active: true } };
  if (u.includes("api/config")) return { ok: true, csrf: "x", env: "production" };
  if (u.includes("api/realtime-config")) return { ok: true, enabled: false };
  if (u.includes("api/most-viewed")) return { ok: true, items: [{ productId: "jau-001" }] };
  if (u.includes("api/cart")) return { ok: true, items: [], count: 0, subtotal: 0 };
  if (u.includes("api/reviews")) return { ok: true, reviews: [] };
  if (u.includes("api/deals")) return { ok: true, activeCount: 0, campaigns: [], publicCampaignTypes: [], bulk: { items: [] } };
  return { ok: true };
}
async function boot(page, seedWish) {
  const file = page.split("?")[0];
  const dom = new JSDOM(readFileSync(join(ROOT, file), "utf8"), {
    url: BASE + page, runScripts: "dangerously", resources: "usable", pretendToBeVisual: true,
    beforeParse(window) {
      window.AbortSignal = globalThis.AbortSignal;
      window.IntersectionObserver = class { constructor() {} observe() {} unobserve() {} disconnect() {} };
      window.fetch = (url) => {
        const payload = JSON.stringify(apiBody(url));
        return Promise.resolve({ ok: true, status: 200, headers: { get: () => "application/json" },
          json: () => Promise.resolve(JSON.parse(payload)), text: () => Promise.resolve(payload) });
      };
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      window.scrollTo = () => {};
      window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
      window.cancelAnimationFrame = (id) => clearTimeout(id);
      window.HTMLElement.prototype.scrollTo = function () {};
      if (seedWish !== undefined) {
        try { window.localStorage.setItem("jaura_wish", seedWish); } catch (e) {}
      }
    },
  });
  await new Promise((r) => setTimeout(r, 2200));
  return dom;
}
let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  ->  " + detail : ""));
  if (!ok) failures += 1;
}

/* Home with a STALE wishlist id (product deleted) — the phantom "1" case */
{
  const dom = await boot("index.html", JSON.stringify(["ghost-deleted-id"]));
  const doc = dom.window.document, JA = dom.window.eval("JA");
  const tag = doc.querySelector(".hero-brown__tag");
  check("home: Best sellers See-all tag rendered in the hero", !!tag && /best sellers/i.test(tag.textContent) && (tag.getAttribute("href") || "").includes("bestsellers.html"), tag && tag.textContent + " -> " + tag.getAttribute("href"));
  check("home: no separate best-seller stack section below the hero", !doc.querySelector("[data-best-stack]") && !doc.querySelector(".home-promo"));
  check("home: hero wall rendered photo links", doc.querySelectorAll(".hero-wall-item").length >= 1,
    doc.querySelectorAll(".hero-wall-item").length + " photo(s)");
  const homeRibbons = doc.querySelectorAll(".ja-waves .ja-wave-a, .ja-waves .ja-wave-b, .ja-waves .ja-wave-c");
  check("home: three silk wave ribbons mounted", homeRibbons.length === 3,
    homeRibbons.length + " ribbon(s)");
  const badge = doc.querySelector("[data-wish-count]");
  check("home: stale wishlist id shows NO phantom badge (hidden, count 0)",
    !!badge && badge.hidden === true && String(badge.textContent).trim() === "0",
    badge ? ("hidden=" + badge.hidden + " text=" + badge.textContent) : "no badge");
  check("home: JA.wishCount() derives 0 from verified state", JA && JA.wishCount() === 0,
    JA ? String(JA.wishCount()) : "no JA");
  const cartBadge = doc.querySelector("[data-cart-count]");
  check("home: empty cart badge hidden", !!cartBadge && cartBadge.hidden === true);
  // Real wish on a live product -> badge appears with the true count.
  JA.toggleWish("jau-001");
  await new Promise((r) => setTimeout(r, 300));
  check("home: wishing a live product shows badge 1",
    badge.hidden === false && String(badge.textContent).trim() === "1" && JA.wishCount() === 1,
    "hidden=" + badge.hidden + " text=" + badge.textContent + " count=" + JA.wishCount());
  JA.toggleWish("jau-001");
  await new Promise((r) => setTimeout(r, 300));
  check("home: unwishing hides the badge again (no stuck 1)",
    badge.hidden === true && JA.wishCount() === 0);
  dom.window.close();
}

/* Malformed persisted wishlist (bare string "1") */
{
  const dom = await boot("index.html", JSON.stringify("1"));
  const doc = dom.window.document, JA = dom.window.eval("JA");
  const badge = doc.querySelector("[data-wish-count]");
  check("home: malformed stored wishlist reads as empty",
    JA && JA.wishCount() === 0 && badge && badge.hidden === true,
    JA ? "wishCount=" + JA.wishCount() : "no JA");
  dom.window.close();
}

/* Shop: no plaque, all categories present, active marked */
{
  const dom = await boot("shop.html?cat=household", JSON.stringify([]));
  const doc = dom.window.document;
  check("shop: no welcome plaque", !doc.querySelector("[data-shop-greeting]"));
  const pills = [...doc.querySelectorAll("[data-filters] .cat-pill")];
  const uniqueHrefs = new Set(pills.map((p) => p.getAttribute("href")));
  check("shop: ALL categories render at once (All + 2 stub categories)",
    uniqueHrefs.size === 3, [...uniqueHrefs].join(" | "));
  const handler = pills.find((p) => p.getAttribute("href") === "shop.html?cat=household");
  check("shop: active category marked is-on + aria-current",
    !!handler && handler.classList.contains("is-on") && handler.getAttribute("aria-current") === "true",
    handler ? handler.className + " aria=" + handler.getAttribute("aria-current") : "missing");
  const shopRibbons = doc.querySelectorAll(".ja-waves .ja-wave-a, .ja-waves .ja-wave-b, .ja-waves .ja-wave-c");
  check("shop: three silk wave ribbons mounted", shopRibbons.length === 3);
  dom.window.close();
}

server.close();
if (failures) { console.error("\n" + failures + " round6 DOM check(s) failed"); process.exit(1); }
console.log("\nROUND6 DOM CHECKS PASSED");
process.exit(0);
