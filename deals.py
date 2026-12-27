"""The flexible Deals engine: any occasion, any deal type, owner-configured.

The storefront's /deals page is a *presentation* of whatever campaigns the
owner has running; nothing about an occasion is hard-coded in the browser.
This module owns the whole contract:

  * the campaign types the engine understands (flash sale, midnight sale,
    combo, price reduction / tiered bulk, BOGO, coupon, custom typed promo),
  * the occasion presets the admin can pick with one tap - plus free text,
    so "Boyfriend Day" or a shop's own invention never needs a release,
  * the optional ON/OFF countdown (a fixed date/time, or a repeating daily
    midnight window),
  * storage, which is the existing durable key/value table
    (``growth_settings``, mirrored to Supabase) under one JSON key. No new
    table means no production migration for the owner to run: the same row
    the flash sale already uses carries the campaign list.

A campaign is stored exactly as the admin form posts it (normalised, so the
stored shape and the served shape can never drift), and ``public_payload``
is the only thing the storefront sees. An inactive/expired campaign is never
served as live; the /deals page then shows its warm empty state plus a
compact fallback shelf drawn from the shop's own bulk tiers and gift picks.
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
    "combo": "Combo Deals",
    "price_reduction": "Price Reduction / Tiered Bulk",
    "bogo": "Buy One, Get One",
    "coupon": "Discount Coupon",
    "custom": "Custom Typed Promo",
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
    "Season's Greetings",
)

COUNTDOWN_MODES = ("off", "datetime", "midnight")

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

    out = {
        "id": campaign_id,
        "title": _text(data.get("title"), 120) or CAMPAIGN_TYPES[kind],
        "subtitle": _text(data.get("subtitle"), 140),
        "occasion": _text(data.get("occasion"), 80),
        "type": kind,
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
        "active": _bool(data.get("active"), True),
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


def save_campaign(raw, actor=""):
    """Insert or update one campaign. Returns the stored campaign."""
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

    return {
        "live": bool(live),
        "phase": phase,
        "countdown": {
            "mode": campaign.get("countdown") or "off",
            "target": _iso(countdown_target) if countdown_target else "",
            "endsAt": _iso(countdown_end) if countdown_end else "",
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
EMPTY_COPY = "Thank you for shopping with us — no active deals right now"


def _bulk_shelf(products, limit=8):
    """Products the owner already gave a real tiered/bulk discount.

    This is the compact fallback shelf: it is drawn from live stock and the
    product's OWN bulkQty/bulkPercent, so it can never advertise a deal the
    shop does not actually honour.
    """
    out = []
    for product in products or []:
        try:
            qty = int(product.get("bulkQty") or 0)
            percent = int(product.get("bulkPercent") or 0)
        except (TypeError, ValueError):
            continue
        if qty < 2 or percent <= 0:
            continue
        if str(product.get("online")) in ("False", "0") or product.get("hidden"):
            continue
        out.append({
            "id": str(product.get("id") or ""),
            "qty": qty,
            "percent": percent,
            "label": f"{qty}+ pcs → {percent}% off",
        })
        if len(out) >= limit:
            break
    return out


def _gift_shelf(products, limit=8):
    """Seasonal gift picks: bestsellers, then featured, then the newest rows."""
    ranked = []
    for product in products or []:
        if str(product.get("online")) in ("False", "0") or product.get("hidden"):
            continue
        badge = str(product.get("badge") or "").lower()
        score = 3 if badge == "bestseller" else 2 if product.get("featured") else 1
        ranked.append((score, str(product.get("id") or "")))
    ranked.sort(key=lambda row: -row[0])
    return [pid for score, pid in ranked if pid][:limit]


def public_payload(products=None, now=None):
    """Everything /deals needs in one answer, including the empty state."""
    campaigns = live_campaigns(now)
    campaigns = [{
        "id": c["id"],
        "title": c["title"],
        "subtitle": c["subtitle"],
        "occasion": c["occasion"],
        "type": c["type"],
        "typeLabel": c["typeLabel"],
        "customType": c["customType"],
        "badge": c["badge"],
        "description": c["description"],
        "ctaLabel": c["ctaLabel"],
        "ctaHref": c["ctaHref"],
        "image": c["image"],
        "productIds": c["productIds"],
        "percent": c["percent"],
        "code": c["code"],
        "tiers": c["tiers"],
        "countdown": c["state"]["countdown"],
        "startsAt": c["startsAt"],
        "endsAt": c["endsAt"],
    } for c in campaigns]
    return {
        "ok": True,
        "activeCount": len(campaigns),
        "campaigns": campaigns,
        "empty": {
            "title": "Gift a little joy",
            "message": EMPTY_COPY,
            "ctaLabel": "Browse All Products",
            "ctaHref": "shop.html",
        },
        "fallback": {
            "bulk": _bulk_shelf(products),
            "gifts": _gift_shelf(products),
        },
        "presets": {
            "types": [{"id": k, "label": v} for k, v in CAMPAIGN_TYPES.items()],
            "occasions": list(OCCASION_PRESETS),
            "countdownModes": list(COUNTDOWN_MODES),
        },
    }


def admin_payload(products=None):
    """Every campaign (live or not) plus the presets the composer offers."""
    now = _utcnow()
    rows = []
    for campaign in list_campaigns():
        state = campaign_state(campaign, now)
        rows.append({**campaign, "state": state})
    base = public_payload(products, now)
    return {
        "ok": True,
        "campaigns": rows,
        "presets": base["presets"],
        "emptyCopy": EMPTY_COPY,
    }
