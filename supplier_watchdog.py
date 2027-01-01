"""Supplier stock watchdog.

The admin can attach one supplier URL to a product that has several Jaura
variants (Colour, Size, Scent, Flavour, ...). This module fetches that supplier
page in small batches, extracts whatever variant availability the page exposes
(JSON-LD/product JSON/data attributes/plain HTML), and records it as a
diagnostic ``supplier_status`` only.

Owner rule (this session, superseding every mirroring rule below): the
watchdog NEVER changes the shop's own inventory. A supplier running low
or out queues an email alert to the owner (see ``supplier_alerts``), who
reviews Supplier Alerts in Admin and updates shop stock by hand. The
buffering helpers remain only as the arithmetic the status derivation
was built on; no shop ``stock``/``optionStock`` write leaves this module.

Production runs it from .github/workflows/supplier-watchdog.yml (every 20
minutes, plus a 02:00 deep audit), not from the Render web process.

Design goals:
  * no Render worker/service and no supplier fetches on the web CPU;
  * one URL fetched once per tick even when it feeds many variants;
  * bounded memory/network use (small batches, byte cap, short timeout);
  * fuzzy alias matching ("Dark Brown" supplier == "Chocolate" Jaura,
    "Lime" == "Lemon");
  * isolated updates: a supplier's sold-out Red never zeros Blue.

The scraper is intentionally generic and conservative. If a page cannot be
parsed with confidence, it records an admin-visible warning and leaves stock as
it was rather than guessing.
"""
from __future__ import annotations

import datetime
import html
import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, Iterable, List, Optional, Tuple

import catalog as catalog_mod

DEFAULT_BATCH_SIZE = 2
DEFAULT_LINKS_PER_TICK = 2
MAX_BYTES = 700_000
FETCH_TIMEOUT = 8
CACHE_TTL_SECONDS = 20 * 60
USER_AGENT = "jaurastore-supplier-watchdog/1.0 (+https://jaurastore.com.ng)"

# ---------------------------------------------------------------- stock rules
# Owner rule (2026-10-19, superseding the 2026-10-05 1:1 rule): high supplier
# stock is published with a 20%-40% safety buffer, because a supplier page can
# claim 50 units while a few are damaged, reserved or already sold in another
# channel. The buffer is a PERCENTAGE of the supplier quantity, clamped to the
# owner's 20-40% band (default 30%): a supplier 50 therefore shows 35, inside
# the owner's "50 -> 30-35" example. The buffer is applied only to genuinely
# high stock; a small count (1-9) is mirrored exactly, so a supplier with one
# unit is never rounded down to "out of stock". Supplier 0 / Sold Out always
# becomes 0 immediately.
#
# Pages that only print "In stock" (a flag, not a count) carry no number to
# buffer: they keep the shop's existing shelf and, when that shelf is empty,
# open SUPPLIER_IN_STOCK_UNITS units so multi-unit orders go through. The
# database still re-checks the real quantity atomically at checkout, so a
# wrong guess can never oversell silently - it surfaces to the admin as an
# out-of-stock line instead.
SUPPLIER_IN_STOCK_UNITS = max(1, int(os.environ.get("SUPPLIER_IN_STOCK_UNITS", "10") or 10))
DEFAULT_SAFETY_BUFFER_PERCENT = 30
MIN_SAFETY_BUFFER_PERCENT = 20
MAX_SAFETY_BUFFER_PERCENT = 40
# Below this supplier count the buffer would hide too much of a small shelf
# (25% of 4 is 1 unit, and rounding could turn a real 1 into 0). The owner's
# directive targets "high supplier stock", so small counts stay exact.
SUPPLIER_BUFFER_MIN_QTY = max(1, int(os.environ.get("SUPPLIER_BUFFER_MIN_QTY", "10") or 10))

# Supplier URLs, not products, are the unit of cooldown. At most two unique
# links are selected per scheduler tick (normally five minutes apart); each
# link then waits an hour before it can be fetched again. The cache is an
# additional guard for shared links used by multiple products.
_last_checked: Dict[str, float] = {}
_url_cache: Dict[str, Tuple[float, str]] = {}
# A full-catalogue sweep fetches many supplier pages in parallel. The lock
# protects the shared cache; the in-flight map ensures two workers asking for
# the same URL trigger ONE request while the others wait for its result.
_url_lock = threading.Lock()
_url_inflight: Dict[str, threading.Event] = {}
_price_lock = threading.RLock()
_sweep_lock = threading.Lock()
_sweep_state: Dict[str, Any] = {
    "running": False,
    "startedAt": "",
    "finishedAt": "",
    "last": {},
    "error": "",
}
_last_summary: Dict[str, Any] = {
    "at": "",
    "checked": 0,
    "links": 0,
    "updated": 0,
    "warnings": 0,
    "lastError": "",
}


# The per-URL cooldown lives in memory during a normal Render process. The
# GitHub Actions live-update job is a fresh process every 20 minutes, so it
# must carry "which URL did we last look at" between runs or it would fetch the
# same first two links forever. The state file is opt-in (SUPPLIER_WATCHDOG_STATE)
# and stores only URL -> epoch seconds; supplier URLs are never printed.
SUPPLIER_STATE_VERSION = 1


def _state_path(path: Optional[str] = None) -> str:
    raw = path if path is not None else os.environ.get("SUPPLIER_WATCHDOG_STATE", "")
    return str(raw or "").strip()


def load_state(path: Optional[str] = None) -> bool:
    """Restore the per-URL cooldown from a JSON file. Never raises."""
    target = _state_path(path)
    if not target:
        return False
    try:
        with open(target, encoding="utf-8") as fh:
            data = json.load(fh)
        checked = data.get("lastChecked") if isinstance(data, dict) else None
        if not isinstance(checked, dict):
            return False
        restored = {}
        for url, value in checked.items():
            url = _clean_url(url)
            if not url:
                continue
            try:
                epoch = float(value)
            except (TypeError, ValueError):
                continue
            if epoch > 0:
                restored[url] = epoch
        _last_checked.update(restored)
        return bool(restored)
    except Exception:
        return False


def save_state(path: Optional[str] = None) -> bool:
    """Persist the per-URL cooldown for the next Actions run. Never raises."""
    target = _state_path(path)
    if not target:
        return False
    try:
        parent = os.path.dirname(os.path.abspath(target))
        if parent:
            os.makedirs(parent, exist_ok=True)
        now_ts = time.time()
        # Drop entries that can no longer influence any sane cooldown (30 days)
        # so the cache cannot grow without bound when links are retired.
        kept = {url: ts for url, ts in _last_checked.items()
                if url and now_ts - float(ts or 0) < 30 * 24 * 60 * 60}
        payload = {"version": SUPPLIER_STATE_VERSION,
                   "savedAt": _now(), "lastChecked": kept}
        tmp = target + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, target)
        return True
    except Exception:
        return False

_WORD_RE = re.compile(r"[a-z0-9]+")
_URL_RE = re.compile(r"^https?://", re.I)

# Canonical colour/flavour families. Matching is symmetric inside a family, so
# supplier "Dark Brown" maps to Jaura "Chocolate" and supplier "Lime" maps to
# Jaura "Lemon" without the owner needing to enter duplicate names.
_ALIAS_GROUPS = [
    ("black", "jet black", "matte black", "onyx"),
    ("white", "ivory", "cream", "off white", "off-white"),
    ("brown", "dark brown", "light brown", "chocolate", "coffee", "mocha", "cocoa", "tan", "camel"),
    ("beige", "nude", "skin", "khaki", "champagne"),
    ("red", "wine", "burgundy", "maroon", "ruby"),
    ("pink", "rose", "rosy", "blush", "fuchsia", "hot pink"),
    ("purple", "violet", "lavender", "lilac"),
    ("blue", "navy", "royal blue", "sky blue", "aqua", "teal", "turquoise"),
    ("green", "olive", "mint", "emerald"),
    ("yellow", "lemon", "lime", "gold", "mustard"),
    ("orange", "peach", "coral"),
    ("grey", "gray", "silver", "ash"),
    ("clear", "transparent"),
]
_ALIAS_BY_FOLD: Dict[str, set] = {}
for _group in _ALIAS_GROUPS:
    folded = {"".join(_WORD_RE.findall(x.lower())) for x in _group}
    for _name in folded:
        _ALIAS_BY_FOLD.setdefault(_name, set()).update(folded)

_OUT_TERMS = (
    "out of stock", "sold out", "unavailable", "currently unavailable",
    "not available", "no stock", "stock: 0", "quantity: 0", "disabled",
)
_IN_TERMS = (
    "in stock", "available", "add to cart", "buy now", "quantity available",
    "qty available", "available now",
)
_AVAILABILITY_OUT = ("outofstock", "soldout", "discontinued", "preorder")
_AVAILABILITY_IN = ("instock", "in stock", "available", "limitedavailability")


def _now() -> str:
    return datetime.datetime.utcnow().isoformat(timespec="seconds") + "Z"


def enabled() -> bool:
    raw = os.environ.get("SUPPLIER_WATCHDOG_ENABLED", os.environ.get("SUPPLIER_WATCHDOG", "1"))
    return str(raw).strip().lower() not in ("0", "false", "no", "off")


def summary() -> Dict[str, Any]:
    return dict(_last_summary)


def _clean_url(value: Any) -> str:
    raw = str(value or "").strip()
    if not raw or not _URL_RE.search(raw):
        return ""
    return raw[:1000]


def _urls_from_value(value: Any) -> List[str]:
    values = value if isinstance(value, (list, tuple)) else [value]
    urls: List[str] = []
    for item in values:
        url = _clean_url(item)
        if url and url not in urls:
            urls.append(url)
    return urls


def main_supplier_urls(product: Dict[str, Any]) -> List[str]:
    """The product-level supplier URL(s), separate from per-option links."""
    urls: List[str] = []
    for key in ("supplierSku", "supplierUrl", "supplier_url", "supplierURL", "supplier_sku"):
        for url in _urls_from_value((product or {}).get(key)):
            if url not in urls:
                urls.append(url)
    return urls


def _option_supplier_mapping(product: Dict[str, Any]) -> Dict[str, Any]:
    p = product or {}
    raw = (p.get("optionSupplierSku") or p.get("option_supplier_sku")
           or p.get("optionSupplierUrls") or p.get("option_supplier_urls")
           or p.get("variantSupplierUrls") or p.get("variant_supplier_urls") or {})
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except (TypeError, ValueError):
            return {}
    return raw if isinstance(raw, dict) else {}


def option_supplier_urls_for(product: Dict[str, Any], stock_key: Any) -> List[str]:
    """Return URLs explicitly assigned to one live option/variant.

    Admin fields normally use ``"Colour: Black"`` keys; older saves may use
    just ``"Black"`` or the exact optionStock key. Matching is normalized so
    harmless punctuation/case differences do not make an override disappear,
    while a different option title cannot steal another option's URL.
    """
    key = str(stock_key or "").strip()
    if not key:
        return []
    key_folded = fold(key)
    exact = {key_folded} if key_folded else set()
    value_aliases = {fold(option_value_only(key))} if fold(option_value_only(key)) else set()
    options = (product or {}).get("options")
    if isinstance(options, list):
        for option in options[:20]:
            if not isinstance(option, dict):
                continue
            title = str(option.get("title") or "Option").strip() or "Option"
            values = option.get("values") if isinstance(option.get("values"), list) else []
            for value in values[:200]:
                value_text = str(value or "").strip()
                if not value_text:
                    continue
                value_folded = fold(value_text)
                full_folded = fold(f"{title}: {value_text}")
                if key_folded in (value_folded, full_folded):
                    exact.add(full_folded)
                    value_aliases.add(value_folded)
    urls: List[str] = []
    for map_key, raw_urls in _option_supplier_mapping(product).items():
        normalized = fold(map_key)
        # Full option keys require an exact title+value match. A plain value
        # key is accepted for backwards-compatible maps and maps to the
        # currently tracked stock key only.
        if normalized not in exact and normalized not in value_aliases:
            continue
        for url in _urls_from_value(raw_urls):
            if url not in urls:
                urls.append(url)
    return urls


def product_supplier_urls(product: Dict[str, Any]) -> List[str]:
    """All configured supplier URLs (product-level first) for scheduling."""
    urls = main_supplier_urls(product)
    for value in _option_supplier_mapping(product).values():
        for url in _urls_from_value(value):
            if url not in urls:
                urls.append(url)
    return urls


def variant_labels(product: Dict[str, Any]) -> List[str]:
    """Variant values Jaura sells independently for this product."""
    labels: List[str] = []
    seen = set()
    opts = product.get("options") if isinstance(product, dict) else []
    if isinstance(opts, list):
        for opt in opts[:8]:
            if not isinstance(opt, dict):
                continue
            title = str(opt.get("title") or "Option").strip() or "Option"
            values = opt.get("values") if isinstance(opt.get("values"), list) else []
            for value in values[:80]:
                label = str(value or "").strip()
                if not label:
                    continue
                # First option values are the keys currently used by optionStock;
                # full "Colour: Red" labels are also accepted by the matcher.
                candidates = [label, f"{title}: {label}"]
                for cand in candidates:
                    folded = fold(cand)
                    if folded and folded not in seen:
                        seen.add(folded)
                        labels.append(cand)
    for value in product.get("colors") or []:
        label = str(value or "").strip()
        folded = fold(label)
        if label and folded and folded not in seen:
            seen.add(folded)
            labels.append(label)
    # optionStock is not the option definition: it can contain keys left by an
    # older import or by a removed variant. Never turn those stale keys back
    # into labels the watchdog is allowed to update.
    return labels


def fold(value: Any) -> str:
    return "".join(_WORD_RE.findall(str(value or "").lower()))


def _tokens(value: Any) -> set:
    text = str(value or "").lower()
    if ":" in text:
        text = text.split(":", 1)[1]
    return set(_WORD_RE.findall(text))


def aliases(value: Any) -> set:
    f = fold(value)
    out = {f} if f else set()
    out.update(_ALIAS_BY_FOLD.get(f, set()))
    for token in _tokens(value):
        tf = fold(token)
        out.add(tf)
        out.update(_ALIAS_BY_FOLD.get(tf, set()))
    return {x for x in out if x}


def option_value_only(label: Any) -> str:
    text = str(label or "").strip()
    if ":" in text:
        return text.split(":", 1)[1].strip()
    return text


def match_score(jaura_label: str, supplier_label: str) -> int:
    j, s = option_value_only(jaura_label), option_value_only(supplier_label)
    jf, sf = fold(j), fold(s)
    if not jf or not sf:
        return 0
    if jf == sf:
        return 100
    ja, sa = aliases(j), aliases(s)
    if ja & sa:
        return 90
    jt, st = _tokens(j), _tokens(s)
    if jt and st and (jt <= st or st <= jt):
        return 80
    if jf in sf or sf in jf:
        return 70
    overlap = jt & st
    if overlap:
        return min(65, 30 + len(overlap) * 10)
    return 0


def _availability_from_value(value: Any) -> Optional[int]:
    """Return 0/qty when a parsed field clearly describes stock."""
    return _availability_reading(value)[0]


def _availability_reading(value: Any) -> Tuple[Optional[int], bool]:
    """``(units, flagged)`` for one parsed availability field.

    ``flagged`` is True when the page confirmed availability but printed no
    count at all ("In stock", ``available: true``). The caller must not treat
    that as the number 1: it is the difference between "the supplier has at
    least one" and "the supplier has exactly one", and reading it as 1 is what
    hard-capped the storefront at a single unit.
    """
    if isinstance(value, bool):
        return (1, True) if value else (0, False)
    if isinstance(value, (int, float)):
        return max(0, int(value)), False
    text = str(value or "").strip().lower()
    if not text:
        return None, False
    compact = re.sub(r"[^a-z0-9]+", "", text)
    if any(term.replace(" ", "") in compact for term in _AVAILABILITY_OUT):
        return 0, False
    if any(term in text for term in _OUT_TERMS):
        return 0, False
    # Explicit quantities win over generic availability words.
    m = re.search(r"(?:stock|qty|quantity|inventory)[^0-9]{0,16}(\d{1,7})", text)
    if m:
        return max(0, int(m.group(1))), False
    if any(term.replace(" ", "") in compact for term in _AVAILABILITY_IN):
        return 1, True
    if any(term in text for term in _IN_TERMS):
        return 1, True
    return None, False


def _label_from_dict(row: Dict[str, Any]) -> str:
    bits: List[str] = []
    for key in ("name", "title", "label", "variant", "option", "option1", "option2", "option3",
                "color", "colour", "flavor", "flavour", "size", "value"):
        value = row.get(key)
        if isinstance(value, str) and value.strip():
            bits.append(value.strip())
    opts = row.get("options") or row.get("attributes")
    if isinstance(opts, dict):
        for value in opts.values():
            if isinstance(value, str) and value.strip():
                bits.append(value.strip())
    elif isinstance(opts, list):
        for item in opts[:6]:
            if isinstance(item, str) and item.strip():
                bits.append(item.strip())
            elif isinstance(item, dict):
                value = item.get("value") or item.get("name") or item.get("label")
                if isinstance(value, str) and value.strip():
                    bits.append(value.strip())
    seen, out = set(), []
    for bit in bits:
        f = fold(bit)
        if f and f not in seen:
            seen.add(f)
            out.append(bit)
    return " · ".join(out)


def _stock_from_dict(row: Dict[str, Any]) -> Optional[int]:
    for key in ("quantity", "qty", "stock", "inventory", "inventory_quantity",
                "quantityAvailable", "available_quantity", "stock_quantity"):
        if key in row:
            qty = _availability_from_value(row.get(key))
            if qty is not None:
                return qty
    for key in ("available", "isAvailable", "inStock", "in_stock", "soldOut",
                "sold_out", "disabled", "availability", "stockStatus", "stock_status"):
        if key not in row:
            continue
        value = row.get(key)
        if key in ("soldOut", "sold_out", "disabled") and isinstance(value, bool):
            return 0 if value else 1
        qty = _availability_from_value(value)
        if qty is not None:
            return qty
    offers = row.get("offers")
    if isinstance(offers, dict):
        return _stock_from_dict(offers)
    if isinstance(offers, list):
        for offer in offers:
            if isinstance(offer, dict):
                qty = _stock_from_dict(offer)
                if qty is not None:
                    return qty
    return None


def _stock_flag_from_dict(row: Dict[str, Any]) -> bool:
    """True when the dict's stock reading is a bare availability signal.

    Mirrors ``_stock_from_dict`` field for field, so the flag always describes
    the value that actually produced the quantity.
    """
    for key in ("quantity", "qty", "stock", "inventory", "inventory_quantity",
                "quantityAvailable", "available_quantity", "stock_quantity"):
        if key in row:
            return _availability_reading(row.get(key))[1]
    for key in ("available", "isAvailable", "inStock", "in_stock", "soldOut",
                "sold_out", "disabled", "availability", "stockStatus", "stock_status"):
        if key not in row:
            continue
        value = row.get(key)
        if key in ("soldOut", "sold_out", "disabled") and isinstance(value, bool):
            return True
        return _availability_reading(value)[1]
    offers = row.get("offers")
    if isinstance(offers, dict):
        return _stock_flag_from_dict(offers)
    if isinstance(offers, list):
        for offer in offers:
            if isinstance(offer, dict):
                flag = _stock_flag_from_dict(offer)
                if flag is not None:
                    return flag
    return True


# ------------------------------------------------------------------ prices
# The watchdog never rewrites the shop's own retail price: a supplier page's
# price is a COST signal, not the shop's margin. What it does is watch the
# supplier's price per variant and raise an admin-visible warning the moment
# it rises, so the owner can reprice deliberately.
_PRICE_KEYS = ("price", "priceAmount", "price_amount", "amount", "unitPrice",
               "unit_price", "priceNGN", "priceNgn", "sellingPrice")


def parse_price(value: Any) -> Optional[float]:
    """A confident positive number out of a price field, or None.

    Handles plain numbers, "1234.50", "₦12,500", "$12.99", "12 500 FCFA" and
    JSON-LD {"amount": "...", "currency": "..."} objects."""
    if isinstance(value, dict):
        value = value.get("amount", value.get("value"))
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return round(float(value), 2) if value > 0 else None
    text = str(value).strip()
    if not text:
        return None
    # Reject ranges ("$10 - $20") and per-unit noise ("$10 / kg").
    if "/" in text:
        text = text.split("/", 1)[0].strip()
    m = re.search(r"(\d[\d\s.,]*\.\d{1,2}|\d[\d\s.,]{0,11})", text)
    if not m:
        return None
    # A minus directly before the number (a discount / refund amount) is
    # never a price to watch: "-3", "₦ -1,200", "− 4.00".
    before = text[:m.start()].rstrip(" \u00a0$₦£€")
    if before.endswith(("-", "−", "–")):
        return None
    if not m:
        return None
    raw = m.group(1).strip().replace(" ", "")
    # "1,234.50" -> 1234.50 ; "12.500" (EU) -> 12.5 only when unambiguous
    if re.fullmatch(r"\d{1,3}(,\d{3})+(\.\d{1,2})?", raw):
        raw = raw.replace(",", "")
    elif re.fullmatch(r"\d+\.\d{2}", raw):
        pass
    else:
        raw = raw.replace(",", "").replace(".", "")
    try:
        n = round(float(raw), 2)
    except ValueError:
        return None
    return n if n > 0 else None


def _price_from_dict(row: Dict[str, Any]) -> Optional[float]:
    """The row's own selling price (never the strike-through compare-at)."""
    for key in _PRICE_KEYS:
        if key in row:
            price = parse_price(row.get(key))
            if price is not None:
                return price
    offers = row.get("offers")
    if isinstance(offers, dict):
        for key in _PRICE_KEYS:
            if key in offers:
                price = parse_price(offers.get(key))
                if price is not None:
                    return price
    if isinstance(offers, list):
        for offer in offers:
            if isinstance(offer, dict):
                price = _price_from_dict(offer)
                if price is not None:
                    return price
    return None


def product_page_price(text: str) -> Optional[float]:
    """The supplier page's product-level price (JSON-LD offers / product JSON).

    Used for variant-free products and as a fallback signal; variant products
    prefer the per-variant price carried on their matched rows."""
    for blob in _json_blobs(text or ""):
        found = _product_price_in_json(blob, 0)
        if found is not None:
            return found
    m = re.search(r'itemprop=["\']price["\'][^>]*content=["\']([\d.,]+)["\']',
                  text or "", flags=re.I)
    if m:
        return parse_price(m.group(1))
    m = re.search(r'"price"\s*:\s*"?([\d.,]+)"?', text or "", flags=re.I)
    if m:
        return parse_price(m.group(1))
    return None


def _product_price_in_json(node: Any, depth: int) -> Optional[float]:
    if depth > 8:
        return None
    if isinstance(node, dict):
        kind = str(node.get("@type") or node.get("type") or "").lower()
        if "product" in kind or "offer" in kind or "variant" in kind:
            price = _price_from_dict(node)
            if price is not None:
                return price
        for key in ("offers", "variants", "variant", "products", "items", "data"):
            child = node.get(key)
            if child is not None:
                price = _product_price_in_json(child, depth + 1)
                if price is not None:
                    return price
    elif isinstance(node, list):
        for item in node[:80]:
            price = _product_price_in_json(item, depth)
            if price is not None:
                return price
    return None



def _walk_json(node: Any, rows: List[Dict[str, Any]], depth: int = 0) -> None:
    if depth > 8 or len(rows) > 300:
        return
    if isinstance(node, dict):
        label = _label_from_dict(node)
        qty = _stock_from_dict(node)
        if label and qty is not None:
            row = {"label": label, "qty": max(0, int(qty)), "source": "json",
                   "flag": _stock_flag_from_dict(node)}
            price = _price_from_dict(node)
            if price is not None:
                row["price"] = price
            rows.append(row)
        for key in ("variants", "variant", "products", "items", "offers", "options", "data", "nodes", "edges"):
            child = node.get(key)
            if child is not None:
                _walk_json(child, rows, depth + 1)
        # Some commerce apps put variant objects under arbitrary ids.
        for value in list(node.values())[:80]:
            if isinstance(value, (dict, list)):
                _walk_json(value, rows, depth + 1)
    elif isinstance(node, list):
        for item in node[:300]:
            _walk_json(item, rows, depth + 1)


def _json_blobs(text: str) -> Iterable[Any]:
    # application/ld+json and Next/Nuxt data scripts.
    for m in re.finditer(r"<script[^>]*>(.*?)</script>", text, flags=re.I | re.S):
        body = html.unescape(m.group(1) or "").strip()
        if not body or len(body) > 500_000:
            continue
        candidates = [body]
        # window.__DATA__ = {...}; fallback: parse the first balanced object.
        eq = re.search(r"=\s*([\[{].*[\]}])\s*;?\s*$", body, flags=re.S)
        if eq:
            candidates.append(eq.group(1))
        for cand in candidates:
            try:
                yield json.loads(cand)
                break
            except Exception:
                continue


def parse_supplier_variants(text: str, jaura_labels: Iterable[str] = ()) -> List[Dict[str, Any]]:
    """Extract supplier variant availability from HTML/text.

    Output rows are {label, qty, source}. qty=0 means out, qty>=1 means in or
    exact quantity when the page exposed one.
    """
    rows: List[Dict[str, Any]] = []
    for blob in _json_blobs(text or ""):
        _walk_json(blob, rows)

    # Structured HTML attributes frequently contain enough variant info even
    # when the surrounding JavaScript is minified.
    for m in re.finditer(
        r"(?:data-(?:variant|option|value|color|colour|size|flavo[u]?r)|aria-label|title)\s*=\s*['\"]([^'\"]{1,120})['\"][^>]{0,500}",
        text or "", flags=re.I | re.S):
        label = html.unescape(m.group(1)).strip()
        chunk = html.unescape(m.group(0)).lower()
        qty, flagged = _availability_reading(chunk)
        if label and qty is not None:
            row = {"label": label, "qty": qty, "source": "html-attr", "flag": flagged}
            pm = re.search(r"data-price\s*=\s*[\"']([^\"']{1,32})[\"']", chunk, flags=re.I)
            if pm:
                price = parse_price(pm.group(1))
                if price is not None:
                    row["price"] = price
            rows.append(row)

    # Conservative plain-text fallback: only for the Jaura labels we know, and
    # only when stock words appear close to that label.
    if jaura_labels:
        plain = re.sub(r"<[^>]+>", " ", text or "")
        plain = html.unescape(re.sub(r"\s+", " ", plain))
        lowered = plain.lower()
        for label in jaura_labels:
            candidates = {option_value_only(label), label}
            candidates.update(_ALIAS_BY_FOLD.get(fold(option_value_only(label)), set()))
            for cand in sorted(candidates, key=len, reverse=True):
                if not cand:
                    continue
                search = str(cand).lower()
                idx = lowered.find(search)
                if idx < 0:
                    continue
                window = lowered[max(0, idx - 180): idx + len(search) + 220]
                qty, flagged = _availability_reading(window)
                if qty is not None:
                    rows.append({"label": str(cand), "qty": qty,
                                 "source": "text", "flag": flagged})
                    break

    # Dedupe by folded label, keeping an exact quantity/out-of-stock over a
    # generic boolean when possible.
    by_label: Dict[str, Dict[str, Any]] = {}
    for row in rows:
        label = str(row.get("label") or "").strip()
        if not label:
            continue
        key = fold(label)
        qty = max(0, int(row.get("qty") or 0))
        incoming = {"label": label, "qty": qty, "source": row.get("source") or "",
                    "flag": bool(row.get("flag"))}
        if row.get("price") is not None:
            incoming["price"] = row["price"]
        prev = by_label.get(key)
        if prev is None:
            by_label[key] = incoming
            continue
        prev_source = str(prev.get("source") or "")
        incoming_source = str(incoming.get("source") or "")
        # A nearby-text match can accidentally see another variant's quantity;
        # never let that weaker fallback override structured JSON/attributes.
        if prev_source == "text" and incoming_source != "text":
            by_label[key] = incoming
        elif incoming_source == "text" and prev_source != "text":
            continue
        elif qty == 0 or qty > int(prev.get("qty") or 0):
            by_label[key] = incoming
        elif bool(prev.get("flag")) and not bool(incoming.get("flag")):
            # A bare "In stock" must never shadow an exact count for the same
            # label: the dedicated count is the better reading.
            by_label[key] = incoming
        # Same label seen twice at the same strength: keep whichever row
        # carried a price so the price watch never loses its reading.
        if "price" not in by_label[key] and "price" in incoming:
            merged_row = dict(by_label[key])
            merged_row["price"] = incoming["price"]
            by_label[key] = merged_row
    return list(by_label.values())


def fetch_url(url: str) -> str:
    """Fetch one supplier page, cached and de-duplicated across workers.

    A full-catalogue sweep sends several product workers at the same page when
    variants share a link. The in-flight map makes that ONE network request:
    the first worker fetches, the rest wait for its result. The cache lock is
    never held across the network call, so unrelated suppliers still download
    in parallel.
    """
    url = _clean_url(url)
    if not url:
        return ""
    with _url_lock:
        cached = _url_cache.get(url)
        if cached and cached[0] > time.time():
            return cached[1]
        waiter = _url_inflight.get(url)
        if waiter is None:
            waiter = threading.Event()
            _url_inflight[url] = waiter
            owner = True
        else:
            owner = False
    if not owner:
        # Bounded: a dead owner can never leave this worker hanging.
        waiter.wait(timeout=FETCH_TIMEOUT + 10)
        with _url_lock:
            cached = _url_cache.get(url)
        return cached[1] if cached and cached[0] > time.time() else ""
    try:
        # SSRF safeguards (security.safe_fetch_text): https only, every
        # resolved IP must be public (no loopback/private/link-local/metadata
        # targets - a supplier URL is owner-entered, so it is never fully
        # trusted), with the hard timeout and size cap below. A blocked or
        # oversized target raises UnsafeURLError (a ValueError), which callers
        # already treat as a fetch failure and report as a warning.
        import security
        text = security.safe_fetch_text(
            url, timeout=FETCH_TIMEOUT, max_bytes=MAX_BYTES,
            headers={"User-Agent": USER_AGENT,
                     "Accept": "text/html,application/json;q=0.9,*/*;q=0.8"})
    finally:
        with _url_lock:
            _url_inflight.pop(url, None)
        waiter.set()
    with _url_lock:
        if len(_url_cache) > 128:
            _url_cache.clear()
        _url_cache[url] = (time.time() + CACHE_TTL_SECONDS, text)
    return text


def map_supplier_to_jaura(jaura_labels: List[str], supplier_rows: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    out: Dict[str, Dict[str, Any]] = {}
    for j in jaura_labels:
        best: Tuple[int, Optional[Dict[str, Any]]] = (0, None)
        for row in supplier_rows:
            score = match_score(j, str(row.get("label") or ""))
            if score > best[0]:
                best = (score, row)
        if best[0] >= 70 and best[1] is not None:
            out[j] = {**best[1], "score": best[0]}
    return out


def _stock_keys(product: Dict[str, Any], labels: List[str]) -> List[str]:
    """Current sellable values for the stock dimension the store tracks.

    ``optionStock`` is a snapshot, not the option definition. Filtering its
    keys through the current first option prevents stale/removed choices from
    being queried or carried into a supplier total.
    """
    p = product or {}
    opts = p.get("options") if isinstance(p.get("options"), list) else []
    first_values = []
    if opts and isinstance(opts[0], dict) and isinstance(opts[0].get("values"), list):
        first_values = [str(v or "").strip() for v in opts[0]["values"] if str(v or "").strip()]
    if not first_values:
        first_values = [str(v or "").strip() for v in (p.get("colors") or []) if str(v or "").strip()]
    if not first_values:
        return []

    os_map = p.get("optionStock") if isinstance(p.get("optionStock"), dict) else {}
    by_fold = {fold(option_value_only(k)): str(k) for k in os_map if fold(option_value_only(k))}
    out, seen = [], set()
    for value in first_values:
        # Keep the stored key spelling where possible, but only if its value
        # still exists in the live option definition.
        key = by_fold.get(fold(value), value)
        if fold(key) not in seen:
            seen.add(fold(key))
            out.append(key)
    return out


def _option_match_labels(product: Dict[str, Any], stock_key: str) -> List[str]:
    labels = [stock_key, option_value_only(stock_key)]
    opts = (product or {}).get("options")
    if isinstance(opts, list):
        for option in opts[:20]:
            if not isinstance(option, dict):
                continue
            title = str(option.get("title") or "Option").strip() or "Option"
            values = option.get("values") if isinstance(option.get("values"), list) else []
            for value in values[:200]:
                value = str(value or "").strip()
                if value and fold(value) == fold(option_value_only(stock_key)):
                    labels.append(f"{title}: {value}")
    out, seen = [], set()
    for label in labels:
        value = str(label or "").strip()
        folded = fold(value)
        if value and folded and folded not in seen:
            seen.add(folded)
            out.append(value)
    return out


def _option_page_row(labels: List[str], rows: List[Dict[str, Any]],
                     other_labels: List[str] = None) -> Optional[Dict[str, Any]]:
    """Pick one confident row from a URL assigned to a single option.

    If the page only exposes one stock-bearing row, the admin's explicit URL
    assignment is sufficient to identify that option when the row is a generic
    product title. A row that clearly names a DIFFERENT live option is never
    accepted, and a multi-row page still has to match the requested option.
    """
    best_score, best_row = 0, None
    for label in labels:
        for row in rows:
            score = match_score(label, str(row.get("label") or ""))
            if score > best_score:
                best_score, best_row = score, row
    if best_row is not None and best_score >= 70:
        return best_row
    if len(rows) != 1 or rows[0].get("qty") is None:
        return None
    row_label = str(rows[0].get("label") or "")
    if any(match_score(other, row_label) >= 70 for other in (other_labels or [])):
        return None
    return rows[0]


def _page_availability_row(text: str, product_name: str) -> Optional[Dict[str, Any]]:
    """A single product-level availability reading for a page with no variants.

    This closes the half of the owner's complaint the parser used to miss: most
    supplier sites carry no JSON-LD and no data-attributes, and the plain-text
    scanner only ever searched around Jaura VARIANT labels. A product with no
    variants therefore had nothing to search for, the tick reported "no supplier
    stock could be read", and a sold-out item stayed "In Stock" on Jaurastore
    forever.

    Deliberately one-directional and strict, because the whole page is being
    read at once: it only ever reports SOLD OUT, and only when the page states
    it and nowhere contradicts it with a live "add to cart"/"in stock" for
    something else. A restock always needs a real per-product reading.
    """
    if not text:
        return None
    plain = html.unescape(re.sub(r"<script[\s\S]*?</script>", " ",
                                 str(text), flags=re.I))
    plain = html.unescape(re.sub(r"<style[\s\S]*?</style>", " ", plain, flags=re.I))
    plain = re.sub(r"<[^>]+>", " ", plain)
    plain = re.sub(r"\s+", " ", plain).strip()
    if not plain:
        return None
    lowered = plain.lower()
    has_out = any(term in lowered for term in _OUT_TERMS)
    has_in = any(term in lowered for term in _IN_TERMS)
    if not has_out or has_in:
        return None
    name = str(product_name or "").strip()
    if name and name.lower() not in lowered:
        # The sold-out words must belong to a page that mentions this product
        # at all; otherwise a category or basket page is being read.
        return None
    return {"label": name or "product", "qty": 0, "source": "page", "flag": False}


def _fetch_rows(product: Dict[str, Any], url: str, labels: List[str],
                warnings: List[Dict[str, Any]], scope: str) -> List[Dict[str, Any]]:
    try:
        return parse_supplier_variants(fetch_url(url), labels)
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        warnings.append(_warning(product, f"{scope}_fetch_failed", f"Could not fetch {url}: {exc}"))
    except Exception as exc:  # defensive: a supplier page must not kill the scheduler
        warnings.append(_warning(product, f"{scope}_parse_failed", f"Could not parse {url}: {exc}"))
    return []


def sync_product(product: Dict[str, Any], actor: str = "supplier-watchdog",
                 allowed_urls: Optional[set] = None) -> Tuple[bool, List[Dict[str, Any]]]:
    """Check one product, optionally restricting this call to selected links.

    A URL entered for a particular option is authoritative for that option and
    uses the requested 50% buffer. Any option without its own URL can still be
    read from the main product URL at the standing 40% buffer. A simple
    product-level URL also keeps the 40% rule. Returns (updated, warnings)
    and never raises.
    """
    warnings: List[Dict[str, Any]] = []
    p = dict(product or {})
    pid = str(p.get("id") or "").strip()
    if not pid:
        return False, warnings
    if _restock_refused(p, warnings):
        return False, warnings
    allowed = None if allowed_urls is None else set(allowed_urls)
    all_urls = product_supplier_urls(p)
    selected_urls = [url for url in all_urls if allowed is None or url in allowed]
    if not selected_urls:
        return False, warnings
    main_urls = [url for url in main_supplier_urls(p)
                 if allowed is None or url in allowed]
    labels = variant_labels(p)
    keys = _stock_keys(p, labels)

    if not keys:
        # Variant-free products only use the product-level URL. Option URLs
        # have no matching inventory key and must not turn into whole-product
        # stock by accident.
        if not main_urls:
            return False, warnings
        supplier_rows: List[Dict[str, Any]] = []
        # A variant-free product has no option labels to search a page for, so
        # the plain-text scanner used to find nothing at all and a sold-out
        # supplier page left the shop showing "In Stock". Search around the
        # product's own name, then fall back to one page-level reading.
        name_labels = [str(p.get("name") or "").strip()]
        if labels:
            name_labels = list(labels) + name_labels
        for url in main_urls[:4]:
            supplier_rows.extend(_fetch_rows(p, url, [x for x in name_labels if x],
                                             warnings, "supplier"))
        if not supplier_rows:
            for url in main_urls[:4]:
                try:
                    page = fetch_url(url)
                except Exception:
                    page = ""
                row = _page_availability_row(page, p.get("name") or "")
                if row is not None:
                    supplier_rows.append(row)
                    break
        if not supplier_rows:
            warnings.append(_warning(p, "supplier_no_variants", "No supplier stock could be read; existing stock was left unchanged."))
            return False, warnings
        observed_price = next((float(row["price"]) for row in supplier_rows
                               if row.get("price") is not None), None)
        if observed_price is None:
            try:
                observed_price = product_page_price(fetch_url(main_urls[0]))
            except Exception:
                observed_price = None
        if observed_price is not None:
            _watch_prices(p, {"product": observed_price}, warnings)
        return _sync_whole_product(p, supplier_rows, actor, warnings)

    all_option_urls = {key: option_supplier_urls_for(p, key)[:4] for key in keys}
    option_url_keys = {key for key, urls in all_option_urls.items() if urls}
    # Keep an option's custom-URL ownership even when that URL was not selected
    # in this paced batch; otherwise its product-level link could incorrectly
    # overwrite the option before its own supplier page is checked.
    option_urls = {
        key: [url for url in urls if allowed is None or url in allowed]
        for key, urls in all_option_urls.items()
    }
    shared_keys = [key for key in keys if key not in option_url_keys]
    main_rows: List[Dict[str, Any]] = []
    if shared_keys and main_urls:
        for url in main_urls[:4]:
            main_rows.extend(_fetch_rows(p, url, shared_keys, warnings, "supplier"))
    main_matched = map_supplier_to_jaura(shared_keys, main_rows) if main_rows else {}

    # A per-option URL wins outright for that key. It is checked on its own,
    # so a page for Black cannot mark Brown sold out (or restock it).
    option_matched: Dict[str, Dict[str, Any]] = {}
    attempted_option_keys = set()
    for key in keys:
        urls = option_urls.get(key) or []
        if not urls:
            continue
        attempted_option_keys.add(key)
        target_labels = _option_match_labels(p, key)
        other_labels = [label for other in keys if other != key
                        for label in _option_match_labels(p, other)]
        for url in urls:
            rows = _fetch_rows(p, url, target_labels, warnings, "supplier_option")
            row = _option_page_row(target_labels, rows, other_labels)
            if row is not None:
                option_matched.setdefault(key, row)
        if key not in option_matched:
            warnings.append(_warning(
                p, "supplier_option_unreadable",
                f"No confident stock reading for option '{key}' from its assigned supplier URL; its current stock was left unchanged."))

    matched: Dict[str, Dict[str, Any]] = {**main_matched, **option_matched}
    if not matched:
        if not warnings:
            warnings.append(_warning(p, "supplier_no_matches", "No supplier stock matched the current options; existing stock was left unchanged."))
        return False, warnings

    observed = {key: float(row["price"]) for key, row in matched.items()
                if row.get("price") is not None}
    if observed:
        _watch_prices(p, observed, warnings)

    attempted_keys = (set(shared_keys) if main_urls else set()) | attempted_option_keys
    unmatched = [key for key in keys if key in attempted_keys and key not in matched]
    if unmatched:
        warnings.append(_warning(
            p, "supplier_partial_match",
            "No supplier reading for: " + ", ".join(unmatched[:20])
            + ". Their stock was left unchanged."))

    current = p.get("optionStock") if isinstance(p.get("optionStock"), dict) else {}
    next_stock: Dict[str, int] = {}
    readings: List[Tuple[str, int, bool]] = []
    for key in keys:
        old = (max(0, int(current.get(key, p.get("stock") or 0) or 0))
               if current else max(0, int(p.get("stock") or 0)))
        row = matched.get(key)
        if row is None:
            next_stock[key] = old
            continue
        qty = row.get("qty")
        if qty is None:
            warnings.append(_warning(p, "supplier_stock_uncertain", f"Stock for '{key}' could not be read with confidence; left unchanged."))
            next_stock[key] = old
            continue
        flagged = bool(row.get("flag"))
        readings.append((key, int(qty), flagged))
        new_qty = (_apply_option_stock_rule(int(qty), old, flagged=flagged)
                   if key in option_url_keys
                   else _apply_stock_rule(int(qty), old, flagged=flagged))
        next_stock[key] = new_qty

    # Alert-only: status + email queue are owed for every confident
    # reading, even when the buffered figure happens to equal the shop's
    # current shelf (supplier 5 against shop 5 is still "supplier low").
    # The old "nothing changed, skip" gate measured a shop-stock write
    # this module no longer makes, and would have swallowed that alert.
    if not readings:
        return False, warnings
    total = sum(next_stock.values())
    row = {**p, "optionStock": next_stock, "stock": total, "stock_quantity": total}
    return _save_synced(p, row, actor, warnings, readings=readings)


def safety_buffer_percent() -> int:
    """The configured high-stock buffer, clamped to the owner's 20-40% band."""
    raw = os.environ.get("SUPPLIER_SAFETY_BUFFER_PERCENT",
                         str(DEFAULT_SAFETY_BUFFER_PERCENT))
    try:
        pct = int(round(float(raw)))
    except (TypeError, ValueError):
        pct = DEFAULT_SAFETY_BUFFER_PERCENT
    return min(MAX_SAFETY_BUFFER_PERCENT, max(MIN_SAFETY_BUFFER_PERCENT, pct))


def _apply_stock_rule(qty: int, old: int, flagged: bool = False) -> int:
    """The stock the shop should offer for one supplier reading.

    * supplier 0 / Sold Out -> 0 immediately;
    * high supplier stock (>= SUPPLIER_BUFFER_MIN_QTY) -> keep 60-80% of it,
      i.e. apply the configured 20-40% safety buffer (default 30%: 50 -> 35);
    * small supplier stock (1-9) -> exact, so one unit never becomes zero;
    * a bare availability flag -> keep the existing shelf, or open
      SUPPLIER_IN_STOCK_UNITS when the shelf is empty (there is no count to
      buffer).
    """
    try:
        qty = max(0, int(qty or 0))
    except (TypeError, ValueError):
        qty = 0
    if qty <= 0:
        return 0
    if flagged:
        return max(max(0, int(old or 0)), SUPPLIER_IN_STOCK_UNITS)
    if qty < SUPPLIER_BUFFER_MIN_QTY:
        return qty
    buffer = int(math.ceil(qty * safety_buffer_percent() / 100.0))
    return max(1, qty - buffer)


def _apply_option_stock_rule(qty: int, old: int, flagged: bool = False) -> int:
    """Per-option-URL supplier stock. Same high-stock buffer as the product."""
    return _apply_stock_rule(qty, old, flagged=flagged)


def _whole_product_row(product: Dict[str, Any], supplier_rows: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The supplier row that speaks for a variant-free product.

    A single parsed row is trusted directly; on a multi-row supplier page the
    product NAME must match one row confidently, or the reading is ambiguous
    and nothing is touched.
    """
    rows = [r for r in supplier_rows if r.get("qty") is not None]
    if len(rows) == 1:
        return rows[0]
    best: Tuple[int, Optional[Dict[str, Any]]] = (0, None)
    name = str(product.get("name") or "").strip()
    for row in supplier_rows:
        score = match_score(name, str(row.get("label") or ""))
        if score > best[0]:
            best = (score, row)
    return best[1] if best[0] >= 70 else None


def _save_supplier_status(p: Dict[str, Any], status: str,
                          warnings: List[Dict[str, Any]]) -> Tuple[bool, List[Dict[str, Any]]]:
    """Persist supplier observation without changing storefront product fields."""
    try:
        saved = catalog_mod.apply_supplier_status(str(p.get("id") or ""), status)
        if not saved:
            warnings.append(_warning(p, "supplier_save_failed", "Supplier status could not be saved."))
            return False, warnings
        return True, warnings
    except Exception as exc:
        warnings.append(_warning(p, "supplier_save_failed", f"Supplier status could not be saved: {exc}"))
        return False, warnings


def _supplier_url_for(p: Dict[str, Any], option: str = "") -> str:
    """The supplier link that produced one reading (option URL first)."""
    try:
        if option:
            own = option_supplier_urls_for(p, option)
            if own:
                return own[0]
        main = main_supplier_urls(p)
        if main:
            return main[0]
    except Exception:
        pass
    return ""


def _record_stock_alerts(p: Dict[str, Any], readings) -> None:
    """Record supplier observations for BOTH alert pipelines. Never raises.

    ``readings`` is a list of ``(option, supplier_qty, flagged)`` using the
    supplier's RAW quantity — never a buffered would-be shop quantity — so
    "supplier has 3 left" in the email is the number the supplier printed.
    Shop stock is included for context only; nothing here writes it.

    Two ledgers are fed on purpose:

    * ``supplier_alerts`` keeps the long-standing low/out badge + "seen"
      state for the Admin Supplier Alerts page (only ACTIVE, IN-STOCK items,
      because an item the shop is not selling is already handled);
    * ``supplier_stock_alerts`` records the three-way CHANGE history (went out
      of stock / reduced / back in stock) for every live product, including a
      product the shop has run down to zero — its supplier restocking is news
      the owner asked to hear.

    The listing is re-read here because ``p`` was picked minutes before the
    supplier page was fetched, and the owner may have hidden or zeroed the item
    in the meantime.
    """
    try:
        import supplier_alerts
        import supplier_stock_alerts
        pid = str(p.get("id") or "")
        listing = catalog_mod.supplier_alert_listing(pid)
        if not isinstance(listing, dict):
            return                      # deleted, or unreadable: nothing to tell
        option_stock = listing.get("optionStock") if isinstance(listing.get("optionStock"), dict) else {}
        email_observations = []
        change_observations = []
        live = False
        try:
            live = bool(catalog_mod.is_live_product(listing))
        except Exception:
            live = False
        for option, qty, flagged in readings or []:
            option_text = str(option or "").strip()
            if option_text:
                shop_stock = None
                for os_key, os_qty in option_stock.items():
                    if str(os_key or "").strip() == option_text:
                        shop_stock = os_qty
                        break
                if shop_stock is None:
                    shop_stock = catalog_mod.active_option_stock(listing).get(option_text)
            else:
                shop_stock = catalog_mod.product_stock_units(listing)
            try:
                shop_stock = int(float(shop_stock)) if shop_stock is not None else None
            except (TypeError, ValueError):
                shop_stock = None
            try:
                sellable = bool(catalog_mod.supplier_alert_sellable(listing, option_text))
            except Exception:
                sellable = False
            if sellable:
                email_observations.append({
                    "product_id": pid,
                    "product_name": str(p.get("name") or ""),
                    "sku": str(p.get("sku") or ""),
                    "option": option_text,
                    "supplier_qty": qty,
                    "flagged": bool(flagged),
                    "shop_stock": shop_stock,
                })
            if live:
                change_observations.append({
                    "product_id": pid,
                    "product_name": str(p.get("name") or ""),
                    "sku": str(p.get("sku") or ""),
                    "variant": option_text,
                    "variant_key": option_text,
                    "supplier_qty": qty,
                    "flagged": bool(flagged),
                    "shop_stock": shop_stock,
                    "supplier_url": _supplier_url_for(listing or p, option_text),
                })
        if email_observations:
            supplier_alerts.record_observations(email_observations)
        if change_observations:
            supplier_stock_alerts.record_readings(change_observations)
    except Exception:
        pass


def _supplier_status_for_readings(readings, product=None) -> str:
    """The admin status badge for raw readings (one shared derivation).

    A bare "In stock" flag is healthy. It used to be read as out-of-stock
    for variant-free products (``flag`` OR qty<=0), which would have
    emailed false alarms for every supplier that prints no count.
    """
    try:
        import supplier_alerts
        return supplier_alerts.supplier_status_for(readings,
            shop_stock=(product or {}).get("stock_quantity", (product or {}).get("stock")),
            option_stock=(product or {}).get("optionStock"))
    except Exception:
        return "ok"


def _sync_whole_product(p: Dict[str, Any], supplier_rows: List[Dict[str, Any]],
                        actor: str, warnings: List[Dict[str, Any]]) -> Tuple[bool, List[Dict[str, Any]]]:
    row = _whole_product_row(p, supplier_rows)
    if row is None:
        warnings.append(_warning(
            p, "supplier_no_product_match",
            "The supplier page lists several items and none confidently matches this "
            "product's name; existing stock was left unchanged."))
        return False, warnings
    qty = row.get("qty")
    if qty is None:
        warnings.append(_warning(p, "supplier_stock_uncertain", "Stock could not be read with confidence; left unchanged."))
        return False, warnings
    readings = [("", int(qty), bool(row.get("flag")))]
    status = _supplier_status_for_readings(readings, p)
    saved, warnings = _save_supplier_status(p, status, warnings)
    if saved:
        _record_stock_alerts(p, readings)
    return saved, warnings


def _save_synced(p: Dict[str, Any], row: Dict[str, Any], actor: str,
                 warnings: List[Dict[str, Any]],
                 readings=None) -> Tuple[bool, List[Dict[str, Any]]]:
    # Candidate selection and supplier fetch are minutes apart. Recheck the
    # durable tombstone just before the write, but do not upsert the fetched
    # product snapshot: the owner may have edited its name, price, image or
    # options while the supplier page was loading. apply_supplier_stock is an
    # UPDATE-only stock patch (and its Postgres RPC shares the delete lock), so
    # it cannot recreate a hard-deleted id or replay those stale non-stock fields.
    pid = str(p.get("id") or "").strip()
    if not pid:
        return False, warnings
    try:
        dead_ids = catalog_mod.deleted_product_ids()
    except Exception:
        dead_ids = set()
    if pid in dead_ids:
        warnings.append(_warning(p, "product_deleted_during_sync",
                                 "The product was deleted by the owner while this "
                                 "supplier check was running. Nothing was re-created."))
        return False, warnings

    option_changes = None
    next_options = row.get("optionStock")
    if isinstance(next_options, dict) and next_options:
        previous_options = p.get("optionStock") if isinstance(p.get("optionStock"), dict) else {}
        option_changes = {}
        for key, value in next_options.items():
            try:
                qty = max(0, int(value or 0))
                old_qty = max(0, int(previous_options.get(key, 0) or 0))
            except (TypeError, ValueError):
                continue
            if key not in previous_options or qty != old_qty:
                option_changes[str(key)] = qty

    try:
        previous_options = p.get("optionStock") if isinstance(p.get("optionStock"), dict) else {}
        # Supplier observations are deliberately isolated from storefront inventory.
        # A check records status only; the owner controls stock and availability.
        # With raw readings the badge and the email alert share one
        # derivation (flag-aware, supplier quantities); the buffered
        # fallback below only serves legacy direct callers/tests.
        if readings:
            status = _supplier_status_for_readings(readings, p)
        else:
            observed = [max(0, int(v)) for v in (option_changes or {}).values()]
            if row.get("stock_quantity") is not None or row.get("stock") is not None:
                observed.append(max(0, int(row.get("stock_quantity") if row.get("stock_quantity") is not None else row.get("stock"))))
            status = "out_of_stock" if observed and max(observed) == 0 else ("low_stock" if observed and min(observed) <= 9 else "ok")
        saved = catalog_mod.apply_supplier_status(pid, status, actor=actor)
        action, mirrored = ("updated", True) if saved else ("failed", False)
        # A hard delete won the race after the read above. The atomic helper
        # answers "permanently-removed" and, importantly, never inserts as a
        # fallback.
        if action == "permanently-removed":
            warnings.append(_warning(p, "product_deleted_during_sync",
                                     "The product is on the never-re-create list. "
                                     "Nothing was written."))
            return False, warnings
        if action == "locked-out":
            # The owner switched it to Out of stock after this supplier page was
            # fetched (or the store lock is simply in force): catalog refused the
            # restock and nothing was written. A deliberate skip, not a failure.
            _restock_refused(p, warnings)
            return False, warnings
        if not saved or mirrored is False:
            try:
                if pid in catalog_mod.deleted_product_ids():
                    warnings.append(_warning(p, "product_deleted_during_sync",
                                             "The product was deleted during this supplier check. "
                                             "Nothing was re-created."))
                    return False, warnings
            except Exception:
                pass
            warnings.append(_warning(p, "supplier_save_failed", "Supplier stock was read but could not be saved to the catalogue."))
            return False, warnings
        # A successful supplier write is a live inventory change too. The
        # Supabase client cache is invalidated by the write; clear this web
        # process's serialized public response so /api/products and /api/catalog
        # can serve it immediately and Supabase Realtime subscribers repaint.
        try:
            import api as _api
            _api.invalidate_catalog_cache()
        except Exception:
            pass
        # Only now — status durably saved, product not deleted mid-check —
        # queue the owner's low/out email alerts for these readings.
        if readings:
            _record_stock_alerts(p, readings)
        return True, warnings
    except Exception as exc:
        warnings.append(_warning(p, "supplier_save_failed", f"Supplier stock was read but saving failed: {exc}"))
        return False, warnings


def _warning(product: Dict[str, Any], code: str, reason: str) -> Dict[str, Any]:
    return {
        "product_id": str(product.get("id") or ""),
        "product_name": str(product.get("name") or ""),
        "code": code,
        "reason": str(reason or "")[:500],
        "at": _now(),
    }


def _save_warnings(new_warnings: List[Dict[str, Any]]) -> None:
    if not new_warnings:
        return
    try:
        import supabase_store
        existing = [w for w in (supabase_store.load_supplier_sync_warnings() or [])
                    if isinstance(w, dict) and w.get("code") != "supplier_watchdog_ok"]
        by_key: Dict[Tuple[str, str], Dict[str, Any]] = {}
        for row in existing + new_warnings:
            key = (str(row.get("product_id") or ""), str(row.get("code") or ""))
            by_key[key] = row
        supabase_store.save_supplier_sync_warnings(list(by_key.values())[-1000:])
    except Exception:
        pass


# ------------------------------------------------------- supplier price watch
# Last supplier price seen per product/variant, persisted in growth_settings
# so a deploy does not reset the baseline. The in-process map is the fallback
# for local/development mode and a read outage (never block a stock sync on a
# price-book read: an outage simply means "no comparison this run").
PRICE_WATCH_KEY = "supplier_price_watch_json"
_price_map: Dict[str, Dict[str, Any]] = {}


def _load_price_map() -> Dict[str, Dict[str, Any]]:
    """Refresh the in-process price book from growth_settings.

    The module-level ``_price_map`` is always the live book; this only merges
    the persisted copy into it, so a read outage degrades to "compare against
    what this process last saw" instead of losing the baseline."""
    try:
        import supabase_store
        c = supabase_store.client()
        if c is not None:
            res = (c.table("growth_settings").select("value")
                   .eq("key", PRICE_WATCH_KEY).limit(1).execute())
            rows = getattr(res, "data", None) or []
            raw = (rows[0] or {}).get("value") if rows else None
            data = json.loads(raw) if isinstance(raw, str) else raw
            if isinstance(data, dict):
                for k, v in data.items():
                    if isinstance(v, dict):
                        _price_map[str(k)] = v
    except Exception:
        pass
    return _price_map


def _save_price_map() -> None:
    try:
        import supabase_store
        c = supabase_store.client()
        if c is None:
            return
        payload = json.dumps(_price_map, ensure_ascii=False, separators=(",", ":"))
        c.table("growth_settings").upsert([{"key": PRICE_WATCH_KEY, "value": payload}]).execute()
    except Exception:
        pass


def saved_price_book() -> Dict[str, Dict[str, Any]]:
    """The persisted last-seen supplier price book, as a plain dict.

    Returns ``{product_id: {"prices": {key: price}, "at": ...}}`` merged from
    the durable growth_settings row and the in-process map. Never raises: a
    read outage yields whatever this process last saw (possibly empty).
    Prices are treated as NGN-denominated - the shop's suppliers quote Naira.
    """
    _load_price_map()
    return {str(k): dict(v) for k, v in _price_map.items() if isinstance(v, dict)}


def _fmt_price(n: Optional[float]) -> str:
    try:
        return f"{float(n):,.2f}"
    except Exception:
        return "?"


def _watch_prices(p: Dict[str, Any], observed: Dict[str, Optional[float]],
                  warnings: List[Dict[str, Any]]) -> None:
    """Compare this run's supplier prices with the last ones we remembered.

    Only warns - the shop's own retail price is never rewritten by a supplier
    page. Rises are urgent (margin squeeze); drops are worth knowing too.

    The price book is one shared in-process dict persisted as one JSON row, so
    concurrent sweep workers are serialized here; otherwise two products
    observed at the same moment would overwrite each other's last-seen price.
    """
    with _price_lock:
        _watch_prices_unlocked(p, observed, warnings)


def _watch_prices_unlocked(p: Dict[str, Any], observed: Dict[str, Optional[float]],
                           warnings: List[Dict[str, Any]]) -> None:
    clean = {str(k): v for k, v in (observed or {}).items()
             if v is not None and float(v) > 0}
    if not clean:
        return
    pid = str(p.get("id") or "")
    _load_price_map()
    entry = _price_map.get(pid) if isinstance(_price_map.get(pid), dict) else {}
    known = entry.get("prices") if isinstance(entry.get("prices"), dict) else {}
    for key, price in clean.items():
        old = known.get(key)
        try:
            old_n = float(old) if old is not None else None
        except (TypeError, ValueError):
            old_n = None
        if old_n is not None and price > old_n + 0.005:
            warnings.append(_warning(
                p, "supplier_price_increased",
                f"Supplier price for '{key}' rose from {_fmt_price(old_n)} to "
                f"{_fmt_price(price)}. Review your retail price for this product."))
        elif old_n is not None and price < old_n - 0.005:
            warnings.append(_warning(
                p, "supplier_price_dropped",
                f"Supplier price for '{key}' fell from {_fmt_price(old_n)} to "
                f"{_fmt_price(price)} - a chance to widen your margin."))
    merged = dict(known)
    merged.update(clean)
    _price_map[pid] = {"prices": merged, "at": _now()}
    _save_price_map()


def is_locked_out(product: Dict[str, Any]) -> bool:
    """True when the owner hand-sold this product out (a durable lock).

    The lock lives outside the product row (see catalog.manual_stock_locks)
    precisely so a catalogue write cannot drop it. Read failures return False
    here - an unreadable lock store must never look like "everything is
    locked" and freeze the whole sweep - but the WRITE path (see
    catalog.apply_supplier_stock) re-checks and fails closed, so the shop can
    still never restock a locked product on a blip.
    """
    pid = str((product or {}).get("id") or "").strip()
    if not pid:
        return False
    try:
        return bool(catalog_mod.is_stock_locked(pid))
    except Exception:
        return False


def _restock_refused(product: Dict[str, Any], warnings: List[Dict[str, Any]]) -> bool:
    """Record "the owner locked this one" and stop. True when it stopped."""
    if not is_locked_out(product):
        return False
    warnings.append(_warning(
        product, "manual_stock_lock",
        "This product is switched to Out of stock by hand, so supplier stock "
        "was NOT mirrored onto it. Put a quantity back in the product editor to "
        "release the lock."))
    return True


def _active_supplier_urls(product: Dict[str, Any]) -> List[str]:
    """Supplier links that can affect currently sellable stock.

    Removed option values and their leftover URL-map entries are excluded so
    stale imports can neither consume the link budget nor restore a variant.
    A product the owner locked out is excluded too: no reading of it may raise
    its stock, so fetching it would only burn one of the two links a tick may
    spend (the tick still reports it, see "locked" in the summary).
    """
    p = product or {}
    if is_locked_out(p):
        return []
    main = main_supplier_urls(p)
    keys = _stock_keys(p, variant_labels(p))
    if not keys:
        return main
    urls: List[str] = []
    for key in keys:
        own = option_supplier_urls_for(p, key)
        for url in (own or main):
            if url not in urls:
                urls.append(url)
    return urls


def _run_scheduled_batch(limit: int, min_interval_seconds: int,
                         link_limit: int, logger=None,
                         label: str = "supplier watchdog") -> Dict[str, Any]:
    """Sync at most two due supplier URLs, independently of product count."""
    global _last_summary
    if not enabled():
        _last_summary = {**_last_summary, "at": _now(), "checked": 0,
                         "links": 0, "updated": 0, "warnings": 0, "locked": 0}
        return dict(_last_summary)
    try:
        products = catalog_mod.merged(include_hidden=True) or []
    except Exception as exc:
        _last_summary = {"at": _now(), "checked": 0, "links": 0,
                         "updated": 0, "warnings": 1, "locked": 0,
                         "lastError": str(exc)[:200]}
        return dict(_last_summary)
    try:
        dead_ids = catalog_mod.deleted_product_ids()
    except Exception:
        dead_ids = set()

    try:
        max_products = max(1, int(limit or DEFAULT_BATCH_SIZE))
    except (TypeError, ValueError):
        max_products = DEFAULT_BATCH_SIZE
    try:
        # The caller owns the budget. The five-minute in-process tick clamps
        # itself to two links; the nightly GitHub Actions deep audit may ask
        # for a larger, bounded batch so every linked product is re-checked.
        max_links = max(1, int(link_limit or DEFAULT_LINKS_PER_TICK))
    except (TypeError, ValueError):
        max_links = DEFAULT_LINKS_PER_TICK
    try:
        cooldown = max(0, int(min_interval_seconds or 0))
    except (TypeError, ValueError):
        cooldown = 0

    now_ts = time.time()
    selected_urls: List[str] = []
    selected_set = set()
    candidate_products = 0
    for product in products:
        row = product or {}
        pid = str(row.get("id") or "").strip()
        if not pid or pid in dead_ids:
            continue
        due = []
        for url in _active_supplier_urls(row):
            try:
                last = float(_last_checked.get(url) or 0)
            except (TypeError, ValueError):
                last = 0.0
            if now_ts - last >= cooldown:
                due.append(url)
        if not due:
            continue
        candidate_products += 1
        for url in due:
            if url not in selected_set:
                selected_set.add(url)
                selected_urls.append(url)
                # Failed fetches also cool down: a broken supplier must not be
                # hammered on every five-minute scheduler tick.
                _last_checked[url] = now_ts
                if len(selected_urls) >= max_links:
                    break
        if len(selected_urls) >= max_links or candidate_products >= max_products:
            break

    checked = updated = 0
    locked = sum(1 for row in products
                 if row and str(row.get("id") or "").strip()
                 and str(row.get("id") or "").strip() not in dead_ids
                 and _active_supplier_urls(row) == []
                 and is_locked_out(row))
    warnings: List[Dict[str, Any]] = []
    if selected_set:
        # A URL shared by several products is fetched once (fetch_url's cache)
        # but can safely update each matching live product from that snapshot.
        for product in products:
            row = product or {}
            pid = str(row.get("id") or "").strip()
            if not pid or pid in dead_ids:
                continue
            allowed = set(_active_supplier_urls(row)) & selected_set
            if not allowed:
                continue
            checked += 1
            ok, warn = sync_product(row, allowed_urls=allowed)
            if ok:
                updated += 1
            warnings.extend(warn)
    _save_warnings(warnings)
    _last_summary = {
        "at": _now(),
        "checked": checked,
        "links": len(selected_urls),
        "updated": updated,
        "warnings": len(warnings),
        "locked": locked,
        "lastError": "",
    }
    if logger and (checked or selected_urls or warnings):
        logger.info("%s: products=%s links=%s updated=%s warnings=%s",
                    label, checked, len(selected_urls), updated, len(warnings))
    return dict(_last_summary)


def tick(limit: int = DEFAULT_BATCH_SIZE, min_interval_seconds: int = 60 * 60,
         logger=None, link_limit: int = DEFAULT_LINKS_PER_TICK) -> Dict[str, Any]:
    """Run one cooldown-protected batch of no more than two supplier links.

    The daytime/live path stays deliberately small because it runs on a
    five-minute clock; the nightly deep audit uses :func:`nightly_sweep`
    with an explicit larger budget instead.
    """
    try:
        cap = min(DEFAULT_LINKS_PER_TICK, max(1, int(link_limit or DEFAULT_LINKS_PER_TICK)))
    except (TypeError, ValueError):
        cap = DEFAULT_LINKS_PER_TICK
    return _run_scheduled_batch(limit, min_interval_seconds, cap,
                                logger=logger, label="supplier watchdog")


def nightly_sweep(logger=None, max_products: Optional[int] = None,
                  min_interval_seconds: int = 0,
                  link_limit: Optional[int] = None) -> Dict[str, Any]:
    """Re-check the whole linked catalogue during the 02:00 deep audit.

    The nightly pass is the one run allowed to work through every due supplier
    link, so ``min_interval_seconds`` defaults to 0 and the link budget comes
    from ``SUPPLIER_WATCHDOG_NIGHTLY_LINKS`` (bounded by the catalogue itself).
    It still fetches each unique URL once and writes one stock patch per
    product. The in-process scheduler passes its explicit two-link budget when
    it owns the night shift, but the GitHub Actions deep audit passes a larger
    one so a product cannot wait days for its turn.
    """
    try:
        cap = max_products or int(os.environ.get("SUPPLIER_WATCHDOG_NIGHTLY_MAX", "400") or 400)
    except (TypeError, ValueError):
        cap = DEFAULT_BATCH_SIZE
    if link_limit is None:
        try:
            link_limit = max(1, int(os.environ.get("SUPPLIER_WATCHDOG_NIGHTLY_LINKS", "200") or 200))
        except (TypeError, ValueError):
            link_limit = 200
    return _run_scheduled_batch(cap, min_interval_seconds, link_limit,
                                logger=logger, label="supplier nightly batch")


# --------------------------------------------------------- full-catalogue sweep
# The owner's 2026-12-11 directive: every scheduled run must process the WHOLE
# linked catalogue (mainSupplierUrl + every variantSupplierUrl), in bounded
# concurrent workers, so no product waits days for its turn. The older `tick`
# stays for deployments that deliberately pace two links per five-minute tick;
# `full_catalogue_sweep` is what the 20-minute GitHub Actions run, the
# authenticated `/api/admin/watchdog/run` endpoint and the Admin
# "Check Supplier Stock Now" button call.
DEFAULT_FULL_WORKERS = 6
DEFAULT_FULL_BATCH = 12


def _chunks(items: List[Any], size: int) -> Iterable[List[Any]]:
    size = max(1, int(size or 1))
    for index in range(0, len(items), size):
        yield items[index:index + size]


def _candidate_products() -> List[Dict[str, Any]]:
    """Every non-deleted product that has at least one supplier URL."""
    products = catalog_mod.merged(include_hidden=True) or []
    try:
        dead_ids = catalog_mod.deleted_product_ids()
    except Exception:
        dead_ids = set()
    out = []
    for row in products:
        if not isinstance(row, dict):
            continue
        pid = str(row.get("id") or "").strip()
        if not pid or pid in dead_ids:
            continue
        try:
            if product_supplier_urls(row):
                out.append(row)
        except Exception:
            continue
    return out


def _prefetch_url(url: str) -> str:
    """Fetch (or return the cached copy of) one supplier URL. Never raises."""
    try:
        return fetch_url(url)
    except Exception as exc:  # a broken supplier page is reported per product
        print(f"[supplier] prefetch skipped: {type(exc).__name__}: {str(exc)[:160]}")
        return ""


def _sync_one(product: Dict[str, Any]) -> Tuple[bool, List[Dict[str, Any]]]:
    """Sync one product with its own try/except so a batch never dies."""
    try:
        return sync_product(product)
    except Exception as exc:
        return False, [_warning(product, "supplier_sync_exception",
                                f"{type(exc).__name__}: {str(exc)[:300]}")]


def full_catalogue_sweep(workers: int = DEFAULT_FULL_WORKERS,
                         batch_size: int = DEFAULT_FULL_BATCH,
                         max_products: Optional[int] = None,
                         logger=None, force: bool = False) -> Dict[str, Any]:
    """Check the ENTIRE linked catalogue, in bounded concurrent batches.

    * every product/variant supplier URL is fetched once, even when several
      products share it;
    * each batch prefetches its unique URLs with ``workers`` threads, then
      syncs its products with the same bound, so a slow supplier cannot stall
      the products behind it;
    * no product is silently skipped: the summary carries the candidate count,
      checked count and any per-product exceptions.

    ``max_products`` is a diagnostic cap only; the scheduled runs leave it
    unset so the whole catalogue is covered. ``force`` lets the authenticated
    Admin/cron endpoint run even when supplier polling is disabled on the web
    process (the Render blueprint sets SUPPLIER_WATCHDOG_ENABLED=0 to keep the
    five-minute scheduler from polling; the explicit endpoint must still work).
    """
    global _last_summary
    started = time.time()
    if not force and not enabled():
        _last_summary = {**_last_summary, "at": _now(), "mode": "full",
                         "checked": 0, "links": 0, "updated": 0,
                         "warnings": 0, "locked": 0}
        return dict(_last_summary)
    try:
        products = _candidate_products()
    except Exception as exc:
        _last_summary = {"at": _now(), "mode": "full", "checked": 0, "links": 0,
                         "updated": 0, "warnings": 1, "locked": 0,
                         "lastError": str(exc)[:200]}
        return dict(_last_summary)
    total_candidates = len(products)
    if max_products:
        try:
            products = products[:max(1, int(max_products))]
        except (TypeError, ValueError):
            pass
    try:
        workers = max(1, min(16, int(workers or DEFAULT_FULL_WORKERS)))
    except (TypeError, ValueError):
        workers = DEFAULT_FULL_WORKERS
    try:
        batch_size = max(1, int(batch_size or DEFAULT_FULL_BATCH))
    except (TypeError, ValueError):
        batch_size = DEFAULT_FULL_BATCH

    checked = updated = 0
    warnings: List[Dict[str, Any]] = []
    fetched_links = set()
    failed_products: List[str] = []
    batches = 0
    for batch in _chunks(products, batch_size):
        batches += 1
        urls: List[str] = []
        for product in batch:
            for url in product_supplier_urls(product):
                if url not in fetched_links and url not in urls:
                    urls.append(url)
        if urls:
            # Prefetch concurrently: parse+sync then reads a warm cache, so the
            # network wait (the real cost) is shared instead of serialized.
            with ThreadPoolExecutor(max_workers=min(workers, len(urls)),
                                    thread_name_prefix="supplier-fetch") as pool:
                list(pool.map(_prefetch_url, urls))
            fetched_links.update(urls)
        # Sync concurrently too. Shared alert/price ledgers are lock-protected
        # inside their modules, and every product writes only its own row.
        with ThreadPoolExecutor(max_workers=min(workers, len(batch)),
                                thread_name_prefix="supplier-sync") as pool:
            results = list(pool.map(_sync_one, batch))
        for product, (ok, product_warnings) in zip(batch, results):
            checked += 1
            if ok:
                updated += 1
            else:
                failed_products.append(str(product.get("id") or ""))
            warnings.extend(product_warnings or [])

    _save_warnings(warnings)
    try:
        locked = sum(1 for row in products if is_locked_out(row))
    except Exception:
        locked = 0
    duration = round(max(0.0, time.time() - started), 2)
    _last_summary = {
        "at": _now(),
        "mode": "full",
        "total": total_candidates,
        "processed": len(products),
        "checked": checked,
        "links": len(fetched_links),
        "updated": updated,
        "warnings": len(warnings),
        "locked": locked,
        "failed": len(failed_products),
        "failedIds": failed_products[:50],
        "batches": batches,
        "workers": workers,
        "durationSeconds": duration,
        "lastError": "",
    }
    if logger:
        logger.info(
            "supplier full sweep: products=%s/%s links=%s updated=%s warnings=%s "
            "failed=%s batches=%s in %.1fs", checked, total_candidates,
            len(fetched_links), updated, len(warnings), len(failed_products),
            batches, duration)
    return dict(_last_summary)


def _run_full_sweep_and_email(**kwargs) -> Dict[str, Any]:
    result = full_catalogue_sweep(**kwargs)
    try:
        import supplier_stock_alerts
        emailed = supplier_stock_alerts.send_pending_email()
        result = {**result, "alertsEmailed": int(emailed.get("count") or 0),
                  "alertsPending": int(emailed.get("pending") or 0)}
    except Exception as exc:                     # never fail a sweep on mail
        result = {**result, "alertsEmailError": f"{type(exc).__name__}: {str(exc)[:200]}"}
    return result


def start_full_sweep(**kwargs) -> Dict[str, Any]:
    """Start a full sweep on a daemon thread; return immediately.

    The authenticated `/api/admin/watchdog/run` endpoint uses this so an
    external cron ping never holds an HTTP worker for minutes. The Admin
    button can pass ``wait_seconds`` to :func:`sweep_status` afterwards.
    """
    with _sweep_lock:
        if _sweep_state.get("running"):
            return {"started": False, "reason": "already running",
                    "state": dict(_sweep_state)}
        _sweep_state.update(running=True, startedAt=_now(), finishedAt="",
                            error="", last={})
    def _runner():
        try:
            result = _run_full_sweep_and_email(**kwargs)
            _sweep_state.update(last=result, error="")
        except Exception as exc:                 # pragma: no cover - defensive
            _sweep_state.update(error=f"{type(exc).__name__}: {str(exc)[:300]}")
        finally:
            _sweep_state.update(running=False, finishedAt=_now())

    thread = threading.Thread(target=_runner, name="supplier-full-sweep",
                              daemon=True)
    thread.start()
    return {"started": True, "state": sweep_status()}


def sweep_status() -> Dict[str, Any]:
    """Current/last full-sweep state for the Admin panel and cron response."""
    state = dict(_sweep_state)
    state["summary"] = dict(_last_summary)
    try:
        import supplier_stock_alerts
        state["alertCounts"] = supplier_stock_alerts.counts()
    except Exception:
        state["alertCounts"] = {}
    return state


def wait_for_sweep(seconds: float = 20.0) -> Dict[str, Any]:
    """Wait (bounded) for the running sweep, then return :func:`sweep_status`."""
    deadline = time.time() + max(0.0, min(45.0, float(seconds or 0)))
    while time.time() < deadline:
        if not _sweep_state.get("running"):
            break
        time.sleep(0.25)
    return sweep_status()
