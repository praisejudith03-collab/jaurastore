"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "280"
ASSETS = {
    "css/style.css": "1ae001bdf8eb453f3d3001d59a783d28a5d0a024c71526c76431b0967c1034a5",
    "css/atelier.css": "2433f1da33e4fa2df461af8658e82797e830e508482b089a51863f3fa0203dbd",
    "js/deals.js": "52f4deb0ce497b9cce7ffbb53d7dc91ce38c8af1ff3e9131b0ef31cc8c352974",
    "js/boot.js": "559c76d5bec928f796ac62a99d924304be510d944bc5463957ff5b7f1c709d9c",
    "css/fonts.css": "f5bd0b3e22e5829116da2f48c63f824664c63c8cff95f28235f459e135817bb8",
    "js/store.js": "4a787d98135fbf68326cb691411eb6c6ccd29975f61f0c77c6309924ae76f23d",
    "js/app.js": "8b245b1638560bb7e1e392208815f2f226ce6ab18bfe9c82c2af7ca050e1af91",
    "js/admin.js": "bdb1e159d81a9a5bf78fbbde37a97e873cb0feb6b82cc634c8d08723eea59a66",
    "js/i18n.js": "85aecf2b4205aa0498ccd94362adea68a796cb36b490268acdaa60068e60dfe7",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "8adbcfd5ab630d89fbc8edc02448a0a0a837f915a4dd6e3a7a59118f7d7e483a",
    "sw.js": "c7e4072f8364396fe9aa7399c669ed9a9e4dfb5be7c9e5c2c0fa8b3817ac3863",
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
