"""The Home and Money desks: the wiring the owner actually taps (round 3).

The server contracts live in tests/test_money_api.py and the arithmetic in
tests/test_profit_engine.py. This file pins the FRONT END, because a page whose
button points at a route that no longer exists is broken even when every
server test is green:

  * the dock is exactly Home, Orders, Products, Money, More;
  * the five "needs attention" boxes are removed, not hidden;
  * Home paints four cards from /api/admin/home, never from local arithmetic;
  * Money keeps N naira and F CFA apart and shows what is waiting for a cost;
  * the order itself carries delivered / refund / cancel (with "Refund due");
  * the new surfaces use the cream-terracotta-gold palette, never purple.

Run with:  python3 -m pytest tests/test_admin_home_money_ui.py -q
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

ADMIN_JS = open(os.path.join(ROOT, "js", "admin.js"), encoding="utf-8").read()
CSS = open(os.path.join(ROOT, "css", "style.css"), encoding="utf-8").read()


def _block(marker, opening, closing):
    """The CSS from the comment that introduces `marker` to `closing`."""
    inner = CSS.index(marker)
    start = CSS.rindex("/*", 0, inner)
    end = CSS.index(closing, inner)
    return CSS[start:end]


def test_the_dock_is_home_orders_products_money_more():
    docks = ADMIN_JS[ADMIN_JS.index("const ADMIN_DOCK_TABS"):]
    docks = docks[:docks.index("];")]
    assert re.findall(r'"(\w+)"', docks) == ["home", "orders", "products", "money"]
    dock_html = ADMIN_JS[ADMIN_JS.index('<nav class="admin-app-nav"'):]
    dock_html = dock_html[:dock_html.index("</nav>")]
    labels = re.findall(r"<span>([^<]+)</span>", dock_html)
    assert labels == ["Home", "Orders", "Products", "Money", "More"], labels
    assert 'TAB_TITLES = { home: "Home"' in ADMIN_JS
    assert 'money: "Money"' in ADMIN_JS


def test_the_default_desk_is_home_and_the_panels_exist():
    assert 'function paintDesk(tab = "home")' in ADMIN_JS
    assert 'id="panel-home"' in ADMIN_JS and 'id="panel-money"' in ADMIN_JS
    assert "homePanel()" in ADMIN_JS and "moneyPanel()" in ADMIN_JS
    assert "fillHome()" in ADMIN_JS and "fillMoney(moneyPeriod)" in ADMIN_JS


def test_the_five_attention_boxes_are_removed_not_hidden():
    for gone in ("needs-attention", "needs-bars", "needs-grid", "attention-bar",
                 "attention-drawer"):
        assert gone not in ADMIN_JS, f"{gone} must not come back"
    start = ADMIN_JS.index("function analyticsPanel()")
    body = ADMIN_JS[start + 10:]
    body = body[:body.index("\nfunction ")]
    assert "needs-attention" not in body
    # Traffic keeps the measurement charts, without the work queue.
    assert "an-chart" in body


def test_home_reads_the_server_and_shows_four_cards():
    for key in ("sales", "profit", "newOrders", "toDeliver"):
        assert f'data-card="{key}"' in ADMIN_JS or f'["{key}",' in ADMIN_JS
    assert 'window.JA_NET.api("api/admin/home")' in ADMIN_JS
    assert "api/admin/needs-attention" not in ADMIN_JS, (
        "Home reads its own endpoint; the retired queue is not the badge source")
    # Both currencies are shown, never summed.
    assert "cashText(sales.NGN" in ADMIN_JS and "cashText(sales.CFA" in ADMIN_JS
    # A missing cost makes the profit card say so.
    assert "Not final — a cost is missing" in ADMIN_JS
    assert "have no supplier cost" in ADMIN_JS


def test_home_offers_the_voice_and_whatsapp_order_flow():
    assert "data-open-add-order" in ADMIN_JS
    assert 'api/admin/orders/manual' in ADMIN_JS
    assert 'value="whatsapp"' in ADMIN_JS and 'value="voice"' in ADMIN_JS
    assert "Save &amp; confirm" in ADMIN_JS and "Save as pending" in ADMIN_JS


def test_money_keeps_the_currencies_apart_and_shows_the_waiting_cost():
    money = ADMIN_JS[ADMIN_JS.index("function moneyCurrencyBlock"):]
    money = money[:money.index("/* ----------------------------------------------------")]
    assert '["NGN", "CFA"].map' in ADMIN_JS
    assert "Supplier cost" in money and "Expenses" in money and "Net profit" in money
    assert "Refunds returned" in money
    assert "waiting for a supplier cost" in money.lower()
    assert "Refund due" in money
    for period in ("today", "week", "month", "year"):
        assert f'["{period}",' in ADMIN_JS
    assert "data-money-period" in ADMIN_JS


def test_the_cost_fixer_saves_once_per_product():
    assert "data-save-cost" in ADMIN_JS
    assert 'api/admin/money/cost' in ADMIN_JS
    assert "costNgn" in ADMIN_JS
    assert "placeholder=\"${suggested" in ADMIN_JS, (
        "the fixer offers the estimate it already knows, prefilled as a hint")


def test_expenses_can_be_added_edited_and_deleted():
    assert 'api/admin/money/expenses' in ADMIN_JS
    assert "data-edit-expense" in ADMIN_JS and "data-del-expense" in ADMIN_JS
    assert "data-open-add-expense" in ADMIN_JS
    for field in ('name="type"', 'name="currency"', 'name="amount"', 'name="date"'):
        assert field in ADMIN_JS, field


def test_the_archive_is_read_only_and_holds_the_retired_batches():
    assert "api/admin/money/archive" in ADMIN_JS
    assert "function fillMoneyArchive" in ADMIN_JS
    archive_block = ADMIN_JS[ADMIN_JS.index("async function fillMoneyArchive"):]
    archive_block = archive_block[:archive_block.index("\n}\n")]
    for writer in ("method: \"POST\"", "method: \"PATCH\"", "method: \"DELETE\""):
        assert writer not in archive_block, "the archive must stay read-only"


def test_the_order_itself_carries_delivered_refund_and_cancel():
    assert "data-delivered=" in ADMIN_JS
    assert "/delivered" in ADMIN_JS
    assert "data-refund=" in ADMIN_JS and "/refund" in ADMIN_JS
    assert "data-cancel-order=" in ADMIN_JS and "/cancel" in ADMIN_JS
    assert "Refund due" in ADMIN_JS
    assert "keepCost" in ADMIN_JS and "reverseCost" in ADMIN_JS
    # The refund is dated and reasoned, not a bare number.
    assert 'name="reason"' in ADMIN_JS and 'name="date"' in ADMIN_JS


def test_the_sheets_checklist_is_reachable_and_actionable():
    """"Drive is not connected" must lead to the step that failed."""
    assert "function openSheetsSheet" in ADMIN_JS
    assert 'api/admin/accounting/google/verify' in ADMIN_JS
    assert "data-sheets-check" in ADMIN_JS
    assert "google/connect" in ADMIN_JS
    # Each step renders its own reason and its own fix.
    assert "function sheetsStepHTML" in ADMIN_JS
    assert "step.detail" in ADMIN_JS and "step.action" in ADMIN_JS
    assert "This is not an all-clear." in ADMIN_JS


def test_the_new_surfaces_use_the_cream_terracotta_gold_palette():
    block = _block("ROUND 3 · HOME AND MONEY", "", ".mn-sheet { align-items: center; }")
    assert "--terra: #b4552f" in block
    lower = re.sub(r"/\*.*?\*/", "", block, flags=re.S).lower()
    for purple in ("purple", "#7d47bd", "#6d39ad", "#8b5cf6", "#a855f7", "#5b309f"):
        assert purple not in lower, f"{purple} is not allowed in the admin"


def test_the_admin_stylesheet_has_no_purple_left():
    # The whole admin works on cream / terracotta / gold. Legacy purple from the
    # 2020 dashboard is gone (the storefront's own files are not touched here).
    for purple in ("#7d47bd", "#6d39ad", "#5b309f", "#5b29ae", "#faf7fd", "#dfd1f1",
                   "#d5b8f1", "#e4d9f2", "#55407a"):
        assert purple not in CSS, f"{purple} styling is still in the admin sheet"


def test_home_and_money_are_mobile_first():
    cards = re.search(r"\.hm-cards \{([^}]*)\}", CSS).group(1)
    assert "grid-template-columns: 1fr" in cards, "one column on a phone"
    blocks = re.search(r"\.mn-blocks \{([^}]*)\}", CSS).group(1)
    assert "grid-template-columns: 1fr" in blocks
    wide = CSS[CSS.index("@media (min-width: 560px)"):]
    assert ".hm-cards { grid-template-columns: 1fr 1fr; }" in wide
    assert ".mn-blocks { grid-template-columns: 1fr 1fr; }" in wide
    assert "min-height: 46px" in re.search(r"\.hm-actions \.btn \{([^}]*)\}", CSS).group(1)
