"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "293"
ASSETS = {
    "css/style.css": "feafd4d2e9c740e28a149b06ca1be983543cc97e3d687d911af3970bbc346782",
    "css/atelier.css": "d9032ba09512c7fc566d5a53d672c578b4380a1b225c183b1396e21abd407b25",
    "js/deals.js": "52f4deb0ce497b9cce7ffbb53d7dc91ce38c8af1ff3e9131b0ef31cc8c352974",
    "js/boot.js": "559c76d5bec928f796ac62a99d924304be510d944bc5463957ff5b7f1c709d9c",
    "css/fonts.css": "3815053b939c8777bbd04e2e3cfadfccc49b2d19535cc3b43a8eb6c41bc6ee63",
    "js/store.js": "024e586667fbed4bd1dde1817e50c8c64c56f165f0b050f802adc471b6a060e3",
    "js/app.js": "55e0017ea58731cd413ef7a6f0de1e5725e1f5c129937ffc9a5f0b2ccd2615f2",
    "js/admin.js": "b5783c7532afb7a753c3d5389514f6327c74842af219d58a487d4f6f925e446d",
    "js/i18n.js": "a5101d35972ecb7317f6db36c0fd74008c20aab3fe438c9b109734f75c82816f",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "ebbca93307444821aaca6b310ff7bb6f9ac44cf1d10db4539cc18aa072f06ff8",
    "sw.js": "693d640f7e3e24203849a4f7ddbae8a7931cc32332897c8b9daaa55313a086df",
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
