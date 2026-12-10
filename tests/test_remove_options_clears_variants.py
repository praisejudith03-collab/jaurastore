"""Removing every option must leave a SIMPLE product - in the editor AND in the row.

The reported defect: converting a variant product (colours/sizes) back into a
plain single-stock one by tapping "Remove" left the per-variant data behind.

  * the editor kept showing the "Stock by option" matrix, the per-variant
    supplier URLs and the per-variant prices, and the single Product quantity
    box stayed `readonly`, so the owner could not type a general stock;
  * the save then wrote the row with `options: []` while `optionStock`,
    `optionPrices` and `optionSupplierUrls` survived - the storefront and the
    next editor open rendered the removed variants again.

Both halves are checked here:

  * ``catalog.normalize`` (the one place every save passes through) forces
    every variant map to `{}` and `colors` to `[]` when a product is saved
    with no options, and keeps the typed single stock;
  * the production column-patching save (``_saveDirtyFields``) is widened so
    those empty values really land in the database instead of being skipped
    as "untouched columns";
  * the shipped editor (``js/admin.js``, driven in Node's VM over a small
    fake DOM) drops every variant box the moment the last option goes and
    unlocks the single stock field, and carries the one-tap
    "Remove all options" button.

Run with:  python3 -m pytest tests/test_remove_options_clears_variants.py -q
"""
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")
os.environ.setdefault("FLASK_ENV", "testing")
os.environ.setdefault("SECRET_KEY", "test-secret-key")
os.environ.setdefault("ADMIN_EMAILS", "jaurastore@gmail.com")
os.environ.setdefault("SITE_CONFIG_PATH", "/tmp/jaura_test_site_remove_options.json")

import pytest  # noqa: E402

import app as appmod  # noqa: E402
import catalog as catalog_mod  # noqa: E402
from db import execute, init_db  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _pw import PW  # noqa: E402

os.environ["ADMIN_BOOTSTRAP_PASSWORD"] = PW
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EMAIL = "jaurastore@gmail.com"
PID = "jau-remove-options"

# What the editor holds for a two-colour product before the owner taps Remove.
VARIANT_OPTIONS = [{"title": "Colour", "type": "DROP_DOWN", "values": ["Red", "Blue"]}]
VARIANT_ROW = {
    "id": PID,
    "name": "Converted Perfume",
    "category": "beauty",
    "priceNgn": 5000,
    "stock": 12,
    "stock_quantity": 12,
    "colors": ["Red", "Blue"],
    "options": VARIANT_OPTIONS,
    "optionStock": {"Red": 7, "Blue": 5},
    "optionPrices": {"Colour: Red": 6000, "Colour: Blue": 5500},
    "optionCompareAt": {"Colour: Red": 8000},
    "optionSupplierSku": {"Colour: Red": "https://supplier.example/red"},
    "optionSku": {"Colour: Red": "SKU-RED-1"},
    "optionSupplierCost": {"Colour: Red": 1200},
}


# --------------------------------------------------------------- normalize --
def test_normalize_forces_every_variant_map_to_empty_when_options_are_gone():
    """The save that carries `options: []` must not keep a single variant."""
    saved = catalog_mod.normalize(dict(VARIANT_ROW, options=[], colors=["Red", "Blue"]))
    assert saved is not None
    assert saved["options"] == []
    assert saved["colors"] == []
    for field in ("optionStock", "optionPrices", "optionCompareAt",
                  "optionSupplierSku", "optionSku", "optionSupplierCost"):
        assert saved[field] == {}, f"{field} survived the removal"
    # The single general stock the owner typed is the truth now - never the
    # sum of variants that no longer exist.
    assert saved["stock"] == saved["stock_quantity"] == 12


def test_a_payload_that_never_mentions_options_is_not_a_conversion():
    """Only an explicit `options` may empty the variant maps. A partial patch
    (one supplier link, one price) does not claim the product has no options,
    so it must not wipe the row's variants on the way through normalize."""
    partial = catalog_mod.normalize({
        "id": "jau-partial", "name": "Partial", "category": "beauty",
        "priceNgn": 1000,
        "optionStock": {"Red": 3},
        "optionSupplierSku": {"Colour: Red": "https://supplier.example/red"},
    })
    assert partial["options"] == []
    assert partial["optionStock"] == {"Red": 3}
    assert partial["optionSupplierSku"]["Colour: Red"] == \
        "https://supplier.example/red"
    # ...and the very same payload WITH `options: []` is the conversion.
    converted = catalog_mod.normalize({
        "id": "jau-partial", "name": "Partial", "category": "beauty",
        "priceNgn": 1000,
        "options": [],
        "optionStock": {"Red": 3},
        "optionSupplierSku": {"Colour: Red": "https://supplier.example/red"},
    })
    assert converted["optionStock"] == {}
    assert converted["optionSupplierSku"] == {}


def test_normalize_still_keeps_the_maps_of_a_real_variant_product():
    """The clearing is keyed on `options` alone: a variant product is intact."""
    saved = catalog_mod.normalize(dict(VARIANT_ROW))
    assert saved["options"] == VARIANT_OPTIONS
    assert saved["colors"] == ["Red", "Blue"]
    assert saved["optionStock"] == {"Red": 7, "Blue": 5}
    assert saved["optionPrices"]["Colour: Red"] == 6000
    assert saved["optionSupplierSku"]["Colour: Red"] == "https://supplier.example/red"
    assert saved["optionSku"]["Colour: Red"] == "SKU-RED-1"
    assert saved["optionSupplierCost"]["Colour: Red"] == 1200
    # For a variant product the map IS the truth: the total is its sum.
    assert saved["stock"] == saved["stock_quantity"] == 12


def test_the_variant_aliases_are_cleared_too():
    """`variantSupplierUrls` / `variant_prices` are the same fields, spelled
    by older writers - they may not outlive `options` either."""
    row = dict(VARIANT_ROW, options=[], colors=[])
    row.pop("optionSupplierSku")
    row.pop("optionPrices")
    saved = catalog_mod.normalize({
        **row,
        "variantSupplierUrls": {"Colour: Red": "https://supplier.example/red"},
        "variant_prices": {"Colour: Red": 6000},
        "variant_supplier_cost": {"Colour: Red": 1200},
    })
    assert saved["optionSupplierSku"] == {}
    assert saved["optionPrices"] == {}
    assert saved["optionSupplierCost"] == {}


# ------------------------------------------- the production column patching --
def test_the_fast_save_writes_the_variant_columns_it_skipped_before(monkeypatch):
    """Production saves patch only the columns the admin touched - and tapping
    "Remove" fires no input event, so `options`/`optionStock`/... were never
    reported as edited. The patch set must be widened whenever the saved row
    has no options, or the removed variants stay in the table."""
    import supabase_store

    captured = {}

    def _capture(product, dirty_fields):
        captured["fields"] = {str(f) for f in (dirty_fields or ())}
        captured["product"] = product
        return "updated", product

    monkeypatch.setattr(supabase_store, "update_product_fields", _capture)
    monkeypatch.setattr(catalog_mod, "_prod_source", lambda: True)

    payload = dict(VARIANT_ROW, options=[], colors=[],
                   optionStock={}, optionPrices={}, optionCompareAt={},
                   optionSupplierSku={}, optionSku={}, optionSupplierCost={},
                   stock=12, stock_quantity=12,
                   # exactly what the editor reports when the owner typed a
                   # stock number after removing the options - nothing about
                   # the variant columns themselves.
                   _saveDirtyFields=["stock", "stock_quantity"],
                   _saveExisting=True)
    product, action, mirrored = catalog_mod.upsert(payload, actor="admin")
    assert action == "updated", action
    assert mirrored is True
    assert captured, "the column-patching save never ran"
    for field in ("options", "colors", "optionStock", "optionPrices",
                  "optionCompareAt", "optionSupplierSku", "optionSku",
                  "optionSupplierCost"):
        assert field in captured["fields"], f"{field} was not written"
    assert captured["product"]["options"] == []
    assert captured["product"]["optionStock"] == {}
    assert captured["product"]["optionSupplierSku"] == {}


def test_the_fast_save_of_a_variant_product_is_not_widened(monkeypatch):
    """A product that still has options keeps its own patch set: the widening
    exists only for the conversion to a simple product."""
    import supabase_store

    captured = {}

    def _capture(product, dirty_fields):
        captured["fields"] = {str(f) for f in (dirty_fields or ())}
        return "updated", product

    monkeypatch.setattr(supabase_store, "update_product_fields", _capture)
    monkeypatch.setattr(catalog_mod, "_prod_source", lambda: True)

    payload = dict(VARIANT_ROW, _saveDirtyFields=["priceNgn"], _saveExisting=True)
    _product, action, _mirrored = catalog_mod.upsert(payload, actor="admin")
    assert action == "updated"
    assert captured["fields"] == {"priceNgn"}


# ------------------------------------------------------- the admin endpoint --
@pytest.fixture(scope="module")
def app():
    a = appmod.create_app()
    a.config.update(TESTING=True)
    return a


@pytest.fixture()
def admin(app):
    init_db()
    execute("DELETE FROM rate_limits")
    with app.test_client() as c:
        r = c.post("/api/admin/login", json={"email": EMAIL, "password": PW})
        assert r.status_code == 200, r.data
        tok = r.get_json()["csrf"]

        class _A:
            def post(self, url, **kw):
                kw.setdefault("headers", {})
                kw["headers"].setdefault("X-CSRF-Token", tok)
                return c.post(url, **kw)

        yield _A()
    catalog_mod.remove(PID, "tester")


def test_saving_the_editor_payload_with_no_options_lands_as_a_simple_product(admin):
    """End to end through POST /api/admin/products: create the variant row,
    then save it exactly the way the editor does after Remove (options [] plus
    the fields it knows it edited). The stored row - not just the response -
    must come back with zero variant data and the single general stock."""
    created = admin.post("/api/admin/products", json={"product": dict(VARIANT_ROW)})
    assert created.status_code == 200, created.data
    variant = created.get_json()["product"]
    assert variant["optionStock"] == {"Red": 7, "Blue": 5}

    # What handleProductSubmit sends once the options are gone: the maps are
    # already `{}` client-side, `options` is `[]`, the typed single stock is
    # the payload's stock, and the merge reports the fields the removal is.
    converted = dict(VARIANT_ROW)
    converted.update({
        "options": [],
        "colors": [],
        "optionStock": {},
        "optionPrices": {},
        "optionCompareAt": {},
        "optionSupplierSku": {},
        "optionSku": {},
        "optionSupplierCost": {},
        "stock": 9,
        "stock_quantity": 9,
        "mergeBase": variant,
        "mergeFields": ["stock", "stock_quantity", "priceNgn"],
    })
    saved = admin.post("/api/admin/products", json={"product": converted})
    assert saved.status_code == 200, saved.data
    product = saved.get_json()["product"]
    assert product["options"] == []
    assert product["colors"] == []
    assert product["optionStock"] == {}
    assert product["optionPrices"] == {}
    assert product["optionSupplierSku"] == {}
    assert product["stock"] == product["stock_quantity"] == 9

    stored = catalog_mod.product_for_save(PID)
    assert stored is not None
    assert stored.get("options") == []
    assert stored.get("colors") == []
    for field in ("optionStock", "optionPrices", "optionCompareAt",
                  "optionSupplierSku", "optionSku", "optionSupplierCost"):
        assert stored.get(field) in ({}, None), f"{field} survived in the row"
    assert stored.get("stock") == 9


# ------------------------------------------------------- the editor, in DOM --
_NODE_CHECK = r"""
const fs = require("fs");
const vm = require("vm");
const source = fs.readFileSync("js/admin.js", "utf8");
function section(startMark, endMark) {
  const start = source.indexOf(startMark);
  const end = source.indexOf(endMark, start);
  if (start < 0 || end < 0) throw new Error("missing editor section: " + startMark);
  return source.slice(start, end);
}
const editorHelpers =
  section("function editorOptions(p) {", "function bindMedia()")
  + "\n" + section("function bindOptions() {", "function currentOptionStock() {")
  + "\n" + section("function currentOptionStock() {", "function bindCfaPreview()")
  + "\n" + section("const EDIT_FIELD_MAP = {", "function productForm(p = {})")
  + "\n" + section("function productForm(p = {}) {", "async function handleProductSubmit");

const escape = (value) => String(value ?? "").replace(/[&<>\"']/g, ch =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch]));

/* A ~120-line DOM: enough of a browser for the option editor to actually run
 * (elements, attributes, listeners, a selector engine over descendants), so
 * the assertions below are about BEHAVIOUR - click Remove, look at what is
 * left on screen - and not about matching strings in the source. */
function parseCompound(token) {
  const m = token.match(/^([a-zA-Z][\w-]*)?((?:\[[^\]]*\])*)((?:\.[\w-]+)*)$/);
  if (!m) throw new Error("unsupported selector: " + token);
  const attrs = [];
  const attrRe = /\[([^\]=]+)(?:([~^$*|]?=)"?([^\]"]*)"?)?\]/g;
  let a;
  while ((a = attrRe.exec(m[2] || ""))) attrs.push({ name: a[1], op: a[2] || null, val: a[3] });
  return { tag: m[1] ? m[1].toUpperCase() : null, attrs,
           classes: (m[3] || "").split(".").filter(Boolean) };
}
function matches(el, selector) {
  const tokens = String(selector).trim().split(/\s+/).map(parseCompound);
  const ok = (node, tok) => {
    if (!node) return false;
    if (tok.tag && node.tagName !== tok.tag) return false;
    for (const c of tok.classes) if (!(node.classList && node.classList.contains(c))) return false;
    for (const at of tok.attrs) {
      const raw = node.getAttribute(at.name);
      if (raw == null) return false;
      if (at.op === "^=" && !String(raw).startsWith(at.val)) return false;
      if (at.op === "=" && String(raw) !== at.val) return false;
    }
    return true;
  };
  let node = el;
  if (!ok(node, tokens[tokens.length - 1])) return false;
  for (let i = tokens.length - 2; i >= 0; i--) {
    node = node.parent;
    while (node && !ok(node, tokens[i])) node = node.parent;
    if (!node) return false;
  }
  return true;
}
function descendants(node) {
  const out = [];
  (node.children || []).forEach((child) => { out.push(child, ...descendants(child)); });
  return out;
}
function makeElement(tag, attrs) {
  const classes = new Set(String((attrs && attrs.class) || "").split(/\s+/).filter(Boolean));
  const el = {
    tagName: String(tag || "div").toUpperCase(),
    attrs: Object.assign({}, attrs),
    parent: null,
    children: [],
    dataset: {},
    listeners: {},
    textContent: "",
    hidden: false,
    value: "",
    readOnly: false,
    disabled: false,
    className: "",
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    _html: "",
  };
  delete el.attrs.class;
  el.getAttribute = (n) => (n in el.attrs ? el.attrs[n] : null);
  el.setAttribute = (n, v) => { el.attrs[n] = String(v); };
  el.removeAttribute = (n) => { delete el.attrs[n]; };
  el.addEventListener = (type, fn) => { (el.listeners[type] = el.listeners[type] || []).push(fn); };
  el.dispatch = (type, event) => (el.listeners[type] || []).slice().forEach((fn) => fn(event));
  el.appendChild = (child) => { child.parent = el; el.children.push(child); return child; };
  el.remove = () => {
    if (!el.parent) return;
    const i = el.parent.children.indexOf(el);
    if (i >= 0) el.parent.children.splice(i, 1);
    el.parent = null;
  };
  el.querySelectorAll = (sel) => descendants(el).filter((n) => matches(n, sel));
  el.querySelector = (sel) => el.querySelectorAll(sel)[0] || null;
  el.closest = (sel) => {
    let node = el;
    while (node) { if (matches(node, sel)) return node; node = node.parent; }
    return null;
  };
  Object.defineProperty(el, "innerHTML", {
    get: () => el._html,
    set: (v) => { el._html = String(v); el.children = []; },
  });
  return el;
}

const byId = new Map();
const roots = [];
function register(id, el) { byId.set(id, el); roots.push(el); return el; }
const document = {
  getElementById: (id) => byId.get(id) || null,
  querySelectorAll: (sel) => roots.flatMap((r) => [r, ...descendants(r)])
    .filter((n) => matches(n, sel)),
  querySelector: (sel) => document.querySelectorAll(sel)[0] || null,
  createElement: (tag) => makeElement(tag),
};

/* --- the editor exactly as productForm() renders it for a variant product --- */
const optBox = register("opt-box", makeElement("div"));
const optionRow = makeElement("div", { "data-opt-row": "" });
const top = makeElement("div", { class: "au-opt-top" });
const title = makeElement("strong");
top.appendChild(title);
const chips = makeElement("div", { class: "au-chips" });
const titleInput = makeElement("input", { name: "opt-title-0" });
titleInput.value = "Colour";
const valsInput = makeElement("input", { name: "opt-vals-0" });
valsInput.value = "Red, Blue";
const removeBtn = makeElement("button", { "data-del-opt": "" });
removeBtn.textContent = "Remove";
[top, chips, titleInput, valsInput, removeBtn].forEach((n) => optionRow.appendChild(n));
optBox.appendChild(optionRow);

const varBox = register("var-box", makeElement("div"));
const stockRed = makeElement("input", { "data-opt-stock": "Red" }); stockRed.value = "7";
const stockBlue = makeElement("input", { "data-opt-stock": "Blue" }); stockBlue.value = "5";
const supplierRed = makeElement("input", { "data-opt-supplier": "Colour: Red" });
supplierRed.value = "https://supplier.example/red";
const priceRed = makeElement("input", { "data-opt-price": "Colour: Red" }); priceRed.value = "6000";
const compareRed = makeElement("input", { "data-opt-compareat": "Colour: Red" }); compareRed.value = "8000";
const skuRed = makeElement("input", { "data-opt-sku": "Colour: Red" }); skuRed.value = "SKU-RED-1";
const costRed = makeElement("input", { "data-opt-cost": "Colour: Red" }); costRed.value = "1200";
const total = makeElement("p", { id: "opt-stock-total" });
[stockRed, stockBlue, supplierRed, priceRed, compareRed, skuRed, costRed, total]
  .forEach((n) => varBox.appendChild(n));

const stockQty = register("stock-qty", makeElement("input", { readonly: "readonly" }));
stockQty.value = "12";
stockQty.readOnly = true;
const optCount = register("opt-count", makeElement("small"));
const priceNote = register("price-optional-note", makeElement("p"));
priceNote.hidden = false;                  // every variant row carries a price
const addOpt = register("add-opt", makeElement("button"));
const removeAll = register("remove-all-options", makeElement("button"));
removeAll.hidden = false;

const sandbox = {
  JA: {
    categories: () => [{ id: "beauty", name: "Beauty" }],
    CATEGORIES: [],
    escape,
    money: (n, cur) => `${n} ${cur}`,
    getSiteConfig: () => ({ cfaRate: 1 }),
    settings: () => ({ rate: 1 }),
    product: () => ({ id: "p1", optionStock: { Red: 7, Blue: 5 } }),
  },
  window: {},
  document,
  dashCat: "beauty",
  prodCatSel: "",
  editingId: "p1",
  productImages: (p) => p.images || (p.image ? [p.image] : []),
  mediaStripHTML: () => "<div>media</div>",
};
vm.createContext(sandbox);
// The dirty set has to be created INSIDE the vm's realm: `instanceof Set`
// across realms is false, and markVariantFieldsEdited() would otherwise
// quietly replace the object the assertions read.
const freshDirty = () => vm.runInContext("window.__editDirty = new Set()", sandbox);
freshDirty();
vm.runInContext(editorHelpers, sandbox);

const fail = (msg) => { throw new Error(msg); };
const dirty = () => sandbox.window.__editDirty;
const variantFields = ["options", "colors", "optionStock", "optionPrices",
  "optionCompareAt", "optionSupplierSku", "optionSupplierUrls", "optionSku",
  "optionSupplierCost"];
const expectCleared = (where) => {
  if (varBox.innerHTML !== "" || varBox.children.length)
    fail(`${where}: the variant boxes are still on screen: ${varBox.innerHTML.slice(0, 120)}`);
  if (document.querySelectorAll("[data-opt-stock]").length)
    fail(`${where}: the per-variant stock matrix survived`);
  if (document.querySelectorAll("[data-opt-supplier]").length)
    fail(`${where}: the per-variant supplier URLs survived`);
  if (document.querySelectorAll("[data-opt-price]").length)
    fail(`${where}: the per-variant prices survived`);
  if (stockQty.readOnly || stockQty.getAttribute("readonly") != null || stockQty.disabled)
    fail(`${where}: the single Product quantity box is still locked`);
  if (optBox.querySelectorAll("[data-opt-row]").length)
    fail(`${where}: an option row is still on screen`);
  if (!String(optBox.innerHTML).includes("data-opt-empty"))
    fail(`${where}: the empty-options note is missing`);
  if (!removeAll.hidden)
    fail(`${where}: "Remove all options" must hide itself with nothing to remove`);
  if (optCount.textContent !== "0/20")
    fail(`${where}: option count says ${optCount.textContent}`);
  if (!priceNote.hidden)
    fail(`${where}: the per-variant price note is still shown`);
  for (const field of variantFields)
    if (!dirty().has(field))
      fail(`${where}: the save was never told ${field} was cleared`);
};

/* 1. the single stock box starts LOCKED while the variants are on screen. */
sandbox.bindOptions();
if (!stockQty.readOnly) fail("a variant product must lock the single quantity box");
if (document.querySelectorAll("[data-opt-stock]").length !== 2)
  fail("the variant stock matrix must be on screen while options exist");
if (removeAll.hidden) fail("Remove all options must be offered while options exist");
if (!removeAll.listeners.click || !removeAll.listeners.click.length)
  fail("Remove all options was never bound");

/* 2. tapping "Remove" on the LAST option clears everything in one tick. */
optBox.dispatch("click", { target: removeBtn, preventDefault() {} });
expectCleared("after Remove");

/* 3. one-tap "Remove all options" does the same with several options left.
 * addOptionRow() builds its row with innerHTML, which this fake DOM does not
 * parse, so the two rows are painted here exactly the way optionRowHTML
 * would - the behaviour under test is the wipe, not the parser. */
const rebuildRows = () => {
  optBox.innerHTML = "";
  const paint = (name, values) => {
    const row = makeElement("div", { "data-opt-row": "" });
    const head = makeElement("div", { class: "au-opt-top" });
    const strong = makeElement("strong"); strong.textContent = name;
    head.appendChild(strong);
    const chipBox = makeElement("div", { class: "au-chips" });
    const titleIn = makeElement("input", { name: "opt-title-" + optBox.children.length });
    titleIn.value = name;
    const valsIn = makeElement("input", { name: "opt-vals-" + optBox.children.length });
    valsIn.value = values;
    const del = makeElement("button", { "data-del-opt": "" });
    del.textContent = "Remove";
    [head, chipBox, titleIn, valsIn, del].forEach((n) => row.appendChild(n));
    optBox.appendChild(row);
    return del;
  };
  const first = paint("Colour", "Red, Blue");
  paint("Size", "S, M");
  // restore the variant boxes a real repaint would draw for two options
  varBox.innerHTML = "<div>variant boxes</div>";
  varBox.children = [stockRed, stockBlue, supplierRed, priceRed, compareRed, skuRed, costRed, total];
  varBox.children.forEach((n) => { n.parent = varBox; });
  stockRed.value = "7"; stockBlue.value = "5";
  priceRed.value = "6000"; supplierRed.value = "https://supplier.example/red";
  stockQty.readOnly = true;
  stockQty.setAttribute("readonly", "readonly");
  stockQty.value = "12";
  priceNote.hidden = false;
  removeAll.hidden = false;
  freshDirty();
  return first;
};
rebuildRows();
if (optBox.querySelectorAll("[data-opt-row]").length !== 2)
  fail("the two option rows must be on screen before the wipe");
if (varBox.children.length === 0) fail("the variant boxes must be on screen first");
if (!stockQty.readOnly) fail("the single quantity box must be locked again");
if (removeAll.hidden) fail("Remove all options must reappear with options present");
removeAll.dispatch("click", { target: removeAll, preventDefault() {} });
expectCleared("after Remove all options");

/* 4. the shipped markup offers the button, hidden when there is nothing to do. */
const simple = sandbox.productForm({
  id: "p1", name: "Simple", category: "beauty", priceNgn: 5000, stock: 9,
  options: [], colors: [], image: "https://img.example/a.jpg",
  images: ["https://img.example/a.jpg"],
});
if (!simple.includes('id="remove-all-options"'))
  fail("the editor must offer Remove all options");
if (!/id="remove-all-options"\s+hidden/.test(simple))
  fail("with no options the wipe button must render hidden");
const simpleStock = (simple.match(/<input[^>]*name="stock"[^>]*>/) || [""])[0];
if (/readonly/.test(simpleStock))
  fail("a simple product must ship an UNLOCKED quantity box: " + simpleStock);
if (/data-opt-stock=|data-opt-supplier=|data-opt-price=/.test(simple))
  fail("a simple product must render no per-variant box at all");

const variant = sandbox.productForm({
  id: "p1", name: "Variant", category: "beauty", priceNgn: 5000, stock: 12,
  colors: ["Red", "Blue"], options: [{ title: "Colour", values: ["Red", "Blue"] }],
  optionStock: { Red: 7, Blue: 5 },
  optionSupplierSku: { "Colour: Red": "https://supplier.example/red" },
  optionPrices: { "Colour: Red": 6000 },
  image: "https://img.example/a.jpg", images: ["https://img.example/a.jpg"],
});
const variantStock = (variant.match(/<input[^>]*name="stock"[^>]*>/) || [""])[0];
if (!/readonly/.test(variantStock))
  fail("a variant product must lock the single quantity box: " + variantStock);
if (!variant.includes('data-opt-stock="Red"') || !variant.includes('data-opt-supplier="Colour: Red"')
    || !variant.includes('data-opt-price="Colour: Red"'))
  fail("a variant product must render its stock / supplier / price rows");
if (!/>Remove all options</.test(variant))
  fail("the wipe button must be visible while options exist");

console.log("ADMIN REMOVE-OPTIONS EDITOR CHECKS PASSED");
"""


def test_the_editor_drops_every_variant_box_and_unlocks_the_single_stock():
    """The shipped js/admin.js, run in Node's VM over a fake DOM: tapping
    Remove on the last option (or "Remove all options") must clear the stock
    matrix, the per-variant supplier URLs and the per-variant prices in the
    same tick, unlock the single quantity box and report the cleared fields."""
    result = subprocess.run(
        ["node", "-e", _NODE_CHECK], cwd=ROOT,
        capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, (
        f"admin editor VM failed:\n{result.stdout}\n{result.stderr}")
    assert "ADMIN REMOVE-OPTIONS EDITOR CHECKS PASSED" in result.stdout


def test_the_editor_reports_the_cleared_fields_to_the_save():
    """Guard rails on the wiring the DOM test drives: the payload must send
    `options: []` with empty maps, and the removal must be reported as an edit
    so the three-way merge cannot merge a concurrent variant write back over
    it (and so the production column patch includes them)."""
    import pathlib
    source = (pathlib.Path(ROOT) / "js" / "admin.js").read_text(encoding="utf-8")
    assert "function markVariantFieldsEdited()" in source
    assert re.search(r"varBox\.innerHTML = \"\";", source), (
        "removing the last option must empty the variant box outright")
    # The payload keeps every variant map in step with `options`.
    assert "const payloadOptionStock = variantValues.length" in source
    assert re.search(r"\n      optionStock: payloadOptionStock,", source)
    assert re.search(r"\n      optionSupplierUrls: optionSupplierSku,", source)
    # ...and the single stock box is read straight from the (unlocked) form.
    assert 'parseInt(num("stock"), 10) || 0' in source
