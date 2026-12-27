"""Google Sheets: the owner's ledger is written automatically, idempotently.

Directive 2026-12-27 (supersedes the 2026-10-19 "manual batches only" rule):
"Sync confirmed orders and expenses automatically, without duplicates."

So confirming an order must reach the Sheet on its own, and the write must stay
idempotent by order id - re-confirming or retrying can never create a second
row. The old batch push endpoint still exists for the records it created, but it
is no longer the only write path.

Run with: python3 -m pytest tests/test_manual_ledger_only.py -q
"""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _api():
    return (ROOT / "api.py").read_text(encoding="utf-8")


def _sheets():
    return (ROOT / "google_sheets.py").read_text(encoding="utf-8")


def test_confirming_an_order_schedules_the_sheet_write():
    api = _api()
    assert "_sheets_auto_sync_order(payload, oid)" in api, (
        "a confirmed order must reach the owner's sheet on its own")
    confirm_block = api.split('if status == "confirmed" and old_status != "confirmed":', 1)[1]
    assert "_sheets_auto_sync_order" in confirm_block[:400]


def test_the_auto_sync_is_fire_and_forget_and_cannot_undo_a_confirmation():
    api = _api()
    helper = api.split("def _sheets_auto_sync_order(", 1)[1].split("\ndef ", 1)[0]
    assert "try:" in helper and "except Exception" in helper, (
        "a Sheets outage must never fail the confirmation")
    sheets = _sheets()
    worker = sheets.split("def sync_order_async(", 1)[1].split("\ndef ", 1)[0]
    assert "Thread(" in worker, "the write belongs in a background worker"
    assert "return False" in worker, "and it must report that it did not schedule"


def test_a_confirmed_order_is_written_once_by_order_id():
    sheets = _sheets()
    sync = sheets.split("def _sync_one_order(", 1)[1].split("\ndef ", 1)[0]
    assert "_existing_order_rows" in sync, "the write must look the row up first"
    assert "_append_rows" in sync, "and append only when it is genuinely new"
    assert "PUT" in sync, "an existing row is updated in place, never duplicated"


def test_expenses_sync_and_are_keyed_by_their_own_id():
    sheets = _sheets()
    expense = sheets.split("def sync_expense(", 1)[1].split("\ndef ", 1)[0]
    assert "_existing_expense_rows" in expense
    assert "Expense ID" in sheets, "the sheet needs a stable key column"
    assert "_append_rows_to" in expense and "valueInputOption=RAW" in expense


def test_both_writes_record_their_real_outcome():
    sheets = _sheets()
    assert "def record_sync(" in sheets
    assert "def last_sync(" in sheets
    order_sync = sheets.split("def sync_order(", 1)[1].split("\ndef ", 1)[0]
    assert "record_sync(True" in order_sync and "record_sync(False" in order_sync
    assert "record_sync(True" in sheets.split("def sync_expense(", 1)[1]


def test_the_owner_switch_can_turn_auto_sync_off():
    sheets = _sheets()
    assert "def auto_sync_enabled(" in sheets
    assert '"sheetsAutoSync"' in sheets or "'sheetsAutoSync'" in sheets


def test_the_connection_panel_explains_the_real_reason():
    sheets = _sheets()
    diag = sheets.split("def diagnostics(", 1)[1]
    for needle in ("Server keys", "Token storage", "Google connection",
                   "Ledger reachable"):
        assert needle in diag, f"the checklist is missing: {needle}"
    assert "GOOGLE_CLIENT_ID" in diag and "GOOGLE_SHEETS_TOKEN_KEY" in diag


def test_the_scope_stays_as_the_drive_scope_google_accepts():
    """Sheets accepts the Drive scope (see the v4 values.get reference).

    Changing the scope would force every existing connection to re-consent for
    no reason, so it is pinned here until there is evidence it is the problem.
    """
    sheets = _sheets()
    scopes = re.search(r"SCOPES = \((.*?)\)", sheets, re.S).group(1)
    assert "auth/drive" in scopes
    for unwanted in ("spreadsheets.readonly", "spreadsheets "):
        assert unwanted not in scopes


def test_the_oauth_callback_only_stores_the_credential():
    api = _api()
    callback = api.split("def admin_accounting_google_callback():", 1)[1]
    callback = callback.split("def _accounting_mutation_error", 1)[0]
    assert "complete_authorization" in callback
    assert "_accounting_orders" not in callback


def test_the_legacy_batch_push_survives_for_old_records():
    api = _api()
    assert '@api.post("/admin/accounting/push")' in api
    assert "google_sheets.push_orders(" in api
