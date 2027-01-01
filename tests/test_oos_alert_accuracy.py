"""Out-of-stock accuracy rules for the supplier/inventory alerts.

* A multi-variant product is out of stock only when ALL active variants are 0.
* An unknown / timed-out reading is never counted as zero.
* Stale option keys (whitespace, "08" vs " 08 ") compare as trimmed strings.
"""
import catalog
import inventory_alerts


def test_zeroed_parent_total_does_not_hide_a_selling_variant():
    row = {"id": "p", "online": True, "stock_quantity": 0,
           "optionStock": {"08": 3, "09": 0}}
    assert catalog.product_stock_units(row) == 3
    assert catalog.supplier_alert_sellable(row, "") is True
    assert catalog.supplier_alert_sellable(row, "08") is True
    assert catalog.supplier_alert_sellable(row, "09") is False


def test_all_active_variants_zero_is_out_of_stock():
    row = {"id": "p", "online": True, "stock_quantity": 9,
           "optionStock": {"Red": 0, "Blue": 0}}
    assert catalog.product_stock_units(row) == 0
    assert catalog.supplier_alert_sellable(row, "") is False


def test_trimmed_keys_match_reliably():
    row = {"id": "p", "online": True, "stock_quantity": 2,
           "optionStock": {" 08 ": 2}}
    assert catalog.supplier_alert_sellable(row, "08") is True
    assert catalog.supplier_alert_sellable(row, " 08") is True


def test_unknown_reading_is_never_an_out_of_stock_level():
    assert inventory_alerts.level_for(None) == "ok"
    assert inventory_alerts.level_for("") == "ok"
    assert inventory_alerts.level_for("timeout") == "ok"
    assert inventory_alerts.level_for(0) == "out"


def test_variant_quantities_skip_unparseable_values(monkeypatch):
    monkeypatch.setattr(inventory_alerts, "catalog_mod", catalog, raising=False)
    import catalog as catalog_mod
    monkeypatch.setattr(catalog_mod, "is_stock_locked", lambda *_: False)
    monkeypatch.setattr(catalog_mod, "_manual_stock_lock", lambda *_: False)
    row = {"id": "p", "online": True, "stock_quantity": 5,
           "optionStock": {"Red": "n/a", "Blue": 5}}
    quantities = dict(inventory_alerts.variant_quantities(row))
    assert "Red" not in quantities
    assert quantities.get("Blue") == 5
