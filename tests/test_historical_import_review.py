"""Past-order import, reviewed before it writes (owner directive 2026-12-27).

The import is the one place old money enters the shop, so the dry run has to
answer three questions before anything is staged:

  * what is the supplier cost of each row — and is that number from the file,
    an ESTIMATE, or missing entirely?
  * is this sale already in the shop (so it can never be counted twice)?
  * and can we even check? If not, the desk says so instead of claiming a
    clean sheet.

Run with:  python3 -m pytest tests/test_historical_import_review.py -q
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")
os.environ.setdefault("FLASK_ENV", "testing")

import pytest  # noqa: E402

import accounting  # noqa: E402
import import_historical_orders as imp  # noqa: E402
import profit  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV_HEAD = "Date,Customer,Items,Revenue,Supplier Cost,Location\n"
# "Lagos" keeps the row in NGN; a Benin town would switch the whole row to CFA
# (the importer reads the location as a currency marker), which is correct but
# makes a cost test read as converted money.
NG_ROW = "2025-12-01,Awa,1x bag,20000,9000,Lagos\n"


def _build(row_text, *, rate=0.44, seq=1, seen=None):
    headers, rows = imp.read_csv_text(CSV_HEAD + row_text)
    result = imp.import_rows(headers, rows, rate=rate)
    entries = result["ngn"] + result["cfa"]
    assert entries, result
    order, info = entries[0]
    return order, info


# ---------------------------------------------------------------- cost display
def test_the_preview_row_carries_the_supplier_cost():
    order, info = _build(NG_ROW)
    row = __import__("api")._preview_row(order, info)
    assert row["supplierCostNgn"] == 9000
    assert row["supplierCostCfa"] == accounting.supplier_cost_cfa(9000, 0.44)
    assert row["costSource"] == "sheet"
    assert row["costEstimated"] is False
    assert row["duplicate"] is False
    assert row["revenue"] == 20000


def test_a_blank_cost_is_reported_as_missing_not_as_zero_profit():
    order, info = _build("2025-12-01,Awa,1x bag,20000,,Lagos\n")
    row = __import__("api")._preview_row(order, info)
    assert row["supplierCostNgn"] == 0
    assert row["costSource"] == "missing"
    assert any("no supplier cost" in w.lower() for w in row["warnings"])
    # ...and Money keeps the order out of net profit instead of inventing one.
    record = profit.order_record(order)
    assert record["costMissing"] is True
    summary = profit.summarize([order], [], [], "year",
                               today=__import__("datetime").date(2025, 12, 1))
    assert summary["netProfit"] == 0
    assert summary["costNeeded"]["orders"] == 1


def test_a_known_catalogue_cost_is_used_but_marked_estimated(monkeypatch):
    real = {
        "id": "wix-001", "name": "10000 mah power bank",
        "priceNgn": 10000, "supplierCost": 5500,
    }
    monkeypatch.setattr(accounting, "supplier_cost_source",
                        lambda items: "product")
    monkeypatch.setattr(accounting, "saved_supplier_defaults",
                        lambda items: {"costNgn": 5500, "qty": 1, "link": ""})
    headers = ["Date", "Customer", "Items", "Revenue", "Supplier Cost",
               "Location"]
    order, info = imp.build_order(
        ["2025-12-01", "Awa", "1x 10000 mah power bank", "20000", "", "Cotonou"],
        headers, imp.map_headers(headers), rate=0.44, seq=1)
    assert info["costSource"] == "estimated"
    assert info["costEstimated"] is True
    assert info["supplierCostNgn"] == 5500
    snapshot = json.loads(order["payload"])["accounting"]
    assert snapshot["costEstimated"] is True
    assert snapshot["supplierCostSource"] == "import-estimated"
    # Profit counts it, but says it is an estimate rather than a fact.
    record = profit.order_record(order)
    assert record["costMissing"] is False
    assert record["costEstimated"] is True


def test_a_ratio_guess_is_never_promoted_to_a_cost(monkeypatch):
    monkeypatch.setattr(accounting, "supplier_cost_source",
                        lambda items: "ratio")
    monkeypatch.setattr(accounting, "saved_supplier_defaults",
                        lambda items: {"costNgn": 5500, "qty": 1, "link": ""})
    headers = ["Date", "Customer", "Items", "Revenue", "Supplier Cost",
               "Location"]
    order, info = imp.build_order(
        ["2025-12-01", "Awa", "1x something", "20000", "", "Cotonou"],
        headers, imp.map_headers(headers), rate=0.44, seq=1)
    assert info["costSource"] == "missing"
    assert info["supplierCostNgn"] == 0


# ------------------------------------------------------------------ duplicates
def test_the_fingerprint_ignores_case_spacing_and_row_order():
    one = imp.fingerprint("NGN", "2025-12-01", "Awa  Store", 20000,
                          [{"qty": 1, "name": "Mini  Bag"}])
    two = imp.fingerprint("ngn", "2025-12-01T00:00:00", "awa store", 20000,
                          [{"qty": 1, "name": "mini bag"}])
    three = imp.fingerprint("NGN", "2025-12-02", "Awa Store", 20000,
                            [{"qty": 1, "name": "Mini Bag"}])
    assert one == two
    assert one != three


def test_every_built_order_carries_its_fingerprint():
    order, info = _build(NG_ROW)
    payload = json.loads(order["payload"])
    assert payload["importFingerprint"] == info["fingerprint"]
    assert imp.fingerprint_for_payload(payload) == info["fingerprint"]


def test_an_older_imported_row_without_a_stored_fingerprint_is_still_recognised():
    order, info = _build(NG_ROW)
    payload = json.loads(order["payload"])
    payload.pop("importFingerprint")          # a row imported before this key
    assert imp.fingerprint_for_payload(payload) == info["fingerprint"]


def test_the_same_file_imported_twice_is_skipped_not_staged_twice(monkeypatch):
    """The duplicate set has to catch a re-numbered second import.

    A sheet with no id column is numbered HIST-0000n by row order, so dropping
    the same file in again shifts every id. Only the content fingerprint
    catches that, which is why both are checked.
    """
    import api as api_mod

    headers = ["Date", "Customer", "Items", "Revenue", "Supplier Cost",
               "Location"]
    mapping = imp.map_headers(headers)
    row = ["2025-12-01", "Awa", "1x bag", "20000", "9000", "Lagos"]
    first, _ = imp.build_order(row, headers, mapping, rate=0.44, seq=1)
    second, _ = imp.build_order(row, headers, mapping, rate=0.44, seq=7)
    assert first["id"] != second["id"], "the ids really do shift"
    assert json.loads(first["payload"])["importFingerprint"] == \
        json.loads(second["payload"])["importFingerprint"]

    monkeypatch.setattr(imp, "existing_ids", lambda ids: set())
    monkeypatch.setattr(
        imp, "existing_fingerprints",
        lambda: {json.loads(first["payload"])["importFingerprint"]})
    monkeypatch.setattr("config.Config.SUPABASE_URL", "https://x.supabase.co")
    monkeypatch.setattr("config.Config.SUPABASE_SERVICE_ROLE_KEY", "key")

    dup_ids, dup_fps, problem = api_mod._import_duplicates([second], imp)
    assert problem == ""
    assert dup_fps == {second["id"]}
    assert dup_ids == set()


def test_an_unreadable_store_is_reported_not_silently_clean(monkeypatch):
    import api as api_mod

    order, _ = _build(NG_ROW)
    monkeypatch.setattr(imp, "existing_ids",
                        lambda ids: (_ for _ in ()).throw(RuntimeError("down")))
    monkeypatch.setattr(imp, "existing_fingerprints",
                        lambda: (_ for _ in ()).throw(RuntimeError("down")))
    monkeypatch.setattr("config.Config.SUPABASE_URL", "https://x.supabase.co")
    monkeypatch.setattr("config.Config.SUPABASE_SERVICE_ROLE_KEY", "key")
    _ids, _fps, problem = api_mod._import_duplicates([order], imp)
    assert "could not run" in problem.lower()
    assert "nothing is claimed" in problem.lower()


def test_duplicates_are_flagged_on_the_preview_row():
    import api as api_mod

    order, info = _build(NG_ROW)
    assert api_mod._preview_row(order, info, True)["duplicate"] is True
    assert api_mod._preview_row(order, info)["duplicate"] is False


# ------------------------------------------------------------------ the route
@pytest.fixture()
def admin_client(monkeypatch):
    import app as appmod
    import db as dbmod
    monkeypatch.setenv("ADMIN_EMAILS", "jaurastore@gmail.com")
    os.environ.setdefault("ADMIN_BOOTSTRAP_PASSWORD", "test-pass-123")
    app = appmod.create_app()
    app.config.update(TESTING=True)
    dbmod.init_db()
    client = app.test_client()
    session = client.get("/api/admin/session").get_json() or {}
    token = session.get("csrf") or ""
    if not session.get("authenticated"):
        login = client.post("/api/admin/login", json={
            "email": "jaurastore@gmail.com",
            "password": os.environ["ADMIN_BOOTSTRAP_PASSWORD"]}).get_json() or {}
        token = login.get("csrf") or token
        if not login.get("ok"):
            pytest.skip(f"admin login unavailable: {login}")
    client.environ_base["HTTP_X_CSRF_TOKEN"] = token
    return client


def test_the_dry_run_reports_cost_provenance_and_duplicate_state(admin_client,
                                                                monkeypatch):
    csv = CSV_HEAD + (
        "2025-12-01,Awa,1x bag,20000,9000,Lagos\n"
        "2025-12-02,Femi,1x shoe,30000,,Lagos\n")
    response = admin_client.post("/api/admin/accounting/import-historical",
                                 json={"csv": csv})
    assert response.status_code == 200, response.data
    body = response.get_json()
    assert body["dryRun"] is True
    assert body["rows"] == 2
    assert body["costs"] == {"sheet": 1, "estimated": 0, "missing": 1}
    assert body["preview"][0]["supplierCostNgn"] == 9000
    assert body["preview"][1]["costSource"] == "missing"
    # Without the orders store the desk must SAY it cannot check, not claim
    # that everything is new.
    assert body["duplicateCheck"] in ("ok", "unavailable")
    if body["duplicateCheck"] == "unavailable":
        assert "not configured" in body["duplicateProblem"]
        assert body["duplicateCount"] == 0


def test_confirming_refuses_when_duplicates_cannot_be_checked(admin_client,
                                                              monkeypatch):
    monkeypatch.setattr("config.Config.SUPABASE_URL", "")
    monkeypatch.setattr("config.Config.SUPABASE_SERVICE_ROLE_KEY", "")
    csv = CSV_HEAD + NG_ROW
    response = admin_client.post("/api/admin/accounting/import-historical",
                                 json={"csv": csv, "confirm": True})
    assert response.status_code == 503
    body = response.get_json()
    assert body["ok"] is False
    assert "nothing can be staged" in body["error"] or "nothing was staged" in body["error"]
