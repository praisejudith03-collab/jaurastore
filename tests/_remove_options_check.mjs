/* "Remove all options" must leave a SIMPLE product behind - verified in a
 * real DOM with the shipped js/admin.js.
 *
 * The owner's report: tapping Remove (or clearing the option values) left the
 * variant rows on screen - the per-variant Stock inputs, the per-variant
 * Supplier URLs and the per-variant Base Prices - while the single Product
 * quantity box stayed locked, so a general stock number could not be typed.
 *
 * This check drives the real editor helpers in jsdom:
 *   1. the variant sections start rendered and the quantity box is locked;
 *   2. "Remove all options" empties #var-box (stock matrix, supplier URLs,
 *      prices, compare-at prices, SKUs, supplier costs) and UNLOCKS the
 *      single quantity box;
 *   3. the single "Remove" button and clearing the option values do the same;
 *   4. the save that follows carries NO options, empty variant maps, no
 *      colour list, the typed single stock number, and names every variant
 *      field in mergeFields so the server really persists the clear.
 *
 * Exit codes: 0 all checks pass, 1 a check failed, 3 jsdom missing.
 *
 * Run directly:  node tests/_remove_options_check.mjs
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

const source = readFileSync(join(ROOT, "js", "admin.js"), "utf8");
function section(startMark, endMark) {
  const start = source.indexOf(startMark);
  const end = source.indexOf(endMark, start);
  if (start < 0 || end < 0) throw new Error("missing editor section: " + startMark);
  return source.slice(start, end);
}
// The shipped editor, sliced the same way tests/test_admin_editor_cleanup.py
// slices it: media/option helpers, the option bindings, the form renderer and
// the real save path. Nothing is stubbed except the network and the desk
// navigation the save ends with.
const bundle = [
  section("function slugify(name) {", "function editorOptions(p) {"),
  section("function editorOptions(p) {", "function bindMedia()"),
  section("function bindOptions() {", "function productForm(p = {}) {"),
  section("function productForm(p = {}) {", "let prodPage = 1;"),
].join("\n");

const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

const product = {
  id: "p1", name: "Test bag", description: "Description", category: "bags",
  priceNgn: 10000, stock: 5, image: "https://img.example/a.jpg", sku: "JAU-TEST-1",
  images: ["https://img.example/a.jpg"],
  supplierSku: "https://supplier.example/main",
  colors: ["Red", "Blue"],
  options: [{ title: "Colour", type: "COLOR", values: ["Red", "Blue"] }],
  optionStock: { Red: 3, Blue: 2 },
  optionPrices: { "Colour: Red": 9500 },
  optionCompareAt: { "Colour: Red": 12000 },
  optionSupplierSku: {
    "Colour: Red": "https://supplier.example/red",
    "Colour: Blue": "https://supplier.example/blue",
  },
  optionSku: { "Colour: Red": "SKU-RED-1" },
  optionSupplierCost: { "Colour: Red": 4000 },
};

const dom = new JSDOM(
  '<!doctype html><html lang="en"><head></head><body></body></html>', {
    url: "http://127.0.0.1/admin.html",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
const w = dom.window;
const toasts = [];
const saves = [];
Object.assign(w, {
  JA: {
    escape,
    categories: () => [{ id: "bags", name: "Bags" }],
    CATEGORIES: [],
    asset: (url) => url,
    toast: (message) => toasts.push(String(message)),
    success: (message) => toasts.push(String(message)),
    toCfa: (ngn) => Math.ceil(((Number(ngn) || 0) * 0.6) / 50) * 50,
    product: (id) => (String(id) === "p1" ? product : null),
    upsertProduct: (payload) => {
      saves.push(JSON.parse(JSON.stringify(payload)));
      return Promise.resolve({ ok: true });
    },
  },
  dashCat: "bags",
  prodCatSel: "",
  editingId: "p1",
  // Desk navigation the save ends with; irrelevant to what is being checked.
  restoreProductsReturn: () => {},
  rememberProductsReturn: () => {},
  paintDesk: () => {},
});
// The sliced bundle declares its own top-level `let editingId` (js/admin.js
// line ~281), which shadows the window property set above: assign the real
// id to THAT binding, or refreshOptionChips() reads a null id, loads no row
// copy and never exercises the leftover-variant-data path this checks for.
w.eval(bundle + '\n;editingId = "p1";');

const results = [];
function check(name, ok, detail = "") {
  results.push([!!ok, name]);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  -> " + detail : ""));
}

const $ = (sel) => w.document.querySelector(sel);
const $$ = (sel) => [...w.document.querySelectorAll(sel)];
const variantCounts = () => ({
  stock: $$("#var-box [data-opt-stock]").length,
  supplier: $$("#var-box [data-opt-supplier]").length,
  price: $$("#var-box [data-opt-price]").length,
  compareAt: $$("#var-box [data-opt-compareat]").length,
  sku: $$("#var-box [data-opt-sku]").length,
  cost: $$("#var-box [data-opt-cost]").length,
});
const everyVariantSectionGone = () => Object.values(variantCounts()).every((n) => n === 0);
const qtyBox = () => w.document.getElementById("stock-qty");
const quantityEditable = () => {
  const box = qtyBox();
  return !!box && box.readOnly === false && !box.hasAttribute("readonly");
};

function openEditor() {
  w.document.body.innerHTML = w.productForm(product);
  const form = w.document.getElementById("prod-form");
  // The delegated dirty-field tracking paintDesk installs in the real desk.
  form.addEventListener("input", (e) => w.trackEditedField(e.target), true);
  form.addEventListener("change", (e) => w.trackEditedField(e.target), true);
  w.bindOptions();
  return form;
}
function expectCleared(label, { rowsGone = true } = {}) {
  const counts = variantCounts();
  check(label + ": the Stock by option matrix is gone", counts.stock === 0,
    JSON.stringify(counts));
  check(label + ": the per-variant Supplier URLs are gone", counts.supplier === 0);
  check(label + ": the per-variant Base Prices are gone",
    counts.price === 0 && counts.compareAt === 0);
  check(label + ": the per-variant SKUs and supplier costs are gone",
    counts.sku === 0 && counts.cost === 0);
  check(label + ": #var-box is empty",
    (w.document.getElementById("var-box").innerHTML || "").trim() === "");
  // Clearing the values leaves the (now valueless) row on screen; the Remove
  // buttons delete the row itself. Either way the product has ZERO options.
  const liveOptions = w.collectOptions(w.document.getElementById("opt-box"));
  check(label + ": zero options remain", liveOptions.length === 0,
    JSON.stringify(liveOptions));
  if (rowsGone) {
    check(label + ": no option rows remain",
      $$("#opt-box [data-opt-row]").length === 0);
  }
  check(label + ": the single quantity box is unlocked and typeable",
    quantityEditable());
}

// ---- 1. the starting state ------------------------------------------------
let form = openEditor();
const before = variantCounts();
check("the editor opens with every variant section rendered",
  before.stock > 0 && before.supplier > 0 && before.price > 0
  && before.compareAt > 0 && before.sku > 0 && before.cost > 0,
  JSON.stringify(before));
check("the single quantity box starts locked while the product has options",
  qtyBox().readOnly === true && qtyBox().hasAttribute("readonly"));
const removeAllButton = () => $("#remove-all-options") || $("#del-all-opt");
check('the "Remove all options" button sits next to "+ Add option"',
  !!$("#add-opt") && !!removeAllButton()
  && $("#add-opt").nextElementSibling === removeAllButton());

// ---- 2. one tap: Remove all options --------------------------------------
// Falls back to the single Remove button when the one-tap control is missing,
// so a build without it still reports every other failure instead of crashing.
function tapRemoveAll() {
  const button = removeAllButton();
  if (button) { button.click(); return true; }
  const one = $("#opt-box [data-del-opt]");
  if (one) one.click();
  return false;
}
tapRemoveAll();
expectCleared("Remove all options");
check("Remove all options records every variant field for the save",
  ["options", "colors", "optionStock", "optionPrices", "optionCompareAt",
    "optionSupplierSku", "optionSupplierUrls", "optionSupplierCost",
    "optionSku", "stock"].every((f) => w.__editDirty.has(f)),
  JSON.stringify([...w.__editDirty]));

// ---- 3. the single "Remove" button on an option row -----------------------
form = openEditor();
const del = $('#opt-box [data-del-opt]');
check("the option row offers a Remove button", !!del);
del.click();
expectCleared("Remove");

// ---- 4. clearing the option values ---------------------------------------
form = openEditor();
const vals = $('#opt-box input[name^="opt-vals"]');
check("the option row offers a values box to clear", !!vals);
vals.value = "";
vals.dispatchEvent(new w.Event("input", { bubbles: true }));
expectCleared("clearing the option values", { rowsGone: false });

// ---- 5. the save that follows --------------------------------------------
form = openEditor();
tapRemoveAll();
const qty = qtyBox();
check("the unlocked quantity box accepts a general stock number", quantityEditable());
qty.value = "7";
qty.dispatchEvent(new w.Event("input", { bubbles: true }));
let pending = null;
form.addEventListener("submit", (e) => {
  e.preventDefault();
  pending = w.handleProductSubmit(e, product);
});
form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
await pending;

const payload = saves[0] || null;
check("the save was actually built and sent", !!payload);
if (payload) {
  check("the save carries no options", Array.isArray(payload.options) && payload.options.length === 0,
    JSON.stringify(payload.options));
  check("the save carries an empty variant stock map",
    payload.optionStock && typeof payload.optionStock === "object"
    && Object.keys(payload.optionStock).length === 0,
    JSON.stringify(payload.optionStock));
  check("the save carries empty variant supplier URL maps",
    payload.optionSupplierSku && Object.keys(payload.optionSupplierSku).length === 0
    && payload.optionSupplierUrls && Object.keys(payload.optionSupplierUrls).length === 0
    && payload.option_supplier_urls && Object.keys(payload.option_supplier_urls).length === 0);
  check("the save carries empty variant price maps",
    payload.optionPrices && Object.keys(payload.optionPrices).length === 0
    && payload.optionCompareAt && Object.keys(payload.optionCompareAt).length === 0);
  check("the save carries empty variant SKU and cost maps",
    payload.optionSku && Object.keys(payload.optionSku).length === 0
    && payload.optionSupplierCost && Object.keys(payload.optionSupplierCost).length === 0);
  check("the save carries no colour list to rebuild options from",
    Array.isArray(payload.colors) && payload.colors.length === 0,
    JSON.stringify(payload.colors));
  check("the typed single quantity is the product stock",
    payload.stock === 7 && payload.stock_quantity === 7,
    `${payload.stock} / ${payload.stock_quantity}`);
  check("the save names every variant field in mergeFields so the server persists the clear",
    ["options", "colors", "optionStock", "optionPrices", "optionSupplierSku",
      "optionSupplierUrls", "optionSupplierCost", "optionSku"]
      .every((f) => Array.isArray(payload.mergeFields) && payload.mergeFields.includes(f)),
    JSON.stringify(payload.mergeFields));
  check("the save did not fail with a validation toast",
    !toasts.some((t) => /Enter the|Please add|could not/i.test(t)),
    JSON.stringify(toasts));
}

const failed = results.filter(([ok]) => !ok);
console.log(failed.length
  ? `REMOVE OPTIONS CHECKS FAILED (${failed.length}/${results.length}): ` + failed.map(([, n]) => n).join(" | ")
  : `REMOVE OPTIONS CHECKS PASSED (${results.length})`);
process.exit(failed.length ? 1 : 0);
