"""PDP availability: neutral skeleton until the LIVE catalogue resolves.

* Before a live /api/catalog answer is applied, the PDP never says
  "Out of stock" (it shows the neutral "checking" skeleton and a disabled
  button), even when the bundled row carries a stale zero.
* A multi-variant product whose parent total is 0 is still in stock when an
  active variant has units; the parent total is not used before a variant is
  chosen.
The node harness runs the real js/store.js and js/app.js (no browser needed).
"""
import os
import re
import shutil
import subprocess

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NODE = shutil.which("node")

_HARNESS = r"""
const fs = require("fs");
const vm = require("vm");
const ROOT = process.cwd();
process.on("unhandledRejection", () => {});
const store = new Map();
const sandbox = {
  document: { body: { dataset: {} }, documentElement: {}, head: {},
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    querySelector: () => null, querySelectorAll: () => [],
    createElement: () => ({ dataset: {}, style: {}, classList: { add() {}, remove() {} },
      addEventListener() {}, appendChild() {}, setAttribute() {}, getAttribute: () => null }),
    createTextNode: (t) => ({ text: t }) },
  localStorage: { getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
    setItem: (k, v) => store.set(String(k), String(v)), removeItem: (k) => store.delete(String(k)),
    clear: () => store.clear() },
  console, URL, URLSearchParams, Response, Request, Headers, TextEncoder, TextDecoder,
  AbortSignal, AbortController,
  CustomEvent: class { constructor(t, i) { this.type = t; this.detail = i && i.detail; } },
  fetch: () => Promise.reject(new Error("offline")),
  navigator: { onLine: true, sendBeacon: () => true, userAgent: "node-harness" },
  location: { href: "https://jaurastore.com.ng/product.html?id=x", origin: "https://jaurastore.com.ng",
    pathname: "/product.html", search: "?id=x" },
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
  requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
  addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
  matchMedia: () => ({ matches: false, addListener() {}, removeListener() {} }),
  scrollTo() {}, scrollY: 0,
};
sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);
const runInCtx = (code, name) => vm.runInContext(code, ctx, { filename: name });
runInCtx(fs.readFileSync(ROOT + "/js/store.js", "utf8") + "\n;globalThis.__JA = JA;", "js/store.js");
global.emit = (o) => process.stdout.write("__RESULT__" + JSON.stringify(o) + "\n", () => process.exit(0));
global.runApp = () => runInCtx(fs.readFileSync(ROOT + "/js/app.js", "utf8"), "js/app.js");
global.JA = ctx.__JA;
global.sandbox = sandbox;
global.runInCtx = runInCtx;
"""


def _node(body, timeout=120):
    assert NODE, "node is required by these tests but is not on PATH"
    script = _HARNESS + "\n" + body
    proc = subprocess.run([NODE, "-"], input=script, cwd=ROOT, capture_output=True,
                          text=True, timeout=timeout)
    assert proc.returncode == 0, proc.stderr[-2000:] + proc.stdout[-800:]
    line = [ln for ln in proc.stdout.splitlines() if ln.startswith("__RESULT__")][-1]
    import json
    return json.loads(line[len("__RESULT__"):])


def _read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as fh:
        return fh.read()


# ------------------------------------------------------------ static contract
def test_store_applies_a_live_flag_and_repaints_on_the_first_live_answer():
    store = _read("js/store.js")
    assert "let liveCatalogApplied = false;" in store
    assert "const firstLive = !liveCatalogApplied;" in store
    assert "if (changed || featuredChanged || firstLive) {" in store
    assert "catalogLive: () => liveCatalogApplied" in store


def test_pdp_has_a_pending_skeleton_and_active_variant_first_partial_state():
    app = _read("js/app.js")
    assert "function pdpCatalogLive()" in app
    assert "const paintStockPending = () => {" in app
    assert "if (!pdpCatalogLive()) { paintStockPending(); return; }" in app
    # nothing chosen: any active variant decides, the parent total does not
    assert "avail = JA.productAvailableUnits ? JA.productAvailableUnits(p) : JA.stockFor(p, variant);" in app
    assert "pdp.checking" in app


def test_pending_copy_exists_in_both_languages():
    i18n = _read("js/i18n.js")
    assert i18n.count('"pdp.checking":') == 2
    assert '"pdp.checking": "Checking availability…"' in i18n
    assert '"pdp.checking": "Vérification des stocks…"' in i18n


def test_pending_skeleton_respects_reduced_motion_and_shows_no_oos_text():
    css = _read("css", "atelier.css")
    assert ".pdp .stock-line.is-pending" in css
    assert re.search(r"prefers-reduced-motion:\s*reduce\)\s*\{\s*\.pdp \.stock-line\.is-pending\s*\{\s*animation:\s*none", css)


# ------------------------------------------------------------ behaviour
def test_before_the_live_catalogue_a_stale_zero_never_shows_out_of_stock():
    out = _node(r"""
runApp();
// Bundled / offline row: parent total 0 and a stale "out" flag.
const bundled = JA.normalizeServerProduct({ id: "b-1", name: "Bundled", priceNgn: 5000,
  stock_quantity: 0, stock_status: "out", options: [{ title: "Colour", type: "COLOR", values: ["Red"] }],
  option_stock_available: { Red: 4 }, option_stock_status: { Red: "in" } });
JA.catalogLive = () => false;          // the live answer has not landed yet
sandbox.location.search = "?id=b-1";
JA.product = () => bundled;
// Force the emergency fallback so the whole static markup is captured.
sandbox.paintProduct = () => { throw new Error("boom"); };
const root = { innerHTML: "", querySelector: () => null, addEventListener() {}, dataset: {}, isConnected: true };
sandbox.document.querySelector = (sel) => (sel === "[data-pdp]" ? root : null);
const realError = console.error; console.error = () => {};
sandbox.renderProduct();
console.error = realError;
emit({ html: root.innerHTML });
""")
    html = out["html"]
    assert "Out of stock" not in html and "Rupture de stock" not in html
    assert "is-pending" in html
    assert "data-buy disabled" in html


def test_a_zero_parent_total_with_an_in_stock_variant_is_in_stock_once_live():
    out = _node(r"""
runApp();
const row = JA.normalizeServerProduct({ id: "v-1", name: "Variant", priceNgn: 5000,
  stock_quantity: 0, stock_status: "out", options: [{ title: "Size", type: "DROP_DOWN", values: ["08", "09"] }],
  option_stock_available: { "08": 3, "09": 0 }, option_stock_status: { "08": "in", "09": "out" } });
JA.catalogLive = () => true;
emit({
  units: JA.productAvailableUnits(row),
  soldOutFlag: JA.stockFor(row, "Size: 08"),
  soldOutNine: JA.stockFor(row, "Size: 09"),
  trimmedKey: JA.stockFor(row, "Size:  08 "),
});
""")
    assert out["units"] == 3
    assert out["soldOutFlag"] == 3
    assert out["soldOutNine"] == 0
    assert out["trimmedKey"] == 3


def test_a_live_zeroed_variant_product_is_out_of_stock_only_when_all_variants_are_zero():
    out = _node(r"""
const row = JA.normalizeServerProduct({ id: "z-1", name: "Zero", priceNgn: 5000,
  stock_quantity: 9, options: [{ title: "Colour", type: "COLOR", values: ["Red", "Blue"] }],
  option_stock_available: { Red: 0, Blue: 0 }, option_stock_status: { Red: "out", Blue: "out" } });
emit({ units: JA.productAvailableUnits(row) });
""")
    assert out["units"] == 0
