"""The shop's profit engine: real sales, real supplier cost, real expenses.

Why this module exists
----------------------
The old Sales page read *pushed batches*; the Accounting page read *staged
orders*. Both are gone from the workflow now, so profit has to be answerable
from the two things that are actually true: the confirmed orders and the money
the owner spent. This module is the single calculator behind Money and Home.

The owner's rules, implemented literally
----------------------------------------
1. **Net profit = sales - supplier cost - expenses.**
2. **A missing supplier cost is never zero.** The order is excluded from net
   profit until a cost exists, and the report says how many orders and how much
   money are waiting (``costNeeded``).
3. **Currency is per order and never mixed.** An F CFA sale converts its NGN
   supplier cost with the rate *saved on that order* at confirmation, so a later
   change to the exchange-rate setting cannot reprice history.
4. **Refunds are recorded inside the order** (amount, reason, date) and land in
   the refund date's period. Past sales are never rewritten. The supplier cost
   stays unless the owner says the supplier refunded her or the item was never
   bought (``reverseCost``).
5. **A cancelled-after-payment order only deducts money actually returned.**
   Whatever is still held stays in sales and is reported as ``refundDue``.
6. **Delivery is counted once.** Money collected for delivery is revenue; money
   spent is a transport expense. A legacy batch-level transport fee replaces the
   per-order delivery cost of its members instead of stacking on top of it.
7. **Nothing from the retired batches is re-counted.** Batch snapshots are not
   added as sales or supplier cost (the orders they came from already carry
   both). Only the extras that exist *only* on a batch - its transport fee, its
   custom cost, its transfer fee - are folded in, exactly once.

Everything here is pure: rows in, numbers out, no database access.
"""
from __future__ import annotations

import datetime

import accounting

PERIODS = ("today", "week", "month", "year")
PERIOD_LABELS = {"today": "Today", "week": "This week",
                 "month": "This month", "year": "This year"}

# The owner's expense vocabulary, plus the three legacy kinds that already
# exist in stored records (kept so old money is still counted).
EXPENSE_TYPES = ("transport", "data", "ads", "other")
LEGACY_EXPENSE_TYPES = ("purchase", "payout", "fee")
EXPENSE_LABELS = {"transport": "Transport", "data": "Data / airtime",
                  "ads": "Ads", "other": "Other",
                  "purchase": "Stock purchase (legacy)",
                  "payout": "Payout (legacy)",
                  "fee": "Bank fee (legacy)"}
_LEGACY_MAP = {"purchase": "other", "payout": "other", "fee": "transport"}

CURRENCIES = ("NGN", "CFA")


# --------------------------------------------------------------- small helpers
def _date(value):
    """Parse 'YYYY-MM-DD' or an ISO timestamp to a date, or None."""
    text = str(value or "").strip()
    if not text:
        return None
    try:
        return datetime.date.fromisoformat(text[:10])
    except ValueError:
        return None


def normalize_period(period):
    text = str(period or "").strip().lower()
    return text if text in PERIODS else "month"


def period_bounds(period, today=None):
    """(start, end) inclusive date bounds for one period label."""
    today = today or datetime.datetime.now(datetime.timezone.utc).date()
    period = normalize_period(period)
    if period == "today":
        return today, today
    if period == "week":
        start = today - datetime.timedelta(days=today.weekday())
        return start, start + datetime.timedelta(days=6)
    if period == "year":
        return datetime.date(today.year, 1, 1), datetime.date(today.year, 12, 31)
    start = datetime.date(today.year, today.month, 1)
    if today.month == 12:
        end = datetime.date(today.year, 12, 31)
    else:
        end = datetime.date(today.year, today.month + 1, 1) - datetime.timedelta(days=1)
    return start, end


def in_period(day, start, end):
    return day is not None and start <= day <= end


def expense_type(kind):
    """Map a stored expense kind onto the owner's four words."""
    text = str(kind or "").strip().lower()
    if text in EXPENSE_TYPES:
        return text
    if text in _LEGACY_MAP:
        return _LEGACY_MAP[text]
    canonical = accounting.normalize_expense_kind(text)
    if canonical:
        return _LEGACY_MAP.get(canonical, "other")
    return "other"


def expense_label(kind):
    text = str(kind or "").strip().lower()
    return EXPENSE_LABELS.get(text) or EXPENSE_LABELS[expense_type(text)]


# ------------------------------------------------------------- order records
def _refunds(payload):
    rows = payload.get("refunds")
    out = []
    if isinstance(rows, list):
        for row in rows:
            if not isinstance(row, dict):
                continue
            value = accounting.amount(row.get("amount"))
            day = _date(row.get("at") or row.get("date"))
            if value <= 0 or day is None:
                continue
            out.append({
                "id": str(row.get("id") or ""),
                "amount": value,
                "currency": (accounting.normalize_currency(row.get("currency"))
                             or ""),
                "at": day.isoformat(),
                "reason": str(row.get("reason") or "")[:200],
                "reverseCost": bool(row.get("reverseCost")),
            })
    return out


def _cancellation(payload):
    raw = payload.get("cancelled")
    if not isinstance(raw, dict):
        return None
    day = _date(raw.get("at") or raw.get("date"))
    if day is None:
        return None
    return {
        "at": day.isoformat(),
        "reason": str(raw.get("reason") or "")[:200],
        "refunded": accounting.amount(raw.get("refunded")),
        "keepCost": bool(raw.get("keepCost")),
    }


def _paid_amount(payload, fallback):
    paid = payload.get("paid")
    if isinstance(paid, dict):
        value = accounting.amount(paid.get("amount"))
        if value > 0:
            return value
    return accounting.amount(fallback)


def is_countable(order, payload=None):
    """Confirmed orders count; pending/declined never do."""
    status = str(accounting.order_value(order, "status") or "").strip().lower()
    payload = payload if isinstance(payload, dict) else accounting.order_payload(order)
    if str(payload.get("status") or "").strip().lower() == "declined":
        return False
    return status == "confirmed"


def order_record(order):
    """One confirmed order, ready for the period calculator.

    Returns ``None`` for orders that do not count. All amounts are in the
    order's own currency except ``supplierCostNgn``.
    """
    payload = accounting.order_payload(order)
    if not is_countable(order, payload):
        return None
    entry = accounting.entry_from_order(order)
    currency = accounting.normalize_currency(entry.get("currency")) or "NGN"
    if currency not in CURRENCIES:
        return None
    confirmed_at = _date(entry.get("date"))
    if confirmed_at is None:
        return None
    sale = accounting.amount(entry.get("saleAmount")) - accounting.amount(
        entry.get("discount"))
    cost = accounting.amount(entry.get("supplierCostInCurrency"))
    lines = [line for line in (entry.get("lineItems") or [])
             if isinstance(line, dict)]
    snapshot = payload.get("accounting") if isinstance(payload.get("accounting"),
                                                        dict) else {}
    cost_source = str(snapshot.get("supplierCostSource") or "").strip().lower()
    guessed = cost_source in ("ratio", "none")
    if guessed:
        # The stored figure is only a percentage of the retail price (or
        # nothing at all): it can never become a real cost. Keep it as a
        # suggestion for the fixer, and treat the order as waiting.
        suggested = accounting.amount(snapshot.get("costSuggestedNgn")) or cost
        cost = 0
    else:
        suggested = 0
    estimated = bool(payload.get("costEstimated")
                     or snapshot.get("costEstimated")
                     or str(payload.get("source") or "") == "import")
    if guessed:
        estimated = False
    # A real sale with no recorded cost anywhere is NOT a 100% margin.
    missing = sale > 0 and cost <= 0
    return {
        "id": str(entry.get("id") or ""),
        "currency": currency,
        "confirmedAt": confirmed_at.isoformat(),
        "customer": entry.get("customer") or "Customer",
        "sale": sale,
        "supplierCost": cost,
        "supplierCostNgn": accounting.amount(entry.get("supplierCostNgn")),
        "deliveryCollected": accounting.amount(payload.get("deliveryFee")
                                               or payload.get("delivery") or 0),
        "deliveryCost": accounting.amount(entry.get("deliveryExpense")),
        "rate": accounting.safe_rate(entry.get("exchangeRate")),
        "legacyRate": bool(entry.get("legacySnapshot")),
        "costMissing": missing,
        "costEstimated": estimated and not missing,
        "costSuggested": suggested,
        "paid": _paid_amount(payload, sale),
        "refunds": _refunds(payload),
        "cancelled": _cancellation(payload),
        "delivered": bool(isinstance(payload.get("delivered"), dict)),
        "channel": str(payload.get("channel") or "web")[:24],
        "items": [{"productId": str(line.get("productId") or ""),
                   "name": str(line.get("name") or "")[:120],
                   "variant": str(line.get("variant") or "")[:60],
                   "qty": accounting.quantity(line.get("qty"), 1),
                   "sale": accounting.amount(line.get("saleAmount")),
                   "cost": accounting.amount(line.get("supplierCostNgn"))}
                  for line in lines],
    }


def order_records(orders):
    out = []
    seen = set()
    for order in orders or []:
        try:
            record = order_record(order)
        except Exception as exc:      # pragma: no cover - defensive
            print(f"[profit] order skipped: {exc}")
            record = None
        if not record:
            continue
        if record["id"] and record["id"] in seen:
            continue        # the same order can never count twice
        if record["id"]:
            seen.add(record["id"])
        out.append(record)
    return out


# ------------------------------------------------------------ batch leftovers
def legacy_batch_extras(batches, currency):
    """Costs that exist only on an old batch, split into what to add and which
    orders already had their delivery covered by the batch fee."""
    extras = {"transport": 0, "other": 0, "coveredOrderIds": []}
    for batch in batches or []:
        if not isinstance(batch, dict):
            continue
        if accounting.normalize_currency(batch.get("currency")) != currency:
            continue
        fee = accounting.batch_transport_fee(batch)
        if fee is not None:
            extras["transport"] += accounting.amount(fee)
            extras["coveredOrderIds"].extend(
                str(value) for value in (batch.get("orderIds") or []) if value)
        extras["other"] += accounting.batch_custom_cost(batch)
        extras["transport"] += accounting.amount(batch.get("transferFee"))
    return extras


def batch_period_date(batch):
    return _date(batch.get("pushedAt") or batch.get("createdAt")
                 or batch.get("updatedAt"))


# --------------------------------------------------------------- the calculator
def _blank(currency, period, start, end):
    return {
        "currency": currency,
        "period": period,
        "periodStart": start.isoformat(),
        "periodEnd": end.isoformat(),
        "sales": 0,
        "supplierCost": 0,
        "expenses": 0,
        "expensesByType": {key: 0 for key in EXPENSE_TYPES},
        "netProfit": 0,
        "deliveryCollected": 0,
        "deliveryCost": 0,
        "refunds": 0,
        "refundDue": 0,
        "cancelled": 0,
        "orderCount": 0,
        "costNeeded": {"orders": 0, "sales": 0, "products": []},
        "costEstimated": {"orders": 0, "sales": 0},
        "legacy": {"batches": 0, "transport": 0, "other": 0},
        "profitComplete": True,
        "orders": [],
    }


def summarize(orders, expenses, batches, currency, period="month", today=None):
    """Period totals in ONE currency. See the module docstring for the rules."""
    currency = accounting.normalize_currency(currency) or "NGN"
    period = normalize_period(period)
    start, end = period_bounds(period, today)
    out = _blank(currency, period, start, end)
    records = [r for r in order_records(orders) if r["currency"] == currency]
    extras = legacy_batch_extras(batches, currency)
    covered = set(extras["coveredOrderIds"])
    counter = accounting.amount

    for record in records:
        # -- the sale itself, on its confirmation date -----------------------
        if in_period(_date(record["confirmedAt"]), start, end):
            if record["costMissing"]:
                # The sale is real (it happened), so it stays visible in Sales;
                # what is unknown is the cost. It is reported as waiting and
                # deducted from net profit until a cost exists, so the period
                # can never show a 100% margin it did not earn.
                out["sales"] += record["sale"]
                out["deliveryCollected"] += record["deliveryCollected"]
                out["costNeeded"]["sales"] += record["sale"]
                out["costNeeded"]["orders"] += 1
                out["profitComplete"] = False
                for line in record["items"]:
                    if line["sale"] <= 0:
                        continue
                    key = (line["productId"], line["name"], line["variant"])
                    found = next((row for row in out["costNeeded"]["products"]
                                  if (row["productId"], row["name"],
                                      row["variant"]) == key), None)
                    if found is None:
                        found = {"productId": line["productId"],
                                 "name": line["name"], "variant": line["variant"],
                                 "orders": 0, "qty": 0, "sales": 0,
                                 "suggested": record.get("costSuggested") or 0}
                        out["costNeeded"]["products"].append(found)
                    found["orders"] += 1
                    found["qty"] += line["qty"]
                    found["sales"] += line["sale"]
            else:
                out["sales"] += record["sale"]
                out["supplierCost"] += record["supplierCost"]
                out["deliveryCollected"] += record["deliveryCollected"]
                out["orderCount"] += 1
                if record["costEstimated"]:
                    out["costEstimated"]["orders"] += 1
                    out["costEstimated"]["sales"] += record["sale"]
                # Delivery cost: the batch fee wins when it covers this order.
                if record["id"] not in covered:
                    out["deliveryCost"] += record["deliveryCost"]
        # -- refunds land in the refund date's own period ---------------------
        for refund in record["refunds"]:
            if not in_period(_date(refund["at"]), start, end):
                continue
            out["refunds"] += refund["amount"]
            if refund["reverseCost"]:
                # The supplier refunded her, or the item was never bought.
                out["supplierCost"] -= record["supplierCost"]
        # -- a cancellation deducts only the money actually returned --------
        cancel = record["cancelled"]
        if cancel and in_period(_date(cancel["at"]), start, end):
            out["cancelled"] += 1
            out["refunds"] += cancel["refunded"]
            if not cancel["keepCost"]:
                out["supplierCost"] -= record["supplierCost"]
            still_held = max(0, record["paid"] - cancel["refunded"])
            out["refundDue"] += still_held
        out["orders"].append({
            "id": record["id"],
            "customer": record["customer"],
            "date": record["confirmedAt"],
            "currency": record["currency"],
            "sale": record["sale"],
            "supplierCost": record["supplierCost"],
            "costMissing": record["costMissing"],
            "costEstimated": record["costEstimated"],
            "refunds": sum(row["amount"] for row in record["refunds"]),
            "cancelled": bool(record["cancelled"]),
            "channel": record["channel"],
        })

    # -- manual expenses (new kinds + legacy rows, counted once) -------------
    for expense in expenses or []:
        if not isinstance(expense, dict):
            continue
        if accounting.normalize_currency(expense.get("currency")) != currency:
            continue
        if not in_period(_date(expense.get("at") or expense.get("date")),
                         start, end):
            continue
        value = accounting.amount(expense.get("amount"))
        if value <= 0:
            continue
        kind = expense_type(expense.get("kind") or expense.get("type"))
        out["expenses"] += value
        out["expensesByType"][kind] += value

    # -- the retired batches: extras only, never their sales or cost ---------
    for batch in batches or []:
        if not isinstance(batch, dict):
            continue
        if accounting.normalize_currency(batch.get("currency")) != currency:
            continue
        if not in_period(batch_period_date(batch), start, end):
            continue
        out["legacy"]["batches"] += 1
        fee = accounting.batch_transport_fee(batch)
        if fee is not None:
            value = accounting.amount(fee)
            out["legacy"]["transport"] += value
            out["expenses"] += value
            out["expensesByType"]["transport"] += value
        custom = accounting.batch_custom_cost(batch)
        if custom:
            out["legacy"]["other"] += custom
            out["expenses"] += custom
            out["expensesByType"]["other"] += custom
        transfer = accounting.amount(batch.get("transferFee"))
        if transfer:
            out["legacy"]["transport"] += transfer
            out["expenses"] += transfer
            out["expensesByType"]["transport"] += transfer

    # Per-order delivery is part of expenses (money actually spent on transport).
    if out["deliveryCost"]:
        out["expenses"] += out["deliveryCost"]
        out["expensesByType"]["transport"] += out["deliveryCost"]

    # Gross sales stay honest per period; refunds are their own line, and the
    # profit is what is left after returning money, paying suppliers, paying
    # expenses, and setting aside orders that still have no cost.
    out["netProfit"] = (out["sales"] - out["refunds"] - out["supplierCost"]
                        - out["expenses"] - out["costNeeded"]["sales"])
    out["profitComplete"] = not out["costNeeded"]["orders"]
    out["costNeeded"]["products"].sort(key=lambda row: row["sales"], reverse=True)
    out["orders"].sort(key=lambda row: row["date"], reverse=True)
    out["expenses"] = counter(out["expenses"])
    return out


def report(orders, expenses, batches, period="month", today=None):
    """Both currencies plus one merged "waiting for cost" summary.

    Money in NGN and F CFA is never added together: each waiting product keeps
    its own per-currency figure.
    """
    period = normalize_period(period)
    start, end = period_bounds(period, today)
    per_currency = {currency: summarize(orders, expenses, batches, currency,
                                        period, today)
                    for currency in CURRENCIES}
    merged = {}
    for currency in CURRENCIES:
        for row in per_currency[currency]["costNeeded"]["products"]:
            key = (row["productId"], row["name"], row["variant"])
            target = merged.setdefault(key, {
                "productId": row["productId"],
                "name": row["name"],
                "variant": row["variant"],
                "orders": 0,
                "qty": 0,
                "sales": {code: 0 for code in CURRENCIES},
            })
            target["orders"] += row["orders"]
            target["qty"] += row["qty"]
            target["sales"][currency] += row["sales"]
    return {
        "period": period,
        "periodLabel": PERIOD_LABELS[period],
        "periodStart": start.isoformat(),
        "periodEnd": end.isoformat(),
        "currencies": per_currency,
        "costNeeded": {
            "orders": sum(per_currency[c]["costNeeded"]["orders"]
                          for c in CURRENCIES),
            "sales": {c: per_currency[c]["costNeeded"]["sales"]
                      for c in CURRENCIES},
            "products": sorted(
                merged.values(),
                key=lambda row: sum(row["sales"].values()),
                reverse=True),
        },
        "expenseTypes": list(EXPENSE_TYPES),
        "expenseLabels": {key: EXPENSE_LABELS[key] for key in EXPENSE_TYPES},
    }


# ------------------------------------------------------------- daily briefing
def home_card(orders, expenses, batches, today=None):
    """The four numbers on Home: sales, profit, new orders, to deliver."""
    today = today or datetime.datetime.now(datetime.timezone.utc).date()
    report_today = report(orders, expenses, batches, "today", today)
    records = order_records(orders)
    pending = 0
    to_deliver = 0
    for order in orders or []:
        status = str(accounting.order_value(order, "status") or "").lower()
        payload = accounting.order_payload(order)
        if status == "pending":
            pending += 1
        elif status == "confirmed":
            if isinstance(payload.get("cancelled"), dict):
                continue
            if not isinstance(payload.get("delivered"), dict):
                to_deliver += 1
    return {
        "date": today.isoformat(),
        "sales": {c: report_today["currencies"][c]["sales"] for c in CURRENCIES},
        "profit": {c: report_today["currencies"][c]["netProfit"]
                   for c in CURRENCIES},
        "profitComplete": {c: report_today["currencies"][c]["profitComplete"]
                           for c in CURRENCIES},
        "newOrders": pending,
        "toDeliver": to_deliver,
        "confirmedToday": sum(1 for r in records if r["confirmedAt"] == today.isoformat()),
        "costNeeded": report_today["costNeeded"],
    }


# ------------------------------------------------------------------- archive
def archive_summary(batches, expenses, orders=()):
    """Read-only totals for the retired batches / trips / legacy expenses.

    Nothing here feeds Money. It exists so old records stay visible and honest
    after the workflow that produced them is gone.
    """
    totals = {currency: {"sales": 0, "supplierCost": 0, "transport": 0,
                         "custom": 0, "fees": 0, "batches": 0}
              for currency in CURRENCIES}
    for batch in batches or []:
        if not isinstance(batch, dict):
            continue
        currency = accounting.normalize_currency(batch.get("currency"))
        if currency not in totals:
            continue
        block = totals[currency]
        figures = batch.get("totals") if isinstance(batch.get("totals"), dict) else {}
        block["batches"] += 1
        block["sales"] += accounting.amount(figures.get("customerRevenue"))
        block["supplierCost"] += accounting.amount(figures.get("supplierCostInCurrency"))
        block["transport"] += accounting.batch_transport(batch)[0]
        block["custom"] += accounting.batch_custom_cost(batch)
        block["fees"] += accounting.amount(batch.get("transferFee"))
    legacy_expenses = 0
    for expense in expenses or []:
        if not isinstance(expense, dict):
            continue
        if str(expense.get("kind") or "").lower() in LEGACY_EXPENSE_TYPES:
            legacy_expenses += 1
    return {
        "currencies": totals,
        "legacyExpenses": legacy_expenses,
        "note": ("Retired batches and buying trips are kept for reference only. "
                 "Money counts your orders and expenses, so nothing here is "
                 "added twice."),
    }
