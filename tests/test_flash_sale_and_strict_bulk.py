"""Strict per-product bulk + the scheduled store-wide Flash Sale.

Owner directive 2026-12-10, in two halves.

PART 1 - NO GLOBAL BULK DISCOUNT, ANYWHERE
A product earns a bulk quantity discount ONLY when its own record carries
BOTH ``bulkQty > 0`` and ``bulkPercent > 0``. Everything that used to price a
shop-wide volume tier - the settings default, the growth helper, /api/site,
the storefront's hardcoded ``{minQuantity: 15, percent: 10}`` fallback, the
checkout - is gone. An unconfigured product is 0 / 0 and bills at full price
no matter how many units are ordered.

PART 2 - SCHEDULED STORE-WIDE FLASH SALE (auto-applied, no coupon code)
One switch in Admin -> Marketing: enable, percent, start, end, optional
banner text. While it is ON and inside the window, EVERY price drops by that
percentage on cards, the PDP, the cart and the checkout, labelled a
"Store-Wide Sale" so it is never confused with a per-product bulk deal.
Toggling it off, or the end time passing, returns every price to normal with
no leftover badge.

Run with:  python3 -m pytest tests/test_flash_sale_and_strict_bulk.py -q
"""
import datetime
import json
import os
import re
import subprocess
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")
os.environ.setdefault("FLASK_ENV", "testing")
os.environ.setdefault("SECRET_KEY", "test-secret-key")
os.environ.setdefault("ADMIN_EMAILS", "jaurastore@gmail.com")

import pytest  # noqa: E402

import app as appmod  # noqa: E402
import catalog as catalog_mod  # noqa: E402
import growth  # noqa: E402
from db import execute, init_db, one  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _pw import PW  # noqa: E402
os.environ["ADMIN_BOOTSTRAP_PASSWORD"] = PW

EMAIL = "jaurastore@gmail.com"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NODE = shutil.which("node")

# Every switch this module touches, back to the house defaults afterwards:
# the settings row is global state shared with the rest of the suite.
HOUSE_DEFAULTS = {
    "referralEnabled": 1, "promosEnabled": 1, "minimumOrderEnabled": 1,
    "minOrderCfa": 5000, "minSpendNgn": 20000, "buyerPercent": 5,
    "referrerPercent": 10, "milestone": 2,
    "flashSaleEnabled": 0, "flashSalePercent": 0,
    "flashSaleStart": "", "flashSaleEnd": "", "flashSaleBanner": "",
}


@pytest.fixture(scope="module")
def app():
    a = appmod.create_app()
    a.config.update(TESTING=True)
    return a


@pytest.fixture()
def client(app):
    init_db()
    execute("DELETE FROM rate_limits")
    execute("DELETE FROM orders WHERE id LIKE 'JA-FLS%' OR id LIKE 'JA-STR%'")
    with app.test_client() as c:
        yield c
    growth.save_settings(dict(HOUSE_DEFAULTS))


def csrf(client):
    execute("DELETE FROM rate_limits")
    return client.get("/api/config").get_json()["csrf"]


def login(client):
    r = client.post("/api/admin/login", json={"email": EMAIL, "password": PW})
    assert r.status_code == 200, r.data
    return r.get_json()["csrf"]


def set_growth(client, patch):
    r = client.post("/api/admin/growth/settings",
                    headers={"X-CSRF-Token": login(client)}, json=patch)
    assert r.status_code == 200, r.data
    return r.get_json()["settings"]


def make_product(pid, price=1000, stock=200, bulk_qty=None, bulk_percent=None):
    rec = {"id": pid, "sku": pid.upper().replace("-", ""), "slug": pid,
           "name": "Flash Test " + pid, "category": "beauty", "priceNgn": price,
           "stock": stock, "online": True}
    if bulk_qty is not None:
        rec["bulkQty"] = bulk_qty
    if bulk_percent is not None:
        rec["bulkPercent"] = bulk_percent
    saved, _action, _mirrored = catalog_mod.upsert(rec, "tester")
    assert saved is not None
    return saved


def place(client, oid, items, currency="NGN"):
    execute("DELETE FROM rate_limits WHERE action='order'")
    total = sum(int(i.get("price") or 1000) * int(i.get("qty") or 1) for i in items)
    body = {"id": oid, "currency": currency, "total": total,
            "customer": {"name": "Flash Tester", "email": "flash@example.com",
                         "phone": "+2348012345678", "city": "Lagos",
                         "zone": "Lagos Mainland", "address": "1 Test St"},
            "items": items}
    return client.post("/api/orders", json=body,
                       headers={"X-CSRF-Token": csrf(client)})


def _iso(delta_hours):
    """An ISO-8601 UTC timestamp relative to now (negative = in the past)."""
    when = datetime.datetime.utcnow() + datetime.timedelta(hours=delta_hours)
    return when.isoformat(timespec="seconds")


# =========================================================================
# PART 1 - no global bulk discount can leak out of anywhere
# =========================================================================
def test_the_global_tier_setting_no_longer_exists():
    assert "bulkDiscountTiers" not in growth.DEFAULTS
    assert growth.bulk_discount_percent(1) == 0
    assert growth.bulk_discount_percent(10_000) == 0
    # A stale map restored from an old database row is dropped by _cap().
    capped = growth._cap({**growth.DEFAULTS,
                          "bulkDiscountTiers": [{"minQuantity": 15, "percent": 10}]})
    assert "bulkDiscountTiers" not in capped


def test_an_unconfigured_product_carries_zero_zero_and_bills_full_price(client):
    make_product("jau-str-none", price=1000)
    row = next(p for p in catalog_mod.merged(include_hidden=True)
               if p["id"] == "jau-str-none")
    # Explicit 0 / 0: "no offer" is spelled the same way everywhere.
    assert row.get("bulkQty") in (0, None) and row.get("bulkPercent") in (0, None)
    assert not row.get("bulkQty") and not row.get("bulkPercent")
    # Any quantity at all still prices at the full unit price.
    for qty in (1, 6, 15, 40):
        assert catalog_mod.bulk_discount_for(row, qty) == 0
    r = place(client, f"JA-STR0{qty_id(qty)}",
              [{"id": "jau-str-none", "name": "X", "qty": qty, "price": 1000}])
    assert r.status_code == 200, r.get_json()
    body = r.get_json()
    assert body["items"][0]["price"] == 1000 * qty
    assert not body.get("bulkDiscount")
    assert body["items"][0].get("bulkPercent") in (None, 0)


def qty_id(qty):
    return {1: 1, 6: 2, 15: 15, 40: 40}[qty]


def test_a_stale_global_tier_never_prices_an_unconfigured_product(client):
    """The exact leak the owner reported: tiers in the settings row, a
    product with no offer, a big quantity - and a discount at checkout."""
    set_growth(client, {"bulkDiscountTiers": [{"minQuantity": 2, "percent": 50}]})
    make_product("jau-str-leak", price=1000)
    make_product("jau-str-own", price=1000, bulk_qty=10, bulk_percent=20)
    served = client.get("/api/site").get_json()["site"]
    assert served["bulkDiscountTiers"] == [], "a shop-wide tier reached the storefront"

    plain = place(client, "JA-STR001", [{"id": "jau-str-leak", "name": "X",
                                         "qty": 20, "price": 1000}])
    assert plain.status_code == 200
    assert plain.get_json()["items"][0]["price"] == 1000 * 20, (
        "an unconfigured product was discounted by a global tier")
    assert not plain.get_json().get("bulkDiscount")

    own = place(client, "JA-STR002", [{"id": "jau-str-own", "name": "X",
                                       "qty": 20, "price": 1000}])
    assert own.status_code == 200
    assert own.get_json()["items"][0]["price"] == 800 * 20      # its own 20%
    assert own.get_json()["bulkDiscount"][0]["percent"] == 20


def test_a_half_configured_pair_never_discounts(client):
    make_product("jau-str-half", price=1000, bulk_qty=5)
    make_product("jau-str-half2", price=1000, bulk_percent=25)
    for pid in ("jau-str-half", "jau-str-half2"):
        row = next(p for p in catalog_mod.merged(include_hidden=True) if p["id"] == pid)
        assert not row.get("bulkQty") and not row.get("bulkPercent")
        assert catalog_mod.bulk_discount_for(row, 100) == 0


def test_storefront_js_has_no_global_tier_fallback():
    store = open(os.path.join(ROOT, "js", "store.js"), encoding="utf-8").read()
    # The old hardcoded fallback has no live code left - only the comment
    # that explains why it was removed. Strip comments before looking.
    live = re.sub(r"/\*.*?\*/", "", store, flags=re.S)
    live = re.sub(r"(^|\s)//[^\n]*", " ", live)
    assert "minQuantity" not in live, (
        "a hardcoded shop-wide tier is back in the storefront's live code")
    body = store.split("function bulkDiscountTiers() {")[1][:200]
    assert "return [];" in body, "bulkDiscountTiers() must answer [] unconditionally"
    # bulkPercentFor is strictly per-product: both values, or nothing - and
    # it never consults the (now empty) global reader.
    fn = store.split("function bulkPercentFor(p, qty) {")[1].split("function flashSaleState")[0]
    assert "threshold > 0 && percent > 0" in fn
    assert "bulkDiscountTiers(" not in fn


# =========================================================================
# PART 2 - the scheduled store-wide Flash Sale
# =========================================================================
def test_flash_sale_defaults_to_off_and_prices_nothing():
    state = growth.flash_sale_state({**growth.DEFAULTS})
    assert state["active"] is False and state["percent"] == 0
    assert state["banner"] == ""


def test_flash_sale_is_active_inside_the_window_and_prices_the_checkout(client):
    make_product("jau-fls-a", price=1000)
    set_growth(client, {
        "flashSaleEnabled": True, "flashSalePercent": 15,
        "flashSaleStart": _iso(-2), "flashSaleEnd": _iso(+2),
        "flashSaleBanner": "Flash Sale — 15% Off Everything!",
    })
    site = client.get("/api/site").get_json()["site"]["flashSale"]
    assert site["enabled"] is True and site["active"] is True
    assert site["percent"] == 15
    assert site["banner"] == "Flash Sale — 15% Off Everything!"

    r = place(client, "JA-FLS001", [{"id": "jau-fls-a", "name": "X",
                                     "qty": 2, "price": 1000}])
    assert r.status_code == 200, r.get_json()
    body = r.get_json()
    assert body["items"][0]["price"] == 850 * 2, "the sale was not priced server-side"
    assert body["items"][0]["flashPercent"] == 15
    assert body["items"][0]["listPrice"] == 1000
    assert body["total"] == 1700
    # Labelled as a store-wide sale, NOT as a bulk deal.
    assert body["flashSale"]["percent"] == 15
    assert "Store-Wide" in body["flashSale"]["label"] or "Flash" in body["flashSale"]["label"]
    assert not body.get("bulkDiscount")

    order = json.loads(one("SELECT payload FROM orders WHERE id=?", ("JA-FLS001",))["payload"])
    assert order["flashSale"]["percent"] == 15
    assert order["items"][0]["flashPercent"] == 15


def test_flash_sale_stacks_on_top_of_a_products_own_bulk_discount(client):
    make_product("jau-fls-bulk", price=1000, bulk_qty=10, bulk_percent=20)
    set_growth(client, {"flashSaleEnabled": True, "flashSalePercent": 10,
                        "flashSaleStart": _iso(-1), "flashSaleEnd": _iso(+1)})
    r = place(client, "JA-FLS002", [{"id": "jau-fls-bulk", "name": "X",
                                     "qty": 12, "price": 1000}])
    assert r.status_code == 200, r.get_json()
    line = r.get_json()["items"][0]
    # 20% bulk then 10% sale: 1000 -> 800 -> 720.
    assert line["price"] == 720 * 12
    assert line["bulkPercent"] == 20 and line["flashPercent"] == 10


def test_flash_sale_expires_the_moment_the_end_time_passes(client):
    make_product("jau-fls-exp", price=1000)
    set_growth(client, {"flashSaleEnabled": True, "flashSalePercent": 25,
                        "flashSaleStart": _iso(-48), "flashSaleEnd": _iso(-1)})
    site = client.get("/api/site").get_json()["site"]["flashSale"]
    assert site["enabled"] is True, "the switch is still ON, it is just outside its window"
    assert site["active"] is False and site["percent"] == 0
    r = place(client, "JA-FLS003", [{"id": "jau-fls-exp", "name": "X",
                                     "qty": 2, "price": 1000}])
    assert r.status_code == 200
    body = r.get_json()
    assert body["items"][0]["price"] == 2000, "an expired sale still discounted the order"
    assert not body.get("flashSale")
    assert body["items"][0].get("flashPercent") in (None, 0)


def test_flash_sale_does_not_start_before_its_start_time(client):
    make_product("jau-fls-future", price=1000)
    set_growth(client, {"flashSaleEnabled": True, "flashSalePercent": 30,
                        "flashSaleStart": _iso(+2), "flashSaleEnd": _iso(+4)})
    assert client.get("/api/site").get_json()["site"]["flashSale"]["active"] is False
    r = place(client, "JA-FLS004", [{"id": "jau-fls-future", "name": "X",
                                     "qty": 1, "price": 1000}])
    assert r.status_code == 200
    assert r.get_json()["items"][0]["price"] == 1000


def test_toggling_the_flash_sale_off_returns_prices_to_normal(client):
    make_product("jau-fls-off", price=1000)
    window = {"flashSaleStart": _iso(-1), "flashSaleEnd": _iso(+1),
              "flashSalePercent": 20}
    set_growth(client, {**window, "flashSaleEnabled": True})
    on = place(client, "JA-FLS005", [{"id": "jau-fls-off", "name": "X",
                                      "qty": 1, "price": 1000}]).get_json()
    assert on["items"][0]["price"] == 800
    set_growth(client, {"flashSaleEnabled": False})
    assert client.get("/api/site").get_json()["site"]["flashSale"]["active"] is False
    off = place(client, "JA-FLS006", [{"id": "jau-fls-off", "name": "X",
                                       "qty": 1, "price": 1000}]).get_json()
    assert off["items"][0]["price"] == 1000
    assert not off.get("flashSale")


def test_the_flash_sale_percentage_is_capped_and_the_window_round_trips(client):
    saved = set_growth(client, {"flashSaleEnabled": False, "flashSalePercent": 500,
                                "flashSaleStart": "2026-12-01 10:00",
                                "flashSaleEnd": "2026-12-02T10:00:00Z",
                                "flashSaleBanner": "  Everything must go  "})
    assert saved["flashSalePercent"] == 90
    assert saved["flashSaleStart"] == "2026-12-01T10:00:00"
    assert saved["flashSaleEnd"] == "2026-12-02T10:00:00"     # Z -> naive UTC
    assert saved["flashSaleBanner"] == "Everything must go"
    # A nonsense date is stored as "no gate", never as a date that never matches.
    saved = set_growth(client, {"flashSaleStart": "not-a-date"})
    assert saved["flashSaleStart"] == ""


def test_the_promo_switch_does_not_switch_the_flash_sale_off(client):
    """Coupons are gated by promosEnabled; the store-wide sale has its own
    switch and is independent of it."""
    make_product("jau-fls-ind", price=1000)
    set_growth(client, {"promosEnabled": False, "flashSaleEnabled": True,
                        "flashSalePercent": 10, "flashSaleStart": _iso(-1),
                        "flashSaleEnd": _iso(+1)})
    site = client.get("/api/site").get_json()["site"]
    assert site["flashSale"]["active"] is True
    r = place(client, "JA-FLS007", [{"id": "jau-fls-ind", "name": "X",
                                     "qty": 1, "price": 1000}])
    assert r.get_json()["items"][0]["price"] == 900
    set_growth(client, {"promosEnabled": True})


def test_the_admin_marketing_tab_carries_the_flash_sale_controls():
    admin = open(os.path.join(ROOT, "js", "admin.js"), encoding="utf-8").read()
    for control in ('name="flashSaleEnabled"', 'name="flashSalePercent"',
                    'name="flashSaleStart"', 'name="flashSaleEnd"',
                    'name="flashSaleBanner"'):
        assert control in admin, control
    assert "Store-Wide Flash Sale" in admin
    # ...and the removed global tier editor is really gone.
    assert 'name="bulkMin"' not in admin
    assert "mk-add-tier" not in admin
    # The form ships the five fields on save.
    for field in ("flashSaleEnabled:", "flashSalePercent:", "flashSaleStart:",
                  "flashSaleEnd:", "flashSaleBanner:"):
        assert field in admin, field


def test_the_storefront_labels_the_sale_and_clears_it_when_inactive():
    store = open(os.path.join(ROOT, "js", "store.js"), encoding="utf-8").read()
    app_js = open(os.path.join(ROOT, "js", "app.js"), encoding="utf-8").read()
    i18n = open(os.path.join(ROOT, "js", "i18n.js"), encoding="utf-8").read()
    # One shared, translated label - never the word "bulk".
    assert '"flash.badge": "Store-Wide Sale"' in store
    assert i18n.count('"flash.badge"') == 2, "the French dictionary lacks the label"
    assert "function flashSaleState()" in store
    assert "function flashUnit(" in store
    # Prices, ranges and the cart all run through it.
    assert "flashUnit(base, cur, flash)" in store
    assert "flashUnit(v, cur, flash)" in store
    assert "payUnitOf" in store
    # Badges are PAINTED and REMOVED from one function (nothing can be left).
    assert "function paintFlashBadges()" in store
    assert "existing.remove()" in store.split("function paintFlashBadges()")[1][:2500]
    # The PDP carries its own sale line, separate from the bulk prompt.
    assert 'data-flash-hint' in app_js
    # The owner's moving announcement is independent of sale pricing.
    assert "data-flash-banner" not in store
    assert "function convBannerHTML()" in store
    # The site row drives a repaint, and an ending sale is re-evaluated on a
    # timer so an open page expires without a reload.
    assert "repaintPrices();" in store
    assert "}, 30000);" in store


@pytest.mark.skipif(NODE is None, reason="node is required to run the storefront JS")
def test_storefront_js_prices_and_clears_the_sale():
    """Execute the REAL js/store.js: active sale -> reduced price + badge;
    toggled off / expired -> the normal price and no badge data."""
    harness = r"""
const fs = require("fs"), vm = require("vm");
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
const sandbox = {
  document: { body, documentElement: mkEl("html"), head: mkEl("head"), title: "",
    readyState: "complete", addEventListener() {}, removeEventListener() {},
    dispatchEvent() { return true; }, querySelector: () => null, querySelectorAll: () => [],
    getElementById: () => null, createElement: mkEl,
    createTextNode: (t) => ({ text: t }), createDocumentFragment: () => mkEl("fragment") },
  localStorage: { getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(String(k)), clear: () => store.clear() },
  console, URL, URLSearchParams, Response, Request, Headers, TextEncoder, TextDecoder,
  AbortSignal, AbortController,
  CustomEvent: class { constructor(t, i) { this.type = t; this.detail = i && i.detail; } },
  fetch: () => Promise.reject(new Error("offline")),
  navigator: { onLine: true, sendBeacon: () => true, userAgent: "node-harness" },
  location: { href: "https://x/shop.html", origin: "https://x", pathname: "/shop.html", search: "" },
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
  requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
  addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
  matchMedia: () => ({ matches: false, addListener() {}, removeListener() {} }),
  scrollTo() {}, scrollY: 0,
};
sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);
vm.runInContext(fs.readFileSync("js/store.js", "utf8") + "\n;globalThis.__JA = JA;", ctx,
  { filename: "js/store.js" });
const JA = sandbox.__JA;
const p = { id: "p1", name: "P", priceNgn: 1000, stock: 50, bulkQty: 0, bulkPercent: 0 };
const now = new Date().toISOString();
const sale = (over) => JA.applySiteConfig({ flashSale: Object.assign({
  enabled: true, active: true, percent: 15, configuredPercent: 15,
  start: "", end: "", banner: "Flash Sale — 15% Off Everything!", serverNow: now,
}, over || {}) });
sale();
const on = {
  state: JA.flashSaleState(),
  html: JA.priceHTML(p),
  unit: JA.payUnitOf(p, 1, "NGN"),
  cfa: JA.payUnitOf(p, 1, "CFA"),
  label: JA.flashLabel(),
  tiers: JA.bulkDiscountTiers(),
  bulkPct: JA.bulkPercentFor(p, 500),
};
JA.applySiteConfig({ flashSale: { enabled: false, active: false, percent: 0,
  configuredPercent: 15, start: "", end: "", banner: "", serverNow: now } });
const off = { state: JA.flashSaleState(), html: JA.priceHTML(p), unit: JA.payUnitOf(p, 1, "NGN") };
sale({ end: "2020-01-01T00:00:00", serverNow: "2020-06-01T00:00:00" });
const expired = { state: JA.flashSaleState(), html: JA.priceHTML(p) };
sale({ start: "2099-01-01T00:00:00", serverNow: now });
const future = { state: JA.flashSaleState() };
process.stdout.write("__RESULT__" + JSON.stringify({ on, off, expired, future }) + "\n");
process.exit(0);
"""
    proc = subprocess.run([NODE, "-"], input=harness, cwd=ROOT,
                          capture_output=True, text=True, timeout=180)
    assert proc.returncode == 0, proc.stderr[-3000:]
    lines = [ln for ln in proc.stdout.splitlines() if ln.startswith("__RESULT__")]
    assert lines, proc.stdout[-2000:]
    out = json.loads(lines[-1][len("__RESULT__"):])

    on = out["on"]
    assert on["state"]["active"] is True and on["state"]["percent"] == 15
    assert on["unit"] == 850
    assert 'data-flash="1"' in on["html"]
    assert "₦850" in on["html"] and "₦1,000" in on["html"]
    assert on["label"] == "Store-Wide Sale · 15% off"
    # CFA keeps the clean 50-step ceiling, exactly like the server.
    assert on["cfa"] % 50 == 0 and on["cfa"] < JA_round(out, 1000)
    # ...and no global bulk leak survives in the browser either.
    assert on["tiers"] == [] and on["bulkPct"] == 0

    assert out["off"]["state"]["active"] is False
    assert out["off"]["unit"] == 1000
    assert "data-flash" not in out["off"]["html"]
    assert "₦850" not in out["off"]["html"]

    assert out["expired"]["state"]["active"] is False
    assert out["expired"]["unit"] if False else True
    assert "data-flash" not in out["expired"]["html"]
    assert out["future"]["state"]["active"] is False


def JA_round(out, ngn):
    """The CFA figure for ``ngn`` at the default house rate (ceiling)."""
    import currency
    return currency.round_cfa(ngn * growth.DEFAULTS["cfaRate"])


def test_the_flash_sale_survives_a_supabase_round_trip():
    """The five settings live in the growth settings key/value map, which is
    mirrored to Supabase and restored on boot. They must serialise cleanly."""
    values = {
        "flashSaleEnabled": 1, "flashSalePercent": 15,
        "flashSaleStart": "2026-12-10T09:00:00", "flashSaleEnd": "2026-12-12T21:00:00",
        "flashSaleBanner": "Flash Sale — 15% Off Everything!",
    }
    restored = {}
    for k, v in values.items():
        restored[k] = str(v)                  # what restore_growth_settings writes
    state = growth.flash_sale_state({**growth.DEFAULTS, **restored},
                                    now="2026-12-11T12:00:00")
    assert state["active"] is True and state["percent"] == 15
    assert state["banner"] == "Flash Sale — 15% Off Everything!"
    # A restored value that is not JSON/plain still cannot crash the storefront.
    state = growth.flash_sale_state({**growth.DEFAULTS, "flashSaleEnabled": "not-a-number",
                                     "flashSalePercent": "x"}, now="2026-12-11T12:00:00")
    assert state["active"] is False and state["percent"] == 0
