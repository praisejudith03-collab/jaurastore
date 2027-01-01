"""/admin Home + Accounting endpoints used by the ledger desk.

* /api/admin/home answers from the cached, network-free sheet status
  (fast_status), so a slow Drive lookup cannot hold up Today's sales.
* /api/admin/accounting/profit-bands returns NGN and CFA bands with
  grossSales, costsAndExpenses and netProfit.
* POST /api/admin/accounting/ledger-expense validates the form and pushes
  exactly one expense row through append_expense_row.
"""
import os
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import app as app_mod  # noqa: E402
import google_sheets  # noqa: E402


@pytest.fixture()
def client():
    application = app_mod.create_app()
    application.config.update(TESTING=True)
    with application.test_client() as http:
        yield http


def _login(client):
    from tests.test_is_deleted_migration_and_supplier_alert_scope import PW
    token = client.get("/api/admin/session").get_json()["csrf"]
    response = client.post("/api/admin/login",
                           json={"email": "jaurastore@gmail.com", "password": PW},
                           headers={"X-CSRF-Token": token})
    assert response.status_code == 200, response.get_json()
    return client.get("/api/admin/session").get_json()["csrf"]


def test_home_uses_the_cached_sheet_status_not_a_live_drive_call(client, monkeypatch):
    calls = []
    monkeypatch.setattr(google_sheets, "fast_status",
                        lambda: calls.append("fast") or {"configured": True, "connected": False})
    def _live():
        raise AssertionError("Home must not call the live Drive status")
    monkeypatch.setattr(google_sheets, "integration_status", _live)
    _login(client)
    response = client.get("/api/admin/home")
    assert response.status_code == 200
    assert calls == ["fast"]
    assert "sales" in response.get_json()["home"]


def test_profit_bands_have_ngn_and_cfa(client):
    _login(client)
    response = client.get("/api/admin/accounting/profit-bands")
    assert response.status_code == 200
    bands = response.get_json()["bands"]
    for currency in ("NGN", "CFA"):
        band = bands[currency]
        assert {"grossSales", "costsAndExpenses", "netProfit"} <= set(band)


def test_ledger_expense_rejects_bad_input_before_any_sheet_call(client, monkeypatch):
    called = []
    monkeypatch.setattr(google_sheets, "append_expense_row",
                        lambda *a, **k: called.append(1) or True)
    csrf = _login(client)
    response = client.post("/api/admin/accounting/ledger-expense",
                           json={"category": "Rent", "currency": "NGN", "amount": 5},
                           headers={"X-CSRF-Token": csrf})
    assert response.status_code == 400
    response = client.post("/api/admin/accounting/ledger-expense",
                           json={"category": "Carton", "currency": "NGN", "amount": 0},
                           headers={"X-CSRF-Token": csrf})
    assert response.status_code == 400
    assert called == []
