"""Supabase Storage backend tests for storage.py.

Covers the three things that must hold:

* UPLOAD_MODE=supabase uploads to the Supabase bucket and returns
  …/storage/v1/object/public/<bucket>/<key> for public assets, and a
  SIGNED url (never a public one) for payment proofs / receipts.
* In tests/development, local disk remains a compatibility fallback. In
  production, upload failures fail closed and never claim that an ephemeral
  local file is durable.
* delete_upload() removes the object from the Supabase bucket, for both
  the public URL shape and the signed URL shape stored in the database.

Run with:  python3 -m pytest tests -q
No real Supabase is needed: supabase_store.client() is monkeypatched to a
fake in-memory bucket that records every upload / sign / remove.
"""
import io, json, os, struct, sys, zlib

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("DB_PATH", "/tmp/jaura_test.db")
os.environ.setdefault("CATALOG_PATH", "/tmp/jaura_test_catalog.json")  # never the real shop
os.environ.setdefault("FLASK_ENV", "testing")
os.environ.setdefault("SECRET_KEY", "test-secret-key")
os.environ.setdefault("ADMIN_EMAILS", "jaurastore@gmail.com")

import pytest  # noqa: E402

from config import Config  # noqa: E402
import storage  # noqa: E402
import supabase_store  # noqa: E402

# conftest.py owns the scratch database (see the note in tests/test_api.py):
# deleting it at import time would orphan the connection the first-imported
# module already opened through app's module-level create_app().
import app as appmod  # noqa: E402
import auth as authmod  # noqa: E402
from db import execute, init_db, one, query  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _pw import PW  # noqa: E402  - one strong password per run; ADMIN_PW pins it
EMAIL = "jaurastore@gmail.com"
FAKE_ORIGIN = "https://fake.supabase.co"


# --------------------------------------------------------------------- fixtures
class FakeBucket:
    """In-memory stand-in for a Supabase Storage bucket."""

    def __init__(self, owner, name):
        self._owner = owner
        self._name = name

    def upload(self, path, file, file_options=None):
        if self._owner.fail_uploads:
            raise ConnectionError("bucket unreachable")
        options = file_options or {}
        # An older storage client rejects an option it does not know. The
        # upload path is expected to notice and retry WITHOUT it rather than
        # lose the photo (see storage._save_supabase).
        if self._owner.reject_cache_control and options.get("cache-control"):
            raise TypeError("unexpected upload option: cache-control")
        self._owner.cache_headers.append((path, options.get("cache-control", "")))
        data = file.read() if hasattr(file, "read") else bytes(file)
        self._owner.objects.setdefault(self._name, {})[path] = (
            data, options.get("content-type", ""))
        return {"Key": f"{self._name}/{path}"}

    def create_signed_url(self, path, expires_in, options=None):
        if expires_in > 604800:      # Supabase's real cap: 7 days
            raise ValueError("expiresIn must not exceed 604800")
        self._owner.token_seq += 1
        self._owner.signed.append((self._name, path, expires_in))
        return {"signedUrl": (
            f"{FAKE_ORIGIN}/storage/v1/object/sign/{self._name}/{path}"
            f"?token=fake-token-{self._owner.token_seq}")}

    def remove(self, paths):
        objs = self._owner.objects.get(self._name, {})
        removed = [p for p in paths if p in objs]
        for p in removed:
            del objs[p]
        return [{"id": p} for p in removed]

    def info(self, path):
        if path not in self._owner.objects.get(self._name, {}):
            raise FileNotFoundError(path)
        return {"Key": f"{self._name}/{path}"}


class FakeStorage:
    def __init__(self, owner):
        self._owner = owner

    def from_(self, name):
        return FakeBucket(self._owner, name)


class FakeTable:
    """In-memory stand-in for one PostgREST table (upsert / select / eq)."""

    def __init__(self, owner, name):
        self._owner = owner
        self._name = name
        self._filter = None

    def upsert(self, rows):
        store = self._owner.tables.setdefault(self._name, [])
        for r in rows:
            if self._name == "growth_settings":      # key/value store
                store[:] = [x for x in store if x.get("key") != r.get("key")]
            else:
                store[:] = [x for x in store if x.get("id") != r.get("id")]
            store.append(dict(r))
        return self

    def select(self, *a, **k):
        return self

    def order(self, *a, **k):
        return self

    def range(self, *_args):
        return self

    def limit(self, n=None):
        return self

    def eq(self, key, val):
        self._filter = (key, val)
        return self

    def execute(self):
        rows = list(self._owner.tables.get(self._name, []))
        if self._filter:
            k, v = self._filter
            rows = [r for r in rows if r.get(k) == v]
        return {"data": rows}


class FakeSupabaseClient:
    def __init__(self):
        self.objects = {}        # bucket -> {path: (bytes, content-type)}
        self.signed = []         # (bucket, path, expires_in) for every sign
        self.token_seq = 0
        self.fail_uploads = False
        self.reject_cache_control = False   # old client: unknown option = error
        self.cache_headers = []             # (path, cache-control) per upload
        self.tables = {}         # table name -> [row dicts]
        self.storage = FakeStorage(self)

    def table(self, name):
        return FakeTable(self, name)


@pytest.fixture()
def fake(monkeypatch, tmp_path):
    """Supabase configured + reachable: UPLOAD_MODE=supabase, fake client."""
    client = FakeSupabaseClient()
    monkeypatch.setattr(Config, "UPLOAD_MODE", "supabase")
    monkeypatch.setattr(Config, "SUPABASE_URL", FAKE_ORIGIN)
    monkeypatch.setattr(Config, "SUPABASE_SERVICE_ROLE_KEY", "fake-service-role")
    monkeypatch.setattr(Config, "UPLOAD_DIR", str(tmp_path / "uploads"))
    monkeypatch.setattr(supabase_store, "client", lambda: client)
    storage._signed_url_cache.clear()
    return client


@pytest.fixture(scope="module")
def app():
    a = appmod.create_app()
    a.config.update(TESTING=True)
    return a


@pytest.fixture()
def client(app):
    init_db()
    execute("DELETE FROM rate_limits")
    with app.test_client() as c:
        yield c


def login(client):
    r = client.post("/api/admin/login", json={"email": EMAIL, "password": PW})
    assert r.status_code == 200, r.data
    return r.get_json()["csrf"]


# --------------------------------------------------------------------- payloads
def _png() -> bytes:
    """A real 1x1 PNG (magic bytes matter: storage re-identifies files)."""
    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))
    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(b"\x00\xff\x00\x00"))
            + chunk(b"IEND", b""))


def _pdf() -> bytes:
    return b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n%%EOF"


# ------------------------------------------------------- uploads: public assets
def test_product_photo_goes_to_bucket_with_public_url(fake):
    ok, msg, url = storage.save_image(_png(), "products", "photo.png")
    assert ok, msg
    # url shape changed by owner instruction (same-origin uploads link)
    assert url.startswith("/uploads/products/")
    assert storage.supabase_public_url(url[len("/uploads/"):]).startswith(
        f"{FAKE_ORIGIN}/storage/v1/object/public/uploads/products/")
    path = url.split("/uploads/", 1)[1]
    data, content_type = fake.objects["uploads"][path]
    from PIL import Image
    assert Image.open(io.BytesIO(data)).format == "JPEG"
    assert path.endswith(".jpg")
    assert content_type == "image/jpeg"
    # nothing was written to the local disk
    assert not os.path.isdir(storage.local_root())


def test_category_asset_is_public(fake):
    ok, msg, url = storage.save_asset(_png(), "categories", "cover.png")
    assert ok, msg
    # Tests use the local compatibility URL; production returns the complete
    # stable public object URL below.
    assert url.startswith("/uploads/categories/")
    assert "/storage/v1/object/public/uploads/categories/" in \
        storage.supabase_public_url(url[len("/uploads/"):])


def test_catalog_persistence_refuses_ephemeral_image_paths(fake, monkeypatch):
    monkeypatch.setattr(Config, "ENV", "production")
    temporary = "/uploads/products/item.jpg"
    assert supabase_store._public_image_url_error(temporary)
    assert supabase_store._upsert_products_resilient([{
        "id": "no-temporary-path", "image": temporary, "image_url": temporary,
    }]) is False
    assert fake.tables.get("products", []) == []

    durable = f"{FAKE_ORIGIN}/storage/v1/object/public/uploads/products/item.jpg"
    assert supabase_store._public_image_url_error(durable) == ""
    assert supabase_store._upsert_products_resilient([{
        "id": "durable-image", "image": durable, "image_url": durable,
    }]) is True
    assert fake.tables["products"][0]["image_url"] == durable
    with pytest.raises(RuntimeError, match="image_url"):
        supabase_store._upsert_categories_resilient(fake, [{
            "id": "ephemeral-category", "name": "Temporary",
            "image_url": "images/categories/temporary.jpg",
        }])
    assert supabase_store._upsert_categories_resilient(fake, [{
        "id": "durable-category", "name": "Durable", "image_url": durable,
    }]) is True
    assert fake.tables["categories"][0]["image_url"] == durable


def test_production_media_returns_a_stable_absolute_public_url(fake, monkeypatch):
    monkeypatch.setattr(Config, "ENV", "production")
    monkeypatch.setattr(storage, "enqueue_thumbnail", lambda _url: "")
    ok, msg, url = storage.save_image(_png(), "products", "photo.png")
    assert ok, msg
    assert url.startswith(f"{FAKE_ORIGIN}/storage/v1/object/public/uploads/products/")
    assert "?token=" not in url
    key = url.split("/storage/v1/object/public/uploads/", 1)[1]
    assert key in fake.objects["uploads"]
    assert storage.supabase_public_url(key) == url


def test_production_upload_failure_never_falls_back_to_ephemeral_disk(fake, monkeypatch):
    fake.fail_uploads = True
    monkeypatch.setattr(Config, "ENV", "production")
    ok, msg, url = storage.save_image(_png(), "categories", "cover.png")
    assert ok is False
    assert url == ""
    assert "failed" in msg.lower()
    assert not os.path.exists(storage.local_root())


def test_production_thumbnail_failure_never_writes_a_local_companion(fake, monkeypatch):
    fake.fail_uploads = True
    monkeypatch.setattr(Config, "ENV", "production")
    assert storage.store_thumbnail_bytes(b"webp-thumbnail", "products/p.png") == ""
    assert not os.path.exists(storage.local_root())


def test_hero_video_is_public(fake):
    mp4 = b"\x00\x00\x00\x10ftypisom" + b"\x00" * 24
    ok, msg, url = storage.save_video(mp4, "videos", "hero.mp4")
    assert ok, msg
    # url shape changed by owner instruction (same-origin uploads link)
    assert url.startswith("/uploads/videos/")
    assert "/storage/v1/object/public/uploads/videos/" in \
        storage.supabase_public_url(url[len("/uploads/"):])


def test_misc_asset_is_public(fake):
    ok, msg, url = storage.save_image(_png(), "misc", "logo.png")
    assert ok, msg
    # url shape changed by owner instruction (same-origin uploads link)
    assert url.startswith("/uploads/misc/")
    assert "/storage/v1/object/public/uploads/misc/" in \
        storage.supabase_public_url(url[len("/uploads/"):])


# ------------------------------------------------------- uploads: sensitive
def test_payment_proof_gets_signed_url_not_public(fake):
    ok, msg, url = storage.save_image(_png(), "proofs", "receipt.png")
    assert ok, msg
    # proofs share uploads and are returned as signed links
    assert f"/storage/v1/object/sign/receipts/proofs/" in url
    assert "token=" in url
    assert "/object/public/" not in url
    # the object itself is in the private bucket (the signed url points at it)
    bucket_path = url.split("/receipts/proofs/", 1)[1].split("?", 1)[0]
    assert f"proofs/{bucket_path}" in fake.objects["receipts"]


def test_pdf_receipt_gets_signed_url(fake):
    ok, msg, url = storage.save_image(_pdf(), "proofs", "receipt.pdf",
                                      allow_pdf=True, max_bytes=storage.MAX_RECEIPT_BYTES)
    assert ok, msg
    assert f"/storage/v1/object/sign/receipts/proofs/" in url
    path = url.split("/receipts/proofs/", 1)[1].split("?", 1)[0]
    assert fake.objects["receipts"][f"proofs/{path}"][1] == "application/pdf"


def test_sensitive_is_by_folder_not_by_extension(fake):
    # same bytes, different folder: products is public, proofs is signed
    ok1, _, url_public = storage.save_image(_png(), "products", "a.png")
    ok2, _, url_signed = storage.save_image(_png(), "proofs", "b.png")
    assert ok1 and ok2
    # url shape changed by owner instruction (same-origin uploads link)
    assert url_public.startswith("/uploads/products/")
    pub = storage.supabase_public_url(url_public[len("/uploads/"):])
    assert "/object/public/" in pub and "/object/sign/" not in pub
    assert "/object/sign/receipts/" in url_signed and "/object/public/" not in url_signed


# ------------------------------------------------------- uploads: never lost
def test_bucket_down_keeps_the_receipt_on_disk(fake):
    fake.fail_uploads = True
    ok, msg, url = storage.save_image(_png(), "proofs", "receipt.png")
    assert ok, "a payment receipt must never be lost to an unreachable bucket"
    assert url.startswith("/uploads/proofs/")
    full = storage.resolve_local(url[len("/uploads/"):])
    assert full and os.path.isfile(full)
    with open(full, "rb") as fh:
        assert fh.read() == _png()


def test_bucket_down_product_photo_falls_back_to_disk(fake):
    fake.fail_uploads = True
    ok, msg, url = storage.save_image(_png(), "products", "photo.png")
    assert ok, msg
    assert url.startswith("/uploads/products/")
    assert storage.resolve_local(url[len("/uploads/"):])


def test_unconfigured_supabase_falls_back_to_local(monkeypatch, tmp_path):
    # UPLOAD_MODE=supabase but the env vars were never filled in
    monkeypatch.setattr(Config, "UPLOAD_MODE", "supabase")
    monkeypatch.setattr(Config, "SUPABASE_URL", "")
    monkeypatch.setattr(Config, "SUPABASE_SERVICE_ROLE_KEY", "")
    monkeypatch.setattr(Config, "UPLOAD_DIR", str(tmp_path / "uploads"))
    ok, msg, url = storage.save_image(_png(), "proofs", "receipt.png")
    assert ok, msg
    assert url.startswith("/uploads/proofs/")
    assert storage.resolve_local(url[len("/uploads/"):])


def test_client_unavailable_falls_back_to_local(monkeypatch, tmp_path):
    # configured, but the supabase package / client cannot be created
    monkeypatch.setattr(Config, "UPLOAD_MODE", "supabase")
    monkeypatch.setattr(Config, "SUPABASE_URL", FAKE_ORIGIN)
    monkeypatch.setattr(Config, "SUPABASE_SERVICE_ROLE_KEY", "fake-service-role")
    monkeypatch.setattr(Config, "UPLOAD_DIR", str(tmp_path / "uploads"))
    monkeypatch.setattr(supabase_store, "client", lambda: None)
    ok, msg, url = storage.save_image(_png(), "proofs", "receipt.png")
    assert ok, msg
    assert url.startswith("/uploads/proofs/")


def test_local_mode_is_unchanged(monkeypatch, tmp_path):
    monkeypatch.setattr(Config, "UPLOAD_MODE", "local")
    monkeypatch.setattr(Config, "UPLOAD_DIR", str(tmp_path / "uploads"))
    ok, msg, url = storage.save_image(_png(), "products", "photo.png")
    assert ok, msg
    assert url.startswith("/uploads/products/")
    assert storage.resolve_local(url[len("/uploads/"):])


def test_s3_mode_still_falls_back_when_unconfigured(monkeypatch, tmp_path):
    monkeypatch.setattr(Config, "UPLOAD_MODE", "s3")
    monkeypatch.setattr(Config, "S3_BUCKET", "")
    monkeypatch.setattr(Config, "S3_ACCESS_KEY", "")
    monkeypatch.setattr(Config, "S3_SECRET_KEY", "")
    monkeypatch.setattr(Config, "UPLOAD_DIR", str(tmp_path / "uploads"))
    ok, msg, url = storage.save_image(_png(), "products", "photo.png")
    assert ok, msg
    assert url.startswith("/uploads/products/")


# ------------------------------------------------------------- deletion
def test_delete_removes_object_from_bucket(fake):
    ok, _, url = storage.save_image(_png(), "products", "photo.png")
    assert ok
    path = url.split("/uploads/", 1)[1]
    assert storage.delete_upload(url) is True
    assert path not in fake.objects.get("receipts", {})
    # deleting again: nothing left to delete, still a clean False
    assert storage.delete_upload(url) is False


def test_delete_signed_proof_url_removes_object(fake):
    ok, _, url = storage.save_image(_png(), "proofs", "receipt.png")
    assert ok
    assert storage.delete_upload(url) is True
    path = url.split("/receipts/proofs/", 1)[1].split("?", 1)[0]
    assert f"proofs/{path}" not in fake.objects.get("receipts", {})


def test_delete_a_stale_signed_url_still_removes_object(fake):
    ok, _, url = storage.save_image(_png(), "proofs", "receipt.png")
    assert ok
    path = url.split("/receipts/proofs/", 1)[1].split("?", 1)[0]
    stale = f"{FAKE_ORIGIN}/storage/v1/object/sign/receipts/proofs/{path}?token=expired-token"
    assert storage.delete_upload(stale) is True
    assert f"proofs/{path}" not in fake.objects.get("receipts", {})


def test_delete_ignores_foreign_urls(fake):
    assert storage.delete_upload("https://not-ours.example.com/file.jpg") is False
    assert storage.delete_upload("") is False


def test_local_files_still_deleted(monkeypatch, tmp_path):
    # mixed history: mode is supabase, but an old receipt lives on the disk
    monkeypatch.setattr(Config, "UPLOAD_MODE", "supabase")
    monkeypatch.setattr(Config, "UPLOAD_DIR", str(tmp_path / "uploads"))
    key = "proofs/2026/01/old-local-receipt.png"
    full = os.path.join(storage.local_root(), key.replace("/", os.sep))
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "wb") as fh:
        fh.write(_png())
    assert storage.delete_upload("/uploads/" + key) is True
    assert not os.path.isfile(full)


# --------------------------------------------------- key parsing / signing
def test_key_from_url_supabase_shapes(fake):
    assert (storage._key_from_url(
        f"{FAKE_ORIGIN}/storage/v1/object/public/uploads/products/a/b.png")
        == "products/a/b.png")
    assert (storage._key_from_url(
        f"{FAKE_ORIGIN}/storage/v1/object/sign/receipts/proofs/a/b.png?token=x")
        == "proofs/a/b.png")
    # Other buckets must not be resolved by uploads-only helpers
    assert (storage._key_from_url(
        f"{FAKE_ORIGIN}/storage/v1/object/public/my-bucket/products/a/b.png")
        == "")


def test_signed_url_for_refreshes_a_stored_proof_url(fake):
    ok, _, url = storage.save_image(_png(), "proofs", "receipt.png")
    assert ok
    refreshed = storage.signed_url_for(url)
    assert refreshed != url                    # a fresh token, not the stale one
    assert f"/storage/v1/object/sign/receipts/proofs/" in refreshed
    # the object path is the same - only the token moved
    assert url.split("/receipts/proofs/", 1)[1].split("?", 1)[0] == \
        refreshed.split("/receipts/proofs/", 1)[1].split("?", 1)[0]
    # a second call reuses the freshly minted url (cache) instead of
    # hitting the storage API again
    assert storage.signed_url_for(url) == refreshed


def test_signed_url_for_leaves_everything_else_alone(fake):
    ok, _, url = storage.save_image(_png(), "products", "photo.png")
    assert ok
    # public asset URL: untouched
    assert storage.signed_url_for(url) == url
    # local /uploads/ link: untouched
    assert storage.signed_url_for("/uploads/products/a/b.png") == "/uploads/products/a/b.png"
    # foreign url: untouched
    foreign = "https://elsewhere.example.com/storage/v1/object/public/receipts/proofs/x.png"
    assert storage.signed_url_for(foreign) == foreign
    assert storage.signed_url_for("") == ""


def test_signed_url_for_never_raises_when_client_is_down(fake, monkeypatch):
    url = (f"{FAKE_ORIGIN}/storage/v1/object/sign/receipts/proofs/a/b.png"
           f"?token=fake-token-0")

    def _boom():
        raise RuntimeError("client exploded")

    monkeypatch.setattr(supabase_store, "client", _boom)
    # best effort: the original url comes back, the receipts view still works
    assert storage.signed_url_for(url) == url


def test_signed_url_for_legacy_uploads_proof_is_signed_from_its_real_bucket(fake):
    """Pre-cutover receipt URLs point at the PUBLIC uploads bucket; the file
    is still there, so the admin must get a working link instead of a 404
    re-signed against the empty private bucket."""
    key = "proofs/2025/08/old-receipt.png"
    fake.objects.setdefault("uploads", {})[key] = (_png(), "image/png")
    legacy = f"{FAKE_ORIGIN}/storage/v1/object/sign/uploads/{key}?token=old-token"
    refreshed = storage.signed_url_for(legacy)
    assert refreshed != legacy
    assert f"/storage/v1/object/sign/uploads/{key}" in refreshed
    assert "receipts" not in refreshed


def test_signed_url_for_heals_a_proof_moved_to_the_receipts_bucket(fake):
    """Post-repair shape: the storage repair moved the object from
    uploads/proofs/ into the private receipts bucket, but this row's
    stored URL still names uploads. The FILE is permanent; only the
    stored link points at the wrong bucket. Refresh must find the object
    under the same key in receipts and sign from there instead of handing
    the admin the expired uploads token forever."""
    key = "proofs/2025/08/moved-receipt.png"
    fake.objects.setdefault("receipts", {})[key] = (_png(), "image/png")
    stale = f"{FAKE_ORIGIN}/storage/v1/object/sign/uploads/{key}?token=old-token"
    refreshed = storage.signed_url_for(stale)
    assert refreshed != stale
    assert f"/storage/v1/object/sign/receipts/{key}" in refreshed


def test_signed_url_for_missing_legacy_object_returns_original(fake):
    # object is in neither bucket: never invent a working URL
    legacy = (f"{FAKE_ORIGIN}/storage/v1/object/sign/uploads/"
              f"proofs/2025/08/gone.png?token=old-token")
    assert storage.signed_url_for(legacy) == legacy


def test_admin_receipts_view_serves_fresh_signed_urls(client, fake):
    """The admin receipts table must not hand out the 7-day-old signed URL
    stored in the database - each file_url is refreshed on the way out."""
    login(client)
    execute("DELETE FROM payment_proofs")      # isolated: this test's row only
    ok, _, url = storage.save_image(_png(), "proofs", "receipt.png")
    assert ok
    stored_path = url.split("/receipts/proofs/", 1)[1].split("?", 1)[0]
    execute("INSERT INTO payment_proofs (order_id, name, phone, email, method, items, "
            "quantity, amount, note, file_url, file_name, file_size, mime, at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            ("JA-TEST", "C", "0800", "c@x.com", "Bank transfer", "item", "1",
             "1000", "", url, "receipt.png", 10, "image/png", "2026-09-04T00:00:00"))
    row = one("SELECT id FROM payment_proofs WHERE file_url=?", (url,))
    assert row, "test setup: the receipt row must exist"

    r = client.get("/api/admin/payment-proofs")
    assert r.status_code == 200, r.data
    proofs = r.get_json()["proofs"]
    assert len(proofs) == 1
    served = proofs[0]["file_url"]
    assert served != url                        # refreshed, not the stored one
    assert served.split("/receipts/proofs/", 1)[1].split("?", 1)[0] == stored_path
    assert f"/storage/v1/object/sign/receipts/proofs/" in served


# ------------------------------------------- variant stock survives a deploy
# The Stock panel writes to the SQLite-only variant_stock table, which a
# Render redeploy wipes. These tests cover the mirror (write) and the boot
# restore (read) that keep stock levels in Supabase.
def _growth_value(fake, key):
    for row in fake.tables.get("growth_settings", []):
        if row.get("key") == key:
            return row.get("value")
    return None


def test_variant_stock_mirror_roundtrip(fake):
    rows = [{"product_id": "wix-001", "variant_key": "Red", "variant_label": "Red",
             "qty": 3, "low_threshold": 2, "updated_at": "2026-09-04T00:00:00"}]
    assert supabase_store.save_variant_stock(rows) is True
    assert supabase_store.load_variant_stock() == rows


def test_variant_stock_mirror_noop_without_supabase(monkeypatch, tmp_path):
    monkeypatch.setattr(Config, "SUPABASE_URL", "")
    monkeypatch.setattr(Config, "SUPABASE_SERVICE_ROLE_KEY", "")
    monkeypatch.setattr(supabase_store, "client", lambda: None)
    assert supabase_store.save_variant_stock([{"a": 1}]) is False
    assert supabase_store.load_variant_stock() is None


def test_admin_stock_set_mirrors_to_supabase(client, fake):
    """Changing a stock level in the Stock panel must land in Supabase,
    because the SQLite row alone would be wiped on the next deploy."""
    import catalog as catalog_mod
    fake.tables["products"] = [dict(catalog_mod._seed_products()[0])]
    login(client)
    execute("DELETE FROM variant_stock")
    tok = client.get("/api/config").get_json()["csrf"]
    r = client.put("/api/admin/stock",
                   json={"productId": "wix-001", "variant": "Red", "label": "Red",
                         "qty": 3, "lowThreshold": 2},
                   headers={"X-CSRF-Token": tok})
    assert r.status_code == 200, r.data
    raw = _growth_value(fake, supabase_store.VARIANT_STOCK_KEY)
    assert raw is not None, "the stock table was not mirrored to growth_settings"
    mirrored = json.loads(raw)
    assert any(m["product_id"] == "wix-001" and m["variant_key"] == "Red"
               and m["qty"] == 3 for m in mirrored)


def test_boot_restores_variant_stock_from_supabase(monkeypatch, tmp_path):
    """A fresh boot on a wiped disk pulls the stock levels back from
    Supabase before the first request is served."""
    fake = FakeSupabaseClient()
    fake.tables["growth_settings"] = [{
        "key": supabase_store.VARIANT_STOCK_KEY,
        "value": json.dumps([
            {"product_id": "wix-001", "variant_key": "Red", "variant_label": "Red",
             "qty": 3, "low_threshold": 2, "updated_at": "2026-09-04T00:00:00"},
            {"product_id": "wix-002", "variant_key": "__default__", "variant_label": None,
             "qty": 11, "low_threshold": 5, "updated_at": "2026-09-04T00:00:00"},
        ]),
    }]
    monkeypatch.setattr(Config, "UPLOAD_MODE", "supabase")
    monkeypatch.setattr(Config, "SUPABASE_URL", FAKE_ORIGIN)
    monkeypatch.setattr(Config, "SUPABASE_SERVICE_ROLE_KEY", "fake-service-role")
    monkeypatch.setattr(supabase_store, "client", lambda: fake)

    execute("DELETE FROM variant_stock")        # simulate the wiped disk
    appmod.create_app()                         # runs the boot restore

    rows = { (r["product_id"], r["variant_key"]): r["qty"]
             for r in query("SELECT * FROM variant_stock") }
    assert rows == {("wix-001", "Red"): 3, ("wix-002", "__default__"): 11}
    execute("DELETE FROM variant_stock")        # leave the shared test DB clean


# ------------------------------------------------- photos must not outlive
# ------------------------------------------------- their deletion in a cache
def test_an_uploaded_photo_is_stored_with_a_short_revalidating_cache(fake):
    """The object's OWN Cache-Control, not just our redirect's.

    Products reference the bucket URL directly, so Supabase's default
    "max-age=3600" is what a phone obeys - and a deleted photo kept appearing
    for an hour (or far longer behind a cache that was never asked to
    revalidate). Five minutes + must-revalidate makes a purge visible almost
    immediately while a browsing session still never re-downloads the same
    picture.
    """
    ok, _msg, url = storage.save_image(_png(), folder="products", filename="p.png")
    assert ok, _msg
    assert fake.cache_headers, "the upload must carry a cache-control option"
    stored_key, header = fake.cache_headers[-1]
    assert header == "public, max-age=300, must-revalidate", header
    key = url.split("/uploads/")[-1].lstrip("/")
    assert stored_key.endswith(key), (stored_key, key)
    assert key in fake.objects.get("uploads", {}), "the object really landed"


def test_the_photo_cache_policy_matches_the_uploads_route():
    """One number, one meaning, in both places."""
    src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                            "app.py"), encoding="utf-8").read()
    assert storage.PUBLIC_MEDIA_CACHE_CONTROL in src, \
        "the route and the stored object must agree, or a purge half-works"


def test_an_old_client_that_rejects_the_option_still_gets_the_photo(fake):
    """A storage client that does not know the option must not lose an upload."""
    fake.reject_cache_control = True
    ok, msg, url = storage.save_image(_png(), folder="products", filename="p.png")
    assert ok, msg
    assert fake.objects.get("uploads"), "the retry without the option must still store the file"
    assert url.endswith(".jpg")
    assert fake.cache_headers[-1][1] == "", \
        "the retry is the plain upload: no cache-control to reject"


def test_a_payment_proof_is_never_given_a_public_cache_header(fake):
    ok, _msg, url = storage.save_image(_png(), folder="proofs", filename="r.png")
    assert ok
    assert "sign" in url, "a proof comes back as a signed URL"
    assert fake.cache_headers[-1][1] == "", \
        "payment evidence is private and must not carry a public cache policy"
