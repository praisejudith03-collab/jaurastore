"""The re-skinned PDP, the image-to-product hop and the seasonal preset.

Owner brief 2026-12-27 (three parts, all guarded here):

1. every product image on Home / Shop / Deals must open that product's PDP,
   while Add to Cart and the wishlist stay independently clickable;
2. the PDP is a cinema-grade gallery (10+ photos, Ken Burns, crossfade, swipe,
   tap-to-zoom, thumbnails) over the signature hierarchy (category link ->
   serif title -> tabular price with a red strikethrough -> colour-dot variant
   pills -> quantity -> "Add to Cart — price" + heart -> brass "Buy It Now"),
   with NO visible SKU and NO shuffle icon;
3. the holiday dressing is scoped to the Admin `christmas_new_year` preset and
   disappears the moment the owner switches it off - no rebuild, no countdown.

Behaviour is proved in a real DOM by `tests/_pdp_seasonal_dom_check.mjs`; the
static half below pins the shipped strings and the settings surface so a
refactor cannot quietly drop either.

Run with: python3 -m pytest tests/test_pdp_gallery_and_seasonal.py -q
"""
import os
import subprocess

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "tests", "_pdp_seasonal_dom_check.mjs")


def _read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as fh:
        return fh.read()


def test_the_pdp_and_seasonal_behaviour_is_proved_in_a_real_dom():
    """jsdom is a developer dependency (`npm install jsdom`, or JA_JSDOM_DIR),
    so a laptop without it skips. CI installs it and sets JA_REQUIRE_BROWSER,
    where a missing install is a FAILURE."""
    result = subprocess.run(["node", SCRIPT], cwd=ROOT, text=True,
                            capture_output=True, timeout=900)
    if result.returncode == 3:
        message = ("jsdom is not installed (npm install jsdom, or set "
                   "JA_JSDOM_DIR); the PDP/seasonal DOM check did not run")
        if os.environ.get("JA_REQUIRE_BROWSER") == "1":
            pytest.fail(message + " - CI installs it, so this is a broken build")
        pytest.skip(message)
    assert result.returncode == 0, (
        "the product page or the seasonal preset broke a contract:\n"
        + result.stdout + "\n" + result.stderr)
    assert "PDP + SEASONAL DOM CHECKS PASSED" in result.stdout


# ---------------------------------------------------------------- the gallery

def test_every_photo_is_a_pre_rendered_frame_not_a_remount():
    app = _read("js", "app.js")
    assert 'class="pdp-slide${i === 0 ? " is-on is-kb" : ""}"' in app, (
        "the first frame must open already visible AND already drifting")
    assert 'data-gal-slide' in app and 'data-pdp-stage' in app
    assert "stageHTML" in app, "the stage renders every photo once"
    # the old behaviour (replace the whole media element per step) is gone
    assert 'slot.innerHTML = mainHTML(n)' not in app, (
        "stepping the gallery must crossfade, never re-mount the frame")


def test_the_gallery_supports_ten_plus_photos():
    app = _read("js", "app.js")
    assert ".slice(0, 20)" in app, "the gallery keeps up to 20 photos"
    css = _read("css", "atelier.css")
    assert ".pdp-thumbs" in css and "overflow-x: auto" in css, (
        "a 10+ photo strip needs its own horizontal scroller")


def test_swipe_zoom_and_reduced_motion_are_all_wired():
    app = _read("js", "app.js")
    assert 'stage.addEventListener("pointerup"' in app, "mouse drag steps the gallery"
    assert 'stage.classList.add("is-zoom")' in app, "tap-to-inspect zoom"
    assert '--zoom-x' in app and '--zoom-y' in app, "zoom follows the touch point"
    css = _read("css", "atelier.css")
    assert "ja-pdp-kenburns" in css and ".pdp-stage.is-zoom" in css
    assert "prefers-reduced-motion: reduce" in css
    reduced = css[css.index("prefers-reduced-motion: reduce"):]
    assert ".pdp-slide" in reduced and "animation: none" in reduced, (
        "the gallery motion must stand still for a reduced-motion visitor")


# --------------------------------------------------------------- the hierarchy

def test_the_signature_hierarchy_is_the_one_rendered():
    app = _read("js", "app.js")
    for hook in ('class="kicker pdp-cat"', 'class="pdp-detail"', "<h1>", 'data-buy-label',
                 'data-buy-now', 'class="opt-dot', 'data-q'):
        assert hook in app, f"{hook} missing from the PDP"
    assert '`${t("pdp.add")} — ${priceText}`' in app, (
        "the primary CTA must read Add to Cart — <live price>")
    # the category label is a real link into the filtered shop
    assert 'href="shop.html?cat=${encodeURIComponent(p.category || "")}"' in app
    # no shuffle icon beside the heart, ever
    css = _read("css", "atelier.css")
    assert "[data-shuffle]" in css and "display: none" in css


def test_the_buy_it_now_button_is_warm_brass_and_not_pink():
    css = _read("css", "atelier.css")
    block = css[css.index(".pdp-buy-now {"):]
    block = block[:block.index("}")]
    assert "var(--ja-champagne)" in block, "gold trim"
    lowered = block.lower()
    for banned in ("#e91e63", "#ff0", "magenta", "pink", "purple", "#00f"):
        assert banned not in lowered, f"{banned} must never reach the Buy It Now button"


def test_no_sku_is_rendered_on_the_storefront_pdp():
    app = _read("js", "app.js")
    pdp = app[app.index("function paintProduct("):]
    pdp = pdp[:pdp.index("function renderProduct(") if "function renderProduct(" in pdp else 30000]
    # a SKU may live in JSON-LD (invisible) but never as shopper-facing markup
    visible = "\n".join(line for line in pdp.splitlines() if "sku:" not in line)
    assert "SKU" not in visible


# ------------------------------------------------------------- seasonal preset

def test_the_preset_is_a_server_setting_with_an_off_switch():
    growth = _read("growth.py")
    assert '"seasonalDecor": "christmas_new_year"' in growth, (
        "Christmas & New Year stays the season the shop opens in")
    vault = growth[growth.index("SEASONAL_PRESETS ="):]
    vault = vault[:vault.index(")") + 1]
    # The full vault, not a single switch: every season the owner asked for.
    for season in ("off", "christmas_new_year", "valentines", "easter",
                   "mothers_day", "fathers_day", "childrens_day", "boyfriends_day",
                   "harmattan", "independence", "black_friday", "custom"):
        assert f'"{season}"' in vault, f"{season} is missing from the season vault"
    assert vault.index('"off"') < vault.index('"christmas_new_year"'), (
        "Off (clean baseline) is the first choice in the picker")
    assert 's["seasonalDecor"] = decor if decor in SEASONAL_PRESETS else "off"' in growth, (
        "an unknown preset value must mean OFF, never half-dressed")
    api = _read("api.py")
    assert 'site["seasonalDecor"] = str(_growth.get("seasonalDecor") or "off")' in api
    # The picker is server-driven, so a season added to growth reaches admin.
    assert 'site["seasonPresets"]' in api


def test_the_owner_can_switch_the_dressing_off_in_admin():
    admin = _read("js", "admin.js")
    assert 'name="seasonalDecor"' in admin
    assert "Season Preset Vault" in admin
    assert '["off","Off (clean baseline)"]' in admin, (
        "Off (clean baseline) is offered first, so a season can always be undone")
    for label in ("Christmas & New Year", "Valentine's Day", "Easter",
                  "Mother's Day", "Father's Day", "Children's Day",
                  "Boyfriend's Day / National Gifting", "Harmattan / Dry Season Edit",
                  "Nigeria & Benin Independence", "Black Friday / Year-End Clearance",
                  "Custom occasion"):
        assert label in admin, f"{label} is missing from the admin vault"
    assert 'seasonalDecor: String(fd.get("seasonalDecor") || "off").trim()' in admin, (
        "the form value must actually be saved with the rest of the settings")
    # Custom occasion carries its own label, accent and optional decor image.
    assert 'name="seasonCustomLabel"' in admin and 'name="seasonCustomAccent"' in admin
    assert 'name="seasonCustomImage"' in admin
    assert "seasonalCustom: {" in admin, "the custom season must be saved with the settings"


def test_the_painter_strips_the_decor_when_the_preset_is_off():
    store = _read("js", "store.js")
    painter = store[store.index("function paintSeasonalDecor()"):]
    painter = painter[:painter.index("function applySiteConfig(")]
    assert 'classList.toggle("has-season", on)' in painter
    assert 'node.remove()' in painter, "the hero pieces are removed, not just faded"
    assert "paintSeasonalDecor()" in store[store.index("function applySiteConfig("):], (
        "the painter must run whenever the live site row lands")


def test_the_decor_is_botanical_brass_and_snow_never_a_mascot():
    store = _read("js", "store.js")
    assert "pineBoughSVG" in store and "brassBellSVG" in store
    assert "#2C4133" in store, "the bough is a deep evergreen, not a cartoon green"
    assert "#D4AF6A" in store, "the bell is brushed champagne brass"
    css = _read("css", "atelier.css")
    assert "ja-bell-swing" in css, "the bell needs its pendulum swing"
    assert "ja-snowfall" in css, "the snow needs its fall"
    assert "ja-plaque-drop" in css, "the shop plaque slides down on load"
    for banned in ("butterfly", "🧸", "🎅"):
        assert banned not in css and banned not in store


def test_the_shop_plaque_keeps_the_house_name_and_hangs_on_chains():
    html = _read("shop.html")
    assert "data-shop-greeting" in html
    assert "Welcome to JauraStore" in html
    assert 'class="shop-greeting__chain shop-greeting__chain--l"' in html
    assert 'class="shop-greeting__silk"' in html
    css = _read("css", "atelier.css")
    assert "body.has-season .shop-greeting__silk" in css, (
        "the ribbon is seasonal dressing, so it must answer to the preset")


def test_the_product_image_opens_the_pdp_from_every_surface():
    store = _read("js", "store.js")
    card = store[store.index("function cardHTML("):]
    card = card[:card.index("function stockLineHTML(") if "function stockLineHTML(" in card else 2500]
    assert 'class="card-media' in card and 'href="${publicUrl}"' in card, (
        "the card's photo is the link to its product page")
    assert 'data-wish=' in card and 'data-add=' in card, (
        "wishlist and Add to Cart stay their own clickable controls")
    app = _read("js", "app.js")
    stack = app[app.index("function renderBestStack("):]
    stack = stack[:stack.index("const cards = [...host.querySelectorAll")]
    assert 'class="bstack-card__photo" href="${url}"' in stack
    deals = _read("js", "deals.js")
    assert '<a class="deal-media__plate" href="' in deals
    assert '<a class="deal-product__media" href="' in deals
