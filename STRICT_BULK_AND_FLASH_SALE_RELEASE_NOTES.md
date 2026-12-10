# Strict Per-Product Bulk Discounts + Scheduled Store-Wide Flash Sale

_Owner directive, 2026-12-10._

Two changes, one release: the shop-wide volume discount is gone for good, and
a scheduled, code-free **Store-Wide Flash Sale** replaces it as the only way
to cut prices across the whole catalogue.

---

## PART 1 — Global / store-wide bulk quantity discounts are DISABLED

A product earns a bulk quantity discount **only** when that product's own
record carries **both** `bulkQty > 0` **and** `bulkPercent > 0`. There is no
shop-wide fallback left anywhere.

| Layer | Before | Now |
|---|---|---|
| `growth.py` | `DEFAULTS["bulkDiscountTiers"]`, `_cap()` normalised tiers, `bulk_discount_percent()` priced them | the setting is **removed**; any stale value restored from an old row is dropped by `_cap()`; `bulk_discount_percent()` returns **0 unconditionally** (kept only so old imports cannot crash) |
| `api.py` `/api/site` | served the tiers (gated by promotions) | serves `bulkDiscountTiers: []` **always** — a cached bundle cannot resurrect a tier |
| `js/store.js` | `bulkDiscountTiers()` read the site row and fell back to a hardcoded `{minQuantity: 15, percent: 10}` | `bulkDiscountTiers()` returns `[]`, `bulkPercent()` returns `0`; `bulkPercentFor(p, qty)` is strict per-product only |
| `js/app.js` PDP hint | promised the next shop-wide tier | no offer → **no prompt at all** |
| `js/admin.js` Marketing | "Flexible bulk / volume discounts" tier editor | **removed**; product editor copy no longer mentions shop-wide tiers |
| `catalog.py` | `bulk_discount_for()` docstring mentioned the tiers | strict per-product; unconfigured products come back as explicit **`bulkQty: 0, bulkPercent: 0`** |

Checkout is unchanged in shape: the server still prices each line from the
live catalogue and never trusts the browser.

## PART 2 — Scheduled Store-Wide Flash Sale (auto-applied, no coupon code)

**Admin → Atelier → Marketing → Store-Wide Flash Sale**

* Enable / disable toggle
* Discount % (0–90)
* Start and End date/time (typed in the owner's local clock, stored as UTC)
* Optional banner text (blank → `Flash Sale — 15% Off Everything!`)

While the toggle is ON, the percentage is above 0 and the current time is
inside the window, **every** price drops by that percentage — product cards,
collection grids, search results, the product page, the cart drawer, the cart
page and the checkout — with **no promo code**.

* It is labelled **Store-Wide Sale** (`flash.badge` / `flash.label`, EN + FR)
  and is visually distinct from a product's own **Bulk** tag. The two never
  share a badge.
* It **stacks on top of** a product's own bulk discount
  (`1000 → bulk 20% → 800 → sale 10% → 720`), priced identically on both
  sides: plain percentage for Naira, clean 50-step ceiling for CFA.
* **Auto-expiry:** the window is re-evaluated against the server clock on
  every `/api/site` load *and* every 30 s in an open page. Toggling it off or
  letting the End time pass removes the discount **and every badge, banner
  line and product-page prompt** — no leftovers.
* Independent of the Promotions master switch (that one only gates coupons
  and per-product bulk).
* Recorded on each order as `flashSale {percent, label}` and each line as
  `flashPercent` / `listPrice`, so the admin order view and the receipt state
  it was a Store-Wide Sale.

## PART 3 — Cache, tests, deploy

* `python3 tools/asset_version.py --write` → token **249 → 250** across all
  HTML/JS/CSS plus `sw.js`, so phones pick the new bundle up immediately.
* New suite: `tests/test_flash_sale_and_strict_bulk.py` (17 tests) covering
  zero global bulk leaks (settings, site row, checkout, browser) and the
  flash sale (active window, start gate, expiry, toggle-off, stacking, caps,
  admin controls, real `js/store.js` execution in the node harness).
* Existing bulk/tier suites updated to the new contract
  (`test_bulk_discount.py`, `test_pr98_feature_updates.py`,
  `test_min_order_promo_gates.py`, `test_promo_arrivals_reminders.py`,
  `test_enterprise_hardening.py`).

## Rollout notes

* No database migration. The five flash-sale values live in the existing
  `growth_settings` key/value map and are mirrored to Supabase like every
  other growth setting.
* Any `bulkDiscountTiers` rows still in `growth_settings` become inert: they
  are dropped on the next settings save and are never served or priced.
* Products previously relying on the shop-wide tiers now sell at full price —
  that is the requested behaviour. Give a product its own **Bulk Quantity
  Threshold + Bulk Discount Percentage** in the product editor if it needs a
  quantity discount.
