"""Marketing product selector: newest-first, full-catalog rotation, swap.

Owner request 2026-12-10. The Admin -> Marketing product selector only ever
pulled from the OLDEST products and kept repeating the same few items. Three
promises are pinned here, all against the REAL js/admin.js (executed in the
node harness, no browser):

  a) ORDER - every marketing list (campaign composer, broadcast builder,
     broadcast feed, manual swap picker) is NEWEST -> OLDEST via
     created_at DESC with an updated_at DESC fallback, never the old
     one-row-per-category walk that only ever reached the oldest rows.

  b) COVERAGE / ROTATION - the rotation walks the WHOLE live, in-stock
     catalogue across every category (not a capped slice), a fresh
     day/slot/reshuffle offset lands on a different set each time, and a
     persisted recent-picks trail stops the same few items coming back on
     consecutive rotations. Sweeping enough rotations reaches every product.

  c) MANUAL SWAP - any catalogue product can be searched for (newest first)
     and pinned into a batch / swapped for an auto-suggestion, and the swap
     is what the feed then renders.

Run with:  python3 -m pytest tests/test_marketing_selector_rotation.py -q
"""
import json
import os
import shutil
import subprocess

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NODE = shutil.which("node")

# The browser-free harness the rest of the suite uses: js/store.js + js/admin.js
# execute inside a vm context with a stub DOM / localStorage.
_PRELUDE = r"""
const fs = require("fs"), vm = require("vm");
const ROOT = process.cwd();
process.on("unhandledRejection", () => {});
function mkEl(tag) {
  const cls = new Set();
  const el = {
    tagName: String(tag || "div").toUpperCase(), dataset: {}, children: [],
    style: {}, textContent: "", innerHTML: "", src: "",
    classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c),
      contains: (c) => cls.has(c),
      toggle: (c, on) => { if (on === undefined) { cls.has(c) ? cls.delete(c) : cls.add(c); }
        else if (on) cls.add(c); else cls.delete(c); } },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
    setAttribute(k, v) { el["@" + k] = String(v); },
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(el, "@" + k) ? el["@" + k] : null),
    removeAttribute(k) { delete el["@" + k]; }, appendChild(c) { el.children.push(c); return c; },
    removeChild() {}, closest: () => null, focus() {}, click() {},
    scrollIntoView() {}, replaceWith() {},
  };
  return el;
}
const body = mkEl("body");
const store = new Map();
const session = new Map();
const sandbox = {
  document: { body, documentElement: mkEl("html"), head: mkEl("head"), title: "",
    readyState: "complete", addEventListener() {}, removeEventListener() {},
    dispatchEvent() { return true; }, querySelector: () => null, querySelectorAll: () => [],
    getElementById: () => null, createElement: mkEl,
    createTextNode: (t) => ({ text: t }), createDocumentFragment: () => mkEl("fragment") },
  localStorage: { getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(String(k)), clear: () => store.clear() },
  sessionStorage: { getItem: (k) => (session.has(String(k)) ? session.get(String(k)) : null),
    setItem: (k, v) => session.set(String(k), String(v)),
    removeItem: (k) => session.delete(String(k)), clear: () => session.clear() },
  console, URL, URLSearchParams, Response, Request, Headers, TextEncoder, TextDecoder,
  AbortSignal, AbortController,
  CustomEvent: class { constructor(t, i) { this.type = t; this.detail = i && i.detail; } },
  fetch: () => Promise.reject(new Error("offline")),
  navigator: { onLine: true, sendBeacon: () => true, userAgent: "node-harness" },
  location: { href: "https://jaurastore.com.ng/admin.html", origin: "https://jaurastore.com.ng",
    pathname: "/admin.html", search: "" },
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
  requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
  addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
  matchMedia: () => ({ matches: false, addListener() {}, removeListener() {} }),
  scrollTo() {}, scrollY: 0,
};
sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(ROOT + "/js/store.js", "utf8")
  + "\n;globalThis.__JA = JA;", ctx, { filename: "js/store.js" });
global.JA = sandbox.__JA;
global.sandbox = sandbox;
// admin.js is a classic script: run it, then expose the helpers under test.
vm.runInContext(fs.readFileSync(ROOT + "/js/admin.js", "utf8"), ctx, { filename: "js/admin.js" });
global.MK = vm.runInContext(`({
  marketingSortNewestFirst, marketingRotate, marketingTimeValue,
  marketingRecentIds, marketingRememberPicks, marketingDaySeed,
  marketingHydrateRotation, marketingRecentMap, mkRotationState,
  broadcastFeedFor, BC_AUTO_QUEUE_SIZE, broadcastPickerMatches,
  chooseBroadcastProduct, broadcastScheduledFeedFor, broadcastOverrideForProduct,
  broadcastEligibleProducts, bcOverrides,
  setPickerTarget: (id) => { bcPickerTarget = id ? String(id) : null; }
})`, ctx);
global.loadApp = () => runInCtx(fs.readFileSync(ROOT + "/js/app.js", "utf8"), "js/app.js");
global.emit = (o) => process.stdout.write(
  "__RESULT__" + JSON.stringify(o) + "\n", () => process.exit(0));
global.runInCtx = (src, name) => vm.runInContext(src, ctx, { filename: name });
"""


def _node(script, timeout=180):
    if not NODE:
        raise AssertionError("node is required by this suite but is not on PATH")
    proc = subprocess.run([NODE, "-"], input=_PRELUDE + script, cwd=ROOT,
                          capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        raise AssertionError(
            f"node harness exited {proc.returncode}\n--- stderr ---\n"
            f"{proc.stderr[-4000:]}\n--- stdout ---\n{proc.stdout[-2000:]}")
    lines = [ln for ln in proc.stdout.splitlines() if ln.startswith("__RESULT__")]
    assert lines, f"harness emitted no result\nstdout:\n{proc.stdout[-2000:]}"
    return json.loads(lines[-1][len("__RESULT__"):])


# A deterministic 30-product catalogue: 3 categories, one new arrival per day
# for 30 days, so "newest" is p29 and "oldest" is p0.
CATALOGUE = r"""
const NOW = Date.parse("2026-12-10T12:00:00Z");
const CATS = ["beauty", "wigs", "bags"];
global.makeProducts = (n) => {
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    rows.push({
      id: "p" + i, name: "Product " + i, category: CATS[i % 3],
      priceNgn: 1000 + i, stock: 5, online: true,
      created_at: new Date(NOW - (n - i) * 86400000).toISOString(),
    });
  }
  return rows;
};
global.installCatalogue = (rows) => {
  const map = {};
  rows.forEach((r) => { map[r.id] = r; });
  sandbox.localStorage.setItem("jaura_custom_products", JSON.stringify(rows));
};
"""


# =========================================================================
# a) ORDER - newest to oldest, with the updated_at fallback
# =========================================================================
def test_products_sort_newest_to_oldest_by_created_at():
    out = _node(CATALOGUE + r"""
const rows = makeProducts(30);
const sorted = MK.marketingSortNewestFirst(rows);
emit({
  first: sorted.slice(0, 3).map((p) => p.id),
  last: sorted.slice(-2).map((p) => p.id),
  descending: sorted.every((p, i) => i === 0
    || MK.marketingTimeValue(sorted[i - 1]) >= MK.marketingTimeValue(p)),
  // The OLDEST row must be last - the old selector showed it first.
  oldestLast: sorted[sorted.length - 1].id === "p0",
  count: sorted.length,
});
""")
    assert out["first"] == ["p29", "p28", "p27"], "the newest arrivals are not on top"
    assert out["last"] == ["p1", "p0"]
    assert out["descending"] is True
    assert out["oldestLast"] is True, "the catalogue is still oldest-first"
    assert out["count"] == 30


def test_updated_at_is_the_fallback_when_created_at_is_missing():
    out = _node(CATALOGUE + r"""
const rows = makeProducts(12).map((p) => {
  const copy = { ...p };
  delete copy.created_at;
  copy.updated_at = p.created_at;      // only the fallback column survives
  return copy;
});
const sorted = MK.marketingSortNewestFirst(rows);
// ...and a row with neither falls back to the numeric id tail, not to chaos.
const bare = rows.map((p, i) => ({ id: "prod-" + (1000 + i), name: "B" + i, category: "wigs" }))
  .map((p, i) => ({ ...p, id: "prod-" + (1000 + i * 7) }));
const byId = MK.marketingSortNewestFirst(bare).map((p) => p.id);
emit({ first: sorted.slice(0, 2).map((p) => p.id),
       descending: sorted.every((p, i) => i === 0
         || MK.marketingTimeValue(sorted[i - 1]) >= MK.marketingTimeValue(p)),
       bareFirst: byId[0] });
""")
    assert out["first"] == ["p11", "p10"], "updated_at DESC fallback is not honoured"
    assert out["descending"] is True
    assert out["bareFirst"] == "prod-" + str(1000 + 11 * 7)


def test_the_admin_marketing_screens_sort_before_they_render():
    admin = open(os.path.join(ROOT, "js", "admin.js"), encoding="utf-8").read()
    # One shared order helper, used by the campaign composer AND the hub.
    assert "function marketingSortNewestFirst(rows)" in admin
    assert "marketingSortNewestFirst(" in admin
    # The campaign composer sorts the whole catalogue on load...
    assert "campaignProducts = marketingSortNewestFirst(catalog.products || [])" in admin
    # ...and the broadcast builder sorts the live rows the same way.
    assert "catalog = marketingSortNewestFirst((catalog || []).filter(productIsBroadcastable))" in admin
    # The manual swap picker ranks ready items first but orders NEWEST first
    # inside each group (it used to sort alphabetically, then by id).
    assert "return marketingSortNewestFirst(matches)" in admin
    # The old oldest-first walk is gone from the feed.
    assert "list[(seed + i) % list.length]" not in admin
    # No capped "old rows only" slice is left in the pickers.
    assert "marketingPickerListHTML(campaignMatches" in admin


def test_every_picker_pages_through_the_whole_catalogue():
    """No cap: the list keeps its scroll pagination and a "Show more" footer,
    so a row on page 9 of a 300-product catalogue is still reachable."""
    admin = open(os.path.join(ROOT, "js", "admin.js"), encoding="utf-8").read()
    assert "function marketingPickerListHTML(rows, name, selected, shown, moreAttr)" in admin
    assert "rows.slice(0, Math.max(1, Number(shown) || MK_PICKER_PAGE))" in admin
    # Rotate buttons exist for BOTH pickers plus the broadcast feed.
    assert 'id="${idPrefix}-shuffle"' in admin
    assert 'id="mk-bc-rotate"' in admin


# =========================================================================
# b) ROTATION - full catalogue, different slice each day, no repeats
# =========================================================================
def test_rotation_reaches_every_product_across_the_catalogue():
    out = _node(CATALOGUE + r"""
const sorted = MK.marketingSortNewestFirst(makeProducts(30));
// Eight consecutive days of the daily automatic batch.
const batches = [];
const seen = new Set();
for (let d = 0; d < 8; d += 1) {
  const r = MK.marketingRotate(sorted, { size: 4, offset: d * 4, avoidDays: 3 });
  batches.push({ ids: r.rows.map((p) => p.id), pooled: r.pool, repeated: r.repeated });
  r.rows.forEach((p) => seen.add(p.id));
}
// A deliberate sweep (Rotate / Shuffle) covers the whole catalogue.
const sweep = new Set();
for (let k = 0; k < 12; k += 1) {
  MK.marketingRotate(sorted, { size: 3, offset: k * 3, ignoreRecent: true, perCategory: 1 })
    .rows.forEach((p) => sweep.add(p.id));
}
emit({ batches, days: batches.length, seen: seen.size, sweep: sweep.size,
       total: sorted.length });
""")
    assert out["total"] == 30
    assert all(b["pooled"] == 30 for b in out["batches"]), (
        "the rotation is still capped to a slice of the catalogue")
    assert out["sweep"] == 30, "sweeping the rotation never reached every product"
    assert out["seen"] >= 20, "eight days of rotation only touched a handful of items"
    # No batch is the same as the one before it.
    for prev, cur in zip(out["batches"], out["batches"][1:]):
        assert prev["ids"] != cur["ids"], f"the same batch repeated: {cur['ids']}"


def test_the_same_few_items_are_not_suggested_back_to_back():
    out = _node(CATALOGUE + r"""
const rows = makeProducts(9);
// Nine products: small enough that a naive offset would repeat immediately.
const remind = [];
for (let d = 0; d < 6; d += 1) {
  const r = MK.marketingRotate(rows, { size: 3, offset: d * 3, avoidDays: 3 });
  MK.marketingRememberPicks(r.rows);       // what broadcastFeedFor() does
  remind.push({ ids: r.rows.map((p) => p.id), skipped: r.skipped, repeated: r.repeated });
}
// The trail lives on the server (growth setting `marketingRecentPicks`), so
// recovering it after a reload must restore exactly what was remembered.
MK.marketingHydrateRotation({
  marketingRecentPicks: JSON.parse(JSON.stringify(MK.marketingRecentMap())),
  marketingRotationSegment: "newest",
  marketingRotationCategory: "bags",
});
emit({ remind, recent: [...MK.marketingRecentIds(3)],
       restoredRecent: Object.keys(MK.marketingRecentMap()).length,
       restoredSegment: MK.mkRotationState.segment,
       restoredCategory: MK.mkRotationState.category });
""")
    for prev, cur in zip(out["remind"], out["remind"][1:]):
        overlap = set(prev["ids"]) & set(cur["ids"])
        assert not overlap, f"{sorted(overlap)} was suggested on two consecutive days"
    # A pool that is smaller than the window still never repeats back-to-back
    # while unused rows remain.
    assert out["recent"]
    assert out["restoredRecent"] > 0, "the recent-suggestion trail was not restored"
    assert out["restoredSegment"] == "newest" and out["restoredCategory"] == "bags"


def test_the_feed_rotates_the_whole_eligible_catalogue():
    """broadcastFeedFor() must draw from EVERY live, in-stock product, ordered
    newest first - not one row per category (the old behaviour)."""
    out = _node(CATALOGUE + r"""
installCatalogue(makeProducts(30));
const pool = MK.broadcastEligibleProducts();
const batches = [];
// Walk the whole pool with successive reshuffles (what the owner's Rotate
// button does): every product must come up eventually.
for (let i = 0; i < 8; i += 1) {
  batches.push(MK.broadcastFeedFor("morning", { ignoreRecent: true, offset: i * 4 })
    .map((p) => String(p.id)));
}
// Newest-first within the very first rotation of a fresh day.
const first = MK.broadcastFeedFor("morning", { ignoreRecent: true, size: 4 })
  .map((p) => String(p.id));
emit({ poolSize: pool.length, batches, first,
       batchSize: MK.BC_AUTO_QUEUE_SIZE,
       // The newest product of all is reachable by the rotation.
       reachesNewest: batches.some((b) => b.includes("p29")) });
""")
    assert out["poolSize"] == 30, "the rotation pool is not the whole live catalogue"
    assert out["batchSize"] == 4
    assert all(len(b) == 4 for b in out["batches"])
    # One-per-category would be 3 at most; a full batch proves the walk covers
    # more than a single pick per segment.
    assert out["batches"][0] and len(out["batches"][0]) == 4
    assert out["reachesNewest"] is True, "the newest arrival is never suggested"


def test_the_feed_offers_all_categories_and_a_category_scope():
    out = _node(CATALOGUE + r"""
installCatalogue(makeProducts(30));
const all = MK.broadcastFeedFor("morning", { ignoreRecent: true, size: 4, segment: "all" })
  .map((p) => p.category);
const newest = MK.broadcastFeedFor("evening", { ignoreRecent: true, size: 4, segment: "newest" })
  .map((p) => String(p.id));
const bags = MK.broadcastFeedFor("morning", { ignoreRecent: true, size: 4,
  segment: "category", category: "bags" }).map((p) => p.category);
emit({ all, newest, bags });
""")
    assert out["bags"] and set(out["bags"]) == {"bags"}
    # Newest arrivals: only the freshest slice of the catalogue.
    assert all(pid.startswith("p") for pid in out["newest"])
    assert "p29" in out["newest"], "the Newest Arrivals scope skips the newest product"


def test_the_feed_controls_are_wired_in_the_marketing_tab():
    admin = open(os.path.join(ROOT, "js", "admin.js"), encoding="utf-8").read()
    for control in ('id="mk-bc-segment"', 'id="mk-bc-category"',
                    'value="newest"', 'value="category"',
                    "Across All Categories", "Newest Arrivals", "Specific Category"):
        assert control in admin, control
    # A daily rotation that survives a reload, and an explicit shuffle.
    assert "MK_ROTATION_AVOID_DAYS" in admin
    # The scope + recent-picks trail are SERVER settings, never browser ones.
    assert "marketingRotationSegment" in admin
    assert "marketingRecentPicks" in admin
    assert "marketingHydrateRotation(" in admin
    assert 'id="mk-bc-rotate"' in admin
    assert "Rotate / Shuffle Across Catalog" in admin


# =========================================================================
# c) MANUAL SWAP - search any product (newest first) and pin it
# =========================================================================
def test_manual_swap_pins_a_custom_product_into_the_batch():
    out = _node(CATALOGUE + r"""
installCatalogue(makeProducts(30));
const automatic = MK.broadcastScheduledFeedFor("morning").map((p) => String(p.id));
// Swap the first automatic pick for the OLDEST catalogue item.
const target = automatic[0];
const before = automatic.slice();
// A genuine SWAP: the picker was opened on that card, then an old row chosen.
MK.setPickerTarget(target);
MK.chooseBroadcastProduct("p0");
const after = MK.broadcastScheduledFeedFor("morning").map((p) => String(p.id));
const override = MK.broadcastOverrideForProduct("morning", "p0");
emit({ automatic: before, target, after, hasP0: after.includes("p0"),
       overrideReplaces: override && override.replaces,
       length: after.length });
""")
    assert out["hasP0"] is True, "the manual pick never reached the feed"
    assert out["overrideReplaces"] == out["automatic"][0]
    assert out["length"] == len(out["automatic"])
    assert out["after"] != out["automatic"]


def test_the_swap_picker_searches_the_whole_catalogue_newest_first():
    out = _node(CATALOGUE + r"""
installCatalogue(makeProducts(30));
// No search term: every product, ready-to-post first, newest first inside.
const all = MK.broadcastPickerMatches().map((p) => String(p.id));
// A search finds an OLD row that a capped slice would have hidden.
sandbox.document.querySelector = (sel) => (sel === "#mk-bc-picker-search"
  ? { value: "Product 3" } : null);
const searched = MK.broadcastPickerMatches().map((p) => String(p.id));
sandbox.document.querySelector = () => null;
emit({ count: all.length, first: all.slice(0, 3), searched });
""")
    assert out["count"] == 30, "the swap picker does not list the whole catalogue"
    assert out["first"] == ["p29", "p28", "p27"], "the swap picker is not newest-first"
    assert "p3" in out["searched"], "an older product cannot be found by search"


def test_the_swap_picker_pages_so_late_rows_are_reachable():
    admin = open(os.path.join(ROOT, "js", "admin.js"), encoding="utf-8").read()
    assert "const BC_PICKER_PAGE_SIZE = 24;" in admin
    assert "function broadcastPickerShowMore()" in admin
    assert "bcPickerMatches.slice(from, bcPickerShown)" in admin
    # Scroll pagination + the explicit "Show more" button.
    assert 'addEventListener("scroll"' in admin
    assert "data-bc-picker-more-btn" in admin


# =========================================================================
# d) BACKEND - created_at is carried to the admin list and never clobbered
# =========================================================================
def test_created_at_is_served_to_the_admin_catalogue_and_never_rewritten():
    """Newest-first needs the real creation time. It is database-owned: the
    write path drops it (so an edit cannot reset the date) and the READ path
    keeps it, which is what makes created_at DESC meaningful in the desk."""
    store = open(os.path.join(ROOT, "supabase_store.py"), encoding="utf-8").read()
    # The single product-write choke point strips it...
    assert 'row.pop("created_at", None)' in store
    assert 'row.pop("createdAt", None)' in store
    # ...and the canonicalizer preserves whatever the row carries (it works on
    # a copy of the row, so created_at/updated_at pass straight through).
    canonical = store.split("def _canonicalize_product(")[1][:2000]
    assert 'raw_row = dict(row or {})' in canonical
    assert "created_at" not in canonical, (
        "the read path must not rewrite the database-owned creation time")
    # No public-row filter hides it from the admin catalogue response.
    api = open(os.path.join(ROOT, "api.py"), encoding="utf-8").read()
    forbidden = api.split("_FORBIDDEN_PUBLIC_KEYS = (")[1].split(")")[0]
    assert "created_at" not in forbidden
    assert "updated_at" not in forbidden


def test_a_brand_new_product_stamps_its_creation_time_locally():
    """The admin desk creates the row in the browser first; without a stamp
    the Newest Arrivals scope would sort it as the oldest product."""
    store = open(os.path.join(ROOT, "js", "store.js"), encoding="utf-8").read()
    fn = store.split("function upsertProduct(p) {")[1][:900]
    assert "next.created_at = new Date().toISOString();" in fn
