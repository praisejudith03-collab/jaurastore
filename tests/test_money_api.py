"""The Money API: refunds, cancellations, expenses, manual orders, Home cards.

These are the server contracts behind the new admin:

  * Money answers per currency with sales / supplier cost / expenses / net
    profit for today, week, month and year.
  * Refunds live inside the order and land in their own period.
  * Cancelling after payment deducts only the money actually returned and
    reports the rest as "Refund due".
  * A missing supplier cost excludes the order from profit and is counted as
    waiting, with how many orders and how much money.
  * An expense can be added, edited and deleted (transport / data / ads / other).
  * A voice/WhatsApp order can be recorded and confirmed like any other.
  * Home answers the four cards.
  * The retired batches never make Money count a sale twice.

Run with:  python3 -m pytest tests/test_money_api.py -q
"""
import datetime
import json
import os
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")
os.environ.setdefault("FLASK_ENV", "testing")

import accounting  # noqa: E402
import db  # noqa: E402
import profit  # noqa: E402

TODAY = datetime.date.today()


# --------------------------------------------------------------- test client
@pytest.fixture()
def app_client():
    import app as appmod
    app = appmod.create_app()
    app.config.update(TESTING=True)
    db.init_db()
    return app.test_client()


@pytest.fixture()
def admin(app_client, monkeypatch):
    """A signed-in admin client that carries its CSRF token."""
    from db import one
    email = os.environ.get("ADMIN_EMAILS", "jaurastore@gmail.com").split(",")[0].strip()
    monkeypatch.setenv("ADMIN_EMAILS", email)
    os.environ.setdefault("ADMIN_BOOTSTRAP_PASSWORD", "test-pass-123")
    session = app_client.get("/api/admin/session").get_json() or {}
    token = session.get("csrf") or ""
    if not session.get("authenticated"):
        login = app_client.post("/api/admin/login", json={
            "email": email,
            "password": os.environ["ADMIN_BOOTSTRAP_PASSWORD"]}).get_json() or {}
        token = login.get("csrf") or token
        if not login.get("ok"):
            pytest.skip(f"admin login unavailable in this environment: {login}")
    app_client.environ_base["HTTP_X_CSRF_TOKEN"] = token
    return app_client


def _order(oid, *, sale=20000, cost=12000, currency="NGN", status="confirmed",
           at=None, items=None, refunds=None, cancelled=None, payload_extra=None):
    at = at or (TODAY.isoformat() + "T10:00:00")
    payload = {
        "id": oid, "currency": currency, "status": status,
        "customer": {"name": "Awa", "phone": "+22990000000"},
        "items": items or [{"id": "jau-001", "name": "Mini Bag", "qty": 1,
                            "price": sale}],
        "subtotal": sale, "total": sale, "at": at,
        "accounting": {
            "version": 1, "currency": currency, "confirmedAt": at,
            "exchangeRate": 0.44, "saleAmount": sale, "discount": 0,
            "supplierCostNgn": cost, "supplierQty": 1, "deliveryExpense": 0,
            "lineItems": [{"lineId": "line-01", "productId": "jau-001",
                           "name": "Mini Bag", "variant": "", "qty": 1,
                           "saleAmount": sale, "supplierCostNgn": cost}],
            "snapshotSource": "confirmation",
        },
    }
    if refunds:
        payload["refunds"] = refunds
    if cancelled:
        payload["cancelled"] = cancelled
    if payload_extra:
        payload.update(payload_extra)
    return {"id": oid, "payload": json.dumps(payload), "status": status,
            "total": sale, "currency": currency, "at": at,
            "updated_at": at, "customer_name": "Awa", "phone": "+22990000000"}


def _store(rows):
    from db import execute
    for row in rows:
        execute("DELETE FROM orders WHERE id=?", (row["id"],))
        execute("INSERT INTO orders (id, payload, email, customer_name, phone, "
                "items_count, total, currency, source, status, at, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (row["id"], row["payload"], "", row["customer_name"],
                 row["phone"], 1, row["total"], row["currency"], "web",
                 row["status"], row["at"], row["updated_at"]))
    return rows


def _clear_orders():
    from db import execute
    execute("DELETE FROM orders")


# ------------------------------------------------------------------- Money
def test_money_answers_both_currencies_for_every_period(admin):
    _clear_orders()
    _store([_order("JA-M001"),
            _order("JA-M002", currency="CFA", sale=30000, cost=15000)])
    for period in ("today", "week", "month", "year"):
        body = admin.get(f"/api/admin/money?period={period}").get_json()
        assert body["ok"], body
        money = body["money"]
        assert money["period"] == period
        assert set(money["currencies"]) == {"NGN", "CFA"}
        assert money["currencies"]["NGN"]["sales"] == 20000
        assert money["currencies"]["CFA"]["sales"] == 30000, (
            "currencies are reported separately, never summed")
        assert money["currencies"]["NGN"]["netProfit"] == 8000


def test_money_shows_a_waiting_cost_instead_of_a_fake_margin(admin):
    _clear_orders()
    _store([_order("JA-M003", cost=0)])
    money = admin.get("/api/admin/money?period=month").get_json()["money"]
    ngn = money["currencies"]["NGN"]
    assert ngn["netProfit"] == 0
    assert ngn["costNeeded"]["orders"] == 1
    assert ngn["costNeeded"]["sales"] == 20000
    assert money["costNeeded"]["sales"]["NGN"] == 20000
    assert money["costNeeded"]["products"][0]["productId"] == "jau-001"


def test_legacy_batches_never_make_money_count_a_sale_twice(admin):
    _clear_orders()
    _store([_order("JA-M004")])
    from db import execute
    execute("DELETE FROM growth_settings WHERE key=?",
            ("accounting_batches_json",))
    execute("INSERT INTO growth_settings (key, value) VALUES (?,?) ON CONFLICT(key) "
            "DO UPDATE SET value=excluded.value",
            ("accounting_batches_json", json.dumps([{
                "id": "B-1", "currency": "NGN",
                "pushedAt": TODAY.isoformat() + "T18:00:00",
                "orderIds": ["JA-M004"], "customCost": 500,
                "totals": {"customerRevenue": 20000,
                           "supplierCostInCurrency": 12000,
                           "transportExpense": 0, "netCashProfit": 7500,
                           "orderCount": 1},
                "batchTransportFee": 0}])))
    money = admin.get("/api/admin/money?period=month").get_json()["money"]
    ngn = money["currencies"]["NGN"]
    assert ngn["sales"] == 20000, "the batch's own revenue snapshot is not added"
    assert ngn["supplierCost"] == 12000
    assert ngn["legacy"]["batches"] == 1
    assert ngn["expenses"] == 500, "the batch's extra cost still counts once"
    execute("DELETE FROM growth_settings WHERE key=?", ("accounting_batches_json",))


def test_home_answers_the_four_cards(admin):
    _clear_orders()
    _store([_order("JA-H001"), _order("JA-H002", status="pending")])
    body = admin.get("/api/admin/home").get_json()
    home = body["home"]
    assert home["sales"]["NGN"] == 20000
    assert home["profit"]["NGN"] == 8000
    assert home["newOrders"] == 1
    assert home["toDeliver"] == 1
    assert "sheets" in body


# ------------------------------------------------------------------ refunds
def test_a_refund_is_recorded_inside_the_order_and_reported(admin):
    _clear_orders()
    _store([_order("JA-R001")])
    r = admin.post("/api/admin/orders/JA-R001/refund",
                   json={"amount": 5000, "reason": "wrong size",
                         "date": TODAY.isoformat()})
    assert r.status_code == 201, r.get_json()
    refund = r.get_json()["refund"]
    assert refund["amount"] == 5000 and refund["reason"] == "wrong size"
    assert refund["reverseCost"] is False
    money = admin.get("/api/admin/money?period=month").get_json()["money"]
    ngn = money["currencies"]["NGN"]
    assert ngn["sales"] == 20000, "past sales are not rewritten"
    assert ngn["refunds"] == 5000
    assert ngn["supplierCost"] == 12000, "the goods were still bought"
    assert ngn["netProfit"] == 20000 - 5000 - 12000


def test_a_refund_cannot_exceed_the_order(admin):
    _clear_orders()
    _store([_order("JA-R002")])
    r = admin.post("/api/admin/orders/JA-R002/refund",
                   json={"amount": 999999, "reason": "oops"})
    assert r.status_code == 400
    assert "more than the order" in r.get_json()["error"]


def test_a_refund_can_reverse_the_cost_when_the_supplier_refunded(admin):
    _clear_orders()
    _store([_order("JA-R003")])
    admin.post("/api/admin/orders/JA-R003/refund",
               json={"amount": 20000, "reason": "supplier refunded me",
                     "reverseCost": True})
    ngn = admin.get("/api/admin/money?period=month").get_json()["money"]["currencies"]["NGN"]
    assert ngn["supplierCost"] == 0


def test_a_refund_can_be_removed(admin):
    _clear_orders()
    _store([_order("JA-R004")])
    refund = admin.post("/api/admin/orders/JA-R004/refund",
                        json={"amount": 1000}).get_json()["refund"]
    r = admin.delete(f"/api/admin/orders/JA-R004/refund/{refund['id']}")
    assert r.status_code == 200
    ngn = admin.get("/api/admin/money").get_json()["money"]["currencies"]["NGN"]
    assert ngn["refunds"] == 0


# ------------------------------------------------------- cancelled after pay
def test_cancelling_after_payment_deducts_only_the_returned_money(admin):
    _clear_orders()
    _store([_order("JA-C001")])
    admin.post("/api/admin/orders/JA-C001/paid", json={"amount": 20000})
    r = admin.post("/api/admin/orders/JA-C001/cancel",
                   json={"reason": "changed mind", "refunded": 5000})
    assert r.status_code == 200, r.get_json()
    assert r.get_json()["refundDue"] == 15000
    ngn = admin.get("/api/admin/money").get_json()["money"]["currencies"]["NGN"]
    assert ngn["refunds"] == 5000
    assert ngn["refundDue"] == 15000, "the money still held is shown, not hidden"
    assert ngn["supplierCost"] == 0, "nothing was sold, so nothing was bought"


def test_delivered_orders_leave_the_to_deliver_count(admin):
    _clear_orders()
    _store([_order("JA-D001")])
    assert admin.get("/api/admin/home").get_json()["home"]["toDeliver"] == 1
    admin.post("/api/admin/orders/JA-D001/delivered", json={})
    assert admin.get("/api/admin/home").get_json()["home"]["toDeliver"] == 0


# ----------------------------------------------------------------- expenses
def test_expense_add_edit_delete_round_trip(admin):
    from db import execute
    execute("DELETE FROM growth_settings WHERE key=?",
            ("accounting_expenses_json",))
    created = admin.post("/api/admin/money/expenses",
                         json={"type": "transport", "currency": "NGN",
                               "amount": 2500, "date": TODAY.isoformat(),
                               "note": "okada to Cotonou"}).get_json()
    assert created["ok"], created
    expense = created["expense"]
    assert expense["kind"] == "transport"
    assert created["money"]["currencies"]["NGN"]["expenses"] == 2500
    edited = admin.patch(f"/api/admin/money/expenses/{expense['id']}",
                         json={"amount": 3000, "type": "ads"}).get_json()
    assert edited["expense"]["amount"] == 3000
    assert edited["expense"]["kind"] == "ads"
    assert edited["money"]["currencies"]["NGN"]["expensesByType"]["ads"] == 3000
    removed = admin.delete(f"/api/admin/money/expenses/{expense['id']}")
    assert removed.status_code == 200
    assert removed.get_json()["money"]["currencies"]["NGN"]["expenses"] == 0


def test_every_expense_type_the_owner_named_is_accepted(admin):
    from db import execute
    execute("DELETE FROM growth_settings WHERE key=?",
            ("accounting_expenses_json",))
    for kind in ("transport", "data", "ads", "other"):
        r = admin.post("/api/admin/money/expenses",
                       json={"type": kind, "currency": "CFA", "amount": 1000,
                             "date": TODAY.isoformat()})
        assert r.status_code == 201, (kind, r.get_json())
    assert admin.get("/api/admin/money").get_json()["money"][
        "currencies"]["CFA"]["expenses"] == 4000
    bad = admin.post("/api/admin/money/expenses",
                     json={"type": "spaceship", "currency": "NGN", "amount": 10})
    assert bad.status_code == 400


def test_a_zero_expense_is_refused(admin):
    r = admin.post("/api/admin/money/expenses",
                   json={"type": "other", "currency": "NGN", "amount": 0})
    assert r.status_code == 400


# -------------------------------------------------------------- manual order
def test_a_voice_or_whatsapp_order_can_be_recorded_and_confirmed(admin):
    _clear_orders()
    body = {
        "channel": "voice",
        "customer": {"name": "Mama Ngozi", "phone": "+22997000000",
                     "city": "Cotonou"},
        "currency": "NGN",
        "items": [{"id": "wix-001", "qty": 2}],
        "deliveryFee": 1000,
        "confirm": True,
    }
    r = admin.post("/api/admin/orders/manual", json=body)
    assert r.status_code == 201, r.get_json()
    order = r.get_json()["order"]
    assert order["channel"] == "voice"
    assert order["status"] == "confirmed"
    assert order["items"][0]["qty"] == 2
    assert order["total"] == order["items"][0]["price"] + 1000
    assert isinstance(order.get("accounting"), dict), (
        "a confirmed order must carry its supplier cost + rate snapshot")
    assert order["accounting"]["exchangeRate"] > 0
    # It reaches Money like any other confirmed order.
    ngn = admin.get("/api/admin/money").get_json()["money"]["currencies"]["NGN"]
    assert ngn["sales"] == order["subtotal"]


def test_a_manual_order_needs_a_name_phone_and_item(admin):
    for body in ({"customer": {"phone": "+22997000000"},
                  "items": [{"id": "wix-001", "qty": 1}]},
                 {"customer": {"name": "X"}, "items": [{"id": "wix-001", "qty": 1}]},
                 {"customer": {"name": "X", "phone": "+22997000000"}, "items": []}):
        r = admin.post("/api/admin/orders/manual", json=body)
        assert r.status_code == 400, body


def test_a_manual_order_defaults_to_pending_until_confirmed(admin):
    _clear_orders()
    r = admin.post("/api/admin/orders/manual", json={
        "customer": {"name": "Walk-in", "phone": "+2348000000000"},
        "items": [{"id": "wix-001", "qty": 1}]})
    assert r.status_code == 201
    assert r.get_json()["order"]["status"] == "pending"
    assert admin.get("/api/admin/home").get_json()["home"]["newOrders"] == 1


# ---------------------------------------------------------------- cost fixer
def test_setting_a_product_cost_clears_the_waiting_list(admin):
    import catalog
    product = next(row for row in catalog.merged(include_hidden=True)
                   if row.get("id"))
    pid = str(product["id"])
    _clear_orders()
    # A product with no cost at all: the order it was sold in is waiting.
    assert admin.post("/api/admin/money/cost",
                      json={"id": pid, "costNgn": 0}).status_code == 200
    _store([_order("JA-X001", cost=0,
                   items=[{"id": pid, "name": product.get("name") or pid,
                           "qty": 1, "price": 20000}])])
    waiting = admin.get("/api/admin/money").get_json()["money"]["costNeeded"]
    assert waiting["orders"] == 1, waiting
    r = admin.post("/api/admin/money/cost",
                   json={"id": pid, "costNgn": 9000})
    assert r.status_code == 200, r.get_json()
    after = admin.get("/api/admin/money").get_json()["money"]["currencies"]["NGN"]
    assert after["costNeeded"]["orders"] == 0, (
        "the product's own cost now fills the order's blank cost")
    assert after["supplierCost"] > 0


# ------------------------------------------------------------------- archive
def test_archive_is_read_only_and_labels_legacy_rows(admin):
    body = admin.get("/api/admin/money/archive").get_json()
    assert body["ok"]
    assert "note" in body["archive"]
    assert set(body["archive"]["currencies"]) == {"NGN", "CFA"}
    assert "Money counts your orders and expenses" in body["archive"]["note"]


def test_home_and_money_are_real_http_200s_and_never_cached(admin):
    """The Home and Money answers must be valid HTTP, not just valid JSON.

    These three routes once returned ``jsonify(...), sec.NO_STORE``: the
    Cache-Control *value* landed in the status slot, so every response left the
    server with no status code at all. ``.get_json()`` still worked inside the
    test client, which is why the fake-DOM tests stayed green - but in a real
    browser the fetch never resolved and the owner's Home page sat on "…".
    """
    for path in ("/api/admin/home", "/api/admin/money", "/api/admin/money?period=month",
                 "/api/admin/money/archive"):
        response = admin.get(path)
        assert response.status_code == 200, (path, response.status_code)
        assert "no-store" in response.headers.get("Cache-Control", ""), path
        assert response.get_json()["ok"] is True, path


def test_a_cost_typed_on_the_order_counts_even_when_staging_only_guessed(admin):
    """Typing a supplier cost must turn a guessed order into a costed one.

    Confirmation stores where the cost came from: ``product``/``watchdog`` are
    real figures, ``ratio`` is a percentage of the retail price and ``none`` is
    nothing at all - and the profit engine refuses to count either guess. When
    the owner then types the real amount in Money, the old code left the stale
    ``ratio`` label on the snapshot, so ``profit.order_record`` kept zeroing the
    cost: the order stayed in "Cost needed" for ever and the money the owner
    really spent never reached net profit.
    """
    _clear_orders()
    row = _order("JA-TYPED1", cost=0)
    payload = json.loads(row["payload"])
    payload["accounting"]["supplierCostSource"] = "ratio"
    payload["accounting"].pop("lineItems", None)
    row["payload"] = json.dumps(payload)
    _store([row])
    before = admin.get("/api/admin/money").get_json()["money"]["currencies"]["NGN"]
    assert before["costNeeded"]["orders"] == 1, before["costNeeded"]

    typed = admin.patch("/api/admin/accounting/orders/JA-TYPED1",
                        json={"supplierCostNgn": 7000, "supplierQty": 1})
    assert typed.status_code == 200, typed.get_json()

    after = admin.get("/api/admin/money").get_json()["money"]["currencies"]["NGN"]
    assert after["costNeeded"]["orders"] == 0, after["costNeeded"]
    assert after["supplierCost"] == 7000, after
    assert after["profitComplete"] is True
    assert after["netProfit"] == 20000 - 7000, after
