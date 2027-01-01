"""Shared asset cache tokens must change whenever shipped bytes change."""
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[1]
TOKEN = "290"
ASSETS = {
    "css/style.css": "feafd4d2e9c740e28a149b06ca1be983543cc97e3d687d911af3970bbc346782",
    "css/atelier.css": "b055f097577d5213167dbace28867785ae3b7659a36fc005c1022bdf874e8ee6",
    "js/deals.js": "52f4deb0ce497b9cce7ffbb53d7dc91ce38c8af1ff3e9131b0ef31cc8c352974",
    "js/boot.js": "559c76d5bec928f796ac62a99d924304be510d944bc5463957ff5b7f1c709d9c",
    "css/fonts.css": "a94b36cfccd11531ba5bc33c68a002018235fb952c2836dff1659774f06db531",
    "js/store.js": "721bc4d9dca42a4a3904dea06ce6d05b3689918e3e1a0e62da81477bf10dadbe",
    "js/app.js": "20c85fce9d55ccf2a52127ab08c0164454b9a142fe4ea816321b9de15a77b728",
    "js/admin.js": "e18739059a3622093f83a582e3ab02a843cdb4a2bc3856d55418248b897dc078",
    "js/i18n.js": "d85d0d7c9dc8387a3fd0f531ca08dc5812c5298252fecee9adabe64a5ac2be25",
    "js/net.js": "4789deba96beb84abac450096adf8a2df61a5c5b83bf31951b11b7af40109779",
    "js/accounting.js": "8adbcfd5ab630d89fbc8edc02448a0a0a837f915a4dd6e3a7a59118f7d7e483a",
    "sw.js": "3d6cda22fe30104218c6b60c6a6310544d7174e397351a03b4369bf29aa538e8",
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
