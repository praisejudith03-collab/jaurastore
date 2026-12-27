"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "263"
ASSETS = {
    "css/style.css": "9081142774f9a6b513b31bb819fed915bcef94cd3ae324fe4b7890093badd861",
    "css/atelier.css": "557fd2a5a21ef48e4b304e8f221d4c3406f2b47545f25cd60e49836c511789c3",
    "js/deals.js": "abf48139b4fe9ddbee8beecd6a45a26c81a10e743f4b6eb3ebb339c1563511d7",
    "css/fonts.css": "780d25283d58caf8f37ee17e7f6f6647fe6573f822251ba3f40d827902dc7ac0",
    "js/store.js": "5422f94c41d3f81a477a80ed0f5be8219bdf7541ea9b7249a179baa9f65e418c",
    "js/app.js": "702ff53e510abac5d4930ce4be9922cacaace4e80d56ec4a2f6062bd9b50557e",
    "js/admin.js": "4d4d97dda19cc8d8a4c28f6868d9781a734348944b3f78c0e99bd3391efd19a9",
    "js/i18n.js": "bf8dd96e02ba1a5785ba68fc02cdfa9fc035f00aff36098030167f17a43356bb",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "126107e5a755933e2f3455999ba4d97e1e45c7f47e7d2a08c2a7b9f90e3bd809",
    "sw.js": "26ce206a17e909589f1c552a9122f45f21b05d8c090b8164dfa489bf02c5764f",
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
