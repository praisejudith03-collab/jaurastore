"""The Deals engine and its bulk-only public storefront contract.

Campaign storage and scheduling remain available as an owner workspace, but
the public /deals page presents only active catalogue bulk/percentage offers.
Seasonal decoration, season-linked campaigns, campaign carousels and gift
fallback rails are intentionally retired.

These tests pin the engine (deals.py) so a future edit cannot:

  * expose a paused / not-yet-started / expired campaign publicly,
  * hard-code a campaign occasion in the public browser bundle,
  * turn catalogue rows with quantity rules of one into discounted offers,
  * lose the honest empty state,
  * resurrect seasonal payloads or the retired fallback gift shelf,
  * regain a purple/blue admin accent or a dual NGN/CFA price string.

Run with:  python3 -m pytest tests/test_deals_engine.py -q
"""
import datetime
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")
os.environ.setdefault("FLASK_ENV", "testing")

import db  # noqa: E402
import deals  # noqa: E402


# --------------------------------------------------------------- normalisation
def test_every_documented_deal_type_is_a_first_class_campaign_type():
    """"Any occasion or deal type I configure" starts with the seven the
    owner named: all of them must be in the engine's own vocabulary."""
    expected = {"flash_sale", "midnight_sale", "combo", "price_reduction",
                "bogo", "coupon", "custom"}
    assert expected <= set(deals.CAMPAIGN_TYPES)
    for kind in expected:
        assert deals.CAMPAIGN_TYPES[kind].strip()


def test_occasion_presets_include_the_owner_list_and_free_text_is_kept():
    presets = set(deals.OCCASION_PRESETS)
    for occasion in ("New Year", "Valentine", "Gifting", "Easter",
                     "Back to School", "Boyfriend Day", "Girlfriend Day",
                     "Kids' Birthdays"):
        assert occasion in presets
    assert "Season's Greetings" not in presets, "season-linked presets are retired"
    custom = deals.normalize_campaign({"occasion": "Cotonou Pop-Up Weekend",
                                       "title": "Pop-up"})
    assert custom["occasion"] == "Cotonou Pop-Up Weekend"


def test_an_unknown_type_becomes_a_custom_promo_instead_of_failing():
    campaign = deals.normalize_campaign({"type": "Bundle Blowout"})
    assert campaign["type"] == "custom"
    assert campaign["customType"] == "Bundle Blowout"
    assert campaign["typeLabel"] == "Bundle Blowout"


def test_tiered_bulk_rows_are_normalised_and_labelled():
    campaign = deals.normalize_campaign({
        "type": "price_reduction",
        "tiers": [{"qty": "15", "percent": "10"}, {"qty": 5, "percent": 5},
                  {"qty": 1, "percent": 90}, {"qty": 3, "percent": 0}],
    })
    assert campaign["tiers"] == [
        {"qty": 5, "percent": 5, "label": "5+ pcs → 5% off"},
        {"qty": 15, "percent": 10, "label": "15+ pcs → 10% off"},
    ]


def test_countdown_modes_are_off_datetime_or_midnight():
    assert deals.COUNTDOWN_MODES == ("off", "datetime", "midnight")
    assert deals.normalize_campaign({"countdown": "nonsense"})["countdown"] == "off"
    assert deals.normalize_campaign({"countdown": "midnight"})["countdown"] == "midnight"


def test_a_campaign_id_is_a_safe_slug_and_never_blank():
    row = deals.normalize_campaign({"id": "New Year / 2027 !!", "title": "X"})
    assert re.match(r"^[a-z0-9-]+$", row["id"])
    assert deals.normalize_campaign({})["id"].startswith("deal-")


# ------------------------------------------------------------------- lifecycle
def _now():
    return datetime.datetime(2026, 12, 31, 22, 0, tzinfo=datetime.timezone.utc)


def test_a_paused_campaign_is_never_live():
    campaign = deals.normalize_campaign({"title": "Paused", "active": False})
    assert deals.campaign_state(campaign, _now())["live"] is False
    assert deals.campaign_state(campaign, _now())["phase"] == "paused"


def test_a_campaign_starts_and_ends_exactly_on_its_stored_times():
    campaign = deals.normalize_campaign({
        "title": "Timed",
        "countdown": "datetime",
        "startsAt": "2026-12-31T20:00:00Z",
        "endsAt": "2027-01-01T00:00:00Z",
    })
    assert deals.campaign_state(campaign, _now())["live"] is True
    before = deals.campaign_state(campaign, datetime.datetime(2026, 12, 31, 19, 0,
                                                             tzinfo=datetime.timezone.utc))
    assert before["live"] is False and before["phase"] == "upcoming"
    after = deals.campaign_state(campaign, datetime.datetime(2027, 1, 1, 0, 1,
                                                            tzinfo=datetime.timezone.utc))
    assert after["live"] is False and after["phase"] == "ended"


def test_a_datetime_countdown_targets_the_stored_end():
    campaign = deals.normalize_campaign({
        "title": "Timed", "countdown": "datetime",
        "endsAt": "2027-01-01T00:00:00Z",
    })
    state = deals.campaign_state(campaign, _now())
    assert state["countdown"]["target"].startswith("2027-01-01T00:00")
    assert state["countdown"]["secondsLeft"] == 2 * 3600


def test_a_midnight_window_only_runs_inside_the_owner_daily_hours():
    """23:00–01:00 (store time, UTC+1) wraps past midnight: 22:00 UTC is
    23:00 local and live, while 12:00 UTC is outside the window."""
    campaign = deals.normalize_campaign({
        "type": "midnight_sale", "countdown": "midnight",
        "dailyStart": "23:00", "dailyEnd": "01:00",
    })
    inside = deals.campaign_state(campaign, _now())
    assert inside["live"] is True
    assert inside["phase"] == "live"
    outside = deals.campaign_state(
        campaign, datetime.datetime(2027, 1, 1, 12, 0, tzinfo=datetime.timezone.utc))
    assert outside["live"] is False
    assert outside["phase"] == "outside-window"


# ------------------------------------------------------------------- persistence
def _clear():
    for row in deals.list_campaigns():
        deals.delete_campaign(row["id"])


def test_campaigns_round_trip_through_storage_and_delete_cleanly():
    db.init_db()
    _clear()
    saved = deals.save_campaign({
        "title": "Valentine Combo", "type": "combo", "occasion": "Valentine",
        "tiers": [{"qty": 15, "percent": 10}],
        "productIds": ["jau-001", "jau-004", "jau-001"],
        "countdown": "datetime", "endsAt": "2099-02-14T23:00:00Z",
    }, "tester")
    rows = deals.list_campaigns()
    assert [r["id"] for r in rows] == [saved["id"]]
    assert rows[0]["tiers"][0]["qty"] == 15
    assert rows[0]["productIds"] == ["jau-001", "jau-004"]
    assert deals.delete_campaign(saved["id"], "tester") is True
    assert deals.list_campaigns() == []
    assert deals.delete_campaign(saved["id"], "tester") is False


def test_editing_a_campaign_keeps_one_row_and_refreshes_the_timestamp():
    db.init_db()
    _clear()
    saved = deals.save_campaign({"title": "One", "occasion": "Easter"}, "tester")
    edited = deals.save_campaign({"id": saved["id"], "title": "Two"}, "tester")
    assert edited["id"] == saved["id"]
    assert edited["title"] == "Two"
    assert edited["occasion"] == "Easter"       # untouched fields survive
    assert len(deals.list_campaigns()) == 1
    _clear()


# ---------------------------------------------------------------- public view
def test_public_payload_never_serves_campaigns_and_counts_bulk_offers():
    db.init_db()
    _clear()
    deals.save_campaign({"title": "Legacy campaign", "active": True,
                         "countdown": "datetime",
                         "endsAt": "2099-01-01T00:00:00Z"}, "tester")
    payload = deals.public_payload(products=[
        {"id": "bulk-1", "online": True, "bulkQty": 15, "bulkPercent": 10},
    ])
    assert payload["ok"] is True
    assert payload["activeCount"] == len(payload["bulk"]["items"]) == 1
    assert payload["campaigns"] == [], "campaigns stay in the owner payload only"
    assert payload["bulk"]["items"][0]["id"] == "bulk-1"
    assert "season" not in payload and "presets" not in payload
    _clear()


def test_zero_active_deals_keeps_the_empty_state_without_gift_rails():
    db.init_db()
    _clear()
    products = [
        {"id": "bulk-1", "online": True, "bulkQty": 1, "bulkPercent": 10},
        {"id": "gift-1", "online": True, "badge": "bestseller"},
        {"id": "hidden-1", "online": False, "bulkQty": 15, "bulkPercent": 10},
    ]
    payload = deals.public_payload(products=products)
    assert payload["activeCount"] == 0
    assert payload["campaigns"] == []
    assert payload["bulk"]["items"] == []
    assert "no active discounts right now" in payload["empty"]["message"]
    assert payload["empty"]["ctaHref"] == "shop.html"
    assert "fallback" not in payload and "season" not in payload


def test_admin_payload_lists_every_campaign_with_its_live_state():
    db.init_db()
    _clear()
    deals.save_campaign({"title": "A", "active": True}, "tester")
    deals.save_campaign({"title": "B", "active": False}, "tester")
    payload = deals.admin_payload(products=[])
    assert len(payload["campaigns"]) == 2
    states = {c["title"]: c["state"]["live"] for c in payload["campaigns"]}
    assert states == {"A": True, "B": False}
    assert payload["presets"]["types"] and payload["presets"]["occasions"]
    _clear()


# --------------------------------------------------------------- storefront
def _read(name):
    with open(os.path.join(ROOT, name), encoding="utf-8") as fh:
        return fh.read()


def test_deals_page_ships_as_a_real_storefront_page():
    html = _read("deals.html")
    assert 'data-page="deals"' in html
    assert 'href="css/atelier.css' in html          # the house stylesheet
    assert 'src="js/deals.js' in html
    assert 'src="js/store.js' in html and 'src="js/app.js' in html
    assert 'id="site-header"' in html and 'id="site-footer"' in html
    # Cart / search / account / wishlist chrome stays intact on the new page.
    assert 'rel="canonical"' in html


def test_the_deals_page_never_hard_codes_an_occasion():
    """Occasions come from the API's presets, not from the page."""
    js = _read("js/deals.js")
    for occasion in ("Valentine", "Easter", "Boyfriend Day", "Girlfriend Day"):
        assert occasion not in js, (
            f"{occasion} is hard-coded in js/deals.js - occasions must come "
            "from the deals engine's presets"
        )
    assert '"api/deals"' in js


def test_deals_sits_in_the_navigation_right_after_home():
    store = _read("js/store.js")
    menu = store[store.index('<nav class="mobile-nav au-menu"'):]
    menu = menu[:menu.index("</nav>")]
    home = menu.index('href="index.html"')
    deals_link = menu.index('href="deals.html"')
    shop = menu.index('href="shop.html"')
    assert home < deals_link < shop, "Deals must sit right after Home in the menu"
    dock = store[store.index('<nav class="dock">'):]
    dock = dock[:dock.index("</nav>")]
    assert 'href="deals.html"' in dock
    assert dock.index('href="index.html"') < dock.index('href="deals.html"') < dock.index('href="shop.html"')
    assert "DEALS_EMBLEM" in store, "the dock must use the custom Deals emblem"


def test_admin_navigation_keeps_deals_one_tap_away_from_home():
    """Round 3 (2026-12-27): the dock is Home, Orders, Products, Money, More.
    Deals stays a first-class admin section — reachable from More, and it still
    keeps its own emblem and desk."""
    admin = _read("js/admin.js")
    nav = admin[admin.index('<nav class="adx-nav">'):]
    nav = nav[:nav.index("</nav>")]
    assert nav.index('navBtn("home")') < nav.index('navBtn("deals")') < nav.index('navBtn("account")')
    docks = admin[admin.index("const ADMIN_DOCK_TABS"):]
    docks = docks[:docks.index("];")]
    assert docks.index('"home"') < docks.index('"money"')
    more = admin[admin.index("const ADMIN_MORE_TABS"):]
    more = more[:more.index("];")]
    assert '"deals"' in more, "Deals must stay reachable behind More"
    assert "deals: \"Deals\"" in admin
    assert "dealsPanel()" in admin and "api/admin/deals" in admin
    # The emblem is the house hang-tag, never a mart cart glyph.
    assert "  deals: `<svg" in admin
    emblem = admin[admin.index("  deals: `<svg"):]
    emblem = emblem[:emblem.index("</svg>")]
    assert "path" in emblem and "circle" in emblem
    assert "cart" not in emblem.lower()


def test_the_retired_lower_bestsellers_shelf_stays_deleted():
    home = _read("index.html")
    assert "data-bestsellers" not in home
    assert 'data-i18n="home.bestsellers"' not in home
    assert "data-hero-wall" in home          # the wall in the hero is the only one
    assert "data-best-stack" not in home     # retired stack section stays retired
    app = _read("js/app.js")
    assert 'document.querySelector("[data-bestsellers]")' not in app


def test_the_hero_wall_shows_each_product_with_its_own_photo_linking_to_its_page():
    app = _read("js/app.js")
    block = app[app.index("function renderHeroWall"):]
    block = block[:block.index("async function renderMostViewed")]
    assert 'class="hero-wall-item" href="${url}"' in block, "tapping a wall photo opens that product"
    assert "JA.mediaHTML" in block, "each wall item must render its own product photo"
    assert "JA.productUrl" in block, "wall photos link through the shop's product URLs"
    page_block = block[block.index("function renderBestSellersPage"):]
    assert "JA.cardHTML" in page_block, "the Best Sellers page reuses shop cards (price + Add to Cart)" 


def test_compare_at_prices_are_red_and_use_the_calculator_font():
    css = _read("css/atelier.css")
    rule = re.search(r"\.price s,\s*\n\.price del,.*?\{(.*?)\}", css, re.S)
    assert rule, "the red strikethrough rule is missing from css/atelier.css"
    body = rule.group(1)
    assert "--ja-red" in body or "#B3261E" in body.upper()
    assert "font-size: inherit" in body
    assert "tabular-nums" in css


def test_one_active_currency_only_in_the_price_formatter():
    store = _read("js/store.js")
    money = store[store.index("function money(n, cur = currency())"):]
    money = money[:money.index("function moneyExact")]
    # One branch per currency - never "₦X / CFA Y" side by side.
    assert 'if (cur === "NGN") return "₦"' in money
    assert 'return val.toLocaleString("en-US") + " CFA"' in money
    # No dual string such as "₦17,000 / CFA 11,500" may ever be composed here.
    assert "/ CFA" not in money and ' + " / " + ' not in money


def test_the_warm_palette_layer_never_allows_purple_blue_or_pink_admin():
    css = _read("css/atelier.css")
    for banned in ("#6f518d", "#5b309f", "#5b29ae", "#7b5ea7", "#965fb0",
                   "#d97dcb", "#000000", "#111111"):
        assert banned not in css.lower(), f"{banned} is not a JauraStore colour"
    assert "--ja-terra: #9e4728" in css.lower()
    assert "--ja-champagne: #d4af6a" in css.lower()
    assert "--ja-sand: #ede4d8" in css.lower()


def test_every_page_loads_the_atelier_layer_after_the_base_stylesheet():
    import glob
    pages = [p for p in glob.glob(os.path.join(ROOT, "*.html"))]
    assert pages
    for page in pages:
        html = _read(os.path.basename(page))
        assert 'css/atelier.css?v=' in html, f"{page} does not load css/atelier.css"
        assert html.index("css/style.css") < html.index("css/atelier.css"), (
            f"{page}: atelier.css must come AFTER style.css")


def test_the_waves_move_on_their_own_and_respect_reduced_motion():
    css = _read("css/atelier.css")
    assert "ja-wave-drift" in css and "animation:" in css
    assert "prefers-reduced-motion" in css
    assert ".ja-waves" in css
    store = _read("js/store.js")
    assert "function mountWaves" in store and "mountWaves()" in store
    assert "overflow-x: clip" in _read("css/style.css")


def test_the_deals_api_routes_are_registered():
    api = _read("api.py")
    for route in ('@api.get("/deals")', '@api.get("/admin/deals")',
                  '@api.post("/admin/deals")', '@api.post("/admin/deals/delete")'):
        assert route in api, f"{route} is missing"
    app = _read("app.py")
    assert '("/deals.html", "0.9", "daily")' in app, "the sitemap must list /deals"
    assert 'def deals_page()' in app, "the clean /deals link must resolve"
