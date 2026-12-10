"""Converting a variant product back into a simple one must clear EVERYTHING.

The owner's report: in the Admin Atelier Product Editor, tapping "Remove" on
an option (or clearing the option values) left the leftover variant data on
screen - the per-variant Stock inputs, the per-variant Supplier URLs and the
per-variant Base Prices - while the single Product quantity box stayed locked,
so a general stock number could not be typed. The save then left the variant
columns behind in the database too, so the storefront kept rendering option
buttons from them.

Three layers are pinned here:

  1. the shipped editor in a real DOM (jsdom): the one-tap "Remove all
     options" button, the single "Remove" button and clearing the values all
     empty #var-box (stock matrix, supplier URLs, prices, SKUs, costs), unlock
     the single quantity box, and build a save payload with no options, empty
     variant maps, no colour list and the typed stock number;
  2. catalog.normalize: a payload that explicitly carries no options stores no
     variant data, and its single quantity is the stock (never re-summed from
     the maps being dropped) - while a payload that does NOT mention options
     must leave the stored variant data alone;
  3. the save route: a real POST /api/admin/products with ``options: []``
     lands with every variant field cleared even when the three-way merge is
     handed a base that still carries them, and the dirty-column (production)
     write is told to persist those cleared columns.

Run with:  python3 -m pytest tests/test_admin_remove_options.py -q
"""
import os
import shutil
import subprocess
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("FLASK_ENV", "testing")
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")
os.environ.setdefault("SECRET_KEY", "test-secret")

import auth as authmod  # noqa: E402
import catalog as catalog_mod  # noqa: E402
from app import create_app  # noqa: E402
from db import init_db  # noqa: E402

DOM_SCRIPT = os.path.join(ROOT, "tests", "_remove_options_check.mjs")

VARIANT_MAPS = (
    "optionStock", "optionPrices", "optionCompareAt",
    "optionSupplierSku", "optionSku", "optionSupplierCost",
)


def _csrf(client):
    return client.get("/api/csrf").get_json()["token"]


def _client(monkeypatch, tmp_path):
    """A test app whose catalogue lives in a throwaway file."""
    monkeypatch.setattr(authmod, "current_admin", lambda: "admin@example.com")
    monkeypatch.setattr(authmod, "require_admin", lambda fn: fn)
    monkeypatch.setenv("CATALOG_PATH", str(tmp_path / "catalog.json"))
    monkeypatch.setattr(catalog_mod, "CATALOG_FILE", str(tmp_path / "catalog.json"))
    init_db()
    app = create_app()
    app.config.update(TESTING=True)
    client = app.test_client()
    return client, _csrf(client)


# --------------------------------------------------------------------------
# 1. the shipped editor, in a real DOM
# --------------------------------------------------------------------------
def _run_dom_check():
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed (the option-removal check needs Node >= 18)")
    proc = subprocess.run([node, DOM_SCRIPT], cwd=ROOT, env=dict(os.environ),
                          text=True, capture_output=True, timeout=180)
    if proc.returncode == 3:
        message = ("jsdom is not installed (npm install jsdom, or set "
                   "JA_JSDOM_DIR); the option-removal check did not run")
        if os.environ.get("JA_REQUIRE_BROWSER") == "1":
            pytest.fail(message + " - CI installs it, so this is a broken build")
        pytest.skip(message)
    return proc


def test_removing_options_clears_the_variant_sections_unlocks_stock_and_saves_cleanly():
    proc = _run_dom_check()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "REMOVE OPTIONS CHECKS PASSED" in proc.stdout
    for phrase in (
        "the \"Remove all options\" button sits next to \"+ Add option\"",
        "Remove all options: the Stock by option matrix is gone",
        "Remove all options: the per-variant Supplier URLs are gone",
        "Remove all options: the per-variant Base Prices are gone",
        "Remove all options: the single quantity box is unlocked and typeable",
        "Remove: the single quantity box is unlocked and typeable",
        "clearing the option values: the single quantity box is unlocked and typeable",
        "the save carries no options",
        "the save carries an empty variant stock map",
        "the save carries empty variant supplier URL maps",
        "the save carries empty variant price maps",
        "the save carries no colour list to rebuild options from",
        "the typed single quantity is the product stock",
        "the save names every variant field in mergeFields so the server persists the clear",
    ):
        assert phrase in proc.stdout, f"missing check: {phrase}\n{proc.stdout}"


# --------------------------------------------------------------------------
# 2. catalog.normalize
# --------------------------------------------------------------------------
def test_normalize_force_clears_every_variant_field_when_options_are_empty():
    """An explicit ``options: []`` is a conversion to a simple product."""
    row = catalog_mod.normalize({
        "id": "jau-simple-convert", "name": "Plain thing", "priceNgn": 5000,
        "stock": 12, "stock_quantity": 12,
        "colors": ["Red", "Blue"],
        "options": [],
        "optionStock": {"Red": 3, "Blue": 9},
        "optionPrices": {"Colour: Red": 6000},
        "optionCompareAt": {"Colour: Red": 7000},
        "optionSupplierSku": {"Colour: Red": "https://supplier.example/red"},
        "optionSku": {"Colour: Red": "RED-1"},
        "optionSupplierCost": {"Colour: Red": 3000},
    })
    assert row is not None
    assert row["options"] == []
    assert row["colors"] == [], "a colour list would rebuild the option UI"
    for field in VARIANT_MAPS:
        assert row[field] == {}, f"{field} survived the conversion: {row[field]}"
    # The single quantity IS the stock: it must never be re-summed from the
    # per-variant numbers that were just dropped.
    assert row["stock"] == 12
    assert row["stock_quantity"] == 12


def test_normalize_leaves_variant_data_alone_when_options_are_not_in_the_payload():
    """A partial patch that never mentions options must not wipe variants."""
    row = catalog_mod.normalize({
        "id": "jau-partial-patch", "name": "Still a variant", "priceNgn": 5000,
        "stock": 5, "stock_quantity": 5,
        "optionStock": {"Red": 5},
        "optionPrices": {"Colour: Red": 6000},
    })
    assert row is not None
    assert row["optionStock"] == {"Red": 5}
    assert row["optionPrices"] == {"Colour: Red": 6000}


# --------------------------------------------------------------------------
# 3. the save route
# --------------------------------------------------------------------------
def _variant_product(pid):
    return {
        "id": pid, "name": "Variant Bag", "priceNgn": 9500, "category": "bags",
        "stock": 5, "stock_quantity": 5,
        "image": "https://img.example/a.jpg",
        "images": ["https://img.example/a.jpg"],
        "colors": ["Red", "Blue"],
        "options": [{"title": "Colour", "type": "COLOR", "values": ["Red", "Blue"]}],
        "optionStock": {"Red": 3, "Blue": 2},
        "optionPrices": {"Colour: Red": 9500},
        "optionCompareAt": {"Colour: Red": 12000},
        "optionSupplierSku": {
            "Colour: Red": "https://supplier.example/red",
            "Colour: Blue": "https://supplier.example/blue",
        },
        "optionSku": {"Colour: Red": "RED-1"},
        "optionSupplierCost": {"Colour: Red": 4000},
    }


def test_admin_save_with_no_options_lands_with_every_variant_field_cleared(
        monkeypatch, tmp_path):
    """A real editor save (options: []) clears the stored variant data.

    The merge base deliberately still carries the variant maps and the dirty
    list deliberately does NOT name them - exactly what a click-only "Remove"
    used to send - so this fails if either the merge or the dirty-column write
    is allowed to put the variants back.
    """
    client, token = _client(monkeypatch, tmp_path)
    pid = "jau-remove-options"
    headers = {"X-CSRF-Token": token}

    created = client.post("/api/admin/products",
                          json={"product": _variant_product(pid)}, headers=headers)
    assert created.status_code == 200, created.get_data(as_text=True)

    stored = catalog_mod.product_for_save(pid)
    assert stored and stored.get("options"), stored
    assert stored["optionStock"] == {"Red": 3, "Blue": 2}

    # The editor's opened-at copy, stale on purpose: the variant maps it holds
    # differ from the row in the database, which is the case where the
    # three-way merge happily restores them.
    stale_base = dict(stored)
    stale_base["optionStock"] = {"Red": 99}

    converted = dict(_variant_product(pid))
    converted.update({
        "stock": 7, "stock_quantity": 7, "stockStatus": "in",
        "options": [], "colors": [],
        "optionStock": {}, "optionPrices": {}, "optionCompareAt": {},
        "optionSupplierSku": {}, "optionSupplierUrls": {},
        "option_supplier_urls": {}, "optionSku": {}, "optionSkus": {},
        "optionSupplierCost": {}, "optionSupplierCosts": {},
        "mergeBase": stale_base,
        "mergeFields": ["name"],          # no variant field named
        "baseUpdatedAt": str(stored.get("updated_at") or ""),
    })
    saved = client.post("/api/admin/products", json={"product": converted},
                        headers=headers)
    assert saved.status_code == 200, saved.get_data(as_text=True)

    row = catalog_mod.product_for_save(pid)
    assert row is not None
    assert row["options"] == []
    assert row["colors"] == [], "a leftover colour list rebuilds the option UI"
    for field in VARIANT_MAPS:
        assert row[field] == {}, f"{field} survived the save: {row[field]}"
    assert row["stock"] == 7, row.get("stock")
    assert row["stock_quantity"] == 7, row.get("stock_quantity")
    # The single supplier link and base price stay exactly as typed.
    assert row["priceNgn"] == 9500


def test_the_dirty_column_write_is_told_to_persist_the_cleared_variant_fields(
        monkeypatch, tmp_path):
    """Production patches only the columns named in ``_saveDirtyFields``.

    The admin editor saves that way (see api._product_save_response), so a
    conversion that does not name the variant columns would leave optionStock,
    the variant supplier URLs and the variant prices untouched in the database
    while the form showed a clean, optionless product.
    """
    from api import _SIMPLE_VARIANT_FIELDS
    from supabase_store import _PRODUCT_PATCH_COLUMNS

    # Every column the conversion must write has to be reachable from the
    # dirty-column map, or the clear would be silently dropped in production.
    for field in _SIMPLE_VARIANT_FIELDS:
        assert field in _PRODUCT_PATCH_COLUMNS, (
            f"{field} cannot be written by the dirty-column path")
        assert _PRODUCT_PATCH_COLUMNS[field], f"{field} maps to no column"

    client, token = _client(monkeypatch, tmp_path)
    pid = "jau-remove-options-fast"
    headers = {"X-CSRF-Token": token}

    # Pretend Supabase is the source of truth so the dirty-column path is
    # armed, and capture the write instead of performing it.
    monkeypatch.setattr(catalog_mod, "_prod_source", lambda: True)
    captured = {}

    def _spy(product, actor=None):
        captured["product"] = dict(product)
        return dict(product), "updated", True

    monkeypatch.setattr(catalog_mod, "upsert", _spy)

    converted = _variant_product(pid)
    converted.update({
        "stock": 4, "stock_quantity": 4, "stockStatus": "in",
        "options": [], "colors": [],
        "optionStock": {}, "optionPrices": {}, "optionCompareAt": {},
        "optionSupplierSku": {}, "optionSupplierUrls": {},
        "option_supplier_urls": {}, "optionSku": {}, "optionSkus": {},
        "optionSupplierCost": {}, "optionSupplierCosts": {},
        "mergeBase": {"id": pid, "name": "Variant Bag"},
        "mergeFields": ["name"],
        "baseUpdatedAt": "",
    })
    r = client.post("/api/admin/products", json={"product": converted},
                    headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)

    saved = captured.get("product")
    assert saved, "the save never reached catalog.upsert"
    assert saved["options"] == []
    for field in VARIANT_MAPS:
        assert saved[field] == {}, f"{field} was not cleared before the write"
    assert saved["colors"] == []
    dirty = set(saved.get("_saveDirtyFields") or [])
    for field in _SIMPLE_VARIANT_FIELDS:
        assert field in dirty, (
            f"{field} is missing from _saveDirtyFields: {sorted(dirty)}")
