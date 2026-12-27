/* The product page and the seasonal preset, booted in a real DOM.
 *
 * tests/test_pdp_gallery_and_seasonal.py proves the shipped strings; this
 * check proves the BEHAVIOUR on the two pages the owner named on 2026-12-27:
 *
 *   PDP      - ten photos render as ten stacked frames (one visible), the
 *              thumbnail strip matches them one-for-one, the primary action
 *              reads "Add to Cart — <live price>", the brass "Buy It Now"
 *              button exists beside the heart (and the shuffle icon does
 *              not), every variant pill carries a swatch dot, sold-out
 *              variants are struck and aria-disabled, and the category is a
 *              link to the shop filtered by that category;
 *   SEASONAL - with `seasonalDecor: "christmas_new_year"` the home hero gains
 *              pine framing + a swinging brass bell + clipped snow and the
 *              shop gains its suspended "Welcome to JauraStore" plaque, and
 *              with `"off"` every piece of that dressing is gone.
 *
 * Exit codes: 0 clean, 1 a contract broke, 3 jsdom missing (the pytest
 * wrapper skips locally and FAILS in CI, which installs jsdom).
 *
 * Run directly:  node tests/_pdp_seasonal_dom_check.mjs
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

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};
const server = createServer((req, res) => {
  const path = decodeURIComponent((req.url || "/").split("?")[0]);
  const file = normalize(join(ROOT, path === "/" ? "index.html" : path));
  try {
    const body = readFileSync(file);
    const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
    res.writeHead(200, { "content-type": TYPES[ext] || "application/octet-stream" });
    res.end(body);
  } catch (err) { res.writeHead(404); res.end("not found"); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const BASE = "http://127.0.0.1:" + server.address().port + "/";

/* --------------------------------------------------------------- fixtures */
const PHOTOS = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]
  .map((n) => `images/products/jau-001-${n}.jpg`);
const PRODUCT = {
  id: "jau-001", sku: "JAU001", slug: "beach-wear-set",
  name: "BEACH WEAR (4n1) Set", category: "beauty",
  priceNgn: 17000, compareNgn: 22000, priceCfa: 0,
  image: PHOTOS[0], images: PHOTOS,
  stock_available: 40, stock_status: "in", online: true,
  description: "A four in one set", badge: "bestseller", featured: true,
  options: [{
    title: "Colour & Size",
    values: ["Black / L", "Black / M", "Black / S", "Pink / L",
             "Pink / M", "White / L", "White / M", "White / S"],
  }],
  // the server's availability map: two combinations are sold out
  optionStockStatus: { "Black / S": 0, "White / S": 0 },
};
const CATALOG = { ok: true, products: [PRODUCT], meta: { count: 1, publishedCount: 1, hiddenCount: 0 }, homepageFeatured: {} };
const CATEGORIES = { ok: true, categories: [{ id: "beauty", name: "Beauty & Personal Care", image: PHOTOS[0], hidden: false }] };

function apiBody(url, decor) {
  const u = String(url);
  if (u.includes("api/catalog")) return CATALOG;
  if (u.includes("api/categories")) return CATEGORIES;
  if (u.includes("api/site")) {
    return { ok: true, site: { cfaRate: 0.44, store_active: true, seasonalDecor: decor } };
  }
  if (u.includes("api/config")) return { ok: true, csrf: "x", env: "production" };
  if (u.includes("api/realtime-config")) return { ok: true, enabled: false };
  if (u.includes("api/most-viewed")) return { ok: true, items: [{ productId: "jau-001" }] };
  if (u.includes("api/cart")) return { ok: true, items: [], count: 0, subtotal: 0 };
  if (u.includes("api/reviews")) return { ok: true, reviews: [] };
  if (u.includes("api/deals")) {
    return { ok: true, activeCount: 0, campaigns: [], empty: {}, fallback: { bulk: [], gifts: [] }, presets: { types: [], occasions: [] } };
  }
  return { ok: true };
}

async function boot(page, decor) {
  const file = page.split("?")[0];
  const dom = new JSDOM(readFileSync(join(ROOT, file), "utf8"), {
    url: BASE + page,
    runScripts: "dangerously",
    resources: "usable",
    pretendToBeVisual: true,
    beforeParse(window) {
      window.AbortSignal = globalThis.AbortSignal;
      window.IntersectionObserver = class {
        constructor(cb) { this.cb = cb; }
        observe() {} unobserve() {} disconnect() {}
      };
      window.fetch = (url) => {
        const payload = JSON.stringify(apiBody(url, decor));
        return Promise.resolve({
          ok: true, status: 200,
          headers: { get: () => "application/json" },
          json: () => Promise.resolve(JSON.parse(payload)),
          text: () => Promise.resolve(payload),
        });
      };
      window.matchMedia = () => ({
        matches: false, addEventListener() {}, removeEventListener() {},
        addListener() {}, removeListener() {},
      });
      window.scrollTo = () => {};
      window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
      window.cancelAnimationFrame = (id) => clearTimeout(id);
      window.HTMLElement.prototype.scrollTo = function scrollTo() {};
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 1800));
  return dom;
}

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  ->  " + detail : ""));
  if (!ok) failures += 1;
}

/* ------------------------------------------------------------- the PDP */
{
  const dom = await boot("product.html?id=jau-001", "christmas_new_year");
  const doc = dom.window.document;
  const q = (sel) => doc.querySelectorAll(sel);
  check("pdp: ten photos render ten frames", q("[data-gal-slide]").length === 10,
    q("[data-gal-slide]").length + " frame(s)");
  check("pdp: exactly one frame is visible", q(".pdp-slide.is-on").length === 1);
  check("pdp: the thumbnail strip matches the gallery one-for-one",
    q(".pdp-thumb").length === q("[data-gal-slide]").length,
    q(".pdp-thumb").length + " thumb(s)");
  check("pdp: the open frame runs the Ken Burns drift", q(".pdp-slide.is-on.is-kb").length === 1);
  const label = (doc.querySelector("[data-buy-label]") || {}).textContent || "";
  check("pdp: the primary CTA carries the live price",
    /^Add to Cart — /.test(label) && /17,000/.test(label), label);
  check("pdp: the brass Buy It Now button is present", !!doc.querySelector("[data-buy-now]"));
  check("pdp: the heart sits in the action row, not a shuffle",
    !!doc.querySelector(".pdp-actions [data-wish]") && !doc.querySelector("[data-shuffle]"));
  check("pdp: every variant pill carries a swatch dot",
    q(".opt-dot").length === q(".opt-chip").length,
    q(".opt-dot").length + "/" + q(".opt-chip").length);
  check("pdp: sold-out combinations are struck and aria-disabled",
    q(".opt-chip.is-oos").length === 2 && q(".opt-chip.is-oos[aria-disabled='true']").length === 2);
  const cat = doc.querySelector(".pdp-cat");
  check("pdp: the category is a link into the filtered shop",
    !!cat && /shop\.html\?cat=beauty/.test(cat.getAttribute("href") || ""),
    cat ? cat.getAttribute("href") : "missing");
  check("pdp: the title is the editorial serif element", !!doc.querySelector(".pdp-detail h1"));
  check("pdp: no visible SKU line is rendered",
    !/\bSKU\b/.test((doc.querySelector("[data-pdp]") || {}).textContent || ""));
  const priceHTML = (doc.querySelector(".pdp-detail .price") || {}).innerHTML || "";
  check("pdp: the compare-at price is a struck <s>", /<s>/.test(priceHTML), priceHTML.slice(0, 80));
  dom.window.close();
}

/* ------------------------------------------------- the seasonal preset ON */
{
  const dom = await boot("index.html", "christmas_new_year");
  const doc = dom.window.document;
  check("season: the preset class reaches <html>", doc.documentElement.classList.contains("has-season"));
  const hero = doc.querySelector(".home-hero-static");
  check("season: the hero takes the décor layer", !!(hero && hero.querySelector("[data-ja-season]")));
  check("season: pine framing on both sides", doc.querySelectorAll(".home-hero-static .ja-pine").length === 2);
  check("season: a brass bell hangs in the hero",
    doc.querySelectorAll(".home-hero-static .ja-bell__swing svg").length === 1);
  check("season: snow is clipped inside the hero",
    doc.querySelectorAll(".home-hero-static .ja-snow i").length >= 12,
    doc.querySelectorAll(".home-hero-static .ja-snow i").length + " flake(s)");
  check("season: the welcome copy still renders above the décor", !!hero.querySelector(".wrap .serif-title"));
  dom.window.close();
}

/* -------------------------------------------------- the seasonal preset OFF */
{
  const dom = await boot("index.html", "off");
  const doc = dom.window.document;
  check("season off: no preset class", !doc.documentElement.classList.contains("has-season"));
  check("season off: no décor nodes anywhere", doc.querySelectorAll("[data-ja-season]").length === 0);
  dom.window.close();
}

/* ------------------------------------------- the shop's suspended plaque */
{
  const dom = await boot("shop.html", "christmas_new_year");
  const doc = dom.window.document;
  const plaque = doc.querySelector("[data-shop-greeting]");
  check("shop: the welcome plaque is the suspended boutique sign", !!plaque);
  check("shop: it reads Welcome to JauraStore",
    /Welcome to JauraStore/.test((doc.querySelector(".shop-greeting__text") || {}).textContent || ""));
  check("shop: it hangs from two champagne-gold chains",
    doc.querySelectorAll(".shop-greeting__chain").length === 2);
  check("shop: the seasonal ribbon, bell and snow are present under the preset",
    doc.querySelectorAll(".shop-greeting__silk").length === 1
    && doc.querySelectorAll(".shop-greeting__bell").length === 1
    && doc.querySelectorAll(".shop-greeting__snow i").length >= 8);
  const cards = doc.querySelectorAll("[data-shop-grid] .card");
  const linked = doc.querySelectorAll("[data-shop-grid] .card-media[href*='/products/']");
  check("shop: every product image links to its PDP", cards.length > 0 && linked.length === cards.length,
    linked.length + "/" + cards.length);
  dom.window.close();
}
{
  const dom = await boot("shop.html", "off");
  const doc = dom.window.document;
  check("shop off: the seasonal trimming is gone", !doc.documentElement.classList.contains("has-season"));
  check("shop off: the house plaque itself stays", !!doc.querySelector("[data-shop-greeting]"));
  dom.window.close();
}

server.close();
if (failures) {
  console.error("\n" + failures + " product-page / seasonal contract(s) broke");
  process.exit(1);
}
console.log("\nPDP + SEASONAL DOM CHECKS PASSED");
process.exit(0);
