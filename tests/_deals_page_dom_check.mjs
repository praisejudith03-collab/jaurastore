/* Public Deals DOM contract: catalogue bulk offers only. */
import { readFileSync, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const require = createRequire(import.meta.url);
let JSDOM = null;
for (const dir of [process.env.JA_JSDOM_DIR, join(ROOT, "node_modules"), join(process.cwd(), "node_modules")].filter(Boolean)) {
  try { ({ JSDOM } = require(join(dir.endsWith("node_modules") ? dir : join(dir, "node_modules"), "jsdom"))); break; } catch (e) {}
}
if (!JSDOM) {
  console.error("SKIP: jsdom is not installed (npm install jsdom, or set JA_JSDOM_DIR)");
  process.exit(3);
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".svg": "image/svg+xml" };
const server = createServer((req, res) => {
  const path = decodeURIComponent((req.url || "/").split("?")[0]);
  const file = normalize(join(ROOT, path === "/" ? "index.html" : path));
  if (!file.startsWith(ROOT) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); res.end("not found"); return; }
  res.writeHead(200, { "content-type": TYPES[file.slice(file.lastIndexOf(".")).toLowerCase()] || "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const BASE = "http://127.0.0.1:" + server.address().port + "/";
const PHOTO = "images/products/_placeholder.jpg";
const PRODUCTS = [
  { id: "jau-001", slug: "min-min-bag", name: "Min Min Bag", category: "bags", priceNgn: 17000, priceCfa: 7500, image: PHOTO, images: [PHOTO], stock_available: 4, stock_status: "in", online: true, bulkQty: 10, bulkPercent: 10 },
  { id: "jau-002", slug: "two-in-one-lipstick", name: "2 in 1 Lipstick", category: "beauty", priceNgn: 2400, priceCfa: 1000, image: PHOTO, images: [PHOTO], stock_available: 9, stock_status: "in", online: true },
  { id: "jau-003", slug: "sold-out-tee", name: "Sold out tee", category: "clothing", priceNgn: 8000, priceCfa: 3500, image: PHOTO, images: [PHOTO], stock_available: 0, stock_status: "out", online: true, bulkQty: 15, bulkPercent: 12 },
];
const CATALOG = { ok: true, products: PRODUCTS, meta: { count: 3 }, categories: [] };
const SITE = { ok: true, site: { cfaRate: 0.44, store_active: true, promosEnabled: true } };
const BULK = [
  { id: "jau-001", variant: "", name: "Min Min Bag", qty: 10, minQty: 11, percent: 10, autoLabel: "11+ pcs → 10% off", label: "11+ pcs → 10% off", pinned: true },
  { id: "jau-003", variant: "Cocoa", name: "Sold out tee", qty: 15, minQty: 16, percent: 12, autoLabel: "16+ pcs → 12% off", label: "Wholesale — 16+ pcs", pinned: false },
];
function payload(items) {
  return { ok: true, activeCount: items.length, campaigns: [], empty: { title: "No active discounts", message: "Thank you for shopping with us — no active discounts right now", ctaLabel: "Browse All Products", ctaHref: "shop.html" }, bulk: { heading: "Bulk Discounts", autoCount: items.length, items } };
}
function apiBody(url, deals, options = {}) {
  const u = String(url);
  if (u.includes("api/deals")) return deals;
  if (u.includes("api/catalog")) return options.catalog || CATALOG;
  if (u.includes("api/categories")) return { ok: true, categories: [] };
  if (u.includes("api/site")) return options.site || SITE;
  if (u.includes("api/realtime-config")) return { ok: true, enabled: false };
  if (u.includes("api/most-viewed")) return { ok: true, items: [] };
  if (u.includes("api/config")) return { ok: true, csrf: "x" };
  if (u.includes("api/cart")) return { ok: true, items: [], count: 0, subtotal: 0 };
  return { ok: true };
}
async function boot(deals, options = {}) {
  const dom = new JSDOM(readFileSync(join(ROOT, "deals.html"), "utf8"), {
    url: BASE + "deals.html", runScripts: "dangerously", resources: "usable", pretendToBeVisual: true,
    beforeParse(window) {
      window.AbortSignal = globalThis.AbortSignal;
      window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
      window.fetch = (url) => {
        const body = JSON.stringify(apiBody(url, deals, options));
        return Promise.resolve({ ok: true, status: 200, headers: { get: () => "application/json" }, json: () => Promise.resolve(JSON.parse(body)), text: () => Promise.resolve(body) });
      };
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      window.scrollTo = () => {};
      window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
      window.cancelAnimationFrame = (id) => clearTimeout(id);
    },
  });
  for (let i = 0; i < 80 && !dom.window.JA_DEALS; i += 1) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 450));
  return dom;
}
let failures = 0;
function check(name, ok, detail = "") { console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  ->  " + detail : "")); if (!ok) failures += 1; }

{
  const dom = await boot(payload([]));
  const doc = dom.window.document;
  check("empty: a warm empty state is shown", !!doc.querySelector(".deals-empty-card"));
  check("empty: no campaign card or countdown is rendered", !doc.querySelector(".deal-card, [data-deal-countdown], .deal-count"));
  check("empty: no seasonal header or gift rail is rendered", !doc.querySelector("[data-deals-season], [data-deals-shelf]"));
  check("empty: the shop CTA remains available", !!doc.querySelector(".deals-empty-card a[href='shop.html']"));
  dom.window.close();
}
{
  const dom = await boot(payload(BULK));
  const doc = dom.window.document;
  const rows = doc.querySelectorAll(".bulk-row");
  check("live: each catalogue rule gets one row", rows.length === 2, String(rows.length));
  check("live: exact product thresholds are preserved", /11\+ pcs → 10% off/.test(doc.body.textContent) && /16\+ pcs/.test(doc.body.textContent));
  check("live: sold-out rows cannot be added", doc.querySelectorAll(".bulk-row__add[disabled]").length === 1);
  check("live: in-stock rows can be added", doc.querySelectorAll(".bulk-row__add:not([disabled])").length === 1);
  check("live: no campaign rail, countdown, occasion chips, or seasonal trim", !doc.querySelector(".deal-rail, [data-deal-countdown], [data-deals-chips], [data-deals-season]"));
  const price = doc.querySelector(".bulk-row__price");
  check("currency: Naira view does not mix CFA", price && /₦/.test(price.textContent) && !/CFA/.test(price.textContent), price && price.textContent);
  dom.window.eval("JA.setCurrency('CFA')");
  await new Promise((r) => setTimeout(r, 100));
  const cfaPrice = doc.querySelector(".bulk-row__price");
  check("currency: CFA view does not mix Naira", cfaPrice && /CFA/.test(cfaPrice.textContent) && !/₦/.test(cfaPrice.textContent), cfaPrice && cfaPrice.textContent);
  const css = readFileSync(join(ROOT, "css", "atelier.css"), "utf8");
  check("layout: the Deals grid has a two-column phone rule", /deals-bulk__list[\s\S]*?repeat\(2, minmax\(0, 1fr\)\)/.test(css));
  const logo = doc.querySelector("header .logo img");
  check("brand: the pinned header emblem is used", !!logo && /logo-emblem\.png/.test(logo.getAttribute("src") || "") && logo.hasAttribute("data-brand-fixed"));
  const dockLinks = Array.from(doc.querySelectorAll(".dock a")).map((a) => a.getAttribute("href"));
  check("nav: Deals sits right after Home in the dock", dockLinks[0] === "index.html" && dockLinks[1] === "deals.html", dockLinks.join(" "));
  check("nav: the cart count badge and search survived", !!doc.querySelector("[data-cart-count]") && !!doc.querySelector("[data-open-search]"));
  dom.window.close();
}
{
  // A CFA-native row has no Naira base price. Before the live rate arrives its
  // reverse conversion is unavailable; that pending state must not become ₦0.
  const cfaOnly = { ...PRODUCTS[0], id: "cfa-only", name: "CFA only", priceNgn: 0, priceCfa: 4500 };
  const cfaRule = { ...BULK[0], id: "cfa-only", name: "CFA only" };
  const dom = await boot(payload([cfaRule]), {
    catalog: { ...CATALOG, products: [cfaOnly], meta: { count: 1 } },
    site: { ...SITE, site: { ...SITE.site, cfaRate: 0 } },
  });
  const doc = dom.window.document;
  const pending = doc.querySelector(".bulk-row__price");
  check("currency: an unavailable CFA-to-Naira conversion is not a zero price", pending && /Price on request/.test(pending.textContent) && !/₦0/.test(pending.textContent), pending && pending.textContent);
  dom.window.eval("JA.applySiteConfig({ cfaRate: 0.44, store_active: true })");
  await new Promise((r) => setTimeout(r, 100));
  const converted = doc.querySelector(".bulk-row__price");
  check("currency: a late live FX rate repaints CFA-native deals", converted && /₦[1-9]/.test(converted.textContent) && !/₦0/.test(converted.textContent), converted && converted.textContent);
  dom.window.eval("JA.setCurrency('CFA')");
  await new Promise((r) => setTimeout(r, 100));
  const native = doc.querySelector(".bulk-row__price");
  check("currency: the same row keeps its native CFA price", native && /4,500 CFA/.test(native.textContent), native && native.textContent);
  dom.window.close();
}
server.close();
if (failures) { console.error(`\n${failures} Deals page contract(s) broke`); process.exit(1); }
console.log("\nDEALS PAGE DOM CHECKS PASSED");
process.exit(0);
