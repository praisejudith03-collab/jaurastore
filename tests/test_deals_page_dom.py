"""The /deals page, booted in a real DOM, must actually run.

`tests/test_deals_engine.py` proves the engine and the shipped strings, but a
page can pass every string assertion and still render nothing when the module
that paints it is broken. That is exactly what happened while this page was
built: `js/deals.js` read the shop API off `window.JA`, while `js/store.js`
publishes it as a top-level `const JA` (a global *lexical* binding, not a
window property). Every product photo, price line and fallback card silently
vanished and no Python test noticed. `tests/_deals_page_dom_check.mjs` now
boots the real page and fails on that class of bug.

Run with: python3 -m pytest tests/test_deals_page_dom.py -q
"""
import os
import subprocess

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "tests", "_deals_page_dom_check.mjs")


def test_deals_page_boots_and_paints_its_contract():
    """jsdom is a developer dependency (`npm install jsdom`, or JA_JSDOM_DIR),
    so a laptop without it skips. CI installs it and sets JA_REQUIRE_BROWSER,
    where a missing install is a FAILURE — a green run must never mean the
    page was not exercised."""
    result = subprocess.run(["node", SCRIPT], cwd=ROOT, text=True,
                            capture_output=True, timeout=600)
    if result.returncode == 3:
        message = ("jsdom is not installed (npm install jsdom, or set "
                   "JA_JSDOM_DIR); the deals page DOM check did not run")
        if os.environ.get("JA_REQUIRE_BROWSER") == "1":
            pytest.fail(message + " - CI installs it, so this is a broken build")
        pytest.skip(message)
    assert result.returncode == 0, (
        "the deals page broke a shopper-facing contract:\n"
        + result.stdout + "\n" + result.stderr)
    assert "DEALS PAGE DOM CHECKS PASSED" in result.stdout


def test_the_check_covers_both_deal_states_and_the_navigation():
    """A page is only proved on the states it boots. The empty shelf and a
    live campaign are different code paths, and the Deals entry lives in the
    shared chrome — so all three passes must stay in the script."""
    script = open(SCRIPT, encoding="utf-8").read()
    for needle in (
        "empty: a warm empty state is shown",
        "empty: no campaign card or countdown is rendered",
        "live: each catalogue rule gets one row",
        "currency: CFA view does not mix Naira",
        "currency: a late live FX rate repaints CFA-native deals",
        "nav: Deals sits right after Home in the dock",
        "nav: the cart count badge and search survived",
    ):
        assert needle in script, f"the deals page check lost: {needle}"


def test_the_page_and_its_assets_are_shipped():
    """The check reads real files: if one moves, the guard must move with it."""
    for rel in ("deals.html", "js/deals.js", "css/atelier.css"):
        assert os.path.exists(os.path.join(ROOT, rel)), rel
    html = open(os.path.join(ROOT, "deals.html"), encoding="utf-8").read()
    assert 'data-page="deals"' in html
    assert "js/deals.js" in html
    assert "css/atelier.css" in html
