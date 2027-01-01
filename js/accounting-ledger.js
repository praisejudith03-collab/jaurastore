/* Jaura Store — /admin/accounting ledger desk (top panel).
 *
 * Mounted ABOVE the existing accounting desk (#accounting-root) so the owner
 * sees, at a glance and at 390px:
 *   - an "Open Google Sheet" button and the auto-sync status;
 *   - a compact "Add Transportation / Carton / Misc expense" form that pushes
 *     one row to NGN Ledger or CFA Ledger immediately;
 *   - NGN and CFA profit bands: Gross sales, Costs & expenses, Net profit.
 *
 * Self-contained: no framework, no shared state with the desk below.
 * Every request is same-origin and every write carries the session CSRF token.
 */
(function () {
  "use strict";

  var root = document.getElementById("ledger-desk");
  if (!root) return;

  var state = { csrf: "", busy: false, bands: null, sheets: null };
  var CATEGORIES = ["Transportation", "Carton", "Packaging", "Misc"];

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch];
    });
  }

  function money(value, currency) {
    var n = Number(value) || 0;
    var sign = n < 0 ? "-" : "";
    var abs = Math.abs(n);
    var text = abs.toLocaleString("en-NG", { maximumFractionDigits: 0 });
    return currency === "CFA" ? sign + text + " F" : sign + "₦" + text;
  }

  async function call(path, options) {
    var opts = options || {};
    var headers = Object.assign({}, opts.headers || {});
    if (opts.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    if (state.csrf && opts.method && opts.method !== "GET") headers["X-CSRF-Token"] = state.csrf;
    var response = await fetch(path, {
      credentials: "same-origin", cache: "no-store",
      method: opts.method || "GET", body: opts.body, headers: headers,
    });
    var data = {};
    try { data = await response.json(); } catch (_) { data = {}; }
    if (!response.ok || data.ok === false) {
      var err = new Error(data.error || ("Request failed (" + response.status + ")."));
      err.status = response.status;
      throw err;
    }
    return data;
  }

  function sheetLink(currency) {
    var url = state.sheets && (currency === "CFA" ? state.sheets.cfaUrl : state.sheets.ngnUrl);
    return url || (state.sheets && state.sheets.sheetUrl) || "";
  }

  function statusLine() {
    var s = state.sheets || {};
    if (s.connected) {
      var when = s.lastSync ? "Last sync " + esc(String(s.lastSync).slice(0, 16).replace("T", " ")) : "Auto-sync is on";
      return '<span class="ld-dot is-ok" aria-hidden="true"></span>Google Sheet connected · ' + when;
    }
    if (s.sheetError) return '<span class="ld-dot is-warn" aria-hidden="true"></span>Sheet not reachable — totals use local orders.';
    return '<span class="ld-dot" aria-hidden="true"></span>Connect Google Sheets to auto-sync.';
  }

  function bandHTML(band, currency) {
    var b = band || {};
    var net = Number(b.netProfit) || 0;
    return '<article class="ld-band" aria-label="' + currency + ' profit">' +
      '<header><strong>' + currency + '</strong><span>' + (Number(b.orderCount) || 0) + ' orders</span></header>' +
      '<dl>' +
      '<div><dt>Gross Sales</dt><dd>' + esc(money(b.grossSales, currency)) + '</dd></div>' +
      '<div><dt>Costs &amp; Expenses</dt><dd>' + esc(money(b.costsAndExpenses, currency)) + '</dd></div>' +
      '<div class="ld-net' + (net < 0 ? " is-neg" : "") + '"><dt>Net Profit</dt><dd>' + esc(money(net, currency)) + '</dd></div>' +
      '</dl>' +
      (b.profitComplete === false ? '<p class="ld-foot">Some costs are still missing.</p>' : "") +
      '</article>';
  }

  function render(note) {
    var ngn = state.bands && state.bands.NGN;
    var cfa = state.bands && state.bands.CFA;
    root.innerHTML =
      '<section class="ld-card" aria-labelledby="ld-title">' +
      '<div class="ld-head">' +
      '<div><h2 id="ld-title">Sales &amp; accounting</h2>' +
      '<p class="ld-status" id="ld-status" role="status" aria-live="polite">' + statusLine() + '</p></div>' +
      '<a class="ld-sheet-btn" id="ld-open-sheet" target="_blank" rel="noopener noreferrer" href="' + esc(sheetLink("NGN") || "#") + '"' +
      (sheetLink("NGN") ? "" : " aria-disabled=\"true\" tabindex=\"-1\"") + '>Open Google Sheet</a>' +
      '</div>' +
      '</section>' +
      '<section class="ld-card" aria-labelledby="ld-expense-title">' +
      '<h3 id="ld-expense-title">Add expense</h3>' +
      '<p class="ld-help">Logged expenses go straight to the sheet as a row.</p>' +
      '<form id="ld-expense-form" class="ld-form" novalidate>' +
      '<label>Category<select name="category" required>' +
      CATEGORIES.map(function (c) { return '<option value="' + c + '">' + c + '</option>'; }).join("") +
      '</select></label>' +
      '<label>Currency<select name="currency" required><option value="NGN">NGN</option><option value="CFA">CFA</option></select></label>' +
      '<label>Amount spent<input name="amount" type="number" inputmode="decimal" min="1" step="any" placeholder="e.g. 700" required /></label>' +
      '<label>Optional note<input name="note" maxlength="300" placeholder="e.g. bike to Cotonou" /></label>' +
      '<button class="ld-primary" type="submit" id="ld-expense-submit">Add to Sheet</button>' +
      '</form>' +
      '<p class="ld-feedback" id="ld-expense-msg" role="status" aria-live="polite">' + (note ? esc(note) : "") + '</p>' +
      '</section>' +
      '<section class="ld-card" aria-labelledby="ld-bands-title">' +
      '<h3 id="ld-bands-title">Total profit</h3>' +
      '<div class="ld-bands">' + bandHTML(ngn, "NGN") + bandHTML(cfa, "CFA") + '</div>' +
      '</section>';
    bind();
  }

  function bind() {
    var form = document.getElementById("ld-expense-form");
    if (!form) return;
    form.addEventListener("submit", submitExpense);
  }

  async function submitExpense(event) {
    event.preventDefault();
    if (state.busy) return;
    var form = event.currentTarget;
    var msg = document.getElementById("ld-expense-msg");
    var btn = document.getElementById("ld-expense-submit");
    var data = {
      category: form.category.value,
      currency: form.currency.value,
      amount: form.amount.value,
      note: form.note.value,
    };
    if (!(Number(data.amount) > 0)) {
      if (msg) msg.textContent = "Enter an amount above zero.";
      return;
    }
    state.busy = true;
    if (btn) { btn.disabled = true; btn.textContent = "Adding…"; }
    try {
      var out = await call("/api/admin/accounting/ledger-expense", { method: "POST", body: JSON.stringify(data) });
      if (msg) msg.textContent = out.synced
        ? data.category + " expense added to the " + data.currency + " Ledger."
        : "Saved on this device. The sheet did not take it: " + (out.sheetError || "try again.");
      form.amount.value = "";
      form.note.value = "";
      await load(true);
    } catch (err) {
      if (msg) msg.textContent = err.message || "Could not add that expense.";
    } finally {
      state.busy = false;
      if (btn) { btn.disabled = false; btn.textContent = "Add to Sheet"; }
    }
  }

  async function load(keepNote) {
    try {
      var out = await call("/api/admin/accounting/profit-bands");
      state.bands = out.bands || null;
      state.sheets = out.sheets || {};
      render(keepNote ? (document.getElementById("ld-expense-msg") || {}).textContent : "");
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        root.innerHTML = '<section class="ld-card"><p class="ld-help">Sign in below to see your sales and profit.</p></section>';
        return;
      }
      root.innerHTML = '<section class="ld-card"><p class="ld-help">Totals are loading slowly. <button class="ld-link" type="button" id="ld-retry">Retry</button></p></section>';
      var retry = document.getElementById("ld-retry");
      if (retry) retry.onclick = function () { load(false); };
    }
  }

  async function start() {
    try {
      var session = await call("/api/admin/session");
      state.csrf = session.csrf || "";
    } catch (_) { state.csrf = ""; }
    load(false);
  }

  start();
})();
