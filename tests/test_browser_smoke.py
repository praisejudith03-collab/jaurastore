"""Real Chromium/mobile smoke tests. No live shop writes or GitHub pushes."""
import os
import threading
import time

import pytest
from playwright.sync_api import sync_playwright, expect
from werkzeug.serving import make_server

import app as appmod
from config import Config
from db import execute
from _pw import PW


# CI installs chromium (`.github/workflows/ci.yml`). There, a browser that will
# not launch is a broken build, not a reason to skip - otherwise this whole
# module reports green having opened no page at all. Locally the switch stays
# off and the tests skip with a printed reason (`pytest -rs`).
REQUIRE_BROWSER = os.environ.get("JA_REQUIRE_BROWSER", "").strip().lower() not in (
    "", "0", "false", "no", "off")


@pytest.fixture()
def live_shop(monkeypatch, tmp_path):
    import db
    import api
    import catalog
    monkeypatch.setattr(catalog, "CATALOG_FILE", str(tmp_path / "catalog.json"))
    from pathlib import Path
    # The older suite keeps thread-local SQLite connections and mutable category
    # files. Give the browser server its own database and canonical categories.
    monkeypatch.setattr(Config, "DB_PATH", str(tmp_path / "browser.db"))
    monkeypatch.setattr(Config, "UPLOAD_DIR", str(tmp_path / "uploads"))
    monkeypatch.setattr(db, "_local", threading.local())
    cats = tmp_path / "categories.json"
    cats.write_bytes((Path(__file__).resolve().parents[1] / "data/categories.json").read_bytes())
    monkeypatch.setattr(api, "CATEGORIES_FILE", str(cats))
    monkeypatch.setenv("ADMIN_MASTER_PASSWORD", PW)
    app = appmod.create_app()
    app.config.update(TESTING=True)
    execute("DELETE FROM rate_limits")
    server = make_server("127.0.0.1", 0, app, threaded=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_port}"
    server.shutdown()
    thread.join()


@pytest.fixture()
def mobile():
    with sync_playwright() as pw:
        try:
            browser = pw.chromium.launch(
                executable_path=os.environ.get("CHROMIUM_EXECUTABLE"),
                args=["--no-sandbox", "--disable-dev-shm-usage"])
        except Exception as exc:
            if REQUIRE_BROWSER:
                pytest.fail(
                    "JA_REQUIRE_BROWSER is set but chromium could not launch, so "
                    f"no page was ever opened: {exc}")
            pytest.skip(f"Playwright chromium not available: {exc}")
        context = browser.new_context(viewport={"width": 390, "height": 844},
                                      is_mobile=True, has_touch=True, service_workers="block")
        context.add_init_script(
            "try { sessionStorage.setItem('jaura_welcome_seen', '1'); } catch (e) {}"
        )
        page = context.new_page()
        errors = []

        def capture_page_error(error):
            message = str(error)
            # The marketing email preview is intentionally sandboxed without
            # allow-same-origin. Browser access to storage/service workers from
            # that opaque-origin frame is blocked by design, not an app error.
            lower = message.lower()
            if ("service worker is disabled because the context is sandboxed" in lower
                    or "document is sandboxed and lacks the 'allow-same-origin' flag" in lower):
                return
            errors.append(message)

        page.on("pageerror", capture_page_error)
        yield page
        browser.close()
        assert not errors, errors


def open_admin_tab(page, tab):
    """Click an admin section through the pinned bottom dock (2026-09-12).

    The five primary sections sit in the dock itself; Categories, Delivery,
    Settings and Account live behind its "More" sheet, so open the sheet
    first when the tab is not visible yet.
    """
    btn = page.locator(f'[data-tab="{tab}"]:visible').first
    if btn.count() == 0:
        page.locator("[data-admin-more]").click()
    page.locator(f'[data-tab="{tab}"]:visible').first.click()


_HEADER_BOXES_JS = """() => {
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  };
  const header = document.querySelector("#site-header");
  const at = (sel) => (header ? rect(header.querySelector(sel)) : null);
  return {
    menu: at(".header-slot--left [data-open-menu]"),
    logo: at(".logo"),
    right: at(".header-slot.nav-right"),
    controls: header ? Array.from(header.querySelectorAll(
      ".header-slot.nav-right button, .header-slot.nav-right a")).map(rect) : [],
    diagnostics: header ? {
      bodyClass: document.body.className,
      display: getComputedStyle(header).display,
      visibility: getComputedStyle(header).visibility,
      sheets: Array.from(document.styleSheets).map((s) => s.href || "inline"),
      fonts: document.fonts ? document.fonts.status : "n/a",
    } : null,
  };
}"""


def _box(locator, timeout=15000):
    """A non-empty box for ``locator``, waiting for the layout to settle.

    Playwright answers ``None`` for an element whose box is empty, so a chrome
    repaint or a font swap racing the measurement used to break CI with
    "TypeError: 'NoneType' object is not subscriptable" - a test-side race that
    said nothing about the layout. Wait for a real box first: a genuine
    collapse then fails loudly with the selector in the message, and a
    transient one simply settles.
    """
    deadline = time.monotonic() + timeout / 1000.0
    box = None
    while True:
        box = locator.bounding_box()
        if box and box["width"] > 0 and box["height"] > 0:
            return box
        if time.monotonic() >= deadline:
            raise AssertionError(
                f"no measurable box for {locator!r} within {timeout}ms: {box!r}")
        time.sleep(0.05)


_HEADER_SETTLED_JS = """() => {
  const header = document.querySelector("#site-header");
  const ok = (sel) => {
    const el = header && header.querySelector(sel);
    const r = el && el.getBoundingClientRect();
    return Boolean(r && r.width > 0 && r.height > 0);
  };
  return ok(".header-slot--left [data-open-menu]") && ok(".logo")
    && ok(".header-slot.nav-right");
}"""


def _header_boxes(page, timeout=15000):
    """The three header slots + the right-hand controls, read in ONE JS turn.

    The header is re-mounted whenever the storefront repaints its chrome, so
    measuring across several protocol round-trips can land on a detached or
    not-yet-laid-out node and come back ``None``. Wait for all three rects to
    be non-empty, then read them atomically; if the layout never settles, the
    failure carries the computed styles and the loaded style sheets so the CI
    annotation alone is enough to diagnose it.
    """
    try:
        page.wait_for_function(_HEADER_SETTLED_JS, timeout=timeout)
    except Exception as exc:
        raise AssertionError(
            "the header never settled into a measurable layout: "
            f"{page.evaluate(_HEADER_BOXES_JS)}") from exc
    return page.evaluate(_HEADER_BOXES_JS)


@pytest.mark.parametrize("path", ["/", "/shop.html", "/categories.html", "/faq.html",
                                  "/cart.html", "/checkout.html", "/product.html"])
def test_mobile_headers_and_shop(mobile, live_shop, path):
    mobile.goto(live_shop + path)
    logo = mobile.locator("#site-header .logo img")
    expect(logo).to_be_visible()
    assert logo.evaluate("img => img.complete && img.naturalWidth > 0")
    search = mobile.locator("#site-header [data-open-search]")
    expect(search).to_be_visible()
    search.click()
    expect(mobile.locator("[data-search-input]")).to_be_visible()
    if path == "/shop.html":
        expect(mobile.locator("[data-shop-grid] > *").first).to_be_visible()
        assert mobile.locator("[data-shop-grid] > *").count() > 0
    if path == "/categories.html":
        expect(mobile.locator("[data-cat-list] a").first).to_have_attribute("href", "shop.html?cat=household")


def test_advanced_actions(mobile, live_shop, monkeypatch):
    import repo_sync
    monkeypatch.setattr(Config, "GITHUB_TOKEN", "test-configured-not-a-real-token")
    # The button is only usable on a deployed production/staging instance
    # (repo_sync.repo_sync_blocked_reason always refuses under pytest, since
    # tests must never touch the git repository). Simulate the deployed case:
    # this test exercises the BUTTON (it calls regenerate and reports the
    # real result honestly), not the gate itself.
    monkeypatch.setattr(repo_sync, "repo_sync_blocked_reason", lambda: None)
    calls = []

    def sync(**kwargs):
        calls.append(kwargs)
        return True, {"committed": True, "pushed": True, "branch": "test"}

    monkeypatch.setattr(repo_sync, "regenerate", sync)
    response = mobile.request.post(live_shop + "/api/admin/login",
                                   data={"email": "jaurastore@gmail.com", "password": PW})
    assert response.ok, response.text()
    mobile.goto(live_shop + "/admin.html")
    open_admin_tab(mobile, "account")
    mobile.get_by_text("Advanced settings", exact=True).click()
    expect(mobile.locator("#sync-github")).to_be_visible()
    status = mobile.locator("#sync-status")
    mobile.locator("#retry-sync").click()
    expect(status).to_contain_text("Retry complete")
    mobile.locator("#reload-cat").click()
    expect(status).to_contain_text("Catalogue reloaded from the server:")
    expect(mobile.locator("#reload-cat")).to_be_enabled()
    mobile.locator("#sync-github").click()
    expect(status).to_contain_text("Synced and pushed to GitHub (test)")
    assert calls == [{"commit": True, "push": True}]
    # Status refresh must not erase the actual result.
    expect(mobile.locator("#sync-github")).to_be_enabled()

    monkeypatch.setattr(repo_sync, "regenerate", lambda **kw: (False, {"error": "GitHub unavailable"}))
    mobile.locator("#sync-github").click()
    expect(status).to_contain_text("Failed: GitHub unavailable")
    expect(mobile.locator("#sync-github")).to_be_enabled()

    mobile.route("**/api/catalog?all=1", lambda route: route.fulfill(status=503, json={"error": "offline"}))
    mobile.locator("#reload-cat").click()
    expect(status).to_contain_text("Failed:")
    expect(mobile.locator("#reload-cat")).to_be_enabled()

    # A stranded product fails visibly, rather than resolving as 'all synced'.
    mobile.evaluate("localStorage.setItem('jaura_custom_products', JSON.stringify([{id:'test-stranded', name:'Test', priceNgn:100}]))")
    mobile.route("**/api/admin/products", lambda route: route.fulfill(status=401, json={"error": "Session expired"}))
    mobile.locator("#retry-sync").click()
    expect(status).to_contain_text("Failed:")
    expect(mobile.locator("#retry-sync")).to_be_enabled()

    # A queued mutation must be forced through its retry backoff and awaited.
    mobile.unroute("**/api/admin/products")
    mobile.route("**/api/admin/products", lambda route: route.fulfill(status=503, json={"error": "Offline"}))
    mobile.locator("#retry-sync").click()
    expect(status).to_contain_text("Failed:")
    assert mobile.evaluate("JA_NET.pending()") > 0
    mobile.unroute("**/api/admin/products")
    mobile.route("**/api/admin/products", lambda route: route.fulfill(json={
        "ok": True, "product": {"id": "test-stranded", "name": "Test", "priceNgn": 100}}))
    mobile.locator("#retry-sync").click()
    expect(status).to_contain_text("Retry complete")
    assert mobile.evaluate("JA.syncPending()") == 0


@pytest.mark.parametrize("width", [320, 360, 375, 390, 414, 680, 1440])
def test_header_controls_do_not_overlap(mobile, live_shop, width):
    """Option A (owner request 2026-09-27): menu left, logo centred, search +
    cart right - at every width the three slots stay on one row, never
    overlap, and never leave the viewport."""
    mobile.set_viewport_size({"width": width, "height": 844})
    mobile.goto(live_shop + "/shop.html")
    menu = mobile.locator("#site-header .header-slot--left [data-open-menu]")
    expect(menu).to_be_visible()
    logo = mobile.locator("#site-header .logo")
    expect(logo).to_be_visible()
    right = mobile.locator("#site-header .header-slot.nav-right")
    expect(right).to_be_visible()
    boxes = _header_boxes(mobile)
    m, a, b = boxes["menu"], boxes["logo"], boxes["right"]
    # one row: the vertical centres agree within 2px
    assert abs((m["y"] + m["height"] / 2) - (a["y"] + a["height"] / 2)) <= 2
    assert abs((a["y"] + a["height"] / 2) - (b["y"] + b["height"] / 2)) <= 2
    # menu left of logo, logo left of the controls - no overlaps
    assert m["x"] + m["width"] <= a["x"] + 1
    assert a["x"] + a["width"] <= b["x"] + 1
    for box in boxes["controls"]:
        assert box and box["width"] > 0 and box["height"] > 0, \
            f"a right-hand control collapsed at {width}px: {box}"
        assert box["x"] >= 0 and box["x"] + box["width"] <= width
    # the old header dropdowns never come back
    assert mobile.locator("#site-header .lang-switch").count() == 0
    assert mobile.locator("#site-header .currency-switch").count() == 0


@pytest.mark.parametrize("width", [320, 375, 390, 414, 1440])
def test_admin_home_and_money_fit_phone_and_desktop_viewports(
        mobile, live_shop, width):
    """Measure the real Admin Portal at four phone widths and desktop.

    Round 3 (owner directive 2026-12-27) replaced the five "needs attention"
    boxes with Home (today's sales, profit, new orders, to deliver) and Money
    (sales − supplier cost − expenses, N naira and F CFA apart). Both pages
    have to fit a 320px phone without a sideways scroll, and every control has
    to be reachable: this is the page the owner opens on her own phone.
    """
    mobile.set_viewport_size({"width": width, "height": 900})
    response = mobile.request.post(
        live_shop + "/api/admin/login",
        data={"email": "jaurastore@gmail.com", "password": PW},
    )
    assert response.ok, response.text()
    mobile.goto(live_shop + "/admin.html")
    expect(mobile.locator(".adx-head h1")).to_be_visible()

    # -- Home -------------------------------------------------------------
    expect(mobile.locator("#home-cards")).to_be_visible()
    mobile.wait_for_function(
        "() => { const b = document.querySelector('#home-cards .hm-card b');"
        " return !!b && b.textContent.trim() !== '…'; }"
    )
    assert mobile.locator("#needs-attention").count() == 0, (
        "the five attention boxes must be removed, not hidden")

    measurements = mobile.evaluate("""() => {
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom,
                 width: r.width, height: r.height };
      };
      const label = (el) => {
        const textNode = el.querySelector("span") || el;
        const range = document.createRange();
        range.selectNodeContents(textNode);
        const lineBoxes = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
        return { text: (textNode.innerText || textNode.textContent || "").trim(),
                 lines: lineBoxes.length, whiteSpace: getComputedStyle(el).whiteSpace,
                 box: rect(el) };
      };
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0;
      };
      const viewport = document.documentElement.clientWidth;
      const cards = [...document.querySelectorAll("#home-cards .hm-card")]
        .filter(visible).map(el => ({ box: rect(el), text: el.innerText.trim() }));
      const actions = [...document.querySelectorAll(".hm-actions .btn")]
        .filter(visible).map(label);
      const dock = [...document.querySelectorAll(".admin-app-nav button")]
        .filter(visible).map(el => (el.innerText || "").trim());
      const critical = ["#admin-root", ".adx", ".adx-main", ".adx-head",
                        ".adx-head-actions", "#home-cards", ".hm-actions",
                        ".admin-app-nav"].flatMap(selector =>
        [...document.querySelectorAll(selector)].filter(visible)
          .map(el => ({ selector, box: rect(el) })));
      return { viewport, documentWidth: document.documentElement.scrollWidth,
               bodyWidth: document.body.scrollWidth, cards, actions, dock, critical };
    }""")

    assert measurements["documentWidth"] <= width, measurements
    assert measurements["bodyWidth"] <= width, measurements
    assert len(measurements["cards"]) == 4, measurements["cards"]
    for card in measurements["cards"]:
        assert card["box"]["left"] >= -1 and card["box"]["right"] <= width + 1, card
        assert card["box"]["height"] >= 60, card
    assert [a["text"].lower() for a in measurements["actions"]] == [
        "add order", "see orders"], measurements["actions"]
    for action in measurements["actions"]:
        assert action["lines"] == 1, f"label wraps at {width}px: {action}"
        assert action["box"]["left"] >= -1 and action["box"]["right"] <= width + 1, action
        assert action["box"]["height"] >= 40, action
    assert measurements["dock"] == [
        "Home", "Orders", "Products", "Money", "More"], measurements["dock"]
    for item in measurements["critical"]:
        assert item["box"]["left"] >= -1 and item["box"]["right"] <= width + 1, (
            f"{item['selector']} escapes the {width}px viewport: {item}")

    # -- Money ------------------------------------------------------------
    open_admin_tab(mobile, "money")
    expect(mobile.locator("#panel-money.is-on")).to_be_visible()
    mobile.wait_for_function(
        "() => !!document.querySelector('#money-body .mn-block')"
    )
    money = mobile.evaluate("""() => {
      const rect = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width, height: r.height };
      };
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0;
      };
      const viewport = document.documentElement.clientWidth;
      const blocks = [...document.querySelectorAll(".mn-block")].filter(visible)
        .map(el => ({ currency: el.dataset.currency, box: rect(el),
                      text: el.innerText.trim() }));
      const chips = [...document.querySelectorAll(".mn-chip")].filter(visible)
        .map(el => ({ text: el.innerText.trim(), box: rect(el) }));
      const controls = [...document.querySelectorAll(
        "#panel-money.is-on button, #panel-money.is-on input, #panel-money.is-on select")]
        .filter(visible).map(el => ({ text: (el.innerText || el.getAttribute("aria-label") || "").trim(),
                                      box: rect(el) }));
      return { viewport, documentWidth: document.documentElement.scrollWidth,
               blocks, chips, controls };
    }""")
    assert money["documentWidth"] <= width, money
    assert [b["currency"] for b in money["blocks"]] == ["NGN", "CFA"], money["blocks"]
    for block in money["blocks"]:
        assert block["box"]["left"] >= -1 and block["box"]["right"] <= width + 1, block
        text = block["text"].lower()
        for word in ("sales", "supplier cost", "expenses", "net profit"):
            assert word in text, (word, block["text"])
    assert [c["text"] for c in money["chips"]] == ["Today", "Week", "Month", "Year"]
    for control in money["controls"]:
        assert control["box"]["left"] >= -1 and control["box"]["right"] <= width + 1, (
            f"Money control escapes {width}px: {control}")

    # Exercise every desk: tables get their own horizontal scroll region while
    # cards, forms and controls stay within the page viewport.
    tab_titles = {
        "home": "Home", "orders": "Orders", "products": "Products",
        "money": "Money", "analytics": "Traffic", "deals": "Deals",
        "sales": "Batch sales", "marketing": "Marketing",
        "categories": "Categories", "delivery": "Delivery",
        "settings": "Settings", "account": "Account",
    }
    for tab, title in tab_titles.items():
        open_admin_tab(mobile, tab)
        expect(mobile.locator(".adx-head h1")).to_have_text(title)
        panel_layout = mobile.evaluate("""() => {
          const rect = (el) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, width: r.width };
          };
          const visible = (el) => {
            const r = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0;
          };
          const viewport = document.documentElement.clientWidth;
          const roots = ["#admin-root", ".adx", ".adx-main", ".panel.is-on"]
            .flatMap(selector => [...document.querySelectorAll(selector)].filter(visible)
              .map(el => ({ selector, box: rect(el), scrollWidth: el.scrollWidth,
                           clientWidth: el.clientWidth })));
          const controls = [...document.querySelectorAll(".panel.is-on button, .panel.is-on a, " +
            ".panel.is-on input, .panel.is-on select, .panel.is-on textarea")]
            .filter(visible).filter(el => !el.closest(".table-wrap, .an-scroll, .an-svg-scroll"))
            .map(el => ({ tag: el.tagName, text: (el.innerText || el.getAttribute("aria-label") || "").trim(),
                          box: rect(el) }));
          return { viewport, documentWidth: document.documentElement.scrollWidth,
                   bodyWidth: document.body.scrollWidth, roots, controls };
        }""")
        assert panel_layout["documentWidth"] <= width, f"{tab}: {panel_layout}"
        assert panel_layout["bodyWidth"] <= width, f"{tab}: {panel_layout}"
        for item in panel_layout["roots"]:
            assert item["box"]["left"] >= -1 and item["box"]["right"] <= width + 1, (
                f"{tab} {item['selector']} escapes {width}px: {item}")
            assert item["scrollWidth"] <= item["clientWidth"] + 1, (
                f"{tab} {item['selector']} has uncontained content: {item}")
        for control in panel_layout["controls"]:
            assert control["box"]["left"] >= -1 and control["box"]["right"] <= width + 1, (
                f"{tab} control escapes {width}px: {control}")


def test_desktop_logo_is_centered_on_one_row_and_currency_pill_floats(mobile, live_shop):
    """The Option A header (owner request 2026-09-27, supersedes the
    2026-09-11 left-logo lock): the logo sits at the horizontal CENTRE of
    the header row on desktop, on the SAME horizontal line as the
    menu/search/cart controls, the header carries NO language or currency
    dropdowns, and the floating currency pill sits pinned above the
    WhatsApp bubble."""
    width = 1440
    mobile.set_viewport_size({"width": width, "height": 900})
    mobile.goto(live_shop + "/")
    logo = mobile.locator("#site-header .logo img")
    expect(logo).to_be_visible()
    box = _box(logo)
    # The logo's horizontal centre must be the header row's horizontal
    # centre (within 3px), and its vertical centre must match the
    # controls' - i.e. one row.
    row_box = mobile.evaluate(
        "(() => { const r = document.querySelector('#site-header .header .header-inner')"
        ".getBoundingClientRect(); return { left: r.left, width: r.width }; })()")
    logo_mid_x = box["x"] + box["width"] / 2
    row_mid_x = row_box["left"] + row_box["width"] / 2
    assert abs(logo_mid_x - row_mid_x) <= 3, (
        f"header logo centre {logo_mid_x} != header row centre {row_mid_x} "
        "- the Option A centred-logo lock regressed")
    right_box = _box(mobile.locator("#site-header .header .nav-right"))
    logo_mid = box["y"] + box["height"] / 2
    right_mid = right_box["y"] + right_box["height"] / 2
    assert abs(logo_mid - right_mid) <= 2, (
        f"logo mid {logo_mid} != controls mid {right_mid} "
        "- the header stopped being a single row")
    # No language/currency dropdowns in the header; the currency lives in the
    # floating pill (English storefront), white with a nude border.
    assert mobile.locator("#site-header .header .currency-switch").count() == 0
    assert mobile.locator("#site-header .header .lang-switch").count() == 0
    pill = mobile.locator(".cur-float")
    expect(pill).to_be_visible()
    pbox = _box(pill)
    assert width - (pbox["x"] + pbox["width"]) <= 24, (
        f"the pill must hug the right edge (right:20px), box {pbox}")
    bottom_gap = 900 - (pbox["y"] + pbox["height"])
    # Owner request 2026-09-28: the pill sits clear ABOVE the WhatsApp
    # bubble (bubble bottom:20px + 58px body = a 78px top edge, so the pill
    # rests at 106px). The real non-overlap check is asserted below against
    # the measured bubble box, not against this figure.
    assert 100 <= bottom_gap <= 118, (
        f"the pill must float ~106px above the bottom (stacked clear over "
        f"WhatsApp), gap {bottom_gap}")
    pill_bg = pill.evaluate("el => getComputedStyle(el).backgroundColor")
    # 2026-12-27 warm-editorial retheme: the pill is sand-cream (#F8EFDC).
    assert pill_bg.replace(" ", "") in ("rgb(248,239,220)",), pill_bg
    on_btn = mobile.locator('.cur-float button[data-cur="NGN"]')
    on_bg = on_btn.evaluate("el => getComputedStyle(el).backgroundColor")
    # 2026-12-27 retheme: the active currency is terracotta-rust (#9E4728 =
    # rgb(158, 71, 40)) on the sand pill - never espresso or the retired purple.
    assert on_bg.replace(" ", "") == "rgb(158,71,40)", (
        f"the active currency must be #9E4728, got {on_bg}")
    wa = mobile.locator(".wa-float")
    wbox = _box(wa)
    assert 900 - (wbox["y"] + wbox["height"]) <= 25, (
        f"WhatsApp must hug bottom:20px, box {wbox}")
    # The rule the owner actually asked for: the two floating controls are
    # measured in a real browser and must not touch.
    assert pbox["y"] + pbox["height"] <= wbox["y"] - 10, (
        "the currency pill must sit clearly ABOVE the WhatsApp bubble "
        f"(pill {pbox}, WhatsApp {wbox})")
    # 2026-12-27: no butterflies anywhere on the storefront.
    assert mobile.locator("#site-header .header-flies .hfly").count() == 0
    mobile.locator('#site-header [data-open-search]').click()
    expect(mobile.locator('[data-search-input]')).to_be_visible()
    expect(mobile.locator('[data-search]')).to_have_count(1)


@pytest.mark.parametrize("path", ["/", "/shop.html", "/product.html"])
def test_the_floating_pill_never_covers_whatsapp_on_a_phone(mobile, live_shop, path):
    """The defect the owner photographed: on a PHONE homepage the currency
    pill was painted on top of the WhatsApp bubble (the dock-less homepage
    CSS rule out-ranked the <=640px rule, so the pill dropped to the desktop
    homepage offset while the bubble kept its phone one).

    Measured in a real browser at 390x844 on the homepage AND on the product
    grid pages: the two boxes must not intersect, the pill must sit above the
    bubble, and both must be clickable (nothing on top of either)."""
    mobile.set_viewport_size({"width": 390, "height": 844})
    mobile.goto(live_shop + path)
    pill = mobile.locator(".cur-float")
    wa = mobile.locator(".wa-float")
    expect(pill).to_be_visible()
    expect(wa).to_be_visible()
    pbox = _box(pill)
    wbox = _box(wa)
    assert pbox and wbox
    # No intersection at all, and the pill is the one on top.
    overlap_x = min(pbox["x"] + pbox["width"], wbox["x"] + wbox["width"]) - max(pbox["x"], wbox["x"])
    overlap_y = min(pbox["y"] + pbox["height"], wbox["y"] + wbox["height"]) - max(pbox["y"], wbox["y"])
    assert not (overlap_x > 0 and overlap_y > 0), (
        f"{path}: the currency pill overlaps the WhatsApp bubble "
        f"(pill {pbox}, WhatsApp {wbox})")
    assert pbox["y"] + pbox["height"] <= wbox["y"] - 10, (
        f"{path}: the pill must sit clearly above the bubble "
        f"(pill bottom {pbox['y'] + pbox['height']}, bubble top {wbox['y']})")
    # Both controls are genuinely reachable: the element at each centre point
    # is the control itself (or its own child), not something covering it.
    for name, box, selector in (("pill", pbox, ".cur-float"), ("WhatsApp", wbox, ".wa-float")):
        hit = mobile.evaluate(
            "([x, y, sel]) => { const el = document.elementFromPoint(x, y);"
            " return !!(el && el.closest(sel)); }",
            [box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, selector])
        assert hit, f"{path}: the {name} control is covered by something else"


def test_automatic_language_and_currency_logic(mobile, live_shop):
    """The 2026-09-27 rule: the device language decides everything.

    English (Chromium's default en-US here): interface English, prices open
    in Naira FIRST, the floating pill is shown, and a tap on FCFA recalculates
    every price on screen without a reload. French (?lang=fr, the explicit
    form of what a French phone detects): the whole interface turns French,
    the storefront currency locks to CFA, the pill disappears, and checkout
    defaults to Benin CFA while keeping all three payment methods available.
    """
    # -- English default: NGN first, pill visible, tap FCFA recalculates.
    mobile.set_viewport_size({"width": 390, "height": 844})
    mobile.goto(live_shop + "/shop.html")
    assert mobile.evaluate("I18N.lang()") == "en"
    assert mobile.evaluate("JA.currency()") == "NGN"
    expect(mobile.locator(".cur-float")).to_be_visible()
    first_price = mobile.locator(".price").first
    expect(first_price).to_be_visible()
    expect(first_price).to_contain_text("₦")
    mobile.locator('.cur-float button[data-cur="CFA"]').click()
    mobile.wait_for_timeout(600)
    assert mobile.evaluate("JA.currency()") == "CFA"
    expect(mobile.locator(".price").first).to_contain_text("CFA")  # recalculated without reload
    assert mobile.locator(".price").first.evaluate(
        "el => el.isConnected"), "prices repainted in place, no navigation"
    # -- French: greeting + interface in French, FCFA locked, pill hidden.
    mobile.goto(live_shop + "/?lang=fr")
    assert mobile.evaluate("I18N.lang()") == "fr"
    assert mobile.evaluate("JA.currency()") == "CFA"
    assert mobile.evaluate("JA.currencyLocked()") is True
    pill = mobile.locator(".cur-float")
    assert pill.count() == 1 and pill.evaluate("el => el.hidden"), (
        "the floating currency pill stays hidden in French mode")
    expect(mobile.locator('.home-hero-static [data-i18n="home.kicker"]')).to_have_text(
        "Bienvenue chez Jaura Store.")  # 2026-12-27: new welcome copy
    expect(mobile.locator(".price").first).to_contain_text("CFA")
    # setCurrency cannot talk a French storefront out of FCFA
    mobile.evaluate("JA.setCurrency('NGN')")
    assert mobile.evaluate("JA.currency()") == "CFA"
    # -- Checkout presents all three payment methods; the selected method
    # derives the order currency, rather than currency hiding a payment option.
    mobile.goto(live_shop + "/shop.html?lang=fr")
    # The storefront deliberately shows nothing until the authoritative
    # /api/catalog answer lands (store.js boot clears window.JA_SEED and awaits
    # loadSeed), so JA.products() is empty for a beat right after a navigation.
    # Wait for the live catalogue before adding to the cart, otherwise
    # JA.products()[0] is undefined and .id throws. NOTE: JA is a top-level
    # `const` (a global lexical binding, NOT a property of window), so the
    # condition must reference the bare `JA`, never `window.JA`.
    mobile.wait_for_function(
        "() => { try { return typeof JA !== 'undefined' && Array.isArray(JA.products())"
        " && JA.products().length > 0; } catch (e) { return false; } }")
    added = mobile.evaluate(
        "() => { const p = JA.products().find(p => JA.stockFor(p, '') > 0) || JA.products()[0];"
        " return JA.addToCart(p.id); }")
    assert added is True, "the server-validated cart addition should succeed"
    assert mobile.evaluate("JA.cartCount()") > 0, "the test item must be in the cart"
    mobile.goto(live_shop + "/checkout.html?lang=fr")
    expect(mobile.locator("[data-checkout]")).to_be_visible()
    expect(mobile.locator('[name=paymentMethod][value="benin_cfa"]')).to_be_checked()
    expect(mobile.locator("[data-bank-benin]")).to_be_visible()
    expect(mobile.locator("[data-bank-ngn]")).to_be_hidden()
    expect(mobile.locator("[data-bank-togo]")).to_be_hidden()
    for method in ("naira", "benin_cfa", "togo_cfa"):
        expect(mobile.locator(f'[name=paymentMethod][value="{method}"]')).to_be_visible()

    # English checkout defaults to Naira even after the French page used CFA;
    # each of the three methods remains selectable in both languages.
    mobile.goto(live_shop + "/shop.html?lang=en")
    mobile.evaluate("JA.setCurrency('NGN')")
    assert mobile.evaluate("JA.currency()") == "NGN"
    mobile.goto(live_shop + "/checkout.html?lang=en")
    expect(mobile.locator("[data-checkout]")).to_be_visible()
    assert mobile.locator('[name=paymentMethod][value="naira"]').is_checked(), (
        "English checkout defaults to the Naira method")
    expect(mobile.locator("[data-bank-ngn]")).to_be_visible()
    expect(mobile.locator("[data-bank-benin]")).to_be_hidden()
    expect(mobile.locator("[data-bank-togo]")).to_be_hidden()
    for method in ("naira", "benin_cfa", "togo_cfa"):
        expect(mobile.locator(f'[name=paymentMethod][value="{method}"]')).to_be_visible()


def test_owner_category_creation_product_and_reordering(mobile, live_shop):
    response = mobile.request.post(live_shop + '/api/admin/login',
                                   data={'email':'jaurastore@gmail.com', 'password':PW})
    assert response.ok
    token = response.json()['csrf']
    baseline = [
        {'id':'household', 'name':'Household & Kitchen', 'nameFr':'Maison & cuisine'},
        {'id':'beauty', 'name':'Beauty', 'nameFr':'Beauté'},
    ]
    assert mobile.request.put(live_shop + '/api/admin/categories', data={'categories':baseline},
                              headers={'X-CSRF-Token':token}).ok
    mobile.goto(live_shop + '/admin.html')
    open_admin_tab(mobile, "categories")
    # The admin first renders its local seed fallback, then hydrates categories
    # from the authoritative API. Do not add/reorder against that transient
    # list: the late hydration can repaint it and make a valid move look lost.
    expect(mobile.locator('#cat-list > article')).to_have_count(2)
    expect(mobile.locator('#cat-list > article').nth(0)).to_have_attribute('data-cat-id', 'household')
    expect(mobile.locator('#cat-list > article').nth(1)).to_have_attribute('data-cat-id', 'beauty')
    mobile.locator('#new-cat-name').fill('Perfume')
    mobile.locator('#new-cat-fr').fill('Parfum')
    mobile.locator('#add-cat').click()
    perfume = mobile.locator('[data-cat-id="perfume"]')
    expect(perfume).to_be_visible()
    from pathlib import Path
    with mobile.expect_response(lambda r: '/api/admin/categories' in r.url and r.request.method == 'PUT') as asset_saved:
        perfume.locator('[data-cat-img]').set_input_files(Path(__file__).resolve().parents[1] / 'images/products/_placeholder.jpg')
    assert asset_saved.value.ok
    # Directive 2026-10-19: a category cover is an admin save like any other,
    # so a confirmed upload raises the green toast and returns the owner to the
    # catalog list. Re-open the categories desk before the reorder checks.
    expect(mobile.locator('#panel-products.is-on')).to_be_visible()
    open_admin_tab(mobile, "categories")
    expect(mobile.locator('#cat-list > article')).to_have_count(3)
    for _ in range(2):
        with mobile.expect_response(lambda r: '/api/admin/categories' in r.url and r.request.method == 'PUT') as saved:
            perfume.locator('[data-cat-move="-1"]').click()
        assert saved.value.ok
    expect(mobile.locator('#cat-list > article').first).to_have_attribute('data-cat-id', 'perfume')
    mobile.reload()
    open_admin_tab(mobile, "categories")
    expect(mobile.locator('#cat-list > article').first).to_have_attribute('data-cat-id', 'perfume')
    # Reordered controls still allow editing; live nodes and input IDs survive.
    expect(mobile.locator('[data-cat-id="perfume"] input[name^="cat-fr-"]')).to_have_value('Parfum')
    mobile.locator('[data-tab="products"]:visible').first.click()
    mobile.locator('#add-product').click()
    mobile.locator('#prod-form [name="name"]').fill('Perfume browser sample')
    # Owner directive (this session, reversing 2026-10-19): the editor has a
    # dedicated manual French title box so Admin-created products - every
    # perfume - can carry the owner's exact French name.
    expect(mobile.locator('#prod-form [name="nameFr"]')).to_have_count(1)
    mobile.locator('#prod-form [name="nameFr"]').fill('Échantillon de parfum')
    mobile.locator('#prod-form [name="priceNgn"]').fill('4000')
    mobile.locator('#prod-form [name="category"]').select_option('perfume')
    from pathlib import Path
    with mobile.expect_response(lambda r: '/api/admin/uploads/image' in r.url) as uploaded:
        mobile.locator('#more-media').set_input_files(Path(__file__).resolve().parents[1] / 'images/products/_placeholder.jpg')
    assert uploaded.value.ok
    with mobile.expect_response(lambda r: '/api/admin/products' in r.url and r.request.method == 'POST') as saved:
        mobile.locator('#prod-form button[type="submit"]').click()
    assert saved.value.ok, saved.value.text()
    mobile.context.clear_cookies()
    mobile.goto(live_shop + '/shop.html?cat=perfume')
    expect(mobile.locator('[data-shop-grid]')).to_contain_text('Perfume browser sample')
    # Language follows the device (the header EN|FR buttons are gone, and the
    # floating pill added and removed on 2026-10-19 never came back);
    # I18N.setLang is the in-session override, and the ?lang= URL parameter
    # carries a language onto the rest of that browsing session.
    mobile.evaluate("I18N.setLang('fr')")
    mobile.wait_for_timeout(500)
    # The owner-typed French title is what a French storefront shows for a
    # product created through the editor (English remains the fallback only
    # when the French box is left blank).
    expect(mobile.locator('[data-shop-grid]')).to_contain_text('Échantillon de parfum')
    expect(mobile.locator('[data-shop-title]').last).to_have_text('Parfum')
    mobile.goto(live_shop + '/categories.html?lang=fr')
    # Round 7 (owner directive): the shopper-facing order is PINNED -
    # household, then perfume, then bags lead regardless of the stored
    # order the owner just set in Admin (above, the Admin desk itself still
    # shows perfume first). The tiles keep their French names.
    expect(mobile.locator('[data-cat-list] a').first).to_have_attribute('href', 'shop.html?cat=household')
    expect(mobile.locator('[data-cat-list] a').first).to_contain_text('Maison & cuisine')
    expect(mobile.locator('[data-cat-list] a').nth(1)).to_have_attribute('href', 'shop.html?cat=perfume')
    expect(mobile.locator('[data-cat-list] a').nth(1)).to_contain_text('Parfum')
    # A new Flask app has no browser-local category/product state.
    with appmod.create_app().test_client() as fresh:
        api_ids = [c['id'] for c in fresh.get('/api/categories').json['categories']]
        assert api_ids[:2] == ['household', 'perfume']
        products = fresh.get('/api/catalog').json['products']
    assert any(p['category'] == 'perfume' and p['name'] == 'Perfume browser sample'
               and p.get('nameFr') == 'Échantillon de parfum'
               for p in products)


@pytest.mark.parametrize('language', ['en', 'fr'])
def test_faq_wording_in_browser(mobile, live_shop, language):
    import re
    # Language is auto-detected from the device since 2026-09-27; ?lang= is
    # the explicit override the header buttons used to provide.
    mobile.goto(live_shop + '/faq.html?lang=' + language)
    assert mobile.evaluate("I18N.lang()") == language
    assert not re.search(r'admin[\s_-]*portal|portail\s+admin', mobile.locator('body').inner_text(), re.I)
