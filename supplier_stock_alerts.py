"""Supplier stock CHANGE alerts — the owner's real-time supplier watchdog.

What this closes
----------------
``supplier_alerts`` already tells the owner when a supplier item is low or out,
and ``supplier_status`` is the diagnostic badge in Admin. Neither records a
*change history*, and neither can say "the supplier had 12, now it has 3" or
"the sold-out variant is back". This module is that history:

* every watchdog reading (per product and per variant) is compared with the
  last supplier quantity recorded for that exact product+variant;
* three transitions create one alert each:

    ``out_of_stock``   a positive supplier quantity became 0 / sold out
    ``reduced``        the supplier quantity dropped (including a first
                       reading below the low-stock threshold)
    ``back_in_stock``  a 0 / sold-out item became available again

* each alert stores the timestamp, product title, variant, old vs new supplier
  quantity, the supplier URL and ``unread`` / ``resolved`` status;
* alerts are written to Supabase's ``supplier_stock_alerts`` table (the
  production source of truth) and mirrored into the local SQLite table plus a
  ``growth_settings`` JSON row. The mirror is what keeps the Admin screen and
  the email queue working during a deploy, before the SQL migration has been
  applied, or when PostgREST briefly rejects the table;
* pending alerts are emailed to the owner inbox (``ADMIN_EMAIL``, default
  jaurustore@gmail.com... see ``mailer._shop_inbox``) in one immediate batch.

The watchdog remains ALERT-ONLY: nothing here writes a product row or a shop
stock number. Every public function is fail-soft; an alert problem must never
break a watchdog run, a scheduler tick, or the Admin dashboard.

Run the tests with::

    python3 -m pytest tests/test_supplier_stock_alerts_watchdog.py -q
"""
from __future__ import annotations

import datetime
import json
import os
import secrets
import threading

CHANGE_TYPES = ("out_of_stock", "reduced", "back_in_stock")
STATUSES = ("unread", "resolved")
STATUS_UNREAD = "unread"
STATUS_RESOLVED = "resolved"

MAX_EVENTS = 500          # bound on the growth_settings/table window we read
MAX_STATE_ENTRIES = 2000  # bounded per product+variant baseline
MAX_EMAIL_ROWS = 100      # one email never carries more lines than this

# A state save + the matching event insert must be atomic within one process:
# a full-catalogue sweep runs several product workers, and two of them reading
# and rewriting the same ledger would lose one product's baseline.
_STATE_LOCK = threading.RLock()
_EMAIL_LOCK = threading.Lock()

_TABLE_READY = None
_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS supplier_stock_alerts ("
    "  id TEXT PRIMARY KEY, product_id TEXT NOT NULL, product_name TEXT,"
    "  sku TEXT, variant TEXT, variant_key TEXT, change_type TEXT NOT NULL,"
    "  old_stock INTEGER, new_stock INTEGER, supplier_url TEXT,"
    "  status TEXT NOT NULL DEFAULT 'unread', created_at TEXT NOT NULL,"
    "  emailed_at TEXT, resolved_at TEXT, resolved_by TEXT"
    ")"
)
_STATE_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS supplier_watch_readings ("
    "  key TEXT PRIMARY KEY, product_id TEXT NOT NULL, variant_key TEXT,"
    "  qty INTEGER NOT NULL, checked_at TEXT, product_name TEXT,"
    "  supplier_url TEXT"
    ")"
)
_EVENT_FIELDS = ("id", "product_id", "product_name", "sku", "variant",
                 "variant_key", "change_type", "old_stock", "new_stock",
                 "supplier_url", "status", "created_at", "emailed_at",
                 "resolved_at", "resolved_by")


# --------------------------------------------------------------------- config
def enabled():
    """True unless the owner explicitly switches the change alerts off."""
    raw = str(os.environ.get("SUPPLIER_STOCK_ALERTS_ENABLED", "1") or "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def low_stock_threshold():
    """Supplier units below this count as a low-stock mention.

    The owner's directive says "under 5 units"; ``SUPPLIER_STOCK_ALERT_LOW_
    THRESHOLD`` overrides it without touching the older supplier badge's
    threshold (``SUPPLIER_LOW_STOCK_THRESHOLD``).
    """
    raw = os.environ.get("SUPPLIER_STOCK_ALERT_LOW_THRESHOLD", "")
    if str(raw).strip() == "":
        return 5
    try:
        return max(0, min(10 ** 6, int(float(raw))))
    except (TypeError, ValueError):
        return 5


def _now(now=None):
    moment = now or datetime.datetime.utcnow()
    return moment.isoformat(timespec="seconds") + "Z"


def _key(product_id, variant_key):
    return f"{str(product_id or '').strip()}::{str(variant_key or '').strip()}"


def _qty(value):
    try:
        return max(0, int(float(value)))
    except (TypeError, ValueError, OverflowError):
        return None


def change_label(change_type):
    return {"out_of_stock": "Went Out of Stock",
            "reduced": "Stock Reduced",
            "back_in_stock": "Back in Stock"}.get(str(change_type or ""), "Supplier Changed")


# ---------------------------------------------------------------- transitions
def transition_for(old_qty, new_qty, first=False, threshold=None):
    """The change type for one baseline→reading pair, or ``""`` for no news.

    ``old_qty is None`` means no baseline was recorded for this exact
    product+variant. A first reading of 0 (sold out) or a first reading below
    the low-stock threshold is still worth telling the owner about; a healthy
    first reading only establishes the baseline.
    """
    new = _qty(new_qty)
    if new is None:
        return ""
    if old_qty is None or first:
        if new <= 0:
            return "out_of_stock"
        if new < (low_stock_threshold() if threshold is None else int(threshold)):
            return "reduced"
        return ""
    old = _qty(old_qty)
    if old is None:
        return ""
    if old > 0 and new <= 0:
        return "out_of_stock"
    if old <= 0 and new > 0:
        return "back_in_stock"
    if old > 0 and new > 0 and new < old:
        return "reduced"
    return ""


def _empty_state():
    return {"version": 1, "entries": {}}


def _normalise_state(raw):
    if not isinstance(raw, dict):
        return _empty_state()
    entries = raw.get("entries")
    if not isinstance(entries, dict):
        return _empty_state()
    clean = {}
    for key, entry in entries.items():
        if not isinstance(entry, dict):
            continue
        qty = _qty(entry.get("qty"))
        if qty is None:
            continue
        product_id = str(entry.get("product_id") or "").strip()
        if not product_id:
            product_id = str(key).split("::", 1)[0]
        clean[str(key)] = {
            "product_id": product_id,
            "variant_key": str(entry.get("variant_key") or ""),
            "qty": qty,
            "checked_at": str(entry.get("checked_at") or ""),
            "product_name": str(entry.get("product_name") or "")[:240],
            "supplier_url": str(entry.get("supplier_url") or "")[:1000],
        }
    return {"version": 1, "entries": clean}


def _event(product_id, product_name, sku, variant, variant_key,
           change_type, old_stock, new_stock, supplier_url, stamp):
    return {
        "id": "ssa_" + secrets.token_hex(10),
        "product_id": str(product_id or "").strip(),
        "product_name": str(product_name or "")[:240],
        "sku": str(sku or "")[:80],
        "variant": str(variant or "")[:160],
        "variant_key": str(variant_key or "")[:160],
        "change_type": change_type,
        "old_stock": old_stock,
        "new_stock": new_stock,
        "supplier_url": str(supplier_url or "")[:1000],
        "status": STATUS_UNREAD,
        "created_at": stamp,
        "emailed_at": "",
        "resolved_at": "",
        "resolved_by": "",
    }


def apply_readings(state, observations, now=None):
    """Fold readings into the baseline ledger; return ``(state, events)``.

    Pure: no I/O, no globals. Each observation is one confident supplier
    reading::

        {product_id, product_name, sku, variant, variant_key,
         supplier_qty, flagged, supplier_url}

    A bare availability flag (``flagged``) carries no printable quantity, so it
    can neither establish a baseline nor fake a transition.
    """
    out = _normalise_state(state)
    entries = out["entries"]
    stamp = _now(now)
    events = []
    threshold = low_stock_threshold()
    for obs in observations or []:
        if not isinstance(obs, dict):
            continue
        pid = str(obs.get("product_id") or "").strip()
        if not pid:
            continue
        if obs.get("flagged"):
            continue
        new_qty = _qty(obs.get("supplier_qty"))
        if new_qty is None:
            continue
        variant_key = str(obs.get("variant_key") or obs.get("option") or "").strip()
        key = _key(pid, variant_key)
        previous = entries.get(key)
        old_qty = previous.get("qty") if isinstance(previous, dict) else None
        change = transition_for(old_qty, new_qty,
                                first=previous is None, threshold=threshold)
        if change:
            events.append(_event(
                pid, obs.get("product_name"), obs.get("sku"),
                obs.get("variant") or variant_key, variant_key, change,
                old_qty, new_qty, obs.get("supplier_url"), stamp))
        entries[key] = {
            "product_id": pid,
            "variant_key": variant_key[:160],
            "qty": new_qty,
            "checked_at": stamp,
            "product_name": str(obs.get("product_name") or "")[:240],
            "supplier_url": str(obs.get("supplier_url") or "")[:1000],
        }
    if len(entries) > MAX_STATE_ENTRIES:
        keep = sorted(entries.items(),
                      key=lambda item: str(item[1].get("checked_at") or ""),
                      reverse=True)[:MAX_STATE_ENTRIES]
        out["entries"] = dict(keep)
    return out, events


# ------------------------------------------------------------------- storage
def _ensure_tables():
    global _TABLE_READY
    if _TABLE_READY:
        return True
    ok = True
    try:
        from db import execute
        execute(_SCHEMA)
        execute(_STATE_SCHEMA)
        execute("CREATE INDEX IF NOT EXISTS idx_supplier_stock_alerts_status "
                "ON supplier_stock_alerts(status, change_type, created_at)")
        execute("CREATE INDEX IF NOT EXISTS idx_supplier_stock_alerts_product "
                "ON supplier_stock_alerts(product_id, created_at)")
        _TABLE_READY = True
    except Exception as exc:                     # pragma: no cover - defensive
        print(f"[supplier-alerts] local tables unavailable: {exc}")
        ok = False
    return ok


def _row_to_alert(row):
    """One DB row (SQLite, PostgREST or mirror) in the Admin's camelCase shape."""
    row = dict(row or {})

    def pick(camel, snake=""):
        value = row.get(camel)
        if value in (None, "") and snake:
            value = row.get(snake)
        return value
    old_stock = _qty(pick("oldStock", "old_stock"))
    new_stock = _qty(pick("newStock", "new_stock"))
    change_type = str(pick("changeType", "change_type") or "")
    return {
        "id": str(pick("id", "alert_id") or ""),
        "productId": str(pick("productId", "product_id") or ""),
        "productName": str(pick("productName", "product_name") or ""),
        "sku": str(pick("sku") or ""),
        "variant": str(pick("variant") or pick("variantKey", "variant_key") or ""),
        "variantKey": str(pick("variantKey", "variant_key") or ""),
        "changeType": change_type,
        "changeLabel": change_label(change_type),
        "oldStock": old_stock,
        "newStock": new_stock,
        "supplierUrl": str(pick("supplierUrl", "supplier_url") or ""),
        "status": str(pick("status") or STATUS_UNREAD),
        "createdAt": str(pick("createdAt", "created_at") or ""),
        "emailedAt": str(pick("emailedAt", "emailed_at") or ""),
        "resolvedAt": str(pick("resolvedAt", "resolved_at") or ""),
        "resolvedBy": str(pick("resolvedBy", "resolved_by") or ""),
    }


def _remote():
    try:
        import supabase_store
        return supabase_store
    except Exception:
        return None


def _load_state_sqlite():
    if not _ensure_tables():
        return None
    try:
        from db import query
        rows = query("SELECT * FROM supplier_watch_readings")
    except Exception as exc:                    # pragma: no cover - defensive
        print(f"[supplier-alerts] reading ledger unavailable: {exc}")
        return None
    entries = {}
    for row in rows or []:
        entry = dict(row)
        entries[str(entry.get("key") or "")] = {
            "product_id": str(entry.get("product_id") or ""),
            "variant_key": str(entry.get("variant_key") or ""),
            "qty": _qty(entry.get("qty")) or 0,
            "checked_at": str(entry.get("checked_at") or ""),
            "product_name": str(entry.get("product_name") or ""),
            "supplier_url": str(entry.get("supplier_url") or ""),
        }
    return _normalise_state({"entries": entries})


def _load_state():
    """The baseline ledger. ``None`` means "could not read" (never "empty")."""
    remote = None
    store = _remote()
    if store is not None:
        try:
            remote = store.load_supplier_watch_state()
        except Exception:
            remote = None
    if isinstance(remote, dict) and remote.get("entries"):
        return _normalise_state(remote)
    local = _load_state_sqlite()
    if local is not None and local.get("entries"):
        return local
    if isinstance(remote, dict):
        return _normalise_state(remote)
    if local is not None:
        return local
    return None


def _save_state_sqlite(state):
    if not _ensure_tables():
        return False
    try:
        from db import execute
        entries = (state or {}).get("entries") or {}
        # Replace the window in one transaction-ish pass; the ledger is bounded
        # (MAX_STATE_ENTRIES), so this stays cheap.
        execute("DELETE FROM supplier_watch_readings")
        for key, entry in entries.items():
            execute(
                "INSERT OR REPLACE INTO supplier_watch_readings "
                "(key, product_id, variant_key, qty, checked_at, product_name, supplier_url) "
                "VALUES (?,?,?,?,?,?,?)",
                (str(key), str(entry.get("product_id") or ""),
                 str(entry.get("variant_key") or ""), int(entry.get("qty") or 0),
                 str(entry.get("checked_at") or ""),
                 str(entry.get("product_name") or ""),
                 str(entry.get("supplier_url") or "")))
        return True
    except Exception as exc:                    # pragma: no cover - defensive
        print(f"[supplier-alerts] reading ledger save skipped: {exc}")
        return False


def _save_state(state):
    local_ok = _save_state_sqlite(state)
    remote_ok = False
    store = _remote()
    if store is not None:
        try:
            remote_ok = bool(store.save_supplier_watch_state(state))
        except Exception:
            remote_ok = False
    return bool(local_ok or remote_ok)


def _insert_sqlite(events):
    if not events:
        return True
    if not _ensure_tables():
        return False
    try:
        from db import execute
        for event in events:
            execute(
                "INSERT OR REPLACE INTO supplier_stock_alerts ("
                + ",".join(_EVENT_FIELDS) + ") VALUES ("
                + ",".join("?" for _ in _EVENT_FIELDS) + ")",
                tuple(event.get(field) for field in _EVENT_FIELDS))
        return True
    except Exception as exc:                    # pragma: no cover - defensive
        print(f"[supplier-alerts] local event insert skipped: {exc}")
        return False


def _insert_events(events):
    local_ok = _insert_sqlite(events)
    remote_ok = False
    store = _remote()
    if store is not None:
        try:
            remote_ok = bool(store.insert_supplier_stock_alerts(events))
        except Exception:
            remote_ok = False
    return bool(local_ok or remote_ok)


def record_readings(observations, now=None):
    """Compare readings with the last recorded state, store any changes.

    Returns ``{"recorded": n, "alerts": n, "events": [...], "skipped": reason}``.
    Never raises. An unreadable ledger returns ``skipped`` rather than treating
    every item as new (which would re-alert the whole catalog after an outage).
    """
    if not enabled():
        return {"recorded": 0, "alerts": 0, "events": [], "skipped": "disabled"}
    readings = [o for o in (observations or []) if isinstance(o, dict)]
    if not readings:
        return {"recorded": 0, "alerts": 0, "events": []}
    with _STATE_LOCK:
        state = _load_state()
        if state is None:
            return {"recorded": 0, "alerts": 0, "events": [],
                    "skipped": "state-unavailable"}
        updated, events = apply_readings(state, readings, now=now)
        if events:
            _insert_events(events)
        _save_state(updated)
        return {"recorded": len(readings), "alerts": len(events),
                "events": events}


# --------------------------------------------------------------- query layer
def _read_events_sqlite(limit=MAX_EVENTS):
    if not _ensure_tables():
        return None
    try:
        from db import query
        rows = query("SELECT * FROM supplier_stock_alerts "
                     "ORDER BY created_at DESC LIMIT ?", (int(limit),))
        return [_row_to_alert(row) for row in rows or []]
    except Exception as exc:                    # pragma: no cover - defensive
        print(f"[supplier-alerts] local event read skipped: {exc}")
        return None


def _remote_events(status="", change_type="", limit=MAX_EVENTS, offset=0):
    store = _remote()
    if store is None:
        return None
    try:
        return store.list_supplier_stock_alerts(
            status=status, change_type=change_type, limit=limit, offset=offset)
    except Exception:
        return None


def _filter(events, change_type="all", status="all"):
    change_type = str(change_type or "all")
    status = str(status or "all")
    out = []
    for event in events or []:
        if not isinstance(event, dict):
            continue
        if change_type not in ("", "all") and event.get("changeType") != change_type:
            continue
        if status not in ("", "all") and event.get("status") != status:
            continue
        out.append(event)
    return out


def all_events(limit=MAX_EVENTS):
    """Every known event, newest first, merged across the durable stores.

    The Supabase table is canonical, but the growth_settings mirror and SQLite
    copy are read too so an alert recorded before the SQL migration is never
    invisible in Admin. Returns None only when no store could be read.
    """
    store = _remote()
    remote = None
    if store is not None:
        try:
            remote = store.list_supplier_stock_alerts(limit=limit)
        except Exception:
            remote = None
    mirror = None
    if store is not None:
        try:
            mirror = store.load_supplier_stock_alert_events()
        except Exception:
            mirror = None
    local = _read_events_sqlite(limit)
    if remote is None and mirror is None and local is None:
        return None
    merged = {}
    for source in (local or [], mirror or [], remote or []):
        for event in source:
            alert = _row_to_alert(event)
            if alert.get("id"):
                merged[str(alert["id"])] = alert
    events = sorted(merged.values(), key=lambda e: str(e.get("createdAt") or ""),
                    reverse=True)
    return events[:max(1, int(limit or MAX_EVENTS))]


def list_alerts(change_type="all", status="all", limit=100, offset=0):
    """Alerts for the Admin screen, filtered and newest first.

    ``change_type`` is one of the three stored types (or ``all``). ``status`` is
    ``unread``, ``resolved`` or ``all``. Returns None when no store is readable.
    """
    limit = max(1, min(MAX_EVENTS, int(limit or 100)))
    offset = max(0, int(offset or 0))
    # A filtered remote/SQLite read keeps the window cheap; the merge is over
    # the already-bounded result set.
    remote = _remote_events(status=status if status not in ("", "all") else "",
                            change_type=change_type if change_type not in ("", "all") else "",
                            limit=limit + offset)
    local = _read_events_sqlite(MAX_EVENTS)
    mirror = None
    store = _remote()
    if store is not None:
        try:
            mirror = store.load_supplier_stock_alert_events()
        except Exception:
            mirror = None
    if remote is None and local is None and mirror is None:
        return None
    merged = {}
    for source in (local or [], mirror or [], remote or []):
        for event in source:
            alert = _row_to_alert(event)
            if alert.get("id"):
                merged[str(alert["id"])] = alert
    events = _filter(sorted(merged.values(),
                            key=lambda e: str(e.get("createdAt") or ""),
                            reverse=True), change_type, status)
    return events[offset:offset + limit]


def counts():
    """Exact unread counts for the dashboard banner and nav badge."""
    events = all_events(MAX_EVENTS) or []
    unread = [e for e in events if e.get("status") != STATUS_RESOLVED]
    out = sum(1 for e in unread if e.get("changeType") == "out_of_stock")
    reduced = sum(1 for e in unread if e.get("changeType") == "reduced")
    back = sum(1 for e in unread if e.get("changeType") == "back_in_stock")
    return {
        "unread": len(unread),
        "outOfStock": out,
        "reduced": reduced,
        "backInStock": back,
        "resolved": sum(1 for e in events if e.get("status") == STATUS_RESOLVED),
        "total": len(events),
    }


def pending_email(limit=MAX_EMAIL_ROWS):
    events = all_events(MAX_EVENTS) or []
    pending = [e for e in events
               if e.get("status") != STATUS_RESOLVED and not e.get("emailedAt")]
    return pending[:max(1, int(limit or MAX_EMAIL_ROWS))]


def _mark_emailed(ids, at):
    ids = [str(i) for i in (ids or []) if i]
    if not ids:
        return False
    local_ok = False
    if _ensure_tables():
        try:
            from db import execute
            for alert_id in ids:
                execute("UPDATE supplier_stock_alerts SET emailed_at=? WHERE id=?",
                        (at, alert_id))
            local_ok = True
        except Exception as exc:                # pragma: no cover - defensive
            print(f"[supplier-alerts] local emailed stamp skipped: {exc}")
    remote_ok = False
    store = _remote()
    if store is not None:
        try:
            remote_ok = bool(store.mark_supplier_stock_alerts_emailed(ids, at))
        except Exception:
            remote_ok = False
    return bool(local_ok or remote_ok)


def resolve(alert_id, resolved_by=""):
    """Mark one alert resolved. Returns ``{"resolved": 1}`` or a skip reason."""
    alert_id = str(alert_id or "").strip()
    if not alert_id:
        return {"resolved": 0, "skipped": "no-id"}
    stamp = _now()
    by = str(resolved_by or "")[:240]
    local_ok = False
    if _ensure_tables():
        try:
            from db import execute
            execute("UPDATE supplier_stock_alerts SET status=?, resolved_at=?, "
                    "resolved_by=? WHERE id=?",
                    (STATUS_RESOLVED, stamp, by, alert_id))
            local_ok = True
        except Exception as exc:                # pragma: no cover - defensive
            print(f"[supplier-alerts] local resolve skipped: {exc}")
    remote_ok = False
    store = _remote()
    if store is not None:
        try:
            remote_ok = bool(store.resolve_supplier_stock_alert(alert_id, by, stamp))
        except Exception:
            remote_ok = False
    if local_ok or remote_ok:
        return {"resolved": 1, "at": stamp}
    return {"resolved": 0, "skipped": "storage-unavailable"}


# ---------------------------------------------------------------------- email
def send_pending_email(send=None, now=None, limit=MAX_EMAIL_ROWS):
    """Email every pending supplier CHANGE in one immediate batch. Never raises.

    The owner asked for "as soon as any change is detected", not a daily
    digest. The watchdog runner and the Render scheduler both call this; a
    process-level lock keeps one process from double-sending, and an entry is
    marked emailed only after the provider accepts the message (so a transport
    outage retries on the next tick).
    """
    if not enabled():
        return {"sent": False, "count": 0, "pending": 0, "detail": "disabled"}
    if not _EMAIL_LOCK.acquire(blocking=False):
        return {"sent": False, "count": 0, "pending": 0, "detail": "another send is running"}
    try:
        alerts = pending_email(limit)
        if not alerts:
            return {"sent": False, "count": 0, "pending": 0, "detail": "nothing pending"}
        if send is None:
            import mailer
            send = mailer.send_supplier_stock_change_alert
        ok, detail = send(alerts)
        if ok:
            _mark_emailed([a.get("id") for a in alerts], _now(now))
        remaining = pending_email(limit)
        return {"sent": bool(ok), "count": len(alerts) if ok else 0,
                "pending": 0 if ok else len(remaining),
                "detail": str(detail or "")[:300]}
    except Exception as exc:                    # pragma: no cover - defensive
        return {"sent": False, "count": 0, "pending": 0,
                "detail": f"{type(exc).__name__}: {exc}"[:300]}
    finally:
        _EMAIL_LOCK.release()


def storage_ready():
    """True when at least one durable event store can be reached."""
    events = all_events(1)
    return events is not None


def summary():
    """Small JSON-able status block for the Admin header / API health."""
    store = _remote()
    return {
        "enabled": enabled(),
        "lowThreshold": low_stock_threshold(),
        "counts": counts(),
        "supabase": bool(store is not None and getattr(store, "enabled", lambda: False)()),
        "pendingEmail": len(pending_email(MAX_EMAIL_ROWS)),
    }
