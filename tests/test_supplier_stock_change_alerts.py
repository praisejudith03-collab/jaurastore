"""Supplier stock CHANGE alerts + full-catalogue sweep.

Owner directive 2026-12-11:
  * every scheduled run checks the ENTIRE linked catalogue in concurrent
    batches, so nothing waits days for its turn;
  * the watchdog detects all three supplier transitions (went out of stock,
    stock reduced, back in stock) and emails them immediately;
  * every alert is stored with timestamp, product, variant, old/new supplier
    quantity, supplier URL and unread/resolved status.

Run with:  python3 -m pytest tests/test_supplier_stock_change_alerts.py -q
"""
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("FLASK_ENV", "testing")
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")

import mailer  # noqa: E402
import supplier_stock_alerts  # noqa: E402
import supplier_watchdog  # noqa: E402


def _obs(qty, variant="Black", pid="jau-bag-1", url="https://supplier.example/bag"):
    return {"product_id": pid, "product_name": "Atelier Bag", "sku": "JAU-B1",
            "variant": variant, "variant_key": variant, "supplier_qty": qty,
            "flagged": False, "supplier_url": url}


def _product(pid, main_url, variant_urls=None):
    row = {"id": pid, "name": f"Item {pid}", "sku": pid.upper(),
           "supplierSku": main_url, "options": [],
           "optionStock": {}, "stock": 5, "stock_quantity": 5}
    if variant_urls:
        row["options"] = [{"title": "Colour", "values": list(variant_urls)}]
        row["optionStock"] = {key: 5 for key in variant_urls}
        row["optionSupplierSku"] = {key: url for key, url in variant_urls.items()}
    return row


# --------------------------------------------------------------- transitions
def test_all_three_transitions_are_detected_and_repeats_are_silent():
    # A healthy first reading only establishes the baseline.
    state, events = supplier_stock_alerts.apply_readings({}, [_obs(12)])
    assert events == [] and state["entries"]["jau-bag-1::Black"]["qty"] == 12

    # Went out of stock.
    state, events = supplier_stock_alerts.apply_readings(state, [_obs(0)])
    assert len(events) == 1
    event = events[0]
    assert event["change_type"] == "out_of_stock"
    assert (event["old_stock"], event["new_stock"]) == (12, 0)
    assert event["supplier_url"] == "https://supplier.example/bag"
    assert event["status"] == "unread" and event["created_at"].endswith("Z")

    # Back in stock.
    state, events = supplier_stock_alerts.apply_readings(state, [_obs(9)])
    assert [e["change_type"] for e in events] == ["back_in_stock"]
    assert (events[0]["old_stock"], events[0]["new_stock"]) == (0, 9)

    # Stock reduced (a drop that is still above zero).
    state, events = supplier_stock_alerts.apply_readings(state, [_obs(4)])
    assert [e["change_type"] for e in events] == ["reduced"]
    assert (events[0]["old_stock"], events[0]["new_stock"]) == (9, 4)

    # Unchanged, or an increase, is not an alert.
    _, events = supplier_stock_alerts.apply_readings(state, [_obs(4)])
    assert events == []
    _, events = supplier_stock_alerts.apply_readings(state, [_obs(8)])
    assert events == []


def test_first_reading_out_or_below_threshold_is_still_news():
    _, events = supplier_stock_alerts.apply_readings({}, [_obs(0)])
    assert [e["change_type"] for e in events] == ["out_of_stock"]
    assert events[0]["old_stock"] is None
    _, events = supplier_stock_alerts.apply_readings({}, [_obs(3)])
    assert [e["change_type"] for e in events] == ["reduced"]


def test_a_bare_in_stock_flag_never_fakes_a_transition():
    _, events = supplier_stock_alerts.apply_readings(
        {}, [dict(_obs(1), flagged=True)])
    assert events == []


def test_variants_keep_independent_baselines():
    state, _ = supplier_stock_alerts.apply_readings(
        {}, [_obs(8, variant="Black"), _obs(6, variant="Tan")])
    _, events = supplier_stock_alerts.apply_readings(
        state, [_obs(0, variant="Black"), _obs(6, variant="Tan")])
    assert len(events) == 1
    assert events[0]["variant"] == "Black"
    assert events[0]["change_type"] == "out_of_stock"


# ------------------------------------------------------------- full catalogue
def test_full_sweep_processes_every_product_and_variant_concurrently(monkeypatch):
    products = [_product(f"p{i}", f"https://supplier.example/main/{i}")
                for i in range(12)]
    products.append(_product("p-variants", "https://supplier.example/shared",
                             {"Black": "https://supplier.example/black",
                              "Tan": "https://supplier.example/tan"}))
    monkeypatch.setattr(supplier_watchdog.catalog_mod, "merged",
                        lambda include_hidden=True: products)
    monkeypatch.setattr(supplier_watchdog.catalog_mod, "deleted_product_ids",
                        lambda: set())
    monkeypatch.setattr(supplier_watchdog.catalog_mod, "is_stock_locked",
                        lambda pid: False)
    monkeypatch.setattr(supplier_watchdog, "_save_warnings", lambda warnings: None)

    fetched, synced = [], []
    active = {"now": 0, "max": 0}
    guard = threading.Lock()

    def fake_fetch(url):
        with guard:
            active["now"] += 1
            active["max"] = max(active["max"], active["now"])
            fetched.append(url)
        time.sleep(0.03)
        with guard:
            active["now"] -= 1
        return "<html>Supplier page</html>"

    def fake_sync(product):
        synced.append(product["id"])
        return True, []

    monkeypatch.setattr(supplier_watchdog, "fetch_url", fake_fetch)
    monkeypatch.setattr(supplier_watchdog, "sync_product", fake_sync)

    result = supplier_watchdog.full_catalogue_sweep(workers=4, batch_size=5)

    assert result["mode"] == "full"
    assert result["total"] == result["processed"] == result["checked"] == 13
    assert set(synced) == {p["id"] for p in products}
    # Every main AND variant URL was fetched exactly once.
    assert len(fetched) == len(set(fetched)) == 15
    assert "https://supplier.example/black" in fetched
    assert "https://supplier.example/tan" in fetched
    assert active["max"] >= 2, "the prefetch must actually run concurrently"
    assert result["failed"] == 0 and result["warnings"] == 0
    # Batched, not one giant all-or-nothing run.
    assert result["batches"] == 3


def test_full_sweep_survives_one_product_exception_and_reports_it(monkeypatch):
    products = [_product("ok", "https://supplier.example/ok"),
                _product("bad", "https://supplier.example/bad")]
    monkeypatch.setattr(supplier_watchdog.catalog_mod, "merged",
                        lambda include_hidden=True: products)
    monkeypatch.setattr(supplier_watchdog.catalog_mod, "deleted_product_ids",
                        lambda: set())
    monkeypatch.setattr(supplier_watchdog.catalog_mod, "is_stock_locked",
                        lambda pid: False)
    monkeypatch.setattr(supplier_watchdog, "_save_warnings", lambda warnings: None)
    monkeypatch.setattr(supplier_watchdog, "fetch_url", lambda url: "")

    def fake_sync(product):
        if product["id"] == "bad":
            raise RuntimeError("supplier page exploded")
        return True, []

    monkeypatch.setattr(supplier_watchdog, "sync_product", fake_sync)
    result = supplier_watchdog.full_catalogue_sweep(workers=2, batch_size=10)
    assert result["checked"] == 2 and result["updated"] == 1
    assert result["failed"] == 1 and result["failedIds"] == ["bad"]


# ------------------------------------------------------------------- storage
def _clean_events():
    from db import execute, init_db
    init_db()
    execute("DELETE FROM supplier_stock_alerts")
    execute("DELETE FROM supplier_watch_readings")


def test_record_readings_persists_the_full_alert_and_resolve_changes_status():
    _clean_events()
    supplier_stock_alerts.record_readings([_obs(10)])
    outcome = supplier_stock_alerts.record_readings([_obs(0)])
    assert outcome["alerts"] == 1
    [event] = outcome["events"]
    assert event["change_type"] == "out_of_stock"

    stored = supplier_stock_alerts.list_alerts("all", "all", limit=20)
    assert len(stored) == 1
    item = stored[0]
    assert item["productName"] == "Atelier Bag"
    assert item["variant"] == "Black"
    assert (item["oldStock"], item["newStock"]) == (10, 0)
    assert item["supplierUrl"] == "https://supplier.example/bag"
    assert item["status"] == "unread"

    counts = supplier_stock_alerts.counts()
    assert counts["unread"] == 1 and counts["outOfStock"] == 1

    result = supplier_stock_alerts.resolve(item["id"], "owner@example.com")
    assert result["resolved"] == 1
    [resolved] = supplier_stock_alerts.list_alerts("all", "all", limit=20)
    assert resolved["status"] == "resolved"
    assert resolved["resolvedBy"] == "owner@example.com"
    assert resolved["resolvedAt"]
    assert supplier_stock_alerts.counts()["unread"] == 0


def test_list_alerts_filters_by_change_type_and_status():
    _clean_events()
    supplier_stock_alerts.record_readings([_obs(10)])
    supplier_stock_alerts.record_readings([_obs(0)])   # out_of_stock
    supplier_stock_alerts.record_readings([_obs(6)])   # back_in_stock
    supplier_stock_alerts.record_readings([_obs(2)])   # reduced

    out_rows = supplier_stock_alerts.list_alerts("out_of_stock", "all", limit=20)
    assert [r["changeType"] for r in out_rows] == ["out_of_stock"]
    back_rows = supplier_stock_alerts.list_alerts("back_in_stock", "all", limit=20)
    assert [r["changeType"] for r in back_rows] == ["back_in_stock"]
    reduced_rows = supplier_stock_alerts.list_alerts("reduced", "all", limit=20)
    assert [r["changeType"] for r in reduced_rows] == ["reduced"]
    assert len(supplier_stock_alerts.list_alerts("all", "unread", limit=20)) == 3


def test_email_batch_is_sent_once_and_marked_only_after_success():
    _clean_events()
    supplier_stock_alerts.record_readings([_obs(10)])
    supplier_stock_alerts.record_readings([_obs(0)])
    sent = []

    def failing(alerts):
        sent.append(list(alerts))
        return False, "transport down"

    out = supplier_stock_alerts.send_pending_email(send=failing)
    assert out["sent"] is False and out["pending"] == 1
    assert len(supplier_stock_alerts.pending_email()) == 1

    out = supplier_stock_alerts.send_pending_email(send=lambda a: (True, "ok"))
    assert out["sent"] is True and out["count"] == 1
    assert supplier_stock_alerts.pending_email() == []
    # The alert stays unread until the owner resolves it, even after emailing.
    assert supplier_stock_alerts.counts()["unread"] == 1


def test_change_email_names_all_three_types_and_old_to_new(monkeypatch):
    box = {}
    monkeypatch.setattr(mailer, "send_mail",
                        lambda subject, html, attachments=(): box.update(
                            subject=subject, html=html) or (True, "ok"))
    ok, _ = mailer.send_supplier_stock_change_alert([
        {"productName": "Atelier Bag", "variant": "Black", "changeType": "out_of_stock",
         "oldStock": 12, "newStock": 0, "supplierUrl": "https://supplier.example/bag"},
        {"productName": "Silk Scarf", "variant": "Tan", "changeType": "reduced",
         "oldStock": 8, "newStock": 2},
        {"productName": "Gold Cuff", "variant": "", "changeType": "back_in_stock",
         "oldStock": 0, "newStock": 9},
    ])
    assert ok is True
    assert "out of stock" in box["subject"]
    assert "reduced" in box["subject"] and "back in stock" in box["subject"]
    html = box["html"]
    assert "WENT OUT OF STOCK" in html
    assert "STOCK REDUCED" in html
    assert "BACK IN STOCK" in html
    assert "12 left → 0 left" in html and "8 left → 2 left" in html
    assert "NOT changed automatically" in html
    assert "tab=supplierAlerts" in html
    assert "https://supplier.example/bag" in html
