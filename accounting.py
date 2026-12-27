"""Dual-currency accounting helpers.

Accounting snapshots live inside the order payload in the existing orders
store.  That gives each confirmed order an idempotent, durable rate and cost
snapshot without introducing a second order identifier or a schema change.
Archived delivery batches are stored separately in growth_settings.
"""
from __future__ import annotations

import json
import re
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

LEGACY_RATE = Decimal("0.44")
RATE_MAX = Decimal("100")
AMOUNT_MAX = Decimal("1000000000000")
SUPPLIER_LINK_MAX = 500
LINE_ITEMS_MAX = 60
PERCENT_MAX = Decimal("100")


def normalize_currency(value):
    value = str(value or "").strip().upper()
    if value in ("CFA", "XOF", "FCFA"):
        return "CFA"
    if value in ("NGN", "NAIRA", "N"):
        return "NGN"
    return ""


def order_currency(order, default="NGN"):
    """Resolve an order's explicit regional currency without misrouting it.

    Blank legacy values may use the supplied compatibility default. A present
    but unsupported currency returns ``""`` so callers that write financial
    records can reject the order rather than silently treating it as Naira.
    """
    payload = order_payload(order)
    stored = payload.get("accounting")
    candidates = (
        order_value(order, "currency"),
        payload.get("currency"),
        stored.get("currency") if isinstance(stored, dict) else None,
    )
    for value in candidates:
        if value is None or not str(value).strip():
            continue
        return normalize_currency(value)
    return normalize_currency(default)


def decimal_value(value, default=Decimal(0)):
    try:
        if isinstance(value, bool) or value is None or str(value).strip() == "":
            return default
        return Decimal(str(value).replace(",", "").strip())
    except (InvalidOperation, ValueError, TypeError):
        return default


def amount(value, default=0):
    """Parse a non-negative whole-unit NGN/CFA value; invalid means default."""
    parsed = decimal_value(value, None)
    if parsed is None or not parsed.is_finite() or parsed < 0 or parsed > AMOUNT_MAX:
        return int(default)
    return int(parsed.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def validated_amount(value):
    """Return an integer amount, or None when an edit is invalid."""
    parsed = decimal_value(value, None)
    if parsed is None or not parsed.is_finite() or parsed < 0 or parsed > AMOUNT_MAX:
        return None
    return int(parsed.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def validated_signed_amount(value):
    """Return a signed whole-unit amount for a manual net-profit override."""
    parsed = decimal_value(value, None)
    if (parsed is None or not parsed.is_finite()
            or abs(parsed) > AMOUNT_MAX):
        return None
    return int(parsed.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def safe_rate(value, default=LEGACY_RATE):
    parsed = decimal_value(value, default)
    if not parsed.is_finite() or parsed <= 0 or parsed > RATE_MAX:
        parsed = default
    return parsed.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)


def current_exchange_rate():
    """Read the live, admin-controlled NGN -> CFA rate (growth setting cfaRate).

    Never falls back to a hardcoded literal: the only fallback is the admin
    setting's own configured default (growth.DEFAULTS). LEGACY_RATE is reserved
    for historical snapshots whose rate was never captured.
    """
    import growth
    try:
        return safe_rate(growth.settings().get("cfaRate"))
    except Exception:
        return safe_rate(growth.DEFAULTS["cfaRate"])


def supplier_cost_cfa(supplier_cost_ngn, rate):
    """Convert NGN supplier spend into whole FCFA using the accounting FX rate.

    The accounting rate is the NGN value of one FCFA, so costs move from
    Naira to FCFA by division (not by the storefront's NGN-to-FCFA price
    multiplier): ``FCFA = NGN / rate``. Keep this separate from customer
    price conversion in :mod:`currency`.
    """
    ngn = Decimal(amount(supplier_cost_ngn))
    return int((ngn / safe_rate(rate)).quantize(
        Decimal("1"), rounding=ROUND_HALF_UP))


def supplier_cost_ngn_from_cfa(supplier_cost_cfa, rate):
    """Convert an accounting FCFA cost back to its NGN base amount."""
    cfa = Decimal(amount(supplier_cost_cfa))
    return int((cfa * safe_rate(rate)).quantize(
        Decimal("1"), rounding=ROUND_HALF_UP))


# Default supplier cost ratio used as a catalog-fallback when neither the
# watchdog price book nor an explicit unit price has been recorded yet.
# Estimated as retail price × DEFAULT_SUPPLIER_COST_RATIO; the owner is still
# expected to correct this on the accounting desk.
DEFAULT_SUPPLIER_COST_RATIO = Decimal("0.55")


def _catalog_supplier_cost_ratio():
    """Read the admin-tunable supplier cost ratio from growth settings."""
    try:
        import growth
        settings = growth.settings()
        raw = settings.get("supplierCostRatio")
        if raw is not None:
            ratio = Decimal(str(raw))
            if Decimal("0.1") <= ratio <= Decimal("0.95"):
                return ratio
    except Exception:
        pass
    return DEFAULT_SUPPLIER_COST_RATIO


def _catalog_default_unit_cost(product, variant_label=""):
    """Estimate a unit supplier cost for one catalog product.

    Returns (unit_cost_ngn, link) tuple; (0, "") when there is no usable
    catalog data. Used only as a fallback when the supplier watchdog has no
    recorded price for the product yet.
    """
    if not isinstance(product, dict):
        return 0, ""
    # Owner-entered explicit supplier unit cost if the catalog grows one.
    for key in ("supplierCostNgn", "supplierUnitCost", "supplierUnitPrice"):
        raw = product.get(key)
        try:
            val = int(Decimal(str(raw or 0)).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
        except (InvalidOperation, ValueError, TypeError):
            val = 0
        if val > 0:
            link = clean_supplier_link(
                product.get("supplierSku") or product.get("supplierUrl")
                or product.get("supplier_url"))
            return val, link
    # Fallback: ratio of the NGN retail price.
    retail = 0
    for key in ("priceNgn",):
        try:
            retail = int(Decimal(str(product.get(key) or 0)).quantize(
                Decimal("1"), rounding=ROUND_HALF_UP))
        except (InvalidOperation, ValueError, TypeError):
            retail = 0
        if retail > 0:
            break
    link = clean_supplier_link(
        product.get("supplierSku") or product.get("supplierUrl")
        or product.get("supplier_url"))
    if retail > 0:
        ratio = _catalog_supplier_cost_ratio()
        return int((Decimal(retail) * ratio).quantize(
            Decimal("1"), rounding=ROUND_HALF_UP)), link
    return 0, link


def saved_supplier_defaults(items):
    """Saved per-product supplier defaults for one order's items.

    Lookup order:
      1. Supplier watchdog's persisted last-seen price book
         (``growth_settings.supplier_price_watch_json``) - most accurate.
      2. Catalog's explicit supplier cost field (``supplierCostNgn``)
         if the product has one set.
      3. Catalog retail price × admin-tunable supplier cost ratio
         (default 55%) - a reasonable estimate so Column G is never blank
         for products the catalogue knows about.

    The owner can still override every field by hand on the accounting desk;
    this only pre-fills what is already known. Returns
    ``{"costNgn": int, "qty": int, "link": str}`` - zero/blank when nothing
    is known. Never raises.
    """
    result = {"costNgn": 0, "qty": 0, "link": ""}
    try:
        import supplier_watchdog
        book = supplier_watchdog.saved_price_book()
        fold = getattr(supplier_watchdog, "fold", None) \
            or (lambda s: str(s or "").strip().casefold())
    except Exception:
        book, fold = {}, (lambda s: str(s or "").strip().casefold())
    items = [i for i in (items or []) if isinstance(i, dict)]
    if not items:
        return result
    # Catalog index is fetched lazily (once per call) and only when needed
    # for fallback.
    catalog_index = None
    catalog_link = ""

    def _catalog():
        nonlocal catalog_index
        if catalog_index is None:
            try:
                import catalog as catalog_mod
                catalog_index = catalog_mod.product_index()
            except Exception:
                catalog_index = {}
        return catalog_index or {}

    total = 0
    qty = 0
    for item in items:
        pid = str(item.get("id") or item.get("productId") or "").strip()
        line_qty = quantity(item.get("qty") or item.get("quantity"), 1)
        qty += line_qty
        price = 0.0
        link = ""
        if pid:
            entry = book.get(pid)
            prices = entry.get("prices") if isinstance(entry, dict) \
                and isinstance(entry.get("prices"), dict) else {}
            if prices:
                folded = {fold(k): v for k, v in prices.items()}
                found = None
                for raw in (item.get("variant"), item.get("color"),
                            item.get("option")):
                    key = fold(raw)
                    if key and key in folded:
                        found = folded[key]
                        break
                if found is None and fold("product") in folded:
                    found = folded[fold("product")]
                if found is None and len(folded) == 1:
                    found = next(iter(folded.values()))
                try:
                    price = float(found) if found is not None else 0.0
                except (TypeError, ValueError):
                    price = 0.0
            # Fallback to catalog defaults when watchdog has no price.
            if not (price and price > 0):
                product = _catalog().get(pid)
                variant_label = ""
                for raw in (item.get("variant"), item.get("color"),
                            item.get("option")):
                    if raw:
                        variant_label = str(raw)
                        break
                unit, link = _catalog_default_unit_cost(product, variant_label)
                if unit > 0:
                    price = float(unit)
        if price and price > 0:
            total += int(round(price * line_qty))
        if link and not catalog_link:
            catalog_link = link
    result["costNgn"] = int(total)
    result["qty"] = int(qty)
    result["link"] = catalog_link
    # If we still have no link, scan the catalog index to pick up any saved
    # supplier URL from the ordered items.
    if not result["link"]:
        try:
            idx = _catalog()
            for item in items:
                pid = str(item.get("id") or item.get("productId") or "").strip()
                product = idx.get(pid) if pid else None
                if not isinstance(product, dict):
                    continue
                link = clean_supplier_link(
                    product.get("supplierSku") or product.get("supplierUrl")
                    or product.get("supplier_url"))
                if link:
                    result["link"] = link
                    break
        except Exception:
            pass
    return result


def supplier_cost_source(items):
    """Where an order's prefilled supplier cost really comes from.

    ``product``  - the owner typed a cost on the product/variant (known)
    ``watchdog`` - the supplier watchdog saw a real price (known)
    ``ratio``    - only a percentage of the retail price (a GUESS, not a cost)
    ``none``     - nothing is known at all

    The profit engine treats ``ratio``/``none`` as "Cost needed": a guess is
    never allowed to invent a margin the shop did not earn.
    """
    items = [i for i in (items or []) if isinstance(i, dict)]
    if not items:
        return "none"
    try:
        import supplier_watchdog
        book = supplier_watchdog.saved_price_book()
        fold = getattr(supplier_watchdog, "fold", None) \
            or (lambda s: str(s or "").strip().casefold())
    except Exception:
        book, fold = {}, (lambda s: str(s or "").strip().casefold())
    try:
        import catalog as catalog_mod
        index = catalog_mod.product_index() or {}
    except Exception:
        index = {}
    strongest = "none"
    rank = {"none": 0, "ratio": 1, "watchdog": 2, "product": 3}
    for item in items:
        pid = str(item.get("id") or item.get("productId") or "").strip()
        variants = [item.get("variant"), item.get("color"), item.get("option")]
        entry = book.get(pid) if pid else None
        prices = (entry.get("prices") if isinstance(entry, dict)
                  and isinstance(entry.get("prices"), dict) else {})
        source = "none"
        if prices:
            folded = {fold(key): value for key, value in prices.items()}
            if any(fold(raw) in folded for raw in variants if raw) or folded:
                source = "watchdog"
        if source == "none" and pid:
            product = index.get(pid) or {}
            explicit = _clean_cost_value(product.get("supplierCost"),
                                         product.get("supplierCostNgn"),
                                         product.get("supplier_cost"))
            option_costs = (product.get("optionSupplierCost")
                            or product.get("optionSupplierCosts")
                            or product.get("option_supplier_cost") or {})
            if isinstance(option_costs, dict):
                for raw in variants:
                    if raw and amount((option_costs or {}).get(str(raw))):
                        explicit = amount((option_costs or {}).get(str(raw)))
                        break
            if explicit:
                source = "product"
            elif amount(product.get("priceNgn")):
                source = "ratio"
        if rank[source] > rank[strongest]:
            strongest = source
        if strongest == "product":
            break
    return strongest


def _clean_cost_value(*values):
    for raw in values:
        try:
            value = int(Decimal(str(raw or 0)).quantize(Decimal("1"),
                                                       rounding=ROUND_HALF_UP))
        except (InvalidOperation, ValueError, TypeError):
            value = 0
        if value > 0:
            return value
    return 0


def apply_supplier_defaults_to_snapshot(snapshot, order):
    """Fill in supplier cost defaults when the snapshot has a blank/zero cost.

    Ensures Column G ("Supplier costs · NGN / FCFA") is populated from the
    catalog / watchdog price book whenever the supplier cost was left blank
    or zero at staging or processing time. Mutates and returns the snapshot.
    """
    if not isinstance(snapshot, dict):
        return snapshot
    snapshot = dict(snapshot)
    payload = order_payload(order)
    items = payload.get("items") or []
    existing_cost = amount(snapshot.get("supplierCostNgn"))
    existing_unit = amount(snapshot.get("supplierUnitPriceNgn"))
    if existing_cost > 0 or existing_unit > 0:
        return snapshot
    defaults = saved_supplier_defaults(items)
    if defaults.get("costNgn", 0) > 0:
        qty = quantity(snapshot.get("supplierQty"),
                       quantity(None, order_quantity(order)))
        cost = int(defaults["costNgn"])
        unit = int((Decimal(cost) / Decimal(max(1, qty))).quantize(
            Decimal("1"), rounding=ROUND_HALF_UP))
        snapshot["supplierCostNgn"] = cost
        snapshot["supplierUnitPriceNgn"] = unit
        snapshot["supplierQty"] = qty
        # Say where the number came from, so a percentage-of-retail guess is
        # never mistaken for a supplier invoice.
        source = supplier_cost_source(items)
        snapshot["supplierCostSource"] = source
        snapshot["costEstimated"] = source == "ratio"
        snapshot["costSuggestedNgn"] = cost if source == "ratio" else 0
    if defaults.get("link") and not snapshot.get("supplierLink"):
        snapshot["supplierLink"] = clean_supplier_link(defaults["link"])
    return snapshot


def order_location(order):
    """The customer's destination for the ledger's Location column.

    Country first (the ledger's destination granularity: Nigeria, Benin
    Republic, Togo, ...), falling back to city then delivery zone. Never
    raises; blank when the order carries no location at all.
    """
    payload = order_payload(order)
    customer = payload.get("customer")
    customer = customer if isinstance(customer, dict) else {}
    for value in (order_value(order, "country"), customer.get("country"),
                  order_value(order, "city"), customer.get("city"),
                  order_value(order, "zone"), customer.get("zone")):
        text = str(value or "").strip()
        if text:
            return text[:80]
    return ""


# ------------------------------------------------- supplier price / discounts
# The accounting desk accepts a UNIT supplier price and the ordered quantity
# per order (Unit Supplier Price x Quantity = Total Supplier Cost). Both the
# unit price and the supplier link may stay blank - a costless or unlinked
# item simply contributes 0 to the batch until the owner fills it in, and
# every figure recalculates the moment it is typed.


def clean_supplier_link(value, limit=SUPPLIER_LINK_MAX):
    """A supplier URL/reference; blank is valid (the link is optional)."""
    text = str(value or "").strip()
    if not text:
        return ""
    return re.sub(r"[\r\n\t]+", " ", text)[:max(1, int(limit or SUPPLIER_LINK_MAX))]


def quantity(value, default=1):
    """Parse a positive whole quantity; invalid or blank means ``default``."""
    parsed = decimal_value(value, None)
    if parsed is None or not parsed.is_finite() or parsed <= 0:
        return max(1, int(default or 1))
    if parsed > AMOUNT_MAX:
        return max(1, int(default or 1))
    return int(parsed.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def order_quantity(order):
    """The ordered quantity of an order (sum of its item quantities).

    This is the default multiplier for a unit supplier price: an order for
    3 pieces x ₦2,000 costs ₦6,000 before any manual override.
    """
    payload = order_payload(order)
    items = [item for item in (payload.get("items") or []) if isinstance(item, dict)]
    total = 0
    for item in items:
        total += quantity(item.get("qty") or item.get("quantity"), 1)
    return total or 1


def percent_value(value):
    """Parse a 0-100 discount percentage (``None`` when invalid/blank)."""
    parsed = decimal_value(value, None)
    if parsed is None or not parsed.is_finite() or parsed < 0 or parsed > PERCENT_MAX:
        return None
    return parsed.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def discount_from_percent(sale, percent):
    """Whole-unit discount for a percentage of the selling price."""
    pct = percent_value(percent)
    if pct is None or pct <= 0:
        return 0
    base = Decimal(amount(sale))
    return int((base * pct / Decimal(100)).quantize(
        Decimal("1"), rounding=ROUND_HALF_UP))


def percent_from_discount(sale, value):
    """The percentage a whole-unit discount represents (0.00 when no sale)."""
    base = Decimal(amount(sale))
    if base <= 0:
        return Decimal("0.00")
    return (Decimal(amount(value)) * Decimal(100) / base).quantize(
        Decimal("0.01"), rounding=ROUND_HALF_UP)


def supplier_total(unit_price, qty):
    """Unit Supplier Price x Quantity = Total Supplier Cost (NGN)."""
    return amount(Decimal(amount(unit_price)) * Decimal(quantity(qty, 1)))


def editable_amount(value):
    """A whole-unit amount for an editable field; blank/absent means 0.

    The accounting desk must accept an EMPTY supplier price, supplier link,
    discount or transport box (a cost the owner has not looked up yet) without
    breaking the calculation - an emptied box simply means 0. A value that is
    present but not a valid non-negative amount still fails, so a typo is
    never silently treated as zero.
    """
    if value is None or (isinstance(value, str) and not value.strip()):
        return 0
    return validated_amount(value)


def mark_typed_supplier_cost(snapshot):
    """A supplier cost the owner typed IS a cost - say so on the snapshot.

    Staging can only ever guess: ``ratio`` (a percentage of the retail price)
    or ``none`` (nothing known). ``profit.order_record`` deliberately throws
    those away, because a guess is not an invoice. The old code kept the stale
    label after a real figure was typed in Money, so the engine kept discarding
    the cost: the order sat in "Cost needed" for ever and the money actually
    spent never reached net profit. Once a real amount exists, the origin is
    the owner's own entry, and the guess/suggestion is cleared.
    """
    if not isinstance(snapshot, dict):
        return snapshot
    total = amount(snapshot.get("supplierCostNgn"))
    snapshot["costEstimated"] = False
    if total > 0:
        snapshot["supplierCostSource"] = "invoice"
        snapshot.pop("costSuggestedNgn", None)
    else:
        snapshot["supplierCostSource"] = "none"
    return snapshot


def apply_supplier_fields(snapshot, order, values, *, sale=None):
    """Apply an accounting edit onto a snapshot and return ``(snapshot, error)``.

    Accepts the editable supplier-shape fields:

      * ``supplierLink``          - free text / URL, may be blank at any time
      * ``supplierUnitPriceNgn``  - unit price; total = unit x quantity
      * ``supplierQty``           - quantity override (defaults to the order's)
      * ``supplierCostNgn``       - a directly typed total (unit price derived)
      * ``discount``              - applied discount, whole units
      * ``discountPercent``       - applied discount as a % of the sale

    Blank input is always valid: an order can stage with no supplier price and
    no supplier link, and simply contributes 0 until the owner fills them in.
    """
    values = values if isinstance(values, dict) else {}
    snapshot = dict(snapshot or {})
    sale_value = amount(snapshot.get("saleAmount") if sale is None else sale)

    if "supplierLink" in values:
        snapshot["supplierLink"] = clean_supplier_link(values.get("supplierLink"))

    qty = quantity(values.get("supplierQty"), quantity(
        snapshot.get("supplierQty"), order_quantity(order)))
    unit_present = "supplierUnitPriceNgn" in values
    qty_present = "supplierQty" in values
    total_present = "supplierCostNgn" in values

    if unit_present:
        unit = editable_amount(values.get("supplierUnitPriceNgn"))
        if unit is None:
            return None, "Unit supplier price must be a non-negative whole amount."
        snapshot["supplierUnitPriceNgn"] = unit
        snapshot["supplierQty"] = qty
        snapshot["supplierCostNgn"] = supplier_total(unit, qty)
    elif total_present:
        total = editable_amount(values.get("supplierCostNgn"))
        if total is None:
            return None, "supplierCostNgn must be a non-negative whole amount."
        snapshot["supplierQty"] = qty
        snapshot["supplierCostNgn"] = total
        snapshot["supplierUnitPriceNgn"] = (
            int((Decimal(total) / Decimal(qty)).quantize(
                Decimal("1"), rounding=ROUND_HALF_UP)) if qty else 0)
    elif qty_present:
        # Quantity alone re-multiplies the stored unit price when there is one.
        unit = amount(snapshot.get("supplierUnitPriceNgn"))
        if unit:
            snapshot["supplierQty"] = qty
            snapshot["supplierCostNgn"] = supplier_total(unit, qty)
        else:
            snapshot["supplierQty"] = qty
            snapshot["supplierUnitPriceNgn"] = 0

    snapshot.setdefault("supplierUnitPriceNgn", 0)
    snapshot.setdefault("supplierQty", quantity(snapshot.get("supplierQty"),
                                                order_quantity(order)))
    snapshot.setdefault("supplierLink", "")

    if "discountPercent" in values:
        raw_percent = values.get("discountPercent")
        if raw_percent is None or (isinstance(raw_percent, str) and not raw_percent.strip()):
            raw_percent = 0
        pct = percent_value(raw_percent)
        if pct is None:
            return None, "Discount percent must be between 0 and 100."
        snapshot["discountPercent"] = float(pct)
        snapshot["discount"] = discount_from_percent(sale_value, pct)
    elif "discount" in values:
        discount = editable_amount(values.get("discount"))
        if discount is None:
            return None, "Discount must be a non-negative whole amount."
        snapshot["discount"] = discount
        snapshot["discountPercent"] = float(percent_from_discount(sale_value, discount))

    snapshot.setdefault("discount", 0)
    snapshot.setdefault("discountPercent", 0.0)
    if any(key in values for key in ("supplierCostNgn", "supplierUnitPriceNgn",
                                     "supplierQty")):
        mark_typed_supplier_cost(snapshot)
    return snapshot, ""


def entry_figures(snapshot, currency="NGN", rate=LEGACY_RATE):
    """Net profit figures for one entry, in its own ledger currency.

    Historical snapshots keep the legacy ``deliveryExpense`` amount in the
    order currency. New accounting edits store the NGN source in
    ``deliveryExpenseNgn``; it is converted to FCFA with the same exact
    division as supplier costs. The optional CFA override is used only while a
    batch-level fee is being spread across sheet rows (rounding the share back
    through NGN could otherwise move a CFA by one unit).
    """
    currency = normalize_currency(currency) or "NGN"
    rate = safe_rate(rate)
    lines = [line for line in (snapshot.get("lineItems") or [])
             if isinstance(line, dict)]
    sale = (sum(amount(line.get("saleAmount")) for line in lines)
            if lines else amount(snapshot.get("saleAmount")))
    discount = amount(snapshot.get("discount"))
    supplier_ngn = (sum(amount(line.get("supplierCostNgn")) for line in lines)
                    if lines else amount(snapshot.get("supplierCostNgn")))
    supplier_cfa = supplier_cost_cfa(supplier_ngn, rate)
    supplier_in_currency = supplier_cfa if currency == "CFA" else supplier_ngn

    if currency == "CFA" and snapshot.get("deliveryExpenseCfaOverride") is not None:
        transport_cfa = amount(snapshot.get("deliveryExpenseCfaOverride"))
        transport_ngn = supplier_cost_ngn_from_cfa(transport_cfa, rate)
        transport = transport_cfa
    elif "deliveryExpenseNgn" in snapshot:
        transport_ngn = amount(snapshot.get("deliveryExpenseNgn"))
        transport_cfa = supplier_cost_cfa(transport_ngn, rate)
        transport = transport_cfa if currency == "CFA" else transport_ngn
    else:
        # Old snapshots recorded transport directly in their order currency.
        transport = amount(snapshot.get("deliveryExpense"))
        if currency == "CFA":
            transport_cfa = transport
            transport_ngn = supplier_cost_ngn_from_cfa(transport_cfa, rate)
        else:
            transport_ngn = transport
            transport_cfa = supplier_cost_cfa(transport_ngn, rate)

    calculated_profit = sale - discount - supplier_in_currency - transport
    raw_override = snapshot.get("profitOverride")
    profit_override = (None if raw_override in (None, "")
                       else validated_signed_amount(raw_override))
    net_profit = (profit_override if profit_override is not None
                  else calculated_profit)
    return {
        "saleAmount": sale,
        "discount": discount,
        "supplierCostNgn": supplier_ngn,
        "supplierCostCfa": supplier_cfa,
        "supplierCostInCurrency": supplier_in_currency,
        "deliveryExpense": transport,
        "deliveryExpenseNgn": transport_ngn,
        "deliveryExpenseCfa": transport_cfa,
        "calculatedProfit": calculated_profit,
        "profitOverride": profit_override,
        "profitOverrideActive": profit_override is not None,
        "netProfit": net_profit,
        "netCashProfit": net_profit,
    }


def new_snapshot(total, currency, rate, confirmed_at, *, legacy=False,
                 supplier_cost_ngn=0, supplier_qty=0, supplier_link="",
                 discount=0, cost_source=""):
    """Create a once-only order accounting snapshot.

    New confirmations use the active admin rate. Pre-feature confirmed orders
    use the explicitly marked 0.44 baseline because their historical rate was
    never captured; subsequent rate changes cannot move that baseline.

    ``supplier_cost_ngn`` / ``supplier_qty`` / ``supplier_link`` pre-fill the
    desk from the saved product supplier defaults (see
    :func:`saved_supplier_defaults`); the owner can edit every field on the
    accounting desk afterwards - checkout never accepts cost data from a
    customer.
    """
    currency = normalize_currency(currency) or "NGN"
    cost = amount(supplier_cost_ngn)
    qty = quantity(supplier_qty, 0) if supplier_qty else 0
    unit = 0
    if cost and qty:
        unit = int((Decimal(cost) / Decimal(qty)).quantize(
            Decimal("1"), rounding=ROUND_HALF_UP))
    return {
        "version": 1,
        "currency": currency,
        "confirmedAt": str(confirmed_at or ""),
        "exchangeRate": float(safe_rate(rate)),
        "saleAmount": amount(total),
        # Supplier costs and transport are intentionally editable on the
        # accounting sheet. New multi-product orders materialize one supplier
        # cost and link per item; these aggregate fields remain for compatibility
        # with older records and API clients.
        "supplierCostNgn": cost,
        "supplierUnitPriceNgn": unit,
        "supplierQty": qty,
        "supplierLink": clean_supplier_link(supplier_link),
        # Where that cost came from. A ratio guess is NOT a cost: the profit
        # engine reads this flag and asks for the real figure instead of
        # reporting a margin the shop never earned.
        "supplierCostSource": str(cost_source or "product")[:20],
        "costEstimated": str(cost_source or "") == "ratio",
        "costSuggestedNgn": cost if str(cost_source or "") == "ratio" else 0,
        "discount": amount(discount),
        "discountPercent": float(percent_from_discount(total, discount)),
        # Absent means a legacy deliveryExpense is in the order's currency.
        # New edits add this explicit NGN base field before any CFA conversion.
        "deliveryExpense": 0,
        "notes": "",
        "snapshotSource": "legacy-estimate" if legacy else "confirmation",
    }


def order_payload(order):
    """Decode an order's payload without trusting its incoming type."""
    if isinstance(order, dict):
        raw = order.get("payload")
    else:
        try:
            raw = order["payload"]
        except (KeyError, TypeError, IndexError):
            raw = None
    if isinstance(raw, dict):
        payload = dict(raw)
    else:
        try:
            payload = json.loads(raw or "{}")
        except (TypeError, ValueError):
            payload = {}
    return payload if isinstance(payload, dict) else {}


def order_value(order, key, default=None):
    if isinstance(order, dict):
        return order.get(key, default)
    try:
        return order[key]
    except (KeyError, TypeError, IndexError):
        return default


def _allocate_amount(total, weights):
    """Split a whole amount across lines without losing a unit to rounding."""
    total = amount(total)
    raw = [max(Decimal(0), decimal_value(value, Decimal(0)))
           for value in (weights or [])]
    if not raw:
        return []
    if sum(raw) <= 0:
        raw = [Decimal(1)] * len(raw)
    denominator = sum(raw)
    exact = [Decimal(total) * weight / denominator for weight in raw]
    shares = [int(value) for value in exact]
    remainder = total - sum(shares)
    order = sorted(range(len(exact)),
                   key=lambda index: (exact[index] - shares[index], -index),
                   reverse=True)
    for index in order[:remainder]:
        shares[index] += 1
    return shares


def _order_line_sources(order):
    """Canonical, bounded item list used by the staging/accounting ledger."""
    payload = order_payload(order)
    items = [dict(item) for item in (payload.get("items") or [])
             if isinstance(item, dict)][:LINE_ITEMS_MAX]
    if not items:
        items = [{"name": "Order items", "qty": order_quantity(order)}]
    return items


def _upgrade_discount_snapshot(snapshot, order, payload):
    """Recover the gross sale + discount split on older confirmed orders."""
    try:
        subtotal = amount(payload.get("subtotal"))
        order_total = amount(order_value(order, "total", payload.get("total", 0)))
        source_discount = amount(payload.get("discount"))
    except Exception:
        return snapshot
    if (subtotal > 0 and source_discount > 0
            and amount(snapshot.get("saleAmount")) == order_total
            and amount(snapshot.get("discount")) == 0):
        snapshot["saleAmount"] = subtotal
        snapshot["discount"] = source_discount
        snapshot["discountPercent"] = float(
            percent_from_discount(subtotal, source_discount))
    return snapshot


def line_items_for_order(order, snapshot=None):
    """Return one independently editable accounting line per ordered product.

    Checkout orders already carry a line total in ``items[].price``. Historical
    imports often have only one order total, so that amount is allocated across
    their parsed products by quantity, with the remainder distributed
    deterministically. A legacy aggregate supplier cost is similarly split by
    known per-product supplier defaults when possible, otherwise by quantity.
    """
    snapshot = dict(snapshot or {})
    payload = order_payload(order)
    sources = _order_line_sources(order)
    saved = [line for line in (snapshot.get("lineItems") or [])
             if isinstance(line, dict)]
    saved_by_id = {str(line.get("lineId") or ""): line for line in saved
                   if line.get("lineId")}
    sale_total = amount(snapshot.get("saleAmount", order_value(
        order, "total", payload.get("total", 0))))
    quantities = [quantity(item.get("qty") or item.get("quantity"), 1)
                  for item in sources]

    if saved:
        source_sales = [amount(item.get("price") or item.get("saleAmount")
                               or item.get("lineTotal")) for item in sources]
        sale_weights = source_sales if sum(source_sales) else quantities
        default_sales = (_allocate_amount(sale_total, sale_weights)
                         if sale_total else source_sales)
        default_costs = [saved_supplier_defaults([item]).get("costNgn", 0)
                         for item in sources]
        result = []
        for index, (item, qty) in enumerate(zip(sources, quantities)):
            line_id = f"line-{index + 1:02d}"
            stored = saved_by_id.get(line_id)
            if stored is None and index < len(saved):
                stored = saved[index]
            stored = stored if isinstance(stored, dict) else {}
            sale = amount(stored.get("saleAmount"), default_sales[index])
            cost = amount(stored.get("supplierCostNgn"), default_costs[index])
            # A stored blank/zero cost is not a decision, it is a gap: the
            # moment the owner gives the product a REAL cost, that cost fills
            # the line ("Cost needed" fixer). A ratio guess never does.
            if cost <= 0:
                try:
                    known = supplier_cost_source([item]) in (
                        "product", "watchdog")
                except Exception:
                    known = False
                if known and default_costs[index] > 0:
                    cost = amount(default_costs[index])
            if "supplierCostNgn" not in stored and stored.get("supplierUnitPriceNgn") is not None:
                cost = supplier_total(stored.get("supplierUnitPriceNgn"),
                                      stored.get("supplierQty") or qty)
            link = clean_supplier_link(
                stored.get("supplierLink") or
                ("" if index else snapshot.get("supplierLink")))
            result.append({
                "lineId": line_id,
                "productId": str(item.get("id") or item.get("productId") or ""),
                "name": str(item.get("name") or item.get("id") or "Item")[:200],
                "variant": str(item.get("color") or item.get("variant") or "")[:120],
                "qty": qty,
                "saleAmount": sale,
                "supplierCostNgn": cost,
                "supplierUnitPriceNgn": (int((Decimal(cost) / Decimal(qty)).quantize(
                    Decimal("1"), rounding=ROUND_HALF_UP)) if qty else 0),
                "supplierQty": qty,
                "supplierLink": link,
            })
        return result

    source_sales = [amount(item.get("price") or item.get("saleAmount")
                           or item.get("lineTotal")) for item in sources]
    if sum(source_sales):
        line_sales = (_allocate_amount(sale_total, source_sales)
                      if sale_total else source_sales)
    else:
        line_sales = _allocate_amount(sale_total, quantities)

    defaults = [saved_supplier_defaults([item]) for item in sources]
    default_costs = [amount(row.get("costNgn")) for row in defaults]
    stored_cost = amount(snapshot.get("supplierCostNgn"))
    if stored_cost > 0 and sum(default_costs) != stored_cost:
        cost_weights = default_costs if sum(default_costs) else quantities
        line_costs = _allocate_amount(stored_cost, cost_weights)
    else:
        line_costs = default_costs

    legacy_link = clean_supplier_link(snapshot.get("supplierLink"))
    result = []
    for index, (item, qty) in enumerate(zip(sources, quantities)):
        cost = line_costs[index] if index < len(line_costs) else 0
        link = clean_supplier_link((defaults[index] or {}).get("link"))
        if not link and index == 0:
            link = legacy_link
        result.append({
            "lineId": f"line-{index + 1:02d}",
            "productId": str(item.get("id") or item.get("productId") or ""),
            "name": str(item.get("name") or item.get("id") or "Item")[:200],
            "variant": str(item.get("color") or item.get("variant") or "")[:120],
            "qty": qty,
            "saleAmount": line_sales[index] if index < len(line_sales) else 0,
            "supplierCostNgn": cost,
            "supplierUnitPriceNgn": (int((Decimal(cost) / Decimal(qty)).quantize(
                Decimal("1"), rounding=ROUND_HALF_UP)) if qty else 0),
            "supplierQty": qty,
            "supplierLink": link,
        })
    return result


def apply_line_items(snapshot, order, values):
    """Validate and apply item-by-item sales, supplier costs and links."""
    if not isinstance(values, list) or len(values) > LINE_ITEMS_MAX:
        return None, f"lineItems must contain at most {LINE_ITEMS_MAX} product rows."
    snapshot = dict(snapshot or {})
    baseline = line_items_for_order(order, snapshot)
    by_id = {line["lineId"]: line for line in baseline}
    updated = {line_id: dict(line) for line_id, line in by_id.items()}
    seen = set()
    for raw in values:
        if not isinstance(raw, dict):
            return None, "Each lineItems value must be an object."
        line_id = str(raw.get("lineId") or "").strip()[:40]
        if line_id not in by_id:
            return None, "A product line no longer matches this order. Refresh and retry."
        if line_id in seen:
            return None, "A product line was sent more than once."
        seen.add(line_id)
        line = updated[line_id]
        if "saleAmount" in raw:
            sale = editable_amount(raw.get("saleAmount"))
            if sale is None:
                return None, "Each product selling price must be a non-negative whole amount."
            line["saleAmount"] = sale
        if "supplierCostNgn" in raw:
            cost = editable_amount(raw.get("supplierCostNgn"))
            if cost is None:
                return None, "Each product supplier cost must be a non-negative whole amount."
            line["supplierCostNgn"] = cost
            qty = quantity(line.get("qty"), 1)
            line["supplierUnitPriceNgn"] = int((Decimal(cost) / Decimal(qty)).quantize(
                Decimal("1"), rounding=ROUND_HALF_UP))
        if "supplierLink" in raw:
            line["supplierLink"] = clean_supplier_link(raw.get("supplierLink"))

    lines = [updated[line["lineId"]] for line in baseline]
    snapshot["lineItems"] = lines
    snapshot["saleAmount"] = sum(amount(line.get("saleAmount")) for line in lines)
    snapshot["supplierCostNgn"] = sum(
        amount(line.get("supplierCostNgn")) for line in lines)
    snapshot["supplierQty"] = sum(quantity(line.get("qty"), 1) for line in lines)
    snapshot["supplierUnitPriceNgn"] = (
        int((Decimal(snapshot["supplierCostNgn"]) /
             Decimal(max(1, snapshot["supplierQty"]))).quantize(
                 Decimal("1"), rounding=ROUND_HALF_UP)))
    snapshot["supplierLink"] = next(
        (line.get("supplierLink") for line in lines if line.get("supplierLink")), "")
    snapshot["discountPercent"] = float(percent_from_discount(
        snapshot["saleAmount"], snapshot.get("discount")))
    # Per-line costs typed by the owner are invoices too, not guesses.
    mark_typed_supplier_cost(snapshot)
    return snapshot, ""


def account_block(order, *, current_rate=None, apply_defaults=True):
    """Return a copy of a stored snapshot, or a stable legacy estimate.

    When ``apply_defaults`` is true (the default), blank/zero supplier costs
    are auto-filled from the catalog / watchdog default so Column G is never
    empty for known products. This applies at staging, processing and
    push-time.
    """
    payload = order_payload(order)
    stored = payload.get("accounting")
    if isinstance(stored, dict):
        result = dict(stored)
        result.setdefault("currency", normalize_currency(
            order_value(order, "currency") or payload.get("currency")) or "NGN")
        result.setdefault("confirmedAt", str(
            order_value(order, "updated_at") or order_value(order, "at") or ""))
        result.setdefault("exchangeRate", float(LEGACY_RATE))
        result.setdefault("saleAmount", amount(
            order_value(order, "total", payload.get("total", 0))))
        result.setdefault("supplierCostNgn", 0)
        result.setdefault("supplierUnitPriceNgn", amount(result.get("supplierCostNgn")))
        result.setdefault("supplierQty", order_quantity(order))
        result.setdefault("supplierLink", "")
        result.setdefault("discount", 0)
        result.setdefault("discountPercent", 0.0)
        result.setdefault("deliveryExpense", 0)
        result.setdefault("notes", "")
        result.setdefault("snapshotSource", "legacy-estimate")
        if apply_defaults:
            result = apply_supplier_defaults_to_snapshot(result, order)
        return _upgrade_discount_snapshot(result, order, payload)

    # Before accounting shipped, no rate was recorded on an order. Use a
    # fixed, clearly-labelled baseline instead of re-reading today's setting
    # on every view (which would make old profit totals drift over time).
    currency = normalize_currency(
        order_value(order, "currency") or payload.get("currency")) or "NGN"
    total = order_value(order, "total", payload.get("total", 0))
    at = (order_value(order, "updated_at") or order_value(order, "at")
          or payload.get("at") or "")
    defaults = saved_supplier_defaults(payload.get("items") or [])
    snap = new_snapshot(total, currency, LEGACY_RATE, at, legacy=True,
                        supplier_cost_ngn=defaults.get("costNgn", 0),
                        supplier_qty=defaults.get("qty", 0),
                        supplier_link=defaults.get("link", ""))
    return _upgrade_discount_snapshot(snap, order, payload)


def entry_from_order(order, archived_ids=None):
    """Translate one confirmed order into an order row with itemized costs."""
    payload = order_payload(order)
    snapshot = account_block(order)
    currency = normalize_currency(snapshot.get("currency") or
                                 order_value(order, "currency") or
                                 payload.get("currency")) or "NGN"
    rate = safe_rate(snapshot.get("exchangeRate"))
    lines = line_items_for_order(order, snapshot)
    snapshot["lineItems"] = lines
    figures = entry_figures(snapshot, currency, rate)
    supplier_ngn = figures["supplierCostNgn"]
    supplier_cfa = figures["supplierCostCfa"]
    supplier_in_currency = figures["supplierCostInCurrency"]
    line_qty = sum(quantity(line.get("qty"), 1) for line in lines)
    supplier_qty = sum(quantity(line.get("supplierQty"),
                                quantity(line.get("qty"), 1)) for line in lines)
    supplier_unit = (int((Decimal(supplier_ngn) / Decimal(max(1, supplier_qty))).quantize(
        Decimal("1"), rounding=ROUND_HALF_UP)))
    supplier_link = next((clean_supplier_link(line.get("supplierLink"))
                          for line in lines if line.get("supplierLink")), "")
    customer = payload.get("customer") or {}
    items = [item for item in (payload.get("items") or []) if isinstance(item, dict)]
    item_names = []
    for item in items[:12]:
        name = str(item.get("name") or item.get("id") or "Item").strip()
        qty = quantity(item.get("qty") or item.get("quantity"), 1)
        if name:
            item_names.append(f"{qty}× {name}" if qty else name)
    item_quantity = line_qty or order_quantity(order)
    oid = str(order_value(order, "id") or payload.get("id") or "")
    archived = set(archived_ids or ())
    return {
        "id": oid,
        "date": str(snapshot.get("confirmedAt") or order_value(
            order, "updated_at") or order_value(order, "at") or payload.get("at") or ""),
        "currency": currency,
        "customer": str(customer.get("name") or order_value(order, "customer_name") or "Customer"),
        "location": order_location(order),
        "itemsSummary": ", ".join(item_names),
        "itemQuantity": item_quantity,
        "lineItems": lines,
        "saleAmount": figures["saleAmount"],
        "discount": figures["discount"],
        "discountPercent": float(decimal_value(snapshot.get("discountPercent"), 0)),
        "supplierCostNgn": supplier_ngn,
        "supplierCostCfa": supplier_cfa,
        "supplierUnitPriceNgn": supplier_unit,
        "supplierQty": supplier_qty,
        "supplierLink": supplier_link,
        "deliveryExpense": figures["deliveryExpense"],
        "deliveryExpenseNgn": figures["deliveryExpenseNgn"],
        "deliveryExpenseCfa": figures["deliveryExpenseCfa"],
        "supplierCostInCurrency": supplier_in_currency,
        "calculatedProfit": figures["calculatedProfit"],
        "profitOverride": figures["profitOverride"],
        "profitOverrideActive": figures["profitOverrideActive"],
        "netProfit": figures["netProfit"],
        "netCashProfit": figures["netCashProfit"],
        "exchangeRate": float(rate),
        "notes": str(snapshot.get("notes") or ""),
        "legacySnapshot": snapshot.get("snapshotSource") == "legacy-estimate",
        "deleted": bool(snapshot.get("deletedAt")),
        "archived": oid in archived,
        "deletedAt": snapshot.get("deletedAt") or "",
    }


def allocate_transport(entries, fee):
    """Spread one Batch Transportation Fee across a currency group's rows.

    Used only for the Google Sheet write: the batch itself keeps the single
    figure, and each sheet row carries its share so the sheet's own net-profit
    column (a live formula in the app-created ledgers) agrees with the batch
    total the app shows. Whole units, remainder on the first row, so the shares
    always add back up to the fee exactly.
    """
    rows = [row for row in (entries or []) if isinstance(row, dict)]
    if not rows:
        return {}
    total = amount(fee)
    share, remainder = divmod(total, len(rows))
    result = {}
    for index, row in enumerate(rows):
        oid = str(row.get("id") or "")
        result[oid] = share + (remainder if index == 0 else 0)
    return result


def batch_transport_fee(batch):
    """The batch-level transport fee, or ``None`` when it falls back per-order.

    A blank Batch Transportation Fee box means "use the individual per-order
    transport fees"; an explicit amount (including 0) is one single cost logged
    for the whole batch.
    """
    if not isinstance(batch, dict):
        return None
    return batch.get("batchTransportFee")


def batch_transport(batch):
    """Return ``(amount, mode)`` for one batch's transport cost."""
    totals = batch.get("totals") if isinstance(batch.get("totals"), dict) else {}
    fee = batch_transport_fee(batch)
    if fee is None:
        return amount(totals.get("transportExpense")), "per-order"
    return amount(fee), "batch"


def batch_custom_cost(batch):
    """The owner's extra, itemised cost for one batch (customs, packaging…).

    Stored in the batch's OWN currency. It is a ledger amount, so a loss-making
    entry is still just a positive cost; a negative value reads as 0 (a cost can
    never add money to the batch — a profit correction belongs in
    ``netProfitOverride`` instead).
    """
    if not isinstance(batch, dict):
        return 0
    return amount(batch.get("customCost"))


def batch_net_profit_override(batch):
    """The hand-set net profit for one batch, or ``None`` when not overridden.

    The owner's own correction always wins over the calculator: a batch can be
    re-costed in the app even when the amount entered in Google Sheets has to
    stand as published. Any integer (including a negative one — a batch that
    lost money) is honoured; a blank or an unparsable value means "no override".
    """
    if not isinstance(batch, dict):
        return None
    raw = batch.get("netProfitOverride")
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None
    parsed = decimal_value(raw, None)
    if parsed is None or not parsed.is_finite() or abs(parsed) > AMOUNT_MAX:
        return None
    return int(parsed.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def batch_net_profit(batch):
    """Batch net profit: revenue - discounts - supplier - transport - custom cost.

    A batch the owner corrected by hand answers with her figure instead, and the
    override is reported as ``"manual"`` so the desk, the running bank balance
    and the Sales page all agree about which number is the owner's and which is
    the calculator's.

    The stored ``totals.netCashProfit`` snapshot is used when it already agrees
    with the batch's transport mode and its custom cost; when either was edited
    after the push (the Sales page edits exactly that), the figure is
    recomputed from the same snapshot numbers so a stale total can never swallow
    a cost the owner just added.
    """
    override = batch_net_profit_override(batch)
    if override is not None:
        return override
    if not isinstance(batch, dict):
        return 0
    totals = batch.get("totals") if isinstance(batch.get("totals"), dict) else {}
    transport, _mode = batch_transport(batch)
    custom = batch_custom_cost(batch)
    if amount(totals.get("transportExpense")) == transport:
        net = amount(totals.get("netCashProfit"))
        if custom and totals.get("customCost") is None:
            # The snapshot was archived before this cost line existed, so the
            # stored net has to be reduced by it rather than trusted as-is.
            net -= custom
        return net
    return (amount(totals.get("customerRevenue"))
            - amount(totals.get("discountsTotal"))
            - amount(totals.get("supplierCostInCurrency"))
            - transport - custom)


def batch_profit_source(batch):
    """``"manual"`` / ``"batch-fee"`` / ``"per-order"`` for one batch."""
    if batch_net_profit_override(batch) is not None:
        return "manual"
    return batch_transport(batch)[1]


def batch_totals(entries, currency, batch_transport_fee=None, custom_cost=None):
    """Currency-safe calculator totals for a single-currency batch.

    ``batch_transport_fee`` is the single Batch Transportation Fee for the
    whole batch. When it is ``None`` (the box was left blank) the individual
    per-order transport fees are summed instead. A per-order final-profit
    override supersedes that order's calculated transport share.

    ``custom_cost`` is the owner's extra itemised cost for the batch (customs,
    packaging, a buying trip). It is subtracted from the net exactly like a
    transport fee, and a blank/None leaves the batch's stored figure alone.
    """
    currency = normalize_currency(currency) or "NGN"
    rows = [row for row in (entries or [])
            if isinstance(row, dict) and normalize_currency(row.get("currency")) == currency]
    revenue = sum(amount(row.get("saleAmount")) for row in rows)
    discounts = sum(amount(row.get("discount")) for row in rows)
    supplier_ngn = sum(amount(row.get("supplierCostNgn")) for row in rows)
    supplier_currency = sum(amount(row.get("supplierCostInCurrency")) for row in rows)
    per_order_transport = sum(amount(row.get("deliveryExpense")) for row in rows)
    if batch_transport_fee is None:
        transport = per_order_transport
        transport_shares = [amount(row.get("deliveryExpense")) for row in rows]
    else:
        transport = amount(batch_transport_fee)
        share, remainder = divmod(transport, max(1, len(rows)))
        transport_shares = [share + (remainder if index == 0 else 0)
                            for index in range(len(rows))]
    custom = amount(custom_cost) if custom_cost is not None else 0

    net_profit = 0
    for index, row in enumerate(rows):
        raw_override = row.get("profitOverride")
        override = (None if raw_override is None
                    or (isinstance(raw_override, str) and not raw_override.strip())
                    else validated_signed_amount(raw_override))
        if override is not None:
            # This is a final owner-entered profit for the order; changing the
            # shared transport arrangement does not change that figure.
            net_profit += override
        else:
            net_profit += (amount(row.get("saleAmount"))
                           - amount(row.get("discount"))
                           - amount(row.get("supplierCostInCurrency"))
                           - transport_shares[index])
    net_profit -= custom

    totals = {
        "currency": currency,
        "orderCount": len(rows),
        "customerRevenue": revenue,
        "discountsTotal": discounts,
        "supplierPayableNgn": supplier_ngn,
        "supplierCostInCurrency": supplier_currency,
        "transportExpense": transport,
        "netCashProfit": net_profit,
    }
    if custom:
        # Only present when the owner logged one, exactly like the batch
        # transport fee: an absent key means "no extra cost", and a legacy
        # snapshot written before the field existed stays valid untouched.
        totals["customCost"] = custom
    return totals


# ------------------------------------------- sourcing / pre-order batches
# Owner request 2026-11-16: the accounting desk is organised around the buying
# trips themselves ("Cotonou Batch 1", "Nov Pre-Orders"). A sourcing batch is a
# mutable worksheet, unlike the immutable pushed-to-Google-Sheets archive
# above: it holds the itemised goods bought, the sourcing expenses and the
# transport / waybill fees for one trip, plus the confirmed orders those goods
# were sold on. Total Spent (everything logged in the batch) is compared with
# Total Revenue (the assigned orders' own selling amounts minus discounts), and
# the difference is the batch's Net Profit.
SOURCING_KINDS = ("goods", "sourcing", "transport")
SOURCING_KIND_LABELS = {
    "goods": "Goods bought",
    "sourcing": "Sourcing expense",
    "transport": "Transport / waybill",
}
SOURCING_BATCHES_MAX = 200
SOURCING_COSTS_MAX = 300
SOURCING_LABEL_MAX = 160
SOURCING_NAME_MAX = 100


def normalize_sourcing_kind(value):
    text = str(value or "").strip().lower()
    aliases = {
        "goods": "goods", "good": "goods", "item": "goods", "items": "goods",
        "stock": "goods", "purchase": "goods", "supplier": "goods",
        "sourcing": "sourcing", "expense": "sourcing", "fee": "sourcing",
        "other": "sourcing", "customs": "sourcing", "packaging": "sourcing",
        "transport": "transport", "waybill": "transport", "delivery": "transport",
        "shipping": "transport", "logistics": "transport", "trip": "transport",
    }
    return aliases.get(re.sub(r"[\s_/-]+", "", text), "")


def sourcing_kind_label(kind):
    return SOURCING_KIND_LABELS.get(normalize_sourcing_kind(kind), "Cost")


def new_sourcing_cost(kind, label, value, *, qty=1, at="", cost_id=""):
    """Build one validated batch cost line, or ``None`` when it is invalid.

    ``amount`` is the whole money spent on that line (unit cost × quantity is
    already multiplied by the owner). ``qty`` is kept so the desk can show the
    per-unit price of a goods line; it never changes the amount.
    """
    kind = normalize_sourcing_kind(kind)
    if not kind:
        return None
    total = validated_amount(value)
    if total is None:
        return None
    quantity_value = quantity(qty, 1)
    import secrets as _secrets
    return {
        "id": str(cost_id or ("SRCC-" + _secrets.token_hex(4).upper())),
        "kind": kind,
        "label": str(label or "")[:SOURCING_LABEL_MAX],
        "qty": quantity_value,
        "amount": total,
        "at": str(at or "")[:32],
    }


def clean_sourcing_costs(rows, limit=SOURCING_COSTS_MAX):
    """Keep only well-formed batch cost lines, in the order they were logged."""
    out = []
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        record = new_sourcing_cost(
            row.get("kind"), row.get("label"), row.get("amount"),
            qty=row.get("qty"), at=row.get("at"), cost_id=row.get("id"))
        if record:
            out.append(record)
    return out[:max(1, min(int(limit or SOURCING_COSTS_MAX), SOURCING_COSTS_MAX))]


def new_sourcing_batch(name, currency, *, batch_id="", at="", actor="",
                       notes="", order_ids=None, costs=None):
    """Build one validated sourcing batch document, or ``None``."""
    currency = normalize_currency(currency)
    if not currency:
        return None
    import secrets as _secrets
    ids = []
    for value in order_ids or []:
        text = str(value or "").strip().upper()[:24]
        if text and text not in ids:
            ids.append(text)
    return {
        "id": str(batch_id or ("SRC-" + _secrets.token_hex(5).upper())),
        "name": (str(name or "").strip() or "Sourcing batch")[:SOURCING_NAME_MAX],
        "currency": currency,
        "notes": str(notes or "")[:500],
        "createdAt": str(at or "")[:32],
        "createdBy": str(actor or "")[:120],
        "orderIds": ids,
        "costs": clean_sourcing_costs(costs),
    }


def clean_sourcing_batches(rows, limit=SOURCING_BATCHES_MAX):
    """Sanitise the stored sourcing-batch list (never raises)."""
    out = []
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        batch = new_sourcing_batch(
            row.get("name"), row.get("currency"), batch_id=row.get("id"),
            at=row.get("createdAt"), actor=row.get("createdBy"),
            notes=row.get("notes"), order_ids=row.get("orderIds"),
            costs=row.get("costs"))
        if not batch:
            continue
        for key in ("updatedAt", "updatedBy"):
            if row.get(key):
                batch[key] = str(row.get(key))[:64]
        out.append(batch)
    return out[:max(1, min(int(limit or SOURCING_BATCHES_MAX),
                          SOURCING_BATCHES_MAX))]


def sourcing_batch_totals(batch, entries):
    """Total Spent vs Total Revenue vs Net Profit for one sourcing batch.

    ``entries`` is the list of accounting entries (as returned by
    :func:`entry_from_order`) the desk already has. Only the orders assigned to
    this batch AND matching its ledger currency count, so a stray id can never
    move another currency's money into the batch.

    * Total Spent   — every itemised goods / sourcing / transport line logged.
    * Total Revenue — the assigned orders' selling amounts minus their
      discounts (what the batch actually earned).
    * Net Profit    — Total Revenue − Total Spent.
    """
    batch = batch if isinstance(batch, dict) else {}
    currency = normalize_currency(batch.get("currency")) or "NGN"
    order_ids = {str(value) for value in (batch.get("orderIds") or []) if value}
    costs = clean_sourcing_costs(batch.get("costs"))
    total_spent = sum(amount(row.get("amount")) for row in costs)
    goods = sum(amount(row.get("amount")) for row in costs
                if row.get("kind") == "goods")
    sourcing_costs = sum(amount(row.get("amount")) for row in costs
                         if row.get("kind") == "sourcing")
    transport = sum(amount(row.get("amount")) for row in costs
                    if row.get("kind") == "transport")
    rows = [entry for entry in (entries or [])
            if isinstance(entry, dict)
            and str(entry.get("id")) in order_ids
            and (normalize_currency(entry.get("currency")) or "NGN") == currency]
    revenue = 0
    discounts = 0
    supplier = 0
    order_transport = 0
    missing_cost = 0
    for entry in rows:
        sale = amount(entry.get("saleAmount"))
        discount = amount(entry.get("discount"))
        revenue += sale - discount
        discounts += discount
        supplier += amount(entry.get("supplierCostInCurrency"))
        order_transport += amount(entry.get("deliveryExpense"))
        if not entry.get("profitOverrideActive") and not amount(
                entry.get("supplierCostInCurrency")):
            missing_cost += 1
    return {
        "currency": currency,
        "orderCount": len(rows),
        "costCount": len(costs),
        "totalSpent": total_spent,
        "goodsSpent": goods,
        "sourcingSpent": sourcing_costs,
        "transportSpent": transport,
        "revenue": revenue,
        "discounts": discounts,
        "supplierCosts": supplier,
        "orderTransport": order_transport,
        "netProfit": revenue - total_spent,
        "missingCostOrders": missing_cost,
    }


def sourcing_summary(batches, entries):
    """Per-currency roll-up of every sourcing batch (spent / revenue / profit)."""
    totals = {}
    for batch in clean_sourcing_batches(batches):
        currency = normalize_currency(batch.get("currency")) or "NGN"
        bucket = totals.setdefault(currency, {
            "currency": currency, "batchCount": 0, "totalSpent": 0,
            "revenue": 0, "netProfit": 0,
        })
        row = sourcing_batch_totals(batch, entries)
        bucket["batchCount"] += 1
        bucket["totalSpent"] += row["totalSpent"]
        bucket["revenue"] += row["revenue"]
        bucket["netProfit"] += row["netProfit"]
    return [totals[key] for key in sorted(totals)]


# ------------------------------------------------------- manual expense logger
# The owner records bulk stock purchases (Ankara / perfumes bought ahead of
# sales), personal payouts and bank transfer / withdrawal charges here. Every
# record is a plain dict so the same JSON row pattern that stores accounting
# batches (growth_settings, mirrored to Supabase) stores expenses too.
# The owner's four words first, then the three legacy kinds that already exist
# in stored records. Old rows are never rewritten; they keep counting once.
EXPENSE_KINDS = ("transport", "data", "ads", "other",
                 "purchase", "payout", "fee")
EXPENSE_MAX = 5000


def normalize_expense_kind(value):
    text = str(value or "").strip().lower()
    aliases = {
        # The owner's own four expense words (Money -> Add expense).
        "transport": "transport", "delivery": "transport", "courier": "transport",
        "fuel": "transport", "logistics": "transport", "shipping": "transport",
        "data": "data", "airtime": "data", "internet": "data",
        "ads": "ads", "advert": "ads", "advertising": "ads",
        "marketing": "ads", "promo": "ads",
        "other": "other", "misc": "other", "miscellaneous": "other",
        "supplies": "other", "packaging": "other",
        # Legacy kinds (kept so old records still read correctly).
        "purchase": "purchase", "stock": "purchase", "supplier": "purchase",
        "buy": "purchase", "bulk": "purchase",
        "payout": "payout", "withdrawal": "payout", "withdraw": "payout",
        "personal": "payout", "salary": "payout",
        "fee": "fee", "fees": "fee", "charge": "fee", "charges": "fee",
        "transfer": "fee", "transferfee": "fee", "bank": "fee",
    }
    return aliases.get(re.sub(r"[\s_/-]+", "", text), "")


def expense_kind_label(kind):
    return {"transport": "Transport", "data": "Data",
            "ads": "Ads", "other": "Other",
            "purchase": "Stock purchase (legacy)", "payout": "Payout (legacy)",
            "fee": "Bank fee (legacy)"}.get(normalize_expense_kind(kind), "Expense")


def new_expense(kind, currency, value, *, note="", at="", actor="",
                batch_id="", expense_id=""):
    """Build one validated manual-expense record (or None when invalid)."""
    kind = normalize_expense_kind(kind)
    currency = normalize_currency(currency)
    if not kind or not currency:
        return None
    total = validated_amount(value)
    if total is None or total <= 0 or total > EXPENSE_MAX * 10_000:
        return None
    import secrets as _secrets
    return {
        "id": str(expense_id or ("EXP-" + _secrets.token_hex(5).upper())),
        "kind": kind,
        "currency": currency,
        "amount": total,
        "note": str(note or "")[:300],
        "batchId": str(batch_id or "")[:40],
        "at": str(at or "")[:32],
        "by": str(actor or "")[:120],
    }


def clean_expenses(rows, limit=1000):
    """Keep only well-formed expense records, newest first."""
    out = []
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        record = new_expense(
            row.get("kind"), row.get("currency"), row.get("amount"),
            note=row.get("note"), at=row.get("at"), actor=row.get("by"),
            batch_id=row.get("batchId"), expense_id=row.get("id"))
        if record:
            out.append(record)
    out.sort(key=lambda row: str(row.get("at") or ""), reverse=True)
    return out[:max(1, min(int(limit or 1000), 5000))]


def starting_profit(settings, currency):
    """The Starting Profit / Opening Balance the owner entered for a ledger.

    ``startingBalanceNgn`` is the canonical key; the ``startingProfit*`` and
    ``openingBalance*`` spellings are accepted aliases so the input box on the
    accounting desk can call the figure what the owner calls it.
    """
    settings = settings if isinstance(settings, dict) else {}
    suffix = "Ngn" if normalize_currency(currency) == "NGN" else "Cfa"
    for key in (f"startingBalance{suffix}", f"startingProfit{suffix}",
                f"openingBalance{suffix}"):
        if settings.get(key) not in (None, ""):
            return amount(settings.get(key))
    return 0


def bank_balances(batches, expenses, settings):
    """Live running bank balance for both currencies.

    Current Bank Balance = Starting Profit / Opening Balance + Cumulative
    Sales Net Profit - Manual Expenses - Bank/Transfer Charges. Cumulative
    sales net profit is the sum of every PUSHED batch snapshot (a batch only
    exists once the owner pushed it off the accounting queue), so the balance
    never counts a sale twice and never moves while an order is still staged,
    and each new batch's net profit accumulates on top of the opening balance.
    """
    settings = settings if isinstance(settings, dict) else {}
    result = {}
    for currency in ("NGN", "CFA"):
        starting = starting_profit(settings, currency)
        profit = 0
        for batch in batches or []:
            if not isinstance(batch, dict):
                continue
            if normalize_currency(batch.get("currency")) != currency:
                continue
            # The batch's own profit already honours its transport mode: the
            # single Batch Transportation Fee when one was logged, otherwise
            # the sum of the individual per-order transport fees.
            profit += batch_net_profit(batch)
            # A transfer/withdrawal fee entered at push time is a charge on
            # the batch itself; it is not duplicated in the expense list.
            profit -= amount(batch.get("transferFee"))
        manual = charges = 0
        for expense in expenses or []:
            if not isinstance(expense, dict):
                continue
            if normalize_currency(expense.get("currency")) != currency:
                continue
            if normalize_expense_kind(expense.get("kind")) == "fee":
                charges += amount(expense.get("amount"))
            else:
                manual += amount(expense.get("amount"))
        result[currency] = {
            "currency": currency,
            "startingBalance": starting,
            "startingProfit": starting,
            "openingBalance": starting,
            "salesNetProfit": profit,
            "manualExpenses": manual,
            "bankCharges": charges,
            "balance": starting + profit - manual - charges,
        }
    return result


def batch_in_period(batch, start, end):
    """True when a pushed batch falls inside the inclusive date bounds."""
    day = str((batch or {}).get("pushedAt")
              or (batch or {}).get("createdAt") or "")[:10]
    if not day:
        return start is None and end is None
    try:
        import datetime as _datetime
        when = _datetime.date.fromisoformat(day)
    except ValueError:
        return False
    if start is not None and when < start:
        return False
    if end is not None and when > end:
        return False
    return True


def sales_summary(batches, expenses, currency, period="month", today=None):
    """Period profit analytics over PUSHED batches + unlinked expenses.

    This is the Sales / History page calculator: it reads the immutable batch
    snapshots (never the live order rows) so historical performance stays
    exactly as it was the day the owner pushed each batch. Standalone manual
    expenses recorded in the period are folded in the same way the Google
    ledger folds them: a stock purchase adds to supplier costs, a bank fee
    adds to transport/charges.
    """
    import datetime as _datetime
    import google_sheets as _sheets
    currency = normalize_currency(currency) or "NGN"
    today = today or _datetime.datetime.now(_datetime.timezone.utc).date()
    start, end = _sheets.period_bounds(period, today=today)
    revenue = discounts = supplier = transport = fees = order_count = 0
    custom = pushed_profit = manual_expenses = manual_fees = 0
    # The difference a hand-set net profit makes against what the calculator
    # would have said. Summing it keeps the period card honest about an
    # override without re-deriving every batch's figures a second way.
    manual_delta = 0
    matching = []
    for batch in batches or []:
        if not isinstance(batch, dict):
            continue
        if normalize_currency(batch.get("currency")) != currency:
            continue
        if not batch_in_period(batch, start, end):
            continue
        totals = batch.get("totals") if isinstance(batch.get("totals"), dict) else {}
        revenue += amount(totals.get("customerRevenue"))
        discounts += amount(totals.get("discountsTotal"))
        supplier += amount(totals.get("supplierCostInCurrency"))
        pushed_profit += batch_net_profit(batch)
        # A batch logged with a single Batch Transportation Fee contributes
        # that one figure; a batch without one contributes the sum of its
        # individual per-order transport fees.
        transport += batch_transport(batch)[0]
        custom += batch_custom_cost(batch)
        fees += amount(batch.get("transferFee"))
        order_count += amount(totals.get("orderCount"))
        computed = (amount(totals.get("customerRevenue"))
                    - amount(totals.get("discountsTotal"))
                    - amount(totals.get("supplierCostInCurrency"))
                    - batch_transport(batch)[0] - batch_custom_cost(batch))
        manual_delta += batch_net_profit(batch) - computed
        matching.append(batch)
    for expense in expenses or []:
        if not isinstance(expense, dict):
            continue
        if normalize_currency(expense.get("currency")) != currency:
            continue
        day = str(expense.get("at") or "")[:10]
        if not _sheets._in_filters(_row_date_safe(day), start, end):
            continue
        if normalize_expense_kind(expense.get("kind")) == "fee":
            value = amount(expense.get("amount"))
            transport += value
            manual_fees += value
        else:
            value = amount(expense.get("amount"))
            supplier += value
            manual_expenses += value
    matching.sort(key=lambda row: str(row.get("pushedAt")
                                      or row.get("createdAt") or ""), reverse=True)
    return {
        "currency": currency,
        "period": str(period or "month"),
        "periodStart": start.isoformat() if start else "",
        "periodEnd": end.isoformat() if end else "",
        "revenue": revenue,
        "discounts": discounts,
        "supplierCosts": supplier,
        "transport": transport,
        "customCosts": custom,
        "transferFees": fees,
        "manualAdjustment": manual_delta,
        # Sum the immutable batch figures so both per-order and batch-level
        # manual profit overrides survive display edits; external purchases,
        # bank fees, and transfer fees are deducted separately.
        "netProfit": pushed_profit - manual_expenses - manual_fees - fees,
        "orderCount": order_count,
        "batchCount": len(matching),
        "batches": matching,
    }


def _row_date_safe(value):
    try:
        import datetime as _datetime
        return _datetime.date.fromisoformat(str(value or "")[:10])
    except ValueError:
        return None
