# Round 6 — Waves everywhere, best-seller proportions, shop cleanup, cart & wishlist truth (2026-12-28)

Branch: `arena/634d7786-jaurastore`, branched from `main` @ `597c03b` (PR #187 merge).
Rollback point kept intact: `ac91e4a3241fb47bfb02aa15c9e2f322be95916f`.
Asset token bumped v277 → v279 via `tools/asset_version.py --write` (fingerprints refreshed).

## 1. Home best-seller stack — same outer box, photo-first inside

- The stack container's width/height rules are **unchanged** (outer dimensions pinned by the
  pre-existing layers; a contract test asserts Round 6 does not resize `.best-stack`).
- Inside the same card, the terracotta copy block gives height/padding back to the photo:
  - Phones (≤640px): grid rows go from `0.92fr / 1.08fr` (copy-heavy) to **`1.3fr / 0.7fr`**,
    so the photo grows from ~46% to ~65% of the card and now fills its window
    (`object-fit: cover`, centred — no cream side pillars / letterboxed thumbnail).
    Copy compacts to kicker + title + price + one button row (smaller type, 4–12px padding,
    34px button).
  - Desktop/side-by-side layouts also slim the copy padding (22px → 16px side) and photo
    margins, enlarging the photo within the unchanged card.
- A clear **BEST SELLERS** label (`home.bestSellers`, EN “Best Sellers” / FR “Meilleures ventes”)
  now sits directly below the SHOP NOW / Deals row and immediately above the stack, aligned to
  the stack width at every breakpoint.
- Auto-scroll is untouched (same 3.8s interval, prev/next, dots, swipe).

## 2. Multi-ribbon wavy background — every page, every scroll depth

- `mountWaves()` (js/store.js) now mounts **ten thin silk ribbons in three clusters**
  (top / middle / foot of the viewport) after the owner's reference artwork, with alternating
  drift directions and slow durations (76–132s, transform-only). Each ribbon path repeats every
  720 units so the −50% loop is seamless. Back-office pages (admin/accounting) never mount it.
- The fixed sheet was already present at all scroll depths, but legacy layers gave whole page
  bands **opaque backgrounds** (`#fbf6f0` sections, white `.ck-hero`, coloured footer…), which
  painted over the ribbons and produced the plain bands seen while scrolling. Round 6's final
  cascade makes storefront page bands (`section`, `main`, `.ck-hero`, `.au-footer`, …)
  transparent over the sand body gradient, so the ribbons (and the footer wave layer) show
  through Home, Shop, Deals, PDP, Cart, Checkout, Account and Footer alike. Cards/panels keep
  their own surfaces for legibility.
- `prefers-reduced-motion`: ribbons stay mounted but **static** (animation pinned off) instead
  of vanishing to a blank ground.

## 3. /shop — plaque removed, categories all visible at once

- The hanging “Welcome to Jaura Store.” plaque above the shop hero is **removed from
  shop.html** (plus a CSS backstop so a cached old page cannot resurrect it). The wordmark
  banner below the crumbs remains.
- The horizontal auto-drifting category strip is gone: `startCatStripDrift` and its call are
  deleted from js/app.js. Categories now render as a **wrapping, non-scrolling grid** of larger
  (16–17px), bold (650), underlined links showing **every** category at once; the active
  category is deep terracotta at weight 800 with a 3px underline and `aria-current="true"`.
  Category names/order are unchanged.

## 4. Cart treatment & wishlist truthfulness

- Header cart: filled cart silhouette in deep terracotta inside the existing champagne pill,
  terracotta count badge seated on its top-right corner (the reference treatment). Header
  layout lock (menu-left / centred logo / search+cart-right) is untouched.
- Cart page + mini-cart drawer: cream surfaces, champagne hairlines, terracotta summary
  heading/total and checkout pill. **No commerce logic changed** — rows, quantities, one active
  ₦/CFA currency, totals, checkout link and stock limits are exactly as before.
- Wishlist phantom “1” fixed at the root:
  - `wish()` sanitizes persisted storage (non-array → empty, deduped non-empty string ids).
  - New `wishCount()` is the only number the badge shows: persisted ids verified against the
    live catalogue (the same rows the wishlist page renders), so a deleted/unpublished
    product's stale id can never count. Empty persisted state is exactly 0.
  - The badge is **hidden at zero** (templates render the real count + `hidden`; CSS backstop),
    cart badge likewise hides at 0.
  - `refreshChrome()` now also runs on `ja:catalog`, so the badge corrects itself the moment
    the verified catalogue lands instead of freezing its first-paint guess.
  - Proven in a real DOM (`tests/_round6_dom_check.mjs`): stale id → hidden badge, count 0;
    wish a live product → badge 1; unwish → hidden again; malformed stored value → 0.

## 5. /deals — bulk-only live, campaigns extensible underneath

- Public `/deals` is unchanged in behaviour: it still presents the live catalogue
  bulk/percentage scan only (`campaigns: []`, now also `publicCampaignTypes: []`).
- The Admin/data model gains a declared extensibility contract in `deals.py`:
  - New first-class kind **`site_wide`** (“Site-Wide Discount”) alongside flash_sale,
    midnight_sale, combo, price_reduction, bogo, coupon, custom.
  - `CAMPAIGN_CAPABILITIES` declares each kind's scope / countdown eligibility (derived from
    the single `COUNTDOWN_TYPES` list) / product-or-code requirements / second-item-percent /
    tiers. `normalize_campaign` derives `capabilities` from the kind — a posted value can
    never widen it.
  - `PUBLIC_CAMPAIGN_TYPES` is an empty frozenset: saving a live combo/BOGO/site-wide/flash
    campaign in Admin changes nothing on the storefront until the owner deliberately promotes
    a kind. Admin composer gains the Site-Wide option (offline fallback presets mirror the
    server list) and the status hint states this contract.
- No promo was added to the live storefront; no campaign rows are seeded.

## 6. Preserved stability rules

- CSP-safe bootstrap (`js/boot.js` early catalogue fetch) untouched; no inline handlers added.
- Hidden customer-facing stock counts (`stockLineHTML` still renders nothing; real limits
  still enforced at cart/checkout server-side).
- No stock-verification toasts added.
- Google Sheets order sync and the checkout/order APIs are untouched (diff touches
  `checkout.html` only via the shared asset-token bump).

## Verification (exact, this sandbox)

- `tools/ci_check.sh` (the CI gate): **2971 passed, 34 skipped, 0 failed** in 363s.
  Skips are sandbox-only: 32 Playwright-Chromium tests (browser binary cannot be downloaded
  in this sandbox; CI installs it) + 2 Acorn JS-scope tests — the Acorn guard was then run
  separately with Acorn installed: **2 passed**.
- New contracts: `tests/test_storefront_round6.py` — **18 passed** (incl. the jsdom DOM harness
  `tests/_round6_dom_check.mjs`, 14 checks: label/stack/ribbons, shop categories, and the
  stale-wishlist phantom regression).
- Updated contracts: shop-plaque expectations in `test_pdp_gallery_and_seasonal.py` and
  `_pdp_seasonal_dom_check.mjs` now assert the plaque's absence (owner directive above).
- Asset gate: `python3 tools/asset_version.py --check` → ok at token v279.
- Known pre-existing sandbox note: `tests/_storefront_grid_check.mjs` reports one WebP-source
  check failure both here **and on the base commit 597c03b** in this jsdom environment
  (verified on a pristine worktree) — unrelated to this change; the pytest suite itself is green.
- Live smoke (Flask, sandbox DB): `/`, `/shop.html`, `/deals.html`, `/cart.html`,
  `/product.html` all 200; `/api/deals` returns the bulk-only payload with
  `publicCampaignTypes: []`.
