"""v126: stock cap, confirmed-only sales, BOM exports, thumbs, phone nav."""
import json
import os
import re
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
import auth as authmod  # noqa: E402
from config import Config  # noqa: E402
from db import execute, init_db  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _pw import PW  # noqa: E402
os.environ["ADMIN_BOOTSTRAP_PASSWORD"] = PW

EMAIL = "jaurastore@gmail.com"


@pytest.fixture(scope="module")
def app():
    a = appmod.create_app()
    a.config.update(TESTING=True)
    return a


@pytest.fixture()
def client(app):
    init_db()
    execute("DELETE FROM rate_limits")
    with app.test_client() as c:
        yield c


def csrf(client):
    return client.get("/api/config").get_json()["csrf"]


def login(client):
    r = client.post("/api/admin/login", json={"email": EMAIL, "password": PW})
    assert r.status_code == 200, r.data
    return r.get_json()["csrf"]


def _seed_name(pid):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    with open(os.path.join(root, "data", "seed.json")) as fh:
        seed = json.load(fh)
    products = seed if isinstance(seed, list) else seed.get("products", [])
    for p in products:
        if p.get("id") == pid:
            return p.get("name") or pid
    return pid


def _order_payload(order_id, pid, name, qty, price, total):
    return {
        "id": order_id,
        "currency": "NGN",
        "total": total,
        "customer": {"name": "Test Buyer", "email": "buyer@test.com",
                     "zone": "Lagos Mainland"},
        "items": [{"id": pid, "name": name, "qty": qty, "price": price}],
    }


def test_over_order_is_rejected_without_draining_the_shelf(client):
    """A 25-unit request cannot be placed against a 24-unit saved quantity."""
    pid = "wix-001"
    name = _seed_name(pid)
    payload = _order_payload("JA-OVER1", pid, name, 25, 1000, 25000)
    r = client.post("/api/orders", json=payload,
                    headers={"X-CSRF-Token": csrf(client)})
    assert r.status_code == 409, r.get_json()
    assert r.get_json()["code"] == "insufficient_stock"
    assert r.get_json()["error"] == "Only 24 items remaining in stock"
    row = next(p for p in catalog_mod.merged(include_hidden=True)
               if str(p.get("id")) == pid)
    assert max(0, int(row.get("stock") or 0)) == 24, row


def test_stock_cannot_be_bypassed_when_enforce_off(client, monkeypatch):
    """The legacy switch is ignored: an EMPTY shelf is still refused, whatever
    ENFORCE_STOCK says (the quantity ceiling itself is gone)."""
    monkeypatch.setattr(Config, "ENFORCE_STOCK", False)
    pid = "wix-003"
    name = _seed_name(pid)
    # Empty the shelf through the admin stock manager, then order it.
    tok = login(client)
    cleared = client.put("/api/admin/stock", json={
        "productId": pid, "variant": "__default__", "qty": 0},
        headers={"X-CSRF-Token": tok})
    assert cleared.status_code == 200, cleared.data
    payload = _order_payload("JA-OVER2", pid, name, 1, 1000, 1000)
    r = client.post("/api/orders", json=payload,
                    headers={"X-CSRF-Token": csrf(client)})
    assert r.status_code == 409, r.get_json()
    assert r.get_json().get("code") == "out_of_stock"
    assert r.get_json().get("error") == "Out of Stock"


def test_sales_confirmed_only_and_csv(client):
    """Sales only count CONFIRMED orders - and they count the SERVER total
    (wix-001 = 10,000 NGN each), never the browser-sent price."""
    execute("DELETE FROM orders")
    pid = "wix-001"
    name = _seed_name(pid)
    for oid, qty, price, total in (("JA-SPEND1", 1, 5000, 5000),
                                  ("JA-SCONF1", 2, 4000, 8000)):
        payload = _order_payload(oid, pid, name, qty, price, total)
        r = client.post("/api/orders", json=payload,
                        headers={"X-CSRF-Token": csrf(client)})
        assert r.status_code == 200, r.get_json()

    tok = login(client)
    r = client.patch("/api/admin/orders/JA-SCONF1",
                     json={"status": "confirmed"},
                     headers={"X-CSRF-Token": tok})
    assert r.status_code == 200, r.get_json()

    report = client.get("/api/admin/sales?days=all").get_json()
    try:
        assert report["orders"] == 1
        assert report["pendingCount"] == 1
    finally:
        # This module confirms an order; leaving it in the shared /tmp database
        # inflated the next module's sales/accounting totals (test_accounting
        # failed with 18600 == 15000 when a walk-in order survived, and with
        # 20000 more whenever this file ran before it).
        execute("DELETE FROM orders WHERE id IN ('JA-SPEND1','JA-SCONF1','JA-OVER2')")
    by_cur = {row["currency"]: row["value"]
              for row in report["revenueByCurrency"]}
    assert by_cur.get("NGN") == 20000
    assert report["revenue"] == 20000

    from analytics import sales_csv

    header = sales_csv(days="all").splitlines()[0]
    assert header.startswith("Order,Date (UTC),Customer")

    r = client.get("/api/admin/sales.csv?days=all")
    assert r.status_code == 200
    assert r.data[:3] == b"\xef\xbb\xbf"
    assert r.data.decode("utf-8-sig").splitlines()[0].startswith(
        "Order,Date (UTC),Customer")

    r = client.get("/api/admin/orders.csv")
    assert r.status_code == 200
    assert r.data[:3] == b"\xef\xbb\xbf"


def test_listing_thumbs_exist_and_smaller():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    prods = os.path.join(root, "images", "products")
    checked = 0
    for fname in sorted(os.listdir(prods)):
        if fname.endswith(".400w.webp"):
            continue
        base, ext = os.path.splitext(fname)
        if ext.lower() not in (".jpg", ".jpeg", ".png", ".webp"):
            continue
        orig = os.path.join(prods, fname)
        thumb = os.path.join(prods, base + ".400w.webp")
        assert os.path.exists(thumb), f"missing thumb for {fname}"
        assert os.path.getsize(thumb) < os.path.getsize(orig) * 0.9, fname
        checked += 1
    assert checked > 100


def test_phone_nav_tabs_and_padding():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    with open(os.path.join(root, "js", "admin.js")) as fh:
        js = fh.read()
    nav_at = js.find("admin-app-nav")
    assert nav_at != -1
    nav_block = js[nav_at:nav_at + 4000]
    # The pinned dock carries the five primary sections (owner directive
    # 2026-09-12); Categories / Delivery / Settings / Account live in the
    # "More" sheet directly above it. Every section must stay reachable.
    for tab in ("analytics", "products", "orders", "marketing"):
        assert f'data-tab="{tab}"' in nav_block, tab
    assert 'data-tab="sales"' not in nav_block, "Batch sales is removed from /admin"
    assert "data-admin-more" in nav_block, "the dock needs the More button"
    sheet_at = js.find("admin-more-sheet")
    assert sheet_at != -1, "the secondary sections need the More sheet"
    sheet_block = js[sheet_at:sheet_at + 2500]
    for tab in ("categories", "delivery", "settings", "account"):
        assert f'data-tab="{tab}"' in sheet_block, tab

    with open(os.path.join(root, "css", "style.css")) as fh:
        css = fh.read()
    found = False
    for match in re.finditer(
        r"@media\s*\(\s*max-width\s*:\s*(\d+)px\s*\)\s*\{(.*?)\n\}",
        css, re.DOTALL,
    ):
        if int(match.group(1)) > 920:
            continue
        # The dock is position:fixed, so the body reserves its height:
        # padding-bottom: calc(NNpx + env(safe-area-inset-bottom)) with
        # NN >= 70 keeps every control clear of the pinned bar.
        for pad in re.finditer(
            r"padding-bottom\s*:\s*calc\((\d+)px", match.group(2)
        ):
            if int(pad.group(1)) >= 70:
                found = True
    assert found, "no >=70px (+safe-area) bottom padding inside <=920px media query"
