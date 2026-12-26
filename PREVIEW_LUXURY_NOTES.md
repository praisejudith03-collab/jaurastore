# Warm Luxury — Storefront Preview (prototype, do not merge as-is)

Branch: `arena/e2bef89e-jaurastore` (branched from `main` @ `450ddc5`).
Nothing here touches production until this branch is merged **and** the
preview layer is promoted properly (see "If you approve it" below).

## What to test in the live preview

Open the preview, then try, in order:

1. **Hero stack** — swipe/drag (or use ‹ ›, the dots, or ←/→ keys) through
   the Best Seller cards sitting on the gold pedestal. Each card shows its
   live price and one gold **Add to bag** button; the heart is the existing
   wishlist toggle.
2. **Currency** — tap `₦` / `CFA` on the floating pill (right side, above
   WhatsApp). Stack prices, grid prices and the bag must all switch.
3. **Buttons** — press any cocoa pill / gold CTA: it sinks
   (`translateY(2px)`, bottom edge collapses). Sold-out items keep the
   shop's red “Out of stock” button.
4. **Bag / search / account** — add from the stack or a grid card, open the
   bag from the header cart icon, open search (header magnifier / dock),
   open the menu → Account/Wishlist. All are the original flows.
5. **Grid cards** — images fill the card top edge-to-edge (4:5, cover,
   20px radius); cards lift on hover and fade/raise in on scroll.
6. **Clean-ups** — no video, no second Best Sellers rail, no butterflies,
   no “Welcome to Jaura Store” popup, no review widgets. One static Benin
   delivery strip under the header; WhatsApp is a smaller 44px bubble above
   the dock with the currency pill spaced directly above it.

## How it is built (why it is safe)

| File | Change |
| --- | --- |
| `css/preview-luxury.css` | **New.** Every rule scoped to `body.ja-lux-preview`. Loaded after `style.css` on Home + Shop + Product only. |
| `js/preview-luxury.js` | **New.** Runs last on Home/Shop/Product. Strips the video/best-seller nodes before `app.js` init (so `mountHeroVideo()` and the old auto-scroll find nothing and return), swaps hero copy, builds the stack from the same pool the old Best Sellers rail used (badge `bestseller`, then featured/sale), reusing `JA.priceHTML`, `JA.productUrl`, `JA.mediaHTML` and the delegated `[data-add]`/`[data-wish]` handlers. |
| `index.html`, `shop.html`, `product.html` | The only edited files: one CSS link, one script tag, and the `ja-lux-preview` body class each. |
| `css/style.css`, `js/store.js`, `js/app.js` | **Untouched.** Cart/bag state, NGN/CFA logic, search, wishlist, account, routing, admin — all exactly as production ships them. |

Rebuilds: the stack re-reads `JA.products()` on `ja:catalog`/`ja:rerender`
only when the pool actually changed; prices repaint themselves through the
existing `[data-price-for]` machinery on every currency toggle.

## Revert (one minute)

Delete the `preview-luxury.css` link and the `preview-luxury.js` script tag
from `index.html` + `shop.html` + `product.html` (and optionally the body class). The shop
is then byte-for-byte the current storefront; the two new files can stay
unreferenced or be deleted.

## If you approve it (promotion checklist — not done here)

1. Fold the preview CSS into `css/style.css` and delete the separate file;
   move the stack markup into `index.html` and the stack builder into
   `js/app.js` (replacing `mountHeroVideo()` + the `[data-bestsellers]`
   rail), removing the runtime stripping.
2. Remove the butterfly/welcome/review markup at source
   (`js/store.js` header/footer/welcome, PDP reviews in `js/app.js`)
   instead of hiding it.
3. Update the pinned tests that assert the old design:
   `tests/test_api.py` (hero-video assertions),
   `tests/test_header_layout_lock.py` (butterfly + floating-control
   geometry — the preview keeps the pill clear of the smaller bubble, but
   the lock's exact numbers were written for the 58px bubble).
4. Re-run the currency/cart/wishlist sims (`tests/_currency_refresh_sim.mjs`,
   `tests/_homepage_currency_dom_sim.mjs`, `tests/_store_sim.mjs`).
