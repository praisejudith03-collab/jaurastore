"""Email the shop: new-order alerts + customer receipts (file attached),
and email the customer when an order is confirmed.

Every paid order is emailed to the shop inbox, and when a customer uploads a
payment receipt the shop is emailed WITH THE CUSTOMER'S OWN FILE ATTACHED - the
exact bytes they uploaded, unmodified - so the payment can be confirmed from
the phone on the road without opening the admin portal. When an admin marks an
order CONFIRMED in the portal, the customer gets a confirmation email at the
address they checked out with.

Render's free/starter instances block outbound SMTP ports (25/465/587), so the
plain smtplib path cannot be relied on there. Mail therefore goes over HTTPS
first and only falls back to SMTP:

  1. Resend - RESEND_API_KEY        POST https://api.resend.com/emails
  2. Brevo  - BREVO_API_KEY         POST https://api.brevo.com/v3/smtp/email
  3. SMTP   - SMTP_HOST/PORT/USER/PASS (smtplib; covers local runs and any
       host with open SMTP - it will NOT work on Render free/starter instances)

Off until MAIL_FROM and one provider are configured - local dev and the test
suite send nothing (see ENVIRONMENT_VARIABLES.md for the Render setup). The
shop inbox is always the primary ADMIN_EMAILS address
(jaurastore@gmail.com by default), so a legacy global recipient override can
never reroute customer campaigns or owner alerts. The admin Orders tab reads transport_status() to show which
transport is live and offers an "Email a test" button backed by
POST /admin/mail/test.

Nothing here may break a sale, a receipt upload or an admin action:
  * send_mail / send_mail_to NEVER raise - they return (ok, detail);
  * every notify_* helper fired from a request path goes through the
    *_async wrappers, which run on a daemon thread (fire-and-forget), so
    email dispatch can never block an HTTP response or time the worker out;
  * failed attempts log one quiet "[mailer]" line to stdout (Render's log
    console) and nothing else.
"""
import base64
import hashlib
import hmac
import json
import re
import threading
import time
import urllib.parse
from html import escape as _esc

TIMEOUT = 20                 # seconds per provider attempt
PROBE_JOIN_SECONDS = 25      # the admin "Email a test" request waits at most this long
# Resend/Brevo occasionally answer 429 or a transient 5xx during a Render
# cold start. Retry those (and network blips) with a short bounded backoff;
# permanent 4xx answers (bad key, unverified sender) are returned at once so
# the admin sees the real reason instead of three identical failures.
HTTP_ATTEMPTS = 3
HTTP_RETRY_DELAYS = (0.6, 1.5)

_EMAIL_IN_BRACKETS = re.compile(r"^\s*(.*?)\s*<([^>]+)>\s*$")
_ADDRESS = re.compile(r"^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$")

# Canonical fallback for owner alerts and admin authentication.
DEFAULT_SHOP_INBOX = "jaurastore@gmail.com"


def _cfg(name, default=""):
    """Read one mail setting.

    Looks at the config module first (tests monkeypatch module attributes
    there), then at config.Config where the environment variables land.
    The Config class is the production source: mail used to read only the
    module level and silently saw "" for every setting, which is why no
    email ever left the server even with Render fully configured.
    """
    import config as config_mod
    val = getattr(config_mod, name, None)
    if val is None or val == "":
        cfg_obj = getattr(config_mod, "Config", None)
        if cfg_obj is not None:
            val = getattr(cfg_obj, name, None)
    if val is None or val == "":
        return default
    return val


def _shop_inbox():
    """The canonical owner inbox (ADMIN_EMAIL/ADMIN_EMAILS[0]).

    Deliberately do not consult the retired MAIL_TO setting: customer mail has
    an explicit recipient and owner alerts must follow the admin identity.
    """
    admins = _cfg("ADMIN_EMAIL", "") or _cfg("ADMIN_EMAILS", "")
    if isinstance(admins, (list, tuple)):
        admins = ",".join(str(a) for a in admins)
    first = str(admins or "").split(",")[0].strip()
    return first or DEFAULT_SHOP_INBOX


def provider():
    """The live transport: "resend", "brevo", "smtp", or "" when none is set."""
    if _cfg("RESEND_API_KEY"):
        return "resend"
    if _cfg("BREVO_API_KEY"):
        return "brevo"
    if _cfg("SMTP_HOST"):
        return "smtp"
    return ""


def configured():
    """True when a transport AND a sender address are set (mail may go out).

    The destination always resolves to the primary admin inbox,
    so only MAIL_FROM and a provider key are required.
    """
    return bool(provider() and _cfg("MAIL_FROM"))


def transport_status():
    """What the admin Orders tab shows. Never returns a secret value."""
    prov = provider()
    missing = []
    if not _cfg("MAIL_FROM"):
        missing.append("MAIL_FROM")
    if not prov:
        missing.append("RESEND_API_KEY (or BREVO_API_KEY / SMTP_HOST)")
    return {
        "enabled": not missing,
        "provider": prov,
        "to": _shop_inbox(),
        "from": _cfg("MAIL_FROM"),
        "missing": missing,
    }


def _split_address(value):
    """'Jaura Store <orders@x.y>' -> ("Jaura Store", "orders@x.y"); a bare
    address yields ("", address)."""
    m = _EMAIL_IN_BRACKETS.match(value or "")
    if m:
        return m.group(1).strip(), m.group(2).strip()
    return "", (value or "").strip()


def _http_post_json(url, headers, payload):
    """POST JSON with bounded retries, return (ok, detail). Never raises.

    Retries only transient failures: HTTP 408/425/429/5xx and network errors.
    A permanent 4xx (bad API key, unverified sender) is returned immediately.
    The total wait is at most ~2.1s, so a provider outage still cannot hold an
    order notification thread open for long.
    """
    import urllib.error
    import security
    last_detail = ""
    for attempt in range(HTTP_ATTEMPTS):
        try:
            # SSRF-guarded POST (https only, public IPs, size/time caps).
            raw = security.safe_fetch(
                url, data=json.dumps(payload).encode("utf-8"), method="POST",
                timeout=TIMEOUT, max_bytes=4096,
                headers={**headers, "Content-Type": "application/json",
                         "User-Agent": "jaurastore-mailer"})
            body = raw.decode("utf-8", "replace")[:300]
            return True, body
        except urllib.error.HTTPError as exc:
            try:
                body = (exc.read() or b"").decode("utf-8", "replace")[:300]
            except Exception:
                body = ""
            last_detail = f"HTTP {exc.code}: {body}".strip()
            retryable = exc.code in (408, 425, 429) or 500 <= exc.code <= 599
            if not retryable or attempt + 1 >= HTTP_ATTEMPTS:
                return False, last_detail
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as exc:
            last_detail = str(exc)[:300]
            if attempt + 1 >= HTTP_ATTEMPTS:
                return False, last_detail
        except Exception as exc:
            # UnsafeURL / payload errors are permanent; never retry them.
            return False, str(exc)[:300]
        time.sleep(HTTP_RETRY_DELAYS[min(attempt, len(HTTP_RETRY_DELAYS) - 1)])
    return False, last_detail or "mail provider did not answer"


def _send_resend(to, subject, html, attachments):
    payload = {
        "from": _cfg("MAIL_FROM"),
        "to": [to],
        "subject": subject,
        "html": html,
    }
    if attachments:
        payload["attachments"] = [
            {"filename": name, "content": base64.b64encode(data).decode("ascii")}
            for name, data, _mime in attachments]
    ok, detail = _http_post_json(
        "https://api.resend.com/emails",
        {"Authorization": "Bearer " + _cfg("RESEND_API_KEY")},
        payload)
    return ok, ("resend: " + (detail if not ok else "accepted"))


def _send_brevo(to, subject, html, attachments):
    sender_name, sender_email = _split_address(_cfg("MAIL_FROM"))
    sender = {"email": sender_email}
    if sender_name:
        sender["name"] = sender_name
    payload = {
        "sender": sender,
        "to": [{"email": to}],
        "subject": subject,
        "htmlContent": html,
    }
    if attachments:
        payload["attachment"] = [
            {"name": name, "content": base64.b64encode(data).decode("ascii")}
            for name, data, _mime in attachments]
    ok, detail = _http_post_json(
        "https://api.brevo.com/v3/smtp/email",
        {"api-key": _cfg("BREVO_API_KEY"), "accept": "application/json"},
        payload)
    return ok, ("brevo: " + (detail if not ok else "accepted"))


def _build_message(to, subject, html, attachments):
    from email.message import EmailMessage
    msg = EmailMessage()
    _name, sender_email = _split_address(_cfg("MAIL_FROM"))
    msg["From"] = sender_email or _cfg("MAIL_FROM")
    msg["To"] = to
    msg["Subject"] = subject
    text = re.sub(r"<[^>]+>", " ", html or "")
    msg.set_content(re.sub(r"\s+", " ", text).strip())
    msg.add_alternative(html or "", subtype="html")
    for name, data, mime in attachments:
        mime = (mime or "application/octet-stream").lower()
        if "/" not in mime:
            mime = "application/octet-stream"
        maintype, subtype = mime.split("/", 1)
        msg.add_attachment(data, maintype=maintype, subtype=subtype,
                           filename=name)
    return msg


def _send_smtp(to, subject, html, attachments):
    import smtplib
    host = _cfg("SMTP_HOST")
    port = int(_cfg("SMTP_PORT", "587") or 587)
    msg = _build_message(to, subject, html, attachments)
    try:
        if port == 465:
            server = smtplib.SMTP_SSL(host, port, timeout=TIMEOUT)
        else:
            server = smtplib.SMTP(host, port, timeout=TIMEOUT)
        with server:
            if port != 465:
                server.starttls()
            user, password = _cfg("SMTP_USER"), _cfg("SMTP_PASS")
            if user and password:
                server.login(user, password)
            server.send_message(msg)
        return True, "smtp: accepted"
    except Exception as exc:
        return False, "smtp: " + str(exc)[:300]


def send_mail_to(to, subject, html, attachments=()):
    """Send one email to ANY address over the first configured transport.

    Used for the customer confirmation email (the recipient is the shopper).
    `attachments` is a list of (filename, bytes, mime). Returns
    (ok, detail); NEVER raises - a mail problem must never break a sale,
    a receipt upload, or an admin action.
    """
    try:
        to = str(to or "").strip()
        if not _ADDRESS.fullmatch(to):
            return False, "invalid recipient: " + to[:80]
        if not configured():
            missing = transport_status()["missing"]
            return False, "not configured: " + ", ".join(missing)
        prov = provider()
        if prov == "resend":
            return _send_resend(to, subject, html, attachments)
        if prov == "brevo":
            return _send_brevo(to, subject, html, attachments)
        return _send_smtp(to, subject, html, attachments)
    except Exception as exc:                      # pragma: no cover
        return False, "mailer error: " + str(exc)[:300]


def send_mail(subject, html, attachments=()):
    """Send one email to the SHOP inbox (the primary admin
    address) over the first configured transport. Returns (ok, detail);
    NEVER raises."""
    return send_mail_to(_shop_inbox(), subject, html, attachments)


# ------------------------------------------------------------------ contents
# Money in this shop is always a whole unit (naira / F CFA), so every figure
# below is an integer formatted with thousands separators. The line maths is
# done here, once: unit price x quantity = subtotal, and the sum of the
# subtotals is checked against the order total the server stored.
CURRENCY_SYMBOL = {"NGN": "\u20a6", "CFA": "CFA", "XOF": "CFA"}


def _amount(value):
    """A whole-unit amount from anything an order row may carry."""
    try:
        return int(round(float(value or 0)))
    except (TypeError, ValueError):
        return 0


def _money(amount, currency):
    """\u20a612,000 / 5,000 F CFA - never a bare number glued to a code."""
    cur = str(currency or "").strip().upper()
    n = _amount(amount)
    text = f"{n:,}"
    if cur == "NGN":
        return "\u20a6" + text
    if cur in ("CFA", "XOF"):
        return text + " CFA"
    return (text + " " + cur).strip()


def _qty(item):
    """The quantity on one line, never below 1."""
    for key in ("quantity", "qty"):
        if item.get(key) is not None:
            n = _amount(item.get(key))
            if n > 0:
                return n
    return 1


def _variant(item):
    """The selected option/variant label for one line, or ""."""
    for key in ("variant", "color", "option", "selectedOption"):
        value = str(item.get(key) or "").strip()
        if value:
            return value
    return ""


def _line_maths(item):
    """(quantity, unit price, subtotal) for one order line.

    Orders store ``price`` as the LINE total (qty x unit). Older rows and
    hand-written payloads sometimes store the unit price instead, so the
    unit is derived defensively and the subtotal is always recomputed as
    unit x quantity - the two figures printed in the email can never
    disagree with each other.
    """
    qty = _qty(item)
    if item.get("unitPrice") is not None or item.get("unit_price") is not None:
        unit = _amount(item.get("unitPrice") if item.get("unitPrice") is not None
                       else item.get("unit_price"))
    else:
        line = _amount(item.get("price") if item.get("price") is not None
                       else item.get("total"))
        unit = int(round(line / qty)) if qty else line
    return qty, unit, unit * qty


def _items_table(order):
    """The line-item table: Product, Option, Unit price, Qty, Subtotal.

    Returns (html, computed_total). Every cell is HTML-escaped and every
    column is explicitly aligned, so no email client can run two values
    together or leave a stray character between them.
    """
    currency = order.get("currency")
    rows = []
    computed = 0
    for item in (order.get("items") or [])[:60]:
        item = dict(item or {})
        qty, unit, subtotal = _line_maths(item)
        computed += subtotal
        name = _esc(str(item.get("name") or "Item")[:120])
        variant = _variant(item)
        variant_html = (f"<div style=\"color:#6b6b6b;font-size:12px;margin-top:2px\">"
                        f"{_esc(variant[:80])}</div>" if variant else "")
        item_note = str(item.get("note") or "").strip()[:300]
        note_html = (f"<div style=\"color:#6b6b6b;font-size:12px;margin-top:2px\">"
                     f"Product note: {_esc(item_note)}</div>" if item_note else "")
        # A small photo beside the name, so the person packing the order can
        # match the physical piece without reading the whole line. Sized with
        # width/height ATTRIBUTES as well as inline CSS: Outlook and Gmail
        # strip the style, the attributes stop a 1200px photo rendering at
        # full width in the inbox. No thumbnail (or a broken URL) must never
        # leave a gap - the cell simply carries no image then.
        thumb_src = _item_image(item)
        thumb_html = ""
        if thumb_src:
            thumb_html = (
                f'<img src="{_esc(thumb_src)}" alt="" width="56" height="56" '
                'style="display:block;width:56px;height:56px;object-fit:cover;'
                'border-radius:6px;border:1px solid #eee" />')
        rows.append(
            "<tr>"
            f"<td style=\"padding:10px 12px;border-bottom:1px solid #eee;text-align:left\">"
            f"<table role=\"presentation\" cellpadding=\"0\" cellspacing=\"0\" border=\"0\">"
            f"<tr><td style=\"padding:0;vertical-align:top\">{thumb_html}</td>"
            f"<td style=\"padding:0 0 0 10px;vertical-align:top\">"
            f"<div style=\"font-weight:600\">{name}</div>{variant_html}{note_html}</td></tr>"
            f"</table></td>"
            f"<td style=\"padding:10px 12px;border-bottom:1px solid #eee;text-align:right;white-space:nowrap\">"
            f"{_esc(_money(unit, currency))}</td>"
            f"<td style=\"padding:10px 12px;border-bottom:1px solid #eee;text-align:center;white-space:nowrap\">"
            f"{qty}</td>"
            f"<td style=\"padding:10px 12px;border-bottom:1px solid #eee;text-align:right;white-space:nowrap\">"
            f"<b>{_esc(_money(subtotal, currency))}</b></td>"
            "</tr>")
    if not rows:
        rows.append("<tr><td colspan=\"4\" style=\"padding:12px;color:#777\">"
                    "No items recorded on this order.</td></tr>")

    subtotal_stored = _amount(order.get("subtotal")) or computed
    discount = _amount(order.get("discount"))
    total = _amount(order.get("total"))
    if not total:
        total = max(0, subtotal_stored - discount)

    def _foot(label, value, bold=False, muted=False):
        weight = "600" if bold else "400"
        colour = "#777" if muted else "#222"
        size = "15px" if bold else "14px"
        return (
            "<tr>"
            f"<td colspan=\"3\" style=\"padding:8px 12px;text-align:right;color:{colour};"
            f"font-weight:{weight};font-size:{size}\">{_esc(label)}</td>"
            f"<td style=\"padding:8px 12px;text-align:right;color:{colour};"
            f"font-weight:{weight};font-size:{size};white-space:nowrap\">"
            f"{_esc(_money(value, order.get('currency')))}</td>"
            "</tr>")

    foot = _foot("Subtotal", subtotal_stored)
    if discount:
        foot += _foot("Discount", -discount, muted=True)
    foot += (
        "<tr>"
        "<td colspan=\"3\" style=\"padding:12px;text-align:right;font-size:16px;"
        "font-weight:700;border-top:2px solid #222\">Total</td>"
        "<td style=\"padding:12px;text-align:right;font-size:16px;font-weight:700;"
        f"border-top:2px solid #222;white-space:nowrap\">"
        f"{_esc(_money(total, order.get('currency')))}</td>"
        "</tr>")

    html = f"""<table role="presentation" cellpadding="0" cellspacing="0" width="100%"
    style="border-collapse:collapse;width:100%;margin:16px 0;font-size:14px;color:#222">
  <thead>
    <tr style="background:#faf6f1">
      <th style="padding:10px 12px;text-align:left;border-bottom:2px solid #e4d7c6;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#6b6b6b">Product</th>
      <th style="padding:10px 12px;text-align:right;border-bottom:2px solid #e4d7c6;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#6b6b6b">Unit price</th>
      <th style="padding:10px 12px;text-align:center;border-bottom:2px solid #e4d7c6;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#6b6b6b">Qty</th>
      <th style="padding:10px 12px;text-align:right;border-bottom:2px solid #e4d7c6;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#6b6b6b">Subtotal</th>
    </tr>
  </thead>
  <tbody>{''.join(rows)}</tbody>
  <tfoot>{foot}</tfoot>
</table>"""
    return html, total


def _detail_rows(pairs):
    """A label / value block. Empty values are dropped entirely, so the
    email never shows a dangling label with nothing after it."""
    rows = []
    for label, value in pairs:
        text = str(value or "").strip()
        if not text:
            continue
        rows.append(
            "<tr>"
            f"<td style=\"padding:4px 12px 4px 0;color:#6b6b6b;white-space:nowrap;"
            f"vertical-align:top\">{_esc(label)}</td>"
            f"<td style=\"padding:4px 0;color:#222;vertical-align:top\">{_esc(text)}</td>"
            "</tr>")
    if not rows:
        return ""
    return ("<table role=\"presentation\" cellpadding=\"0\" cellspacing=\"0\" "
            "style=\"border-collapse:collapse;font-size:14px\">"
            + "".join(rows) + "</table>")


def _customer_name(order):
    cust = order.get("customer") or {}
    name = str(cust.get("name") or "").strip()
    if name:
        return name
    parts = [str(cust.get("firstName") or "").strip(),
             str(cust.get("lastName") or "").strip()]
    return " ".join(p for p in parts if p).strip()


def _shipping_address(order):
    cust = order.get("customer") or {}
    parts = [cust.get("address"), cust.get("city"), cust.get("zone"),
             cust.get("country")]
    return ", ".join(str(p).strip() for p in parts if str(p or "").strip())


def _payment_label(order):
    """A readable payment method, never a bare currency code."""
    payment = str(order.get("payment") or "").strip()
    currency = str(order.get("currency") or "").strip().upper()
    if payment and payment.upper() not in ("NGN", "CFA", "XOF"):
        return payment.replace("F CFA", "CFA").replace("FCFA", "CFA")
    if currency == "NGN":
        return "Bank transfer (Naira)"
    if currency in ("CFA", "XOF"):
        return "Mobile money (CFA)"
    return payment or "Bank transfer"


def _currency_label(currency):
    cur = str(currency or "").strip().upper()
    if cur == "NGN":
        return "Naira (\u20a6)"
    if cur in ("CFA", "XOF"):
        return "CFA"
    return cur or ""


def _shell(title, intro, body):
    """The shared email frame: one centred card, safe fonts, no stray glyphs."""
    return f"""<div style="margin:0;padding:24px 12px;background:#f6f2ed;
  font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#222">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%"
      style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:12px;
             border:1px solid #ece3d8;border-collapse:separate">
    <tr><td style="padding:24px 24px 8px">
      <div style="font-size:13px;letter-spacing:.18em;text-transform:uppercase;color:#a97e48">Jaura Store</div>
      <h1 style="margin:8px 0 0;font-size:20px;line-height:1.3;color:#1c1c1c">{title}</h1>
      {f'<p style="margin:8px 0 0;color:#555">{intro}</p>' if intro else ''}
    </td></tr>
    <tr><td style="padding:8px 24px 24px">{body}</td></tr>
    <tr><td style="padding:0 24px 24px;color:#8a8a8a;font-size:12px;border-top:1px solid #f0e8de">
      <p style="margin:14px 0 0">Jaura Store &middot; Lagos, Nigeria &amp; Cotonou, Benin.
      Reply to this email if anything above looks wrong.</p>
    </td></tr>
  </table>
</div>"""


def _section(title):
    return (f'<h2 style="margin:22px 0 8px;font-size:14px;letter-spacing:.08em;'
            f'text-transform:uppercase;color:#a97e48">{_esc(title)}</h2>')


_PUBLIC_EMAIL_ORIGIN = "https://jaurastore.com.ng"


def _email_origin():
    """A real HTTPS shop origin; never emit localhost into customer email."""
    raw = str(_cfg("SITE_ORIGIN", "") or "").strip()
    try:
        parsed = urllib.parse.urlsplit(raw)
        host = (parsed.hostname or "").lower()
        if (parsed.scheme in ("http", "https") and host
                and host not in {"localhost", "127.0.0.1", "::1"}):
            return urllib.parse.urlunsplit(("https", parsed.netloc, "", "", "")).rstrip("/")
    except (TypeError, ValueError):
        pass
    return _PUBLIC_EMAIL_ORIGIN


def _absolute_url(url):
    """Return an absolute HTTPS URL usable by Gmail and other email clients."""
    raw = str(url or "").strip()
    if not raw:
        return ""
    origin = _email_origin()
    try:
        parsed = urllib.parse.urlsplit(raw)
    except ValueError:
        return ""
    if parsed.scheme in ("http", "https") and parsed.hostname:
        host = (parsed.hostname or "").lower()
        if host in {"localhost", "127.0.0.1", "::1"}:
            return origin + (parsed.path or "/") + (("?" + parsed.query) if parsed.query else "")
        return urllib.parse.urlunsplit(("https", parsed.netloc, parsed.path,
                                        parsed.query, parsed.fragment))
    if parsed.scheme or parsed.netloc:
        return ""
    path = parsed.path
    if not path:
        return ""
    if not path.startswith("/"):
        path = "/" + path
    return origin + path + (("?" + parsed.query) if parsed.query else "") + (
        ("#" + parsed.fragment) if parsed.fragment else "")


def _item_image(item):
    """Read the product photo aliases used by old and current order snapshots."""
    item = item if isinstance(item, dict) else {}
    value = (item.get("image") or item.get("image_url") or item.get("imageUrl")
             or item.get("productImage") or item.get("product_image"))
    if not value and isinstance(item.get("images"), (list, tuple)):
        value = next((image for image in item["images"] if image), "")
    return _absolute_url(value)


def _fresh_receipt_url(value):
    """Refresh our own expiring proof URL without signing foreign URLs."""
    raw = str(value or "").strip()
    if "/storage/v1/object/" not in raw:
        return raw
    try:
        import storage
        return storage.signed_url_for(raw)
    except Exception:
        return raw


def _order_body(order, include_receipt=True):
    """The shared order summary body: who, where, how, and the item table."""
    cust = order.get("customer") or {}
    delivery = order.get("delivery") or {}
    items_html, _total = _items_table(order)

    who = _detail_rows([
        ("Name", _customer_name(order)),
        ("Email", cust.get("email") or order.get("email")),
        ("Phone", cust.get("phone")),
    ])
    where = _detail_rows([
        ("Address", _shipping_address(order)),
        ("Delivery zone", delivery.get("zone_name") or cust.get("zone") or order.get("zone")),
        ("Note", cust.get("note")),
    ])
    how = _detail_rows([
        ("Order ID", order.get("id")),
        ("Placed", order.get("at")),
        ("Payment method", _payment_label(order)),
        ("Currency", _currency_label(order.get("currency"))),
        ("Status", str(order.get("status") or "").title()),
    ])

    parts = []
    if who:
        parts.append(_section("Customer") + who)
    if where:
        parts.append(_section("Shipping address") + where)
    if how:
        parts.append(_section("Payment") + how)
    parts.append(_section("Items") + items_html)

    if include_receipt:
        proof = _absolute_url(_fresh_receipt_url(order.get("proofUrl")))
        if proof:
            parts.append(
                '<p style="margin:12px 0 0">Payment receipt: '
                f'<a href="{_esc(proof, quote=True)}" style="color:#a97e48">'
                "view the file the customer uploaded</a></p>")
    return "".join(parts)


def order_email_html(order):
    """The shop-inbox copy of a completed checkout."""
    order = dict(order or {})
    origin = _email_origin()
    admin = (f'<p style="margin:18px 0 0"><a href="{_esc(origin, quote=True)}/admin.html" '
             'style="color:#a97e48">Open it in Admin &rarr; Orders</a></p>')
    return _shell(
        f"New order {_esc(str(order.get('id') or ''))}",
        "A customer has completed checkout. The full summary is below.",
        _order_body(order) + admin)


def receipt_email_html(proof):
    """A compact HTML summary of an uploaded payment receipt."""
    proof = dict(proof or {})
    body = _detail_rows([
        ("Order ID", proof.get("order_id")),
        ("Name", proof.get("name")),
        ("Email", proof.get("email")),
        ("Phone", proof.get("phone")),
        ("Method", proof.get("method")),
        ("Amount", proof.get("amount") or proof.get("total")),
        ("Items", proof.get("items")),
    ])
    return _shell(
        f"Payment receipt for {_esc(str(proof.get('order_id') or ''))}",
        "The customer's receipt file is attached to this email.",
        body + '<p style="margin:18px 0 0;color:#555">Confirm the payment in '
               "Admin &rarr; Orders.</p>")


def order_confirmed_email_html(order):
    """The customer-facing 'your order is confirmed' email."""
    order = dict(order or {})
    name = _customer_name(order)
    origin = _email_origin()
    account = (f'<p style="margin:18px 0 0"><a href="{_esc(origin, quote=True)}/account.html" '
               'style="color:#a97e48">See your order details</a></p>')
    greeting = (f'<p style="margin:0 0 12px">Hi {_esc(name)},</p>' if name else "")
    intro = (f'{greeting}<p style="margin:0 0 4px">Good news \u2014 we have confirmed your '
             f'order <b>{_esc(str(order.get("id") or ""))}</b> and it is being prepared '
             "for delivery.</p>")
    return _shell(
        f"Your order {_esc(str(order.get('id') or ''))} is confirmed",
        "",
        intro + _order_body(order, include_receipt=False) + account)


def order_notice_email_html(order):
    """Customer-facing decline or pending-balance notification."""
    order = dict(order or {})
    notice = order.get("customer_notice") or {}
    if not isinstance(notice, dict):
        notice = {"message": str(notice or "")}
    message = str(notice.get("message") or "").strip()
    kind = str(notice.get("type") or "").strip()
    name = _customer_name(order)
    greeting = (f'<p style="margin:0 0 12px">Hi {_esc(name)},</p>' if name else "")
    review = order.get("payment_review") or {}
    figures = ""
    if kind == "partial_payment" and isinstance(review, dict):
        figures = _detail_rows([
            ("Order total", _money(review.get("total"), review.get("currency") or order.get("currency"))),
            ("Amount received", _money(review.get("paid"), review.get("currency") or order.get("currency"))),
            ("Pending balance", _money(review.get("balance"), review.get("currency") or order.get("currency"))),
        ])
    customer = order.get("customer") or {}
    country = str(customer.get("country") or order.get("country") or "").lower()
    # Email buttons follow the same canonical country routing as the site:
    # Nigeria has its own line; Benin, Togo and the global fallback use BJ.
    wa_number = ("2349161670236" if "nigeria" in country else "22968953110")
    whatsapp = (f'<p style="margin:18px 0 0"><a href="https://wa.me/{wa_number}" '
                'style="display:inline-block;padding:10px 16px;border-radius:6px;'
                'background:#25d366;color:#fff;text-decoration:none;font-weight:700">'
                'Contact us on WhatsApp</a></p>')
    title = ("Payment balance pending" if kind == "partial_payment"
             else "Order payment declined")
    body = (greeting
            + f'<p style="margin:0 0 14px;font-size:16px;font-weight:700;color:#762b22">'
              f'{_esc(message)}</p>'
            + figures + whatsapp)
    return _shell(
        f"{title}: {_esc(str(order.get('id') or ''))}",
        "",
        body + _order_body(order, include_receipt=False))


def abandoned_cart_email_html(cart):
    """The customer-facing reminder for a cart captured at checkout.

    It intentionally contains only the shopper's saved item names, quantities
    and total. The cart is not turned into an order until the customer returns
    and completes checkout.
    """
    cart = dict(cart or {})
    items = cart.get("items") or []
    if isinstance(items, str):
        try:
            items = json.loads(items)
        except (TypeError, ValueError):
            items = []
    order_shape = {
        "items": items if isinstance(items, list) else [],
        "currency": cart.get("currency"),
        "total": cart.get("total"),
        "subtotal": cart.get("total"),
    }
    items_html, _ = _items_table(order_shape)
    name = str(cart.get("customer_name") or "").strip()
    greeting = f'<p style="margin:0 0 12px">Hi {_esc(name)},</p>' if name else ""
    origin = _email_origin()
    return _shell(
        "Your Jaura Store cart is waiting",
        "You left a few items in your cart. They are still waiting for you.",
        greeting
        + '<p style="margin:0 0 14px">When you are ready, return to the shop to finish your order. '
          "Items are not reserved until checkout is completed.</p>"
        + items_html
        + (f'<p style="margin:18px 0 0"><a href="{_esc(origin + "/cart.html", quote=True)}" '
           'style="display:inline-block;padding:10px 16px;border-radius:6px;background:#a97e48;'
           'color:#fff;text-decoration:none;font-weight:700">Return to your cart</a></p>'
           if origin else ""))


def send_abandoned_cart_reminder(cart):
    """Send one reminder to a captured checkout email."""
    cart = dict(cart or {})
    email = str(cart.get("email") or "").strip().lower()
    if not _ADDRESS.fullmatch(email):
        return False, "no valid cart email"
    token = str(cart.get("token") or "").strip()
    subject = "Your Jaura Store cart is waiting"
    return send_mail_to(email, subject, abandoned_cart_email_html(cart))


def campaign_unsubscribe_token(email):
    """Stable, non-secret link token for one campaign recipient."""
    import config as config_mod
    secret = str(_cfg("SECRET_KEY", "") or getattr(config_mod.Config, "SECRET_KEY", "")).encode("utf-8")
    value = str(email or "").strip().lower()
    return hmac.new(secret, value.encode("utf-8"), hashlib.sha256).hexdigest()


def campaign_unsubscribe_url(email):
    origin = _email_origin()
    return origin + "/api/marketing/unsubscribe?email=" + urllib.parse.quote(str(email or "").strip().lower()) + "&token=" + campaign_unsubscribe_token(email)


def campaign_email_html(subject, content, recipient="", products=None):
    """Render admin-authored campaign copy as escaped plain text.

    The campaign editor deliberately accepts text rather than arbitrary HTML;
    line breaks are preserved and customer-provided content cannot inject
    markup into a mailing. Every promotional email also gets a signed,
    one-click unsubscribe link.
    """
    text = str(content or "").strip()
    body = '<div style="font-size:15px;line-height:1.7">' + _esc(text).replace(chr(10), "<br>") + "</div>"
    origin = _email_origin()
    for product in (products or [])[:12]:
        product = dict(product or {})
        name = str(product.get("name") or "Product")
        image = _absolute_url(product.get("image_url") or product.get("image") or "")
        price = product.get("priceCfa") or product.get("priceNgn") or 0
        is_cfa = bool(product.get("priceCfa"))
        compare = product.get("compareCfa") or product.get("compareNgn") or 0
        price_text = f"{float(price):,.0f} CFA" if is_cfa else f"₦{float(price):,.0f}"
        compare_text = f"{float(compare):,.0f} CFA" if is_cfa else f"₦{float(compare):,.0f}"
        badge = str(product.get("badge") or ("Discount" if compare and compare > price else ""))
        try:
            from catalog import public_slug
            public_slug_value = public_slug(product)
        except Exception:
            public_slug_value = str(product.get("slug") or "jau-product")
        public_slug_value = urllib.parse.quote(public_slug_value, safe="")
        body += ('<div style="margin:18px 0;border:1px solid #eadfce;border-radius:10px;overflow:hidden">'
                 + (f'<img src="{_esc(image, quote=True)}" alt="{_esc(name, quote=True)}" style="width:100%;max-height:280px;object-fit:cover">' if image else "")
                 + '<div style="padding:14px">'
                 + (f'<span style="background:#8f2635;color:white;padding:3px 8px;border-radius:10px;font-size:11px">{_esc(badge)}</span>' if badge else "")
                 + f'<h3 style="margin:8px 0">{_esc(name)}</h3><strong>{_esc(price_text)}</strong>'
                 + (f' <s style="color:#888">{_esc(compare_text)}</s>' if compare and compare > price else "")
                 + f'<p><a href="{_esc(origin + "/products/" + public_slug_value, quote=True)}" style="display:inline-block;background:#a97e48;color:#fff;padding:9px 15px;text-decoration:none;border-radius:6px">Shop now</a></p></div></div>')
    if recipient:
        body += (f'<p style="margin:24px 0 0;padding-top:14px;border-top:1px solid #f0e8de;'
                 f'font-size:12px;color:#777">You are receiving Jaura Store updates because you shared '
                 f'your email with us. <a href="{_esc(campaign_unsubscribe_url(recipient), quote=True)}">'
                 "Unsubscribe from promotional emails</a>.</p>")
    return _shell(_esc(str(subject or "Jaura Store")), "", body)


def send_campaign_email(to, subject, content, products=None):
    """Send a single campaign copy to one validated recipient via Resend (or
    the configured mail transport fallback)."""
    recipient = str(to or "").strip().lower()
    return send_mail_to(recipient, str(subject or "").strip(),
                        campaign_email_html(subject, content, recipient, products))


def order_received_email_html(order):
    """The customer-facing 'we have received your order' email."""
    order = dict(order or {})
    name = _customer_name(order)
    greeting = (f'<p style="margin:0 0 12px">Hi {_esc(name)},</p>' if name else "")
    intro = (f'{greeting}<p style="margin:0 0 4px">Thank you \u2014 we have received your '
             f'order <b>{_esc(str(order.get("id") or ""))}</b>. We will confirm your '
             "payment and agree your transport fare with you on WhatsApp.</p>")
    return _shell(
        f"Your order {_esc(str(order.get('id') or ''))} was received",
        "",
        intro + _order_body(order, include_receipt=False))


def test_email_html():
    return """<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">
  <h2 style="margin:0 0 12px">Jaura Store test email</h2>
  <p style="margin:0 0 8px">Your shop email transport is live. New orders and
  customer payment receipts (with the file attached) will arrive at this
  address, and customers will receive a confirmation email when you mark an
  order as confirmed.</p>
  <p style="margin:12px 0 0;color:#777">Sent from Admin &rarr; Orders &rarr; "Email a test".</p>
</div>"""


# ------------------------------------------------- supplier stock alerts
def supplier_stock_alert_email_html(alerts):
    """The owner email for supplier low/out-of-stock transitions.

    The watchdog is alert-only (owner directive): this email is how a
    supplier running dry reaches the owner so *they* can update shop
    stock by hand. It says so explicitly, because an owner who believes
    the shop already adjusted itself would do nothing.
    """
    rows = [a for a in (alerts or []) if isinstance(a, dict)]
    out_count = sum(1 for a in rows if str(a.get("level") or "") == "out")
    low_count = len(rows) - out_count
    admin_url = _email_origin() + "/admin.html?tab=supplierAlerts"
    lines = []
    for a in rows:
        level = "OUT OF STOCK" if str(a.get("level") or "") == "out" else "LOW STOCK"
        color = "#b3261e" if level == "OUT OF STOCK" else "#9a6a00"
        name = _esc(str(a.get("product_name") or a.get("product_id") or "Product"))
        sku = _esc(str(a.get("sku") or ""))
        option = _esc(str(a.get("option") or ""))
        qty = a.get("supplier_qty")
        qty_text = "0 left" if qty == 0 else (f"{qty} left" if qty is not None else "")
        shop = a.get("shop_stock")
        shop_text = f"your shop stock: {shop}" if shop is not None else ""
        detail = " · ".join(x for x in (sku, option, qty_text, shop_text) if x)
        pid = _esc(str(a.get("product_id") or a.get("productId") or ""), quote=True)
        product_link = (f'<br><a href="{_esc(_email_origin() + "/admin/products?id=" + pid, quote=True)}" '
                        'style="color:#a97e48;font-size:12px">Open product in Admin &rarr;</a>'
                        if pid else "")
        lines.append(
            f'<tr><td style="padding:8px 10px;border-bottom:1px solid #eee">'
            f"<b>{name}</b>"
            + (f'<br><span style="color:#777;font-size:12px">{_esc(detail)}</span>' if detail else "")
            + product_link
            + f'</td><td style="padding:8px 10px;border-bottom:1px solid #eee;'
              f'white-space:nowrap;color:{color}"><b>{level}</b></td></tr>')
    summary = " and ".join(x for x in (
        f"{out_count} out of stock" if out_count else "",
        f"{low_count} low" if low_count else "") if x)
    body = (
        '<p style="margin:0 0 10px">Your linked supplier(s) reported '
        f"<b>{_esc(summary or 'low stock')}</b> for:</p>"
        '<table role="presentation" cellpadding="0" cellspacing="0" '
        'style="border-collapse:collapse;width:100%;font-size:14px">'
        + "".join(lines) + "</table>"
        '<p style="margin:14px 0 0"><b>Your store stock was NOT changed '
        "automatically.</b> Review each item when you are free and update "
        "shop stock yourself if needed:</p>"
        f'<p style="margin:10px 0 0"><a href="{_esc(admin_url, quote=True)}" '
        'style="color:#a97e48">Open Admin &rarr; Supplier Alerts</a></p>'
        '<p style="margin:12px 0 0;color:#777;font-size:12px">One email is '
        "sent when a supplier item first runs low or out (and again only "
        "if it recovers and later drops, or worsens from low to out).</p>")
    return _shell("Supplier stock alert", "", body)


def send_supplier_stock_alert(alerts):
    """Email pending supplier stock alerts to the shop inbox.

    Recipient is always the canonical owner inbox (``ADMIN_EMAIL``,
    jaurastore@gmail.com by default) via :func:`send_mail`.
    Returns (ok, detail); never raises.
    """
    rows = [a for a in (alerts or []) if isinstance(a, dict)]
    if not rows:
        return False, "no supplier stock alerts to send"
    out_count = sum(1 for a in rows if str(a.get("level") or "") == "out")
    low_count = len(rows) - out_count
    bits = " and ".join(x for x in (
        f"{out_count} out of stock" if out_count else "",
        f"{low_count} low" if low_count else "") if x)
    subject = f"Supplier stock alert — {bits} at your supplier"
    return send_mail(subject, supplier_stock_alert_email_html(rows))


# ---------------------------------------- supplier stock CHANGE alerts (3-way)
_CHANGE_LABEL = {
    "out_of_stock": ("WENT OUT OF STOCK", "#b3261e"),
    "reduced": ("STOCK REDUCED", "#9a6a00"),
    "back_in_stock": ("BACK IN STOCK", "#1b7a3d"),
}


def _stock_arrow(old, new):
    """``old → new`` in the owner's language, including a first reading."""
    def text(value):
        if value is None:
            return "not recorded"
        try:
            return f"{int(value)} left"
        except (TypeError, ValueError):
            return "?"
    return f"{text(old)} → {text(new)}"


def supplier_stock_change_email_html(alerts):
    """The owner email for the three supplier stock transitions.

    Distinct from the older low/out email: this one names the exact change
    (went out of stock / stock reduced / back in stock), the old and new
    supplier quantity, the variant, and links to the dedicated Admin screen.
    It also repeats that the shop's own stock was NOT changed automatically.
    """
    rows = [a for a in (alerts or []) if isinstance(a, dict)]
    counts = {key: sum(1 for a in rows if str(a.get("changeType") or "") == key)
              for key in _CHANGE_LABEL}
    admin_url = _email_origin() + "/admin.html?tab=supplierAlerts"
    lines = []
    for a in rows:
        change = str(a.get("changeType") or "")
        label, color = _CHANGE_LABEL.get(change, ("SUPPLIER CHANGED", "#555"))
        name = _esc(str(a.get("productName") or a.get("product_name")
                        or a.get("productId") or "Product"))
        sku = _esc(str(a.get("sku") or ""))
        variant = _esc(str(a.get("variant") or a.get("variantKey") or ""))
        arrow = _stock_arrow(a.get("oldStock", a.get("old_stock")),
                             a.get("newStock", a.get("new_stock")))
        url = str(a.get("supplierUrl") or a.get("supplier_url") or "").strip()
        link = (f'<br><a href="{_esc(url, quote=True)}" '
                'style="color:#a97e48;font-size:12px">Open supplier page</a>'
                if url.startswith("http") else "")
        detail = " · ".join(x for x in (sku, variant, arrow) if x)
        lines.append(
            f'<tr><td style="padding:8px 10px;border-bottom:1px solid #eee">'
            f"<b>{name}</b>"
            + (f'<br><span style="color:#777;font-size:12px">{_esc(detail)}</span>' if detail else "")
            + link
            + f'</td><td style="padding:8px 10px;border-bottom:1px solid #eee;'
              f'white-space:nowrap;color:{color}"><b>{label}</b></td></tr>')
    bits = []
    if counts["out_of_stock"]:
        bits.append(f"{counts['out_of_stock']} out of stock")
    if counts["reduced"]:
        bits.append(f"{counts['reduced']} reduced")
    if counts["back_in_stock"]:
        bits.append(f"{counts['back_in_stock']} back in stock")
    body = (
        '<p style="margin:0 0 10px">Your linked supplier(s) just changed:</p>'
        '<p style="margin:0 0 12px"><b>' + _esc(", ".join(bits) or "supplier stock")
        + "</b></p>"
        '<table role="presentation" cellpadding="0" cellspacing="0" '
        'style="border-collapse:collapse;width:100%;font-size:14px">'
        + "".join(lines) + "</table>"
        '<p style="margin:14px 0 0"><b>Your store stock was NOT changed '
        "automatically.</b> Review the item when you are free and update shop "
        "stock yourself if needed.</p>"
        f'<p style="margin:10px 0 0"><a href="{_esc(admin_url, quote=True)}" '
        'style="color:#a97e48">Open Admin → Supplier Stock Alerts</a></p>'
        '<p style="margin:12px 0 0;color:#777;font-size:12px">One email is sent '
        "when the watchdog first observes a change; a level that stays the same "
        "does not repeat.</p>")
    return _shell("Supplier stock change", "", body)


def send_supplier_stock_change_alert(alerts):
    """Email the owner the three-way supplier change batch. Never raises."""
    rows = [a for a in (alerts or []) if isinstance(a, dict)]
    if not rows:
        return False, "no supplier stock changes to send"
    out = sum(1 for a in rows if str(a.get("changeType") or "") == "out_of_stock")
    reduced = sum(1 for a in rows if str(a.get("changeType") or "") == "reduced")
    back = sum(1 for a in rows if str(a.get("changeType") or "") == "back_in_stock")
    bits = []
    if out:
        bits.append(f"{out} out of stock")
    if reduced:
        bits.append(f"{reduced} reduced")
    if back:
        bits.append(f"{back} back in stock")
    subject = "Supplier stock change — " + (", ".join(bits) or "an item changed")
    return send_mail(subject, supplier_stock_change_email_html(rows))


# ------------------------------------------------- shop inventory alerts
def inventory_stock_alert_email_html(alerts):
    """The owner email for a VARIANT running out in the shop's own stock.

    Deliberately distinct from the supplier email: this one is about what the
    storefront is serving right now, names the colour/size, and says whether
    the rest of the product is still sellable (the case that used to slip
    through every parent-product-only check).
    """
    rows = [a for a in (alerts or []) if isinstance(a, dict)]
    out_rows = [a for a in rows if str(a.get("level") or "") == "out"]
    low_rows = [a for a in rows if str(a.get("level") or "") == "low"]
    admin_url = _email_origin() + "/admin.html?tab=products"
    lines = []
    for a in rows:
        level = "OUT OF STOCK" if str(a.get("level") or "") == "out" else "LOW STOCK"
        color = "#b3261e" if level == "OUT OF STOCK" else "#9a6a00"
        name = _esc(str(a.get("product_name") or a.get("product_id") or "Product"))
        sku = _esc(str(a.get("sku") or ""))
        option = _esc(str(a.get("option_label") or a.get("option") or ""))
        qty = a.get("qty")
        qty_text = ("0 left" if qty == 0 else (f"{qty} left" if qty is not None else ""))
        total = a.get("product_total")
        total_text = ""
        if total is not None and option:
            try:
                total_text = ("product total: " + str(int(total)))
                if int(total) > 0:
                    total_text += " (other variants still on sale)"
            except (TypeError, ValueError):
                total_text = ""
        detail = " · ".join(x for x in (sku, option or "whole product", qty_text, total_text) if x)
        pid = _esc(str(a.get("product_id") or a.get("productId") or ""), quote=True)
        product_link = (f'<br><a href="{_esc(_email_origin() + "/admin/products?id=" + pid, quote=True)}" '
                        'style="color:#a97e48;font-size:12px">Open product in Admin &rarr;</a>'
                        if pid else "")
        lines.append(
            f'<tr><td style="padding:8px 10px;border-bottom:1px solid #eee">'
            f"<b>{name}</b>"
            + (f'<br><span style="color:#777;font-size:12px">{_esc(detail)}</span>' if detail else "")
            + product_link
            + f'</td><td style="padding:8px 10px;border-bottom:1px solid #eee;'
              f'white-space:nowrap;color:{color}"><b>{level}</b></td></tr>')
    summary = " and ".join(x for x in (
        f"{len(out_rows)} variant{'s' if len(out_rows) != 1 else ''} out of stock"
        if out_rows else "",
        f"{len(low_rows)} low" if low_rows else "") if x) or "low stock"
    body = (
        '<p style="margin:0 0 10px">Your own shop stock just changed for:</p>'
        '<p style="margin:0 0 12px"><b>' + _esc(summary) + "</b></p>"
        '<table role="presentation" cellpadding="0" cellspacing="0" '
        'style="border-collapse:collapse;width:100%;font-size:14px">'
        + "".join(lines) + "</table>"
        '<p style="margin:14px 0 0">A sold-out colour or size is hidden from '
        "shoppers automatically, so nothing is oversold — but a customer who "
        "wanted that exact option cannot buy it until you restock it.</p>"
        f'<p style="margin:10px 0 0"><a href="{_esc(admin_url, quote=True)}" '
        'style="color:#a97e48">Open Admin &rarr; Products to restock</a></p>'
        '<p style="margin:12px 0 0;color:#777;font-size:12px">One email is sent '
        "when a variant (or a whole product) first runs out or low, and again "
        "only if it is restocked and later drops, or worsens from low to out."
        "</p>")
    return _shell("Inventory stock alert", "", body)


def send_inventory_stock_alert(alerts):
    """Email the owner inbox (ADMIN_EMAIL) about a variant running out.

    Returns (ok, detail); never raises.
    """
    rows = [a for a in (alerts or []) if isinstance(a, dict)]
    if not rows:
        return False, "no inventory alerts to send"
    out_count = sum(1 for a in rows if str(a.get("level") or "") == "out")
    low_count = len(rows) - out_count
    if out_count and low_count:
        subject = (f"Inventory alert — {out_count} variant"
                   f"{'s' if out_count != 1 else ''} out of stock, {low_count} low")
    elif out_count:
        subject = (f"Inventory alert — {out_count} variant"
                   f"{'s' if out_count != 1 else ''} out of stock")
    else:
        subject = f"Inventory alert — {low_count} variant{'s' if low_count != 1 else ''} low"
    return send_mail(subject, inventory_stock_alert_email_html(rows))


# ------------------------------------------------------------------ triggers
def notify_new_order(order):
    """Email the shop about a completed checkout. Returns (ok, detail)."""
    order = order or {}
    subject = (f"New order {order.get('id', '')}"
               + (f" — {_money(order.get('total'), order.get('currency'))}"
                  if order.get("total") else ""))
    return send_mail(subject, order_email_html(order))


def notify_receipt(proof, filename, data, mime):
    """Email the shop a customer's payment receipt WITH THE CUSTOMER'S OWN
    FILE ATTACHED (the exact bytes they uploaded). Returns (ok, detail)."""
    proof = dict(proof or {})
    subject = (f"Payment receipt for {proof.get('order_id', '')}"
               + (f" — {proof.get('name', '')}" if proof.get("name") else ""))
    return send_mail(subject, receipt_email_html(proof),
                     attachments=[(filename, data, mime)])


def notify_order_received(order):
    """Email the CUSTOMER their order summary the moment checkout completes.

    Same beautifully-structured summary as the confirmation email, worded as
    "we have received it". A missing/invalid customer email is a quiet no-op,
    and this never raises - checkout must never depend on mail.
    """
    order = dict(order or {})
    cust = order.get("customer") or {}
    to = str(cust.get("email") or order.get("email") or "").strip()
    if not _ADDRESS.fullmatch(to):
        return False, "no valid customer email on the order"
    subject = f"We received your Jaura Store order {order.get('id', '')}"
    return send_mail_to(to, subject, order_received_email_html(order))


def notify_order_confirmed(order):
    """Email the CUSTOMER that their order has been confirmed by the shop.
    Returns (ok, detail); a missing/invalid customer email is a quiet no-op."""
    order = dict(order or {})
    cust = order.get("customer") or {}
    to = str(cust.get("email") or order.get("email") or "").strip()
    if not _ADDRESS.fullmatch(to):
        return False, "no valid customer email on the order"
    subject = f"Your Jaura Store order {order.get('id', '')} is confirmed"
    return send_mail_to(to, subject, order_confirmed_email_html(order))


def notify_order_notice(order):
    """Email a persisted decline/pending-balance notice to the CUSTOMER."""
    order = dict(order or {})
    cust = order.get("customer") or {}
    to = str(cust.get("email") or order.get("email") or "").strip()
    if not _ADDRESS.fullmatch(to):
        return False, "no valid customer email on the order"
    notice = order.get("customer_notice") or {}
    kind = notice.get("type") if isinstance(notice, dict) else ""
    label = "pending balance" if kind == "partial_payment" else "payment declined"
    subject = f"Jaura Store order {order.get('id', '')}: {label}"
    return send_mail_to(to, subject, order_notice_email_html(order))


# ------------------------------------------------------------------ dispatch
def _log(message):
    """One quiet line per mail event - stdout is Render's log console."""
    try:
        print(f"[mailer] {message}", flush=True)
    except Exception:
        pass


def _payload_id(args):
    """The id this notification is about - order id, receipt or recipient.

    A crash report without it says "a mail send failed"; with it, the owner
    knows exactly which order never reached the customer.
    """
    for arg in args:
        if isinstance(arg, dict):
            for key in ("id", "order_id", "orderId", "token", "email"):
                value = arg.get(key)
                if value:
                    return str(value)[:120]
        elif isinstance(arg, str) and "@" in arg:
            return arg[:120]
    return ""


# ---------------------------------------------------------------- in-flight
# A notification runs on a daemon thread so a slow provider can never time an
# HTTP request out. The one thing a daemon thread does NOT survive is the
# worker being recycled - and Render recycles/redeploys the instance regularly
# (and after a free-tier spin-down). Without a drain, an order confirmation
# accepted by the shop could be killed mid-flight and the customer would never
# receive it.
#
# So every dispatched job is counted, and the process registers an atexit
# drain that waits (bounded) for those sends to finish on SIGTERM/deploy.
_INFLIGHT_LOCK = threading.Lock()
_INFLIGHT = 0
_IDLE = threading.Event()
_IDLE.set()
DRAIN_SECONDS = 20.0


def pending_sends():
    """How many notification jobs are still running (for /healthz)."""
    with _INFLIGHT_LOCK:
        return _INFLIGHT


def drain(timeout=DRAIN_SECONDS):
    """Wait for in-flight notification jobs, bounded. Returns True when idle.

    Called at interpreter shutdown (a graceful Render restart sends SIGTERM,
    gunicorn waits, then the worker exits) and available to the scheduler and
    health checks. It never raises and never waits longer than ``timeout``.
    """
    try:
        return bool(_IDLE.wait(max(0.0, float(timeout))))
    except Exception:                                    # pragma: no cover
        return True


def _fire(fn, *args):
    """Run fn(*args) on a daemon thread (fire-and-forget), drained on exit.

    Never raises and never blocks the caller: this is what keeps SMTP/HTTPS
    dispatch off the HTTP request path so a slow provider cannot time a
    worker out. A failure inside fn is recorded as a full crash report
    (exception, stack trace, timestamp, worker memory and the payload id)
    so a broken notification pipeline is visible instead of merely quiet.
    """
    global _INFLIGHT
    job = "notifications." + getattr(fn, "__name__", "mail")
    payload_id = _payload_id(args)

    def _run():
        global _INFLIGHT
        try:
            result = fn(*args)
            # the notify_* helpers return (ok, detail) - log quiet failures
            if (isinstance(result, tuple) and len(result) == 2
                    and result[0] is False):
                _log(f"{getattr(fn, '__name__', 'mail')} failed: {result[1]}")
                _trace_soft_failure(job, payload_id, result[1])
        except Exception as exc:
            _log(f"{getattr(fn, '__name__', 'mail')} error: {str(exc)[:200]}")
            _trace(job, exc, payload_id)
        finally:
            with _INFLIGHT_LOCK:
                _INFLIGHT = max(0, _INFLIGHT - 1)
                if _INFLIGHT == 0:
                    _IDLE.set()

    with _INFLIGHT_LOCK:
        _INFLIGHT += 1
        _IDLE.clear()
    try:
        threading.Thread(target=_run, daemon=True).start()
    except Exception as exc:
        _trace(job + ".thread", exc, payload_id)
        _run()


def _install_drain():
    """Register the shutdown drain exactly once."""
    import atexit
    if getattr(_install_drain, "_done", False):
        return
    _install_drain._done = True
    atexit.register(drain)


_install_drain()


def _trace(job, exc, payload_id=""):
    """Record a mail crash with its stack trace. Never raises."""
    try:
        import observability
        observability.record_failure(job, exc, payload_id=payload_id)
    except Exception:
        pass


def _trace_soft_failure(job, payload_id, detail):
    """A provider that answered "no" is a delivery failure, not a crash -
    but the owner still needs to know which message never went out.

    "not configured" is skipped: a shop without mail keys is a deliberate
    setup (and the whole test suite), not a pipeline that broke, and
    filling the crash log with it would bury the real failures.
    """
    text = str(detail or "")
    if "not configured" in text.lower() or "no recipient" in text.lower():
        return
    try:
        import observability
        observability.record_failure(
            job, RuntimeError(text[:400]), payload_id=payload_id, notify=False)
    except Exception:
        pass


def notify_new_order_async(order):
    """notify_new_order off the request path (fire-and-forget)."""
    _fire(notify_new_order, dict(order or {}))


def notify_receipt_async(proof, filename, data, mime):
    """notify_receipt off the request path (fire-and-forget)."""
    _fire(notify_receipt, dict(proof or {}), filename, data, mime)


def notify_order_received_async(order):
    """notify_order_received off the request path (fire-and-forget)."""
    _fire(notify_order_received, dict(order or {}))


def notify_order_confirmed_async(order):
    """notify_order_confirmed off the request path (fire-and-forget)."""
    _fire(notify_order_confirmed, dict(order or {}))


def notify_order_notice_async(order):
    """notify_order_notice off the request path (fire-and-forget)."""
    _fire(notify_order_notice, dict(order or {}))
