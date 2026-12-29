"""Round 6 (2026-12-28) storefront contracts.

Pins the six owner fixes so they cannot quietly regress:

  1. Home best-seller stack: outer dimensions unchanged, the terracotta
     copy block gives height back to the photo on phones, a BEST SELLERS
     label sits above the stack, and auto-scroll stays.
  2. Three silk ribbons on every storefront page at every scroll depth:
     page bands are transparent over the fixed sheet, reduced-motion
     shoppers keep static ribbons, back-office pages mount none, and the
     ribbons span the full mobile viewport edge-to-edge.
  3. /shop: no "Welcome to Jaura Store." plaque; categories are a
     nowrap, auto-scrolling marquee in the locked order (All, Home &
     Kitchen, Perfume, Bags, then the rest).
  4. Cart treatment + wishlist truthfulness: filled cart glyph/terracotta
     badge and a dressed cart page with checkout/currency logic intact;
     the wishlist badge derives from wishCount() (persisted ∩ catalogue),
     is hidden at zero, and refreshes when the catalogue lands - a stale
     id can never show a phantom "1".
  5. /deals stays bulk-only live, while combo / BOGO / site-wide /
     flash-sale campaign kinds are first-class in the Admin data model
     with a declared capability shape and NO public exposure.
  6. Prior stability rules: CSP bootstrap intact, hidden stock counts
     (stockLineHTML still renders nothing), no stock-verification toasts.

Run with:  python3 -m pytest tests/test_storefront_round6.py -q
"""
import os
import re
import subprocess
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")
os.environ.setdefault("FLASK_ENV", "testing")

import db  # noqa: E402
import deals  # noqa: E402


def _read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as fh:
        return fh.read()


def _round6_css():
    css = _read("css", "atelier.css")
    marker = "Round 6 — waves at every scroll depth"
    assert marker in css, "the Round 6 final-cascade block is missing"
    return css[css.index(marker):]


# ------------------------------------------------------------- 1. best stack
def test_best_stack_outer_dimensions_are_unchanged():
    """The card's outer box is pinned by the pre-existing layers; Round 6
    only reallocates space INSIDE it."""
    css = _read("css", "atelier.css")
    assert "width: min(520px, 92vw);" in css
    assert "height: clamp(300px, 50vw, 360px);" in css
    assert "height: clamp(330px, 96vw, 400px);" in css  # phone height, kept
    round6 = _round6_css()
    # The Round 6 section itself must not resize the stack; the later Final
    # Refresh rounds own the deck's outer box, so scope the check to Round 6.
    round6_only = round6[:round6.index("Final Refresh")]
    assert ".best-stack {" not in round6_only, (
        "Round 6 must not resize the stack container itself")


def test_best_stack_phone_photo_grows_and_copy_compacts():
    round6 = _round6_css()
    # Photo row ~65% / copy row ~35% (was 0.92fr / 1.08fr - copy-heavy).
    assert "grid-template-rows: 1.45fr 0.55fr !important;" in round6  # Round 7: photo grows again
    # The photo fills its (now taller) window instead of letterboxing.
    assert "object-fit: cover !important;" in round6
    # Compact copy block: smaller title/price/button inside the same card.
    assert "padding: 4px 18px 12px !important;" in round6
    assert "min-height: 34px !important;" in round6
    # Desktop copy padding also slimmed so the photo gains room there too.
    assert "padding: 12px 4px 12px 16px !important;" in round6  # Round 7: slimmer copy


def test_best_sellers_tag_sits_in_the_hero_with_the_wall_movement_intact():
    html = _read("index.html")
    hero = html.index('data-hero-wall')
    tag = html.index('hero-brown__tag')
    assert hero < tag, "the wall fills the hero behind the See-all tag"
    assert 'href="bestsellers.html"' in html
    assert 'data-i18n="home.seeAllBestSellers"' in html
    assert "data-best-stack" not in html, "no separate Best Sellers section below the hero"
    i18n = _read("js", "i18n.js")
    assert '"home.bestSellers": "Best Sellers"' in i18n
    assert '"home.bestSellers": "Meilleures ventes"' in i18n
    assert '"home.seeAllBestSellers": "Best sellers' in i18n
    # Upwards movement intact: the measured -50% loop, gated so a picture
    # can never appear twice on screen at once (data-hero-too-few).
    app = _read("js", "app.js")
    block = app[app.index("function renderHeroWall("):]
    block = block[:block.index("async function renderMostViewed")]
    assert "requestAnimationFrame" in block
    assert "heroTooFew" in block
    css = _read("css", "atelier.css")
    assert ".hero-brown__tag" in css
    assert "@media (prefers-reduced-motion: reduce)" in css


# ------------------------------------------------------------------- 2. waves
def test_wave_sheet_is_a_multiribbon_fixed_layer_on_storefront_pages():
    store = _read("js", "store.js")
    mount = store[store.index("function mountWaves()"):]
    mount = mount[:mount.index("const HEART_SVG")]
    # Three wide silk ribbons (peach / terracotta / gold), never on
    # back-office pages.
    ribbons = re.findall(r'wave\("ja-wave-[abc]"', mount)
    assert len(ribbons) == 3, f"expected three silk ribbons, got {len(ribbons)}"
    for cls in ("ja-wave-a", "ja-wave-b", "ja-wave-c"):
        assert cls in mount
    # The ribbons span the full mobile viewport edge-to-edge, clipped so they
    # never add a horizontal scrollbar.
    css = _read("css", "atelier.css")
    assert "width: 200vw !important;" in css
    assert "inset: -4vh 0 !important;" in css
    assert 'pageName === "admin"' in mount and '"accounting"' in mount, (
        "back-office pages must never mount the storefront sheet")
    # Mounted from mountChrome, so every page that mounts chrome gets it.
    chrome = store[store.index("function mountChrome()"):]
    assert "mountWaves()" in chrome[:2000]


def test_page_bands_are_transparent_so_waves_show_at_every_scroll_depth():
    round6 = _round6_css()
    assert "background: transparent !important;" in round6
    for band in ("section", ".ck-hero", ".au-footer", "#site-footer",
                 ".home-hero-static"):
        assert band in round6, band
    assert 'body:not([data-page="admin"]):not([data-page="accounting"]) section' in round6
    # The body ground itself is the sand gradient, never plain white.
    assert "background-color: #EDE4D8 !important;" in round6


def test_reduced_motion_keeps_static_ribbons_instead_of_a_blank_ground():
    css = _read("css", "atelier.css")
    # the waves rule lives in its own reduced-motion block; later blocks
    # (e.g. the brown-hero one at EOF) must not hide it from this check.
    waves = ""
    probe = 0
    while not waves:
        start = css.index("@media (prefers-reduced-motion: reduce)", probe)
        nxt = css.find("\n@media", start + 10)
        segment = css[start:nxt if nxt > 0 else len(css)]
        if ".ja-waves" in segment:
            waves = segment[segment.index(".ja-waves"):]
        probe = start + 10
    assert "animation: none !important;" in waves
    assert "display: none" not in waves.split("}")[0], (
        "reduced-motion must freeze the ribbons, not delete the texture")
    assert "ja-wave-drift" in css and "ja-wave-drift-rev" in css


# ------------------------------------------------------------------ 3. /shop
def test_shop_has_no_welcome_plaque():
    html = _read("shop.html")
    assert "data-shop-greeting" not in html
    assert "shop-greeting__text" not in html
    assert 'data-i18n="shop.welcome"' not in html
    # ...and a cached old page cannot resurrect it.
    assert ".shop-greeting" in _round6_css()


def test_shop_categories_auto_scroll_in_locked_order():
    """/shop category pills are a nowrap, auto-scrolling marquee in the
    locked order (All, Home & Kitchen, Perfume, Bags, then the rest)."""
    app = _read("js", "app.js")
    assert "startCatStripDrift" not in app, "the legacy category strip must not return"
    assert "__jaDrift" not in app
    # The shared marquee helper renders every category as its own pill link,
    # duplicated for a seamless loop, in the order fixed by shopCategoryIds().
    assert "function mountCategoryPills(" in app
    assert "shopCategoryIds()" in app
    assert "cat-pills-track" in app and "cat-pills-dup" in app
    assert "startCatPillsAutoScroll" in app
    assert "encodeURIComponent(id)" in app

    # The /shop rail is a horizontally-scrolling, non-wrapping marquee.
    round6 = _round6_css()
    final = round6[round6.index("Final Refresh"):]
    shop = final[final.index('body[data-page="shop"]'):]
    assert "overflow-x: auto !important;" in shop
    assert "flex-wrap: nowrap !important;" in shop


# ------------------------------------------------------- 4. cart & wishlist
def test_header_cart_uses_the_filled_reference_glyph():
    store = _read("js", "store.js")
    header = store[store.index('<header class="header" data-header>'):]
    header = header[:header.index("</header>")]
    # Filled silhouette (Material cart path), not the old outline glyph.
    assert "M7 18c-1.1 0-1.99.9-1.99 2S5.9 22 7 22s2-.9 2-2-.9-2-2-2z" in header
    assert 'data-cart-icon' in header and 'data-open-mini' in header
    css = _round6_css()
    assert ".cart-3d svg" in css and "fill: var(--ja-terra-deep) !important;" in css
    assert ".cart-3d .badge-count" in css


def test_cart_page_dressing_keeps_currency_and_checkout_logic():
    round6 = _round6_css()
    assert '.cart-table' in round6 and '.summary' in round6
    assert "border-radius: 18px !important;" in round6
    app = _read("js", "app.js")
    cart = app[app.index("function renderCart()"):]
    cart = cart[:cart.index("function orderSummaryLines")]
    # Untouched commerce wiring: one active currency, real totals, checkout.
    assert "JA.cartTotal(cur)" in cart
    assert 'href="checkout.html"' in cart
    assert "data-set=" in cart  # quantity steppers still bound


def test_wishlist_badge_derives_from_verified_persisted_state():
    store = _read("js", "store.js")
    # Sanitized reader: non-array storage reads as empty, ids deduplicated.
    wish_fn = store[store.index("function wish() {"):]
    wish_fn = wish_fn[:wish_fn.index("function isWished")]
    assert "Array.isArray(raw)" in wish_fn
    assert "seen" in wish_fn and "out.push(id)" in wish_fn
    # The count is the catalogue-verified wishlist when the catalogue is in.
    count_fn = store[store.index("function wishCount() {"):]
    count_fn = count_fn[:count_fn.index("function cartDetailed")]
    assert "wishDetailed().length" in count_fn
    assert "wish().length" in count_fn
    # refreshChrome renders ONLY wishCount(), hidden at zero…
    refresh = store[store.index("function refreshChrome() {"):]
    refresh = refresh[:refresh.index("function bindChrome()")]
    assert "const wishN = wishCount();" in refresh
    assert "el.hidden = wishN === 0;" in refresh
    assert "wish().length" not in refresh.split("wishN")[0].split("data-wish-count")[-1]
    # …and re-runs when the catalogue lands (the old phantom-"1" path).
    assert 'document.addEventListener("ja:catalog", refreshChrome);' in store
    # No literal badge numbers in the templates any more.
    dock = store[store.index('<nav class="dock">'):store.index('<nav class="dock">') + 2000]
    assert "data-wish-count>0<" not in dock
    assert "${wishCount()}" in dock
    assert '"hidden"' in dock or "hidden" in dock
    # CSS backstop: a hidden badge never paints.
    assert ".dock-badge[hidden]" in _round6_css()


def test_empty_wishlist_is_exactly_zero():
    store = _read("js", "store.js")
    wish_fn = store[store.index("function wish() {"):]
    wish_fn = wish_fn[:wish_fn.index("function isWished")]
    assert "if (!Array.isArray(raw)) return [];" in wish_fn
    count_fn = store[store.index("function wishCount() {"):]
    count_fn = count_fn[:count_fn.index("function cartDetailed")]
    assert "return wish().length;" in count_fn  # empty persisted list -> 0


# ------------------------------------------------------------- 5. deals data
def _clear_campaigns():
    try:
        db.execute("DELETE FROM growth_settings WHERE key = ?", ("deals_campaigns_json",))
        db.execute("DELETE FROM growth_settings WHERE key = ?",
                   ("deals_bulk_overrides_json",))
    except Exception:
        pass


def test_future_campaign_kinds_have_declared_capabilities():
    for kind in ("flash_sale", "midnight_sale", "site_wide", "combo",
                 "price_reduction", "bogo", "coupon", "custom"):
        assert kind in deals.CAMPAIGN_TYPES, kind
        caps = deals.campaign_capabilities(kind)
        assert set(caps) == {"scope", "countdownAllowed", "requiresProducts",
                             "requiresCode", "secondItemPercent", "tiersAllowed"}
    assert deals.campaign_capabilities("combo")["requiresProducts"] is True
    assert deals.campaign_capabilities("bogo")["secondItemPercent"] is True
    assert deals.campaign_capabilities("coupon")["requiresCode"] is True
    assert deals.campaign_capabilities("price_reduction")["tiersAllowed"] is True
    assert deals.campaign_capabilities("site_wide")["scope"] == "store"
    # Countdown eligibility stays derived from the single urgency list.
    assert deals.campaign_capabilities("flash_sale")["countdownAllowed"] is True
    assert deals.campaign_capabilities("combo")["countdownAllowed"] is False
    assert deals.campaign_capabilities("site_wide")["countdownAllowed"] is False


def test_site_wide_and_combo_save_as_first_class_campaigns():
    site = deals.normalize_campaign({"type": "site_wide", "title": "Storewide"})
    assert site["type"] == "site_wide" and site["typeLabel"] == "Site-Wide Discount"
    combo = deals.normalize_campaign(
        {"type": "combo", "title": "Bundle", "productIds": ["a-1", "b-2"], "percent": 20})
    assert combo["type"] == "combo"
    assert combo["productIds"] == ["a-1", "b-2"] and combo["percent"] == 20
    assert combo["capabilities"]["requiresProducts"] is True
    bogo = deals.normalize_campaign({"type": "bogo", "secondPercent": 100})
    assert bogo["secondPercent"] == 100
    assert bogo["capabilities"]["secondItemPercent"] is True
    # Capabilities are derived from the kind, never from the request body.
    forged = deals.normalize_campaign(
        {"type": "coupon", "capabilities": {"scope": "hacked", "requiresCode": False}})
    assert forged["capabilities"]["scope"] == "code"
    assert forged["capabilities"]["requiresCode"] is True


def test_configured_campaigns_never_reach_the_public_deals_payload():
    db.init_db()
    _clear_campaigns()
    deals.save_campaign({"title": "Combo", "type": "combo", "status": "live",
                         "productIds": ["bulk-1"], "percent": 25}, "tester")
    deals.save_campaign({"title": "Wide", "type": "site_wide", "status": "live",
                         "percent": 10}, "tester")
    deals.save_campaign({"title": "Flash", "type": "flash_sale", "status": "live",
                         "countdown": "datetime", "showCountdown": True,
                         "endsAt": "2099-01-01T00:00:00Z"}, "tester")
    payload = deals.public_payload(products=[
        {"id": "bulk-1", "online": True, "bulkQty": 15, "bulkPercent": 10}])
    assert payload["campaigns"] == []
    assert payload["publicCampaignTypes"] == []
    assert payload["activeCount"] == 1
    assert payload["bulk"]["items"][0]["id"] == "bulk-1"
    assert deals.PUBLIC_CAMPAIGN_TYPES == frozenset()
    # The owner payload carries them, with capabilities, for the workspace.
    admin_payload = deals.admin_payload(products=[])
    kinds = {c["type"] for c in admin_payload["campaigns"]}
    assert {"combo", "site_wide", "flash_sale"} <= kinds
    presets = {t["id"]: t for t in admin_payload["presets"]["types"]}
    assert presets["bogo"]["capabilities"]["secondItemPercent"] is True
    assert presets["site_wide"]["capabilities"]["scope"] == "store"
    _clear_campaigns()


def test_public_deals_frontend_still_renders_bulk_only():
    deals_js = _read("js", "deals.js")
    assert "bulk.items" in deals_js
    assert "payload.campaigns" not in deals_js
    admin = _read("js", "admin.js")
    assert '["site_wide", "Site-Wide Discount"]' in admin


# ------------------------------------------------- 6. preserved stability rules
def test_csp_bootstrap_and_hidden_stock_rules_survive():
    for page in ("index.html", "shop.html", "deals.html"):
        html = _read(page)
        assert "js/boot.js" in html, page  # CSP-safe early bootstrap intact
    store = _read("js", "store.js")
    # Customer-facing stock counts stay hidden; limits still enforced elsewhere.
    assert re.search(r'function stockLineHTML\(p\) \{\s*return "";\s*\}', store)
    # No stock-verification toast was added by this round.
    assert "stock-verification" not in store.lower()
    # Currency logic untouched: the ₦/CFA pill handler and money paths remain.
    assert 'data-cur="NGN"' in store and 'data-cur="CFA"' in store
    # Google Sheets order sync wiring is untouched by this round.
    api = _read("api.py")
    assert "google_sheets" in api


# ------------------------------------------------------------ behaviour (DOM)
def test_round6_behaviour_is_proved_in_a_real_dom():
    """jsdom is a developer dependency (`npm install jsdom`, or JA_JSDOM_DIR),
    so a laptop without it skips. CI installs it and sets JA_REQUIRE_BROWSER,
    where a missing install is a FAILURE. The harness boots the real home
    and shop pages and proves: label above stack, three ribbons, no shop
    plaque, all categories with a marked active state, and - the phantom
    "1" regression - a stale persisted wishlist id renders a hidden badge
    at 0 while a live wish shows 1 and unwishing hides it again."""
    script = os.path.join(ROOT, "tests", "_round6_dom_check.mjs")
    result = subprocess.run(["node", script], cwd=ROOT, text=True,
                            capture_output=True, timeout=900)
    if result.returncode == 3:
        message = ("jsdom is not installed (npm install jsdom, or set "
                   "JA_JSDOM_DIR); the Round 6 DOM check did not run")
        if os.environ.get("JA_REQUIRE_BROWSER") == "1":
            pytest.fail(message + " - CI installs it, so this is a broken build")
        pytest.skip(message)
    assert result.returncode == 0, (
        "a Round 6 DOM contract broke:\n" + result.stdout + "\n" + result.stderr)
    assert "ROUND6 DOM CHECKS PASSED" in result.stdout
