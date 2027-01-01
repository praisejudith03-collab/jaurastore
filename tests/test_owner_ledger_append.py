"""Owner ledger append (NGN Ledger / CFA Ledger) — exact columns and idempotency.

Sheets I/O is replaced by an in-memory tab so these tests pin the row shape the
owner sees: NGN = 8 columns, CFA = 9 columns, no per-order transportation
column; confirmed orders append once by Order ID; expenses carry Selling 0,
Cost = amount, Net Profit = 0 - Cost and Status "Expense".
"""
import pytest

import google_sheets as gs


class FakeTabs:
    def __init__(self):
        self.tabs = {}
        self.appends = []

    def read(self, spreadsheet_id, tab, width):
        values = self.tabs.get(tab, [])
        return gs._header_map(values[0]) if values else {}, [list(r) for r in values]

    def ensure_headers(self, spreadsheet_id, tab, headers):
        self.tabs[tab] = [list(headers)]

    def append(self, spreadsheet_id, tab, row, width):
        self.appends.append((tab, list(row)))
        self.tabs.setdefault(tab, []).append(list(row))


@pytest.fixture()
def ledger(monkeypatch):
    fake = FakeTabs()
    monkeypatch.setattr(gs, "_owner_ledger_read", fake.read)
    monkeypatch.setattr(gs, "_owner_ledger_ensure_headers", fake.ensure_headers)
    monkeypatch.setattr(gs, "_owner_ledger_append", fake.append)
    monkeypatch.setattr(gs, "resolve_native_reference_spreadsheet", lambda: {"id": "sheet-1"})
    monkeypatch.setattr(gs, "record_sync", lambda *a, **k: None)
    return fake


def test_headers_are_the_exact_owner_columns():
    assert gs.OWNER_LEDGER_HEADERS["NGN"] == [
        "Order Date", "Order ID / Label", "Location / Note", "Product / Item",
        "Selling Price (NGN)", "Supplier / Expense Cost (NGN)",
        "Net Profit (NGN)", "Status"]
    assert gs.OWNER_LEDGER_HEADERS["CFA"] == [
        "Order Date", "Order ID / Label", "Location / Note", "Product / Item",
        "Selling Price (CFA)", "Supplier / Expense Cost (NGN)",
        "Supplier / Expense Cost (CFA)", "Net Profit (CFA)", "Status"]
    assert not any("transport" in h.lower() for h in gs.OWNER_LEDGER_HEADERS["NGN"] + gs.OWNER_LEDGER_HEADERS["CFA"])


def test_ngn_expense_row_is_a_negative_cost_line(ledger):
    assert gs.append_expense_row({"category": "Transportation", "currency": "NGN",
                                  "amount": 700, "note": "okada to Ojota",
                                  "at": "2027-01-01T08:00:00Z"}) is True
    tab, row = ledger.appends[-1]
    assert tab == "NGN Ledger"
    assert len(row) == 8
    assert row[1] == "TRANSPORTATION"
    assert row[4] == 0                       # selling price
    assert row[5] == 700                     # cost = amount spent
    assert row[6] == "=0-F2"                 # net profit = 0 - cost
    assert row[7] == "Expense"


def test_cfa_expense_row_uses_the_cfa_cost_cell(ledger):
    assert gs.append_expense_row({"category": "Carton", "currency": "CFA",
                                  "amount": 1500, "note": "",
                                  "at": "2027-01-02T08:00:00Z"}) is True
    tab, row = ledger.appends[-1]
    assert tab == "CFA Ledger"
    assert len(row) == 9
    assert row[1] == "CARTON"
    assert row[4] == 0 and row[5] == 0 and row[6] == 1500
    assert row[7] == "=0-G2"
    assert row[8] == "Expense"


def test_the_same_expense_retried_is_not_doubled(ledger):
    payload = {"category": "Misc", "currency": "NGN", "amount": 300,
               "note": "tape", "at": "2027-01-03T08:00:00Z"}
    assert gs.append_expense_row(payload) is True
    assert gs.append_expense_row(payload) is False
    assert len(ledger.appends) == 1


def test_unknown_expense_category_is_refused(ledger):
    assert gs.append_expense_row({"category": "Rent", "currency": "NGN", "amount": 5}) is False
    assert ledger.appends == []
