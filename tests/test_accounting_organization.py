"""/admin/accounting order: ledger panel first, legacy desk kept, closed by default.

* The Open Google Sheet button, auto-sync status, expense form and NGN/CFA
  profit bands live in #ledger-desk, which comes before the legacy desk.
* The legacy desk is NOT deleted: it sits in a closed-by-default <details>
  titled "Legacy Accounting Tools" and still owns #accounting-root.
* The legacy desk opens itself when sign-in is needed or the CSV importer is
  requested (#import), so nothing becomes unreachable.
* The helper copy on the trimmed panels stays short.
"""
import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as fh:
        return fh.read()


def test_the_new_panel_comes_before_the_legacy_desk():
    html = _read("accounting.html")
    ledger_at = html.index('id="ledger-desk"')
    legacy_at = html.index('<details class="ld-legacy" id="legacy-accounting">')
    assert ledger_at < legacy_at
    legacy_block = html[legacy_at:html.index("</details>", legacy_at)]
    assert "<summary>Legacy Accounting Tools</summary>" in legacy_block
    assert 'id="accounting-root"' in legacy_block
    assert "<details" in legacy_block and " open" not in legacy_block.split(">")[0]


def test_the_ledger_panel_carries_the_four_first_blocks():
    ledger = _read("js/accounting-ledger.js")
    assert "Open Google Sheet" in ledger
    assert "Add expense" in ledger
    assert 'CATEGORIES = ["Transportation", "Carton", "Packaging", "Misc"]' in ledger
    assert "Total profit" in ledger
    for band in ("Gross Sales", "Costs &amp; Expenses", "Net Profit"):
        assert band in ledger


def test_the_legacy_desk_opens_for_sign_in_and_for_the_csv_importer():
    js = _read("js/accounting.js")
    assert 'const legacyWrap = document.getElementById("legacy-accounting");' in js
    show_login = js[js.index("function showLogin("):]
    assert show_login.index("openLegacy();") < show_login.index("root.innerHTML")
    assert 'if (window.location.hash === "#import") {\n        openLegacy();' in js


def test_the_legacy_desk_is_still_mounted_by_the_same_script():
    js = _read("js/accounting.js")
    assert 'document.getElementById("accounting-root")' in js
    assert "/js/accounting-ledger.js" in _read("accounting.html")


def test_trimmed_helper_copy_is_short_and_the_old_paragraphs_are_gone():
    admin = _read("js/admin.js")
    for old in (
        "Master switch for every promo-code discount",
        "A queued job is work the server has accepted",
        "Resend sends one private copy per recipient",
        "A big list goes out in small background batches",
        "Every catalogue product is listed <strong>newest to oldest</strong>",
        "Today's rotation across the WHOLE catalogue",
    ):
        assert old not in admin, old
    for new in (
        "Master switch for every promo code.",
        "Completed jobs clear after 24 hours.",
        "Each person gets a private copy.",
        "Newest first. Search, or scroll to load more.",
        "Every product with its own tier rule appears here automatically.",
    ):
        assert new in admin, new
    # No helper paragraph in the trimmed panels runs past two short lines.
    for match in re.finditer(r'<p class="admin-note[^"]*">([^<]{0,400})', admin):
        text = match.group(1)
        if any(k in text for k in ("Today's picks", "Emails customers", "Newest first",
                                   "Master switch", "Sends to every", "Completed jobs",
                                   "Every product with its own")):
            assert len(text) <= 140, text


def test_legacy_accounting_helper_copy_is_trimmed():
    js = _read("js/accounting.js")
    assert "One line per product. Edits save themselves." in js
    assert "Enter each item’s supplier cost and the delivery expense." in js
    assert "Type the supplier cost for each item" not in js
