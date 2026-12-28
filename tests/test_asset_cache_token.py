"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "284"
ASSETS = {
    "css/style.css": "feafd4d2e9c740e28a149b06ca1be983543cc97e3d687d911af3970bbc346782",
    "css/atelier.css": "b0464b54120df5c1a61fc98c04998c89ba91b23c170046adc217f49f8087653d",
    "js/deals.js": "52f4deb0ce497b9cce7ffbb53d7dc91ce38c8af1ff3e9131b0ef31cc8c352974",
    "js/boot.js": "559c76d5bec928f796ac62a99d924304be510d944bc5463957ff5b7f1c709d9c",
    "css/fonts.css": "8b4ca7a3bbb44083eb28edec9c90bf4984742dd8957066d3038d9a5183b4d256",
    "js/store.js": "4a1e9b519b9911a6661ba5f02176b818c17a55006c5aaf155dedebed1fb3b4f2",
    "js/app.js": "28f1590f5d52193806db77fc19ae6960f509d721e84cd2c0ecd7ad9a45783001",
    "js/admin.js": "5896962ec8ea4c241387171d9b97111f74f57461ec6f0b6c9a4992396bd65b7b",
    "js/i18n.js": "79021b60c6b4cf07f53cf64f5cfb4decb558cbf0f06cd410c573c69fea6ba907",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "8adbcfd5ab630d89fbc8edc02448a0a0a837f915a4dd6e3a7a59118f7d7e483a",
    "sw.js": "f0ba40ea433006d086d4495fbd2e322eeee88e56b39079314e6df13ca7a0a254",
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
