# Admin simplification, profit engine & Google Sheets — the plan

**Owner brief (2026-12-27):** make `jaurastore.com.ng` admin simple, clean and
mobile-first in the shop's cream / terracotta / gold materials (no purple),
with an honest profit engine, one Money page, automatic Google Sheets sync, and
a five-item menu: **Home, Orders, Products, Money, More**.

This document is the plan. Nothing below is built yet.

---

## 1. What is actually there today (audit)

| Owner bullet | Current state in the repo | Verdict |
|---|---|---|
| Admin menu Home/Orders/Products/Money/More | 11 tabs + a link out to a separate `/admin/accounting` page. Dock is Dashboard, Products, Orders, Sales, Marketing + More. | Rebuild |
| Mobile-first, cream/terracotta/gold | Storefront is on-palette; the admin shell (`.adx-*`) is dense, desktop-grid first, with 11–12px buttons that collapse on phones. `css/atelier.css` line 41 keeps a `--purple` alias remapped to terracotta, so no purple hex ships — but nothing *enforces* that for the admin CSS. | Rebuild + add a guard test |
| Sales + Accounting merged | Two separate surfaces: the admin **Sales** tab reads *pushed batches* (`accounting.sales_summary`), and `/admin/accounting` (`js/accounting.js`, 2 047 lines) holds staging, push dialog, buying trips, expenses, CSV import. | Merge into one Money page |
| Remove batches, trips, push queue; keep records | `POST /admin/accounting/batches`, `/push`, `/sourcing*`, push dialog, "Buying trips" section (js/accounting.js:813). Rows live in growth settings + Supabase (`accounting_batches`, sourcing lists, `accounting_expenses`, Google creds). | Freeze writes, keep rows, read-only archive |
| Supplier cost per product/variant, in NGN | Already real: `catalog.supplierCost`, `optionSupplierCosts` / `variantSupplierCosts`, sanitised by `catalog._clean_supplier_cost`. | Keep, surface better |
| Net profit = sales − supplier cost − expenses | `accounting.entry_figures` computes sale − discount − supplier − transport, per snapshot. Expenses are only folded in for *pushed batches* (`sales_summary`). No order-based period report exists. | New engine |
| CFA cost converted at the rate I set; cost + rate saved on the order | Rate and cost **are** snapshotted at confirmation (`new_snapshot`, `payload.accounting`, rate immutable). Conversion uses the snapshot rate. | Keep, finish + prove |
| Never treat a missing cost as 0 → "Cost needed" | **Not implemented.** `new_snapshot` defaults `supplierCostNgn` to 0, so an order with no cost currently reports 100 % margin. | Fix — highest-risk item |
| Count confirmed/paid orders once; refunds & cancellations; no double delivery | Statuses are only `pending / confirmed / declined`. No paid, refund or cancel concept, no refund amounts. Delivery exists twice: as `deliveryExpense` inside the snapshot **and** as a `fee`/`transport` expense kind. | New status/refund model + one delivery rule |
| Money page: Today/Week/Month/Year, NGN & CFA apart | Sales tab has today/week/month/year/all but only per-currency batch totals; Accounting has its own summary. | New page |
| Add expense: amount, currency, type (transport, data, ads, other), date | `accounting.new_expense` exists but kinds are `purchase / payout / fee`, and the form sits on the accounting page. | Extend + move |
| Sheets: fix "Drive is not connected" | Message comes from `google_sheets.integration_status()` when OAuth creds are absent/unreadable. **Two real bugs found:** (a) `SCOPES = "openid email .../auth/drive"` — the Sheets API needs `.../auth/spreadsheets`, so even a connected token cannot write; (b) `_cipher()` needs a stable `GOOGLE_SHEETS_TOKEN_KEY` (or non-random `SECRET_KEY`), otherwise tokens cannot be stored. | Fix root cause + honest status |
| Sheets: auto-sync confirmed orders + expenses, no duplicates | Orders sync **only** when the owner pushes a batch (`sync_order_async` is not called on confirmation, by design). Expenses never sync. Dedupe exists for orders (`_existing_order_rows` on Order ID). | Auto-sync + expense tab with keys |
| Sheets: import past orders after preview, mark estimated costs | `import_historical_orders.py` (1 319 lines) + `POST /admin/accounting/import-historical` do a dry-run into the *staging queue* (which we are retiring), and nothing marks a cost as estimated. | Re-target to orders + estimated flag |
| Home: today's sales, profit, new orders, orders to deliver | `analyticsPanel` has a big "Needs attention" block (low stock, out of stock, supplier-linked low/out, waiting > 24 h) plus other boxes. | Replace with 4 cards |
| Remove those five boxes | `#needs-attention`, `attentionBlocks` (js/admin.js:2544-2900), `GET /api/admin/needs-attention`. | Remove from Home; keep the endpoint for the supplier alerts desk |
| Add order button (voice / WhatsApp customers) | No manual order entry exists at all — every order enters through checkout. | Build |
| Fix squashed buttons and spacing | Many admin buttons are 11–12 px with `min-height` under 36 px and fixed multi-column grids (`.adx-*`, `.aa-*`). | CSS pass + guard test |

**Consequence:** the "Cost needed" gap and the "delivery counted twice" risk are
already live today. They are the first things the new engine fixes.

---

## 2. Target shape

### 2.1 Menu (bottom dock, 5 items, thumb-reachable)

| Tab | Contains | Notes |
|---|---|---|
| **Home** | Today: Sales, Net profit, New orders, Orders to deliver. One "＋ Add order" button, one "Sync Sheets" status line. | No attention boxes, no stock boxes |
| **Orders** | Same list as today, plus: paid/refund/cancel actions, channel chip (WhatsApp / Voice / Walk-in / Store), filters Pending · To deliver · Confirmed · Refunded | Existing order rows reused |
| **Products** | Unchanged list + editor (supplier cost field promoted, "Cost needed" badge) | No behaviour change |
| **Money** | Sales · Supplier cost · Expenses · Net profit, Today / Week / Month / Year, NGN and F CFA side by side as their own columns, Add expense form, "Cost needed" list, Sheets sync strip | New |
| **More** | Deals, Marketing, Supplier alerts, Categories, Delivery, Settings, Account, **Archive (read-only)**, Sign out | Everything else, one tap away |

`/admin/accounting` stops being a page: the route redirects to
`/admin#money`, and its old deep links (`#import`) resolve to Money → Import.

### 2.2 Visual rules (mobile-first, house materials)

- Tokens: `--ja-sand #EDE4D8`, `--ja-cream #FFF9EF`, `--ja-terra #9E4728`,
  `--ja-terra-deep #7A351F`, `--ja-cocoa #6E321D`, `--ja-gold #D4AF6A`,
  `--ja-ink #2E241C`. No purple/blue/pink/harsh black anywhere, admin included.
- One column ≤ 640 px; two columns 641–1024 px; the cards row becomes a
  2×2 grid only above 420 px.
- Every tappable control ≥ 44 × 44 px, 15 px labels, 6–8 px vertical rhythm,
  12–14 px gutters, no fixed widths, no `white-space: nowrap` on buttons.
- Serif headings (shop typography), sans labels in small caps, gold hairline
  borders, cream cards on sand, terracotta only for primary actions.
- Numbers: `font-variant-numeric: tabular-nums` on every figure.
- A guard test asserts no purple/blue hex and no `min-height < 40px` on
  `button`/`.btn` inside the admin stylesheet.

---

## 3. Profit engine (new `profit.py`, pure functions)

### 3.1 What counts, exactly once

- **Included:** orders whose status is `confirmed` or `paid`, deduped by order id.
  `paid` is a new sub-state (money received) that does not double-count a
  confirmed order.
- **Excluded:** `pending` (including partial payments awaiting review),
  `declined`, `cancelled`.
- **Refunds:** a confirmed order can carry `refunds: [{id, amount, currency, at,
  reason, by}]`. Full refund → the order leaves Sales *and* its supplier cost and
  delivery cost leave with it. Partial refund → reduces Sales only (the goods
  were still bought), and the refund date decides which period carries it.
- **Cancellation after confirmation** = full refund path, with reason
  `cancelled`, so the numbers always reconcile.

### 3.2 The three numbers

```
Sales        = Σ order goods total (order currency, net of discounts, net of refunds)
Supplier cost= Σ line supplier cost converted at that order's saved rate
Expenses     = Σ manual expenses in the period (own currency)
Net profit   = Sales − Supplier cost − Expenses
```

### 3.3 Currency rules

- Each order keeps the currency it was sold in. **NGN and F CFA are reported in
  separate columns and never summed together.**
- A CFA order's supplier cost is stored in NGN and converted with the rate
  **saved on that order** at confirmation (`rateAtConfirm`). Changing the rate in
  Settings never reprices history — a test will pin that.
- Orders confirmed before this feature shipped get an explicitly labelled legacy
  rate (0.44), same as today, shown with a small "legacy rate" note.

### 3.4 "Cost needed" (never zero)

- Every line gets a cost source: `product` (product/variant supplier cost),
  `typed` (owner entered it), `estimated` (imported history), or `missing`.
- `missing` is **not** a number: it is excluded from Supplier cost and the order
  is listed under "Cost needed". A period containing missing costs shows
  **Net profit with a "Cost needed" chip and a count**, never a fake figure.
- The same chip appears on the order row, on the Money card and in the Sheets
  row (`Cost status` column), so the sheet can never look complete when it is not.
- A "Fix costs" flow (Money → Cost needed) lists distinct products/variants
  missing a cost with an inline NGN input; saving writes to the product, which
  fixes every past order of that product that has no snapshot cost.

### 3.5 Delivery, counted once

- Money collected for delivery (`deliveryFeeRevenue`) is shown as its own line
  under Sales — it is revenue, never a negative.
- Money **spent** on delivery is an **expense** of type `transport`. It is the
  only place a delivery cost is subtracted.
- The legacy `deliveryExpense` inside an order snapshot is honoured only for
  legacy orders, and those orders are excluded from the expense-based transport
  total in the same period (a guard test builds a period with both and asserts a
  single deduction).
- New orders no longer auto-create a delivery expense; the owner records real
  courier spend in Money → Add expense (type: transport).

---

## 4. Money page

Layout (top to bottom):

1. **Period switcher** — Today · Week · Month · Year (segmented, 44 px).
2. **Two currency columns** (stacked on phones): each shows the four cards
   Sales / Supplier cost / Expenses / **Net profit**, in that currency only.
3. **Delivery & refunds** strip: delivery collected, refunds, and a
   "Cost needed — n orders" chip that opens the fixer.
4. **Add expense** (collapsible card): amount, currency (₦ / F CFA),
   type (Transport · Data · Ads · Other), date (defaults today), note. Saves and
   repaints the cards; the same record lands in Sheets.
5. **Recent activity** — expenses and confirmed orders for the period, each row
   editable/deletable (owner-scoped, audited).
6. **Google Sheets strip** — connection state, last sync, "Sync now",
   "Open ledger", "Import past orders".

Legacy expense kinds (`purchase`, `payout`, `fee`) keep working: they map to
`other` / `other` / `transport` for display, and stay in the read-only Archive so
old totals do not change.

---

## 5. Add order (voice / WhatsApp)

A single bottom sheet, usable one-handed:

- Channel: WhatsApp · Voice call · Walk-in · Instagram (chip row).
- Customer: name + phone (required), optional email and address/zone.
- Items: search a product or variant, quantity, unit price (pre-filled, editable
  for a phone-negotiated price), add row. Live total in the chosen currency.
- Delivery fee (optional) and currency (₦ default, F CFA when the customer is in
  Benin/Togo — inferred from the zone, overridable).
- Save as **Pending** (default) or **Confirmed & paid**. Confirming snapshots
  supplier cost + rate exactly like a checkout order, so it reaches Money and
  Sheets with no special case.
- Stock is checked against real variant stock at save; an out-of-stock line warns
  rather than silently shrinking stock, and the order still records (owner's
  call, audited).

New route: `POST /api/admin/orders/manual` (admin + CSRF), reusing the existing
order payload shape plus `channel`, `source: "admin"`.

---

## 6. Google Sheets

### 6.1 Why it says "Drive is not connected", and the fix

1. **Missing scope (real bug).** `SCOPES` has `drive` but not
   `https://www.googleapis.com/auth/spreadsheets`; Sheets `values` calls fail
   with 403 regardless of the Drive connection. → add `spreadsheets` +
   `drive.file`, re-consent, and mark old tokens "needs reconnect" so the owner
   is asked once, clearly.
2. **No token storage (real bug in production).** `_cipher()` throws unless
   `GOOGLE_SHEETS_TOKEN_KEY` (or a stable `SECRET_KEY`) is set. → status now says
   exactly which of the two is missing, with the env var to set.
3. **Vague message.** Replace the single sentence with a 4-step checklist:
   *server keys · connection stored · token valid & scoped · ledger reachable*,
   each with one action (Connect / Reconnect / Open sheet / Retry).
4. **Never lose the owner's edits.** Keep the existing rule: sync writes order
   facts only; supplier cost, transport and notes columns stay owner-owned.

### 6.2 Automatic sync, no duplicates

- **Triggers:** order confirmed, order refunded/cancelled, expense created /
  edited / deleted, manual order confirmed, import completed, plus a nightly
  reconcile and the manual "Sync now".
- **Dedupe keys:** orders by Order ID (existing upsert), expenses by Expense ID,
  refunds by `ORDERID-Rn`, all written with range-updates — never a blind append.
  A short in-memory queue plus a DB "pending sync" marker makes it crash-safe: if
  Sheets is down, the row is retried later instead of lost.
- **New tab:** `Expenses` (Date · Type · Currency · Amount · Note · Expense ID).
- **Status line on Home:** "Sheets: 3 orders pending, last sync 2 min ago" —
  truthful, tappable, never a silent failure.
- **Sync log:** last 50 attempts (time, item, result) under Money → Sheets, so
  "did it work?" has an answer.

### 6.3 Import past orders

1. Upload CSV/XLSX → **Preview** table: date, customer, items, total, currency,
   matched cost, and a status per row (`will import`, `duplicate`, `needs cost`).
2. Owner fixes costs inline or accepts "estimated" (which sets
   `costEstimated: true` and a `Cost status = estimated` cell in Sheets).
3. **Import** writes real orders (`source: import`) with the rate chosen at
   import time, marks them `imported`, and shows them in Money as normal with a
   small "estimated cost" chip.
4. Re-uploading the same file is safe: order ids are derived from
   `date + customer + total + row hash`, so a second import skips duplicates.

---

## 7. Retirements (records kept)

| Retired | What happens to the code | What happens to the data |
|---|---|---|
| Staging batches / "push" | `POST /admin/accounting/batches`, `/push` return a clear "no longer used — orders sync automatically" (410-style JSON, no destructive change). Push dialog deleted. | `accounting_batches` rows kept untouched, readable in **More → Archive** |
| Buying trips (sourcing batches) | Sourcing UI + `/admin/accounting/sourcing*` writes disabled the same way. | Rows kept, read-only in Archive |
| Push queue | Gone from the UI; no queue is created for new orders. | Existing queued entries remain visible in Archive |
| Sales tab | Removed; its batch analytics live in Archive. | Batch snapshots unchanged |
| `/admin/accounting` page | Redirects to `/admin#money`. | — |
| Home attention boxes | Removed from Home. `GET /api/admin/needs-attention` stays (supplier alerts desk still uses similar data). | — |

Archive is a single read-only list: batches, trips, legacy expenses, with period
totals — "your history, exactly as it was", no editing.

---

## 8. Work order

| Phase | Scope | Gate |
|---|---|---|
| **P1 — Shell & palette** | 5-tab dock + More sheet, mobile-first `.adx` CSS rewrite, 44 px targets, spacing scale, palette guard test | Admin boots in jsdom; every tab reachable in ≤ 2 taps; no purple hex; existing admin tests updated |
| **P2 — Home** | Four cards (sales, profit, new orders, to deliver), Add order button, Sheets status line; delete attention blocks | Home DOM check; no attention markup left |
| **P3 — Profit engine** | `profit.py`: status/refund/cancel model, cost sources, "Cost needed", CFA snapshot conversion, single-delivery rule, period totals per currency | New `tests/test_profit_engine.py` (≈40 cases), including the double-delivery and zero-cost traps |
| **P4 — Money page** | Merge Sales + Accounting, period switcher, two-currency cards, add expense (new kinds + legacy mapping), cost fixer, activity list | `tests/test_money_page.py` + DOM check; expense round-trip; legacy rows untouched |
| **P5 — Add order** | Voice/WhatsApp sheet, variant stock check, confirm-and-snapshot | Route + DOM tests; a manual order reaches Money and Sheets identically to a checkout order |
| **P6 — Sheets** | Scope + token-key fix, 4-step status, auto-sync with dedupe and retry, Expenses tab, sync log, import-with-preview + estimated costs | `tests/test_sheets_sync.py` (mocked Google API): idempotency, retry, no duplicates on re-import |
| **P7 — Retire & archive** | Freeze batch/trip/push writes, Archive view, redirects | Tests assert old rows still readable and no new writes possible |
| **P8 — Polish** | Spacing/typography sweep, empty states, copy pass, docs, token bump | Full suite green, `asset_version --check`, release notes |

Order matters: **P3 before P7**, so Money never depends on batches; **P1 before
P2–P6**, so every new screen is built once, on the new shell.

**Never touched:** storefront, checkout, receipts, Deals, cart/pricing, supplier
watchdog logic, delivery zones. Single-currency storefront behaviour stays as it
is today.

---

## 9. Tests & safety

- Baseline to protect: **2 874 passed / 34 skipped**, asset token **v266+** after
  new assets, `tools/asset_version.py --check` clean.
- New suites: `test_profit_engine.py`, `test_money_page.py`,
  `test_sheets_sync.py`, `test_admin_mobile_shell.py` (+ one jsdom `_*.mjs` per
  surface, as the Deals desk already does).
- Existing tests that will need updating (labels/structure only): the admin route
  inventory (new manual-order + Money routes), admin DOM/sim scripts that click
  the old dock, and anything pinning the Sales tab title.
- Money figures get property-style checks: "sum of periods = year", "refund moves
  exactly one period", "changing the rate changes nothing historical".

## 10. Risks

| Risk | Mitigation |
|---|---|
| Missing costs make past profit look rosy | Cost-needed chip from day one; nothing is silently zero |
| Double-counted delivery | One rule + explicit test with both a fee and a transport expense |
| Legacy batches/expsense rows re-counted | Money reads orders only; Archive is read-only and never summed into Money |
| Google re-consent friction | One clear "Reconnect" prompt with the exact reason; sync retries instead of losing rows |
| Mobile CSS regressions across 8 800 lines of admin JS | Palette/spacing guard test + per-surface DOM checks; changes confined to `.adx`/Money/Sheet components |
| Owner edits in the sheet overwritten | Sync writes order facts only; cost/transport/notes columns stay untouched |

---

## 11. Decisions I need from you

1. **Refunds** — record them *inside the order* (recommended: full or partial
   amount, reason, date; period follows the refund date) or as standalone
   "refund" expenses in Money? Recommended: inside the order, so the sheet stays
   one row per order.
2. **Cancelled after payment** — treat as a full refund (recommended) or keep the
   money as revenue and offset it with an expense?
3. **Google access** — is a Google Cloud OAuth client already set up for
   `jaurastore.com.ng` with `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` /
   `GOOGLE_SHEETS_TOKEN_KEY` in Render? If yes I wire the fixes; if not, I ship
   the checklist UI plus a one-time setup guide and the sync starts working the
   moment the keys are added.
4. **Old Batches section on Home** — fully hidden (recommended: archive only,
   reachable from More) or shown as a single "History" number?

Say **go** with any tweaks and I'll start at P1.

---

## 12. What shipped (round 3, 2026-12-27)

Everything below is in the working tree, with the suite green
(2916 passed / 44 skipped) and the asset token bumped.

### Server
- `profit.py` — the whole money rule in one place: `summarize` / `report` /
  `home_card` / `archive_summary`, week = Monday–Sunday, N naira and F CFA never
  added together. `netProfit = sales − refunds − supplierCost − expenses −
  costNeeded.sales`.
- `accounting.py` — `supplier_cost_source()` records WHERE a cost came from. A
  percentage-of-retail **guess** is no longer a cost: it is stored as a
  suggestion (`costSuggestedNgn`) and the order waits in "Cost needed" until a
  real product/variant cost exists. A stored blank line cost now fills from the
  product's own cost the moment the owner adds it — that is what the Money
  "waiting for a cost" fixer saves.
- `api.py` — `/api/admin/home`, `/api/admin/money`, `/api/admin/money/archive`,
  expense CRUD, `/api/admin/money/cost`, order `refund` / `cancel` / `paid` /
  `delivered`, and `/api/admin/orders/manual` (voice / WhatsApp). Confirmation
  auto-syncs the sheet (idempotent, one row per order).
- `google_sheets.py` — `diagnostics()` four-step checklist (server keys → token
  key → Google connection → ledger reachable) with the real env-var names, plus
  the Expenses tab keyed by `Expense ID` so a re-sync updates instead of
  duplicating. `sync_expense_async` / `remove_expense_async`.
- `growth.py` — `sheetsAutoSync` (default on, owner-switchable).

### Admin
- Dock is **Home · Orders · Products · Money · More**. Traffic charts, Deals,
  Batch sales, Marketing, Supplier alerts, Categories, Delivery, Settings,
  Account and Accounting all live behind More — nothing was lost.
- **The five "needs attention" boxes are deleted** (markup, JS and CSS), not
  hidden.
- **Home**: today's sales, net profit, new orders, orders to deliver — both
  currencies — plus the one warning that matters ("3 orders have no supplier
  cost; ₦X and F CFA Y are left out of net profit") and `Add order` for
  voice/WhatsApp orders.
- **Money**: Today/Week/Month/Year; a card per currency with sales, supplier
  cost, expenses, refunds and net profit; the cost fixer (one save per product);
  the expense list with add/edit/delete; the retired batches in **Archive** only.
- **The order carries its own money**: Mark delivered, Add refund (amount,
  reason, date, "supplier refunded too"), Cancel order (only money actually
  returned is deducted, the rest shows **Refund due**).
- Palette: cream / terracotta / gold; every legacy purple in the admin
  stylesheet is gone.

### Tests that lock it
`tests/test_profit_engine.py`, `tests/test_money_api.py`,
`tests/test_admin_home_money_ui.py`, `tests/_admin_home_money_sim.mjs`
(real `admin.js` in a VM: Home cards, Money blocks, fixer, sheets, expense and
add-order sheets), plus the rewritten browser-fit test and the CSS guards.
