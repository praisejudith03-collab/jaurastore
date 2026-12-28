/* JauraStore — public Deals: active catalogue bulk/percentage offers.
 *
 * This page intentionally has no campaign carousel, countdown, occasion
 * filter, gift rail, or seasonal decoration. The server supplies the live
 * scan; this file only presents it in the active shopper currency.
 */
(function () {
  "use strict";

  var state = { payload: null, loading: false, failed: false, products: [], catalogReady: false };

  function $(sel, root) { return (root || document).querySelector(sel); }
  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }
  function JAorNull() {
    if (window.JA) return window.JA;
    try { if (typeof JA !== "undefined" && JA) return JA; } catch (e) {}
    return null;
  }
  function productById(id) {
    var JA = JAorNull();
    if (!JA || !id) return null;
    try { return JA.product(id) || null; } catch (e) { return null; }
  }
  // First-paint snapshot (Round 7): the deals payload now carries each
  // row's public photo/price/stock fields, so a bulk row can paint on the
  // deals response alone instead of flashing the empty state while the
  // product catalogue is still landing. Once JA.product resolves, the
  // catalogue record (same fields, live) takes over on ja:catalog.
  function snapshotProductById(id) {
    var products = state.payload && Array.isArray(state.payload.products) ? state.payload.products : [];
    for (var i = 0; i < products.length; i += 1) {
      if (String(products[i] && products[i].id || "") === String(id || "")) return products[i];
    }
    return null;
  }
  function productUrl(product) {
    var JA = JAorNull();
    try { return JA && JA.productUrl ? JA.productUrl(product) : ("/products/" + encodeURIComponent(product.slug || product.id)); }
    catch (e) { return "shop.html"; }
  }
  function photoOf(product) {
    var JA = JAorNull();
    var src = product && (product.image || (product.images && product.images[0])) || "";
    if (!src) return "";
    try { return JA && JA.asset ? JA.asset(src) : src; } catch (e) { return src; }
  }
  function photoHTML(src, alt) {
    var JA = JAorNull();
    if (JA && JA.mediaHTML) {
      try { return JA.mediaHTML(src, { alt: alt || "", cls: "deal-photo" }); } catch (e) {}
    }
    return '<img src="' + esc(src) + '" alt="' + esc(alt || "") + '" loading="lazy" decoding="async" />';
  }
  function stockOf(product, variant, fromSnapshot) {
    var JA = JAorNull();
    var counted = 0;
    try { counted = JA && JA.stockFor ? Number(JA.stockFor(product, variant || "")) || 0 : 0; }
    catch (e) { counted = 0; }
    if (fromSnapshot) {
      // A raw snapshot has no normalised variant map: trust its explicit
      // availability/stock fields over the sentinel stockFor borrows.
      if (product && product.stock_available === false) return 0;
      var raw = Number(product && (product.stock_quantity != null ? product.stock_quantity : product.stock));
      if (Number.isFinite(raw) && (product.stock_quantity != null || product.stock != null)) {
        return variant ? counted : raw;
      }
      return counted;
    }
    // Variant rows are sold out on THEIR variant's count, not the whole
    // product's (a sold-out shade must not hide behind a stocked sibling).
    return counted;
  }
  function activeCurrency(product) {
    var JA = JAorNull();
    try { return JA && JA.displayCur ? JA.displayCur(product) : (JA && JA.currency ? JA.currency() : "NGN"); }
    catch (e) { return "NGN"; }
  }
  function priceText(product, variant) {
    var JA = JAorNull();
    var cur = activeCurrency(product);
    try {
      var value = JA && JA.priceOf ? Number(JA.priceOf(product, cur, variant || "")) : 0;
      // A CFA-native row cannot be converted until the live rate arrives.
      // Never turn that temporary state into a shopper-facing ₦0/CFA0.
      if (!(value > 0)) return JA && JA.priceOnRequest ? JA.priceOnRequest() : "Price on request";
      return JA && JA.money ? JA.money(value, cur) : String(value);
    } catch (e) { return ""; }
  }
  function savingText(product, percent, variant) {
    var JA = JAorNull();
    if (!JA) return "";
    var cur = activeCurrency(product);
    try {
      var price = Number(JA.priceOf(product, cur, variant || ""));
      var pct = Number(percent) || 0;
      if (!(price > 0) || !(pct > 0)) return "";
      var save = cur === "CFA" ? JA.roundCfa(price * pct / 100) : Math.round(price * pct / 100);
      return save > 0 ? "Save " + JA.money(save, cur) + " per piece" : "";
    } catch (e) { return ""; }
  }
  function text(key, fallback) {
    try {
      if (window.I18N && typeof window.I18N.t === "function") {
        var value = window.I18N.t(key);
        if (value && value !== key) return value;
      }
    } catch (e) {}
    return fallback;
  }

  function rowHTML(row) {
    var product = productById(row.id);
    var fromSnapshot = false;
    if (!product) { product = snapshotProductById(row.id); fromSnapshot = !!product; }
    if (!product) return "";
    var soldOut = stockOf(product, row.variant, fromSnapshot) <= 0;
    var photo = photoOf(product);
    var url = productUrl(product);
    var name = row.name || product.name || row.id;
    var variant = row.variant ? ' <em>· ' + esc(row.variant) + '</em>' : "";
    var label = row.label || row.autoLabel || ((row.minQty || row.qty) + "+ pcs → " + row.percent + "% off");
    var saving = savingText(product, row.percent, row.variant);
    var price = priceText(product, row.variant);
    return '' +
      '<article class="bulk-row' + (row.pinned ? " is-pinned" : "") + '" data-bulk-id="' + esc(row.id) + '">' +
        '<a class="bulk-row__media" href="' + esc(url) + '" aria-label="' + esc(name) + '">' +
          (photo ? photoHTML(photo, name) : "") +
          (row.pinned ? '<span class="bulk-row__pin">' + esc(text("deals.pinned", "Pinned")) + '</span>' : "") +
        '</a>' +
        '<div class="bulk-row__body">' +
          '<h3 class="bulk-row__name"><a href="' + esc(url) + '">' + esc(name) + '</a></h3>' +
          '<p class="bulk-row__tier">' + esc(label) + variant + '</p>' +
          (saving ? '<p class="bulk-row__save">' + esc(saving) + '</p>' : "") +
          '<div class="bulk-row__price"><span class="price"><span class="now">' + esc(price) + '</span></span></div>' +
        '</div>' +
        '<button type="button" class="add-mini bulk-row__add" data-add="' + esc(row.id) + '"' + (soldOut ? " disabled" : "") + '>' +
          (soldOut ? esc(text("card.oos", "Out of stock")) : esc(text("card.add", "Add to Cart"))) +
        '</button>' +
      '</article>';
  }

  function paintAll() {
    var host = $("[data-deals-bulk]");
    if (!host) return;
    var payload = state.payload || {};
    var bulk = payload.bulk || {};
    var items = Array.isArray(bulk.items) ? bulk.items : [];
    host.hidden = false;
    if (state.failed) {
      host.innerHTML = '<div class="deals-empty-card"><p class="kicker">Deals</p><h2 class="serif-title">Discounts are unavailable right now.</h2><p>Please try again in a moment, or browse the full collection.</p><a class="btn" href="shop.html">Browse All Products</a></div>';
      return;
    }
    if (!items.length) {
      var empty = payload.empty || {};
      host.innerHTML = '<div class="deals-empty-card"><p class="kicker">' + esc(empty.title || "No active discounts") + '</p><h2 class="serif-title">No active discounts right now.</h2><p>' + esc(empty.message || "Thank you for shopping with us — no active discounts right now") + '</p><a class="btn" href="' + esc(empty.ctaHref || "shop.html") + '">' + esc(empty.ctaLabel || "Browse All Products") + '</a></div>';
      return;
    }
    var rows = items.map(rowHTML).filter(Boolean).join("");
    if (!rows) {
      if (!state.catalogReady) {
        // Live offers exist but neither the catalogue nor the payload
        // snapshot has landed yet: hold a quiet loading card instead of
        // flashing the "no discounts" empty state at the shopper. The
        // ja:catalog repaint (or the payload snapshot) fills it in.
        host.innerHTML = '<div class="deals-empty-card" aria-busy="true"><h2 class="serif-title">Loading deals…</h2><p>Your bulk discounts are on their way.</p></div>';
        return;
      }
      host.innerHTML = '<div class="deals-empty-card"><h2 class="serif-title">No active discounts right now.</h2><a class="btn" href="shop.html">Browse All Products</a></div>';
      return;
    }
    host.innerHTML = '' +
      '<div class="deals-bulk__head">' +
        '<div><p class="kicker">Automatic catalogue scan</p><h2 class="serif-title">' + esc(bulk.heading || "Bulk Discounts") + '</h2></div>' +
        '<span class="deals-bulk__count">Live offers</span>' +
      '</div>' +
      '<div class="deals-bulk__list">' + rows + '</div>';
  }

  function loadProducts() {
    var JA = JAorNull();
    try { state.products = JA && JA.products ? JA.products() : []; }
    catch (e) { state.products = []; }
  }

  function load() {
    if (state.loading) return;
    state.loading = true;
    loadProducts();
    fetch("api/deals", { credentials: "same-origin", cache: "no-store" })
      .then(function (res) { return res.json(); })
      .then(function (payload) {
        state.payload = payload && payload.ok !== false ? payload : null;
        state.failed = !state.payload;
      })
      .catch(function () { state.payload = null; state.failed = true; })
      .then(function () {
        state.loading = false;
        loadProducts();
        paintAll();
      });
  }

  function bind() {
    document.addEventListener("ja:currency", paintAll);
    document.addEventListener("ja:lang", paintAll);
    // The FX rate and other live settings can arrive after the first Deals
    // paint. Recompute from the product variant in that case as well; the
    // generic price repaint does not know this page's variant rows.
    document.addEventListener("ja:site", paintAll);
    document.addEventListener("ja:rerender", paintAll);
    document.addEventListener("ja:catalog", function () { state.catalogReady = true; loadProducts(); paintAll(); });
    var JA = JAorNull();
    if (JA && JA.ready && typeof JA.ready.then === "function") {
      JA.ready.then(function () { state.catalogReady = true; paintAll(); }).catch(function () {});
    }
  }

  function boot() {
    if ((document.body && document.body.dataset.page) !== "deals") return;
    bind();
    load();
  }

  window.JA_DEALS = { reload: load, paint: paintAll };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
