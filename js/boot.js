/* JauraStore — CSP-safe first-paint bootstrap.
 *
 * The catalogue prefetch starts while the head is still parsing. Checkout's
 * initial payment choice and the standalone 404 translation are applied on
 * DOMContentLoaded, after their markup and the i18n bundle are available.
 * Keeping these small entry points external lets the storefront retain a
 * script-src policy without 'unsafe-inline'.
 */
(function () {
  "use strict";

  var script = document.currentScript;
  if (script && script.getAttribute("data-early-catalog") === "1") {
    try {
      window.__JA_CATALOG_FETCH__ = fetch("api/catalog", {
        credentials: "same-origin",
        cache: "default",
      }).catch(function () { return null; });
    } catch (e) { /* store.js retries the catalogue on its own */ }
  }

  function deviceLang() {
    var tags = [];
    if (typeof navigator !== "undefined") {
      if (navigator.languages && navigator.languages.length) tags = navigator.languages;
      else if (navigator.language) tags = [navigator.language];
      else if (navigator.userLanguage) tags = [navigator.userLanguage];
    }
    for (var i = 0; i < tags.length; i += 1) {
      var tag = String(tags[i] || "").toLowerCase().trim();
      if (!tag) continue;
      if (tag === "fr" || tag.indexOf("fr-") === 0) return "fr";
      if (tag === "en" || tag.indexOf("en-") === 0) return "en";
    }
    return "en";
  }

  function paintCheckoutDefault() {
    // This only chooses the initial payment card. Currency remains derived
    // independently when checkout totals are drawn.
    try {
      var q = new URLSearchParams(location.search).get("lang");
      var lang = (q === "fr" || q === "en") ? q : null;
      if (!lang) { try { lang = sessionStorage.getItem("jaura_lang"); } catch (e) {} }
      if (lang !== "fr" && lang !== "en") lang = deviceLang();
      var choice = lang === "fr" ? "benin_cfa" : "naira";
      var input = document.querySelector('[name="paymentMethod"][value="' + choice + '"]');
      if (input) input.checked = true;
    } catch (e) {}
  }

  function boot() {
    var page = document.body && document.body.dataset.page;
    if (page === "checkout") paintCheckoutDefault();
    if (page === "404" && window.I18N && typeof window.I18N.apply === "function") {
      try { window.I18N.apply(); } catch (e) {}
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
