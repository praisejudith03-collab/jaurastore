"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "274"
ASSETS = {
    "css/style.css": "5deba326002fc3888fa3ae6b4e6611b3e365d8a5364344962e352ea21fbcd8f7",
    "css/atelier.css": "0356f97410e4ddf94154072839861649bf5a193ad4a0d3ec75778d85d22f2b58",
    "js/deals.js": "ca9c796d02520ea9f4407486d88b30bf2b4688676d158f2d964244d46ad8adb4",
    "css/fonts.css": "cce432ddf299c5362076020f4a56f8202d0fc3cc6f12404f213a79112bc657ec",
    "js/store.js": "42949d568aa7a2b6d93aedf273866b045ac0d870007ff8c2238522a57fddd911",
    "js/app.js": "f0e390f25feba164e0dea02416fed13af00ec1fb85b5be3068b6e9220ed3c812",
    "js/admin.js": "fb594e39bfe961497a9d469637643d925e65844292ef4a3fa4bb4b6ed56ff0c3",
    "js/i18n.js": "97d4352f536562734a11a28a3fb9f6bc80bcade66cf737d624eb8195d573ac05",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "8adbcfd5ab630d89fbc8edc02448a0a0a837f915a4dd6e3a7a59118f7d7e483a",
    "sw.js": "f8e51a78429eb431c91bce2697984d8a4e3db722339544af01c4c4a05205edee",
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
