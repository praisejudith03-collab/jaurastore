"""The admin Deals desk: automatic bulk-scan overrides.

Boots the REAL `admin.html` (real store.js + admin.js) in jsdom with a stubbed
network, so this fails if the panel stops painting or Save stops posting to
`api/admin/deals/bulk`.

Run with:  python3 -m pytest tests/test_admin_deals_desk.py -q
"""
import os
import shutil
import subprocess
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "tests", "_admin_deals_desk_check.mjs")


def _node():
    return shutil.which("node")


def _jsdom_dir():
    """A directory whose node_modules carries jsdom, or None to skip."""
    for candidate in (os.environ.get("JA_JSDOM_DIR"), "/tmp/ja-jsdom",
                      os.path.join(ROOT, "node_modules")):
        if not candidate:
            continue
        if os.path.isdir(os.path.join(candidate, "node_modules", "jsdom")):
            return candidate
    return None


@pytest.mark.skipif(not _node(), reason="node is not installed")
def test_the_admin_deals_desk_paints_and_saves_its_round_two_surfaces():
    env = dict(os.environ)
    jsdom = _jsdom_dir()
    if jsdom:
        env["JA_JSDOM_DIR"] = jsdom
    result = subprocess.run([_node(), SCRIPT], cwd=ROOT, env=env,
                            capture_output=True, text=True, timeout=180)
    if "SKIP: jsdom is not installed" in result.stdout:
        pytest.skip("jsdom is not installed (npm install jsdom)")
    assert result.returncode == 0, (
        "the admin Deals desk broke a contract:\n" + result.stdout + result.stderr)
    assert "ADMIN BULK DESK CHECKS PASSED" in result.stdout
    # The two Round-2 surfaces must both be exercised, never silently skipped.
    for needle in ("bulk: each scanned product gets a row",
                   "bulk: Save posts the override to the admin route",
                   "bulk: the panel repainted from the server's answer",
                   "bulk: the copy explains the scan is automatic"):
        assert needle in result.stdout, f"{needle} was not checked"
