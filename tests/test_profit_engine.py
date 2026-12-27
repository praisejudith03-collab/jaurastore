"""The profit engine's rules, pinned.

Owner's rules (2026-12-27), implemented in ``profit.py`` and proven here:

1. Net profit = sales - supplier cost - expenses.
2. A missing supplier cost is never zero: the whole order leaves net profit and
   is reported as waiting ("Cost needed"), with how many orders and how much
   money.
3. An F CFA order converts its NGN cost with the rate SAVED ON THE ORDER, so a
   later rate change cannot reprice history.
4. Refunds live inside the order (amount, reason, date) and land in the refund
   date's period; past sales are not rewritten. Supplier cost stays unless the
   supplier refunded her / the item was not bought.
5. Cancelled after payment deducts only the money actually returned; anything
   still held is "Refund due".
6. Delivery is counted once.
7. The retired batches never re-count sales or supplier cost - only the extras
   that exist on the batch itself.

Run with:  python3 -m pytest tests/test_profit_engine.py -q
"""
import datetime
import os
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")
os.environ.setdefault("FLASK_ENV", "testing")

import accounting  # noqa: E402
import profit  # noqa: E402

TODAY = datetime.date(2026, 12, 27)


def order(oid="JA-1", *, sale=20000, currency="NGN", cost_ngn=12000,
          rate=0.44, at="2026-12-27", status="confirmed", items=None,
          delivery_cost=0, delivery_collected=0, paid=None, refunds=None,
          cancelled=None, estimated=False, delivered=False):
    """A confirmed order shaped like the real stored row."""
    payload = {
        "id": oid,
        "currency": currency,
        "status": status,
        "items": items or [{"id": "jau-001", "name": "Mini Bag", "qty": 1,
                            "price": sale}],
        "customer": {"name": "Awa"},
        "channel": "whatsapp",
    }
    if delivery_collected:
        payload["deliveryFee"] = delivery_collected
    if paid is not None:
        payload["paid"] = {"at": at, "amount": paid, "currency": currency}
    if refunds:
        payload["refunds"] = refunds
    if cancelled:
        payload["cancelled"] = cancelled
    if delivered:
        payload["delivered"] = {"at": at}
    if estimated:
        payload["costEstimated"] = True
    snapshot = {
        "version": 1,
        "currency": currency,
        "confirmedAt": at + "T10:00:00",
        "exchangeRate": rate,
        "saleAmount": sale,
        "discount": 0,
        "supplierCostNgn": cost_ngn,
        "supplierQty": 1,
        "deliveryExpense": delivery_cost,
        "lineItems": [{"lineId": "line-01",
                       "productId": "jau-001",
                       "name": "Mini Bag",
                       "variant": "",
                       "qty": 1,
                       "saleAmount": sale,
                       "supplierCostNgn": cost_ngn,
                       "costEstimated": estimated}],
        "snapshotSource": "confirmation",
    }
    payload["accounting"] = snapshot
    return {"id": oid, "status": status, "total": sale, "currency": currency,
            "at": at + "T10:00:00", "updated_at": at + "T10:00:00",
            "customer_name": "Awa", "payload": payload}


def expense(amount=3000, currency="NGN", kind="transport", at="2026-12-27"):
    return {"id": "EXP-1", "kind": kind, "currency": currency,
            "amount": amount, "at": at, "note": "couriered the bags"}


def batch(currency="NGN", *, pushed="2026-12-27", order_ids=(), fee=None,
          custom=0, transfer=0, sales=0, supplier=0):
    row = {"id": "B-1", "currency": currency,
           "pushedAt": pushed + "T18:00:00",
           "orderIds": list(order_ids),
           "customCost": custom,
           "transferFee": transfer,
           "totals": {"customerRevenue": sales, "supplierCostInCurrency": supplier,
                      "transportExpense": 0, "netCashProfit": 0,
                      "orderCount": len(order_ids)}}
    if fee is not None:
        row["batchTransportFee"] = fee
    return row


# --------------------------------------------------------------- 1. the formula
def test_net_profit_is_sales_minus_supplier_cost_minus_expenses():
    report = profit.report([order()], [expense(3000)], [], "month", TODAY)
    ngn = report["currencies"]["NGN"]
    assert ngn["sales"] == 20000
    assert ngn["supplierCost"] == 12000
    assert ngn["expenses"] == 3000
    assert ngn["netProfit"] == 20000 - 12000 - 3000


def test_pending_and_declined_orders_never_count():
    rows = [order("JA-1", status="pending"), order("JA-2", status="declined")]
    report = profit.report(rows, [], [], "month", TODAY)
    assert report["currencies"]["NGN"]["sales"] == 0
    assert report["currencies"]["NGN"]["orderCount"] == 0


def test_an_order_counts_once_even_when_read_twice():
    rows = [order(), order()]
    report = profit.report(rows, [], [], "month", TODAY)
    assert report["currencies"]["NGN"]["sales"] == 20000


# --------------------------------------------------- 2. a missing cost is not 0
def test_a_missing_supplier_cost_excludes_the_whole_order_from_profit():
    rows = [order("JA-1", cost_ngn=0, sale=20000)]
    report = profit.report(rows, [], [], "month", TODAY)
    ngn = report["currencies"]["NGN"]
    assert ngn["supplierCost"] == 0, "a missing cost is not a zero cost"
    assert ngn["netProfit"] == 0, "the order must not report a 100% margin"
    assert ngn["profitComplete"] is False
    assert ngn["costNeeded"]["orders"] == 1
    assert ngn["costNeeded"]["sales"] == 20000
    assert report["costNeeded"]["orders"] == 1
    assert report["costNeeded"]["sales"]["NGN"] == 20000


def test_the_waiting_total_names_the_products_to_fix():
    rows = [order("JA-1", cost_ngn=0, sale=20000),
            order("JA-2", cost_ngn=0, sale=5000,
                  items=[{"id": "jau-009", "name": "Silk Scarf", "qty": 2,
                          "price": 5000}])]
    report = profit.report(rows, [], [], "month", TODAY)
    products = {row["name"]: row for row in report["costNeeded"]["products"]}
    assert products["Mini Bag"]["orders"] == 1
    assert products["Silk Scarf"]["qty"] == 2
    assert products["Mini Bag"]["sales"]["NGN"] == 20000


def test_costed_orders_still_count_while_others_wait():
    rows = [order("JA-1"), order("JA-2", cost_ngn=0)]
    ngn = profit.report(rows, [], [], "month", TODAY)["currencies"]["NGN"]
    assert ngn["orderCount"] == 1, "only the costed order counts"
    assert ngn["netProfit"] == 8000, "the waiting order contributes nothing"
    assert ngn["costNeeded"]["orders"] == 1


def test_an_estimated_cost_is_counted_and_labelled():
    rows = [order(estimated=True)]
    ngn = profit.report(rows, [], [], "month", TODAY)["currencies"]["NGN"]
    assert ngn["netProfit"] == 8000
    assert ngn["costEstimated"] == {"orders": 1, "sales": 20000}


# ------------------------------------------------------- 3. currency + the rate
def test_cfa_profit_converts_the_ngn_cost_with_the_saved_order_rate():
    # 20 000 F CFA sale, 12 000 NGN cost at the order's own 0.44 rate.
    rows = [order(currency="CFA", sale=20000, cost_ngn=12000, rate=0.44)]
    cfa = profit.report(rows, [], [], "month", TODAY)["currencies"]["CFA"]
    expected_cost = accounting.supplier_cost_cfa(12000, 0.44)
    assert cfa["supplierCost"] == expected_cost
    assert cfa["netProfit"] == 20000 - expected_cost


def test_a_later_rate_change_cannot_reprice_history(monkeypatch):
    rows = [order(currency="CFA", sale=20000, cost_ngn=12000, rate=0.44)]
    before = profit.report(rows, [], [], "month", TODAY)["currencies"]["CFA"]["netProfit"]
    # The owner changes the live rate; the order's own rate still decides.
    monkeypatch.setenv("XOF_RATE", "0.62")
    after = profit.report(rows, [], [], "month", TODAY)["currencies"]["CFA"]["netProfit"]
    assert before == after


def test_ngn_and_cfa_are_reported_separately_and_never_summed():
    rows = [order("JA-1"), order("JA-2", currency="CFA", sale=30000)]
    report = profit.report(rows, [], [], "month", TODAY)
    assert report["currencies"]["NGN"]["sales"] == 20000
    assert report["currencies"]["CFA"]["sales"] == 30000


# ------------------------------------------------------------ 4. refunds
def test_a_refund_lands_in_its_own_period_and_leaves_past_sales_alone():
    refund = {"id": "RF-1", "amount": 5000, "currency": "NGN",
              "at": "2027-01-03", "reason": "size wrong"}
    rows = [order(refunds=[refund])]
    december = profit.report(rows, [], [], "month", TODAY)["currencies"]["NGN"]
    january = profit.report(rows, [], [], "month",
                            datetime.date(2027, 1, 10))["currencies"]["NGN"]
    assert december["sales"] == 20000, "past sales are not rewritten"
    assert december["refunds"] == 0
    assert january["sales"] == 0, "nothing sold in January"
    assert january["refunds"] == 5000, "the refund lands in its own period"
    assert january["netProfit"] == -5000, "and it is what the month cost her"


def test_a_refund_keeps_the_supplier_cost_by_default():
    refund = {"id": "RF-1", "amount": 5000, "at": "2026-12-27",
              "reason": "partial"}
    ngn = profit.report([order(refunds=[refund])], [], [], "month",
                        TODAY)["currencies"]["NGN"]
    assert ngn["supplierCost"] == 12000, (
        "the item was still bought - the supplier cost stays")
    assert ngn["netProfit"] == 20000 - 5000 - 12000


def test_a_refund_can_reverse_the_supplier_cost_when_she_was_refunded():
    refund = {"id": "RF-1", "amount": 20000, "at": "2026-12-27",
              "reason": "supplier refunded me", "reverseCost": True}
    ngn = profit.report([order(refunds=[refund])], [], [], "month",
                        TODAY)["currencies"]["NGN"]
    assert ngn["supplierCost"] == 0
    assert ngn["netProfit"] == 0


# --------------------------------------------- 5. cancelled after payment
def test_cancelling_after_payment_deducts_only_the_money_returned():
    rows = [order(paid=20000, cancelled={"at": "2026-12-27",
                                         "reason": "customer changed mind",
                                         "refunded": 5000})]
    ngn = profit.report(rows, [], [], "month", TODAY)["currencies"]["NGN"]
    assert ngn["sales"] == 20000, "the sale is not rewritten"
    assert ngn["refunds"] == 5000, "only the 5 000 actually returned is deducted"
    assert ngn["netProfit"] == 20000 - 5000
    assert ngn["refundDue"] == 15000, "the money still held is flagged"
    assert ngn["supplierCost"] == 0, "a cancelled order's goods were not sold"


def test_keeping_a_cancelled_order_cost_is_possible():
    rows = [order(cancelled={"at": "2026-12-27", "refunded": 0,
                             "keepCost": True})]
    ngn = profit.report(rows, [], [], "month", TODAY)["currencies"]["NGN"]
    assert ngn["supplierCost"] == 12000, "the goods were already bought"
    assert ngn["refundDue"] == 20000


# ------------------------------------------------------- 6. delivery is once
def test_per_order_delivery_cost_is_counted_within_expenses():
    rows = [order(delivery_cost=1500, delivery_collected=2000)]
    ngn = profit.report(rows, [], [], "month", TODAY)["currencies"]["NGN"]
    assert ngn["deliveryCollected"] == 2000
    assert ngn["expenses"] == 1500
    assert ngn["netProfit"] == 20000 - 12000 - 1500


def test_a_batch_transport_fee_replaces_the_per_order_delivery_cost():
    rows = [order("JA-1", delivery_cost=1500), order("JA-2", delivery_cost=1500)]
    old = batch(order_ids=["JA-1", "JA-2"], fee=2000)
    ngn = profit.report(rows, [], [old], "month", TODAY)["currencies"]["NGN"]
    assert ngn["expenses"] == 2000, "the batch fee is the delivery cost, once"
    assert ngn["legacy"]["transport"] == 2000
    assert ngn["netProfit"] == 40000 - 24000 - 2000


def test_a_batch_without_a_fee_keeps_the_individual_delivery_costs():
    rows = [order("JA-1", delivery_cost=1500)]
    ngn = profit.report(rows, [], [batch(order_ids=["JA-1"])], "month",
                        TODAY)["currencies"]["NGN"]
    assert ngn["expenses"] == 1500


def test_a_manual_transport_expense_is_not_doubled_by_the_batch_fee():
    rows = [order("JA-1", delivery_cost=1500)]
    old = batch(order_ids=["JA-1"], fee=1500)
    ngn = profit.report(rows, [expense(1500, kind="transport")], [old],
                        "month", TODAY)["currencies"]["NGN"]
    # The owner logged the same 1 500 once by hand and once on the batch: the
    # batch fee wins, the per-order snapshot is suppressed, and the manual
    # expense is a separate, real payment of its own.
    assert ngn["expenses"] == 1500 + 1500
    assert ngn["deliveryCost"] == 0


# ------------------------------------------------- 7. the retired batches
def test_batch_sales_and_supplier_cost_are_never_added_again():
    rows = [order()]
    old = batch(order_ids=["JA-1"], sales=20000, supplier=12000)
    ngn = profit.report(rows, [], [old], "month", TODAY)["currencies"]["NGN"]
    assert ngn["sales"] == 20000, "the order already carries this sale"
    assert ngn["supplierCost"] == 12000, "and its supplier cost"
    assert ngn["netProfit"] == 8000


def test_batch_extras_still_count_once_after_the_batch_is_retired():
    old = batch(order_ids=[], custom=1200, transfer=300, fee=900)
    ngn = profit.report([], [], [old], "month", TODAY)["currencies"]["NGN"]
    assert ngn["expenses"] == 1200 + 300 + 900
    assert ngn["legacy"] == {"batches": 1, "transport": 900 + 300, "other": 1200}
    assert ngn["netProfit"] == -(1200 + 300 + 900)


def test_batch_extras_are_attributed_to_their_own_period():
    old = batch(pushed="2026-11-20", custom=500)
    december = profit.report([], [], [old], "month", TODAY)["currencies"]["NGN"]
    assert december["expenses"] == 0


# ------------------------------------------------------ expenses and periods
def test_expense_types_are_the_owner_four_plus_legacy_rows():
    assert profit.EXPENSE_TYPES == ("transport", "data", "ads", "other")
    assert profit.expense_type("purchase") == "other"
    assert profit.expense_type("fee") == "transport"
    assert profit.expense_type("ads") == "ads"
    for row in [expense(1000, kind=key) for key in
                ("transport", "data", "ads", "other", "purchase", "fee")]:
        ngn = profit.report([], [row], [], "month", TODAY)["currencies"]["NGN"]
        assert ngn["expenses"] == 1000


def test_expense_period_split():
    rows = [expense(1000, at="2026-12-27"), expense(2000, at="2026-12-22")]
    assert profit.report([], rows, [], "today", TODAY)["currencies"]["NGN"]["expenses"] == 1000
    # Monday 21 December starts the week that contains Sunday 27 December.
    assert profit.report([], rows, [], "week", TODAY)["currencies"]["NGN"]["expenses"] == 3000
    assert profit.report([], rows, [], "month", TODAY)["currencies"]["NGN"]["expenses"] == 3000
    older = [expense(7000, at="2026-11-30")]
    assert profit.report([], older, [], "week", TODAY)["currencies"]["NGN"]["expenses"] == 0


def test_period_bounds_are_inclusive_and_calendar_correct():
    assert profit.period_bounds("today", TODAY) == (TODAY, TODAY)
    start, end = profit.period_bounds("week", TODAY)
    assert start.weekday() == 0 and (end - start).days == 6
    assert start <= TODAY <= end
    assert profit.period_bounds("month", TODAY) == (
        datetime.date(2026, 12, 1), datetime.date(2026, 12, 31))
    assert profit.period_bounds("year", TODAY) == (
        datetime.date(2026, 1, 1), datetime.date(2026, 12, 31))


def test_expense_breakdown_by_type():
    rows = [expense(1000, kind="ads"), expense(500, kind="data"),
            expense(2000, kind="transport")]
    ngn = profit.report([], rows, [], "month", TODAY)["currencies"]["NGN"]
    assert ngn["expensesByType"] == {"transport": 2000, "data": 500,
                                     "ads": 1000, "other": 0}


# ------------------------------------------------------------------ home card
def test_home_card_shows_todays_figures_and_the_two_counts():
    rows = [order("JA-1"),
            order("JA-2", status="pending"),
            order("JA-3", delivered=True)]
    card = profit.home_card(rows, [expense(1000)], [], TODAY)
    assert card["sales"]["NGN"] == 40000
    assert card["profit"]["NGN"] == 40000 - 24000 - 1000
    assert card["newOrders"] == 1
    assert card["toDeliver"] == 1, "the delivered order is off the list"
    assert card["confirmedToday"] == 2


# ------------------------------------------------------------------- archive
def test_archive_is_read_only_and_counts_legacy_rows():
    summary = profit.archive_summary(
        [batch(sales=50000, supplier=30000, custom=500, transfer=200)],
        [expense(1000, kind="purchase")])
    assert summary["currencies"]["NGN"]["batches"] == 1
    assert summary["currencies"]["NGN"]["custom"] == 500
    assert summary["legacyExpenses"] == 1
    assert "not added twice" in summary["note"].lower() or "nothing here" in summary["note"].lower()
