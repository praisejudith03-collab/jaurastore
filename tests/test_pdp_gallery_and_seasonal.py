"""PDP gallery, product links, and the clean storefront contract."""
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
    assert "PDP + STOREFRONT DOM CHECKS PASSED" in result.stdout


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
                 'class="opt-dot', 'data-q'):
        assert hook in app, f"{hook} missing from the PDP"
    # Round 7 (owner directive): ONE purchase action on the PDP - a single
    # ADD TO CART with NO price text inside the button (the live price stays
    # in the price block above), and no "Buy It Now" anywhere.
    assert "data-buy-now" not in app, "the PDP must not render a Buy It Now button"
    assert '${t("pdp.add")} —' not in app, "no price text inside the ADD TO CART button"
    assert 'label.textContent = inStock ? t("pdp.add") : t("pdp.oos");' in app
    # the category label is a real link into the filtered shop
    assert 'href="shop.html?cat=${encodeURIComponent(p.category || "")}"' in app
    # no shuffle icon beside the heart, ever
    css = _read("css", "atelier.css")
    assert "[data-shuffle]" in css and "display: none" in css


def test_there_is_no_buy_it_now_button_or_styles_anywhere():
    """Round 7 supersedes the old brass-button pin: the owner removed
    "BUY IT NOW" outright, so neither the button, its handler, its styles
    nor its copy keys may ship."""
    app = _read("js", "app.js")
    css = _read("css", "atelier.css")
    i18n = _read("js", "i18n.js")
    assert "data-buy-now" not in app and "pdp-buy-now" not in app
    assert ".pdp-buy-now" not in css
    assert "pdp.buyNow" not in i18n and "Buy It Now" not in i18n


def test_no_sku_is_rendered_on_the_storefront_pdp():
    app = _read("js", "app.js")
    pdp = app[app.index("function paintProduct("):]
    pdp = pdp[:pdp.index("function renderProduct(") if "function renderProduct(" in pdp else 30000]
    # a SKU may live in JSON-LD (invisible) but never as shopper-facing markup
    visible = "\n".join(line for line in pdp.splitlines() if "sku:" not in line)
    assert "SKU" not in visible


# ------------------------------------------------------ clean storefront

def test_seasonal_settings_and_painter_are_removed():
    for name in ("api.py", "js/admin.js", "js/store.js"):
        source = _read(name)
        for removed in ("seasonalDecor", "seasonalCustom", "SEASONAL_PRESETS", "SEASON_VAULT"):
            assert removed not in source, (name, removed)
    growth = _read("growth.py")
    assert "SEASONAL_PRESETS" not in growth
    assert '"seasonalDecor":' not in growth
    assert '"seasonalCustom":' not in growth
    css = _read("css", "atelier.css")
    for removed in ("ja-pine", "ja-bell", "ja-snow", "deals-season", "has-season"):
        assert removed not in css, removed


def test_the_shop_has_no_welcome_plaque_at_all():
    # Owner directive 2026-12-28: the hanging "Welcome to Jaura Store."
    # banner above the shop hero is removed entirely (it duplicated the
    # wordmark banner below it). Nothing of the plaque may render.
    html = _read("shop.html")
    assert "data-shop-greeting" not in html
    assert "shop-greeting__text" not in html
    for removed in ("shop-greeting__chain", "shop-greeting__silk",
                    "shop-greeting__bell", "shop-greeting__snow"):
        assert removed not in html, removed



def test_the_product_image_opens_the_pdp_from_every_surface():
    store = _read("js", "store.js")
    card = store[store.index("function cardHTML("):]
    card = card[:card.index("function stockLineHTML(") if "function stockLineHTML(" in card else 2500]
    assert 'class="card-media' in card and 'href="${publicUrl}"' in card, (
        "the card's photo is the link to its product page")
    assert 'data-wish=' in card and 'data-add=' in card, (
        "wishlist and Add to Cart stay their own clickable controls")
    app = _read("js", "app.js")
    wall = app[app.index("function renderHeroWall("):]
    wall = wall[:wall.index("host.innerHTML = cols.map")]
    assert 'class="hero-wall-item" href="${url}"' in wall, "a hero wall photo links to its product page"
    deals = _read("js", "deals.js")
    assert '<a class="bulk-row__media" href="' in deals
