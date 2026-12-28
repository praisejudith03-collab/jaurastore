# Round 7 — category order, glued sticky header, photo fill, PDP controls, deals first paint, stock verification transport (2026-12-28)

Base: `main` @ `611de6f` (PR #188 merge). Rollback point unchanged:
`ac91e4a3241fb47bfb02aa15c9e2f322be95916f` (cite-only; not present in the
local clone). Asset token **v279 → v280** (`tools/asset_version.py --write`).

## 1. Global category order (every surface)

Exact order everywhere — shop grid, homepage sections, filters, menus,
navigation, API and fallback lists:

1. **All Products** (the shop's pseudo-category, rendered first by
   `renderShop()`), 2. **Household items & kitchen equipment**
   (`household`), 3. **Perfume** (`perfume`), 4. **Bags** (`bags`),
   5. every remaining category in its existing order.

The pin lives at the read/normalize level so Admin saves and catalogue
merges cannot undo it: `api.PINNED_CATEGORY_IDS` + `_ordered_categories()`
(server), `js/store.js` `PINNED_CATEGORY_IDS` + `normalizeOrder(cats,
pinLeaders)` (storefront pins; the Admin desk still edits the stored order,
which the public read re-pins on the way out), `shopCategoryIds()` (product-
only ids cannot slip to the end of the pill grid), `DEFAULT_CATEGORIES`
reordered, and `data/categories.json` rewritten in the same order.
`/shop` pills are now a compact grid — `repeat(auto-fit, minmax(148px, 1fr))`
(2 columns pinned at ≤430px) — every category visible on load, no horizontal
scroll, no "More" toggle; long labels wrap inside their cell.

## 2. Sticky banner + header, glued

`headerHTML()` renders `.header` then `.conv-bar` as siblings inside
`#site-header`, but the wrapper was `position:relative` and a legacy rule
set `.header` relative too — so nothing stuck. Round 7 final cascade in
`css/atelier.css`: `#site-header { position: sticky; top: 0 }` on
non-admin pages, inner `.header` back to relative flow. Banner + header
(hamburger left, centred logo, search/cart right — layout lock untouched)
scroll as one glued top group on every storefront page.

## 3. Best-seller stack, waves, photo fill

- Stack outer box unchanged (`min(520px, 92vw)` × `clamp(300px, 50vw, 360px)`,
  phone `clamp(330px, 96vw, 400px)` — still pinned). Inside it, the
  terracotta copy column yields: desktop inner grid `1.05fr/0.95fr →
  0.82fr/1.18fr`, slimmer copy padding, phone rows `1.3fr/0.7fr →
  1.45fr/0.55fr`. "BEST SELLERS" below "SHOP NOW" and the auto-scroll are
  untouched. The phone best-stack `contain` fit (≤430px, deliberate) is kept.
- Waves: Round 6 already clears `section`/`main` bands; Round 7 names the
  remaining legacy band classes (`.how-bar` pink, `.section-tight`,
  `.band-soft`, `.lux-reel`, heroes) explicitly at final-cascade specificity
  so no opaque patch can repaint over the fixed ribbon sheet.
- Photo fill root cause fixed in the winning layer of `css/style.css`:
  `.card-media img` (was `contain !important; padding: 6px !important`) and
  the PDP main image (was `contain !important; padding: 8px !important`)
  are now `cover` with no padding, edge-to-edge in their rounded windows.

## 4. PDP controls, cart/wishlist, /deals

- **No "BUY IT NOW"**: the button, its handler, `css/atelier.css`
  `.pdp-buy-now` styles and the `pdp.buyNow` EN/FR copy keys are removed.
  The single **ADD TO CART** button carries no price text
  (`label.textContent = t("pdp.add")`); the live NGN/CFA price stays in the
  price block above, and stock gating is unchanged.
- Cart icon/badge and the truthful wishlist count (`wishCount()`, hidden at
  zero) are unchanged from Round 6.
- **/deals first paint**: `_deals_public_products()` now also ships each
  product's public `image/images/priceNgn/priceCfa/slug/stock_available/stock`
  (already public on the catalogue), and `js/deals.js` paints a bulk row from
  that payload snapshot when the catalogue record has not landed yet; while
  neither has landed it holds a quiet `aria-busy` loading card instead of
  flashing the empty state. Sold-out now uses the row's own variant count
  (`stockFor(product, variant)`). Bulk-only public exposure and Admin
  extensibility for future promo kinds are unchanged.

## 5. Stock verification transport + supplier watchdog

Root cause of "We couldn't verify current stock. Please try again." for
valid In Stock items: the cart probe (`validateCartOnServer`) gave the
whole round trip **5 seconds total** — Net.js spends part of that
bootstrapping the CSRF token from `/api/config` — and any timeout/5xx/503
aborted the add. Round 7:

- 15s budget; up to 3 attempts with backoff on transient failures
  (timeouts, 429/5xx, catalogue-read 503); a 403 stale-CSRF refreshes the
  token once inside the same add (`JA_NET.csrf(true)`);
- definitive answers still block instantly: `out_of_stock`,
  `insufficient_stock`, `unknown_product`, HTTP 400/409;
- after retries are exhausted the line is kept provisionally
  (`{ ok: true, provisional: true }`) — the shopper already passed the
  local catalogue gate, and checkout re-validates + reserves atomically,
  so a cold/slow server can no longer refuse a valid item while a truly
  out-of-stock item/variant stays blocked server-side;
- direct-fetch fallback when `JA_NET` failed to load; the
  `cart.verifyFailed` copy now reads "This item is temporarily
  unavailable. Please try again." (EN/FR) for the rare non-definitive
  400 path.

Supplier watchdog: `tools/supplier_sync.py --full` refuses to run without
Supabase credentials (exit 2, sandbox has none and cannot reach
Supabase). The live sweep was triggered against supplier state via the
`supplier-watchdog` GitHub workflow (`workflow_dispatch`, mode=full);
results are reported on the PR.

## Tests

- New `tests/test_storefront_round7.py` (11 tests) pins all of the above.
- Deliberately updated pins (owner directives supersede them):
  `test_category_roundtrip.py` (pinned leaders now lead the public list
  regardless of stored order; non-pinned reorders still persist),
  `test_storefront_round6.py` (best-stack phone rows + desktop copy padding),
  `test_pdp_gallery_and_seasonal.py` + `_pdp_seasonal_dom_check.mjs`
  (Buy It Now removed; ADD TO CART carries no price).
- Full verification numbers are recorded on the PR (suite + DOM harnesses +
  watchdog run), per the pre-merge reporting instruction.
