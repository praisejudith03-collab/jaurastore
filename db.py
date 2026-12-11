"""SQLite access layer. All statements are parameterised (no string-built SQL)."""
import os, sqlite3, threading
from config import Config

_local = threading.local()
SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS rate_limits (
  key        TEXT    NOT NULL,
  action     TEXT    NOT NULL,
  hits       INTEGER NOT NULL DEFAULT 0,
  window_end REAL    NOT NULL,
  PRIMARY KEY (key, action)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  actor  TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  ip     TEXT,
  at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);

CREATE TABLE IF NOT EXISTS product_views (
  product_id TEXT PRIMARY KEY,
  views      INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_views_count ON product_views(views DESC);

CREATE TABLE IF NOT EXISTS variant_stock (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id   TEXT NOT NULL,
  variant_key  TEXT NOT NULL DEFAULT '__default__',
  variant_label TEXT,
  qty          INTEGER NOT NULL DEFAULT 0,
  low_threshold INTEGER NOT NULL DEFAULT 5,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(product_id, variant_key)
);
CREATE INDEX IF NOT EXISTS idx_stock_pid ON variant_stock(product_id);

CREATE TABLE IF NOT EXISTS activity_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,
  product_id  TEXT,
  product_name TEXT,
  city        TEXT,
  qty         INTEGER DEFAULT 1,
  at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_activity_at ON activity_events(at DESC);

CREATE TABLE IF NOT EXISTS orders (
  id           TEXT PRIMARY KEY,
  payload      TEXT NOT NULL,
  email        TEXT,
  customer_name TEXT,
  phone        TEXT,
  country      TEXT,
  city         TEXT,
  zone         TEXT,
  address      TEXT,
  note         TEXT,
  payment      TEXT,
  proof_url    TEXT,
  items_count  INTEGER NOT NULL DEFAULT 0,
  total        REAL,
  currency     TEXT,
  source       TEXT NOT NULL DEFAULT 'web',
  status       TEXT NOT NULL DEFAULT 'pending',
  at           TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  customer_user_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_at ON orders(at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_user_id);
-- Review gating looks an order up by the email the buyer typed, and the
-- customer-facing order history filters the same column - without this index
-- every review submit scanned the whole orders table.
CREATE INDEX IF NOT EXISTS idx_orders_email ON orders(email);

-- Carts with an email entered during checkout. A cart is eligible for one
-- reminder after twenty quiet minutes; `reminder_sent` is intentionally explicit
-- so retries and scheduler runs cannot email the same cart twice.
CREATE TABLE IF NOT EXISTS abandoned_carts (
  token             TEXT PRIMARY KEY,
  email             TEXT NOT NULL,
  customer_name     TEXT,
  items             TEXT NOT NULL,
  currency          TEXT,
  total             REAL,
  last_activity_at  TEXT NOT NULL,
  reminder_sent     INTEGER NOT NULL DEFAULT 0,
  reminder_sent_at  TEXT,
  converted_at      TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_abandoned_due ON abandoned_carts(reminder_sent, last_activity_at);
CREATE INDEX IF NOT EXISTS idx_abandoned_email ON abandoned_carts(email);

-- Campaigns sent from Admin -> Marketing. Content is stored for audit, while
-- recipient emails are never stored in the log; only the count is retained.
CREATE TABLE IF NOT EXISTS marketing_campaigns (
  id                TEXT PRIMARY KEY,
  campaign_type     TEXT NOT NULL CHECK (campaign_type IN ('abandoned_cart', 'price_drop', 'new_arrivals', 'customer_appreciation')),
  subject           TEXT NOT NULL,
  content           TEXT NOT NULL,
  recipient_count   INTEGER NOT NULL DEFAULT 0,
  sent_count        INTEGER NOT NULL DEFAULT 0,
  failed_count      INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'sent',
  sent_at           TEXT NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_campaigns_sent_at ON marketing_campaigns(sent_at DESC);

-- Addresses that asked not to receive promotional campaigns. The address is
-- retained only as a suppression key so a later import cannot re-subscribe it.
-- Per-recipient send log for a broadcast. The campaign row's counters say how
-- many went out; this says WHO, which is what makes a big broadcast resumable
-- after a restart or a redeploy (already-sent addresses are skipped, so nobody
-- gets the same promotion twice) and what lets a failed address be retried on
-- its own. Addresses live here only as the key of a send record.
CREATE TABLE IF NOT EXISTS marketing_campaign_sends (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id TEXT NOT NULL,
  email       TEXT NOT NULL COLLATE NOCASE,
  status      TEXT NOT NULL DEFAULT 'sent',
  detail      TEXT,
  at          TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(campaign_id, email)
);
CREATE INDEX IF NOT EXISTS idx_campaign_sends_campaign ON marketing_campaign_sends(campaign_id);

-- Durable outbox for server-side Meta (Conversions API) events.
-- The request path only ever INSERTs a row here and hands the HTTP call to the
-- task queue, so neither a shopper's checkout nor an owner's admin action can
-- wait on graph.facebook.com. `event_id` is the deduplication key Meta uses to
-- collapse a browser-pixel event and its server twin; UNIQUE(event_name,
-- event_id) makes our own retries idempotent too (the analytics batch is
-- re-sent from localStorage after a timeout, and that must not double-count).
CREATE TABLE IF NOT EXISTS meta_events (
  id          TEXT PRIMARY KEY,
  event_name  TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  event_time  INTEGER NOT NULL,
  payload     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'queued',
  attempts    INTEGER NOT NULL DEFAULT 0,
  detail      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_events_dedupe ON meta_events(event_name, event_id);
CREATE INDEX IF NOT EXISTS idx_meta_events_status ON meta_events(status, attempts);

-- Variant-level shop inventory alert ledger. One row per product+variant
-- episode that is low or out, so a colour that stays sold out for a week
-- emails the owner once, and a restock closes the episode (the next drop is
-- news again). Never a product write: this module is alert-only.
CREATE TABLE IF NOT EXISTS inventory_alerts (
  key           TEXT PRIMARY KEY,
  product_id    TEXT NOT NULL,
  product_name  TEXT,
  sku           TEXT,
  option        TEXT,
  option_label  TEXT,
  level         TEXT NOT NULL,
  qty           INTEGER NOT NULL DEFAULT 0,
  product_total INTEGER NOT NULL DEFAULT 0,
  first_at      TEXT,
  changed_at    TEXT,
  last_at       TEXT,
  pending       INTEGER NOT NULL DEFAULT 0,
  claimed_at    TEXT,
  claim_id      TEXT,
  emailed_at    TEXT,
  emailed_level TEXT,
  seen_at       TEXT,
  seen_level    TEXT
);
CREATE INDEX IF NOT EXISTS idx_inventory_alerts_product ON inventory_alerts(product_id);
CREATE INDEX IF NOT EXISTS idx_inventory_alerts_pending ON inventory_alerts(pending, level);

-- Supplier stock CHANGE history. One row per observed supplier transition:
-- went out of stock, stock reduced, or back in stock. Unlike the diagnostic
-- supplier_status badge this keeps the old and new supplier quantity, so the
-- Admin Supplier Stock Alerts screen (and its filters) can show exactly what
-- changed, when, and for which variant. Mirrored to Supabase's
-- public.supplier_stock_alerts table; this local copy is the offline/boot
-- fallback, never the source of truth in production.
CREATE TABLE IF NOT EXISTS supplier_stock_alerts (
  id           TEXT PRIMARY KEY,
  product_id   TEXT NOT NULL,
  product_name TEXT,
  sku          TEXT,
  variant      TEXT,
  variant_key  TEXT,
  change_type  TEXT NOT NULL,
  old_stock    INTEGER,
  new_stock    INTEGER,
  supplier_url TEXT,
  status       TEXT NOT NULL DEFAULT 'unread',
  created_at   TEXT NOT NULL,
  emailed_at   TEXT,
  resolved_at  TEXT,
  resolved_by  TEXT
);
CREATE INDEX IF NOT EXISTS idx_supplier_stock_alerts_status
  ON supplier_stock_alerts(status, change_type, created_at);
CREATE INDEX IF NOT EXISTS idx_supplier_stock_alerts_product
  ON supplier_stock_alerts(product_id, created_at);

-- Last supplier quantity seen per product+variant. The watchdog compares each
-- fresh reading against this ledger; without it a sweep could only report the
-- current level, never the three changes the owner asked to be told about.
CREATE TABLE IF NOT EXISTS supplier_watch_readings (
  key          TEXT PRIMARY KEY,
  product_id   TEXT NOT NULL,
  variant_key  TEXT,
  qty          INTEGER NOT NULL,
  checked_at   TEXT,
  product_name TEXT,
  supplier_url TEXT
);

CREATE TABLE IF NOT EXISTS marketing_suppressions (
  email       TEXT PRIMARY KEY COLLATE NOCASE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS customers (
  id                  TEXT PRIMARY KEY,
  email               TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash       TEXT NOT NULL,
  name                TEXT,
  phone               TEXT,
  country             TEXT,
  city                TEXT,
  delivery_address    TEXT,
  preferred_currency  TEXT NOT NULL DEFAULT 'NGN',
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);

-- Payment receipts uploaded from the public checkout. The original file is
-- kept together with everything the customer typed.
CREATE TABLE IF NOT EXISTS payment_proofs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   TEXT,
  name       TEXT,
  phone      TEXT,
  email      TEXT,
  method     TEXT,
  items      TEXT,
  quantity   TEXT,
  amount     TEXT,
  note       TEXT,
  file_url   TEXT,
  file_name  TEXT,
  file_size  INTEGER,
  mime       TEXT,
  at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_proof_at ON payment_proofs(at DESC);
CREATE INDEX IF NOT EXISTS idx_proof_order ON payment_proofs(order_id);

-- ---------------------------------------------------------------- analytics
-- One row per browser (vid cookie). Used for "unique visitors".
CREATE TABLE IF NOT EXISTS visitors (
  vid       TEXT PRIMARY KEY,
  first_at  TEXT NOT NULL,
  last_at   TEXT NOT NULL,
  sessions  INTEGER NOT NULL DEFAULT 1,
  city      TEXT,
  region    TEXT,
  country   TEXT,
  referrer  TEXT,
  ua        TEXT
);
CREATE INDEX IF NOT EXISTS idx_visitors_last ON visitors(last_at DESC);

-- Every page view.
CREATE TABLE IF NOT EXISTS page_views (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  vid     TEXT,
  sid     TEXT,
  path    TEXT,
  page    TEXT,
  ref     TEXT,
  city    TEXT,
  country TEXT,
  day     TEXT NOT NULL,
  at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pv_day ON page_views(day);
CREATE INDEX IF NOT EXISTS idx_pv_path ON page_views(path);
CREATE INDEX IF NOT EXISTS idx_pv_vid ON page_views(vid);

-- Engagement: product views, add-to-cart, checkout attempts, purchases.
CREATE TABLE IF NOT EXISTS events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  type         TEXT NOT NULL,
  vid          TEXT,
  sid          TEXT,
  product_id   TEXT,
  product_name TEXT,
  page         TEXT,
  path         TEXT,
  value        REAL,
  currency     TEXT,
  city         TEXT,
  country      TEXT,
  day          TEXT NOT NULL,
  at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ev_type_day ON events(type, day);
CREATE INDEX IF NOT EXISTS idx_ev_product ON events(product_id);
CREATE INDEX IF NOT EXISTS idx_ev_at ON events(at DESC);

-- What customers typed into the shop search box. Kept permanently (subject
-- to the analytics retention window) and mirrored to Supabase, so the owner
-- can see the demand the catalogue is not answering. No shopper identity
-- beyond the anonymous visitor cookie is stored.
CREATE TABLE IF NOT EXISTS search_queries (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  vid      TEXT,
  sid      TEXT,
  q        TEXT NOT NULL,
  q_norm   TEXT NOT NULL,
  results  INTEGER NOT NULL DEFAULT 0,
  category TEXT,
  city     TEXT,
  country  TEXT,
  day      TEXT NOT NULL,
  at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_search_day ON search_queries(day);
CREATE INDEX IF NOT EXISTS idx_search_norm ON search_queries(q_norm);
CREATE INDEX IF NOT EXISTS idx_search_at ON search_queries(at DESC);

-- Running totals that must never restart at zero. page_views/events carry a
-- retention window and can be pruned or restored; these counters are the
-- store's lifetime odometer and are only ever incremented.
CREATE TABLE IF NOT EXISTS analytics_counters (
  name       TEXT PRIMARY KEY,
  value      INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Background-job crash log. A scheduler tick, a notification send or any
-- other worker that raises lands here with its traceback, so "the workers
-- are not healthy" can be diagnosed from the admin portal and /healthz
-- instead of a lost stdout line on a recycled dyno.
CREATE TABLE IF NOT EXISTS job_failures (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job        TEXT NOT NULL,
  worker     TEXT,
  payload_id TEXT,
  error_type TEXT,
  message    TEXT,
  traceback  TEXT,
  rss_mb     REAL,
  attempt    INTEGER NOT NULL DEFAULT 1,
  host       TEXT,
  at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_failures_at ON job_failures(at DESC);
CREATE INDEX IF NOT EXISTS idx_job_failures_job ON job_failures(job);

-- Heartbeat table: who is on the site right now.
CREATE TABLE IF NOT EXISTS presence (
  vid     TEXT PRIMARY KEY,
  sid     TEXT,
  page    TEXT,
  path    TEXT,
  city    TEXT,
  country TEXT,
  at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_presence_at ON presence(at DESC);

-- Verified customer product reviews (only shoppers who bought the product).
CREATE TABLE IF NOT EXISTS product_reviews (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL,
  order_id   TEXT,
  email      TEXT NOT NULL,
  name       TEXT,
  rating     INTEGER NOT NULL DEFAULT 5,
  title      TEXT,
  body       TEXT,
  -- Moderation flag. A hidden review is kept (it is a real customer's
  -- verified purchase) but not shown on the storefront.
  hidden     INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Nullable with no default: SQLite refuses ADD COLUMN with a non-constant
  -- default, and this column has to be ALTERable into an existing database.
  -- Every write path sets it explicitly.
  updated_at TEXT,
  UNIQUE(product_id, email)
);
CREATE INDEX IF NOT EXISTS idx_reviews_pid ON product_reviews(product_id);

-- Referral codes: minted automatically when an order reaches the minimum
-- spend. `uses` counts successful purchases made with the code.
CREATE TABLE IF NOT EXISTS referral_codes (
  code           TEXT PRIMARY KEY,
  email          TEXT NOT NULL,
  name           TEXT,
  uses           INTEGER NOT NULL DEFAULT 0,
  reward_issued  INTEGER NOT NULL DEFAULT 0,
  reward_coupon  TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_referral_email ON referral_codes(email);

-- Discount coupons: manual (admin-made) and automatic referrer rewards.
CREATE TABLE IF NOT EXISTS coupons (
  code       TEXT PRIMARY KEY,
  percent    INTEGER NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'manual',
  email      TEXT,
  note       TEXT,
  active     INTEGER NOT NULL DEFAULT 1,
  max_uses   INTEGER,
  uses       INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Coupon redemption log. `coupons.uses` stays the fast counter for the
-- max_uses check, but a counter cannot answer "which order used this code" and
-- cannot stop a retried order from counting twice. UNIQUE(code, order_id) is
-- what makes a redemption idempotent: the INSERT OR IGNORE in
-- growth.record_code_use reports 0 rows affected on a replay, and only a real
-- insert increments the counter.
CREATE TABLE IF NOT EXISTS coupon_uses (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  code     TEXT NOT NULL,
  email    TEXT,
  order_id TEXT NOT NULL,
  percent  INTEGER,
  used_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(code, order_id)
);
CREATE INDEX IF NOT EXISTS idx_coupon_uses_code ON coupon_uses(code, used_at);
-- Reversing a redemption (order deleted / declined) deletes by order_id.
CREATE INDEX IF NOT EXISTS idx_coupon_uses_order ON coupon_uses(order_id);
--
-- Growth module settings (referral / coupons), key-value.
CREATE TABLE IF NOT EXISTS growth_settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);
--
-- Delivery zones and their fare ranges. Editable from the Admin Portal and
-- served to the storefront by GET /api/site, so checkout.html no longer
-- hardcodes the fare list. The fare is a RANGE, not a fixed price: transport
-- varies with weight, and the exact figure is confirmed with the customer
-- after payment. `kind` decides how checkout treats the row:
--   delivery - a quoted range, min..max in `currency`
--   pickup   - no fare (free collection)
--   quote    - fare must be agreed with the customer, no range published
CREATE TABLE IF NOT EXISTS delivery_zones (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  currency   TEXT NOT NULL DEFAULT 'CFA',
  fare_min   INTEGER NOT NULL DEFAULT 0,
  fare_max   INTEGER NOT NULL DEFAULT 0,
  kind       TEXT NOT NULL DEFAULT 'delivery',
  active     INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  note       TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
"""

# The zones the storefront has always shown, kept as the seed so a fresh
# database behaves exactly like the live one. Ids are stable slugs so orders
# keep resolving after a zone is renamed.
DEFAULT_DELIVERY_ZONES = [
    ("lagos-mainland", "Lagos Mainland", "NGN", 2000, 5000, "delivery", 1),
    ("lagos-island", "Lagos Island", "NGN", 3500, 6000, "delivery", 2),
    ("ng-other", "Other Nigeria", "NGN", 0, 0, "quote", 3),
    ("cotonou", "Cotonou", "CFA", 1000, 3000, "delivery", 4),
    ("calavi", "Calavi", "CFA", 1500, 3500, "delivery", 5),
    ("porto-novo", "Porto-Novo", "CFA", 1500, 3500, "delivery", 6),
    ("bj-other", "Other Benin", "CFA", 0, 0, "quote", 7),
    ("lome", "Lom\u00e9", "CFA", 2500, 3500, "delivery", 8),
    ("tg-other", "Other Togo", "CFA", 0, 0, "quote", 9),
    ("pickup-cotonou", "Pickup in Cotonou is free for lighter products",
     "CFA", 0, 0, "pickup", 10),
]

def connect():
    cx = getattr(_local, "conn", None)
    if cx is None:
        os.makedirs(os.path.dirname(Config.DB_PATH), exist_ok=True)
        cx = sqlite3.connect(Config.DB_PATH, timeout=15, check_same_thread=False)
        cx.row_factory = sqlite3.Row
        cx.execute("PRAGMA foreign_keys=ON")
        # Set per connection, not just in SCHEMA: the web workers serve
        # requests on several threads (gunicorn gthread), so a connection is
        # often opened by a thread that never ran init_db(). busy_timeout
        # makes a thread that meets a held write lock wait for it instead of
        # raising "database is locked" in front of a shopper at checkout.
        # journal_mode is deliberately NOT set here - WAL is persisted in the
        # database file by SCHEMA, and re-issuing it per connection leaves
        # -wal/-shm sidecars that outlive a test's temporary database.
        cx.execute("PRAGMA busy_timeout=15000")
        cx.execute("PRAGMA synchronous=NORMAL")
        _local.conn = cx
    return cx

def seed_delivery_zones():
    """Insert the default zones once. Idempotent: existing rows are untouched,
    so an admin's edited fares survive a restart."""
    for zid, name, cur, fmin, fmax, kind, order in DEFAULT_DELIVERY_ZONES:
        execute(
            "INSERT OR IGNORE INTO delivery_zones "
            "(id, name, currency, fare_min, fare_max, kind, active, sort_order) "
            "VALUES (?,?,?,?,?,?,1,?)",
            (zid, name, cur, fmin, fmax, kind, order))


def init_db():
    cx = connect()
    cx.executescript(SCHEMA)
    cx.commit()
    seed_delivery_zones()
    cx.commit()
    return cx

# Columns added to `orders` after the first release. CREATE TABLE IF NOT EXISTS
# will not touch an existing database, so these are applied by migrate().
ORDER_COLUMNS = {
    "customer_name": "TEXT",
    "phone": "TEXT",
    "country": "TEXT",
    "city": "TEXT",
    "zone": "TEXT",
    "address": "TEXT",
    "note": "TEXT",
    "payment": "TEXT",
    "proof_url": "TEXT",
    "items_count": "INTEGER NOT NULL DEFAULT 0",
    "source": "TEXT NOT NULL DEFAULT 'web'",
    "updated_at": "TEXT NOT NULL DEFAULT (datetime('now'))",
    "customer_user_id": "TEXT",
}


# Columns added to product_reviews after it was first shipped. A deployed
# database already has the table, so CREATE TABLE IF NOT EXISTS will not add
# them - they have to be ALTERed in.
REVIEW_COLUMNS = {
    "hidden": "INTEGER NOT NULL DEFAULT 0",
    "title": "TEXT",
    "updated_at": "TEXT",
}

# The table was first shipped as stars / note / at and the agreed contract is
# rating / body / created_at. RENAME COLUMN moves the data without touching a
# row, so an existing database is upgraded, not rebuilt.
REVIEW_RENAMES = (
    ("stars", "rating"),
    ("note", "body"),
    ("at", "created_at"),
)


def migrate():
    """Add or rename any missing column. Safe to run every boot."""
    added = 0
    cx = connect()
    cx.executescript(
        "CREATE TABLE IF NOT EXISTS customers ("
        "  id TEXT PRIMARY KEY,"
        "  email TEXT NOT NULL UNIQUE COLLATE NOCASE,"
        "  password_hash TEXT NOT NULL,"
        "  name TEXT, phone TEXT, country TEXT, city TEXT,"
        "  delivery_address TEXT,"
        "  preferred_currency TEXT NOT NULL DEFAULT 'NGN',"
        "  created_at TEXT NOT NULL DEFAULT (datetime('now')),"
        "  updated_at TEXT NOT NULL DEFAULT (datetime('now'))"
        ");"
        "CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);"
    )
    cx.commit()
    have = {r["name"] for r in query("PRAGMA table_info(orders)")}
    for col, ddl in ORDER_COLUMNS.items():
        if have and col not in have:
            execute(f"ALTER TABLE orders ADD COLUMN {col} {ddl}")
            added += 1
    try:
        execute("CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_user_id)")
    except Exception:
        pass
    rh = {r["name"] for r in query("PRAGMA table_info(product_reviews)")}
    if not rh:
        return added
    for old_col, new_col in REVIEW_RENAMES:
        if old_col in rh and new_col not in rh:
            execute(f"ALTER TABLE product_reviews RENAME COLUMN {old_col} TO {new_col}")
            rh.discard(old_col)
            rh.add(new_col)
            added += 1
    for col, ddl in REVIEW_COLUMNS.items():
        if col not in rh:
            execute(f"ALTER TABLE product_reviews ADD COLUMN {col} {ddl}")
            added += 1
    return added


def query(sql, params=()):
    return connect().execute(sql, params).fetchall()

def one(sql, params=()):
    return connect().execute(sql, params).fetchone()

def execute(sql, params=()):
    cx = connect()
    cur = cx.execute(sql, params)
    cx.commit()
    return cur


def execute_many(sql, seq):
    """Run one INSERT for every parameter tuple in a single transaction.

    Used by the analytics restore, which can copy tens of thousands of
    mirrored rows back after a wiped disk: one commit per row would hold the
    boot for minutes. Raises on failure (the caller decides what to keep).
    """
    seq = list(seq or [])
    if not seq:
        return 0
    cx = connect()
    cx.executemany(sql, seq)
    cx.commit()
    return len(seq)

def audit(actor, action, detail="", ip=""):
    execute(
        "INSERT INTO audit_log (actor, action, detail, ip) VALUES (?,?,?,?)",
        (actor, action, str(detail)[:500], ip),
    )


def upsert_orders(orders):
    """Upsert restored orders into SQLite. Idempotent by primary key (id)."""
    if not orders:
        return 0
    count = 0
    for o in orders:
        try:
            execute(
                "INSERT INTO orders (id, payload, email, customer_name, phone, country, city, zone, "
                "address, note, payment, proof_url, items_count, total, currency, source, status, at, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET "
                "payload=excluded.payload, email=excluded.email, customer_name=excluded.customer_name, "
                "phone=excluded.phone, country=excluded.country, city=excluded.city, zone=excluded.zone, "
                "address=excluded.address, note=excluded.note, payment=excluded.payment, "
                "proof_url=excluded.proof_url, items_count=excluded.items_count, total=excluded.total, "
                "currency=excluded.currency, source=excluded.source, status=excluded.status, "
                "at=excluded.at, updated_at=excluded.updated_at",
                (
                    o.get("id"),
                    o.get("payload"),
                    o.get("email"),
                    o.get("customer_name"),
                    o.get("phone"),
                    o.get("country"),
                    o.get("city"),
                    o.get("zone"),
                    o.get("address"),
                    o.get("note"),
                    o.get("payment"),
                    o.get("proof_url"),
                    o.get("items_count", 0),
                    o.get("total"),
                    o.get("currency"),
                    o.get("source", "web"),
                    o.get("status", "pending"),
                    o.get("at"),
                    o.get("updated_at"),
                )
            )
            cid = o.get("customer_user_id")
            if cid:
                execute("UPDATE orders SET customer_user_id=? WHERE id=?",
                        (cid, o.get("id")))
            count += 1
        except Exception as exc:
            print(f"[db] upsert_order failed for {o.get('id')}: {exc}")
    return count


def upsert_receipts(receipts):
    """Upsert restored receipts into payment_proofs. Idempotent — never duplicates."""
    if not receipts:
        return 0
    count = 0
    for r in receipts:
        try:
            order_id = r.get("order_id") or r.get("id")
            file_url = r.get("file_url") or ""
            existing = one("SELECT id FROM payment_proofs WHERE order_id=? AND file_url=?", (order_id, file_url))
            if not existing and order_id:
                existing = one("SELECT id FROM payment_proofs WHERE order_id=?", (order_id,))
            mime = r.get("mime") or r.get("file_type") or ""
            at = r.get("at") or r.get("created_at") or ""
            if existing:
                execute(
                    "UPDATE payment_proofs SET name=?, phone=?, email=?, method=?, items=?, quantity=?, "
                    "amount=?, note=?, file_url=?, file_name=?, file_size=?, mime=?, at=? "
                    "WHERE id=?",
                    (
                        r.get("name"), r.get("phone"), r.get("email"), r.get("method"),
                        r.get("items"), r.get("quantity"), r.get("amount"), r.get("note"),
                        file_url, r.get("file_name"), r.get("file_size"), mime,
                        at, existing["id"]
                    )
                )
            else:
                execute(
                    "INSERT INTO payment_proofs (order_id, name, phone, email, method, items, quantity, "
                    "amount, note, file_url, file_name, file_size, mime, at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        order_id, r.get("name"), r.get("phone"), r.get("email"), r.get("method"),
                        r.get("items"), r.get("quantity"), r.get("amount"), r.get("note"),
                        file_url, r.get("file_name"), r.get("file_size"), mime,
                        at
                    )
                )
            count += 1
        except Exception as exc:
            print(f"[db] upsert_receipt failed: {exc}")
    return count


def upsert_variant_stock(rows):
    """Upsert restored variant-stock rows into SQLite. Idempotent by
    (product_id, variant_key) - the same conflict rule the Stock panel uses."""
    if not rows:
        return 0
    count = 0
    for r in rows:
        try:
            execute(
                "INSERT INTO variant_stock (product_id, variant_key, variant_label, qty, low_threshold, updated_at) "
                "VALUES (?,?,?,?,?,?) ON CONFLICT(product_id, variant_key) DO UPDATE SET "
                "qty=excluded.qty, low_threshold=excluded.low_threshold, "
                "variant_label=COALESCE(excluded.variant_label, variant_stock.variant_label), "
                "updated_at=excluded.updated_at",
                (r.get("product_id"), r.get("variant_key") or "__default__",
                 r.get("variant_label"), r.get("qty") or 0,
                 r.get("low_threshold") if r.get("low_threshold") is not None else 5,
                 r.get("updated_at"))
            )
            count += 1
        except Exception as exc:
            print(f"[db] upsert_variant_stock failed: {exc}")
    return count


def restore_growth_settings(mapping):
    """Upsert growth_settings rows restored from Supabase.

    Upsert only: local-only keys (the bootstrap marker, the category-merge
    marker, the categories JSON) are never deleted, so a restore can only
    add or refresh values, never erase state Supabase does not hold."""
    if not mapping:
        return 0
    count = 0
    for k, v in mapping.items():
        try:
            execute("INSERT INTO growth_settings (key, value) VALUES (?,?) "
                    "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (str(k), str(v)))
            count += 1
        except Exception as exc:
            print(f"[db] restore_growth_setting failed: {exc}")
    return count


def upsert_coupons(rows):
    """Upsert restored coupons into SQLite. Idempotent by code."""
    if not rows:
        return 0
    count = 0
    for r in rows:
        try:
            execute(
                "INSERT INTO coupons (code, percent, kind, email, note, active, max_uses, uses, expires_at, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(code) DO UPDATE SET "
                "percent=excluded.percent, kind=excluded.kind, email=excluded.email, note=excluded.note, "
                "active=excluded.active, max_uses=excluded.max_uses, uses=excluded.uses, "
                "expires_at=excluded.expires_at, created_at=excluded.created_at",
                (r.get("code"), r.get("percent") or 0, r.get("kind") or "manual",
                 r.get("email"), r.get("note"), 1 if r.get("active") else 0,
                 r.get("max_uses"), r.get("uses") or 0,
                 r.get("expires_at"), r.get("created_at"))
            )
            count += 1
        except Exception as exc:
            print(f"[db] upsert_coupon failed: {exc}")
    return count


def upsert_referral_codes(rows):
    """Upsert restored referral codes into SQLite. Idempotent by code."""
    if not rows:
        return 0
    count = 0
    for r in rows:
        try:
            execute(
                "INSERT INTO referral_codes (code, email, name, uses, reward_issued, reward_coupon, created_at) "
                "VALUES (?,?,?,?,?,?,?) ON CONFLICT(code) DO UPDATE SET "
                "email=excluded.email, name=excluded.name, uses=excluded.uses, "
                "reward_issued=excluded.reward_issued, reward_coupon=excluded.reward_coupon, "
                "created_at=excluded.created_at",
                (r.get("code"), r.get("email"), r.get("name"), r.get("uses") or 0,
                 1 if r.get("reward_issued") else 0, r.get("reward_coupon"),
                 r.get("created_at"))
            )
            count += 1
        except Exception as exc:
            print(f"[db] upsert_referral_code failed: {exc}")
    return count


def upsert_customers(rows):
    """Upsert restored customer accounts. Idempotent by id. Never overwrites
    a local password_hash with empty."""
    if not rows:
        return 0
    count = 0
    for r in rows:
        try:
            cid = r.get("id")
            email = (r.get("email") or "").strip().lower()
            if not cid or not email:
                continue
            execute(
                "INSERT INTO customers (id, email, password_hash, name, phone, country, city, "
                "delivery_address, preferred_currency, created_at, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET "
                "email=excluded.email, "
                "password_hash=COALESCE(NULLIF(excluded.password_hash,''), customers.password_hash), "
                "name=excluded.name, phone=excluded.phone, country=excluded.country, "
                "city=excluded.city, delivery_address=excluded.delivery_address, "
                "preferred_currency=excluded.preferred_currency, "
                "created_at=excluded.created_at, updated_at=excluded.updated_at",
                (cid, email, r.get("password_hash") or "",
                 r.get("name"), r.get("phone"), r.get("country"), r.get("city"),
                 r.get("delivery_address"), r.get("preferred_currency") or "NGN",
                 r.get("created_at"), r.get("updated_at")),
            )
            count += 1
        except Exception as exc:
            print(f"[db] upsert_customer failed for {r.get('id')}: {exc}")
    return count


def upsert_product_reviews(rows):
    """Upsert restored product reviews into SQLite. Idempotent by
    (product_id, email) - the same conflict rule reviews_create uses."""
    if not rows:
        return 0
    count = 0
    for r in rows:
        try:
            # Accept the legacy stars/note/at keys too: the growth_settings
            # blob written before the rename still uses them, and losing a
            # restored review to a key name is not an acceptable failure.
            rating = r.get("rating", r.get("stars")) or 5
            body = r.get("body", r.get("note"))
            created = r.get("created_at", r.get("at"))
            execute(
                "INSERT INTO product_reviews (product_id, order_id, email, name, rating, "
                "title, body, hidden, created_at, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(product_id, email) DO UPDATE SET "
                "order_id=excluded.order_id, name=excluded.name, rating=excluded.rating, "
                "title=excluded.title, body=excluded.body, hidden=excluded.hidden, "
                "created_at=excluded.created_at, updated_at=excluded.updated_at",
                (r.get("product_id"), r.get("order_id"), r.get("email"),
                 r.get("name"), rating, r.get("title"), body,
                 1 if r.get("hidden") else 0, created,
                 r.get("updated_at") or created)
            )
            count += 1
        except Exception as exc:
            print(f"[db] upsert_product_review failed: {exc}")
    return count
