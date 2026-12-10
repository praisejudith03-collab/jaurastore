"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "252"
ASSETS = {
    "css/style.css": "b236332549024e26edcf710d756b6bdbe3f41be4724a830206fb1164530340b4",
    "css/fonts.css": "caba825ce453e1ea11d59f6c417b279dae2bcec03daf5697896295396d834fce",
    "js/store.js": "098729d22de0741c63cba6f2d7cefcee086fdea7d133ea8525c61dfce7c01c66",
    "js/app.js": "703aa69c106bed2a06cb8918edae67388bcd6fe2db4cd65e174cfd02dee66db4",
    "js/admin.js": "9ceb0126674fcad460572f5cfcff7c84d3eef3db9c1f097e7bd6278af1480570",
    "js/i18n.js": "62d7e78443bb819f12cc4e1020123719b4681635a8df2637b38adbc8008f07ca",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "126107e5a755933e2f3455999ba4d97e1e45c7f47e7d2a08c2a7b9f90e3bd809",
    "sw.js": "5de45bfe65d6c5481326f49b6d04e6824e7f7c4ce9f21ea396d4cb99e916bf00",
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
