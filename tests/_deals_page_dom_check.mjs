/* The /deals page in a real DOM: the shopper-facing deals shelf actually runs.
 *
 * tests/test_deals_engine.py proves the engine and the shipped strings; this
 * check proves the PAGE: the real deals.html + js/store.js + js/deals.js boot
 * against a stubbed API in jsdom and must produce
 *
 *   1. COLD / EMPTY   - a warm empty card carrying the owner's exact line
 *                       ("Thank you for shopping with us - no active deals
 *                       right now") plus a compact, NON-DUPLICATE fallback
 *                       shelf of bulk/tiered items and seasonal gift picks,
 *                       each with the "Add to Cart" action every card has;
 *   2. LIVE           - one campaign renders its stacked sheet, occasion
 *                       badges, tiered rows, countdown cells and its product
 *                       rail, with per-product links and stock-aware states;
 *   3. NAVIGATION     - "Deals" is in the slide-out menu and the dock (right
 *                       after Home), with the custom JauraStore emblem, while
 *                       the cart count badge and search stay intact.
 *
 * Exit codes: 0 clean, 1 a contract broke, 3 jsdom missing (the pytest
 * wrapper skips locally and FAILS in CI, which installs jsdom).
 *
 * Run directly:  node tests/_deals_page_dom_check.mjs
 */
import { readFileSync, existsSync, statSync } from "node:fs";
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
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

const server = createServer((req, res) => {
  const path = decodeURIComponent((req.url || "/").split("?")[0]);
  const file = normalize(join(ROOT, path === "/" ? "index.html" : path));
  if (!file.startsWith(ROOT) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404); res.end("not found"); return;
  }
  const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
  res.writeHead(200, { "content-type": TYPES[ext] || "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const BASE = "http://127.0.0.1:" + server.address().port + "/";

/* --------------------------------------------------------------- fixtures */
const PHOTO = "images/products/_placeholder.jpg";
const PRODUCTS = [
  {
    id: "jau-001", sku: "JAU001", slug: "min-min-bag", name: "Min Min Bag",
    category: "bags", priceNgn: 17000, compareNgn: 22000, priceCfa: 0,
    image: PHOTO, images: [PHOTO], stock_available: 4, stock_status: "in",
    online: true, badge: "bestseller", featured: true,
    bulkQty: 15, bulkPercent: 10,
  },
  {
    id: "jau-002", sku: "JAU002", slug: "two-in-one-lipstick", name: "2 in 1 Lipstick",
    category: "beauty", priceNgn: 2400, compareNgn: 3000, priceCfa: 0,
    image: PHOTO, images: [PHOTO], stock_available: 9, stock_status: "in",
    online: true, badge: "", featured: true,
  },
  {
    id: "jau-003", sku: "JAU003", slug: "sold-out-tee", name: "Sold out tee",
    category: "clothing", priceNgn: 8000, priceCfa: 0,
    image: PHOTO, images: [PHOTO], stock_available: 0, stock_status: "out",
    online: true, badge: "",
  },
];

const CATALOG = {
  ok: true, products: PRODUCTS,
  meta: { count: PRODUCTS.length, publishedCount: PRODUCTS.length, hiddenCount: 0 },
  homepageFeatured: {},
};
const CATEGORIES = {
  ok: true,
  categories: [
    { id: "bags", name: "Bags", image: PHOTO, hidden: false },
    { id: "beauty", name: "Beauty", image: PHOTO, hidden: false },
    { id: "clothing", name: "Clothing", image: PHOTO, hidden: false },
  ],
};
const SITE = {
  ok: true,
  site: {
    cfaRate: 0.44, store_active: true, referralEnabled: false, promosEnabled: false,
    bulkDiscountTiers: [{ qty: 15, percent: 10 }],
    minimumOrderEnabled: false, minOrderCfa: 0, minOrderNgn: 0,
    customer_care: {
      phone_primary: "+229 68 95 31 10", phone_secondary: "+234 916 167 0236",
      email: "jaurastore@gmail.com", business_contact_info: "Cotonou, Bénin",
      support_hours: "Mon – Sat, 9am – 6pm", support_details: "We reply on WhatsApp.",
    },
  },
};

const EMPTY_COPY = "Thank you for shopping with us — no active deals right now";

const EMPTY_DEALS = {
  ok: true, activeCount: 0, campaigns: [],
  empty: {
    title: "Gift a little joy",
    message: EMPTY_COPY,
    ctaLabel: "Browse All Products",
    ctaHref: "shop.html",
  },
  fallback: {
    bulk: [{ id: "jau-001", qty: 15, percent: 10 }],
    gifts: ["jau-002", "jau-003"],
  },
  bulk: { heading: "Bulk Discounts", autoCount: 0, items: [] },
  season: { id: "off", label: "Off", accent: "#D4AF6A", image: "", on: false },
  presets: {
    types: [{ id: "flash", label: "Flash Sale" }],
    occasions: ["New Year", "Valentine", "Gifting"],
    countdownModes: ["off", "datetime", "midnight"],
    countdownTypes: ["flash_sale", "midnight_sale", "bogo"],
    durations: [{ id: "24h", label: "24 hours" }, { id: "7d", label: "7 days" }],
    seasons: [{ id: "off", label: "Off" }, { id: "valentines", label: "Valentine's Day" }],
  },
};

const LIVE_DEALS = {
  ok: true, activeCount: 1,
  campaigns: [{
    id: "new-year-2027",
    title: "New Year Deals & Drops",
    subtitle: "Midnight & Combo Specials",
    occasion: "New Year",
    type: "combo", typeLabel: "Combo Deals",
    badge: "Best Seller",
    description: "Two live deals configured by the house.",
    image: "",
    productIds: ["jau-001", "jau-002"],
    percent: 10, code: "JAURA10",
    tiers: [{ qty: 15, percent: 10, label: "15+ pcs → 10% off" }],
    status: "live",
    season: "valentines",
    seasonLinked: true,
    headline: "Forty-eight hours, house prices softened",
    pitch: "Combo sets and midnight drops, while they last.",
    // The clock is OPT-IN: this campaign asked for it, so it renders.
    showCountdown: true,
    countdown: {
      mode: "datetime", show: true,
      target: new Date(Date.now() + 4 * 864e5).toISOString(),
      secondsLeft: 4 * 86400,
    },
    ctaLabel: "Browse All Products", ctaHref: "shop.html",
  }],
  /* Two products that already carry their OWN tier rule (thresholds 10 and
   * 15, which first pay out at 11 and 16 pieces). The
   * listing must echo each product's exact rule, never one house threshold. */
  bulk: {
    heading: "Bulk Discounts",
    autoCount: 2,
    items: [
      { id: "jau-001", variant: "", name: "Mini Milk Bag", qty: 10, minQty: 11, percent: 10,
        autoLabel: "11+ pcs → 10% off", label: "11+ pcs → 10% off", customLabel: false, pinned: true },
      { id: "jau-003", variant: "Cocoa", name: "Sold Out Tee", qty: 15, minQty: 16, percent: 12,
        autoLabel: "16+ pcs → 12% off", label: "Wholesale — 16+ pcs", customLabel: true, pinned: false },
    ],
  },
  season: { id: "valentines", label: "Valentine's Day", accent: "#D4AF6A", image: "", on: true },
  empty: EMPTY_DEALS.empty,
  fallback: EMPTY_DEALS.fallback,
  presets: EMPTY_DEALS.presets,
};

function apiBody(url, deals) {
  const u = String(url);
  if (u.includes("api/deals")) return deals;
  if (u.includes("api/catalog")) return CATALOG;
  if (u.includes("api/categories")) return CATEGORIES;
  if (u.includes("api/site")) return SITE;
  if (u.includes("api/realtime-config")) return { ok: true, enabled: false };
  if (u.includes("api/most-viewed")) return { ok: true, items: [{ productId: "jau-001" }] };
  if (u.includes("api/config")) return { ok: true, csrf: "x", env: "production" };
  if (u.includes("api/cart")) return { ok: true, items: [], count: 0, subtotal: 0 };
  return { ok: true };
}

async function boot(deals) {
  const dom = new JSDOM(readFileSync(join(ROOT, "deals.html"), "utf8"), {
    url: BASE + "deals.html",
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
        const payload = JSON.stringify(apiBody(url, deals));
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
    },
  });
  const window = dom.window;
  for (let i = 0; i < 80 && !window.JA_DEALS; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 400));
  return dom;
}

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  ->  " + detail : ""));
  if (!ok) failures += 1;
}
const text = (doc) => String(doc.body ? doc.body.textContent : "").replace(/\s+/g, " ");

/* --------------------------------------------------------- 1. empty state */
{
  const dom = await boot(EMPTY_DEALS);
  const doc = dom.window.document;
  const body = text(doc);
  const card = doc.querySelector("[data-deals-stack] .deal-card");
  check("empty: a deal card is still on screen", !!card);
  check("empty: it is the warm empty card", !!doc.querySelector(".deal-card--empty"));
  check("empty: the owner's exact line is shown", body.includes(EMPTY_COPY));
  const shelf = doc.querySelector("[data-deals-shelf]");
  const rails = shelf ? shelf.querySelectorAll(".deals-shelf-rail") : [];
  check("empty: fallback shelf has both rails", rails.length >= 2, rails.length + " rail(s)");
  const shelfCards = shelf ? shelf.querySelectorAll(".card") : [];
  check("empty: shelf renders product cards", shelfCards.length >= 2, shelfCards.length + " card(s)");
  const hrefs = Array.from(shelfCards).map((n) => {
    const a = n.querySelector("a[href*='/products/']");
    return a ? a.getAttribute("href") : "";
  });
  check("empty: every shelf card links to a product page",
    hrefs.every((h) => h), hrefs.join(" "));
  check("empty: fallback shelf does not duplicate a row",
    new Set(hrefs).size === hrefs.length, hrefs.join(" "));
  // A sold-out pick keeps its explicit sold-out state: a card only offers
  // Add to Cart when the real stock count allows it, never a false add.
  const soldOut = Array.from(shelfCards).filter(
    (n) => /sold out|out of stock/i.test(n.textContent || "")).length;
  const addButtons = shelf ? Array.from(shelf.querySelectorAll("button")).filter(
    (b) => /add to cart/i.test(b.textContent || "")) : [];
  check("empty: every in-stock shelf card offers Add to Cart",
    addButtons.length === shelfCards.length - soldOut,
    addButtons.length + " button(s), " + soldOut + " sold-out card(s)");
  check("empty: the sold-out pick says so instead of a false add", soldOut === 1,
    soldOut + " sold-out card(s)");
  const cta = doc.querySelector("[data-deals-empty-cta], .deal-card--empty a[href='shop.html']");
  check("empty: the empty card links to the shop", !!cta);
  dom.window.close();
}

/* ------------------------------------------------------------ 2. live deal */
{
  const dom = await boot(LIVE_DEALS);
  const doc = dom.window.document;
  const body = text(doc);
  const cards = doc.querySelectorAll("[data-deals-stack] .deal-card");
  check("live: one campaign renders one card", cards.length === 1, cards.length + " card(s)");
  check("live: the campaign title is on the card", body.includes("New Year Deals & Drops"));
  check("live: the occasion badge is shown", body.includes("New Year"));
  check("live: the type badge is shown", body.includes("Combo Deals"));
  check("live: tiered bulk rows are rendered", body.includes("15+ pcs"));
  const tiles = doc.querySelectorAll("[data-deals-stack] .deal-product");
  check("live: the product rail renders both items", tiles.length === 2, tiles.length + " tile(s)");
  const links = Array.from(tiles).map((t) => t.querySelector("a[href]")).filter(Boolean)
    .map((a) => a.getAttribute("href"));
  check("live: every tile links to its product page",
    links.length === 2 && links.every((h) => /^\/products\/[a-z0-9-]/.test(h)), links.join(" "));
  const cd = doc.querySelector("[data-countdown], .deal-count");
  check("live: the countdown is rendered", !!cd);
  check("live: the countdown counts days/hours/min/sec",
    /Days/.test(body) && /Hours/.test(body) && /Mins/.test(body) && /Secs/.test(body));
  check("live: the badge wears the emerald skin", !!(cd && cd.classList.contains("deal-count--emerald")));
  check("live: the clock shows four tabular cells",
    (cd ? cd.querySelectorAll("[data-cd]").length : 0) === 4);
  check("live: the owner's headline is on the card",
    body.includes("Forty-eight hours, house prices softened"));
  check("live: the owner's pitch is on the card",
    body.includes("Combo sets and midnight drops"));
  check("live: a season-linked campaign wears the season chip",
    !!doc.querySelector("[data-deals-stack] .deal-badge--season"));

  /* ---- the automatic bulk scan, shown live on the same page */
  const bulkWrap = doc.querySelector("[data-deals-bulk]");
  check("live: the bulk section is on the page", !!bulkWrap);
  check("live: the bulk section is revealed when the scan finds rows", !!(bulkWrap && !bulkWrap.hidden));
  const bulkRows = doc.querySelectorAll(".bulk-row");
  check("live: every scanned product gets its own row", bulkRows.length === 2, bulkRows.length + " row(s)");
  const tierText = Array.from(doc.querySelectorAll(".bulk-row__tier")).map((n) => n.textContent.trim());
  check("live: each row states that product's own tier, never one fixed threshold",
    tierText[0] === "11+ pcs → 10% off" && /^Wholesale — 16\+ pcs/.test(tierText[1] || ""),
    tierText.join(" | "));
  check("live: the pinned row is marked",
    doc.querySelectorAll(".bulk-row.is-pinned").length === 1);
  const bulkAdd = doc.querySelector(".bulk-row .bulk-row__add");
  check("live: an in-stock bulk row can add to cart", !!(bulkAdd && !bulkAdd.disabled));
  check("live: a sold-out bulk row cannot be added",
    doc.querySelectorAll(".bulk-row .bulk-row__add[disabled]").length === 1);
  check("live: the bulk section never carries a countdown",
    !bulkWrap || !bulkWrap.querySelector("[data-countdown], .deal-count"));

  /* ---- the season trim the vault pushed down */
  const seasonWrap = doc.querySelector("[data-deals-season]");
  check("live: the /deals header carries the active season", !!(seasonWrap && !seasonWrap.hidden));
  check("live: the season header names the season",
    !!seasonWrap && seasonWrap.textContent.includes("Valentine's Day"));
  check("live: the CTA points at the shop", !!doc.querySelector("[data-deals-stack] a[href='shop.html']"));
  dom.window.close();
}

/* ------------------------------- 2b. no opt-in means no badge, ever */
{
  const quiet = JSON.parse(JSON.stringify(LIVE_DEALS));
  quiet.campaigns[0].showCountdown = false;
  quiet.campaigns[0].countdown.show = false;
  quiet.bulk = EMPTY_DEALS.bulk;
  quiet.season = EMPTY_DEALS.season;
  const dom = await boot(quiet);
  const doc = dom.window.document;
  const body = doc.body.textContent;
  check("opt-in: a live campaign without the toggle paints no clock",
    doc.querySelectorAll(".deal-count").length === 0);
  check("opt-in: no days/hours cells leak into the copy",
    !/\bDays\b/.test(body) && !/\bSecs\b/.test(body));
  check("opt-in: an empty scan keeps the bulk section out of the way",
    !!doc.querySelector("[data-deals-bulk]") && doc.querySelector("[data-deals-bulk]").hidden);
  check("opt-in: season off keeps the /deals header clean",
    !!doc.querySelector("[data-deals-season]") && doc.querySelector("[data-deals-season]").hidden);
  dom.window.close();
}

/* ------------------------------------------------- 3. navigation + chrome */
{
  const dom = await boot(EMPTY_DEALS);
  const doc = dom.window.document;
  const menuDeals = doc.querySelector(".au-menu a[href='deals.html']");
  check("nav: the menu carries Deals", !!menuDeals);
  check("nav: the menu Deals row has the custom emblem",
    !!(menuDeals && menuDeals.querySelector(".ja-deal-emblem svg")));
  const dockLinks = Array.from(doc.querySelectorAll(".dock a")).map((a) => a.getAttribute("href"));
  const home = dockLinks.indexOf("index.html");
  const deals = dockLinks.indexOf("deals.html");
  check("nav: the dock carries Deals", deals >= 0, dockLinks.join(" "));
  check("nav: Deals sits right after Home in the dock",
    home === 0 && deals === 1, "home=" + home + " deals=" + deals);
  check("nav: the cart count badge survived", !!doc.querySelector("[data-cart-count]"));
  check("nav: search survived", !!doc.querySelector("[data-search-open], [data-open-search]"));
  const brand = doc.querySelector("header .logo");
  const brandHasTagline = brand ? /tagline/i.test(brand.innerHTML) : true;
  check("nav: the centred logo carries no tagline clutter", !!brand && !brandHasTagline);
  const css = readFileSync(join(ROOT, "css", "atelier.css"), "utf8");
  check("theme: the deals sheet is in the warm palette",
    css.includes(".deal-card__sheet") && /--ja-terra|--ja-champagne/.test(css));
  check("theme: no purple/blue tokens leaked into the deals rules",
    !/(#7c3aed|#8b5cf6|#6366f1|#a855f7|purple|violet)/i.test(css.slice(css.indexOf("/* deals"))));
  dom.window.close();
}

server.close();
if (failures) {
  console.error("\n" + failures + " deals-page contract(s) broke");
  process.exit(1);
}
console.log("\nDEALS PAGE DOM CHECKS PASSED");
process.exit(0);
