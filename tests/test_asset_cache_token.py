"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "292"
ASSETS = {
    "css/style.css": "feafd4d2e9c740e28a149b06ca1be983543cc97e3d687d911af3970bbc346782",
    "css/atelier.css": "9cbb953d98a8bb1ed429fd745ff8d54e0ec784ee482e305a8dd6bfa863ac9d6a",
    "js/deals.js": "52f4deb0ce497b9cce7ffbb53d7dc91ce38c8af1ff3e9131b0ef31cc8c352974",
    "js/boot.js": "559c76d5bec928f796ac62a99d924304be510d944bc5463957ff5b7f1c709d9c",
    "css/fonts.css": "d790394f9b1fe9c65019dcd43bad9c53019074c3ec9b77647d50e611c57309f6",
    "js/store.js": "15a3197897211c07fcb70d34127d0cdbd843dbe9fe906c064fc102ec237af505",
    "js/app.js": "33a226c7ed3a460fbd9fab7a22a2da0b92eb2b9ec4a994fa5de743ca0ff7d7cd",
    "js/admin.js": "80d5e93ca3a53c7fefa325dc6a2ca10647e87f01216eb888cffc439b789724a1",
    "js/i18n.js": "a5101d35972ecb7317f6db36c0fd74008c20aab3fe438c9b109734f75c82816f",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "ebbca93307444821aaca6b310ff7bb6f9ac44cf1d10db4539cc18aa072f06ff8",
    "sw.js": "150fa980e83903a5c27fae959404f7d0dbbbf9b778779cf3a1dc5c14317892f9",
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
