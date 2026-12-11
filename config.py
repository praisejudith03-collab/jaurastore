import os
import secrets
from dotenv import load_dotenv

load_dotenv(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env"))

ROOT = os.path.dirname(os.path.abspath(__file__))

def _emails():
    # ADMIN_EMAIL is the canonical owner-notification address. Keep the plural
    # alias for backwards compatibility with existing deployments.
    raw = os.environ.get("ADMIN_EMAIL") or os.environ.get("ADMIN_EMAILS", "jaurastore@gmail.com")
    out = []
    for part in raw.split(","):
        e = part.strip().lower()
        if e and e not in out:
            out.append(e)
    return out or ["jaurastore@gmail.com"]

class Config:
    # Insecure development default: ONLY ever used outside production. A
    # production deployment without SECRET_KEY set used to boot silently
    # with this repository-public string - and that key signs admin session
    # cookies, so anyone could forge one. In production an unset key now
    # becomes a random per-boot secret (sessions simply require signing in
    # again after a restart) and the boot log screams about it, so a
    # forgotten environment variable can never become a forgeable store.
    _INSECURE_DEFAULT_KEY = "dev-insecure-key-change-me"
    _env_secret_key = (os.environ.get("SECRET_KEY") or "").strip()
    if _env_secret_key:
        SECRET_KEY = _env_secret_key
        SECRET_KEY_IS_RANDOM_FALLBACK = False
    else:
        SECRET_KEY_IS_RANDOM_FALLBACK = (os.environ.get("FLASK_ENV", "development") == "production")
        SECRET_KEY = secrets.token_hex(32) if SECRET_KEY_IS_RANDOM_FALLBACK else _INSECURE_DEFAULT_KEY
    ENV = os.environ.get("FLASK_ENV", "development")
    DB_PATH = os.environ.get("DB_PATH", os.path.join(ROOT, "data", "jaura.db"))
    # Every product an admin adds or edits lives here. On a host with an
    # ephemeral filesystem (Render, Heroku) point this at the persistent disk
    # or the catalogue resets on every deploy.
    CATALOG_PATH = os.environ.get("CATALOG_PATH", os.path.join(ROOT, "data", "catalog.json"))
    ADMIN_EMAILS = _emails()
    ADMIN_EMAIL = ADMIN_EMAILS[0]

    # WhatsApp order notifications (either provider; see whatsapp.py)
    WHATSAPP_TOKEN = os.environ.get("WHATSAPP_TOKEN", "")
    WHATSAPP_PHONE_ID = os.environ.get("WHATSAPP_PHONE_ID", "")
    WHATSAPP_CALLMEBOT_KEY = os.environ.get("WHATSAPP_CALLMEBOT_KEY", "")

    # Canonical WhatsApp destinations (digits only, as required by wa.me and
    # provider APIs). These are intentionally pinned rather than editable via
    # an old environment/Supabase value: stale settings previously reintroduced
    # the invalid Benin "01" prefix and made chat buttons fail.
    WHATSAPP_NOTIFY_NUMBER = "22968953110"

    # ------------------------------------------ customer-facing WhatsApp lines
    #   Nigeria            -> +234 916 167 0236
    #   Benin  /  Togo     -> +229 68 95 31 10
    WHATSAPP_NUMBER_NG = "2349161670236"
    WHATSAPP_NUMBER_BJ = "22968953110"

    # In-process scheduler (keep-alive, maintenance + midnight backup)
    SCHEDULER_ENABLED = os.environ.get("SCHEDULER_ENABLED", "1") != "0"

    SITE_ORIGIN = os.environ.get("SITE_ORIGIN", "http://localhost:8080")
    # Keep the free host awake: the scheduler pings SITE_ORIGIN/healthz on each
    # tick. Defaults to on when SITE_ORIGIN is set; "0" disables it.
    KEEP_ALIVE = os.environ.get("KEEP_ALIVE", "1" if SITE_ORIGIN and SITE_ORIGIN != "http://localhost:8080" else "0")

    # ------------------------------------- Google reCAPTCHA v2 (INVISIBLE)
    # The shop uses reCAPTCHA v2 rendered INVISIBLY (size: "invisible"): there
    # is no "I'm not a robot" box on the page, the widget mints a token when
    # the shopper submits. Register the site at
    # https://www.google.com/recaptcha/admin as
    #   label:   Jaura Store checkout v2
    #   type:    reCAPTCHA v2 -> "Invisible reCAPTCHA badge"
    #   domains: jaurastore.com.ng AND www.jaurastore.com.ng
    # then set both keys below (Render -> Environment). The site key is public
    # (sent to the browser via /api/config); the secret key stays server-side.
    #
    # A v3 key behind the v2 widget is exactly what makes Google answer
    # "Invalid key type" - the keys must come from a v2 Invisible site.
    #
    # When the keys are not configured the widget never renders and the checks
    # are skipped entirely, so local dev, static hosting and the test suite
    # keep working without any Google account.
    # The shop's own reCAPTCHA v2 Invisible site key. A site key is public —
    # /api/config hands it to the browser and it lands in the rendered page
    # anyway — so keeping it here is safe, and it means the invisible widget
    # still renders on a host where the environment variable was never filled
    # in. A value set in the environment (Render dashboard) wins.
    RECAPTCHA_SITE_KEY = os.environ.get(
        "RECAPTCHA_SITE_KEY",
        "6LciyqUtAAAAALVwLeDPSeXedLAE6ziEU8knio5h")
    RECAPTCHA_SECRET_KEY = os.environ.get("RECAPTCHA_SECRET_KEY", "")
    # v2 invisible responses carry no score (only success true/false), so this
    # threshold is inert for v2 and kept only so a v3 key still behaves
    # sensibly if one is ever configured by mistake.
    RECAPTCHA_MIN_SCORE = float(os.environ.get("RECAPTCHA_MIN_SCORE", "0.3") or 0.3)
    # When "1", requests WITHOUT a token are rejected too. LEAVE THIS OFF:
    # queued offline orders (whose token expired while the phone had no
    # signal) must still arrive, and checkout is never blocked behind the
    # widget. Failed verifications are always rejected.
    RECAPTCHA_REQUIRED = os.environ.get("RECAPTCHA_REQUIRED", "") == "1"

    # ------------------------------------------------------------ Supabase
    # When SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_KEY) are set,
    # the catalogue, carts, orders and admin auth are stored in Supabase
    # instead of the local SQLite DB / JSON files. The app keeps working (with
    # the existing local persistence) when they are not configured, so a fresh
    # checkout and the test suite run without any credentials.
    #
    # SUPABASE_SERVICE_ROLE_KEY is the canonical server-side key. `SUPABASE_KEY`
    # is accepted as an alias (some providers / dashboards name it that way) so
    # either spelling enables the Supabase backend. The value is read at import
    # time, so it also picks up runtime/process environment variables in
    # production where .env is not present.
    SUPABASE_URL = os.environ.get("SUPABASE_URL", "").rstrip("/")
    SUPABASE_ANON_KEY = os.environ.get("SUPABASE_ANON_KEY", "")
    SUPABASE_SERVICE_ROLE_KEY = (
        os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
        or os.environ.get("SUPABASE_KEY", "")
    )
    # True only when a URL + service role key are configured. Access it as a
    # plain class attribute (not a @property, which the class access would
    # return the descriptor object for and always be truthy).
    SUPABASE_ENABLED = bool(SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY)

    # ---------------------------------------------------------- uploads
    UPLOAD_MODE = os.environ.get("UPLOAD_MODE", "supabase").lower()
    UPLOAD_DIR = os.environ.get("UPLOAD_DIR", "data/uploads")
    S3_BUCKET = os.environ.get("S3_BUCKET", "")
    S3_REGION = os.environ.get("S3_REGION", "auto")
    S3_ENDPOINT = os.environ.get("S3_ENDPOINT", "")
    S3_ACCESS_KEY = os.environ.get("S3_ACCESS_KEY", "")
    S3_SECRET_KEY = os.environ.get("S3_SECRET_KEY", "")
    S3_PUBLIC_BASE = os.environ.get("S3_PUBLIC_BASE", "")

    # ----------------------------------------- supplier watchdog cron/API auth
    # The externally-pinged supplier watchdog endpoint
    # (/api/admin/watchdog/run) accepts a signed-in admin OR this bearer token.
    # Keep it long and random; it lives only in the environment (Render) and
    # the GitHub Actions secret of the same name.
    WATCHDOG_TOKEN = (os.environ.get("WATCHDOG_TOKEN", "")
                      or os.environ.get("SUPPLIER_WATCHDOG_TOKEN", "")).strip()

    # ------------------------------------------------- GitHub repo sync
    # When the shop is configured to push its product/data state back to the
    # GitHub repository (so admin edits survive a redeploy and stay in sync
    # with Supabase), these are read by repo_sync.py. They are optional: the
    # data files are still regenerated and committed locally without them.
    GITHUB_TOKEN = os.environ.get("GITHUB_TOKEN", "") or os.environ.get("GITHUB_API_TOKEN", "")
    GITHUB_REPOSITORY = os.environ.get("GITHUB_REPOSITORY", "")
    GITHUB_BRANCH = os.environ.get("GITHUB_BRANCH", "main")
    # Optional "Name <email>" used by repo_sync for the commit author.
    GITHUB_COMMITTER = os.environ.get("GITHUB_COMMITTER", "")
    # When set, admin product mutations also trigger a best-effort repo sync
    # (regenerate js/products-data.js + commit any changed data files).
    REPO_SYNC_ON_WRITE = (os.environ.get("REPO_SYNC_ON_WRITE", "1") or "1") == "1"

    # ------------------------------------------------- shop email (orders/receipts)
    # Every paid order and every customer-uploaded payment receipt is emailed
    # to the shop; the receipt email carries THE CUSTOMER'S OWN FILE as an
    # attachment. When an admin confirms an order the CUSTOMER gets a
    # confirmation email at their checkout address. Render's free/starter
    # instances block outbound SMTP ports (25/465/587), so mail goes over
    # HTTPS first - Resend (RESEND_API_KEY), then Brevo (BREVO_API_KEY) -
    # and only falls back to SMTP when no HTTPS provider is configured.
    # MAIL_FROM must be a sender the provider has verified. Owner alerts use
    # ADMIN_EMAIL. Customer and campaign messages always use their explicit
    # recipient; there is no global destination override. All dispatch runs on
    # daemon threads - see mailer.py and ENVIRONMENT_VARIABLES.md.
    MAIL_FROM = os.environ.get("MAIL_FROM", "")
    RESEND_API_KEY = os.environ.get("RESEND_API_KEY", "")
    BREVO_API_KEY = os.environ.get("BREVO_API_KEY", "")
    SMTP_HOST = os.environ.get("SMTP_HOST", "")
    SMTP_PORT = int(os.environ.get("SMTP_PORT", "587") or 587)
    SMTP_USER = os.environ.get("SMTP_USER", "")
    SMTP_PASS = os.environ.get("SMTP_PASS", "")

    # ---------------------------------------- Meta Conversions API (CAPI)
    # Server-side standard events (ViewContent, AddToCart, InitiateCheckout,
    # Purchase) are posted to Meta from the server, in the background, so an
    # ad blocker, an in-app browser or a dropped mobile connection can no
    # longer delete a December campaign's attribution. The browser pixel and
    # the server payload carry the SAME `event_id`; that pair is what Meta
    # deduplicates, so one sale is counted once, not twice.
    #
    # META_PIXEL_ID is the dataset/pixel id (public: the browser needs it).
    # META_CAPI_ACCESS_TOKEN is the Conversions API token from Events Manager
    # -> Settings -> Conversions API -> "Generate access token". It is a
    # secret and must only ever live in the host's environment.
    # META_CAPI_TEST_EVENT_CODE sends copies to the Events Manager "Test
    # events" tab; leave it empty in production so test events are not
    # counted twice during a live campaign.
    META_PIXEL_ID = (os.environ.get("META_PIXEL_ID", "")
                     or os.environ.get("META_DATASET_ID", "")).strip()
    META_CAPI_ACCESS_TOKEN = (os.environ.get("META_CAPI_ACCESS_TOKEN", "")
                              or os.environ.get("META_ACCESS_TOKEN", "")).strip()
    META_CAPI_TEST_EVENT_CODE = os.environ.get("META_CAPI_TEST_EVENT_CODE", "").strip()
    META_CAPI_API_VERSION = os.environ.get("META_CAPI_API_VERSION", "v21.0").strip() or "v21.0"
    # A hard kill switch: "0" stops every outbound Meta call without touching
    # the storefront (the pixel keeps working, the server stays silent).
    META_CAPI_ENABLED = (os.environ.get("META_CAPI_ENABLED", "1").strip().lower()
                         not in ("0", "false", "no", "off"))

    @classmethod
    def meta_configured(cls):
        """True when a server-side event can actually be delivered."""
        return bool(cls.META_CAPI_ENABLED and cls.META_PIXEL_ID
                    and cls.META_CAPI_ACCESS_TOKEN)

    # --------------------------------------------------------- analytics
    ANALYTICS_RETENTION_DAYS = int(os.environ.get("ANALYTICS_RETENTION_DAYS", "400") or 400)
    LIVE_WINDOW_SECONDS = 120      # a visitor counts as "on the site" this long

    SESSION_COOKIE_HTTPONLY = True
    SESSION_COOKIE_SAMESITE = "Lax"
    SESSION_COOKIE_SECURE = ENV == "production"
    PERMANENT_SESSION_LIFETIME = 60 * 60 * 24 * 365

    # ------------------------------------------------- permanent admin auth
    # The admin passwords are held by the Render environment only.
    # ADMIN_MASTER_PASSWORD is the PRIMARY master password; ADMIN_BOOTSTRAP_PASSWORD
    # is the secondary/permanent fallback. Both are read dynamically on every
    # attempt by auth.verify_login(); these attributes are informational and
    # are never used to persist or rotate a password. No default: a default
    # would publish the password in this public repository.
    ADMIN_MASTER_PASSWORD = os.environ.get("ADMIN_MASTER_PASSWORD", "")
    ADMIN_BOOTSTRAP_PASSWORD = os.environ.get("ADMIN_BOOTSTRAP_PASSWORD", "")

    LOW_STOCK_THRESHOLD = 5

    # Deprecated compatibility setting. Inventory is a safety invariant now:
    # no environment value may disable cart/checkout stock validation.
    ENFORCE_STOCK = True
