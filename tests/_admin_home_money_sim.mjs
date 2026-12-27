// Admin Home + Money simulation (Node VM, no browser dependency).
//
// Owner directive 2026-12-27 retired the five "needs attention" boxes and put
// two pages in their place:
//
//   Home  - today's sales, net profit, new orders and orders to deliver, in
//           N naira and F CFA side by side, plus the one warning that matters:
//           how many orders (and how much money) are waiting for a supplier
//           cost and are therefore NOT in net profit yet.
//   Money - sales, supplier cost, expenses and net profit per currency for
//           Today / Week / Month / Year, a "waiting for a cost" fixer, the
//           expense list, and the retired batches in Archive only.
//
// This boots the REAL js/store.js + js/admin.js and drives those two pages
// against canned server answers, so a regression in the wiring (a renamed id,
// a card reading the wrong key, a currency added together) fails here instead
// of on the owner's phone.
//
// Run with:  node tests/_admin_home_money_sim.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const storeSrc = readFileSync(path.join(root, "js", "store.js"), "utf8");
const adminSrc = readFileSync(path.join(root, "js", "admin.js"), "utf8");

let failures = 0;
function check(name, ok, detail = "") {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  ->  " + detail : ""));
  if (!ok) failures++;
}

// ------------------------------------------------------------- fake DOM
function mk(tag) {
  return {
    tagName: String(tag || "div").toUpperCase(),
    dataset: {}, style: {}, hidden: false, innerHTML: "", textContent: "", value: "",
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      toggle(c, on) { if (on === false) this._set.delete(c); else this._set.add(c); },
      contains(c) { return this._set.has(c); },
    },
    setAttribute(k, v) { this[k] = String(v); },
    getAttribute(k) { return this[k] == null ? "" : String(this[k]); },
    removeAttribute(k) { delete this[k]; },
    addEventListener() {}, removeEventListener() {}, appendChild() {}, append() {},
    remove() {}, focus() {}, click() { if (typeof this.onclick === "function") this.onclick(); },
    closest() { return null; },
    // Enough of the sheet to drive it: `#id` and `.class` lookups resolve to
    // one shared stub per key, exactly like a single rendered sheet would.
    querySelector(sel) {
      const s = String(sel);
      const id = /^#([\w-]+)$/.exec(s);
      if (id) return element("q:" + id[1]);
      const cls = /^\.([\w-]+)$/.exec(s);
      if (cls) return element("c:" + cls[1]);
      const named = /^\[name="([\w-]+)"\]$/.exec(s);
      if (named) return element("n:" + named[1]);
      return null;
    },
    querySelectorAll() { return []; },
  };
}

const registry = new Map();
const cards = new Map();
const toasts = [];
const calls = [];

function element(id) {
  if (!registry.has(id)) registry.set(id, mk("div"));
  return registry.get(id);
}
function card(key) {
  if (!cards.has(key)) cards.set(key, mk("article"));
  return cards.get(key);
}

const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, AbortSignal,
  Date, Math, JSON, Number, String, Array, Object, Boolean, Set, Map, Promise, RegExp,
  encodeURIComponent, decodeURIComponent, URL, URLSearchParams, FormData: class {},
  CustomEvent: class { constructor(t, i) { this.type = t; this.detail = (i || {}).detail; } },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  navigator: { onLine: true, language: "en" },
  location: {
    href: "https://jaurastore.com.ng/admin", origin: "https://jaurastore.com.ng",
    protocol: "https:", host: "jaurastore.com.ng", pathname: "/admin",
    search: "", hash: "",
  },
  history: { replaceState() {} },
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  // The storefront boots its catalogue from api/catalog; answer the shapes it
  // expects so no background reload rejects while the admin pages are driven.
  fetch: (url) => {
    const u = String(url || "");
    if (u.includes("api/catalog")) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, products: [], meta: {} }) });
    }
    if (u.includes("api/realtime-config")) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ enabled: false }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, site: { cfaRate: 0.44 } }) });
  },
  alert() {}, confirm() { return true; }, prompt() { return ""; },
};

sandbox.document = {
  readyState: "loading",
  body: Object.assign(mk("body"), { dataset: { page: "admin" }, classList: mk("body").classList }),
  documentElement: mk("html"),
  head: { querySelector: () => null, appendChild() {} },
  addEventListener() {}, dispatchEvent: () => true,
  querySelector: (sel) => {
    const s = String(sel);
    const cardMatch = /^#home-cards \[data-card="([\w]+)"\]$/.exec(s);
    if (cardMatch) return card(cardMatch[1]);
    if (s === "#home-cards") return element("home-cards");
    if (s === "#home-note") return element("home-note");
    if (s === "#home-sheets") return element("home-sheets");
    if (s === "#money-body") return element("money-body");
    if (s === "#money-archive") return element("money-archive");
    const m = /^#([\w-]+)$/.exec(s);
    return m ? element(m[1]) : null;
  },
  querySelectorAll: () => [],
  getElementById: (id) => element(id),
  createElement: (t) => mk(t),
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.addEventListener = () => {};
sandbox.removeEventListener = () => {};
sandbox.dispatchEvent = () => true;
sandbox.I18N = { t: (k) => k, apply() {}, lang: () => "en" };

// -------------------------------------------------------- canned answers
const HOME = {
  ok: true,
  home: {
    date: "2026-12-27",
    sales: { NGN: 45000, CFA: 30000 },
    profit: { NGN: 12000, CFA: 4000 },
    profitComplete: { NGN: false, CFA: true },
    newOrders: 3,
    toDeliver: 2,
    confirmedToday: 2,
    costNeeded: { orders: 1, sales: { NGN: 20000, CFA: 0 } },
  },
  sheets: { connected: false, autoSync: true, lastSync: { ok: false, detail: "not configured" } },
};

const MONEY = {
  ok: true,
  money: {
    period: "month", periodLabel: "This month",
    periodStart: "2026-12-01", periodEnd: "2026-12-31",
    currencies: {
      NGN: {
        currency: "NGN", sales: 120000, refunds: 5000, supplierCost: 60000,
        expenses: 8000, deliveryCost: 2500, deliveryCollected: 3000,
        netProfit: 47000, profitComplete: false, orderCount: 6,
        costNeeded: { orders: 1, sales: 20000, products: [] },
        costEstimated: { orders: 0, sales: 0 },
        refundDue: 0,
      },
      CFA: {
        currency: "CFA", sales: 300000, refunds: 0, supplierCost: 150000,
        expenses: 20000, deliveryCost: 0, deliveryCollected: 0,
        netProfit: 130000, profitComplete: true, orderCount: 3,
        costNeeded: { orders: 0, sales: 0, products: [] },
        costEstimated: { orders: 0, sales: 0 },
        refundDue: 0,
      },
    },
    costNeeded: {
      orders: 1,
      sales: { NGN: 20000, CFA: 0 },
      products: [{ productId: "wix-001", name: "10000 mah power bank", variant: "",
                   orders: 1, qty: 1, sales: { NGN: 20000, CFA: 0 }, suggested: 5500 }],
    },
    expenseTypes: ["transport", "data", "ads", "other"],
    expenseLabels: { transport: "Transport", data: "Data / airtime", ads: "Ads", other: "Other" },
  },
  expenses: [
    { id: "EXP-1", kind: "transport", currency: "NGN", amount: 2000,
      note: "bike to Cotonou", at: "2026-12-26" },
  ],
  sheets: { connected: true, autoSync: true, lastSync: { ok: true, at: "2026-12-27T09:15:00Z" } },
};

const ARCHIVE = {
  ok: true,
  archive: {
    currencies: {
      NGN: { sales: 500000, supplierCost: 300000, transport: 20000, custom: 0, fees: 0, batches: 3 },
      CFA: { sales: 0, supplierCost: 0, transport: 0, custom: 0, fees: 0, batches: 0 },
    },
    legacyExpenses: 4,
    note: "Retired batches and buying trips are kept for reference only.",
  },
};

sandbox.JA_NET = {
  api: (p, opts) => {
    const url = String(p);
    calls.push({ url, opts: opts || {} });
    if (url.startsWith("api/admin/home")) return Promise.resolve(HOME);
    if (url.startsWith("api/admin/money/archive")) return Promise.resolve(ARCHIVE);
    if (url.startsWith("api/admin/money/expenses")) return Promise.resolve({ ok: true });
    if (url.startsWith("api/admin/money")) return Promise.resolve(MONEY);
    if (url.startsWith("api/admin/orders/manual")) return Promise.resolve({ ok: true, id: "JA-900001" });
    return Promise.resolve({ ok: true });
  },
};

vm.createContext(sandbox);
vm.runInContext(storeSrc, sandbox, { filename: "js/store.js" });
vm.runInContext(adminSrc, sandbox, { filename: "js/admin.js" });
vm.runInContext(`
  JA.toast = (m) => { globalThis.__toasts.push(String(m)); };
  JA.success = (m) => { globalThis.__toasts.push("ok:" + String(m)); };
  JA.error = (m) => { globalThis.__toasts.push("err:" + String(m)); };
  JA.products = () => [
    { id: "wix-001", name: "10000 mah power bank", priceNgn: 10000, priceCfa: 7500 },
    { id: "wix-003", name: "10in1 RAF sandwich maker", priceNgn: 69850, priceCfa: 28500 },
  ];
`, sandbox);
sandbox.__toasts = toasts;

// ------------------------------------------------ 1. the dock is Home-first
const dock = vm.runInContext("ADMIN_DOCK_TABS", sandbox);
check("the dock carries Home, Orders, Products and Money",
  Array.isArray(dock) && dock.join(",") === "home,orders,products,money", String(dock));
check("the first dock tab is Home",
  vm.runInContext("TAB_TITLES[ADMIN_DOCK_TABS[0]]", sandbox) === "Home");
check("Money is in the dock and titled Money",
  vm.runInContext("TAB_TITLES.money", sandbox) === "Money");
check("the retired dashboard waves live behind More",
  vm.runInContext("ADMIN_MORE_TABS.indexOf('analytics') >= 0", sandbox));

// ------------------------------------------------------------ 2. the Home
// The labels are HTML-escaped in the template and render as plain text.
const homeHTML = vm.runInContext("homePanel()", sandbox).replace(/&#39;/g, "'");
["Today's sales", "Net profit", "New orders", "To deliver"].forEach((label) => {
  check(`Home paints the "${label}" card`, homeHTML.includes(label));
});
check("Home offers the Add order button (voice / WhatsApp)",
  homeHTML.includes("data-open-add-order") && homeHTML.includes("Add order"));
check("Home no longer contains the needs-attention boxes",
  !homeHTML.includes("needs-attention") && !homeHTML.includes("needs-bars"));

await vm.runInContext("fillHome()", sandbox);
const salesCard = card("sales").innerHTML;
const profitCard = card("profit").innerHTML;
const waitingNote = element("home-note").innerHTML;
check("today's sales show N naira and F CFA side by side, never added",
  salesCard.includes("₦ 45,000") && salesCard.includes("F CFA 30,000"), salesCard);
check("net profit shows its own per-currency figures",
  profitCard.includes("₦ 12,000") && profitCard.includes("F CFA 4,000"), profitCard);
check("an incomplete profit says so instead of pretending",
  profitCard.toLowerCase().includes("not final"), profitCard);
check("new orders and orders to deliver are counts",
  card("newOrders").innerHTML.includes("3") && card("toDeliver").innerHTML.includes("2"));
check("Home names the orders and money waiting for a supplier cost",
  waitingNote.includes("1 order(s)") && waitingNote.includes("₦ 20,000"),
  waitingNote);
check("the waiting note sends the owner to Money",
  waitingNote.includes('data-tab="money"'));
const waitingButtons = [];
const noteEl = element("home-note");
noteEl.querySelectorAll = (sel) => {
  if (sel !== "[data-tab]") return [];
  const found = [];
  const re = /data-tab="([\w]+)"/g;
  let m;
  while ((m = re.exec(noteEl.innerHTML))) {
    const b = mk("button");
    b.dataset.tab = m[1];
    waitingButtons.push(b);
    found.push(b);
  }
  return [...new Set(found)];
};
await vm.runInContext("fillHome()", sandbox);
check("the waiting note's jump to Money is actually clickable",
  waitingButtons.length > 0 && typeof waitingButtons[0].onclick === "function",
  `${waitingButtons.length} button(s)`);
check("the Sheets line reports the real connection state",
  element("home-sheets").innerHTML.toLowerCase().includes("not connected"),
  element("home-sheets").innerHTML);

// ----------------------------------------------------------- 3. the Money
const moneyHTML = vm.runInContext("moneyPanel()", sandbox);
["Today", "Week", "Month", "Year"].forEach((label) => {
  check(`Money has a ${label} period`, moneyHTML.includes(`>${label}<`));
});

await vm.runInContext("fillMoney('month')", sandbox);
const body = element("money-body").innerHTML;
check("Money asks for the chosen period",
  calls.some((c) => c.url === "api/admin/money?period=month"), JSON.stringify(calls.slice(0, 4)));
["Naira", "F CFA", "Sales", "Supplier cost", "Expenses", "Net profit"].forEach((word) => {
  check(`Money paints "${word}"`, body.includes(word));
});
check("each currency keeps its own net profit",
  body.includes("₦ 47,000") && body.includes("F CFA 130,000"));
check("refunds appear as money that left the shop",
  body.includes("Refunds returned") && body.includes("−₦ 5,000"), "refund row missing");
check("the waiting card shows the count, the money and a per-product fixer",
  body.includes("Waiting for a supplier cost")
  && body.includes("1 order(s)") && body.includes("data-save-cost=\"wix-001\""),
  body.includes("Waiting for a supplier cost") ? "amount/button missing" : "card missing");
check("the fixer suggests the estimate it already knows",
  body.includes('placeholder="e.g. 5500"'));
check("an expense is listed with its own currency and edit/delete controls",
  body.includes("Transport") && body.includes("₦ 2,000")
  && body.includes("data-edit-expense=\"EXP-1\"") && body.includes("data-del-expense=\"EXP-1\""));
check("expenses can be added from Money",
  body.includes("data-open-add-expense") && moneyHTML.includes("Add expense"));
check("the archive is loaded from its own endpoint",
  calls.some((c) => c.url === "api/admin/money/archive"), JSON.stringify(calls.map((c) => c.url)));
await new Promise((r) => setTimeout(r, 20));
const archiveHTML = element("money-archive").innerHTML;
check("retired batches are shown in Archive only, with their note",
  archiveHTML.includes("3 batch(es)") && archiveHTML.toLowerCase().includes("reference only"),
  archiveHTML);
check("Money reports the Sheets connection too",
  body.includes("Google Sheets connected"));

// ------------------------------------------------- 4. the add-order sheet
vm.runInContext("openAddOrder()", sandbox);
const sheetBody = vm.runInContext(
  "document.getElementById('money-sheet').querySelector('.mn-sheet-body').innerHTML", sandbox);
const sheetTitle = vm.runInContext(
  "document.getElementById('money-sheet').querySelector('#money-sheet-title').textContent", sandbox);
check("the sheet is titled for what it does",
  sheetTitle === "Add order", String(sheetTitle));
check("the Add order sheet offers WhatsApp and voice channels",
  sheetBody.includes("whatsapp") && sheetBody.includes("voice"));
check("the Add order sheet can save as pending or confirmed",
  sheetBody.includes("Save as pending") && sheetBody.includes("Save &amp; confirm"));
check("the Add order sheet takes items, quantity, price and delivery fee",
  sheetBody.includes("manual-product") && sheetBody.includes("manual-qty")
  && sheetBody.includes("deliveryFee"));

// ------------------------------------------------------ 5. expense sheet
vm.runInContext("openAddExpense()", sandbox);
const expenseSheet = vm.runInContext(
  "document.getElementById('money-sheet').querySelector('.mn-sheet-body').innerHTML", sandbox);
check("the Add expense sheet asks for type, currency, amount and date",
  expenseSheet.includes('name="type"') && expenseSheet.includes('name="currency"')
  && expenseSheet.includes('name="amount"') && expenseSheet.includes('name="date"'));
check("the expense types come from the server",
  expenseSheet.includes("Transport") && expenseSheet.includes("Data / airtime")
  && expenseSheet.includes("Ads") && expenseSheet.includes("Other"));

console.log(failures
  ? `\n${failures} admin Home/Money check(s) FAILED`
  : "\nall admin Home/Money checks passed");
process.exit(failures ? 1 : 0);
