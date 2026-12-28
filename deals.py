"""Deals storage and the public catalogue bulk/percentage offer scan.

Campaign storage and admin countdown helpers remain available for existing
owner workflows. The public ``/deals`` payload is deliberately limited to
active catalogue bulk/percentage offers; seasonal decoration and season-linked
campaigns are retired.

Future campaign kinds (combo, BOGO, site-wide, flash sale/countdown) are
first-class in the Admin/data model - see ``CAMPAIGN_CAPABILITIES`` and
``PUBLIC_CAMPAIGN_TYPES`` - but none of them is public Deals content until
the owner deliberately promotes the kind. Configuring a campaign therefore
never adds an unrequested promo to the live storefront.
"""
from __future__ import annotations

import datetime
import json
import re
import uuid

from db import audit, execute, query

# The one durable key inside growth_settings. Kept in one place so the SQLite
# row and the Supabase mirror can never disagree about where campaigns live.
STORAGE_KEY = "deals_campaigns_json"

# The shop trades on Benin/Nigeria time (UTC+1, no DST). A "daily midnight
# window" is the OWNER's midnight, not the server's.
STORE_TZ = datetime.timezone(datetime.timedelta(hours=1))

CAMPAIGN_TYPES = {
    "flash_sale": "Flash Sale",
    "midnight_sale": "Midnight Sale",
    "site_wide": "Site-Wide Discount",
    "combo": "Combo Deals",
    "price_reduction": "Price Reduction / Tiered Bulk",
    "bogo": "Buy One, Get One",
    "coupon": "Discount Coupon",
    "custom": "Custom Typed Promo",
}

# ---------------------------------------------------------------------------
# Future-campaign extensibility contract (no new live promos)
# ---------------------------------------------------------------------------
# Every campaign kind the owner may configure later already has a declared
# capability shape here, so Admin, the storefront and checkout can grow into
# combo sales, BOGO, site-wide discounts and flash-sale countdowns WITHOUT a
# data-model change. ``countdownAllowed`` is DERIVED from COUNTDOWN_TYPES
# below (single source of truth, never duplicated by hand).
#
# Crucially, extensibility is not exposure: PUBLIC_CAMPAIGN_TYPES is empty,
# so ``public_payload`` serves ONLY the live catalogue bulk scan today and
# every campaign - live or draft - stays in the owner payload. Promoting a
# kind to the storefront later is the deliberate act of adding it to that
# one frozenset (plus its checkout/display pricing), never a side effect
# of merely saving a campaign in Admin.
CAMPAIGN_CAPABILITIES = {
    # kind: (scope, requires_products, requires_code, second_item_percent, tiers)
    "flash_sale": ("store", False, False, False, False),
    "midnight_sale": ("products-or-store", False, False, False, False),
    "site_wide": ("store", False, False, False, False),
    "combo": ("products", True, False, False, False),
    "price_reduction": ("products", False, False, False, True),
    "bogo": ("products", False, False, True, False),
    "coupon": ("code", False, True, False, False),
    "custom": ("products", False, False, False, False),
}

PUBLIC_CAMPAIGN_TYPES = frozenset()


def campaign_capabilities(kind):
    """The declarative capability shape for one campaign kind.

    Unknown/custom kinds get the permissive default (product-scoped, no
    code, no second-item rule) rather than raising: the owner may always
    invent a new promo wording, and it must save as ``custom``.
    """
    key = str(kind or "custom").strip().lower()
    scope, products, code, second, tiers = CAMPAIGN_CAPABILITIES.get(
        key, CAMPAIGN_CAPABILITIES["custom"])
    return {
        "scope": scope,
        "countdownAllowed": key in COUNTDOWN_TYPES,
        "requiresProducts": bool(products),
        "requiresCode": bool(code),
        "secondItemPercent": bool(second),
        "tiersAllowed": bool(tiers),
    }

# One-tap presets. The admin may always type any other occasion, which is
# stored verbatim as the campaign's ``occasion``.
OCCASION_PRESETS = (
    "New Year",
    "Valentine",
    "Gifting",
    "Easter",
    "Back to School",
    "Boyfriend Day",
    "Girlfriend Day",
    "Kids' Birthdays",
    "Midnight & Combo",
)

COUNTDOWN_MODES = ("off", "datetime", "midnight")

# The handful of campaign types a countdown may ever be attached to. Permanent
# Permanent bulk discounts are deliberately absent: a clock on a quantity
# discount is a lie.
COUNTDOWN_TYPES = ("flash_sale", "midnight_sale", "bogo")

# Schedule presets the admin can pick instead of typing two dates. "open"
# means no end date at all (the owner switches it off by hand).
DURATION_PRESETS = ("24h", "3d", "7d", "14d", "30d", "open")
DURATION_HOURS = {"24h": 24, "3d": 72, "7d": 168, "14d": 336, "30d": 720}

# The bulk catalogue is scanned, never hard-coded: any product carrying its own
# bulkQty + bulkPercent appears, with ITS threshold and percentage.
BULK_OVERRIDES_KEY = "deals_bulk_overrides_json"

# A campaign with no fields at all still renders as a well-formed card.
DEFAULTS = {
    "id": "",
    "title": "",
    "subtitle": "",
    "occasion": "",
    "type": "flash_sale",
    "customType": "",
    "badge": "",
    "description": "",
    "ctaLabel": "",
    "ctaHref": "shop.html",
    "image": "",
    "productIds": [],
    "percent": 0,
    "code": "",
    "tiers": [],
    "countdown": "off",
    "startsAt": "",
    "endsAt": "",
    "dailyStart": "00:00",
    "dailyEnd": "23:59",
    "active": True,
    # Draft/live is the admin-facing switch ("promos stay OFF until enabled").
    # A row posted without a status keeps its `active` value, so every campaign
    # saved before this field existed is untouched.
    "status": "",
    "duration": "open",
    "headline": "",
    "pitch": "",
    "showCountdown": False,
    "secondPercent": 0,
    "priority": 0,
    "createdAt": "",
    "updatedAt": "",
}

_MAX_TIERS = 12
_MAX_PRODUCTS = 60


# --------------------------------------------------------------------- helpers
def _utcnow():
    return datetime.datetime.now(datetime.timezone.utc)


def _iso(dt):
    return dt.astimezone(datetime.timezone.utc).replace(
        microsecond=0).isoformat().replace("+00:00", "Z")


def _parse_dt(raw):
    """Parse an ISO-8601 stamp (with or without a zone) into aware UTC.

    The admin form always posts UTC, but a hand-typed row (or a value saved
    before this module existed) may be naive; a naive stamp is read as store
    local time, which is what the person who typed it meant.
    """
    text = str(raw or "").strip()
    if not text:
        return None
    try:
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        parsed = datetime.datetime.fromisoformat(text)
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=STORE_TZ)
    return parsed.astimezone(datetime.timezone.utc)


def _slug(raw, fallback=""):
    text = re.sub(r"[^a-z0-9-]+", "-", str(raw or "").strip().lower())
    text = re.sub(r"-{2,}", "-", text).strip("-")
    return text[:64] or fallback


def _text(raw, limit=200):
    """One line of owner text: no tags, no control characters."""
    text = re.sub(r"<[^>]*>", " ", str(raw or ""))
    text = re.sub(r"[\x00-\x1f\x7f]+", " ", text)
    return re.sub(r"\s{2,}", " ", text).strip()[:limit]


def _int(raw, low=0, high=10 ** 9, default=0):
    try:
        value = int(float(str(raw).strip()))
    except (TypeError, ValueError):
        return default
    return max(low, min(high, value))


def _bool(raw, default=False):
    if raw is None:
        return default
    if isinstance(raw, bool):
        return raw
    return str(raw).strip().lower() in ("1", "true", "yes", "on")


def _hhmm(raw, fallback):
    match = re.match(r"^\s*(\d{1,2}):(\d{2})", str(raw or ""))
    if not match:
        return fallback
    hour, minute = int(match.group(1)), int(match.group(2))
    if hour > 23 or minute > 59:
        return fallback
    return f"{hour:02d}:{minute:02d}"


def _tiers(raw):
    """Normalise tiered bulk rows: [{qty: 15, percent: 10}, ...]."""
    out = []
    rows = raw
    if isinstance(rows, str):
        try:
            rows = json.loads(rows)
        except (TypeError, ValueError):
            rows = []
    if not isinstance(rows, list):
        return out
    for row in rows[:_MAX_TIERS]:
        if not isinstance(row, dict):
            continue
        qty = _int(row.get("qty", row.get("quantity", row.get("minQty"))), 1, 10 ** 6)
        percent = _int(row.get("percent", row.get("off", row.get("discount"))), 0, 90)
        if qty >= 2 and percent > 0:
            out.append({"qty": qty, "percent": percent})
    out.sort(key=lambda t: t["qty"])
    return out


def _ids(raw):
    rows = raw
    if isinstance(rows, str):
        rows = re.split(r"[,\s]+", rows)
    if not isinstance(rows, list):
        return []
    seen, out = set(), []
    for row in rows[:_MAX_PRODUCTS]:
        text = str(row or "").strip()
        if not text or text in seen:
            continue
        seen.add(text)
        out.append(text[:120])
    return out


# ------------------------------------------------------------------- normalize
def normalize_campaign(raw, existing=None):
    """Return the one canonical campaign shape (stored == served)."""
    data = dict(DEFAULTS)
    if existing:
        data.update({k: v for k, v in dict(existing).items() if k in DEFAULTS})
    source = raw if isinstance(raw, dict) else {}
    for key in DEFAULTS:
        if key in source and source[key] is not None:
            data[key] = source[key]

    now = _iso(_utcnow())
    campaign_id = _slug(source.get("id") or data.get("id"),
                        "deal-" + uuid.uuid4().hex[:8])
    kind = str(data.get("type") or "flash_sale").strip().lower()
    if kind not in CAMPAIGN_TYPES:
        # An unknown type is a CUSTOM promo rather than a rejected save: the
        # owner may be describing something the engine has no preset for.
        data["customType"] = data.get("customType") or _text(data.get("type"), 80)
        kind = "custom"
    countdown = str(data.get("countdown") or "off").strip().lower()
    if countdown not in COUNTDOWN_MODES:
        countdown = "off"
    status = str(data.get("status") or "").strip().lower()
    if status not in ("draft", "live"):
        status = ""
    # The saved switch is authoritative when posted; otherwise the legacy
    # `active` flag decides what the admin sees.
    active = _bool(data.get("active"), True)
    if status:
        active = status == "live"
    status = "live" if active else "draft"
    duration = str(data.get("duration") or "open").strip().lower()
    if duration not in DURATION_PRESETS:
        duration = "open"
    out = {
        "id": campaign_id,
        "title": _text(data.get("title"), 120) or CAMPAIGN_TYPES[kind],
        "subtitle": _text(data.get("subtitle"), 140),
        "occasion": _text(data.get("occasion"), 80),
        "type": kind,
        # Derived, never taken from the request: the capability shape is a
        # property of the KIND (see CAMPAIGN_CAPABILITIES), so a posted
        # "capabilities" object can never widen what a campaign may do.
        "capabilities": campaign_capabilities(kind),
        "customType": _text(data.get("customType"), 80) if kind == "custom" else "",
        "badge": _text(data.get("badge"), 40),
        "description": _text(data.get("description"), 600),
        "ctaLabel": _text(data.get("ctaLabel"), 40) or "Browse All Products",
        "ctaHref": _href(data.get("ctaHref")) or "shop.html",
        "image": _image(data.get("image")),
        "productIds": _ids(data.get("productIds")),
        "percent": _int(data.get("percent"), 0, 90),
        "code": re.sub(r"[^A-Za-z0-9_-]", "", str(data.get("code") or ""))[:32].upper(),
        "tiers": _tiers(data.get("tiers")),
        "countdown": countdown,
        "startsAt": _iso(_parse_dt(data.get("startsAt"))) if _parse_dt(data.get("startsAt")) else "",
        "endsAt": _iso(_parse_dt(data.get("endsAt"))) if _parse_dt(data.get("endsAt")) else "",
        "dailyStart": _hhmm(data.get("dailyStart"), "00:00"),
        "dailyEnd": _hhmm(data.get("dailyEnd"), "23:59"),
        "active": active,
        "status": status,
        "duration": duration,
        "headline": _text(data.get("headline"), 160),
        "pitch": _text(data.get("pitch"), 400),
        # Opt-in, and only ever honoured for an urgency campaign (see
        # campaign_state). Default OFF, so nothing sprints a clock by accident.
        "showCountdown": _bool(data.get("showCountdown"), False),
        "secondPercent": _int(data.get("secondPercent"), 0, 100),
        "priority": _int(data.get("priority"), -100, 100),
        "createdAt": str(data.get("createdAt") or now)[:40],
        "updatedAt": now,
    }
    for tier in out["tiers"]:
        tier["label"] = f"{tier['qty']}+ pcs → {tier['percent']}% off"
    out["typeLabel"] = (CAMPAIGN_TYPES[kind] if kind != "custom" else
                        (out["customType"] or "Custom Promo"))
    return out


def _href(raw):
    text = str(raw or "").strip()
    if not text:
        return ""
    if re.match(r"^(https?://|/|#)", text, re.I):
        return text[:400]
    if re.match(r"^[\w./-]+\.html(?:[?#].*)?$", text, re.I):
        return text[:400]
    return ""


def _image(raw):
    """A campaign photo: an absolute URL, a same-origin path, or blank.

    The card falls back to the first product's photo, so a blank value is a
    perfectly good answer - it is never a broken <img>.
    """
    text = str(raw or "").strip()
    if not text:
        return ""
    if re.match(r"^data:image/", text, re.I):
        return ""
    if re.match(r"^(https?://|/)", text, re.I):
        return text[:600]
    if re.match(r"^[\w./-]+\.(?:jpe?g|png|webp|avif|gif)(?:\?.*)?$", text, re.I):
        return text[:600]
    return ""


# --------------------------------------------------------------------- storage
def _read_rows():
    try:
        rows = query("SELECT value FROM growth_settings WHERE key = ?", (STORAGE_KEY,))
    except Exception:                        # a table that has not been created yet
        return []
    if not rows:
        return []
    raw = rows[0]["value"] if isinstance(rows[0], dict) else rows[0][0]
    try:
        decoded = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        return []
    return decoded if isinstance(decoded, list) else []


def list_campaigns():
    """Every stored campaign, normalised (newest priority first)."""
    out = []
    for row in _read_rows():
        if isinstance(row, dict):
            out.append(normalize_campaign(row, row))
    out.sort(key=lambda c: (-int(c.get("priority") or 0), c.get("createdAt") or ""))
    return out


def _persist(campaigns, actor=""):
    payload = json.dumps(list(campaigns), ensure_ascii=False, separators=(",", ":"))
    execute("INSERT INTO growth_settings (key, value) VALUES (?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (STORAGE_KEY, payload))
    try:
        from supabase_store import client
        c = client()
        if c is not None:
            c.table("growth_settings").upsert(
                [{"key": STORAGE_KEY, "value": payload}]).execute()
    except Exception as exc:                  # pragma: no cover - mirror only
        print(f"[supabase] deals mirror failed: {exc}")
    audit(actor or "admin", "deals.save", payload[:400], "")
    return True


def _duration_ends_at(raw):
    """Resolve a schedule preset into a real end date.

    Runs only on SAVE (never on read), so "24h" means 24 hours from the moment
    the owner saved it - reading the row later must not push the deadline
    forward. A typed end date always wins over the preset.
    """
    if not isinstance(raw, dict):
        return raw
    duration = str(raw.get("duration") or "").strip().lower()
    if duration not in DURATION_HOURS:
        return raw
    if str(raw.get("endsAt") or "").strip():
        return raw
    hours = DURATION_HOURS[duration]
    start = _parse_dt(raw.get("startsAt")) or _utcnow()
    patched = dict(raw)
    patched["endsAt"] = _iso(start + datetime.timedelta(hours=hours))
    return patched


def save_campaign(raw, actor=""):
    """Insert or update one campaign. Returns the stored campaign."""
    raw = _duration_ends_at(raw)
    campaigns = list_campaigns()
    existing = None
    wanted = _slug((raw or {}).get("id") if isinstance(raw, dict) else "", "")
    if wanted:
        existing = next((c for c in campaigns if c["id"] == wanted), None)
    campaign = normalize_campaign(raw or {}, existing)
    replaced = False
    for index, row in enumerate(campaigns):
        if row["id"] == campaign["id"]:
            campaigns[index] = campaign
            replaced = True
            break
    if not replaced:
        campaigns.append(campaign)
    _persist(campaigns, actor)
    return campaign


def delete_campaign(campaign_id, actor=""):
    """Remove one campaign. True when a row was actually removed."""
    target = _slug(campaign_id)
    campaigns = list_campaigns()
    kept = [c for c in campaigns if c["id"] != target]
    if len(kept) == len(campaigns):
        return False
    _persist(kept, actor)
    return True


# ------------------------------------------------------------- countdown logic
def _daily_window(campaign, now):
    """(start, end) datetimes for the campaign's daily window around `now`."""
    local = now.astimezone(STORE_TZ)
    def at(hm, day):
        hour, minute = (int(x) for x in hm.split(":"))
        return datetime.datetime.combine(day, datetime.time(hour, minute), STORE_TZ)
    start = at(campaign["dailyStart"], local.date())
    end = at(campaign["dailyEnd"], local.date())
    if end <= start:                       # a window that wraps past midnight
        if local < end:
            start -= datetime.timedelta(days=1)
        else:
            end += datetime.timedelta(days=1)
    return start, end


def campaign_state(campaign, now=None):
    """Where a campaign sits right now: live, upcoming, outside its window.

    Returns the served state dict, including the countdown target (so the
    storefront's clock and the server agree to the second).
    """
    now = now or _utcnow()
    starts = _parse_dt(campaign.get("startsAt"))
    ends = _parse_dt(campaign.get("endsAt"))
    enabled = _bool(campaign.get("active"), True)
    # Draft is authoritative: a campaign the owner has not switched ON is never
    # live, even if a stale `active` flag from an older row says otherwise.
    if str(campaign.get("status") or "").strip().lower() == "draft":
        enabled = False
    live = enabled
    phase = "live" if enabled else "paused"
    if live and starts and now < starts:
        live, phase = False, "upcoming"
    if live and ends and now > ends:
        live, phase = False, "ended"

    countdown_target = None
    countdown_end = None
    if campaign.get("countdown") == "midnight":
        window_start, window_end = _daily_window(campaign, now)
        countdown_target = window_end
        if live and not (window_start <= now <= window_end):
            live, phase = False, "outside-window"
        countdown_end = window_end
    elif campaign.get("countdown") == "datetime":
        target = ends or starts
        countdown_target = target
        countdown_end = ends

    seconds = 0
    if countdown_target is not None:
        seconds = max(0, int((countdown_target - now).total_seconds()))

    # The clock is OPT-IN and belongs only to an urgency campaign. Bulk
    # discounts, coupon codes and combos never get one: a countdown on a
    # permanent quantity discount is a false deadline. The
    # engine still reports the configured target (so the admin can see it),
    # and `show` is the single switch the storefront obeys.
    show = (bool(_bool(campaign.get("showCountdown"), False))
            and str(campaign.get("type") or "") in COUNTDOWN_TYPES
            and campaign.get("countdown") in ("datetime", "midnight")
            and countdown_target is not None)
    return {
        "live": bool(live),
        "phase": phase,
        "countdown": {
            "mode": campaign.get("countdown") or "off",
            "show": bool(show),
            "target": _iso(countdown_target) if countdown_target else "",
            "endsAt": _iso(countdown_end) if countdown_end else "",
            # The math stays honest even when the badge is off (the admin
            # list reads it); `show` is what the storefront obeys, so a draft
            # or a non-urgency campaign never renders a clock.
            "secondsLeft": seconds,
            "dailyStart": campaign.get("dailyStart", "00:00"),
            "dailyEnd": campaign.get("dailyEnd", "23:59"),
        },
    }


def live_campaigns(now=None):
    """The campaigns the storefront may show as running, best first."""
    now = now or _utcnow()
    out = []
    for campaign in list_campaigns():
        state = campaign_state(campaign, now)
        if not state["live"]:
            continue
        out.append({**campaign, "state": state})
    out.sort(key=lambda c: (-int(c.get("priority") or 0), c.get("endsAt") or "9999"))
    return out


# ------------------------------------------------------------------ public view
EMPTY_COPY = "Thank you for shopping with us — no active discounts right now"


# --------------------------------------------------- auto-scanned bulk discounts
def _read_json_key(key):
    try:
        rows = query("SELECT value FROM growth_settings WHERE key = ?", (key,))
    except Exception:
        return []
    if not rows:
        return []
    raw = rows[0]["value"] if isinstance(rows[0], dict) else rows[0][0]
    try:
        decoded = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        return []
    return decoded if isinstance(decoded, dict) else []


def _write_json_key(key, value, actor=""):
    payload = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    execute("INSERT INTO growth_settings (key, value) VALUES (?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, payload))
    try:
        from supabase_store import client
        c = client()
        if c is not None:
            c.table("growth_settings").upsert([{"key": key, "value": payload}]).execute()
    except Exception as exc:                  # pragma: no cover - mirror only
        print(f"[supabase] {key} mirror failed: {exc}")
    if actor:
        audit(actor, "deals.bulk.override", payload[:400], "")
    return value


def bulk_overrides():
    """Admin overrides for the auto-scanned bulk list: {product_id: {...}}.

    Auto-discovery stays the default; an override can PIN a product to the top
    of the section, EXCLUDE it from the /deals listing (the discount itself
    still applies at checkout), or give it the owner's own label. Stored in the
    existing key/value table like every other growth setting - no migration.
    """
    out = {}
    for pid, row in (_read_json_key(BULK_OVERRIDES_KEY) or {}).items():
        if not isinstance(row, dict):
            continue
        out[str(pid)[:120]] = {
            "pinned": _bool(row.get("pinned"), False),
            "excluded": _bool(row.get("excluded"), False),
            "label": _text(row.get("label"), 80),
        }
    return out


def save_bulk_override(product_id, patch, actor=""):
    """Merge one product's override. Passing all-false/blank clears it."""
    pid = str(product_id or "").strip()[:120]
    if not pid:
        raise ValueError("a product id is required")
    current = bulk_overrides()
    row = current.get(pid, {"pinned": False, "excluded": False, "label": ""})
    if isinstance(patch, dict):
        if "pinned" in patch:
            row["pinned"] = _bool(patch.get("pinned"), False)
        if "excluded" in patch:
            row["excluded"] = _bool(patch.get("excluded"), False)
        if "label" in patch:
            row["label"] = _text(patch.get("label"), 80)
    if not (row["pinned"] or row["excluded"] or row["label"]):
        current.pop(pid, None)
    else:
        current[pid] = row
    _write_json_key(BULK_OVERRIDES_KEY, current, actor)
    return {"id": pid, **row}


def scan_bulk_discounts(products, limit=None):
    """EVERY product already carrying its own tiered/bulk discount.

    This is a live scan of the catalogue, not a hard-coded threshold: a product
    configured 10+/10% and another 15+/10% both appear, each labelled with its
    own rule. Variant-level rows are honoured too - a product whose variants
    carry `bulkQty`/`bulkPercent` (some suppliers price per size) contributes
    one row per variant, identified by `variant`.
    """
    overrides = bulk_overrides()
    rows = []
    for product in products or []:
        if not isinstance(product, dict):
            continue
        if str(product.get("online")) in ("False", "0") or product.get("hidden"):
            continue
        pid = str(product.get("id") or "").strip()
        if not pid:
            continue
        label_override = (overrides.get(pid) or {}).get("label") or ""
        if (overrides.get(pid) or {}).get("excluded"):
            continue

        def add(qty, percent, variant="", name=""):
            try:
                qty_i, pct_i = int(qty or 0), int(percent or 0)
            except (TypeError, ValueError):
                return
            if qty_i < 2 or pct_i <= 0:
                return
            # The catalogue's rule is EXCLUSIVE - "order more than bulkQty"
            # (catalog.bulk_discount_for), so the first quantity that actually
            # earns the discount is bulkQty + 1. The shelf states that honest
            # number rather than promising a discount one piece early: a
            # shopper who reads "11+ pcs" and adds eleven is charged the
            # discount, which is the whole point of the label.
            min_qty = qty_i + 1
            auto = f"{min_qty}+ pcs → {pct_i}% off"
            rows.append({
                "id": pid,
                "variant": str(variant or ""),
                "name": str(name or product.get("name") or "")[:120],
                "qty": qty_i,
                "minQty": min_qty,
                "percent": pct_i,
                "autoLabel": auto,
                "label": label_override or auto,
                "customLabel": bool(label_override),
                "pinned": bool((overrides.get(pid) or {}).get("pinned")),
            })

        add(product.get("bulkQty") or product.get("bulk_qty"),
            product.get("bulkPercent") or product.get("bulk_percent"),
            "", product.get("name") or "")
        # per-variant tiers, when the catalogue carries them
        variants = product.get("variants") or product.get("optionsStock") or []
        if isinstance(variants, list):
            for variant in variants:
                if not isinstance(variant, dict):
                    continue
                add(variant.get("bulkQty") or variant.get("bulk_qty"),
                    variant.get("bulkPercent") or variant.get("bulk_percent"),
                    variant.get("label") or variant.get("name") or variant.get("color") or "",
                    product.get("name") or "")

    rows.sort(key=lambda r: (0 if r["pinned"] else 1, r["qty"], -r["percent"], r["name"]))
    return rows[:limit] if limit else rows


def public_payload(products=None, now=None):
    """Return only active catalogue bulk/percentage offers for shoppers."""
    bulk_rows = scan_bulk_discounts(products)
    return {
        "ok": True,
        "activeCount": len(bulk_rows),
        # Compatibility field for older consumers; campaigns are not public
        # Deals content after the storefront narrowing. The kind list is
        # part of the contract too: it stays empty until the owner
        # deliberately promotes a configured kind (PUBLIC_CAMPAIGN_TYPES),
        # so saving a combo/BOGO/site-wide/flash campaign in Admin can
        # never put an unrequested promo on the live storefront.
        "campaigns": [],
        "publicCampaignTypes": sorted(PUBLIC_CAMPAIGN_TYPES),
        "empty": {
            "title": "No active discounts",
            "message": EMPTY_COPY,
            "ctaLabel": "Browse All Products",
            "ctaHref": "shop.html",
        },
        "bulk": {
            "heading": "Bulk Discounts",
            "autoCount": len(bulk_rows),
            "items": bulk_rows,
        },
    }


def admin_payload(products=None):
    """Return owner campaigns/presets plus the catalogue bulk controls."""
    now = _utcnow()
    rows = []
    for campaign in list_campaigns():
        state = campaign_state(campaign, now)
        rows.append({**campaign, "state": state})
    base = public_payload(products, now)
    return {
        "ok": True,
        "campaigns": rows,
        "presets": {
            "types": [{"id": k, "label": v,
                       "capabilities": campaign_capabilities(k)}
                      for k, v in CAMPAIGN_TYPES.items()],
            "occasions": list(OCCASION_PRESETS),
            "countdownModes": list(COUNTDOWN_MODES),
            "countdownTypes": list(COUNTDOWN_TYPES),
            "durations": list(DURATION_PRESETS),
        },
        "emptyCopy": EMPTY_COPY,
        "bulk": base["bulk"],
        "bulkOverrides": bulk_overrides(),
    }
