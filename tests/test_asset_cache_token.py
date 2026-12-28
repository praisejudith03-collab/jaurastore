"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "277"
ASSETS = {
    "css/style.css": "5deba326002fc3888fa3ae6b4e6611b3e365d8a5364344962e352ea21fbcd8f7",
    "css/atelier.css": "e2f874fff718733fe8677b518b1f9945093ca21abfc616b16b3b557288356835",
    "js/deals.js": "2c22f351e669c750e42f185f944a36a53df364a3087b0511befb21d69a3de0aa",
    "js/boot.js": "559c76d5bec928f796ac62a99d924304be510d944bc5463957ff5b7f1c709d9c",
    "css/fonts.css": "1c1933c90010b55ccf586c59dc89245038eb12fc8be3238db243b5e1a3319000",
    "js/store.js": "a2a70764ecb58cd73114d2484d4d945622e9e4218ee8e5554c3e35b06d6e06a6",
    "js/app.js": "aab92a51c091cccb731bd47ce9491fd9ca9f48cc4c134151a0e24222b89d695f",
    "js/admin.js": "c9a778cbf9f0c5c31c7c5b485f676a8a793a528e3cd6a155699a4541e774dda2",
    "js/i18n.js": "29791c747ec0ea8f6c23f528fd8acbe2e19aef7e8d2b575d8f936e43748d41fd",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "8adbcfd5ab630d89fbc8edc02448a0a0a837f915a4dd6e3a7a59118f7d7e483a",
    "sw.js": "b41561f6f74f0dfff0983cecef8cf59b307e4715e5676d469837addc8ef5d36b",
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
