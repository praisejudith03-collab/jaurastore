/* Staged dual-currency accounting desk.
 *
 * The desk is a STAGING queue: confirmed orders land here as one line per
 * ordered product (customer, item, quantity, line selling price, editable
 * supplier URL + line cost, order discount, and per-order transport). Every
 * edit saves itself and the Net Profit recalculates instantly:
 *
 *   Net Profit = Sum of product sales - Applied Discounts - Supplier Costs
 *                - Delivery / Transport Fee
 *
 * The Starting Profit / Opening Balance input box at the top is added once to
 * the running bank balance, so each new batch's net profit accumulates on top
 * of it. A single Batch Transportation Fee box covers a whole delivery: fill
 * it in and that one figure is logged for the batch; leave it blank and the
 * individual per-order transport fees are used instead. Historical profit
 * analytics live on the Sales page, not here.
 */
(() => {
  "use strict";

  const root = document.getElementById("accounting-root");
  if (!root) return;

  const STAGE_PAGE_SIZE = 40;
  const REFERENCE_SPREADSHEET_ID = "1qT_YYqPt4pfTL7URxbePZnmFLLVljaRbBhh0qt_5AzE";

  const state = {
    csrf: "",
    email: "",
    currency: "NGN",
    entries: [],
    invalidCurrencyOrders: [],
    expenses: [],
    // Sourcing / pre-order batches ("Cotonou Batch 1") and which cards are
    // expanded; totals are recomputed from these plus the staged orders.
    sourcing: [],
    sourcingOpen: new Set(),
    settings: { startingBalanceNgn: 0, startingBalanceCfa: 0,
                referenceSpreadsheetId: "1qT_YYqPt4pfTL7URxbePZnmFLLVljaRbBhh0qt_5AzE" },
    balances: { NGN: null, CFA: null },
    batches: [],
    google: { configured: false, connected: false, ledgers: {} },
    activeReferenceId: "",
    // The live admin rate arrives from the server (never a hardcoded literal);
    // null until the first /api/admin/accounting answer lands.
    currentExchangeRate: null,
    batchTransportFee: "",
    verify: null,
    error: "",
    loading: false,
    syncing: false,
    csvImporting: false,
    search: "",
    requestSeq: 0,
    selected: new Set(),
    shown: STAGE_PAGE_SIZE,
    pushing: false,
  };

  const html = (value) => String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);

  function money(value, currency = state.currency) {
    const number = Number(value || 0);
    const safe = Number.isFinite(number) ? number : 0;
    const amount = new Intl.NumberFormat("en", { maximumFractionDigits: 0 })
      .format(Math.abs(safe));
    const negative = safe < 0 ? "−" : "";
    return currency === "CFA" ? `${negative}FCFA ${amount}` : `${negative}₦${amount}`;
  }

  /* Accounting supplier and transport costs are NGN-base amounts. For an
   * FCFA ledger they convert with exact division: FCFA = NGN / FX rate. This
   * is deliberately separate from the storefront selling-price conversion. */
  function entrySupplierTotal(entry) {
    return Number(entry.currency === "CFA" ? (entry.supplierCostCfa || 0)
                                            : (entry.supplierCostNgn || 0));
  }

  function ngnCostToCfa(value, rate = state.currentExchangeRate) {
    const amount = Number(value || 0);
    const divisor = Number(rate || 0);
    if (!Number.isFinite(amount) || !Number.isFinite(divisor) || divisor <= 0) return 0;
    return Math.round(amount / divisor);
  }

  // The active admin rate as display text; "…" until the server row lands.
  function rateText() {
    return state.currentExchangeRate == null
      ? "…" : String(Number(state.currentExchangeRate));
  }

  function entryFigures(entry) {
    const sale = Number(entry.saleAmount || 0);
    const discount = Number(entry.discount || 0);
    const supplier = entrySupplierTotal(entry);
    const transport = Number(entry.deliveryExpense || 0);
    const calculatedProfit = sale - discount - supplier - transport;
    const profitOverrideActive = entry.profitOverride !== null
      && entry.profitOverride !== undefined && entry.profitOverride !== "";
    const profitOverride = profitOverrideActive ? Number(entry.profitOverride) : null;
    const netProfit = profitOverrideActive && Number.isFinite(profitOverride)
      ? profitOverride : calculatedProfit;
    return { sale, discount, supplier, transport, calculatedProfit,
             profitOverride, profitOverrideActive, netProfit,
             netCashProfit: netProfit };
  }

  function orderRowsFor(id) {
    if (typeof root === "undefined" || !root || !root.querySelectorAll) return [];
    return [...root.querySelectorAll(".aa-stage-row")]
      .filter((row) => String(row.dataset.id) === String(id));
  }

  function rowFigures(rowOrRows, entry) {
    const currency = entry.currency || state.currency;
    const lockedRate = Number(entry.exchangeRate || state.currentExchangeRate || 0);
    const rows = Array.isArray(rowOrRows) ? rowOrRows
      : (rowOrRows && rowOrRows.dataset
        ? (orderRowsFor(rowOrRows.dataset.id).length
          ? orderRowsFor(rowOrRows.dataset.id) : [rowOrRows])
        : (rowOrRows ? [rowOrRows] : []));
    const findInput = (selector) => {
      for (const row of rows) {
        const input = row && row.querySelector && row.querySelector(selector);
        if (input) return input;
      }
      return null;
    };
    const field = (name, fallback, lineIndex = null) => {
      const selector = lineIndex == null
        ? `[data-stage-edit="${name}"]`
        : `[data-stage-edit="${name}"][data-line-index="${lineIndex}"]`;
      const input = findInput(selector);
      if (!input || input.value === "") return Number(fallback || 0);
      const value = Number(input.value);
      return Number.isFinite(value) ? value : Number(fallback || 0);
    };

    const lines = Array.isArray(entry.lineItems) ? entry.lineItems : [];
    const costChanged = lines.some((line, index) => {
      const input = findInput(
        `[data-stage-edit="supplierCostNgn"][data-line-index="${index}"]`);
      return input && input.value !== ""
        && Number(input.value) !== Number(line.supplierCostNgn || 0);
    });
    const transportInput = findInput('[data-stage-edit="deliveryExpense"]');
    const transportChanged = transportInput && transportInput.value !== ""
      && Number(transportInput.value) !== Number(entry.deliveryExpenseNgn || 0);
    const rate = currency === "CFA" && (costChanged || transportChanged)
      ? Number(state.currentExchangeRate || lockedRate) : lockedRate;
    let sale = 0;
    let totalNgn = 0;
    const lineFigures = lines.map((line, index) => {
      const lineSale = field("saleAmount", line.saleAmount, index);
      const lineCost = field("supplierCostNgn", line.supplierCostNgn, index);
      sale += lineSale;
      totalNgn += lineCost;
      return { sale: lineSale, supplierNgn: lineCost,
               supplier: currency === "CFA" ? ngnCostToCfa(lineCost, rate) : lineCost };
    });

    // Older snapshots can still have one order-level control instead of lines.
    if (!lines.length) {
      const unit = field("supplierUnitPriceNgn", entry.supplierUnitPriceNgn);
      const qty = field("supplierQty", entry.supplierQty || entry.itemQuantity) || 1;
      totalNgn = Math.round(unit * qty);
      sale = field("saleAmount", entry.saleAmount);
    }
    const supplier = currency === "CFA" ? ngnCostToCfa(totalNgn, rate) : totalNgn;
    const discount = field("discount", entry.discount);
    const transportNgn = field("deliveryExpense", entry.deliveryExpenseNgn);
    const transport = currency === "CFA"
      ? ngnCostToCfa(transportNgn, rate) : transportNgn;
    const calculatedProfit = sale - discount - supplier - transport;
    const overrideInput = findInput('[data-stage-edit="profitOverride"]');
    let profitOverrideActive = entry.profitOverride !== null
      && entry.profitOverride !== undefined && entry.profitOverride !== "";
    let profitOverride = profitOverrideActive ? Number(entry.profitOverride) : null;
    if (overrideInput) {
      if (String(overrideInput.value || "").trim() === "") {
        profitOverrideActive = false;
        profitOverride = null;
      } else {
        const value = Number(overrideInput.value);
        if (Number.isFinite(value)) {
          profitOverrideActive = true;
          profitOverride = value;
        }
      }
    }
    const netProfit = profitOverrideActive && Number.isFinite(profitOverride)
      ? profitOverride : calculatedProfit;
    return { currency, totalNgn, supplierNgn: totalNgn, supplier, sale,
             discount, transport, transportNgn, lineFigures, calculatedProfit,
             profitOverride, profitOverrideActive, netProfit,
             netCashProfit: netProfit };
  }

  function entryQuantity(entry) {
    return Number(entry.itemQuantity || 0) || Number(entry.supplierQty || 0) || 1;
  }

  async function request(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    if (state.csrf && options.method && options.method !== "GET") headers["X-CSRF-Token"] = state.csrf;
    const response = await fetch(path, {
      credentials: "same-origin", cache: "no-store", ...options, headers,
    });
    let data = {};
    try { data = await response.json(); } catch (_) { /* display a safe error below */ }
    if (!response.ok || data.ok === false) {
      const error = new Error(data.error || `Request failed (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function toast(message, kind = "ok") {
    let node = document.getElementById("aa-toast");
    if (!node) {
      node = document.createElement("div");
      node.id = "aa-toast";
      node.className = "aa-toast";
      node.setAttribute("role", "status");
      document.body.appendChild(node);
    }
    node.textContent = message;
    node.dataset.kind = kind;
    node.classList.add("is-visible");
    window.clearTimeout(toast.timer);
    toast.timer = window.setTimeout(() => node.classList.remove("is-visible"), 4200);
  }

  function showLogin(message = "") {
    root.innerHTML = `
      <section class="aa-login-shell">
        <a class="aa-wordmark" href="/admin">JAURA <span>STORE</span></a>
        <div class="aa-login-card">
          <span class="aa-eyebrow">PRIVATE ADMIN TOOL</span>
          <h1>Accounting</h1>
          <p>Sign in to stage confirmed orders and push them to your ledgers.</p>
          ${message ? `<p class="aa-error" role="alert">${html(message)}</p>` : ""}
          <form data-login>
            <label>Email <span>optional when only one admin is configured</span>
              <input type="email" name="email" autocomplete="username" value="${html(state.email)}" />
            </label>
            <label>Password
              <input type="password" name="password" autocomplete="current-password" required autofocus />
            </label>
            <button class="aa-button aa-button-primary" type="submit">Sign in</button>
          </form>
          <a class="aa-back-link" href="/admin">← Back to admin</a>
        </div>
        <p class="aa-login-foot">Protected by Jaura Store Admin authentication.</p>
      </section>`;
  }

  /* ------------------------------------------------------------- balances */

  function balanceCard(currency) {
    const b = (state.balances || {})[currency] || {};
    const symbol = currency === "CFA" ? "FCFA" : "₦";
    return `
      <article class="aa-balance${Number(b.balance || 0) < 0 ? " is-negative" : ""}">
        <span class="aa-balance-label">${symbol} <span>${currency === "CFA" ? "FCFA" : "NGN"}</span> bank balance</span>
        <strong>${html(money(b.balance, currency))}</strong>
        <dl>
          <div><dt>Starting profit / opening balance</dt><dd>${html(money(b.startingBalance, currency))}</dd></div>
          <div><dt>+ Pushed sales net profit</dt><dd>${html(money(b.salesNetProfit, currency))}</dd></div>
          <div><dt>− Manual expenses</dt><dd>${html(money(b.manualExpenses, currency))}</dd></div>
          <div><dt>− Bank / transfer charges</dt><dd>${html(money(b.bankCharges, currency))}</dd></div>
        </dl>
      </article>`;
  }

  function balanceStrip() {
    return `<section class="aa-balance-strip" aria-label="Live running bank balance">
      <div class="aa-balance-copy">
        <strong>Live running balance</strong>
        <span>Starting profit / opening balance + every batch's net profit − manual expenses − bank charges. Unpushed staged orders never move it.</span>
      </div>
      <div class="aa-balance-cards">${balanceCard("NGN")}${balanceCard("CFA")}</div>
    </section>`;
  }

  /* ------------------------------------------- starting profit / opening */
  /* The input box at the top of the desk. Whatever the owner enters here is
   * the Starting Profit / Opening Balance: every new batch net profit
   * accumulates on top of it, and it never moves when a batch is pushed. */

  function openingSection() {
    const s = state.settings || {};
    const ngn = Number(s.startingBalanceNgn || 0);
    const cfa = Number(s.startingBalanceCfa || 0);
    const active = state.currency === "NGN" ? ngn : cfa;
    return `
      <section class="aa-opening" aria-label="Starting profit and opening balance">
        <div class="aa-opening-copy">
          <span class="aa-eyebrow">STARTING PROFIT / OPENING BALANCE</span>
          <strong id="aa-opening-active">${html(money(active, state.currency))}</strong>
          <span>New batch net profits accumulate on top of this figure. Set it once — it is never overwritten by a push.</span>
        </div>
        <form class="aa-opening-form" data-opening-form>
          <label>₦ NGN starting profit
            <input name="startingBalanceNgn" type="number" min="0" step="1" inputmode="numeric"
                   value="${ngn}" data-autosave="opening" aria-label="NGN starting profit or opening balance" />
          </label>
          <label>FCFA opening balance
            <input name="startingBalanceCfa" type="number" min="0" step="1" inputmode="numeric"
                   value="${cfa}" data-autosave="opening" aria-label="FCFA starting profit or opening balance" />
          </label>
          <button class="aa-button aa-button-primary" type="submit">Save opening balance</button>
        </form>
      </section>`;
  }

  /* ------------------------------------------------------------ google bar */

  function googleActions() {
    const google = state.google || {};
    const reference = referenceSheetUrl();
    const ledgerLinks = google.connected ? `
      <a class="aa-button aa-button-sheet" href="/api/admin/accounting/google/ledger/NGN" target="_blank" rel="noopener noreferrer">↗ NGN Ledger</a>
      <a class="aa-button aa-button-sheet" href="/api/admin/accounting/google/ledger/CFA" target="_blank" rel="noopener noreferrer">↗ CFA Ledger</a>` : `
      <button class="aa-button aa-button-sheet" type="button" disabled title="Connect Google Sheets to resolve the ledger tabs">↗ NGN Ledger</button>
      <button class="aa-button aa-button-sheet" type="button" disabled title="Connect Google Sheets to resolve the ledger tabs">↗ CFA Ledger</button>`;
    if (google.connected) {
      return `
        ${reference ? `<a class="aa-button aa-button-sheet" href="${html(reference)}" target="_blank" rel="noopener noreferrer">↗ Open reference sheet</a>` : ""}
        ${ledgerLinks}
        <button class="aa-button aa-button-line" type="button" data-action="verify-google">✓ Test Google sync</button>
        <button class="aa-button aa-button-line" type="button" data-action="refresh-google" title="Ask Google for a fresh access token; ledger pushes then run without waiting for an expiry retry">↻ Refresh connection</button>
        ${state.error && google.configured ? `<a class="aa-button aa-button-primary" href="/api/admin/accounting/google/connect">Reconnect Google Sheets</a>` : ""}
        <span class="aa-drive-status is-connected"><i aria-hidden="true"></i> Drive connected · ${html(google.email || "Google account")}</span>`;
    }
    const connect = google.configured
      ? `<a class="aa-button aa-button-primary" href="/api/admin/accounting/google/connect">Connect Google Sheets</a>`
      : `<span class="aa-setup-hint">Google Sheets setup is required on the server.</span>`;
    return `
      <button class="aa-button aa-button-sheet" type="button" disabled>↗ Reference sheet</button>
      ${ledgerLinks}
      ${google.configured ? `<button class="aa-button aa-button-line" type="button" data-action="verify-google">✓ Test Google sync</button>` : ""}
      ${connect}
      <span class="aa-drive-status"><i aria-hidden="true"></i> ${html(google.message || "Google Drive is not connected")}</span>`;
  }

  function referenceSheetUrl() {
    const id = String(state.settings.referenceSpreadsheetId || REFERENCE_SPREADSHEET_ID).trim();
    return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(id)}/edit`;
  }

  /* --------------------------------------------------------- staging queue */

  function stagedEntries() {
    return state.entries.filter((entry) => entry.currency === state.currency);
  }

  function batchTransportShares(feeNgn, entries) {
    const rows = Array.isArray(entries) ? entries : [];
    if (!rows.length) return new Map();
    const fee = Math.max(0, Math.round(Number(feeNgn || 0)));
    const share = Math.floor(fee / rows.length);
    const remainder = fee - share * rows.length;
    return new Map(rows.map((entry, index) => {
      const shareNgn = share + (index === 0 ? remainder : 0);
      const local = entry.currency === "CFA"
        ? ngnCostToCfa(shareNgn, entry.exchangeRate || state.currentExchangeRate)
        : shareNgn;
      return [String(entry.id), local];
    }));
  }

  function batchFeePreviewInLedgerCurrency(feeNgn, entries) {
    return [...batchTransportShares(feeNgn, entries).values()]
      .reduce((sum, value) => sum + value, 0);
  }

  function stageTotals() {
    const rows = stagedEntries();
    const visible = rows.map((entry) => {
      const domRows = orderRowsFor(entry.id);
      return domRows.length ? rowFigures(domRows, entry) : entryFigures(entry);
    });
    const revenue = visible.reduce((sum, row) => sum + row.sale, 0);
    const discounts = visible.reduce((sum, row) => sum + row.discount, 0);
    const supplier = visible.reduce((sum, row) => sum + row.supplier, 0);
    const perOrder = visible.reduce((sum, row) => sum + row.transport, 0);
    const batchFeeNgn = batchTransportFee();
    const selected = state.selected && typeof state.selected.has === "function"
      ? state.selected : null;
    const selectedRows = selected
      ? rows.filter((entry) => selected.has(String(entry.id))) : [];
    const feeRows = selectedRows.length ? selectedRows : rows;
    const batchFee = batchFeeNgn === null ? null
      : batchFeePreviewInLedgerCurrency(batchFeeNgn, feeRows);
    const unselectedTransport = selectedRows.length
      ? visible.reduce((sum, row, index) => sum
        + (selected.has(String(rows[index].id)) ? 0 : row.transport), 0)
      : 0;
    const transport = batchFee === null ? perOrder : batchFee + unselectedTransport;
    let profit = visible.reduce((sum, row) => sum + row.netProfit, 0);
    if (batchFeeNgn !== null) {
      const feeShares = batchTransportShares(batchFeeNgn, feeRows);
      const feeIds = new Set(feeRows.map((entry) => String(entry.id)));
      profit = visible.reduce((sum, row, index) => {
        const entry = rows[index];
        if (!feeIds.has(String(entry.id)) || row.profitOverrideActive) {
          return sum + row.netProfit;
        }
        return sum + row.sale - row.discount - row.supplier
          - Number(feeShares.get(String(entry.id)) || 0);
      }, 0);
    }
    return { count: rows.length, revenue, discounts, supplier, perOrder,
             transport, transportSource: batchFee === null ? "per-order" : "batch",
             profit, batchFee, batchFeeNgn };
  }

  /** The Batch Transportation Fee box: NGN base; null means "left blank". */
  function batchTransportFee() {
    const raw = String(state.batchTransportFee ?? "").trim();
    if (raw === "") return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  }

  function entryRows(entry) {
    const id = String(entry.id || "");
    const checked = state.selected.has(id) ? " checked" : "";
    const figures = entryFigures(entry);
    const lines = Array.isArray(entry.lineItems) && entry.lineItems.length
      ? entry.lineItems : [{ lineId: "line-01", name: entry.itemsSummary || "Order item",
        qty: entry.itemQuantity || 1, saleAmount: entry.saleAmount || 0,
        supplierCostNgn: entry.supplierCostNgn || 0, supplierLink: "" }];
    const rowSpan = Math.max(1, lines.length);
    const rate = Number(entry.exchangeRate || state.currentExchangeRate || 0);
    const discount = Number(entry.discount || 0);
    // The discount field stays hidden at 0; the button opens it when needed.
    const discountCell = discount > 0
      ? `<input type="number" min="0" step="1" inputmode="numeric" value="${discount}"
                data-stage-edit="discount" data-id="${html(id)}"
                aria-label="Discount for ${html(entry.customer)}" />
         <small class="aa-stage-cfa">${Number(entry.discountPercent || 0) ? `${Number(entry.discountPercent)}% off` : "applied"}</small>`
      : `<button type="button" class="aa-link-button aa-discount-add" data-stage-discount="${html(id)}"
                 title="Apply a discount to this order">＋ discount</button>`;
    return lines.map((line, index) => {
      const name = String(line.name || "Item");
      const variant = line.variant ? ` · ${html(line.variant)}` : "";
      const lineCost = entry.currency === "CFA"
        ? ngnCostToCfa(line.supplierCostNgn, rate) : Number(line.supplierCostNgn || 0);
      return `
      <tr class="aa-stage-row${index === 0 ? " aa-stage-row-start" : ""}${entry.deleted ? " is-deleted" : ""}"
          data-id="${html(id)}" data-line-index="${index}">
        ${index === 0 ? `<td class="aa-stage-check" rowspan="${rowSpan}"><input type="checkbox" data-stage-select="${html(id)}"${checked} aria-label="Select order ${html(id)}" /></td>
        <td class="aa-stage-date" rowspan="${rowSpan}"><span>${html(String(entry.date || "").slice(0, 10))}</span><small>${html(id)}</small></td>
        <td class="aa-stage-customer" rowspan="${rowSpan}">${html(entry.customer || "Customer")}</td>
        <td class="aa-stage-location" rowspan="${rowSpan}" title="Destination mapped from the order">${html(entry.location || "—")}</td>` : ""}
        <td class="aa-stage-items"><strong>${html(Number(line.qty || 1))}× ${html(name)}${variant}</strong></td>
        <td class="aa-stage-sale">
          <label>Selling price · line total
            <input type="number" min="0" step="1" inputmode="numeric"
                   value="${Number(line.saleAmount || 0)}" data-stage-edit="saleAmount"
                   data-line-index="${index}" data-id="${html(id)}"
                   aria-label="Selling price for ${html(name)}" />
          </label>
        </td>
        <td class="aa-stage-cost">
          <input type="text" class="aa-stage-link" maxlength="500"
                 placeholder="Supplier URL for ${html(name)}"
                 value="${html(line.supplierLink || "")}" data-stage-edit="supplierLink"
                 data-line-index="${index}" data-id="${html(id)}"
                 aria-label="Supplier URL for ${html(name)}" />
          <label>Supplier cost · NGN line total
            <input type="number" min="0" step="1" inputmode="numeric"
                   value="${Number(line.supplierCostNgn || 0)}" data-stage-edit="supplierCostNgn"
                   data-line-index="${index}" data-id="${html(id)}"
                   aria-label="Supplier cost in Naira for ${html(name)}" />
          </label>
          <small class="aa-stage-cfa">line total <b data-line-cost-total data-line-index="${index}">${html(money(
            lineCost, entry.currency))}</b>${entry.currency === "CFA"
              ? ` · ₦${Number(line.supplierCostNgn || 0).toLocaleString("en")} ÷ ${rate}` : ""}</small>
          ${index === 0 ? `<small class="aa-stage-cfa aa-order-cost-total">Order supplier total <b data-cost-total>${html(money(figures.supplier, entry.currency))}</b></small>` : ""}
        </td>
        ${index === 0 ? `<td class="aa-stage-discount" data-discount-cell rowspan="${rowSpan}">${discountCell}</td>
        <td class="aa-stage-transport" rowspan="${rowSpan}">
          <label>NGN base
            <input type="number" min="0" step="1" inputmode="numeric" value="${Number(entry.deliveryExpenseNgn || 0)}"
                   data-stage-edit="deliveryExpense" data-id="${html(id)}"
                   aria-label="Transport cost in Naira for ${html(entry.customer)}" />
          </label>
          <small class="aa-stage-cfa">ledger: <span data-transport-local>${html(money(entry.deliveryExpense || 0, entry.currency))}</span></small>
        </td>
        <td class="aa-stage-profit${figures.netProfit < 0 ? " is-negative" : ""}" rowspan="${rowSpan}">
          <strong data-row-profit>${html(money(figures.netProfit, entry.currency))}</strong>
          <label class="aa-profit-override-label">Manual net profit override
            <input type="number" step="1" inputmode="numeric"
                   value="${entry.profitOverride == null ? "" : Number(entry.profitOverride)}"
                   placeholder="automatic" data-stage-edit="profitOverride" data-id="${html(id)}"
                   aria-label="Final net profit override for order ${html(id)}" />
          </label>
          <small class="aa-stage-cfa" data-computed-profit>Auto: ${html(money(figures.calculatedProfit, entry.currency))}</small>
          <small class="aa-stage-cfa">Blank uses the formula; an override is final after discounts and transport.</small>
        </td>
        <td class="aa-stage-actions" rowspan="${rowSpan}">
          <button type="button" class="aa-link-button" data-stage-notes="${html(id)}" title="Edit notes">📝</button>
          <button type="button" class="aa-link-button aa-danger" data-stage-remove="${html(id)}" title="Remove from accounting">✕</button>
        </td>` : ""}
      </tr>`;
    }).join("");
  }

  function stageSection() {
    const all = stagedEntries();
    const filtered = filteredEntries();
    const displayList = state.search ? filtered : all;
    const visible = displayList.slice(0, state.shown);
    const totals = stageTotals();
    const allSelected = all.length > 0 && all.every((entry) => state.selected.has(String(entry.id)));
    const filterNote = state.search
      ? `<small class="aa-filter-note">Showing ${filtered.length} of ${all.length} matching “${html(state.search)}”</small>` : "";
    return `
      <section class="aa-stage" aria-label="Staged confirmed orders">
        <header class="aa-stage-head">
          <div>
            <span class="aa-eyebrow">CONFIRMED ORDERS WAITING TO BE PUSHED</span>
            <h2>Staging queue · ${html(state.currency === "NGN" ? "Naira" : "FCFA")}${filterNote}</h2>
            <p data-stage-summary>${stageSummaryHTML()}</p>
          </div>
          <div class="aa-stage-actionsbar">
            <label class="aa-stage-all"><input type="checkbox" data-stage-all ${allSelected ? "checked" : ""} /> Select all</label>
            <label class="aa-batch-transport">Batch transportation fee · NGN base (whole batch)
              <input type="number" min="0" step="1" inputmode="numeric" data-batch-transport
                     value="${html(state.batchTransportFee)}" placeholder="blank = per-order fees" />
              <small>${totals.transportSource === "batch"
                ? `₦${Number(totals.batchFeeNgn || 0).toLocaleString("en")} NGN base · ${html(money(totals.batchFee, state.currency))} at each order's locked rate · selected-row per-order fees replaced`
                : `Per-order transport fees are being added up (${html(money(totals.perOrder, state.currency))})`}</small>
            </label>
            <button class="aa-button aa-button-primary" type="button" data-action="push" ${state.selected.size ? "" : "disabled"}${state.pushing ? " disabled" : ""}>
              ${state.pushing ? "Pushing…" : `⬆ Push ${state.selected.size || ""} to Google Sheet`}
            </button>
          </div>
        </header>
        ${displayList.length ? `
        <div class="aa-table-wrap">
          <table class="aa-stage-table">
            <thead>
              <tr>
                <th></th><th>Date / Order</th><th>Customer</th><th>Location</th><th>Product line</th>
                <th>Selling price · line total</th><th>Supplier URL &amp; cost · line total</th><th>Discount</th>
                <th>Transport · NGN base</th><th>Net profit</th><th></th>
              </tr>
            </thead>
            <tbody>${visible.map(entryRows).join("")}</tbody>
          </table>
        </div>
        ${displayList.length > state.shown ? `<button type="button" class="aa-button aa-button-more" data-action="more">Show ${Math.min(STAGE_PAGE_SIZE, displayList.length - state.shown)} more (${displayList.length - state.shown} hidden)</button>` : ""}
        <p class="aa-sheet-hint">One staging line is shown for each ordered product, with its own selling price, supplier cost and supplier URL. Order profit combines all product lines, then subtracts discounts and transport. Supplier and transport costs are entered in NGN. For FCFA rows the exact conversion is NGN ÷ the locked FX rate (for example ₦3,150 ÷ 0.45 = FCFA 7,000). Every edit saves itself. A blank manual profit field uses the formula; a filled override is the final order profit, including batch transport. Pushed orders leave this queue and land in the ${html(state.currency === "NGN" ? "NGN Ledger" : "CFA Ledger")} tab; history and profit analytics live on the <a href="/admin.html?tab=sales">Sales page</a>.</p>`
        : (state.search ? `<p class="aa-stage-empty">No rows match “${html(state.search)}” in the ${html(currencyName)} queue.</p>`
           : `<p class="aa-stage-empty">The ${html(state.currency === "NGN" ? "naira" : "FCFA")} queue is clean — every confirmed order has been pushed. New confirmations will appear here.</p>`)}
      </section>`;
  }

  /* ----------------------------------------- sourcing / pre-order batches */
  /* Owner request 2026-11-16: the desk is organised around the buying trips
   * themselves. A sourcing batch is a mutable worksheet — "Cotonou Batch 1",
   * "Nov Pre-Orders" — holding the itemised goods bought, the sourcing
   * expenses and the transport / waybill fees, plus the confirmed orders those
   * goods were sold on. Total Spent vs Total Revenue vs Net Profit is
   * recalculated on every edit. These are separate from the immutable batches
   * that have already been pushed to Google Sheets (Sales page history). */

  function sourcingBatches() {
    return Array.isArray(state.sourcing) ? state.sourcing : [];
  }

  function entryLookup() {
    const map = new Map();
    (state.entries || []).forEach((entry) => map.set(String(entry.id), entry));
    return map;
  }

  /** The order figures a batch's revenue is built from.
   *
   *  The server sends one row per assigned order (`batch.orders`) — archived
   *  orders included, because a pushed order still sold the trip's goods. The
   *  staged entries are only a fallback for a just-created batch. */
  function sourcingOrderRows(batch) {
    if (Array.isArray(batch.orders)) {
      return batch.orders.map((row) => ({
        currency: row.currency || batch.currency,
        sale: Number(row.saleAmount || 0),
        discount: Number(row.discount || 0),
        supplier: Number(row.supplierCostInCurrency || 0),
        override: Boolean(row.profitOverrideActive),
        archived: Boolean(row.archived),
        staged: entryLookup().has(String(row.id)),
      }));
    }
    const lookup = entryLookup();
    return (batch.orderIds || []).map((rawId) => {
      const entry = lookup.get(String(rawId));
      if (!entry) return null;
      const figures = entryFigures(entry);
      return {
        currency: entry.currency,
        sale: figures.sale,
        discount: figures.discount,
        supplier: figures.supplier,
        override: figures.profitOverrideActive,
        archived: false,
        staged: true,
      };
    }).filter(Boolean);
  }

  /** Total Spent vs Total Revenue vs Net Profit for one sourcing batch. */
  function sourcingTotals(batch) {
    const currency = batch.currency || state.currency;
    const costs = Array.isArray(batch.costs) ? batch.costs : [];
    const sumKind = (kind) => costs.filter((row) => row.kind === kind)
      .reduce((total, row) => total + Number(row.amount || 0), 0);
    const totalSpent = costs.reduce((total, row) => total + Number(row.amount || 0), 0);
    let revenue = 0;
    let supplier = 0;
    let orderCount = 0;
    let missingCostOrders = 0;
    let lockedOrders = 0;
    sourcingOrderRows(batch).forEach((row) => {
      if (!row || row.currency !== currency) return;
      orderCount += 1;
      revenue += row.sale - row.discount;
      supplier += row.supplier;
      if (row.archived && !row.staged) lockedOrders += 1;
      if (!row.override && !row.supplier) missingCostOrders += 1;
    });
    return {
      currency, totalSpent, revenue, supplier, orderCount, missingCostOrders,
      lockedOrders,
      goodsSpent: sumKind("goods"),
      sourcingSpent: sumKind("sourcing"),
      transportSpent: sumKind("transport"),
      netProfit: revenue - totalSpent,
    };
  }

  function sourcingCandidateOrders(batch) {
    return (state.entries || [])
      .filter((entry) => entry.currency === (batch.currency || state.currency))
      .slice(0, 400);
  }

  function sourcingOrderCard(entry) {
    const id = String(entry.id);
    const lines = Array.isArray(entry.lineItems) && entry.lineItems.length
      ? entry.lineItems
      : [{ lineId: "line-01", name: entry.itemsSummary || "Order item",
        qty: entry.itemQuantity || 1, supplierCostNgn: entry.supplierCostNgn || 0 }];
    const figures = entryFigures(entry);
    const hasCost = lines.some((line) => Number(line.supplierCostNgn || 0) > 0)
      || Number(entry.supplierCostNgn || 0) > 0;
    return `
      <article class="aa-sourcing-order" data-sourcing-assigned="${html(id)}">
        <header>
          <span><strong>${html(id)}</strong> · ${html(entry.customer || "Customer")}</span>
          <small>${html(String(entry.date || "").slice(0, 10))} · sale ${html(money(figures.sale, entry.currency))} · net ${html(money(figures.netProfit, entry.currency))}</small>
        </header>
        <div class="aa-sourcing-lines">
          ${lines.map((line, index) => `
            <label>
              <span>${html(Number(line.qty || 1))}× ${html(line.name || "Item")}</span>
              <input type="number" min="0" step="1" inputmode="numeric"
                     value="${Number(line.supplierCostNgn || 0)}"
                     data-sourcing-line="${html(id)}" data-line-index="${index}"
                     aria-label="Supplier cost in Naira for ${html(line.name || "item")}" />
              <small>₦ line total</small>
            </label>`).join("")}
          <label>
            <span>Transport</span>
            <input type="number" min="0" step="1" inputmode="numeric"
                   value="${Number(entry.deliveryExpenseNgn || 0)}"
                   data-sourcing-delivery="${html(id)}"
                   aria-label="Transport cost in Naira for order ${html(id)}" />
            <small>₦ delivery expense</small>
          </label>
        </div>
        <div class="aa-sourcing-order-actions">
          <button type="button" class="aa-button aa-button-line" data-sourcing-save-order="${html(id)}">Save item costs</button>
          <small class="aa-sourcing-cost-note${hasCost ? "" : " is-warning"}">${hasCost
            ? `supplier cost ${html(money(figures.supplier, entry.currency))}`
            : "no cost price yet"}</small>
        </div>
      </article>`;
  }

  function sourcingBatchCard(batch) {
    const open = state.sourcingOpen.has(String(batch.id));
    const totals = sourcingTotals(batch);
    const assigned = (batch.orderIds || [])
      .map((rawId) => entryLookup().get(String(rawId)))
      .filter(Boolean);
    const candidates = sourcingCandidateOrders(batch);
    const selected = new Set((batch.orderIds || []).map(String));
    const costs = Array.isArray(batch.costs) ? batch.costs : [];
    return `
      <article class="aa-sourcing-batch${open ? " is-open" : ""}" data-sourcing-batch="${html(batch.id)}">
        <header class="aa-sourcing-head">
          <div class="aa-sourcing-title">
            <span class="aa-eyebrow">SOURCING / PRE-ORDER BATCH · ${html(batch.currency)}</span>
            <h3>${html(batch.name || batch.id)}</h3>
            <small>${totals.orderCount} order${totals.orderCount === 1 ? "" : "s"} · ${costs.length} cost line${costs.length === 1 ? "" : "s"}${batch.createdAt ? ` · started ${html(String(batch.createdAt).slice(0, 10))}` : ""}</small>
          </div>
          <div class="aa-sourcing-totals">
            <div><span>Total spent</span><b>${html(money(totals.totalSpent, totals.currency))}</b></div>
            <div><span>Total revenue</span><b>${html(money(totals.revenue, totals.currency))}</b></div>
            <div class="${totals.netProfit < 0 ? "is-negative" : "is-profit"}"><span>Net profit</span><b>${html(money(totals.netProfit, totals.currency))}</b></div>
          </div>
          <div class="aa-sourcing-head-actions">
            <button type="button" class="aa-button" data-sourcing-toggle="${html(batch.id)}" aria-expanded="${open}">${open ? "Close" : "Open batch"}</button>
            <button type="button" class="aa-link-button aa-danger" data-sourcing-delete="${html(batch.id)}" title="Delete this batch">Delete</button>
          </div>
        </header>
        ${open ? `
        <div class="aa-sourcing-body">
          <form class="aa-sourcing-name-form" data-sourcing-name-form="${html(batch.id)}">
            <label>Batch name
              <input name="name" maxlength="100" value="${html(batch.name || "")}" required />
            </label>
            <button type="submit" class="aa-button aa-button-line">Rename</button>
          </form>

          <section class="aa-sourcing-picker-wrap" aria-label="Orders in this batch">
            <h4>Confirmed orders in this batch</h4>
            ${totals.lockedOrders ? `<p class="aa-sheet-hint">${totals.lockedOrders} order${totals.lockedOrders === 1 ? "" : "s"} already pushed to Google Sheets still count${totals.lockedOrders === 1 ? "s" : ""} toward this batch's revenue.</p>` : ""}
            <details class="aa-sourcing-picker">
              <summary>Pick confirmed orders · ${selected.size} selected of ${candidates.length} available</summary>
              <div class="aa-sourcing-checklist">
                ${candidates.length ? candidates.map((entry) => `
                  <label class="aa-sourcing-check">
                    <input type="checkbox" data-sourcing-order="${html(entry.id)}" data-batch="${html(batch.id)}"${selected.has(String(entry.id)) ? " checked" : ""} />
                    <span><strong>${html(entry.id)}</strong> · ${html(entry.customer || "Customer")}
                      <small>${html(String(entry.date || "").slice(0, 10))} · ${html(entry.itemsSummary || "")} · ${html(money(entry.saleAmount, entry.currency))}</small>
                    </span>
                  </label>`).join("")
                  : `<p class="aa-stage-empty">No confirmed ${html(batch.currency)} orders are waiting on the desk.</p>`}
              </div>
            </details>
            ${assigned.length ? `
            <div class="aa-sourcing-assigned">
              <p class="aa-sheet-hint">Type the supplier cost for each item and the delivery expense — it saves straight onto the order, so both this batch and the Sales page use the same figure.</p>
              ${assigned.map(sourcingOrderCard).join("")}
            </div>` : `<p class="aa-stage-empty">Tick confirmed orders above to bring their items and supplier costs into this batch.</p>`}
            ${totals.missingCostOrders ? `<p class="aa-error aa-sourcing-warning" role="status">${totals.missingCostOrders} order${totals.missingCostOrders === 1 ? " has" : "s have"} no supplier cost yet — add their item costs below.</p>` : ""}
          </section>

          <section class="aa-sourcing-costs" aria-label="Goods and expenses logged for this batch">
            <h4>Goods bought, sourcing expenses &amp; transport</h4>
            <form class="aa-sourcing-cost-form" data-sourcing-cost-form="${html(batch.id)}">
              <label>Type
                <select name="kind">
                  <option value="goods">Goods bought</option>
                  <option value="sourcing">Sourcing expense</option>
                  <option value="transport">Transport / waybill</option>
                </select>
              </label>
              <label class="aa-sourcing-cost-label">What was it for
                <input name="label" maxlength="160" placeholder="e.g. 12 Ankara wrappers" />
              </label>
              <label>Qty
                <input name="qty" type="number" min="1" step="1" value="1" />
              </label>
              <label>Amount (${html(batch.currency)})
                <input name="amount" type="number" min="0" step="1" inputmode="numeric" required placeholder="0" />
              </label>
              <button type="submit" class="aa-button aa-button-primary">+ Add cost</button>
            </form>
            ${costs.length ? `
            <div class="aa-table-wrap">
              <table class="aa-stage-table aa-sourcing-cost-table">
                <thead><tr><th>Type</th><th>What it was for</th><th>Qty</th><th>Amount</th><th></th></tr></thead>
                <tbody>${costs.map((row) => `
                  <tr>
                    <td><span class="aa-expense-kind is-${html(row.kind)}">${html(sourcingKindLabel(row.kind))}</span></td>
                    <td>${html(row.label || "—")}</td>
                    <td>${html(Number(row.qty || 1))}</td>
                    <td><strong>${html(money(row.amount, batch.currency))}</strong></td>
                    <td><button type="button" class="aa-link-button aa-danger" data-sourcing-cost-del="${html(row.id)}" data-batch="${html(batch.id)}" title="Delete this cost line">✕</button></td>
                  </tr>`).join("")}
                </tbody>
              </table>
            </div>` : `<p class="aa-stage-empty">Nothing logged yet. Add the goods, the sourcing expenses and the waybill above.</p>`}
            <dl class="aa-sourcing-cost-summary">
              <div><dt>Goods</dt><dd>${html(money(totals.goodsSpent, batch.currency))}</dd></div>
              <div><dt>Sourcing expenses</dt><dd>${html(money(totals.sourcingSpent, batch.currency))}</dd></div>
              <div><dt>Transport / waybill</dt><dd>${html(money(totals.transportSpent, batch.currency))}</dd></div>
              <div class="is-total"><dt>Total spent</dt><dd>${html(money(totals.totalSpent, batch.currency))}</dd></div>
            </dl>
          </section>
        </div>` : ""}
      </article>`;
  }

  function sourcingSection() {
    const batches = sourcingBatches();
    return `
      <section class="aa-sourcing" aria-label="Sourcing and pre-order batches">
        <header class="aa-stage-head">
          <div>
            <span class="aa-eyebrow">SOURCING / PRE-ORDER BATCHES</span>
            <h2>Buying trips</h2>
            <p>Organise each sourcing trip — “Cotonou Batch 1”, “Nov Pre-Orders” — around what you actually spent. Log the goods, sourcing expenses and waybill fees, tick the confirmed orders that trip sold, and type any item's supplier cost right inside the batch. Total Spent, Total Revenue and Net Profit follow automatically. Pushed Google Sheets history stays untouched on the <a href="/admin.html?tab=sales">Sales page</a>.</p>
          </div>
        </header>
        <form class="aa-sourcing-create" data-sourcing-create>
          <label>Batch name
            <input name="name" maxlength="100" required placeholder="e.g. Cotonou Batch 1" />
          </label>
          <label>Ledger
            <select name="currency">
              <option value="NGN"${state.currency === "NGN" ? " selected" : ""}>₦ NGN</option>
              <option value="CFA"${state.currency === "CFA" ? " selected" : ""}>FCFA</option>
            </select>
          </label>
          <button type="submit" class="aa-button aa-button-primary">+ New sourcing batch</button>
        </form>
        ${batches.length
          ? batches.map(sourcingBatchCard).join("")
          : `<p class="aa-stage-empty">No sourcing batches yet. Name your first trip above — for example “Cotonou Batch 1” — then log its goods and tick the orders it sold.</p>`}
      </section>`;
  }

  function sourcingKindLabel(kind) {
    return { goods: "Goods bought", sourcing: "Sourcing expense", transport: "Transport / waybill" }[kind] || "Cost";
  }

  async function sourcingMutate(path, options, message) {
    try {
      const data = await request(path, options);
      if (Array.isArray(data.sourcingBatches)) {
        const ids = new Set(data.sourcingBatches.map((batch) => String(batch.id)));
        [...state.sourcingOpen].forEach((id) => { if (!ids.has(id)) state.sourcingOpen.delete(id); });
      }
      toast(message || "Sourcing batch saved.");
      // Reload the desk: the server recomputes each batch's totals (and knows
      // about orders that have already been pushed off the queue), so the
      // figures on screen are always the authoritative ones.
      await loadAll();
      return data;
    } catch (error) {
      toast(error.message || "Could not save that sourcing change.", "error");
      return null;
    }
  }

  async function saveSourcingOrderCosts(orderId) {
    const entry = state.entries.find((row) => String(row.id) === String(orderId));
    if (!entry) return;
    const lines = [];
    root.querySelectorAll("[data-sourcing-line]").forEach((input) => {
      if (String(input.dataset.sourcingLine) !== String(orderId)) return;
      const index = Number(input.dataset.lineIndex || 0);
      const base = (entry.lineItems || [])[index] || {};
      lines.push({
        lineId: base.lineId || `line-${String(index + 1).padStart(2, "0")}`,
        supplierCostNgn: Math.max(0, Math.round(Number(input.value || 0))),
      });
    });
    const patch = {};
    if (lines.length) patch.lineItems = lines;
    const delivery = [...root.querySelectorAll("[data-sourcing-delivery]")]
      .find((input) => String(input.dataset.sourcingDelivery) === String(orderId));
    if (delivery) patch.deliveryExpense = Math.max(0, Math.round(Number(delivery.value || 0)));
    if (!Object.keys(patch).length) return;
    const saved = await saveEntryFields(orderId, patch);
    if (saved) {
      toast("Item costs saved to the order.");
      await loadAll();
    }
  }

  /* ------------------------------------------------------ expense logger */

  function expenseSection() {
    const rows = (state.expenses || []).slice(0, 12);
    return `
      <section class="aa-expenses" aria-label="Manual purchase and payout logger">
        <header class="aa-stage-head">
          <div>
            <span class="aa-eyebrow">MANUAL PURCHASE / PAYOUT LOGGER</span>
            <h2>Expenses &amp; charges</h2>
            <p>Record bulk stock bought ahead of sales (Ankara, perfumes…), owner payouts, and bank transfer / withdrawal charges (e.g. the ₦100 fee per transaction).</p>
          </div>
        </header>
        <form class="aa-expense-form" data-expense-form>
          <label>Type
            <select name="kind">
              <option value="purchase">Stock purchase</option>
              <option value="payout">Payout / withdrawal</option>
              <option value="fee">Bank transfer fee</option>
            </select>
          </label>
          <label>Currency
            <select name="currency">
              <option value="NGN">₦ NGN</option>
              <option value="CFA">FCFA</option>
            </select>
          </label>
          <label>Amount<input name="amount" type="number" min="1" step="1" inputmode="numeric" required placeholder="0" /></label>
          <label class="aa-expense-note">Note<input name="note" maxlength="120" placeholder="e.g. 12 yards of Ankara" /></label>
          <button class="aa-button aa-button-primary" type="submit">Log expense</button>
        </form>
        ${rows.length ? `
        <div class="aa-table-wrap">
          <table class="aa-stage-table aa-expense-table">
            <thead><tr><th>Date</th><th>Type</th><th>Currency</th><th>Amount</th><th>Note</th><th></th></tr></thead>
            <tbody>${rows.map((row) => `
              <tr>
                <td>${html(String(row.at || "").slice(0, 16).replace("T", " "))}</td>
                <td><span class="aa-expense-kind is-${html(row.kind)}">${html(kindLabel(row.kind))}</span></td>
                <td>${html(row.currency)}</td>
                <td>${html(money(row.amount, row.currency))}</td>
                <td class="aa-expense-notecell">${html(row.note || "—")}</td>
                <td><button type="button" class="aa-link-button aa-danger" data-expense-del="${html(row.id)}" title="Delete this record">✕</button></td>
              </tr>`).join("")}</tbody>
          </table>
        </div>` : `<p class="aa-stage-empty">No manual expenses recorded yet.</p>`}
      </section>`;
  }

  function kindLabel(kind) {
    return { purchase: "Stock purchase", payout: "Payout", fee: "Bank fee" }[kind] || kind;
  }

  /* ------------------------------------------------------------- settings */

  function settingsSection() {
    const s = state.settings || {};
    return `
      <details class="aa-settings">
        <summary>Accounting settings · starting profit, opening balance &amp; Google Sheets target</summary>
        <form class="aa-settings-form" data-settings-form>
          <label>Starting profit / opening NGN balance (₦)
            <input name="startingBalanceNgn" type="number" min="0" step="1" inputmode="numeric" value="${Number(s.startingBalanceNgn || 0)}" />
          </label>
          <label>Starting profit / opening FCFA balance
            <input name="startingBalanceCfa" type="number" min="0" step="1" inputmode="numeric" value="${Number(s.startingBalanceCfa || 0)}" />
          </label>
          <p class="aa-settings-ref aa-sheet-hint">Fixed Google Sheets destination · <strong>${html(REFERENCE_SPREADSHEET_ID)}</strong><br />NGN pushes open the <strong>NGN Ledger</strong> tab; FCFA / XOF pushes open <strong>CFA Ledger</strong>. Uploaded Excel files are rejected.</p>
          <button class="aa-button aa-button-primary" type="submit">Save settings</button>
        </form>
        <p class="aa-sheet-hint">Accounting FX rate: <strong>${rateText()}</strong> — supplier and transport costs in NGN become FCFA by division (NGN ÷ rate). Manage the rate in <a href="/admin.html?tab=settings">Admin → Settings</a>. Each confirmed order locks in its rate, so history never reprices unless you explicitly edit a CFA cost.</p>
      </details>`;
  }

  /* ------------------------------------------------------------- pushing */

  function pushDialog() {
    const count = state.selected.size;
    const currencies = [...new Set(state.entries
      .filter((entry) => state.selected.has(String(entry.id)))
      .map((entry) => entry.currency))];
    const defaultFeeCurrency = currencies.length === 1 ? currencies[0] : "NGN";
    return `
      <div class="aa-push-dialog" data-push-dialog hidden>
        <div class="aa-push-card" role="dialog" aria-modal="true" aria-label="Push to Google Sheet">
          <h3>Push ${count} order${count === 1 ? "" : "s"} to Google Sheet</h3>
          <p>Orders are routed to workbook <strong>${html(REFERENCE_SPREADSHEET_ID)}</strong>: NGN orders go to <strong>NGN Ledger</strong>, and FCFA / XOF orders go to <strong>CFA Ledger</strong>. The Drive check rejects uploaded Excel files. Pushed orders are archived into the batch below and cleared off this queue.</p>
          <label>Batch / delivery name
            <input name="name" maxlength="100" placeholder="${html(state.currency === "NGN" ? "NGN" : "FCFA")} delivery · ${new Date().toISOString().slice(0, 10)}" />
          </label>
          <div class="aa-push-row">
            <label>Batch transport fee · NGN base <span>whole batch · optional</span>
              <input name="batchTransportFee" type="number" min="0" step="1" inputmode="numeric"
                     value="${html(state.batchTransportFee)}" placeholder="blank = per-order fees" />
              <small>${state.currency === "CFA"
                ? `The FCFA ledger converts by division at FX rate ${rateText()}.`
                : "Stored and pushed in Naira."}</small>
            </label>
          </div>
          <div class="aa-push-row">
            <label>Bank transfer / withdrawal fee
              <input name="transferFee" type="number" min="0" step="1" inputmode="numeric" value="0" />
            </label>
            <label>Fee currency
              <select name="feeCurrency">
                <option value="NGN"${defaultFeeCurrency === "NGN" ? " selected" : ""}>₦ NGN</option>
                <option value="CFA"${defaultFeeCurrency === "CFA" ? " selected" : ""}>FCFA</option>
              </select>
            </label>
          </div>
          <p class="aa-sheet-hint">Leave the batch transportation fee blank and the individual per-order transport fees are used instead.</p>
          <p class="aa-push-error" data-push-error hidden></p>
          <div class="aa-push-buttons">
            <button type="button" class="aa-button" data-push-cancel>Cancel</button>
            <button type="button" class="aa-button aa-button-primary" data-push-confirm>Push to Google Sheet</button>
          </div>
        </div>
      </div>`;
  }

  async function confirmPush() {
    const dialog = root.querySelector("[data-push-dialog]");
    const errorBox = dialog && dialog.querySelector("[data-push-error]");
    const nameInput = dialog && dialog.querySelector('[name="name"]');
    const feeInput = dialog && dialog.querySelector('[name="transferFee"]');
    const feeCurrency = dialog && dialog.querySelector('[name="feeCurrency"]');
    const batchFeeInput = dialog && dialog.querySelector('[name="batchTransportFee"]');
    if (errorBox) errorBox.hidden = true;
    state.pushing = true;
    if (batchFeeInput) state.batchTransportFee = String(batchFeeInput.value || "");
    render();
    try {
      const data = await request("/api/admin/accounting/push", {
        method: "POST",
        body: JSON.stringify({
          orderIds: [...state.selected],
          name: (nameInput && nameInput.value) || "",
          transferFee: Number((feeInput && feeInput.value) || 0),
          feeCurrency: feeCurrency ? feeCurrency.value : "",
          // Blank stays blank: the server falls back to per-order transport.
          batchTransportFeeNgn: (batchFeeInput && String(batchFeeInput.value || "").trim()) || null,
        }),
      });
      state.selected.clear();
      const firstReport = Object.values(data.report || {})[0] || {};
      if (firstReport.spreadsheetId) state.activeReferenceId = String(firstReport.spreadsheetId);
      toast(`Pushed ${data.pushed.length} order${data.pushed.length === 1 ? "" : "s"} — cleared off the queue.`, "ok");
      await loadAll();
    } catch (error) {
      const msg = error.message || "The push did not complete.";
      if (errorBox) {
        errorBox.innerHTML = formatSheetError(msg);
        errorBox.hidden = false;
      }
      toast(msg, "error");
    } finally {
      state.pushing = false;
      const box = root.querySelector("[data-push-dialog]");
      if (box) box.hidden = true;
      render();
    }
  }

  /* Format a Google Sheets error, highlighting the XLSX "Save as Google
   * Sheets" hint when present so the remediation stands out. */
  function formatSheetError(msg) {
    const text = html(msg || "");
    const marker = "Save as Google Sheets";
    if (text.indexOf(marker) >= 0) {
      return text.replace(
        "File → Save as Google Sheets",
        "<strong>File → Save as Google Sheets</strong>"
      ) + '<p class="aa-sheet-hint" style="margin-top:8px">The Google Sheets API cannot write to uploaded .xlsx files. Open the file in Google Drive, use <strong>File → Save as Google Sheets</strong>, then push again.</p>';
    }
    return text;
  }

  /* --------------------------------------------------------- CSV import */
  const XLSX_HINT_TEXT = "Please open your spreadsheet in Google Drive and click File → Save as Google Sheets to enable syncing.";

  function importCsvDialog() {
    return `
      <div class="aa-push-dialog" data-csv-dialog hidden>
        <div class="aa-push-card" role="dialog" aria-modal="true" aria-label="Import historical CSV">
          <h3>Import historical CSV / XLSX</h3>
          <p>Upload a CSV, TSV or .xlsx export of past orders. Rows are auto-routed by currency (FCFA ↔ NGN), destination country is mapped, blank supplier costs fall back to the catalogue default, and everything lands in the staging queue for review — nothing is pushed live until you approve it.</p>
          <label class="aa-csv-drop" data-csv-drop>
            <input type="file" accept=".csv,.tsv,.xlsx,.xlsm,text/csv" data-csv-file hidden />
            <strong>Tap to choose a file</strong>
            <span>CSV, TSV or XLSX · mobile &amp; desktop · max 8 MB</span>
            <em data-csv-name>No file chosen</em>
          </label>
          <div class="aa-push-row">
            <label>Default currency <span>for rows with no marker</span>
              <select data-csv-currency>
                <option value="NGN">₦ NGN</option>
                <option value="CFA">FCFA</option>
              </select>
            </label>
            <label>Exchange rate
              <select data-csv-rate-mode>
                <option value="live">Use today's live rate</option>
                <option value="legacy">Use historical pre-feature baseline</option>
              </select>
            </label>
          </div>
          <p class="aa-csv-status" data-csv-status role="status" aria-live="polite"></p>
          <div class="aa-csv-preview" data-csv-preview hidden></div>
          <div class="aa-push-buttons">
            <button type="button" class="aa-button" data-csv-cancel>Cancel</button>
            <button type="button" class="aa-button aa-button-line" data-csv-dryrun disabled>Dry run (preview)</button>
            <button type="button" class="aa-button aa-button-primary" data-csv-confirm disabled>Stage into queue</button>
          </div>
        </div>
      </div>`;
  }

  let csvState = { file: null, dryRun: null };

  function updateCsvButtons() {
    const dialog = root.querySelector("[data-csv-dialog]");
    if (!dialog) return;
    const dry = dialog.querySelector("[data-csv-dryrun]");
    const go = dialog.querySelector("[data-csv-confirm]");
    const hasFile = !!csvState.file;
    if (dry) dry.disabled = !hasFile;
    if (go) go.disabled = !hasFile || state.csvImporting;
  }

  function setCsvStatus(text, kind) {
    const box = root.querySelector("[data-csv-status]");
    if (!box) return;
    box.textContent = text || "";
    box.dataset.kind = kind || "";
    box.classList.toggle("is-error", kind === "error");
  }

  async function runCsvImport(confirm) {
    if (!csvState.file) return;
    const dialog = root.querySelector("[data-csv-dialog]");
    if (!dialog) return;
    const currencySel = dialog.querySelector("[data-csv-currency]");
    const rateMode = dialog.querySelector("[data-csv-rate-mode]");
    const preview = dialog.querySelector("[data-csv-preview]");
    setCsvStatus(confirm ? "Staging…" : "Dry-running…");
    state.csvImporting = true;
    updateCsvButtons();
    try {
      const fd = new FormData();
      fd.append("file", csvState.file);
      if (confirm) fd.append("confirm", "1");
      if (currencySel) fd.append("defaultCurrency", currencySel.value);
      if (rateMode && rateMode.value === "legacy") fd.append("legacyRate", "1");
      const res = await fetch("/api/admin/accounting/import-historical", {
        method: "POST",
        credentials: "same-origin",
        headers: state.csrf ? { "X-CSRF-Token": state.csrf } : {},
        body: fd,
      });
      let data = {};
      try { data = await res.json(); } catch (_) {}
      if (!res.ok || data.ok === false) {
        const err = data.error || `Import failed (${res.status}).`;
        setCsvStatus(err, "error");
        if (confirm) toast(err, "error");
        state.csvImporting = false;
        updateCsvButtons();
        return;
      }
      if (!confirm) {
        csvState.dryRun = data;
        // The owner reviews this BEFORE anything is written (round 3), so the
        // table carries the supplier cost and says whether that cost came from
        // the file or was estimated. "Missing" is a real answer, not a blank.
        const costs = data.costs || {};
        const money2 = (v, cur) => `${cur === "CFA" ? "CFA " : "₦ "}${Number(v || 0).toLocaleString("en-US")}`;
        const costCell = (row) => {
          const cur = row.currency === "CFA" ? "CFA" : "NGN";
          const amount = cur === "CFA" ? row.supplierCostCfa : row.supplierCostNgn;
          const flag = row.costSource === "estimated"
            ? `<em class="aa-cost-tag is-est">estimated</em>`
            : row.costSource === "missing"
              ? `<em class="aa-cost-tag is-missing">cost needed</em>`
              : "";
          return `${amount ? money2(amount, cur) : "—"} ${flag}`;
        };
        let html2 = `<p><strong>${data.rows} row(s)</strong> parsed · <span style="color:#0a7f2b">${data.ngnCount} NGN</span> · <span style="color:#8c663c">${data.cfaCount} FCFA</span>`;
        if ((data.skipped || []).length) html2 += ` · ${data.skipped.length} skipped`;
        html2 += `</p>`;
        html2 += `<p class="aa-csv-costs">Supplier cost: <strong>${costs.sheet || 0}</strong> from the sheet · `
          + `<strong>${costs.estimated || 0}</strong> estimated (marked) · `
          + `<strong>${costs.missing || 0}</strong> missing (left out of net profit until you add it)</p>`;
        if (data.duplicateCheck === "unavailable") {
          html2 += `<p class="aa-csv-dup is-off" role="alert"><strong>Duplicate check unavailable.</strong> ${html(data.duplicateProblem || "")} Nothing will be staged until it can be checked.</p>`;
        } else if (data.duplicateCount) {
          html2 += `<p class="aa-csv-dup"><strong>${data.duplicateCount} of these order(s) are already in the shop</strong> — they will be skipped, never imported twice.</p>`;
        } else {
          html2 += `<p class="aa-csv-dup is-ok">No duplicate: none of these sales is in the shop yet.</p>`;
        }
        if ((data.preview || []).length) {
          html2 += "<table class=\"aa-csv-prev-table\"><thead><tr><th>Date</th><th>Customer</th><th>Cur</th><th>Location</th><th>Revenue</th><th>Supplier cost</th></tr></thead><tbody>";
          for (const row of data.preview.slice(0, 8)) {
            html2 += `<tr class="${row.duplicate ? "is-dup" : ""}"><td>${html(String(row.date || "").slice(0,10))}</td><td>${html(row.customer || "")}</td><td>${html(row.currency || "")}</td><td>${html(row.location || "")}</td><td>${html(String(row.revenue || 0))}</td><td>${costCell(row)}${row.duplicate ? ` <em class="aa-cost-tag is-dup">already imported</em>` : ""}</td></tr>`;
          }
          html2 += "</tbody></table>";
          if (data.rows > data.preview.length) {
            html2 += `<p class="aa-csv-more">Showing the first ${data.preview.length} of ${data.rows} rows.</p>`;
          }
        }
        if (preview) { preview.innerHTML = html2; preview.hidden = false; }
        setCsvStatus(data.message || `Dry run OK: ${data.rows} row(s) ready to stage.`);
        updateCsvButtons();
        state.csvImporting = false;
        return;
      }
      toast(data.message || `Staged ${data.staged || 0} order(s).`);
      await loadAll();
      closeCsvDialog();
    } catch (err) {
      setCsvStatus(err.message || "Import failed.", "error");
      toast(err.message || "Import failed.", "error");
    } finally {
      state.csvImporting = false;
      updateCsvButtons();
    }
  }

  function closeCsvDialog() {
    const box = root.querySelector("[data-csv-dialog]");
    if (box) box.hidden = true;
    csvState = { file: null, dryRun: null };
  }

  /* --------------------------------------------------------------- render */

  function render() {
    const google = state.google || {};
    const currencyName = state.currency === "NGN" ? "Naira" : "FCFA";
    const connectedMessage = google.connected && google.syncingExistingOrders
      ? `<p class="aa-sync-note" role="status">Existing confirmed orders are syncing into your ledgers.</p>` : "";
    const readError = state.error
      ? `<p class="aa-error aa-sheet-error" role="alert">${formatSheetError(state.error)}${state.error.indexOf("Save as Google Sheets") < 0 && google.connected ? " You can still open the Google Sheet directly." : ""}</p>`
      : "";
    const currencyWarning = state.invalidCurrencyOrders.length
      ? `<p class="aa-error aa-currency-warning" role="alert">${state.invalidCurrencyOrders.length} confirmed order(s) have an unsupported currency and are excluded from staging, summaries, and pushes: ${html(state.invalidCurrencyOrders.slice(0, 12).join(", "))}${state.invalidCurrencyOrders.length > 12 ? "…" : ""}. Correct the order currency before accounting for them.</p>`
      : "";
    root.innerHTML = `
      <div class="aa-app">
        <header class="aa-topbar">
          <a href="/admin" class="aa-wordmark">JAURA <span>STORE</span><small>ACCOUNTING</small></a>
          <nav class="aa-top-actions" aria-label="Admin actions">
            <span class="aa-signed-in">${html(state.email || "Admin")}</span>
            <a class="aa-back-button" href="/admin">← Admin</a>
            <button class="aa-button aa-button-line" type="button" data-action="import-csv">📥 Import CSV</button>
            <button class="aa-button aa-button-line" type="button" data-action="sync"${state.syncing ? " disabled" : ""}>${state.syncing ? "Syncing…" : "↻ Sync"}</button>
            <button class="aa-link-button" type="button" data-action="refresh"${state.loading ? " disabled" : ""}>Refresh</button>
            <button class="aa-link-button" type="button" data-action="logout">Sign out</button>
          </nav>
        </header>
        <main class="aa-main">
          <section class="aa-heading">
            <div>
              <span class="aa-eyebrow">A CLEAN VIEW OF YOUR CASH</span>
              <h1>Accounting</h1>
              <p>Confirmed orders stage here with their items, quantities and editable costs. Push them to Google Sheets in named batches — the queue clears the moment they land, so nothing is ever counted twice.</p>
            </div>
            <div class="aa-heading-actions">
              <div class="aa-current-ledger"><span>Ledger</span><strong>${html(currencyName)}</strong></div>
            </div>
          </section>

          <section class="aa-filter-panel" aria-label="Accounting filters">
            <div class="aa-currency-switch" role="group" aria-label="Currency">
              <button type="button" data-currency="NGN" class="${state.currency === "NGN" ? "is-active" : ""}" aria-pressed="${state.currency === "NGN"}">₦ <span>NGN</span></button>
              <button type="button" data-currency="CFA" class="${state.currency === "CFA" ? "is-active" : ""}" aria-pressed="${state.currency === "CFA"}">C <span>FCFA</span></button>
            </div>
            <div class="aa-filter-divider" aria-hidden="true"></div>
            <span class="aa-rate-pill" title="Active NGN → FCFA rate from Store Settings">1 ₦ = ${rateText()} FCFA</span>
            <div class="aa-filter-divider" aria-hidden="true"></div>
            <label class="aa-stage-search">
              <input type="search" data-stage-search placeholder="Filter by customer, order, items…" value="${html(state.search || "")}" aria-label="Filter staged orders" />
            </label>
            ${state.search ? `<button type="button" class="aa-link-button" data-action="clear-search">Clear</button>` : ""}
          </section>

          ${openingSection()}

          ${balanceStrip()}

          <section class="aa-sheet-strip" aria-label="Google Sheets ledgers">
            <div class="aa-sheet-copy"><strong>Your ledgers</strong><span>Saved in the store owner's Google Drive</span></div>
            <div class="aa-sheet-actions">${googleActions()}</div>
          </section>
          ${connectedMessage}
          ${readError}
          ${currencyWarning}

          ${sourcingSection()}
          ${stageSection()}
          ${expenseSection()}
          ${settingsSection()}
          ${pushDialog()}
          ${importCsvDialog()}
          <footer class="aa-footer">Jaura Store · Private accounting desk · Amounts shown in whole ${html(state.currency)} units</footer>
        </main>
      </div>`;
  }

  function filteredEntries() {
    const rows = stagedEntries();
    const q = String(state.search || "").trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((e) => {
      const hay = [e.id, e.customer, e.itemsSummary, e.location, e.notes]
        .filter(Boolean).join(" ").toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }

  function oauthNotice() {
    const params = new URLSearchParams(window.location.search);
    const result = params.get("google");
    if (!result) return;
    const messages = {
      connected: "Google Drive connected. Your ledgers are ready; existing orders are syncing.",
      "not-configured": "Google Sheets has not been configured on the server yet.",
      login: "Sign in to the admin account, then connect Google Drive.",
      "state-error": "The Google sign-in expired or could not be verified. Please try again.",
      cancelled: "Google Drive was not connected.",
      failed: "Google could not finish the connection. Check the OAuth setup and retry.",
    };
    if (messages[result]) toast(messages[result], result === "connected" ? "ok" : "error");
    window.history.replaceState({}, "", window.location.pathname);
  }

  async function loadAll() {
    const requestId = ++state.requestSeq;
    state.loading = true;
    state.error = "";
    render();
    try {
      const data = await request("/api/admin/accounting");
      if (requestId !== state.requestSeq) return;
      state.entries = Array.isArray(data.entries) ? data.entries : [];
      state.invalidCurrencyOrders = Array.isArray(data.invalidCurrencyOrders)
        ? data.invalidCurrencyOrders : [];
      state.expenses = Array.isArray(data.expenses) ? data.expenses : [];
      state.sourcing = Array.isArray(data.sourcingBatches) ? data.sourcingBatches : [];
      state.settings = data.settings || state.settings;
      state.balances = data.balances || { NGN: null, CFA: null };
      state.google = data.google || state.google;
      if (data.currentExchangeRate != null && Number.isFinite(Number(data.currentExchangeRate))) {
        state.currentExchangeRate = Number(data.currentExchangeRate);
      }
      // Selections that no longer match a staged order are dropped quietly.
      const staged = new Set(state.entries.map((entry) => String(entry.id)));
      [...state.selected].forEach((id) => { if (!staged.has(id)) state.selected.delete(id); });
    } catch (error) {
      if (requestId !== state.requestSeq) return;
      if (error.status === 401) {
        state.email = "";
        state.google = { configured: false, connected: false, ledgers: {} };
        showLogin("Your admin session has expired. Please sign in again.");
        return;
      }
      state.error = error.message || "The accounting queue could not be loaded.";
    } finally {
      if (requestId === state.requestSeq) state.loading = false;
    }
    if (requestId === state.requestSeq) {
      render();
      // If the page was opened with #import (e.g. the Admin dashboard's
      // "Import historical CSV" link), auto-open the CSV import dialog.
      if (window.location.hash === "#import") {
        setTimeout(() => {
          const btn = root.querySelector('[data-action="import-csv"]');
          if (btn) btn.click();
          // Clear the hash so a refresh doesn't re-open the dialog.
          try { history.replaceState(null, "", window.location.pathname); } catch (_) {}
        }, 50);
      }
    }
  }

  async function start() {
    try {
      const session = await request("/api/admin/session");
      state.csrf = session.csrf || "";
      state.email = session.email || "";
      if (!session.authenticated) {
        showLogin();
        return;
      }
      oauthNotice();
      await loadAll();
    } catch (error) {
      showLogin(error.message || "The accounting desk could not connect. Please try again.");
    }
  }

  async function login(form) {
    const values = new FormData(form);
    const email = String(values.get("email") || "").trim();
    const password = String(values.get("password") || "");
    const button = form.querySelector("button[type=submit]");
    if (button) { button.disabled = true; button.textContent = "Signing in…"; }
    try {
      const data = await request("/api/admin/login", {
        method: "POST", body: JSON.stringify({ email, password }),
      });
      state.csrf = data.csrf || "";
      state.email = data.email || email;
      oauthNotice();
      await loadAll();
    } catch (error) {
      state.email = email;
      showLogin(error.message || "Sign in failed.");
    }
  }

  async function logout() {
    try {
      await request("/api/admin/logout", { method: "POST", body: "{}" });
    } catch (_) { /* discard the local view even if sign-out could not sync */ }
    state.email = "";
    showLogin("You have signed out of the accounting desk.");
  }

  async function saveEntryField(id, field, value) {
    return saveEntryFields(id, { [field]: value });
  }

  /** Auto-save one order's accounting fields and repaint from the answer.

   *  ``quiet`` updates state without repainting, so a debounced save while the
   *  owner is still typing in the row never steals their cursor. */
  async function saveEntryFields(id, patch, options = {}) {
    const entry = state.entries.find((row) => String(row.id) === String(id)) || {};
    const body = { ...patch };
    // A CFA order converts its NGN supplier cost with the ACTIVE Store
    // Settings rate the moment the owner prices the item; NGN rows are
    // untouched, and a row nobody edits keeps the rate it was confirmed at.
    if (entry.currency === "CFA" || state.currency === "CFA") {
      const oldLines = Array.isArray(entry.lineItems) ? entry.lineItems : [];
      const nextLines = Array.isArray(body.lineItems) ? body.lineItems : [];
      const lineCostChanged = nextLines.some((line, index) => {
        const previous = oldLines.find((item) => item.lineId === line.lineId)
          || oldLines[index];
        return previous
          && Number(previous.supplierCostNgn || 0) !== Number(line.supplierCostNgn || 0);
      });
      const costChanged = lineCostChanged || "supplierUnitPriceNgn" in body
        || "supplierCostNgn" in body || "supplierQty" in body;
      if (costChanged || "deliveryExpense" in body || "applyActiveRate" in body) {
        body.applyActiveRate = true;
        body.exchangeRate = Number(state.currentExchangeRate || 0);
      }
    }
    try {
      const data = await request(`/api/admin/accounting/orders/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      const saved = data.entry;
      if (saved) {
        const index = state.entries.findIndex((row) => String(row.id) === String(id));
        if (index >= 0) state.entries[index] = saved;
      }
      if (!options.quiet) {
        render();
      } else if (saved && root && root.querySelectorAll) {
        const row = orderRowsFor(id)[0];
        if (row) recalcRow(row);
      }
      return saved;
    } catch (error) {
      toast(error.message || "Could not save that edit.", "error");
      if (!options.quiet) render();
      return null;
    }
  }

  /* Debounced auto-save: typing in a row recalculates on screen immediately
   * and saves itself a moment later, so a supplier price is never lost. */
  const pendingSaves = new Map();
  function scheduleEntrySave(id, patch) {
    const key = String(id);
    const queued = pendingSaves.get(key) || {};
    pendingSaves.set(key, { ...queued, ...patch });
    window.clearTimeout(scheduleEntrySave.timers?.[key]);
    scheduleEntrySave.timers = scheduleEntrySave.timers || {};
    scheduleEntrySave.timers[key] = window.setTimeout(() => {
      const payload = pendingSaves.get(key);
      pendingSaves.delete(key);
      if (payload) saveEntryFields(key, payload, { quiet: true });
    }, 900);
  }

  function lineItemsFromRow(rowOrRows, entry) {
    const lines = Array.isArray(entry && entry.lineItems) ? entry.lineItems : [];
    const rows = Array.isArray(rowOrRows) ? rowOrRows
      : (rowOrRows && rowOrRows.dataset
        ? (orderRowsFor(rowOrRows.dataset.id).length
          ? orderRowsFor(rowOrRows.dataset.id) : [rowOrRows])
        : []);
    const findInput = (selector) => {
      for (const row of rows) {
        const input = row && row.querySelector && row.querySelector(selector);
        if (input) return input;
      }
      return null;
    };
    return lines.map((line, index) => {
      const read = (field, fallback, text = false) => {
        const input = findInput(
          `[data-stage-edit="${field}"][data-line-index="${index}"]`);
        if (!input) return fallback;
        return text ? String(input.value || "") : Number(input.value || 0);
      };
      return {
        lineId: line.lineId,
        saleAmount: read("saleAmount", line.saleAmount),
        supplierCostNgn: read("supplierCostNgn", line.supplierCostNgn),
        supplierLink: read("supplierLink", line.supplierLink || "", true),
      };
    });
  }

  /* Live recalculation while typing: each product line, the order total and
   * the section totals move before the save round-trips. */
  function recalcRow(row) {
    if (!row) return;
    const id = row.dataset.id;
    const entry = state.entries.find((item) => String(item.id) === String(id));
    if (!entry) return;
    const rows = orderRowsFor(id);
    const group = rows.length ? rows : [row];
    const first = group[0];
    const figures = rowFigures(group, entry);
    const findInRows = (selector) => {
      for (const lineRow of group) {
        const node = lineRow.querySelector(selector);
        if (node) return node;
      }
      return null;
    };
    const total = findInRows("[data-cost-total]");
    if (total) total.textContent = money(figures.supplier, entry.currency);
    (entry.lineItems || []).forEach((_line, index) => {
      const node = findInRows(`[data-line-cost-total][data-line-index="${index}"]`)
        || (group[index] && group[index].querySelector("[data-line-cost-total]"));
      const line = figures.lineFigures[index];
      if (node && line) node.textContent = money(line.supplier, entry.currency);
    });
    const transportLocal = first.querySelector("[data-transport-local]");
    if (transportLocal) transportLocal.textContent = money(figures.transport, entry.currency);
    const profitCell = first.querySelector("[data-row-profit]");
    if (profitCell) {
      profitCell.textContent = money(figures.netProfit, entry.currency);
      const profitContainer = profitCell.closest
        ? profitCell.closest(".aa-stage-profit") : profitCell.parentElement;
      if (profitContainer && profitContainer.classList) {
        profitContainer.classList.toggle("is-negative", figures.netProfit < 0);
      }
    }
    const computed = first.querySelector("[data-computed-profit]");
    if (computed) computed.textContent = `Auto: ${money(figures.calculatedProfit, entry.currency)}`;
    const summary = root.querySelector("[data-stage-summary]");
    if (summary) summary.innerHTML = stageSummaryHTML();
  }

  function stageSummaryHTML() {
    const totals = stageTotals();
    return `${totals.count} order${totals.count === 1 ? "" : "s"} · revenue ${html(money(totals.revenue))}`
      + (totals.discounts ? ` · discounts −${html(money(totals.discounts))}` : "")
      + ` · supplier ${html(money(totals.supplier))} · transport ${html(money(totals.transport))}`
      + ` · net ${html(money(totals.profit))}`;
  }

  async function saveOpeningBalances(patch) {
    try {
      const data = await request("/api/admin/accounting/settings", {
        method: "PUT", body: JSON.stringify(patch),
      });
      state.settings = data.settings || state.settings;
      state.balances = data.balances || state.balances;
      render();
      toast("Starting profit / opening balance saved.");
      return data;
    } catch (error) {
      toast(error.message || "Could not save the opening balance.", "error");
      return null;
    }
  }

  /** Force a fresh Google access token before the day's ledger push.
   *  Green toast on success, red toast with the server's reason on failure. */
  async function refreshGoogleConnection(button) {
    const label = button ? button.textContent : "";
    if (button) { button.disabled = true; button.textContent = "Refreshing…"; }
    try {
      const data = await request("/api/admin/accounting/google/refresh", {
        method: "POST", body: "{}",
      });
      toast(data.message || "Google Sheets connection refreshed.", "ok");
      await loadAll();
    } catch (error) {
      toast(error.message || "Could not refresh the Google Sheets connection.", "error");
    } finally {
      if (button) { button.disabled = false; button.textContent = label || "↻ Refresh connection"; }
    }
  }

  async function verifyGoogleSync() {
    const button = root.querySelector('[data-action="verify-google"]');
    if (button) { button.disabled = true; button.textContent = "Checking…"; }
    try {
      const data = await request("/api/admin/accounting/google/verify");
      const report = (data && data.verification) || {};
      state.verify = report;
      const reference = report.reference || {};
      state.activeReferenceId = reference.readable
        && String(reference.id || "") === REFERENCE_SPREADSHEET_ID
        && reference.mimeType === "application/vnd.google-apps.spreadsheet"
        ? String(reference.id || "") : "";
      const steps = (report.steps || []).map((step) => `${step.ok ? "✓" : "✕"} ${step.step}${step.detail ? ` — ${step.detail}` : ""}`);
      toast(report.ok ? "Google Drive sync is working." : (report.message || "Google sync check failed."),
            report.ok ? "ok" : "error");
      if (!report.ok) {
        console.warn("[accounting] Google sync verification:", steps.join(" | "));
      }
    } catch (error) {
      toast(error.message || "Could not test the Google connection.", "error");
    } finally {
      render();
    }
  }

  async function editNotes(id) {
    const entry = state.entries.find((row) => String(row.id) === String(id));
    const current = (entry && entry.notes) || "";
    const next = window.prompt("Notes for this order (shown in the sheet):", current);
    if (next === null) return;
    await saveEntryField(id, "notes", next);
  }

  /* The discount field is hidden while it is 0 - this opens it when the owner
   * applies one, accepting "10%" (a percentage of the selling price) or a
   * plain amount like 5000. */
  async function applyDiscount(id) {
    const entry = state.entries.find((row) => String(row.id) === String(id));
    if (!entry) return;
    const answer = window.prompt(
      `Discount for ${entry.customer || "this order"} — type a percentage (e.g. 10%) or an amount in ${entry.currency}:`,
      entry.discount ? String(entry.discount) : "10%");
    if (answer === null) return;
    const text = String(answer).trim();
    if (!text) return;
    if (/%$/.test(text)) {
      await saveEntryFields(id, { discountPercent: Number(text.replace("%", "").trim() || 0) });
    } else {
      await saveEntryFields(id, { discount: Number(text || 0) });
    }
  }

  async function removeEntry(id) {
    if (!window.confirm("Remove this order from the accounting queue? The order record itself is kept; it just stops being staged.")) return;
    try {
      await request(`/api/admin/accounting/orders/${encodeURIComponent(id)}`, { method: "DELETE" });
      state.entries = state.entries.filter((row) => String(row.id) !== String(id));
      state.selected.delete(String(id));
      toast("Removed from the accounting queue.");
      render();
    } catch (error) {
      toast(error.message || "Could not remove that record.", "error");
    }
  }

  /* ------------------------------------------------------------- events */

  root.addEventListener("submit", (event) => {
    const loginForm = event.target.closest("[data-login]");
    if (loginForm) {
      event.preventDefault();
      login(loginForm);
      return;
    }
    const expenseForm = event.target.closest("[data-expense-form]");
    if (expenseForm) {
      event.preventDefault();
      const fd = new FormData(expenseForm);
      const button = expenseForm.querySelector("button[type=submit]");
      if (button) button.disabled = true;
      request("/api/admin/accounting/expenses", {
        method: "POST",
        body: JSON.stringify({
          kind: fd.get("kind"),
          currency: fd.get("currency"),
          amount: Number(fd.get("amount") || 0),
          note: String(fd.get("note") || ""),
        }),
      }).then((data) => {
        state.expenses = Array.isArray(data.expenses) ? data.expenses : state.expenses;
        state.balances = data.balances || state.balances;
        toast("Expense logged.");
        render();
      }).catch((error) => {
        toast(error.message || "Could not log that expense.", "error");
        if (button) button.disabled = false;
      });
      return;
    }
    const openingForm = event.target.closest("[data-opening-form]");
    if (openingForm) {
      event.preventDefault();
      const fd = new FormData(openingForm);
      saveOpeningBalances({
        startingBalanceNgn: Number(fd.get("startingBalanceNgn") || 0),
        startingBalanceCfa: Number(fd.get("startingBalanceCfa") || 0),
      });
      return;
    }
    const settingsForm = event.target.closest("[data-settings-form]");
    if (settingsForm) {
      event.preventDefault();
      const fd = new FormData(settingsForm);
      request("/api/admin/accounting/settings", {
        method: "PUT",
        body: JSON.stringify({
          startingBalanceNgn: Number(fd.get("startingBalanceNgn") || 0),
          startingBalanceCfa: Number(fd.get("startingBalanceCfa") || 0),
        }),
      }).then((data) => {
        state.settings = data.settings || state.settings;
        state.balances = data.balances || state.balances;
        toast("Accounting settings saved.");
        render();
      }).catch((error) => {
        toast(error.message || "Could not save the settings.", "error");
      });
    }
  });

  root.addEventListener("click", (event) => {
    const sourcingToggle = event.target.closest("[data-sourcing-toggle]");
    if (sourcingToggle) {
      const id = String(sourcingToggle.dataset.sourcingToggle);
      if (state.sourcingOpen.has(id)) state.sourcingOpen.delete(id);
      else state.sourcingOpen.add(id);
      render();
      return;
    }
    const sourcingDelete = event.target.closest("[data-sourcing-delete]");
    if (sourcingDelete) {
      const id = String(sourcingDelete.dataset.sourcingDelete);
      const batch = sourcingBatches().find((row) => String(row.id) === id);
      if (!window.confirm(`Delete the sourcing batch “${(batch && batch.name) || id}”? Its orders stay on the desk; only the batch and its logged costs are removed.`)) return;
      sourcingMutate(`/api/admin/accounting/sourcing/${encodeURIComponent(id)}`,
        { method: "DELETE" }, "Sourcing batch deleted.");
      return;
    }
    const sourcingCostDel = event.target.closest("[data-sourcing-cost-del]");
    if (sourcingCostDel) {
      const batchId = String(sourcingCostDel.dataset.batch);
      const costId = String(sourcingCostDel.dataset.sourcingCostDel);
      sourcingMutate(`/api/admin/accounting/sourcing/${encodeURIComponent(batchId)}/costs/${encodeURIComponent(costId)}`,
        { method: "DELETE" }, "Cost line deleted.");
      return;
    }
    const sourcingSaveOrder = event.target.closest("[data-sourcing-save-order]");
    if (sourcingSaveOrder) { saveSourcingOrderCosts(sourcingSaveOrder.dataset.sourcingSaveOrder); return; }
    const currency = event.target.closest("[data-currency]");
    if (currency) {
      const next = currency.dataset.currency;
      if (next && next !== state.currency) {
        state.currency = next;
        state.shown = STAGE_PAGE_SIZE;
        render();
      }
      return;
    }
    const select = event.target.closest("[data-stage-select]");
    if (select) {
      const id = select.dataset.stageSelect;
      if (select.checked) state.selected.add(id); else state.selected.delete(id);
      render();
      return;
    }
    const selectAll = event.target.closest("[data-stage-all]");
    if (selectAll) {
      const staged = stagedEntries();
      if (selectAll.checked) staged.forEach((entry) => state.selected.add(String(entry.id)));
      else staged.forEach((entry) => state.selected.delete(String(entry.id)));
      render();
      return;
    }
    const discount = event.target.closest("[data-stage-discount]");
    if (discount) { applyDiscount(discount.dataset.stageDiscount); return; }
    const verify = event.target.closest('[data-action="verify-google"]');
    if (verify) { verifyGoogleSync(); return; }
    const refreshGoogle = event.target.closest('[data-action="refresh-google"]');
    if (refreshGoogle) { refreshGoogleConnection(refreshGoogle); return; }
    const notes = event.target.closest("[data-stage-notes]");
    if (notes) { editNotes(notes.dataset.stageNotes); return; }
    const remove = event.target.closest("[data-stage-remove]");
    if (remove) { removeEntry(remove.dataset.stageRemove); return; }
    const expenseDel = event.target.closest("[data-expense-del]");
    if (expenseDel) {
      const id = expenseDel.dataset.expenseDel;
      request(`/api/admin/accounting/expenses/${encodeURIComponent(id)}`, { method: "DELETE" })
        .then((data) => {
          state.expenses = Array.isArray(data.expenses) ? data.expenses : state.expenses;
          state.balances = data.balances || state.balances;
          toast("Expense record deleted.");
          render();
        })
        .catch((error) => toast(error.message || "Could not delete that record.", "error"));
      return;
    }
    const pushConfirm = event.target.closest("[data-push-confirm]");
    if (pushConfirm) { confirmPush(); return; }
    const pushCancel = event.target.closest("[data-push-cancel]");
    if (pushCancel) {
      const box = root.querySelector("[data-push-dialog]");
      if (box) box.hidden = true;
      return;
    }
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "push") {
      if (!state.selected.size) return;
      const box = root.querySelector("[data-push-dialog]");
      if (box) {
        box.hidden = false;
        const batchFee = box.querySelector('[name="batchTransportFee"]');
        if (batchFee) batchFee.value = String(state.batchTransportFee ?? "");
        const errorBox = box.querySelector("[data-push-error]");
        if (errorBox) errorBox.hidden = true;
        const name = box.querySelector('[name="name"]');
        if (name) name.focus();
      }
    } else if (action === "more") {
      state.shown += STAGE_PAGE_SIZE;
      render();
    } else if (action === "refresh") {
      loadAll().then(() => toast("Queue refreshed.")).catch((error) => toast(error.message, "error"));
    } else if (action === "sync") {
      doSync();
    } else if (action === "import-csv") {
      const dlg = root.querySelector("[data-csv-dialog]");
      if (dlg) {
        dlg.hidden = false;
        setCsvStatus("");
        const pv = dlg.querySelector("[data-csv-preview]");
        if (pv) { pv.hidden = true; pv.innerHTML = ""; }
        csvState = { file: null, dryRun: null };
        const nameEl = dlg.querySelector("[data-csv-name]");
        if (nameEl) nameEl.textContent = "No file chosen";
        updateCsvButtons();
      }
    } else if (action === "clear-search") {
      state.search = "";
      state.shown = STAGE_PAGE_SIZE;
      render();
    } else if (action === "logout") {
      logout();
    }
    const csvCancel = event.target.closest("[data-csv-cancel]");
    if (csvCancel) { closeCsvDialog(); return; }
    const csvDry = event.target.closest("[data-csv-dryrun]");
    if (csvDry) { runCsvImport(false); return; }
    const csvConfirm = event.target.closest("[data-csv-confirm]");
    if (csvConfirm) { runCsvImport(true); return; }
  });

  async function doSync() {
    if (state.syncing) return;
    state.syncing = true;
    render();
    try {
      await verifyGoogleSync();
      await loadAll();
      toast("Ledgers synced.");
    } catch (err) {
      toast(err.message || "Sync failed.", "error");
    } finally {
      state.syncing = false;
      render();
    }
  }

  // CSV file input / drop handling
  root.addEventListener("change", (event) => {
    const fileInput = event.target.closest("[data-csv-file]");
    if (fileInput && fileInput.files && fileInput.files[0]) {
      csvState.file = fileInput.files[0];
      csvState.dryRun = null;
      const name = fileInput.files[0].name;
      const nameEl = root.querySelector("[data-csv-name]");
      if (nameEl) nameEl.textContent = name;
      const preview = root.querySelector("[data-csv-preview]");
      if (preview) { preview.hidden = true; preview.innerHTML = ""; }
      setCsvStatus(`Selected: ${name} — tap Dry run to preview.`);
      updateCsvButtons();
      // Auto-run dry run
      runCsvImport(false);
      return;
    }
  });

  root.addEventListener("dragover", (event) => {
    const drop = event.target.closest("[data-csv-drop]");
    if (drop) { event.preventDefault(); drop.classList.add("is-dragover"); }
  });
  root.addEventListener("dragleave", (event) => {
    const drop = event.target.closest("[data-csv-drop]");
    if (drop) drop.classList.remove("is-dragover");
  });
  root.addEventListener("drop", (event) => {
    const drop = event.target.closest("[data-csv-drop]");
    if (drop) {
      event.preventDefault();
      drop.classList.remove("is-dragover");
      const dt = event.dataTransfer;
      if (dt && dt.files && dt.files[0]) {
        const input = drop.querySelector("[data-csv-file]");
        if (input) {
          try {
            const dt2 = new DataTransfer();
            dt2.items.add(dt.files[0]);
            input.files = dt2.files;
          } catch (_) {
            // iOS Safari can't set .files; fall back to manual use
            csvState.file = dt.files[0];
            const nameEl = root.querySelector("[data-csv-name]");
            if (nameEl) nameEl.textContent = dt.files[0].name;
            setCsvStatus(`Selected: ${dt.files[0].name} — tap Dry run to preview.`);
            updateCsvButtons();
            runCsvImport(false);
            return;
          }
          input.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
    }
  });

  // The multi-select checklist: ticking an order assigns it to the batch.
  root.addEventListener("change", (event) => {
    const pick = event.target.closest("[data-sourcing-order]");
    if (pick) {
      const batchId = String(pick.dataset.batch);
      const orderIds = [...root.querySelectorAll("[data-sourcing-order]")]
        .filter((input) => input.checked && String(input.dataset.batch) === batchId)
        .map((input) => String(input.dataset.sourcingOrder));
      sourcingMutate(`/api/admin/accounting/sourcing/${encodeURIComponent(batchId)}`,
        { method: "PATCH", body: JSON.stringify({ orderIds }) },
        `${orderIds.length} order${orderIds.length === 1 ? "" : "s"} in this batch.`);
      return;
    }
  });

  // Sourcing batch forms: create, rename, and log a cost line.
  root.addEventListener("submit", (event) => {
    const create = event.target.closest("[data-sourcing-create]");
    if (create) {
      event.preventDefault();
      const values = new FormData(create);
      const name = String(values.get("name") || "").trim();
      if (!name) return;
      const button = create.querySelector("button[type=submit]");
      if (button) button.disabled = true;
      sourcingMutate("/api/admin/accounting/sourcing", {
        method: "POST",
        body: JSON.stringify({ name, currency: String(values.get("currency") || state.currency) }),
      }, `Sourcing batch “${name}” created.`).then((data) => {
        const created = data && Array.isArray(data.sourcingBatches)
          ? data.sourcingBatches[data.sourcingBatches.length - 1] : null;
        if (created && created.id) {
          state.sourcingOpen.add(String(created.id));
          render();
        }
      }).finally(() => {
        const again = root.querySelector("[data-sourcing-create] button[type=submit]");
        if (again) again.disabled = false;
      });
      return;
    }
    const rename = event.target.closest("[data-sourcing-name-form]");
    if (rename) {
      event.preventDefault();
      const values = new FormData(rename);
      const name = String(values.get("name") || "").trim();
      if (!name) return;
      sourcingMutate(`/api/admin/accounting/sourcing/${encodeURIComponent(rename.dataset.sourcingNameForm)}`,
        { method: "PATCH", body: JSON.stringify({ name }) }, "Batch renamed.");
      return;
    }
    const costForm = event.target.closest("[data-sourcing-cost-form]");
    if (costForm) {
      event.preventDefault();
      const values = new FormData(costForm);
      const amount = Math.round(Number(values.get("amount") || 0));
      if (!Number.isFinite(amount) || amount < 0) {
        toast("Enter a whole amount for this cost.", "error");
        return;
      }
      sourcingMutate(`/api/admin/accounting/sourcing/${encodeURIComponent(costForm.dataset.sourcingCostForm)}/costs`, {
        method: "POST",
        body: JSON.stringify({
          kind: String(values.get("kind") || "goods"),
          label: String(values.get("label") || ""),
          qty: Number(values.get("qty") || 1),
          amount,
        }),
      }, "Cost added to the batch.");
      return;
    }
  });

  // Leaving a field saves it (a blank value clears it, never breaks it).
  root.addEventListener("change", (event) => {
    const edit = event.target.closest("[data-stage-edit]");
    if (edit) {
      const field = edit.dataset.stageEdit;
      if (edit.dataset.lineIndex !== undefined) {
        const entry = state.entries.find((row) => String(row.id) === String(edit.dataset.id));
        const row = edit.closest(".aa-stage-row");
        if (entry && row) saveEntryFields(edit.dataset.id, {
          lineItems: lineItemsFromRow(row, entry),
        });
        return;
      }
      const value = field === "supplierLink"
        ? String(edit.value || "")
        : (field === "profitOverride" && String(edit.value || "").trim() === ""
          ? null : Number(edit.value || 0));
      saveEntryFields(edit.dataset.id, { [field]: value });
      return;
    }
    const batchFee = event.target.closest("[data-batch-transport]");
    if (batchFee) {
      state.batchTransportFee = String(batchFee.value || "");
      render();
      return;
    }
    const opening = event.target.closest('[data-autosave="opening"]');
    if (opening) {
      const form = opening.closest("[data-opening-form]");
      const fd = new FormData(form);
      saveOpeningBalances({
        startingBalanceNgn: Number(fd.get("startingBalanceNgn") || 0),
        startingBalanceCfa: Number(fd.get("startingBalanceCfa") || 0),
      });
    }
  });

  // Typing recalculates on the spot and queues the save a moment later.
  root.addEventListener("input", (event) => {
    const searchInput = event.target.closest("[data-stage-search]");
    if (searchInput) {
      state.search = String(searchInput.value || "");
      state.shown = STAGE_PAGE_SIZE;
      render();
      // Keep focus & caret position after re-render
      const next = root.querySelector("[data-stage-search]");
      if (next) {
        next.focus();
        try { next.setSelectionRange(state.search.length, state.search.length); } catch (_) {}
      }
      return;
    }
    const edit = event.target.closest("[data-stage-edit]");
    if (!edit) return;
    const row = edit.closest(".aa-stage-row");
    recalcRow(row);
    const field = edit.dataset.stageEdit;
    if (edit.dataset.lineIndex !== undefined) {
      const entry = state.entries.find((item) => String(item.id) === String(edit.dataset.id));
      if (entry && row) scheduleEntrySave(edit.dataset.id, {
        lineItems: lineItemsFromRow(row, entry),
      });
      return;
    }
    const value = field === "supplierLink"
      ? String(edit.value || "")
      : (field === "profitOverride" && String(edit.value || "").trim() === ""
        ? null : Number(edit.value || 0));
    scheduleEntrySave(edit.dataset.id, { [field]: value });
  });

  start();
})();
