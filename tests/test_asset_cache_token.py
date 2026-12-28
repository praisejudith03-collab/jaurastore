"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "279"
ASSETS = {
    "css/style.css": "5deba326002fc3888fa3ae6b4e6611b3e365d8a5364344962e352ea21fbcd8f7",
    "css/atelier.css": "70e0f8675992deb8baf2182ff294263adc29d1c1d4a89053bff9a19b06119edd",
    "js/deals.js": "2c22f351e669c750e42f185f944a36a53df364a3087b0511befb21d69a3de0aa",
    "js/boot.js": "559c76d5bec928f796ac62a99d924304be510d944bc5463957ff5b7f1c709d9c",
    "css/fonts.css": "e2f0096e14431d9cd545ee9a7cbfeb556f7eb20585aad77844be869f6eb58ab6",
    "js/store.js": "6f1d8abef0b3dad4ec0278fab6988198458e9bf02843644978774692deff295c",
    "js/app.js": "6352888345ad45878d511bb89bfd6ee6a0f222d5f0c39417e3ba517230b12b4c",
    "js/admin.js": "57eb31bb3555b84c2d0c10685395f464e558b2896f718226a4b76141b0f0ddd1",
    "js/i18n.js": "78457b3836f741074922b6e0c7d730df41d130d8716bc0210d0b2e81f102edc1",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "8adbcfd5ab630d89fbc8edc02448a0a0a837f915a4dd6e3a7a59118f7d7e483a",
    "sw.js": "2fb47895db02d4de190deb1022e14cbad714c87502f01090a8417cf23fd6d447",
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
