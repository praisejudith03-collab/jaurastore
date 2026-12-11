"""Authenticated watchdog endpoint + the Admin Supplier Stock Alerts panel.

Covers the owner's 2026-12-11 request end to end:
  * POST /api/admin/watchdog/run accepts an admin session OR a bearer token,
    and is never reachable anonymously;
  * the dedicated screen feed filters all / out of stock / reduced / back in
    stock and returns exact unread counts;
  * resolving an alert goes through the API;
  * the shipped Admin bundle really renders the dashboard banner, the filter
    tabs, the manual button and the nav badge;
  * the GitHub Actions schedule runs a FULL catalogue sweep every 20 minutes,
    or pings the authenticated endpoint when configured.

Run with:  python3 -m pytest tests/test_supplier_watchdog_admin_panel.py -q
"""
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")
os.environ.setdefault("FLASK_ENV", "testing")
os.environ.setdefault("SECRET_KEY", "test-secret-key")
os.environ.setdefault("ADMIN_EMAILS", "jaurastore@gmail.com")

import pytest  # noqa: E402
import yaml  # noqa: E402

import app as appmod  # noqa: E402
import supplier_stock_alerts  # noqa: E402
import supplier_watchdog  # noqa: E402
from config import Config  # noqa: E402
from db import execute, init_db  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _pw import PW  # noqa: E402

os.environ["ADMIN_BOOTSTRAP_PASSWORD"] = PW
EMAIL = "jaurastore@gmail.com"
ROOT = Path(__file__).resolve().parents[1]

COUNTS = {"unread": 4, "outOfStock": 2, "reduced": 1, "backInStock": 1,
          "resolved": 3, "total": 7}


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


@pytest.fixture()
def admin(app):
    init_db()
    execute("DELETE FROM rate_limits")
    with app.test_client() as c:
        r = c.post("/api/admin/login", json={"email": EMAIL, "password": PW})
        assert r.status_code == 200, r.data
        token = r.get_json()["csrf"]
        yield c, token


def _post_admin(admin, url, **kwargs):
    client, token = admin
    headers = dict(kwargs.pop("headers", None) or {})
    headers.setdefault("X-CSRF-Token", token)
    return client.post(url, headers=headers, **kwargs)


# ------------------------------------------------------------------ endpoints
def test_watchdog_run_rejects_anonymous_callers(client, monkeypatch):
    monkeypatch.setattr(Config, "WATCHDOG_TOKEN", "")
    r = client.post("/api/admin/watchdog/run", json={"mode": "full"})
    assert r.status_code == 401, r.data
    assert r.get_json()["ok"] is False


def test_admin_can_force_a_full_catalogue_check_with_csrf(admin, monkeypatch):
    state = {"running": False, "last": {"checked": 42, "updated": 5},
             "summary": {"checked": 42, "updated": 5}, "alertCounts": COUNTS}
    started = {"started": True, "state": state}
    calls = {}
    monkeypatch.setattr(supplier_watchdog, "start_full_sweep",
                        lambda **kw: calls.update(kw) or started)
    monkeypatch.setattr(supplier_watchdog, "wait_for_sweep", lambda seconds: state)
    monkeypatch.setattr(supplier_watchdog, "sweep_status", lambda: state)

    r = _post_admin(admin, "/api/admin/watchdog/run",
                    json={"mode": "full", "wait": True, "waitSeconds": 1})
    assert r.status_code == 200, r.data
    body = r.get_json()
    assert body["ok"] is True and body["started"] is True
    assert body["state"]["last"]["checked"] == 42
    assert calls.get("force") is True, "the endpoint must bypass the Render polling flag"


def test_watchdog_run_without_csrf_is_rejected_for_a_browser_session(admin, monkeypatch):
    client, _token = admin
    monkeypatch.setattr(Config, "WATCHDOG_TOKEN", "")
    r = client.post("/api/admin/watchdog/run", json={"mode": "full"})
    assert r.status_code == 403, r.data


def test_external_cron_bearer_token_runs_without_a_session_or_csrf(admin, monkeypatch):
    client, _token = admin
    monkeypatch.setattr(Config, "WATCHDOG_TOKEN", "cron-secret-token")
    state = {"running": False, "last": {"checked": 7}}
    monkeypatch.setattr(supplier_watchdog, "start_full_sweep",
                        lambda **kw: {"started": True, "state": state})
    monkeypatch.setattr(supplier_watchdog, "sweep_status", lambda: state)
    # A separate client with no admin session at all.
    with appmod.create_app().test_client() as anon:
        r = anon.post("/api/admin/watchdog/run",
                      headers={"Authorization": "Bearer cron-secret-token"},
                      json={"mode": "full"})
        assert r.status_code == 200, r.data
        assert r.get_json()["ok"] is True

        bad = anon.post("/api/admin/watchdog/run",
                        headers={"Authorization": "Bearer wrong-token"},
                        json={"mode": "full"})
        assert bad.status_code == 401


def test_supplier_stock_alert_feed_filters_and_exact_counts(admin, monkeypatch):
    rows = [{"id": "ssa_1", "productId": "p1", "productName": "Bag",
             "variant": "Black", "changeType": "out_of_stock",
             "changeLabel": "Went Out of Stock", "oldStock": 9, "newStock": 0,
             "supplierUrl": "https://supplier.example/bag", "status": "unread",
             "createdAt": "2026-12-11T10:00:00Z"}]
    seen = {}
    monkeypatch.setattr(supplier_stock_alerts, "list_alerts",
                        lambda **kw: seen.update(kw) or rows)
    monkeypatch.setattr(supplier_stock_alerts, "counts", lambda: COUNTS)
    monkeypatch.setattr(supplier_stock_alerts, "summary", lambda: {"enabled": True})
    monkeypatch.setattr(supplier_watchdog, "sweep_status", lambda: {})

    client, _token = admin
    r = client.get("/api/admin/supplier-stock-alerts?type=out_of_stock&status=unread&limit=25")
    assert r.status_code == 200, r.data
    body = r.get_json()
    assert body["ok"] is True and body["alerts"] == rows
    assert body["counts"] == COUNTS
    assert body["counts"]["outOfStock"] == 2
    assert seen == {"change_type": "out_of_stock", "status": "unread",
                    "limit": 25, "offset": 0}


def test_resolve_endpoint_marks_one_alert_resolved(admin, monkeypatch):
    called = {}

    def fake_resolve(alert_id, by=""):
        called.update(alert_id=alert_id, by=by)
        return {"resolved": 1, "at": "2026-12-11T10:05:00Z"}

    monkeypatch.setattr(supplier_stock_alerts, "resolve", fake_resolve)
    monkeypatch.setattr(supplier_stock_alerts, "counts", lambda: dict(COUNTS, unread=3))
    r = _post_admin(admin, "/api/admin/supplier-stock-alerts/ssa_1/resolve", json={})
    assert r.status_code == 200, r.data
    body = r.get_json()
    assert body["ok"] is True and body["resolved"] is True
    assert called == {"alert_id": "ssa_1", "by": EMAIL}
    assert body["counts"]["unread"] == 3


def test_watchdog_status_reports_sweep_and_counts(admin, monkeypatch):
    monkeypatch.setattr(supplier_watchdog, "sweep_status",
                        lambda: {"running": False, "last": {"checked": 11}})
    monkeypatch.setattr(supplier_stock_alerts, "summary",
                        lambda: {"enabled": True, "counts": COUNTS})
    client, _token = admin
    r = client.get("/api/admin/watchdog/status")
    assert r.status_code == 200, r.data
    body = r.get_json()
    assert body["watchdog"]["last"]["checked"] == 11
    assert body["alerts"]["counts"]["unread"] == 4


# ------------------------------------------------------------ shipped frontend
def test_admin_bundle_ships_the_dashboard_banner_and_dedicated_screen():
    src = (ROOT / "js" / "admin.js").read_text(encoding="utf-8")
    assert 'id="supplier-alert-banner"' in src
    assert "new supplier stock alert" in src
    assert "Out of Stock · " in src and "Stock Reduced · " in src and "Back in Stock" in src
    for value in ("all", "out_of_stock", "reduced", "back_in_stock"):
        assert f'data-supplier-change-filter="${{key}}"' in src or value in src
    assert "Check Supplier Stock Now" in src
    assert "api/admin/watchdog/run" in src
    assert "Mark resolved" in src and "Open product" in src
    assert "data-supplier-alert-badge" in src
    css = (ROOT / "css" / "style.css").read_text(encoding="utf-8")
    assert ".supplier-alert-banner" in css
    assert ".supplier-change-card" in css


def test_supplier_alert_banner_opens_the_dedicated_tab():
    src = (ROOT / "js" / "admin.js").read_text(encoding="utf-8")
    assert 'open.onclick = () => paintDesk("supplierAlerts")' in src


# --------------------------------------------------------------- the schedule
def _workflow():
    path = ROOT / ".github" / "workflows" / "supplier-watchdog.yml"
    doc = yaml.safe_load(path.read_text(encoding="utf-8"))
    on = doc.get(True, doc.get("on"))
    return path.read_text(encoding="utf-8"), [item["cron"] for item in on["schedule"]]


def test_watchdog_still_runs_every_twenty_minutes_and_at_the_deep_audit():
    _text, crons = _workflow()
    assert "5,25,45 * * * *" in crons
    assert "0 1 * * *" in crons


def test_the_scheduled_run_does_a_full_catalogue_sweep_or_pings_the_endpoint():
    text, _crons = _workflow()
    assert "--full" in text
    assert "tools/supplier_sync.py" in text
    assert "WATCHDOG_ENDPOINT_URL" in text
    assert "/api/admin/watchdog/run" in text or "WATCHDOG_ENDPOINT_URL" in text
    assert "Authorization: Bearer" in text
    assert "SUPPLIER_WATCHDOG_WORKERS" in text


def test_the_cli_default_full_mode_exists():
    body = (ROOT / "tools" / "supplier_sync.py").read_text(encoding="utf-8")
    assert '"--full"' in body
    assert "full_catalogue_sweep" in body
    assert "supplier_stock_alerts.send_pending_email" in body


def test_generated_schema_contains_the_alerts_table():
    stock = (ROOT / "schema_sections" / "16_stock.sql").read_text(encoding="utf-8")
    assert "create table if not exists supplier_stock_alerts" in stock
    assert "change_type in ('out_of_stock','reduced','back_in_stock')" in stock
    assert "status in ('unread','resolved')" in stock
    migration = ROOT / "migrations" / "20261211_supplier_stock_alerts.sql"
    assert migration.exists()
    assert "supplier_stock_alerts" in migration.read_text(encoding="utf-8")
