"""All JSON endpoints. Every mutating route is CSRF-protected."""
import csv, io, itertools, json, math, os, datetime, secrets, hashlib, hmac, \
       re, threading, time, gc, tempfile, uuid, urllib.parse
from functools import wraps
from flask import (Blueprint, request, jsonify, session, current_app, make_response,
                   redirect, g, has_request_context)
from config import Config
from campaign_types import (CAMPAIGN_TYPES, BROADCAST_KINDS,
                            broadcast_kind_from, broadcast_kind_options,
                            campaign_type_for_broadcast,
                            campaign_type_from, serialize_campaign)
from db import execute, one, query, audit
import security as sec
import auth as authmod
import storage
import catalog as catalog_mod
import analytics as analytics_mod
import currency as currency_mod
import accounting as accounting_mod
import profit as profit_mod
import delivery
# Imported at module scope so routes can reference it directly (e.g. the
# /admin/needs-attention supplier-warning queue). Historically most call
# sites used inline `from supabase_store import ...`; a lone module-level
# reference (supabase_store.load_supplier_sync_warnings) therefore raised
# NameError and 500'd the whole dashboard. supabase_store imports nothing
# from api, so this is import-cycle safe.
import supabase_store
import task_queue
# Meta Conversions API. Imported at module scope so its task-queue handler is
# registered on every worker that can serve a checkout (see meta_capi.py).
import meta_capi
# Shop-side inventory alerts (variant level). Imported at module scope for the
# same reason: a checkout wakes its task, and the handler must be registered on
# the worker that will run it (see inventory_alerts.py).
import inventory_alerts
# The flexible Deals engine (campaign types, occasions, countdown, storage).
import deals as deals_mod

api = Blueprint("api", __name__, url_prefix="/api")

# A single web dyno is capped at 512 MB. Product videos may be tens of MB and
# Pillow / the HTTP client can hold temporary copies while a file is resized or
# uploaded, so only one request may materialize an upload buffer at a time.
# Werkzeug spools multipart bodies to disk first; this gate protects the later
# in-process byte buffers, without tying up regular storefront requests.
_UPLOAD_BUFFER_SLOT = threading.BoundedSemaphore(1)
_ACCOUNTING_BATCH_LOCK = threading.RLock()


def _upload_memory_guard(fn):
    """Serialize memory-heavy upload handlers and close their temp streams."""
    @wraps(fn)
    def wrapped(*args, **kwargs):
        if request.mimetype != "multipart/form-data":
            return fn(*args, **kwargs)
        _UPLOAD_BUFFER_SLOT.acquire()
        uploads = []
        try:
            # Parse/spool the multipart body only after taking the slot, so
            # concurrent uploads cannot all keep in-memory form fields/files.
            uploads = list(request.files.items(multi=True))
            return fn(*args, **kwargs)
        finally:
            for _key, upload in uploads:
                try:
                    upload.close()
                except Exception:
                    pass
            # Drop Pillow / HTTP / Python temporary objects before the next
            # upload is allowed to allocate its own working buffer. The slot
            # must still be released if a GC callback happens to raise.
            try:
                gc.collect()
            finally:
                _UPLOAD_BUFFER_SLOT.release()
    return wrapped


def _read_upload_buffer(file_storage, max_bytes):
    """Read one bounded multipart file and close its spooled temp stream."""
    try:
        return file_storage.read(int(max_bytes) + 1)
    finally:
        try:
            file_storage.close()
        except Exception:
            pass


# Every /api/* answer is dynamic (live catalogue, stock, orders, settings), so
# none of them may be served from a shared cache: a CDN holding a stale copy
# after an admin save is exactly the "saved product not visible on my phone"
# complaint. Routes that want their own policy set it explicitly; everything
# else lands here with the strict contract (owner directive 2026-10-19: the
# full directive set, so even an HTTP/1.0-only proxy on the path is told to
# ask before reusing).
@api.after_request
def _api_no_store(resp):
    if "Cache-Control" not in resp.headers:
        resp.headers["Cache-Control"] = sec.NO_STORE
    return resp


@api.get("/health")
def api_health():
    """Uncached, public health probe for monitors that require an /api route."""
    import health_checks
    body, status = health_checks.health_report()
    return jsonify(body), status


@api.get("/realtime-config")
def realtime_config():
    """Public, least-privilege credentials for Supabase Realtime only.

    The anon key is designed to be browser-visible; the service-role key is
    never returned. RLS remains the authority for every table operation.
    """
    return jsonify(ok=True, enabled=bool(Config.SUPABASE_URL and Config.SUPABASE_ANON_KEY),
                   url=Config.SUPABASE_URL if Config.SUPABASE_ANON_KEY else "",
                   anonKey=Config.SUPABASE_ANON_KEY or "")


ORDER_ID = re.compile(r"^JA-[A-Z0-9]{4,16}$")

def _ip():
    """The shopper's own address behind Cloudflare/Render (see security)."""
    return sec.client_ip()


# ------------------------------------------------------------------- hot reads
# The catalogue and category menu are requested on every storefront navigation
# and used to rebuild their Supabase-backed lists for every request.  Keep a
# *very short*, process-local response snapshot so a busy shop does not repeat
# the same remote queries for each visitor.  Every local mutation below
# invalidates these entries synchronously; the small TTL is only a safety net
# for writes made by another worker/process (for example, a stock reservation).
#
# Flask's test environment deliberately skips these process-wide caches: tests
# swap scratch files and monkeypatch data sources between cases, while the
# production benefit comes from sharing live Supabase reads between requests.
#
# The TTL is a SAFETY NET only: every product/variant/category write below
# invalidates the entries synchronously, so in the single-worker production
# deployment the next request always rebuilds from the database. The net
# exists purely for a second worker/process that did not see the write
# (e.g. a stock reservation), which is why it is as short as it is:
# anything longer and "I saved it, where is it?" comes back on the phone.
_CATALOG_CACHE_TTL = 5.0
_CATEGORY_CACHE_TTL = 60.0
_catalog_cache_lock = threading.RLock()
_category_cache_lock = threading.RLock()
_catalog_cache = {"expires": 0.0, "snapshot": None}
_category_cache = {"expires": 0.0, "payload": None}
_BEST_SELLER_CACHE_TTL = 300.0
_best_seller_lock = threading.RLock()
_best_seller_cache = {"expires": 0.0, "units": None}


def _cache_enabled():
    return Config.ENV != "testing"


def _invalidate_catalog_cache():
    """Drop every catalogue representation after a product/stock write."""
    with _catalog_cache_lock:
        _catalog_cache["expires"] = 0.0
        _catalog_cache["snapshot"] = None


def _invalidate_category_cache():
    """Drop the public category menu after an admin category save."""
    with _category_cache_lock:
        _category_cache["expires"] = 0.0
        _category_cache["payload"] = None
        _category_cache["source"] = None


def invalidate_catalog_cache():
    """Public invalidator for non-request writers such as the supplier worker."""
    _invalidate_catalog_cache()


def _invalidate_all_catalog_caches():
    """Purge every server-side catalogue representation after ANY admin
    product/variant write.

    A product save changes more than the product list: the category menu
    payload is derived next to the catalogue, and a brand-new product in a
    category nobody had before must appear in the storefront filters on the
    very next request. Purging both entries keeps the /admin dashboard and
    jaurastore.com.ng reading fresh database rows immediately - no TTL, no
    waiting for the next deploy.
    """
    _invalidate_catalog_cache()
    _invalidate_category_cache()


def _etag_response(body, etag, cache_control, *, vary_cookie=False):
    """Build a conditional JSON response from a pre-serialized snapshot."""
    if request.headers.get("If-None-Match") == etag:
        resp = make_response("", 304)
    else:
        resp = make_response(body, 200)
    resp.headers["Content-Type"] = "application/json; charset=utf-8"
    resp.headers["ETag"] = etag
    resp.headers["Cache-Control"] = cache_control
    if vary_cookie:
        resp.headers.add("Vary", "Cookie")
    return resp


# -------------------------------------------------------------- categories
import os as _os
CATEGORIES_FILE = _os.environ.get(
    "CATEGORIES_PATH",
    _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "data", "categories.json"))

PINNED_CATEGORY_IDS = ("household", "perfume", "bags")


def _ordered_categories(categories):
    """The global storefront category order (owner directive, Round 7).

    ``household`` (Household items & kitchen equipment), then ``perfume``,
    then ``bags`` ALWAYS lead, in that exact order, whatever ``order``
    values the stored rows carry - the public list is what the shop grid,
    the homepage sections, the filters, the menus and every other shopper
    surface render, so the owner's order cannot drift between surfaces.
    Every remaining category keeps its existing order (its stored ``order``
    value, ties broken by the order rows arrived in). The Admin desk keeps
    showing the stored order for editing (js/store.js ``normalizeOrder``);
    this pinning lives at the public read, mirrored in js/store.js for the
    cached/fallback list so both paths agree.
    """
    pinned = {cid: index for index, cid in enumerate(PINNED_CATEGORY_IDS)}

    def key(item):
        index, c = item
        cid = str(c.get("id") or "").strip()
        if cid in pinned:
            return (0, pinned[cid], index)
        try:
            order = int(c["order"])
        except (KeyError, TypeError, ValueError):
            order = 0
        return (1, order, index)

    indexed = [(i, dict(c)) for i, c in enumerate(categories or [])]
    return [c for _i, c in sorted(indexed, key=key)]


def _categories_data_uncached():
    """Read categories from Supabase (production), disk (test/dev) or defaults.

    In production there is NO silent local fallback: when the Supabase
    ``categories`` table is unreachable this raises, and the route answers a
    clear 503 instead of serving stale/empty data.
    """
    if Config.ENV != "testing":
        try:
            from supabase_store import enabled as _sb_enabled
            from supabase_store import (load_categories_state, load_categories_table,
                                        load_hard_deleted_category_ids)
            if _sb_enabled():
                rows = load_categories_table()
                details_ok, details_found, details = load_categories_state()
                tombstones = load_hard_deleted_category_ids()
                if tombstones is None:
                    raise RuntimeError("Supabase category tombstone ledger unavailable")
                if not details_ok:
                    raise RuntimeError("Supabase category details unavailable")
                if rows is None and not details_found:
                    raise RuntimeError("Supabase categories unavailable")
                details_by_id = {}
                if details_found:
                    for c in details or []:
                        if isinstance(c, dict) and c.get("id"):
                            cid = str(c["id"]).strip()
                            if cid and cid not in tombstones:
                                details_by_id[cid] = dict(c)
                if rows is not None:
                    # The categories table owns membership; its empty set is
                    # meaningful. The JSON companion enriches those live rows,
                    # but stale detail-only records must never resurrect a
                    # category the owner removed from the table.
                    by_id = {}
                    for row in rows:
                        cid = str(row.get("id") or "").strip()
                        if not cid or cid in tombstones:
                            continue
                        merged = dict(details_by_id.get(cid) or {})
                        for k, v in row.items():
                            if v is not None and v != "":
                                merged[k] = v
                        by_id[cid] = merged
                else:
                    by_id = details_by_id
                if rows is None and not by_id:
                    raise RuntimeError("Supabase categories unavailable")
                return {"categories": list(by_id.values()), "updatedAt": "", "updatedBy": ""}
        except RuntimeError:
            raise
        except Exception as exc:
            raise RuntimeError("Supabase categories unavailable") from exc
    try:
        with open(CATEGORIES_FILE, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, list):
            return {"categories": data, "updatedAt": "", "updatedBy": ""}
        if isinstance(data, dict) and isinstance(data.get("categories"), list):
            return data
    except (OSError, ValueError):
        pass
    return {"categories": [], "updatedAt": "", "updatedBy": ""}


def _categories_cache_key():
    """Identity of the current category source (also keeps monkeypatched tests safe)."""
    key = (Config.ENV, os.path.abspath(CATEGORIES_FILE))
    try:
        import supabase_store as _sb
        return key + (id(_sb.enabled), id(_sb.load_categories_table),
                      id(_sb.load_categories_state))
    except Exception:
        return key


def _categories_data():
    """Read-through cache for the navigation/category list.

    Return copies so a caller which adds a display-only field cannot mutate the
    next request's cache entry.  Holding the lock during a cold fetch prevents
    a burst of page loads from fanning out into identical Supabase queries.
    """
    if not _cache_enabled():
        return _categories_data_uncached()
    now = time.monotonic()
    source = _categories_cache_key()
    with _category_cache_lock:
        cached = _category_cache.get("payload")
        if (cached is not None and _category_cache.get("source") == source
                and now < float(_category_cache.get("expires") or 0)):
            return {**cached, "categories": [dict(c) for c in cached.get("categories") or []]}
        payload = _categories_data_uncached()
        normalized = {**dict(payload or {}),
                      "categories": [dict(c) for c in (payload or {}).get("categories") or []]}
        _category_cache["payload"] = normalized
        _category_cache["source"] = source
        _category_cache["expires"] = time.monotonic() + _CATEGORY_CACHE_TTL
        return {**normalized, "categories": [dict(c) for c in normalized["categories"]]}


def _save_categories(categories, actor=None):
    payload = {
        "categories": categories,
        "updatedAt": _utcnow(),
        "updatedBy": actor or "",
    }
    if Config.ENV != "testing":
        try:
            from supabase_store import enabled as _sb_enabled
            if _sb_enabled():
                from supabase_store import (
                    hard_delete_categories, load_categories_state,
                    load_categories_table, load_hard_deleted_category_ids,
                    restore_categories_table, save_categories, save_categories_table,
                )
                # Both stores are read before either is mutated so a later
                # companion failure can be compensated. The category table is
                # the public index; the JSON row preserves fields that a legacy
                # table may not have (French name, order, hidden flag, image).
                previous_table = load_categories_table()
                if previous_table is None:
                    raise RuntimeError("The current Supabase category table could not be read")
                details_readable, _details_found, previous_details = load_categories_state()
                if not details_readable:
                    raise RuntimeError("The current Supabase category details could not be read")
                previous_details = previous_details or []
                new_ids = {str((cat or {}).get("id") or "").strip()
                           for cat in categories if isinstance(cat, dict)}
                deleted_ids = {
                    str((cat or {}).get("id") or "").strip()
                    for cat in list(previous_table) + list(previous_details)
                    if isinstance(cat, dict)
                } - new_ids
                tombstones = load_hard_deleted_category_ids()
                if tombstones is None:
                    raise RuntimeError("The Supabase category tombstone ledger could not be read")
                if new_ids.intersection(tombstones):
                    raise RuntimeError("A permanently deleted category ID cannot be reused")
                if not save_categories_table(categories, prune=False):
                    # Only the upserts ran; no tombstone has been committed, so
                    # the prior rows can still be restored safely.
                    if not restore_categories_table(previous_table):
                        print("[supabase] category table rollback failed after write error")
                    raise RuntimeError("Supabase categories write failed")
                if not save_categories(categories):
                    table_restored = restore_categories_table(previous_table)
                    details_restored = save_categories(previous_details)
                    if not table_restored or not details_restored:
                        print("[supabase] category rollback incomplete after companion failure")
                    raise RuntimeError("Category details could not be saved; please retry")
                if deleted_ids and not hard_delete_categories(sorted(deleted_ids)):
                    # The delete RPC is atomic: on failure it commits neither
                    # the row deletion nor a tombstone, so compensation remains
                    # possible and the owner can retry without data loss.
                    table_restored = restore_categories_table(previous_table)
                    details_restored = save_categories(previous_details)
                    if not table_restored or not details_restored:
                        print("[supabase] category rollback incomplete after tombstone failure")
                    raise RuntimeError("Category delete/tombstone could not be confirmed")
                _invalidate_category_cache()
                return payload
        except RuntimeError:
            raise
        except Exception as exc:
            raise RuntimeError("Supabase category save unavailable") from exc
    tmp = CATEGORIES_FILE + ".tmp"
    _os.makedirs(_os.path.dirname(CATEGORIES_FILE) or ".", exist_ok=True)
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
    _os.replace(tmp, CATEGORIES_FILE)
    try:
        from supabase_store import save_categories
        save_categories(categories)
    except Exception:
        pass
    _invalidate_category_cache()
    return payload

def _utcnow():
    return datetime.datetime.utcnow().isoformat(timespec="seconds")

# =============================================================== public: misc
@api.get("/csrf")
def csrf():
    return jsonify(ok=True, token=sec.issue_csrf())

@api.get("/config")
def public_config():
    return jsonify(ok=True, csrf=sec.issue_csrf(), env=Config.ENV,
                   lowStockThreshold=Config.LOW_STOCK_THRESHOLD,
                   recaptchaSiteKey=Config.RECAPTCHA_SITE_KEY,
                   # The Meta pixel id is public by design (it is in every
                   # page's HTML anyway); the Conversions API token never is.
                   # An empty value means the storefront loads no pixel at all.
                   metaPixelId=meta_capi.pixel_id())

@api.get("/products")
def products():
    """Compatibility alias for the live public catalogue.

    Older integrations use /api/products while the current storefront uses
    /api/catalog. Both must reflect merged database stock, never the bundled
    seed snapshot. Keep this alias uncached at the HTTP layer for clients that
    cannot revalidate ETags.
    """
    body, _etag = _catalog_response_snapshot()["public"]
    response = make_response(body, 200)
    response.headers["Content-Type"] = "application/json; charset=utf-8"
    response.headers["Cache-Control"] = sec.NO_STORE
    return response

# ============================================================ public: catalog
# Product quantities are shared with the storefront so it can cap quantity
# controls and explain an over-limit request before checkout. Only the exact
# inventory fields below are public; supplier references and internal stock
# aliases remain private. Admin rows continue to carry the canonical fields.
_FORBIDDEN_PUBLIC_KEYS = ("stock", "stock_quantity", "optionStock",
                         "manualStockLock", "manual_stock_lock",
                         "variantStock", "inventory",
                         # Supplier and per-option sourcing/SKU notes are
                         # internal admin reference data, never a shopper's
                         # business. The same holds for supplier COSTS (what
                         # one unit costs the owner, product-level and
                         # per-option) - they must never reach a public row.
                         "supplierId", "supplier_id", "supplierSku", "supplier_sku",
                         "supplierUrl", "supplier_url", "supplierURL",
                         "supplierCost", "supplier_cost",
                         "optionSupplierCost", "optionsSupplierCost",
                         "option_supplier_cost", "options_supplier_cost",
                         "optionSupplierCosts", "option_supplier_costs",
                         "variantSupplierCosts", "variant_supplier_costs",
                         "optionCosts", "option_costs",
                         "optionSupplierSku", "option_supplier_sku",
                         "optionSupplierUrls", "option_supplier_urls",
                         "variantSupplierUrls", "variant_supplier_urls",
                         "optionSku", "option_sku", "optionSkus", "option_skus",
                         "variantSku", "variant_sku", "variantSkus", "variant_skus")


def _has_supplier_reference(value):
    """True for a non-empty supplier URL/SKU without exposing the value."""
    if isinstance(value, dict):
        return any(_has_supplier_reference(item) for item in value.values())
    if isinstance(value, (list, tuple, set)):
        return any(_has_supplier_reference(item) for item in value)
    return bool(str(value or "").strip())


def _supplier_tracked(product):
    """Public-safe signal for showing the supplier-availability notice.

    Supplier URLs and SKUs stay private. The storefront only needs to know
    whether this product is watched so it can show the availability caveat.
    """
    p = product if isinstance(product, dict) else {}
    direct = ("supplierId", "supplier_id", "supplierSku", "supplier_sku",
              "supplierUrl", "supplier_url", "supplierURL")
    options = ("optionSupplierSku", "option_supplier_sku", "optionSupplierUrls",
               "option_supplier_urls", "variantSupplierUrls", "variant_supplier_urls")
    return (any(_has_supplier_reference(p.get(key)) for key in direct)
            or any(_has_supplier_reference(p.get(key)) for key in options))


def _public_product(p):
    out = {k: v for k, v in dict(p or {}).items() if k not in _FORBIDDEN_PUBLIC_KEYS}
    out["supplierTracked"] = _supplier_tracked(p)
    # The owner's hand-set "Out of stock" is a durable decision, not a snapshot
    # of today's quantity. Even if an older mirror/redeploy left units in the
    # row, the storefront must never advertise the product as buyable while the
    # lock exists. This is the same invariant derived_stock_status() enforces.
    try:
        manually_locked = catalog_mod.is_stock_locked(p.get("id"))
    except Exception:
        manually_locked = False
    # A row-level lock (manual_stock_locks_json mirrored into the product) is
    # just as binding as the store-wide lock map, so the serializer honours
    # both before it publishes any quantity.
    try:
        row_locked = bool(catalog_mod._manual_stock_lock(p))
    except Exception:
        row_locked = False
    manual_lock = manually_locked or row_locked
    qty = 0 if manual_lock else catalog_mod.stock_of(p)
    os_map = p.get("optionStock") if isinstance(p, dict) else None
    cleaned = {}
    if isinstance(os_map, dict) and os_map:
        # Variant quantities are authoritative; keep the product total equal
        # to their sum, and publish the exact per-variant remainder so the
        # storefront can strictly cap each selection (and the server can give
        # an accurate "Only N items remaining" message). A durable manual lock
        # is the exception: retain variant names but never expose sellable stock.
        # Null/blank counts are "not counted separately", never a false zero:
        # those keys are simply not published as quantities.
        for k, v in os_map.items():
            if manual_lock:
                cleaned[str(k)] = 0
                continue
            if v is None or (isinstance(v, str) and not v.strip()):
                continue
            try:
                cleaned[str(k)] = max(0, int(str(v).strip()))
            except (TypeError, ValueError):
                continue
        if cleaned:
            out["option_stock_available"] = cleaned
            out["option_stock_status"] = {k: ("in" if v > 0 else "out")
                                          for k, v in cleaned.items()}
            qty = sum(cleaned.values())
    if manual_lock:
        qty = 0
    elif not cleaned:
        # No counted variants on this row: the product columns are the real
        # stored numbers. Read the FIRST column that actually carries a
        # number (an explicit 0 stays 0 - sold out); a null/blank canonical
        # column no longer shadows a real legacy count beside it. When NO
        # column carries a number the piece is untracked, not sold out:
        # publish the storefront sentinel (9999) so it stays buyable while
        # checkout/reservation enforce the canonical columns.
        def _scan_count(row):
            for key in ("stock_quantity", "stock"):
                if key not in row:
                    continue
                raw = row.get(key)
                if raw is None or (isinstance(raw, str) and not raw.strip()):
                    continue
                try:
                    return max(0, int(str(raw).strip()))
                except (TypeError, ValueError):
                    continue
            return None
        scanned = _scan_count(p)
        qty = scanned if scanned is not None else 9999
    out["stock_available"] = qty
    out["stock_status"] = "out" if manual_lock else ("in" if qty > 0 else "out")
    return out


def _invalidate_confirmed_sales_cache():
    """Forget confirmed item volumes after an order is confirmed/reopened."""
    with _best_seller_lock:
        _best_seller_cache["expires"] = 0.0
        _best_seller_cache["units"] = None


def _confirmed_sales_units():
    """Lifetime item quantities from confirmed orders, keyed by product id."""
    now = time.monotonic()
    cache_allowed = Config.ENV != "testing"
    if cache_allowed:
        with _best_seller_lock:
            if (_best_seller_cache.get("units") is not None
                    and now < float(_best_seller_cache.get("expires") or 0)):
                return dict(_best_seller_cache["units"])
    try:
        if catalog_mod._prod_source():
            rows = supabase_store.load_confirmed_orders_for_accounting()
            if rows is None:
                return None
        else:
            rows = [dict(row) for row in query(
                "SELECT id,payload,total,currency,status,at,updated_at,customer_name "
                "FROM orders WHERE status='confirmed'")]
    except Exception as exc:
        print(f"[catalog] confirmed sales volume unavailable: {exc}")
        return None
    volumes = {}
    for order in rows or []:
        if not isinstance(order, dict) and not hasattr(order, "keys"):
            continue
        payload = accounting_mod.order_payload(order)
        for item in payload.get("items") or []:
            if not isinstance(item, dict):
                continue
            product_id = str(item.get("id") or item.get("productId") or
                             item.get("product_id") or "").strip()
            if not product_id:
                continue
            qty = accounting_mod.amount(item.get("qty"), 0)
            if qty:
                volumes[product_id] = volumes.get(product_id, 0) + qty
    if cache_allowed:
        with _best_seller_lock:
            _best_seller_cache["units"] = dict(volumes)
            _best_seller_cache["expires"] = time.monotonic() + _BEST_SELLER_CACHE_TTL
    return volumes


def _apply_confirmed_best_sellers(products, *, limit=8):
    """Derive Bestseller badges from the top lifetime confirmed quantities.

    No spreadsheet or manual badge entry is involved: Pending and declined
    orders never count. A failed order-history read leaves the stored badges
    unchanged rather than falsely clearing them.
    """
    rows = [dict(product) for product in (products or []) if isinstance(product, dict)]
    volumes = _confirmed_sales_units()
    if volumes is None:
        return rows
    aliases = {}
    for product in rows:
        pid = str(product.get("id") or "").strip()
        if pid:
            aliases[pid] = pid
        legacy = str(product.get("legacyId") or "").strip()
        if legacy:
            aliases[legacy] = pid
    canonical = {}
    for product_id, units in volumes.items():
        pid = aliases.get(str(product_id), str(product_id))
        canonical[pid] = canonical.get(pid, 0) + int(units or 0)
    eligible = [product for product in rows
                if product.get("online") is not False
                and canonical.get(str(product.get("id") or ""), 0) > 0]
    eligible.sort(key=lambda product: (
        -canonical.get(str(product.get("id") or ""), 0),
        str(product.get("name") or "").casefold(),
        str(product.get("id") or ""),
    ))
    chosen = {str(product.get("id") or "") for product in eligible[:max(0, int(limit))]}
    for product in rows:
        pid = str(product.get("id") or "")
        best_seller = bool(pid and pid in chosen)
        product["bestSeller"] = best_seller
        # Bestseller is a live sales status. Clear old static seed/manual
        # bestseller flags when a product falls out of the top eight, while
        # leaving unrelated badges such as "new" and "sale" intact.
        if best_seller:
            product["badge"] = "bestseller"
        elif str(product.get("badge") or "").strip().lower() == "bestseller":
            product["badge"] = ""
    return rows


def _catalog_response_snapshot():
    """Return pre-serialized public and admin catalogue responses.

    ``catalog_mod.merged`` can involve multiple Supabase reads and image
    normalization.  Build the full admin list once, derive the public list
    from it, and reuse the resulting response bytes for a short window.  The
    cache is invalidated after every known product/stock write below, so it
    speeds reads without making an admin save wait for a TTL to become live.
    """
    if _cache_enabled():
        with _catalog_cache_lock:
            cached = _catalog_cache.get("snapshot")
            if cached is not None and time.monotonic() < float(_catalog_cache.get("expires") or 0):
                return cached

            all_products = _apply_confirmed_best_sellers(
                catalog_mod.merged(include_hidden=True))
            public_products = [_public_product(p) for p in all_products if p.get("online") is not False]
            try:
                local_meta = catalog_mod.overrides()
            except Exception:
                local_meta = {}
            featured = catalog_mod.homepage_featured(all_products)
            latest_update = max((str(p.get("updated_at") or "") for p in all_products), default="")
            meta = {
                "updatedAt": max(str(local_meta.get("updatedAt") or ""), latest_update,
                                 str(featured.get("updatedAt") or "")),
                "updatedBy": local_meta.get("updatedBy") or "",
                # ``count`` stays the size of the LIVE catalogue (hidden rows
                # included) - the admin portal's counter and the watchdog read
                # it that way. ``publishedCount`` is the number of rows the
                # public answer actually carries; the two differing by more
                # than ``hiddenCount`` is the signal that a row was dropped
                # somewhere between storage and the grid.
                "count": len(all_products),
                "publishedCount": len(public_products),
                "hiddenCount": len(all_products) - len(public_products),
                "homepageFeatured": featured,
            }
            snapshot = {}
            for key, products in (("public", public_products), ("admin", all_products)):
                body = json.dumps({"ok": True, "products": products, "meta": meta,
                                   "homepageFeatured": featured}, ensure_ascii=False,
                                  separators=(",", ":"))
                snapshot[key] = (body, 'W/"' + hashlib.sha256(body.encode("utf-8")).hexdigest()[:28] + '"')
            _catalog_cache["snapshot"] = snapshot
            _catalog_cache["expires"] = time.monotonic() + _CATALOG_CACHE_TTL
            return snapshot

    # Isolated test/dev reads intentionally remain uncached, as they are often
    # backed by a scratch JSON file changed during the same process.
    all_products = _apply_confirmed_best_sellers(
        catalog_mod.merged(include_hidden=True))
    public_products = [_public_product(p) for p in all_products if p.get("online") is not False]
    featured = catalog_mod.homepage_featured(all_products)
    meta = catalog_mod.meta()
    meta["homepageFeatured"] = featured
    meta["publishedCount"] = len(public_products)
    meta["hiddenCount"] = len(all_products) - len(public_products)
    snapshot = {}
    for key, products in (("public", public_products), ("admin", all_products)):
        body = json.dumps({"ok": True, "products": products, "meta": meta,
                           "homepageFeatured": featured}, ensure_ascii=False,
                          separators=(",", ":"))
        snapshot[key] = (body, 'W/"' + hashlib.sha256(body.encode("utf-8")).hexdigest()[:28] + '"')
    return snapshot


@api.get("/catalog")
def catalog():
    """Live catalogue, revalidated on EVERY request.

    Public rows expose only the exact sellable quantity fields emitted by
    ``_public_product``; storage aliases and supplier notes stay private.
    Admin ``?all=1`` remains a private browser response and is varied by
    Cookie, preventing the full product rows from entering a shared cache.

    The response carries ``no-cache, must-revalidate`` with a strong-ish
    ETag: the browser always revalidates (an unchanged catalogue answers
    with a cheap 304), so an admin save is visible on the storefront and
    the /admin dashboard on the NEXT request - never after a 20-second
    disk-cache window. The server-side snapshot is dropped synchronously
    on every product/variant/category write (see
    _invalidate_all_catalog_caches), which is what makes the revalidation
    see the fresh rows.
    """
    admin = bool(authmod.current_admin())
    include_hidden = admin and request.args.get("all") == "1"
    body, etag = _catalog_response_snapshot()["admin" if include_hidden else "public"]

    # The production watchdog opts into bounded pages, which keeps each Render
    # response small and lets it retry only a failed page. The ordinary
    # storefront contract is untouched: without this explicit flag /catalog
    # continues to return every public product.
    if request.args.get("watchdog_page") == "1" and not include_hidden:
        payload = json.loads(body)
        products = payload.get("products") or []
        limit = sec.clean_int(request.args.get("limit"), 50, 1, 50)
        offset = sec.clean_int(request.args.get("offset"), 0, 0, 100_000)
        total = len(products)
        page = products[offset:offset + limit]
        next_offset = offset + len(page)
        payload["products"] = page
        payload["pagination"] = {
            "limit": limit,
            "offset": offset,
            "total": total,
            "nextOffset": next_offset if next_offset < total else None,
            "hasMore": next_offset < total,
        }
        response = jsonify(payload)
        response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
        response.headers.add("Vary", "Cookie")
        return response

    policy = ("private, no-cache, must-revalidate" if include_hidden else
              "private, no-cache, must-revalidate, max-age=0")
    return _etag_response(body, etag, policy, vary_cookie=True)


def _public_payload_rows():
    """The rows the storefront actually receives, as Python dicts.

    Reads the same cached snapshot /api/catalog and /api/products serve, so a
    diagnostic can never disagree with the answer a shopper got.
    """
    body, _etag = _catalog_response_snapshot()["public"]
    try:
        return (json.loads(body) or {}).get("products") or []
    except Exception:
        return []


@api.get("/admin/catalog/audit")
@authmod.require_admin
def admin_catalog_audit():
    """Every stage of the catalogue, counted - so a "missing" product is traceable.

    The owner's recurring report is "I saved it, it is on the order form, it is
    not in the shop". This answers that with data instead of guesswork:

      tableRows      rows the products table returned (None = Supabase unset)
      mergedRows     rows the merge keeps (deleted/archived/fixture removed)
      onlineRows     merged rows the public answer is allowed to publish
      publishedRows  rows /api/catalog and /api/products actually carry
      hiddenRows     online=false rows (deliberately not published)

    ``missingFromPublic`` must always be empty: an online row in the merge that
    the public answer dropped is a serializer bug. The remaining lists are the
    usual, legitimate reasons a product is invisible *within* the grid: no
    category (only reachable from "All products"), no price (renders as "price
    on request"), or the branded placeholder photo.
    """
    table_rows = None
    try:
        import supabase_store
        table_rows = supabase_store.products_table_rows()
    except Exception:
        table_rows = None
    merged_rows = catalog_mod.merged(include_hidden=True)
    public_rows = _public_payload_rows()
    public_ids = {str(p.get("id") or "") for p in public_rows}
    merged_ids = {str(p.get("id") or "") for p in merged_rows}
    online_rows = [p for p in merged_rows if p.get("online") is not False]
    hidden_ids = sorted(str(p.get("id") or "") for p in merged_rows
                        if p.get("online") is False)
    missing = sorted(str(p.get("id") or "") for p in online_rows
                     if str(p.get("id") or "") not in public_ids)
    extra = sorted(pid for pid in public_ids
                   if pid and pid not in merged_ids)
    no_category = sorted(str(p.get("id") or "") for p in public_rows
                         if not str(p.get("category") or "").strip())
    no_price = []
    no_photo = []
    for p in public_rows:
        pid = str(p.get("id") or "")
        try:
            ngn = float(p.get("priceNgn") or 0)
        except (TypeError, ValueError):
            ngn = 0.0
        try:
            cfa = float(p.get("priceCfa") or 0)
        except (TypeError, ValueError):
            cfa = 0.0
        priced_option = False
        try:
            priced_option = any(float(v or 0) > 0
                                for v in (catalog_mod._clean_option_prices(
                                    p.get("optionPrices") or p.get("option_prices")) or {}).values())
        except Exception:
            priced_option = False
        if ngn <= 0 and cfa <= 0 and not priced_option:
            no_price.append(pid)
        if "placeholder" in str(p.get("image") or "").lower():
            no_photo.append(pid)
    # Rows the products table HAS but the published answer does not carry,
    # each with the reason. "It saved, it is not in the shop" needs a name,
    # not a count: this is that list.
    try:
        from supabase_store import load_deleted_ids, load_hard_deleted_ids
        legacy_deleted = {str(x).strip() for x in (load_deleted_ids() or [])}
        hard_deleted = {str(x).strip() for x in (load_hard_deleted_ids() or [])}
    except Exception:
        legacy_deleted, hard_deleted = set(), set()
    dropped = []
    for raw in (table_rows or []):
        pid = str((raw or {}).get("id") or "").strip()
        if not pid or pid in merged_ids:
            continue
        if pid in hard_deleted:
            reason = "permanently deleted (deleted_products ledger)"
        elif pid in legacy_deleted:
            reason = "still on the durable deleted list"
        elif catalog_mod.is_test_fixture(raw):
            reason = "test fixture"
        elif catalog_mod.is_permanently_removed(raw):
            reason = "permanently removed"
        elif catalog_mod.is_deleted_product(raw):
            reason = "delete/archive flag on the row"
        else:
            reason = "folded into another row by dedupe (same name + slug/sku)"
        dropped.append({"id": pid, "reason": reason})

    limit = sec.clean_int(request.args.get("limit"), 50, 1, 500)
    body = {
        "ok": True,
        "notPublished": dropped[:limit],
        "counts": {
            "tableRows": len(table_rows) if table_rows is not None else None,
            "mergedRows": len(merged_rows),
            "onlineRows": len(online_rows),
            "publishedRows": len(public_rows),
            "hiddenRows": len(hidden_ids),
        },
        "missingFromPublic": missing[:limit],
        "unexpectedInPublic": extra[:limit],
        "noCategory": no_category[:limit],
        "noPrice": no_price[:limit],
        "placeholderPhoto": no_photo[:limit],
        "hidden": hidden_ids[:limit],
    }
    if request.args.get("ids") == "1":
        body["publishedIds"] = [str(p.get("id") or "") for p in public_rows]
    return jsonify(body)


def _featured_group_payload(group, public=True):
    products = group.get("products") or []
    if public:
        products = [_public_product(p) for p in products]
    return {
        "category": group.get("category") or "",
        "productIds": [str(x) for x in (group.get("productIds") or []) if str(x or "")],
        "products": products,
        "custom": bool(group.get("custom")),
    }


@api.get("/homepage-featured")
@api.get("/featured-products")
def homepage_featured():
    """Homepage Featured Products settings resolved into storefront groups."""
    products = catalog_mod.merged()
    groups = catalog_mod.homepage_featured_groups(products)
    featured = catalog_mod.homepage_featured(products)
    return jsonify(ok=True, featured=featured, featured_products=featured.get("featured_products", []),
                   groups=[_featured_group_payload(g, public=True) for g in groups])


@api.get("/admin/homepage-featured")
@api.get("/admin/featured-products")
@authmod.require_admin
def admin_homepage_featured():
    products = catalog_mod.merged(include_hidden=True)
    groups = catalog_mod.homepage_featured_groups(products)
    featured = catalog_mod.homepage_featured(products)
    return jsonify(ok=True, featured=featured, featured_products=featured.get("featured_products", []),
                   groups=[_featured_group_payload(g, public=False) for g in groups])


@api.post("/featured-products")
@api.post("/admin/homepage-featured")
@api.post("/admin/featured-products")
@authmod.require_admin
@sec.require_csrf
def admin_homepage_featured_save():
    d = request.get_json(silent=True)
    if isinstance(d, list):
        raw = d
    elif isinstance(d, dict):
        raw = None
        for key in ("featured_products", "featuredProducts", "product_ids",
                    "productIds", "ids", "products"):
            if isinstance(d.get(key), list):
                raw = d.get(key)
                break
        if raw is None:
            raw = d.get("categories") if isinstance(d.get("categories"), dict) else d.get("featured")
            if isinstance(raw, dict) and isinstance(raw.get("categories"), dict) and not isinstance(raw.get("featured_products"), list):
                raw = raw.get("categories")
            if raw is None:
                raw = d
    else:
        raw = {}
    saved = catalog_mod.save_homepage_featured(raw, authmod.current_admin())
    if saved is None:
        return jsonify(ok=False, error="Homepage featured products could not be saved. No changes were made."), 503
    audit(authmod.current_admin(), "homepage_featured.save", json.dumps(saved.get("featured_products") or [])[:300], _ip())
    try:
        from supabase_store import invalidate_read_cache
        invalidate_read_cache()
    except Exception:
        pass
    _invalidate_all_catalog_caches()
    products = catalog_mod.merged(include_hidden=True)
    groups = catalog_mod.homepage_featured_groups(products)
    return jsonify(ok=True,
                   message="Homepage featured products updated!",
                   featured=saved,
                   featured_products=saved.get("featured_products", []),
                   groups=[_featured_group_payload(g, public=False) for g in groups])

# ==================================================================== deals
# deals.py is the single source of truth for both payloads. The public page
# receives only active catalogue bulk/percentage offers; the campaign manager
# remains an owner workspace and never becomes public Deals content.
def _deals_public_products():
    """The live public catalogue scanned for product-specific offer rules."""
    try:
        return [{k: v for k, v in dict(p or {}).items()
                 if k in ("id", "name", "online", "hidden", "featured", "badge",
                          "bulkQty", "bulkPercent", "variants", "optionsStock",
                          "option_stock_available",
                          # Round 7 first-paint fields: the public Deals page
                          # can paint a bulk row from the deals payload alone
                          # (photo/price/stock) instead of flashing its empty
                          # state while the product catalogue is still landing.
                          # All of these already ship on the public catalogue.
                          "image", "images", "priceNgn", "priceCfa", "slug",
                          "stock_available", "stock")}
                for p in catalog_mod.merged()]
    except Exception:
        return []


@api.get("/deals")
def deals_public():
    """Active catalogue bulk/percentage discounts for the public Deals page."""
    try:
        payload = deals_mod.public_payload(_deals_public_products())
    except Exception as exc:
        print(f"[deals] public payload failed: {exc}")
        payload = {"ok": False, "activeCount": 0, "campaigns": [],
                   "empty": {"title": "No active discounts",
                             "message": deals_mod.EMPTY_COPY,
                             "ctaLabel": "Browse All Products",
                             "ctaHref": "shop.html"},
                   "bulk": {"heading": "Bulk Discounts", "autoCount": 0, "items": []}}
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    etag = 'W/"' + hashlib.sha256(body.encode("utf-8")).hexdigest()[:28] + '"'
    return _etag_response(body, etag, sec.NO_STORE)


@api.get("/admin/deals")
@authmod.require_admin
def admin_deals():
    """Every campaign, live or not, plus the composer's presets."""
    return jsonify(deals_mod.admin_payload(_deals_public_products()))


@api.post("/admin/deals")
@api.post("/admin/deals/save")
@authmod.require_admin
@sec.require_csrf
def admin_deals_save():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(ok=False, error="A campaign object is required."), 400
    if isinstance(data.get("campaign"), dict):
        data = data["campaign"]
    try:
        saved = deals_mod.save_campaign(data, authmod.current_admin())
    except ValueError as exc:
        return jsonify(ok=False, error=str(exc)), 400
    except Exception as exc:
        print(f"[deals] save failed: {exc}")
        return jsonify(ok=False,
                       error="The campaign could not be saved. Please try again."), 503
    return jsonify(ok=True, campaign=saved,
                   message="Campaign saved.",
                   **{k: v for k, v in deals_mod.admin_payload(
                       _deals_public_products()).items() if k != "ok"})


@api.post("/admin/deals/bulk")
@authmod.require_admin
@sec.require_csrf
def admin_deals_bulk_override():
    """Pin / exclude / relabel ONE auto-scanned bulk product.

    The scan itself stays automatic: this only adjusts how the product is
    presented on /deals. `{id: "", reset: true}` is not needed - posting a
    row with pinned/excluded false and a blank label clears the override.
    """
    data = request.get_json(silent=True) or {}
    product_id = str(data.get("id") or "").strip()
    if not product_id:
        return jsonify(ok=False, error="A product id is required."), 400
    patch = {k: data[k] for k in ("pinned", "excluded", "label") if k in data}
    try:
        row = deals_mod.save_bulk_override(product_id, patch, authmod.current_admin())
    except ValueError as exc:
        return jsonify(ok=False, error=str(exc)), 400
    except Exception as exc:                  # pragma: no cover - defensive
        print(f"[deals] bulk override failed: {exc}")
        return jsonify(ok=False, error="Could not save that override."), 500
    payload = deals_mod.admin_payload(_deals_public_products())
    return jsonify(ok=True, override=row, message="Bulk listing updated.",
                   **{k: v for k, v in payload.items() if k != "ok"})


@api.post("/admin/deals/delete")
@authmod.require_admin
@sec.require_csrf
def admin_deals_delete():
    data = request.get_json(silent=True) or {}
    campaign_id = data.get("id") if isinstance(data, dict) else ""
    try:
        removed = deals_mod.delete_campaign(campaign_id, authmod.current_admin())
    except Exception as exc:
        print(f"[deals] delete failed: {exc}")
        return jsonify(ok=False, error="The campaign could not be removed."), 503
    if not removed:
        return jsonify(ok=False, error="That campaign no longer exists."), 404
    return jsonify(ok=True, message="Campaign removed.",
                   **{k: v for k, v in deals_mod.admin_payload(
                       _deals_public_products()).items() if k != "ok"})


# ========================================================== public: categories
@api.get("/categories")
def categories_public():
    """The category list used by the shop, filters and admin manager."""
    try:
        payload = {"ok": True,
                   "categories": _ordered_categories(_categories_data().get("categories") or [])}
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        etag = 'W/"' + hashlib.sha256(body.encode("utf-8")).hexdigest()[:28] + '"'
        # Categories used to ship "public, max-age=60, s-maxage=60,
        # stale-while-revalidate=120": a phone (or Render's edge) could be
        # handed a menu up to THREE MINUTES old without asking the origin, which
        # is why a freshly uploaded category image looked like it had vanished
        # and a renamed category came back later on its own. The category list
        # is small, so it is cheaper to always fetch it than to explain the
        # staleness: no-store, with the ETag kept so a proxy that ignores
        # no-store still gets a 304 instead of a re-download. The in-process
        # read-through cache below is what protects the database, and an admin
        # save clears it immediately (_invalidate_category_cache).
        return _etag_response(body, etag, sec.NO_STORE)
    except Exception as exc:
        print(f"[supabase] categories serve failed: {exc}")
        return jsonify(ok=False, error="Categories are temporarily unavailable. Please refresh in a moment."), 503


@api.put("/admin/categories")
@authmod.require_admin
@sec.require_csrf
def categories_admin_set():
    """Save the category table server-side (data/categories.json)."""
    d = request.get_json(silent=True) or {}
    cats = d.get("categories")
    if not isinstance(cats, list):
        return jsonify(ok=False, error="Send {categories: [...]}."), 400
    clean = []
    seen = set()
    for index, c in enumerate(cats):
        if not isinstance(c, dict):
            continue
        cid = sec.clean(c.get("id"), 40)
        name = sec.clean(c.get("name"), 120)
        if not cid or not name or cid in seen:
            continue
        seen.add(cid)
        clean.append({
            "id": cid,
            "name": name,
            "nameFr": sec.clean(c.get("nameFr"), 120),
            "image": sec.safe_url(c.get("image_url") or c.get("image") or ""),
            "image_url": sec.safe_url(c.get("image_url") or c.get("image") or ""),
            "hidden": bool(c.get("hidden")),
            "order": sec.clean_int(c.get("order"), index, 0, 10**9),
        })
    try:
        payload = _save_categories(clean, authmod.current_admin())
    except Exception as exc:
        print(f"[supabase] categories save failed: {exc}")
        reason = str(exc or "")
        if "permanently deleted category ID" in reason:
            return jsonify(ok=False, error=(
                "That category ID was permanently deleted and cannot be reused. "
                "Choose a new category ID.")), 409
        if "tombstone" in reason.lower() or "hard-delete" in reason.lower():
            return jsonify(ok=False, error=(
                "Supabase category deletion is not ready. Apply schema section 21 "
                "and retry; no category deletion was confirmed.")), 503
        return jsonify(ok=False, error="Could not confirm all category details in Supabase. Please retry the save."), 503
    audit(authmod.current_admin(), "categories.update", f"saved={len(clean)}", _ip())
    return jsonify(ok=True, count=len(clean), **payload)


# ========================================================== public: analytics
@api.post("/track")
@sec.require_csrf
def track():
    """Record page views + engagement. Batched, rate limited, no PII stored."""
    d = request.get_json(silent=True) or {}
    items = d.get("events")
    if not isinstance(items, list):
        items = [d]
    items = [i for i in items if isinstance(i, dict)][:40]
    if not items:
        return jsonify(ok=False, error="nothing to record"), 400
    vid, is_new = analytics_mod.visitor_id()
    # keyed per visitor, not per IP: whole mobile networks share one address
    limited = sec.guard("track", limit=400, window=300, key_extra=vid)
    if limited: return limited
    stored = analytics_mod.record(items, vid, is_new)
    resp = make_response(jsonify(ok=True, recorded=stored))
    return analytics_mod.stamp_cookie(resp, vid)


META_EVENT_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{8,120}$")


def _meta_source_url(raw):
    """The page a browsing event happened on, restricted to this shop.

    Meta stores the URL as-is, so an arbitrary third-party value (or a
    ``javascript:`` string from a hand-crafted POST) must never be forwarded.
    An origin-relative path is resolved against the shop's own origin.
    """
    text = sec.clean(raw, 800, allow_newlines=False)
    if not text:
        return ""
    base = str(Config.SITE_ORIGIN or "").rstrip("/")
    if text.startswith("/") and not text.startswith("//"):
        return (base + text) if base else ""
    try:
        host = urllib.parse.urlsplit(text).hostname or ""
    except Exception:
        return ""
    allowed = {"jaurastore.com.ng", "www.jaurastore.com.ng"}
    try:
        from flask import has_request_context
        if has_request_context():
            allowed.add((request.host or "").split(":")[0].lower())
    except Exception:
        pass
    if base:
        try:
            allowed.add(urllib.parse.urlsplit(base).hostname or "")
        except Exception:
            pass
    return text if host.lower() in {a for a in allowed if a} else ""


def _meta_contents(raw):
    """Validated ``contents`` for a browsing event (max 12 lines)."""
    lines = raw if isinstance(raw, list) else []
    contents, ids, total, num = [], [], 0.0, 0
    for line in lines[:12]:
        if not isinstance(line, dict):
            continue
        pid = sec.clean(line.get("id"), 80, allow_newlines=False)
        if not pid:
            continue
        try:
            qty = int(line.get("quantity") or line.get("qty") or 1)
        except (TypeError, ValueError):
            qty = 1
        qty = max(1, min(1000, qty))
        price = meta_capi.normalize_number(line.get("item_price") or line.get("price"))
        if price > 10 ** 9:
            price = 0.0
        contents.append({"id": pid, "quantity": qty, "item_price": price})
        ids.append(pid)
        total += price * qty
        num += qty
    return contents, ids, round(total, 2), num


@api.post("/meta/event")
@sec.require_csrf
def meta_event():
    """Browser-originated Meta standard events, delivered from the server.

    The storefront fires the pixel AND posts the same ``eventId`` here, so the
    server-side copy reaches Meta even when the pixel is blocked, and Meta
    deduplicates the pair. Only browsing events are accepted: ``Purchase`` is
    written exclusively by ``create_order`` from the order the server itself
    stored, so a scripted POST can never invent a sale.

    Always answers 200 within milliseconds: the event is written to the
    durable outbox and sent by the task-queue worker, never in this request.
    """
    d = request.get_json(silent=True) or {}
    if not isinstance(d, dict):
        d = {}
    name = sec.clean(d.get("name") or d.get("eventName"), 40, allow_newlines=False)
    if name not in meta_capi.CLIENT_EVENTS:
        return jsonify(ok=False, error="Unsupported event."), 400
    vid, is_new = analytics_mod.visitor_id()
    limited = sec.guard("meta-event", limit=300, window=300, key_extra=vid)
    if limited:
        return limited
    event_id = sec.clean(d.get("eventId"), 120, allow_newlines=False)
    if not META_EVENT_ID_RE.match(event_id or ""):
        event_id = meta_capi.event_id("px")
    params = d.get("params") if isinstance(d.get("params"), dict) else {}
    contents, content_ids, value, num_items = _meta_contents(params.get("contents"))
    if not value:
        value = min(10 ** 9, meta_capi.normalize_number(params.get("value")))
    currency = meta_capi.currency_code(params.get("currency"))
    custom = {
        "content_type": "product",
        "content_ids": content_ids,
        "contents": contents,
        # An empty value/currency pair is invalid metadata for Meta; the key is
        # only sent when there is a real number behind it.
        "num_items": num_items,
    }
    if value:
        custom["value"] = value
        custom["currency"] = currency
    content_name = sec.clean(params.get("contentName") or params.get("name"), 200,
                             allow_newlines=False)
    if content_name:
        custom["content_name"] = content_name
    user = meta_capi.build_user_data(
        customer=meta_capi.current_customer(),
        request_meta={"email": sec.clean_email(d.get("email")),
                      "phone": sec.clean(d.get("phone"), 40, allow_newlines=False)},
        external_id=vid)
    result = meta_capi.track(name, custom, user,
                             _meta_source_url(d.get("eventSourceUrl")
                                              or request.headers.get("Referer")),
                             dedupe_id=event_id)
    resp = make_response(jsonify(ok=True, eventId=event_id,
                                 queued=bool(result.get("queued")),
                                 duplicate=bool(result.get("duplicate"))))
    # The visitor cookie is the external_id used above; stamp it so the NEXT
    # event matches the same person even on a first visit.
    return analytics_mod.stamp_cookie(resp, vid)


@api.post("/search-log")
@sec.require_csrf
def search_log():
    """Record what a customer typed into the shop search box.

    Stored permanently (within the analytics retention window) and mirrored
    to Supabase, so the owner can see the demand the catalogue is not
    answering. Bots are dropped by analytics.record_search; no personal
    data beyond the anonymous visitor cookie is kept.
    """
    d = request.get_json(silent=True) or {}
    q = sec.clean(d.get("q"), 120, allow_newlines=False)
    if not q.strip():
        return jsonify(ok=False, error="nothing to record"), 400
    vid, _is_new = analytics_mod.visitor_id()
    limited = sec.guard("search_log", limit=120, window=300, key_extra=vid)
    if limited:
        return limited
    stored = analytics_mod.record_search(
        q, results=d.get("results"), category=d.get("category"),
        vid=vid, sid=sec.clean(d.get("sid"), 48))
    resp = make_response(jsonify(ok=True, recorded=bool(stored)))
    return analytics_mod.stamp_cookie(resp, vid)


@api.get("/most-viewed")
def most_viewed():
    limit = sec.clean_int(request.args.get("limit"), 8, 1, 48)
    rows = query(
        "SELECT product_id productId, MAX(product_name) name, "
        "SUM(CASE WHEN type='view' THEN 1 ELSE 0 END) views, "
        "SUM(CASE WHEN type='cart' THEN 1 ELSE 0 END) carts "
        "FROM events WHERE product_id != '' GROUP BY product_id "
        "ORDER BY (views + carts*3) DESC LIMIT ?", (limit,))
    return jsonify(ok=True, items=[dict(r) for r in rows])

# ======================================================== public: engagement
@api.post("/views")
def track_view():
    pid = sec.clean(request.json.get("productId") if request.is_json else request.form.get("productId"), 64)
    if not pid:
        return jsonify(ok=False, error="productId required"), 400
    execute("INSERT INTO product_views (product_id, views, updated_at) VALUES (?,1,?) "
            "ON CONFLICT(product_id) DO UPDATE SET views=views+1, updated_at=excluded.updated_at",
            (pid, datetime.datetime.utcnow().isoformat(timespec="seconds")))
    return jsonify(ok=True)

def _legacy_variant_rows():
    """The old per-variant store: labels and low-stock thresholds only.

    Quantities in it are NOT truth - checkout guards and decrements the
    product row (stock/stock_quantity + optionStock), so a qty here can only
    drift. Kept because it carries the admin's labels and thresholds.
    Returns a {(product_id, variant_key): row} map, or None when the
    production read failed (callers surface a 503, never stale numbers)."""
    rows = None
    if catalog_mod._prod_source():
        from supabase_store import load_variant_stock_strict
        rows = load_variant_stock_strict()
    else:
        rows = [dict(r) for r in query(
            "SELECT product_id, variant_key, variant_label, qty, low_threshold FROM variant_stock")]
    if rows is None:
        return None
    out = {}
    for r in rows or []:
        try:
            out[(str(r.get("product_id") or ""), str(r.get("variant_key") or "__default__"))] = dict(r)
        except Exception:
            continue
    return out


def _merged_products_cached():
    """`catalog.merged(include_hidden=True)` memoised for the current request.

    The Admin dashboard asks for stock rows AND for the product names behind
    them in the same request; each of those used to fetch (and normalise) the
    whole catalogue, so a Supabase-backed shop paid for the same network read
    twice on every 30-second refresh. Outside a request the plain call is
    returned, unchanged.
    """
    if has_request_context():
        cached = getattr(g, "_merged_products", None)
        if cached is None:
            cached = catalog_mod.merged(include_hidden=True)
            try:
                g._merged_products = cached
            except Exception:
                pass
        return cached
    return catalog_mod.merged(include_hidden=True)


def _stock_rows_for_read():
    """One row per product-variant, derived from the catalogue rows.

    This is the SAME store checkout guards and decrements (products.stock /
    stock_quantity / optionStock), so the stock view can never disagree with
    what a shopper is allowed to order - the old separate variant_stock copy
    could show 10 while the product row still had 24 sellable units. The
    legacy store contributes only labels and low-stock thresholds.

    Returns None when the underlying read failed (callers 503 - honest
    unavailability beats confidently stale numbers)."""
    legacy = _legacy_variant_rows()
    if legacy is None:
        return None
    if catalog_mod._prod_source():
        # merged() silently falls back to the seed when Supabase is down;
        # a stock view built from that fallback would be fiction. Probe the
        # live table first and fail honestly.
        if catalog_mod._supabase_products() is None:
            return None
    try:
        products = _merged_products_cached()
    except Exception:
        return None
    rows = []
    for p in products or []:
        pid = str(p.get("id") or "")
        if not pid:
            continue
        manual_out = (catalog_mod._manual_stock_lock(p)
                      or catalog_mod.is_stock_locked(pid))
        os_map = p.get("optionStock") if isinstance(p.get("optionStock"), dict) else None
        if os_map:
            for key, val in (os_map or {}).items():
                old = legacy.get((pid, str(key)), {})
                try:
                    qty = int(val or 0)
                except (TypeError, ValueError):
                    qty = 0
                rows.append({"product_id": pid, "variant_key": str(key),
                             "variant_label": old.get("variant_label") or str(key),
                             "qty": max(0, qty), "manual_out": manual_out,
                             "low_threshold": int(old.get("low_threshold")
                                                  or Config.LOW_STOCK_THRESHOLD)})
        else:
            old = legacy.get((pid, "__default__"), {})
            rows.append({"product_id": pid, "variant_key": "__default__",
                         "variant_label": old.get("variant_label") or "Default",
                         "qty": max(0, catalog_mod.stock_of(p)),
                         "manual_out": manual_out,
                         "low_threshold": int(old.get("low_threshold")
                                              or Config.LOW_STOCK_THRESHOLD)})
    return rows


@api.get("/stock")
def stock():
    rows = _stock_rows_for_read()
    if rows is None:
        return jsonify(ok=False, error="Stock is temporarily unavailable."), 503
    admin = bool(authmod.current_admin())
    out = {}
    for r in rows:
        item = {
            "variant": r["variant_key"], "label": r["variant_label"],
            "state": ("out" if r.get("manual_out") or r["qty"] <= 0
                      else ("low" if r["qty"] <= r["low_threshold"] else "in")),
        }
        if admin:
            item["qty"] = r["qty"]
            item["lowThreshold"] = r["low_threshold"]
        out.setdefault(r["product_id"], []).append(item)
    body = {"ok": True, "stock": out}
    if admin:
        body["lowStockThreshold"] = Config.LOW_STOCK_THRESHOLD
    return jsonify(body)

@api.get("/activity")
def activity():
    since = sec.clean_int(request.args.get("since"), 0, 0)
    limit = sec.clean_int(request.args.get("limit"), 12, 1, 50)
    rows = query("SELECT id, kind, product_id, product_name, city, qty, at FROM activity_events "
                 "WHERE id > ? ORDER BY id DESC LIMIT ?", (since, limit))
    return jsonify(ok=True, events=[dict(r) for r in rows])

@api.post("/activity")
def log_activity():
    d = request.get_json(silent=True) or {}
    kind = sec.clean(d.get("kind"), 24)
    if kind not in ("cart", "purchase", "view"):
        return jsonify(ok=False, error="bad kind"), 400
    pid = sec.clean(d.get("productId"), 64)
    name = sec.clean(d.get("productName"), 160)
    city = sec.clean(d.get("city"), 60)
    qty = sec.clean_int(d.get("qty"), 1, 1, 99)
    if not pid:
        return jsonify(ok=False, error="productId required"), 400
    cur = execute("INSERT INTO activity_events (kind, product_id, product_name, city, qty) VALUES (?,?,?,?,?)",
                  (kind, pid, name, city, qty))
    return jsonify(ok=True, id=cur.lastrowid)

CUSTOMER_FIELDS = ("firstName", "lastName", "name", "phone", "email", "country",
                   "city", "zone", "address", "note")
STATUSES = ("pending", "confirmed", "declined")
INVALID_RECEIPT_NOTICE = "Order declined: Invalid payment image uploaded"
RECEIPT_UPLOAD_FAILED_MESSAGE = "Receipt upload failed. Please try choosing the photo again."
PENDING_BALANCE_NOTICE = ("You have a pending balance. Please contact us on WhatsApp "
                          "to balance up your payment before your order is confirmed.")


@api.post("/uploads/proof")
@sec.require_csrf
@_upload_memory_guard
def upload_proof():
    """Store a payment screenshot. Anyone may call it (a customer has no
    account), so it is size capped, magic-byte checked and rate limited."""
    limited = sec.guard("upload", limit=12, window=600)
    if limited: return limited
    f = request.files.get("file") or request.files.get("proof")
    if not f:
        return jsonify(ok=False, error="No file received."), 400
    data = _read_upload_buffer(f, storage.MAX_RECEIPT_BYTES)
    ok, msg, _ext = storage.validate_upload(data, f.filename or "", allow_pdf=True,
                                            max_bytes=storage.MAX_RECEIPT_BYTES)
    if not ok:
        return jsonify(ok=False, error=msg), 400
    ok, msg, url = storage.save_image(data, "proofs", f.filename or "",
                                      allow_pdf=True,
                                      max_bytes=storage.MAX_RECEIPT_BYTES)
    data = b""
    if not ok:
        return jsonify(ok=False, error=msg), 500
    return jsonify(ok=True, url=url)


def _receipt_upload_error(status=422):
    return jsonify(ok=False, error=RECEIPT_UPLOAD_FAILED_MESSAGE,
                   code="receipt_upload_failed", field="proof"), status


def _order_receipt_row(order, file_size, ext, original_name, url):
    """Build the receipts-table row without retaining the uploaded bytes."""
    oid = sec.clean(order.get("id"), 24).upper()
    customer = order.get("customer") or {}
    items = order.get("items") or []
    safe_name = re.sub(r"[^A-Za-z0-9._-]", "-", (original_name or f"receipt.{ext or 'jpg'}"))[:80]
    if not safe_name.lower().startswith("payment-"):
        safe_name = f"payment-{oid}-{safe_name}"[:110]
    else:
        safe_name = safe_name[:110]
    quantity = sum(int(i.get("qty") or 0) for i in items if isinstance(i, dict))
    item_text = "; ".join(
        f"{int(i.get('qty') or 0)}× {sec.clean(i.get('name'), 120)}"
        for i in items[:40] if isinstance(i, dict))
    amount = f"{order.get('currency') or ''} {order.get('total') or 0}".strip()
    return {
        "id": oid, "order_id": oid,
        "name": sec.clean(customer.get("name") or (str(customer.get("firstName") or "") + " " + str(customer.get("lastName") or "")).strip(), 120),
        "phone": sec.clean(customer.get("phone"), 60),
        "email": sec.clean_email(customer.get("email")),
        "method": sec.clean(order.get("payment") or order.get("currency"), 80) or "Other bank transfer",
        "items": item_text[:600], "quantity": str(quantity or ""),
        "amount": amount[:60], "note": "Checkout receipt",
        "file_url": url, "file_name": safe_name,
        "file_size": max(0, int(file_size or 0)), "file_type": storage.mime_for(ext),
    }


def _insert_payment_proof_cache(row):
    execute(
        "INSERT INTO payment_proofs (order_id, name, phone, email, method, items, quantity, "
        "amount, note, file_url, file_name, file_size, mime) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (row.get("order_id"), row.get("name"), row.get("phone"), row.get("email"),
         row.get("method"), row.get("items"), row.get("quantity"), row.get("amount"),
         row.get("note"), row.get("file_url"), row.get("file_name"),
         row.get("file_size"), row.get("file_type")),
    )


def _fold(value):
    """Case/punctuation-insensitive key for matching variant option values."""
    return catalog_mod.fold_option_value(value)


def _variant_values(variant):
    """Option values from a cart variant string like "Color: Red · Size: M"."""
    return catalog_mod.variant_values(variant)


def _stock_available(product, variant="__default__"):
    """Integer availability for one product/variant line at checkout.

    The ORIGINAL fail-closed shape is kept where the catalogue deliberately
    tracks per-variant allocation (a selected variant with no assigned key,
    or no allocation map at all, is zero stock - the product page must not
    borrow the product total for a choice the row never allocated). Two
    false "Out of Stock" reads are fixed on top of it:

    * a variant's own EXPLICIT count is authoritative - the old
      ``min(product_total, variant)`` let a stale product total of 0 zero
      out a variant that really has stock;
    * a variant carrying NO number (null/blank) on a row where NO variant
      is counted at all falls back to the product total - the row simply
      was never variant-tracked, so the total is its real stored number.
      When siblings ARE counted, an uncounted variant stays unassigned (0).
    """
    if not isinstance(product, dict):
        return 0
    # Checkout must agree with the storefront: the owner's manual Out of stock
    # lock (either spelling) means zero availability whatever the counters say.
    try:
        if catalog_mod.is_stock_locked(product.get("id")) or \
                catalog_mod._manual_stock_lock(product):
            return 0
    except Exception:
        pass
    base = catalog_mod.stock_of(product)
    selected = str(variant or "").strip()
    os_map = product.get("optionStock")
    has_map = isinstance(os_map, dict) and bool(os_map)
    if not selected or selected == "__default__":
        if has_map or product.get("options"):
            return 0
        return base
    # A variant quantity cannot be inferred from the product total when the
    # row tracks allocation. Missing maps/keys are unassigned inventory.
    if not has_map:
        return 0
    key = catalog_mod._option_stock_key_for(product, selected)
    if key is None:
        return 0

    def _counted(raw):
        """The explicit numeric count in a cell, or None when uncounted."""
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            return None
        try:
            return max(0, int(str(raw).strip()))
        except (TypeError, ValueError):
            return None

    own = _counted(os_map.get(key))
    if own is not None:
        return own
    if any(_counted(v) is not None for v in os_map.values()):
        return 0
    return base



def _option_stock_key(product, variant):
    """The optionStock map key that matches a cart variant, or None."""
    return catalog_mod._option_stock_key_for(product, variant)


def _live_stock_available(product_id, variant=""):
    """Read fresh stock after a failed atomic reservation; None means unknown."""
    try:
        product = catalog_mod.product_for_save(product_id)
    except Exception:
        return None
    if not product or product.get("online") is False:
        return 0
    return _stock_available(product, variant)


def _order_stock_moves(payload):
    """[{id, option, qty}, ...] for every cart line on an order.

    The id is normalised to the product's canonical primary key. An order line
    stores whichever id the customer's cart held - which can be a legacyId
    alias - and stock must be applied to the row that actually exists, so a
    confirm decrements and a decline restores the same canonical row.
    """
    items = (payload or {}).get("items") or []
    try:
        products = catalog_mod.product_index()
    except Exception:
        products = {}
    moves = []
    for it in items:
        if not isinstance(it, dict):
            continue
        pid = str(it.get("id") or "").strip()
        if not pid:
            continue
        try:
            qty = int(it.get("qty") or 0)
        except (TypeError, ValueError):
            qty = 0
        if qty <= 0:
            continue
        product = products.get(pid)
        # An alias resolves to the canonical id; an id that is not in the
        # catalogue at all (a deleted product) is left as written so the move
        # is still recorded rather than silently dropped.
        pid = str((product or {}).get("id") or "").strip() or pid
        variant = str(it.get("color") or it.get("variant") or "").strip()
        if product is None:
            option = variant or "__unresolved_product__"
        else:
            option = _option_stock_key(product, variant) if variant else None
            if variant and option is None:
                # Preserve the unknown spelling so reserve_stock/the SQL RPC
                # reject it instead of degrading to product-total stock.
                option = variant
            elif not variant and (product.get("options") or product.get("optionStock")):
                # A variant product needs a selected, assigned stock key.
                option = "__unassigned_variant__"
        moves.append({"id": pid, "option": option, "qty": qty})
    return moves


def _apply_stock_moves(moves, sign, actor=None):
    """sign -1 decrements, +1 restores. Never raises."""
    applied = []
    for m in moves or []:
        if not isinstance(m, dict):
            continue
        pid = m.get("id")
        try:
            qty = int(m.get("qty") or 0) * int(sign)
        except (TypeError, ValueError):
            qty = 0
        if not pid or not qty:
            continue
        try:
            if qty > 0:
                catalog_mod.release_stock(pid, qty, option_key=m.get("option"), actor=actor)
            else:
                catalog_mod.apply_stock_delta(pid, qty, option_key=m.get("option"), actor=actor)
        except Exception:
            continue
        applied.append(m)
    if applied:
        _invalidate_catalog_cache()
    return applied


def _sync_order_stock(payload, old_status, new_status, actor=None):
    """Decrement catalog stock when an order becomes confirmed; restore when it leaves.

    Mutates ``payload`` in place: ``stockApplied`` holds the exact deltas so a
    second confirm (already=True, admin re-save) never double-decrements,
    and a decline / reopen / delete restores the same quantities.

    One implementation for BOTH backends, because they now share the same
    lifecycle: every order reserves its units atomically at CHECKOUT
    (PostgreSQL in production, the catalogue's cross-process lock locally)
    and carries ``stockApplied`` from creation. Confirming such an order only
    keeps the reservation; declining, reopening or deleting it releases
    exactly those units back. A legacy order without ``stockApplied`` keeps
    the old confirmation-time decrement and decline restore behavior.
    """
    if not isinstance(payload, dict):
        return payload
    old_status = old_status or "pending"
    new_status = new_status or "pending"
    old_c = old_status == "confirmed"
    new_c = new_status == "confirmed"

    if new_c and not old_c:
        if payload.get("stockApplied"):
            return payload          # reserved at checkout; already deducted
        moves = _order_stock_moves(payload)
        if moves:
            _apply_stock_moves(moves, -1, actor=actor)
            payload["stockApplied"] = moves
        return payload

    if (old_c and not new_c) or (old_status == "pending" and new_status == "declined"):
        # Confirmed -> anything: give the applied units back (a confirmed
        # order always carries stockApplied - its own confirm wrote it).
        # Pending -> declined (the delete path): release ONLY a checkout-time
        # reservation; a legacy pending order never deducted anything, so
        # restoring would invent stock.
        moves = payload.get("stockApplied")
        if not moves and old_c:
            moves = _order_stock_moves(payload)
        if moves:
            _apply_stock_moves(moves, +1, actor=actor)
        payload["stockApplied"] = None
    return payload


def _price_int(value):
    """Non-negative integer price from a product row, else 0."""
    try:
        return max(0, int(float(value or 0)))
    except (TypeError, ValueError):
        return 0


def _server_unit_price(product, currency, variant=""):
    """The authoritative unit price for one product in the order currency.

    Loaded from the live catalogue (Supabase in production): the browser's
    price is never trusted. CFA is derived from NGN at the house rate when
    the product has no explicit priceCfa.
    """
    cfa = _price_int(product.get("priceCfa") if product.get("priceCfa") is not None
                     else product.get("price_cfa"))
    ngn = _price_int(product.get("priceNgn") if product.get("priceNgn") is not None
                     else product.get("price_ngn"))
    overrides = product.get("optionPrices") or product.get("option_prices") or {}
    if isinstance(overrides, dict) and variant:
        candidates = [str(variant).strip()]
        candidates.extend(part.strip() for part in str(variant).split("·") if part.strip())
        candidates.extend(_variant_values(variant))
        folded = {_fold(k): v for k, v in overrides.items()}
        for candidate in candidates:
            if _fold(candidate) in folded:
                ngn = _price_int(folded[_fold(candidate)])
                cfa = currency_mod.to_cfa(ngn)
                break
    if not ngn and not cfa and isinstance(overrides, dict) and overrides:
        # The base price is OPTIONAL for a fully variant-priced product. A
        # line that somehow reaches checkout without its variant string (an
        # old cart, a legacy client) must never total ₦0: price it "from"
        # the cheapest variant, exactly like the storefront card does.
        values = [_price_int(v) for v in overrides.values()]
        values = [v for v in values if v > 0]
        if values:
            ngn = min(values)
            cfa = currency_mod.to_cfa(ngn)
    if currency == "CFA":
        # CFA is a converted/display currency: whether the amount is stored
        # explicitly or derived from the Naira base, it is always a clean
        # 50/100 step so no odd amount reaches a cart or checkout total.
        if cfa:
            return currency_mod.round_cfa(cfa)
        return currency_mod.to_cfa(ngn)
    # Naira is the base currency and is returned exactly as stored.
    if ngn:
        return ngn
    return currency_mod.to_ngn(cfa)


OUT_OF_STOCK_MESSAGE = "Out of Stock"
CHECKOUT_PAYMENT_METHODS = {
    "naira": {"currency": "NGN", "label": "Naira bank transfer"},
    "benin_cfa": {"currency": "CFA", "label": "Benin CFA payment"},
    "togo_cfa": {"currency": "CFA", "label": "Togo CFA payment"},
}


def _requested_quantity(value):
    """Positive whole cart quantity within the maximum supported inventory."""
    if isinstance(value, bool):
        return None
    raw = str(value if value is not None else "").strip()
    if not re.fullmatch(r"[0-9]+", raw):
        return None
    qty = int(raw)
    return qty if 1 <= qty <= 10**7 else None


def _stock_limit_error(available, product_id="", variant="", requested=1):
    """Return a precise stock boundary error for an unavailable cart line."""
    try:
        remaining = max(0, int(available or 0))
    except (TypeError, ValueError):
        remaining = 0
    try:
        requested = max(1, int(requested or 1))
    except (TypeError, ValueError):
        requested = 1
    line = {"id": str(product_id or ""), "requested": requested}
    if variant:
        line["variant"] = str(variant)
    if remaining <= 0:
        return jsonify(ok=False, error=OUT_OF_STOCK_MESSAGE, code="out_of_stock",
                       availableStock=0, items=[line]), 409
    return jsonify(ok=False,
                   error=f"Only {remaining} items remaining in stock",
                   code="insufficient_stock", availableStock=remaining,
                   requestedQuantity=requested, items=[line]), 409


def _checkout_items(clean_items, currency):
    """Server-authoritative item validation + pricing.

    Loads every product from the live catalogue (Supabase in production),
    aggregates duplicate lines, validates online/qty/stock and returns
    (items, subtotal, error_response). The error response is 400 for an
    unknown product and 409 when any line exceeds current availability; the
    response includes the exact remainder needed to correct the cart.

    Every line comes back with the product's CANONICAL id (a legacy wix-*
    cart line is resolved onto the real row), so the stock reservation and
    the admin confirm/decline moves always hit the row that exists. A
    per-product bulk discount (bulkQty + bulkPercent) applies automatically
    when the customer orders more than bulkQty units of that one product;
    there is NO shop-wide bulk tier fallback. When the scheduled store-wide
    Flash Sale is active, its percentage is taken off every line on top.
    """
    try:
        live = catalog_mod.merged(include_hidden=True)
        products_map = catalog_mod.product_index(live)
    except Exception:
        # A database outage must not be disguised as an unknown product, nor
        # may checkout fall back to the bundled catalogue's stale inventory.
        return [], 0, (jsonify(ok=False,
                               error="Stock is temporarily unavailable. Please try again.",
                               code="stock_unavailable"), 503)
    # Keyed by canonical id AND legacyId, so a cart saved against an old
    # wix-* id still prices and stock-checks against the right row.

    aggregated = {}
    for it in clean_items:
        sent_id = str(it.get("id") or "")
        prod = products_map.get(sent_id)
        # canonical id first: reservation, stock moves and the stored order
        # line must all address the row that actually exists.
        canon = str((prod or {}).get("id") or sent_id).strip()
        variant = str(it.get("color") or "")
        note = (sec.clean(it.get("note"), 300)
                if prod and bool(prod.get("enableCustomNote")) else "")
        # Different notes remain distinct order lines, but they consume the
        # same product/variant inventory pool.
        key = (canon, variant, note)
        g = aggregated.setdefault(key, {
            "id": canon,
            "variant": variant,
            "note": note,
            "qty": 0,
            "name": str(it.get("name") or ""),
        })
        g["qty"] += int(it.get("qty") or 0)

    items = []
    subtotal = 0
    # The promotions master switch, read once for the whole cart: OFF means
    # NO per-product bulk discount lands on a server total. The per-product
    # settings are kept, never deleted, so switching the programme back on
    # restores them. (There are no shop-wide bulk tiers any more: a product
    # is only ever discounted from its OWN bulkQty + bulkPercent.)
    try:
        import growth as _growth_mod
        _promos_on = bool(_growth_mod.settings().get("promosEnabled", 1))
    except Exception:
        _promos_on = True                     # a hiccup must not gouge pricing
    # ---- the scheduled STORE-WIDE FLASH SALE (no coupon code) ----
    # Read once for the whole cart and applied to EVERY line on top of any
    # per-product bulk discount. It has its own toggle and its own start/end
    # window, so it is independent of the promotions switch. When the window
    # has not opened yet, or has passed, or the toggle is off, this is 0 and
    # every line prices exactly as before - prices return to normal on their
    # own with no leftover badge.
    try:
        _flash = _growth_mod.flash_sale_state()
    except Exception:
        _flash = {"active": False, "percent": 0}
    _flash_pct = int(_flash.get("percent") or 0) if _flash.get("active") else 0
    total_quantity_by_product = {}
    inventory_request_totals = {}
    inventory_pool_by_group = {}
    for group_key, group in aggregated.items():
        pid = group["id"]
        prod = products_map.get(pid)
        total_quantity_by_product[pid] = total_quantity_by_product.get(pid, 0) + group["qty"]
        if not prod:
            continue
        variant = group["variant"]
        option_key = _option_stock_key(prod, variant) if variant else None
        if not variant:
            pool_key = (pid, "__default__")
        elif option_key is not None:
            # Normalize aliases such as "Red" and "Colour: Red" onto the
            # same shelf so different cart spellings cannot split the cap.
            pool_key = (pid, str(option_key))
        else:
            pool_key = (pid, "__invalid__" + _fold(variant))
        inventory_pool_by_group[group_key] = pool_key
        inventory_request_totals[pool_key] = inventory_request_totals.get(pool_key, 0) + group["qty"]

    checked_pools = set()
    for group_key, g in aggregated.items():
        pid = g["id"]
        prod = products_map.get(pid)
        if prod is None:
            return [], 0, (jsonify(ok=False, error=(
                f'"{g["name"] or pid}" is no longer available. '
                "Please remove it from your cart and try again."),
                code="unknown_product",
                items=[{"id": pid, "name": g["name"] or pid}]), 400)
        if prod.get("online") is False:
            return [], 0, _stock_limit_error(0, pid, g["variant"], g["qty"])
        pool_key = inventory_pool_by_group.get(group_key)
        if pool_key not in checked_pools:
            avail = _stock_available(prod, g["variant"])
            requested = inventory_request_totals.get(pool_key, g["qty"])
            if avail <= 0 or requested > avail:
                return [], 0, _stock_limit_error(
                    avail, pid, g["variant"], requested)
            checked_pools.add(pool_key)
        unit = _server_unit_price(prod, currency, g["variant"])
        bulk_percent = (catalog_mod.bulk_discount_for(prod, total_quantity_by_product[pid])
                        if _promos_on else 0)
        pay_unit = round(unit * (100 - bulk_percent) / 100) if bulk_percent else unit
        if bulk_percent and currency == "CFA":
            # The money path, not just display: the browser ceilings a
            # discounted CFA unit (js/store.js bulkUnit -> roundCfa), so the
            # server must bill the identical figure - 2,150 at -10% is 1,935
            # in the raw maths but 1,950 on the receipt. Naira is the exact
            # base currency and keeps ordinary rounding.
            pay_unit = currency_mod.round_cfa(pay_unit)
        # The store-wide flash sale stacks ON TOP of the per-product bulk
        # discount, priced exactly like the storefront (js/store.js
        # flashUnit: percentage off, ordinary rounding for Naira, ceiling to
        # the next 50 step for CFA) so the receipt can never disagree with
        # the card the shopper clicked.
        flash_percent = _flash_pct if _flash_pct > 0 else 0
        if flash_percent:
            pay_unit = round(pay_unit * (100 - flash_percent) / 100)
            if currency == "CFA":
                pay_unit = currency_mod.round_cfa(pay_unit)
        line_price = pay_unit * g["qty"]
        subtotal += line_price
        items.append({
            "id": pid,
            "name": prod.get("name") or g["name"],
            "qty": g["qty"],
            "price": line_price,
            # The undiscounted unit price, so a receipt can show the
            # struck-through "was" beside what was actually charged.
            "listPrice": unit,
            "color": g["variant"],
            # The product photo, resolved SERVER-side from the live catalogue
            # row (never taken from the cart payload): it is what the admin
            # order list, the fulfillment screens and the confirmation email
            # use to show a thumbnail beside the line. Stored with the order
            # so a later photo edit or deletion cannot leave a blank row.
            "image": catalog_mod.primary_image(prod),
            **({"note": g["note"]} if g["note"] else {}),
            **({"bulkPercent": bulk_percent} if bulk_percent else {}),
            **({"flashPercent": flash_percent} if flash_percent else {}),
        })
    return items, subtotal, None


def _product_display_name(clean_items, pid):
    """The customer-facing name of one product id from a checkout's lines."""
    for it in clean_items or []:
        if isinstance(it, dict) and str(it.get("id") or "") == str(pid):
            return str(it.get("name") or pid)
    return str(pid)


def _release_stock_lines(lines):
    """Best-effort release of reserved stock after a failed checkout.

    ``lines`` is [(product_id, qty, option_key)] - the option travels with the
    release so a reserved variant is given back to the variant, not only to
    the product total.
    """
    released_all = True
    for line in (lines or []):
        pid, qty, option = (list(line) + [None, None])[:3] \
            if isinstance(line, (list, tuple)) else (line, None, None)
        try:
            # Dispatch by backend: the local release is protected by the same
            # cross-process file lock as checkout reservations; production uses
            # the atomic PostgreSQL release RPC.
            result = catalog_mod.release_stock(pid, qty, option_key=option,
                                               actor="checkout-rollback")
            if not result:
                released_all = False
        except Exception:
            released_all = False
    if lines:
        _invalidate_catalog_cache()
    return released_all


# ---------------------------------------------------------- public: cart guard
@api.route("/cart", methods=["POST", "PUT"])
@sec.require_csrf
def validate_cart_stock():
    """Validate a browser-local cart against the live catalogue.

    The shop intentionally does not keep a server-side cart row; this route is
    a stateless inventory gate used before localStorage is changed. Checkout
    revalidates and atomically reserves again, because cart validation does not
    hold stock. POST and PUT share the same full-cart contract so old/new shop
    bundles can add lines or replace quantities without a bypass.
    """
    if request.content_length and request.content_length > 64 * 1024:
        return jsonify(ok=False, error="Cart is too large."), 413
    d = request.get_json(silent=True) or {}
    raw_items = d.get("items") if isinstance(d, dict) else None
    if not isinstance(raw_items, list):
        return jsonify(ok=False, error="Send {items: [...]} to validate the cart."), 400
    if len(raw_items) > 60:
        return jsonify(ok=False, error="A cart may contain at most 60 different lines."), 400
    if not raw_items:
        return jsonify(ok=True, items=[], subtotal=0)

    clean_items = []
    for item in raw_items:
        if not isinstance(item, dict):
            return jsonify(ok=False, error="Cart items must be product lines."), 400
        product_id = sec.clean(item.get("id"), 64)
        qty = _requested_quantity(item.get("qty"))
        if not product_id or qty is None:
            return jsonify(ok=False, error="Each cart line needs a product and quantity from 1 to 10000000."), 400
        clean_items.append({
            "id": product_id,
            "name": sec.clean(item.get("name"), 200),
            "qty": qty,
            "price": 0,  # ignored; server prices are never accepted from cart clients
            "color": sec.clean(item.get("color") or item.get("variant"), 120),
        })

    raw_currency = sec.clean(d.get("currency"), 8).upper()
    currency = (accounting_mod.normalize_currency(raw_currency)
                if raw_currency else "NGN")
    if not currency:
        return jsonify(ok=False, error="Choose NGN or CFA / XOF currency."), 400
    validated, subtotal, error = _checkout_items(clean_items, currency)
    if error:
        return error
    return jsonify(ok=True, items=validated, subtotal=subtotal)


# The cross-border delivery minimum. 5,000 F CFA is the house default and
# the SINGLE SOURCE OF TRUTH: the Naira floor is derived from it at the live
# admin-set `cfaRate` so the two thresholds can never drift apart when the
# rate is changed in the admin panel. (They used to be hardcoded as 5,000 CFA
# / 12,000 NGN, which at 0.44 meant ~11,364 vs 12,000 - a band where the same
# basket was accepted in one currency and refused in the other.)
#
# Owner request (2026-09-28): the amount itself is now an admin setting
# (growth_settings `minOrderCfa`, editable in Admin -> Marketing). A saved
# value of 0 switches the rule OFF entirely; this constant stays the
# fallback a blank/missing/broken setting heals to.
BENIN_TOGO_MIN_CFA = 5000

_BENIN_TOGO_ZONE = re.compile(r"(?i)\bbenin\b|\btogo\b|cotonou|calavi|porto|lom[ée]|lome")
_BENIN_TOGO_COUNTRY = re.compile(r"(?i)\bbenin\b|\btogo\b")


def benin_togo_min_cfa():
    """The live cross-border minimum in F CFA (0 = the rule is OFF).

    Reads the admin-editable growth setting; any read failure or nonsense
    value heals to the house default so the checkout can never lose the
    floor to a hiccup. Never raises.
    """
    try:
        import growth
        settings = growth.settings()
        if not int(settings.get("minimumOrderEnabled", 1)):
            return 0
        value = settings.get("minOrderCfa", BENIN_TOGO_MIN_CFA)
        value = int(float(value))
        if value < 0:
            raise ValueError
        return value
    except Exception:
        return BENIN_TOGO_MIN_CFA


def benin_togo_min_ngn(rate=None, min_cfa=None):
    """The Naira floor that is EXACTLY equivalent to the CFA floor.

    `cfaRate` is "1 NGN = cfaRate F CFA". The floor is defined as the
    smallest Naira basket whose converted, 50-step-rounded CFA value still
    clears the CFA floor - i.e. the smallest n where
    currency.to_cfa(n) >= floor CFA.

    Deriving it this way (rather than simply dividing, or rounding to a tidy
    hundred) leaves NO band in which a basket is accepted in one currency and
    refused in the other, which is the whole point of having one source of
    truth. Never raises: a missing or nonsensical rate falls back to the
    house default. `min_cfa` overrides the CFA floor (None = the live
    admin setting); a floor of 0 means the rule is off and answers 0.
    """
    if min_cfa is None:
        min_cfa = benin_togo_min_cfa()
    try:
        min_cfa = max(0, int(min_cfa))
    except (TypeError, ValueError):
        min_cfa = BENIN_TOGO_MIN_CFA
    if min_cfa <= 0:
        return 0
    if rate is None:
        try:
            import growth
            rate = growth.settings().get("cfaRate")
        except Exception:
            rate = None
    try:
        rate = float(rate or 0)
    except (TypeError, ValueError):
        rate = 0.0
    if rate <= 0:
        # The admin setting's own configured default - configuration data,
        # not a hardcoded literal in a calculation path.
        import growth
        rate = float(growth.DEFAULTS["cfaRate"])
    # to_cfa(n) = ceil(n * rate / STEP) * STEP, so to_cfa(n) >= FLOOR exactly
    # when n * rate > FLOOR - STEP.
    step = currency_mod.CFA_STEP
    threshold = (min_cfa - step) / rate
    floor_ngn = int(math.floor(threshold)) + 1
    return max(0, floor_ngn)


def _benin_togo_min(zone, country, currency, total, rate=None):
    """Enforce the Benin & Togo delivery minimum in either currency.

    Both thresholds describe the SAME basket value: the admin-set CFA floor
    (default 5,000 F CFA), and its Naira equivalent derived from the current
    rate. A saved minimum of 0 disables the rule entirely.
    """
    if not _BENIN_TOGO_ZONE.search(zone or "") and \
       not _BENIN_TOGO_COUNTRY.search(country or ""):
        return None
    min_cfa = benin_togo_min_cfa()
    if min_cfa <= 0:
        return None                      # the owner switched the minimum off
    min_ngn = benin_togo_min_ngn(rate, min_cfa)
    if currency == "CFA" and total < min_cfa:
        return (f"Benin & Togo deliveries: minimum order {min_cfa:,} CFA "
                f"(about {min_ngn:,} naira). Please add a few more items to meet "
                "the minimum.")
    if currency == "NGN" and total < min_ngn:
        return (f"Benin & Togo deliveries: minimum order {min_ngn:,} naira "
                f"(about {min_cfa:,} CFA). Please add a few more items "
                "to meet the minimum.")
    return None


@api.post("/orders")
@api.post("/checkout")
@sec.require_csrf
@_upload_memory_guard
def create_order():
    """Store a completed checkout - the whole form plus the payment proof.
    Accepts JSON or multipart/form-data (field `order` = JSON, field `proof`
    = image). Re-posting the same order id returns the stored order instead of
    creating a duplicate, so a queued offline retry is always safe.

    The browser's prices and total are never trusted: every line is loaded
    from the live catalogue (Supabase in production), prices are recomputed,
    duplicate lines are aggregated, stock is validated (and atomically
    reserved in production) and the totals stored are the server's."""
    # Enforce maintenance server-side as well as in the browser: stale tabs or
    # direct API clients cannot place an order while the owner has paused sales.
    try:
        if _load_site().get("store_active") is False:
            return jsonify(ok=False, error="Jaura Store is temporarily paused. Please contact us on WhatsApp."), 503
    except Exception:
        pass  # existing availability policy handles a transient settings read

    # Keep a sensible per-shopper abuse limit without making every customer
    # behind the same carrier/Wi-Fi NAT share one 30-order bucket. CSRF is
    # session-bound, so hash it before using it as a rate-limit scope.
    session_scope = hashlib.sha256(str(session.get("_csrf") or "").encode("utf-8")).hexdigest()[:24]
    limited = sec.guard("order", limit=30, window=3600,
                        key_extra="shopper:" + session_scope)
    if limited: return limited
    bounced = sec.recaptcha_gate("checkout")
    if bounced: return bounced

    if request.files or "order" in request.form:
        try:
            d = json.loads(request.form.get("order") or "{}")
        except ValueError:
            d = {}
        proof_file = request.files.get("proof")
    else:
        d = request.get_json(silent=True) or {}
        proof_file = None
    if not isinstance(d, dict):
        d = {}

    customer_raw = d.get("customer") if isinstance(d.get("customer"), dict) else {}
    customer = {k: sec.clean(customer_raw.get(k), 300) for k in CUSTOMER_FIELDS}
    email = sec.clean_email(customer.get("email") or d.get("email"))
    if not email:
        return jsonify(ok=False, error="A valid email address is required.", field="email"), 400
    customer["email"] = email

    # Browser checkout sends the split first/last-name fields. Validate the
    # complete form server-side as well, so a malformed request can never turn
    # into a silent failed order. Keep the older compact API payload accepted
    # for existing integrations and queued orders that only carry `name`.
    if "firstName" in customer_raw or "lastName" in customer_raw:
        field_errors = {}
        first = customer.get("firstName", "")
        last = customer.get("lastName", "")
        name_re = re.compile(r"^[^\W\d_][\w .'-]*$", re.UNICODE)
        phone = customer.get("phone", "")
        phone_digits = re.sub(r"\D", "", phone)
        if not first:
            field_errors["firstName"] = "Enter your first name."
        elif len(first) < 2 or not name_re.fullmatch(first):
            field_errors["firstName"] = "Enter a valid first name."
        if not last:
            field_errors["lastName"] = "Enter your last name."
        elif len(last) < 2 or not name_re.fullmatch(last):
            field_errors["lastName"] = "Enter a valid last name."
        if not customer.get("country"):
            field_errors["country"] = "Choose your country or region."
        if not customer.get("address"):
            field_errors["address"] = "Enter your street address."
        elif len(customer["address"]) < 5:
            field_errors["address"] = "Enter a valid street address."
        if not customer.get("city"):
            field_errors["city"] = "Enter your town or city."
        elif len(customer["city"]) < 2:
            field_errors["city"] = "Enter a valid town or city."
        if not customer.get("phone"):
            field_errors["phone"] = "Enter your phone number."
        elif not re.fullmatch(r"\+?[0-9][0-9 ()-]{6,24}", phone) or len(phone_digits) < 7:
            field_errors["phone"] = "Enter a valid phone number."
        if not customer.get("zone"):
            field_errors["zone"] = "Choose a delivery zone."
        if field_errors:
            first_field = next(iter(field_errors))
            return jsonify(ok=False,
                           error="Please fix the highlighted checkout fields.",
                           field=first_field, fieldErrors=field_errors), 400

    items = d.get("items")
    if not isinstance(items, list) or not items:
        return jsonify(ok=False, error="Cart is empty."), 400
    if len(items) > 60:
        return jsonify(ok=False, error="A cart may contain at most 60 different lines."), 400
    clean_items = []
    for it in items:
        if not isinstance(it, dict):
            return jsonify(ok=False, error="Cart items must be product lines."), 400
        product_id = sec.clean(it.get("id"), 64)
        qty = _requested_quantity(it.get("qty"))
        if not product_id or qty is None:
            return jsonify(ok=False, error="Each cart line needs a product and quantity from 1 to 10000000."), 400
        clean_items.append({
            "id": product_id,
            "name": sec.clean(it.get("name"), 200),
            "qty": qty,
            "price": sec.clean_int(it.get("price"), 0, 0, 10**9),
            "color": sec.clean(it.get("color") or it.get("variant"), 120),
            "note": sec.clean(it.get("note"), 300),
        })
    # Server-resolve the thumbnail into the durable order snapshot. Checkout
    # clients intentionally cannot choose an arbitrary email image URL.
    clean_items = _order_items_with_images(clean_items)

    requested_currency_raw = sec.clean(d.get("currency"), 8).upper()
    requested_currency = (accounting_mod.normalize_currency(requested_currency_raw)
                          if requested_currency_raw else "")
    if requested_currency_raw and not requested_currency:
        return jsonify(ok=False, error="Choose NGN or CFA / XOF currency.",
                       field="currency"), 400
    payment_method = sec.clean(d.get("paymentMethod"), 40).lower()
    if not payment_method:
        # Backwards compatibility for queued checkouts from older storefront
        # bundles that sent only a currency/payment label.
        legacy_payment = sec.clean(d.get("payment"), 80).lower()
        country_hint = str(customer.get("country") or "").lower()
        if requested_currency == "NGN":
            payment_method = "naira"
        elif "togo" in country_hint or "togo" in legacy_payment or "moov" in legacy_payment:
            payment_method = "togo_cfa"
        elif requested_currency in ("", "CFA"):
            payment_method = "benin_cfa"
    if payment_method not in CHECKOUT_PAYMENT_METHODS:
        return jsonify(ok=False, error="Choose a valid payment method.", field="paymentMethod"), 400
    currency = CHECKOUT_PAYMENT_METHODS[payment_method]["currency"]
    if requested_currency and requested_currency != currency:
        return jsonify(ok=False, error="The selected payment method and order currency do not match.",
                       field="paymentMethod"), 400
    total = sec.clean_int(d.get("total"), 0, 0, 10**12)

    # ---- delivery zone + fare: the server is the authority ----
    # The zone list used to be hardcoded in checkout.html and this endpoint
    # accepted any free text, only regex-blocking the word "pickup". Now the
    # zone is resolved against the admin-editable delivery_zones table, which
    # also supplies the fare range. An unknown zone is rejected outright: that
    # subsumes the old pickup heuristic (an invented "pick up at my house" is
    # simply not a zone) and means the order always carries a fare the server
    # can stand behind.
    zone = sec.clean(customer_raw.get("zone") or d.get("zone"), 80)
    fare_ok, fare = delivery.fare_for(zone, currency)
    if not fare_ok:
        return jsonify(ok=False,
                       error=fare.get("error") or "Choose a delivery zone."), 400
    # Store the canonical name, not whatever the browser sent, so analytics and
    # the admin order list group by real zones.
    zone = fare["zone_name"]

    # ---- server-authoritative lines: prices from the live catalogue ----
    # (Supabase in production; the browser's price/total is never trusted)
    clean_items, subtotal, err = _checkout_items(clean_items, currency)
    if err:
        return err
    total = subtotal
    discount = 0
    # Which lines earned an automatic bulk discount, so the admin order view
    # and the customer's receipt can both show it was applied and by how much.
    # One entry PER PRODUCT, with the product's whole quantity (its variants
    # combined) - that combined total is what crossed the threshold.
    _bulk_by_id = {}
    for i in clean_items:
        if not i.get("bulkPercent"):
            continue
        entry = _bulk_by_id.setdefault(i["id"], {"id": i["id"], "name": i["name"],
                                                 "qty": 0, "percent": i["bulkPercent"]})
        entry["qty"] += i["qty"]
    bulk_discount_lines = list(_bulk_by_id.values())

    # Which lines the store-wide Flash Sale reduced, recorded once per order
    # (it is the same percentage for every line) so the admin order view and
    # the customer's receipt can label it as a Store-Wide Sale, never as a
    # per-product bulk deal.
    _flash_lines = [i for i in clean_items if i.get("flashPercent")]
    flash_sale_record = None
    if _flash_lines:
        import growth as _growth_mod
        _state = _growth_mod.flash_sale_state()
        flash_sale_record = {"percent": int(_flash_lines[0]["flashPercent"]),
                             "label": _state.get("banner") or
                                      f"Store-Wide Flash Sale — {int(_flash_lines[0]['flashPercent'])}% off"}

    oid = sec.clean(d.get("id"), 24).upper()
    if not ORDER_ID.match(oid or ""):
        oid = "JA-" + secrets.token_hex(3).upper()

    existing = one("SELECT id, status, at FROM orders WHERE id=?", (oid,))
    if existing:
        return jsonify(ok=True, id=oid, duplicate=True, status=existing["status"])

    # ---- referral / promo code (validated on the server, never trusted) ----
    import growth
    promo = None
    promo_in = d.get("promo") if isinstance(d.get("promo"), dict) else {}
    promo_raw = sec.clean(d.get("promoCode") or promo_in.get("code"), 32)
    if promo_raw:
        chk = growth.check_code(promo_raw)
        if chk.get("ok"):
            promo = {"code": chk["code"], "percent": chk["percent"], "kind": chk["kind"]}
    if promo:
        discount = round(subtotal * int(promo["percent"]) / 100)
        total = max(0, subtotal - discount)
        if currency == "CFA":
            # CFA is a converted/display currency and must never show an odd
            # amount. Snap the discounted total to a clean 50 step (rounding
            # DOWN, so the shopper always keeps at least the promised
            # discount) and restate the discount from it, so the order row,
            # the receipt and the referral/discount tracking all agree.
            total = currency_mod.floor_cfa(total)
            discount = max(0, subtotal - total)

    # Benin & Togo: the minimum is enforced against the SERVER total, never
    # the number the browser sent.
    country_raw = sec.clean(customer_raw.get("country") or d.get("country") or "", 80)
    min_error = _benin_togo_min(zone, country_raw, currency, total)
    if min_error:
        return jsonify(ok=False, error=min_error), 400

    proof_url = ""
    proof_data = b""
    proof_ext = ""
    proof_original_name = ""
    if proof_file:
        proof_original_name = proof_file.filename or "receipt"
        proof_data = _read_upload_buffer(proof_file, storage.MAX_RECEIPT_BYTES)
        ok, msg, proof_ext = storage.validate_upload(
            proof_data, proof_original_name, allow_pdf=True,
            max_bytes=storage.MAX_RECEIPT_BYTES)
        if not ok:
            return jsonify(ok=False, error=msg, field="proof"), 400
    elif d.get("proofUrl"):
        candidate = sec.clean(d.get("proofUrl"), 500)
        if candidate.startswith("https://") and "/storage/v1/object/" in candidate:
            proof_url = candidate

    now = _utcnow()
    import customers as customers_mod
    owner_id = customers_mod.current_customer_id()
    order = {
        "id": oid,
        "at": sec.clean(d.get("at"), 40) or now,
        "status": "pending",
        "customer": customer,
        "items": clean_items,
        "subtotal": subtotal,
        "discount": discount,
        "total": total,
        "currency": currency,
        "paymentMethod": payment_method,
        "payment": CHECKOUT_PAYMENT_METHODS[payment_method]["label"],
        "proofUrl": proof_url,
        "source": sec.clean(d.get("source"), 20) or "web",
        # The server-computed fare snapshot. The exact figure is agreed with
        # the customer after payment (transport varies with weight), so this
        # records the RANGE the checkout quoted plus who has to confirm it.
        "delivery": fare,
    }
    cart_token = sec.clean(d.get("cartToken"), 80)
    if cart_token:
        order["cartToken"] = cart_token
    if bulk_discount_lines:
        order["bulkDiscount"] = bulk_discount_lines
    if flash_sale_record:
        order["flashSale"] = flash_sale_record
    if promo:
        order["promo"] = promo

    sb_row = {
        "id": oid, "email": email,
        "customer_name": sec.clean(customer.get("name") or "", 200),
        "phone": customer.get("phone", ""), "country": customer.get("country", ""),
        "city": customer.get("city", ""), "zone": zone,
        "address": customer.get("address", ""), "note": customer.get("note", ""),
        "payment": order["payment"], "proof_url": proof_url,
        "items_count": len(clean_items), "total": total, "currency": currency,
        "source": order["source"], "status": "pending",
        "payload": order, "at": order["at"], "updated_at": now,
    }
    if owner_id:
        sb_row["customer_user_id"] = owner_id

    prod_source = bool(catalog_mod._prod_source())
    reserved = []

    # Reserve every line atomically BEFORE the order is written. Production
    # uses a guarded PostgreSQL UPDATE and the local backend uses the same
    # cross-process catalogue lock as stock edits. If another shopper takes
    # units between validation and reservation, return a precise 409 and roll
    # back every earlier line so this rejected checkout changes no inventory.
    reservation_moves = _order_stock_moves({"items": clean_items})
    for move in reservation_moves:
        pid = str(move.get("id") or "")
        qty = int(move.get("qty") or 0)
        option = move.get("option")
        if not pid or qty <= 0:
            continue
        try:
            res = catalog_mod.reserve_stock(pid, qty, option_key=option, actor="checkout")
        except Exception:
            res = False
        if res:
            reserved.append((pid, qty, option))
            continue

        # False means the database/write failed; None means the atomic stock
        # guard rejected an over-limit request or a concurrent sellout.
        _release_stock_lines(reserved)
        if res is False:
            return jsonify(ok=False,
                           error="Stock is temporarily unavailable. Please try again.",
                           code="stock_unavailable"), 503
        left = _live_stock_available(pid, option)
        if left is None:
            return jsonify(ok=False,
                           error="Stock is temporarily unavailable. Please try again.",
                           code="stock_unavailable"), 503
        return _stock_limit_error(left, pid, option or "", qty)

    if reserved:
        # The reservation IS the stock move for this order. Recording it
        # on the payload keeps confirm from decrementing a second time
        # and lets decline / reopen / delete give exactly it back.
        order["stockApplied"] = [{"id": pid, "option": option, "qty": qty}
                                 for pid, qty, option in reserved]
        _invalidate_catalog_cache()
    sb_row["payload"] = order

    proof_size = len(proof_data)
    if proof_data:
        try:
            try:
                stored, up_msg, proof_url = storage.save_image(
                    proof_data, "proofs", proof_original_name,
                    allow_pdf=True, max_bytes=storage.MAX_RECEIPT_BYTES)
            except Exception as exc:
                stored, up_msg, proof_url = False, f"{exc.__class__.__name__}: {exc}", ""
        finally:
            # Do not hold the receipt bytes through the subsequent order writes.
            proof_data = b""
        if not stored or not proof_url:
            print(f"[checkout] payment proof upload failed; order blocked: {up_msg}")
            _release_stock_lines(reserved)
            return _receipt_upload_error(422)
        order["proofUrl"] = proof_url
        sb_row["proof_url"] = proof_url
        sb_row["payload"] = order

    receipt_row = (_order_receipt_row(order, proof_size, proof_ext,
                                      proof_original_name, proof_url)
                   if proof_size and proof_url else None)

    if prod_source:
        # Supabase PostgreSQL is the record of the sale. A failed write is a
        # clear 503 (stock already released) - never a silent local fallback.
        try:
            from supabase_store import create_order_strict
            saved = bool(create_order_strict(sb_row))
        except Exception as exc:
            print(f"[supabase] order write failed: {exc}")
            saved = False
        if not saved:
            _release_stock_lines(reserved)
            if proof_url:
                try: storage.delete_upload(proof_url)
                except Exception: pass
            return jsonify(ok=False, error=(
                "Your order could not be saved right now. Please try again "
                "in a moment — nothing was charged.")), 503
        if receipt_row:
            try:
                from supabase_store import create_receipt_strict, delete_order as _sb_delete_order
                receipt_saved = bool(create_receipt_strict(receipt_row))
            except Exception as exc:
                print(f"[supabase] checkout receipt write failed: {exc}")
                receipt_saved = False
            if not receipt_saved:
                try: _sb_delete_order(oid)
                except Exception: pass
                _release_stock_lines(reserved)
                if proof_url:
                    try: storage.delete_upload(proof_url)
                    except Exception: pass
                return _receipt_upload_error(422)
        # SQLite stays only a cache for the admin portal / fast reads.
        try:
            execute(
                "INSERT INTO orders (id, payload, email, customer_name, phone, country, city, zone, "
                "address, note, payment, proof_url, items_count, total, currency, source, status, at, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (oid, json.dumps(order, ensure_ascii=False), email,
                 sec.clean(customer.get("name") or (customer.get("firstName") + " " + customer.get("lastName")).strip(), 200),
                 customer.get("phone", ""), customer.get("country", ""), customer.get("city", ""),
                 zone, customer.get("address", ""), customer.get("note", ""),
                 order["payment"], proof_url, len(clean_items), total, currency,
                 order["source"], "pending", order["at"], now),
            )
            if receipt_row:
                try:
                    _insert_payment_proof_cache(receipt_row)
                except Exception as exc:
                    print(f"[sqlite] receipt cache write skipped: {exc}")
        except Exception as exc:
            print(f"[sqlite] order cache write skipped: {exc}")
    else:
        try:
            execute(
                "INSERT INTO orders (id, payload, email, customer_name, phone, country, city, zone, "
                "address, note, payment, proof_url, items_count, total, currency, source, status, at, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (oid, json.dumps(order, ensure_ascii=False), email,
                 sec.clean(customer.get("name") or (customer.get("firstName") + " " + customer.get("lastName")).strip(), 200),
                 customer.get("phone", ""), customer.get("country", ""), customer.get("city", ""),
                 zone, customer.get("address", ""), customer.get("note", ""),
                 order["payment"], proof_url, len(clean_items), total, currency,
                 order["source"], "pending", order["at"], now),
            )
            if receipt_row:
                try:
                    _insert_payment_proof_cache(receipt_row)
                except Exception as exc:
                    print(f"[sqlite] receipt write failed: {exc}")
                    execute("DELETE FROM orders WHERE id=?", (oid,))
                    _release_stock_lines(reserved)
                    if proof_url:
                        try: storage.delete_upload(proof_url)
                        except Exception: pass
                    return _receipt_upload_error(422)
        except Exception as exc:
            # The order is NOT saved: holding the reservation would strand the
            # units forever, so give them back and fail loudly.
            print(f"[sqlite] order write failed: {exc}")
            _release_stock_lines(reserved)
            if proof_url:
                try: storage.delete_upload(proof_url)
                except Exception: pass
            return jsonify(ok=False, error=(
                "Your order could not be saved right now. Please try again "
                "in a moment — nothing was charged.")), 503
        # mirror into Supabase when enabled (best effort in test/dev;
        # production never reaches this branch)
        from supabase_store import create_order as _sb_create_order
        if Config.SUPABASE_ENABLED:
            try:
                _sb_create_order(sb_row)
            except Exception as exc:
                print(f"[supabase] order mirror skipped: {exc}")
            if receipt_row:
                try:
                    from supabase_store import create_receipt as _sb_create_receipt
                    _sb_create_receipt(receipt_row)
                except Exception as exc:
                    print(f"[supabase] receipt mirror skipped: {exc}")
    if owner_id:
        try:
            execute("UPDATE orders SET customer_user_id=? WHERE id=?", (owner_id, oid))
        except Exception:
            pass

    # conversion tracking: a finished checkout is the purchase event
    vid, _is_new = analytics_mod.visitor_id()
    analytics_mod.record([{
        "type": "purchase", "path": "/checkout.html", "page": "checkout",
        "value": total, "currency": currency, "sid": sec.clean(d.get("sid"), 48),
    }], vid, False)

    # ------------------------------------------------ Meta Conversions API
    # The order is now durably written, so this is the authoritative sale: the
    # event's value, currency and lines are the server's own numbers. It is
    # written to the outbox and sent by a background worker (never in this
    # request), and its event_id is the same "ja-purchase-<ORDER>" the pixel
    # fires on the confirmation screen - that pair is what Meta deduplicates.
    meta_purchase_id = meta_capi.purchase_event_id(oid)
    try:
        meta_capi.purchase(
            dict(order, id=oid, total=total, currency=currency, items=clean_items),
            user_data=meta_capi.build_user_data(
                customer=dict(customer, name=sec.clean(
                    customer.get("name")
                    or ((customer.get("firstName") or "") + " "
                        + (customer.get("lastName") or "")), 200)),
                request_meta={"externalId": vid},
                external_id=vid),
            source_url=(Config.SITE_ORIGIN or "").rstrip("/") + "/checkout.html",
        )
    except Exception as exc:                       # never blocks a sale
        print(f"[meta] purchase event skipped: {exc}")

    # WhatsApp notification to the owner (fire-and-forget; never blocks the sale)
    import threading as _threading
    def _notify_whatsapp(order_copy):
        try:
            import whatsapp
            sent, detail = whatsapp.send_order_notification(order_copy)
            audit("system", "order.whatsapp", f"{order_copy.get('id')} sent={sent} {detail}"[:400], "")
        except Exception:
            pass
    _threading.Thread(target=_notify_whatsapp, args=(dict(order),), daemon=True).start()

    # Email the shop about the new order too (fire-and-forget; mailer no-ops
    # until MAIL_FROM and a provider key are configured).
    try:
        import mailer
        mailer.notify_new_order_async(order)
        # ... and send the customer their own structured order summary. Both
        # calls hand the work to a daemon thread inside the mailer, so a slow
        # or dead mail provider can never delay this response or time the
        # Render worker out.
        mailer.notify_order_received_async(order)
    except Exception:
        pass

    # Close the captured cart server-side. The browser also posts
    # /api/abandoned-carts/complete, but that call is easily lost: the
    # confirmation redirect, a closed tab or a flaky mobile connection all
    # skip it, and the cart then stays "due" and emails a reminder to someone
    # who has already paid. Marking it here, in the same request that creates
    # the order, is the reliable point. Fall back to the buyer's email so a
    # checkout that lost its token still closes.
    try:
        import abandoned
        cart_token = sec.clean(d.get("cartToken"), 80)
        if cart_token:
            abandoned.mark_converted(cart_token)
        elif email:
            abandoned.mark_converted_for_email(email)
    except Exception as exc:
        print(f"[abandoned] order conversion mark failed: {exc}")

    # growth hooks: count the promo use and mint a referral code when the order qualifies
    referral_code = ""
    try:
        if promo:
            growth.record_code_use(promo["code"], email, oid)
        referral_code = growth.maybe_issue_referral(
            email, customer.get("name") or "", total, currency)
        if referral_code:
            order["referralCode"] = referral_code
            execute("UPDATE orders SET payload=? WHERE id=?",
                    (json.dumps(order, ensure_ascii=False), oid))
    except Exception:
        pass

    # A successful reservation changes public stock status.  Drop the compact
    # catalogue snapshot now; subsequent product/stock reads rebuild it from
    # the authoritative row instead of waiting for the fallback TTL.
    if reserved:
        _invalidate_catalog_cache()
    resp = make_response(jsonify(ok=True, id=oid, status="pending", proofUrl=proof_url,
                                 proofUploadFailed=False,
                                 referralCode=referral_code,
                                 promo=promo or None,
                                 bulkDiscount=bulk_discount_lines or None,
                                 flashSale=flash_sale_record or None,
                                 subtotal=subtotal, discount=discount, total=total,
                                 # The fare range this checkout quoted, so the
                                 # confirmation page can restate it instead of
                                 # re-deriving it client-side.
                                 delivery=fare,
                                 # The dedupe id the confirmation screen must
                                 # hand to the pixel, so the browser and the
                                 # server copies collapse into ONE purchase.
                                 metaEventId=meta_purchase_id,
                                 items=clean_items))
    return analytics_mod.stamp_cookie(resp, vid)


# ============================================== public: abandoned cart email
@api.post("/abandoned-carts")
@sec.require_csrf
def capture_abandoned_cart():
    """Remember a cart only after checkout has an email address.

    This endpoint is intentionally available to guests: the email is the
    contact, not an account session. It refreshes last_activity_at whenever
    the shopper edits the checkout, while reminder_sent remains one-shot.
    """
    limited = sec.guard("abandoned-cart", limit=60, window=3600)
    if limited:
        return limited
    d = request.get_json(silent=True) or {}
    token = sec.clean(d.get("token"), 80)
    email = sec.clean_email(d.get("email"))
    if not email:
        # A signed-in shopper's address is already known, so a cart filled
        # from the shop - without ever opening the checkout - can still be
        # reminded. Guests are unchanged: no email, no capture.
        try:
            import customers
            account = customers.current_customer()
            if account:
                email = sec.clean_email(dict(account).get("email"))
        except Exception:
            email = ""
    items_raw = d.get("items")
    if not token or not email or not isinstance(items_raw, list) or not items_raw:
        return jsonify(ok=False, error="A cart token, valid email and cart items are required."), 400
    items = []
    for item in items_raw[:60]:
        if not isinstance(item, dict):
            continue
        name = sec.clean(item.get("name"), 160)
        qty = sec.clean_int(item.get("qty"), 0, 1, 999)
        price = sec.clean_int(item.get("price"), 0, 0, 10**9)
        if name and qty:
            items.append({"id": sec.clean(item.get("id"), 64), "name": name,
                          "qty": qty, "price": price,
                          "color": sec.clean(item.get("color"), 80)})
    if not items:
        return jsonify(ok=False, error="Your cart has no valid items."), 400
    now = _utcnow()
    row = {
        "token": token,
        "email": email,
        "customer_name": sec.clean(d.get("customerName"), 200),
        "items": json.dumps(items, ensure_ascii=False),
        "currency": sec.clean(d.get("currency"), 3).upper(),
        "total": sec.clean_int(d.get("total"), 0, 0, 10**12),
        "last_activity_at": now,
        "updated_at": now,
    }
    execute(
        "INSERT INTO abandoned_carts (token,email,customer_name,items,currency,total,last_activity_at,updated_at) "
        "VALUES (?,?,?,?,?,?,?,?) "
        "ON CONFLICT(token) DO UPDATE SET email=excluded.email,"
        "customer_name=excluded.customer_name,items=excluded.items,currency=excluded.currency,"
        "total=excluded.total,last_activity_at=excluded.last_activity_at,updated_at=excluded.updated_at",
        (row["token"], row["email"], row["customer_name"], row["items"], row["currency"],
         row["total"], row["last_activity_at"], row["updated_at"]),
    )
    stored = one("SELECT * FROM abandoned_carts WHERE token=?", (token,))
    row = dict(stored) if stored else row
    try:
        from supabase_store import mirror_abandoned_cart
        mirror_abandoned_cart(row)
    except Exception as exc:
        print(f"[supabase] abandoned cart capture skipped: {exc}")
    return jsonify(ok=True, token=token, captured=True)


@api.post("/abandoned-carts/complete")
@sec.require_csrf
def complete_abandoned_cart():
    """Mark the cart converted so a completed checkout is never reminded."""
    limited = sec.guard("abandoned-cart-complete", limit=60, window=3600)
    if limited:
        return limited
    d = request.get_json(silent=True) or {}
    token = sec.clean(d.get("token"), 80)
    if not token:
        return jsonify(ok=False, error="Cart token is required."), 400
    try:
        import abandoned
        abandoned.mark_converted(token)
    except Exception as exc:
        print(f"[abandoned] conversion mark failed: {exc}")
        return jsonify(ok=False, error="The cart could not be closed yet."), 503
    return jsonify(ok=True, converted=True)


# ================================================== public: payment receipt
ALLOWED_PAYMENT_METHODS = (
    "Naira bank transfer (NGN)",
    "MTN MoMo Benin (CFA)",
    "Moov Money Togo (CFA)",
    "Other bank transfer",
)


@api.post("/payment-proof")
@sec.require_csrf
@_upload_memory_guard
def payment_proof():
    """A customer sends their receipt. The original file is stored in the
    configured storage and listed in the authenticated admin portal."""
    limited = sec.guard("payment-proof", limit=20, window=3600,
                        key_extra=sec.clean(request.form.get("email"), 120))
    if limited: return limited
    bounced = sec.recaptcha_gate("receipt")
    if bounced: return bounced

    f = request.files.get("file") or request.files.get("receipt")
    if not f:
        return jsonify(ok=False, error="Choose your receipt file (JPG, PNG, PDF, DOC or DOCX)."), 400
    data = _read_upload_buffer(f, storage.MAX_RECEIPT_BYTES)
    file_size = len(data)
    ok, msg, ext = storage.validate_upload(data, f.filename or "", allow_pdf=True,
                                           max_bytes=storage.MAX_RECEIPT_BYTES)
    if not ok:
        return jsonify(ok=False, error=msg), 400

    form = request.form
    get = lambda k: sec.clean(form.get(k), 300)
    email = sec.clean_email(form.get("email"))
    if not email:
        return jsonify(ok=False, error="Enter the email address you used for the order."), 400
    name = sec.clean(form.get("name"), 120)
    if not name:
        return jsonify(ok=False, error="Enter your name."), 400
    phone = sec.clean(form.get("phone"), 60)
    if not phone:
        return jsonify(ok=False, error="Enter your phone number."), 400
    method = sec.clean(form.get("method"), 80) or "Other bank transfer"
    if method not in ALLOWED_PAYMENT_METHODS:
        method = "Other bank transfer"

    order_id = sec.clean(form.get("orderId"), 24).upper()
    if not re.match(r"^[A-Z0-9-]{4,24}$", order_id or ""):
        order_id = "NO-ID"

    mime = storage.mime_for(ext)
    safe_name = re.sub(r"[^A-Za-z0-9._-]", "-", (f.filename or f"receipt.{ext}"))[:80]
    attach_name = f"payment-{order_id}-{safe_name}"[:110]

    stored, msg2, url = storage.save_image(data, "proofs", f.filename or "",
                                           allow_pdf=True, max_bytes=storage.MAX_RECEIPT_BYTES)
    if not stored:
        return jsonify(ok=False, error=msg2), 500

    details = {
        "name": name, "phone": phone, "email": email, "orderId": order_id,
        "items": sec.clean(form.get("items"), 600),
        "quantity": sec.clean(form.get("quantity"), 60),
        "method": method,
        "total": sec.clean(form.get("total"), 60),
        "amount": sec.clean(form.get("amount"), 60),
        "note": sec.clean(form.get("note"), 600),
        "currency": sec.clean(form.get("currency"), 3),
        "at": _utcnow(),
    }

    # Receipts are stored in Supabase PostgreSQL and Supabase Storage.

    proof_row = {
        "id": order_id, "order_id": order_id, "name": name, "phone": phone,
        "email": email, "method": method, "items": details["items"],
        "quantity": details["quantity"], "amount": details["amount"],
        "note": details["note"], "file_url": url, "file_name": attach_name,
        "file_size": file_size, "file_type": mime,
    }

    prod_source = bool(catalog_mod._prod_source())
    if prod_source:
        # The file is already in the private bucket; the RECORD must land in
        # Supabase first. A failure removes the orphan object and returns a
        # clear error instead of pretending the receipt was saved.
        try:
            from supabase_store import create_receipt_strict
            saved = bool(create_receipt_strict(proof_row))
        except Exception as exc:
            print(f"[supabase] receipt write failed: {exc}")
            saved = False
        if not saved:
            try:
                storage.delete_upload(url)
            except Exception:
                pass
            return jsonify(ok=False, error=(
                "Your receipt could not be saved right now. Please try again "
                "in a moment.")), 503
        try:
            execute(
                "INSERT INTO payment_proofs (order_id, name, phone, email, method, items, quantity, "
                "amount, note, file_url, file_name, file_size, mime) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (order_id, name, phone, email, method, details["items"], details["quantity"],
                 details["amount"], details["note"], url, attach_name, file_size, mime),
            )
        except Exception as exc:
            print(f"[sqlite] receipt cache write skipped: {exc}")
    else:
        execute(
            "INSERT INTO payment_proofs (order_id, name, phone, email, method, items, quantity, "
            "amount, note, file_url, file_name, file_size, mime) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (order_id, name, phone, email, method, details["items"], details["quantity"],
             details["amount"], details["note"], url, attach_name, file_size, mime),
        )
        # mirror into Supabase when enabled (best effort outside production)
        from supabase_store import create_receipt as _sb_create_receipt
        if Config.SUPABASE_ENABLED:
            try:
                _sb_create_receipt(proof_row)
            except Exception as exc:
                print(f"[supabase] receipt mirror skipped: {exc}")
    audit("customer", "payment_proof", f"{order_id} {attach_name} stored", _ip())

    # Email the shop the receipt WITH THE CUSTOMER'S OWN FILE ATTACHED - the
    # exact bytes they uploaded. Fire-and-forget over HTTPS (Resend/Brevo)
    # first because Render's free instances block outbound SMTP; the upload
    # must never wait on a mail provider. No-op until MAIL_FROM and
    # a provider key are configured (see ENVIRONMENT_VARIABLES.md).
    try:
        import mailer
        mailer.notify_receipt_async(proof_row, attach_name, data, mime)
        data = b""  # the notification thread owns its attachment bytes now
    except Exception:
        pass

    return jsonify(ok=True, stored=True, url=url,
                   fileName=attach_name, size=file_size,
                   message="Your receipt is saved in the admin portal. We will confirm your payment shortly.")


@api.get("/payment-methods")
def payment_methods():
    return jsonify(ok=True, methods=list(ALLOWED_PAYMENT_METHODS))


@api.get("/orders/<oid>")
def public_order(oid):
    """Minimal order lookup used to recover an order-completion screen."""
    limited = sec.guard("order-lookup", limit=30, window=600)
    if limited: return limited
    row = one("SELECT id, payload, at, status, total, currency, items_count, customer_name, country, city "
              "FROM orders WHERE id=?", (sec.clean(oid, 24).upper(),))
    if not row:
        return jsonify(ok=False, error="We could not find that order id."), 404
    try:
        payload = json.loads(row["payload"] or "{}")
    except ValueError:
        payload = {}
    out = dict(row)
    out.pop("payload", None)
    out["items"] = [{"name": i.get("name", ""), "qty": i.get("qty", 1),
                     "price": i.get("price", 0), "color": i.get("color", ""),
                     "image": i.get("image", ""),
                     **({"note": i.get("note")} if i.get("note") else {})}
                    for i in _order_items_with_images(payload.get("items") or [])]
    out["paymentMethod"] = payload.get("paymentMethod") or ""
    out["payment"] = payload.get("payment") or ""
    # Computed, never stored: the pixel needs the SAME dedupe id the server
    # used for this order's Purchase event, even when the confirmation screen
    # is recovered by a reload (see meta_capi.purchase_event_id).
    out["metaEventId"] = meta_capi.purchase_event_id(out.get("id"))
    out["customer_notice"] = payload.get("customer_notice") or None
    out["payment_review"] = payload.get("payment_review") or None
    return jsonify(ok=True, order=out)

# =================================================================== admin
@api.post("/admin/login")
def admin_login():
    d = request.get_json(silent=True) or {}
    limited = sec.guard("admin-login", limit=6, window=300,
                        key_extra=sec.clean((d or {}).get("email"), 120) or "single")
    if limited: return limited
    email = sec.clean_email(d.get("email"))
    pw = d.get("password") or ""
    if not pw:
        return jsonify(ok=False, error="Password is required."), 400
    if not email:
        email = authmod.sole_admin_email()
        if not email:
            # several admin accounts -> the single-account convenience cannot
            # know which shared-password account to open
            return jsonify(ok=False, error="Enter the admin email address to sign in."), 400
    # ADMIN_MASTER_PASSWORD is the primary credential: checked first inside
    # auth.verify_login(), read live from the environment, so a new value
    # saved in the Render dashboard works on the very next attempt - no
    # restart, no database update. ADMIN_BOOTSTRAP_PASSWORD stays as the
    # secondary/permanent credential, and only CONFIGURED admin accounts can
    # ever be opened (no enumeration).
    known = authmod.is_known_admin(email)
    via_master = known and authmod.master_password_matches(pw)
    # identical response for unknown email vs wrong password (no enumeration)
    ok = via_master or (known and authmod.verify_login(email, pw))
    if not ok:
        audit(email or "?", "admin.login_failed", "bad credentials", _ip())
        return jsonify(ok=False, error="Invalid email or password."), 401
    authmod.login(email)
    sec.clear_rate("admin-login", email)
    audit(email, "admin.login",
          "master password" if via_master else "password", _ip())
    return jsonify(ok=True, email=email, csrf=sec.issue_csrf())

@api.post("/admin/logout")
def admin_logout():
    actor = authmod.current_admin()
    if actor: audit(actor, "admin.logout", "", _ip())
    authmod.logout()
    return jsonify(ok=True, csrf=sec.issue_csrf())

@api.get("/admin/session")
def admin_session():
    a = authmod.current_admin()
    return jsonify(ok=True, authenticated=bool(a), email=a, csrf=sec.issue_csrf())

# ------------------------------------------------------------ admin: stock
@api.get("/admin/stock")
@authmod.require_admin
def admin_stock():
    rows = _stock_rows_for_read()
    if rows is None:
        return jsonify(ok=False, error="Stock is temporarily unavailable."), 503
    rows = sorted((dict(r) for r in rows),
                  key=lambda r: (str(r.get("product_id") or ""), str(r.get("variant_key") or "")))
    return jsonify(ok=True, items=rows)

@api.put("/admin/stock")
@authmod.require_admin
@sec.require_csrf
def admin_stock_set():
    d = request.get_json(silent=True) or {}
    pid = sec.clean(d.get("productId"), 64)
    variant = sec.clean(d.get("variant"), 64) or "__default__"
    label = sec.clean(d.get("label"), 120) or None
    qty = sec.clean_int(d.get("qty"), None, 0, 10**7)
    thr = sec.clean_int(d.get("lowThreshold"), Config.LOW_STOCK_THRESHOLD, 0, 10**7)
    if not pid or qty is None:
        return jsonify(ok=False, error="productId and qty are required."), 400
    now = datetime.datetime.utcnow().isoformat(timespec="seconds")

    # The product row is the source of truth (it is what checkout guards and
    # decrements), so the setter runs FIRST: only when it lands is the legacy
    # label/threshold row written. The old order - legacy only - is how the
    # manager said 10 while the shop kept selling from a row that said 24.
    set_result = catalog_mod.set_variant_stock(pid, qty,
                                               option_key=None if variant == "__default__" else variant,
                                               actor=authmod.current_admin())
    if set_result is None:
        return jsonify(ok=False, error="That product does not exist."), 404
    if set_result is False:
        return jsonify(ok=False, error="Stock could not be saved to the catalogue. No changes were made."), 503

    if catalog_mod._prod_source():
        from supabase_store import load_variant_stock_strict, replace_variant_stock_strict
        rows = load_variant_stock_strict()
        if rows is None:
            rows = []
        updated = []
        found = False
        for row in rows:
            row = dict(row)
            if str(row.get("product_id") or "") == pid and str(row.get("variant_key") or "__default__") == variant:
                row.update({"product_id": pid, "variant_key": variant, "variant_label": label or row.get("variant_label"),
                            "qty": qty, "low_threshold": thr, "updated_at": now})
                found = True
            updated.append(row)
        if not found:
            updated.append({"product_id": pid, "variant_key": variant, "variant_label": label,
                            "qty": qty, "low_threshold": thr, "updated_at": now})
        saved = replace_variant_stock_strict(updated)
        if saved is None:
            return jsonify(ok=False, error="Stock could not be saved to Supabase. No changes were made."), 503
        items = sorted((dict(r) for r in saved),
                       key=lambda r: (str(r.get("product_id") or ""), str(r.get("variant_key") or "")))
    else:
        execute("INSERT INTO variant_stock (product_id, variant_key, variant_label, qty, low_threshold, updated_at) "
                "VALUES (?,?,?,?,?,?) ON CONFLICT(product_id, variant_key) DO UPDATE SET "
                "qty=excluded.qty, low_threshold=excluded.low_threshold, "
                "variant_label=COALESCE(excluded.variant_label, variant_stock.variant_label), updated_at=excluded.updated_at",
                (pid, variant, label, qty, thr, now))
        items = [dict(r) for r in query(
            "SELECT product_id, variant_key, variant_label, qty, low_threshold, updated_at "
            "FROM variant_stock ORDER BY product_id, variant_key")]
        if Config.SUPABASE_URL and Config.SUPABASE_SERVICE_ROLE_KEY:
            try:
                from supabase_store import save_variant_stock
                save_variant_stock(items)
            except Exception:
                pass
    audit(authmod.current_admin(), "stock.set", f"{pid}/{variant} = {qty}", _ip())
    _invalidate_catalog_cache()
    return jsonify(ok=True, item=next((r for r in items if r.get("product_id") == pid and
                                       (r.get("variant_key") or "__default__") == variant), None),
                   items=items,
                   product={"id": set_result.get("id"), "stock": set_result.get("stock"),
                            "stock_quantity": set_result.get("stock_quantity"),
                            "optionStock": set_result.get("optionStock")})

@api.get("/admin/low-stock")
@authmod.require_admin
def low_stock():
    rows = _stock_rows_for_read()
    if rows is None:
        return jsonify(ok=False, error="Stock is temporarily unavailable."), 503
    items = [dict(r) for r in rows if int(r.get("qty") or 0) <= int(r.get("low_threshold") or 0)]
    items.sort(key=lambda r: int(r.get("qty") or 0))
    return jsonify(ok=True, count=len(items), items=items)

# --------------------------------------------------- admin: needs attention
@api.get("/admin/needs-attention")
@authmod.require_admin
def admin_needs_attention():
    """The small, actionable dashboard queue: pending orders, products at
    five or fewer units, and pending orders waiting longer than 24 hours."""
    try:
        pending_rows = query("SELECT id, payload, email, customer_name, phone, country, city, zone, address, "
                             "note, payment, proof_url, items_count, total, currency, source, status, at, updated_at "
                             "FROM orders WHERE status='pending' ORDER BY at DESC LIMIT 500")
    except Exception:
        current_app.logger.exception("Needs-attention order read failed")
        return jsonify(ok=False,
                       error="Dashboard data is temporarily unavailable. Order status could not be verified; no all-clear result is available."), 503
    pending = [_order_row(row) for row in pending_rows]
    cutoff = datetime.datetime.utcnow() - datetime.timedelta(hours=24)

    def older_than_day(value):
        try:
            raw = str(value or "").replace("Z", "+00:00")
            parsed = datetime.datetime.fromisoformat(raw)
            if parsed.tzinfo is not None:
                parsed = parsed.astimezone(datetime.timezone.utc).replace(tzinfo=None)
            return parsed <= cutoff
        except (TypeError, ValueError, OverflowError):
            return False

    stale = [row for row in pending if older_than_day(row.get("at"))]
    stock_rows = _stock_rows_for_read()
    if stock_rows is None:
        return jsonify(ok=False,
                       error="Stock data is temporarily unavailable. Inventory could not be verified; no all-clear result is available."), 503
    try:
        products = {str(p.get("id")): p for p in _merged_products_cached()}
    except Exception:
        current_app.logger.exception("Needs-attention product read failed")
        return jsonify(ok=False,
                       error="Dashboard data is temporarily unavailable. Product and stock status could not be verified; no all-clear result is available."), 503
    import supplier_alerts
    alert_ledger = supplier_alerts.read_ledger()
    low_stock = []
    out_of_stock = []
    supplier_out_of_stock = []
    supplier_low_stock = []
    for row in stock_rows:
        qty = int(row.get("qty") or 0)
        threshold = max(0, min(5, int(row.get("low_threshold") or Config.LOW_STOCK_THRESHOLD)))
        item = dict(row)
        product = products.get(str(row.get("product_id") or "")) or {}
        item["name"] = product.get("name") or row.get("variant_label") or row.get("product_id")
        if qty <= threshold:
            low_stock.append(item)
        if qty <= 0:
            # The plain "Out of stock" queue the dashboard shows as its own
            # compact bar (owner request 2026-10-05). It is deliberately
            # separate from the supplier-linked queue: a sold-out product
            # without a supplier link still has to be visible somewhere.
            out_of_stock.append(item)
        # Supplier queues: only a supplier low/out that is still NEW (unseen)
        # for an item the shop is selling (active on the website and in stock).
        # Seen drops, variants the owner already zeroed, and hidden/trashed
        # products are left out, so the dashboard matches Supplier Alerts.
        supplier_status = str(product.get("supplier_status") or "ok")
        if supplier_status in ("out_of_stock", "low_stock"):
            variant = "" if row.get("variant_key") in (None, "", "__default__") else str(row.get("variant_key"))
            if (catalog_mod.supplier_alert_sellable(product, variant)
                    and supplier_alerts.unseen_for(alert_ledger, row.get("product_id"), variant)):
                if supplier_status == "out_of_stock":
                    supplier_out_of_stock.append(item)
                else:
                    supplier_low_stock.append(item)
    stock_sort = lambda row: (int(row.get("qty") or 0), str(row.get("name") or ""))
    # Only the FIRST page of each queue is shipped: the dashboard renders the
    # count on a summary line and pages the list on demand, so a 900-row
    # queue must not turn one dashboard refresh into a 900-row payload.
    queue_limit = 200
    low_stock.sort(key=stock_sort)
    out_of_stock.sort(key=stock_sort)
    supplier_out_of_stock.sort(key=stock_sort)
    supplier_low_stock.sort(key=stock_sort)
    supplier_warnings = supabase_store.load_supplier_sync_warnings()
    return jsonify(ok=True, pending=pending, stale=stale, lowStock=low_stock[:queue_limit],
                   outOfStock=out_of_stock[:queue_limit],
                   supplierOutOfStock=supplier_out_of_stock[:queue_limit],
                   supplierLowStock=supplier_low_stock[:queue_limit],
                   supplierWarnings=supplier_warnings,
                   counts={"pending": len(pending), "stale": len(stale),
                           "lowStock": len(low_stock),
                           "outOfStock": len(out_of_stock),
                           "supplierOutOfStock": len(supplier_out_of_stock),
                           "supplierLowStock": len(supplier_low_stock),
                           "supplierWarnings": len(supplier_warnings)})


# --------------------------------------------------------- admin: analytics
@api.get("/admin/most-viewed")
@authmod.require_admin
def admin_most_viewed():
    limit = sec.clean_int(request.args.get("limit"), 20, 1, 200)
    rows = query("SELECT product_id, views, updated_at FROM product_views ORDER BY views DESC LIMIT ?", (limit,))
    return jsonify(ok=True, items=[dict(r) for r in rows])

@api.get("/admin/audit")
@authmod.require_admin
def admin_audit():
    limit = sec.clean_int(request.args.get("limit"), 50, 1, 500)
    rows = query("SELECT actor, action, detail, ip, at FROM audit_log ORDER BY id DESC LIMIT ?", (limit,))
    return jsonify(ok=True, items=[dict(r) for r in rows])

# ------------------------------------------------------- admin: analytics
@api.get("/admin/analytics")
@authmod.require_admin
def admin_analytics():
    """Dashboard payload: traffic, top pages, top products, conversion."""
    days = sec.clean_int(request.args.get("days"), 30, 1, 400)
    return jsonify(analytics_mod.report(days))

@api.get("/admin/live")
@authmod.require_admin
def admin_live():
    return jsonify(ok=True, windowSeconds=Config.LIVE_WINDOW_SECONDS,
                   visitors=analytics_mod.live_now(),
                   activity=analytics_mod.recent_activity())


@api.get("/admin/searches")
@authmod.require_admin
def admin_searches():
    """What customers searched for: top terms, misses and the raw feed."""
    days = sec.clean_int(request.args.get("days"), 30, 1, 400)
    limit = sec.clean_int(request.args.get("limit"), 20, 1, 200)
    return jsonify(analytics_mod.search_report(days, limit))


@api.get("/admin/job-failures")
@authmod.require_admin
def admin_job_failures():
    """Background-worker crash reports, newest first.

    One row per failed scheduler tick or notification send, with the
    exception type, the stack trace, the process memory at the time and
    the payload id the job was working on - the detail that "background
    scheduler workers are not healthy" never carried.
    """
    import observability
    limit = sec.clean_int(request.args.get("limit"), 50, 1, 500)
    page = sec.clean_int(request.args.get("page"), 1, 1, 10000)
    job = sec.clean(request.args.get("job"), 120)
    rows = observability.recent_stored(limit=500, job=job or None)
    total = len(rows)
    start = (page - 1) * limit
    items = rows[start:start + limit]
    health = None
    if Config.SCHEDULER_ENABLED and Config.ENV != "testing":
        try:
            import scheduler
            health = scheduler.health_snapshot(repair=False)
        except Exception:
            health = None
    return jsonify(ok=True, count=len(items), total=total, page=page,
                   pages=max(1, -(-total // limit)), limit=limit,
                   failures=items, background=health)


@api.get("/admin/memory")
@authmod.require_admin
def admin_memory():
    """Free-tier memory state: RSS, collector counters and last idle recycle.

    Read-only and cheap (it never touches Supabase), so the owner can watch a
    deployed instance settle without opening a shell.
    """
    import memory_manager
    stats = memory_manager.stats()
    try:
        import scheduler
        stats["background"] = {"rssMb": scheduler._health.get("rssMb"),
                               "idleRecycles": scheduler._health.get("idleRecycles") or 0,
                               "restarts": scheduler._health.get("restarts") or 0}
    except Exception:
        stats["background"] = {}
    return jsonify(ok=True, memory=stats,
                   limits={"idleSeconds": memory_manager.IDLE_SECONDS,
                           "gcIntervalSeconds": memory_manager.GC_INTERVAL_SECONDS,
                           "bufferBytes": 3 * 1024 * 1024})


@api.post("/admin/memory/recycle")
@authmod.require_admin
@sec.require_csrf
def admin_memory_recycle():
    """Recycle idle pools + caches and return freed pages to the OS.

    The owner's "self-heal without Restart Service" control. It is safe at any
    time: a request in flight makes it a no-op unless ``?force=1`` is passed,
    and a normal request simply rebuilds whatever it needs.
    """
    import memory_manager
    force = request.args.get("force") == "1"
    report = memory_manager.recycle_idle_pools(force=force)
    audit(authmod.current_admin(), "memory.recycled",
          str(report.get("reason") or ""), _ip())
    return jsonify(ok=True, report=report, memory=memory_manager.stats())


@api.delete("/admin/job-failures/<int:fid>")
@authmod.require_admin
@sec.require_csrf
def admin_job_failure_delete(fid):
    """Delete one resolved crash report from the Background Job Failures
    panel. Owner request 2026-09-28: a report the owner has already looked
    at should not have to sit there forever."""
    import observability
    removed = observability.delete_stored([fid])
    if not removed:
        return jsonify(ok=False, error="That crash report is no longer there."), 404
    audit(authmod.current_admin(), "job_failure.deleted", str(fid), _ip())
    return jsonify(ok=True, id=fid, deleted=True)


@api.delete("/admin/job-failures")
@authmod.require_admin
@sec.require_csrf
def admin_job_failures_clear():
    """Clear every stored crash report, or only one job's reports with
    ?job=. A bulk "Clear all" companion to the per-report delete above."""
    import observability
    job = sec.clean(request.args.get("job"), 120)
    removed = observability.clear_stored(job or None)
    audit(authmod.current_admin(), "job_failure.cleared",
          f"job={job or 'all'} count={removed}", _ip())
    return jsonify(ok=True, cleared=removed)

# ------------------------------------------------------------ admin: sales
@api.get("/admin/sales")
@authmod.require_admin
def admin_sales():
    """Confirmed-only sales totals; pending orders are counted separately.

    ``from``/``to`` are optional inclusive HTML date filters and ``q`` searches
    customer/order/product text in the stored order payload.
    """
    raw = (request.args.get("days") or "30").strip().lower()
    days = "all" if raw == "all" else sec.clean_int(raw, 30, 1, 3650)
    # The Sales tab's timeframe switch: today / week / month / year. Explicit
    # from/to dates still win, and an unknown value falls back to `days`.
    period = sec.clean(request.args.get("period"), 16).lower()
    report = analytics_mod.sales_report(
        days, date_from=request.args.get("from"), date_to=request.args.get("to"),
        search=request.args.get("q"), period=period)
    # Mark the costless orders that already sit in a pushed (immutable) batch,
    # so the Sales tab's inline editor can say "locked" instead of letting the
    # owner type a figure that could never be saved.
    missing = report.get("missingCostOrders") or []
    if missing:
        try:
            batches = _accounting_batches() or []
            archived = _accounting_archived_ids(batches)
        except Exception:
            archived = set()
        for row in missing:
            row["archived"] = str(row.get("id") or "") in archived
    return jsonify(report)

@api.get("/admin/sales.csv")
@authmod.require_admin
def admin_sales_csv():
    raw = (request.args.get("days") or "30").strip().lower()
    days = "all" if raw == "all" else sec.clean_int(raw, 30, 1, 3650)
    body = analytics_mod.sales_csv(
        days, date_from=request.args.get("from"), date_to=request.args.get("to"),
        search=request.args.get("q"),
        period=sec.clean(request.args.get("period"), 16).lower())
    resp = make_response("\ufeff" + body)
    resp.headers["Content-Type"] = "text/csv; charset=utf-8"
    resp.headers["Content-Disposition"] = "attachment; filename=jaura-sales.csv"
    return resp


# -------------------------------------------------------- admin: accounting
_ACCOUNTING_MAX_BATCH_ORDERS = 500


def _accounting_uses_supabase():
    return bool(catalog_mod._prod_source())


def _accounting_orders():
    """Confirmed-order source, uncapped across years and strict in production."""
    if _accounting_uses_supabase():
        return supabase_store.load_confirmed_orders_for_accounting()
    rows = query(
        "SELECT id, payload, total, currency, status, at, updated_at, customer_name "
        "FROM orders WHERE status='confirmed' ORDER BY at DESC")
    return [dict(row) for row in rows]


def _accounting_batches():
    if _accounting_uses_supabase():
        return supabase_store.load_accounting_batches()
    row = one("SELECT value FROM growth_settings WHERE key=?",
              (supabase_store.ACCOUNTING_BATCHES_KEY,))
    if not row or not row["value"]:
        return []
    try:
        value = json.loads(row["value"])
    except (TypeError, ValueError):
        return []
    return value if isinstance(value, list) else []


def _accounting_save_batches(batches):
    serialized = json.dumps(list(batches or []), ensure_ascii=False,
                            separators=(",", ":"))
    if _accounting_uses_supabase():
        if not supabase_store.save_accounting_batches(batches):
            return False
    try:
        execute(
            "INSERT INTO growth_settings (key,value) VALUES (?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (supabase_store.ACCOUNTING_BATCHES_KEY, serialized))
    except Exception as exc:
        # Supabase is the production source; the local database is just its
        # cache, so a cache-only failure must not undo a confirmed remote save.
        if not _accounting_uses_supabase():
            print(f"[accounting] local batch archive failed: {exc}")
            return False
    return True


def _accounting_load_order(order_id):
    if _accounting_uses_supabase():
        return supabase_store.load_order_for_accounting(order_id)
    row = one(
        "SELECT id,payload,total,currency,status,at,updated_at,customer_name "
        "FROM orders WHERE id=?", (order_id,))
    return dict(row) if row else {}


def _accounting_save_order(order, payload):
    oid = str(accounting_mod.order_value(order, "id") or "")
    now = _utcnow()
    encoded = json.dumps(payload, ensure_ascii=False)
    if _accounting_uses_supabase():
        if not supabase_store.update_order(oid, payload=payload):
            return False
    try:
        execute("UPDATE orders SET payload=?, updated_at=? WHERE id=?",
                (encoded, now, oid))
    except Exception as exc:
        if not _accounting_uses_supabase():
            print(f"[accounting] local order write failed: {exc}")
            return False
    return True


def _accounting_archived_ids(batches):
    archived = set()
    for batch in batches or []:
        if not isinstance(batch, dict):
            continue
        for oid in batch.get("orderIds") or []:
            if oid:
                archived.add(str(oid))
    return archived


def _accounting_expenses():
    """Manual expense records (purchases, payouts, bank fees)."""
    if _accounting_uses_supabase():
        return supabase_store.load_accounting_expenses()
    row = one("SELECT value FROM growth_settings WHERE key=?",
              (supabase_store.ACCOUNTING_EXPENSES_KEY,))
    if not row or not row["value"]:
        return []
    try:
        value = json.loads(row["value"])
    except (TypeError, ValueError):
        return []
    return value if isinstance(value, list) else []


def _accounting_save_expenses(expenses):
    serialized = json.dumps(list(expenses or []), ensure_ascii=False,
                            separators=(",", ":"))
    if _accounting_uses_supabase():
        if not supabase_store.save_accounting_expenses(expenses):
            return False
    try:
        execute(
            "INSERT INTO growth_settings (key,value) VALUES (?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (supabase_store.ACCOUNTING_EXPENSES_KEY, serialized))
    except Exception as exc:
        if not _accounting_uses_supabase():
            print(f"[accounting] local expense write failed: {exc}")
            return False
    return True


def _accounting_sourcing_batches():
    """Sourcing / pre-order batches (mutable buying-trip worksheets)."""
    if _accounting_uses_supabase():
        return supabase_store.load_accounting_sourcing_batches()
    row = one("SELECT value FROM growth_settings WHERE key=?",
              (supabase_store.ACCOUNTING_SOURCING_KEY,))
    if not row or not row["value"]:
        return []
    try:
        value = json.loads(row["value"])
    except (TypeError, ValueError):
        return []
    return value if isinstance(value, list) else []


def _accounting_save_sourcing_batches(batches):
    serialized = json.dumps(list(batches or []), ensure_ascii=False,
                            separators=(",", ":"))
    if _accounting_uses_supabase():
        if not supabase_store.save_accounting_sourcing_batches(batches):
            return False
    try:
        execute(
            "INSERT INTO growth_settings (key,value) VALUES (?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (supabase_store.ACCOUNTING_SOURCING_KEY, serialized))
    except Exception as exc:
        if not _accounting_uses_supabase():
            print(f"[accounting] local sourcing batch write failed: {exc}")
            return False
    return True


def _accounting_sourcing_order_row(entry):
    """The few order figures a sourcing batch needs to show its own revenue.

    Sent alongside the batch so the browser never has to guess at an order the
    staging queue has already cleared (a pushed order still sold its goods and
    must keep counting toward the trip's profit).
    """
    return {
        "id": str(entry.get("id") or ""),
        "currency": accounting_mod.normalize_currency(entry.get("currency")) or "NGN",
        "customer": str(entry.get("customer") or ""),
        "date": str(entry.get("date") or "")[:10],
        "saleAmount": accounting_mod.amount(entry.get("saleAmount")),
        "discount": accounting_mod.amount(entry.get("discount")),
        "supplierCostInCurrency": accounting_mod.amount(
            entry.get("supplierCostInCurrency")),
        "deliveryExpense": accounting_mod.amount(entry.get("deliveryExpense")),
        "profitOverrideActive": bool(entry.get("profitOverrideActive")),
        "archived": bool(entry.get("archived")),
    }


def _accounting_sourcing_payload(batches, entries):
    """Batches with their computed Total Spent / Revenue / Net Profit."""
    by_id = {str(entry.get("id")): entry for entry in (entries or [])
             if isinstance(entry, dict)}
    cleaned = accounting_mod.clean_sourcing_batches(batches or [])
    out = []
    for batch in cleaned:
        currency = accounting_mod.normalize_currency(batch.get("currency")) or "NGN"
        rows = [by_id[str(oid)] for oid in batch.get("orderIds") or []
                if str(oid) in by_id
                and (accounting_mod.normalize_currency(
                    by_id[str(oid)].get("currency")) or "NGN") == currency]
        out.append(dict(
            batch,
            orders=[_accounting_sourcing_order_row(entry) for entry in rows],
            totals=accounting_mod.sourcing_batch_totals(batch, rows)))
    return out


def _accounting_settings_defaults():
    import google_sheets
    return {
        "startingBalanceNgn": 0,
        "startingBalanceCfa": 0,
        # Pushes are intentionally fixed to the workbook selected by the owner.
        "referenceSpreadsheetId": google_sheets.reference_spreadsheet_id(),
    }


def _accounting_settings():
    """Accounting desk settings: starting balances + reference workbook."""
    import google_sheets
    defaults = _accounting_settings_defaults()
    if _accounting_uses_supabase():
        stored = supabase_store.load_accounting_settings()
        if stored is None:
            return None
    else:
        row = one("SELECT value FROM growth_settings WHERE key=?",
                  (supabase_store.ACCOUNTING_SETTINGS_KEY,))
        stored = {}
        if row and row["value"]:
            try:
                stored = json.loads(row["value"])
            except (TypeError, ValueError):
                stored = {}
    merged = dict(defaults)
    if isinstance(stored, dict):
        for key in defaults:
            if key in stored:
                merged[key] = stored[key]
    # Starting Profit / Opening Balance: the canonical keys plus the aliases
    # the accounting desk input box may post (startingProfit* / openingBalance*).
    merged["startingBalanceNgn"] = accounting_mod.starting_profit(merged, "NGN")
    merged["startingBalanceCfa"] = accounting_mod.starting_profit(merged, "CFA")
    merged["startingProfitNgn"] = merged["startingBalanceNgn"]
    merged["startingProfitCfa"] = merged["startingBalanceCfa"]
    # Legacy saved IDs are ignored; all views expose the required fixed target.
    merged["referenceSpreadsheetId"] = google_sheets.reference_spreadsheet_id()
    return merged


def _accounting_save_settings(patch):
    """Save Accounting settings, including the Starting Profit / Opening Balance.

    Accepts the canonical ``startingBalanceNgn`` / ``startingBalanceCfa`` keys
    and the ``startingProfit*`` / ``openingBalance*`` aliases, so the input box
    at the top of the accounting desk can name the figure the way the owner
    does. The balance itself is never mutated by a save here - only the
    starting point the new batches accumulate onto.
    """
    patch = patch if isinstance(patch, dict) else {}
    current = _accounting_settings() or _accounting_settings_defaults()
    for currency, suffix, label in (("NGN", "Ngn", "Starting profit / opening NGN balance"),
                                    ("CFA", "Cfa", "Starting profit / opening FCFA balance")):
        for key in (f"startingBalance{suffix}", f"startingProfit{suffix}",
                    f"openingBalance{suffix}"):
            if key in patch:
                value = accounting_mod.editable_amount(patch.get(key))
                if value is None:
                    return None, f"{label} must be a non-negative whole amount."
                current[f"startingBalance{suffix}"] = value
                break
    current["startingProfitNgn"] = current.get("startingBalanceNgn", 0)
    current["startingProfitCfa"] = current.get("startingBalanceCfa", 0)
    if "referenceSpreadsheetId" in patch:
        import google_sheets
        requested = google_sheets.extract_spreadsheet_id(
            sec.clean(patch.get("referenceSpreadsheetId"), 200))
        target = google_sheets.reference_spreadsheet_id()
        if requested and requested != target:
            return None, "The accounting Google Sheets destination is fixed and cannot be redirected."
        current["referenceSpreadsheetId"] = target
    serialized = json.dumps(current, ensure_ascii=False, separators=(",", ":"))
    if _accounting_uses_supabase():
        if not supabase_store.save_accounting_settings(current):
            return None, "The accounting settings could not be saved to Supabase."
    try:
        execute(
            "INSERT INTO growth_settings (key,value) VALUES (?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (supabase_store.ACCOUNTING_SETTINGS_KEY, serialized))
    except Exception as exc:
        if not _accounting_uses_supabase():
            print(f"[accounting] local settings write failed: {exc}")
            return None, "The accounting settings could not be saved."
    return current, ""


def _accounting_order_entry(order, archived_ids=None, payload=None):
    if payload is not None:
        order = dict(order or {})
        order["payload"] = payload
    return accounting_mod.entry_from_order(order, archived_ids)


# Every field a batch snapshot keeps, so a batch's own profit can be
# recalculated later (e.g. after a Batch Transportation Fee is logged) without
# touching the live order rows again.
_ACCOUNTING_BATCH_SNAPSHOT_FIELDS = (
    "id", "date", "customer", "itemsSummary", "currency", "saleAmount",
    "discount", "discountPercent", "lineItems", "supplierCostNgn", "supplierCostCfa",
    "supplierUnitPriceNgn", "supplierQty", "supplierLink",
    "supplierCostInCurrency", "deliveryExpense", "deliveryExpenseNgn",
    "deliveryExpenseCfa", "calculatedProfit", "profitOverride",
    "profitOverrideActive", "netProfit", "netCashProfit",
    "exchangeRate", "notes", "legacySnapshot")


def _accounting_batch_snapshot(entry):
    return {key: entry.get(key) for key in _ACCOUNTING_BATCH_SNAPSHOT_FIELDS}


def _accounting_batch_transport_fee(raw):
    """Parse the optional single Batch Transportation Fee box.

    Returns ``(fee, error)``. A blank/missing box means ``None`` - the batch
    falls back to the individual per-order transport fees. Any present value
    (including an explicit 0) is logged as the ONE transport cost for the
    whole batch.
    """
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None, ""
    value = accounting_mod.validated_amount(raw)
    if value is None:
        return None, "Batch transportation fee must be a non-negative whole amount."
    return value, ""


def _accounting_batch_custom_cost(raw):
    """Parse the optional "other costs for this batch" box. (amount, error).

    Blank/missing means 0 - no extra cost line. Like every other ledger amount
    it is a non-negative whole figure in the batch's own currency; a correction
    that ADDS money belongs in the net-profit override instead.
    """
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return 0, ""
    value = accounting_mod.validated_amount(raw)
    if value is None:
        return 0, "Custom batch cost must be a non-negative whole amount."
    return value, ""


def _accounting_net_profit_override(raw):
    """Parse the owner's hand-set net profit. (value, error).

    ``None`` means "no override - use the calculator". Any whole number is
    accepted, negatives included, because a batch can genuinely have lost money
    and the ledger has to be able to say so.
    """
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None, ""
    parsed = accounting_mod.decimal_value(raw, None)
    if parsed is None or not parsed.is_finite():
        return None, "Net profit override must be a whole number."
    from decimal import Decimal as _Decimal, ROUND_HALF_UP as _HALF_UP
    if abs(parsed) > _Decimal("1000000000000"):
        return None, "Net profit override is too large to record."
    return int(parsed.quantize(_Decimal("1"), rounding=_HALF_UP)), ""


def _accounting_batch_document(batch_id, name, now, currency, order_ids,
                               snapshot_rows, *, batch_transport_fee=None,
                               custom_cost=None, **extra):
    """Build one batch record with its transport mode made explicit."""
    totals = accounting_mod.batch_totals(snapshot_rows, currency,
                                         batch_transport_fee, custom_cost)
    batch = {
        "id": batch_id,
        "name": name,
        "createdAt": now,
        "currency": currency,
        "orderIds": list(order_ids),
        "orders": snapshot_rows,
        "totals": totals,
        "transportSource": "batch" if batch_transport_fee is not None else "per-order",
    }
    if batch_transport_fee is not None:
        batch["batchTransportFee"] = batch_transport_fee
    if custom_cost:
        batch["customCost"] = custom_cost
    batch.update(extra)
    return batch


@api.get("/admin/accounting")
@authmod.require_admin
def admin_accounting():
    orders = _accounting_orders()
    if orders is None:
        return jsonify(ok=False, error="The accounting ledger could not be read from Supabase."), 503
    batches = _accounting_batches()
    if batches is None:
        return jsonify(ok=False, error="Archived batches could not be read from Supabase."), 503
    archived_ids = _accounting_archived_ids(batches)
    include_deleted = request.args.get("includeDeleted") == "true"
    # The accounting desk is a STAGING queue: pushed (archived) orders are
    # cleared off it the moment they are pushed, so the workspace stays clean
    # and a sale can never be counted twice. ?includeArchived=true brings the
    # archived rows back for auditing.
    include_archived = request.args.get("includeArchived") == "true"
    entries = []
    # Every confirmed order's entry, archived or not. Sourcing batches keep
    # counting an order after it has been pushed to Google Sheets, so their
    # revenue must not vanish the moment the staging queue clears.
    all_entries = {}
    invalid_currency_orders = []
    for order in orders:
        if not isinstance(order, dict) and not hasattr(order, "keys"):
            continue
        if not accounting_mod.order_currency(order):
            invalid_currency_orders.append(str(
                accounting_mod.order_value(order, "id") or "(unknown order)"))
            continue
        entry = _accounting_order_entry(order, archived_ids)
        if not entry["deleted"]:
            all_entries[str(entry["id"])] = entry
        if entry["archived"] and not include_archived:
            continue
        if include_deleted or not entry["deleted"]:
            entries.append(entry)
    expenses_raw = _accounting_expenses()
    if expenses_raw is None:
        return jsonify(ok=False, error="Manual expenses could not be read from Supabase."), 503
    expenses = accounting_mod.clean_expenses(expenses_raw)
    settings = _accounting_settings()
    if settings is None:
        return jsonify(ok=False, error="Accounting settings could not be read from Supabase."), 503
    balances = accounting_mod.bank_balances(batches, expenses, settings)
    sourcing_raw = _accounting_sourcing_batches()
    if sourcing_raw is None:
        return jsonify(ok=False, error="Sourcing batches could not be read from Supabase."), 503
    # Sourcing batches are mutable buying-trip worksheets, separate from the
    # immutable pushed-batch archive. Their revenue is read from the same
    # staged-order entries the desk already has, so the numbers on screen and
    # the numbers in the JSON can never disagree.
    sourcing_batches = _accounting_sourcing_payload(
        sourcing_raw, list(all_entries.values()))
    import google_sheets
    response = jsonify(
        ok=True,
        entries=entries,
        sourcingBatches=sourcing_batches,
        sourcingSummary=accounting_mod.sourcing_summary(
            sourcing_raw, list(all_entries.values())),
        invalidCurrencyOrders=invalid_currency_orders,
        batches=[batch for batch in batches if isinstance(batch, dict)],
        archivedOrderIds=sorted(archived_ids),
        expenses=expenses,
        settings=settings,
        balances=balances,
        currentExchangeRate=float(accounting_mod.current_exchange_rate()),
        legacyRate=float(accounting_mod.LEGACY_RATE),
        google=google_sheets.integration_status(),
        # This is a public workbook identifier selected by the owner; pushes
        # still validate its native Google Sheets MIME type before writing.
        googleSheetId=google_sheets.REFERENCE_SPREADSHEET_ID,
        googleSheetTitle=google_sheets.REFERENCE_WORKBOOK_LABEL,
        transportFeeHint=("Fill Batch Transportation Fee once for the whole "
                          "batch, or leave it blank to add up the per-order "
                          "transport fees."),
        totals={"stagedOrders": len(entries),
                "archivedOrders": len(archived_ids),
                "legacySnapshots": sum(1 for entry in entries if entry["legacySnapshot"])},
    )
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


def _accounting_summary_json(status=200, **payload):
    response = jsonify(**payload)
    response.status_code = status
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


@api.get("/admin/accounting/summary")
@authmod.require_admin
def admin_accounting_summary():
    """Four-card summary sourced from the connected owner's Google ledger."""
    import google_sheets
    raw_currency = request.args.get("currency")
    currency = (accounting_mod.normalize_currency(raw_currency)
                if raw_currency not in (None, "") else "NGN")
    if not currency:
        return _accounting_summary_json(
            status=400, ok=False, error="Choose NGN or CFA / XOF currency.")
    period = sec.clean(request.args.get("period"), 16).lower()
    if period not in ("week", "month", "year"):
        period = "month"
    batch = sec.clean(request.args.get("batch"), 100)
    google = google_sheets.integration_status()
    if google.get("connected"):
        try:
            ledger = google_sheets.read_ledger(currency)
            summary = google_sheets.summarize(ledger, period=period, batch=batch)
            return _accounting_summary_json(ok=True, google=google,
                                            summary=summary, error="")
        except google_sheets.GoogleSheetsError as exc:
            # Keep the admin desk usable (and the Drive buttons live) while
            # reporting that totals could not be refreshed from the source.
            return _accounting_summary_json(ok=True, google=google, summary=None,
                                            error=str(exc)[:240])

    orders = _accounting_orders()
    if orders is None:
        return _accounting_summary_json(
            status=503, ok=False, google=google,
            error="Confirmed orders are temporarily unavailable.")
    valid_orders = [order for order in orders
                    if (isinstance(order, dict) or hasattr(order, "keys"))
                    and accounting_mod.order_currency(order)]
    invalid_count = sum(1 for order in orders
                        if (isinstance(order, dict) or hasattr(order, "keys"))
                        and not accounting_mod.order_currency(order))
    entries = [accounting_mod.entry_from_order(order) for order in valid_orders]
    summary = google_sheets.aggregate_fallback(
        entries, currency, period=period, batch=batch)
    warning = (f"{invalid_count} order(s) with unsupported currency were excluded."
               if invalid_count else "")
    return _accounting_summary_json(ok=True, google=google,
                                    summary=summary, error=warning)


@api.get("/admin/accounting/google/verify")
@authmod.require_admin
def admin_accounting_google_verify():
    """Prove the Google Drive sync path end to end, without writing anything.

    The accounting desk's "Test Google sync" button calls this once the app is
    redeployed with real credentials: it reports whether the OAuth client is
    configured, whether the owner's token is still valid (refreshing it when
    needed), and whether the NGN / FCFA ledgers and the reference workbook can
    be read.
    """
    import google_sheets
    settings = _accounting_settings() or {}
    try:
        report = google_sheets.verify_sync(
            google_sheets.reference_spreadsheet_id(settings), settings=settings)
    except Exception as exc:                     # never 500 the admin desk
        report = {"ok": False, "configured": google_sheets.configured(),
                  "connected": False, "email": "", "steps": [],
                  "ledgers": {}, "reference": {"id": "", "title": "", "tabs": []},
                  "message": f"{type(exc).__name__}: {str(exc)[:200]}"}
    response = jsonify(ok=True, google=google_sheets.integration_status(),
                       verification=report)
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


@api.post("/admin/accounting/google/refresh")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_google_refresh():
    """Force a fresh Sheets access token, then report the live connection.

    The ledger push already refreshes on its own, but a token that expired
    overnight used to turn the first manual push into a red error with no way
    to recover except reconnecting OAuth. This is the one-click recovery the
    accounting desk exposes, and every caller gets a toast-ready message.
    """
    import google_sheets
    try:
        report = google_sheets.refresh_connection()
    except Exception as exc:
        report = {"ok": False, "error": f"{type(exc).__name__}: {str(exc)[:200]}"}
    if not report.get("ok"):
        return jsonify(ok=False, error=report.get("error") or
                       "Google Sheets could not be refreshed.", report=report,
                       google=google_sheets.integration_status()), 503
    audit(authmod.current_admin(), "accounting.google_refresh",
          f"email={report.get('email')} refreshed={report.get('refreshed')}", _ip())
    return jsonify(ok=True, message=report.get("message") or
                   "Google Sheets connection refreshed.", report=report,
                   google=google_sheets.integration_status())


@api.get("/admin/accounting/google/ledger/<currency>")
@authmod.require_admin
def admin_accounting_google_ledger_link(currency):
    """Redirect to the fixed workbook's NGN or CFA tab by its current gid."""
    import google_sheets
    key = str(currency or "").strip().upper()
    if key not in ("NGN", "CFA", "FCFA", "XOF"):
        return jsonify(ok=False, error="Choose the NGN or CFA ledger."), 404
    canonical = "CFA" if key in ("CFA", "FCFA", "XOF") else "NGN"
    try:
        target = google_sheets.reference_tab_url(canonical)
    except google_sheets.GoogleSheetsError as exc:
        # Never send a currency-specific button to the workbook's default tab:
        # without OAuth metadata, its numeric tab gid cannot be verified.
        return jsonify(ok=False, error=str(exc)), 503
    response = redirect(target, code=302)
    response.headers["Cache-Control"] = "private, no-store"
    return response


@api.get("/admin/accounting/google/connect")
@authmod.require_admin
def admin_accounting_google_connect():
    """Begin a session-bound OAuth flow for the store owner's Google Drive."""
    import google_sheets
    if not google_sheets.configured():
        return redirect("/admin/accounting?google=not-configured")
    state = secrets.token_urlsafe(32)
    session["google_sheets_oauth_state"] = state
    session["google_sheets_oauth_admin"] = authmod.current_admin()
    session["google_sheets_oauth_at"] = time.time()
    try:
        return redirect(google_sheets.authorization_url(state, authmod.current_admin()))
    except google_sheets.GoogleSheetsError:
        session.pop("google_sheets_oauth_state", None)
        session.pop("google_sheets_oauth_admin", None)
        session.pop("google_sheets_oauth_at", None)
        return redirect("/admin/accounting?google=not-configured")


@api.get("/admin/accounting/google/callback")
def admin_accounting_google_callback():
    """Validate OAuth state, create both Drive sheets and queue historical sync."""
    import google_sheets
    admin = authmod.current_admin()
    expected = str(session.pop("google_sheets_oauth_state", "") or "")
    expected_admin = str(session.pop("google_sheets_oauth_admin", "") or "")
    started = float(session.pop("google_sheets_oauth_at", 0) or 0)
    supplied = str(request.args.get("state") or "")
    if not admin:
        return redirect("/admin/accounting?google=login")
    if (not expected or not supplied
            or not hmac.compare_digest(expected.encode("utf-8"), supplied.encode("utf-8"))
            or expected_admin != admin or time.time() - started > 900):
        return redirect("/admin/accounting?google=state-error")
    if request.args.get("error"):
        return redirect("/admin/accounting?google=cancelled")
    code = str(request.args.get("code") or "")
    if not code:
        return redirect("/admin/accounting?google=failed")
    try:
        # Connecting Drive only stores the credential. It must not backfill
        # or push confirmed orders: the ledger is updated exclusively by the
        # owner's manual batch push after shipping/transport adjustments.
        google_sheets.complete_authorization(code, admin)
        return redirect("/admin/accounting?google=connected")
    except google_sheets.GoogleSheetsError as exc:
        print(f"[google-sheets] OAuth callback failed: {str(exc)[:180]}")
        return redirect("/admin/accounting?google=failed")
    except Exception as exc:
        print(f"[google-sheets] OAuth callback failed: {type(exc).__name__}")
        return redirect("/admin/accounting?google=failed")


def _accounting_mutation_error(message, status=400):
    return jsonify(ok=False, error=message), status


def _get_mutable_accounting_order(oid):
    order = _accounting_load_order(oid)
    if order is None:
        return None, None, (jsonify(ok=False, error="The accounting order could not be read."), 503)
    if not order:
        return None, None, (jsonify(ok=False, error="Confirmed order not found."), 404)
    if str(accounting_mod.order_value(order, "status") or "") != "confirmed":
        return None, None, (jsonify(ok=False, error="Only confirmed orders appear in Accounting."), 409)
    batches = _accounting_batches()
    if batches is None:
        return None, None, (jsonify(ok=False, error="Archived batches could not be verified."), 503)
    archived_ids = _accounting_archived_ids(batches)
    if str(oid) in archived_ids:
        return None, None, (jsonify(ok=False, error="Orders in an archived delivery batch are locked."), 409)
    payload = accounting_mod.order_payload(order)
    snapshot = payload.get("accounting")
    if not isinstance(snapshot, dict):
        snapshot = accounting_mod.account_block(order)
    else:
        snapshot = dict(snapshot)
    return order, (payload, snapshot, archived_ids), None


def _accounting_entry_reply(order, payload, archived_ids):
    return _accounting_order_entry(order, archived_ids, payload=payload)


@api.patch("/admin/accounting/orders/<oid>")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_order_update(oid):
    """Auto-saving edit for one staged order's accounting fields.

    Every supplier field is optional and may be blank: a supplier link and a
    unit supplier price are usually unknown the moment an order is confirmed,
    so the order stages with nothing filled in and simply contributes 0 until
    the owner types them here. Each edit recalculates the Net Profit on the
    spot (Unit Supplier Price x Quantity = Total Supplier Cost; discounts are
    deducted; FCFA orders convert the NGN cost at the ledger's exchange rate).
    """
    oid = sec.clean(oid, 24).upper()
    d = request.get_json(silent=True) or {}
    fields = {"saleAmount", "supplierCostNgn", "supplierUnitPriceNgn",
              "supplierQty", "supplierLink", "lineItems", "discount", "discountPercent",
              "deliveryExpense", "profitOverride", "notes", "exchangeRate",
              "applyActiveRate"}
    changed = fields.intersection(d)
    if not changed:
        return _accounting_mutation_error("Provide at least one accounting field to update.")
    order, context, error = _get_mutable_accounting_order(oid)
    if error:
        return error
    payload, snapshot, archived_ids = context
    if snapshot.get("deletedAt"):
        return _accounting_mutation_error("Restore this accounting record before editing it.", 409)
    if "saleAmount" in changed and "lineItems" not in changed:
        value = accounting_mod.editable_amount(d.get("saleAmount"))
        if value is None:
            return _accounting_mutation_error("saleAmount must be a non-negative whole amount.")
        snapshot["saleAmount"] = value
    if "deliveryExpense" in changed:
        value = accounting_mod.editable_amount(d.get("deliveryExpense"))
        if value is None:
            return _accounting_mutation_error("Transport cost must be a non-negative whole NGN amount.")
        # Transport is entered and persisted as an NGN base cost. The ledger
        # view and Google Sheet convert CFA rows by dividing by the order FX rate.
        snapshot["deliveryExpense"] = value
        snapshot["deliveryExpenseNgn"] = value
        snapshot.pop("deliveryExpenseCfaOverride", None)
    if "profitOverride" in changed:
        raw_override = d.get("profitOverride")
        if raw_override is None or (isinstance(raw_override, str)
                                    and not raw_override.strip()):
            snapshot.pop("profitOverride", None)
        else:
            override = accounting_mod.validated_signed_amount(raw_override)
            if override is None:
                return _accounting_mutation_error(
                    "Profit override must be a signed whole amount within the supported limit.")
            snapshot["profitOverride"] = override
    if "lineItems" in changed:
        snapshot, line_error = accounting_mod.apply_line_items(
            snapshot, order, d.get("lineItems"))
        if line_error:
            return _accounting_mutation_error(line_error)
    supplier_fields = {"supplierCostNgn", "supplierUnitPriceNgn", "supplierQty",
                       "supplierLink", "discount", "discountPercent"}
    if "lineItems" in changed:
        discount_patch = {key: d[key] for key in ("discount", "discountPercent")
                          if key in d}
        if discount_patch:
            snapshot, discount_error = accounting_mod.apply_supplier_fields(
                snapshot, order, discount_patch, sale=snapshot.get("saleAmount"))
            if discount_error:
                return _accounting_mutation_error(discount_error)
    elif supplier_fields.intersection(d):
        snapshot, supplier_error = accounting_mod.apply_supplier_fields(snapshot, order, d)
        if supplier_error:
            return _accounting_mutation_error(supplier_error)
    # FCFA orders convert the NGN supplier cost at the ledger's exchange rate.
    # A stale or legacy snapshot reprices to the ACTIVE Store Settings rate
    # only when the owner explicitly asks for it (applyActiveRate, or typing a
    # supplier price in the FCFA ledger); untouched history keeps its locked
    # rate, so a rate change never rewrites past profit.
    reprice = bool(d.get("applyActiveRate")) or ("exchangeRate" in d)
    if reprice:
        if "exchangeRate" in d and str(d.get("exchangeRate") or "").strip():
            rate = accounting_mod.safe_rate(d.get("exchangeRate"),
                                            accounting_mod.current_exchange_rate())
        else:
            rate = accounting_mod.current_exchange_rate()
        snapshot["exchangeRate"] = float(rate)
        snapshot["repricedAt"] = _utcnow()
    if "notes" in changed:
        snapshot["notes"] = sec.clean(d.get("notes"), 500)
    snapshot["updatedAt"] = _utcnow()
    snapshot["updatedBy"] = authmod.current_admin()
    payload["accounting"] = snapshot
    if not _accounting_save_order(order, payload):
        return jsonify(ok=False, error="The accounting edit could not be confirmed in Supabase."), 503
    audit(authmod.current_admin(), "accounting.edit", oid + " " + ",".join(sorted(changed)), _ip())
    return jsonify(ok=True, entry=_accounting_entry_reply(order, payload, archived_ids))


@api.delete("/admin/accounting/orders/<oid>")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_order_delete(oid):
    oid = sec.clean(oid, 24).upper()
    order, context, error = _get_mutable_accounting_order(oid)
    if error:
        return error
    payload, snapshot, archived_ids = context
    if not snapshot.get("deletedAt"):
        snapshot["deletedAt"] = _utcnow()
        snapshot["deletedBy"] = authmod.current_admin()
        payload["accounting"] = snapshot
        if not _accounting_save_order(order, payload):
            return jsonify(ok=False, error="The accounting record could not be removed."), 503
    audit(authmod.current_admin(), "accounting.delete", oid, _ip())
    return jsonify(ok=True, id=oid, deleted=True)


@api.post("/admin/accounting/orders/<oid>/restore")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_order_restore(oid):
    oid = sec.clean(oid, 24).upper()
    order, context, error = _get_mutable_accounting_order(oid)
    if error:
        return error
    payload, snapshot, archived_ids = context
    snapshot.pop("deletedAt", None)
    snapshot.pop("deletedBy", None)
    snapshot["updatedAt"] = _utcnow()
    snapshot["updatedBy"] = authmod.current_admin()
    payload["accounting"] = snapshot
    if not _accounting_save_order(order, payload):
        return jsonify(ok=False, error="The accounting record could not be restored."), 503
    audit(authmod.current_admin(), "accounting.restore", oid, _ip())
    return jsonify(ok=True, entry=_accounting_entry_reply(order, payload, archived_ids))


@api.post("/admin/accounting/batches")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_batch_create():
    d = request.get_json(silent=True) or {}
    raw_ids = d.get("orderIds")
    if not isinstance(raw_ids, list) or not raw_ids:
        return _accounting_mutation_error("Select one or more confirmed orders first.")
    order_ids = list(dict.fromkeys(sec.clean(value, 24).upper()
                                   for value in raw_ids if sec.clean(value, 24)))
    if not order_ids or len(order_ids) > _ACCOUNTING_MAX_BATCH_ORDERS:
        return _accounting_mutation_error(
            f"A delivery batch must contain between 1 and {_ACCOUNTING_MAX_BATCH_ORDERS} orders.")

    with _ACCOUNTING_BATCH_LOCK:
        orders = _accounting_orders()
        if orders is None:
            return jsonify(ok=False, error="Confirmed orders could not be read."), 503
        batches = _accounting_batches()
        if batches is None:
            return jsonify(ok=False, error="Existing batches could not be read."), 503
        archived_ids = _accounting_archived_ids(batches)
        by_id = {str(accounting_mod.order_value(order, "id") or ""): order
                 for order in orders}
        missing = [oid for oid in order_ids if oid not in by_id]
        if missing:
            return jsonify(ok=False, error=(
                "Some selected orders are no longer confirmed: " + ", ".join(missing[:10])),
                code="orders_changed"), 409
        invalid_currency = [oid for oid in order_ids
                            if not accounting_mod.order_currency(by_id[oid])]
        if invalid_currency:
            return _accounting_mutation_error(
                "Orders with unsupported currency cannot be added to a batch: "
                + ", ".join(invalid_currency[:10]), 409)
        entries = [accounting_mod.entry_from_order(by_id[oid], archived_ids)
                   for oid in order_ids]
        if any(entry["deleted"] for entry in entries):
            return _accounting_mutation_error("Restore removed records before archiving them.", 409)
        if any(entry["archived"] for entry in entries):
            return _accounting_mutation_error("One or more selected orders are already archived.", 409)
        currencies = {entry["currency"] for entry in entries}
        if len(currencies) != 1:
            return _accounting_mutation_error("A delivery batch must use one ledger currency.", 409)
        currency = currencies.pop()
        requested_raw = sec.clean(d.get("currency"), 8).upper()
        requested_currency = (accounting_mod.normalize_currency(requested_raw)
                              if requested_raw else "")
        if requested_raw and not requested_currency:
            return _accounting_mutation_error("Choose NGN or CFA / XOF currency.")
        if requested_currency and requested_currency != currency:
            return _accounting_mutation_error("The selected orders do not match the active ledger.", 409)

        now = _utcnow()
        name = sec.clean(d.get("name"), 100) or f"{currency} delivery · {now[:10]}"
        batch_id = "BATCH-" + secrets.token_hex(6).upper()
        batch_fee, fee_error = _accounting_batch_transport_fee(d.get("batchTransportFee"))
        if fee_error:
            return _accounting_mutation_error(fee_error)
        # Store an immutable snapshot, so later edits to live order records
        # cannot rewrite what was fulfilled or what the bank batch contained.
        snapshot_rows = [_accounting_batch_snapshot(entry) for entry in entries]
        batch = _accounting_batch_document(
            batch_id, name, now, currency, order_ids, snapshot_rows,
            batch_transport_fee=batch_fee, createdBy=authmod.current_admin())
        updated_batches = list(batches) + [batch]
        if not _accounting_save_batches(updated_batches):
            return jsonify(ok=False, error="The batch could not be saved to the accounting database."), 503

    audit(authmod.current_admin(), "accounting.batch.archive",
          f"{batch_id} {len(order_ids)} orders transport={batch.get('transportSource')}",
          _ip())
    return jsonify(ok=True, batch=batch, archivedOrderIds=order_ids)


@api.post("/admin/accounting/push")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_push():
    """Push staged orders to Google Sheets, then clear them off the queue.

    The selected confirmed orders are routed automatically to the fixed
    workbook: NGN orders land on ``NGN Ledger`` and FCFA/XOF orders on
    ``CFA Ledger``. Only after every row is confirmed written is the batch
    archived - a failed
    push leaves the orders staged so nothing can be lost or double-counted.
    """
    import google_sheets
    d = request.get_json(silent=True) or {}
    raw_ids = d.get("orderIds")
    if not isinstance(raw_ids, list) or not raw_ids:
        return _accounting_mutation_error("Select one or more confirmed orders to push.")
    order_ids = list(dict.fromkeys(sec.clean(value, 24).upper()
                                   for value in raw_ids if sec.clean(value, 24)))
    if not order_ids or len(order_ids) > _ACCOUNTING_MAX_BATCH_ORDERS:
        return _accounting_mutation_error(
            f"A push must contain between 1 and {_ACCOUNTING_MAX_BATCH_ORDERS} orders.")
    transfer_fee = accounting_mod.validated_amount(d.get("transferFee") or 0)
    if transfer_fee is None:
        return _accounting_mutation_error("Transfer fee must be a non-negative whole amount.")
    fee_currency_raw = sec.clean(d.get("feeCurrency"), 8).upper()
    fee_currency = (accounting_mod.normalize_currency(fee_currency_raw)
                    if fee_currency_raw else "")
    if fee_currency_raw and not fee_currency:
        return _accounting_mutation_error("Transfer-fee currency must be NGN or CFA / XOF.")
    # One optional Batch Transportation Fee covers the WHOLE batch. Blank
    # falls back to the individual per-order transport fees already logged on
    # the staged rows.
    batch_fee_raw = d.get("batchTransportFeeNgn", d.get("batchTransportFee"))
    batch_fee, batch_fee_error = _accounting_batch_transport_fee(batch_fee_raw)
    if batch_fee_error:
        return _accounting_mutation_error(batch_fee_error)
    # The current UI always sends the fee as an NGN base. Keep the old
    # currency field readable for legacy clients that explicitly entered CFA.
    batch_fee_input_currency = (
        "NGN" if "batchTransportFeeNgn" in d
        else accounting_mod.normalize_currency(d.get("batchTransportFeeCurrency"))
        or "NGN")
    custom_cost, custom_cost_error = _accounting_batch_custom_cost(
        d.get("customCost", d.get("otherCost")))
    if custom_cost_error:
        return _accounting_mutation_error(custom_cost_error)
    name = sec.clean(d.get("name"), 100)

    with _ACCOUNTING_BATCH_LOCK:
        orders = _accounting_orders()
        if orders is None:
            return jsonify(ok=False, error="Confirmed orders could not be read."), 503
        batches = _accounting_batches()
        if batches is None:
            return jsonify(ok=False, error="Existing batches could not be read."), 503
        archived_ids = _accounting_archived_ids(batches)
        by_id = {str(accounting_mod.order_value(order, "id") or ""): order
                 for order in orders}
        missing = [oid for oid in order_ids if oid not in by_id]
        if missing:
            return jsonify(ok=False, error=(
                "Some selected orders are no longer confirmed: " + ", ".join(missing[:10])),
                code="orders_changed"), 409
        invalid_currency = [oid for oid in order_ids
                            if not accounting_mod.order_currency(by_id[oid])]
        if invalid_currency:
            return _accounting_mutation_error(
                "Orders with unsupported currency cannot be pushed to Google Sheets: "
                + ", ".join(invalid_currency[:10]), 409)
        entries = [accounting_mod.entry_from_order(by_id[oid], archived_ids)
                   for oid in order_ids]
        if any(entry["deleted"] for entry in entries):
            return _accounting_mutation_error("Restore removed records before pushing them.", 409)
        if any(entry["archived"] for entry in entries):
            return _accounting_mutation_error("One or more selected orders were already pushed.", 409)

        settings = _accounting_settings()
        if settings is None:
            return jsonify(ok=False, error="Accounting settings could not be read."), 503
        reference_id = str(settings.get("referenceSpreadsheetId") or "").strip()

        # Batch transport is entered in NGN. Divide that base amount across
        # all selected order rows for the sheet write; each FCFA row converts
        # its share by its own locked rate through deliveryExpenseNgn. The
        # immutable batch record retains one whole-batch fee, not row copies.
        sheet_orders = [by_id[oid] for oid in order_ids]
        batch_fee_ngn = batch_fee
        if batch_fee is not None and batch_fee_input_currency == "CFA":
            batch_fee_ngn = accounting_mod.supplier_cost_ngn_from_cfa(
                batch_fee, accounting_mod.current_exchange_rate())
        transport_shares_ngn = (
            accounting_mod.allocate_transport(entries, batch_fee_ngn)
            if batch_fee is not None else {})
        if transport_shares_ngn:
            adjusted = []
            for order in sheet_orders:
                oid = str(accounting_mod.order_value(order, "id") or "")
                share_ngn = transport_shares_ngn.get(oid)
                if share_ngn is None:
                    adjusted.append(order)
                    continue
                copy = dict(order)
                payload = accounting_mod.order_payload(order)
                snapshot = accounting_mod.account_block(order)
                snapshot["deliveryExpense"] = share_ngn
                snapshot["deliveryExpenseNgn"] = share_ngn
                snapshot.pop("deliveryExpenseCfaOverride", None)
                payload["accounting"] = snapshot
                copy["payload"] = payload
                adjusted.append(copy)
            sheet_orders = adjusted
        try:
            report = google_sheets.push_orders(
                sheet_orders,
                batch_name=name or "", reference_id=reference_id)
        except google_sheets.GoogleSheetsError as exc:
            return jsonify(ok=False, error=(
                "The push did not complete, so nothing was archived. " + str(exc)[:300])), 502
        except Exception as exc:
            print(f"[accounting] push failed: {type(exc).__name__}: {str(exc)[:180]}")
            return jsonify(ok=False, error=(
                "The push did not complete, so nothing was archived. "
                "Check the Google Sheets connection and retry.")), 502

        # Never archive a mixed batch when a ledger was omitted or only
        # partially written. Upserts are keyed by order ID, so retry is safe.
        expected = {currency: sum(1 for entry in entries if entry["currency"] == currency)
                    for currency in {entry["currency"] for entry in entries}}
        if not isinstance(report, dict) or set(report) != set(expected) or any(
            not isinstance(report.get(currency), dict)
            or report[currency].get("count") != count
            for currency, count in expected.items()
        ):
            return jsonify(ok=False, error=(
                "Google Sheets did not confirm every order; nothing was archived. "
                "Retry the push.")), 502

        now = _utcnow()
        actor = authmod.current_admin()
        currencies_pushed = {entry["currency"] for entry in entries}
        # The transfer fee applies once per push, in the currency the owner
        # chose. Without an explicit choice it follows the batch's own
        # currency (single-currency push) or the NGN base ledger (mixed push)
        # - never both, so a mixed push can never double-count the fee.
        fee_ledger = fee_currency or (
            currencies_pushed.pop() if len(currencies_pushed) == 1 else "NGN")
        pushed_batches = []
        for currency, info in (report or {}).items():
            currency_entries = [entry for entry in entries
                                if entry["currency"] == currency]
            fee_here = transfer_fee if currency == fee_ledger else 0
            # A custom batch cost follows the same one-ledger rule as the
            # transfer fee: it is logged ONCE, against the currency the push is
            # charged in, so a mixed NGN + CFA push can never count the same
            # customs payment twice. In the batch's own currency.
            custom_here = custom_cost if currency == fee_ledger else 0
            batch_fee_here_ngn = (sum(transport_shares_ngn.get(entry["id"], 0)
                                      for entry in currency_entries)
                                  if batch_fee is not None else None)
            if batch_fee_here_ngn is None:
                batch_fee_here = None
            elif currency == "CFA":
                # Each order keeps its locked FX rate. Convert allocated NGN
                # shares individually, then sum whole FCFA amounts so row and
                # batch profit match exactly even if historical rates differ.
                batch_fee_here = sum(
                    accounting_mod.supplier_cost_cfa(
                        transport_shares_ngn.get(entry["id"], 0),
                        entry.get("exchangeRate"))
                    for entry in currency_entries)
            else:
                batch_fee_here = batch_fee_here_ngn
            batch_id = "BATCH-" + secrets.token_hex(6).upper()
            snapshot_rows = [_accounting_batch_snapshot(entry)
                             for entry in currency_entries]
            pushed_batches.append(_accounting_batch_document(
                batch_id, name or f"{currency} delivery · {now[:10]}", now,
                currency, [entry["id"] for entry in currency_entries],
                snapshot_rows, batch_transport_fee=batch_fee_here,
                custom_cost=(custom_here or None),
                pushedAt=now, pushedBy=actor, transferFee=fee_here,
                batchTransportFeeNgn=batch_fee_here_ngn,
                sheet={"spreadsheetId": info.get("spreadsheetId"),
                       "tab": info.get("tab"), "url": info.get("url")},
                source="native-reference"))
        if not pushed_batches:
            return jsonify(ok=False, error=(
                "The push did not complete, so nothing was archived.")), 502
        updated_batches = list(batches) + pushed_batches
        if not _accounting_save_batches(updated_batches):
            # The rows reached Google Sheets but the archive failed. Tell the
            # owner honestly: retrying would append the same rows again, so
            # the runbook is to archive from the sheet view instead.
            return jsonify(ok=False, error=(
                "The orders reached Google Sheets, but the archive could not be "
                "saved. Do NOT push the same orders again - contact support so "
                "the batch is archived without duplicating the sheet.")), 503

    audit(authmod.current_admin(), "accounting.push",
          " ".join(f"{b['id']}:{len(b['orderIds'])}" for b in pushed_batches),
          _ip())
    expenses_raw = _accounting_expenses() or []
    expenses = accounting_mod.clean_expenses(expenses_raw)
    fresh_settings = _accounting_settings() or settings
    return jsonify(ok=True,
                   batches=pushed_batches,
                   pushed=sorted(order_ids),
                   report=report,
                   balances=accounting_mod.bank_balances(
                       updated_batches, expenses, fresh_settings))


@api.put("/admin/accounting/batches/<bid>")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_batch_update(bid):
    """Edit one archived batch: its transport fee, a custom cost, its net
    profit, or its name.

    ``batchTransportFee`` may be a whole amount (log ONE transport cost for
    the entire batch) or blank/null (clear it and fall back to the individual
    per-order transport fees). ``customCost`` is a second, itemised batch cost
    (customs, packaging, a buying trip) in the batch's own currency.
    ``netProfitOverride`` replaces the calculated net profit with the owner's
    figure - any whole number, negatives included - until it is cleared with a
    blank/null. The batch's own snapshot rows are recalculated, so the live
    running balance and the Sales page follow immediately.
    """
    bid = sec.clean(bid, 40).upper()
    d = request.get_json(silent=True) or {}
    with _ACCOUNTING_BATCH_LOCK:
        batches = _accounting_batches()
        if batches is None:
            return jsonify(ok=False, error="Archived batches could not be read."), 503
        index = next((i for i, row in enumerate(batches)
                      if isinstance(row, dict) and str(row.get("id")) == bid), None)
        if index is None:
            return _accounting_mutation_error("That delivery batch was not found.", 404)
        batch = dict(batches[index])
        batch_currency = accounting_mod.normalize_currency(batch.get("currency"))
        if not batch_currency:
            return _accounting_mutation_error(
                "This saved batch has an unsupported currency and cannot be edited.", 409)
        if "batchTransportFee" in d:
            fee, error = _accounting_batch_transport_fee(d.get("batchTransportFee"))
            if error:
                return _accounting_mutation_error(error)
            if fee is None:
                batch.pop("batchTransportFee", None)
                batch.pop("batchTransportFeeNgn", None)
                batch["transportSource"] = "per-order"
            else:
                batch["batchTransportFee"] = fee
                currency = batch_currency
                rows_for_rate = [row for row in (batch.get("orders") or [])
                                 if isinstance(row, dict)]
                rate = (rows_for_rate[0].get("exchangeRate")
                        if rows_for_rate else accounting_mod.current_exchange_rate())
                batch["batchTransportFeeNgn"] = (
                    accounting_mod.supplier_cost_ngn_from_cfa(fee, rate)
                    if currency == "CFA" else fee)
                batch["transportSource"] = "batch"
        # A second, itemised cost for the whole batch (customs, packaging, the
        # buying trip). Recomputed into the totals below, so the running bank
        # balance and the Sales page follow the edit immediately.
        if "customCost" in d or "otherCost" in d:
            cost, cost_error = _accounting_batch_custom_cost(
                d.get("customCost", d.get("otherCost")))
            if cost_error:
                return _accounting_mutation_error(cost_error)
            if cost:
                batch["customCost"] = cost
            else:
                batch.pop("customCost", None)
        # The owner's own net-profit figure. While it is set it wins over the
        # calculator everywhere the batch is read - balances, Sales cards, the
        # ledger export - and the batch is labelled "manual" so nobody mistakes
        # it for an arithmetic result.
        if "netProfitOverride" in d:
            override, override_error = _accounting_net_profit_override(
                d.get("netProfitOverride"))
            if override_error:
                return _accounting_mutation_error(override_error)
            if override is None:
                batch.pop("netProfitOverride", None)
                batch.pop("netProfitOverrideAt", None)
                batch.pop("netProfitOverrideBy", None)
            else:
                batch["netProfitOverride"] = override
                batch["netProfitOverrideAt"] = _utcnow()
                batch["netProfitOverrideBy"] = authmod.current_admin()
        if "name" in d:
            batch["name"] = sec.clean(d.get("name"), 100) or batch.get("name") or bid
        rows = [row for row in (batch.get("orders") or []) if isinstance(row, dict)]
        batch["totals"] = accounting_mod.batch_totals(
            rows, batch.get("currency"),
            accounting_mod.batch_transport_fee(batch),
            accounting_mod.batch_custom_cost(batch))
        batch["updatedAt"] = _utcnow()
        batch["updatedBy"] = authmod.current_admin()
        updated = list(batches)
        updated[index] = batch
        if not _accounting_save_batches(updated):
            return jsonify(ok=False, error=(
                "The batch edit could not be saved to the accounting database.")), 503
    audit(authmod.current_admin(), "accounting.batch.update",
          f"{bid} transport={batch.get('transportSource')} "
          f"fee={batch.get('batchTransportFee')} "
          f"custom={batch.get('customCost') or 0} "
          f"netOverride={batch.get('netProfitOverride') if 'netProfitOverride' in batch else ''}",
          _ip())
    expenses = accounting_mod.clean_expenses(_accounting_expenses() or [])
    settings = _accounting_settings() or {}
    return jsonify(ok=True, batch=batch,
                   balances=accounting_mod.bank_balances(updated, expenses, settings))


# ---------------------------------------- admin: accounting sourcing batches
def _sourcing_mutation_error(message, status=400):
    return jsonify(ok=False, error=message), status


def _sourcing_read_batches():
    """(cleaned batches, error response) for every sourcing mutation."""
    batches = _accounting_sourcing_batches()
    if batches is None:
        return None, (jsonify(ok=False, error=(
            "Sourcing batches could not be read from Supabase.")), 503)
    return accounting_mod.clean_sourcing_batches(batches), None


def _sourcing_validated_order_ids(raw_ids, currency):
    """Validate the multi-select checklist's order ids for one batch.

    Every id must still be a confirmed order in the batch's own ledger
    currency, so a checklist that went stale (an order was deleted or its
    currency was corrected in another tab) is rejected honestly instead of
    quietly moving another ledger's money into the batch.
    """
    if raw_ids is None:
        return None, ""
    if not isinstance(raw_ids, list):
        return None, "orderIds must be a list of order ids."
    ids = []
    for value in raw_ids:
        text = sec.clean(value, 24).upper()
        if text and text not in ids:
            ids.append(text)
    if len(ids) > _ACCOUNTING_MAX_BATCH_ORDERS:
        return None, (f"A sourcing batch can hold at most "
                      f"{_ACCOUNTING_MAX_BATCH_ORDERS} orders.")
    if not ids:
        return [], ""
    orders = _accounting_orders()
    if orders is None:
        return None, "Confirmed orders could not be read."
    by_id = {str(accounting_mod.order_value(order, "id") or ""): order
             for order in orders}
    unknown = [oid for oid in ids if oid not in by_id]
    if unknown:
        return None, ("Some selected orders are no longer confirmed: "
                      + ", ".join(unknown[:10]))
    wrong = [oid for oid in ids
             if (accounting_mod.order_currency(by_id[oid]) or "NGN") != currency]
    if wrong:
        return None, ("A sourcing batch only holds orders from its own ledger "
                      f"currency ({currency}): " + ", ".join(wrong[:10]))
    return ids, ""


def _sourcing_after_save(batches):
    """Shared success payload: the raw saved list (the desk recomputes totals)."""
    return jsonify(ok=True, sourcingBatches=batches,
                   total=len(batches))


@api.post("/admin/accounting/sourcing")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_sourcing_create():
    """Create one named sourcing / pre-order batch ("Cotonou Batch 1")."""
    d = request.get_json(silent=True) or {}
    raw_currency = sec.clean(d.get("currency"), 8).upper()
    currency = (accounting_mod.normalize_currency(raw_currency)
                if raw_currency else "NGN")
    if not currency:
        return _sourcing_mutation_error("Choose NGN or CFA / XOF currency.")
    name = sec.clean(d.get("name"), accounting_mod.SOURCING_NAME_MAX)
    with _ACCOUNTING_BATCH_LOCK:
        batches, error = _sourcing_read_batches()
        if error:
            return error
        if len(batches) >= accounting_mod.SOURCING_BATCHES_MAX:
            return _sourcing_mutation_error(
                f"Delete an old batch first — {accounting_mod.SOURCING_BATCHES_MAX} "
                "is the maximum the desk keeps.")
        now = _utcnow()
        batch = accounting_mod.new_sourcing_batch(
            name or f"Sourcing batch · {now[:10]}", currency, at=now,
            actor=authmod.current_admin(), notes=sec.clean(d.get("notes"), 500))
        updated = list(batches) + [batch]
        if not _accounting_save_sourcing_batches(updated):
            return jsonify(ok=False, error=(
                "The sourcing batch could not be saved to the accounting "
                "database.")), 503
    audit(authmod.current_admin(), "accounting.sourcing.create",
          f"{batch['id']} {batch['name']} {currency}", _ip())
    response = _sourcing_after_save(updated)
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


@api.patch("/admin/accounting/sourcing/<bid>")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_sourcing_update(bid):
    """Rename a sourcing batch or set the confirmed orders assigned to it."""
    bid = sec.clean(bid, 40).upper()
    d = request.get_json(silent=True) or {}
    if not {"name", "orderIds", "notes"}.intersection(d):
        return _sourcing_mutation_error(
            "Provide a name, notes or the selected orders to update.")
    with _ACCOUNTING_BATCH_LOCK:
        batches, error = _sourcing_read_batches()
        if error:
            return error
        index = next((i for i, row in enumerate(batches)
                      if str(row.get("id")) == bid), None)
        if index is None:
            return _sourcing_mutation_error("That sourcing batch was not found.", 404)
        batch = dict(batches[index])
        currency = accounting_mod.normalize_currency(batch.get("currency")) or "NGN"
        if "name" in d:
            name = sec.clean(d.get("name"), accounting_mod.SOURCING_NAME_MAX)
            if not name:
                return _sourcing_mutation_error("The batch needs a name.")
            batch["name"] = name
        if "notes" in d:
            batch["notes"] = sec.clean(d.get("notes"), 500)
        if "orderIds" in d:
            order_ids, order_error = _sourcing_validated_order_ids(
                d.get("orderIds"), currency)
            if order_error:
                return _sourcing_mutation_error(order_error, 409)
            batch["orderIds"] = order_ids
        batch["updatedAt"] = _utcnow()
        batch["updatedBy"] = authmod.current_admin()
        updated = list(batches)
        updated[index] = batch
        if not _accounting_save_sourcing_batches(updated):
            return jsonify(ok=False, error=(
                "The sourcing batch could not be saved to the accounting "
                "database.")), 503
    audit(authmod.current_admin(), "accounting.sourcing.update", bid, _ip())
    response = _sourcing_after_save(updated)
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


@api.post("/admin/accounting/sourcing/<bid>/costs")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_sourcing_cost_add(bid):
    """Log one itemised goods / sourcing / transport line inside a batch."""
    bid = sec.clean(bid, 40).upper()
    d = request.get_json(silent=True) or {}
    amount_value = accounting_mod.validated_amount(d.get("amount"))
    if amount_value is None:
        return _sourcing_mutation_error(
            "The cost must be a non-negative whole amount.")
    with _ACCOUNTING_BATCH_LOCK:
        batches, error = _sourcing_read_batches()
        if error:
            return error
        index = next((i for i, row in enumerate(batches)
                      if str(row.get("id")) == bid), None)
        if index is None:
            return _sourcing_mutation_error("That sourcing batch was not found.", 404)
        batch = dict(batches[index])
        costs = accounting_mod.clean_sourcing_costs(batch.get("costs"))
        if len(costs) >= accounting_mod.SOURCING_COSTS_MAX:
            return _sourcing_mutation_error(
                f"This batch already has {accounting_mod.SOURCING_COSTS_MAX} "
                "cost lines — delete one before adding another.")
        cost = accounting_mod.new_sourcing_cost(
            d.get("kind"), d.get("label"), amount_value,
            qty=d.get("qty"), at=_utcnow())
        if not cost:
            return _sourcing_mutation_error(
                "Choose goods, sourcing expense or transport / waybill.")
        batch["costs"] = costs + [cost]
        batch["updatedAt"] = _utcnow()
        batch["updatedBy"] = authmod.current_admin()
        updated = list(batches)
        updated[index] = batch
        if not _accounting_save_sourcing_batches(updated):
            return jsonify(ok=False, error=(
                "The batch cost could not be saved to the accounting "
                "database.")), 503
    audit(authmod.current_admin(), "accounting.sourcing.cost",
          f"{bid} {cost['kind']} {cost['amount']}", _ip())
    response = _sourcing_after_save(updated)
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


@api.delete("/admin/accounting/sourcing/<bid>/costs/<cid>")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_sourcing_cost_delete(bid, cid):
    """Remove one wrongly logged cost line from a sourcing batch."""
    bid = sec.clean(bid, 40).upper()
    cid = sec.clean(cid, 40).upper()
    with _ACCOUNTING_BATCH_LOCK:
        batches, error = _sourcing_read_batches()
        if error:
            return error
        index = next((i for i, row in enumerate(batches)
                      if str(row.get("id")) == bid), None)
        if index is None:
            return _sourcing_mutation_error("That sourcing batch was not found.", 404)
        batch = dict(batches[index])
        costs = accounting_mod.clean_sourcing_costs(batch.get("costs"))
        remaining = [row for row in costs if str(row.get("id")) != cid]
        if len(remaining) == len(costs):
            return _sourcing_mutation_error("That cost line was not found.", 404)
        batch["costs"] = remaining
        batch["updatedAt"] = _utcnow()
        batch["updatedBy"] = authmod.current_admin()
        updated = list(batches)
        updated[index] = batch
        if not _accounting_save_sourcing_batches(updated):
            return jsonify(ok=False, error=(
                "The cost line could not be deleted.")), 503
    audit(authmod.current_admin(), "accounting.sourcing.cost_delete",
          f"{bid} {cid}", _ip())
    response = _sourcing_after_save(updated)
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


@api.delete("/admin/accounting/sourcing/<bid>")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_sourcing_delete(bid):
    """Delete an old sourcing batch (its orders stay safely on the desk)."""
    bid = sec.clean(bid, 40).upper()
    with _ACCOUNTING_BATCH_LOCK:
        batches, error = _sourcing_read_batches()
        if error:
            return error
        remaining = [row for row in batches if str(row.get("id")) != bid]
        if len(remaining) == len(batches):
            return _sourcing_mutation_error("That sourcing batch was not found.", 404)
        if not _accounting_save_sourcing_batches(remaining):
            return jsonify(ok=False, error=(
                "The sourcing batch could not be deleted.")), 503
    audit(authmod.current_admin(), "accounting.sourcing.delete", bid, _ip())
    response = _sourcing_after_save(remaining)
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


@api.get("/admin/accounting/expenses")
@authmod.require_admin
def admin_accounting_expenses():
    rows = _accounting_expenses()
    if rows is None:
        return jsonify(ok=False, error="Manual expenses could not be read from Supabase."), 503
    return jsonify(ok=True, expenses=accounting_mod.clean_expenses(rows))


# A historical sheet is small; refuse anything huge rather than parse it and
# half-import it. 8 MB is far above any real export of past orders.
_HISTORICAL_IMPORT_MAX_BYTES = 8 * 1024 * 1024


@api.post("/admin/accounting/import-historical")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_import_historical():
    """Dry-run (or stage) a historical orders CSV / XLSX upload.

    Rows are mapped onto the canonical ledger layout - currency separation,
    Location / Destination, item unit costs and the active conversion rate -
    and land in the staging queue, never in the live ledgers. Dry run unless
    ``confirm`` is true, so the owner reads the report before anything writes.
    """
    import import_historical_orders as importer

    upload = request.files.get("file") if request.files else None
    text = ""
    name = ""
    if upload is not None:
        name = str(upload.filename or "").strip()
        data = upload.read()
        # An oversized sheet is refused outright rather than parsed and
        # half-imported.
        if len(data) > _HISTORICAL_IMPORT_MAX_BYTES:
            return jsonify(ok=False, error=(
                f"That file is too large (limit "
                f"{_HISTORICAL_IMPORT_MAX_BYTES // (1024 * 1024)} MB).")), 400
        ext = os.path.splitext(name)[1].casefold()
        try:
            if ext in (".xlsx", ".xlsm"):
                path = os.path.join(tempfile.gettempdir(),
                                    "jaura-import-" + str(uuid.uuid4().hex) + ext)
                with open(path, "wb") as handle:
                    handle.write(data)
                try:
                    headers, rows = importer.read_table(path)
                finally:
                    try:
                        os.unlink(path)
                    except OSError:                      # pragma: no cover
                        pass
            elif ext in (".csv", ".tsv", ".txt", ""):
                text = data.decode("utf-8-sig")
                headers, rows = importer.read_csv_text(text)
            else:
                return jsonify(ok=False, error=(
                    "Use a CSV or XLSX file; legacy .xls and Office backup "
                    "files are not supported for historical imports.")), 400
        except UnicodeDecodeError:
            return jsonify(ok=False,
                           error="That file is not UTF-8 encoded CSV."), 400
        except Exception as exc:
            print(f"[accounting-import] read failed: {type(exc).__name__}: {str(exc)[:160]}")
            return jsonify(ok=False,
                           error="Could not read that CSV/XLSX file. Check its header row and file format."), 400
    else:
        d = request.get_json(silent=True) or {}
        if not isinstance(d, dict):
            d = {}
        text = str(d.get("csv") or "")
        if not text.strip():
            return jsonify(ok=False,
                           error="Attach a CSV/XLSX file or send CSV text."), 400
        headers, rows = importer.read_csv_text(text)
        confirm = bool(d.get("confirm"))

    if upload is not None:
        d = request.form if request.form else {}
        confirm = str((d.get("confirm") or "")).strip().casefold() in (
            "1", "true", "yes", "on")

    if not rows:
        return jsonify(ok=False, error="No data rows found in that file."), 400

    rate = None
    raw_rate = (d.get("rate") if isinstance(d, dict) else None) or ""
    if str(raw_rate).strip():
        rate = accounting_mod.safe_rate(raw_rate)
    elif str((d.get("legacyRate") if isinstance(d, dict) else None)
             or "").strip().casefold() in ("1", "true", "yes", "on"):
        rate = accounting_mod.LEGACY_RATE
    if rate is None:
        rate = accounting_mod.current_exchange_rate()

    raw_default_currency = sec.clean(d.get("defaultCurrency"), 8).upper()
    default_currency = (accounting_mod.normalize_currency(raw_default_currency)
                        if raw_default_currency else "NGN")
    if not default_currency:
        return jsonify(ok=False, error="Default currency must be NGN or CFA / XOF."), 400

    result = importer.import_rows(headers, rows, rate=rate,
                                  default_currency=default_currency)
    wanted = [order for group in (result["ngn"], result["cfa"])
              for order, _ in group]
    dup_ids, dup_fps, dup_problem = _import_duplicates(wanted, importer)
    duplicate_ids = dup_ids | dup_fps
    cost_counts = {"sheet": 0, "estimated": 0, "missing": 0}
    for _order, info in (result["ngn"] + result["cfa"]):
        key = info.get("costSource") or "missing"
        cost_counts[key] = cost_counts.get(key, 0) + 1
    payload = {
        "ok": True,
        "dryRun": not confirm,
        "rate": float(rate),
        "rows": len(result["ngn"]) + len(result["cfa"]),
        "ngnCount": len(result["ngn"]),
        "cfaCount": len(result["cfa"]),
        "skipped": [{"row": pos, "reason": reason}
                    for pos, reason in result["skipped"]],
        "warnings": [{"id": oid, "warning": warning}
                     for oid, warning in result["warnings"]][:50],
        "mapping": {field: str((result["headers"] or [""])[index:index + 1] or [""])[1:-1]
                    for field, index in (result["mapping"] or {}).items()},
        "preview": [_preview_row(order, info, str(order.get("id")) in duplicate_ids)
                    for order, info in (result["ngn"] + result["cfa"])[:12]],
        # What the owner is about to bring in, by cost provenance.
        "costs": cost_counts,
        "duplicates": sorted(duplicate_ids),
        "duplicateCount": len(duplicate_ids),
        "duplicateCheck": "unavailable" if dup_problem else "ok",
        "duplicateProblem": dup_problem,
    }

    if not confirm:
        payload["message"] = (
            f"Dry run: {payload['rows']} order(s) would be staged"
            + (f", {payload['duplicateCount']} of them already in the shop "
               f"(they will be skipped)" if payload["duplicateCount"] else "")
            + ". Review, then run again with confirm to write.")
        return jsonify(**payload)

    from config import Config
    if not (Config.SUPABASE_URL and Config.SUPABASE_SERVICE_ROLE_KEY):
        return jsonify(ok=False, error=("Supabase is not configured, so "
                                        "nothing can be staged.")), 503
    if dup_problem:
        # Never write rows while we cannot prove they are not already there.
        return jsonify(ok=False, error=(
            "Could not check for duplicate historical orders, so nothing was "
            "staged. " + dup_problem)), 503
    fresh = [order for order in wanted if order["id"] not in duplicate_ids]
    try:
        stage_result = importer.stage_orders_resilient(fresh)
    except Exception as exc:
        print(f"[accounting-import] staging failed: {type(exc).__name__}: {str(exc)[:180]}")
        return jsonify(ok=False, error=(
            "The historical rows could not be staged. Check the database "
            "connection and retry; existing records were not deleted.")), 503
    staged = int(stage_result.get("staged") or 0)
    failures = list(stage_result.get("failures") or [])
    payload["staged"] = staged
    payload["skippedExisting"] = len(already)
    if failures:
        payload["stageFailures"] = failures[:25]
        sample = failures[0]
        reason = str(sample.get("error") or "database write failed")[:180]
        if not staged:
            payload["ok"] = False
            payload["error"] = (
                f"No new rows were staged. Order {sample.get('id') or '(unknown)'} "
                f"was rejected: {reason}. Review the file or database error and retry.")
            return jsonify(**payload), 503
        payload["message"] = (
            f"Staged {staged} historical order(s) for review; "
            f"{len(failures)} row(s) need attention. First error: "
            f"{sample.get('id') or '(unknown)'} — {reason}")
    else:
        payload["message"] = (
            f"Staged {staged} historical order(s) in the queue. "
            f"Review them on the accounting desk before pushing.")
    return jsonify(**payload)


def _preview_row(order, info, duplicate=False):
    """One compact, human-readable row for the import report.

    The owner reads this BEFORE anything is written, so it carries the three
    things that decide whether the import is honest: the sale, the supplier
    cost (and whether that cost came from the sheet or was estimated), and
    whether the same sale is already in the shop.
    """
    return {
        "id": order.get("id"),
        "date": str(info.get("date") or "")[:10],
        "customer": info.get("customer") or "",
        "currency": info.get("currency") or "",
        "currencyHow": info.get("currencyHow") or "",
        "location": info.get("location") or "",
        "revenue": info.get("revenue") or 0,
        "supplierCostNgn": info.get("supplierCostNgn") or 0,
        "supplierCostCfa": info.get("supplierCostCfa") or 0,
        "transport": info.get("transport") or 0,
        # "sheet" = read from the file, "estimated" = a real known cost from
        # the catalogue used to fill a blank one, "missing" = no cost at all
        # (the order waits in Money instead of showing a fake 100% margin).
        "costSource": info.get("costSource") or "missing",
        "costEstimated": bool(info.get("costEstimated")),
        "duplicate": bool(duplicate),
        "warnings": [str(w) for w in (info.get("warnings") or [])][:6],
    }


def _import_duplicates(wanted, importer):
    """Which staged orders are already in the shop, by id AND by content.

    Returns ``(duplicate_ids, duplicate_fingerprints, problem)``. ``problem``
    is a human sentence when the store could not be read - the caller must
    say so instead of reporting "no duplicates" it cannot prove.
    """
    ids = sorted({str(order.get("id") or "") for order in wanted if order.get("id")})
    if not ids:
        return set(), set(), ""
    from config import Config
    if not (Config.SUPABASE_URL and Config.SUPABASE_SERVICE_ROLE_KEY):
        # Nothing can be staged without the store, and guessing "no
        # duplicates" from an unreachable store is exactly the false green
        # this check exists to prevent.
        return set(), set(), ("the orders store is not configured on this "
                              "server, so duplicates cannot be checked")
    problems = []
    dup_ids, dup_fps = set(), set()
    try:
        dup_ids = {str(x) for x in importer.existing_ids(ids)}
    except Exception as exc:                     # database not reachable
        problems.append(f"order ids ({type(exc).__name__}: {str(exc)[:120]})")
    try:
        known_fps = importer.existing_fingerprints()
        dup_fps = {str(order.get("id")) for order in wanted
                   if importer.fingerprint_for_payload(
                       json.loads(order.get("payload") or "{}")) in known_fps}
    except Exception as exc:                     # same
        problems.append(f"order contents ({type(exc).__name__}: {str(exc)[:120]})")
    problem = ""
    if problems:
        problem = ("Duplicate check could not run for "
                   + " and ".join(problems)
                   + ". Nothing is claimed about duplicates; do not confirm "
                     "until the store can be read.")
    return dup_ids, dup_fps, problem


@api.post("/admin/accounting/expenses")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_expense_create():
    """Manual Purchase / Payout Logger for the accounting desk.

    Records bulk stock purchases bought ahead of sales, owner payouts and
    bank transfer / withdrawal charges (e.g. the ₦100 fee per transfer). Every
    record feeds the live running bank balance.
    """
    d = request.get_json(silent=True) or {}
    record = accounting_mod.new_expense(
        d.get("kind") or d.get("type"),
        d.get("currency"),
        d.get("amount"),
        note=sec.clean(d.get("note"), 300),
        at=_utcnow(),
        actor=authmod.current_admin())
    if not record:
        return _accounting_mutation_error(
            "Choose a type (purchase, payout or fee), a currency and a positive amount.")
    rows = _accounting_expenses()
    if rows is None:
        return jsonify(ok=False, error="Manual expenses could not be read from Supabase."), 503
    updated = [record] + accounting_mod.clean_expenses(rows)
    if not _accounting_save_expenses(updated):
        return jsonify(ok=False, error="The expense could not be saved to the accounting database."), 503
    audit(authmod.current_admin(), "accounting.expense.add",
          f"{record['kind']} {record['currency']} {record['amount']}", _ip())
    batches = _accounting_batches() or []
    settings = _accounting_settings() or {}
    return jsonify(ok=True, expense=record,
                   expenses=accounting_mod.clean_expenses(updated),
                   balances=accounting_mod.bank_balances(batches, updated, settings))


@api.get("/admin/accounting/profit-bands")
@authmod.require_admin
def admin_accounting_profit_bands():
    """Clean NGN and CFA profit bands: Gross sales, Costs & expenses, Net profit."""
    import profit as profit_mod
    orders = _money_orders()
    expenses = _money_expenses()
    batches = _money_batches()
    report = profit_mod.report(orders, expenses, batches, "all")
    bands = {}
    for currency in ("NGN", "CFA"):
        row = (report.get("currencies") or {}).get(currency) or {}
        sales = accounting_mod.amount(row.get("sales"))
        costs = (accounting_mod.amount(row.get("supplierCost"))
                 + accounting_mod.amount(row.get("expenses"))
                 + accounting_mod.amount(row.get("refunds"))
                 + accounting_mod.amount((row.get("costNeeded") or {}).get("sales")))
        bands[currency] = {
            "currency": currency,
            "grossSales": sales,
            "costsAndExpenses": costs,
            "netProfit": accounting_mod.amount(row.get("netProfit")),
            "orderCount": int(row.get("orderCount") or 0),
            "profitComplete": bool(row.get("profitComplete")),
        }
    try:
        import google_sheets
        sheets = {
            "connected": bool(google_sheets.configured()),
            "sheetUrl": google_sheets.owner_ledger_url("NGN"),
            "ngnUrl": google_sheets.owner_ledger_url("NGN"),
            "cfaUrl": google_sheets.owner_ledger_url("CFA"),
            "lastSync": google_sheets.last_sync(),
            "autoSync": google_sheets.auto_sync_enabled(),
        }
    except Exception as exc:                # pragma: no cover - defensive
        sheets = {"connected": False, "sheetError": str(exc)[:200]}
    return _no_store(jsonify(ok=True, bands=bands, sheets=sheets))


@api.post("/admin/accounting/ledger-expense")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_ledger_expense():
    """Log a Transportation / Carton / Packaging / Misc expense to the Sheet.

    Writes one row to NGN Ledger or CFA Ledger with Selling Price = 0, Cost =
    amount spent and Net Profit = 0 - Cost (Status = "Expense"), and records the
    same expense locally so the profit bands stay in agreement.
    """
    import google_sheets
    data = request.get_json(silent=True) or {}
    raw_category = str(data.get("category") or data.get("kind")
                       or data.get("type") or "").strip()
    folded = re.sub(r"[\s_\-]+", "", raw_category).lower()
    category = google_sheets.EXPENSE_LABELS.get(folded)
    if not category:
        return jsonify(ok=False, error="Choose Transportation, Carton, Packaging or Misc."), 400
    currency = accounting_mod.normalize_currency(data.get("currency"))
    if not currency:
        return jsonify(ok=False, error="Choose NGN or F CFA."), 400
    amount = accounting_mod.validated_amount(data.get("amount"))
    if amount is None or amount <= 0:
        return jsonify(ok=False, error="Enter an amount above zero."), 400
    note = sec.clean(data.get("note"), 300, allow_newlines=False)
    at = _utcnow()
    local_kind = "transport" if category == "TRANSPORTATION" else "other"
    record = accounting_mod.new_expense(
        local_kind, currency, amount, note=note, at=at,
        actor=authmod.current_admin())
    rows = _accounting_expenses()
    if rows is not None and record:
        updated = [record] + accounting_mod.clean_expenses(rows)
        if _accounting_save_expenses(updated):
            audit(authmod.current_admin(), "accounting.ledgerExpense.add",
                  f"{category} {currency} {amount}", _ip())
    synced, sheet_error = False, ""
    try:
        if not google_sheets.configured():
            sheet_error = "Google Sheets is not connected on the server."
        else:
            synced = bool(google_sheets.append_expense_row({
                "category": category, "currency": currency,
                "amount": amount, "note": note, "at": at,
            }))
    except Exception as exc:
        sheet_error = f"{type(exc).__name__}: {exc}"[:300]
    return jsonify(ok=True, expense=record, category=category,
                   synced=synced, sheetError=sheet_error,
                   sheetUrl=google_sheets.owner_ledger_url(currency))


@api.delete("/admin/accounting/expenses/<eid>")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_expense_delete(eid):
    eid = sec.clean(eid, 24).upper()
    rows = _accounting_expenses()
    if rows is None:
        return jsonify(ok=False, error="Manual expenses could not be read from Supabase."), 503
    cleaned = accounting_mod.clean_expenses(rows)
    remaining = [row for row in cleaned if row.get("id") != eid]
    if len(remaining) == len(cleaned):
        return _accounting_mutation_error("That expense record was not found.", 404)
    if not _accounting_save_expenses(remaining):
        return jsonify(ok=False, error="The expense could not be removed."), 503
    audit(authmod.current_admin(), "accounting.expense.delete", eid, _ip())
    batches = _accounting_batches() or []
    settings = _accounting_settings() or {}
    return jsonify(ok=True, id=eid, deleted=True,
                   expenses=remaining,
                   balances=accounting_mod.bank_balances(batches, remaining, settings))


@api.put("/admin/accounting/settings")
@authmod.require_admin
@sec.require_csrf
def admin_accounting_settings_save():
    d = request.get_json(silent=True) or {}
    saved, error = _accounting_save_settings(d)
    if error:
        return _accounting_mutation_error(error)
    audit(authmod.current_admin(), "accounting.settings.update",
          json.dumps({k: saved.get(k) for k in sorted(saved)})[:200], _ip())
    batches = _accounting_batches() or []
    expenses = accounting_mod.clean_expenses(_accounting_expenses() or [])
    return jsonify(ok=True, settings=saved,
                   balances=accounting_mod.bank_balances(batches, expenses, saved))


@api.get("/admin/sales/insights")
@authmod.require_admin
def admin_sales_insights():
    """Sales / History page analytics: period profit cards + pushed batches.

    Reads the immutable pushed-batch snapshots (never the live order rows), so
    historical performance stays separated from the active accounting staging
    queue and can never be rewritten by a later order edit.
    """
    raw_currency = sec.clean(request.args.get("currency"), 8).upper()
    currency = (accounting_mod.normalize_currency(raw_currency)
                if raw_currency else "NGN")
    if not currency:
        return jsonify(ok=False, error="Choose NGN or CFA / XOF currency."), 400
    period = sec.clean(request.args.get("period"), 16).lower()
    if period not in ("week", "month", "year", "all"):
        period = "month"
    batches = _accounting_batches()
    if batches is None:
        return jsonify(ok=False, error="Pushed batches could not be read from Supabase."), 503
    expenses = _accounting_expenses()
    if expenses is None:
        return jsonify(ok=False, error="Manual expenses could not be read from Supabase."), 503
    expenses = accounting_mod.clean_expenses(expenses)
    summary = accounting_mod.sales_summary(batches, expenses, currency, period=period)
    batch_cards = [{
        "id": batch.get("id"),
        "name": batch.get("name"),
        "currency": batch.get("currency"),
        "pushedAt": batch.get("pushedAt") or batch.get("createdAt"),
        "orderCount": (batch.get("totals") or {}).get("orderCount"),
        "revenue": (batch.get("totals") or {}).get("customerRevenue"),
        "supplierCosts": (batch.get("totals") or {}).get("supplierCostInCurrency"),
        "transport": accounting_mod.batch_transport(batch)[0],
        "transportSource": accounting_mod.batch_transport(batch)[1],
        "batchTransportFee": accounting_mod.batch_transport_fee(batch),
        "perOrderTransport": sum(
            accounting_mod.amount(row.get("deliveryExpense"))
            for row in (batch.get("orders") or []) if isinstance(row, dict)),
        "discounts": (batch.get("totals") or {}).get("discountsTotal"),
        "transferFee": batch.get("transferFee"),
        "customCost": accounting_mod.batch_custom_cost(batch),
        "netProfitOverride": accounting_mod.batch_net_profit_override(batch),
        "profitSource": accounting_mod.batch_profit_source(batch),
        "netProfit": (accounting_mod.batch_net_profit(batch)
                      - accounting_mod.amount(batch.get("transferFee"))),
        "exchangeRate": (batch.get("orders") or [{}])[0].get("exchangeRate")
                        if (batch.get("orders") or [{}])[0] else None,
        "sheet": batch.get("sheet") or {},
    } for batch in summary.pop("batches")]
    settings = _accounting_settings() or {}
    balances = accounting_mod.bank_balances(batches, expenses, settings)
    summary["startingProfit"] = accounting_mod.starting_profit(settings, currency)
    summary["discounts"] = accounting_mod.amount(summary.get("discounts"))
    response = jsonify(ok=True, summary=summary, batches=batch_cards,
                       balances=balances,
                       currentExchangeRate=float(accounting_mod.current_exchange_rate()))
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


# ---------------------------------------------------------- admin: orders
def _admin_date_bounds():
    """Return an inclusive start and exclusive end for admin date filters.

    Inputs are HTML date values (YYYY-MM-DD). Invalid values are ignored so a
    malformed filter can never broaden a query into a surprising SQL clause.
    """
    def valid(value):
        value = sec.clean(value, 10)
        try:
            return datetime.date.fromisoformat(value).isoformat() if value else ""
        except (TypeError, ValueError):
            return ""

    start = valid(request.args.get("from"))
    end_day = valid(request.args.get("to"))
    end = ""
    if end_day:
        end = (datetime.date.fromisoformat(end_day) + datetime.timedelta(days=1)).isoformat()
    return start, end


_ORDER_IMAGE_TTL = 60.0
_order_image_cache = {"at": 0.0, "map": {}}


def _order_image_index():
    """id -> photo path, for order lines stored before thumbnails existed.

    Rebuilt at most once a minute: the admin order list decodes up to 200 rows
    per request and ``catalog.merged`` must not run once per row. A failed
    read returns an empty map, so the backfill degrades to "no thumbnail"
    rather than breaking the order list.
    """
    now = time.monotonic()
    if _order_image_cache["map"] and now - float(_order_image_cache["at"] or 0) < _ORDER_IMAGE_TTL:
        return _order_image_cache["map"]
    index = {}
    try:
        live = catalog_mod.merged(include_hidden=True)
    except Exception:
        live = []
    for prod in live or []:
        if not isinstance(prod, dict):
            continue
        photo = catalog_mod.primary_image(prod)
        for key in (prod.get("id"), prod.get("legacyId")):
            key = str(key or "").strip()
            if key and photo:
                index.setdefault(key, photo)
    _order_image_cache["at"] = now
    _order_image_cache["map"] = index
    return index


def _order_items_with_images(items):
    """Give every order line its product photo, if it does not already have one."""
    rows = [i for i in (items or []) if isinstance(i, dict)]
    index = _order_image_index() if any(not i.get("image") for i in rows) else {}
    out = []
    for item in (items or []):
        if not isinstance(item, dict):
            out.append(item)
            continue
        line = dict(item)
        if not line.get("image"):
            line["image"] = index.get(str(line.get("id") or ""), "")
        out.append(line)
    return out


def _order_row(r):
    try:
        payload = json.loads(r["payload"] or "{}")
    except ValueError:
        payload = {}
    out = dict(r)
    out.pop("payload", None)
    out["customer"] = payload.get("customer") or {}
    out["items"] = _order_items_with_images(payload.get("items") or [])
    out["paymentMethod"] = payload.get("paymentMethod") or ""
    # The automatic bulk discount this order earned (per line), so the admin
    # order view can show why a line is cheaper than the list price.
    if payload.get("bulkDiscount"):
        out["bulkDiscount"] = payload["bulkDiscount"]
    # ...and the store-wide Flash Sale it was bought inside, so the admin
    # order view can label it as a Store-Wide Sale rather than a bulk deal.
    if payload.get("flashSale"):
        out["flashSale"] = payload["flashSale"]
    out["proofUrl"] = r["proof_url"] or payload.get("proofUrl") or ""
    # Payment-review metadata is intentionally visible to the admin list; it
    # lives in payload so no schema migration is needed for existing orders.
    out["customer_notice"] = payload.get("customer_notice") or None
    out["payment_review"] = payload.get("payment_review") or None
    out["decline_reason"] = payload.get("decline_reason") or ""
    # Round 3 money facts, read straight from the payload (no schema change):
    # whether the parcel arrived, the refunds recorded inside the order, and a
    # cancellation that still owes money. The Orders desk paints these, so the
    # owner never has to open Money to know what an order is worth.
    delivered = payload.get("delivered")
    out["delivered"] = delivered if isinstance(delivered, dict) else None
    out["cancelled"] = (payload.get("cancelled")
                        if isinstance(payload.get("cancelled"), dict) else None)
    refunds = payload.get("refunds")
    out["refunds"] = [row for row in refunds if isinstance(row, dict)] \
        if isinstance(refunds, list) else []
    # A checkout whose payment proof could not be stored still completed; flag
    # it so the admin list can ask the customer to re-send the receipt. Read
    # from either the first-class column (when present) or the payload JSON.
    out["proofUploadFailed"] = bool(
        (r["proof_upload_failed"] if "proof_upload_failed" in r.keys() else None)
        or payload.get("proofUploadFailed"))
    return out

@api.get("/admin/walk-in/products")
@authmod.require_admin
def admin_walkin_products():
    products = [p for p in catalog_mod.merged() if p.get("online") is not False]
    # The accounting rate is "NGN value of one FCFA" (about 0.44), NOT a
    # whole number: reading it with clean_int truncated it to 0 -> 1, which
    # then divided nothing and printed a CFA supplier cost in Naira.
    rate = float(accounting_mod.current_exchange_rate())
    rows = []
    for p in products:
        cost_ngn = sec.clean_int(p.get("supplierCost") or 0, 0, 0, 10**9)
        rows.append({"id": p.get("id"), "name": p.get("name"),
            "priceNgn": p.get("priceNgn"), "priceCfa": p.get("priceCfa"),
            "image": p.get("image") or p.get("image_url") or "",
            # The costing fields let the walk-in modal show the profit of the
            # sale before it is recorded, exactly like the accounting desk.
            "supplierCost": cost_ngn,
            "supplierCostCfa": accounting_mod.supplier_cost_cfa(cost_ngn, rate)
                               if cost_ngn else 0,
            "supplierUrl": p.get("supplierSku") or "",
            "stock": catalog_mod.stock_of(p)})
    return jsonify(ok=True, exchangeRate=rate, products=rows)


@api.post("/admin/walk-in-sales")
@authmod.require_admin
@sec.require_csrf
def admin_walkin_sale_create():
    """Record a single-product walk-in sale, reserve stock, persist, then sync ledger."""
    d = request.get_json(silent=True) or {}
    name = sec.clean(d.get("customerName"), 160).strip()
    pid = sec.clean(d.get("productId"), 64).strip()
    qty = _requested_quantity(d.get("quantity"))
    payment = sec.clean(d.get("paymentMethod"), 24).lower()
    currency = accounting_mod.normalize_currency(d.get("currency"))
    price = sec.clean_int(d.get("salePrice"), -1, 0, 10**9)
    if not name or not pid or qty is None or payment not in {"cash", "transfer", "pos"} or not currency:
        return jsonify(ok=False, error="Enter customer, product, quantity, price, currency and payment method."), 400
    product = next((p for p in catalog_mod.merged() if str(p.get("id")) == pid), None)
    if not product or product.get("online") is False or catalog_mod.is_stock_locked(pid):
        return jsonify(ok=False, error="Product is unavailable for sale."), 409
    if price <= 0:
        return jsonify(ok=False, error="Sale price must be greater than zero."), 400
    reserved = catalog_mod.reserve_stock(pid, qty, actor=authmod.current_admin())
    if not reserved:
        return jsonify(ok=False, error="Insufficient stock or inventory service unavailable."), 409
    now = _utcnow(); oid = "WI" + uuid.uuid4().hex[:10].upper()
    cost_ngn = sec.clean_int(product.get("supplierCost") or 0, 0, 0, 10**9)
    # Same rate the accounting desk and the Sales dashboard use, kept as a
    # float so the stored order snapshot stays JSON-serialisable.
    rate = float(accounting_mod.current_exchange_rate())
    cost_in_currency = cost_ngn if currency == "NGN" else accounting_mod.supplier_cost_cfa(cost_ngn, rate)
    total = price * qty
    snapshot = {"currency": currency, "exchangeRate": rate, "saleAmount": total,
        "supplierCostNgn": cost_ngn * qty, "supplierQty": qty,
        "supplierUnitPriceNgn": cost_ngn, "deliveryExpense": 0, "discount": 0,
        "notes": "Walk-in sale · " + payment.upper(), "confirmedAt": now,
        "snapshotSource": "walk-in", "lineItems": [{"lineId":"line-01", "productId":pid,
        "name":product.get("name") or pid, "qty":qty, "saleAmount":total,
        "supplierCostNgn":cost_ngn * qty, "supplierUnitPriceNgn":cost_ngn,
        "supplierQty":qty, "supplierLink":product.get("supplierSku") or ""}]}
    payload = {"id":oid,"currency":currency,"total":total,"customer":{"name":name},
        "items":[{"id":pid,"name":product.get("name") or pid,"qty":qty,"price":price}],
        "accounting":snapshot,"source":"walk-in","paymentMethod":payment}
    order = {"id":oid,"customer_name":name,"email":"","phone":"","payment":payment,
        "items_count":qty,"total":total,"currency":currency,"source":"walk-in",
        "status":"confirmed","at":now,"updated_at":now,"payload":payload}
    try:
        if Config.SUPABASE_ENABLED and not supabase_store.create_order_strict(order):
            catalog_mod.release_stock(pid, qty, actor=authmod.current_admin())
            return jsonify(ok=False,error="Sale could not be saved to Supabase; stock reservation was rolled back."),503
        import db as dbmod
        dbmod.upsert_orders([{**order, "payload": json.dumps(payload, ensure_ascii=False)}])
    except Exception as exc:
        catalog_mod.release_stock(pid, qty, actor=authmod.current_admin())
        return jsonify(ok=False,error=f"Sale could not be recorded: {str(exc)[:180]}"),503
    sheet_sync = {"ok":False,"error":"Google Sheets sync did not run."}
    try:
        import google_sheets
        report = google_sheets.push_orders([order])
        sheet_sync = {"ok":bool(report),"report":report}
        if not report: sheet_sync["error"] = "No ledger tab accepted the sale."
    except Exception as exc:
        sheet_sync = {"ok":False,"error":str(exc)[:240]}
    # The same net-profit arithmetic the Sales dashboard and the ledger use:
    # selling price - cost price - delivery fee (a walk-in has no delivery).
    # A missing cost price is reported, not silently treated as 100% profit.
    try:
        figures = accounting_mod.entry_figures(snapshot, currency, rate)
        revenue = accounting_mod.amount(figures.get("saleAmount"))
        net_profit = accounting_mod.amount(figures.get("netProfit"))
        cost_missing = not bool(cost_ngn) and not figures.get("profitOverrideActive")
    except Exception:
        revenue, net_profit, cost_missing = total, None, not bool(cost_ngn)
    if cost_missing:
        # With no cost price the honest answer is "unknown", not "all of it is
        # profit": the modal then shows revenue only, and the message says why.
        net_profit = None
    audit(authmod.current_admin(),"walkin.sale",f"{oid} {pid} qty={qty} cur={currency} sheet={sheet_sync['ok']}",_ip())
    message = "Sale recorded." if sheet_sync["ok"] else (
        "Sale recorded, but Google Sheets sync failed: "
        + str(sheet_sync.get("error") or "unknown error"))
    if cost_missing:
        message += " Add this product's cost price so its profit counts."
    return jsonify(ok=True, orderId=oid, stockReserved=True, sheets=sheet_sync,
                   revenue=revenue, netProfit=net_profit,
                   costMissing=cost_missing, currency=currency,
                   message=message), (200 if sheet_sync["ok"] else 207)


@api.get("/admin/orders")
@authmod.require_admin
def admin_orders():
    limit = sec.clean_int(request.args.get("limit"), 200, 1, 1000)
    status = sec.clean(request.args.get("status"), 20)
    q = sec.clean(request.args.get("q"), 80).lower()
    start, end = _admin_date_bounds()
    sql = ("SELECT id, payload, email, customer_name, phone, country, city, zone, address, "
           "note, payment, proof_url, items_count, total, currency, source, status, at, updated_at "
           "FROM orders")
    where, params = [], []
    if status in STATUSES:
        where.append("status=?"); params.append(status)
    if start:
        where.append("at >= ?"); params.append(start + "T00:00:00")
    if end:
        where.append("at < ?"); params.append(end + "T00:00:00")
    if q:
        like = "%" + q + "%"
        # Search the decoded payload and the indexed contact columns before
        # LIMIT. This prevents an older matching order disappearing simply
        # because newer non-matches filled the first page.
        where.append("(id LIKE ? OR payload LIKE ? OR email LIKE ? OR customer_name LIKE ? OR phone LIKE ? OR city LIKE ? OR zone LIKE ?)")
        params.extend([like] * 7)
    if where:
        sql += " WHERE " + " AND ".join(where)
    # The indexed predicates (including search) are applied before LIMIT.
    # Decode once more below to retain the existing flexible JSON matching.
    sql += " ORDER BY at DESC LIMIT ?"
    params.append(limit)
    rows = query(sql, tuple(params))
    out = [_order_row(r) for r in rows]
    if q:
        out = [o for o in out if q in json.dumps(o, ensure_ascii=False).lower()]
    return jsonify(ok=True, count=len(out), orders=out)

@api.get("/admin/orders.csv")
@authmod.require_admin
def admin_orders_csv():
    start, end = _admin_date_bounds()
    q = sec.clean(request.args.get("q"), 80).lower()
    where, params = [], []
    if start:
        where.append("at >= ?"); params.append(start + "T00:00:00")
    if end:
        where.append("at < ?"); params.append(end + "T00:00:00")
    if q:
        like = "%" + q + "%"
        where.append("(id LIKE ? OR payload LIKE ? OR email LIKE ? OR customer_name LIKE ? OR phone LIKE ? OR city LIKE ? OR zone LIKE ?)")
        params.extend([like] * 7)
    sql = ("SELECT id, at, status, customer_name, phone, email, country, city, zone, "
           "address, note, payment, total, currency, items_count, proof_url FROM orders")
    if where:
        sql += " WHERE " + " AND ".join(where)
    rows = query(sql + " ORDER BY at DESC", tuple(params))
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["id", "date", "status", "name", "phone", "email", "country", "city",
                "zone", "address", "note", "payment", "total", "currency", "items", "proof"])
    for r in rows:
        w.writerow([r["id"], r["at"], r["status"], r["customer_name"], r["phone"], r["email"],
                    r["country"], r["city"], r["zone"], r["address"], r["note"], r["payment"],
                    r["total"], r["currency"], r["items_count"], r["proof_url"]])
    resp = make_response("\ufeff" + buf.getvalue())
    resp.headers["Content-Type"] = "text/csv; charset=utf-8"
    resp.headers["Content-Disposition"] = "attachment; filename=jaura-orders.csv"
    return resp

@api.get("/admin/payment-proofs")
@authmod.require_admin
def admin_payment_proofs():
    """Read payment receipts from the configured production store.

    Paginated: ``page`` (1-based) and ``perPage`` (default 10, the admin
    UI's page size) slice an ordered, stable list so the portal loads ten
    receipts at a time however many thousands are stored. Receipts are
    never trimmed or expired - only an explicit admin delete removes one -
    so `total`/`pages` describe the whole archive and any page of it stays
    reachable.

    ``limit`` remains supported for older callers and, when given without
    ``page``, keeps returning a plain unpaginated list.
    """
    per_page = sec.clean_int(request.args.get("perPage"), 10, 1, 200)
    page = sec.clean_int(request.args.get("page"), 0, 0, 100000)
    paginated = page > 0 or request.args.get("perPage") is not None
    # How deep the source read goes. Paginated reads still fetch the
    # ordered head of the list and slice it, which keeps the Supabase and
    # SQLite paths identical and the ordering stable between pages.
    fetch = sec.clean_int(request.args.get("limit"), 1000 if paginated else 200, 1, 5000)
    if catalog_mod._prod_source():
        from supabase_store import load_receipts
        rows = load_receipts(fetch)
        if rows is None:
            return jsonify(ok=False, error="Receipts are temporarily unavailable."), 503
    else:
        rows = [dict(r) for r in query(
            "SELECT id, order_id, name, phone, email, method, items, quantity, amount, "
            "note, file_url, file_name, file_size, mime, at "
            "FROM payment_proofs ORDER BY at DESC, id DESC LIMIT ?", (fetch,))]
    total = len(rows)
    pages = max(1, -(-total // per_page)) if paginated else 1
    if paginated:
        page = min(max(1, page or 1), pages)
        rows = rows[(page - 1) * per_page:(page - 1) * per_page + per_page]
    proofs = []
    for row in rows:
        d = dict(row)
        d.setdefault("at", d.get("created_at") or "")
        d.setdefault("mime", d.get("file_type") or "")
        if d.get("file_url"):
            d["file_url"] = storage.signed_url_for(d["file_url"])
        proofs.append(d)
    payload = {"ok": True, "count": len(proofs), "proofs": proofs, "total": total}
    if paginated:
        payload.update({"page": page, "pages": pages, "perPage": per_page})
    response = jsonify(**payload)
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


@api.delete("/admin/payment-proofs/<pid>")
@authmod.require_admin
@sec.require_csrf
def admin_payment_proof_delete(pid):
    """Delete one payment receipt and its Storage object.

    In production the row lookup stays in the request (it is one small read and
    it is what turns a stale id into an honest 404), while the Storage purge and
    the row delete run on the background queue: deleting a receipt should never
    depend on a Storage round trip finishing inside the proxy timeout.
    ``?sync=1`` performs the whole delete inline, as before.
    """
    prod_source = bool(catalog_mod._prod_source())
    if prod_source and not _wants_sync():
        from supabase_store import load_receipt
        row = load_receipt(pid)
        if not row:
            return jsonify(ok=False, error="That receipt is no longer there."), 404
        job = task_queue.enqueue("receipt.delete", {
            "id": str(pid), "orderId": row.get("order_id"),
            "fileUrl": row.get("file_url") or "",
            "actor": authmod.current_admin(), "ip": _ip(),
        })
        audit(authmod.current_admin(), "payment_proof.delete",
              f"{pid} {row.get('order_id') or ''} queued job={job['id']}", _ip())
        return jsonify(ok=True, id=str(pid), queued=True, deleteMode="queued",
                       jobId=job["id"], fileRemoved=False, job=job)
    if prod_source:
        from supabase_store import load_receipt, delete_receipt_strict
        row = load_receipt(pid)
        if not row:
            return jsonify(ok=False, error="That receipt is no longer there."), 404
        file_url = row.get("file_url") or ""
        if file_url and not storage.delete_upload(file_url):
            return jsonify(ok=False, error=(
                "The receipt file could not be removed from Storage. No changes were made.")), 503
        if not delete_receipt_strict(receipt_id=pid, order_id=row.get("order_id"), file_url=file_url):
            return jsonify(ok=False, error=(
                "The receipt could not be removed from Supabase. No changes were made.")), 503
        audit(authmod.current_admin(), "payment_proof.delete",
              f"{pid} {row.get('order_id') or ''} stored", _ip())
        return jsonify(ok=True, id=str(pid), fileRemoved=bool(file_url))

    try:
        local_id = int(pid)
    except (TypeError, ValueError):
        return jsonify(ok=False, error="Invalid receipt id."), 400
    row = one("SELECT id, order_id, file_url, file_name FROM payment_proofs WHERE id=?", (local_id,))
    if not row:
        return jsonify(ok=False, error="That receipt is no longer there."), 404
    file_url = row["file_url"] or ""
    removed = storage.delete_upload(file_url) if file_url else False
    execute("DELETE FROM payment_proofs WHERE id=?", (local_id,))
    if Config.SUPABASE_ENABLED:
        try:
            from supabase_store import delete_receipt
            delete_receipt(receipt_id=local_id, order_id=row["order_id"], file_url=file_url)
        except Exception:
            pass
    audit(authmod.current_admin(), "payment_proof.delete",
          f"{local_id} {row['order_id'] or ''} file_removed={removed}", _ip())
    return jsonify(ok=True, id=local_id, fileRemoved=removed)


@api.patch("/admin/orders/<oid>")
@authmod.require_admin
@sec.require_csrf
def admin_order_update(oid):
    """Confirm, decline, reopen, or record a partial payment.

    Customer-facing notices are persisted in the order payload (so they appear
    in My Account/status lookups) and also emailed asynchronously. A mail outage
    can never roll back the admin decision.
    """
    oid = sec.clean(oid, 24).upper()
    d = request.get_json(silent=True) or {}
    status = sec.clean(d.get("status"), 20)
    action = sec.clean(d.get("action"), 30)
    if status not in STATUSES:
        return jsonify(ok=False, error="status must be pending, confirmed or declined"), 400
    if action not in ("", "partial_payment"):
        return jsonify(ok=False, error="Unknown order action."), 400
    if action == "partial_payment" and status != "pending":
        return jsonify(ok=False, error="A partial payment must remain pending."), 400

    row = one("SELECT id, payload, status, email, total, currency, at, customer_name "
              "FROM orders WHERE id=?", (oid,))
    if not row:
        return jsonify(ok=False, error="Order not found."), 404
    try:
        payload = json.loads(row["payload"] or "{}")
    except (TypeError, ValueError):
        payload = {}
    if not isinstance(payload, dict):
        payload = {}

    old_status = row["status"] or payload.get("status") or "pending"
    now = _utcnow()
    previous_notice = payload.get("customer_notice")
    notice = ""
    notice_type = ""
    paid_amount = None
    balance = None

    if action == "partial_payment":
        # JSON numbers are preferred; tolerate commas/currency punctuation from
        # an admin typing "14,500" into the browser prompt.
        raw_paid = str(d.get("paidAmount") if d.get("paidAmount") is not None else "")
        paid_digits = re.sub(r"[^0-9]", "", raw_paid)
        paid_amount = int(paid_digits or 0)
        total = int(round(float(row["total"] or payload.get("total") or 0)))
        if total <= 0:
            return jsonify(ok=False, error="This order has no valid total."), 400
        if paid_amount <= 0:
            return jsonify(ok=False, error="Enter the amount the customer paid."), 400
        if paid_amount >= total:
            return jsonify(ok=False, error=(
                "The amount paid is not partial. Confirm the order if the exact total was received.")), 400
        balance = total - paid_amount
        notice = PENDING_BALANCE_NOTICE
        notice_type = "partial_payment"
        payload["payment_review"] = {
            "paid": paid_amount,
            "total": total,
            "balance": balance,
            "currency": row["currency"] or payload.get("currency") or "",
            "status": "pending_balance",
            "at": now,
        }
    elif status == "declined":
        reason = sec.clean(d.get("reason") or d.get("declineReason"), 180,
                           allow_newlines=False)
        reason_key = re.sub(r"[^a-z]", "", reason.lower())
        if reason_key in ("invalidreceipt", "invalidpaymentreceipt",
                          "invalidpaymentimage", "invalidpaymentimageuploaded",
                          "wrongreceipt", "wrongpaymentimage"):
            reason = "Invalid payment image uploaded"
            notice = INVALID_RECEIPT_NOTICE
        elif reason:
            notice = (reason if reason.lower().startswith("order declined:")
                      else "Order declined: " + reason)
        if notice:
            notice_type = "declined"
            payload["decline_reason"] = reason
    elif status == "confirmed":
        review = payload.get("payment_review")
        if isinstance(review, dict):
            review["status"] = "resolved"
            review["resolvedAt"] = now
        payload.pop("customer_notice", None)
        # Store the confirmed order's exchange rate alongside the order itself.
        # This is the first-confirmation moment and is intentionally immutable:
        # later edits to Admin -> Marketing's cfaRate cannot reprice history.
        # Existing confirmed records without a snapshot are handled as clearly
        # labelled legacy estimates by the accounting view.
        if not isinstance(payload.get("accounting"), dict):
            # Pre-fill the desk with the saved product supplier defaults (base
            # item cost in NGN + optional supplier link); the owner can edit
            # every field afterwards. The FCFA ledger converts this NGN cost at
            # push time with the rate locked here - the rate live at the moment
            # of confirmation.
            supplier_defaults = accounting_mod.saved_supplier_defaults(
                payload.get("items"))
            # Preserve gross per-line selling values and the order-level
            # promotion separately. Each item can then keep its own editable
            # selling price while the discounted net sale remains exact.
            gross_sale = payload.get("subtotal")
            if gross_sale is None:
                gross_sale = row["total"] if row["total"] is not None else payload.get("total")
            payload["accounting"] = accounting_mod.new_snapshot(
                gross_sale,
                row["currency"] or payload.get("currency"),
                accounting_mod.current_exchange_rate(), now,
                supplier_cost_ngn=supplier_defaults["costNgn"],
                supplier_qty=supplier_defaults["qty"],
                supplier_link=supplier_defaults["link"],
                discount=payload.get("discount", 0),
                cost_source=accounting_mod.supplier_cost_source(
                    payload.get("items")))
    elif status == "pending" and old_status == "declined":
        # A deliberate reopen clears the old decline banner. A partial-payment
        # action is handled above and installs its own current notice instead.
        payload.pop("decline_reason", None)
        payload.pop("customer_notice", None)

    should_notify = False
    if notice:
        current_notice = {
            "type": notice_type,
            "message": notice,
            "at": now,
        }
        payload["customer_notice"] = current_notice
        should_notify = (action == "partial_payment" or
                         not isinstance(previous_notice, dict) or
                         previous_notice.get("message") != notice or
                         old_status != status)

    payload["status"] = status
    payload["updatedAt"] = now
    payload["updatedBy"] = authmod.current_admin()
    if old_status != status:
        _sync_order_stock(payload, old_status, status, actor=authmod.current_admin())
    execute("UPDATE orders SET status=?, payload=?, updated_at=? WHERE id=?",
            (status, json.dumps(payload, ensure_ascii=False), now, oid))
    if old_status != status:
        _invalidate_confirmed_sales_cache()
    detail = oid + (f" paid={paid_amount} balance={balance}" if paid_amount is not None else "")
    audit(authmod.current_admin(), f"order.{action or status}", detail, _ip())

    # Mirror both status and notice/payment metadata so a restart cannot put an
    # old pending payload back or make a customer notification disappear.
    if Config.SUPABASE_ENABLED:
        try:
            from supabase_store import update_order as _sb_update_order
            mirrored = bool(_sb_update_order(oid, status=status, payload=payload))
        except Exception:
            mirrored = False
        if not mirrored:
            return jsonify(ok=False, error=(
                "The order update could not be confirmed in Supabase. Refresh "
                "and retry so the status, customer notice and payment review "
                "do not silently revert.")), 503

    # The owner's rule now: a confirmed order reaches her Google Sheet on its
    # own, idempotently (one row per order id), so nothing depends on pushing a
    # batch. Fire-and-forget and crash-safe: a Sheets outage can never roll back
    # the confirmation, and the retry queue picks the row up later.
    if status == "confirmed" and old_status != "confirmed":
        try:
            _sheets_auto_sync_order(payload, oid)
        except Exception as exc:            # pragma: no cover - defensive
            print(f"[sheets] auto-sync skipped for {oid}: {exc}")

    # Build one complete customer copy, with a fallback for legacy rows whose
    # payload predates the nested customer email field.
    customer_order = dict(payload)
    customer_order["id"] = customer_order.get("id") or oid
    cust = dict(customer_order.get("customer") or {})
    cust["email"] = cust.get("email") or row["email"] or ""
    customer_order["customer"] = cust

    # Confirmation and review notices are all fire-and-forget. The status write
    # above is already durable before any transport is attempted.
    if status == "confirmed" and old_status != "confirmed":
        try:
            import mailer
            mailer.notify_order_confirmed_async(customer_order)
        except Exception:
            pass
    elif should_notify:
        try:
            import mailer
            mailer.notify_order_notice_async(customer_order)
        except Exception:
            pass

    return jsonify(ok=True, id=oid, status=status, notice=notice or None,
                   paidAmount=paid_amount, balance=balance,
                   notificationTriggered=bool(should_notify))


def _purge_local_abandoned_carts_for_order(email="", token=""):
    """Delete local abandoned-cart rows associated with a deleted order."""
    removed = 0
    token = sec.clean(token, 80)
    email = sec.clean_email(email)
    try:
        if token:
            removed += execute("DELETE FROM abandoned_carts WHERE token=?", (token,)).rowcount
        if email:
            removed += execute("DELETE FROM abandoned_carts WHERE lower(email)=lower(?) AND converted_at IS NOT NULL", (email,)).rowcount
    except Exception as exc:
        print(f"[abandoned] local order cart purge skipped: {exc}")
    try:
        from supabase_store import delete_abandoned_carts_for_tokens, delete_abandoned_carts_for_email
        if token:
            delete_abandoned_carts_for_tokens([token])
        if email:
            delete_abandoned_carts_for_email(email, converted_only=True)
    except Exception as exc:
        print(f"[abandoned] remote order cart purge skipped: {exc}")
    return removed


def _abandoned_cart_mentions_product(row, product_id, product_name=""):
    try:
        items = json.loads((row or {}).get("items") if isinstance(row, dict) else row["items"] or "[]")
    except Exception:
        items = []
    pid = str(product_id or "").strip()
    pname = str(product_name or "").strip().lower()
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        if pid and str(item.get("id") or item.get("productId") or item.get("product_id") or "") == pid:
            return True
        if pname and str(item.get("name") or "").strip().lower() == pname:
            return True
    return False


def _purge_local_abandoned_carts_for_product(product_id, product_name=""):
    """Delete carts that reference a product being permanently deleted."""
    removed = 0
    try:
        rows = [dict(r) for r in query("SELECT token, items FROM abandoned_carts")]
        tokens = [r["token"] for r in rows if _abandoned_cart_mentions_product(r, product_id, product_name)]
        for token in tokens:
            removed += execute("DELETE FROM abandoned_carts WHERE token=?", (token,)).rowcount
    except Exception as exc:
        print(f"[abandoned] local product cart purge skipped: {exc}")
        tokens = []
    try:
        from supabase_store import delete_abandoned_carts_for_tokens, delete_abandoned_carts_for_product
        if tokens:
            delete_abandoned_carts_for_tokens(tokens)
        delete_abandoned_carts_for_product(product_id, product_name)
    except Exception as exc:
        print(f"[abandoned] remote product cart purge skipped: {exc}")
    return removed


# --------------------------------------------------- background task queue
# An admin deletion used to run its whole Supabase half - the atomic RPC, the
# child cascade, the Storage purge, the abandoned-cart sweep - inside the HTTP
# request. On the free instance that is a multi-second call: the browser timed
# out with "Could not reach server" while the delete was still running, and the
# operator retried work that had already started. The request now does one
# small durable write (the tombstone, so the product stops selling) and hands
# the heavy half to task_queue, which chunks it, retries it with backoff and
# reports it in the job panel below. DELETE ...?sync=1 keeps the old inline,
# fail-closed behaviour for the runbook and for tests that pin it.

def _wants_sync():
    return str(request.args.get("sync") or "").strip().lower() in (
        "1", "true", "yes", "on")


def _task_product_delete(payload):
    """The heavy half of a product delete, on the worker thread.

    Reuses catalog.remove(), so the production path is still the atomic
    hard_delete_products RPC with its own tombstone bookkeeping and media
    purge - no new SQL, no second implementation to drift.
    """
    pid = sec.clean(payload.get("id"), 64)
    if not pid:
        return {"skipped": "no id"}
    actor = str(payload.get("actor") or "scheduler")[:80]
    name = str(payload.get("name") or "")[:200]
    report = catalog_mod.remove(pid, actor) or {}
    abandoned = _purge_local_abandoned_carts_for_product(pid, name)
    errors = [str(e) for e in (report.get("errors") or [])]
    # A replay finds the row already gone. The RPC's contract is "report only
    # the ids that were there, and any error that stopped it" (pinned by
    # test_the_real_rpc_reports_only_ids_that_were_there), so an empty delete
    # WITH an error is a failure to retry, while an empty delete with NO error
    # means there is nothing left to remove. Never a silent success otherwise.
    if not report.get("deleted") and errors:
        raise RuntimeError(
            "the Supabase hard delete did not confirm this row: "
            + "; ".join(errors))
    _invalidate_all_catalog_caches()
    try:
        audit(actor, "product.delete",
              f"{pid} files_removed={report.get('files') or 0} "
              f"abandoned_carts={abandoned} mode=queued", "")
    except Exception:
        pass
    return {"id": pid, "deleted": bool(report.get("deleted")),
            "permanent": bool(report.get("deleted")),
            "rowDeleted": bool(report.get("row_deleted")),
            "tombstoned": bool(report.get("tombstoned")),
            "alreadyGone": not report.get("deleted"),
            "filesRemoved": int(report.get("files") or 0),
            "abandonedCartsRemoved": abandoned,
            "partial": bool(errors), "errors": errors[:5]}


def _task_receipt_delete(payload):
    """Purge one payment receipt's Storage object, then its row."""
    pid = str(payload.get("id") or "").strip()
    if not pid:
        return {"skipped": "no id"}
    from supabase_store import load_receipt, delete_receipt_strict
    row = load_receipt(pid) or {}
    file_url = str(payload.get("fileUrl") or row.get("file_url") or "")
    order_id = payload.get("orderId") or row.get("order_id")
    if not row and not file_url:
        return {"id": pid, "alreadyGone": True}
    file_removed = bool(storage.delete_upload(file_url)) if file_url else False
    if row and not delete_receipt_strict(receipt_id=pid, order_id=order_id,
                                         file_url=file_url):
        raise RuntimeError(
            f"Supabase did not confirm removal of receipt {pid}")
    try:
        audit(str(payload.get("actor") or "scheduler"), "payment_proof.delete",
              f"{pid} {order_id or ''} stored queued", str(payload.get("ip") or ""))
    except Exception:
        pass
    return {"id": pid, "fileRemoved": file_removed}


def _task_media_delete(payload):
    """Purge one unreferenced Storage object (discarded upload)."""
    url = sec.safe_url(payload.get("url") or "", 500)
    if not url:
        return {"skipped": "no url"}
    removed = bool(storage.delete_upload(url))
    return {"url": url[:180], "removed": removed}


task_queue.register("product.delete", _task_product_delete,
                    label="Delete product", actor=True)
task_queue.register("receipt.delete", _task_receipt_delete,
                    label="Delete payment receipt")
task_queue.register("media.delete", _task_media_delete,
                    label="Delete media file")


@api.get("/admin/tasks/jobs")
@authmod.require_admin
def admin_task_jobs():
    """The background job panel: what was queued, what landed, what retried."""
    return jsonify(ok=True, jobs=task_queue.snapshot(40),
                   stats=task_queue.stats())


@api.delete("/admin/tasks/jobs")
@api.post("/admin/tasks/jobs/clear")
@authmod.require_admin
@sec.require_csrf
def admin_task_jobs_clear():
    """Purge completed background jobs from the queue log."""
    d = request.get_json(silent=True) or {}
    include_failed = bool(
        (isinstance(d, dict) and d.get("includeFailed"))
        or request.args.get("includeFailed") == "1"
    )
    report = task_queue.clear_completed(include_failed=include_failed)
    audit(authmod.current_admin(), "tasks.clear",
          f"cleared={report.get('cleared', 0)}", _ip())
    return jsonify(ok=True,
                   cleared=report.get("cleared", 0),
                   clearedIds=report.get("clearedIds", []),
                   jobs=task_queue.snapshot(40),
                   stats=task_queue.stats())


@api.get("/admin/tasks/jobs/<job_id>")
@authmod.require_admin
def admin_task_job(job_id):
    """Poll one job - the portal uses it right after a queued delete."""
    job = task_queue.get(job_id)
    if not job:
        return jsonify(ok=False, error="Unknown job."), 404
    return jsonify(ok=True, job=job)


@api.post("/admin/tasks/jobs/<job_id>/retry")
@authmod.require_admin
@sec.require_csrf
def admin_task_job_retry(job_id):
    """Put a parked job back on the queue instead of re-running the request."""
    if not task_queue.requeue(job_id):
        return jsonify(ok=False, error="That job is not waiting to be retried."), 404
    audit(authmod.current_admin(), "task.retry", str(job_id)[:80], _ip())
    return jsonify(ok=True, jobId=job_id, job=task_queue.get(job_id))


@api.delete("/admin/orders/<oid>")
@authmod.require_admin
@sec.require_csrf
def admin_order_delete(oid):
    """Delete an order (with its uploaded payment receipt). Used only from the
    admin portal's explicit Delete button; it never runs on a status change."""
    oid = sec.clean(oid, 24).upper()
    row = one("SELECT id, email, status, payload, proof_url FROM orders WHERE id=?", (oid,))
    if not row:
        return jsonify(ok=False, error="Order not found."), 404
    try:
        payload = json.loads(row["payload"] or "{}")
    except ValueError:
        payload = {}
    old_status = row["status"] or payload.get("status") or "pending"
    if old_status == "confirmed":
        _sync_order_stock(payload, "confirmed", "pending",
                         actor=authmod.current_admin())
    else:
        # stock was reserved at checkout (both backends); deleting a pending
        # order frees it. _sync_order_stock itself no-ops for old pending rows
        # that predate atomic reservations.
        _sync_order_stock(payload, "pending", "declined",
                          actor=authmod.current_admin())

    # take the receipts out first — their files go too, so a deleted receipt
    # can no longer be downloaded from its old URL (and cannot be restored
    # from Supabase at the next boot, which is how they used to come back)
    proofs = query("SELECT id, file_url FROM payment_proofs WHERE order_id=?", (oid,)) or []
    urls = []
    for p in proofs:
        url = (p["file_url"] or "") if "file_url" in p.keys() else ""
        if url:
            urls.append(url)
    for url in (row["proof_url"] or "", payload.get("proofUrl") or "", payload.get("proof_url") or ""):
        if url:
            urls.append(url)
    seen_urls = set()
    files_removed = 0
    for url in urls:
        if url in seen_urls:
            continue
        seen_urls.add(url)
        try:
            if storage.delete_upload(url):
                files_removed += 1
        except Exception:
            pass
    prod_source = bool(catalog_mod._prod_source())
    if prod_source:
        # Supabase row + storage objects must go FIRST, or the boot restore
        # would resurrect the deleted order (and its receipts).
        try:
            from supabase_store import delete_order as _sb_delete_order
            deleted = bool(_sb_delete_order(oid))
        except Exception as exc:
            print(f"[supabase] order delete failed: {exc}")
            deleted = False
        if not deleted:
            return jsonify(ok=False, error=(
                "The order could not be deleted from Supabase. "
                "No changes were made.")), 503
    execute("DELETE FROM payment_proofs WHERE order_id=?", (oid,))
    # coupon redemptions belong to the order: a hard delete must not leave
    # their rows behind a gone order id (they would keep counting as uses).
    try:
        execute("DELETE FROM coupon_uses WHERE order_id=?", (oid,))
    except Exception:
        pass
    abandoned_removed = _purge_local_abandoned_carts_for_order(
        email=(row["email"] or payload.get("customer", {}).get("email") or payload.get("email") or ""),
        token=(payload.get("cartToken") or payload.get("cart_token") or ""))
    execute("DELETE FROM orders WHERE id=?", (oid,))

    if Config.SUPABASE_ENABLED and not prod_source:
        # the mirrored copy must go as well, or the boot-time restore from
        # Supabase quietly brings the order (and its receipts) straight back
        try:
            from supabase_store import delete_order as _sb_delete_order
            _sb_delete_order(oid)
        except Exception:
            pass

    audit(authmod.current_admin(), "order.delete",
          f"{oid} receipts={len(proofs)} files_removed={files_removed} abandoned_carts={abandoned_removed}", _ip())
    return jsonify(ok=True, id=oid, filesRemoved=files_removed, abandonedCartsRemoved=abandoned_removed)

# -------------------------------------------------------- admin: products
@api.get("/admin/products.csv")
@authmod.require_admin
def admin_products_csv():
    """Download the current admin catalogue without exposing it publicly."""
    fields = ("id", "sku", "name", "nameFr", "category", "priceNgn", "priceCfa",
              "stock", "online", "badge", "featured", "image")
    rows = catalog_mod.merged(include_hidden=True)
    out = io.StringIO()
    writer = csv.DictWriter(out, fieldnames=fields, extrasaction="ignore")
    writer.writeheader()
    for product in rows:
        writer.writerow({key: product.get(key, "") for key in fields})
    response = make_response("\ufeff" + out.getvalue())
    response.headers["Content-Type"] = "text/csv; charset=utf-8"
    response.headers["Content-Disposition"] = "attachment; filename=jaura-products.csv"
    return response

def _product_save_meta(product):
    """Lightweight save receipt; a write response must not rebuild the catalog."""
    row = product if isinstance(product, dict) else {}
    return {
        "updatedAt": str(row.get("updated_at") or row.get("updatedAt") or ""),
        "updatedBy": str(authmod.current_admin() or ""),
    }


def _publication_check(pid):
    """Where one saved row does or does not reach the public storefront.

    A save is only useful if the shop can show it. The write path used to
    answer "Saved successfully - live on the store now" for every confirmed
    row, even when the catalogue build drops it afterwards (a durable
    tombstone from an earlier delete, a soft-delete flag set by another
    writer, a dead ``source``, the fixture guard, or a name-confirmed dedupe
    fold). That silence is the owner's "I saved it, it is not in the shop"
    report, so every confirmed save now runs the storefront's own predicate
    and reports the result.

    The one case a save may legitimately undo - the id still sitting on the
    legacy durable delete list from an earlier delete - is cleared here and
    re-checked, so re-creating a product heals its own tombstone.
    """
    try:
        import catalog as _catalog_mod
        status = _catalog_mod.publication_status(pid)
        if (not status.get("live")
                and str(status.get("stage") or "") == "legacy-tombstone"):
            try:
                from supabase_store import clear_deleted_id
                clear_deleted_id(pid)
            except Exception:
                pass
            _invalidate_all_catalog_caches()
            status = _catalog_mod.publication_status(pid)
        return status
    except Exception as exc:      # a broken check never fails a real save
        return {"live": None, "stage": "check-failed",
                "reason": f"{exc.__class__.__name__}"}


# Every field that can still hold variant data on a product saved with NO
# options. The dirty-column (fast) write persists only the columns named in
# mergeFields, so a conversion back to a simple single-stock product must name
# ALL of them: otherwise optionStock, the per-variant supplier URLs and the
# per-variant prices quietly stay behind in the database while the editor
# shows a clean, optionless form - and the next open re-hydrates the whole
# variant block from those leftovers.
_SIMPLE_VARIANT_FIELDS = (
    "options", "colors",
    "optionStock", "optionPrices", "optionCompareAt",
    "optionSupplierSku", "optionSupplierUrls", "option_supplier_urls",
    "optionSku", "optionSkus", "option_sku",
    "optionSupplierCost", "optionSupplierCosts", "option_supplier_cost",
    "stock", "stock_quantity", "stockStatus",
)


def _force_simple_product_fields(payload):
    """Force-clear every variant field on an explicit no-options save.

    The admin editor sends ``options: []`` when the owner removes the last
    option (or taps "Remove all options"). The three-way merge may hand a
    stored variant map back - it is designed to preserve rows it believes the
    admin did not touch - so the conversion is applied AFTER the merge: no
    options means no per-variant stock, no per-variant supplier URLs, no
    per-variant prices, and no colour list to rebuild the option UI from.
    """
    payload = dict(payload or {})
    payload["options"] = []
    payload["colors"] = []
    payload["optionStock"] = {}
    payload["optionPrices"] = {}
    payload["optionCompareAt"] = {}
    payload["optionSupplierSku"] = {}
    payload["optionSupplierUrls"] = {}
    payload["option_supplier_urls"] = {}
    payload["optionSku"] = {}
    payload["optionSkus"] = {}
    payload["optionSupplierCost"] = {}
    payload["optionSupplierCosts"] = {}
    payload["option_supplier_cost"] = {}
    return payload


def _product_save_response(payload, stored_row_hint=None):
    """Save a product without losing untouched concurrent fields.

    Existing admin editors send ``mergeBase``/``mergeFields``. The route reads
    only that product by id, applies the three-way field merge, and in
    production patches only changed database columns. Persistence failures
    remain explicit; a successful response confirms the row written to the
    durable backend and invalidates the public catalogue/category snapshots.
    """
    save_started = time.perf_counter()
    # Updated-at movement never blocks a valid save. The target-row lookup is
    # still used for both baseUpdatedAt audit receipts and the field-level
    # three-way merge; unrelated newer values are retained while explicitly
    # dirty fields are applied, so a later supplier/other-admin write cannot
    # be silently reverted by a stale full-row editor copy.
    payload = dict(payload or {})
    # The owner's intent, captured BEFORE the three-way merge can hand a
    # stored variant map back: a save that explicitly carries an empty
    # options list converts the row into a simple single-stock product.
    explicit_no_options = ("options" in payload
                           and not list(payload.get("options") or []))
    base_updated_at = str(payload.pop("baseUpdatedAt", "") or "").strip()
    pid = str(payload.get("id") or "").strip()
    overwrote_updated_at = ""
    stored_row = (stored_row_hint if isinstance(stored_row_hint, dict)
                  and str(stored_row_hint.get("id") or "").strip() == pid else None)
    merge_kept = []
    merge_base = payload.pop("mergeBase", None)
    merge_dirty = payload.pop("mergeFields", None)
    merge_fields = {str(field) for field in merge_dirty} if isinstance(merge_dirty, list) else set()

    # Existing product edits carry a three-way merge base plus the fields the
    # admin actually changed. For ordinary text/stock/price edits, send only
    # those changed columns to the database. The database's atomic UPDATE
    # preserves every untouched value without a catalogue-wide read first.
    # Media writes stay on the full path because old photo references must be
    # compared before the storage cleanup guard can purge them.
    media_fields = {"image", "image_url", "imageUrl", "images", "video", "video_url"}
    fast_dirty = set()
    if (pid and isinstance(merge_base, dict) and merge_base
            and str(merge_base.get("id") or "") == pid
            and merge_fields and not (merge_fields & media_fields)
            and catalog_mod._prod_source()):
        fast_dirty = merge_fields
        payload["_saveDirtyFields"] = sorted(fast_dirty)
        payload["_saveExisting"] = True

    # A direct primary-key/legacy-id lookup preserves baseUpdatedAt receipts
    # and the existing per-field merge semantics without scanning the catalog.
    # Brand-new product creates carry neither baseUpdatedAt nor mergeBase, so
    # skip the lookup there to keep saves well inside the mobile deadline.
    if pid and stored_row is None and (base_updated_at or (isinstance(merge_base, dict) and merge_base)):
        try:
            stored_row = catalog_mod.product_for_save(pid)
        except Exception:
            stored_row = None          # a failed read never blocks a save
    if stored_row is not None and base_updated_at:
        current_updated_at = str(stored_row.get("updated_at") or "").strip()
        if current_updated_at and current_updated_at != base_updated_at:
            overwrote_updated_at = current_updated_at

    # Apply the existing three-way merge on both backends. Production then
    # persists only the dirty columns; local/compatibility saves write the
    # merged complete row, preserving exactly the same field ownership rules.
    if isinstance(merge_base, dict) and merge_base:
        try:
            from product_merge import merge_is_worthwhile, merge_product_edit
            if merge_is_worthwhile(merge_base, payload, stored_row):
                payload, merge_kept = merge_product_edit(
                    merge_base, payload, stored_row, dirty=merge_dirty)
        except Exception as exc:        # a broken merge is never a failed save
            print(f"[merge] per-field merge skipped: {exc}")
            merge_kept = []
    if explicit_no_options:
        # Apply the conversion AFTER the merge (which is designed to keep
        # stored values it believes the admin never touched) and make sure
        # the dirty-column write persists it: a row with no options stores no
        # variant data at all, and the storefront must then render zero
        # option buttons and sell from the single general stock count.
        payload = _force_simple_product_fields(payload)
        if isinstance(payload.get("_saveDirtyFields"), list):
            payload["_saveDirtyFields"] = sorted(
                set(str(field) for field in payload["_saveDirtyFields"])
                | set(_SIMPLE_VARIANT_FIELDS))
    pid_probe = str((payload or {}).get("id") or "")[:80]
    name_probe = str((payload or {}).get("name") or "")[:120]
    try:
        result = catalog_mod.upsert(payload, authmod.current_admin())
    except Exception as exc:
        try:
            import observability
            observability.record_failure("admin.product_save", exc,
                                         payload_id=pid_probe,
                                         logger=current_app.logger)
        except Exception:
            pass
        try:
            audit(authmod.current_admin(), "product.save_failed",
                  f"error={exc!r} id={pid_probe} name={name_probe}", _ip())
        except Exception:
            pass
        return jsonify(ok=False, error=(
            "The product could not be saved because the database operation failed. "
            "No changes were acknowledged; please retry.")), 503
    product, action = result[0], result[1]
    mirrored = result[2] if len(result) > 2 else True
    if not product:
        if action == "permanently-removed":
            return jsonify(ok=False, error=(
                "That product was permanently deleted from the shop and "
                "cannot be re-created.")), 400
        if action == "test-fixture":
            return jsonify(ok=False, error=(
                "That is a test product from the test suite, not a shop piece. "
                "It cannot be added to the storefront. Delete it instead.")), 400
        if action == "error" or mirrored is False:
            detail = ""
            try:
                from supabase_store import last_write_blocker
                detail = last_write_blocker()
            except Exception:
                detail = ""
            try:
                audit(authmod.current_admin(), "product.save_failed",
                      f"backend rejected id={pid_probe} name={name_probe} "
                      f"reason={detail or 'unknown'}", _ip())
            except Exception:
                pass
            body = {"ok": False,
                    "error": ("The product could not be saved to Supabase. "
                              "No changes were made.")}
            if detail:
                # The owner sees the plain sentence; the exact reason (which
                # column, which cover) rides along so the portal and the audit
                # log can name it instead of blaming "the database".
                body["detail"] = detail
            return jsonify(**body), 503
        return jsonify(ok=False, error="A product needs at least a name."), 400
    if mirrored is False:
        return jsonify(ok=False, error=(
            "The product could not be saved to Supabase. No changes were made."),
            product=product, action=action, mirrored=False,
            meta=_product_save_meta(product)), 503
    try:
        audit(authmod.current_admin(), f"product.{'create' if action == 'created' else 'update'}",
              f"{product.get('id')} «{product.get('name','')}» online={product.get('online')} "
              f"stock={product.get('stock')} priceNgn={product.get('priceNgn')}", _ip())
    except Exception:
        pass
    # A save built on a copy the editor had opened before the row moved on
    # still WINS - but the overwrite is recorded rather than hidden, so a
    # crossed edit ("my price change vanished") is traceable to the exact
    # save that replaced it.
    if overwrote_updated_at:
        try:
            audit(authmod.current_admin(), "product.save_overwrite",
                  f"id={product.get('id')} editor_seen={base_updated_at} "
                  f"replaced={overwrote_updated_at} actor="
                  f"{authmod.current_admin()}", _ip())
        except Exception:
            pass
    if merge_kept:
        try:
            audit(authmod.current_admin(), "product.save_merged",
                  f"id={product.get('id')} kept_newer={','.join(sorted(merge_kept)[:40])} "
                  f"actor={authmod.current_admin()}", _ip())
        except Exception:
            pass
    # Purge EVERY catalogue representation (list snapshot + category menu)
    # so the storefront and the /admin dashboard both read fresh database
    # rows on the next request.
    _invalidate_all_catalog_caches()
    publication = _publication_check(product.get("id"))
    body = dict(ok=True, product=product, action=action, mirrored=mirrored,
                meta=_product_save_meta(product))
    if publication.get("live") is not None:
        # The admin portal must never print "Live on the store now" for a row
        # the catalogue build drops. ``live`` is the storefront's own answer,
        # measured after the write, and ``publishReason`` names the filter.
        body["live"] = bool(publication.get("live"))
        if not publication.get("live"):
            body["publishStage"] = str(publication.get("stage") or "")
            body["publishReason"] = str(publication.get("reason") or "")
            try:
                audit(authmod.current_admin(), "product.not_live",
                      f"{product.get('id')} stage={body['publishStage']} "
                      f"reason={body['publishReason']}", _ip())
            except Exception:
                pass
    if overwrote_updated_at:
        # Retained only for API diagnostics; the save remains successful and
        # audit logging above is the operator-facing history.
        body["overwrote"] = overwrote_updated_at
    if merge_kept:
        # Quiet metadata for tests/diagnostics; no customer-facing toast or
        # overwrite/merge notice is returned.
        body["merged"] = True
        body["kept"] = sorted(merge_kept)
    response = jsonify(**body)
    response.headers["Server-Timing"] = (
        f"product-save;dur={(time.perf_counter() - save_started) * 1000:.2f}")
    return response


@api.put("/admin/products/<pid>/media")
@authmod.require_admin
@sec.require_csrf
def admin_product_media_update(pid):
    """Publish a product's media edit immediately, without waiting for Save.

    The existing row is the merge base and only the media fields are marked
    dirty. The ordinary all-or-nothing save path confirms the new references
    before catalog.upsert hard-deletes now-unreferenced replaced uploads. If
    upload, save, or database confirmation fails, the old saved reference is
    untouched and the storage reference guard keeps that only copy safe.
    """
    if request.content_length and request.content_length > 64 * 1024:
        return jsonify(ok=False, error="Media list is too large."), 413
    product_id = sec.clean(pid, 64)
    d = request.get_json(silent=True) or {}
    raw_images = d.get("images") if isinstance(d, dict) else None
    if not product_id or not isinstance(raw_images, list) or len(raw_images) > 20:
        return jsonify(ok=False, error="A product and up to 20 media URLs are required."), 400
    images = []
    seen = set()
    for raw in raw_images:
        if not isinstance(raw, str):
            return jsonify(ok=False, error="Every media entry must be a URL."), 400
        url = raw.strip()
        if not url or len(url) > 2000:
            return jsonify(ok=False, error="Every media entry must be a valid URL."), 400
        if url not in seen:
            seen.add(url)
            images.append(url)
    if not images:
        return jsonify(ok=False, error="Add a replacement photo before removing the last saved media."), 400
    try:
        current = catalog_mod.product_for_save(product_id, strict=True)
    except Exception as exc:
        # A catalogue read that failed is not proof the product is gone. The
        # owner saw "That product is no longer available." while the row was
        # still there and the database was simply slow - the old photo was
        # always safe, so answer 503 and say so.
        try:
            import observability
            observability.record_failure("admin.media_save", exc,
                                         payload_id=product_id,
                                         logger=current_app.logger)
        except Exception:
            pass
        return jsonify(ok=False, error=(
            "The catalogue could not be read to load that product. The "
            "previously saved photo is safe and nothing was changed - "
            "please retry.")), 503
    if not current:
        return jsonify(ok=False, error="That product is no longer available."), 404
    product = dict(current)
    product.update({"image": images[0], "image_url": images[0],
                    "imageUrl": images[0], "images": images,
                    "baseUpdatedAt": str(current.get("updated_at") or ""),
                    "mergeBase": dict(current),
                    "mergeFields": ["image", "image_url", "imageUrl", "images"]})
    return _product_save_response(product, stored_row_hint=current)


@api.post("/admin/products")
@authmod.require_admin
@sec.require_csrf
def admin_product_upsert():
    """Save one product. Live for the next visitor immediately."""
    d = request.get_json(silent=True) or {}
    return _product_save_response(d.get("product") or d)


@api.post("/products")
@api.put("/products")
@authmod.require_admin
@sec.require_csrf
def admin_product_upsert_alias():
    """Admin-compatible product save alias for clients using /api/products."""
    d = request.get_json(silent=True) or {}
    return _product_save_response(d.get("product") or d)


@api.post("/products/variants")
@api.put("/products/variants")
@authmod.require_admin
@sec.require_csrf
def admin_product_variants_upsert_alias():
    """Save variant-specific fields without dropping any existing product data.

    Accepts either a full {product:{...}} payload or a patch:
      {productId, options, optionStock, optionPrices, optionCompareAt,
       optionSupplierSku/optionSupplierUrls, optionSku, colors, stock}.
    The current product row is loaded first, then patched and saved through the
    same catalog.normalize()/Supabase all-or-nothing path as the main editor.
    """
    d = request.get_json(silent=True) or {}
    if isinstance(d.get("product"), dict):
        return _product_save_response(d["product"])
    pid = sec.clean(d.get("productId") or d.get("id"), 64)
    if not pid:
        return jsonify(ok=False, error="productId is required."), 400
    read_error = None
    try:
        product = catalog_mod.product_for_save(pid)
    except Exception as exc:
        product = None
        read_error = exc
    if not product:
        # A catalogue read that blew up is NOT "product not found": saying
        # 404 here made a temporarily unreachable database look like the
        # product had vanished. Only a clean read that genuinely cannot
        # find the row answers 404.
        if read_error is not None:
            try:
                import observability
                observability.record_failure("admin.variant_save", read_error,
                                             payload_id=pid, logger=current_app.logger)
            except Exception:
                pass
            return jsonify(ok=False, error=(
                "The catalogue could not be read to load that product. "
                "Nothing was changed - please retry.")), 503
        return jsonify(ok=False, error="Product not found."), 404
    patch = dict(product)
    dirty_fields = set()
    explicit_availability = False
    # Explicitly collect every variant/admin field this endpoint may own.
    aliases = {
        "options": ("options",),
        "colors": ("colors",),
        "optionStock": ("optionStock", "option_stock", "variantStock", "variant_stock"),
        "optionPrices": ("optionPrices", "option_prices", "variantPrices", "variant_prices", "priceOverrides", "price_overrides"),
        "optionCompareAt": ("optionCompareAt", "option_compare_at", "variantCompareAt", "variant_compare_at", "variantComparePrices", "variant_compare_prices"),
        "optionSupplierSku": ("optionSupplierSku", "option_supplier_sku", "optionSupplierUrls", "option_supplier_urls", "variantSupplierUrls", "variant_supplier_urls"),
        "optionSku": ("optionSku", "option_sku", "optionSkus", "option_skus", "variantSku", "variant_sku", "variantSkus", "variant_skus"),
        "optionSupplierCost": ("optionSupplierCost", "optionsSupplierCost", "option_supplier_cost", "options_supplier_cost", "optionSupplierCosts", "option_supplier_costs", "variantSupplierCosts", "variant_supplier_costs", "optionCosts", "option_costs"),
        "supplierCost": ("supplierCost", "supplier_cost", "supplierPrice", "supplier_price"),
        "supplierSku": ("supplierSku", "supplier_sku", "supplierUrl", "supplier_url"),
        "stock": ("stock", "stock_quantity"),
        "stock_quantity": ("stock_quantity", "stock"),
        "compareNgn": ("compareNgn", "compare_ngn", "compareAtPrice", "compare_at_price"),
        "bulkQty": ("bulkQty", "bulk_qty", "bulkQuantity", "bulk_quantity", "bulkDiscountQty", "bulk_discount_qty"),
        "bulkPercent": ("bulkPercent", "bulk_percent", "bulkDiscountPercent", "bulk_discount_percent"),
        "stockStatus": ("stockStatus", "stock_status"),
    }
    for canonical, names in aliases.items():
        for name in names:
            if name in d:
                patch[canonical] = d.get(name)
                dirty_fields.add(canonical)
                if canonical == "stockStatus":
                    explicit_availability = True
                if canonical == "supplierSku":
                    patch["supplierUrl"] = d.get(name)
                    patch["supplier_url"] = d.get(name)
                break
    # Availability flags an API client may send instead of stockStatus.
    for name in ("is_in_stock", "in_stock"):
        if name in d:
            explicit_availability = True
            flag = d.get(name)
            off = (flag is False
                   or (isinstance(flag, (int, float)) and flag == 0)
                   or (not isinstance(flag, (dict, list))
                       and str(flag).strip().lower()
                       in ("false", "0", "out", "no", "off")))
            patch["stockStatus"] = "out" if off else "in"
            dirty_fields.add("stockStatus")
            break
    # A plain `stock: 0` on a product that tracks per-variant quantities
    # means "the whole product is switched off" (the reported "out of stock
    # does not save" case): without the explicit flag, catalog.normalize's
    # variant sum would silently re-stock the row from the stored variant
    # numbers. Only infer the flag when this payload does not manage the
    # per-variant numbers itself - a caller that sends optionStock is
    # deliberately setting availability per variant and wins.
    variant_payload_keys = ("optionStock", "option_stock",
                            "variantStock", "variant_stock")
    if not any(k in d for k in variant_payload_keys):
        explicit_qty = None
        for name in ("stock", "stock_quantity"):
            if name not in d:
                continue
            raw = d.get(name)
            try:
                if raw is not None and str(raw).strip() != "":
                    explicit_qty = float(raw)
                    break
            except (TypeError, ValueError):
                pass
        if explicit_qty is not None:
            current_map = patch.get("optionStock") \
                if isinstance(patch.get("optionStock"), dict) else {}
            map_sum = sum(int(v or 0) for v in current_map.values()) \
                if current_map else 0
            if explicit_qty == 0:
                patch["stockStatus"] = "out"
                dirty_fields.add("stockStatus")
            elif explicit_qty > 0:
                if not explicit_availability:
                    patch["stockStatus"] = "in"
                    dirty_fields.add("stockStatus")
                if current_map and map_sum == 0:
                    # Re-stocking a row whose variants were all zero with a
                    # whole-product quantity clears variant tracking. An
                    # explicit available status also clears the durable admin
                    # lock so later supplier reads can update it again.
                    patch["optionStock"] = {}
                    dirty_fields.add("optionStock")
    elif not explicit_availability:
        # Variant editors send the entire optionStock map. Treat a non-empty
        # map as the explicit availability decision: any positive variant
        # clears a prior manual lock; an all-zero map establishes one.
        raw_map = next((d.get(k) for k in variant_payload_keys if k in d), None)
        if isinstance(raw_map, dict) and raw_map:
            total = 0
            for value in raw_map.values():
                try:
                    total += max(0, int(float(value or 0)))
                except (TypeError, ValueError):
                    continue
            patch["stockStatus"] = "in" if total > 0 else "out"
            dirty_fields.add("stockStatus")
    if dirty_fields:
        patch["baseUpdatedAt"] = str(product.get("updated_at") or "")
        patch["mergeBase"] = dict(product)
        patch["mergeFields"] = sorted(dirty_fields)
    return _product_save_response(patch, stored_row_hint=product)

@api.delete("/admin/products/<pid>")
@authmod.require_admin
@sec.require_csrf
def admin_product_delete(pid):
    """Delete one product — by default into the Trash / Recycler.

    The default path MOVES the product to the dedicated trash store instead of
    destroying it: a full snapshot is kept (so it can be restored with its
    photos, prices and stock intact), the row is tombstoned out of every
    active listing, and nothing is purged from Storage. The live catalogue
    count can therefore never jump (283 -> 325) from deleted rows resurfacing:
    a trashed id is excluded from the storefront, the admin list and search
    until it is restored or permanently deleted.

    ``?permanent=1`` (or the legacy ``?sync=1``) skips the trash and runs the
    original hard delete inline; the Admin UI now uses this mode for every
    product Delete action. ``?queued=1`` keeps the old queued hard delete.
    The runbook behaviour remains fail-closed — 200 only when the RPC either
    confirmed the physical row removed or verified the permanent tombstone
    for a rowless/seed-only ID, 503 with the RPC report otherwise.

    Deleting the products-table row alone is not enough for a seed product:
    catalog.merged() unions the bundled seed rows on every read, so the durable
    deleted-ids list is written too (supabase_store.save_deleted_ids — the
    restorable list, NOT the permanent SQL ledger).
    """
    pid = sec.clean(pid, 64)
    wants_permanent = _wants_sync() or str(
        request.args.get("permanent") or "").strip().lower() in ("1", "true", "yes", "on")
    wants_queued = str(request.args.get("queued") or "").strip().lower() in (
        "1", "true", "yes", "on")
    if wants_permanent:
        return _sync_product_delete(pid)
    if wants_queued and catalog_mod._prod_source():
        return _queue_product_delete(pid)
    return _trash_product(pid)


def _product_trash_rows():
    """Trashed product snapshots, or None when the store cannot be read."""
    if catalog_mod._prod_source():
        return supabase_store.load_product_trash()
    row = one("SELECT value FROM growth_settings WHERE key=?",
              (supabase_store.PRODUCT_TRASH_KEY,))
    if not row or not row["value"]:
        return []
    try:
        value = json.loads(row["value"])
    except (TypeError, ValueError):
        return []
    return value if isinstance(value, list) else []


def _product_trash_save(rows):
    serialized = json.dumps(list(rows or []), ensure_ascii=False,
                            separators=(",", ":"))
    if catalog_mod._prod_source():
        if not supabase_store.save_product_trash(rows):
            return False
    try:
        execute(
            "INSERT INTO growth_settings (key,value) VALUES (?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (supabase_store.PRODUCT_TRASH_KEY, serialized))
    except Exception as exc:
        if not catalog_mod._prod_source():
            print(f"[trash] local write failed: {exc}")
            return False
    return True


def _trash_record_for(product, actor, now):
    """A compact, restorable snapshot of one product for the trash store."""
    product = dict(product or {})
    return {
        "id": str(product.get("id") or ""),
        "name": str(product.get("name") or "")[:200],
        "sku": str(product.get("sku") or "")[:80],
        "category": str(product.get("category") or "")[:40],
        "image": catalog_mod.primary_image(product) if hasattr(
            catalog_mod, "primary_image") else str(product.get("image") or ""),
        "stock": product.get("stock_quantity", product.get("stock", 0)),
        "payload": product,
        "deletedAt": now,
        "deletedBy": actor,
    }


def _trash_product(pid):
    """Move one product to the Trash / Recycler (soft, restorable delete)."""
    now = _utcnow()
    actor = authmod.current_admin()
    try:
        existing = catalog_mod.product_index(include_hidden=True).get(pid) or {}
    except Exception:
        existing = {}
    trash = _product_trash_rows()
    if trash is None:
        return jsonify(ok=False, error=(
            "The Trash could not be read from the store, so the product was "
            "not deleted. Nothing was removed - retry.")), 503
    already = next((row for row in trash
                    if isinstance(row, dict) and str(row.get("id")) == pid), None)
    if not existing and already:
        # A repeat delete of a product already sitting in the trash is a
        # success, not an error (the operator's intent is already the truth).
        return jsonify(ok=True, id=pid, deleted=True, trashed=True,
                       alreadyTrashed=True, deleteMode="trash",
                       meta=catalog_mod.meta())
    if not existing:
        # The id is not in the live catalogue (an already-removed row, or a
        # stale mirror copy). The old contract still applies: tombstone the id
        # so it can never resurface. The trash record is minimal - a restore
        # will say honestly that no saved copy exists.
        record = {"id": pid, "name": "", "sku": "", "category": "",
                  "image": "", "stock": 0, "payload": None,
                  "deletedAt": now, "deletedBy": actor}
    else:
        record = _trash_record_for(existing, actor, now)
    updated_trash = ([row for row in trash
                      if not (isinstance(row, dict) and str(row.get("id")) == pid)]
                     + [record])
    if not _product_trash_save(updated_trash):
        return jsonify(ok=False, error=(
            "The product could not be moved to the Trash. Nothing was "
            "removed - retry.")), 503

    # Restorable tombstone: the durable deleted-ids list (NOT the permanent
    # SQL ledger), so a later restore can clear it again.
    production = bool(catalog_mod._prod_source())
    tombstone_ok = True
    if production:
        try:
            from supabase_store import load_deleted_ids, save_deleted_ids
            current = load_deleted_ids()
            if current is None or pid not in current:
                tombstone_ok = bool(save_deleted_ids(
                    list(current or []) + [pid]))
        except Exception as exc:
            print(f"[trash] durable tombstone failed: {exc}")
            tombstone_ok = False
    hidden = catalog_mod.hide_now(pid, actor)
    if not hidden and not production:
        tombstone_ok = False
    if not tombstone_ok:
        # Roll the trash entry back so the store never claims a delete that
        # did not take effect on the catalogue.
        _product_trash_save([row for row in updated_trash
                             if not (isinstance(row, dict) and str(row.get("id")) == pid)])
        return jsonify(ok=False, error=(
            "The durable tombstone could not be written, so the product was "
            "not moved to the Trash. Nothing was removed - retry.")), 503

    # Soft-tombstone the products-table row (source="deleted"). Media and the
    # row itself are kept so Restore brings the piece back exactly as it was.
    if production:
        try:
            from supabase_store import delete_products_strict
            delete_products_strict([pid])
        except Exception as exc:
            print(f"[trash] products row tombstone skipped: {exc}")
    abandoned = _purge_local_abandoned_carts_for_product(
        pid, str(existing.get("name") or ""))
    _invalidate_all_catalog_caches()
    audit(actor, "product.trash", f"{pid} stock={record.get('stock')}", _ip())
    return jsonify(ok=True, id=pid, deleted=True, trashed=True,
                   deleteMode="trash", filesRemoved=0,
                   abandonedCartsRemoved=abandoned,
                   trashCount=len(updated_trash),
                   meta=catalog_mod.meta())


@api.get("/admin/products/trash")
@authmod.require_admin
def admin_product_trash_list():
    """The Trash / Recycler: deleted products excluded from every listing."""
    rows = _product_trash_rows()
    if rows is None:
        return jsonify(ok=False, error="The Trash could not be read from the store."), 503
    items = [{
        "id": row.get("id"),
        "name": row.get("name"),
        "sku": row.get("sku"),
        "category": row.get("category"),
        "image": row.get("image"),
        "stock": row.get("stock"),
        "deletedAt": row.get("deletedAt"),
        "deletedBy": row.get("deletedBy"),
    } for row in rows if isinstance(row, dict) and row.get("id")]
    items.sort(key=lambda row: str(row.get("deletedAt") or ""), reverse=True)
    response = jsonify(ok=True, count=len(items), items=items)
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


@api.post("/admin/products/trash/<pid>/restore")
@authmod.require_admin
@sec.require_csrf
def admin_product_trash_restore(pid):
    """Restore one product from the Trash back onto the store."""
    pid = sec.clean(pid, 64)
    rows = _product_trash_rows()
    if rows is None:
        return jsonify(ok=False, error="The Trash could not be read from the store."), 503
    record = next((row for row in rows
                   if isinstance(row, dict) and str(row.get("id")) == pid), None)
    if not record:
        return jsonify(ok=False, error="That product is not in the Trash."), 404
    payload = record.get("payload") if isinstance(record.get("payload"), dict) else {}
    if not payload:
        return jsonify(ok=False, error=(
            "The saved copy of that product is incomplete, so it cannot be "
            "restored. Permanently delete it and re-create the product instead.")), 409
    restored, state, ok = catalog_mod.upsert(payload, authmod.current_admin())
    if not ok or restored is None:
        reason = {"permanently-removed": (
                      "That product was permanently deleted earlier and cannot "
                      "be restored. Re-create it as a new product."),
                  "test-fixture": "Test fixture products cannot be restored.",
                  "rejected": "The saved copy failed validation."}.get(state, state or "error")
        return jsonify(ok=False, error=f"The product could not be restored. {reason}"), 409
    remaining = [row for row in rows
                 if not (isinstance(row, dict) and str(row.get("id")) == pid)]
    if not _product_trash_save(remaining):
        # The product IS live again; a leftover trash row only means the
        # button stays visible. Report success with a warning note.
        audit(authmod.current_admin(), "product.restore", f"{pid} trash-row-left", _ip())
        return jsonify(ok=True, id=pid, restored=True, product=restored,
                       warning="The product is restored, but it could not be removed from the Trash list. Delete it from the Trash manually.")
    _invalidate_all_catalog_caches()
    audit(authmod.current_admin(), "product.restore", pid, _ip())
    return jsonify(ok=True, id=pid, restored=True, product=restored,
                   trashCount=len(remaining), meta=catalog_mod.meta())


@api.delete("/admin/products/trash/<pid>")
@authmod.require_admin
@sec.require_csrf
def admin_product_trash_purge(pid):
    """Permanently delete one product from the Trash.

    This is the manual purge: the products-table row, its media in Storage and
    the trash snapshot are all destroyed, and the id is written to the
    permanent SQL ledger so no mirror, import or redeploy can bring it back.
    """
    pid = sec.clean(pid, 64)
    rows = _product_trash_rows()
    if rows is None:
        return jsonify(ok=False, error="The Trash could not be read from the store."), 503
    record = next((row for row in rows
                   if isinstance(row, dict) and str(row.get("id")) == pid), None)
    if not record:
        return jsonify(ok=False, error="That product is not in the Trash."), 404
    # Remove the trash snapshot first: a half-completed purge must never leave
    # a trash entry whose product data was already destroyed.
    if not _product_trash_save([row for row in rows
                                if not (isinstance(row, dict) and str(row.get("id")) == pid)]):
        return jsonify(ok=False, error=(
            "The product could not be removed from the Trash. Nothing was "
            "permanently deleted - retry.")), 503
    result = _sync_product_delete(pid)
    # _sync_product_delete answers either a plain 200 Response or a
    # (response, status) tuple for every failure path.
    failed = isinstance(result, tuple) and result[1] != 200
    if not isinstance(result, tuple) and getattr(result, "status_code", 200) >= 400:
        failed = True
    if failed:
        # The permanent delete failed; keep the piece in the trash so the
        # owner can retry instead of losing the record entirely.
        _product_trash_save(rows)
        return result
    audit(authmod.current_admin(), "product.trash.purge", pid, _ip())
    return result


def _queue_product_delete(pid):
    """The fast path: tombstone now, purge on the queue."""
    try:
        existing = catalog_mod.product_index(include_hidden=True).get(pid) or {}
    except Exception:
        existing = {}
    name = str((existing or {}).get("name") or "")[:200]
    actor = authmod.current_admin()
    try:
        from supabase_store import add_deleted_id
        confirmed = bool(add_deleted_id(pid))
        detail = ""
    except Exception as exc:
        confirmed, detail = False, str(exc)
    if not confirmed:
        return jsonify(ok=False, error=(
            "The durable tombstone could not be written in Supabase, so the "
            "product was not deleted. Nothing was removed - retry so it cannot "
            "come back after the next deploy."), detail=detail[:200]), 503
    # The durable tombstone is what hides it for every reader; the local list
    # is what hides it for this process on the very next request, without
    # waiting for the queue worker to reach the job.
    catalog_mod.hide_now(pid, actor)
    job = task_queue.enqueue("product.delete",
                             {"id": pid, "name": name, "actor": actor,
                              "ip": _ip()})
    _invalidate_all_catalog_caches()
    audit(actor, "product.delete",
          f"{pid} queued job={job['id']} tombstone=confirmed mode=queued", _ip())
    return jsonify(ok=True, id=pid, deleted=True, queued=True,
                   deleteMode="queued", jobId=job["id"],
                   filesRemoved=0, filesPending=True,
                   abandonedCartsRemoved=0, meta=catalog_mod.meta())


def _sync_product_delete(pid):
    """The original inline delete: blocks, and never claims work it did not do.

    A Supabase delete that neither removed a physical row nor verified the
    permanent tombstone for a rowless/seed-only ID, or one that did confirm
    the product gone but failed a media/tombstone cleanup step, is a 503 with
    the RPC report - it is never reported as a successful Supabase delete.
    ``deleteMode`` says which backend did the work: ``"supabase-hard"`` (the
    atomic RPC removed the row or verified its no-return tombstone, purged
    the media and wrote the durable tombstone) or ``"local-only"`` (this
    deployment is not Supabase-authoritative and only the local catalogue
    changed). ``rowDeleted`` and ``tombstoned`` keep those proofs distinct.
    """
    files_removed = 0
    try:
        existing_for_purge = catalog_mod.product_index(include_hidden=True).get(pid) or {}
    except Exception:
        existing_for_purge = {}
    product_name_for_purge = str((existing_for_purge or {}).get("name") or "")
    abandoned_removed = 0
    delete_mode = "local-only"
    notes = []
    row_deleted = False
    tombstoned = False
    if catalog_mod._prod_source():
        delete_mode = "supabase-hard"
        from supabase_store import hard_delete_products
        report = hard_delete_products([pid])
        files_removed = int(report.get("files") or 0)
        row_deleted = pid in {
            str(x) for x in (report.get("deleted") or [])}
        tombstoned = pid in {
            str(x) for x in (report.get("tombstoned") or [])}
        confirmed_gone = set()
        for key in ("deleted", "tombstoned", "confirmed_gone"):
            confirmed_gone.update(
                str(x) for x in (report.get(key) or []))
        if pid not in confirmed_gone:
            return jsonify(ok=False, error=(
                "The product and its media could not be permanently deleted "
                "from Supabase. No changes were made."), report=report), 503
        if report.get("errors"):
            outcome = ("The product row was removed" if row_deleted
                       else "The product was permanently tombstoned")
            return jsonify(ok=False, error=(
                f"{outcome}, but one or more media/tombstone cleanup steps "
                "failed. Retry so no media or tombstones are left behind."),
                report=report), 503
        catalog_mod.hide_now(pid, authmod.current_admin())
        abandoned_removed = _purge_local_abandoned_carts_for_product(pid, product_name_for_purge)
        catalog_mod._sync_repo_async()
    else:
        before = catalog_mod.merged(include_hidden=True)
        report = catalog_mod.remove(pid, authmod.current_admin()) or {}
        after = catalog_mod.merged(include_hidden=True)
        if not report.get("deleted"):
            return jsonify(ok=False, error=(
                "The product could not be removed from the local catalogue. "
                "No changes were made."), report=report), 503
        row_deleted = bool(report.get("row_deleted", report.get("deleted")))
        tombstoned = bool(report.get("tombstoned"))
        # catalog.remove() already purges; this count is informational.
        before_keys = {storage._key_from_url(u) for p in before if str((p or {}).get("id") or "") == pid for u in getattr(catalog_mod, "_media_refs")(p)}
        after_keys = {storage._key_from_url(u) for p in after for u in getattr(catalog_mod, "_media_refs")(p)}
        files_removed = len([k for k in before_keys if k and k not in after_keys])
        # A local-only delete that could not reach an active Supabase mirror
        # is still a local delete; say so instead of failing silently.
        notes = [str(e) for e in (report.get("errors") or [])]
        abandoned_removed = _purge_local_abandoned_carts_for_product(pid, product_name_for_purge)
    audit(authmod.current_admin(), "product.delete", f"{pid} files_removed={files_removed} abandoned_carts={abandoned_removed} mode={delete_mode}", _ip())
    # A deleted product leaves both the catalogue and the category lists:
    # purge every representation so the storefront grid AND the category
    # menu reflect the removal on the next request.
    _invalidate_all_catalog_caches()
    body = dict(ok=True, id=pid, permanent=True, rowDeleted=row_deleted,
                tombstoned=tombstoned, filesRemoved=files_removed,
                abandonedCartsRemoved=abandoned_removed,
                deleteMode=delete_mode, meta=catalog_mod.meta())
    if notes:
        body["notes"] = notes
    return jsonify(**body)


@api.put("/admin/products")
@authmod.require_admin
@sec.require_csrf
def admin_products_replace():
    """Replace the whole catalogue (CSV / bulk import)."""
    d = request.get_json(silent=True) or {}
    products = d.get("products")
    if not isinstance(products, list):
        return jsonify(ok=False, error="Send {products: [...]}."), 400
    result = catalog_mod.replace_all(products, authmod.current_admin())
    kept, rejected = result[0], result[1]
    mirrored = result[2] if len(result) > 2 else True
    if mirrored is False:
        return jsonify(ok=False, error=(
            "The bulk product import could not be confirmed in Supabase. No "
            "fields were silently dropped; run the products migration and retry."),
            saved=0, rejected=rejected, mirrored=False, meta=catalog_mod.meta()), 503
    # Bulk import rewrites the catalogue and can add products to categories
    # that had none: purge both caches so lists and menus are fresh.
    _invalidate_all_catalog_caches()
    return jsonify(ok=True, saved=len(kept), rejected=rejected, mirrored=mirrored,
                   meta=catalog_mod.meta())

# ---------------------------------------------------- admin: repo / dual sync
@api.post("/admin/photos/repair")
@authmod.require_admin
@sec.require_csrf
def admin_photos_repair():
    """Re-point products whose stored photo is missing from the bucket.

    A product whose uploaded photo no longer exists in Supabase Storage shows
    the branded "PHOTO COMING SOON" card forever, however often it is saved
    with a new photo - the row keeps pointing at the dead URL. This walks the
    live catalogue, finds covers that are really missing, swaps in a photo
    that does exist (a sibling gallery entry, otherwise a committed repo photo
    for the slug) and saves, so the fix survives the next deploy.
    """
    limit = sec.clean_int(request.args.get("limit"), 80, 1, 200)
    report = catalog_mod.repair_dead_photos(limit=limit,
                                            actor=authmod.current_admin())
    audit(authmod.current_admin(), "product.photos_repair",
          f"checked={report.get('checked')} missing={len(report.get('missing') or [])} "
          f"repaired={len(report.get('repaired') or [])} "
          f"failed={len(report.get('failed') or [])}", _ip())
    return jsonify(ok=True, **report)


@api.post("/photo-missing")
def photo_missing():
    """A browser tells us one of our product photos 404ed; heal the row.

    The storefront's image `onerror` handler already swaps in the placeholder
    (nothing ever shows a broken icon); this is the other half - the shop
    learns WHICH photo is really gone and, when the product still has a usable
    one, re-points the row so every device and every later deploy shows the
    real photo again. Only a same-origin /uploads reference that a live
    product row actually carries may be reported; anything else is ignored.
    """
    limited = sec.guard("photo-missing", limit=60, window=600)
    if limited:
        return limited
    d = request.get_json(silent=True) or {}
    url = sec.safe_url(d.get("url") or "", 500)
    if not url:
        return jsonify(ok=False, error="url required"), 400
    try:
        import storage as _storage
        key = _storage.own_upload_path(url)
    except Exception:
        key = ""
    if not key:
        return jsonify(ok=False, error="Not one of our uploads."), 400
    hit = None
    for p in catalog_mod.merged(include_hidden=True):
        refs = [p.get("image")] + list(p.get("images") or [])
        if any(_storage.own_upload_path(str(r or "")) == key for r in refs):
            hit = p
            break
    if hit is None:
        return jsonify(ok=True, repaired=False, reason="no product uses that photo")
    try:
        if _storage.object_exists(hit.get("image")) is not False:
            return jsonify(ok=True, repaired=False, reason="the object is there")
    except Exception:
        return jsonify(ok=True, repaired=False, reason="could not check")
    image = catalog_mod.repair_product_photo(hit.get("id"))
    return jsonify(ok=True, repaired=bool(image), image=image or "")


@api.get("/admin/sync/status")
@authmod.require_admin
def admin_sync_status():
    """Report whether Supabase and the GitHub repo sync are configured."""
    sb = Config.SUPABASE_ENABLED
    try:
        from supabase_store import ping as _sb_ping
        health = _sb_ping()
    except Exception:
        health = "unreachable" if sb else "not_configured"
    ght = bool(Config.GITHUB_TOKEN)
    repo = Config.GITHUB_REPOSITORY or ""
    # try to resolve the repo from git remote when not set explicitly
    if not repo:
        try:
            import repo_sync
            repo = repo_sync._resolve_repo()
        except Exception:
            repo = ""
    # Surface the publish gate so the portal can explain WHY the repository
    # copy cannot be updated from this instance.
    try:
        import repo_sync
        blocked_reason = repo_sync.repo_sync_blocked_reason()
    except Exception:
        blocked_reason = "Repository sync availability could not be determined."
    return jsonify(ok=True, supabase=sb, supabaseHealth=health, gitToken=ght,
                   gitRepo=repo, gitBranch=Config.GITHUB_BRANCH,
                   onWrite=bool(Config.REPO_SYNC_ON_WRITE),
                   syncBlockedReason=blocked_reason)


ALERT_SORTS = ("urgent", "newest", "name")


@api.get("/admin/supplier-alerts")
@authmod.require_admin
def admin_supplier_alerts():
    """Supplier low/out items that the shop is still selling.

    Only items ACTIVE on the website and IN STOCK are listed. A supplier
    low/out on something already hidden, trashed or zeroed is left out (counted
    as ``excluded``). Each listed item carries ``seen``: False means a new drop
    the owner has not acknowledged yet. ``sort`` is urgent (default), newest or
    name.
    """
    sort = str(request.args.get("sort") or "urgent").strip().lower()
    if sort not in ALERT_SORTS:
        sort = "urgent"
    import supplier_alerts
    ledger = supplier_alerts.read_ledger()
    alerts = []
    excluded = 0
    for row in catalog_mod.supplier_alert_rows():
        status = str(row.get("supplier_status") or "ok")
        if status not in {"out_of_stock", "low_stock"}:
            continue
        if not catalog_mod.supplier_alert_sellable(row):
            excluded += 1
            continue
        view = supplier_alerts.alert_status(ledger, row, catalog_mod.supplier_alert_sellable)
        alerts.append({"id": str(row.get("id") or ""), "name": row.get("name") or "",
                       "image": row.get("image_url") or row.get("image") or "",
                       "supplierUrl": row.get("supplierSku") or row.get("supplierUrl") or "",
                       "priceNgn": row.get("priceNgn"), "priceCfa": row.get("priceCfa"),
                       "stock": catalog_mod.stock_of(row),
                       "status": status,
                       "online": True,
                       "seen": bool(view["seen"]),
                       "since": view["since"]})
    name_key = lambda a: str(a["name"]).lower()  # noqa: E731
    if sort == "name":
        alerts.sort(key=name_key)
    elif sort == "newest":
        alerts.sort(key=name_key)
        alerts.sort(key=lambda a: a["since"] or "", reverse=True)
    else:
        alerts.sort(key=name_key)
        alerts.sort(key=lambda a: a["status"] != "out_of_stock")
    return jsonify(ok=True, alerts=alerts, sort=sort, ledgerReady=ledger is not None,
                   counts={"total": len(alerts),
                           "outOfStock": sum(1 for a in alerts if a["status"] == "out_of_stock"),
                           "lowStock": sum(1 for a in alerts if a["status"] == "low_stock"),
                           "unseen": sum(1 for a in alerts if not a["seen"]),
                           "seen": sum(1 for a in alerts if a["seen"]),
                           "excluded": excluded})


@api.get("/admin/inventory-alerts")
@authmod.require_admin
def admin_inventory_alerts():
    """Variant-level shop stockouts the owner has not been told about yet.

    Separate from Supplier Alerts on purpose: this is the SHOP's own quantity
    (the colour the shopper cannot buy any more), not what the supplier has.
    """
    import inventory_alerts
    return jsonify(ok=True, inventory=inventory_alerts.status())


@api.post("/admin/inventory-alerts/check")
@authmod.require_admin
@sec.require_csrf
def admin_inventory_alerts_check():
    """Run the variant sweep now (Admin "Check stock now")."""
    import inventory_alerts
    result = inventory_alerts.sweep()
    audit(authmod.current_admin(), "inventory.check",
          f"scanned={result.get('scanned')} changed={result.get('changed')} "
          f"sent={result.get('sent')}", _ip())
    return jsonify(ok=True, result=result, inventory=inventory_alerts.status())


@api.post("/admin/inventory-alerts/mark-seen")
@authmod.require_admin
@sec.require_csrf
def admin_inventory_alerts_mark_seen():
    """Acknowledge one variant's stockout so the card stops flagging it."""
    import inventory_alerts
    d = request.get_json(silent=True) or {}
    pid = sec.clean(d.get("productId"), 80, allow_newlines=False)
    option = sec.clean(d.get("option"), 160, allow_newlines=False)
    if not pid:
        return jsonify(ok=False, error="Product id required."), 400
    result = inventory_alerts.mark_seen(pid, option)
    if not result.get("ok"):
        return jsonify(ok=False, error="That stockout could not be acknowledged."), 404
    return jsonify(ok=True, inventory=inventory_alerts.status())


@api.post("/admin/supplier-alerts/<pid>/mark-seen")
@authmod.require_admin
@sec.require_csrf
def admin_supplier_alert_mark_seen(pid):
    """Acknowledge a supplier alert: it moves to Previously Seen everywhere."""
    pid = sec.clean(pid, 64).strip()
    if not pid:
        return jsonify(ok=False, error="Product id required."), 400
    import supplier_alerts
    result = supplier_alerts.mark_seen(pid)
    if result.get("skipped"):
        return jsonify(ok=False, error="The seen status could not be saved. Please try again.",
                       detail=str(result.get("skipped"))[:120]), 503
    _invalidate_all_catalog_caches()
    return jsonify(ok=True, marked=int(result.get("marked") or 0))


# ------------------------------------------- supplier stock CHANGE alerts
# The owner's 2026-12-11 directive: a dedicated Supplier Stock Alerts screen
# fed by the watchdog's three-way change history (went out of stock / stock
# reduced / back in stock), plus an authenticated endpoint an external cron can
# ping to force a full-catalogue check.

SUPPLIER_ALERT_TYPES = ("all", "out_of_stock", "reduced", "back_in_stock")
SUPPLIER_ALERT_STATUSES = ("all", "unread", "resolved")


def _watchdog_token_supplied():
    """The bearer/header credential on this request, '' when absent."""
    auth = str(request.headers.get("Authorization", "") or "").strip()
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return str(request.headers.get("X-Watchdog-Token", "") or "").strip()


def _watchdog_token_ok():
    """Constant-time check against Config.WATCHDOG_TOKEN (never logged)."""
    want = str(getattr(Config, "WATCHDOG_TOKEN", "") or "").strip()
    supplied = _watchdog_token_supplied()
    if not want or not supplied:
        return False
    return hmac.compare_digest(supplied.encode("utf-8"), want.encode("utf-8"))


@api.get("/admin/supplier-stock-alerts")
@authmod.require_admin
def admin_supplier_stock_alerts():
    """The dedicated Supplier Stock Alerts screen feed.

    ``type`` filters one of the three change types (``all`` by default) and
    ``status`` filters ``unread`` / ``resolved`` / ``all``. The response always
    carries ``counts`` (exact unread out-of-stock / reduced / back-in-stock
    numbers) so the dashboard banner and the nav badge share one source.
    """
    import supplier_stock_alerts
    change_type = str(request.args.get("type") or "all").strip().lower()
    if change_type not in SUPPLIER_ALERT_TYPES:
        change_type = "all"
    status = str(request.args.get("status") or "all").strip().lower()
    if status not in SUPPLIER_ALERT_STATUSES:
        status = "all"
    try:
        limit = int(request.args.get("limit") or 100)
    except (TypeError, ValueError):
        limit = 100
    limit = max(1, min(200, limit))
    try:
        offset = int(request.args.get("offset") or 0)
    except (TypeError, ValueError):
        offset = 0
    alerts = supplier_stock_alerts.list_alerts(change_type=change_type,
                                               status=status, limit=limit,
                                               offset=max(0, offset))
    watchdog = {}
    try:
        import supplier_watchdog
        watchdog = supplier_watchdog.sweep_status()
    except Exception:
        watchdog = {}
    response = jsonify(ok=alerts is not None,
                       alerts=alerts or [],
                       counts=supplier_stock_alerts.counts(),
                       summary=supplier_stock_alerts.summary(),
                       watchdog=watchdog,
                       filter={"type": change_type, "status": status,
                               "limit": limit, "offset": max(0, offset)},
                       storageReady=alerts is not None,
                       generatedAt=datetime.datetime.utcnow().isoformat(timespec="seconds") + "Z")
    return response


@api.post("/admin/supplier-stock-alerts/<aid>/resolve")
@authmod.require_admin
@sec.require_csrf
def admin_supplier_stock_alert_resolve(aid):
    """Quick action: mark one supplier stock change resolved."""
    import supplier_stock_alerts
    alert_id = sec.clean(aid, 80, allow_newlines=False).strip()
    if not alert_id:
        return jsonify(ok=False, error="Alert id required."), 400
    body = request.get_json(silent=True) or {}
    if body.get("resolved") is False:
        return jsonify(ok=False, error="Alerts can only be marked resolved."), 400
    result = supplier_stock_alerts.resolve(alert_id, authmod.current_admin() or "")
    if not result.get("resolved"):
        return jsonify(ok=False, error="That alert could not be resolved. Try again.",
                       detail=str(result.get("skipped") or "")[:120]), 503
    try:
        audit(authmod.current_admin(), "supplier_stock_alert.resolve",
              f"alert={alert_id}", _ip())
    except Exception:
        pass
    return jsonify(ok=True, resolved=True, at=result.get("at") or "",
                   counts=supplier_stock_alerts.counts())


@api.get("/admin/watchdog/status")
@authmod.require_admin
def admin_watchdog_status():
    """Last full sweep, whether one is running, and exact alert counts."""
    import supplier_watchdog
    import supplier_stock_alerts
    return jsonify(ok=True, watchdog=supplier_watchdog.sweep_status(),
                   alerts=supplier_stock_alerts.summary())


@api.post("/admin/watchdog/run")
def admin_watchdog_run():
    """Force a full-catalogue supplier check now.

    Two credentials are accepted, on purpose:

    * a signed-in admin session (the Admin "Check Supplier Stock Now" button,
      with the normal CSRF header), or
    * ``Authorization: Bearer <WATCHDOG_TOKEN>`` / ``X-Watchdog-Token`` for an
      external cron (GitHub Actions, UptimeRobot, a phone shortcut).

    The full sweep runs on a daemon thread so a cron ping never holds an HTTP
    worker for minutes. ``wait`` (or ``wait_seconds``) lets the Admin button
    wait a bounded time for the result; a still-running sweep answers with its
    state and the panel polls ``/admin/watchdog/status``.
    """
    token_ok = _watchdog_token_ok()
    if not token_ok:
        if not authmod.current_admin():
            return jsonify(ok=False, error="Please sign in as the shop admin."), 401
        if not sec.csrf_ok():
            return jsonify(ok=False, error="Invalid or missing CSRF token. Refresh the page."), 403
    limited = sec.guard("watchdog-run", limit=12, window=300)
    if limited:
        return limited
    body = request.get_json(silent=True) or {}
    mode = str(body.get("mode") or request.args.get("mode") or "full").strip().lower()
    if mode not in ("full", "light"):
        mode = "full"
    wait = bool(body.get("wait")) or str(request.args.get("wait") or "") in ("1", "true", "yes")
    try:
        wait_seconds = float(body.get("waitSeconds") or request.args.get("waitSeconds")
                             or 20)
    except (TypeError, ValueError):
        wait_seconds = 20.0
    import supplier_watchdog
    if mode == "light":
        result = supplier_watchdog.tick(limit=supplier_watchdog.DEFAULT_BATCH_SIZE,
                                        min_interval_seconds=0, link_limit=2)
        try:
            import supplier_stock_alerts
            emailed = supplier_stock_alerts.send_pending_email()
            result = {**result, "alertsEmailed": int(emailed.get("count") or 0),
                      "alertsPending": int(emailed.get("pending") or 0)}
        except Exception:
            pass
        return jsonify(ok=True, started=False, mode=mode, result=result,
                       state=supplier_watchdog.sweep_status())
    started = supplier_watchdog.start_full_sweep(force=True)
    state = started.get("state") or supplier_watchdog.sweep_status()
    if started.get("started") and wait:
        state = supplier_watchdog.wait_for_sweep(wait_seconds)
    try:
        audit(authmod.current_admin() or "watchdog-token", "watchdog.run",
              f"mode={mode} started={bool(started.get('started'))} "
              f"checked={(state.get('last') or {}).get('checked')}", _ip())
    except Exception:
        pass
    return jsonify(ok=True, started=bool(started.get("started")),
                   reason=started.get("reason") or "", mode=mode, state=state)


@api.post("/admin/supplier-alerts/<pid>/toggle-out-of-stock")
@authmod.require_admin
@sec.require_csrf
def admin_supplier_alert_toggle(pid):
    pid = sec.clean(pid, 64).strip()
    if not pid:
        return jsonify(ok=False, error="Product id required."), 400
    # This is an absolute stock action, not a reversible visibility switch.
    # Restocking requires an explicit quantity in the product editor.
    saved = catalog_mod.set_variant_stock(pid, 0, actor=authmod.current_admin())
    if saved is None:
        return jsonify(ok=False, error="Product not found."), 404
    if not saved:
        return jsonify(ok=False, error="Store stock could not be saved."), 503
    _invalidate_all_catalog_caches()
    return jsonify(ok=True, outOfStock=True, stock=0)



@api.get("/admin/catalog/health")
@authmod.require_admin
def admin_catalog_health():
    """What the recovery card shows before anything is changed.

    ``unavailable`` is the number of rows the storefront is currently hiding
    (soft-deleted, inactive or hidden). ``writeLock`` says whether
    recover_unavailable_products.sql has been applied to this database; when it
    is false the card offers the exact SQL instead of pretending a recovery
    would stick.
    """
    try:
        health = catalog_mod.catalog_health()
    except Exception as exc:
        return jsonify(ok=False, error=f"Catalogue health could not be read: {str(exc)[:200]}"), 503
    health["local"] = not bool(catalog_mod._prod_source())
    response = jsonify(ok=True, health=health)
    response.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
    return response


@api.post("/admin/catalog/recover")
@authmod.require_admin
@sec.require_csrf
def admin_catalog_recover():
    """Restore every unavailable product. Admin-only, confirmed, audited.

    Body (all optional): ``{ids: [...], reason: "..."}``. With no ids this is
    the owner's one-click "bring my products back" action. Permanently deleted
    ids are skipped by the database; this route reports that count instead of
    silently including them.
    """
    body = request.get_json(silent=True) or {}
    raw_ids = body.get("ids") if isinstance(body, dict) else None
    ids = []
    if isinstance(raw_ids, list):
        for value in raw_ids[:500]:
            pid = sec.clean(value, 64).strip()
            if pid:
                ids.append(pid)
    reason = sec.clean(body.get("reason"), 120).strip() or "Admin catalogue recovery"
    try:
        report = catalog_mod.recover_unavailable_products(ids=ids or None,
                                                          reason=reason)
    except Exception as exc:
        return jsonify(ok=False, error=f"The recovery could not run: {str(exc)[:200]}"), 503
    if not report.get("ok"):
        return jsonify(ok=False, error=report.get("error") or
                       "The recovery could not run.", report=report), 503
    _invalidate_all_catalog_caches()
    try:
        audit(authmod.current_admin(), "catalog.recover",
              f"restored={report.get('restored')} method={report.get('method')} "
              f"reason={reason}", _ip())
    except Exception:
        pass
    restored = int(report.get("restored") or 0)
    message = (f"{restored} product{'s' if restored != 1 else ''} restored."
               if restored else "Nothing was unavailable - every product is already live.")
    return jsonify(ok=True, message=message, report=report,
                   health=catalog_mod.catalog_health())


@api.post("/admin/catalog/repair-image-urls")
@authmod.require_admin
@sec.require_csrf
def admin_catalog_repair_image_urls():
    """Rewrite legacy same-origin /uploads/ covers to absolute bucket URLs.

    Absolute public Supabase Storage URLs are the storage contract; a relative
    cover only works while /uploads/ can still redirect, and it 404s on any
    other host. This is idempotent and reports how many rows changed.
    """
    try:
        from supabase_store import repair_relative_image_urls
        fixed = repair_relative_image_urls()
    except Exception as exc:
        return jsonify(ok=False, error=f"Covers could not be repaired: {str(exc)[:200]}"), 503
    if fixed:
        _invalidate_all_catalog_caches()
        audit(authmod.current_admin(), "catalog.repair_image_urls",
              f"fixed={fixed}", _ip())
    return jsonify(ok=True, fixed=fixed,
                   message=(f"{fixed} cover URL{'s' if fixed != 1 else ''} rewritten to the public bucket."
                            if fixed else "Every saved cover already uses an absolute URL."),
                   health=catalog_mod.catalog_health())


@api.get("/admin/stock-locks")
@authmod.require_admin
def admin_stock_locks():
    """Products the owner switched to "Out of stock" by hand, and why.

    A hand-set OUT is a decision, so the supplier watchdog is not allowed to
    mirror a supplier's "In stock" back onto it - this list is the durable
    record of those locks (growth_settings, mirrored in the catalogue file), so
    it survives a redeploy exactly like the lock decision itself.
    """
    try:
        locks = catalog_mod.manual_stock_locks()
    except Exception as exc:
        return jsonify(ok=False, error=f"Stock locks could not be read: {exc}"), 503
    live = {}
    try:
        for row in catalog_mod.merged(include_hidden=True) or []:
            pid = str((row or {}).get("id") or "").strip()
            if pid:
                live[pid] = row
    except Exception:
        live = {}
    items = []
    for pid, meta in sorted(locks.items()):
        row = live.get(pid) or {}
        meta = meta if isinstance(meta, dict) else {}
        items.append({"id": pid, "name": row.get("name") or pid,
                      "stock": catalog_mod.stock_of(row) if row else 0,
                      "supplierUrl": str(row.get("supplierSku") or "")[:500],
                      "at": meta.get("at") or "", "by": meta.get("by") or "",
                      "why": meta.get("why") or "",
                      "stillInCatalogue": bool(row)})
    summary = {}
    try:
        import supplier_watchdog
        summary = supplier_watchdog.summary()
    except Exception:
        summary = {}
    return jsonify(ok=True, count=len(items), locks=items,
                   watchdog={"enabled": summary.get("at") is not None,
                             "checked": summary.get("checked", 0),
                             "links": summary.get("links", 0),
                             "updated": summary.get("updated", 0),
                             "locked": summary.get("locked", 0),
                             "warnings": summary.get("warnings", 0),
                             "at": summary.get("at") or "",
                             "lastError": summary.get("lastError") or ""})


@api.post("/admin/stock-locks/<pid>/release")
@authmod.require_admin
@sec.require_csrf
def admin_stock_lock_release(pid):
    """Release one manual out-of-stock lock so supplier sync may restock again.

    This is the ONLY automated-side release: clearing the lock does not put any
    quantity on the shelf, so the storefront stays "Out of stock" until the next
    supplier tick (or the owner typing a quantity) says otherwise.
    """
    pid = sec.clean(pid, 64).strip()
    if not pid:
        return jsonify(ok=False, error="Product id required."), 400
    if not catalog_mod.is_stock_locked(pid):
        return jsonify(ok=True, released=False, reason="That product is not locked out.")
    ok = catalog_mod.forget_manual_stock_lock(pid, actor=authmod.current_admin())
    if not ok:
        return jsonify(ok=False, error=(
            "The lock could not be cleared everywhere it is stored. Nothing was "
            "released; try again.")), 503
    audit(authmod.current_admin(), "product.stock_lock.release", pid, _ip())
    return jsonify(ok=True, released=True, id=pid)


@api.post("/admin/sync/repo")
@authmod.require_admin
@sec.require_csrf
def admin_sync_repo():
    """Regenerate the repository data files and commit/push to GitHub.

    This is the manual "Sync to GitHub" button in the admin portal. It applies
    the same best-effort path as the automatic post-write sync but runs it
    synchronously so the admin gets an immediate result. It is gated by the
    same rule as every publish path (repo_sync.repo_sync_blocked_reason): on
    anything but a deployed production/staging instance it answers 409 with
    the reason instead of publishing scratch catalogue state to the repo.
    """
    limited = sec.guard("repo-sync", limit=10, window=600)
    if limited:
        return limited
    import repo_sync
    reason = repo_sync.repo_sync_blocked_reason()
    if reason:
        return jsonify(ok=False, error=reason, blocked=True), 409
    try:
        ok, report = repo_sync.regenerate(commit=True, push=True)
    except Exception as exc:
        return jsonify(ok=False, error=f"Sync failed: {exc}"), 500
    audit(authmod.current_admin(), "admin.repo_sync",
          f"ok={ok} committed={report.get('committed')} pushed={report.get('pushed')}",
          _ip())
    return jsonify(ok=bool(ok), **report)


@api.get("/admin/mail/status")
@authmod.require_admin
def admin_mail_status():
    """Which email transport is live for order/receipt mails (no secrets).

    The Orders tab shows this above the receipts table: orders and customer
    receipts are emailed to the shop, the receipt WITH the customer's own
    file attached, over HTTPS (Resend/Brevo) first because Render's free
    instances block outbound SMTP ports, with SMTP as a fallback.
    """
    import mailer
    st = mailer.transport_status()
    return jsonify(ok=True, **st)


@api.post("/admin/mail/test")
@authmod.require_admin
@sec.require_csrf
def admin_mail_test():
    """The Orders tab's "Email a test" button: one probe email to the shop
    inbox.

    The send itself runs on a background thread like every other dispatch -
    the request only waits a bounded PROBE_JOIN_SECONDS (well under the
    gunicorn --timeout) so even a hung provider cannot time the worker out.
    If the probe is still in flight past that cap the request returns
    immediately and the outcome lands in the audit log.
    """
    limited = sec.guard("mail-test", limit=5, window=600)
    if limited:
        return limited
    import mailer
    if not mailer.configured():
        st = mailer.transport_status()
        return jsonify(ok=False, error=(
            "Shop email is not configured yet. Set " + ", ".join(st["missing"])
            + " in Render (see ENVIRONMENT_VARIABLES.md), then redeploy."),
            missing=st["missing"]), 400

    import threading
    result = {}

    def _probe():
        try:
            result["out"] = mailer.send_mail("Jaura Store test email",
                                             mailer.test_email_html())
        except Exception as exc:                    # pragma: no cover
            result["out"] = (False, "mailer error: " + str(exc)[:300])

    t = threading.Thread(target=_probe, daemon=True)
    t.start()
    t.join(mailer.PROBE_JOIN_SECONDS)
    if "out" not in result:
        audit(authmod.current_admin(), "admin.mail_test",
              f"provider={mailer.provider()} probe still in flight", _ip())
        return jsonify(ok=True, provider=mailer.provider(),
                       to=mailer.transport_status()["to"],
                       message=("Test email is still sending — check the "
                                "inbox in a minute (and the Render log)."))
    ok, detail = result["out"]
    audit(authmod.current_admin(), "admin.mail_test",
          f"ok={ok} provider={mailer.provider()} {detail}"[:400], _ip())
    if not ok:
        return jsonify(ok=False, error=f"Test email failed — {detail}",
                       provider=mailer.provider()), 502
    return jsonify(ok=True, provider=mailer.provider(),
                   to=mailer.transport_status()["to"],
                   message="Test email sent — check the inbox (and spam).")


@api.post("/admin/uploads/image")
@authmod.require_admin
@sec.require_csrf
@_upload_memory_guard
def admin_upload_image():
    """Product photo upload. Stored as a real file, never as a data URL."""
    limited = sec.guard("admin-upload", limit=60, window=600)
    if limited: return limited
    f = request.files.get("file") or request.files.get("image")
    if not f:
        return jsonify(ok=False, error="No file received."), 400
    data = _read_upload_buffer(f, storage.MAX_CATALOG_IMAGE_BYTES)
    ok, msg, _ext = storage.validate_image(data, f.filename or "", max_bytes=storage.MAX_CATALOG_IMAGE_BYTES)
    if not ok:
        return jsonify(ok=False, error=msg), 400
    ok, msg, url = storage.save_image(data, "products", f.filename or "")
    data = b""
    if not ok:
        return jsonify(ok=False, error=msg), (400 if msg.startswith(("That image", "Animated PNG", "That is a HEIC")) else 503)
    return jsonify(ok=True, url=url)

# ------------------------------------------------------ admin: hero video
@api.post("/admin/uploads/video")
@authmod.require_admin
@sec.require_csrf
@_upload_memory_guard
def admin_upload_video():
    """Homepage hero video upload (MP4 or WebM). Stored like every other
    upload: as a real file under /uploads/, never inside the database."""
    limited = sec.guard("admin-upload", limit=20, window=600)
    if limited: return limited
    f = request.files.get("file") or request.files.get("video")
    if not f:
        return jsonify(ok=False, error="No file received."), 400
    data = _read_upload_buffer(f, storage.MAX_VIDEO_BYTES)
    ok, msg, _ext = storage.validate_video(data, f.filename or "")
    if not ok:
        return jsonify(ok=False, error=msg), 400
    ok, msg, url = storage.save_video(data, "videos", f.filename or "")
    data = b""
    if not ok:
        return jsonify(ok=False, error=msg), 503
    audit(authmod.current_admin(), "site.hero_video_upload", url, _ip())
    return jsonify(ok=True, url=url)


@api.post("/admin/uploads/category")
@authmod.require_admin
@sec.require_csrf
@_upload_memory_guard
def admin_upload_category():
    """Category cover / asset upload (image, video or document). Stored as a
    real file under /uploads/categories/, never as a data URL. Documents are
    served as attachments, never rendered inline in the site's origin."""
    limited = sec.guard("admin-upload", limit=40, window=600)
    if limited: return limited
    f = request.files.get("file") or request.files.get("image")
    if not f:
        return jsonify(ok=False, error="No file received."), 400
    data = _read_upload_buffer(f, storage.MAX_VIDEO_BYTES)
    ok, msg, ext = storage.validate_asset(data, f.filename or "", image_max_bytes=storage.MAX_CATALOG_IMAGE_BYTES)
    if not ok:
        return jsonify(ok=False, error=msg), 400
    ok, msg, url = storage.save_asset(data, "categories", f.filename or "")
    data = b""
    if not ok:
        return jsonify(ok=False, error=msg), (400 if msg.startswith(("That image", "Animated PNG", "That is a HEIC")) else 503)
    audit(authmod.current_admin(), "site.category_asset_upload", url, _ip())
    return jsonify(ok=True, url=url, kind=storage.kind_for(ext))


@api.post("/admin/uploads/product")
@authmod.require_admin
@sec.require_csrf
@_upload_memory_guard
def admin_upload_product():
    """Product media upload: an image OR a video. The format is decided by the
    file's own bytes (never the name), so the same slot accepts a photo from
    the gallery or a video from the gallery/files. Stored under
    /uploads/products/ with the URL kept in the product's media list."""
    limited = sec.guard("admin-upload", limit=60, window=600)
    if limited: return limited
    f = request.files.get("file") or request.files.get("image")
    if not f:
        return jsonify(ok=False, error="No file received."), 400
    data = _read_upload_buffer(f, storage.MAX_VIDEO_BYTES)
    ext = storage._ext_from_bytes(data[:32])
    kind = storage.kind_for(ext)
    if kind == "video":
        ok, msg, _vext = storage.validate_video(data, f.filename or "")
        if not ok:
            return jsonify(ok=False, error=msg), 400
        ok, msg, url = storage.save_video(data, "products", f.filename or "")
    elif kind == "image":
        ok, msg, _ext = storage.validate_image(data, f.filename or "", max_bytes=storage.MAX_CATALOG_IMAGE_BYTES)
        if not ok:
            return jsonify(ok=False, error=msg), 400
        ok, msg, url = storage.save_image(data, "products", f.filename or "")
    else:
        return jsonify(ok=False, error="Only JPG, PNG, WebP, GIF, AVIF, MP4, WebM or MOV files can be uploaded here."), 400
    data = b""
    if not ok:
        return jsonify(ok=False, error=msg), (400 if msg.startswith(("That image", "Animated PNG", "That is a HEIC")) else 503)
    audit(authmod.current_admin(), "site.product_media_upload", url, _ip())
    return jsonify(ok=True, url=url, kind=kind)



@api.post("/admin/storage/cleanup")
@authmod.require_admin
@sec.require_csrf
def admin_storage_cleanup():
    """Scan the upload storage for orphaned / duplicate files and purge them.

    Dry-run by default: POST {apply: false} (or no body) returns the report
    with delete_candidates and the bytes they would free. POST {apply: true}
    deletes them - every key is re-validated against the LIVE reference set
    immediately before removal, and nothing younger than minAgeDays (default
    2) is ever a candidate, so an upload that lands while the report is being
    read can not be purged out from under its product.
    """
    limited = sec.guard("storage-cleanup", limit=12, window=3600)
    if limited: return limited
    d = request.get_json(silent=True) or {}
    apply_changes = bool(d.get("apply"))
    try:
        min_age = float(d.get("minAgeDays") or 2)
    except (TypeError, ValueError):
        min_age = 2.0
    min_age = max(0.0, min(90.0, min_age))
    import storage_cleanup
    try:
        report = storage_cleanup.build_plan(min_age_days=min_age)
    except Exception as exc:
        # A reference source that cannot be read must never look like "zero
        # references" - the scan is refused, nothing is deleted.
        return jsonify(ok=False, error=(
            "The storage scan could not read every reference source, so "
            f"nothing was deleted. {exc}")), 503
    if not apply_changes:
        audit(authmod.current_admin(), "storage.cleanup",
              f"dry-run candidates={report['candidate_count']} "
              f"objects={report['objects']} referenced={report['referenced']}", _ip())
        return jsonify(ok=True, applied=False, **{
            k: v for k, v in report.items() if k != "ok"})
    result = storage_cleanup.apply_plan(report=report, min_age_days=min_age)
    audit(authmod.current_admin(), "storage.cleanup",
          f"apply deleted={len(result['deleted'])} "
          f"freed_bytes={result['freed_bytes']} "
          f"errors={len(result['errors'])}", _ip())
    ok = not result["errors"]
    return jsonify(ok=ok, applied=True,
                   deleted=result["deleted"], freedBytes=result["freed_bytes"],
                   freedMb=round(result["freed_bytes"] / 1048576.0, 3),
                   errors=result["errors"][:20],
                   **{k: v for k, v in report.items()
                      if k not in ("ok", "delete_candidates")}), (200 if ok else 503)


@api.delete("/admin/uploads/purge")
@authmod.require_admin
@sec.require_csrf
def admin_upload_purge():
    """Delete an unreferenced upload; never edit a product from this route.

    A product replacement/removal must first save through catalog.upsert,
    which purges its old-media diff after persistence. This endpoint is only
    for purge-only cleanup (such as a new upload discarded before save), and
    storage.delete_upload refuses to remove any object still referenced by a
    live product. Ignore legacy productId fields rather than unlinking a saved
    product as a side effect of a delete request.
    """
    d = request.get_json(silent=True) or {}
    url = sec.safe_url(d.get("url") or d.get("fileUrl") or "", 500)
    if not url:
        return jsonify(ok=False, error="A media URL is required."), 400
    if catalog_mod._prod_source() and not _wants_sync():
        # The reference guard still runs on the worker: a discarded upload is
        # only ever purged after storage.delete_upload re-checks that no live
        # product shows it.
        job = task_queue.enqueue("media.delete", {"url": url,
                                                 "actor": authmod.current_admin(),
                                                 "ip": _ip()})
        audit(authmod.current_admin(), "upload.purge",
              f"queued job={job['id']} {url[:180]}", _ip())
        return jsonify(ok=True, queued=True, removed=False, unlinked=False,
                       deleteMode="queued", jobId=job["id"])
    removed = storage.delete_upload(url)
    audit(authmod.current_admin(), "upload.purge",
          f"removed={removed} {url[:180]}", _ip())
    return jsonify(ok=True, removed=bool(removed), unlinked=False)


@api.post("/admin/uploads/hero")
@authmod.require_admin
@sec.require_csrf
@_upload_memory_guard
def admin_upload_hero():
    """Homepage hero upload: a video OR a document (or an image poster). Like
    every upload it is stored as a real file under /uploads/. Documents are
    served as attachments and never rendered inline in the site's origin."""
    limited = sec.guard("admin-upload", limit=20, window=600)
    if limited: return limited
    f = request.files.get("file") or request.files.get("video")
    if not f:
        return jsonify(ok=False, error="No file received."), 400
    data = _read_upload_buffer(f, storage.MAX_VIDEO_BYTES)
    ok, msg, ext = storage.validate_asset(data, f.filename or "")
    if not ok:
        return jsonify(ok=False, error=msg), 400
    ok, msg, url = storage.save_asset(data, "videos", f.filename or "")
    data = b""
    if not ok:
        return jsonify(ok=False, error=msg), 503
    audit(authmod.current_admin(), "site.hero_asset_upload", url, _ip())
    return jsonify(ok=True, url=url, kind=storage.kind_for(ext))

# ----------------------------------------------------------- site settings
# Site configuration is deliberately not cached on disk. Every read comes from
# Supabase and every admin write is an immediate SQL/PostgREST update.
SITE_KEYS = ("store_active", "bank_name", "account_number", "account_name",
             "referral_commission_percentage", "hero_banner_title",
             "hero_banner_subtitle", "contact_email", "contact_phone",
             "site_logo_url",
             # Checkout payment details: served from the Supabase row so the
             # storefront carries no hardcoded account number.
             "cfa_payment_provider", "cfa_payment_name",
             "cfa_payment_account", "cfa_payment_instructions",
             "togo_payment_provider", "togo_payment_name",
             "togo_payment_account", "togo_payment_instructions",
             "naira_payment_bank", "naira_payment_name",
             "naira_payment_account", "naira_payment_instructions",
             # Dual-country WhatsApp lines (digits only). Nigeria customers
             # are routed to whatsapp_number_ng; Benin / Togo customers to
             # whatsapp_number_bj. Admin-editable; env vars are the floor.
             "whatsapp_number_ng", "whatsapp_number_bj",
             # Owner-editable social media addresses (Admin -> Settings ->
             # "Social media links"). Stored as plain URLs and sanitised by
             # sec.safe_url like every other link column; the storefront
             # picks the matching logo (WhatsApp / Instagram / TikTok /
             # Facebook) from the address itself.
             "social_whatsapp_url", "social_instagram_url",
             "social_tiktok_url", "social_facebook_url",
             # Canonical shipping-note column. It was only reachable through
             # the legacy `shippingNote` alias, so an admin form posting the
             # real column name had it silently dropped.
             "shipping_note")
# The four owner-editable social addresses. Always present on GET /api/site
# (as "" when unset) so the storefront and the Admin form can rely on the
# shape of the answer whatever age the live site_settings row is.
SOCIAL_LINK_KEYS = ("social_whatsapp_url", "social_instagram_url",
                    "social_tiktok_url", "social_facebook_url")
# popup_banner_active is the canonical boolean. welcome_enabled remains in
# the response/write surface for old storefront bundles during the rollout.
WELCOME_POPUP_KEYS = ("popup_banner_active", "welcome_enabled", "welcome_title", "welcome_title_fr",
                      "welcome_body", "welcome_body_fr", "welcome_image_url",
                      "welcome_cta_label", "welcome_cta_label_fr",
                      "welcome_cta_href")

def _load_site():
    if Config.ENV == "testing":
        path = os.environ.get("SITE_CONFIG_PATH", "")
        try:
            with open(path, encoding="utf-8") as fh:
                return json.load(fh)
        except (OSError, ValueError):
            return {"heroVideo": "", "heroPoster": "", "heroDoc": "",
                    "logoUrl": "", "shopBannerUrl": "", "convBanner": "",
                    "convBannerFr": "", "convBold": "", "shippingNote": "",
                    "popup_banner_active": True,
                    **{key: "" for key in WELCOME_POPUP_KEYS if key != "popup_banner_active"}}
    from supabase_settings import get_site_settings
    return get_site_settings()

@api.get("/site")
def site_config():
    try:
        site = _site_payload(_load_site())
        import growth
        _growth = growth.settings()
        # The referral programme's master switch. The storefront needs it so a
        # disabled programme shows NO referral prompt anywhere: with the flag
        # absent the welcome pop-up kept advertising a code the server would
        # never mint, and the checkout kept offering a referral field that
        # could only ever answer "not recognised".
        site["referralEnabled"] = bool(_growth.get("referralEnabled"))
        # The promotions master switch (promo codes, coupons and per-product
        # bulk discounts).
        promos_on = bool(_growth.get("promosEnabled", 1))
        site["promosEnabled"] = promos_on
        # Global / store-wide BULK TIERS ARE GONE (owner directive
        # 2026-12-10): a product is discounted for quantity ONLY from its own
        # bulkQty + bulkPercent. The key is still served as an empty list so
        # an old cached storefront bundle cannot fall back to a hardcoded
        # tier, but it can never carry a shop-wide percentage again.
        site["bulkDiscountTiers"] = []
        # The scheduled STORE-WIDE FLASH SALE. Served in full (toggle, the
        # admin's configured percent, the window and the effective percent)
        # so the storefront can price and label it, and re-evaluate the
        # window against the SERVER clock on every page load: an expired
        # sale stops painting prices and badges immediately.
        _flash = growth.flash_sale_state(_growth)
        site["flashSale"] = {
            "enabled": bool(_flash["enabled"]),
            "active": bool(_flash["active"]),
            "percent": int(_flash["percent"]),
            "configuredPercent": int(_flash["configuredPercent"]),
            "start": _flash["start"],
            "end": _flash["end"],
            "banner": _flash["banner"],
            "serverNow": growth._utcnow(),
        }
        # The admin-set Benin & Togo minimum order. The storefront needs both
        # figures for its banner / checkout hint, and needs 0 to mean OFF:
        # the moving banner drops the minimum line and the checkout skips the
        # under-minimum guard entirely (the server skips it the same way).
        min_cfa = benin_togo_min_cfa()
        site["minimumOrderEnabled"] = bool(_growth.get("minimumOrderEnabled", 1))
        site["minOrderCfa"] = min_cfa
        site["minOrderNgn"] = (benin_togo_min_ngn(_growth.get("cfaRate"), min_cfa)
                               if min_cfa > 0 else 0)
        # The live admin exchange rate. The storefront converts every CFA
        # figure from this value - never from a rate baked into the JS bundle.
        site["cfaRate"] = float(_growth.get("cfaRate") or 0)
        resp = jsonify(ok=True, site=site)
        # Never cacheable: the bank details on the checkout come from this
        # answer, and a CDN (or a bfcache) holding yesterday's row after an
        # Admin edit is indistinguishable from "my edit disappeared".
        resp.headers["Cache-Control"] = sec.NO_STORE_PRIVATE
        return resp
    except Exception:
        return jsonify(ok=False, error="Site settings are temporarily unavailable."), 503

# Legacy front-end keys mapped onto site_settings columns (kept so the
# branding / hero / banner controls still persist in production).
SITE_LEGACY_MAP = {
    "logoUrl": "site_logo_url",
    "heroVideo": "hero_video_url",
    "heroPoster": "hero_poster_url",
    "heroDoc": "hero_doc_url",
    "shopBannerUrl": "shop_banner_url",
    "shippingNote": "shipping_note",
    # NOTE: bannerFrom / bannerTo (the "Delivery window starts / ends" date
    # pickers) are deliberately absent. The auto-generated date-window line
    # competed with the owner's own moving-banner text and went stale every
    # batch; the moving banner is now conv_banner / conv_banner_fr only. The
    # banner_from / banner_to columns are left untouched in the live table so
    # nothing is destroyed, but nothing reads or writes them any more.
    "convBanner": "conv_banner",
    "convBannerFr": "conv_banner_fr",
    "convBold": "conv_bold",
}

# Reverse mapping used when serving /api/site back to the browser: the row is
# canonical (site_logo_url, hero_video_url, ...) but the pages also read the
# legacy aliases (logoUrl, heroVideo, ...), so a production response carries
# both shapes of every value.
SITE_LEGACY_ALIASES = {col: key for key, col in SITE_LEGACY_MAP.items()}

# Every site_settings column POST /api/admin/site is allowed to write. It is
# the canonical column list: SITE_KEYS plus the columns that used to be
# reachable ONLY through a legacy front-end alias.
#
# This is the bug that made "Moving banner text" look unsaveable: a client
# posting the real column name ({"conv_banner": "..."}) had it silently
# dropped, because the handler only ever collected SITE_KEYS and the legacy
# aliases. The request answered 200 with the OLD row, so the Admin form
# repainted the previous text and the storefront never changed. Both
# spellings now write the same column.
SITE_WRITABLE_COLUMNS = (frozenset(SITE_KEYS) | set(SITE_LEGACY_MAP.values())
                         | set(WELCOME_POPUP_KEYS))


# ------------------------------------------------------------- delivery page
# The Delivery page (delivery.html) used to be frozen in the repo: the owner
# could not add a town without a developer. It is now an editable document
# stored in Supabase growth_settings and served on the site row; the static
# markup stays as the offline / static-host fallback.
DELIVERY_PAGE_FILE = _os.environ.get(
    "DELIVERY_PAGE_PATH",
    _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "data", "delivery_page.json"))

# The requested public coverage list. The HTML retains the same data as an
# offline/static fallback and the Admin Delivery form starts with it. This
# server copy also lets us make one *safe* upgrade of the old stock document
# that is already stored in production (rather than letting that document
# continue to mask the new fallback after a deploy).
# Exact delivery windows the owner requested (2026-09-28), attached to every
# region below so the Delivery page and the FAQ never disagree about how
# long a parcel takes. Lagos is split from the rest of Nigeria because its
# window is dramatically shorter (same city, same-day courier network).
ETA_LAGOS = "Delivery within 24 to 72 hours."
ETA_NG_OTHER = "Delivery within 3 to 7 business days."
ETA_BENIN = "Delivery within 4 to 12 business days."
ETA_TOGO = "Delivery within 4 to 12 business days."

DETAILED_DELIVERY_PAGE = {
    "title": "Delivery Locations",
    "lead": "Accessible hubs and regions across Nigeria, Benin Republic and Togo",
    "blocks": [
        {"heading": "Nigeria", "locations": [
            {"name": "Lagos Mainland", "detail": f"Ikeja, Yaba, Surulere, Oshodi, Iyana-Ipaja, Ojodu Berger, Agege, Gbagada, Ketu, Ikorodu. {ETA_LAGOS}"},
            {"name": "Lagos Island", "detail": f"Victoria Island, Lekki Phase 1, Ajah, Ikoyi, Lagos Island, Epe. {ETA_LAGOS}"},
            {"name": "Ogun State", "detail": f"Abeokuta, Sagamu, Mowe/Ibafo, Ijebu-Ode, Ota. {ETA_NG_OTHER}"},
            {"name": "Abuja (FCT)", "detail": f"Maitama, Wuse, Garki, Jabi, Asokoro, Kubwa, Lugbe. {ETA_NG_OTHER}"},
            {"name": "Regional hubs", "detail": f"Rivers (Port Harcourt), Edo (Benin City), Delta (Warri, Asaba), Ekiti (Ado-Ekiti), Osun (Osogbo, Ile-Ife), Oyo (Ibadan), Kwara (Ilorin), Abia (Aba, Umuahia), Anambra (Awka, Onitsha). {ETA_NG_OTHER}"},
        ]},
        {"heading": "Benin Republic", "locations": [
            {"name": "Cotonou", "detail": f"Haie Vive, Ganhi, Akpakpa, Cadjehoun, Zongo, Fidjrosse. {ETA_BENIN}"},
            {"name": "Abomey-Calavi", "detail": f"Godomey, Togoudo, Zogbadje, Arconville. {ETA_BENIN}"},
            {"name": "Porto-Novo", "detail": f"Catchi, Ouando, Djassin. {ETA_BENIN}"},
        ]},
        {"heading": "Togo", "locations": [
            {"name": "Lomé", "detail": f"Deck, Hedzranawoe, Agoè, Akodesséwa. {ETA_TOGO}"},
        ]},
    ],
}


def _normalize_delivery_page(raw):
    """Sanitise an incoming Delivery page. Returns None when unusable.

    Everything is stripped of markup (sec.clean) and length-capped, so a
    saved page can never inject HTML into the storefront. A page is only
    accepted when it has at least one block carrying at least one NAMED
    location - an empty document would silently blank the page for every
    customer.
    """
    if not isinstance(raw, dict):
        return None
    title = sec.clean(raw.get("title"), 120, allow_newlines=False)
    lead = sec.clean(raw.get("lead"), 240, allow_newlines=False)
    blocks_in = raw.get("blocks")
    if not isinstance(blocks_in, list):
        return None
    blocks = []
    for b in blocks_in[:12]:                       # at most 12 blocks
        if not isinstance(b, dict):
            continue
        heading = sec.clean(b.get("heading"), 80, allow_newlines=False)
        locs_in = b.get("locations")
        locations = []
        if isinstance(locs_in, list):
            for loc in locs_in[:40]:
                if not isinstance(loc, dict):
                    continue
                name = sec.clean(loc.get("name"), 80, allow_newlines=False)
                detail = sec.clean(loc.get("detail"), 300, allow_newlines=False)
                if not name:
                    continue
                locations.append({"name": name, "detail": detail})
        if not heading and not locations:
            continue
        blocks.append({"heading": heading, "locations": locations})
    if not any(b["locations"] for b in blocks):
        return None
    return {
        "title": title or "Delivery Locations",
        "lead": lead,
        "blocks": blocks,
    }


def _load_delivery_page():
    """The saved Delivery page, or None when the owner has not made one."""
    if Config.ENV == "testing":
        path = _os.environ.get("DELIVERY_PAGE_PATH", DELIVERY_PAGE_FILE)
        try:
            with open(path, encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            return None
        return data if isinstance(data, dict) and data else None
    try:
        from supabase_store import enabled as _sb_enabled
        from supabase_store import load_delivery_page
        if _sb_enabled():
            return load_delivery_page()
    except Exception as exc:
        print(f"[supabase] delivery page read failed: {exc}")
    return None


# Known documents that are safe to silently replace with DETAILED_DELIVERY_PAGE:
# the very old six-Nigeria/three-Benin stock starter, AND the detailed
# document as it stood right before per-region delivery windows (owner
# request 2026-09-28) were added to every location's detail text. Both are
# matched on title + lead + (heading, [location names]) only - never on the
# detail text - so an owner's own edits to the detail copy are left alone.
_LEGACY_DELIVERY_SIGNATURES = (
    ("Delivery Locations", "Curated coverage across West Africa", (
        ("Nigeria", ("Lagos", "Ogun", "Abia", "Anambra", "Osun", "Abuja")),
        ("Benin Republic", ("Cotonou", "Calavi", "Porto-Novo")),
    )),
    ("Delivery Locations", "Accessible hubs and regions across Nigeria, Benin Republic and Togo", (
        ("Nigeria", ("Lagos Mainland", "Lagos Island", "Ogun State", "Abuja (FCT)", "Regional hubs")),
        ("Benin Republic", ("Cotonou", "Abomey-Calavi", "Porto-Novo")),
        ("Togo", ("Lomé",)),
    )),
)


def _is_legacy_delivery_page(page):
    """Only recognise the exact starter documents that were live pre-update.

    This is deliberately narrow. A page that the owner edited in any way
    (a renamed heading, an added/removed location) stays theirs; only the
    known stock documents above are upgraded so the requested locations and
    delivery windows are actually visible after deploy.
    """
    if not isinstance(page, dict):
        return False
    if page.get("title") != "Delivery Locations":
        return False
    lead = page.get("lead")
    blocks = page.get("blocks")
    if not isinstance(blocks, list):
        return False
    actual = []
    for block in blocks:
        if not isinstance(block, dict):
            return False
        locations = block.get("locations")
        if not isinstance(locations, list):
            return False
        actual.append((block.get("heading"),
                       tuple(loc.get("name") for loc in locations if isinstance(loc, dict))))
    actual = tuple(actual)
    return any(lead == sig_lead and actual == sig_blocks
               for _title, sig_lead, sig_blocks in _LEGACY_DELIVERY_SIGNATURES)


def _delivery_page_for_storefront():
    """Read the owner page, upgrading only the known legacy starters once."""
    page = _load_delivery_page()
    if page == DETAILED_DELIVERY_PAGE:
        return page
    if not _is_legacy_delivery_page(page):
        return page
    try:
        saved = _save_delivery_page(DETAILED_DELIVERY_PAGE)
        if isinstance(saved, dict):
            return saved
    except Exception as exc:
        # Serving the requested locations is still preferable to serving a
        # stale document when a transient write fails. The next /api/site read
        # retries the idempotent upgrade.
        print(f"[delivery-page] legacy upgrade write failed: {exc}")
    return DETAILED_DELIVERY_PAGE


def _save_delivery_page(page):
    """Write the page, then RE-READ it and return what is actually stored.

    The portal repaints from this answer, so the owner always sees what the
    store will serve rather than what they typed into the form.
    """
    if Config.ENV == "testing":
        path = _os.environ.get("DELIVERY_PAGE_PATH", DELIVERY_PAGE_FILE)
        _os.makedirs(_os.path.dirname(path) or ".", exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(page, fh, ensure_ascii=False, indent=2)
        _os.replace(tmp, path)
        return _load_delivery_page()
    from supabase_store import enabled as _sb_enabled
    from supabase_store import save_delivery_page
    if not _sb_enabled():
        raise RuntimeError("Supabase is not configured")
    if not save_delivery_page(page):
        raise RuntimeError("Supabase delivery page write failed")
    return _load_delivery_page()


@api.post("/admin/delivery-page")
@authmod.require_admin
@sec.require_csrf
def admin_delivery_page_save():
    d = request.get_json(silent=True) or {}
    page = _normalize_delivery_page(d.get("page") if isinstance(d.get("page"), dict) else d)
    if page is None:
        return jsonify(ok=False,
                       error="Add at least one location before saving."), 400
    try:
        saved = _save_delivery_page(page)
    except Exception as exc:
        print(f"[delivery-page] save failed: {exc}")
        return jsonify(ok=False, error="Could not save the delivery page."), 503
    audit(authmod.current_admin(), "delivery_page.save", "delivery_page", _ip())
    return jsonify(ok=True, page=saved)


# ---------------------------------------------------------- customer care
# Public contact information is an owner-managed document, kept in the
# existing `growth_settings` key/value table. That gives this panel durable
# Supabase storage without requiring every deployed project to first add a
# group of columns to site_settings.
CUSTOMER_CARE_FILE = _os.environ.get(
    "CUSTOMER_CARE_PATH",
    _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "data", "customer_care.json"))
CUSTOMER_CARE_DEFAULTS = {
    "phone_primary": "+229 68 95 31 10",
    "phone_secondary": "+234 916 167 0236",
    "whatsapp": "",
    "email": "jaurastore@gmail.com",
    "business_contact_info": "Lagos, Nigeria\nCotonou, Benin Republic",
    "support_hours": "Monday – Saturday, 9am – 6pm",
    "support_details": "Our customer care team is ready to help with orders, delivery and payments.",
}
CUSTOMER_CARE_FIELDS = frozenset(CUSTOMER_CARE_DEFAULTS)


def _customer_care_path():
    # Read this on every test call: pytest swaps the path after api.py has
    # imported, and customer-care tests must never touch a developer's file.
    return _os.environ.get("CUSTOMER_CARE_PATH", CUSTOMER_CARE_FILE)


def _normalize_customer_care(raw):
    """Return safe plain text for every public customer-care field.

    Phone and WhatsApp fields intentionally remain display text: customers may
    need country prefixes or a wa.me URL. The storefront creates telephone /
    WhatsApp hrefs itself and never injects this content as markup.
    """
    raw = raw if isinstance(raw, dict) else {}
    care = dict(CUSTOMER_CARE_DEFAULTS)
    line_fields = ("phone_primary", "phone_secondary", "whatsapp", "support_hours")
    for key in line_fields:
        if key in raw:
            care[key] = sec.clean(raw.get(key), 500 if key == "whatsapp" else 120,
                                  allow_newlines=False)
    if "email" in raw:
        value = str(raw.get("email") or "").strip()
        care["email"] = sec.clean_email(value) if value else ""
    for key, limit in (("business_contact_info", 500), ("support_details", 900)):
        if key in raw:
            care[key] = sec.clean(raw.get(key), limit, allow_newlines=True)
    return care


def _load_customer_care():
    raw = None
    if Config.ENV == "testing":
        try:
            with open(_customer_care_path(), encoding="utf-8") as fh:
                raw = json.load(fh)
        except (OSError, ValueError):
            raw = None
    else:
        try:
            from supabase_store import enabled as _sb_enabled, load_customer_care
            if _sb_enabled():
                raw = load_customer_care()
        except Exception as exc:
            print(f"[customer-care] load failed: {exc}")
    return _normalize_customer_care(raw)


def _save_customer_care(care):
    if Config.ENV == "testing":
        path = _customer_care_path()
        _os.makedirs(_os.path.dirname(path) or ".", exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(care, fh, ensure_ascii=False, indent=2)
        _os.replace(tmp, path)
        return _load_customer_care()
    from supabase_store import enabled as _sb_enabled, save_customer_care
    if not _sb_enabled():
        raise RuntimeError("Supabase is not configured")
    if not save_customer_care(care):
        raise RuntimeError("Supabase customer-care write failed")
    return _load_customer_care()


@api.post("/admin/customer-care")
@authmod.require_admin
@sec.require_csrf
def admin_customer_care_save():
    data = request.get_json(silent=True) or {}
    raw = data.get("customer_care") if isinstance(data.get("customer_care"), dict) else data
    care = _normalize_customer_care(raw)
    try:
        saved = _save_customer_care(care)
    except Exception as exc:
        current_app.logger.exception("[customer-care] save failed")
        return jsonify(ok=False, error="Could not save customer care details. No changes were made."), 503
    audit(authmod.current_admin(), "customer_care.save", "customer_care", _ip())
    return jsonify(ok=True, customer_care=saved)


def _site_payload(site):
    """Canonical site_settings row + the legacy front-end aliases."""
    out = dict(site or {})
    # New stores default to ON.  A legacy row has no boolean, so its existing
    # welcome_enabled="0" remains the fallback the browser checks.
    out.setdefault("popup_banner_active", True)
    for key in WELCOME_POPUP_KEYS + SOCIAL_LINK_KEYS:
        if key != "popup_banner_active":
            out.setdefault(key, "")
    # One customer-care document drives the footer, contact page, FAQ and
    # policy contact links. It is always present, including a fresh store.
    out["customer_care"] = _load_customer_care()
    # Dual-country WhatsApp lines are pinned in Config. Do not let an older
    # site_settings row reintroduce the invalid Benin "01" prefix: /api/site is
    # consumed by both fresh and cached browser bundles, so it must always
    # return these exact, wa.me-safe digits.
    ng = Config.WHATSAPP_NUMBER_NG
    bj = Config.WHATSAPP_NUMBER_BJ
    out["whatsapp_number_ng"] = ng
    out["whatsapp_number_bj"] = bj
    # Legacy alias read by older bundles (JA.settings().whatsapp).
    out["whatsapp"] = bj
    for col, alias in SITE_LEGACY_ALIASES.items():
        if col in out and alias not in out:
            out[alias] = out[col]
    # Delivery zones ride along with the site config so the storefront stops
    # hardcoding the fare list in checkout.html. Active zones only - an
    # inactive zone must not be selectable at checkout.
    try:
        out["delivery_zones"] = delivery.zones()
    except Exception:
        out["delivery_zones"] = []
    # The owner-editable Delivery page. None when nothing has been saved yet,
    # and the storefront then keeps the static delivery.html fallback.
    try:
        out["delivery_page"] = _delivery_page_for_storefront()
    except Exception:
        out["delivery_page"] = None
    return out
_SITE_URL_KEYS = frozenset(SITE_KEYS) | {
    "site_logo_url", "hero_video_url", "hero_poster_url", "hero_doc_url",
    "shop_banner_url", "logoUrl", "heroVideo", "heroPoster", "heroDoc",
    "shopBannerUrl", "welcome_image_url", "welcome_cta_href",
}
_SITE_TEXT_KEYS = frozenset({"conv_banner", "conv_banner_fr", "conv_bold",
                             "convBanner", "convBannerFr", "convBold",
                             "shipping_note", "shippingNote",
                             "welcome_title", "welcome_title_fr",
                             "welcome_body", "welcome_body_fr",
                             "welcome_cta_label", "welcome_cta_label_fr"})


_SITE_MEDIA_COLUMNS = ("site_logo_url", "hero_video_url", "hero_poster_url",
                       "hero_doc_url", "shop_banner_url", "welcome_image_url")


def _site_media_map(site):
    site = dict(site or {})
    out = {}
    for col in _SITE_MEDIA_COLUMNS:
        alias = SITE_LEGACY_ALIASES.get(col)
        value = site.get(col) or (site.get(alias) if alias else "")
        key = storage._key_from_url(str(value or ""))
        if key and value:
            out.setdefault(key, value)
    return out


def _purge_replaced_site_media(before, after):
    before_map = _site_media_map(before)
    after_keys = set(_site_media_map(after))
    removed = 0
    for key, url in before_map.items():
        if key in after_keys:
            continue
        try:
            if storage.delete_upload(url):
                removed += 1
        except Exception:
            pass
    return removed


def _site_clear_list(d):
    """Columns the client says it is deliberately emptying.

    An empty field on its own means "leave what is stored alone": a form that
    has not loaded the live row yet (slow/failed GET /api/site, a cached bundle
    from before the deploy, a half-painted tab) must never be able to blank the
    account details it cannot show. Clearing is therefore explicit.
    """
    raw = d.get("_clear")
    if isinstance(raw, str):
        names = {raw}
    elif isinstance(raw, (list, tuple, set)):
        names = {str(x) for x in raw if isinstance(x, (str, bytes))}
    else:
        names = set()
    # Accept either spelling of every field (the canonical column, or the
    # legacy front-end alias it is stored under).
    return names | {SITE_LEGACY_MAP.get(n, n) for n in names}


@api.post("/admin/site")
@authmod.require_admin
@sec.require_csrf
def admin_site_update():
    d = request.get_json(silent=True) or {}
    clear = _site_clear_list(d)
    values = {}
    # Canonical column names first (conv_banner, conv_banner_fr, conv_bold,
    # shipping_note, the payment columns, ...), then the legacy front-end
    # aliases (convBanner, ...) for anything the client sent that way. A
    # canonical value wins when both spellings arrive in one request.
    for k in SITE_WRITABLE_COLUMNS:
        if k in d:
            values[k] = d[k]
    for legacy, column in SITE_LEGACY_MAP.items():
        if legacy in d:
            values.setdefault(column, d[legacy])
    # A clear can arrive without the field itself ({_clear: ["convBanner"]}):
    # it still has to reach the write as an empty value.
    for name in clear:
        column = SITE_LEGACY_MAP.get(name, name)
        if column in SITE_WRITABLE_COLUMNS:
            values.setdefault(column, "")
    for k in list(values):
        if k in ("store_active", "popup_banner_active"):
            values[k] = values[k] is True or str(values[k]).lower() in ("true", "1", "yes", "on")
        elif k == "referral_commission_percentage":
            try: values[k] = max(0, min(100, float(values[k])))
            except (TypeError, ValueError): return jsonify(ok=False, error="Invalid referral percentage."), 400
        elif k in _SITE_URL_KEYS:
            values[k] = sec.safe_url(str(values[k] or ""))
        elif k in _SITE_TEXT_KEYS:
            values[k] = re.sub(r"<[^>]+>", "", str(values[k] or ""))
        else:
            values[k] = sec.clean(values[k], 500)
    # Supabase column names only.
    values = {k: v for k, v in values.items() if k in SITE_WRITABLE_COLUMNS}
    # An empty value only counts as a change when the client asked for that
    # column to be cleared (see _site_clear_list). Without this, one Save from
    # a form that never received the live row blanked every field it could not
    # show - the bank details included.
    values = {k: v for k, v in values.items()
              if str(v if v is not None else "").strip() or k in clear}
    try:
        previous_site = _load_site()
    except Exception:
        previous_site = {}
    if Config.ENV == "testing":
        path = os.environ.get("SITE_CONFIG_PATH", "")
        current = _load_site()
        legacy = ("heroVideo", "heroPoster", "heroDoc", "logoUrl",
                  "shopBannerUrl", "convBanner", "convBannerFr", "convBold",
                  "shippingNote")
        colmap = {v: k for k, v in SITE_LEGACY_MAP.items()}
        for k in legacy:
            if k in d:
                value = str(d.get(k) or "")
                if k in ("heroVideo", "heroPoster", "heroDoc", "logoUrl", "shopBannerUrl"):
                    value = sec.safe_url(value)
                if k in ("convBanner", "convBannerFr", "convBold", "shippingNote"):
                    value = re.sub(r"<[^>]+>", "", value)
                # Same rule as the canonical columns above: empty means "leave
                # it" unless this column was explicitly cleared.
                if not value.strip() and k not in clear and SITE_LEGACY_MAP.get(k, k) not in clear:
                    continue
                current[k] = value
        for k, v in values.items():
            current[colmap.get(k, k)] = v
            # Keep the canonical column name as well. Production returns the
            # real site_settings row (canonical columns) and _site_payload adds
            # the legacy aliases; if this testing branch only kept the alias,
            # a canonical-field-name bug would pass here and fail in production.
            current[k] = v
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(current, fh)
        files_removed = _purge_replaced_site_media(previous_site, current)
        return jsonify(ok=True, site=_site_payload(current), filesRemoved=files_removed)
    try:
        site = __import__("supabase_settings", fromlist=["update_site_settings"]).update_site_settings(values)
    except Exception as exc:
        # Keep the complete PostgreSQL/PostgREST/Flask exception (including
        # traceback) in the server log; the client receives a safe but useful
        # one-line copy below. This makes failed banner saves diagnosable in
        # production instead of looking like a silent no-op.
        current_app.logger.exception("[supabase] site settings update failed")
        print(f"[supabase] site settings update failed: {exc}")
        # The detail names the column and the one ALTER statement that repairs
        # the live table - without it the owner sees "could not save" with no
        # way forward, and the Render log is the only copy.
        detail = " ".join(str(exc).split())
        if len(detail) > 300:
            detail = detail[:300] + "…"
        return jsonify(
            ok=False,
            error=("Could not update Supabase site settings. No changes were "
                   "made." + (f" {detail}" if detail else ""))), 503
    files_removed = _purge_replaced_site_media(previous_site, site)
    audit(authmod.current_admin(), "site.update", (json.dumps(values)[:180] + f" files_removed={files_removed}"), _ip())
    return jsonify(ok=True, site=_site_payload(site), filesRemoved=files_removed)

# ==================================================== admin: delivery zones
# Delivery zones and their fare ranges are admin-editable, and the storefront
# reads them from GET /api/site. Every write returns the zone list re-read from
# the store, so the portal repaints from what was actually saved rather than
# from what the admin typed.

@api.get("/admin/delivery-zones")
@authmod.require_admin
def admin_delivery_zones():
    return jsonify(ok=True, zones=delivery.zones(include_inactive=True))


@api.post("/admin/delivery-zones")
@authmod.require_admin
@sec.require_csrf
def admin_delivery_zone_save():
    d = request.get_json(silent=True) or {}
    zone_id = sec.clean(d.get("id"), 64).strip().lower()
    if not zone_id:
        # Derive a stable slug from the name so the Admin form can create a
        # zone without making the operator invent an id.
        zone_id = re.sub(r"[^a-z0-9]+", "-",
                         str(d.get("name") or "").lower()).strip("-")[:64]
    if not zone_id:
        return jsonify(ok=False, error="A zone needs a name."), 400
    saved, error = delivery.save_zone(zone_id, d)
    if error:
        return jsonify(ok=False, error=error), 400
    audit(authmod.current_admin(), "delivery_zone.save", zone_id, _ip())
    return jsonify(ok=True, zone=saved, zones=delivery.zones(include_inactive=True))


@api.delete("/admin/delivery-zones/<zone_id>")
@authmod.require_admin
@sec.require_csrf
def admin_delivery_zone_delete(zone_id):
    ok, error = delivery.delete_zone(zone_id)
    if not ok:
        return jsonify(ok=False, error=error), 404
    audit(authmod.current_admin(), "delivery_zone.delete", zone_id, _ip())
    return jsonify(ok=True, zones=delivery.zones(include_inactive=True))

# ============================================ admin: reviews & coupon usage
@api.get("/admin/coupon-uses")
@authmod.require_admin
def admin_coupon_uses():
    """The coupon redemption log. Answers "which order used this code", which
    the coupons.uses counter never could."""
    code = sec.clean(request.args.get("code"), 32) or None
    if Config.SUPABASE_URL and Config.SUPABASE_SERVICE_ROLE_KEY:
        try:
            from supabase_store import load_coupon_uses
            rows = load_coupon_uses(code)
            if rows is not None:
                return jsonify(ok=True, uses=rows, source="supabase:coupon_uses")
        except Exception:
            pass
    sql = "SELECT code, email, order_id, percent, used_at FROM coupon_uses"
    args = ()
    if code:
        sql += " WHERE code=?"
        args = (code,)
    rows = query(sql + " ORDER BY used_at DESC LIMIT 500", args)
    return jsonify(ok=True, uses=[dict(r) for r in rows], source="local")


@api.get("/admin/reviews")
@authmod.require_admin
def admin_reviews():
    """Every review, including hidden ones - moderation needs to see them."""
    pid = sec.clean(request.args.get("productId"), 64) or None
    sql = ("SELECT product_id, order_id, email, name, rating, title, body, "
           "hidden, created_at, updated_at FROM product_reviews")
    args = ()
    if pid:
        sql += " WHERE product_id=?"
        args = (pid,)
    rows = query(sql + " ORDER BY created_at DESC LIMIT 500", args)
    return jsonify(ok=True, reviews=[dict(r) for r in rows])


@api.patch("/admin/reviews")
@authmod.require_admin
@sec.require_csrf
def admin_reviews_moderate():
    """Hide or unhide one review. Targets (product_id, email) - the unique key
    - so it can never touch a different customer's review."""
    d = request.get_json(silent=True) or {}
    pid = sec.clean(d.get("productId"), 64)
    email = sec.clean_email(d.get("email"))
    if not pid or not email:
        return jsonify(ok=False, error="A product id and the reviewer's email are required."), 400
    hidden = 1 if d.get("hidden", True) else 0
    row = one("SELECT id FROM product_reviews WHERE product_id=? AND email=?", (pid, email))
    if not row:
        return jsonify(ok=False, error="No review from that email on that product."), 404
    execute("UPDATE product_reviews SET hidden=? WHERE product_id=? AND email=?",
            (hidden, pid, email))
    if Config.SUPABASE_URL and Config.SUPABASE_SERVICE_ROLE_KEY:
        try:
            from supabase_store import set_product_review_hidden
            set_product_review_hidden(pid, email, bool(hidden))
        except Exception:
            pass
    audit(authmod.current_admin(), "review.moderated",
          f"{pid} {'hidden' if hidden else 'shown'} ({email})", _ip())
    return jsonify(ok=True, productId=pid, email=email, hidden=bool(hidden))


@api.delete("/admin/reviews")
@authmod.require_admin
@sec.require_csrf
def admin_reviews_delete():
    """Delete one review. The unique key is the only safe address for it."""
    pid = sec.clean(request.args.get("productId"), 64)
    email = sec.clean_email(request.args.get("email"))
    if not pid or not email:
        return jsonify(ok=False, error="A product id and the reviewer's email are required."), 400
    row = one("SELECT id FROM product_reviews WHERE product_id=? AND email=?", (pid, email))
    if not row:
        return jsonify(ok=False, error="No review from that email on that product."), 404
    execute("DELETE FROM product_reviews WHERE product_id=? AND email=?", (pid, email))
    if Config.SUPABASE_URL and Config.SUPABASE_SERVICE_ROLE_KEY:
        try:
            from supabase_store import delete_product_review
            delete_product_review(pid, email)
        except Exception:
            pass
    audit(authmod.current_admin(), "review.deleted", f"{pid} ({email})", _ip())
    return jsonify(ok=True, productId=pid, email=email, deleted=True)


@api.post("/admin/reviews/migrate")
@authmod.require_admin
@sec.require_csrf
def admin_reviews_migrate():
    """Copy legacy reviews from the growth_settings blob into the real table.

    Dry-run by default. It never deletes the blob - that only happens once the
    copy has been verified, and it is a separate, deliberate act.
    """
    d = request.get_json(silent=True) or {}
    dry = bool(d.get("dry_run", True))
    if not (Config.SUPABASE_URL and Config.SUPABASE_SERVICE_ROLE_KEY):
        return jsonify(ok=False,
                       error="Supabase is not configured; there is nothing to migrate."), 503
    try:
        from supabase_store import migrate_product_reviews_from_blob
        report = migrate_product_reviews_from_blob(dry_run=dry)
    except Exception as exc:
        return jsonify(ok=False, error=f"Migration failed: {exc}"), 503
    audit(authmod.current_admin(), "reviews.migrate",
          f"dry_run={dry} verified={report.get('verified')}", _ip())
    return jsonify(ok=report.get("error") is None, report=report)


# ==================================================== public: promo & referral
@api.post("/promo/check")
def promo_check():
    """Validate a referral or coupon code typed at checkout."""
    limited = sec.guard("promo-check", limit=60, window=600)
    if limited: return limited
    import growth
    d = request.get_json(silent=True) or {}
    res = growth.check_code(d.get("code"))
    status = 200 if res.get("ok") else 404
    return jsonify(res), status

@api.get("/marketing/unsubscribe")
def marketing_unsubscribe():
    """One-click opt-out for campaign recipients; no login or CSRF token is
    needed because the signed email link is the authorization."""
    email = sec.clean_email(request.args.get("email"))
    token = sec.clean(request.args.get("token"), 128)
    if not email:
        return jsonify(ok=False, error="A valid email is required."), 400
    try:
        import mailer
        expected = mailer.campaign_unsubscribe_token(email)
    except Exception:
        expected = ""
    if not expected or not hmac.compare_digest(token, expected):
        return jsonify(ok=False, error="That unsubscribe link is not valid."), 400
    execute("INSERT OR IGNORE INTO marketing_suppressions (email) VALUES (?)", (email,))
    try:
        from supabase_store import suppress_marketing_email
        suppress_marketing_email(email)
    except Exception as exc:
        print(f"[marketing] suppression mirror skipped: {exc}")
    response = make_response(
        "<!doctype html><meta charset='utf-8'><title>Unsubscribed · Jaura Store</title>"
        "<style>body{font:16px Arial,sans-serif;max-width:560px;margin:15vh auto;padding:24px;color:#342922}"
        "h1{font-family:Georgia,serif;font-weight:500}p{line-height:1.6}</style>"
        "<h1>You’re unsubscribed</h1><p>We won’t send promotional emails to this address again.</p>")
    response.headers["Content-Type"] = "text/html; charset=utf-8"
    return response


# ================================================= public: verified reviews
def _public_review(row):
    """Shape one review row for the storefront.

    `rating` / `title` / `body` / `created_at` are the contract. `stars` and
    `note` are repeated as aliases so a browser still running the previous
    js/app.js keeps rendering instead of showing blank reviews - the old bundle
    stays in CDN and customer caches long after a deploy.
    """
    row = row or {}
    rating = int(row.get("rating") or 5)
    return {
        "name": row.get("name"),
        "rating": rating,
        "title": row.get("title"),
        "body": row.get("body"),
        "created_at": row.get("created_at"),
        "stars": rating,                      # deprecated alias
        "note": row.get("body"),              # deprecated alias
        "at": row.get("created_at"),          # deprecated alias
    }


@api.get("/reviews/<pid>")
def reviews_list(pid):
    """Reviews for one product.

    Supabase product_reviews is the source of truth when it is configured;
    SQLite is the local mirror. Note that None from the loader means
    "unavailable", NOT "no reviews" - conflating those would show an empty
    list during an outage and invite duplicate reviews.
    """
    pid = sec.clean(pid, 64)
    sort = sec.clean(request.args.get("sort"), 20).lower()
    if sort not in ("newest", "oldest", "highest", "lowest"):
        sort = "newest"
    rating_filter = sec.clean_int(request.args.get("rating"), 0, 0, 5)
    items = None
    source = "local"
    if Config.SUPABASE_URL and Config.SUPABASE_SERVICE_ROLE_KEY:
        try:
            from supabase_store import load_product_reviews_table
            rows = load_product_reviews_table(pid)
            if rows is not None:
                items = [_public_review(r)
                         for r in rows if not r.get("hidden")]
                source = "supabase:product_reviews"
        except Exception:
            items = None
    if items is None:
        rows = query("SELECT name, rating, title, body, created_at "
                     "FROM product_reviews "
                     "WHERE product_id=? AND hidden=0 LIMIT 500", (pid,))
        items = [_public_review(dict(r)) for r in rows]
    if rating_filter:
        items = [r for r in items if int(r.get("rating") or 0) == rating_filter]
    if sort == "oldest":
        items.sort(key=lambda r: str(r.get("created_at") or ""))
    elif sort == "highest":
        items.sort(key=lambda r: (-int(r.get("rating") or 0), str(r.get("created_at") or "")), reverse=False)
    elif sort == "lowest":
        items.sort(key=lambda r: (int(r.get("rating") or 0), str(r.get("created_at") or "")))
    else:
        items.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
    items = items[:100]
    n = len(items)
    avg = round(sum(int(r.get("rating") or 0) for r in items) / n, 2) if n else 0
    return jsonify(ok=True, productId=pid, count=n, average=avg, reviews=items,
                   source=source, sort=sort, rating=rating_filter or None)

@api.post("/reviews")
@sec.require_csrf
def reviews_create():
    """A customer review: rating + title + body, only for products they bought.
    The buyer is verified against the orders table by email.

    Accepts the legacy `stars` / `note` keys as well, so a cached copy of the
    old storefront bundle can still post.
    """
    limited = sec.guard("review", limit=10, window=3600)
    if limited: return limited
    d = request.get_json(silent=True) or {}
    pid = sec.clean(d.get("productId"), 64)
    email = sec.clean_email(d.get("email"))
    name = sec.clean(d.get("name"), 60)
    title = sec.clean(d.get("title"), 120)
    # dict.get(key, fallback) only falls back when the key is ABSENT, so an
    # explicit {"rating": null} would have won over a valid "stars". Treat null
    # as absent: an old bundle sends stars/note, a new one sends rating/body.
    def _first(*keys):
        for k in keys:
            if d.get(k) is not None:
                return d.get(k)
        return None

    rating = sec.clean_int(_first("rating", "stars"), 5, 1, 5)
    body = sec.clean(_first("body", "note"), 600)
    if not pid or not body:
        return jsonify(ok=False, error="Add a short note about the product."), 400
    if not email:
        return jsonify(ok=False, error="Enter the email you used for your order."), 400

    bought = one("SELECT id FROM orders WHERE email=? AND status != 'declined' "
                 "AND payload LIKE ? LIMIT 1", (email, f'%"id": "{pid}"%'))
    if not bought:
        return jsonify(ok=False, error="Reviews are for customers who bought this product. "
                                       "Use the same email as your order."), 403

    now = _utcnow()
    execute("INSERT INTO product_reviews (product_id, order_id, email, name, rating, "
            "title, body, hidden, created_at, updated_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(product_id, email) DO UPDATE SET "
            "name=excluded.name, rating=excluded.rating, title=excluded.title, "
            "body=excluded.body, updated_at=excluded.updated_at",
            (pid, bought["id"], email, name or "Customer", rating, title, body,
             0, now, now))
    # Persist to the real product_reviews table, which is the source of truth.
    # The old growth_settings JSON blob is no longer written: re-serialising the
    # whole table on every review was last-write-wins, so two reviews arriving
    # together lost one. One row is upserted on (product_id, email) instead.
    durable = True
    if Config.SUPABASE_URL and Config.SUPABASE_SERVICE_ROLE_KEY:
        try:
            from supabase_store import save_product_reviews_table
            _saved, err = save_product_reviews_table([{
                "product_id": pid, "order_id": bought["id"], "email": email,
                "name": name or "Customer", "rating": rating, "title": title,
                "body": body, "created_at": now, "updated_at": now}])
            durable = not err
        except Exception:
            durable = False
    audit("customer", "review.posted", f"{pid} {rating}★ by {email}", _ip())
    # The review is in SQLite either way, but if the durable write failed the
    # caller is told - a silent "thank you" over a lost review is worse than a
    # warning.
    if not durable:
        return jsonify(ok=True, productId=pid, count=1, average=float(rating),
                       reviews=[_public_review({
                           "name": name or "Customer", "rating": rating,
                           "title": title, "body": body, "created_at": now})],
                       source="local", durable=False,
                       warning="Your review was saved but could not be stored "
                               "durably; it may need re-submitting."), 200
    return reviews_list(pid)

# ----------------------------------------------- admin: marketing campaigns
MARKETING_PAGE_SIZE = 200        # rows held in memory per read
MARKETING_MAX_RECIPIENTS = 20000  # hard ceiling on one broadcast


def _marketing_suppressed_emails():
    """Promotional opt-outs, read in small pages (never one giant SELECT)."""
    suppressed = set()
    offset = 0
    while True:
        rows = query("SELECT email FROM marketing_suppressions "
                     "ORDER BY email LIMIT ? OFFSET ?",
                     (MARKETING_PAGE_SIZE, offset))
        if not rows:
            break
        for row in rows:
            email = sec.clean_email(row["email"])
            if email:
                suppressed.add(email)
        if len(rows) < MARKETING_PAGE_SIZE:
            break
        offset += MARKETING_PAGE_SIZE
    try:
        from supabase_store import load_marketing_suppressions
        offset = 0
        while True:
            rows = load_marketing_suppressions(limit=MARKETING_PAGE_SIZE,
                                               offset=offset) or []
            for row in rows:
                email = sec.clean_email((row or {}).get("email"))
                if email:
                    suppressed.add(email)
            if len(rows) < MARKETING_PAGE_SIZE:
                break
            offset += MARKETING_PAGE_SIZE
    except Exception as exc:
        print(f"[marketing] suppression load skipped: {exc}")
    suppressed.discard("")
    return suppressed


def _iter_contact_emails(page_size=MARKETING_PAGE_SIZE,
                         max_rows=MARKETING_MAX_RECIPIENTS):
    """Yield unique store contact emails, reading a page at a time.

    Orders are the durable source for guest checkout contacts; the customers
    table adds account holders who may not have ordered yet, and the Supabase
    reads supplement the local cache after a restart. Only one page of rows
    (plus the de-duplication set of plain email strings) is ever resident, so
    a large contact book cannot blow the worker's memory budget.
    """
    seen = set()

    def offer(raw):
        email = sec.clean_email(raw)
        if not email or email in seen:
            return None
        seen.add(email)
        return email

    for table in ("orders", "customers"):
        offset = 0
        while len(seen) < max_rows:
            try:
                rows = query(
                    f"SELECT email FROM {table} "
                    "WHERE email IS NOT NULL AND email != '' "
                    "ORDER BY email LIMIT ? OFFSET ?", (page_size, offset))
            except Exception as exc:
                print(f"[marketing] local {table} contact page skipped: {exc}")
                break
            if not rows:
                break
            for row in rows:
                email = offer(row["email"])
                if email:
                    yield email
            if len(rows) < page_size:
                break
            offset += page_size

    try:
        from supabase_store import load_orders, load_customers
    except Exception as exc:
        print(f"[marketing] remote recipient load skipped: {exc}")
        return
    for loader in (load_orders, load_customers):
        offset = 0
        while len(seen) < max_rows:
            try:
                rows = loader(limit=page_size, offset=offset,
                              columns="email") or []
            except TypeError:
                # Older/stubbed loaders without pagination support.
                try:
                    rows = loader(limit=page_size) or []
                except Exception as exc:
                    print(f"[marketing] remote recipient load skipped: {exc}")
                    break
                for row in rows:
                    email = offer((row or {}).get("email"))
                    if email:
                        yield email
                break
            except Exception as exc:
                print(f"[marketing] remote recipient load skipped: {exc}")
                break
            for row in rows:
                email = offer((row or {}).get("email"))
                if email:
                    yield email
            if len(rows) < page_size:
                break
            offset += page_size


def _iter_marketing_recipients(page_size=MARKETING_PAGE_SIZE,
                               max_rows=MARKETING_MAX_RECIPIENTS):
    """Every subscribed (non-suppressed) contact, streamed one at a time."""
    suppressed = _marketing_suppressed_emails()
    for email in _iter_contact_emails(page_size=page_size, max_rows=max_rows):
        if email not in suppressed:
            yield email


def _marketing_recipient_emails():
    """Sorted list of subscribed contacts (admin preview / small lists)."""
    return sorted(_iter_marketing_recipients())


def _marketing_recipient_count():
    """Count subscribed contacts without materialising the address list."""
    total = 0
    for _email in _iter_marketing_recipients():
        total += 1
    return total


# ------------------------------------------------------- Broadcast Hub
# /admin/marketing/broadcast: look at who is on the list, compose a broadcast,
# read the exact email before it goes out, then hand the sending to the same
# background queue the deletions use. The old composer (POST
# /admin/marketing/campaigns) still exists and still sends inline; the hub
# never makes an operator wait for hundreds of inboxes, and never holds a
# whole recipient list in memory: recipients are streamed a page at a time and
# each pass is logged per address, so a redeploy mid-broadcast resumes instead
# of restarting.
BROADCAST_CHUNK = 10            # addresses per pass
BROADCAST_PASSES_PER_JOB = 3    # then re-queue itself, keeping memory flat


def _broadcast_local_sets():
    """Every contact email already on this instance, split by source.

    Two small sets of plain address strings (never rows), read a page at a
    time. The sets are what make "where did this address come from?" answerable
    without a second full pass over the contact book, and they are bounded by
    MARKETING_MAX_RECIPIENTS.
    """
    accounts, orderers = set(), set()
    for table, bucket in (("customers", accounts), ("orders", orderers)):
        offset = 0
        while True:
            rows = query(f"SELECT email FROM {table} "
                         "WHERE email IS NOT NULL AND email != '' "
                         "ORDER BY email LIMIT ? OFFSET ?",
                         (MARKETING_PAGE_SIZE, offset))
            if not rows:
                break
            for row in rows:
                email = sec.clean_email(row["email"])
                if email:
                    bucket.add(email)
            if len(rows) < MARKETING_PAGE_SIZE:
                break
            offset += MARKETING_PAGE_SIZE
    return accounts, orderers


def _broadcast_recipient_sources():
    """(total, from orders, from accounts, remote-only, suppressed).

    ``total`` is streamed from the SAME iterator the sender walks and the order
    the composer shows, so the number on the button and the number of inboxes
    that receive the broadcast cannot drift apart. Addresses known only to the
    Supabase copies (a redeploy wiped the local SQLite) are reported separately
    rather than guessed into one of the two buckets.
    """
    accounts, orderers = _broadcast_local_sets()
    total = from_orders = from_accounts = remote_only = 0
    for email in _iter_marketing_recipients():
        total += 1
        if email in accounts:
            from_accounts += 1
        elif email in orderers:
            from_orders += 1
        else:
            remote_only += 1
    return total, from_orders, from_accounts, remote_only, len(_marketing_suppressed_emails())


def _broadcast_public(row):
    """One campaign row as the hub shows it (never any recipient address)."""
    row = dict(row or {})
    return {
        "id": row.get("id"),
        "campaignType": row.get("campaign_type"),
        "subject": row.get("subject"),
        "content": row.get("content"),
        "recipientCount": int(row.get("recipient_count") or 0),
        "sentCount": int(row.get("sent_count") or 0),
        "failedCount": int(row.get("failed_count") or 0),
        "status": row.get("status") or "queued",
        "sentAt": row.get("sent_at") or "",
        "createdAt": row.get("created_at") or "",
    }


def _broadcast_counters(campaign_id):
    counts = {"sent": 0, "failed": 0}
    try:
        for row in query("SELECT status, COUNT(*) n FROM marketing_campaign_sends "
                         "WHERE campaign_id=? GROUP BY status", (campaign_id,)):
            if row["status"] in counts:
                counts[row["status"]] = int(row["n"] or 0)
    except Exception as exc:                       # pragma: no cover
        print(f"[broadcast] send log read skipped: {exc}")
    return counts


def _broadcast_sent_emails(campaign_id):
    """Addresses already dealt with on a previous pass (resume, no duplicates)."""
    out = set()
    offset = 0
    while True:
        rows = query("SELECT email FROM marketing_campaign_sends "
                     "WHERE campaign_id=? AND status='sent' "
                     "ORDER BY email LIMIT ? OFFSET ?",
                     (campaign_id, MARKETING_PAGE_SIZE, offset))
        if not rows:
            break
        for row in rows:
            email = sec.clean_email(row["email"])
            if email:
                out.add(email)
        if len(rows) < MARKETING_PAGE_SIZE:
            break
        offset += MARKETING_PAGE_SIZE
    return out


# Where each in-flight broadcast has walked to. A generator keeps its paging
# position, so a pass resumes exactly where the last one stopped instead of
# re-walking the whole contact book (which would be quadratic over a big list).
# A restart loses the generator - that is safe: the per-address send log means
# a fresh walk just skips what already went out.
_broadcast_streams = {}
BROADCAST_MAX_STREAMS = 2


def _broadcast_stream(campaign_id):
    state = _broadcast_streams.get(campaign_id)
    if state is None:
        if len(_broadcast_streams) >= BROADCAST_MAX_STREAMS:
            _broadcast_streams.pop(next(iter(_broadcast_streams)), None)
        state = {"gen": _iter_marketing_recipients(),
                 "skip": _broadcast_sent_emails(campaign_id)}
        _broadcast_streams[campaign_id] = state
    return state


def _campaign_status(campaign_id):
    row = one("SELECT status FROM marketing_campaigns WHERE id=?", (campaign_id,))
    if not row:
        return ""
    try:
        return str(row["status"] or "")
    except Exception:                              # pragma: no cover - other row types
        return str(dict(row).get("status") or "")


def _broadcast_finish(campaign_id):
    """Write the final counters/status and mirror them to the audit table."""
    counts = _broadcast_counters(campaign_id)
    row = one("SELECT * FROM marketing_campaigns WHERE id=?", (campaign_id,))
    if not row:
        return {}
    total = counts["sent"] + counts["failed"]
    status = ("sent" if not counts["failed"]
              else ("partial" if counts["sent"] else "failed"))
    execute("UPDATE marketing_campaigns SET sent_count=?, failed_count=?, "
            "status=?, recipient_count=MAX(recipient_count, ?) WHERE id=?",
            (counts["sent"], counts["failed"], status, total, campaign_id))
    updated = one("SELECT * FROM marketing_campaigns WHERE id=?", (campaign_id,))
    try:
        from supabase_store import mirror_marketing_campaign
        mirror_marketing_campaign(serialize_campaign(dict(updated)))
    except Exception as exc:
        print(f"[broadcast] campaign mirror skipped: {exc}")
    return _broadcast_public(updated)


def _task_campaign_dispatch(payload):
    """Send the next chunk of one broadcast, then hand the baton back.

    Runs on the task-queue worker: one pass sends at most
    ``BROADCAST_CHUNK * BROADCAST_PASSES_PER_JOB`` addresses, records each one,
    collects, and re-queues itself with a short delay while addresses remain.
    That is what keeps a 5,000-inbox broadcast from ever holding more than a
    page of rows - and what lets the operator cancel it between two passes.
    """
    campaign_id = str(payload.get("campaign") or "").strip()
    if not campaign_id:
        return {"skipped": "no campaign"}
    row = one("SELECT * FROM marketing_campaigns WHERE id=?", (campaign_id,))
    if not row:
        return {"skipped": "unknown campaign"}
    if str(row["status"]) == "cancelled":
        return {"cancelled": True}
    if str(row["status"]) == "queued":
        execute("UPDATE marketing_campaigns SET status='sending' WHERE id=?",
                (campaign_id,))
    import mailer
    if not mailer.configured():
        raise RuntimeError("Resend is not configured (MAIL_FROM / RESEND_API_KEY)")
    products = []
    try:
        wanted = set(payload.get("productIds") or [])
        if wanted:
            products = [p for p in catalog_mod.merged()
                        if str((p or {}).get("id") or "") in wanted]
    except Exception:
        products = []
    state = _broadcast_stream(campaign_id)
    done = state["skip"]
    sent_this_pass = 0
    budget = BROADCAST_CHUNK * BROADCAST_PASSES_PER_JOB
    for email in state["gen"]:
        if sent_this_pass >= budget:
            break
        if email in done:
            continue
        if _campaign_status(campaign_id) == "cancelled":
            break
        ok, detail = False, ""
        try:
            ok, detail = mailer.send_campaign_email(
                email, row["subject"], row["content"], products)
        except Exception as exc:
            ok, detail = False, str(exc)
        execute("INSERT OR REPLACE INTO marketing_campaign_sends "
                "(campaign_id, email, status, detail, at) "
                "VALUES (?,?,?,?,datetime('now'))",
                (campaign_id, email, "sent" if ok else "failed", str(detail)[:300]))
        sent_this_pass += 1
        if sent_this_pass % BROADCAST_CHUNK == 0:
            # One chunk is in the log; release it before the next one.
            gc.collect()
    counts = _broadcast_counters(campaign_id)
    existing = int(row["recipient_count"] or 0)
    execute("UPDATE marketing_campaigns SET sent_count=?, failed_count=?, "
            "recipient_count=? WHERE id=?",
            (counts["sent"], counts["failed"], max(existing, counts["sent"] + counts["failed"]),
             campaign_id))
    if _campaign_status(campaign_id) == "cancelled":
        _broadcast_streams.pop(campaign_id, None)
        return {"cancelled": True, "sent": counts["sent"], "failed": counts["failed"]}
    # More addresses to try? Hand the baton back with a short delay so the
    # worker's memory is flat and the queue stays responsive to other jobs.
    if sent_this_pass >= budget:
        task_queue.enqueue("campaign.dispatch", payload, dedupe=False, delay=1.0)
        return {"continues": True, "sent": counts["sent"], "failed": counts["failed"],
                "batch": sent_this_pass}
    _broadcast_streams.pop(campaign_id, None)
    final = _broadcast_finish(campaign_id)
    return {"finished": True, "sent": counts["sent"], "failed": counts["failed"],
            "status": final.get("status")}


task_queue.register("campaign.dispatch", _task_campaign_dispatch,
                    label="Send broadcast")


@api.get("/admin/marketing/broadcast/audience")
@authmod.require_admin
def admin_broadcast_audience():
    """Who is on the list, and where each address came from.

    Reads order history and registered accounts (the same two sources the
    broadcast uses), reports how many asked to be left out, and shows only a
    short sample - the full list is the CSV export, not this screen.
    """
    total, from_orders, from_accounts, remote_only, suppressed = (
        _broadcast_recipient_sources())
    sample = []
    for email in _iter_marketing_recipients(page_size=25):
        sample.append(email)
        if len(sample) >= 12:
            break
    return jsonify(ok=True, total=total,
                   fromOrders=from_orders, fromAccounts=from_accounts,
                   fromRemoteOnly=remote_only,
                   suppressed=suppressed, sample=sample,
                   kinds=broadcast_kind_options(),
                   ceiling=MARKETING_MAX_RECIPIENTS)


@api.post("/admin/marketing/broadcast/preview")
@authmod.require_admin
@sec.require_csrf
def admin_broadcast_preview():
    """Render the exact email without sending it to anyone."""
    d = request.get_json(silent=True) or {}
    subject = sec.clean(d.get("subject"), 180, allow_newlines=False)
    content = sec.clean(d.get("content"), 10000)
    if not subject:
        return jsonify(ok=False, error="Add an email subject."), 400
    if not content:
        return jsonify(ok=False, error="Write a broadcast message."), 400
    plans, err = _broadcast_products(d.get("productIds"))
    if err:
        return err
    import mailer
    html = mailer.campaign_email_html(subject, content, "", plans)
    return jsonify(ok=True, subject=subject, html=html,
                   recipients=_marketing_recipient_count(),
                   preview=True, dryRun=True)


@api.post("/admin/broadcast/evening-post")
@authmod.require_admin
@sec.require_csrf
def admin_broadcast_evening_post():
    """Generate the evening in-stock post for Telegram / WhatsApp.

    Reads live database rows (never a browser's cached catalogue) and cross-
    checks them against the watchdog's own durable stock reading, so a colour
    the watchdog watched sell out is left out even when a stale admin tab or
    CDN copy still shows it as available.

    Nothing is sent and nothing is written: the endpoint only returns copy the
    owner can read, edit and paste into a channel.
    """
    import broadcast_posts
    d = request.get_json(silent=True) or {}
    if not isinstance(d, dict):
        d = {}
    title = sec.clean(d.get("title"), 120, allow_newlines=False) \
        or broadcast_posts.DEFAULT_TITLE
    footer = sec.clean(d.get("footer"), 300, allow_newlines=False)
    if not str(footer or "").strip():
        footer = broadcast_posts.DEFAULT_FOOTER
    try:
        limit = int(d.get("limit") or 0)
    except (TypeError, ValueError):
        limit = 0
    if limit <= 0 or limit > broadcast_posts.MAX_PRODUCTS:
        limit = broadcast_posts.MAX_PRODUCTS

    # The watchdog's measurement wins over any cached frontend state.
    out_of_stock = broadcast_posts.watchdog_out_of_stock()
    # include_hidden so the report can say *why* a product was left out
    # ("hidden") instead of silently dropping it.
    products = catalog_mod.merged(include_hidden=True)
    post = broadcast_posts.build_post(products, oos=out_of_stock, title=title,
                                      footer=footer, max_products=limit)
    return jsonify(ok=True, **post,
                   watchdogBlocked=len(out_of_stock),
                   watchdogMeasured=bool(out_of_stock))


def _broadcast_products(raw_ids):
    """Resolve up to 12 selected products for the email body."""
    selected = raw_ids or []
    if not isinstance(selected, list) or len(selected) > 12:
        return None, (jsonify(ok=False,
                              error="Choose no more than 12 products."), 400)
    wanted = {sec.clean(pid, 80) for pid in selected if sec.clean(pid, 80)}
    # Only LIVE products may be featured: a soft-deleted / archived / hidden
    # piece is treated exactly like an unknown id and the broadcast is refused,
    # so a removed product can never be re-advertised by a stale admin tab.
    products = [p for p in catalog_mod.merged()
                if str((p or {}).get("id") or "") in wanted
                and catalog_mod.is_live_product(p)]
    if len(products) != len(wanted):
        return None, (jsonify(ok=False,
                              error="One or more selected products are unavailable."), 400)
    return products, None


@api.post("/admin/marketing/broadcast")
@authmod.require_admin
@sec.require_csrf
def admin_broadcast_queue():
    """Queue a broadcast. Answers at once; the worker sends it in chunks."""
    d = request.get_json(silent=True) or {}
    kind = broadcast_kind_from(d.get("kind") or d.get("broadcastKind"))
    if not kind:
        return jsonify(ok=False, error=(
            "Choose a broadcast type: " + ", ".join(sorted(BROADCAST_KINDS)) + ".")), 400
    campaign_type = campaign_type_for_broadcast(kind)
    subject = sec.clean(d.get("subject"), 180, allow_newlines=False)
    content = sec.clean(d.get("content"), 10000)
    if not subject:
        return jsonify(ok=False, error="Add an email subject."), 400
    if not content:
        return jsonify(ok=False, error="Write a broadcast message."), 400
    products, err = _broadcast_products(d.get("productIds"))
    if err:
        return err
    coupon = sec.clean(d.get("couponCode"), 40)
    if kind == "coupon" and not coupon:
        return jsonify(ok=False, error="Add the coupon code to announce."), 400
    import mailer
    if not mailer.configured():
        return jsonify(ok=False, error=(
            "Resend is not configured. Set MAIL_FROM and RESEND_API_KEY before sending.")), 400
    recipient_count = _marketing_recipient_count()
    if not recipient_count:
        return jsonify(ok=False, error="There are no customer emails on file yet."), 400
    if recipient_count > MARKETING_MAX_RECIPIENTS:
        return jsonify(ok=False, error=(
            f"That is {recipient_count} addresses, above the "
            f"{MARKETING_MAX_RECIPIENTS} ceiling for one broadcast. Split it.")), 400
    now = _utcnow()
    campaign_id = "CMP-" + secrets.token_hex(6).upper()
    if kind == "coupon" and f"**{coupon}**" not in content and coupon not in content:
        content = content.rstrip() + f"\n\nUse code {coupon} at checkout."
    execute(
        "INSERT INTO marketing_campaigns (id,campaign_type,subject,content,recipient_count,"
        "sent_count,failed_count,status,sent_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (campaign_id, campaign_type, subject, content, recipient_count,
         0, 0, "queued", now, now),
    )
    payload = {"campaign": campaign_id, "kind": kind, "actor": authmod.current_admin(),
               "productIds": [str(p.get("id")) for p in products]}
    job = task_queue.enqueue("campaign.dispatch", payload)
    row = one("SELECT * FROM marketing_campaigns WHERE id=?", (campaign_id,))
    try:
        from supabase_store import mirror_marketing_campaign
        mirror_marketing_campaign(serialize_campaign(dict(row)))
    except Exception as exc:
        print(f"[broadcast] campaign mirror skipped: {exc}")
    audit(authmod.current_admin(), "marketing.broadcast",
          f"{campaign_id} {kind} queued job={job['id']} recipients={recipient_count}", _ip())
    return jsonify(ok=True, campaign=_broadcast_public(row), campaignId=campaign_id,
                   recipientCount=recipient_count, queued=True, jobId=job["id"])


@api.get("/admin/marketing/broadcast/<cid>")
@authmod.require_admin
def admin_broadcast_status(cid):
    """Progress for one broadcast: counters, per-address log, queue job."""
    cid = sec.clean(cid, 80)
    row = one("SELECT * FROM marketing_campaigns WHERE id=?", (cid,))
    if not row:
        return jsonify(ok=False, error="Unknown broadcast."), 404
    counts = _broadcast_counters(cid)
    public = _broadcast_public(row)
    public["sentCount"] = counts["sent"]
    public["failedCount"] = counts["failed"]
    public["done"] = (counts["sent"] + counts["failed"] >=
                      max(1, int(row["recipient_count"] or 0)))
    return jsonify(ok=True, campaign=public, logCounts=counts)


@api.post("/admin/marketing/broadcast/<cid>/cancel")
@authmod.require_admin
@sec.require_csrf
def admin_broadcast_cancel(cid):
    """Stop a broadcast at the next chunk boundary.

    Already-sent addresses are kept: cancelling never un-sends an email, it
    only stops the next pass from going out. The row is re-countable and the
    log keeps the truth, so the operator can see exactly how far it got.
    """
    cid = sec.clean(cid, 80)
    row = one("SELECT * FROM marketing_campaigns WHERE id=?", (cid,))
    if not row:
        return jsonify(ok=False, error="Unknown broadcast."), 404
    if str(row["status"]) in ("sent", "failed", "partial", "cancelled"):
        return jsonify(ok=True, campaign=_broadcast_public(row), alreadyDone=True)
    execute("UPDATE marketing_campaigns SET status='cancelled' WHERE id=?", (cid,))
    audit(authmod.current_admin(), "marketing.broadcast_cancel", cid, _ip())
    current = one("SELECT * FROM marketing_campaigns WHERE id=?", (cid,))
    return jsonify(ok=True, campaign=_broadcast_public(current), cancelled=True)


@api.get("/admin/marketing/recipients")
@authmod.require_admin
def marketing_recipients():
    return jsonify(ok=True, count=_marketing_recipient_count())


@api.get("/admin/customers.csv")
@authmod.require_admin
def admin_customers_csv():
    """Download a de-duplicated contact list without password data."""
    contacts = {}
    def add(row, source):
        row = row or {}
        email = sec.clean_email(row.get("email"))
        if not email:
            return
        current = contacts.setdefault(email, {"email": email, "name": "", "phone": "", "country": "", "city": "", "source": source})
        for key in ("name", "phone", "country", "city"):
            value = sec.clean(row.get(key), 160, allow_newlines=False)
            if value and not current[key]:
                current[key] = value
        if current["source"] != source and source not in current["source"]:
            current["source"] += "," + source
    # Paginated reads: a large contact book is streamed page by page rather
    # than pulled into memory as one enormous result set.
    for sql, source in (
            ("SELECT email, name, phone, country, city FROM customers "
             "ORDER BY email LIMIT ? OFFSET ?", "account"),
            ("SELECT email, customer_name AS name, phone, country, city FROM orders "
             "WHERE email IS NOT NULL ORDER BY email LIMIT ? OFFSET ?", "checkout")):
        offset = 0
        while True:
            rows = query(sql, (MARKETING_PAGE_SIZE, offset))
            for row in rows:
                add(dict(row), source)
            if len(rows) < MARKETING_PAGE_SIZE:
                break
            offset += MARKETING_PAGE_SIZE
    try:
        from supabase_store import load_customers, load_orders
        for loader, source in ((load_customers, "account"), (load_orders, "checkout")):
            offset = 0
            while True:
                try:
                    rows = loader(limit=MARKETING_PAGE_SIZE, offset=offset) or []
                except TypeError:
                    rows = loader(limit=MARKETING_PAGE_SIZE) or []
                    for row in rows:
                        add(row, source)
                    break
                for row in rows:
                    add(row, source)
                if len(rows) < MARKETING_PAGE_SIZE:
                    break
                offset += MARKETING_PAGE_SIZE
    except Exception as exc:
        print(f"[marketing] remote contact export skipped: {exc}")
    fields = ("email", "name", "phone", "country", "city", "source")
    out = io.StringIO()
    writer = csv.DictWriter(out, fieldnames=fields)
    writer.writeheader()
    for row in sorted(contacts.values(), key=lambda item: item["email"]):
        writer.writerow(row)
    response = make_response("\ufeff" + out.getvalue())
    response.headers["Content-Type"] = "text/csv; charset=utf-8"
    response.headers["Content-Disposition"] = "attachment; filename=jaura-customers.csv"
    return response



@api.get("/admin/marketing/campaigns")
@authmod.require_admin
def marketing_campaigns():
    limit = sec.clean_int(request.args.get("limit"), 100, 1, 500)
    q = sec.clean(request.args.get("q"), 80).lower()
    start, end = _admin_date_bounds()
    where, params = [], []
    if q:
        like = "%" + q + "%"
        where.append("(campaign_type LIKE ? OR subject LIKE ? OR content LIKE ?)")
        params.extend([like, like, like])
    if start:
        where.append("COALESCE(sent_at, created_at) >= ?"); params.append(start + "T00:00:00")
    if end:
        where.append("COALESCE(sent_at, created_at) < ?"); params.append(end + "T00:00:00")
    sql = ("SELECT id, campaign_type, subject, content, recipient_count, sent_count, "
           "failed_count, status, sent_at, created_at FROM marketing_campaigns")
    if where:
        sql += " WHERE " + " AND ".join(where)
    rows = [dict(r) for r in query(sql + " ORDER BY COALESCE(sent_at, created_at) DESC LIMIT ?", tuple(params + [limit]))]
    if not rows:
        try:
            from supabase_store import load_marketing_campaigns
            rows = load_marketing_campaigns(500) or []
            # The cloud fallback has no SQL WHERE. Apply exactly the same
            # filters before limiting so a remote campaign log behaves like
            # the local admin log.
            def matches(row):
                row = row or {}
                text = " ".join(str(row.get(k) or "") for k in ("campaign_type", "subject", "content")).lower()
                stamp = str(row.get("sent_at") or row.get("created_at") or "")[:10]
                return (not q or q in text) and (not start or stamp >= start) and (not end or stamp < end)
            rows = [r for r in rows if matches(r)][:limit]
        except Exception as exc:
            print(f"[marketing] campaign log load skipped: {exc}")
    # Keep one validated discriminator shape across SQLite, Supabase and JSON.
    # Invalid historical rows are skipped rather than crashing serialization of
    # the entire campaign log.
    normalized = []
    for row in rows:
        try:
            normalized.append(serialize_campaign(row))
        except (TypeError, ValueError) as exc:
            print(f"[marketing] invalid campaign row skipped: {exc}")
    return jsonify(ok=True, campaigns=normalized)


@api.post("/admin/marketing/campaigns")
@authmod.require_admin
@sec.require_csrf
def marketing_campaign_send():
    """Queue the "Send campaign" composer and answer immediately.

    WHY THIS IS NO LONGER A SYNCHRONOUS SEND
    ----------------------------------------
    It used to walk the whole contact book and hand every address to the mail
    provider *inside the request*. On mobile data that is tens of seconds, and
    the browser's own deadline (js/net.js: 5 s) always fired first, so the
    owner was shown "Request timed out after 5 seconds." while the server was
    still happily sending - and the obvious retry then mailed the same
    promotion twice.

    The request now does three small, fast things:

      1. validate the campaign (type, subject, body, featured products);
      2. write ONE campaign row (status ``queued``) and hand the work to the
         task queue (``campaign.dispatch`` - the same chunked sender the
         Broadcast Hub uses, with a per-address send log so a resume never
         double-sends);
      3. answer, so the admin page never blocks and never drops the
         connection.

    The worker sends in bounded chunks and re-queues itself while addresses
    remain; the portal follows progress through
    ``GET /admin/marketing/broadcast/<id>``.
    """
    d = request.get_json(silent=True) or {}
    # campaign_type is the canonical schema discriminator. Legacy browser
    # aliases are normalized only at this boundary.
    campaign_type = campaign_type_from(d)
    if campaign_type not in CAMPAIGN_TYPES:
        return jsonify(ok=False, error="Choose a campaign type."), 400
    subject = sec.clean(d.get("subject"), 180, allow_newlines=False)
    content = sec.clean(d.get("content"), 10000)
    if not subject:
        return jsonify(ok=False, error="Add an email subject."), 400
    if not content:
        return jsonify(ok=False, error="Write a campaign message."), 400
    selected_ids = d.get("productIds") or []
    if not isinstance(selected_ids, list) or len(selected_ids) > 12:
        return jsonify(ok=False, error="Choose no more than 12 products."), 400
    selected_ids = {sec.clean(pid, 80) for pid in selected_ids if sec.clean(pid, 80)}
    # Only LIVE products may be featured: a retired piece must never be
    # re-advertised by a stale admin tab (same rule as the Broadcast Hub).
    products = [p for p in catalog_mod.merged()
                if str((p or {}).get("id") or "") in selected_ids
                and catalog_mod.is_live_product(p)]
    if len(products) != len(selected_ids):
        return jsonify(ok=False, error="One or more selected products are unavailable."), 400
    import mailer
    if not mailer.configured():
        return jsonify(ok=False, error=(
            "Resend is not configured. Set MAIL_FROM and RESEND_API_KEY before sending.")), 400
    # Count, never materialise: the same streamed walk the sender will use, so
    # the number on the button and the number of inboxes cannot drift apart.
    recipient_count = _marketing_recipient_count()
    if not recipient_count:
        return jsonify(ok=False, error="There are no customer emails on file yet."), 400
    if recipient_count > MARKETING_MAX_RECIPIENTS:
        return jsonify(ok=False, error=(
            f"That is {recipient_count} addresses, above the "
            f"{MARKETING_MAX_RECIPIENTS} ceiling for one campaign. Split it.")), 400
    now = _utcnow()
    campaign_id = "CMP-" + secrets.token_hex(6).upper()
    row = serialize_campaign({
        "id": campaign_id, "campaign_type": campaign_type, "subject": subject,
        "content": content, "recipient_count": recipient_count,
        "sent_count": 0, "failed_count": 0, "status": "queued",
        "sent_at": now, "created_at": now,
    })
    execute(
        "INSERT INTO marketing_campaigns (id,campaign_type,subject,content,recipient_count,"
        "sent_count,failed_count,status,sent_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (row["id"], row["campaign_type"], row["subject"], row["content"],
         row["recipient_count"], row["sent_count"], row["failed_count"],
         row["status"], row["sent_at"], row["created_at"]),
    )
    payload = {"campaign": campaign_id, "kind": "campaign",
               "campaignType": campaign_type,
               "actor": authmod.current_admin(),
               "productIds": [str(p.get("id")) for p in products]}
    job = task_queue.enqueue("campaign.dispatch", payload)
    try:
        from supabase_store import mirror_marketing_campaign
        mirror_marketing_campaign(row)
    except Exception as exc:
        print(f"[marketing] campaign mirror skipped: {exc}")
    audit(authmod.current_admin(), "marketing.campaign",
          f"{campaign_id} {campaign_type} queued job={job['id']} "
          f"recipients={recipient_count}", _ip())
    return jsonify(ok=True, queued=True, campaign=row, campaignId=campaign_id,
                   recipientCount=recipient_count, sent=0, failed=0,
                   jobId=job["id"])


# ============================================ admin: Meta Conversions API
@api.get("/admin/meta/status")
@authmod.require_admin
def admin_meta_status():
    """Is the server-side Meta pipeline live, and what happened recently?

    Answers without touching Facebook: it reports whether a pixel id + token
    are configured, how many events sit in each state and the last few with
    Meta's own reply. That is what makes a December campaign diagnosable
    without log access.
    """
    limit = sec.clean_int(request.args.get("limit"), 20, 1, 100)
    return jsonify(ok=True, meta=meta_capi.status(limit=limit))


@api.post("/admin/meta/flush")
@authmod.require_admin
@sec.require_csrf
def admin_meta_flush():
    """Send whatever is still outstanding now (after fixing a token, say)."""
    stats = meta_capi.flush(retry_failed=True)
    audit(authmod.current_admin(), "meta.flush",
          f"sent={stats.get('sent')} failed={stats.get('failed')}", _ip())
    return jsonify(ok=True, **stats)


# =============================================== admin: growth & marketing
@api.get("/admin/growth/settings")
@authmod.require_admin
def admin_growth_settings():
    import growth
    s = growth.settings()
    if Config.ENV != "testing":
        try:
            from supabase_settings import get_site_settings
            s["referralCommissionPercentage"] = float(
                get_site_settings().get("referral_commission_percentage") or 0)
        except Exception:
            s["referralCommissionPercentage"] = float(s.get("referrerPercent") or 0)
    return jsonify(ok=True, settings=s)

@api.post("/admin/growth/settings")
@authmod.require_admin
@sec.require_csrf
def admin_growth_settings_save():
    import growth
    d = request.get_json(silent=True) or {}
    saved = growth.save_settings(d, authmod.current_admin())
    # The payout control lives in the persistent site_settings row
    # (referral_commission_percentage, 0-100, validated server-side).
    if "referral_commission_percentage" in d or \
            (Config.ENV != "testing" and "referrerPercent" in d):
        try:
            raw = d.get("referral_commission_percentage",
                        d.get("referrerPercent"))
            pct = max(0.0, min(100.0, float(raw)))
        except (TypeError, ValueError):
            return jsonify(ok=False, error="Referral commission must be a number between 0 and 100."), 400
        if Config.ENV != "testing":
            try:
                from supabase_settings import update_site_settings
                site = update_site_settings({"referral_commission_percentage": pct})
            except Exception as exc:
                print(f"[supabase] referral commission save failed: {exc}")
                return jsonify(ok=False, error=(
                    "Could not save the referral commission to Supabase. "
                    "No changes were made.")), 503
            saved["referralCommissionPercentage"] = float(
                site.get("referral_commission_percentage") or pct)
    return jsonify(ok=True, settings=saved)

@api.get("/admin/referrals")
@authmod.require_admin
def admin_referrals():
    rows = query("SELECT code, email, name, uses, reward_issued, reward_coupon, created_at "
                 "FROM referral_codes ORDER BY created_at DESC LIMIT 500")
    return jsonify(ok=True, referrals=[dict(r) for r in rows])

@api.delete("/admin/referrals/<code>")
@authmod.require_admin
@sec.require_csrf
def admin_referral_delete(code):
    """Remove a stale/already-used referral code so it stops being shared
    or redeemed. The reward coupon it may already have issued (a separate
    coupons row) is left untouched - deleting the referral only retires
    the referral code itself."""
    import growth
    code = growth.normalize_code(code)
    row = one("SELECT code FROM referral_codes WHERE code=?", (code,))
    if not row:
        return jsonify(ok=False, error="That referral code is no longer there."), 404
    execute("DELETE FROM referral_codes WHERE code=?", (code,))
    audit(authmod.current_admin(), "referral.deleted", code, _ip())
    try:
        from supabase_store import client as _sb_client
        c = _sb_client()
        if c is not None:
            c.table("referral_codes").delete().eq("code", code).execute()
    except Exception:                              # pragma: no cover
        pass
    return jsonify(ok=True, code=code)

@api.get("/admin/coupons")
@authmod.require_admin
def admin_coupons():
    rows = query("SELECT code, percent, kind, email, note, active, max_uses, uses, "
                 "expires_at, created_at FROM coupons ORDER BY created_at DESC LIMIT 500")
    return jsonify(ok=True, coupons=[dict(r) for r in rows])

@api.post("/admin/coupons")
@authmod.require_admin
@sec.require_csrf
def admin_coupon_create():
    import growth
    d = request.get_json(silent=True) or {}
    code = growth.normalize_code(d.get("code")) or growth._mint_code("PROMO")
    # Validate before clamping. sec.clean_int silently clamps to its bounds, so
    # an admin who typed 99% used to get a 90% coupon and a success toast - a
    # discount that was never what they asked for, with nothing to say so.
    try:
        percent = int(str(d.get("percent")).strip())
    except (TypeError, ValueError):
        return jsonify(ok=False, error="Percent must be a whole number."), 400
    if percent < 1 or percent > 90:
        return jsonify(ok=False, error="Percent must be between 1 and 90."), 400
    if one("SELECT 1 FROM coupons WHERE code=?", (code,)) or \
       one("SELECT 1 FROM referral_codes WHERE code=?", (code,)):
        return jsonify(ok=False, error="That code already exists."), 400
    max_uses = sec.clean_int(d.get("maxUses"), None, 1, 10**6)
    expires = sec.clean(d.get("expiresAt"), 32) or None
    note = sec.clean(d.get("note"), 200)
    execute("INSERT INTO coupons (code, percent, kind, note, active, max_uses, expires_at) "
            "VALUES (?,?,?,?,1,?,?)", (code, percent, "manual", note, max_uses, expires))
    audit(authmod.current_admin(), "coupon.created", f"{code} {percent}%", _ip())
    growth._mirror_coupon(code)
    return jsonify(ok=True, code=code)

@api.patch("/admin/coupons/<code>")
@authmod.require_admin
@sec.require_csrf
def admin_coupon_update(code):
    import growth
    code = growth.normalize_code(code)
    row = one("SELECT code FROM coupons WHERE code=?", (code,))
    if not row:
        return jsonify(ok=False, error="Coupon not found."), 404
    d = request.get_json(silent=True) or {}
    if "percent" in d:
        pct = sec.clean_int(d.get("percent"), None, 1, 90)
        if pct: execute("UPDATE coupons SET percent=? WHERE code=?", (pct, code))
    if "active" in d:
        execute("UPDATE coupons SET active=? WHERE code=?", (1 if d.get("active") else 0, code))
    if "expiresAt" in d:
        execute("UPDATE coupons SET expires_at=? WHERE code=?",
                (sec.clean(d.get("expiresAt"), 32) or None, code))
    if "maxUses" in d:
        execute("UPDATE coupons SET max_uses=? WHERE code=?",
                (sec.clean_int(d.get("maxUses"), None, 1, 10**6), code))
    if "note" in d:
        execute("UPDATE coupons SET note=? WHERE code=?", (sec.clean(d.get("note"), 200), code))
    audit(authmod.current_admin(), "coupon.updated", code, _ip())
    growth._mirror_coupon(code)
    return jsonify(ok=True, code=code)

@api.delete("/admin/coupons/<code>")
@authmod.require_admin
@sec.require_csrf
def admin_coupon_delete(code):
    import growth
    code = growth.normalize_code(code)
    execute("DELETE FROM coupons WHERE code=?", (code,))
    audit(authmod.current_admin(), "coupon.deleted", code, _ip())
    try:
        from supabase_store import client as _sb_client
        c = _sb_client()
        if c is not None:
            c.table("coupons").delete().eq("code", code).execute()
    except Exception:                              # pragma: no cover
        pass
    return jsonify(ok=True)

@api.post("/admin/backup")
@authmod.require_admin
@sec.require_csrf
def admin_backup_now():
    """Manual 'Back up now': the same job the scheduler runs at midnight."""
    limited = sec.guard("backup", limit=6, window=3600)
    if limited: return limited
    import backup
    ok, report = backup.run(actor=authmod.current_admin())
    if ok:
        backup.mark_backup_done()
    return jsonify(ok=bool(ok), **report)

# =============================================================================
# MONEY, REFUNDS, MANUAL ORDERS AND THE SHEET'S OWN SYNC
#
# Owner directive 2026-12-27: one Money page (sales, supplier cost, expenses,
# net profit), refunds recorded inside the order, a manual order button for
# voice/WhatsApp customers, and confirmed orders + expenses reaching her Google
# Sheet on their own. Everything below is the server half of that.
# =============================================================================

def _no_store(resp):
    """Attach the strict no-cache contract to an admin JSON answer.

    ``sec.NO_STORE`` is a Cache-Control *value*. Returning it as the second
    half of ``jsonify(...), sec.NO_STORE`` puts that string in the HTTP status
    slot, which makes the response invalid on the wire (the browser's fetch
    never resolves) - so it belongs in a header and only in a header.
    """
    resp.headers["Cache-Control"] = sec.NO_STORE
    return resp


def _money_orders():
    """Every stored order, newest first - the profit engine's input."""
    try:
        rows = query("SELECT id, payload, status, total, currency, at, updated_at, "
                     "customer_name, phone, country, city, zone, source "
                     "FROM orders ORDER BY at DESC LIMIT 5000")
    except Exception as exc:                # pragma: no cover - defensive
        print(f"[money] orders read failed: {exc}")
        return []
    return [dict(row) for row in rows]


def _money_expenses():
    rows = _accounting_expenses()
    if rows is None:
        return []
    return accounting_mod.clean_expenses(rows)


def _money_batches():
    try:
        return _accounting_batches() or []
    except Exception as exc:                # pragma: no cover - defensive
        print(f"[money] legacy batches read failed: {exc}")
        return []


def _sheets_auto_sync_order(payload, oid=None):
    """Push one confirmed order to the owner's ledger, without blocking her."""
    try:
        import google_sheets
        if not google_sheets.configured():
            return False
        if not google_sheets.auto_sync_enabled():
            return False
        order = dict(payload or {})
        order["id"] = order.get("id") or oid or ""
        order["status"] = "confirmed"
        # One row per confirmed order in the owner's NGN/CFA ledger tabs,
        # idempotent by order id, alongside the legacy batch ledger write.
        try:
            google_sheets.sync_owner_ledger_order_async(dict(order))
        except Exception as exc:            # pragma: no cover - defensive
            print(f"[sheets] owner-ledger order sync failed: {exc}")
        return bool(google_sheets.sync_order_async(order))
    except Exception as exc:                # pragma: no cover - defensive
        print(f"[sheets] order auto-sync failed: {exc}")
        return False


def _sheets_auto_sync_expense(expense):
    try:
        import google_sheets
        if not google_sheets.configured() or not google_sheets.auto_sync_enabled():
            return False
        return bool(google_sheets.sync_expense_async(expense))
    except Exception as exc:                # pragma: no cover - defensive
        print(f"[sheets] expense auto-sync failed: {exc}")
        return False


@api.get("/admin/home")
@authmod.require_admin
def admin_home():
    """The four Home cards: today's sales, profit, new orders, to deliver."""
    orders = _money_orders()
    expenses = _money_expenses()
    card = profit_mod.home_card(orders, expenses, _money_batches())
    try:
        import google_sheets
        # Home uses the cached, network-free status: a slow Drive metadata
        # lookup must never make Today's sales, New orders or To deliver time out.
        sheets = google_sheets.fast_status()
    except Exception as exc:                # pragma: no cover - defensive
        sheets = {"configured": False, "connected": False,
                  "message": f"Google Sheets status unavailable: {exc}"}
    return _no_store(jsonify(ok=True, home=card, sheets=sheets))


@api.get("/admin/money")
@authmod.require_admin
def admin_money():
    period = profit_mod.normalize_period(sec.clean(request.args.get("period"), 12))
    orders = _money_orders()
    expenses = _money_expenses()
    batches = _money_batches()
    report = profit_mod.report(orders, expenses, batches, period)
    in_period = [row for row in expenses
                 if profit_mod.in_period(profit_mod._date(row.get("at")),
                                         *_bounds(report))]
    in_period.sort(key=lambda row: str(row.get("at") or ""), reverse=True)
    try:
        import google_sheets
        sheets = google_sheets.integration_status()
    except Exception as exc:                # pragma: no cover - defensive
        sheets = {"configured": False, "connected": False,
                  "message": f"Google Sheets status unavailable: {exc}"}
    return _no_store(jsonify(ok=True, money=report, expenses=in_period,
                             sheets=sheets))


def _bounds(report):
    import datetime as _dt
    start = _dt.date.fromisoformat(report["periodStart"])
    end = _dt.date.fromisoformat(report["periodEnd"])
    return start, end


@api.get("/admin/money/archive")
@authmod.require_admin
def admin_money_archive():
    """Retired batches, buying trips and legacy expenses - read-only."""
    orders = _money_orders()
    expenses = _money_expenses()
    batches = _money_batches()
    return _no_store(jsonify(
        ok=True, archive=profit_mod.archive_summary(batches, expenses, orders),
        batches=batches,
        legacyExpenses=[row for row in expenses
                        if str(row.get("kind") or "").lower()
                        in profit_mod.LEGACY_EXPENSE_TYPES]))


def _expense_repaint():
    period = profit_mod.normalize_period(sec.clean(request.args.get("period"), 12))
    report = profit_mod.report(_money_orders(), _money_expenses(),
                               _money_batches(), period)
    return report


@api.post("/admin/money/expenses")
@authmod.require_admin
@sec.require_csrf
def admin_money_expense_create():
    """Add one expense: amount, currency, type (transport/data/ads/other), date."""
    data = request.get_json(silent=True) or {}
    kind = str(data.get("type") or data.get("kind") or "").strip().lower()
    currency = accounting_mod.normalize_currency(data.get("currency"))
    value = accounting_mod.validated_amount(data.get("amount"))
    note = sec.clean(data.get("note"), 300, allow_newlines=False)
    day = profit_mod._date(data.get("date") or data.get("at"))
    if not accounting_mod.normalize_expense_kind(kind):
        return jsonify(ok=False, error=(
            "Choose an expense type: transport, data, ads or other.")), 400
    if not currency:
        return jsonify(ok=False, error="Choose NGN or F CFA."), 400
    if value is None or value <= 0:
        return jsonify(ok=False, error="Enter an amount above zero."), 400
    expense = accounting_mod.new_expense(
        kind, currency, value, note=note,
        at=(day.isoformat() if day else profit_mod._date(
            datetime.datetime.now(datetime.timezone.utc)) .isoformat()),
        actor=authmod.current_admin())
    if not expense:
        return jsonify(ok=False, error="That expense could not be recorded."), 400
    rows = _accounting_expenses()
    if rows is None:
        return jsonify(ok=False, error="Expenses could not be read right now."), 503
    rows = list(rows) + [expense]
    if not _accounting_save_expenses(rows):
        return jsonify(ok=False, error="That expense could not be saved."), 503
    audit(authmod.current_admin(), "money.expense.create",
          f"{expense['id']} {currency} {value} {expense['kind']}", _ip())
    _sheets_auto_sync_expense(expense)
    return jsonify(ok=True, expense=expense,
                   money=_expense_repaint()), 201


@api.patch("/admin/money/expenses/<eid>")
@authmod.require_admin
@sec.require_csrf
def admin_money_expense_update(eid):
    eid = sec.clean(eid, 40)
    data = request.get_json(silent=True) or {}
    rows = _accounting_expenses()
    if rows is None:
        return jsonify(ok=False, error="Expenses could not be read right now."), 503
    rows = [dict(row) for row in rows]
    target = next((row for row in rows if str(row.get("id")) == eid), None)
    if not target:
        return jsonify(ok=False, error="Expense not found."), 404
    if "amount" in data:
        value = accounting_mod.validated_amount(data.get("amount"))
        if value is None or value <= 0:
            return jsonify(ok=False, error="Enter an amount above zero."), 400
        target["amount"] = value
    if "type" in data or "kind" in data:
        kind = str(data.get("type") or data.get("kind") or "").strip().lower()
        canonical = accounting_mod.normalize_expense_kind(kind)
        if not canonical:
            return jsonify(ok=False, error="Unknown expense type."), 400
        target["kind"] = canonical
    if "currency" in data:
        currency = accounting_mod.normalize_currency(data.get("currency"))
        if not currency:
            return jsonify(ok=False, error="Choose NGN or F CFA."), 400
        target["currency"] = currency
    if "note" in data:
        target["note"] = sec.clean(data.get("note"), 300, allow_newlines=False)
    if "date" in data or "at" in data:
        day = profit_mod._date(data.get("date") or data.get("at"))
        if day:
            target["at"] = day.isoformat()
    target["updatedAt"] = _utcnow()
    target["updatedBy"] = authmod.current_admin()
    if not _accounting_save_expenses(rows):
        return jsonify(ok=False, error="That change could not be saved."), 503
    audit(authmod.current_admin(), "money.expense.update", eid, _ip())
    _sheets_auto_sync_expense(target)
    return jsonify(ok=True, expense=target, money=_expense_repaint())


@api.delete("/admin/money/expenses/<eid>")
@authmod.require_admin
@sec.require_csrf
def admin_money_expense_delete(eid):
    eid = sec.clean(eid, 40)
    rows = _accounting_expenses()
    if rows is None:
        return jsonify(ok=False, error="Expenses could not be read right now."), 503
    kept = [row for row in rows if str(row.get("id")) != eid]
    if len(kept) == len(rows):
        return jsonify(ok=False, error="Expense not found."), 404
    if not _accounting_save_expenses(kept):
        return jsonify(ok=False, error="That expense could not be removed."), 503
    audit(authmod.current_admin(), "money.expense.delete", eid, _ip())
    try:
        import google_sheets
        google_sheets.remove_expense_async(eid)
    except Exception:
        pass
    return jsonify(ok=True, money=_expense_repaint())


@api.post("/admin/money/cost")
@authmod.require_admin
@sec.require_csrf
def admin_money_set_cost():
    """Give one product (or one variant) its supplier cost, in NGN.

    This is the "Cost needed" fixer: saving a cost here immediately lets every
    past order of that product enter net profit, because the order snapshots
    fall back to the product's own cost when they have none.
    """
    data = request.get_json(silent=True) or {}
    pid = sec.clean(data.get("id") or data.get("productId"), 60)
    variant = sec.clean(data.get("variant"), 120, allow_newlines=False)
    cost = accounting_mod.validated_amount(data.get("costNgn"))
    if not pid:
        return jsonify(ok=False, error="A product id is required."), 400
    if cost is None or cost < 0:
        return jsonify(ok=False, error="Enter the supplier cost in naira."), 400
    product = next((row for row in catalog_mod.merged(include_hidden=True)
                    if str(row.get("id")) == pid), None)
    if not product:
        return jsonify(ok=False, error="That product was not found."), 404
    patch = dict(product)
    if variant:
        costs = dict(product.get("optionSupplierCost") or {})
        costs[variant] = int(cost)
        patch["optionSupplierCost"] = costs
        patch["optionSupplierCosts"] = costs
    else:
        patch["supplierCost"] = int(cost)
    saved, action, _mirrored = catalog_mod.upsert(patch, authmod.current_admin())
    if not saved:
        return jsonify(ok=False, error="That cost could not be saved."), 400
    audit(authmod.current_admin(), "money.cost.set",
          f"{pid}{'/' + variant if variant else ''} NGN {int(cost)}", _ip())
    period = profit_mod.normalize_period(sec.clean(
        (data or {}).get("period") or request.args.get("period"), 12))
    report = profit_mod.report(_money_orders(), _money_expenses(),
                               _money_batches(), period)
    return jsonify(ok=True, product=saved, money=report)


def _save_order_payload(oid, payload, *, status=None):
    """Persist an order payload (and optional status) to both stores."""
    now = _utcnow()
    payload["updatedAt"] = now
    payload["updatedBy"] = authmod.current_admin()
    if status:
        payload["status"] = status
        execute("UPDATE orders SET status=?, payload=?, updated_at=? WHERE id=?",
                (status, json.dumps(payload, ensure_ascii=False), now, oid))
        if Config.SUPABASE_ENABLED:
            try:
                from supabase_store import update_order as _sb_update_order
                _sb_update_order(oid, status=status, payload=payload)
            except Exception as exc:        # pragma: no cover - defensive
                print(f"[money] order mirror failed: {exc}")
    else:
        execute("UPDATE orders SET payload=?, updated_at=? WHERE id=?",
                (json.dumps(payload, ensure_ascii=False), now, oid))
        if Config.SUPABASE_ENABLED:
            try:
                from supabase_store import update_order as _sb_update_order
                _sb_update_order(oid, payload=payload)
            except Exception as exc:        # pragma: no cover - defensive
                print(f"[money] order mirror failed: {exc}")


def _load_order(oid):
    row = one("SELECT id, payload, status, total, currency, at, customer_name, "
              "phone FROM orders WHERE id=?", (oid,))
    if not row:
        return None, None
    try:
        payload = json.loads(row["payload"] or "{}")
    except (TypeError, ValueError):
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    return dict(row), payload


@api.post("/admin/orders/<oid>/refund")
@authmod.require_admin
@sec.require_csrf
def admin_order_refund(oid):
    """Record a refund INSIDE the order: amount, reason and date.

    It lands in the refund date's period. Past sales are never rewritten and the
    supplier cost stays unless the owner says the supplier refunded her or the
    item was never bought (``reverseCost``).
    """
    oid = sec.clean(oid, 24).upper()
    row, payload = _load_order(oid)
    if not row:
        return jsonify(ok=False, error="Order not found."), 404
    data = request.get_json(silent=True) or {}
    value = accounting_mod.validated_amount(data.get("amount"))
    reason = sec.clean(data.get("reason"), 200, allow_newlines=False)
    day = profit_mod._date(data.get("date")) or profit_mod._date(
        datetime.datetime.now(datetime.timezone.utc))
    if value is None or value <= 0:
        return jsonify(ok=False, error="Enter the amount you returned."), 400
    currency = accounting_mod.normalize_currency(
        data.get("currency")) or accounting_mod.normalize_currency(
            row.get("currency")) or "NGN"
    refunds = [item for item in (payload.get("refunds") or [])
               if isinstance(item, dict)]
    already = sum(accounting_mod.amount(item.get("amount")) for item in refunds)
    total = accounting_mod.amount(row.get("total") or payload.get("total"))
    if total and already + value > total:
        return jsonify(ok=False, error=(
            "That is more than the order is worth. Check the amount.")), 400
    refund = {
        "id": "RF-" + secrets.token_hex(3).upper(),
        "amount": value,
        "currency": currency,
        "at": day.isoformat(),
        "reason": reason,
        "reverseCost": bool(data.get("reverseCost")),
        "by": authmod.current_admin(),
        "createdAt": _utcnow(),
    }
    refunds.append(refund)
    payload["refunds"] = refunds
    payload.setdefault("paid", {"at": row.get("at"), "amount": total,
                                "currency": currency})
    _save_order_payload(oid, payload)
    audit(authmod.current_admin(), "order.refund",
          f"{oid} {currency} {value} reverseCost={refund['reverseCost']}", _ip())
    return jsonify(ok=True, refund=refund, order=payload), 201


@api.delete("/admin/orders/<oid>/refund/<rid>")
@authmod.require_admin
@sec.require_csrf
def admin_order_refund_delete(oid, rid):
    oid = sec.clean(oid, 24).upper()
    rid = sec.clean(rid, 40)
    row, payload = _load_order(oid)
    if not row:
        return jsonify(ok=False, error="Order not found."), 404
    refunds = [item for item in (payload.get("refunds") or [])
               if isinstance(item, dict)]
    kept = [item for item in refunds if str(item.get("id")) != rid]
    if len(kept) == len(refunds):
        return jsonify(ok=False, error="Refund not found."), 404
    payload["refunds"] = kept
    _save_order_payload(oid, payload)
    audit(authmod.current_admin(), "order.refund.delete", f"{oid} {rid}", _ip())
    return jsonify(ok=True, order=payload)


@api.post("/admin/orders/<oid>/cancel")
@authmod.require_admin
@sec.require_csrf
def admin_order_cancel(oid):
    """Cancel after payment. Only money actually returned is deducted.

    Whatever is still held stays in sales and is reported as "Refund due"
    until the owner records the refund.
    """
    oid = sec.clean(oid, 24).upper()
    row, payload = _load_order(oid)
    if not row:
        return jsonify(ok=False, error="Order not found."), 404
    data = request.get_json(silent=True) or {}
    reason = sec.clean(data.get("reason"), 200, allow_newlines=False)
    day = profit_mod._date(data.get("date")) or profit_mod._date(
        datetime.datetime.now(datetime.timezone.utc))
    refunded = accounting_mod.validated_amount(data.get("refunded"))
    refunded = refunded if refunded and refunded > 0 else 0
    total = accounting_mod.amount(row.get("total") or payload.get("total"))
    currency = accounting_mod.normalize_currency(
        payload.get("currency") or row.get("currency")) or "NGN"
    if refunded > total:
        return jsonify(ok=False, error=(
            "You cannot have returned more than the order total.")), 400
    payload["cancelled"] = {
        "at": day.isoformat(),
        "reason": reason,
        "refunded": refunded,
        "keepCost": bool(data.get("keepCost")),
        "currency": currency,
        "by": authmod.current_admin(),
    }
    payload.setdefault("paid", {"at": row.get("at"), "amount": total,
                                "currency": currency})
    _save_order_payload(oid, payload)
    still_held = max(0, accounting_mod.amount(payload["paid"].get("amount")) - refunded)
    audit(authmod.current_admin(), "order.cancel",
          f"{oid} refunded={refunded} held={still_held}", _ip())
    return jsonify(ok=True, order=payload, refundDue=still_held)


@api.post("/admin/orders/<oid>/paid")
@authmod.require_admin
@sec.require_csrf
def admin_order_paid(oid):
    """Mark the money as received (does not double-count a confirmed order)."""
    oid = sec.clean(oid, 24).upper()
    row, payload = _load_order(oid)
    if not row:
        return jsonify(ok=False, error="Order not found."), 404
    data = request.get_json(silent=True) or {}
    total = accounting_mod.amount(row.get("total") or payload.get("total"))
    value = accounting_mod.validated_amount(data.get("amount"))
    value = value if value and value > 0 else total
    day = profit_mod._date(data.get("date")) or profit_mod._date(
        datetime.datetime.now(datetime.timezone.utc))
    payload["paid"] = {
        "at": day.isoformat(),
        "amount": value,
        "currency": accounting_mod.normalize_currency(
            payload.get("currency") or row.get("currency")) or "NGN",
        "by": authmod.current_admin(),
    }
    _save_order_payload(oid, payload)
    audit(authmod.current_admin(), "order.paid", f"{oid} {value}", _ip())
    return jsonify(ok=True, order=payload)


@api.post("/admin/orders/<oid>/delivered")
@authmod.require_admin
@sec.require_csrf
def admin_order_delivered(oid):
    oid = sec.clean(oid, 24).upper()
    row, payload = _load_order(oid)
    if not row:
        return jsonify(ok=False, error="Order not found."), 404
    payload["delivered"] = {"at": profit_mod._date(
        (request.get_json(silent=True) or {}).get("date"))
        or profit_mod._date(datetime.datetime.now(datetime.timezone.utc)),
        "by": authmod.current_admin()}
    payload["delivered"]["at"] = payload["delivered"]["at"].isoformat()
    _save_order_payload(oid, payload)
    audit(authmod.current_admin(), "order.delivered", oid, _ip())
    return jsonify(ok=True, order=payload)


@api.post("/admin/orders/manual")
@authmod.require_admin
@sec.require_csrf
def admin_order_manual():
    """Take an order by voice or WhatsApp and record it like any other.

    Prices come from the catalogue unless the owner typed a negotiated unit
    price. Confirming here snapshots the supplier cost and the exchange rate the
    same way checkout does, so the order reaches Money and the Sheet identically.
    """
    data = request.get_json(silent=True) or {}
    customer_raw = data.get("customer") if isinstance(data.get("customer"), dict) else {}
    name = sec.clean(customer_raw.get("name") or data.get("name"), 200,
                     allow_newlines=False)
    phone = sec.clean(customer_raw.get("phone") or data.get("phone"), 40,
                      allow_newlines=False)
    if not name:
        return jsonify(ok=False, error="Enter the customer's name."), 400
    if not phone:
        return jsonify(ok=False, error="Enter the customer's phone number."), 400
    currency = accounting_mod.normalize_currency(data.get("currency")) or "NGN"
    raw_items = data.get("items") if isinstance(data.get("items"), list) else []
    if not raw_items:
        return jsonify(ok=False, error="Add at least one product."), 400
    products = {str(row.get("id")): row
                for row in catalog_mod.merged(include_hidden=True)}
    items, subtotal = [], 0
    for raw in raw_items[:50]:
        if not isinstance(raw, dict):
            continue
        pid = sec.clean(raw.get("id") or raw.get("productId"), 60)
        qty = sec.clean_int(raw.get("qty") or raw.get("quantity"), 1, 1, 999)
        product = products.get(pid)
        if not product:
            return jsonify(ok=False, error=f"Product {pid or '(blank)'} was not found."), 400
        base = accounting_mod.amount(product.get("priceNgn"))
        typed = accounting_mod.validated_amount(raw.get("price"))
        unit = typed if typed and typed > 0 else base
        if currency == "CFA":
            unit = typed if typed and typed > 0 else accounting_mod.supplier_cost_cfa(
                base, accounting_mod.current_exchange_rate())
        variant = sec.clean(raw.get("variant") or raw.get("color"), 120,
                            allow_newlines=False)
        line = {
            "id": pid,
            "name": str(product.get("name") or pid)[:160],
            "qty": qty,
            "price": int(unit) * int(qty),
            "unitPrice": int(unit),
            "color": variant,
            "image": catalog_mod.primary_image(product),
        }
        subtotal += line["price"]
        items.append(line)
    if not items:
        return jsonify(ok=False, error="Add at least one product."), 400
    delivery_fee = accounting_mod.validated_amount(data.get("deliveryFee"))
    delivery_fee = delivery_fee if delivery_fee and delivery_fee > 0 else 0
    total = subtotal + delivery_fee
    now = _utcnow()
    oid = "JA-" + secrets.token_hex(3).upper()
    confirm_now = bool(data.get("confirm"))
    payload = {
        "id": oid,
        "at": now,
        "status": "pending",
        "source": "admin",
        "channel": sec.clean(data.get("channel"), 24, allow_newlines=False) or "whatsapp",
        "currency": currency,
        "items": items,
        "subtotal": subtotal,
        "deliveryFee": delivery_fee,
        "discount": 0,
        "total": total,
        "payment": sec.clean(data.get("payment"), 30, allow_newlines=False) or "whatsapp",
        "note": sec.clean(data.get("note"), 300, allow_newlines=False),
        "customer": {
            "name": name,
            "phone": phone,
            "email": sec.clean_email(data.get("email") or ""),
            "city": sec.clean(customer_raw.get("city"), 120, allow_newlines=False),
            "zone": sec.clean(customer_raw.get("zone"), 120, allow_newlines=False),
            "address": sec.clean(customer_raw.get("address"), 300,
                                 allow_newlines=False),
            "country": sec.clean(customer_raw.get("country"), 80,
                                 allow_newlines=False) or "Nigeria",
        },
        "takenBy": authmod.current_admin(),
    }
    if confirm_now:
        payload["status"] = "confirmed"
        defaults = accounting_mod.saved_supplier_defaults(items)
        payload["accounting"] = accounting_mod.new_snapshot(
            subtotal, currency, accounting_mod.current_exchange_rate(), now,
            supplier_cost_ngn=defaults["costNgn"], supplier_qty=defaults["qty"],
            supplier_link=defaults["link"], discount=0,
            cost_source=accounting_mod.supplier_cost_source(items))
        payload["paid"] = {"at": now, "amount": total, "currency": currency}
    execute(
        "INSERT INTO orders (id, payload, email, customer_name, phone, country, city, zone, "
        "address, note, payment, proof_url, items_count, total, currency, source, status, at, updated_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (oid, json.dumps(payload, ensure_ascii=False),
         payload["customer"].get("email", ""), name, phone,
         payload["customer"].get("country", ""), payload["customer"].get("city", ""),
         payload["customer"].get("zone", ""), payload["customer"].get("address", ""),
         payload.get("note", ""), payload.get("payment", ""), None, len(items),
         total, currency, "admin", payload["status"], now, now))
    if Config.SUPABASE_ENABLED:
        try:
            from supabase_store import upsert_orders as _sb_upsert_orders
            _sb_upsert_orders([{
                "id": oid, "payload": payload, "status": payload["status"],
                "total": total, "currency": currency, "at": now,
                "customer_name": name, "phone": phone, "source": "admin",
            }])
        except Exception as exc:            # pragma: no cover - defensive
            print(f"[money] manual order mirror failed: {exc}")
    if confirm_now:
        try:
            _sync_order_stock(payload, "pending", "confirmed",
                              actor=authmod.current_admin())
            _invalidate_confirmed_sales_cache()
            _sheets_auto_sync_order(payload, oid)
        except Exception as exc:            # pragma: no cover - defensive
            print(f"[money] manual confirm follow-up failed: {exc}")
    audit(authmod.current_admin(), "order.manual",
          f"{oid} {currency} {total} {payload['status']} channel={payload['channel']}",
          _ip())
    return jsonify(ok=True, id=oid, order=payload), 201
