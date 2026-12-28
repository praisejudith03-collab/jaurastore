"""Checkout completion and homepage-performance non-regression pins."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]


def _read(name):
    return (ROOT / name).read_text(encoding="utf-8")


def test_checkout_has_no_step_strip_and_keeps_required_instructions():
    html = _read("checkout.html")
    # 2026-12-27: the SHOPPING CART / CHECKOUT breadcrumb strip was removed
    # from the checkout page at the owner's request.
    assert 'class="ck-steps"' not in html
    assert "Fill in your details to place your order." in html
    assert "Please send the exact amount for your order to be confirmed." in html
    assert 'data-wa-toggle="nigeria"' not in html
    assert 'data-wa-toggle="benin"' not in html
    assert html.index("Fill in your details to place your order.") < html.index('data-checkout>')
    # Delivery times now live in a collapsed accordion.
    assert 'ck-delivery-times' in html and "<summary" in html
    assert "Lagos (Mainland &amp; Island): within 24 to 72 hours." in html
    assert "within 4 to 12 business days." in html


def test_order_complete_step_exists_only_on_dedicated_success_page():
    success = _read("order-complete.html")
    breadcrumb = re.search(r'<ol class="ck-steps".*?</ol>', success, re.S)
    assert breadcrumb and "ORDER COMPLETE" in breadcrumb.group(0).upper()
    assert 'data-page="order-complete"' in success
    checkout = _read("checkout.html")
    assert 'data-page="order-complete"' not in checkout


def test_place_order_immediately_shows_the_dedicated_success_view():
    app = _read("js/app.js")
    assert "order.submission ? await order.submission" not in app
    assert "const submission = order.submission" in app
    assert 'const target = "order-complete.html?order="' in app
    assert "window.history.replaceState({ orderId: order.id }, \"\", target)" in app
    assert "paintOrderCompleteChrome();" in app
    assert "showOrderDone(order);" in app
    assert app.index("const submission = order.submission") < app.index("showOrderDone(order);")
    # Refreshing the dedicated page can still recover the server copy.
    assert 'window.JA_NET.api("api/orders/" + encodeURIComponent(id))' in app
    # The success view includes the form information the customer entered and
    # tells them where the later payment confirmation will arrive.
    assert 'class="order-customer-info"' in app
    assert 'class="ck-email-confirmation"' in app
    i18n = _read("js/i18n.js")
    assert ("A confirmation message will be sent to your email once your order "
            "and payment are confirmed.") in i18n
    for field in ('customer.name', 'customer.phone', 'customer.email',
                  'customer.address', 'customer.city', 'customer.zone',
                  'customer.country', 'customer.note'):
        assert field in app
    store = _read("js/store.js")
    assert 'Object.defineProperty(order, "submission"' in store
    assert "enumerable: false" in store


def test_homepage_prioritizes_hero_and_defers_external_scripts():
    html = _read("index.html")
    # 2026-12-27: the hero video/static pair is replaced by the swipeable 3D
    # best-seller stack - no smartwatch preload, no hero img anymore.
    assert 'data-best-stack' in html
    assert 'id="hero-video"' not in html and 'hero-static-img' not in html
    assert '<link rel="preload" as="font"' in html
    assert '<link rel="preconnect" href="https://rvkweyipqgsggcnimhxf.supabase.co" crossorigin' in html
    external_scripts = re.findall(r'<script\s+([^>]*\bsrc="[^"]+"[^>]*)>', html)
    early = [attrs for attrs in external_scripts if 'data-early-catalog="1"' in attrs]
    # The external bootstrap is the one deliberate non-deferred script: it
    # starts the catalogue request while the head is still parsing. Every
    # other external script retains deferred first-paint behavior.
    assert len(early) == 1 and "defer" not in early[0]
    deferred = [attrs for attrs in external_scripts if attrs not in early]
    assert deferred and all("defer" in attrs for attrs in deferred)
    assert 'http-equiv="cache-control"' not in html.lower()
    assert 'http-equiv="pragma"' not in html.lower()
