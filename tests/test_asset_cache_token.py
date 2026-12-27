"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "265"
ASSETS = {
    "css/style.css": "9081142774f9a6b513b31bb819fed915bcef94cd3ae324fe4b7890093badd861",
    "css/atelier.css": "379101f8ccac6a058e3fe9d15174e586bb75513bed199dfc573e824a48b828b0",
    "js/deals.js": "ca9c796d02520ea9f4407486d88b30bf2b4688676d158f2d964244d46ad8adb4",
    "css/fonts.css": "443229e8d32c95112bf7af36e5433d450c39cfa47ce4717a4525737da16401bc",
    "js/store.js": "a23066c806e13a8aab334947885554021bcfb097d62955d50a3e229db21f5adb",
    "js/app.js": "40423a58aa8f2320d84420ddd5bf83e1aa40c39c62bd4bf9bc872b8b80c19375",
    "js/admin.js": "ea19ebe237955379418fbe0ff18a60ee4c84252f6742b2765b0c1cdb7ec87710",
    "js/i18n.js": "97d4352f536562734a11a28a3fb9f6bc80bcade66cf737d624eb8195d573ac05",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "126107e5a755933e2f3455999ba4d97e1e45c7f47e7d2a08c2a7b9f90e3bd809",
    "sw.js": "0bf706d7aa07b028b341bf38c28cf5e61d272345b11e0c1991eff57250a4586e",
}

def _refs(text):
    return re.findall(r"[?&]v=(\d+)", text)

def test_html_refs_use_token():
    for page in ROOT.glob("*.html"):
        assert set(_refs(page.read_text())) <= {TOKEN}, page.name

def test_worker_version_and_core_use_token():
    text = (ROOT / "sw.js").read_text()
    assert f'const VERSION = "jaura-v{TOKEN}";' in text
    assert set(_refs(text)) <= {TOKEN}

def test_shared_sources_use_token():
    for name in ("js/store.js", "js/app.js", "js/admin.js", "css/fonts.css"):
        assert set(_refs((ROOT / name).read_text())) <= {TOKEN}, name

def test_favicon_sync_token_matches():
    text = (ROOT / "tools/sync_favicon_head.py").read_text()
    assert re.search(r'^TOKEN = "(\d+)"$', text, re.M).group(1) == TOKEN

def test_shared_asset_fingerprints():
    for name, expected in ASSETS.items():
        actual = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
        assert actual == expected, (
            f"{name} changed without a token bump - every returning phone keeps "
            f"the previous build of it for a year (immutable URL). Fix with: "
            f"python3 tools/asset_version.py --write"
        )

def _bump():
    path = Path(__file__)
    text = path.read_text()
    for name in ASSETS:
        digest = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
        text = re.sub(rf'("{re.escape(name)}": )"[0-9a-f]+"', rf'\1"{digest}"', text)
    path.write_text(text)

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bump", action="store_true")
    args = parser.parse_args()
    if args.bump:
        _bump()
    else:
        parser.error("use --bump to refresh fingerprints")
