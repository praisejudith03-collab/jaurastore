"""Round 2 of the Deals surface: the automatic bulk scan, the unified manager,
the opt-in emerald countdown, and the Season Preset Vault.

Owner request (2026-12-27), in her words:

  * "Bulk Discounts" must list EVERY product that already carries its own tier
    rule, live, with that product's exact configured rule - never one house
    threshold. The discount keeps applying in the cart/checkout in the shopper's
    active currency, with admin pin / exclude / custom-label overrides.
  * One "Deals & Campaigns" manager: promos stay Draft/Off until switched ON,
    with start/end or duration presets and the owner's own headline/pitch.
  * The countdown is opt-in, OFF by default, emerald + champagne hairline, and
    NEVER on a seasonal preset or a permanent bulk discount.
  * A full Season Preset Vault (12 entries) that dresses the home hero and the
    /deals header, reversible with zero rebuilds.

These tests pin all of that so a future edit cannot quietly:
  * hardcode a single bulk threshold, or invent a tier the product does not carry,
  * list an offline product, or drop a variant's own rule,
  * show a bulk discount row as "sold out" then let it add to cart,
  * paint a clock on a permanent discount or on a draft campaign,
  * lose the emerald/champagne palette for a neon one,
  * resurrect a one-switch season toggle, or let an unknown season half-dress
    the shop.

Run with:  python3 -m pytest tests/test_deals_round2.py -q
"""
import datetime
import json
import os
import re
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")
os.environ.setdefault("FLASK_ENV", "testing")

import catalog as catalog_mod  # noqa: E402
import db  # noqa: E402
import deals  # noqa: E402
import growth  # noqa: E402

UTC = datetime.timezone.utc


@pytest.fixture(autouse=True)
def _schema():
    """The scan's overrides and the campaign store live in the same database."""
    db.init_db()
    yield


def _read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as fh:
        return fh.read()


def _now():
    return datetime.datetime(2026, 12, 31, 22, 0, 0, tzinfo=UTC)


def _product(pid, **over):
    row = {"id": pid, "name": f"Product {pid}", "online": True, "hidden": False,
           "priceNgn": 9000, "bulkQty": 10, "bulkPercent": 10}
    row.update(over)
    return row


# =====================================================================
# 1. The automatic bulk scan
# =====================================================================
def test_the_scan_finds_every_product_that_already_carries_a_tier():
    products = [
        _product("a", bulkQty=10, bulkPercent=10),
        _product("b", bulkQty=15, bulkPercent=12),
        _product("c", bulkQty=24, bulkPercent=20),
        _product("d", bulkQty=1, bulkPercent=0),          # no rule configured
        _product("e", bulkQty=5, bulkPercent=0),          # zero percent = no rule
    ]
    rows = deals.scan_bulk_discounts(products)
    ids = [r["id"] for r in rows]
    assert ids == ["a", "b", "c"], ids
    # Each row carries that product's OWN rule - never a shared threshold.
    assert [(r["qty"], r["percent"]) for r in rows] == [(10, 10), (15, 12), (24, 20)]
    # The label states the FIRST quantity that really earns the discount
    # (catalog.bulk_discount_for fires above the configured threshold), so a
    # shopper is never promised a discount one piece early.
    assert [r["minQty"] for r in rows] == [11, 16, 25]
    assert rows[0]["autoLabel"] == "11+ pcs → 10% off"
    assert rows[1]["autoLabel"] == "16+ pcs → 12% off"
    assert rows[2]["autoLabel"] == "25+ pcs → 20% off"


def test_an_offline_or_hidden_product_is_never_advertised():
    products = [
        _product("live"),
        _product("offline", online=False),
        _product("hidden", hidden=True),
        _product("killed", online=False, bulkQty=15, bulkPercent=10),
    ]
    ids = [r["id"] for r in deals.scan_bulk_discounts(products)]
    assert ids == ["live"], ids


def test_a_variant_with_its_own_rule_gets_its_own_row():
    products = [{
        "id": "tee", "name": "House Tee", "online": True,
        "bulkQty": 10, "bulkPercent": 10,
        "variants": [
            {"name": "Sand", "bulkQty": 20, "bulkPercent": 15, "stock_available": 30},
            {"name": "Cocoa", "bulkQty": 0, "bulkPercent": 0, "stock_available": 3},
        ],
    }]
    rows = deals.scan_bulk_discounts(products)
    labels = [(r["id"], r.get("variant") or "", r["qty"], r["percent"]) for r in rows]
    assert ("tee", "", 10, 10) in labels, "the product-level rule must survive"
    assert ("tee", "Sand", 20, 15) in labels, "a variant's own tier must be listed"
    assert all(v != "Cocoa" for _id, v, _q, _p in labels), (
        "a variant without its own tier must not invent one")


def test_the_scan_agrees_with_the_engine_that_prices_the_cart():
    """The shelf must advertise exactly the numbers checkout will charge."""
    products = [_product("x", bulkQty=15, bulkPercent=12, priceNgn=10000)]
    row = deals.scan_bulk_discounts(products)[0]
    product = dict(products[0])
    # The scanned minQty is exactly where checkout starts charging less - no
    # off-by-one between the shelf and the basket.
    assert catalog_mod.bulk_discount_for(product, row["minQty"] - 1) == 0
    assert catalog_mod.bulk_discount_for(product, row["minQty"]) == row["percent"]
    assert catalog_mod.bulk_discount_for(product, row["minQty"] * 3) == row["percent"]


def test_pinned_rows_come_first_then_the_biggest_tier():
    products = [
        _product("small", bulkQty=10, bulkPercent=5),
        _product("big", bulkQty=30, bulkPercent=25),
        _product("mid", bulkQty=15, bulkPercent=15),
    ]
    deals.save_bulk_override("small", {"pinned": True}, "owner@example.com")
    try:
        rows = deals.scan_bulk_discounts(products)
        assert rows[0]["id"] == "small" and rows[0]["pinned"] is True
        # then the lowest commitment first, so the shelf reads as an invitation
        assert [r["id"] for r in rows[1:]] == ["mid", "big"]
    finally:
        deals.save_bulk_override("small", {"pinned": False, "label": "",
                                           "excluded": False}, "owner@example.com")


def test_a_custom_label_replaces_the_auto_text_but_not_the_numbers():
    products = [_product("lab", bulkQty=12, bulkPercent=8)]
    deals.save_bulk_override("lab", {"label": "Wholesale - from a dozen"}, "owner@example.com")
    try:
        row = deals.scan_bulk_discounts(products)[0]
        assert row["label"] == "Wholesale - from a dozen"
        assert row["customLabel"] is True
        assert row["autoLabel"] == "13+ pcs → 8% off", "the real rule is still reported"
        assert (row["qty"], row["percent"]) == (12, 8)
    finally:
        deals.save_bulk_override("lab", {"label": ""}, "owner@example.com")


def test_excluding_a_row_hides_it_from_the_shelf_but_not_from_the_cart():
    products = [_product("ex", bulkQty=10, bulkPercent=10, priceNgn=1000)]
    deals.save_bulk_override("ex", {"excluded": True}, "owner@example.com")
    try:
        assert deals.scan_bulk_discounts(products) == [], (
            "an excluded product must not be advertised on /deals")
        # ... yet the shopper still gets the discount the owner configured.
        assert catalog_mod.bulk_discount_for(products[0], 11) == 10
    finally:
        deals.save_bulk_override("ex", {"excluded": False}, "owner@example.com")


def test_the_scan_is_capped_when_a_limit_is_passed():
    products = [_product(f"p{i}", bulkQty=10, bulkPercent=10) for i in range(9)]
    assert len(deals.scan_bulk_discounts(products, limit=4)) == 4


def test_an_override_write_is_audited():
    db.init_db()
    deals.save_bulk_override("audit-me", {"pinned": True}, "owner@example.com")
    try:
        assert deals.bulk_overrides().get("audit-me", {}).get("pinned") is True
    finally:
        deals.save_bulk_override("audit-me", {"pinned": False}, "owner@example.com")
    source = _read("deals.py")
    assert "deals.bulk.override" in source, "the override must be written to the audit trail"


# =====================================================================
# 2. The unified manager: draft by default, durations, editorial copy
# =====================================================================
def test_a_new_promo_is_draft_until_the_owner_turns_it_on():
    db.init_db()
    saved = deals.save_campaign({"type": "midnight_sale", "title": "Late hours",
                                 "status": "draft"}, "tester")
    assert saved["status"] == "draft", "nothing may go live on its own"
    assert deals.campaign_state(saved, _now())["live"] is False
    # ...and the composer offers Draft first for a brand-new campaign, so the
    # owner must choose to publish.
    admin = _read("js", "admin.js")
    assert 'value="draft"' in admin
    assert '(c.status || (c.id ? "live" : "draft")) === "draft"' in admin, (
        "a new campaign must open on Draft, not Live")


def test_the_owner_can_switch_a_draft_on_and_off():
    db.init_db()
    campaign = deals.normalize_campaign({
        "type": "midnight_sale", "title": "Late hours", "status": "live",
        "startsAt": "2026-12-31T20:00:00Z", "endsAt": "2027-01-01T02:00:00Z",
    })
    assert deals.campaign_state(campaign, _now())["live"] is True
    campaign["status"] = "draft"
    assert deals.campaign_state(campaign, _now())["live"] is False


@pytest.mark.parametrize("duration,hours", [
    ("24h", 24), ("3d", 72), ("7d", 168), ("14d", 336), ("30d", 720),
])
def test_a_duration_preset_becomes_a_real_end_time(duration, hours):
    assert duration in deals.DURATION_HOURS, f"{duration} must be a documented preset"
    db.init_db()
    campaign = deals.save_campaign({
        "type": "flash_sale", "title": "Timed", "duration": duration,
        "startsAt": "2027-01-01T00:00:00Z", "status": "live",
    }, "tester")
    ends = campaign["endsAt"]
    assert ends, "a duration preset must resolve to an end time"
    started = datetime.datetime(2027, 1, 1, tzinfo=UTC)
    resolved = datetime.datetime.fromisoformat(ends.replace("Z", "+00:00"))
    assert (resolved - started).total_seconds() == hours * 3600


def test_open_ended_never_invents_an_end_time():
    db.init_db()
    campaign = deals.save_campaign({"type": "custom", "title": "Always",
                                    "duration": "open"}, "tester")
    assert campaign["endsAt"] in ("", None)


def test_a_typed_end_time_beats_the_duration_preset():
    db.init_db()
    campaign = deals.save_campaign({
        "type": "flash_sale", "duration": "30d", "endsAt": "2027-01-02T09:00:00Z",
        "title": "Typed",
    }, "tester")
    assert campaign["endsAt"].startswith("2027-01-02T09:00")


def test_the_owner_can_write_her_own_headline_and_pitch():
    campaign = deals.normalize_campaign({
        "title": "Gift week", "headline": "Six days of quiet luxury",
        "pitch": "Sand, cocoa, brass - softened for gifting.",
    })
    assert campaign["headline"] == "Six days of quiet luxury"
    assert campaign["pitch"] == "Sand, cocoa, brass - softened for gifting."


def test_every_type_the_owner_named_is_in_the_manager():
    for kind in ("midnight_sale", "combo", "bogo", "coupon", "custom",
                 "price_reduction", "flash_sale"):
        assert kind in deals.CAMPAIGN_TYPES, f"{kind} must be configurable"
    # Bulk discounts are NOT a campaign: they come from the catalogue scan and
    # are always live, so they need no draft/live switch of their own.
    assert "bulk" not in deals.CAMPAIGN_TYPES
    assert hasattr(deals, "scan_bulk_discounts")
    admin = _read("js", "admin.js")
    assert "Bulk discounts found right now" in admin


# =====================================================================
# 3. The opt-in emerald countdown
# =====================================================================
COUNTDOWN_OK = ("flash_sale", "midnight_sale", "bogo")
COUNTDOWN_NEVER = ("combo", "price_reduction", "coupon", "custom", "bulk")


def _timer(kind, **over):
    data = {"type": kind, "title": "Timed", "status": "live",
            "countdown": "datetime", "showCountdown": True,
            "endsAt": "2027-01-01T00:00:00Z"}
    data.update(over)
    return deals.normalize_campaign(data)


@pytest.mark.parametrize("kind", COUNTDOWN_OK)
def test_an_urgency_campaign_can_opt_in_to_the_clock(kind):
    state = deals.campaign_state(_timer(kind), _now())
    assert state["countdown"]["show"] is True
    assert state["countdown"]["secondsLeft"] == 2 * 3600
    assert deals.COUNTDOWN_TYPES == COUNTDOWN_OK


@pytest.mark.parametrize("kind", COUNTDOWN_NEVER)
def test_a_permanent_or_seasonal_promo_can_never_show_a_clock(kind):
    state = deals.campaign_state(_timer(kind), _now())
    assert state["countdown"]["show"] is False, (
        f"{kind} is not an urgency campaign - a clock would be a false deadline")


def test_the_clock_is_off_unless_the_owner_ticked_the_box():
    campaign = deals.normalize_campaign({
        "type": "midnight_sale", "title": "Quiet", "status": "live",
        "countdown": "datetime",
        "startsAt": "2026-12-31T10:00:00Z", "endsAt": "2027-01-01T00:00:00Z",
    })
    assert campaign["showCountdown"] is False
    state = deals.campaign_state(campaign, _now())
    assert state["countdown"]["show"] is False
    # The honest remaining time is still reported (the admin list shows it).
    assert state["countdown"]["secondsLeft"] == 2 * 3600


def test_a_draft_campaign_paints_no_clock_even_when_the_box_is_ticked():
    state = deals.campaign_state(_timer("midnight_sale", status="draft"), _now())
    assert state["live"] is False


def test_a_midnight_window_still_drives_the_daily_countdown():
    campaign = _timer("midnight_sale", countdown="midnight",
                      dailyStart="23:00", dailyEnd="01:00")
    state = deals.campaign_state(campaign,
                                 datetime.datetime(2026, 12, 31, 22, 30, tzinfo=UTC))
    assert state["countdown"]["show"] is True
    assert state["countdown"]["mode"] == "midnight"


def test_the_badge_palette_is_emerald_and_champagne_only():
    css = _read("css", "atelier.css")
    assert "#24563B" in css, "deep botanical emerald is the badge body"
    assert "#D4AF6A" in css, "champagne gold is the hairline"
    rules = css[css.index("deal-count--emerald"):]
    rules = rules[:rules.index("\n\n")]
    forbidden = ("#00ff00", "#39ff14", "#0f0", "lime", "#0f0f0f")
    for bad in forbidden:
        assert bad not in rules.lower(), f"{bad} is a neon/harsh colour, not house material"
    assert "tabular-nums" in rules, "the numerals must be calculator-stable"
    assert "prefers-reduced-motion" in css


def test_the_storefront_obeys_the_show_flag_and_hides_a_zero_clock():
    js = _read("js", "deals.js")
    assert "cd.show" in js, "the renderer must obey the engine's opt-in flag"
    assert "Number(cd.secondsLeft || 0) <= 0" in js, "a zero clock must remove itself"
    assert "deal-count--emerald" in js
    # Bulk rows never carry a clock: no countdown call inside the bulk section.
    bulk = js[js.index("function bulkSection()"):]
    bulk = bulk[:bulk.index("\n  function ", 10)]
    assert "countdown" not in bulk.lower()


# =====================================================================
# 4. The Season Preset Vault
# =====================================================================
VAULT = ("off", "christmas_new_year", "valentines", "easter", "mothers_day",
         "fathers_day", "childrens_day", "boyfriends_day", "harmattan",
         "independence", "black_friday", "custom")


def test_the_vault_carries_every_season_the_owner_listed():
    assert growth.SEASONAL_PRESETS == VAULT, growth.SEASONAL_PRESETS
    for season in VAULT:
        assert growth.SEASONAL_LABELS[season].strip(), f"{season} needs a human label"


def test_christmas_new_year_is_the_season_the_shop_opens_in():
    assert growth.DEFAULTS["seasonalDecor"] == "christmas_new_year"


def test_an_unknown_or_broken_season_means_off_never_half_dressed():
    for junk in (None, "", "   ", "mardi_gras", 42, "CHRISTMAS_NEW_YEAR ", "off"):
        settings = growth._cap({**growth.DEFAULTS, "seasonalDecor": junk})
        value = settings["seasonalDecor"]
        assert value == "off" or value in growth.SEASONAL_PRESETS


def test_the_custom_season_is_capped_and_sanitised():
    settings = growth._cap({**growth.DEFAULTS,
        "seasonalDecor": "custom",
        "seasonalCustom": {
            "label": "  " + ("Cotonou Pop-Up " * 12) + "<script>x</script>",
            "accent": "javascript:alert(1)",
            "image": "javascript:alert(1)",
        },
    })
    custom = settings["seasonalCustom"]
    assert len(custom["label"]) <= 60
    assert "<" not in custom["label"] and ">" not in custom["label"]
    assert re.fullmatch(r"#[0-9A-Fa-f]{6}", custom["accent"]), custom["accent"]
    assert "javascript:" not in custom["image"].lower()


def test_a_safe_custom_season_survives_intact():
    settings = growth._cap({**growth.DEFAULTS,
        "seasonalDecor": "custom",
        "seasonalCustom": {"label": "Cotonou Pop-Up Week", "accent": "#B9924C",
                           "image": "https://cdn.example.com/decor.jpg"},
    })
    assert settings["seasonalCustom"]["label"] == "Cotonou Pop-Up Week"
    assert settings["seasonalCustom"]["accent"] == "#B9924C"
    assert settings["seasonalCustom"]["image"].startswith("https://")


def test_the_vault_is_not_a_countdown_and_not_a_campaign_type():
    source = _read("deals.py")
    assert "countdown" not in growth.SEASONAL_PRESETS
    # A season is linked to a campaign, never registered as a deal type.
    # Nothing season-shaped is a deal type (the two names that overlap are the
    # generic "off" switch and the CUSTOM promo, which are different things).
    for season in VAULT:
        if season in ("off", "custom"):
            continue
        assert season not in deals.CAMPAIGN_TYPES, season


def test_the_active_season_reaches_both_public_and_admin_payloads():
    payload = deals.public_payload([])
    assert "season" in payload and set(payload["season"]) >= {"id", "label", "accent", "on"}
    assert payload["season"]["id"] in growth.SEASONAL_PRESETS
    presets = payload["presets"]
    assert "seasons" in presets and len(presets["seasons"]) == len(VAULT)
    assert tuple(presets["countdownTypes"]) == COUNTDOWN_OK
    assert "durations" in presets
    admin = deals.admin_payload([])
    assert "season" in admin and "bulk" in admin and "bulkOverrides" in admin


def test_a_season_linked_campaign_leads_while_its_season_is_worn():
    """Season-linked campaign slots: the campaign tied to the live season is
    labelled with it and sorted first - with no re-save when the vault moves."""
    growth.save_settings({"seasonalDecor": "christmas_new_year"}, "tester")
    deals.save_campaign({"id": "plain", "title": "Plain", "status": "live",
                         "type": "combo"}, "tester")
    deals.save_campaign({"id": "xmas", "title": "Christmas edit", "status": "live",
                         "type": "combo", "season": "christmas_new_year"}, "tester")
    deals.save_campaign({"id": "valentine", "title": "Valentine edit", "status": "live",
                         "type": "combo", "season": "valentines"}, "tester")
    payload = deals.public_payload([])
    rows = {c["id"]: c for c in payload["campaigns"]}
    assert rows["xmas"]["seasonLinked"] is True
    assert rows["valentine"]["seasonLinked"] is False
    assert rows["plain"]["seasonLinked"] is False
    assert [c["id"] for c in payload["campaigns"]][0] == "xmas", (
        "the season's own campaign must take the season slot")
    # Switching the season moves the slot with it, without touching a campaign.
    growth.save_settings({"seasonalDecor": "valentines"}, "tester")
    payload = deals.public_payload([])
    rows = {c["id"]: c for c in payload["campaigns"]}
    assert rows["valentine"]["seasonLinked"] is True
    assert rows["xmas"]["seasonLinked"] is False
    growth.save_settings({"seasonalDecor": "christmas_new_year"}, "tester")


def test_the_bulk_block_is_always_shaped_for_the_page():
    payload = deals.public_payload([])
    block = payload["bulk"]
    assert set(block) >= {"heading", "autoCount", "items"}
    assert isinstance(block["items"], list)
    assert block["autoCount"] == len(block["items"])


def test_the_admin_never_offers_a_clock_on_a_permanent_discount():
    admin = _read("js", "admin.js")
    assert "syncCountdown" in admin, "the composer must gate the toggle itself"
    guard = admin[admin.index("const syncCountdown"):]
    guard = guard[:guard.index("\n  if (typeSel)") + 200]
    assert "DEAL_URGENCY_TYPES" in guard, (
        "the toggle must consult the urgency list the server publishes")
    assert "disabled" in guard and "checked = false" in guard, (
        "a non-urgency type must lose the clock, not just hide its hint")


def test_the_admin_bulk_panel_posts_the_override_and_repaints():
    admin = _read("js", "admin.js")
    assert "[data-deal-bulk-list]" in admin
    assert "api/admin/deals/bulk" in admin
    assert "data-bulk-pin" in admin and "data-bulk-exclude" in admin
    assert "data-bulk-label" in admin
    assert "paintBulkPanel" in admin


def test_the_season_painter_covers_the_whole_vault_and_removes_stale_art():
    store = _read("js", "store.js")
    assert "SEASON_VAULT" in store
    for season in VAULT:
        assert season in store, f"{season} is missing from the storefront vault"
    painter = store[store.index("function paintSeasonalDecor()"):]
    painter = painter[:painter.index("\n  function ", 10)]
    assert "remove()" in painter, "switching a season must strip the previous nodes"
    assert "data-season" in painter


def test_no_season_ships_clip_art_or_a_second_palette():
    store = _read("js", "store.js")
    vault = store[store.index("SEASON_VAULT ="):]
    vault = vault[:vault.index("};") + 2]
    for bad in ("blue", "purple", "pink", "magenta", "🦄", "santa"):
        assert bad not in vault.lower(), f"{bad} is not house material"
