// Admin "Deals & Campaigns" desk — real page, real scripts, stubbed network.
//
// Proves the two Round-2 surfaces the owner actually clicks through:
//
//   * the automatic bulk scan is listed in the admin desk, one row per product
//     with its OWN tier, and Pin / Exclude / custom label save through
//     POST api/admin/deals/bulk, repainting from the server's answer;
//   * the Season Preset Vault renders all twelve seasons plus the custom
//     label / accent / decor-image fields, and the custom fields only appear
//     when "Custom occasion" is picked.
//
// Run with:  node tests/_admin_deals_desk_check.mjs   (needs jsdom)
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, normalize } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const HERE = new URL(".", import.meta.url).pathname;
const JSDOM_DIR = process.env.JA_JSDOM_DIR || "/tmp/ja-jsdom";
let JSDOM;
try {
  ({ JSDOM } = require(join(JSDOM_DIR, "node_modules", "jsdom")));
} catch (e) {
  try {
    ({ JSDOM } = require("jsdom"));
  } catch (err) {
    console.log("SKIP: jsdom is not installed (npm install jsdom, or set JA_JSDOM_DIR)");
    process.exit(0);
  }
}

let failures = 0;
function check(name, ok, detail = "") {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  ->  " + detail : ""));
  if (!ok) failures++;
}

const TYPES = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".jpg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".svg": "image/svg+xml",
};
const server = createServer((req, res) => {
  const url = decodeURIComponent((req.url || "/").split("?")[0]);
  const file = normalize(join(ROOT, url === "/" ? "index.html" : url));
  try {
    const body = readFileSync(file);
    const ext = file.slice(file.lastIndexOf("."));
    res.writeHead(200, { "content-type": TYPES[ext] || "application/octet-stream" });
    res.end(body);
  } catch (e) {
    res.writeHead(404);
    res.end("not found");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = "http://127.0.0.1:" + server.address().port + "/";

const IMG = "images/products/_placeholder.jpg";
const CATALOG = {
  ok: true,
  products: [
    { id: "jau-001", slug: "mini-bag", name: "Mini Milk Bag", category: "bags",
      priceNgn: 17000, image: IMG, images: [IMG], stock_available: 20,
      stock_status: "in", online: true, bulkQty: 10, bulkPercent: 10 },
    { id: "jau-003", slug: "sold-out-tee", name: "Sold Out Tee", category: "bags",
      priceNgn: 9000, image: IMG, images: [IMG], stock_available: 0,
      stock_status: "out", online: true, bulkQty: 15, bulkPercent: 12,
      variants: [{ name: "Cocoa", stock_available: 0, bulkQty: 20, bulkPercent: 15 }] },
  ],
  meta: { count: 2, publishedCount: 2 },
};

const BULK_ITEMS = [
  { id: "jau-001", variant: "", name: "Mini Milk Bag", qty: 10, minQty: 11, percent: 10,
    autoLabel: "11+ pcs → 10% off", label: "11+ pcs → 10% off", customLabel: false, pinned: false },
  { id: "jau-003", variant: "Cocoa", name: "Sold Out Tee", qty: 20, minQty: 21, percent: 15,
    autoLabel: "21+ pcs → 15% off", label: "21+ pcs → 15% off", customLabel: false, pinned: false },
];

function adminPayload(overrides = {}) {
  // The real route rescans the catalogue and re-applies the overrides before
  // answering, so the stub must do the same or the repaint proves nothing.
  const items = BULK_ITEMS.map((row) => {
    const ov = overrides[row.id] || {};
    return { ...row, pinned: !!ov.pinned,
             label: ov.label || row.autoLabel, customLabel: !!ov.label };
  }).filter((row) => !(overrides[row.id] || {}).excluded);
  return {
    ok: true, activeCount: 0, campaigns: [],
    empty: { title: "Gift", message: "none", ctaLabel: "Browse", ctaHref: "shop.html" },
    fallback: { bulk: [], gifts: [] },
    bulk: { heading: "Bulk Discounts", autoCount: items.length, items },
    bulkOverrides: overrides,
    season: { id: "christmas_new_year", label: "Christmas & New Year",
              accent: "#D4AF6A", image: "", on: true },
    presets: {
      types: [{ id: "bulk", label: "Bulk Discounts" }, { id: "midnight_sale", label: "Midnight Sale" },
              { id: "flash_sale", label: "Flash Sale" }, { id: "bogo", label: "Buy One, Get One" }],
      occasions: ["Gifting"],
      countdownModes: ["off", "datetime", "midnight"],
      countdownTypes: ["flash_sale", "midnight_sale", "bogo"],
      durations: [{ id: "24h", label: "24 hours" }, { id: "open", label: "Open-ended" }],
      seasons: [{ id: "off", label: "Off" }, { id: "christmas_new_year", label: "Christmas & New Year" }],
    },
  };
}

const posted = [];
let bulkOverrides = {};

function apiBody(url) {
  const u = String(url);
  if (u.includes("api/admin/session")) return { ok: true, authenticated: true, email: "owner@example.com", csrf: "csrf-token" };
  if (u.includes("api/admin/deals/bulk")) return { ok: true, ...adminPayload(bulkOverrides) };
  if (u.includes("api/admin/deals")) return adminPayload(bulkOverrides);
  if (u.includes("api/admin/growth")) return { ok: true, settings: { seasonalDecor: "christmas_new_year",
    seasonalCustom: { label: "", accent: "#D4AF6A", image: "" }, cfaRate: 0.44, promosEnabled: 1, referralEnabled: 1 },
    cfaRate: 0.44 };
  if (u.includes("api/admin/needs-attention")) return { ok: true, items: [] };
  if (u.includes("api/admin/live")) return { ok: true, visitors: 0, events: [] };
  if (u.includes("api/catalog")) return CATALOG;
  if (u.includes("api/categories")) return { ok: true, categories: [{ id: "bags", name: "Bags", image: IMG, hidden: false }] };
  if (u.includes("api/site")) return { ok: true, site: { cfaRate: 0.44, store_active: true, seasonalDecor: "christmas_new_year" } };
  if (u.includes("api/config")) return { ok: true, csrf: "csrf-token" };
  if (u.includes("api/cart")) return { ok: true, items: [], count: 0, subtotal: 0 };
  if (u.includes("api/realtime-config")) return { ok: true, enabled: false };
  if (u.includes("api/most-viewed")) return { ok: true, items: [] };
  return { ok: true };
}

function boot(query) {
  return new JSDOM(readFileSync(join(ROOT, "admin.html"), "utf8"), {
  url: BASE + query,
  runScripts: "dangerously",
  resources: "usable",
  pretendToBeVisual: true,
  beforeParse(window) {
    window.AbortSignal = globalThis.AbortSignal;
    window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
    window.scrollTo = () => {};
    window.fetch = (url, opts = {}) => {
      if (opts && String(opts.method || "GET").toUpperCase() === "POST") {
        let sent = {};
        try { sent = JSON.parse(opts.body || "{}"); } catch (e) {}
        posted.push({ url: String(url), body: sent });
        if (String(url).includes("api/admin/deals/bulk") && sent.id) {
          bulkOverrides = { ...bulkOverrides, [sent.id]: { pinned: !!sent.pinned, excluded: !!sent.excluded, label: sent.label || "" } };
        }
      }
      // Answer AFTER recording the post, so the repaint sees the saved state.
      const payload = JSON.stringify(apiBody(url));
      return Promise.resolve({
        ok: true, status: 200,
        headers: { get: () => "application/json" },
        json: () => Promise.resolve(JSON.parse(payload)),
        text: () => Promise.resolve(payload),
      });
    };
  },
  });
}

const dom = boot("admin.html?tab=deals");
await new Promise((r) => setTimeout(r, 3000));
const doc = dom.window.document;

/* --------------------------------------------- 1. the automatic bulk scan */
const host = doc.querySelector("[data-deal-bulk-list]");
check("bulk: the scan panel is on the Deals desk", !!host);
const rows = doc.querySelectorAll("[data-deal-bulk-list] .deal-bulk-row");
check("bulk: each scanned product gets a row", rows.length === 2, rows.length + " row(s)");
const text = host ? host.textContent : "";
check("bulk: every row quotes that product's own tier",
  text.includes("11+ pcs → 10% off") && text.includes("21+ pcs → 15% off"), text.slice(0, 120));
check("bulk: a variant tier is named", text.includes("Cocoa"));
check("bulk: each row offers Pin, Exclude and a label",
  doc.querySelectorAll("[data-bulk-pin]").length === 2
  && doc.querySelectorAll("[data-bulk-exclude]").length === 2
  && doc.querySelectorAll("[data-bulk-label]").length === 2);
check("bulk: the copy explains the scan is automatic",
  (doc.querySelector(".deal-bulk-admin") || {}).textContent.includes("already carrying its own tier rule"));

/* ---------------------------------------------------- pin a row -> POST */
const firstRow = doc.querySelector("[data-deal-bulk-row]") || rows[0];
if (firstRow) {
  const pin = firstRow.querySelector("[data-bulk-pin]");
  const label = firstRow.querySelector("[data-bulk-label]");
  const save = firstRow.querySelector("[data-bulk-save]");
  if (pin) pin.checked = true;
  if (label) label.value = "Wholesale — a dozen";
  if (save) save.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));
}
const overridePost = posted.find((p) => p.url.includes("api/admin/deals/bulk"));
check("bulk: Save posts the override to the admin route", !!overridePost);
check("bulk: the post names the product and carries the pin + label",
  !!overridePost && overridePost.body.id === "jau-001" && overridePost.body.pinned === true
  && /Wholesale/.test(overridePost.body.label || ""),
  overridePost ? JSON.stringify(overridePost.body) : "no post");
check("bulk: the panel repainted from the server's answer, keeping the label",
  (doc.querySelector("[data-deal-bulk-list]") || {}).textContent.includes("Wholesale — a dozen"));

/* --------------------------------------------------- 2. the season vault */
const dom2 = boot("admin.html?tab=marketing");
await new Promise((r) => setTimeout(r, 3000));
const doc2 = dom2.window.document;
const picker = doc2.querySelector("select[name='seasonalDecor']");
check("season: the vault picker is in the settings form", !!picker);
const optionValues = picker ? Array.from(picker.querySelectorAll("option")).map((o) => o.value) : [];
check("season: all twelve seasons are offered", optionValues.length === 12, optionValues.join(","));
check("season: Off (clean baseline) is first", optionValues[0] === "off");
check("season: Custom occasion is last", optionValues[optionValues.length - 1] === "custom");
const customBox = doc2.querySelector("[data-season-custom]");
check("season: the custom fields exist",
  !!doc2.querySelector("input[name='seasonCustomLabel']")
  && !!doc2.querySelector("input[name='seasonCustomAccent']")
  && !!doc2.querySelector("input[name='seasonCustomImage']"));
check("season: the custom fields stay hidden for a named season", !!(customBox && customBox.hidden));
if (picker) {
  picker.value = "custom";
  picker.dispatchEvent(new dom2.window.Event("change", { bubbles: true }));
}
check("season: picking Custom occasion reveals them", !!(customBox && customBox.hidden === false));

console.log("");
if (failures) {
  console.log(failures + " admin deals-desk contract(s) broke");
  dom.window.close();
  dom2.window.close();
  server.close();
  process.exit(1);
}
console.log("ADMIN DEALS DESK CHECKS PASSED");
dom.window.close();
dom2.window.close();
server.close();
process.exit(0);
