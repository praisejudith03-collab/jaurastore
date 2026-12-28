"""Round 7 (2026-12-28) storefront contracts.

Pins the five owner directives so they cannot quietly regress:

  1. Global category order: All Products (the shop's pseudo-category,
     rendered first by renderShop) > Household items & kitchen equipment
     (`household`) > Perfume (`perfume`) > Bags (`bags`) > every remaining
     category in its existing order - identical on the API list, the JS
     fallback/cache list and data/categories.json.
  2. The running banner + header are ONE sticky group: #site-header
     (their wrapper) is position:sticky; top:0 on storefront pages.
  3. Best-seller stack outer dims unchanged; the terracotta copy block
     gives width AND phone height back to the photo. Product photos fill
     card/PDP windows (cover, no letterbox padding) in the winning CSS
     layer. Wave bands stay transparent at every scroll depth.
  4. PDP: a single ADD TO CART with no price text inside the button and
     no "Buy It Now" anywhere; /deals paints live bulk rows from the
     payload alone on first paint (no empty-state flash).
  5. Stock verification transport: the /api/cart probe retries transient
     failures with a 15s budget and falls back to the local catalogue
     gate (provisional) instead of refusing a valid In Stock item, while
     definitive server answers (out_of_stock / insufficient_stock /
     unknown_product, 400/409) still block the add.

  /shop and /deals category rails auto-scroll as nowrap marquees in the
  locked order (All, Home & Kitchen, Perfume, Bags, then the rest).

Run with:  python3 -m pytest tests/test_storefront_round7.py -q
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")
os.environ.setdefault("FLASK_ENV", "testing")

import api  # noqa: E402


def _read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as fh:
        return fh.read()


PINNED = ["household", "perfume", "bags"]


# ------------------------------------------------------------------- 1. order
def test_api_pins_household_perfume_bags_above_every_order_value():
    rows = [
        {"id": "beauty", "name": "Beauty", "order": -10},
        {"id": "bags", "name": "Bags", "order": 99},
        {"id": "shoes", "name": "Shoes", "order": 0},
        {"id": "perfume", "name": "Perfume", "order": 50},
        {"id": "household", "name": "Household & Kitchen", "order": 42},
    ]
    ordered = [c["id"] for c in api._ordered_categories(rows)]
    assert ordered[:3] == PINNED
    # Remaining categories keep their existing (stored-order) sequence.
    assert ordered[3:] == ["beauty", "shoes"]


def test_api_pin_survives_missing_order_values():
    rows = [{"id": "beauty"}, {"id": "bags"}, {"id": "household"}]
    assert [c["id"] for c in api._ordered_categories(rows)] == [
        "household", "bags", "beauty"]


def test_every_shipped_category_list_carries_the_same_pin():
    disk = json.load(open(os.path.join(ROOT, "data", "categories.json"), encoding="utf-8"))
    assert [c["id"] for c in disk["categories"][:3]] == PINNED

    store = _read("js", "store.js")
    assert 'const PINNED_CATEGORY_IDS = ["household", "perfume", "bags"];' in store
    defaults = store[store.index("const DEFAULT_CATEGORIES = ["):]
    defaults = defaults[:defaults.index("];")]
    first_ids = [defaults.index(f'id: "{cid}"') for cid in PINNED]
    assert first_ids == sorted(first_ids), "fallback list must open with the pinned leaders"
    # Storefront reads pin; the Admin desk reads the stored order as saved.
    assert "normalizeOrder(all, false)" in store
    assert "normalizeOrder(all.filter((c) => !c.hidden), true)" in store

    app = _read("js", "app.js")
    shop_ids = app[app.index("function shopCategoryIds()"):]
    shop_ids = shop_ids[:shop_ids.index("function renderShop()")] \
        if "function renderShop()" in shop_ids else shop_ids[:2000]
    assert "pinnedCategoryIds" in shop_ids, "the /shop pill grid pins the leaders too"


# ------------------------------------------------------------------ 2. sticky
def test_banner_and_header_are_one_sticky_group():
    css = _read("css", "atelier.css")
    block = css[css.index("Round 7 — glued sticky header"):]
    assert "#site-header" in block and "position: sticky !important;" in block
    assert "top: 0 !important;" in block
    # The inner header no longer tries to stick on its own inside a
    # relative wrapper (that is what confined it before).
    assert "#site-header .header" in block and "position: relative !important;" in block
    # Both bars really do live inside the one wrapper.
    store = _read("js", "store.js")
    header = store[store.index("function headerHTML()"):]
    header = header[:header.index("function footerHTML()")] \
        if "function footerHTML()" in header else header[:6000]
    assert 'class="header"' in header and "conv-bar" in header


# ------------------------------------------------------- 3. stack, media, waves
def test_best_stack_outer_box_unchanged_copy_slimmer_photo_bigger():
    css = _read("css", "atelier.css")
    assert "width: min(520px, 92vw);" in css
    assert "height: clamp(300px, 50vw, 360px);" in css
    assert "grid-template-columns: 0.82fr 1.18fr !important;" in css  # desktop copy yields
    assert "grid-template-rows: 1.45fr 0.55fr !important;" in css     # phone photo grows


def test_card_and_pdp_photos_fill_their_windows():
    style = _read("css", "style.css")
    card = style[style.index("product photos FILL their rounded card window"):]
    card = card[:card.index("}")]
    assert "object-fit: cover !important;" in card
    assert "padding: 6px !important;" not in card
    pdp = style[style.index("[data-pdp] img[data-main-img]"):]
    pdp = pdp[:pdp.index("}")]
    assert "object-fit: cover !important;" in pdp
    assert "padding: 8px !important;" not in pdp


def test_wave_bands_stay_transparent_at_round7_specificity():
    css = _read("css", "atelier.css")
    block = css[css.index("Round 7 — glued sticky header"):]
    for band in (".how-bar", ".section-tight", ".band-soft", ".lux-reel"):
        assert band in block, band


def test_shop_and_deals_categories_are_auto_scrolling_marquees():
    """/shop and /deals category rails auto-scroll as nowrap marquees in the
    locked order; the /deals page carries the rail host."""
    css = _read("css", "atelier.css")
    block = css[css.index("Round 7 — glued sticky header"):]
    assert 'body[data-page="shop"]' in block and 'body[data-page="deals"]' in block
    assert "overflow-x: auto !important;" in block
    assert "flex-wrap: nowrap !important;" in block
    app = _read("js", "app.js")
    assert "function mountCategoryPills(" in app
    assert "mountDealsCategoryPills" in app
    assert 'data-deals-cats' in _read("deals.html")


# ------------------------------------------------------------------ 4. PDP/deals
def test_pdp_has_one_add_to_cart_and_no_buy_it_now():
    app = _read("js", "app.js")
    i18n = _read("js", "i18n.js")
    css = _read("css", "atelier.css")
    assert "data-buy-now" not in app and "pdp-buy-now" not in app
    assert ".pdp-buy-now" not in css
    assert "pdp.buyNow" not in i18n
    assert 'label.textContent = inStock ? t("pdp.add") : t("pdp.oos");' in app


def test_deals_first_paint_uses_payload_snapshot_without_empty_flash():
    api_src = _read("api.py")
    deals_api = api_src[api_src.index("def _deals_public_products()"):]
    deals_api = deals_api[:deals_api.index("def deals_public()")] \
        if "def deals_public()" in deals_api else deals_api[:3000]
    for field in ('"image"', '"priceNgn"', '"priceCfa"', '"stock_available"'):
        assert field in deals_api, field

    deals_js = _read("js", "deals.js")
    assert "snapshotProductById" in deals_js
    assert 'aria-busy="true"' in deals_js, "unresolved catalogues hold a loading card, not the empty state"
    assert "stockOf(product, row.variant, fromSnapshot)" in deals_js


# ------------------------------------------------------------------ 5. stock
def test_stock_probe_retries_transient_failures_and_blocks_definitive_ones():
    store = _read("js", "store.js")
    probe = store[store.index("function cartValidationIsDefinitive"):]
    probe = probe[:probe.index("function cartServerError")]
    assert "timeout: 15000" in probe
    assert "provisional: true" in probe
    assert "JA_NET.csrf(true)" in probe, "a stale CSRF token refreshes inside the same add"
    for code in ("out_of_stock", "insufficient_stock", "unknown_product"):
        assert code in probe
    i18n = _read("js", "i18n.js")
    assert "We couldn't verify current stock" not in i18n
    assert "We couldn't verify current stock" not in store.split("function cartValidationDelay")[0].split("cart.verifyFailed")[0][-200:]
