"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "269"
ASSETS = {
    "css/style.css": "04835f90b14da9863c9573d323c2f8c2688e0dc84bee3a92528aa2f33cec5d78",
    "css/atelier.css": "379101f8ccac6a058e3fe9d15174e586bb75513bed199dfc573e824a48b828b0",
    "js/deals.js": "ca9c796d02520ea9f4407486d88b30bf2b4688676d158f2d964244d46ad8adb4",
    "css/fonts.css": "b2c0ea703395708bae89a0e5da77c124fdc09b2da73453667d3a2285ce3ea2b2",
    "js/store.js": "89e6c8458185036fa03346f0322fc36c3620a8936a0e06c5214a966f213cc959",
    "js/app.js": "498f46aa875f175a2c012143b13a1442ce3232e8c14933d5573fb223c73e1d98",
    "js/admin.js": "057510180733341f8e720bbd830b89d69bb0335e4d8b7fd7c8253295e0325bc5",
    "js/i18n.js": "97d4352f536562734a11a28a3fb9f6bc80bcade66cf737d624eb8195d573ac05",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "126107e5a755933e2f3455999ba4d97e1e45c7f47e7d2a08c2a7b9f90e3bd809",
    "sw.js": "47ce42ed6ae7e99e5d67ac9dbc68905a8757e77b88c003d93cbb01dc42749af0",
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
