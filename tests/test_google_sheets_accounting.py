"""Offline tests for the Google Sheets accounting boundary and calculations."""
import datetime as dt
import json
import os
import sys
import urllib.parse

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("FLASK_ENV", "testing")
os.environ.setdefault("SECRET_KEY", "test-secret-key")

import accounting
import api
import catalog
import google_sheets


def _ledger_row(day, order_id, revenue, supplier=0, transport=0, batch=""):
    return [day, order_id, "Customer", "2× Item", "NGN", revenue,
            supplier, transport, "", batch, ""]


def test_reference_order_rows_and_summary_honor_signed_profit_override():
    snapshot = accounting.new_snapshot(50_000, "NGN", 0.44,
                                       "2026-10-05T10:00:00Z")
    snapshot["profitOverride"] = -1_234
    order = {
        "id": "OVERRIDE-1", "status": "confirmed", "total": 50_000,
        "currency": "NGN", "at": "2026-10-05T10:00:00Z",
        "payload": {"customer": {"name": "Override buyer"},
                    "items": [{"name": "Scarf", "qty": 1}],
                    "accounting": snapshot},
    }
    row = google_sheets._order_row(order, batch="Batch A", include_net=True)
    assert row[8] == -1_234
    assert "Manual net profit override" in row[10]
    summary = google_sheets.summarize({
        "currency": "NGN", "orders": [google_sheets._headers("NGN"), row],
        "expenses": [],
    }, period="all", today=dt.date(2026, 10, 6))
    assert summary["netProfit"] == -1_234


def test_monthly_summary_counts_order_and_unlinked_costs_by_batch():
    ledger = {
        "currency": "NGN",
        "orders": [google_sheets._headers("NGN"),
                   _ledger_row("2026-10-02", "JA-001", 100_000, 15_000, 2_000, "Batch A"),
                   _ledger_row("2026-10-03", "JA-002", 40_000, 3_000, 1_000, "Batch B"),
                   _ledger_row("2026-09-30", "JA-OLD", 500_000, 0, 0, "Batch A")],
        "expenses": [
            ["Date", "Batch", "Type", "Description", "Amount · NGN", "Notes"],
            ["2026-10-04", "Batch A", "Supplier Cost", "Unlinked stock", 5_000, ""],
            ["2026-10-04", "Batch A", "Transport", "Market pickup", 700, ""],
            ["2026-10-04", "Batch B", "Supplier Cost", "Other stock", 9_000, ""],
        ],
    }

    summary = google_sheets.summarize(
        ledger, period="month", batch="Batch A", today=dt.date(2026, 10, 6))

    assert summary == {
        "currency": "NGN", "period": "month",
        "periodStart": "2026-10-01", "periodEnd": "2026-10-06",
        "batch": "Batch A", "revenue": 100_000,
        "supplierCosts": 20_000, "transport": 2_700,
        "netProfit": 77_300, "orderCount": 1,
        "batches": ["Batch A", "Batch B"],
    }


def test_local_summary_fallback_includes_discounts_and_signed_overrides():
    summary = google_sheets.aggregate_fallback([
        {"currency": "NGN", "date": "2026-10-06", "saleAmount": 1_000,
         "discount": 200, "supplierCostInCurrency": 300,
         "deliveryExpense": 100, "netProfit": 400},
        {"currency": "NGN", "date": "2026-10-06", "saleAmount": 1_000,
         "discount": 100, "supplierCostInCurrency": 200,
         "deliveryExpense": 50, "netProfit": -250,
         "profitOverrideActive": True},
        {"currency": "CFA", "date": "2026-10-06", "saleAmount": 99_000,
         "supplierCostInCurrency": 1, "deliveryExpense": 1, "netProfit": 99_000},
    ], "NGN", period="month", today=dt.date(2026, 10, 6))

    assert summary["revenue"] == 1_700
    assert summary["supplierCosts"] == 500
    assert summary["transport"] == 150
    assert summary["netProfit"] == 150
    assert summary["orderCount"] == 2


def test_periods_and_fcfa_normalization_are_explicit():
    start, end = google_sheets.period_bounds("week", today=dt.date(2026, 10, 6))
    assert (start.isoformat(), end.isoformat()) == ("2026-10-05", "2026-10-06")
    start, end = google_sheets.period_bounds("year", today=dt.date(2026, 10, 6))
    assert (start.isoformat(), end.isoformat()) == ("2026-01-01", "2026-10-06")
    assert google_sheets._currency("FCFA") == "CFA"
    assert google_sheets._currency("XOF") == "CFA"
    assert google_sheets._currency("NGN") == "NGN"
    with pytest.raises(google_sheets.GoogleSheetsError) as unsupported:
        google_sheets._currency("USD")
    assert unsupported.value.code == "UNSUPPORTED_CURRENCY"

    summary = google_sheets.summarize({
        "currency": "FCFA",
        "orders": [google_sheets._headers("CFA"),
                   ["2026-10-06", "CFA-01", "A", "Item", "CFA", 22_000,
                    8_000, 1_000, "", "", ""]],
        "expenses": [],
    }, period="month", today=dt.date(2026, 10, 6))
    assert summary["currency"] == "CFA"
    assert summary["netProfit"] == 13_000


def test_fixed_reference_workbook_and_currency_tab_urls(monkeypatch):
    requests = []
    monkeypatch.setattr(google_sheets, "_google_request",
                        lambda method, url, body=None: requests.append((method, url, body)) or {
                            "id": google_sheets.REFERENCE_SPREADSHEET_ID,
                            "name": "Owner workbook",
                            "mimeType": google_sheets.GOOGLE_SHEETS_MIME_TYPE,
                            "sheets": [
                                {"properties": {"title": "NGN Ledger", "sheetId": 12}},
                                {"properties": {"title": "CFA Ledger", "sheetId": 34}},
                            ],
                        })
    resolved = google_sheets.resolve_native_reference_spreadsheet(
        preferred_id="legacy-wrong-id")
    assert resolved["id"] == google_sheets.REFERENCE_SPREADSHEET_ID
    assert requests[0][1].startswith(
        "https://www.googleapis.com/drive/v3/files/"
        + google_sheets.REFERENCE_SPREADSHEET_ID + "?")
    assert google_sheets.reference_tab_url("NGN").endswith("#gid=12")
    assert google_sheets.reference_tab_url("FCFA").endswith("#gid=34")
    assert google_sheets.REFERENCE_TABS == {"NGN": "NGN Ledger", "CFA": "CFA Ledger"}


def test_read_ledger_uses_the_fixed_currency_tab(monkeypatch):
    requested = []
    monkeypatch.setattr(google_sheets, "resolve_native_reference_spreadsheet",
                        lambda **kwargs: {"id": google_sheets.REFERENCE_SPREADSHEET_ID})
    monkeypatch.setattr(google_sheets, "_spreadsheet_tab_properties", lambda _id: [
        {"title": "NGN Ledger", "sheetId": 12},
        {"title": "CFA Ledger", "sheetId": 34},
    ])
    monkeypatch.setattr(google_sheets, "_values_batch_get",
                        lambda sheet_id, ranges: requested.append((sheet_id, ranges))
                        or [[google_sheets._headers("CFA")]])
    ledger = google_sheets.read_ledger("FCFA")
    assert requested == [(google_sheets.REFERENCE_SPREADSHEET_ID,
                          ["'CFA Ledger'!A1:L"])]
    assert ledger["currency"] == "CFA"
    assert ledger["orders"] == [google_sheets._headers("CFA")]


def test_unsupported_order_currency_fails_before_any_drive_write(monkeypatch):
    monkeypatch.setattr(google_sheets, "resolve_native_reference_spreadsheet",
                        lambda **kwargs: pytest.fail("resolved a workbook before validation"))
    order = {
        "id": "BAD-CURRENCY", "status": "confirmed", "total": 12_000,
        "currency": "USD", "payload": {"accounting": {"currency": "USD"}},
    }
    with pytest.raises(google_sheets.GoogleSheetsError) as unsupported:
        google_sheets.push_orders([order])
    assert unsupported.value.code == "UNSUPPORTED_CURRENCY"


def test_sheet_order_row_keeps_order_facts_and_manual_cost_fields():
    snapshot = accounting.new_snapshot(45_000, "NGN", 0.5, "2026-10-06T09:15:00Z")
    order = {
        "id": "JA-SHEET-001", "status": "confirmed", "total": 45_000,
        "currency": "NGN", "at": "2026-10-06T09:15:00Z",
        "customer_name": "Amina Buyer",
        "payload": {
            "customer": {"name": "Amina Buyer"},
            "items": [{"id": "product-1", "name": "Body Lotion", "qty": 2,
                       "color": "Vanilla"}],
            "accounting": snapshot,
        },
    }
    row = google_sheets._order_row(order)
    assert row[:6] == ["2026-10-06", "JA-SHEET-001", "Amina Buyer",
                       "2× Body Lotion · Vanilla", "NGN", 45_000]
    # Supplier cost, transport, net profit and batch stay blank: those are the
    # owner's own cells (a formula or her typing), never the app's.
    assert row[6:8] == ["", ""]
    assert row[8:10] == ["", ""]
    # The Notes column now says when a row still needs a real cost, so the
    # sheet can never look complete while Money is waiting for it.
    assert "cost needed" in str(row[10]).lower()


def test_order_line_sheet_preserves_each_product_price_cost_and_supplier_url():
    snapshot = accounting.new_snapshot(24_000, "CFA", 0.45,
                                       "2026-10-06T09:15:00Z", discount=1_000)
    snapshot.update({
        "supplierCostNgn": 9_450,
        "deliveryExpenseNgn": 3_150,
        "lineItems": [
            {"lineId": "line-01", "productId": "p-a", "name": "Ankara gown",
             "variant": "Blue", "qty": 2, "saleAmount": 6_000,
             "supplierCostNgn": 3_150, "supplierLink": "https://vendor.example/a"},
            {"lineId": "line-02", "productId": "p-b", "name": "Silk bag",
             "variant": "", "qty": 1, "saleAmount": 18_000,
             "supplierCostNgn": 6_300, "supplierLink": "https://vendor.example/b"},
        ],
    })
    order = {
        "id": "JA-SHEET-LINES", "status": "confirmed", "total": 23_000,
        "currency": "CFA", "at": "2026-10-06T09:15:00Z",
        "payload": {
            "customer": {"name": "Amina Buyer"},
            "items": [
                {"id": "p-a", "name": "Ankara gown", "qty": 2,
                 "price": 6_000, "color": "Blue"},
                {"id": "p-b", "name": "Silk bag", "qty": 1, "price": 18_000},
            ],
            "accounting": snapshot,
        },
    }
    rows = google_sheets._line_item_rows([order], batch="October batch")
    assert len(rows) == 2
    assert [row[2] for row in rows] == ["line-01", "line-02"]
    assert [(row[4], row[6], row[7], row[8], row[9], row[10])
            for row in rows] == [
        ("Ankara gown", 2, "CFA", 6_000, 3_150, "https://vendor.example/a"),
        ("Silk bag", 1, "CFA", 18_000, 6_300, "https://vendor.example/b"),
    ]
    assert all(row[11] == 0.45 and row[12] == "October batch" for row in rows)
    order_row = google_sheets._order_row(order, include_net=True)
    assert order_row[5:9] == [23_000, 21_000, 7_000, -5_000]


def test_reconfirm_sync_updates_facts_without_overwriting_sheet_costs(monkeypatch):
    order = {
        "id": "JA-SHEET-002", "status": "confirmed", "total": 12_000,
        "currency": "NGN", "at": "2026-10-06T09:15:00Z",
        "payload": {"customer": {"name": "Customer"},
                   "items": [{"name": "Soap", "qty": 1}]},
    }
    captured = []
    monkeypatch.setattr(google_sheets, "_spreadsheet_id", lambda currency: "sheet-ngn")
    monkeypatch.setattr(google_sheets, "_existing_order_rows", lambda sheet: {"JA-SHEET-002": 4})
    monkeypatch.setattr(google_sheets, "_google_request",
                        lambda method, url, body=None: captured.append((method, url, body)) or {})

    assert google_sheets.sync_order(order) is True
    assert len(captured) == 1
    method, url, body = captured[0]
    assert method == "PUT"
    assert "A4:F4" in url
    assert body["values"] == [google_sheets._order_row(order)[:6]]


def test_new_ledger_contains_dynamic_profit_formula_and_editable_batch_dropdowns(monkeypatch):
    calls = []
    monkeypatch.setattr(google_sheets, "_google_request",
                        lambda method, url, body=None: calls.append((method, url, body)) or {})

    google_sheets._configure_ledger("sheet-ngn", "NGN", {
        "Orders": 1, "Expenses": 2, "Lists": 3,
    })

    assert calls[0][0] == "POST"
    values = calls[0][2]["data"]
    assert values[1]["range"] == "'Orders'!I2"
    assert values[1]["values"] == [['=ARRAYFORMULA(IF(B2:B="","",F2:F-N(G2:G)-N(H2:H)))']]
    requests = calls[1][2]["requests"]
    validations = [item["setDataValidation"] for item in requests if "setDataValidation" in item]
    assert len(validations) == 3
    assert validations[0]["range"]["sheetId"] == 1
    assert validations[0]["range"]["startColumnIndex"] == 9
    assert validations[1]["range"]["sheetId"] == 2
    assert validations[1]["range"]["startColumnIndex"] == 1


def test_refresh_token_encryption_does_not_store_plaintext(monkeypatch):
    monkeypatch.setenv("GOOGLE_SHEETS_TOKEN_KEY", "a stable integration test key")
    cipher = google_sheets._cipher()
    encrypted = cipher.encrypt(b"refresh-token-secret")
    assert b"refresh-token-secret" not in encrypted
    assert cipher.decrypt(encrypted) == b"refresh-token-secret"


def test_server_generated_sku_is_stable_and_variant_supplier_links_survive():
    product = {
        "id": "sku-server-generated-test", "name": "Variant item", "priceCfa": 4_000,
        "supplierSku": "VENDOR-BASE",
        "optionSupplierSku": {"Small": "VENDOR-SMALL", "Large": "VENDOR-LARGE"},
        "optionSku": {"Small": "JAU-SMALL", "Large": "JAU-LARGE"},
    }

    saved = catalog.normalize(product)
    resaved = catalog.normalize(saved)

    assert saved["sku"].startswith("JAU-")
    assert saved["sku"] == catalog.generated_product_sku(product["id"])
    assert resaved["sku"] == saved["sku"]
    assert saved["supplierSku"] == "VENDOR-BASE"
    assert saved["optionSupplierSku"] == product["optionSupplierSku"]
    assert saved["optionSku"] == product["optionSku"]


def test_best_seller_decoration_uses_sales_volumes_and_clears_stale_badges(monkeypatch):
    monkeypatch.setattr(api, "_confirmed_sales_units", lambda: {
        "product-best": 42, "product-second": 18,
    })
    products = api._apply_confirmed_best_sellers([
        {"id": "product-best", "name": "Most sold", "online": True},
        {"id": "product-second", "name": "Second most sold", "online": True},
        {"id": "product-none", "name": "No confirmed sales", "online": True,
         "badge": "bestseller"},
    ], limit=2)
    mapped = {product["id"]: product for product in products}
    assert mapped["product-best"]["bestSeller"] is True
    assert mapped["product-second"]["badge"] == "bestseller"
    assert mapped["product-none"]["bestSeller"] is False
    assert mapped["product-none"]["badge"] == ""


def _fake_workbook(monkeypatch):
    """An in-memory spreadsheet that behaves like the two tabs we write to.

    There is no Google account in this sandbox, so a real test workbook cannot
    be touched from here. This stand-in answers the exact calls the sync makes
    (batched read, append, targeted update) so the duplicate-row question can be
    answered against real sync code: push the same order twice and count rows.
    """
    import re
    store = {
        "Orders": [google_sheets._headers("NGN")],
        google_sheets.ORDER_LINES_TAB: [list(google_sheets.ORDER_LINE_HEADERS)],
    }
    writes = []

    def tab_of(url):
        match = re.search(r"'([^']+)'!", urllib.parse.unquote(url))
        return match.group(1) if match else ""

    def values_batch_get(sheet_id, ranges):
        out = []
        for range_name in ranges:
            tab = range_name.split("'")[1]
            out.append([list(row) for row in store.get(tab, [])])
        return out

    def google_request(method, url, body=None):
        writes.append((method, urllib.parse.unquote(url)))
        tab = tab_of(url)
        if method == "GET":
            return {"values": [list(row) for row in store.get(tab, [])]}
        if ":append" in url:
            for row in (body or {}).get("values") or []:
                store.setdefault(tab, []).append(list(row))
            return {}
        if method == "PUT":
            match = re.search(r"![A-Z]+(\d+):", urllib.parse.unquote(url))
            position = int(match.group(1)) if match else 0
            rows = (body or {}).get("values") or []
            if position and rows:
                sheet = store.setdefault(tab, [])
                while len(sheet) < position:
                    sheet.append([])
                sheet[position - 1] = list(rows[0])
            return {}
        return {}

    monkeypatch.setattr(google_sheets, "_values_batch_get", values_batch_get)
    monkeypatch.setattr(google_sheets, "_google_request", google_request)
    monkeypatch.setattr(google_sheets, "_spreadsheet_id", lambda currency: "sheet-test")
    return store, writes


def test_syncing_the_same_order_twice_leaves_one_row(monkeypatch):
    store, writes = _fake_workbook(monkeypatch)
    order = {
        "id": "JA-DUP-1", "status": "confirmed", "total": 12_000,
        "currency": "NGN", "at": "2026-12-27T09:15:00Z",
        "payload": {"customer": {"name": "Customer"},
                    "items": [{"id": "wix-001", "name": "Power bank", "qty": 1}],
                    "accounting": {"currency": "NGN", "saleAmount": 12_000,
                                   "confirmedAt": "2026-12-27T09:15:00Z",
                                   "supplierCostNgn": 7_000, "supplierQty": 1,
                                   "exchangeRate": 0.44}},
    }
    assert google_sheets.sync_order(order) is True
    first = [row for row in store["Orders"][1:] if str(row[1]) == "JA-DUP-1"]
    assert len(first) == 1
    assert google_sheets.sync_order(order) is True
    second = [row for row in store["Orders"][1:] if str(row[1]) == "JA-DUP-1"]
    assert len(second) == 1, "a re-sync must update the row, never add a second"
    assert writes[-1][0] == "PUT"


def test_order_line_upsert_never_duplicates_a_line(monkeypatch):
    store, _ = _fake_workbook(monkeypatch)
    rows = [["2026-12-27", "JA-DUP-1", "line-01", "Power bank", "", 1, 12_000,
             7_000, "", "", "", "", ""]]
    google_sheets._upsert_order_line_rows("sheet-test", google_sheets.ORDER_LINES_TAB, rows)
    google_sheets._upsert_order_line_rows("sheet-test", google_sheets.ORDER_LINES_TAB, rows)
    lines = [row for row in store[google_sheets.ORDER_LINES_TAB][1:]
             if str(row[1]) == "JA-DUP-1" and str(row[2]) == "line-01"]
    assert len(lines) == 1


def _fake_connection(monkeypatch, sheets=None):
    """A saved Google connection whose tokens are already valid."""
    credentials = {"accessToken": "token", "refreshToken": "refresh",
                   "expiresAt": 10 ** 12, "email": "owner@example.com",
                   "sheets": sheets or {}}
    monkeypatch.setattr(google_sheets, "_load_credentials",
                        lambda: json.loads(json.dumps(credentials)))
    return credentials


def test_a_single_order_sync_never_creates_a_workbook(monkeypatch):
    """Confirming an order must never add a spreadsheet to the owner's Drive.

    A connection that carries no per-currency id used to fall through to
    ``ensure_ledgers()``, which POSTs ``/spreadsheets`` and creates a brand new
    "Jaura Store — Naira Ledger". The owner already has her own workbook
    connected and asked for it to stay exactly as it is, so the sync now falls
    back to that workbook and creates nothing.
    """
    _fake_connection(monkeypatch)
    created = []
    reads = []

    def google_request(method, url, body=None):
        if method == "POST" and url.rstrip("/").endswith("/spreadsheets"):
            created.append(body)
            raise AssertionError("the sync tried to create a workbook")
        reads.append((method, url))
        if method == "GET":
            return {"valueRanges": [{"values": [google_sheets._headers("NGN")]}]}
        return {}

    monkeypatch.setattr(google_sheets, "_google_request", google_request)
    monkeypatch.setattr(google_sheets, "ensure_ledgers",
                        lambda: pytest.fail("the sync must not create ledgers"))

    order = {"id": "JA-NOSHEET", "status": "confirmed", "total": 10_000,
             "currency": "NGN", "at": "2026-12-27T09:00:00Z",
             "payload": {"customer": {"name": "Ama"},
                         "items": [{"id": "wix-001", "name": "Power bank", "qty": 1}]}}
    assert google_sheets.sync_order(order) is True
    assert created == []
    target = google_sheets.active_ledger_spreadsheet_id()
    assert any(target in url for _, url in reads), (
        "the sync must write to the workbook the owner already uses")


def test_the_owners_connected_workbook_wins_over_the_pinned_ledger(monkeypatch):
    _fake_connection(monkeypatch, sheets={"NGN": {"id": "owner-own-sheet"}})
    monkeypatch.setattr(google_sheets, "ensure_ledgers",
                        lambda: pytest.fail("a saved id needs no ledger creation"))
    assert google_sheets._spreadsheet_id("NGN") == "owner-own-sheet"
    # The untouched currency falls back to her active ledger, not a new file.
    assert google_sheets._spreadsheet_id("CFA") == google_sheets.active_ledger_spreadsheet_id()
