/* J Aura Store — shared commerce layer. Images and brand assets are used as-is. */
const JA = (() => {
    const KEYS = {
    cart: "jaura_cart",
    currency: "jaura_currency",
    // Per-VISIT marker: the shopper tapped the ₦ / CFA pill themselves.
    // Without it an English page load always opens in Naira (see currency()).
    currencyManual: "jaura_currency_manual",
    custom: "jaura_custom_products",
    deleted: "jaura_deleted",
    settings: "jaura_settings",
    orders: "jaura_orders",
    session: "jaura_admin",
    fx: "jaura_fx",
    wish: "jaura_wish",
    customer: "jaura_customer",
    stats: "jaura_stats",
    cats: "jaura_categories",
    reviews: "jaura_reviews",
    pending: "jaura_pending_products",
    events: "jaura_pending_events",
    waCountry: "jaura_wa_country",
    catalogCache: "jaura_catalog_cache",
  };

  /* --------------------------------------------------- catalogue cache (speed)
   * Tapping a product used to wait on a full api/catalog roundtrip before the
   * page could paint - a second or more on a slow mobile network, and a blank
   * screen the whole time. The last good catalogue is therefore persisted in
   * localStorage and used for the FIRST paint on every page, while a fresh
   * copy is fetched in the background and swapped in when it lands.
   *
   * The cache is a render accelerator, never a source of truth: the server
   * answer always wins, and stock / prices are re-validated server-side at
   * checkout regardless of what the browser held.
   */
  const CATALOG_CACHE_TTL = 10 * 60 * 1000;      // 10 minutes

  function readCatalogCache() {
    try {
      const raw = localStorage.getItem(KEYS.catalogCache);
      if (!raw) return null;
      const box = JSON.parse(raw);
      if (!box || !Array.isArray(box.products) || !box.products.length) return null;
      if (box.view !== catalogView()) return null;
      return box;
    } catch (e) { return null; }
  }

  function writeCatalogCache(products, meta) {
    try {
      localStorage.setItem(KEYS.catalogCache, JSON.stringify({
        at: Date.now(), view: catalogView(), products, meta: meta || {},
      }));
    } catch (e) { /* quota: the cache is optional */ }
  }

  function catalogView() {
    return (document.body && document.body.dataset.page) === "admin" ? "admin" : "public";
  }

  function catalogCacheFresh(box) {
    return !!(box && (Date.now() - Number(box.at || 0)) < CATALOG_CACHE_TTL);
  }

  /** Throw away the persisted catalogue so the next load must hit the server.
   *
   * Tapping ₦ / CFA is a full re-read of the shop, not a re-format of what
   * the device happens to be holding: the cached box could be a partial or
   * stale answer (a page opened mid-deploy, a phone that loaded the shop on a
   * flaky connection, an old box written before rows were published), and the
   * currency toggle repainted straight from it - which is how switching to
   * CFA could drop the grid from the full catalogue to a short list. The
   * box is dropped here and loadSeed(true) refetches every active, published
   * row from the database before the repaint. */
  function invalidateCatalogCache() {
    try { localStorage.removeItem(KEYS.catalogCache); } catch (e) { /* private mode */ }
  }

  const FALLBACK = {
    "nav.home": "Home",
    "nav.shop": "Shop",
    "nav.shopAll": "All Products",
    "nav.allProducts": "All Products",
    "nav.categories": "Categories",
    "nav.faq": "FAQ",
    "nav.vision": "Vision",
    "nav.contact": "Contact",
    "nav.checkout": "Checkout",
    "nav.checkoutForm": "Checkout Form",
    "nav.bag": "Bag",
    "nav.pay": "Send payment receipt",
    "nav.search": "Search",
    "nav.cart": "Cart",
    "nav.menu": "Menu",
    "nav.close": "Close",
    "nav.delivery": "Delivery",
    "nav.care": "Customer Care",
    "nav.accountSettings": "Account Settings",
    "nav.wishlist": "MY WISHLIST",
    "nav.account": "MY ACCOUNT",
    "search.placeholder": "Search...",
    "search.hint": "Type a name, category or keyword",
    "search.all": "All",
    "search.type": "Type a name or category",
    "search.browse": "Browse all products →",
    "card.add": "Add to cart",
    "card.oos": "Out of stock",
    "badge.sale": "Sale",
    "badge.new": "New",
    "badge.bestseller": "Bestseller",
    "home.bestSellers": "Best Sellers",
    "cart.empty": "Your cart is empty.",
    "lang.group": "Language",
    "footer.client": "Client Relations",
    "footer.phone": "Phone",
    "footer.email": "Email",
    "footer.waHelp": "Our team is ready to assist you on WhatsApp for a smooth shopping experience.",
    "footer.contactUs": "Contact Us",
    "footer.follow": "Follow us",
    "footer.blurb": "Premium fashion, beauty and lifestyle essentials. Wholesale luxury for West Africa.",
    "footer.visit": "Visit & deliver",
    "promo.welcome": "Welcome to JauraStore",
    "promo.reduced": "Prices have been reduced",
    "promo.referral": "Order above ₦20,000 (8,800 CFA) and get your personal referral code — share it and your friends enjoy a discount at checkout.",
    "promo.shop": "Shop now",
    "promo.kicker": "Everything you love, all in one store",
    "conv.banner": "Benin 🇧🇯 customers: place your order now and we deliver in the next batch",
    "ck.bjMin": "Benin deliveries: minimum order 5,000 CFA (about 12,000 naira).",
    "bulk.label": "Bulk discount",
    "cart.bulkApplied": "Bulk discount applied — {p}% off this item.",
    // The store-wide Flash Sale is NOT a bulk discount: it is one scheduled
    // percentage off everything, and it is always labelled as such so the
    // shopper never confuses the two.
    "flash.badge": "Store-Wide Sale",
    "flash.off": "off",
    "flash.label": "Store-Wide Sale · {p}% off",
    "cart.flashApplied": "Store-Wide Sale applied — {p}% off everything.",
    // Storefront status copy. These defaults are the ENGLISH strings the cart
    // contract (and the server) already use, so the bundle reads correctly when
    // I18N has not loaded; in French they come from js/i18n.js.
    "cart.oos": "Out of Stock",
    "cart.quantityUnavailable": "The requested quantity is not available",
    "cart.verifyFailed": "This item is temporarily unavailable. Please try again.",
    "store.paused": "The store is temporarily paused. Please chat with us on WhatsApp.",
  };

  const tx = (key, vars) => {
    try {
      if (window.I18N && typeof window.I18N.t === "function") {
        const s = window.I18N.t(key, vars);
        if (s && s !== key) return s;
      }
    } catch (e) {}
    let s = FALLBACK[key] || "";
    if (!s) {
      const tail = String(key || "").split(".").pop();
      s = tail.replace(/([A-Z])/g, " $1").replace(/[-_]/g, " ").replace(/^\w/, (c) => c.toUpperCase()).trim();
    }
    if (vars) {
      Object.keys(vars).forEach((k) => {
        s = s.split("{" + k + "}").join(String(vars[k]));
      });
    }
    return s;
  };

  // Category labels are read from the live category rows. A French shopper
  // uses the row's nameFr when the database provides it; no category is
  // invented by this bundle.
  // Static fallbacks only. The live values come from GET /api/site (whose
  // source of truth is the Supabase site_settings row) - this is never a
  // runtime source of truth, and the legacy bankCfa/bankNgn free-text flow
  // has been removed (bank_name/account_number/account_name drive checkout).
  const DEFAULT_SETTINGS = {
    storeName: "J Aura Store",
    whatsapp: "22968953110",
    // Canonical shop lines. They are pinned here as an offline-safe fallback
    // and pinned again by /api/site so a stale saved setting cannot break chat.
    whatsapp_number_ng: "2349161670236",
    whatsapp_number_bj: "22968953110",
    phoneBj: "+229 68 95 31 10",
    phoneNg: "+234 916 167 0236",
    email: "jaurastore@gmail.com",
    tiktok: "https://www.tiktok.com/@j_aura_store",
    // Payment details are never defaulted here: they come from GET /api/site
    // (Supabase site_settings). A hardcoded fallback would ship a live account
    // number in the bundle and would still show if the row were misconfigured.
    bank_name: "",
    account_number: "",
    account_name: "",
    contact_email: "jaurastore@gmail.com",
    contact_phone: "+229 68 95 31 10",
    hero_banner_title: "",
    hero_banner_subtitle: "",
    site_logo_url: "",
    // Owner-editable social addresses (Admin -> Settings -> Social media
    // links). Blank means "use the shipped default for that platform"; the
    // live Supabase row always wins over this offline fallback.
    social_whatsapp_url: "",
    social_instagram_url: "",
    social_tiktok_url: "",
    social_facebook_url: "",
    shippingNote: "",
    logoUrl: "",
    shopBannerUrl: "",
    // Customer-care data is delivered on GET /api/site. Keeping the complete
    // object in the offline cache lets the footer and contact page remain
    // useful during a short connection loss, while the server row always wins
    // when it is available.
    customer_care: {
      phone_primary: "+229 68 95 31 10",
      phone_secondary: "+234 916 167 0236",
      whatsapp: "",
      email: "jaurastore@gmail.com",
      business_contact_info: "Lagos, Nigeria\nCotonou, Benin Republic",
      support_hours: "Monday – Saturday, 9am – 6pm",
      support_details: "Our customer care team is ready to help with orders, delivery and payments.",
    },
  };

  let seed = [];
  let ready = null;
  // True only after a LIVE /api/catalog answer was applied. Until then the
  // PDP shows a neutral "checking" state instead of stock from bundled rows.
  let liveCatalogApplied = false;
  // NO exchange-rate literal lives in this bundle. The live, admin-set rate
  // arrives on GET /api/site (cfaRate) and is cached under KEYS.fx, so an
  // offline repaint reuses the last rate the server confirmed - never a
  // number baked into the code.
  let fx = null;

  const read = (k, fallback) => {
    try {
      const raw = localStorage.getItem(k);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  };
  const write = (k, v) => localStorage.setItem(k, JSON.stringify(v));

  // Build the contact address at runtime (split + join) so an email-obfuscation
  // middlebox can never rewrite it to "[email protected]" in the footer. The
  // mailto href uses the same rebuilt string, so tapping it still opens the
  // mail app with the address pre-filled.
  const emailText = () => {
    const e = String(settings().email || DEFAULT_SETTINGS.email || "").trim();
    const at = e.indexOf("@");
    if (at < 1) return ["jaurastore", String.fromCharCode(64), "gmail.com"].join("");
    const user = e.slice(0, at);
    const domain = e.slice(at + 1);
    return [user, domain].join(String.fromCharCode(64));
  };

  /* ------------------------------------------------------- customer care
   * Customer-facing details live in the Admin's dedicated Customer care &
   * contact panel. They are returned as one `customer_care` document on
   * GET /api/site, so a save can repaint every public page without a deploy.
   * The simple data attributes below deliberately cover the footer, contact
   * page, policy links and FAQ summary rather than leaving a second hardcoded
   * phone/email behind somewhere in the storefront. */
  const CUSTOMER_CARE_DEFAULTS = {
    phone_primary: "+229 68 95 31 10",
    phone_secondary: "+234 916 167 0236",
    whatsapp: "",
    email: "jaurastore@gmail.com",
    business_contact_info: "Lagos, Nigeria\nCotonou, Benin Republic",
    support_hours: "Monday – Saturday, 9am – 6pm",
    support_details: "Our customer care team is ready to help with orders, delivery and payments.",
  };
  function care() {
    const cached = (() => { try { return read(KEYS.settings, {}).customer_care || {}; } catch (e) { return {}; } })();
    const live = (_siteConfig && _siteConfig.customer_care && typeof _siteConfig.customer_care === "object")
      ? _siteConfig.customer_care : {};
    return { ...CUSTOMER_CARE_DEFAULTS, ...cached, ...live };
  }

  /* The shipped care defaults are written in English because the admin panel
   * shows them to the owner that way. A French shopper must not read them, so
   * the three default SENTENCES have a French twin here. Only the shipped
   * default is swapped: the moment the owner types his own hours or support
   * line, that text is displayed exactly as he wrote it (and the phrase sweep
   * may still translate it if the wording is one it knows). */
  const CARE_DEFAULTS_FR = {
    support_hours: "Lundi – samedi, 9h – 18h",
    support_details: "Notre service client est à votre écoute pour les commandes, la livraison et les paiements.",
    business_contact_info: "Lagos, Nigéria\nCotonou, République du Bénin",
  };
  function careText(key, value) {
    const text = String(value == null ? "" : value);
    const isDefault = !text.trim() || text.trim() === String(CUSTOMER_CARE_DEFAULTS[key] || "").trim();
    const fr = String((typeof currentLang === "function" ? currentLang() : "en") || "en")
      .toLowerCase().indexOf("fr") === 0;
    if (fr && isDefault && CARE_DEFAULTS_FR[key]) return CARE_DEFAULTS_FR[key];
    return text || String(CUSTOMER_CARE_DEFAULTS[key] || "");
  }
  function carePhones() {
    const c = care();
    return [c.phone_primary, c.phone_secondary].map((v) => String(v || "").trim()).filter(Boolean);
  }
  function carePhoneHref(phone) {
    const value = String(phone || "").trim();
    return "tel:" + value.replace(/[^+0-9]/g, "");
  }
  function carePhonesHTML() {
    return carePhones().map((phone) => `<a href="${escape(carePhoneHref(phone))}">${escape(phone)}</a>`).join("<br>");
  }
  function careBusinessHTML() {
    return escape(careText("business_contact_info", care().business_contact_info)).replace(/\n/g, "<br>");
  }
  function careSummary() {
    const c = care();
    const phone = carePhones().join(" / ");
    return [c.whatsapp ? "WhatsApp " + c.whatsapp : "WhatsApp", phone && "Phone " + phone,
      c.email, careText("business_contact_info", c.business_contact_info).replace(/\n+/g, ", ")]
      .filter(Boolean).join(" · ");
  }
  function careWhatsAppHref() {
    const raw = String(care().whatsapp || "").trim();
    if (raw) {
      const safe = normalizeSocialUrl(raw, "whatsapp");
      if (safe) return safe;
    }
    return waInquiryUrl();
  }
  function applyCustomerCare() {
    const c = care();
    document.querySelectorAll("[data-care-phones]").forEach((el) => { el.innerHTML = carePhonesHTML(); });
    document.querySelectorAll("[data-care-email]").forEach((el) => {
      el.textContent = c.email || "";
      el.setAttribute("href", "mailto:" + String(c.email || "").trim());
    });
    document.querySelectorAll("[data-care-business]").forEach((el) => { el.innerHTML = careBusinessHTML(); });
    document.querySelectorAll("[data-care-hours]").forEach((el) => { el.textContent = careText("support_hours", c.support_hours); });
    document.querySelectorAll("[data-care-support]").forEach((el) => { el.textContent = careText("support_details", c.support_details); });
    document.querySelectorAll("[data-care-summary]").forEach((el) => { el.textContent = careSummary(); });
    document.querySelectorAll("[data-care-whatsapp]").forEach((el) => { el.setAttribute("href", careWhatsAppHref()); });
  }

  // The live site settings (loaded from GET /api/site, Supabase-backed) are
  // the source of truth; any localStorage copy is only an offline cache for
  // painting, never something a second device or a redeploy can depend on.
  const settings = () => {
    const s = { ...DEFAULT_SETTINGS, ...read(KEYS.settings, {}), ..._siteConfig };
    // Always the live admin rate (or the last server-confirmed cached one) -
    // a stale `rate` saved in the offline cache is never trusted.
    s.rate = currentRate();
    return s;
  };
  const saveSettings = (s) => write(KEYS.settings, { ...settings(), ...s });

  /* ------------------------------------------------- WhatsApp: two markets
   * The shop answers on two lines, one per market, and every customer-facing
   * WhatsApp button routes to the right one:
   *
   *   Nigeria           -> canonical whatsapp_number_ng
   *   Benin  /  Togo    -> canonical whatsapp_number_bj
   *
   * The chosen market is remembered (localStorage) so the floating button,
   * the footer button and the checkout fare buttons all agree. It is set
   * from the checkout Country field, from an explicit toggle, and - only as
   * a first guess - from the visitor's IP country.
   */
  const WA_NG = "nigeria";
  const WA_BJ = "benin";

  function waRegionFor(country) {
    const c = String(country || "").trim().toLowerCase();
    if (!c) return "";
    if (/nigeria|^ng$|naija/.test(c)) return WA_NG;
    if (/benin|b[ée]nin|^bj$|togo|^tg$|cotonou|calavi|porto|lom[ée]/.test(c)) return WA_BJ;
    return "";
  }

  /** The market currently in effect (defaults to Benin/Togo, the shop base). */
  function waCountry() {
    const stored = read(KEYS.waCountry, "");
    if (stored === WA_NG || stored === WA_BJ) return stored;
    const geo = window.__jaGeo || {};
    return waRegionFor(geo.country || geo.country_code) || WA_BJ;
  }

  /** Remember the market. Accepts a region key or any country label
   *  ("Nigeria", "Togo", "Benin"...). Unknown labels leave it unchanged. */
  function setWaCountry(value) {
    const region = value === WA_NG || value === WA_BJ ? value : waRegionFor(value);
    if (!region) return waCountry();
    write(KEYS.waCountry, region);
    try { document.dispatchEvent(new CustomEvent("ja:wa-country", { detail: { region } })); } catch (e) {}
    try { refreshWaLinks(); } catch (e) {}
    return region;
  }

  /** Digits-only WhatsApp number for a market.
   * These exact destinations are deliberately not read from localStorage: an
   * old cached setting with Benin's invalid 01 prefix was why apparently valid
   * WhatsApp buttons failed to open a chat. */
  function waNumber(country) {
    const region = country === WA_NG || country === WA_BJ
      ? country : (waRegionFor(country) || waCountry());
    return region === WA_NG
      ? DEFAULT_SETTINGS.whatsapp_number_ng
      : DEFAULT_SETTINGS.whatsapp_number_bj;
  }

  function waLink(text, country) {
    const num = waNumber(country);
    const msg = String(text || "");
    return "https://wa.me/" + num + (msg ? "?text=" + encodeURIComponent(msg) : "");
  }

  /** The general inquiry message used by every floating / footer button. */
  function waInquiryText() {
    return "Hello Jaura Store, I would like to make an inquiry about your products.";
  }
  function waInquiryUrl(country) {
    return waLink(waInquiryText(), country);
  }

  /** Re-point every inquiry button at the number for the current market. */
  function refreshWaLinks() {
    try {
      document.querySelectorAll("[data-wa-inquiry]").forEach((el) => {
        el.setAttribute("href", waInquiryUrl(el.dataset.waCountry || undefined));
      });
    } catch (e) {}
  }

  // ------------------------------------------------------------ the catalogue
  // The server catalogue is the single source of truth. Local edits are kept
  // only while they are still waiting to sync, so a second device never shows
  // a stale copy of a product someone else already changed.
  let catalogMeta = { server: false };
  const HOME_FEATURED_MAX = 12;
  let homepageFeaturedSettings = { maxTotal: HOME_FEATURED_MAX, featured_products: [], categories: {}, updatedAt: "", updatedBy: "" };

  function pendingMap() { return read(KEYS.pending, {}) || {}; }
  function markPending(id) { const p = pendingMap(); p[id] = Date.now(); write(KEYS.pending, p); }
  function clearPending(id) { const p = pendingMap(); delete p[id]; write(KEYS.pending, p); }

  // Public rows deliberately omit the storage columns (`stock`,
  // `stock_quantity`, `optionStock`) but include purpose-built exact
  // availability fields (`stock_available` and `option_stock_available`).
  // Normalize those API fields into the numeric shape used by selectors and
  // cart guards; retain the status-only fallback for older cached responses.
  /** Fold the snake_case French aliases onto the camelCase keys the
   * storefront reads.
   *
   * Two spellings of the same column reach the browser depending on which
   * path served the row: the products table stores quoted camelCase
   * ("nameFr"), while the categories table and a few older mirror paths use
   * snake_case (name_fr). Without this the French name silently disappears on
   * those rows - the shop renders English while everything around it is
   * French, which reads as a bug to the shopper.
   *
   * camelCase always wins, and the input object is returned UNCHANGED (same
   * identity) when there is nothing to fold, so rows that already use the
   * canonical keys are not copied on every catalogue load. */
  function foldFrenchAliases(p) {
    if (!p || typeof p !== "object") return p;
    const pick = (a, b) => (a != null && String(a).trim() ? a : b);
    const nameFr = pick(p.nameFr, pick(p.name_fr, ""));
    const descriptionFr = pick(p.descriptionFr, pick(p.description_fr, ""));
    if (!nameFr && !descriptionFr) return p;
    const out = { ...p };
    if (nameFr) out.nameFr = String(nameFr);
    if (descriptionFr) out.descriptionFr = String(descriptionFr);
    return out;
  }

  function normalizeServerProduct(p) {
    if (!p || typeof p !== "object") return p;
    p = foldFrenchAliases(p);
    const hasOwn = (k) => Object.prototype.hasOwnProperty.call(p, k) && p[k] != null && p[k] !== "";
    const hasAltAliases = [
      "compare_ngn", "compare_cfa", "compareAtPrice", "compare_at_price",
      "strikeThroughPrice", "strike_through_price", "supplier_sku",
      "supplierUrl", "supplier_url", "supplierURL", "option_prices",
      "variantPrices", "variant_prices", "priceOverrides", "price_overrides",
      "option_compare_at", "variantCompareAt", "variant_compare_at",
      "variantComparePrices", "variant_compare_prices", "option_supplier_sku",
      "optionSupplierUrls", "option_supplier_urls", "variantSupplierUrls",
      "variant_supplier_urls", "option_sku", "optionSkus", "option_skus",
      "variantSku", "variant_sku", "variantSkus", "variant_skus",
      "bulk_qty", "bulkQuantity", "bulk_quantity", "bulkDiscountQty",
      "bulk_discount_qty", "bulk_percent", "bulkDiscountPercent",
      "bulk_discount_percent", "customerReviews", "customer_reviews",
    ].some(hasOwn);
    // Fast path used by tests and hot admin catalogue renders: when a row is
    // already canonical and already carries its numeric admin stock, keep the
    // exact object identity.
    if (typeof p.stock === "number" && !hasAltAliases) return p;
    const out = { ...p };
    if ((!out.category || !String(out.category).trim()) && out.category_id) {
      out.category = String(out.category_id).trim();
    }
    const pick = (...vals) => vals.find((v) => v != null && v !== "");
    const objectAlias = (...vals) => vals.find((v) => v && typeof v === "object" && !Array.isArray(v));
    out.compareNgn = pick(out.compareNgn, out.compare_ngn, out.compareAtPrice, out.compare_at_price, out.strikeThroughPrice, out.strike_through_price);
    out.compareCfa = pick(out.compareCfa, out.compare_cfa);
    out.supplierSku = pick(out.supplierSku, out.supplier_sku, out.supplierUrl, out.supplier_url, out.supplierURL) || "";
    out.supplierUrl = out.supplierSku;
    out.supplier_url = out.supplierSku;
    out.optionPrices = objectAlias(out.optionPrices, out.option_prices, out.variantPrices, out.variant_prices, out.priceOverrides, out.price_overrides) || out.optionPrices || {};
    out.optionCompareAt = objectAlias(out.optionCompareAt, out.option_compare_at, out.variantCompareAt, out.variant_compare_at, out.variantComparePrices, out.variant_compare_prices) || out.optionCompareAt || {};
    out.optionSupplierSku = objectAlias(out.optionSupplierSku, out.option_supplier_sku, out.optionSupplierUrls, out.option_supplier_urls, out.variantSupplierUrls, out.variant_supplier_urls) || out.optionSupplierSku || {};
    out.optionSku = objectAlias(out.optionSku, out.option_sku, out.optionSkus, out.option_skus, out.variantSku, out.variant_sku, out.variantSkus, out.variant_skus) || out.optionSku || {};
    out.bulkQty = pick(out.bulkQty, out.bulk_qty, out.bulkQuantity, out.bulk_quantity, out.bulkDiscountQty, out.bulk_discount_qty);
    out.bulkPercent = pick(out.bulkPercent, out.bulk_percent, out.bulkDiscountPercent, out.bulk_discount_percent);
    out.reviews = Array.isArray(out.reviews) ? out.reviews : (Array.isArray(out.customerReviews) ? out.customerReviews : (Array.isArray(out.customer_reviews) ? out.customer_reviews : []));
    // Public product rows expose only the purpose-built availability aliases,
    // not the admin storage columns. Preserve their exact integer values so
    // quantity inputs and cart validation share the same inventory boundary.
    const publicVariantRaw = pick(out.option_stock_available,
      out.optionStockAvailable, out.variant_stock_available);
    const publicVariantStock = optionMap(publicVariantRaw);
    if (Object.keys(publicVariantStock).length) {
      const map = {};
      let sum = 0;
      let untracked = false;
      Object.keys(publicVariantStock).forEach((key) => {
        const rawQty = publicVariantStock[key];
        // A null/blank count is "not counted separately", not zero: keep the
        // variant sellable (sentinel) and let the server enforce reality.
        if (rawQty === null || rawQty === undefined || rawQty === "") { map[key] = 9999; untracked = true; return; }
        const quantity = Math.max(0, Math.round(Number(rawQty) || 0));
        map[key] = quantity;
        sum += quantity;
      });
      out.optionStock = map;
      // stockFor() historically consumes this compatibility map before the
      // numeric option map; carry the same exact integer counts through it.
      out.optionStockStatus = Object.assign({}, map);
      out.stock = untracked ? 9999 : sum;
      return out;
    }
    const publicStock = pick(out.stock_available, out.stockAvailable, out.availableStock);
    if (publicStock != null) {
      out.stock = Math.max(0, Math.round(Number(publicStock) || 0));
      return out;
    }
    // An admin row (?all=1) already carries the real number: keep it exactly.
    if (typeof out.stock === "number") return out;
    // Compatibility for an older status-only catalogue response:
    // {"Red": "out", "Black": "in"}. Current responses include exact
    // quantities above; on an old cached response, keep sold-out variants at
    // zero and use a temporary sentinel for "in" until the server rechecks.
    const oss = out.option_stock_status;
    if (oss && typeof oss === "object" && !Array.isArray(oss) && Object.keys(oss).length) {
      const status = {};
      Object.keys(oss).forEach((k) => {
        status[k] = String(oss[k]).toLowerCase() === "out" ? 0 : 9999;
      });
      out.optionStockStatus = status;
    }
    const os = out.option_stock;
    if (os && typeof os === "object" && !Array.isArray(os) && Object.keys(os).length) {
      // Per-variant stock: the map IS the truth, and the total is its sum, so
      // a product whose every variant is 0 still reads as sold out.
      const map = {};
      let sum = 0;
      let untrackedOs = false;
      Object.keys(os).forEach((k) => {
        if (os[k] === null || os[k] === undefined || os[k] === "") { map[k] = 9999; untrackedOs = true; return; }
        const n = Math.max(0, Math.round(Number(os[k]) || 0));
        map[k] = n;
        sum += n;
      });
      out.optionStock = map;
      out.stock = untrackedOs ? 9999 : sum;
      return out;
    }
    if (String(out.stock_status || "").toLowerCase() === "out") {
      out.stock = 0;
      return out;
    }
    // "in" (or an older row with no status at all): sellable. The exact count
    // is not public, so use a high sentinel - the server re-checks the real
    // stock when the order is placed.
    out.stock = 9999;
    return out;
  }

  function normalizeHomepageFeatured(raw) {
    const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    let ids = Array.isArray(raw) ? raw
      : (Array.isArray(src.featured_products) ? src.featured_products
      : (Array.isArray(src.featuredProducts) ? src.featuredProducts
      : (Array.isArray(src.productIds) ? src.productIds
      : (Array.isArray(src.ids) ? src.ids : []))));
    if (!ids.length && src.categories && typeof src.categories === "object") {
      Object.keys(src.categories).forEach((cat) => {
        const values = Array.isArray(src.categories[cat]) ? src.categories[cat] : [src.categories[cat]];
        ids = ids.concat(values);
      });
    }
    const seen = new Set();
    const flat = ids
      .map((item) => (item && typeof item === "object" ? String(item.id || item.product_id || "").trim() : String(item || "").trim()))
      .filter((id) => id && !seen.has(id) && seen.add(id))
      .slice(0, HOME_FEATURED_MAX);
    return { maxTotal: HOME_FEATURED_MAX, featured_products: flat,
      categories: src.categories && typeof src.categories === "object" ? src.categories : {},
      updatedAt: String(src.updatedAt || ""), updatedBy: String(src.updatedBy || "") };
  }

  let featuredChannel = null;
  try {
    if (typeof BroadcastChannel === "function") {
      featuredChannel = new BroadcastChannel("jaura-homepage-featured");
      featuredChannel.onmessage = (ev) => {
        if (ev && ev.data && ev.data.featured) {
          homepageFeaturedSettings = normalizeHomepageFeatured(ev.data.featured);
          try { document.dispatchEvent(new CustomEvent("ja:homepage-featured")); } catch (e) {}
          try { document.dispatchEvent(new CustomEvent("ja:rerender")); } catch (e) {}
        }
      };
    }
  } catch (e) { featuredChannel = null; }

  function setHomepageFeatured(raw) {
    homepageFeaturedSettings = normalizeHomepageFeatured(raw);
    return homepageFeatured();
  }

  function homepageFeatured() {
    return { ...homepageFeaturedSettings, featured_products: (homepageFeaturedSettings.featured_products || []).slice() };
  }

  function homepageFeaturedProducts(limit = HOME_FEATURED_MAX) {
    const all = products();
    const max = Math.max(1, Math.min(HOME_FEATURED_MAX, Number(limit || HOME_FEATURED_MAX) || HOME_FEATURED_MAX));
    const byId = new Map(all.map((p) => [String(p.id), p]));
    (seed && seed.length ? seed : (window.JA_SEED || [])).forEach((p) => {
      // The static bundle can contain intentionally hidden rows. It is an
      // offline fallback, never authority to publish a curated product.
      if (p && p.id && p.online !== false && !byId.has(String(p.id))) byId.set(String(p.id), p);
    });
    const ids = homepageFeaturedSettings.featured_products || [];
    const selected = ids.map((id) => byId.get(String(id))).filter(Boolean);
    // A configured curated list is authoritative. If its products are hidden,
    // do not recover them from the bundled seed or silently substitute them
    // into the curated rail; the homepage's explicit fallback handles an empty
    // result using only the currently visible product set.
    return (ids.length ? selected : homeSorted(all)).slice(0, max);
  }

  function homeRank(p) {
    const badge = String((p && p.badge) || "").toLowerCase();
    if (badge === "new") return 0;
    if (p && p.featured) return 1;
    if (badge === "bestseller") return 2;
    if (badge === "sale") return 3;
    return 4;
  }

  function homeSorted(list) {
    return (list || []).slice().sort((a, b) => {
      const r = homeRank(a) - homeRank(b);
      if (r) return r;
      const ta = Date.parse((a && (a.updated_at || a.updatedAt)) || "") || 0;
      const tb = Date.parse((b && (b.updated_at || b.updatedAt)) || "") || 0;
      if (tb !== ta) return tb - ta;
      return String((a && a.name) || "").localeCompare(String((b && b.name) || ""));
    });
  }

  function homepageFeaturedGroups(limit = HOME_FEATURED_MAX) {
    const all = products();
    const max = Math.max(1, Math.min(HOME_FEATURED_MAX, Number(limit || homepageFeaturedSettings.maxTotal || HOME_FEATURED_MAX) || HOME_FEATURED_MAX));
    const selected = homepageFeaturedSettings.categories || {};
    const byId = new Map(all.map((p) => [String(p.id), p]));
    const byCat = {};
    all.forEach((p) => {
      const cid = String(p.category || "");
      if (!byCat[cid]) byCat[cid] = [];
      byCat[cid].push(p);
    });
    Object.keys(byCat).forEach((cid) => { byCat[cid] = homeSorted(byCat[cid]); });

    const catOrder = [];
    const addCat = (cid) => { cid = String(cid || ""); if (cid && !catOrder.includes(cid)) catOrder.push(cid); };
    try { categories().forEach((c) => addCat(c.id)); } catch (e) {}
    Object.keys(selected).forEach(addCat);
    Object.keys(byCat).forEach(addCat);

    const selectedCats = catOrder.filter((cid) => (selected[cid] || []).length);
    const groups = [];
    const seen = new Set();
    const pushGroup = (cid, list, custom) => {
      const take = [];
      for (const p of list || []) {
        if (seen.size >= max) break;
        const pid = String(p && p.id || "");
        if (!pid || seen.has(pid)) continue;
        seen.add(pid);
        take.push(p);
      }
      if (take.length) groups.push({ category: cid, products: take, productIds: take.map((p) => p.id), custom: !!custom });
    };

    if (selectedCats.length) {
      selectedCats.concat(catOrder.filter((cid) => !selectedCats.includes(cid))).forEach((cid) => {
        if (seen.size >= max) return;
        const custom = (selected[cid] || [])
          .map((id) => byId.get(String(id)))
          .filter((p) => p && String(p.category || "") === cid);
        if (custom.length) pushGroup(cid, custom, true);
        else pushGroup(cid, (byCat[cid] || []).slice(0, Math.min(4, max - seen.size)), false);
      });
      return groups;
    }

    const buckets = {};
    homeSorted(all).slice(0, max).forEach((p) => {
      const cid = String(p.category || "");
      if (!buckets[cid]) buckets[cid] = [];
      buckets[cid].push(p);
      addCat(cid);
    });
    catOrder.forEach((cid) => {
      if (buckets[cid] && buckets[cid].length) groups.push({
        category: cid, products: buckets[cid], productIds: buckets[cid].map((p) => p.id), custom: false,
      });
    });
    return groups;
  }

  async function loadHomepageFeatured() {
    try {
      const r = await fetch("api/homepage-featured", { credentials: "same-origin", cache: "no-store" });
      const d = await r.json();
      if (d && d.ok !== false && d.featured) {
        setHomepageFeatured(d.featured);
        try { document.dispatchEvent(new CustomEvent("ja:homepage-featured")); } catch (e) {}
        try { document.dispatchEvent(new CustomEvent("ja:rerender")); } catch (e) {}
      }
    } catch (e) {}
    return homepageFeatured();
  }

  async function saveHomepageFeatured(categoriesPayload) {
    const normalized = normalizeHomepageFeatured(categoriesPayload);
    const payload = {
      featured_products: normalized.featured_products,
      categories: normalized.categories,
    };
    const call = window.JA_NET && window.JA_NET.api
      ? window.JA_NET.api("api/admin/homepage-featured", { method: "POST", json: payload })
      : fetch("api/admin/homepage-featured", {
          method: "POST", credentials: "same-origin", cache: "no-store",
          headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
        }).then((r) => r.json());
    const d = await call;
    if (d && d.ok !== false && d.featured) {
      setHomepageFeatured(d.featured);
      invalidateCatalogCache();
      try { if (featuredChannel) featuredChannel.postMessage({ featured: d.featured }); } catch (e) {}
      try { document.dispatchEvent(new CustomEvent("ja:homepage-featured")); } catch (e) {}
      try { document.dispatchEvent(new CustomEvent("ja:catalog")); } catch (e) {}
      try { document.dispatchEvent(new CustomEvent("ja:rerender")); } catch (e) {}
    }
    return d;
  }

  function applyServerProduct(p) {
    p = normalizeServerProduct(p);
    if (!p || !p.id) return;
    const i = seed.findIndex((x) => x.id === p.id);
    if (i >= 0) seed[i] = p;
    else seed.unshift(p);
    write(KEYS.custom, read(KEYS.custom, []).filter((x) => x.id !== p.id));
    clearPending(p.id);
    if (window.JA_SEED) {
      const j = window.JA_SEED.findIndex((x) => x.id === p.id);
      if (j >= 0) window.JA_SEED[j] = p; else window.JA_SEED.unshift(p);
    }
    // The server just confirmed this row: announce it so any listening page
    // (admin grid, storefront grids) repaints from the fresh row immediately
    // instead of waiting for the next poll.
    try { document.dispatchEvent(new CustomEvent("ja:catalog")); } catch (e) {}
  }

  // A distinct server ID is a distinct listing. Names, slugs and SKUs can
  // legitimately coincide; collapsing them hides online database rows.
  function dedupeProducts(list) {
    const seen = new Set();
    return (Array.isArray(list) ? list : []).filter((p) => {
      const id = String((p && p.id) || "").trim();
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }

  /** Catalogue rows are deliberately never hydrated from localStorage.
   *
   * Stock and publication state are operational data: showing yesterday's
   * quantity for even one paint is worse than showing a small loading state.
   * Keep this compatibility method for older app bundles, but make it a
   * no-op and remove any legacy stale-first box it encounters. */
  function hydrateFromCache() {
    invalidateCatalogCache();
    return seed;
  }

  async function loadSeed(strict = false, opts = {}) {
    try {
      // The store management must see EXACTLY what is saved: every row,
      // including hidden/offline ones, with the stock numbers and costs the
      // public answer strips out. Admin pages therefore request the full
      // catalogue (?all=1 - served only to a signed-in admin session; the
      // server silently answers with the public list when the session has
      // expired, so nothing ever breaks). The storefront keeps the plain
      // public catalogue, so customers and every phone see the online rows.
      const adminView = (document.body.dataset.page || "") === "admin";
      let url = "api/catalog" + (adminView ? "?all=1" : "");
      // A forced refresh (the currency toggle) must reach the DATABASE, not a
      // 304 from an intermediate cache or a service-worker copy: cache
      // "reload" plus a one-shot token makes the URL unique, and the explicit
      // no-cache request headers stop any proxy in between from answering.
      if (opts.fresh) url += (url.indexOf("?") >= 0 ? "&" : "?") + "_fresh=" + Date.now();
      // The storefront pages start this exact request from an inline <head>
      // script, while the HTML is still parsing - the grid no longer waits for
      // the whole bundle before its first API call. It is consumed once (a
      // Response body can only be read once); a forced refresh and the admin
      // view always issue their own request.
      let res = null;
      if (!adminView && !opts.fresh && typeof window.__JA_CATALOG_FETCH__ === "object"
          && window.__JA_CATALOG_FETCH__ && typeof window.__JA_CATALOG_FETCH__.then === "function") {
        const early = window.__JA_CATALOG_FETCH__;
        window.__JA_CATALOG_FETCH__ = null;
        try { res = await early; } catch (e) { res = null; }
      }
      if (!res || !res.ok) {
        res = await fetch(url, {
          credentials: "same-origin",
          // Normal page transitions may reuse the short private HTTP response
          // cache (ETag revalidation after 20 seconds). A user-requested fresh
          // refresh still bypasses every intermediary and gets a unique URL.
          cache: opts.fresh ? "reload" : "default",
          headers: opts.fresh ? { "Cache-Control": "no-cache", "Pragma": "no-cache" } : {},
          signal: AbortSignal.timeout(30000),
        });
      }
      if (res.ok) {
        const d = await res.json();
        if (d && d.ok !== false && Array.isArray(d.products)) {
          const prevHomepageFeatured = JSON.stringify(homepageFeaturedSettings);
          catalogMeta = Object.assign({ server: true }, d.meta || {});
          const incomingHomepageFeatured = d.homepageFeatured || catalogMeta.homepageFeatured || {};
          const nextHomepageFeatured = normalizeHomepageFeatured(incomingHomepageFeatured);
          const featuredChanged = JSON.stringify(nextHomepageFeatured) !== prevHomepageFeatured;
          homepageFeaturedSettings = nextHomepageFeatured;
          // keep only edits that have not reached the server yet
          const pend = pendingMap();
          const stillPending = (read(KEYS.custom, []) || []).filter((p) => p && pend[p.id]);
          write(KEYS.custom, stillPending);
          // The server catalogue is the source of truth, so a product the
          // server serves again is BACK ON SALE: forget any locally
          // remembered deletion for it. Without this, a device that ever
          // deleted the product kept hiding it long after the row was
          // restored in Supabase - the storefront showed fewer products
          // than /api/catalog served, only on the devices where the old
          // deletion happened. (A deletion whose queued server DELETE has
          // not landed yet re-hides the row on the next catalogue load,
          // so the offline delete flow still converges.)
          try {
            const served = new Set();
            d.products.forEach((p) => { if (p && p.id) served.add(String(p.id)); });
            const rememberedDeletes = read(KEYS.deleted, []) || [];
            if (rememberedDeletes.length) {
              const stillDeleted = rememberedDeletes.filter((id) => !served.has(String(id)));
              if (stillDeleted.length !== rememberedDeletes.length) {
                write(KEYS.deleted, stillDeleted);
              }
            }
          } catch (e) { /* never block the catalogue on this */ }
          // Remove repeated IDs only; distinct database rows must remain visible.
          const next = dedupeProducts(d.products.map(normalizeServerProduct));
          // IDs alone miss stock, category, price and media updates. The
          // page needs a repaint whenever any rendered product data changes.
          const changed = JSON.stringify(next) !== JSON.stringify(seed);
          // The first live answer must repaint even when it matches the bundled
          // rows already on screen: those rows may still be flagged pending.
          const firstLive = !liveCatalogApplied;
          liveCatalogApplied = true;
          seed = next;
          window.JA_SEED = seed;
          writeCatalogCache(d.products, catalogMeta);
          // A background refresh that changed products OR homepage selectors
          // repaints the page; an identical answer never causes a flicker.
          if (changed || featuredChanged || firstLive) {
            try { document.dispatchEvent(new CustomEvent("ja:catalog")); } catch (e) {}
          }
          return seed;
        }
      }
      if (strict) throw new Error("Could not reload the live catalogue. Please check your connection and sign-in.");
    } catch (e) { if (strict) throw e; /* storefront can use its offline fallback */ }
    // The bundled catalogue (js/products-data.js) is loaded on every page and is
    // the static fallback; the server catalogue (api/catalog) is the source of
    // truth. We deliberately do not fetch data/seed.json in the browser: that
    // was a legacy static-JSON dependency that duplicated the catalogue and is
    // now served on the server (api/catalog) instead.
    if (Array.isArray(window.JA_SEED) && window.JA_SEED.length) {
      seed = dedupeProducts(window.JA_SEED);
      return seed;
    }
    return [];
  }

  function todayStamp() {
    const d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  function applyFx(rate, at) {
    const n = Number(rate);
    // Same bounds the server enforces on the admin setting (0.01 .. 100).
    if (!(n >= 0.01 && n <= 100)) return false;
    fx = { ngnToXof: n, at: at || "", day: todayStamp() };
    try { write(KEYS.fx, fx); } catch (e) {}
    return true;
  }

  async function loadFx() {
    // Restore the last server-confirmed rate; the live row re-applies on top
    // via applySiteConfig() as soon as GET /api/site answers.
    try { fx = read(KEYS.fx, null) || null; } catch (e) { fx = null; }
    if (!fx || !(Number(fx.ngnToXof) > 0)) fx = null;
    return fx;
  }

  /** The live admin exchange rate: the /api/site row first, then the cached
   *  last-confirmed rate. 0 when no rate has been confirmed yet - callers
   *  must never invent one. */
  function currentRate() {
    const live = Number((_siteConfig || {}).cfaRate);
    if (live > 0) return live;
    if (!fx) { try { fx = read(KEYS.fx, null); } catch (e) { fx = null; } }
    const cached = fx ? Number(fx.ngnToXof) : 0;
    return cached > 0 ? cached : 0;
  }

  function hasNgn(p) {
    // A product whose OPTIONS each carry a Naira price is NGN-anchored too:
    // the base PRICE (NAIRA ₦) is optional when every variant is priced
    // ("Small pink ₦2,500 / Big pink ₦3,200"), and such a row must keep
    // exact Naira maths (and the shopper's chosen currency) instead of being
    // mis-read as a CFA-native product with a zero price.
    if (Number(p && p.priceNgn) > 0) return true;
    const overrides = optionMap(p && (p.optionPrices ?? p.option_prices));
    return Object.values(overrides || {}).some((v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0;
    });
  }
  // CFA is a CONVERTED currency: Naira is the exact base, and every CFA
  // figure derived from it is rounded UP to a clean 50 / 100 step (24 -> 50,
  // 64 -> 100) so no odd amount appears on a listing, option or cart line.
  // Mirrors currency.py round_cfa/to_cfa on the server.
  const CFA_STEP = 50;
  function roundCfa(amount) {
    const v = Number(amount) || 0;
    if (v <= 0) return 0;
    return Math.ceil(v / CFA_STEP) * CFA_STEP;
  }
  function toCfa(ngn) {
    // Converts at the LIVE admin rate (see currentRate). With no confirmed
    // rate yet, 0 is returned - a conversion never runs on a hardcoded rate.
    const rate = currentRate();
    if (!(rate > 0)) return 0;
    return roundCfa(Number(ngn || 0) * rate);
  }
  function toNgn(cfa) {
    // The reverse conversion, at the same live rate (mirrors currency.to_ngn).
    const rate = currentRate();
    if (!(rate > 0)) return 0;
    return Math.max(0, Math.round(Number(cfa || 0) / rate));
  }

  const CATEGORY_FOLD = { skincare: "beauty", nails: "beauty", packaging: "gift-set" };
  function normalizeCategoryId(value) {
    const id = String(value == null ? "" : value).trim();
    return CATEGORY_FOLD[id] || id;
  }

  function products() {
    try {
      const deletedRaw = read(KEYS.deleted, []);
      const deleted = new Set(Array.isArray(deletedRaw) ? deletedRaw : []);
      let custom = read(KEYS.custom, []);
      if (!Array.isArray(custom)) custom = [];
      custom = custom.filter((p) => p && p.id);
      const customIds = new Set(custom.map((p) => p.id));
      const baseList = (seed && seed.length ? seed : (window.JA_SEED || []));
      const base = baseList.filter((p) => p && p.id && !deleted.has(p.id) && !customIds.has(p.id));
      const remap = (p) => {
        if (!p) return p;
        const rawCat = String(p.category || p.category_id || "").trim();
        const mappedCat = normalizeCategoryId(rawCat);
        let out = mappedCat !== p.category ? { ...p, category: mappedCat } : p;
        if (Number(out.priceNgn) > 0) {
          out = {
            ...out,
            priceCfa: toCfa(out.priceNgn),
            compareCfa: Number(out.compareNgn) > 0 ? toCfa(out.compareNgn) : null,
          };
        }
        return out;
      };
      const all = dedupeProducts([...custom, ...base].map(remap).filter(Boolean));
      if ((document.body.dataset.page || "") === "admin") return all;
      return all.filter((p) => p.online !== false);
    } catch (e) {
      const fallback = (seed && seed.length ? seed : (window.JA_SEED || [])).slice();
      // The seed is also a fallback when a cached row is malformed. Fold its
      // legacy category ids here too; otherwise an offline reload can expose
      // skincare/nails/packaging again even though the live pipeline folds them.
      const all = fallback.map((p) => {
        if (!p) return p;
        const rawCat = String(p.category || p.category_id || "").trim();
        const mappedCat = normalizeCategoryId(rawCat);
        return mappedCat !== p.category ? { ...p, category: mappedCat } : p;
      }).filter(Boolean);
      if ((document.body.dataset.page || "") === "admin") return all;
      return all.filter((p) => p && p.online !== false);
    }
  }

  function publicProductSlug(p) {
    const slugify = (value) => String(value || "").toLowerCase().replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    let slug = slugify(p && p.slug);
    const imported = /^(?:wix|shopify|import)(?:-|$)|^(?:product|item)-\d+$|^[0-9a-f]{24,}$/i; // Legacy import slugs are rewritten before publishing.
    if (!slug || imported.test(slug)) slug = slugify(p && p.name);
    return slug || "jau-product";
  }

  function productUrl(p) {
    const slug = publicProductSlug(p);
    const ambiguous = p && p.id && products().some((other) =>
      other && other.id !== p.id && publicProductSlug(other) === slug);
    return "/products/" + encodeURIComponent(slug) +
      (ambiguous ? "?id=" + encodeURIComponent(p.id) : "");
  }

  function product(idOrSlug) {
    const want = String(idOrSlug || "").trim();
    if (!want) return undefined;
    const list = products();
    // Internal ids and the old legacyId alias remain valid for carts,
    // bookmarks, orders and integrations. The legacyId resolver accepts old wix-* keys;
    // public links use the readable slug, including a title fallback for artifact slugs.
    return list.find((p) => p.id === want)
      || list.find((p) => p.slug === want || publicProductSlug(p) === want)
      || list.find((p) => String(p.legacyId || "").trim() === want);
  }

  function searchProducts(q, cat) {
    const terms = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
    let list = products();
    if (cat && cat !== "all") {
      const want = normalizeCategoryId(cat);
      list = list.filter((p) => p.category === want);
    }
    if (!terms.length) return list;
    return list
      .map((p) => {
        const name = p.name.toLowerCase();
        const blob = (name + " " + (p.nameFr || "") + " " + p.category + " " + categoryName(p.category) + " " + (p.description || "")).toLowerCase();
        let score = 0;
        terms.forEach((t) => {
          if (name === t) score += 20;
          else if (name.startsWith(t)) score += 12;
          else if (name.includes(t)) score += 7;
          if (p.category.includes(t) || categoryName(p.category).toLowerCase().includes(t)) score += 5;
          if (blob.includes(t)) score += 2;
        });
        return { p, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.p);
  }

  function displayName(p) {
    if (!p) return "";
    try {
      if (window.I18N && I18N.lang() === "fr" && p.nameFr) return p.nameFr;
    } catch (e) {}
    return p.name || "";
  }

  /** True only when the storefront is being read in French. */
  function inFrench() {
    try { return !!(window.I18N && I18N.lang() === "fr"); } catch (e) { return false; }
  }

  /** The product's description in the language being read.
   *
   * Falls back to English rather than to blank: a French shopper always sees
   * some copy. An empty string is a real answer when the row has no
   * description in either language - callers that invent a marketing sentence
   * for that case must still do so themselves. */
  function displayDescription(p) {
    if (!p) return "";
    if (inFrench() && p.descriptionFr) return p.descriptionFr;
    // No shipped/owner French copy: run the dynamic translation layer over the
    // English paragraph so a French shopper is not handed raw English. It only
    // answers when it could translate the copy with confidence; otherwise the
    // original text is shown rather than an empty line or invented French.
    if (inFrench() && p.description) {
      try {
        if (window.I18N && typeof I18N.translateCopy === "function") {
          const translated = I18N.translateCopy(p.description);
          if (translated) return translated;
        }
      } catch (e) { /* fall through to the original copy */ }
    }
    return p.description || "";
  }

  /** An option VALUE in the language being read.
   *
   * This translates the LABEL only. The raw value stays the identity of the
   * variant: it is what optionStock is keyed by, what the cart line stores and
   * what the order writes to Postgres. Never put the return value of this
   * function into data-val or an order payload - see displayOptionRaw(). */
  function displayOptionValue(opt, value) {
    const raw = String(value == null ? "" : value);
    if (!raw) return "";
    // Colour swatches are stored as hex: there is no word to translate, and
    // the chip deliberately renders nothing next to the dot.
    if (/^#[0-9a-fA-F]{3,8}$/.test(raw)) return "";
    if (!inFrench()) return raw;
    // A per-product French value list wins, matched positionally, so the owner
    // can translate a bespoke option without touching shared vocabulary.
    const fr = opt && Array.isArray(opt.valuesFr) ? opt.valuesFr : null;
    const en = opt && Array.isArray(opt.values) ? opt.values : null;
    if (fr && en) {
      const at = en.findIndex((v) => String(v) === raw);
      if (at >= 0 && fr[at]) return String(fr[at]);
    }
    const table = window.I18N_OPTION_VALUES || null;
    if (table) {
      const hit = table[raw] || table[raw.toLowerCase()];
      if (hit) return String(hit);
    }
    return raw;
  }

  /** The untranslated option value - the variant's identity. Use this for
   * data-val, the cart and order payloads, never the translated label. */
  function displayOptionRaw(value) {
    return String(value == null ? "" : value);
  }

  // Global storefront category order (owner directive, Round 7): Household
  // items & kitchen equipment, Perfume and Bags lead - in that exact order -
  // on EVERY shopper surface; the remaining defaults keep their previous
  // relative order. "All Products" is the shop's pseudo-category and is
  // always rendered first by renderShop(). api.py PINNED_CATEGORY_IDS pins
  // the same three server-side, so the API list, this fallback list, the
  // cached list and data/categories.json can never disagree.
  const PINNED_CATEGORY_IDS = ["household", "perfume", "bags"];
  const DEFAULT_CATEGORIES = [
    { id: "household", name: "Household & Kitchen", nameFr: "Maison & cuisine", image: "images/categories/household.jpg", hidden: false },
    { id: "perfume", name: "Perfume", nameFr: "Parfum", image: "images/categories/beauty.jpg", hidden: false },
    { id: "bags", name: "Bags", nameFr: "Sacs", image: "images/categories/bags.jpg", hidden: false },
    { id: "ankara", name: "Ankara ready to wear", nameFr: "Ankara prêt-à-porter", image: "images/categories/fashion.jpg", hidden: false },
    { id: "accessories", name: "Accessories", nameFr: "Accessoires", image: "images/categories/gadgets.jpg", hidden: false },
    { id: "beauty", name: "Beauty", nameFr: "Beauté & soins", image: "images/categories/beauty.jpg", hidden: false },
    { id: "shoes", name: "Shoes", nameFr: "Chaussures", image: "images/categories/shoes.jpg", hidden: false },
    { id: "gadgets", name: "Gadgets / Electronics", nameFr: "Gadgets / Électronique", image: "images/categories/gadgets.jpg", hidden: false },
    { id: "hair-care", name: "Hair care", nameFr: "Soins des cheveux", image: "images/categories/beauty.jpg", hidden: false },
    { id: "gift-set", name: "Gift Sets & Packaging", nameFr: "Coffrets cadeaux & emballage", image: "images/categories/household.jpg", hidden: false },
    { id: "children", name: "Children items", nameFr: "Articles pour enfants", image: "images/categories/fashion.jpg", hidden: false },
    { id: "decor", name: "Decor", nameFr: "Décoration", image: "images/categories/household.jpg", hidden: false },
  ];

  function normalizeCatList(list) {
    const out = [];
    const seen = new Set();
    (list || []).forEach((c) => {
      if (!c || !c.id) return;
      const id = normalizeCategoryId(c.id);
      if (seen.has(id)) return;
      seen.add(id);
      out.push({
        id,
        name: c.name || id,
        nameFr: c.nameFr || "",
        image: c.image || c.image_url || "",
        hidden: !!c.hidden,
        order: c.order,
      });
    });
    return out;
  }
  function normalizeOrder(cats, pinLeaders) {
    // Storefront (pinLeaders): household, perfume and bags ALWAYS lead in
    // that order, whatever order values the stored rows carry; every other
    // category keeps its existing order (explicit `order`, then list
    // position). Admin desk (no pinning): the stored order is shown exactly
    // as saved so the owner can reorder it - the public API/storefront pin
    // the leaders again on the way out (api._ordered_categories).
    const list = [...(cats || [])];
    const position = new Map(list.map((c, i) => [c, i]));
    const explicit = (c) => (c.order != null && c.order !== "" && Number.isFinite(Number(c.order))
      ? Number(c.order) : null);
    const rank = (c) => {
      const own = explicit(c);
      if (own !== null) return own;
      // The pre-Round-7 default: Household & Kitchen led the stable list.
      // On the storefront it is pinned above anyway; in Admin this keeps a
      // row with no order value in its old seat.
      return (!pinLeaders && c.id === "household") ? 0 : 1;
    };
    return list.sort((a, b) => {
      if (pinLeaders) {
        const pa = PINNED_CATEGORY_IDS.indexOf(normalizeCategoryId(a.id));
        const pb = PINNED_CATEGORY_IDS.indexOf(normalizeCategoryId(b.id));
        if (pa !== -1 || pb !== -1) {
          if (pa === -1) return 1;
          if (pb === -1) return -1;
          return pa - pb;
        }
      }
      return (rank(a) - rank(b)) || (position.get(a) - position.get(b));
    });
  }

  function categories() {
    const saved = read(KEYS.cats, null);
    const all = Array.isArray(saved) ? normalizeCatList(saved) : DEFAULT_CATEGORIES.map((c) => ({ ...c }));
    if ((document.body && document.body.dataset.page || "") === "admin") return normalizeOrder(all, false);
    return normalizeOrder(all.filter((c) => !c.hidden), true);
  }
  async function loadServerCategories() {
    // Every page loads the owner's server-side category table (photos
    // included), not just the store management — the public storefront is where
    // shoppers see them.
    try {
      // Category names/images change far less often than products. Use the
      // endpoint's short ETag cache for instant navigation; the admin save
      // invalidates the server cache and a browser revalidates on expiry.
      const r = await fetch("api/categories", { credentials: "same-origin", cache: "default" });
      const d = await r.json();
      if (d && Array.isArray(d.categories)) {
        write(KEYS.cats, d.categories.map((c) => ({
          id: c.id, name: c.name, nameFr: c.nameFr || "",
          image: c.image || c.image_url || "", hidden: !!c.hidden, order: c.order,
        })));
        try { document.dispatchEvent(new CustomEvent("ja:categories")); } catch (e) {}
        try { document.dispatchEvent(new CustomEvent("ja:rerender")); } catch (e) {}
      } else {
        // A server empty result is authoritative. Keep the last cache only
        // when the request itself failed, handled by the catch below.
        const saved = read(KEYS.cats, null);
        if (saved && Array.isArray(saved) && saved.length) {
          write(KEYS.cats, normalizeCatList(saved));
        }
      }
    } catch (e) {
      // On failure, preserve whatever is already in localStorage
      // so the UI never goes blank; the next boot will retry the server.
    }
    return categories();
  }
  function saveCategories(list) {
    const cleaned = normalizeCatList(list || []).map((c) => ({
      id: c.id,
      name: c.name,
      nameFr: c.nameFr || "",
      image: c.image || "",
      hidden: !!c.hidden,
      order: c.order,
    }));
    // In the store management also persist to the server so every device and the
    // live storefront see the same category table. The server (Supabase in
    // production) is the source of truth: this returns the confirmed result
    // so the portal never claims a category is live when PostgreSQL said no.
    if ((document.body.dataset.page || "") === "admin") {
      return (async () => {
        try {
          const tok = await (window.JA_NET && window.JA_NET.csrf
            ? window.JA_NET.csrf() : Promise.resolve(""));
          const res = await fetch("api/admin/categories", {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              "X-CSRF-Token": tok,
            },
            credentials: "same-origin",
            body: JSON.stringify({ categories: cleaned }),
          });
          const d = await res.json().catch(() => ({}));
          if (!res.ok || d.ok === false) {
            return { ok: false, error: d.error || "Could not save categories. No changes were made." };
          }
          // render the server-confirmed rows (complete Storage URLs included)
          if (Array.isArray(d.categories) && d.categories.length) {
            write(KEYS.cats, d.categories.map((c) => ({
              id: c.id, name: c.name, nameFr: c.nameFr || "",
              image: c.image || c.image_url || "", hidden: !!c.hidden, order: c.order,
            })));
          }
          return { ok: true };
        } catch (e) {
          return { ok: false, error: "Could not reach the server. Categories are not live yet." };
        }
      })();
    }
    write(KEYS.cats, cleaned);
    return Promise.resolve({ ok: true });
  }
  function moveCategoryProducts(fromId, toId) {
    if (!fromId || !toId || fromId === toId) return 0;
    let n = 0;
    products().forEach((p) => {
      if (normalizeCategoryId(p.category) === normalizeCategoryId(fromId)) {
        upsertProduct({ ...p, category: toId });
        n += 1;
      }
    });
    return n;
  }
  function deleteCategory(id, moveTo) {
    if (!id) return Promise.resolve({ ok: false, error: "No category to delete." });
    const dest = (moveTo && moveTo !== id) ? moveTo : (id === "beauty" ? "household" : "beauty");
    const moved = moveCategoryProducts(id, dest);
    // product re-homes are queued to the server; the category table itself is
    // confirmed by saveCategories() so the portal knows if it went through
    return saveCategories(categories().filter((c) => normalizeCategoryId(c.id) !== normalizeCategoryId(id)));
  }
  function categoryName(id) {
    id = normalizeCategoryId(id);
    if (!id) return "";
    // categories() normalizes the cached rows before returning them. Label
    // lookup must use that same canonical list, or an old `skincare` cache can
    // return the Beauty tile with a generic/raw label instead of its live name.
    const list = read(KEYS.cats, null);
    const c = (Array.isArray(list) ? normalizeCatList(list) : DEFAULT_CATEGORIES).find((x) => x && x.id === id);
    if (!c) {
      if (id === "perfume") {
        try {
          if (window.I18N && typeof window.I18N.lang === "function" && window.I18N.lang() === "fr") return "Parfum";
        } catch (e) {}
        return "Perfume";
      }
      const key = "cat." + id;
      const translated = tx(key);
      if (translated && translated !== key) return translated;
      return id.charAt(0).toUpperCase() + id.slice(1).replace(/-/g, " ");
    }
    try {
      if (window.I18N && typeof window.I18N.lang === "function" && window.I18N.lang() === "fr" && c.nameFr) return c.nameFr;
    } catch (e) {}
    if (c.name) return c.name;
    const key = "cat." + id;
    const translated = tx(key);
    if (translated && translated !== key) return translated;
    return id.charAt(0).toUpperCase() + id.slice(1).replace(/-/g, " ");
  }

  /* ------------------------------------------------ automatic currency rule
   * The interface language is auto-detected from the device (js/i18n.js) and
   * the currency follows it (owner request 2026-09-27):
   *
   *   French interface (fr, fr-FR, fr-BJ, ...)  -> CFA ONLY. The currency
   *     is locked: currency() always answers CFA, setCurrency() cannot talk
   *     the shop out of CFA, and the floating ₦/CFA pill stays hidden.
   *
   *   English interface (en, en-NG, en-US, default) -> prices open in ₦ NGN
   *     first on every page load (the "NGN" fallback below is what paints
   *     them), and the floating pill lets the shopper recalculate everything
   *     on screen in CFA on tap; that manual choice is remembered.
   *
   * NAIRA FIRST, STRICTLY (owner request). "Remembered" used to mean
   * localStorage forever, and jaura_currency is also written by the FRENCH
   * storefront (where CFA is forced) - so an English shopper could open the
   * shop in CFA without ever having asked for it: one French visit, or one
   * tap weeks ago, and every later English load painted CFA. The manual
   * choice is now scoped to the VISIT (sessionStorage + this tab's memory):
   *
   *   - a fresh visit in English always opens in ₦ Naira;
   *   - tapping CFA on the pill keeps CFA while the shopper browses
   *     (page to page, product to checkout) - the toggle stays useful;
   *   - the French lock never counts as a manual choice, so it cannot leak
   *     into an English session.
   */
  let _curManual = "";                       // this tab's live choice
  function manualCurrency() {
    if (_curManual) return _curManual;
    try { return sessionStorage.getItem(KEYS.currencyManual) || ""; } catch (e) { return ""; }
  }
  function rememberManualCurrency(pick) {
    // The French lock is the device's language talking, never the shopper.
    if (currencyLocked()) {
      _curManual = "";
      try { sessionStorage.removeItem(KEYS.currencyManual); } catch (e) {}
      return;
    }
    _curManual = pick;
    try { sessionStorage.setItem(KEYS.currencyManual, pick); } catch (e) { /* private mode */ }
  }
  function currencyLocked() {
    try {
      return !!(window.I18N && typeof window.I18N.lang === "function" && window.I18N.lang() === "fr");
    } catch (e) { return false; }
  }
  // The opening currency follows the shopper's locale when they have not
  // chosen one yet: a French or Benin (BJ) browser opens in CFA, a Nigerian
  // or other English browser opens in Naira. A manual tap on the pill (and
  // the French lock above) always wins over this guess - single currency on
  // screen at a time, never a dual NGN/CFA price string.
  function localeCurrency() {
    // Currency follows the ACTIVE language first (an explicit English choice
    // prices in Naira even on a French device, and vice versa), then the
    // device locale (French/Benin -> CFA, Nigerian/English -> NGN).
    try {
      const stored = manualCurrency();
      if (stored) return stored;
    } catch (e) { /* fall through */ }
    try {
      let active = null;
      if (typeof I18N !== "undefined" && I18N && typeof I18N.lang === "function") {
        active = I18N.lang();
      }
      if (active === "fr") return "CFA";
      if (active === "en") return "NGN";
    } catch (e) { /* fall through */ }
    try {
      const tags = (navigator.languages && navigator.languages.length
        ? navigator.languages : [navigator.language || ""])
        .map((tg) => String(tg || "").toLowerCase());
      for (let i = 0; i < tags.length; i += 1) {
        const tag = tags[i];
        if (!tag) continue;
        if (tag === "fr" || tag.indexOf("fr-") === 0 || tag.indexOf("-bj") >= 0) return "CFA";
        if (tag === "en" || tag.indexOf("en-") === 0 || tag.indexOf("-ng") >= 0) return "NGN";
      }
    } catch (e) { /* no navigator (tests): the English default below */ }
    return "NGN";
  }
  function currency() {
    if (currencyLocked()) return "CFA";
    if (!manualCurrency()) return localeCurrency();
    return localStorage.getItem(KEYS.currency) || "NGN";
  }
  function setCurrency(c) {
    const pick = currencyLocked() ? "CFA" : (c === "NGN" ? "NGN" : "CFA");
    localStorage.setItem(KEYS.currency, pick);
    rememberManualCurrency(pick);
    document.dispatchEvent(new CustomEvent("ja:currency"));
  }

  function money(n, cur = currency()) {
    const val = Math.round(Number(n) || 0);
    if (cur === "NGN") return "₦" + val.toLocaleString("en-NG");
    return val.toLocaleString("en-US") + " CFA";
  }

  /** Money with exact kobo/centimes, used for multi-variant price ranges.
   *
   * A range describes several DIFFERENT prices, not one rounded figure, so
   * it is formatted precisely ("₦1,800.00 – ₦2,500.00") while single prices
   * stay clean whole amounts. */
  function moneyExact(n, cur = currency()) {
    const val = Number(n) || 0;
    if (cur === "NGN") return "₦" + val.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return val.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + " CFA";
  }

  /** The formatted "₦1,800.00 – ₦2,500.00" label for a multi-variant item.
   *  Plain text on purpose: safe to escape and reuse on cards, the admin
   *  grid and aria labels alike. */
  function moneyRange(range, cur) {
    if (!range || !(range.max > range.min)) return "";
    const c = cur || range.cur || currency();
    return moneyExact(range.min, c) + " – " + moneyExact(range.max, c);
  }

  // Live Supabase rows and older mirrors may deliver option maps as JSON
  // strings. Normalize both spellings at the browser boundary as a final
  // guard; catalog.py performs the same normalization on the server.
  function optionMap(raw) {
    if (raw && typeof raw === "object") return raw;
    if (typeof raw === "string") {
      try { const parsed = JSON.parse(raw); return parsed && typeof parsed === "object" ? parsed : {}; }
      catch (e) { return {}; }
    }
    return {};
  }

  function priceOf(p, cur = currency(), variant = "") {
    let ngn = Number(p && p.priceNgn) || 0;
    let overridden = false;
    const overrides = optionMap(p && (p.optionPrices ?? p.option_prices));
    if (variant && Object.keys(overrides).length) {
      const fold = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const indexed = Object.fromEntries(Object.entries(overrides).map(([k, v]) => [fold(k), Number(v)]));
      const candidates = [variant, ...String(variant).split("·"), ...String(variant).split("·").map((x) => String(x).split(":").pop())];
      const match = candidates.map((x) => indexed[fold(x)]).find((v) => Number.isFinite(v) && v >= 0);
      if (match != null) { ngn = match; overridden = true; }
    }
    // A CFA view falls back to the CFA price the DATABASE holds for this row
    // whenever the live conversion cannot run. toCfa() deliberately returns 0
    // instead of inventing a rate, and 0 was then painted as the price: a
    // French-locale visitor — whose currency is LOCKED to F CFA by
    // currencyLocked(), so there is no ₦ to fall back to — saw "0 F CFA" on
    // every card until /api/site answered, and kept seeing it for the whole
    // visit if the FX upstream was down. The owner sets both figures per
    // product, so the stored price is a real number from the active catalogue
    // record, not a guess. (Owner directive 2026-10-19: French views must
    // "pull live real-time database prices in FCFA and sync accurately with
    // active catalog records".)
    if (overridden || ngn > 0) return cur === "NGN" ? ngn : (toCfa(ngn) || roundCfa(p && p.priceCfa));
    // No base price, but the variants are priced: sell "from" the cheapest
    // option. A variant-priced row with the base box left blank must never
    // read as ₦0 in sort/filter/cart maths.
    if (Object.keys(overrides).length) {
      const values = Object.values(overrides).map(Number)
        .filter((n) => Number.isFinite(n) && n > 0);
      if (values.length) {
        ngn = Math.min(...values);
        return cur === "NGN" ? ngn : (toCfa(ngn) || roundCfa(p && p.priceCfa));
      }
    }
    const cfa = roundCfa(p && p.priceCfa);
    return cur === "NGN" ? toNgn(cfa) : cfa;
  }
  function compareOf(p, cur = currency(), variant = "") {
    // Per-option "was" (strike-through) price wins when the chosen variant has
    // one set; otherwise the product-level compareNgn/compareCfa applies.
    let wasNgn = Number(p && p.compareNgn) || 0;
    const compares = optionMap(p && (p.optionCompareAt ?? p.option_compare_at));
    if (variant && Object.keys(compares).length) {
      const fold = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const indexed = Object.fromEntries(Object.entries(compares).map(([k, v]) => [fold(k), Number(v)]));
      const candidates = [variant, ...String(variant).split("·"), ...String(variant).split("·").map((x) => String(x).split(":").pop())];
      const match = candidates.map((x) => indexed[fold(x)]).find((v) => Number.isFinite(v) && v >= 0);
      if (match != null) wasNgn = match;
    }
    if (hasNgn(p)) {
      if (cur === "NGN") return wasNgn;
      return wasNgn > 0 ? toCfa(wasNgn) : 0;
    }
    return roundCfa(p.compareCfa);
  }
  function displayCur(p, cur = currency()) {
    // The active currency is a display choice, not a product property. A
    // CFA-native row must also be convertible to Naira when the shopper is
    // browsing in NGN; priceOf() performs that reverse conversion. Keeping
    // this function currency-preserving avoids mixed-currency cards/carts.
    return cur === "CFA" ? "CFA" : "NGN";
  }

  function foldedVariantKey(value) {
    return String(value == null ? "" : value).toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  /**
   * Price candidates a shopper can actually select.  An option-price map can
   * arrive under several historic aliases and keys may be either the raw
   * value ("Black") or the full selection ("Colour: Black").  Include the
   * base price only when an option is not explicitly priced; this makes a
   * fully priced Red/Black product show its real ₦1,800 – ₦2,500 range rather
   * than an unrelated fallback price.
   */
  function variantPriceValues(p, cur = displayCur(p)) {
    const overrides = optionMap(p && (p.optionPrices ?? p.option_prices));
    const entries = Object.entries(overrides || []).filter(([, value]) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0;
    });
    if (!entries.length) return [priceOf(p, cur)];

    const indexed = Object.fromEntries(entries.map(([key, value]) => [foldedVariantKey(key), Number(value)]));
    const opts = (p && Array.isArray(p.options) && p.options.length)
      ? p.options : ((p && Array.isArray(p.colors) && p.colors.length)
        ? [{ title: "Colour", values: p.colors }] : []);
    const values = [];
    let needsBase = !opts.length;
    opts.forEach((opt) => {
      (opt.values || []).forEach((value) => {
        const raw = String(value == null ? "" : value).trim();
        const titled = String(opt.title || "").trim() + ": " + raw;
        const found = indexed[foldedVariantKey(titled)] ?? indexed[foldedVariantKey(raw)];
        if (Number.isFinite(found)) values.push(cur === "NGN" ? found : toCfa(found));
        else needsBase = true;
      });
    });
    // Explicit full-combination overrides cannot always be inferred from the
    // individual option values. Include them too, then keep the base price for
    // any combination that did not have a direct override.
    entries.forEach(([key]) => values.push(priceOf(p, cur, key)));
    if (needsBase) values.push(priceOf(p, cur));
    return [...new Set(values.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value >= 0))];
  }

  function priceRangeOf(p, cur = displayCur(p)) {
    const values = variantPriceValues(p, cur);
    if (values.length < 2) return null;
    // A running store-wide flash sale applies to BOTH ends of the range, with
    // the same percentage and rounding the server bills.
    const flash = flashSalePercent();
    const priced = flash ? values.map((v) => flashUnit(v, cur, flash)) : values;
    const min = Math.min(...priced), max = Math.max(...priced);
    return max > min ? { min, max, cur } : null;
  }

  /** The label a priced product shows when neither the live conversion nor a
   *  stored F CFA figure could produce a number.
   *
   *  A French visitor whose currency is locked to F CFA, a row whose CFA column
   *  is still blank and a currency feed that has not answered yet used to add up
   *  to a literal "0 CFA" on the card - the exact artefact the owner reported.
   *  Zero is never a price here, so it is never printed as one: the card says
   *  the price is being confirmed and the cart still charges the row's real
   *  Naira value. */
  function priceOnRequest() {
    try {
      if (window.I18N && typeof window.I18N.t === "function") {
        const label = window.I18N.t("price.onRequest");
        if (label && label !== "price.onRequest") return label;
      }
    } catch (e) {}
    return inFrench() ? "Prix sur demande" : "Price on request";
  }

  function priceBits(now, was, cur) {
    if (!(Number(now) > 0)) {
      return `<span class="now price-pending">${priceOnRequest()}</span>`;
    }
    return was && was > now
      ? `<s>${money(was, cur)}</s><span class="now">${money(now, cur)}</span>`
      : `<span class="now">${money(now, cur)}</span>`;
  }
  function priceHTML(p) {
    const cur = displayCur(p);
    // ---- the scheduled STORE-WIDE FLASH SALE ----
    // When it is running, the card/PDP price IS the reduced price, struck
    // through against the normal one. When it is not (toggled off, not
    // started yet, or the end time has passed) this branch adds nothing:
    // the price block renders exactly as it always did, with no badge.
    const flash = flashSalePercent();
    const range = priceRangeOf(p, cur);
    if (range) {
      // "₦1,800.00 – ₦2,500.00": the exact, per-variant price span for a
      // multi-variant item (see moneyExact / moneyRange).
      //
      // Each amount is its OWN nowrap token (owner request 2026-10-05): a
      // money string can never be split across two lines, and if a range
      // truly cannot fit its card the break may only fall BETWEEN the two
      // whole amounts, never inside one ("₦1,800.00" + "–" + "₦2,500.00").
      // The two amounts are the only break points, so the separator RIDES with
      // the lower amount: rendered as a sibling it gave the line breaker a
      // second chance to break ("₦100,000.00" / "–" / "₦150,000.00" on a 320px
      // card). CSS puts each amount on its own flex item, and a flex line can
      // only ever break BETWEEN items - so the worst case is two lines, each
      // holding one whole amount (owner request 2026-10-05).
      return `<span class="price" data-price-for="${p.id}" data-price-state="range"><span class="now price-range"><span class="range-min">${moneyExact(range.min, cur)}<span class="range-separator" aria-hidden="true">–</span></span><span class="range-max">${moneyExact(range.max, cur)}</span></span></span>`;
    }
    const base = priceOf(p, cur);
    const now = flash ? flashUnit(base, cur, flash) : base;
    const was = compareOf(p, cur);
    const wasNow = flash && base > now ? Math.max(was, base) : was;
    const state = flash && base > now ? ' data-flash="1"' : "";
    return `<span class="price" data-price-for="${p.id}" data-price-state="exact"${state}>${priceBits(now, wasNow, cur)}</span>`;
  }

  function cart() {
    return read(KEYS.cart, []);
  }
  // Serialize cart writes in this tab. Two fast taps must validate the
  // cumulative cart, not two independent stale snapshots that each fit stock.
  let cartMutationQueue = Promise.resolve();
  let cartMutationGeneration = 0;
  function queueCartMutation(work) {
    const result = cartMutationQueue.then(work, work);
    cartMutationQueue = result.catch(() => {});
    return result;
  }
  // The stock probe's failure classes (Round 7). A DEFINITIVE answer is the
  // server saying no - out_of_stock / insufficient_stock / unknown_product,
  // or the matching 400/409 - and only those ever refuse the add. Everything
  // else (a timed-out or dropped request, a 429/5xx, the catalogue-read 503,
  // a stale CSRF token after a restart) is TRANSIENT: the shopper already
  // passed the local catalogue gate in addToCart/setQty, so after a retry
  // the line is kept locally and checkout - which re-validates and reserves
  // atomically on the server - stays the final word. That is what stops a
  // valid In Stock item from ever hearing "We couldn't verify current
  // stock. Please try again." over a cold/slow server, while a truly
  // out-of-stock item or variant is still blocked, with its own message.
  function cartValidationIsDefinitive(err) {
    const data = (err && err.data) || {};
    if (["out_of_stock", "insufficient_stock", "unknown_product"].includes(String(data.code || ""))) {
      return true;
    }
    const status = Number(err && err.status) || 0;
    return status === 400 || status === 409;
  }
  function cartValidationDelay(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
  }
  // Direct fallback for a page where JA_NET failed to load (a blocked or
  // truncated bundle): bootstrap the CSRF token the same way net.js does,
  // then ask /api/cart. Resolves { provisional: true } when even that cannot
  // reach the server - the caller's local stock gate has already run.
  async function directCartValidation(lines, method) {
    if (typeof fetch !== "function") return { ok: true, provisional: true };
    const signalFor = () => {
      try {
        if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
          return AbortSignal.timeout(15000);
        }
      } catch (e) { /* fall through to an unbounded request */ }
      return undefined;
    };
    const cfg = await fetch("/api/config", {
      credentials: "same-origin", cache: "no-store", signal: signalFor(),
    }).then((r) => r.json()).catch(() => null);
    const tok = (cfg && cfg.csrf) || "";
    const res = await fetch("/api/cart", {
      method: method || "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(tok ? { "X-CSRF-Token": tok } : {}),
      },
      body: JSON.stringify({ items: lines, currency: currency() }),
      signal: signalFor(),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error((data && data.error) || ("HTTP " + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data || { ok: true };
  }
  async function validateCartOnServer(items, method) {
    const lines = (Array.isArray(items) ? items : []).map((item) => ({
      id: String(item && item.id || ""),
      qty: Math.round(Number(item && item.qty) || 0),
      color: String(item && item.color || ""),
    }));
    const send = () => (window.JA_NET && typeof window.JA_NET.api === "function")
      ? window.JA_NET.api("/api/cart", {
        method: method || "POST",
        json: { items: lines, currency: currency() },
        // 15s, not 5s: the old 5s budget had to cover the CSRF bootstrap
        // AND the request on a cold dyno, so the first add after an idle
        // spell timed out and reported a verification failure for a
        // perfectly in-stock item.
        timeout: 15000,
      })
      : directCartValidation(lines, method || "POST");
    let refreshedCsrf = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await send();
      } catch (err) {
        if (cartValidationIsDefinitive(err)) throw err;
        // A stale cached CSRF token (server restart, rotated secret) reads
        // as 403: refresh it once and ask again inside the same add instead
        // of telling the shopper the stock could not be verified.
        if (Number(err && err.status) === 403 && !refreshedCsrf
            && window.JA_NET && typeof window.JA_NET.csrf === "function") {
          refreshedCsrf = true;
          try { await window.JA_NET.csrf(true); } catch (e) { /* retry anyway */ }
        }
        if (attempt < 2) await cartValidationDelay(600 * (attempt + 1));
      }
    }
    return { ok: true, provisional: true };
  }
  function stockLimitMessage() {
    // Never expose an exact remaining-unit count in customer-facing copy.
    return tx("cart.quantityUnavailable");
  }
  function cartServerError(err) {
    // The server answers in English with a machine code; the shopper reads the
    // active language. Stock shortages are deliberately numberless even when
    // the server includes availableStock for its own validation.
    const data = (err && err.data) || {};
    if (data.code === "out_of_stock") return tx("cart.oos");
    if (data.code === "insufficient_stock") return stockLimitMessage();
    if (err && (err.status === 409 || err.status === 400) && err.message) {
      const message = String(err.message || "");
      if (/only\s+\d+\s+items?\s+remaining|availableStock|remaining\s+in\s+stock/i.test(message)) {
        return stockLimitMessage();
      }
      return message;
    }
    return tx("cart.verifyFailed");
  }
  function notifyStockLimit(message, id, variant, err) {
    try {
      const data = err && err.data || {};
      window.dispatchEvent(new CustomEvent("ja:stock-limit", { detail: {
        id: String(id || ""), variant: String(variant || ""), message: String(message || ""),
        available: Number(data.availableStock), code: String(data.code || ""),
      } }));
    } catch (e) { /* inline UI is an enhancement; the toast remains */ }
  }
  function saveCart(items) {
    write(KEYS.cart, items);
    document.dispatchEvent(new CustomEvent("ja:cart"));
  }
  /** Is the referral programme switched ON? (GET /api/site -> referralEnabled)
   *
   *  The owner can disable the whole programme from Admin -> Marketing. When
   *  it is off the shop must behave as if it does not exist: no referral
   *  prompt in the welcome pop-up, no referral field on the checkout, no
   *  referral card after an order. Default ON so a site row that predates
   *  the flag (or an offline paint) keeps today's behaviour. */
  function referralEnabled() {
    const raw = _siteConfig ? _siteConfig.referralEnabled : undefined;
    return raw === undefined || raw === null ? true : !!raw;
  }
  /** The promotions master switch (promo codes, coupons, bulk discounts).
   *  GET /api/site -> promosEnabled. Default ON exactly like the referral
   *  flag, so a site row that predates the switch keeps today's behaviour. */
  function promosEnabled() {
    const raw = _siteConfig ? _siteConfig.promosEnabled : undefined;
    return raw === undefined || raw === null ? true : !!raw;
  }
  /** Global / store-wide bulk tiers are DISABLED (owner directive
   *  2026-12-10). They used to be read from the site row here, with a
   *  hardcoded {minQuantity: 15, percent: 10} fallback, and they priced
   *  EVERY product that had no offer of its own. Nothing prices from a
   *  shop-wide quantity tier any more: the function survives (empty) so old
   *  callers and cached bundles cannot resurrect the fallback, and so the one
   *  legitimate reader (the admin preview text) still has a shape to read.
   *
   *  Quantity discounts now come ONLY from a product's own bulkQty +
   *  bulkPercent (bulkPercentFor below). The scheduled store-wide flash sale
   *  is a separate mechanism - see flashSaleState(). */
  function bulkDiscountTiers() {
    return [];
  }
  /** DEPRECATED: always 0. The global volume tiers no longer exist. */
  function bulkPercent(qty) {
    return 0;
  }
  function bulkPercentFor(p, qty) {
    // STRICT per-product bulk discount: the product's OWN record must carry
    // BOTH bulkQty > 0 AND bulkPercent > 0. Order MORE than that threshold
    // (all its variants combined) and its configured percentage applies.
    // Anything else - a half-filled pair, a blank row, a product that never
    // had an offer - earns NOTHING. There is no shop-wide fallback.
    if (!promosEnabled()) return 0;      // promotions switched OFF in Admin
    const threshold = Math.round(Number(p && p.bulkQty) || 0);
    const percent = Math.round(Number(p && p.bulkPercent) || 0);
    if (threshold > 0 && percent > 0) {
      return Number(qty) > threshold ? Math.min(90, Math.max(1, percent)) : 0;
    }
    return 0;
  }
  /** The Store-Wide Sale, prepared for pricing: 15 -> "15% off".
   *
   *  The single wording used by the PDP prompt and the cart toast so the
   *  shopper reads the same sentence everywhere. */
  function flashSalePercentLabel(pct) {
    return tx("flash.label", { p: Math.round(Number(pct) || 0) });
  }

  /* ==================================================================
   * SCHEDULED STORE-WIDE FLASH SALE (owner request 2026-12-10)
   *
   * One switch in Admin -> Marketing: a percentage, a start and an end
   * datetime, and an optional banner line. While it is ON and the shop's
   * clock is inside the window, EVERY product price is reduced by that
   * percentage - cards, PDP, cart, checkout - with NO promo code. It is
   * explicitly labelled a Store-Wide Sale so it can never be confused with
   * a per-product bulk quantity discount.
   *
   * The site row (/api/site -> flashSale) is the source of truth and the
   * server bills the identical figures (api._checkout_items). The window is
   * re-evaluated HERE against the browser clock as well: an expired sale
   * stops painting at once, even on a page that has been open for hours.
   * ================================================================== */
  function flashSaleState() {
    const off = { active: false, enabled: false, percent: 0, banner: "" };
    const raw = _siteConfig && _siteConfig.flashSale;
    if (!raw || typeof raw !== "object") return off;
    const enabled = !!raw.enabled;
    const configured = Math.max(0, Math.min(90, Math.round(Number(raw.configuredPercent
      ?? raw.percent) || 0)));
    if (!enabled || configured <= 0) return off;
    const when = (value) => {
      const t = Date.parse(String(value || ""));
      return Number.isFinite(t) ? t : null;
    };
    // The server clock is authoritative for the OFFSET between the two
    // machines; the browser clock only moves it forward from page load. A
    // visitor whose phone clock is wrong still sees the sale the server says
    // is running - and still loses it when the server's end time passes.
    const started = when(raw.serverNow);
    const drift = started === null ? 0 : Date.now() - started;
    const now = Date.now() - drift;
    const start = when(raw.start);
    const end = when(raw.end);
    // Outside the window: no sale, but the switch is still ON (the admin may
    // have scheduled it for later), so the state reports that honestly while
    // pricing nothing.
    const idle = { active: false, enabled: true, percent: 0, banner: "" };
    if (start !== null && now < start) return idle;
    if (end !== null && now >= end) return idle;
    return {
      active: true,
      enabled: true,
      percent: configured,
      start: String(raw.start || ""),
      end: String(raw.end || ""),
      banner: String(raw.banner || "").trim()
        || `Flash Sale — ${configured}% Off Everything!`,
    };
  }
  /** The live flash-sale percentage (0 when not running). */
  function flashSalePercent() {
    const state = flashSaleState();
    return state.active ? state.percent : 0;
  }
  /** Apply the store-wide flash sale to a unit price.
   *
   *  Exactly the server's arithmetic (api._checkout_items): a plain
   *  percentage with ordinary rounding for Naira, and the clean 50-step
   *  ceiling for CFA - so the tag, the cart and the receipt always agree. */
  function flashUnit(unit, cur, percent) {
    const pct = Number(percent) || 0;
    if (!pct || !(Number(unit) > 0)) return unit;
    const reduced = Number(unit) * (100 - pct) / 100;
    return cur === "CFA" ? roundCfa(reduced) : Math.round(reduced);
  }
  /** A flash-sale unit price WITHOUT the flash sale applied.
   *
   *  Used to strike through an honest "was": the storefront never trusts a
   *  browser-computed "before" against the server's, so this is display only.
   */
  function flashWasUnit(p, cur, variant = "") {
    return priceOf(p, cur, variant);
  }
  function stockFold(s) {
    return String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]/g, "");
  }
  function stockVariantValues(variant) {
    const v = String(variant || "");
    if (!v || v === "__default__") return [];
    const out = [];
    v.split(/[·;|]/).forEach((part) => {
      const p = String(part || "").trim();
      if (!p) return;
      const ci = p.indexOf(":");
      const val = (ci >= 0 ? p.slice(ci + 1) : p).trim();
      if (val) out.push(val);
    });
    return out;
  }
  // The ONE real stock number a card, a PDP, the cart and the deals page all
  // read (variant-aware, database-backed). cardHTML shows it as "Only N left"
  // while the shelf is short, so Add to Cart and the count can never disagree;
  // sold out stays its own explicit pill rather than a vanished card.
  function _variantStockMap(p) {
    const primary = (p && p.optionStockStatus && Object.keys(p.optionStockStatus).length)
      ? p.optionStockStatus : (p && p.optionStock);
    return (primary && typeof primary === "object" && !Array.isArray(primary)) ? primary : null;
  }
  function _mapHasPositiveStock(map) {
    if (!map) return false;
    return Object.keys(map).some((key) => {
      const raw = map[key];
      if (raw === null || raw === undefined || raw === "") return true; // untracked
      if (typeof raw === "string" && raw.toLowerCase() === "in") return true;
      return Number(raw) > 0;
    });
  }
  // Product-level availability for PDP / cards: active variants FIRST (any
  // variant with stock makes the product buyable), parent stock only when there
  // are no variants. Overrides a stale parent stock_status="out" flag so a
  // zeroed parent can never hide variants that still have units.
  function productAvailableUnits(idOrProduct) {
    const p = typeof idOrProduct === "string" ? product(idOrProduct) : idOrProduct;
    if (!p) return 0;
    const map = _variantStockMap(p);
    if (map && Object.keys(map).length) {
      let sum = 0;
      Object.keys(map).forEach((key) => {
        const raw = map[key];
        if (raw === null || raw === undefined || raw === "") return;
        if (typeof raw === "string" && raw.toLowerCase() === "in") { sum += 9999; return; }
        const n = Number(raw);
        if (Number.isFinite(n) && n > 0) sum += n;
      });
      return sum;
    }
    return Math.max(0, Math.round(Number(p.stock_available != null ? p.stock_available : p.stock) || 0));
  }
  function stockFor(idOrProduct, variant) {
    const p = typeof idOrProduct === "string" ? product(idOrProduct) : idOrProduct;
    if (!p) return 0;
    // An explicit whole-product OFF wins over any quantity only when there are
    // no active variants with stock. A stale parent stock_status ("out") must
    // never make an in-stock variant or a multi-variant product unsellable.
    if (String(p.stock_status || p.stockStatus || "").toLowerCase() === "out"
        && !_mapHasPositiveStock(_variantStockMap(p))) {
      return 0;
    }
    // Per-variant availability from the public map. Current responses carry
    // exact integer counts; the status-only compatibility map uses 0 or a
    // sentinel. A variant marked "out" always reads 0, regardless of the
    // product-level quantity.
    const status = p.optionStockStatus;
    if (status && typeof status === "object" && !Array.isArray(status) && Object.keys(status).length) {
      const foldedStatus = {};
      Object.keys(status).forEach((k) => {
        const fk = stockFold(k);
        if (fk) foldedStatus[fk] = status[k] == null ? 9999 : Math.max(0, Math.round(Number(status[k]) || 0));
      });
      const wholeStatus = stockFold(variant);
      if (wholeStatus && Object.prototype.hasOwnProperty.call(foldedStatus, wholeStatus)) return foldedStatus[wholeStatus];
      const statusVals = stockVariantValues(variant);
      for (let i = 0; i < statusVals.length; i += 1) {
        const fk = stockFold(statusVals[i]);
        if (fk && Object.prototype.hasOwnProperty.call(foldedStatus, fk)) return foldedStatus[fk];
      }
    }
    // No stored count at all (null/undefined) means "not tracked on this
    // row", never a false out-of-stock: only an explicit 0 (or the manual
    // lock above) blocks a sale.
    const base = (p.stock === null || p.stock === undefined)
      ? 9999
      : Math.max(0, Math.round(Number(p.stock) || 0));
    const selectedVariant = !!String(variant || "").trim()
      && String(variant || "").trim() !== "__default__";
    const os = p.optionStock;
    if (!os || typeof os !== "object" || !Object.keys(os).length) {
      return base;
    }
    const vals = stockVariantValues(variant);
    if (!vals.length) return selectedVariant ? 0 : base;
    const folded = {};
    Object.keys(os).forEach((k) => {
      const fk = stockFold(k);
      if (fk) folded[fk] = os[k] == null ? 9999 : Math.max(0, Math.round(Number(os[k]) || 0));
    });
    const whole = stockFold(variant);
    if (whole && Object.prototype.hasOwnProperty.call(folded, whole)) return folded[whole];
    for (let i = 0; i < vals.length; i += 1) {
      const fk = stockFold(vals[i]);
      if (fk && Object.prototype.hasOwnProperty.call(folded, fk)) return folded[fk];
    }
    // A selected but unmapped variant has no assigned inventory. Falling
    // back to the product total would let it borrow another variant's stock.
    return selectedVariant ? 0 : base;
  }
  function cartQtyFor(id, variant) {
    const items = cart().filter((i) => i.id === id);
    if (variant === undefined) {
      return items.reduce((n, i) => n + (Number(i.qty) || 0), 0);
    }
    const want = variant === "__default__" ? "" : String(variant || "");
    return items
      .filter((i) => String(i.color || "") === want)
      .reduce((n, i) => n + (Number(i.qty) || 0), 0);
  }
  function stockLeft(idOrProduct, variant) {
    const p = typeof idOrProduct === "string" ? product(idOrProduct) : idOrProduct;
    if (!p) return 0;
    const v = variant === undefined ? "" : variant;
    const avail = stockFor(p, v);
    const inCart = cartQtyFor(p.id, v);
    return Math.max(0, avail - inCart);
  }
  function stockProblems() {
    // Aggregate duplicate lines (including different custom notes) against
    // the same product/variant pool. Checkout uses this as an early UX guard;
    // the API repeats the check against live stock and atomic reservation.
    const groups = {};
    cart().forEach((i) => {
      const key = String(i.id) + "\u0000" + String(i.color || "");
      if (!groups[key]) {
        groups[key] = { id: i.id, variant: String(i.color || ""), requested: 0 };
      }
      groups[key].requested += Number(i.qty) || 0;
    });
    const out = [];
    Object.keys(groups).forEach((key) => {
      const g = groups[key];
      const p = product(g.id);
      if (!p) return;
      const available = stockFor(p, g.variant);
      if (available <= 0 || g.requested > available) {
        out.push({
          id: g.id,
          name: displayName(p) || p.name || g.id,
          variant: g.variant,
          available,
          requested: g.requested,
          left: Math.max(0, available - g.requested),
          asked: g.requested,
        });
      }
    });
    return out;
  }
  function stockProblemLine(problems) {
    let list = problems;
    if (list && !Array.isArray(list)) list = [list];
    if (!list) list = stockProblems();
    if (!list.length) return "";
    const problem = list[0] || {};
    const available = Math.max(0, Math.floor(Number(problem.available) || 0));
    if (available <= 0) return tx("cart.oos");
    return stockLimitMessage();
  }
  function bulkUnit(p, qty, cur, variant = "") {
    const unit = priceOf(p, cur, variant);
    const percent = bulkPercentFor(p, qty);
    if (!percent) return unit;
    const discounted = unit * (100 - percent) / 100;
    // CFA always lands on a clean 50 step, a discounted unit included:
    // 2,150 at -10% is 1,935 raw and 1,950 on the tag, and the server
    // (api._checkout_items) bills the identical figure. Naira is the exact
    // base currency and keeps ordinary rounding.
    return cur === "CFA" ? roundCfa(discounted) : Math.round(discounted);
  }
  /** What one unit actually costs TODAY: the product's own bulk discount
   *  first, then the store-wide flash sale on top - the same order and the
   *  same rounding as api._checkout_items. Never rounds up against the
   *  shopper. */
  function payUnitOf(p, qty, cur, variant = "") {
    const afterBulk = bulkUnit(p, qty, cur, variant);
    const flash = flashSalePercent();
    return flash ? flashUnit(afterBulk, cur, flash) : afterBulk;
  }
  /** The line tags a cart/checkout row shows, in one place so every screen
   *  says the same thing: a per-product BULK tag (quantities) and a
   *  STORE-WIDE SALE tag (the flash sale) are never merged into one label. */
  function lineTags(i, t) {
    const say = typeof t === "function" ? t : tx;
    const out = [];
    if (i && i.bulkPercent) out.push(`<em class="bulk-tag">${say("bulk.label")} ${i.bulkPercent}%</em>`);
    const pct = Number(i && i.flashPercent) || flashSalePercent();
    if (i && i.flashPercent) out.push(`<em class="flash-tag">${say("flash.label", { p: pct })}</em>`);
    return out.join(" ");
  }

  function addToCart(id, qty = 1, color = "", note = "") {
    const scheduledGeneration = cartMutationGeneration;
    const cleanNote = String(note || "").trim().slice(0, 300);
    return queueCartMutation(async () => {
      if (scheduledGeneration !== cartMutationGeneration) return false;
      if (_siteConfig.store_active === false) {
        paintStoreStatus(false);
        toast(tx("store.paused"));
        return false;
      }
      const p = product(id);
      const want = Math.max(1, Math.round(Number(qty) || 1));
      if (!p) {
        toast(tx("cart.oos"));
        return false;
      }
      const available = stockFor(p, String(color || ""));
      const alreadyInCart = cartQtyFor(id, String(color || ""));
      const remaining = Math.max(0, available - alreadyInCart);
      if (available <= 0) {
        toast(tx("cart.oos"));
        notifyStockLimit("Out of Stock", id, color, null);
        return false;
      }
      if (want > remaining) {
        const message = stockLimitMessage();
        toast(message);
        notifyStockLimit(message, id, color, null);
        return false;
      }
      const items = cart().map((item) => ({ ...item }));
      const found = items.find((item) => item.id === id
        && String(item.color || "") === String(color || "")
        && String(item.note || "") === cleanNote);
      if (found) found.qty = Math.max(0, Number(found.qty) || 0) + want;
      else items.push({ id, qty: want, color: String(color || ""), ...(cleanNote ? { note: cleanNote } : {}) });
      try {
        await validateCartOnServer(items, "POST");
      } catch (err) {
        const message = cartServerError(err);
        toast(message);
        if (err && err.data && ["out_of_stock", "insufficient_stock"].includes(err.data.code)) {
          notifyStockLimit(message, id, color, err);
        }
        return false;
      }
      // Checkout/clear may complete while the stock probe is in flight.
      if (scheduledGeneration !== cartMutationGeneration) return false;
      saveCart(items);
      track("cart", { id, name: p.name, qty: want, variant: color });
      // Meta AddToCart: pixel + server (same event id, so Meta counts one add).
      try {
        if (window.JA_META) {
          const cur = currency();
          window.JA_META.addToCart({ id: p.id, name: p.name }, {
            qty: want,
            price: priceOf(p, cur, color),
            currency: cur,
          });
        }
      } catch (e) {}
      const totalQty = cartQtyFor(id);
      const bulkPct = bulkPercentFor(p, totalQty);
      if (bulkPct) toast(tx("cart.bulkApplied", { p: bulkPct }));
      openMini();
      return true;
    });
  }
  function setQty(id, color, qty, note = "") {
    const scheduledGeneration = cartMutationGeneration;
    return queueCartMutation(async () => {
      if (scheduledGeneration !== cartMutationGeneration) return false;
      const want = Math.round(Number(qty) || 0);
      const current = cart();
      const cleanNote = String(note || "").trim().slice(0, 300);
      const matches = (item) => item.id === id
        && String(item.color || "") === String(color || "")
        && String(item.note || "") === cleanNote;
      if (want <= 0) {
        saveCart(current.filter((item) => !matches(item)));
        return true;
      }
      const previous = current.find(matches);
      const items = current.map((item) => ({ ...item }));
      const next = items.find(matches);
      if (!next) return false;
      const priorQty = Math.max(0, Number(previous && previous.qty) || 0);
      next.qty = want;
      // Decreases/removals always remain possible, including when a supplier
      // has since reduced stock. Increases must stay within the exact shelf
      // count after accounting for other cart lines in the same pool.
      if (want > priorQty) {
        const p = product(id);
        const available = stockFor(p, String(color || ""));
        const reservedByOthers = Math.max(0, cartQtyFor(id, String(color || "")) - priorQty);
        const remaining = Math.max(0, available - reservedByOthers);
        if (available <= 0) {
          toast("Out of Stock");
          notifyStockLimit("Out of Stock", id, color, null);
          return false;
        }
        if (want > remaining) {
          const message = stockLimitMessage();
          toast(message);
          notifyStockLimit(message, id, color, null);
          return false;
        }
        try {
          await validateCartOnServer(items, "PUT");
        } catch (err) {
          const message = cartServerError(err);
          toast(message);
          if (err && err.data && ["out_of_stock", "insufficient_stock"].includes(err.data.code)) {
            notifyStockLimit(message, id, color, err);
          }
          return false;
        }
      }
      if (scheduledGeneration !== cartMutationGeneration) return false;
      saveCart(items);
      return true;
    });
  }
  function clearCart() {
    cartMutationGeneration += 1;
    saveCart([]);
  }
  function cartCount() { return cart().reduce((n, i) => n + i.qty, 0); }
  /** Persisted wishlist ids, sanitized before anyone counts them.
   *
   *  A previous build could leave anything in localStorage (a bare string,
   *  a number, duplicates, empty entries) and every reader trusted it raw:
   *  `[].length`-style counting then showed a phantom "1" in the dock for a
   *  shopper whose wishlist page was perfectly empty. Only a deduplicated
   *  list of non-empty string ids is ever handed back, so the stored shape
   *  can never inflate the count. */
  function wish() {
    const raw = read(KEYS.wish, []);
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    raw.forEach((entry) => {
      const id = String(entry == null ? "" : entry).trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push(id);
    });
    return out;
  }
  function isWished(id) { return wish().includes(String(id == null ? "" : id).trim()); }
  function toggleWish(id) {
    if (!id) return;
    const key = String(id).trim();
    if (!key) return;
    const w = wish();
    const i = w.indexOf(key);
    if (i >= 0) w.splice(i, 1);
    else w.unshift(key);
    write(KEYS.wish, w);
    document.dispatchEvent(new CustomEvent("ja:wish"));
    toast(i >= 0 ? tx("toast.unwish") : tx("toast.wish"));
  }
  function wishDetailed() {
    return wish().map((id) => product(id)).filter(Boolean);
  }
  /** The ONLY number the wishlist badge may show.
   *
   *  It is the catalogue-verified wishlist - the same rows the wishlist
   *  page renders - so an id whose product was deleted or unpublished can
   *  never reappear as a phantom "1" over an empty page. Before the
   *  catalogue has landed (products() empty) the sanitized persisted list
   *  is the honest count; refreshChrome() re-runs on ja:catalog, so the
   *  badge corrects itself the moment the verified rows arrive. Empty
   *  persisted state is always exactly 0. */
  function wishCount() {
    let known = [];
    try { known = products(); } catch (e) { known = []; }
    if (known && known.length) return wishDetailed().length;
    return wish().length;
  }
  function cartDetailed(cur) {
    const forcedCur = arguments.length && (cur === "NGN" || cur === "CFA") ? cur : "";
    const activeCur = forcedCur || currency();
    return cart().map((i) => {
      const p = product(i.id);
      if (!p) return null;
      // Storefront cart/reminder views use ONE active currency. Checkout
      // passes an explicit method-derived currency, which still wins here and
      // keeps order currency, Sheets and accounting routing unchanged.
      const useCur = activeCur;
      const unit = priceOf(p, useCur, i.color);
      const qtyAll = cartQtyFor(i.id);
      const bulkPct = bulkPercentFor(p, qtyAll);
      const bulk = bulkPct > 0;
      // The store-wide flash sale is priced on top of any per-product bulk
      // discount, exactly like the server's checkout.
      const flashPct = flashSalePercent();
      const payUnit = flashPct
        ? flashUnit(bulkUnit(p, qtyAll, useCur, i.color), useCur, flashPct)
        : bulkUnit(p, qtyAll, useCur, i.color);
      return {
        ...i, product: p, cur: useCur, unit, bulk, bulkPercent: bulkPct,
        flash: !!(flashPct && !bulk), flashPercent: flashPct ? flashPct : 0,
        payUnit, line: payUnit * i.qty,
      };
    }).filter(Boolean);
  }
  function cartTotal(cur) {
    const items = arguments.length ? cartDetailed(cur) : cartDetailed();
    return items.reduce((n, i) => {
      return n + payUnitOf(i.product, cartQtyFor(i.id), i.cur || cur || currency(), i.color) * i.qty;
    }, 0);
  }

  /** Repaint every visible price after the site row changes.
   *
   *  A flash sale starting or EXPIRING must not leave a stale tag on screen:
   *  cards, the PDP price block, the mini-cart and the cart page are all
   *  repainted from the live state. Anything that renders itself from
   *  cartDetailed() (checkout, receipts) listens for ja:cart / ja:rerender. */
  function repaintPrices() {
    try {
      const flash = flashSalePercent();
      document.querySelectorAll("[data-price-for]").forEach((el) => {
        const id = el.getAttribute("data-price-for");
        const row = product(id);
        if (!row) return;
        const cur = displayCur(row);
        const now = payUnitOf(row, 1, cur);
        // The struck-through "was" is the bigger of the row's own compare-at
        // price and its pre-flash price, so the saving reads honestly.
        const was = compareOf(row, cur);
        const preFlash = flash ? flashWasUnit(row, cur) : 0;
        el.dataset.priceState = "exact";
        if (flash && preFlash > now) el.dataset.flash = "1";
        else delete el.dataset.flash;
        el.innerHTML = priceBits(now, Math.max(was, preFlash), cur);
      });
      paintFlashBadges();
      try { paintMini(); } catch (e) {}
      document.dispatchEvent(new CustomEvent("ja:prices"));
    } catch (e) { /* no prices on this page */ }
  }

  /** A terse, consistent sale label: "Store-Wide Sale · 15% off".
   *
   *  NEVER "bulk": a quantity discount belongs to one product and is tagged
   *  "Bulk"; this one is the shop-wide flash sale and says so. */
  function flashLabel() {
    const state = flashSaleState();
    if (!state.active) return "";
    return tx("flash.label", { p: state.percent });
  }

  /** Paint (or clear) the store-wide sale badges and banner.
   *
   *  Clearing matters as much as painting: when the owner toggles the sale
   *  off, or the end time passes, every badge, ribbon and banner line is
   *  removed on the next repaint - no leftover "15% off" anywhere. */
  function paintFlashBadges() {
    const state = flashSaleState();
    const label = flashLabel();
    // Product cards: one small ribbon beside the price, never on the photo
    // (the photo already carries the owner's own badge).
    try {
      document.querySelectorAll(".card").forEach((card) => {
        const host = card.querySelector(".card-body");
        const existing = card.querySelector("[data-flash-badge]");
        if (!host || !state.active) { if (existing) existing.remove(); return; }
        if (!existing) {
          const el = document.createElement("div");
          el.className = "flash-badge";
          el.setAttribute("data-flash-badge", "1");
          el.textContent = label;
          const price = host.querySelector(".price");
          if (price) price.insertAdjacentElement("afterend", el);
          else host.appendChild(el);
        } else {
          existing.textContent = label;
        }
      });
      // The product page's sale line (between the stock line and the
      // per-product bulk prompt), repainted with the live wording.
      document.querySelectorAll("[data-flash-hint]").forEach((el) => {
        el.textContent = state.active ? (state.banner || label) : "";
        el.hidden = !state.active;
        el.classList.toggle("is-on", !!state.active);
      });
      // The moving banner advertises the sale while it is running; it is
      // built by convBannerHTML(), so a repaint here is all that is needed.
      try { paintConvBanner(); } catch (e) {}
      document.body.classList.toggle("flash-sale-on", !!state.active);
    } catch (e) {}
  }

  /** Show the single site toast. `options.kind` may be "success" or
   *  "error"; admin saves use success (green) so a confirmed write is
   *  unmistakable at a glance, while storefront notices stay neutral. */
  function toast(msg, options) {
    let el = document.querySelector(".toast");
    if (!el) {
      el = document.createElement("div");
      el.className = "toast";
      document.body.appendChild(el);
    }
    const kind = (options && typeof options === "object")
      ? String(options.kind || "").toLowerCase() : "";
    if (kind) el.setAttribute("data-kind", kind);
    else el.removeAttribute("data-kind");
    el.classList.toggle("is-success", kind === "success");
    el.classList.toggle("is-error", kind === "error");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 2200);
  }

  /** A confirmed save: green, same duration, same single toast element. */
  function success(msg) {
    toast(msg, { kind: "success" });
  }

  function upsertProduct(p) {
    const next = { ...(p || {}) };
    // Stamp a creation time on a brand-new row, so the Marketing rotation
    // can order the catalogue newest-to-oldest even for a product the admin
    // desk has only just created locally (the server's created_at wins the
    // moment the row lands - it is database-owned and never overwritten).
    if (next.id && !next.created_at && !next.createdAt
        && !(products() || []).some((existing) => existing && existing.id === next.id)) {
      next.created_at = new Date().toISOString();
    }
    // Stock travels under two aliases (stock / stock_quantity) and the
    // server prefers stock_quantity. Keep them in lock-step here, exactly
    // like catalog.normalize, so a caller that only sets one can never let
    // a stale copy of the other win on the server.
    if (next.stock_quantity != null) next.stock = next.stock_quantity;
    else if (next.stock != null) next.stock_quantity = next.stock;
    // The cover photo travels under image / image_url / imageUrl. A save
    // that sets only one spelling used to let a STALE copy of the others
    // (carried over from the existing row the caller spread in) outlive the
    // new photo - the server then picked the stale one back up. When the
    // caller sets a fresh cover, overwrite every alias; when only an alias
    // is set, promote it to the cover the same way catalog.normalize does.
    if (next.image) {
      next.image_url = next.image;
      next.imageUrl = next.image;
    } else if (next.image_url || next.imageUrl) {
      next.image = next.image_url || next.imageUrl;
      next.image_url = next.image;
      next.imageUrl = next.image;
    }
    if (Number(next.priceNgn) > 0) {
      next.priceCfa = toCfa(next.priceNgn);
      next.compareCfa = Number(next.compareNgn) > 0 ? toCfa(next.compareNgn) : null;
    }
    // 1. show it immediately, 2. push it to the server (queued if offline)
    // The editor's opened-at token rides ONLY on the request - it must never
    // live in the local copy, or a later outbox retry would carry a stale
    // token forever. The server uses it as a NON-BLOCKING receipt (was the row
    // moved on since this editor opened? then say so afterwards), never as a
    // reason to refuse the save: saves are last-write-wins and always land.
    const baseUpdatedAt = String(next.baseUpdatedAt || "").trim();
    delete next.baseUpdatedAt;
    // The opened-at row copy travels on the REQUEST only, for the server's
    // per-field merge. It must never live in the local copy: a later outbox
    // retry would otherwise carry a base that is hours old and merge against
    // a row nothing like the one the admin actually edited.
    const mergeBase = next.mergeBase && typeof next.mergeBase === "object" ? next.mergeBase : null;
    delete next.mergeBase;
    // ...and which fields the admin actually touched, for the same request.
    // Never persisted locally: a retry hours later must not claim the admin
    // edited fields they never opened.
    const mergeFields = Array.isArray(next.mergeFields) ? next.mergeFields.slice() : null;
    delete next.mergeFields;
    const custom = read(KEYS.custom, []);
    const i = custom.findIndex((x) => x.id === next.id);
    if (i >= 0) custom[i] = next;
    else custom.unshift(next);
    write(KEYS.custom, custom);
    markPending(next.id);
    if (!window.JA_NET) return Promise.resolve({ ok: false, offline: true });
    // Replace any older queued save for this same product id so clicking
    // Retry Save never stacks duplicate/stale payloads in the outbox.
    try {
      if (window.JA_NET.discard) {
        window.JA_NET.discard((job) => {
          if (!job || job.method !== "POST") return false;
          if (!/^api\/admin\/products\/?$/.test(String(job.url || ""))) return false;
          try {
            const body = typeof job.body === "string" ? JSON.parse(job.body) : null;
            return !!(body && body.product && String(body.product.id || "") === String(next.id));
          } catch (e) { return false; }
        });
      }
    } catch (e) {}
    return window.JA_NET.api("api/admin/products", {
      method: "POST",
      json: {
        product: Object.assign(
          {},
          next,
          baseUpdatedAt ? { baseUpdatedAt: baseUpdatedAt } : {},
          // Only ship a base copy that really is the row being saved, so a
          // stale or foreign one can never drive a merge.
          mergeBase && String(mergeBase.id) === String(next.id) ? { mergeBase: mergeBase } : {},
          mergeBase && mergeFields ? { mergeFields: mergeFields } : {},
        ),
      },
      queue: true,
      label: "Product",
      // A product save is a photo verification, a database write and a
      // read-back on a free Render instance: it needs more than the 5 s
      // default, or every save is aborted mid-flight, queued and re-sent
      // from scratch (the "saved in the portal, never in the shop" report).
      // 30 s stays under gunicorn's 45 s worker timeout.
      timeout: 30000,
      onDone: (data) => { if (data && data.product) applyServerProduct(data.product); },
    }).then((d) => {
      // A queued job is not confirmed yet. Keep the editor open and let the
      // durable outbox retry quietly; transient timeout warnings were noisy
      // and routinely reported a failure for saves the server then completed.
      // A server that ANSWERED and refused is different: its reason rides
      // along so the editor can print it instead of pretending the save is
      // merely waiting for signal.
      if (d && d.queued) return { ok: false, queued: true, silent: !(d && d.error), error: (d && d.error) || "" };
      if (d && d.ok === false) {
        toast((d && d.error) || "Could not save the product. No changes are live.");
        return { ok: false, error: d.error || "Could not save the product." };
      }
      // A CONFIRMED save must drop its KEYS.custom entry immediately. onDone
      // only fires for a later outbox flush, so a successful first-try save
      // used to leave the id in jaura_custom_products forever — the Account
      // tab then kept saying "N change(s) are waiting for a connection."
      if (d && d.product) applyServerProduct(d.product);
      else clearPending(next.id);
      if (d && d.mirrored === false) {
        toast("Saved on the server only — not yet on the cloud copy. Tap Retry now.");
      }
      return { ok: true, data: d, mirrored: d && d.mirrored };
    })
      .catch((err) => {
        if (err && err.status === 401) { toast("Session expired — sign in again."); return { ok: false, error: err.message }; }
        const msg = err && err.error ? err.error : "Could not save the product. No changes are live.";
        toast(msg);
        return { ok: false, error: msg };
      });
  }
  function removeProduct(id) {
    write(KEYS.custom, read(KEYS.custom, []).filter((p) => p.id !== id));
    const deleted = read(KEYS.deleted, []);
    if (!deleted.includes(id)) deleted.push(id);
    write(KEYS.deleted, deleted);
    saveCart(cart().filter((i) => i.id !== id));
    write(KEYS.wish, wish().filter((x) => x !== id));
    // remove it from the in-memory catalogue so it disappears at once
    seed = seed.filter((p) => p.id !== id);
    if (Array.isArray(window.JA_SEED)) window.JA_SEED = window.JA_SEED.filter((p) => p.id !== id);
    // A queued save for this id can land AFTER the delete (the phone's
    // outbox retries every 45s) and resurrect the product, because every
    // save clears the delete tombstone by design. Purge the id's queued
    // saves BEFORE enqueuing the DELETE so the delete is always the last
    // word to reach the server.
    try {
      if (window.JA_NET && window.JA_NET.discard) {
        window.JA_NET.discard((job) => {
          if (!job || job.method !== "POST") return false;
          if (!/^api\/admin\/products\/?$/.test(String(job.url || ""))) return false;
          try {
            const body = typeof job.body === "string" ? JSON.parse(job.body) : null;
            return !!(body && body.product && String(body.product.id || "") === String(id));
          } catch (e) { return false; }
        });
      }
    } catch (e) {}
    if (!window.JA_NET) return Promise.resolve({ ok: false });
    return window.JA_NET.api("api/admin/products/" + encodeURIComponent(id) + "?permanent=1", {
      // A permanent delete runs the tombstone RPC plus storage purging; it
      // must not be cut off at the 5 s default (an aborted delete that the
      // server then completes is exactly how a "deleted" product came back).
      method: "DELETE", queue: true, label: "Permanently delete", timeout: 30000,
    }).then((d) => {
      // Two different "queued" answers meet here. The server's own async
      // delete answers {queued: true, deleteMode: "queued", jobId} - it HAS
      // accepted the permanent delete and is purging it on its background
      // queue, so the product is already hidden. The offline outbox answer
      // has no deleteMode: the request never reached the server. Never
      // confuse the two.
      if (d && d.queued && d.deleteMode === "queued") {
        return {
          ok: true, queued: true, jobId: d.jobId, mode: "queued",
          permanent: true, deleteMode: d.deleteMode,
          rowDeleted: !!d.rowDeleted, tombstoned: !!d.tombstoned,
        };
      }
      if (d && d.queued) {
        return {
          ok: false, queued: true, permanent: true,
          error: "Could not reach the server. The permanent deletion is queued on this device and will retry.",
        };
      }
      if (d && d.ok === false) {
        return { ok: false, permanent: true, error: d.error || "Could not permanently delete the product." };
      }
      // The owner chose permanent deletion for this shared action. It never
      // sends a newly deleted product to the legacy Trash / Recycler.
      return {
        ok: true, permanent: true, mode: "permanent",
        deleteMode: d && d.deleteMode,
        rowDeleted: !!(d && d.rowDeleted),
        tombstoned: !!(d && d.tombstoned),
      };
    }).catch((err) => ({ ok: false, permanent: true, error: (err && err.error) || "Could not permanently delete the product." }));
  }
  function importProducts(list) {
    list.forEach(upsertProduct);
  }

  function orders() { return read(KEYS.orders, []); }
  function customer() {
    return read(KEYS.customer, null);
  }
  function setCustomer(info) {
    const email = String(info?.email || "").trim().toLowerCase();
    if (!email) return null;
    const rec = { email, name: String(info.name || "").trim(), at: new Date().toISOString() };
    write(KEYS.customer, rec);
    return rec;
  }
  function logoutCustomer() {
    localStorage.removeItem(KEYS.customer);
  }
  function ordersForEmail(email) {
    const e = String(email || "").trim().toLowerCase();
    if (!e) return [];
    return orders().filter((o) => String(o.customer?.email || "").trim().toLowerCase() === e);
  }

  function proofs() { return read("jaura_proofs", {}); }
  function saveProof(id, dataUrl) {
    if (!id || !dataUrl) return;
    try {
      const all = proofs();
      all[id] = dataUrl;
      write("jaura_proofs", all);
    } catch (e) {
      try { write("jaura_proofs", { [id]: dataUrl }); } catch (e2) {}
    }
  }
  function getProof(id, fallback) {
    const p = proofs()[id];
    if (p && String(p).length > 8) return p;
    if (fallback && String(fallback).length > 8) return fallback;
    return "";
  }
  function dataUrlToBlob(dataUrl) {
    try {
      const parts = String(dataUrl).split(",");
      const mime = (parts[0].match(/:(.*?);/) || [null, "image/jpeg"])[1];
      const bin = atob(parts[1] || "");
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return new Blob([arr], { type: mime });
    } catch (e) {
      return null;
    }
  }

  /* The receipt keeps its own type: a PDF must not be renamed .jpg. */
  function proofFileName(orderId, blob) {
    const type = String((blob && blob.type) || "").toLowerCase();
    const name = String((blob && blob.name) || "").toLowerCase();
    let ext = "jpg";
    if (type === "application/pdf" || /\.pdf$/.test(name)) ext = "pdf";
    else if (/word|msword|document/.test(type) || /\.docx?$/.test(name)) ext = /\.docx$/.test(name) ? "docx" : "doc";
    else if (type === "image/png" || /\.png$/.test(name)) ext = "png";
    else if (type === "image/webp" || /\.webp$/.test(name)) ext = "webp";
    return "payment-" + orderId + "." + ext;
  }

  function saveOrder(order) {
    const proof = order.proof || "";
    const blob = order.proofBlob || (String(proof).startsWith("data:") ? dataUrlToBlob(proof) : null);
    const slim = { ...order, proof: blob || proof ? "attached" : "", proofBlob: undefined };
    delete slim.proofBlob;
    try {
      const all = orders();
      all.unshift(slim);
      write(KEYS.orders, all);
    } catch (e) {
      try { write(KEYS.orders, [{ ...slim, proof: "attached" }]); } catch (e2) {}
    }
    if (order.customer?.email) setCustomer({ email: order.customer.email, name: order.customer.name });

    // ---- the permanent copy: the whole form, plus the receipt image ----
    const payload = {
      id: order.id,
      at: order.at,
      currency: order.currency,
      total: order.total,
      paymentMethod: order.paymentMethod || "",
      payment: order.payment || order.paymentMethod || order.currency,
      source: "web",
      customer: {
        firstName: order.customer.firstName,
        lastName: order.customer.lastName,
        name: order.customer.name,
        phone: order.customer.phone,
        email: order.customer.email,
        country: order.customer.country,
        city: order.customer.city,
        zone: order.customer.zone,
        address: order.customer.address,
        note: order.customer.note,
      },
      items: (order.items || []).map((i) => ({
        id: i.id, name: i.name, qty: i.qty, price: i.price, color: i.color,
        ...(i.note ? { note: i.note } : {}),
        ...(i.bulkPercent ? { bulkPercent: i.bulkPercent } : {}),
      })),
    };
    if (order.promoCode) payload.promoCode = order.promoCode;
    try {
      const cartToken = localStorage.getItem("jaura_checkout_cart_token") || "";
      if (cartToken) payload.cartToken = cartToken;
    } catch (e) {}

    let submission = Promise.resolve({ ok: true, localOnly: true });
    if (window.JA_NET) {
      const onSaved = (data) => {
        if (data && data.proofUrl) saveProof(order.id, data.proofUrl);
        const all = orders().map((o) => o.id === order.id
          ? { ...o, synced: true, proofUrl: (data && data.proofUrl) || "" } : o);
        write(KEYS.orders, all);
        // The server mints a referral code for qualifying orders; the
        // confirmation screen listens for it to show the share block.
        if (data && data.referralCode) {
          try {
            localStorage.setItem("ja_referral_last",
              JSON.stringify({ orderId: order.id, code: data.referralCode }));
          } catch (e) {}
          try {
            document.dispatchEvent(new CustomEvent("ja:referral", {
              detail: { orderId: order.id, code: data.referralCode },
            }));
          } catch (e) {}
        }
      };
      const opts = {
        method: "POST",
        queue: true,
        label: "Order " + order.id,
      };
      if (blob) {
        opts.blob = blob;
        opts.field = "proof";
        opts.filename = proofFileName(order.id, blob);
        opts.extra = [["order", JSON.stringify(payload)]];
      } else {
        opts.json = payload;
      }
      submission = window.JA_NET.api("api/orders", opts).then((data) => {
        // A live response marks the local copy as synced. Offline results stay
        // in JA_NET's outbox and continue automatically while the instant
        // completed-order view remains open.
        if (!(data && data.queued)) onSaved(data || {});
        return data || {};
      });
    }

    // Preserve the long-standing saveOrder() return value while giving the
    // checkout button a real completion signal to await. Non-enumerable means
    // this Promise can never leak into localStorage or the JSON API payload.
    try {
      Object.defineProperty(order, "submission", {
        value: submission, enumerable: false, configurable: false,
      });
    } catch (e) { order.submission = submission; }
    return order;
  }

  function getOrder(id) {
    return orders().find((o) => o.id === id);
  }
  function updateOrder(id, patch) {
    const all = orders().map((o) => (o.id === id ? { ...o, ...patch, updatedAt: new Date().toISOString() } : o));
    write(KEYS.orders, all);
    return all.find((o) => o.id === id);
  }
  function nextOrderId() {
    return "JA-" + Date.now().toString(36).toUpperCase().slice(-6);
  }

  const HOOK = "https://webhook.site/d67cb414-6fc0-4d88-bce4-73d7d5ba8cc7";
  const HOOK_READ = "https://webhook.site/token/d67cb414-6fc0-4d88-bce4-73d7d5ba8cc7/requests?sorting=newest&per_page=80";

  function sessionId() {
    try {
      let id = sessionStorage.getItem("jaura_sid");
      if (!id) {
        id = "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        sessionStorage.setItem("jaura_sid", id);
      }
      return id;
    } catch (e) { return "s" + Date.now().toString(36); }
  }
  async function geoInfo() {
    if (window.__jaGeo) return window.__jaGeo;
    try {
      const g = await fetch("https://ipwho.is/").then((r) => r.json());
      window.__jaGeo = {
        city: g.city || "",
        region: g.region || "",
        country: g.country || "",
        country_code: g.country_code || "",
      };
    } catch (e) {
      window.__jaGeo = { city: "", region: "", country: "" };
    }
    return window.__jaGeo;
  }
  function pingRemote(payload) {
    try {
      const body = JSON.stringify(Object.assign({ k: "jaura", sid: sessionId(), t: Date.now() }, payload));
      const blob = new Blob([body], { type: "text/plain" });
      if (navigator.sendBeacon) navigator.sendBeacon(HOOK, blob);
      else fetch(HOOK, { method: "POST", mode: "no-cors", body });
    } catch (e) {}
  }
  function getStats() {
    return Object.assign({
      visits: 0, carts: 0, views: 0, checkouts: 0,
      days: {}, pages: {}, products: {}, events: [],
    }, read(KEYS.stats, {}));
  }

  // ------------------------------------------------------- analytics (server)
  // Events are counted on the server, so the numbers survive a cleared cache,
  // a new phone or a different browser. Everything is batched and sent with
  // keepalive so a page close never loses the last batch; if it does fail, the
  // batch waits in localStorage and goes out with the next visit.
  let eventQueue = [];
  let eventTimer = null;

  function bufferedEvents() {
    try { return JSON.parse(localStorage.getItem(KEYS.events) || "[]") || []; } catch (e) { return []; }
  }
  function bufferEvents(list) {
    if (!list.length) return;
    try { localStorage.setItem(KEYS.events, JSON.stringify(bufferedEvents().concat(list).slice(-100))); } catch (e) {}
  }

  function flushEvents(keepalive) {
    if (!eventQueue.length || !window.JA_NET) return Promise.resolve(0);
    const geo = window.__jaGeo || {};
    const batch = eventQueue.slice().map((e) => Object.assign({}, e, {
      city: geo.city || "", region: geo.region || "", country: geo.country || "",
    }));
    eventQueue = [];
    return window.JA_NET.api("api/track", {
      method: "POST",
      json: { events: batch },
      keepalive: !!keepalive,
      timeout: 8000,
    }).then(() => { try { localStorage.removeItem(KEYS.events); } catch (e) {} return batch.length; },
      () => { bufferEvents(batch); return 0; });
  }

  function track(type, extra) {
    try {
      if ((document.body.dataset.page || "") === "admin") return;
      extra = extra || {};
      // local counters keep working offline and feed the admin's own view
      const s = getStats();
      const day = todayStamp();
      if (!s.days[day]) s.days[day] = { visits: 0, carts: 0, views: 0, checkouts: 0 };
      if (type === "visit") { s.visits += 1; s.days[day].visits += 1; }
      else if (type === "cart") { s.carts += 1; s.days[day].carts += 1; }
      else if (type === "view") { s.views += 1; s.days[day].views += 1; }
      else if (type === "checkout") { s.checkouts += 1; s.days[day].checkouts += 1; }
      const page = extra.page || document.body.dataset.page || "page";
      s.pages[page] = (s.pages[page] || 0) + 1;
      if (extra.id) {
        if (!s.products[extra.id]) s.products[extra.id] = { views: 0, carts: 0, name: extra.name || extra.id };
        if (type === "view") s.products[extra.id].views += 1;
        if (type === "cart") s.products[extra.id].carts += 1;
        if (extra.name) s.products[extra.id].name = extra.name;
      }
      s.events = [{ type, at: new Date().toISOString(), name: extra.name, page }, ...(s.events || [])].slice(0, 80);
      write(KEYS.stats, s);

      eventQueue.push({
        type: type === "checkout" ? "purchase" : type,
        path: location.pathname,
        page: page,
        productId: extra.id || "",
        productName: (extra.name || "") + (extra.variant ? " — " + extra.variant : ""),
        value: extra.value || 0,
        currency: extra.currency || "",
        sid: sessionId(),
        ref: document.referrer || "",
      });
      if (eventQueue.length >= 10) flushEvents();
      else { clearTimeout(eventTimer); eventTimer = setTimeout(() => flushEvents(), 3000); }
    } catch (e) {}
  }

  // --------------------------------------------------- search history
  // What shoppers type is the clearest signal of demand the catalogue is
  // not answering, so it is counted on the server (api/search-log) and
  // stored permanently, exactly like page views. Debounced so a term is
  // logged once the shopper stops typing, never per keystroke, and never
  // repeated for the same term in the same session.
  let searchTimer = null;
  const loggedSearches = new Set();

  function logSearch(q, results, category) {
    try {
      if ((document.body.dataset.page || "") === "admin") return;
      const text = String(q || "").trim();
      if (text.length < 2 || !window.JA_NET) return;
      const key = text.toLowerCase() + "|" + (category || "");
      if (loggedSearches.has(key)) return;
      loggedSearches.add(key);
      window.JA_NET.api("api/search-log", {
        method: "POST",
        json: {
          q: text.slice(0, 120),
          results: Number(results) || 0,
          category: category || "",
          sid: sessionId(),
        },
        timeout: 6000,
      }).catch(() => {});
    } catch (e) {}
  }

  function logSearchSoon(q, results, category) {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => logSearch(q, results, category), 900);
  }

  function startPresence() {
    if ((document.body.dataset.page || "") === "admin") return;
    const buffered = bufferedEvents();
    if (buffered.length) { eventQueue = eventQueue.concat(buffered); setTimeout(() => flushEvents(), 1200); }
    setInterval(() => { if (!document.hidden) track("heartbeat"); }, 30000);
    window.addEventListener("pagehide", () => { try { flushEvents(true); } catch (e) {} });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) { try { flushEvents(true); } catch (e) {} }
    });
  }

  // ---------------------------------------------------------- admin session
  // The gate lives on the server: the browser only ever holds a session cookie.
  let adminCache = { at: 0, email: null, checked: false };

  async function adminSession(force) {
    if (!force && adminCache.checked && Date.now() - adminCache.at < 60000) return adminCache.email;
    try {
      const res = await fetch("api/admin/session", { credentials: "same-origin", cache: "no-store" });
      const d = await res.json();
      adminCache = { at: Date.now(), email: d && d.authenticated ? d.email : null, checked: true };
      if (d && d.csrf) { try { sessionStorage.setItem("jaura_csrf", d.csrf); } catch (e) {} }
    } catch (e) {
      adminCache = { at: Date.now(), email: null, checked: true };
    }
    return adminCache.email;
  }
  async function isAdmin() {
    const email = await adminSession();
    return !!email;
  }
  async function loginAdmin(email, password) {
    try {
      const res = await fetch("api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email: String(email || "").trim(), password: String(password || "") }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.ok) return { ok: false, error: (d && d.error) || "Could not sign in." };
      adminCache = { at: Date.now(), email: d.email, checked: true };
      if (d.csrf) { try { sessionStorage.setItem("jaura_csrf", d.csrf); } catch (e) {} }
      return { ok: true, email: d.email };
    } catch (e) {
      return { ok: false, error: "No connection. Try again when you are back online." };
    }
  }
  async function logoutAdmin() {
    try { await fetch("api/admin/logout", { method: "POST", credentials: "same-origin" }); } catch (e) {}
    adminCache = { at: 0, email: null, checked: true };
  }
  // ------------------------------------------------------- admin data (server)
  async function adminAnalytics(days) {
    const res = await fetch("api/admin/analytics?days=" + encodeURIComponent(days || 30),
      { credentials: "same-origin", cache: "no-store" });
    if (!res.ok) return null;
    return res.json();
  }
  async function adminOrders(opts) {
    const q = new URLSearchParams(Object.assign({ limit: 200 }, opts || {})).toString();
    const res = await fetch("api/admin/orders?" + q, { credentials: "same-origin", cache: "no-store" });
    if (!res.ok) return [];
    const d = await res.json();
    return (d && d.orders) || [];
  }
  async function setOrderStatus(id, status, details) {
    if (!window.JA_NET) return { ok: false };
    return window.JA_NET.api("api/admin/orders/" + encodeURIComponent(id), {
      method: "PATCH", json: { status, ...(details || {}) }, label: "Order " + id, queue: false,
    }).catch((e) => ({ ok: false, error: e.message }));
  }
  async function deleteOrder(id) {
    if (!window.JA_NET) return { ok: false };
    return window.JA_NET.api("api/admin/orders/" + encodeURIComponent(id), {
      method: "DELETE", label: "Delete " + id, queue: false,
    }).catch((e) => ({ ok: false, error: e.message }));
  }
  function strandedCustom() {
    const custom = read(KEYS.custom, []);
    return Array.isArray(custom) ? custom.filter((p) => p && p.id) : [];
  }
  function retryStrandedProducts() {
    const list = strandedCustom();
    if (!list.length || !window.JA_NET) return Promise.resolve(0);
    return Promise.all(list.map((p) => upsertProduct(p))).then((results) => {
      const failed = results.find((r) => !r || !r.ok || r.mirrored === false);
      if (failed) throw new Error(failed.error || "Some products are not yet synced. Retry when connected.");
      return list.length;
    });
  }
  function syncPending() {
    const queued = window.JA_NET ? window.JA_NET.pending() : 0;
    return queued + strandedCustom().length;
  }
  async function reloadCatalog() {
    await loadSeed(true);
    return seed.length;
  }

  /** Drop every client-side copy of the catalogue and refetch it.
   *
   * Used by the currency toggle. Unlike reloadCatalog() this first removes
   * the persisted box, so a failed refetch cannot leave a stale short list
   * behind to be re-hydrated on the next page, and the request itself is
   * forced past any HTTP / service-worker cache. Resolves with the number of
   * products the server served; never rejects (the shopper must not see an
   * error for tapping a currency pill).
   */
  function refreshCatalog() {
    invalidateCatalogCache();
    return loadSeed(false, { fresh: true })
      .then(() => seed.length)
      .catch(() => seed.length);
  }

  function asset(path) {
    if (!path) return "images/products/mouth-spray.jpg";
    if (path.startsWith("data:") || path.startsWith("http") || path.startsWith("images/")) return path;
    return path;
  }

  // Show a clean branded card if a product photo fails to load, instead of
  // the browser's broken-image icon. Every product now ships a working
  // `image` (a committed repo path or a legacy CDN URL) plus a
  // `placeholderImage` repo path to fall back to, so nothing ever 404s.
  // Product photos we already told the server about this page load, so a grid
  // of the same broken photo is one report, not thirty.
  const _reportedPhotos = new Set();
  function reportMissingPhoto(src) {
    // Only OUR uploads can be healed server-side (a committed repo photo or a
    // foreign host has nothing to re-point). One report per URL per page.
    const s = String(src || "");
    if (!s || s.indexOf("_placeholder") >= 0) return;
    // Our own stored photo, in either shape a row can carry: the same-origin
    // /uploads/<key> link or the full Supabase bucket URL.
    const isOurs = s.indexOf("/uploads/") === 0 || s.indexOf("/storage/v1/object/") > 0;
    if (!isOurs) return;
    if (_reportedPhotos.has(s)) return;
    _reportedPhotos.add(s);
    try {
      fetch("api/photo-missing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: s }),
        keepalive: true,
      }).catch(() => {});
    } catch (e) { /* reporting is best-effort, never a shopper-visible error */ }
  }
  function fallbackImg(ev) {
    const el = ev && ev.currentTarget;
    if (!el) return;
    const src = el.getAttribute("src") || "";
    if (src.indexOf("_placeholder") >= 0) return;
    if (el.getAttribute("data-fb") === "1") return;
    el.setAttribute("data-fb", "1");
    // The shop already looks right (branded card, never a broken icon); tell
    // the server the photo really 404ed so the product row can be re-pointed
    // at a photo that exists - otherwise the piece says "PHOTO COMING SOON"
    // for good, however often it is re-uploaded.
    reportMissingPhoto(src);
    // Use the product-specific placeholder path when known.
    const ph = el.getAttribute("data-ph") || "images/products/_placeholder.jpg";
    clearMediaSources(el);
    el.src = ph;
    el.classList.add("is-placeholder");
  }
  window.fallbackImg = fallbackImg;
  window.reportMissingPhoto = reportMissingPhoto;

  // Image error events do not bubble. Listen in the capture phase and use a
  // data attribute on generated markup instead of an inline onerror handler:
  // the strict script-src CSP therefore keeps working without unsafe-inline.
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("error", (event) => {
      const el = event && event.target;
      if (!el || String(el.tagName || "").toLowerCase() !== "img"
          || typeof el.hasAttribute !== "function"
          || !el.hasAttribute("data-fallback-img")) return;
      fallbackImg({ currentTarget: el, target: el });
    }, true);
  }

  // A <picture> keeps choosing its <source> no matter what the inner <img>
  // src says, so swapping in the placeholder would change nothing on screen:
  // drop the sibling <source>s first, and unwrap the <picture> when the DOM
  // lets us, so the branded card really appears.
  function clearMediaSources(el) {
    const parent = el && el.parentNode;
    if (!parent) return;
    let sources = [];
    if (typeof parent.querySelectorAll === "function") {
      sources = Array.prototype.slice.call(parent.querySelectorAll("source") || []);
    } else if (Array.isArray(parent.children)) {
      sources = parent.children.filter((c) => c && String(c.tagName || "").toLowerCase() === "source");
    }
    sources.forEach((s) => {
      if (typeof s.setAttribute === "function") s.setAttribute("srcset", "");
      if (typeof s.remove === "function") { s.remove(); return; }
      if (s.parentNode && typeof s.parentNode.removeChild === "function") s.parentNode.removeChild(s);
    });
    if (String(parent.tagName || "").toLowerCase() !== "picture") return;
    const grand = parent.parentNode;
    if (grand && typeof grand.replaceChild === "function") {
      try { grand.replaceChild(el, parent); } catch (e) { /* leave the picture in place */ }
    }
  }

  // HTML for one product image with a working src + placeholder fallback.
  function imgTag(p, cls, extra) {
    const base = asset(p.image);
    const ph = p.placeholderImage || "images/products/_placeholder.jpg";
    const onErr = typeof window.fallbackImg === "function" ? " data-fallback-img" : "";
    return `<img src="${base}" alt="${escape(p.name || "")}" ${cls ? `class="${cls}"` : ""} data-ph="${ph}"${onErr} />`;
  }

  function mediaKind(src) {
    const u = String(src || "").split("?")[0].toLowerCase();
    if (/(\.mp4|\.webm|\.mov)$/.test(u)) return "video";
    if (/(\.pdf|\.doc|\.docx)$/.test(u)) return "doc";
    return "image";
  }
  // Render one gallery entry the way it can actually be shown: an <img> for a
  // photo, a <video> for a video, and a labelled chip for a document (which
  // must never render as a broken image or an inline-executing page).
  // The <picture> "small webp" companion only exists for committed repo
  // assets, where the file really is shipped as x.jpg + x.400w.webp. Anything
  // that is not a repo path - an uploaded photo served from /uploads/<key>,
  // an absolute CDN URL, a data: or blob: URL - has no such companion, and a
  // <picture> does NOT fall back to its inner <img> once the chosen <source>
  // fails: fabricating one here turned a perfectly good photo into a
  // permanent broken icon. Those sources render as a plain <img> instead.
  // The WebP companion of a photo, or "" when there is none to ask for.
  //
  // Two sources of photo live side by side and both must be handled:
  //  * repo photos (images/products/x.jpg) ship a .400w.webp file next to them;
  //  * UPLOADED photos get the same companion generated at save time by
  //    storage.save_image, which is what makes WebP automatic for a merchant's
  //    own pictures too. Those arrive either as a same-origin /uploads/<key>
  //    link or as a full Supabase bucket URL.
  // A URL we cannot map keeps returning "" - never invent a path for a foreign
  // host, and never for a file that is already WebP or is not a photo.
  // The WebP companion of a photo, or "" when there is none to ask for.
  //
  // ONLY committed repo photos (images/...) are wrapped in a <picture>. Their
  // .400w.webp sibling is generated by tools/make_thumbs.py and shipped with
  // the repo, so the source is guaranteed to exist. An UPLOADED photo may or
  // may not have a sibling, and this must NOT be guessed: when the chosen
  // <source> of a <picture> fails to load the browser reports a broken image
  // and does NOT fall back to the inner <img>, which is exactly the incident
  // tests/test_photo_fix.py pins. Uploads are already downscaled and
  // re-encoded at upload time (storage.optimize_image_bytes); the admin
  // order list uses the sibling with an onerror fallback instead, where a
  // missing companion is harmless.
  function thumbFor(src) {
    const s = String(src || "");
    if (!s) return "";
    if (/^(data:|blob:|https?:\/\/)/i.test(s)) return "";
    if (s.indexOf("/uploads/") === 0) return "";      // unknown sibling: never guess
    if (s.indexOf("images/") !== 0) return "";
    const q = s.indexOf("?");
    const base = q >= 0 ? s.slice(0, q) : s;
    const query = q >= 0 ? s.slice(q) : "";
    if (/\.\d+w\.webp$/i.test(base)) return "";
    const m = base.match(/^(.*)\.(jpe?g|png|webp)$/i);
    if (!m) return "";
    return m[1] + ".400w.webp" + query;
  }

  // One small product photo for a cart / order / receipt line. 40x40 fixed
  // box, lazy, with the branded placeholder as the error fallback so a photo
  // that was deleted or replaced can never leave a broken-image icon in a
  // customer's receipt. `item` is an order line (server-resolved `image`) or a
  // live cart line, whose photo comes off the joined product.
  function lineThumb(item, product, alt) {
    const src = item && typeof item === "object"
      ? (item.image || (product && product.image) || "")
      : String(item || "");
    const raw = String(src || "").trim() || "images/products/_placeholder.jpg";
    const label = alt || (product && (product.name || product.title)) || "";
    const thumb = thumbFor(raw);
    const img = `<img class="line-thumb" src="${escape(asset(raw))}" alt="${escape(label)}" ` +
      `width="40" height="40" loading="lazy" decoding="async"` +
      `${typeof window.fallbackImg === "function" ? ' data-fallback-img' : ""} />`;
    return thumb
      ? `<picture><source srcset="${escape(thumb)}" type="image/webp" />${img}</picture>`
      : img;
  }

  function mediaHTML(src, opts) {
    opts = opts || {};
    const kind = mediaKind(src);
    const assetSrc = asset(src);
    const cls = opts.cls ? ` class="${opts.cls}"` : "";
    const extra = Object.keys(opts.attrs || {}).map((k) => `${k}="${escape(opts.attrs[k])}"`).join(" ");
    const attrs = extra ? " " + extra : "";
    if (kind === "video") {
      return `<video src="${escape(assetSrc)}"${cls} muted loop playsinline preload="metadata"${attrs}></video>`;
    }
    if (kind === "doc") {
      // `docLink: false` renders the document as a plain label: the PDP uses
      // it so a product page never carries a download field.
      if (opts.docLink === false) {
        return `<span class="media-doc-chip is-static">${escape(opts.docLabel || "PDF")}</span>`;
      }
      return `<a class="media-doc-chip" href="${escape(assetSrc)}" target="_blank" rel="noopener">${escape(opts.docLabel || "PDF")}<span>View / Download</span></a>`;
    }
    const ph = opts.ph || "images/products/_placeholder.jpg";
    const onErr = typeof window.fallbackImg === "function" ? ' data-fallback-img' : "";
    // Progressive loading: below-the-fold photos are lazy and the hero image
    // of a product page is eager + high priority, so it starts downloading in
    // the same tick the page paints.
    //
    // Lazy images deliberately carry NO low fetch-priority hint: marking
    // every off-screen photo that way also deprioritised the ones a
    // thumb-scroll reaches next, so the rows a shopper was about to see
    // arrived after the ones far below them. loading="lazy" already keeps
    // them out of the first paint.
    const lazy = opts.eager
      ? ' loading="eager" fetchpriority="high"'
      : ' loading="lazy"';
    // High-DPI: offer the 400w thumb AND the full-size original, sized to
    // the slot, so a retina phone never has to upscale the small thumb.
    const thumb = thumbFor(assetSrc);
    const srcset = thumb
      ? ` srcset="${escape(thumb)} 400w, ${escape(assetSrc)} 1024w" sizes="(max-width: 640px) 92vw, 560px"`
      : "";
    const img = `<img src="${escape(assetSrc)}" alt="${escape(opts.alt || "")}"${cls} data-ph="${escape(ph)}" width="400" height="400"${srcset}${onErr}${lazy} decoding="async"${attrs} />`;
    if (opts.full || !thumb) return img;
    return `<picture><source type="image/webp" srcset="${escape(thumb)} 400w, ${escape(assetSrc)} 1024w" sizes="(max-width: 640px) 92vw, 560px" />${img}</picture>`;
  }
  window.mediaKind = mediaKind;
  window.mediaHTML = mediaHTML;

  function galleryOf(p) {
    const list = [];
    const push = (src) => {
      if (src && list.indexOf(src) < 0) list.push(src);
    };
    if (p && Array.isArray(p.images)) p.images.forEach(push);
    if (p && p.image) {
      if (list.indexOf(p.image) < 0) list.unshift(p.image);
    }
    return list.slice(0, 20);
  }
  function reviewsAll() {
    const all = read(KEYS.reviews, {});
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  }
  function normalizeReview(rec) {
    if (!rec || typeof rec !== "object") return null;
    const body = String(rec.body != null ? rec.body : (rec.note || "")).trim().slice(0, 600);
    if (!body) return null;
    const name = String(rec.name || "Customer").trim().slice(0, 60) || "Customer";
    const stars = Math.min(5, Math.max(1, Math.round(Number(rec.rating != null ? rec.rating : rec.stars) || 5)));
    const at = String(rec.created_at || rec.at || "");
    const out = { ...rec, name, body, note: body, rating: stars, stars, created_at: at, at };
    return out;
  }
  function reviews(id) {
    const local = reviewsAll()[id];
    const p = products().find((x) => String(x.id) === String(id));
    const embedded = Array.isArray(p && p.reviews) ? p.reviews : [];
    const merged = [];
    const seen = new Set();
    embedded.concat(Array.isArray(local) ? local : []).forEach((row) => {
      const r = normalizeReview(row);
      if (!r) return;
      const key = [r.created_at || r.at || "", r.name || "", r.body || r.note || ""].join("\u0000");
      if (seen.has(key)) return;
      seen.add(key); merged.push(r);
    });
    return merged;
  }
  function setReviews(id, list) {
    if (!id) return;
    const all = reviewsAll();
    all[id] = (Array.isArray(list) ? list : []).map(normalizeReview).filter(Boolean);
    write(KEYS.reviews, all);
  }
  function addReview(id, rec) {
    const item = normalizeReview({ ...(rec || {}), created_at: new Date().toISOString() });
    if (!id || !item) return null;
    setReviews(id, [item].concat(reviews(id)).slice(0, 80));
    return item;
  }
  function removeReview(id, at) {
    setReviews(id, reviews(id).filter((r) => String(r.created_at || r.at || "") !== String(at || "")));
  }
  function reviewStats(id) {
    const list = reviews(id);
    if (!list.length) return { n: 0, avg: 0 };
    const avg = list.reduce((s, r) => s + (Number(r.rating != null ? r.rating : r.stars) || 0), 0) / list.length;
    return { n: list.length, avg };
  }
  function starSvg() {
    return `<svg class="star-svg" viewBox="0 0 24 24" aria-hidden="true"><path class="star-fill" d="M12 2.4l2.47 6.02 6.53.54-5 4.36 1.5 6.38L12 16.7 6.5 19.7 8 13.32l-5-4.36 6.53-.54z"/></svg>`;
  }
  function starsHTML(n, pick) {
    const val = Math.max(0, Math.min(5, Number(n) || 0));
    const rounded = Math.round(val);
    const bits = [];
    for (let i = 1; i <= 5; i += 1) {
      const on = val >= i - 0.25;
      const half = !on && val >= i - 0.75;
      bits.push(`<button type="button" class="star${on ? " is-on" : ""}${half ? " is-half" : ""}"${pick ? ` data-pick-star="${i}"` : " tabindex=\"-1\""} aria-label="${i} star">${starSvg()}</button>`);
    }
    return `<span class="star-row" role="img" aria-label="${rounded} of 5">${bits.join("")}</span>`;
  }
  function starsDisplayHTML(n) {
    const rounded = Math.max(0, Math.min(5, Math.round(Number(n) || 0)));
    return `<span class="rating-stars" aria-hidden="true">${"★".repeat(rounded)}${"☆".repeat(5 - rounded)}</span>`;
  }
  // One clean, symmetric heart used by every wishlist button (card, PDP, dock).
  // The .is-on class on the button controls the fill via CSS, so the same
  // markup works for both the off (outline) and on (filled) states.
  /* ---------------------------------------------------------------- Deals
   * The house's own Deals emblem: a champagne-edged hang-tag with a cut-out
   * spark. Deliberately NOT a shopping cart/mart glyph, so the nav's Deals
   * entry can never be mistaken for another shop's badge.
   */
  const DEALS_EMBLEM = '<span class="ja-deal-emblem" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M3.9 12.7 11 5.6A2 2 0 0 1 12.4 5H18a2 2 0 0 1 2 2v5.6a2 2 0 0 1-.6 1.4l-7.1 7.1a2 2 0 0 1-2.8 0l-5.6-5.6a2 2 0 0 1 0-2.8Z"/><circle cx="15.6" cy="8.4" r="1.15"/><path d="M8.6 15.4l3.4-3.4"/></svg></span>';

  /** The drifting wave sheet behind every page.
   *
   *  A fixed, GPU-composited layer (transform-only animation) rather than a
   *  background-position animation on <body>: it never repaints the document,
   *  it is clipped by html/body { overflow-x: clip } so it can never add a
   *  horizontal scrollbar, and because it is FIXED it is present at every
   *  scroll depth on every storefront page (Home, Shop, Deals, PDP, Cart,
   *  Account, footer) - there is no "past the hero" region with a plain
   *  white band. The ten thin ribbons are grouped in three clusters
   *  (top / middle / foot of the viewport) after the owner's multi-ribbon
   *  reference; each ribbon's path repeats every 720 units so the -50%
   *  drift loops seamlessly. The back-office pages never mount it.
   *  Shoppers who prefer reduced motion keep the static ribbons (CSS pins
   *  the animation off) instead of losing the textured ground entirely. */
  function mountWaves() {
    const pageName = (document.body && document.body.dataset.page) || "";
    if (pageName === "admin" || pageName === "accounting") return;
    if (document.querySelector(".ja-waves")) return;
    // Three wide, soft, silk-like ribbons with smooth periodic bezier curves
    // (same Y and slope at x=0, x=720, x=1440 so translate3d(-50%) loops seamlessly).
    const ribbonA = "M0,130 C180,40 360,220 720,130 C1080,40 1260,220 1440,130 L1440,260 C1260,350 1080,170 720,260 C360,350 180,170 0,260 Z";
    const ribbonB = "M0,160 C240,55 480,265 720,160 C960,55 1200,265 1440,160 L1440,305 C1200,410 960,200 720,305 C480,410 240,200 0,305 Z";
    const ribbonC = "M0,145 C200,245 520,45 720,145 C920,245 1240,45 1440,145 L1440,280 C1240,180 920,380 720,280 C520,180 200,380 0,280 Z";
    const wave = (cls, fill, opacity, top, path) => {
      const unit = `<path fill="${fill}" fill-opacity="${opacity}" d="${path}"/>`;
      return `<svg class="${cls}" style="top:${top}" viewBox="0 0 2880 420" preserveAspectRatio="none" focusable="false" aria-hidden="true">${unit}<g transform="translate(1440,0)">${unit}</g></svg>`;
    };
    const butterflySvg = `<svg viewBox="0 0 64 48" focusable="false" aria-hidden="true">
      <g class="ja-wing ja-wing--l">
        <path fill="#C97C5D" fill-opacity="0.72" d="M31,24 C24,6 6,2 4,16 C2,26 14,30 31,25 Z"/>
        <path fill="#E3B97E" fill-opacity="0.68" d="M31,26 C18,28 8,36 14,44 C20,49 28,39 31,27 Z"/>
      </g>
      <g class="ja-wing ja-wing--r">
        <path fill="#C97C5D" fill-opacity="0.72" d="M33,24 C40,6 58,2 60,16 C62,26 50,30 33,25 Z"/>
        <path fill="#E3B97E" fill-opacity="0.68" d="M33,26 C46,28 56,36 50,44 C44,49 36,39 33,27 Z"/>
      </g>
      <ellipse cx="32" cy="25" rx="1.6" ry="8" fill="#5A3A26" fill-opacity="0.75"/>
    </svg>`;
    const butterfly = `<div class="ja-butterfly ja-butterfly--one" aria-hidden="true">${butterflySvg}</div><div class="ja-butterfly ja-butterfly--two" aria-hidden="true">${butterflySvg}</div>`;
    const el = document.createElement("div");
    el.className = "ja-waves";
    el.setAttribute("aria-hidden", "true");
    // Exactly three wide silk ribbons: peach (25s), terracotta (35s), light gold (45s),
    // each between 10-20% opacity on cream.
    el.innerHTML =
      wave("ja-wave-a", "#EBB59A", "0.18", "2%", ribbonA) +
      wave("ja-wave-b", "#B85D3B", "0.13", "36%", ribbonB) +
      wave("ja-wave-c", "#DFBA78", "0.16", "68%", ribbonC) +
      butterfly;
    (document.body || document.documentElement).insertBefore(el, (document.body || document.documentElement).firstChild);
  }

  const HEART_SVG = '<svg class="wish-heart" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>';

  // Exact unit counts stay internal for validation and stepper limits. Cards
  // do not render a low-stock number; sold-out status is already its own pill.
  function stockLineHTML(p) {
    return "";
  }
  function cardHTML(p) {
    const sold = stockFor(p, "") <= 0;
    const showBadge = p.badge && p.badge !== "sale";
    const badge = showBadge ? `<span class="pill ${p.badge}">${tx("badge." + p.badge)}</span>` : "";
    const oos = sold ? `<span class="pill oos">${tx("card.oos")}</span>` : "";
    const nm = displayName(p);
    const loved = isWished(p.id) ? "is-on" : "";
    const rating = reviewStats(p.id);
    const publicUrl = productUrl(p);
    const ratingHTML = rating.n
      ? `<a class="card-rating" href="${publicUrl}#reviews" aria-label="${escape(tx("rev.rated", { avg: rating.avg.toFixed(1), n: rating.n }))}">${starsDisplayHTML(rating.avg)}<span>${rating.avg.toFixed(1)} · ${rating.n}</span></a>`
      : "";
    const gals = galleryOf(p);
    const home = (document.body.dataset.page || "") === "home";
    const many = home && gals.length > 1;
    const ph = p.placeholderImage || "images/products/_placeholder.jpg";
    const slides = many
      ? gals.map((src, i) => mediaHTML(src, {
          cls: (i === 0 ? "is-show " : "") + "card-slide", alt: nm, ph,
          attrs: { "data-slide": i, "data-ph": ph },
        })).join("")
      : mediaHTML(gals[0] || p.image, { alt: nm, ph });
    return `<article class="card${sold ? " is-oos" : ""}">
      <a class="card-media${many ? " has-slides" : ""}" ${many ? "data-card-slides" : ""} href="${publicUrl}">
        ${slides}
        ${badge}${oos}
        <button type="button" class="wish-btn ${loved}" data-wish="${p.id}" aria-label="Wishlist">${HEART_SVG}</button>
      </a>
      <div class="card-body">
        <div class="card-cat">${categoryName(p.category)}</div>
        <h3><a href="${publicUrl}">${escape(nm)}</a></h3>
        ${priceHTML(p)}
        ${stockLineHTML(p)}
        ${ratingHTML}
        <button class="add-mini" ${sold ? "disabled" : ""} data-add="${p.id}">${sold ? tx("card.oos") : tx("card.add")}</button>
      </div>
    </article>`;
  }
  function startCardPlay() {
    if (window.__jaSlides) return;
    window.__jaSlides = setInterval(() => {
      if ((document.body.dataset.page || "") !== "home") return;
      document.querySelectorAll("[data-card-slides]").forEach((box) => {
        if (box.matches(":hover")) return;
        const imgs = [...box.querySelectorAll("img[data-slide]")];
        if (imgs.length < 2) return;
        let i = imgs.findIndex((im) => im.classList.contains("is-show"));
        if (i < 0) i = 0;
        imgs[i].classList.remove("is-show");
        imgs[(i + 1) % imgs.length].classList.add("is-show");
      });
    }, 1000);
  }

  function escape(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }


  // Owner-written banner (Admin → Settings → Moving banner text). One string
  // per language on the Supabase site_settings row. Empty = the built-in
  // default line below.
  //
  // The old auto-generated "delivery window" line (banner_from / banner_to
  // date pickers) is GONE: it competed with the owner's own text, it had to
  // be re-typed every batch, and a stale window kept promising dates that had
  // already passed. The banner is now exactly what the owner wrote, in the
  // shopper's language, or the fixed default when nothing is written.
  let _bannerText = { conv: "", convFr: "", bold: "" };
  function currentLang() {
    try { return (window.I18N && I18N.lang()) || "en"; } catch (e) { return "en"; }
  }
  /** The banner line for the ACTIVE language.
   *
   *  FR active -> the French text, falling back to the English one when the
   *  owner has not written a French line (never a blank bar).
   *  EN active -> the English text.
   *  Nothing written at all -> "" so the caller paints the default. */
  function bannerLineFor(lang) {
    const fr = String(_bannerText.convFr || "").trim();
    const en = String(_bannerText.conv || "").trim();
    return (String(lang || "").toLowerCase().indexOf("fr") === 0 && fr) ? fr : en;
  }
  /** The Benin & Togo minimum-order line for the moving banner, in the
   *  ACTIVE language, built from the live admin setting:
   *    site.minOrderCfa absent  -> the built-in phrase (older bundle/row)
   *    site.minOrderCfa === 0   -> "" (the owner switched the minimum OFF -
   *                                the banner drops the line entirely)
   *    any other value          -> the same sentence, rebuilt around the
   *                                admin-set amount so the banner can never
   *                                quote a floor the server no longer uses. */
  function minOrderLine() {
    const site = _siteConfig || {};
    const fr = currentLang().toLowerCase().indexOf("fr") === 0;
    const group = ",";
    const fmt = (n) => String(Math.max(0, Math.round(Number(n) || 0)))
      .replace(/\B(?=(\d{3})+(?!\d))/g, group);
    if (site.minOrderCfa === undefined || site.minOrderCfa === null || site.minOrderCfa === "") {
      return tx("ck.bjMin");
    }
    const cfa = Number(site.minOrderCfa) || 0;
    if (cfa <= 0) return "";
    // Same live-rate rule as js/app.js minOrderFigures(): derive the Naira
    // equivalent from the admin rate, never a literal.
    const rate = Number(site.cfaRate) || currentRate();
    const ngn = Number(site.minOrderNgn) || (rate > 0 ? Math.round(cfa / rate) : 0);
    // One currency on screen at a time: the French line quotes CFA only, the
    // English line quotes Naira only - never both figures side by side.
    return fr
      ? `Livraisons au Bénin : commande minimum de ${fmt(cfa)} CFA.`
      : `Benin deliveries: minimum order ₦${fmt(ngn)}.`;
  }
  function convBannerHTML() {
    const lang = currentLang();
    // The moving line belongs to the owner's announcement, not to the sale
    // engine. Flash-sale pricing and product badges remain independent.
    const conv = bannerLineFor(lang);
    if (conv) {
      const line = escape(conv);
      const tail = _bannerText.bold ? ` · <strong>${escape(_bannerText.bold)}</strong>` : "";
      const span = `<span>${line}${tail}</span>`;
      return span + span + span + span;
    }
    // No custom banner: one fixed, translated line. It carries no dates, so
    // it cannot go stale between delivery batches.
    const line = tx("conv.banner");
    const min = minOrderLine();
    const span = min
      ? `<span>${line} · <strong>${min}</strong></span>`
      : `<span>${line}</span>`;
    return span + span + span + span;
  }
  function paintConvBanner() {
    try {
      const track = document.querySelector(".conv-track");
      if (track) track.innerHTML = convBannerHTML();
    } catch (e) { /* no banner track on this page (e.g. admin) */ }
  }
  // Admin → Settings saves a custom moving-banner line; call this with the
  // values from api/site. Empty text restores the default delivery banner.
  function setBanner(conv, bold, convFr) {
    _bannerText = {
      conv: String(conv || "").trim(),
      convFr: String(convFr || "").trim(),
      bold: String(bold || "").trim(),
    };
    paintConvBanner();
  }

  // Apply logo and shop banner from site config
  function applySiteBranding(site) {
    try {
      if (site.logoUrl) {
        // Persist in settings for offline
        const cur = settings();
        if (cur.logoUrl !== site.logoUrl) {
          saveSettings({ logoUrl: site.logoUrl });
        }
        // Update all logo images sitewide
        document.querySelectorAll('.logo img, .foot-logo img, [data-site-logo]').forEach((img) => {
          if (img.src !== site.logoUrl && !img.src.includes('logo-flyer') && !img.hasAttribute('data-brand-fixed')) {
            // Keep the pinned header emblem; footer/custom logo elements may
            // still use the owner's uploaded branding.
            if (img.closest('.logo') && !img.closest('.foot-logo')) {
              img.src = site.logoUrl;
            }
          }
          // Allow override via data attribute if admin set custom
          if (img.hasAttribute('data-site-logo')) {
            img.src = site.logoUrl;
          }
        });
        // Also replace header logo if present
        const headerLogo = document.querySelector('header .logo img');
        if (headerLogo && site.logoUrl && !headerLogo.hasAttribute('data-brand-fixed')) {
          headerLogo.src = site.logoUrl;
        }
      } else {
        // No custom logo at all (or Admin -> Branding -> Remove custom logo
        // just cleared it): drop the stored override and put the brand file
        // back everywhere, so the shop can never show a blank box or a
        // stale upload. The footer keeps its own flyer mark.
        const LOGO = "images/brand/logo-emblem.png?v=293";
        const FLYER = "images/brand/logo-emblem.png?v=293";
        const cur = settings();
        if (cur.logoUrl) saveSettings({ logoUrl: "" });
        document.querySelectorAll(".logo img, .foot-logo img, [data-site-logo]").forEach((img) => {
          if (img.closest(".foot-logo")) {
            if (!String(img.src || "").includes("logo-flyer")) img.src = FLYER;
            return;
          }
          if (!String(img.src || "").includes("logo-emblem")) img.src = LOGO;
        });
      }
      // The storefront header uses the committed, legible emblem at every
      // breakpoint. Do not let a stale custom-logo value change that asset.
      document.querySelectorAll('header [data-brand-fixed]').forEach((img) => {
        const fallback = "images/brand/logo-emblem.png?v=293";
        if (!String(img.getAttribute("src") || "").includes("logo-emblem.png")) img.src = fallback;
      });
      if (site.shopBannerUrl) {
        const cur = settings();
        if (cur.shopBannerUrl !== site.shopBannerUrl) {
          saveSettings({ shopBannerUrl: site.shopBannerUrl });
        }
        // If on shop page, update banner image
        const shopBannerImg = document.querySelector('.shop-banner img, [data-shop-banner]');
        if (shopBannerImg) {
          // Only if no category-specific banner is active
          const urlParams = new URLSearchParams(location.search);
          const catParam = urlParams.get('cat');
          if (!catParam || catParam === 'all') {
            shopBannerImg.src = site.shopBannerUrl;
          }
        }
      }
      if (site.shippingNote) {
        const cur = settings();
        if (cur.shippingNote !== site.shippingNote) {
          saveSettings({ shippingNote: site.shippingNote });
        }
        // Render at checkout if present
        const noteEl = document.querySelector('[data-shipping-note], .ck-ship-note-dynamic');
        if (noteEl) {
          noteEl.textContent = site.shippingNote;
          noteEl.hidden = false;
        }
      }
      // The logo may have changed (owner upload, or the override was
      // cleared): rewrite og:logo and the Organization node in the JSON-LD
      // so what Google reads matches what the shop actually displays.
      try { pageSeo(); } catch (e) {}
    } catch (e) {}
  }

  let _siteConfig = {};
  // The in-flight GET /api/site, so a caller that must not paint before the
  // live row lands (the welcome pop-up's referral line) can await it.
  let _siteRowReady = null;
  function getSiteConfig() { return _siteConfig; }

  /** Apply one /api/site answer to the whole front-end.
   *
   *  Every page needs the live site row before its FIRST paint (the checkout
   *  bank details and the delivery-zone <select> are built from it), so this
   *  is a plain synchronous function rather than something buried inside the
   *  banner fetch: boot() awaits api/site once and calls this before drawing.
   *  It is also what the ja:site listeners repaint from. */
  function paintStoreStatus(active) {
    const paused = active === false;
    document.body.classList.toggle("store-paused", paused);
    let overlay = document.getElementById("store-maintenance-overlay");
    if (!paused) { if (overlay) overlay.remove(); return; }
    if (!overlay) { overlay = document.createElement("div"); overlay.id = "store-maintenance-overlay"; overlay.setAttribute("role", "dialog"); overlay.setAttribute("aria-modal", "true"); overlay.innerHTML = `<div class="store-maintenance-card"><div class="store-maintenance-icon">🛍️</div><h2>Jaura Store is Temporarily Paused</h2><p>We are currently updating our catalog and stock. We will be back online shortly! For urgent inquiries or orders, reach out to us on WhatsApp.</p><a class="btn" data-maintenance-wa target="_blank" rel="noopener">Chat on WhatsApp</a></div>`; document.body.appendChild(overlay); }
    const wa = overlay.querySelector("[data-maintenance-wa]"); if (wa) wa.href = waInquiryUrl("Hello Jaura Store, I have an urgent inquiry while the store is paused.");
  }

  function applySiteConfig(site) {
    site = site || {};
    paintStoreStatus(site.store_active !== false);
    // The live row carries the two WhatsApp lines; re-point the buttons that
    // were painted before this answer arrived.
    setTimeout(() => { try { refreshWaLinks(); } catch (e) {} }, 0);
    // Server row (Supabase site_settings) is the truth; the copy used by
    // settings() and the checkout keeps ALL canonical fields live.
    _siteConfig = site;
    // The live admin exchange rate (growth setting cfaRate) drives every
    // storefront conversion; cache it so an offline repaint keeps the last
    // server-confirmed figure instead of a hardcoded one.
    //
    // When the figure differs from what the page already priced with, repaint
    // it. A francophone visitor sees a CONVERTED price on every card (owner
    // rule: French = F CFA at the live rate), and on a slow connection the grid
    // can paint before this row arrives — without the repaint they would keep
    // the catalogue's own F CFA figure until they reloaded. Deliberately
    // `ja:rerender` and not `ja:currency`: that event also refetches the whole
    // catalogue past every cache, which a rate landing on a normal page load
    // has not earned. In-memory draw only, same as the site/category repaint.
    if (Number(site.cfaRate) > 0) {
      const before = fx ? Number(fx.ngnToXof) : null;
      const after = Number(site.cfaRate);
      if (applyFx(after, "live /api/site") && before !== after) {
        try { document.dispatchEvent(new CustomEvent("ja:rerender")); } catch (e) {}
      }
    }
    // A live settings refresh can arrive while a previous page's dialog is
    // open. Remove it immediately when the master toggle is OFF; this makes
    // the OFF state authoritative even without a reload.
    if (!welcomeEnabled()) {
      document.querySelectorAll("[data-welcome]").forEach((node) => node.remove());
      document.body.classList.remove("welcome-open");
    }
    // Keyed on presence (not truthiness): an EMPTY save is a real value
    // meaning "restore the default banner". The old `if (site.convBanner)`
    // never cleared the previous text, so the moving banner kept showing
    // something other than what the owner typed.
    //
    // Both spellings are accepted - /api/site answers the canonical Supabase
    // column (conv_banner) AND the legacy front-end alias (convBanner), and a
    // browser running a bundle from either side of a deploy must still pick
    // the value up.
    if ("convBanner" in site) _bannerText.conv = site.convBanner || "";
    else if ("conv_banner" in site) _bannerText.conv = site.conv_banner || "";
    if ("convBannerFr" in site) _bannerText.convFr = site.convBannerFr || "";
    else if ("conv_banner_fr" in site) _bannerText.convFr = site.conv_banner_fr || "";
    if ("convBold" in site) _bannerText.bold = site.convBold || "";
    else if ("conv_bold" in site) _bannerText.bold = site.conv_bold || "";
    // Mirror the canonical keys for the offline paint pass only. The payment
    // columns are mirrored too: a phone that opens the checkout offline must
    // still see the bank details it was shown a minute ago, instead of an
    // empty box.
    try {
      if (site.shippingNote) saveSettings({ shippingNote: site.shippingNote });
      if (site.logoUrl) saveSettings({ logoUrl: site.logoUrl });
      if (site.shopBannerUrl) saveSettings({ shopBannerUrl: site.shopBannerUrl });
      if (site.site_logo_url) saveSettings({ site_logo_url: site.site_logo_url, logoUrl: site.site_logo_url });
      if (site.contact_email) saveSettings({ contact_email: site.contact_email, email: site.contact_email });
      if (site.contact_phone) saveSettings({ contact_phone: site.contact_phone });
      if (site.bank_name) saveSettings({ bank_name: site.bank_name });
      if (site.account_number) saveSettings({ account_number: site.account_number });
      if (site.account_name) saveSettings({ account_name: site.account_name });
      if (site.hero_banner_title) saveSettings({ hero_banner_title: site.hero_banner_title });
      if (site.hero_banner_subtitle) saveSettings({ hero_banner_subtitle: site.hero_banner_subtitle });
      if (site.customer_care && typeof site.customer_care === "object") saveSettings({ customer_care: site.customer_care });
      [
        "naira_payment_bank", "naira_payment_name", "naira_payment_account",
        "naira_payment_instructions",
        "cfa_payment_provider", "cfa_payment_name", "cfa_payment_account",
        "cfa_payment_instructions",
        "togo_payment_provider", "togo_payment_name", "togo_payment_account",
        "togo_payment_instructions",
        // Social links: cached so an offline footer still shows the owner's
        // WhatsApp / Instagram / TikTok / Facebook icons.
        "social_whatsapp_url", "social_instagram_url",
        "social_tiktok_url", "social_facebook_url",
      ].forEach((k) => {
        if (site[k]) saveSettings({ [k]: site[k] });
      });
    } catch (e) { /* offline cache only - never blocks the live values */ }
    paintConvBanner();
    paintSocialLinks();
    applyCustomerCare();
    applySiteBranding(site);
    // The scheduled store-wide Flash Sale: paint the sale badges and the
    // banner line, and repaint every visible price. When the sale is OFF,
    // before its start, or past its end, this CLEARS both - the shop returns
    // to normal prices with no leftover discount badge.
    try { repaintPrices(); } catch (e) {}
    // Contact details are also used by the Organization / ContactPage data.
    try { pageSeo(); } catch (e) {}
    // Fire event for other pages
    try { document.dispatchEvent(new CustomEvent('ja:site', { detail: site })); } catch (e) {}
    return site;
  }

  /** Re-read the live site row (GET /api/site) and apply it.
   *
   *  `cache: "no-store"` plus the server's `Cache-Control: private, no-store`
   *  is what makes a banner the owner just saved visible on the very next
   *  paint: no CDN copy, no bfcache copy, no service-worker copy (sw.js does
   *  not cache /api/ apart from the catalogue). */
  window.addEventListener("ja:store-status", (e) => { const active = !(e.detail && e.detail.active === false); _siteConfig.store_active = active; paintStoreStatus(active); });
  setInterval(() => { if (document.visibilityState !== "hidden") loadSiteRow(); }, 15000);
  // A flash sale that ENDS while a page is open must expire on its own: the
  // site row is re-evaluated every 30 seconds and, the moment the window
  // closes (or the owner toggles it off), the prices go back to normal and
  // the badges disappear without a reload.
  let _flashWas = null;
  setInterval(() => {
    try {
      const state = flashSaleState();
      const key = state.active ? state.percent : 0;
      if (_flashWas !== null && _flashWas !== key) {
        repaintPrices();
        try { document.dispatchEvent(new CustomEvent("ja:rerender")); } catch (e) {}
      }
      _flashWas = key;
    } catch (e) {}
  }, 30000);

  function loadSiteRow() {
    return fetch("api/site", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { applySiteConfig((d && d.site) || {}); })
      .catch(() => {
        // Offline fallback: use local settings
        try {
          const s = settings();
          if (s.shippingNote) {
            const noteEl = document.querySelector('[data-shipping-note], .ck-ship-note-dynamic');
            if (noteEl) { noteEl.textContent = s.shippingNote; noteEl.hidden = false; }
          }
          // The committed header emblem is intentional; an offline custom
          // logo must not replace it (see applySiteBranding).
        } catch (e) {}
      });
  }

  function headerHTML() {
    const page = (document.body.dataset.page || "").toLowerCase();
    const on = (id) => (page === id ? "is-on" : "");
    return `
    <header class="header" data-header>
      <div class="wrap header-inner">
        <div class="header-slot header-slot--left">
          <button class="icon-btn menu-toggle" data-open-menu aria-label="${tx("nav.menu")}">
            <svg viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16"/></svg>
          </button>
        </div>
        <a class="logo" href="index.html">
          <img src="images/brand/logo-emblem.png?v=293" srcset="images/brand/logo-emblem.png?v=293 1400w" sizes="170px" alt="Jaura Store" data-brand-fixed />
        </a>
        <div class="header-slot nav-right">
          <button type="button" class="icon-btn" data-open-search aria-label="${tx("nav.search")}">
            <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5"/></svg>
          </button>
          <a class="icon-btn cart-3d" href="cart.html" data-open-mini data-cart-icon aria-label="${tx("nav.cart")}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 18c-1.1 0-1.99.9-1.99 2S5.9 22 7 22s2-.9 2-2-.9-2-2-2zM1 2v2h2l3.6 7.59-1.35 2.45c-.16.28-.25.61-.25.96 0 1.1.9 2 2 2h12v-2H7.42c-.14 0-.25-.11-.25-.25l.03-.12.9-1.63h7.45c.75 0 1.41-.41 1.75-1.03l3.58-6.49c.08-.13.12-.27.12-.42 0-.55-.45-1-1-1H5.21l-.94-2H1zm16 16c-1.1 0-1.99.9-1.99 2s.89 2 1.99 2 2-.9 2-2-.9-2-2-2z"/></svg>
            <span class="badge-count" data-cart-count${cartCount() ? "" : " hidden"}>${cartCount()}</span>
          </a>
        </div>
      </div>
    </header>
    <!-- data-no-i18n: the moving line is language-switched by
         convBannerHTML() (the owner's French field, or the translated
         default). The generic French sweep must not rewrite the owner's
         own wording on top of that. -->
    <div class="conv-bar" role="status" data-no-i18n>
      <div class="conv-track">
        ${convBannerHTML()}
      </div>
    </div>
    <nav class="mobile-nav au-menu" data-mobile>
      <div class="au-menu-top">
        <form class="au-search" data-menu-search>
          <svg class="au-search-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5"/></svg>
          <input type="search" name="q" placeholder="${tx("search.placeholder")}" autocomplete="off" data-menu-q />
        </form>
        <button type="button" class="au-close" data-close-menu aria-label="${tx("nav.close")}">×</button>
      </div>
      <div class="au-menu-live" data-menu-live hidden></div>
      <div class="au-menu-scroll">
        <a class="au-link ${on("home")}" href="index.html">${tx("nav.home")}</a>
        <a class="au-link menu-link--deals ${on("deals")}" href="deals.html">${DEALS_EMBLEM}<span>${tx("nav.deals")}</span></a>
        <a class="au-link ${on("shop")}" href="shop.html">${tx("nav.allProducts")}</a>
        <a class="au-link ${on("categories")}" href="categories.html">${tx("nav.categories")}</a>
        <a class="au-link ${on("faq")}" href="faq.html">${tx("nav.faq")}</a>
        <a class="au-link ${on("vision")}" href="about.html">${tx("nav.vision")}</a>
        <a class="au-link ${on("delivery")}" href="delivery.html">${tx("nav.delivery")}</a>
        <a class="au-link ${on("contact")}" href="contact.html">${tx("nav.care")}</a>
        <a class="au-link ${on("checkout")}" href="checkout.html">${tx("nav.checkout")}</a>
        <a class="au-link ${on("account")}" href="account.html">${tx("nav.account")}</a>
        <a class="au-link ${on("wishlist")}" href="wishlist.html">${tx("nav.wishlist")}</a>
      </div>
    </nav>`;
  }

  /** Keep the floating chrome clear of the slide-out bag.
   *
   *  The bag parks "View bag" and "Checkout" in the bottom-right corner -
   *  the same corner the currency pill (z-index 9999) and the WhatsApp
   *  bubble (9998) live in, and both floated ABOVE the drawer, covering
   *  those two buttons. While the pane is open they drop below the drawer
   *  and fade out (css: body.mini-open .cur-float / .wa-float), and they are
   *  taken out of the tab order + the accessibility tree here so the only
   *  reachable controls are the ones inside the bag. */
  function floatsBehindCart(open) {
    document.querySelectorAll(".cur-float, .wa-float").forEach((el) => {
      el.classList.toggle("is-behind-cart", !!open);
      if (open) el.setAttribute("aria-hidden", "true");
      else el.removeAttribute("aria-hidden");
      try { if ("inert" in el) el.inert = !!open; } catch (e) {}
    });
  }
  function openMini() {
    ensureMini();
    paintMini();
    document.querySelector("[data-mini]")?.classList.add("open");
    document.querySelector("[data-mini-mask]")?.classList.add("open");
    document.body.classList.add("mini-open");
    floatsBehindCart(true);
  }
  function closeMini() {
    document.querySelector("[data-mini]")?.classList.remove("open");
    document.querySelector("[data-mini-mask]")?.classList.remove("open");
    document.body.classList.remove("mini-open");
    floatsBehindCart(false);
  }
  function ensureMini() {
    if (document.querySelector("[data-mini]")) return;
    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <div class="mini-mask" data-mini-mask></div>
      <aside class="mini-cart" data-mini role="dialog" aria-label="${tx("cart.title")}">
        <div class="mini-head">
          <h3>${tx("cart.title")}</h3>
          <button type="button" class="mini-x" data-close-mini>${tx("nav.close")} ×</button>
        </div>
        <div class="mini-body" data-mini-body></div>
        <div class="mini-foot" data-mini-foot></div>
      </aside>`;
    document.body.appendChild(wrap);
    wrap.querySelector("[data-mini-mask]")?.addEventListener("click", closeMini);
    wrap.querySelector("[data-close-mini]")?.addEventListener("click", closeMini);
    wrap.addEventListener("click", (e) => {
      const set = e.target.closest("[data-mini-set]");
      if (!set) return;
      setQty(set.dataset.miniSet, set.dataset.color || "", parseInt(set.dataset.n, 10), set.dataset.note || "");
      paintMini();
    });
  }
  function paintMini() {
    ensureMini();
    const items = cartDetailed();
    const body = document.querySelector("[data-mini-body]");
    const foot = document.querySelector("[data-mini-foot]");
    if (!body || !foot) return;
    if (!items.length) {
      body.innerHTML = `<p class="mini-empty">${tx("cart.empty")}</p>`;
      foot.innerHTML = `<a class="btn mini-view" href="shop.html">${tx("ck.return")}</a>`;
      return;
    }
    body.innerHTML = items.map((i) => {
      const nm = displayName(i.product) + (i.color ? " — " + i.color : "");
      const avail = stockFor(i.product, i.color || "");
      const atMax = Number(i.qty) >= avail;
      const atMin = Number(i.qty) <= 1;
      return `<div class="mini-row">
        <a href="${productUrl(i.product)}"><img src="${asset(i.product.image)}" alt="" data-fallback-img /></a>
        <div class="mini-info">
          <p>${escape(nm)}</p>
          ${i.note ? `<small class="mini-note">${escape(tx("pdp.productNote"))}: ${escape(i.note)}</small>` : ""}
          <div class="mini-qty">
            <button type="button" data-mini-set="${i.id}" data-color="${escape(i.color)}" data-note="${escape(i.note || "")}" data-n="${i.qty - 1}"${atMin ? " disabled" : ""}>−</button>
            <span>${i.qty}</span>
            <button type="button" data-mini-set="${i.id}" data-color="${escape(i.color)}" data-note="${escape(i.note || "")}" data-n="${i.qty + 1}"${atMax ? " disabled" : ""}>+</button>
          </div>
          <p class="mini-price">${i.qty} × ${money(i.payUnit, i.cur)}${(i.bulk || i.flashPercent) ? ` ${lineTags(i, tx)}` : ""}</p>
        </div>
        <button type="button" class="mini-remove" data-mini-set="${i.id}" data-color="${escape(i.color)}" data-note="${escape(i.note || "")}" data-n="0" aria-label="Remove">×</button>
      </div>`;
    }).join("");
    foot.innerHTML = `
      <div class="mini-sub"><span>${tx("ck.subtotal")}</span><strong>${money(cartTotal())}</strong></div>
      <a class="btn mini-view" href="cart.html">${tx("mini.view")}</a>
      <a class="btn mini-go" href="checkout.html">${tx("mini.checkout")}</a>`;
  }

  /* ==================================================================
   * SOCIAL MEDIA LINKS (owner request 2026-09-28)
   *
   * WhatsApp, Instagram, TikTok and Facebook addresses are edited in
   * Admin -> Settings -> "Social media links" and stored in the Supabase
   * site_settings row (social_whatsapp_url, social_instagram_url,
   * social_tiktok_url, social_facebook_url).
   *
   * The logo is NEVER chosen by hand: socialNetwork() reads the address
   * itself, so a TikTok link pasted into the Instagram box still renders
   * the TikTok logo, and any of the four platforms is recognised from any
   * field. Facebook is a first-class platform here alongside Instagram and
   * TikTok - its logo ships in SOCIAL_ICONS below.
   *
   * Blank field  -> the built-in default for that platform (so the shop's
   *                 existing TikTok/WhatsApp links survive a fresh row).
   * "off"/"none"/"-" -> the icon is removed from the storefront entirely.
   * ================================================================== */
  const SOCIAL_ICONS = {
    // Official WhatsApp glyph (the phone-in-speech-bubble mark), rendered in
    // white on the platform's own green tile via .social-btn--whatsapp.
    whatsapp: `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12.04 2C6.58 2 2.15 6.4 2.15 11.84c0 1.74.46 3.44 1.33 4.94L2 22l5.36-1.4a10 10 0 0 0 4.68 1.19h.01c5.46 0 9.89-4.4 9.89-9.85C21.94 6.4 17.5 2 12.04 2zm5.72 14.13c-.24.68-1.4 1.3-1.95 1.38-.5.07-1.12.1-1.81-.11-.42-.13-.95-.31-1.64-.6-2.89-1.25-4.77-4.16-4.92-4.35-.14-.2-1.18-1.57-1.18-3 0-1.42.75-2.12 1.01-2.41.27-.29.58-.36.78-.36h.56c.18 0 .42-.07.66.5.24.58.82 2 .89 2.15.07.15.12.32.02.52-.1.2-.14.32-.29.5-.14.17-.3.38-.43.51-.14.14-.29.29-.12.56.16.27.73 1.2 1.56 1.95 1.08.96 1.98 1.26 2.26 1.4.27.14.43.12.59-.07.16-.2.68-.79.86-1.06.18-.27.36-.22.6-.13.25.08 1.57.74 1.84.87.27.14.45.2.52.31.06.11.06.64-.18 1.32z"/></svg>`,
    // Official Instagram camera glyph, carrying its own signature
    // yellow -> pink -> purple gradient fill (not just a flat colour) so the
    // mark reads as the real Instagram logo on its own, independent of the
    // button's background.
    instagram: `<svg viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="jaIgGrad" x1="1" y1="1" x2="23" y2="23" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#F9CE34"/><stop offset=".5" stop-color="#EE2A7B"/><stop offset="1" stop-color="#6228D7"/></linearGradient></defs><path fill="url(#jaIgGrad)" stroke="#fff" stroke-width="0.4" d="M12 2.2c3.2 0 3.58.01 4.85.07 1.17.05 1.8.25 2.23.41.56.22.96.48 1.38.9.42.42.68.82.9 1.38.16.43.36 1.06.41 2.23.06 1.27.07 1.65.07 4.85s-.01 3.58-.07 4.85c-.05 1.17-.25 1.8-.41 2.23-.22.56-.48.96-.9 1.38-.42.42-.82.68-1.38.9-.43.16-1.06.36-2.23.41-1.27.06-1.65.07-4.85.07s-3.58-.01-4.85-.07c-1.17-.05-1.8-.25-2.23-.41-.56-.22-.96-.48-1.38-.9-.42-.42-.68-.82-.9-1.38-.16-.43-.36-1.06-.41-2.23-.06-1.27-.07-1.65-.07-4.85s.01-3.58.07-4.85c.05-1.17.25-1.8.41-2.23.22-.56.48-.96.9-1.38.42-.42.82-.68 1.38-.9.43-.16 1.06-.36 2.23-.41C8.42 2.21 8.8 2.2 12 2.2zm0 5.1a4.7 4.7 0 1 0 0 9.4 4.7 4.7 0 0 0 0-9.4zm0 7.75a3.05 3.05 0 1 1 0-6.1 3.05 3.05 0 0 1 0 6.1zm5.99-7.94a1.1 1.1 0 1 1-2.2 0 1.1 1.1 0 0 1 2.2 0z"/></svg>`,
    // Official TikTok "musical note" mark: the cyan and magenta offset
    // layers behind the black/white note are what makes the logo instantly
    // recognisable, not just a plain single-colour glyph.
    tiktok: `<svg viewBox="0 0 24 24" aria-hidden="true"><path transform="translate(-0.9,0.7)" fill="#25F4EE" d="M14.5 3c.4 2.6 1.8 4.4 4.5 4.7v2.4c-1.5 0-2.9-.5-4.1-1.4v6.6c0 3.4-2.7 6.1-6.2 6.1S2.6 18.7 2.6 15.3c0-3.3 2.6-6 5.9-6.1v2.5c-1.8.1-3.2 1.6-3.2 3.5 0 2 1.6 3.6 3.6 3.6s3.6-1.6 3.6-3.6V3h2z"/><path transform="translate(0.9,-0.7)" fill="#FE2C55" d="M14.5 3c.4 2.6 1.8 4.4 4.5 4.7v2.4c-1.5 0-2.9-.5-4.1-1.4v6.6c0 3.4-2.7 6.1-6.2 6.1S2.6 18.7 2.6 15.3c0-3.3 2.6-6 5.9-6.1v2.5c-1.8.1-3.2 1.6-3.2 3.5 0 2 1.6 3.6 3.6 3.6s3.6-1.6 3.6-3.6V3h2z"/><path fill="#ffffff" d="M14.5 3c.4 2.6 1.8 4.4 4.5 4.7v2.4c-1.5 0-2.9-.5-4.1-1.4v6.6c0 3.4-2.7 6.1-6.2 6.1S2.6 18.7 2.6 15.3c0-3.3 2.6-6 5.9-6.1v2.5c-1.8.1-3.2 1.6-3.2 3.5 0 2 1.6 3.6 3.6 3.6s3.6-1.6 3.6-3.6V3h2z"/></svg>`,
    // Official Facebook "f" mark, in white on the platform's own blue tile.
    facebook: `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M13.5 21v-8h2.69l.4-3.12H13.5V7.89c0-.9.25-1.52 1.55-1.52h1.65V3.58c-.29-.04-1.27-.12-2.41-.12-2.38 0-4.01 1.45-4.01 4.12v2.3H7.5V13h2.78v8h3.22z"/></svg>`,
    link: `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M10.5 13.5a4 4 0 0 0 5.66 0l2.5-2.5a4 4 0 1 0-5.66-5.66l-1.2 1.2M13.5 10.5a4 4 0 0 0-5.66 0l-2.5 2.5a4 4 0 1 0 5.66 5.66l1.2-1.2"/></svg>`,
  };

  const SOCIAL_NETWORKS = [
    {
      id: "whatsapp", label: "WhatsApp", key: "social_whatsapp_url",
      test: /(?:^|\/\/|\.)(?:wa\.me|wa\.link|whatsapp\.com)(?:$|[/?#])/i,
      fromHandle: (h) => {
        const digits = h.replace(/[^0-9]/g, "");
        return digits ? "https://wa.me/" + digits : "";
      },
    },
    {
      id: "instagram", label: "Instagram", key: "social_instagram_url",
      test: /(?:^|\/\/|\.)(?:instagram\.com|instagr\.am|ig\.me)(?:$|[/?#])/i,
      fromHandle: (h) => "https://www.instagram.com/" + h,
    },
    {
      id: "tiktok", label: "TikTok", key: "social_tiktok_url",
      test: /(?:^|\/\/|\.)(?:tiktok\.com)(?:$|[/?#])/i,
      fromHandle: (h) => "https://www.tiktok.com/@" + h,
    },
    {
      id: "facebook", label: "Facebook", key: "social_facebook_url",
      test: /(?:^|\/\/|\.)(?:facebook\.com|fb\.com|fb\.me|fb\.watch|messenger\.com)(?:$|[/?#])/i,
      fromHandle: (h) => "https://www.facebook.com/" + h,
    },
  ];

  // Shipped defaults: what the footer showed before the admin fields
  // existed, so an untouched (or freshly created) site_settings row never
  // loses the shop's real accounts. WhatsApp falls back to the live chat
  // link for the visitor's market.
  const DEFAULT_SOCIAL = {
    whatsapp: "",   // resolved at render time -> waInquiryUrl()
    instagram: "https://www.instagram.com/j_aura_store",
    tiktok: "https://www.tiktok.com/@j_aura_store?_r=1&_t=ZS-99DSPEn1NkD",
    facebook: "https://www.facebook.com/jaurastore",
  };
  // Typed into a field, any of these removes that icon from the storefront.
  const SOCIAL_OFF = /^(off|none|hidden|hide|no|-|—)$/i;

  /** Which of the four platforms an address belongs to, read from the URL.
   *  `fallbackId` (the admin field the value came from) is used only when
   *  the address matches no known platform. */
  function socialNetwork(url, fallbackId) {
    const raw = String(url || "").trim();
    const hit = raw ? SOCIAL_NETWORKS.find((n) => n.test.test(raw)) : null;
    if (hit) return hit.id;
    const fb = SOCIAL_NETWORKS.find((n) => n.id === fallbackId);
    return fb ? fb.id : "";
  }

  /** The logo for a platform id OR for a raw link (auto-detected). */
  function socialIcon(idOrUrl, fallbackId) {
    const key = String(idOrUrl || "");
    if (SOCIAL_ICONS[key]) return SOCIAL_ICONS[key];
    return SOCIAL_ICONS[socialNetwork(key, fallbackId)] || SOCIAL_ICONS.link;
  }

  /** Accept what a shop owner actually types: a full URL, a bare domain
   *  (instagram.com/jaura), a @handle or a phone number. Dangerous schemes
   *  (javascript:, data:) are refused outright. */
  function normalizeSocialUrl(value, networkId) {
    const raw = String(value == null ? "" : value).trim();
    if (!raw || SOCIAL_OFF.test(raw)) return "";
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:/i.test(raw)) return "";
    if (/^https?:\/\//i.test(raw)) return raw;
    if (raw.startsWith("//")) return "https:" + raw;
    if (/^[\w-]+(\.[\w-]+)+(?:[/?#].*)?$/.test(raw)) return "https://" + raw;
    const net = SOCIAL_NETWORKS.find((n) => n.id === networkId)
      || SOCIAL_NETWORKS.find((n) => n.id === socialNetwork(raw));
    const handle = raw.replace(/^@+/, "").trim();
    if (net && handle) return net.fromHandle(handle) || "";
    return "";
  }

  /** The links the storefront should show, in platform order. */
  function socialLinks() {
    const s = settings();
    const out = [];
    SOCIAL_NETWORKS.forEach((net) => {
      const stored = String(s[net.key] == null ? "" : s[net.key]).trim();
      if (SOCIAL_OFF.test(stored)) return;          // owner hid this one
      let href = normalizeSocialUrl(stored, net.id);
      const isDefault = !href && !stored;
      if (isDefault) {
        href = net.id === "whatsapp"
          ? waInquiryUrl()
          : normalizeSocialUrl(DEFAULT_SOCIAL[net.id] || "", net.id);
      }
      if (!href) return;
      const id = socialNetwork(href, net.id);
      const label = (SOCIAL_NETWORKS.find((n) => n.id === id) || net).label;
      out.push({ id, label, href, field: net.id, isDefault });
    });
    return out;
  }

  // Icon-only badges: the official logo IS the button, with no spelled-out
  // "Facebook" / "Instagram" text label riding along next to it. The
  // platform name still reaches assistive tech via aria-label/title.
  function socialLinksHTML() {
    return socialLinks().map((l) => (
      `<a class="social-btn social-btn--${l.id}" data-social="${l.id}" href="${escape(l.href)}"` +
      // The default WhatsApp icon follows the shopper's market (Nigeria /
      // Benin line) exactly like every other inquiry button; a link the
      // owner typed is left alone.
      (l.isDefault && l.id === "whatsapp" ? ` data-wa-inquiry` : ``) +
      ` target="_blank" rel="noopener" aria-label="${escape(l.label)}" title="${escape(l.label)}">` +
      `${socialIcon(l.id)}</a>`
    )).join("");
  }

  /** Repaint every social row (the footer is built before GET /api/site
   *  lands, so the owner's saved links arrive a moment later). */
  function paintSocialLinks() {
    try {
      document.querySelectorAll("[data-social-links]").forEach((box) => {
        box.innerHTML = socialLinksHTML();
      });
    } catch (e) {}
  }

  function footerHTML() {
    const s = settings();
    return `<footer class="footer au-footer">
      <div class="wrap foot-grid">
        <div class="foot-brand">
          <a class="logo foot-logo" href="index.html"><img src="images/brand/logo-emblem.png?v=293" srcset="images/brand/logo-emblem.png?v=293 1400w" sizes="200px" alt="Jaura Store" /></a>
          <p>${tx("footer.blurb")}</p>
        </div>
        <div data-customer-care data-no-i18n>
          <h4>${tx("footer.client")}</h4>
          <p data-care-phones>${carePhonesHTML()}</p>
          <p><a data-care-email href="mailto:${escape(care().email)}">${escape(care().email)}</a></p>
          <p data-care-business>${careBusinessHTML()}</p>
          <p class="foot-support" data-care-support>${escape(careText("support_details", care().support_details))}</p>
        </div>
        <div>
          <h4>${tx("footer.visit")}</h4>
          <p><a href="shop.html">${tx("nav.shopAll")}</a></p>
          <p><a href="deals.html">${tx("nav.deals")}</a></p>
          <p><a href="delivery.html">${tx("nav.delivery")}</a></p>
          <p><a href="contact.html">${tx("nav.care")}</a></p>
          <p><a href="faq.html">${tx("nav.faq")}</a></p>
        </div>
        <div>
          <h4>${tx("footer.follow")}</h4>
          <!-- Social row: the admin's WhatsApp / Instagram / TikTok / Facebook
               links, each rendered as its own official logo (icon only, no
               text badge), auto-detected from the link itself (see
               socialLinks / socialIcon). Repainted from the live site row by
               paintSocialLinks() on every ja:site answer. The old separate
               "Contact Us" WhatsApp button was removed here - it duplicated
               the WhatsApp logo already in this row - so there is exactly
               ONE WhatsApp icon plus the channel link below it, not three
               different WhatsApp widgets stacked in the same column. -->
          <div class="foot-social" data-social-links>${socialLinksHTML()}</div>
          <a class="wa-channel wa-channel--pill" href="https://whatsapp.com/channel/0029Vb7qNQs4yltRRkChu01k" target="_blank" rel="noopener">${tx("footer.channel")}</a>
        </div>
      </div>
      <p class="foot-copy">${tx("footer.copy", { year: new Date().getFullYear() })}</p>
      <div class="foot-wavez" aria-hidden="true">
        <svg viewBox="0 0 1440 130" preserveAspectRatio="none" focusable="false">
          <path fill="#f2d5c7" d="M0,58 C180,24 400,20 620,44 C860,70 1080,78 1280,58 C1340,52 1400,44 1440,38 L1440,130 L0,130 Z"/>
          <path fill="#e8b09c" opacity="0.9" d="M0,84 C220,52 460,48 700,68 C940,88 1180,94 1440,66 L1440,130 L0,130 Z"/>
          <path fill="#d68d7a" d="M0,104 C260,80 540,76 820,92 C1060,105 1280,108 1440,96 L1440,130 L0,130 Z"/>
        </svg>
      </div>
    </footer>
    <nav class="dock">
      <a href="index.html" class="${(document.body.dataset.page || "") === "home" ? "is-on" : ""}"><svg viewBox="0 0 24 24"><path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/></svg><span>${tx("dock.home")}</span></a>
      <a href="deals.html" class="dock-deals ${(document.body.dataset.page || "") === "deals" ? "is-on" : ""}">${DEALS_EMBLEM}<span>${tx("nav.deals")}</span></a>
      <a href="shop.html"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg><span>${tx("dock.shop")}</span></a>
      <button type="button" data-open-search><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5"/></svg><span>${tx("dock.search")}</span></button>
      <a href="account.html"><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.2"/><path d="M5 19c1.2-3.2 3.6-5 7-5s5.8 1.8 7 5"/></svg><span>${tx("dock.account")}</span></a>
      <a href="wishlist.html"><svg class="wish-heart" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg><span>${tx("dock.wish")}</span><i class="dock-badge" data-wish-count${wishCount() ? "" : " hidden"}>${wishCount()}</i></a>
    </nav>
    <div class="search-overlay" data-search>
      <div class="search-box">
        <button type="button" class="search-close" data-close-search>✕</button>
        <input type="search" placeholder="${tx("search.placeholder")}" data-search-input autocomplete="off" />
        <div class="search-meta" data-search-meta></div>
        <div class="search-results" data-search-results></div>
      </div>
    </div>
    <!-- Floating currency pill (English storefront only): sits stacked above
         the WhatsApp bubble. The shared [data-cur] click handler in
         bindChrome() recalculates every price on screen without a reload.
         In French mode the currency is locked to CFA, so the pill stays
         hidden (see currencyLocked() and refreshChrome()). -->
    <div class="cur-float" data-cur-float role="group" aria-label="Currency"${currencyLocked() ? " hidden" : ""}>
      <button type="button" data-cur="NGN">₦</button>
      <button type="button" data-cur="CFA">CFA</button>
    </div>
    <a class="wa-float" data-wa-inquiry data-wa-country="benin" href="${waInquiryUrl(WA_BJ)}" target="_blank" rel="noopener" aria-label="WhatsApp">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#fff" d="M12.04 2C6.58 2 2.15 6.4 2.15 11.84c0 1.74.46 3.44 1.33 4.94L2 22l5.36-1.4a10 10 0 0 0 4.68 1.19h.01c5.46 0 9.89-4.4 9.89-9.85C21.94 6.4 17.5 2 12.04 2zm5.72 14.13c-.24.68-1.4 1.3-1.95 1.38-.5.07-1.12.1-1.81-.11-.42-.13-.95-.31-1.64-.6-2.89-1.25-4.77-4.16-4.92-4.35-.14-.2-1.18-1.57-1.18-3 0-1.42.75-2.12 1.01-2.41.27-.29.58-.36.78-.36h.56c.18 0 .42-.07.66.5.24.58.82 2 .89 2.15.07.15.12.32.02.52-.1.2-.14.32-.29.5-.14.17-.3.38-.43.51-.14.14-.29.29-.12.56.16.27.73 1.2 1.56 1.95 1.08.96 1.98 1.26 2.26 1.4.27.14.43.12.59-.07.16-.2.68-.79.86-1.06.18-.27.36-.22.6-.13.25.08 1.57.74 1.84.87.27.14.45.2.52.31.06.11.06.64-.18 1.32z"/></svg>
    </a>`;
  }

  // Once per visit (per tab/session) — not a 20-minute cooldown.
  const WELCOME_SEEN = "jaura_welcome_seen";
  function markWelcomeSeen() {
    try { sessionStorage.setItem(WELCOME_SEEN, "1"); } catch (e) {}
  }

  function showWelcome() {
    if ((document.body.dataset.page || "") === "admin") return;
    try {
      if (sessionStorage.getItem(WELCOME_SEEN)) return;
    } catch (e) {}
    if (document.querySelector("[data-welcome]")) return;
    // Wait for the live site row so referralEnabled() is the owner's real
    // setting, then paint. A failed/absent fetch resolves immediately and
    // the default (ON) keeps today's behaviour.
    if (_siteRowReady && !_siteRowReady.__welcomeAwaited) {
      _siteRowReady.__welcomeAwaited = true;
      const again = () => { try { paintWelcome(); } catch (e) {} };
      _siteRowReady.then(again, again);
      return;
    }
    paintWelcome();
  }

  function welcomeField(en, fr) {
    const first = inFrench() ? fr : en;
    const other = inFrench() ? en : fr;
    return String((_siteConfig && (_siteConfig[first] || _siteConfig[other])) || "");
  }

  function welcomeEnabled() {
    // popup_banner_active is the durable boolean controlled by the Admin
    // Settings switch. Fall back to the legacy text flag only for a site row
    // that predates the migration, so an OFF switch means no modal element or
    // script work is rendered at all.
    const active = _siteConfig && _siteConfig.popup_banner_active;
    if (active !== undefined && active !== null && active !== "") {
      return active === true || String(active).trim().toLowerCase() === "true" || String(active).trim() === "1";
    }
    return String((_siteConfig && _siteConfig.welcome_enabled) || "") !== "0";
  }

  function welcomeUrl(value, fallback, allowHtml) {
    const raw = String(value || "").trim();
    if (!raw) return fallback;
    if (/^https?:\/\//i.test(raw) || raw.startsWith("/") || (allowHtml && /^[\w./-]+\.html(?:[?#].*)?$/i.test(raw))) return raw;
    return fallback;
  }

  function paintWelcome() {
    if ((document.body.dataset.page || "") === "admin" || !welcomeEnabled()) return;
    try {
      if (sessionStorage.getItem(WELCOME_SEEN)) return;
    } catch (e) {}
    if (document.querySelector("[data-welcome]")) return;
    const title = welcomeField("welcome_title", "welcome_title_fr") || tx("promo.welcome");
    const body = welcomeField("welcome_body", "welcome_body_fr");
    const cta = welcomeField("welcome_cta_label", "welcome_cta_label_fr") || tx("promo.shop");
    const href = welcomeUrl(_siteConfig.welcome_cta_href, "shop.html", true);
    const img = welcomeUrl(_siteConfig.welcome_image_url, "images/brand/logo.jpg?v=293", false);
    const el = document.createElement("div");
    el.className = "welcome-pop";
    el.setAttribute("data-welcome", "");
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", escape(title));
    el.innerHTML = `
      <div class="welcome-card">
        <button type="button" class="welcome-x" data-welcome-x aria-label="${tx("nav.close")}">×</button>
        <div class="welcome-panel">
          <img class="welcome-logo" src="${escape(img)}" alt="Jaura" />
          <p class="welcome-hello">${escape(title)}</p>
          ${body ? `<p class="welcome-body">${escape(body).replace(/\n/g, "<br>")}</p>` : ""}
          ${referralEnabled() ? `<p class="welcome-referral">${tx("promo.referral")}</p>` : ""}
          <a class="welcome-cta" href="${escape(href)}" data-welcome-shop>${escape(cta)} ›</a>
        </div>
      </div>`;
    document.body.appendChild(el);
    document.body.classList.add("welcome-open");
    requestAnimationFrame(() => el.classList.add("open"));
    const close = () => {
      markWelcomeSeen();
      el.classList.add("is-out");
      el.classList.remove("open");
      document.body.classList.remove("welcome-open");
      setTimeout(() => el.remove(), 520);
    };
    el.querySelector("[data-welcome-x]")?.addEventListener("click", close);
    el.querySelector("[data-welcome-shop]")?.addEventListener("click", () => { markWelcomeSeen(); });
    el.addEventListener("click", (e) => { if (e.target === el) close(); });
  }

  const SITE = "https://jaurastore.com.ng";
  function absUrl(path) {
    if (!path) return SITE + "/images/brand/og-cover.jpg?v=293";
    if (path.startsWith("http") || path.startsWith("data:")) return path;
    if (path.startsWith("/")) return SITE + path;
    return SITE + "/" + String(path).replace(/^\.\//, "");
  }
  // The square brand logo published to the Supabase `public-assets` bucket
  // (tools/upload_brand_assets.py). Google's Organization/OnlineStore logo
  // should be a clean 1:1 mark, which is exactly what that object is - the
  // cart + "Jaura" wordmark, cropped out of the full brand board.
  const BRAND_LOGO_URL =
    "https://rvkweyipqgsggcnimhxf.supabase.co/storage/v1/object/public/public-assets/brand/logo-square.png";
  // The logo Google and the social cards should use: the owner's uploaded
  // logo when Admin → Branding has one, then the published square brand
  // logo, and the shipped file last. Falling back keeps og:logo and the
  // JSON-LD valid even if a custom upload is later removed from Storage.
  function logoPath() {
    let custom = "";
    try { custom = (settings() || {}).logoUrl || ""; } catch (e) { custom = ""; }
    if (custom) return custom;
    // The live site row records what tools/upload_brand_assets.py published;
    // the constant above is the same URL, kept as the offline-safe default.
    let published = "";
    try {
      const site = getSiteConfig() || {};
      published = site.brand_logo_url || site.brandLogoUrl || "";
    } catch (e) { published = ""; }
    return published || BRAND_LOGO_URL || "/static/logo.png";
  }
  // FAQ answers Google can show as rich results. Kept in step with faq.html.
  const FAQ_LD = [
    ["How do I order?", "01 Select your items. 02 Review your bag. 03 Complete checkout. 04 Send payment in CFA or Naira. 05 Send your payment screenshot to us on WhatsApp. 06 Jaura Store will confirm your payment and your receipt is saved."],
    ["Can I pay in CFA and Naira?", "Yes. Tap CFA or Naira in the menu and prices switch at once. At checkout choose Direct bank transfer — CFA or Direct bank transfer — Naira."],
    ["What is the exchange rate?", "Naira is the main price. CFA is converted each day from the live Naira rate, then rounded."],
    ["Where do you deliver?", "Lagos (Mainland and Island): within 24 to 72 hours. Other Nigerian states and hubs (Ogun, Abuja, Rivers, Edo, Delta, Ekiti, Osun, Oyo, Kwara, Abia, Anambra and more): within 3 to 7 business days. Benin Republic (Cotonou, Abomey-Calavi, Porto-Novo): within 4 to 12 business days. Togo (Lome): within 4 to 12 business days. Shipment rates are confirmed at checkout by city."],
    ["How do I send payment?", "Transfer using the details shown for your chosen currency, then send a screenshot of your payment to us on WhatsApp. You do not need to upload a receipt on the site. Your receipt is saved."],
    ["How do I track my order?", "Message us on WhatsApp with your order ID (for example JA-M8K2Q1) and we will tell you if it is waiting, confirmed, or declined."],
    ["How can I reach you?", careSummary()],
  ];
  // Crumb trail per page so the result shows "jaurastore.com.ng › Shop"
  // instead of a bare URL.
  const CRUMB_LABELS = {
    shop: "Shop", categories: "Categories", product: "Product", about: "Vision",
    faq: "FAQ", delivery: "Delivery", contact: "Contact", checkout: "Checkout",
    cart: "Bag", wishlist: "Wishlist", returns: "Returns", shipping: "Shipping",
    terms: "Terms", privacy: "Privacy", deals: "Deals",
  };
  function breadcrumbLd(page, url, title) {
    const items = [{ "@type": "ListItem", position: 1, name: "Home", item: SITE + "/" }];
    const label = CRUMB_LABELS[page];
    if (label) items.push({ "@type": "ListItem", position: 2, name: page === "product" ? (title || label) : label, item: url });
    return { "@type": "BreadcrumbList", "@id": url + "#crumbs", itemListElement: items };
  }
  function setSeo(opts = {}) {
    const page = (document.body && document.body.dataset.page) || "home";
    const noindex = /^(admin|account|order|order-complete|pay)$/.test(page);
    const file = (location.pathname.split("/").pop() || "index.html");
    const title = opts.title || document.title || "Jaura Store";
    const description = opts.description || "Shop Jaura Store for trendy ready-to-wear clothing, shoes, bags, ankara, household goods, beauty products, and lifestyle essentials with fast delivery across Nigeria and West Africa.";
    const url = opts.url || (SITE + "/" + (file === "index.html" || file === "" ? "" : file) + (opts.keepSearch ? location.search : ""));
    const image = absUrl(opts.image || "images/brand/og-cover.jpg?v=293");
    document.title = title;
    [
      ["name", "description", description],
      ["name", "robots", noindex ? "noindex, nofollow" : "index, follow"],
      ["name", "googlebot", noindex ? "noindex, nofollow" : "index, follow"],
      ["property", "og:type", opts.type || "website"],
      ["property", "og:site_name", "Jaura Store"],
      ["property", "og:title", title],
      ["property", "og:description", description],
      ["property", "og:url", url],
      ["property", "og:image", image],
      ["property", "og:locale", (window.I18N && I18N.lang() === "fr") ? "fr_FR" : "en_US"],
      ["name", "twitter:card", "summary_large_image"],
      ["name", "twitter:title", title],
      ["name", "twitter:description", description],
      ["name", "twitter:image", image],
      // Explicit dimensions let Facebook / WhatsApp / X draw the big card
      // straight away instead of waiting to fetch and measure the file.
      ["property", "og:image:width", "1200"],
      ["property", "og:image:height", "630"],
      ["property", "og:image:alt", "Jaura Store — everything you love, all in one store"],
      ["property", "og:logo", absUrl(logoPath())],
      ["name", "author", "Jaura Store"],
      ["name", "publisher", "Jaura Store"],
      ["name", "theme-color", "#0f0e0c"],
    ].forEach(([attr, key, val]) => {
      let el = document.head.querySelector(`meta[${attr}="${key}"]`);
      if (!el) {
        el = document.createElement("meta");
        el.setAttribute(attr, key);
        document.head.appendChild(el);
      }
      el.setAttribute("content", val);
    });
    let can = document.head.querySelector('link[rel="canonical"]');
    if (!can) {
      can = document.createElement("link");
      can.setAttribute("rel", "canonical");
      document.head.appendChild(can);
    }
    can.setAttribute("href", url);
    if (!document.querySelector('link[rel="icon"]')) {
      const ic = document.createElement("link");
      ic.rel = "icon";
      ic.type = "image/png";
      ic.href = "/static/logo.png";
      document.head.appendChild(ic);
    }
    let ld = document.getElementById("jaura-jsonld");
    if (!ld) {
      ld = document.createElement("script");
      ld.type = "application/ld+json";
      ld.id = "jaura-jsonld";
      document.head.appendChild(ld);
    }
    // The catalogue Google is told about: one entry per live category, so
    // the sitelinks and the knowledge panel can show what the shop sells.
    let cats = [];
    try { cats = (typeof categories === "function" ? categories() : []) || []; } catch (e) { cats = []; }
    const offerCatalog = {
      "@type": "OfferCatalog",
      name: "Jaura Store catalogue",
      itemListElement: cats.map((c) => ({
        "@type": "Offer",
        itemOffered: {
          "@type": "ProductCollection",
          name: (c && (c.name || c.id)) || "",
          url: SITE + "/shop.html?cat=" + encodeURIComponent((c && c.id) || ""),
          image: (c && c.image) ? absUrl(c.image) : image,
        },
      })),
    };
    ld.textContent = JSON.stringify(opts.jsonLd || {
      "@context": "https://schema.org",
      "@graph": graph()
    });

    // Extra nodes describing THIS page: crumb trail, the page's own type
    // (FAQPage / ContactPage / AboutPage / CollectionPage) and, on the
    // listing pages, an ItemList of the categories on show. These are what
    // give the Google result its sitelinks and the FAQ drop-downs.
    function graph() {
      const g = [
        {
          "@type": ["Organization", "OnlineStore"],
          "@id": SITE + "/#store",
          name: "Jaura Store",
          url: SITE,
          logo: absUrl(logoPath()),
          image,
          email: care().email,
          telephone: carePhones()[0] || "",
          currenciesAccepted: "NGN, CFA",
          sameAs: [
            "https://www.tiktok.com/@j_aura_store",
            "https://whatsapp.com/channel/0029Vb7qNQs4yltRRkChu01k"
          ],
          address: [
            { "@type": "PostalAddress", addressLocality: "Cotonou", addressCountry: "BJ" },
            { "@type": "PostalAddress", addressLocality: "Lagos", addressCountry: "NG" }
          ],
          hasOfferCatalog: offerCatalog
        },
        {
          "@type": "WebSite",
          "@id": SITE + "/#website",
          url: SITE,
          name: "Jaura Store",
          publisher: { "@id": SITE + "/#store" },
          inLanguage: ["en", "fr"],
          // sitelinks search box: Google shows a search field under the
          // result and sends the query straight to the shop page
          potentialAction: {
            "@type": "SearchAction",
            target: {
              "@type": "EntryPoint",
              urlTemplate: SITE + "/shop.html?q={search_term_string}"
            },
            "query-input": "required name=search_term_string"
          }
        }
      ];

      // Crumb trail on every page except the bare home page.
      if (page !== "home") g.push(breadcrumbLd(page, url, title));

      // The page's own schema.org type.
      const PAGE_TYPE = { faq: "FAQPage", contact: "ContactPage", about: "AboutPage", shop: "CollectionPage", categories: "CollectionPage" };
      const ptype = PAGE_TYPE[page];
      if (ptype) {
        const node = {
          "@type": ptype,
          "@id": url + "#page",
          url,
          name: title,
          description,
          isPartOf: { "@id": SITE + "/#website" },
          about: { "@id": SITE + "/#store" },
          primaryImageOfPage: image,
        };
        if (page !== "home") node.breadcrumb = { "@id": url + "#crumbs" };
        if (ptype === "FAQPage") {
          node.mainEntity = FAQ_LD.map(([q, a]) => ({
            "@type": "Question",
            name: q,
            acceptedAnswer: { "@type": "Answer", text: a },
          }));
        }
        g.push(node);
      }

      // Listing pages carry an ItemList of the live categories, which is what
      // lets Google build the "Clothes · Shoes · Bags …" sitelink row.
      if (page === "shop" || page === "categories" || page === "home") {
        g.push({
          "@type": "ItemList",
          "@id": url + "#categories",
          name: "Jaura Store categories",
          numberOfItems: cats.length,
          itemListOrder: "https://schema.org/ItemListOrderAscending",
          itemListElement: cats.map((c, i) => ({
            "@type": "ListItem",
            position: i + 1,
            name: (c && (c.name || c.id)) || "",
            url: SITE + "/shop.html?cat=" + encodeURIComponent((c && c.id) || ""),
            image: (c && c.image) ? absUrl(c.image) : image,
          })),
        });
      }
      return g;
    }
  }
  function pageSeo() {
    const page = (document.body && document.body.dataset.page) || "home";
    const map = {
      home: { title: "Jaura Store | Official Fashion, Beauty & Lifestyle Store", description: "Shop Jaura Store for trendy ready-to-wear clothing, shoes, bags, ankara, household goods, beauty products, and lifestyle essentials with fast delivery across Nigeria and West Africa." },
      shop: { title: "All Products · Jaura Store", description: "Browse 250+ pieces at Jaura Store. Filter by category, colour and size. Pay in ₦ or CFA." },
      categories: { title: "Categories · Jaura Store", description: "Shop Jaura Store by category: clothes, shoes, bags, ankara, household, beauty, gadgets and more." },
      product: { title: "Product · Jaura Store", description: "Shop this piece at Jaura Store in Naira or CFA." },
      about: { title: "Vision · Jaura Store", description: "Jaura Store vision — curated fashion and lifestyle from Cotonou and Lagos. Pay in CFA or Naira." },
      faq: { title: "FAQ · Jaura Store", description: "How to order from Jaura Store, delivery to Benin, Lagos and West Africa, payment in CFA or Naira." },
      delivery: { title: "Delivery · Jaura Store", description: "Jaura Store delivery: Lagos 24–72 hours, other Nigerian states 3–7 business days, Benin and Togo 4–12 business days. Fare on WhatsApp." },
      contact: { title: "Contact · Jaura Store", description: "Customer care: " + careSummary() + "." },
      checkout: { title: "Checkout · Jaura Store", description: "Jaura Store checkout — pay by UBA Naira, MTN MoMo CFA or Moov Togo, then upload your receipt." },
      "order-complete": { title: "Order Completed · Jaura Store", description: "Your Jaura Store order has been received." },
      cart: { title: "Bag · Jaura Store", description: "Your Jaura Store bag." },
      deals: { title: "Deals · Jaura Store", description: "Every live Jaura Store deal: flash sales, midnight drops, combos, tiered bulk savings, BOGO and coupon codes." },
      bestsellers: { title: "Best Sellers · Jaura Store", description: "Shop the Jaura Store best sellers — the pieces customers keep coming back for, in Naira or CFA." },
      wishlist: { title: "Wishlist · Jaura Store", description: "Saved pieces at Jaura Store." },
    };
    const row = map[page] || { title: "Jaura Store", description: map.home.description };
    const keepSearch = page === "shop" || page === "product";
    setSeo({ ...row, keepSearch, url: keepSearch ? undefined : (SITE + "/" + (page === "home" ? "" : page + ".html")) });
  }

  function mountChrome() {
    // These nodes live outside the footer for fixed positioning. Remove the
    // previous set before a language switch mounts and binds fresh controls.
    try { mountWaves(); } catch (e) { /* decoration only */ }
    document.querySelectorAll("body > .dock, body > [data-search], body > .wa-float, body > .cur-float")
      .forEach((node) => node.remove());
    const top = document.getElementById("site-header");
    const bot = document.getElementById("site-footer");
    if (top) top.innerHTML = headerHTML();
    if (bot) bot.innerHTML = footerHTML();
    // Paint the customer-care lines from what this device already knows
    // (cache, else the shipped defaults) BEFORE GET /api/site answers. The
    // contact page carries the same three lines as static markup, and without
    // this an English default sat there for the whole round trip on a cold
    // visit - the one place a French shopper still read English.
    try { applyCustomerCare(); } catch (e) { /* chrome only */ }
    // Keep the in-flight promise: showWelcome() must know whether the
    // referral programme is ON before it paints, or a disabled programme
    // still advertises a code for the split second before /api/site lands.
    try { _siteRowReady = loadSiteRow(); } catch (e) { _siteRowReady = null; }
    try {
      const dock = bot && bot.querySelector(".dock");
      if (dock) document.body.appendChild(dock);
      const search = bot && bot.querySelector("[data-search]");
      if (search) document.body.appendChild(search);
      const cur = bot && bot.querySelector(".cur-float");
      if (cur) document.body.appendChild(cur);
      const wa = bot && bot.querySelector(".wa-float");
      if (wa) document.body.appendChild(wa);
    } catch (e) {}
    try { pageSeo(); } catch (e) {}
    try { startCardPlay(); } catch (e) {}
    refreshChrome();
    bindChrome();
    try { refreshWaLinks(); } catch (e) {}
    // mountChrome paints the header BEFORE api/site resolves, so the banner
    // track starts with the default delivery-window text. Repaint it whenever
    // the live site row lands (or the owner saves a new banner) so the moving
    // line always matches what was typed.
    if (!document.documentElement.dataset.jaSiteBannerBound) {
      document.documentElement.dataset.jaSiteBannerBound = "1";
      document.addEventListener("ja:site", () => { try { paintConvBanner(); } catch (e) {} });
    }
    try { if (window.I18N) window.I18N.apply(); } catch (e) {}
    showWelcome();
    try {
      if ((document.body.dataset.page || "") !== "admin") {
        track("visit", { page: document.body.dataset.page || "home" });
        startPresence();
      }
    } catch (e) {}
  }

  let _lastCartBadge = -1;
  function refreshChrome() {
    const n = cartCount();
    document.querySelectorAll("[data-cart-count]").forEach((el) => {
      el.textContent = n;
      // No items, no badge: an empty cart reads as a clean cart glyph
      // (and a "0" bubble can never be mistaken for one real item).
      el.hidden = n === 0;
      if (_lastCartBadge >= 0 && n !== _lastCartBadge) {
        el.classList.remove("badge-pop");
        void el.offsetWidth;      // restart the keyframe on a back-to-back add
        el.classList.add("badge-pop");
      }
    });
    _lastCartBadge = n;
    // Wishlist truthfulness: the badge shows wishCount() - the verified,
    // persisted wishlist - and is HIDDEN at zero rather than rendering a
    // "0" (or, worse, a stale "1" left over from a deleted product's id).
    const wishN = wishCount();
    document.querySelectorAll("[data-wish-count]").forEach((el) => {
      el.textContent = wishN;
      el.hidden = wishN === 0;
    });
    if (document.querySelector("[data-mini].open")) paintMini();
    document.querySelectorAll("[data-cur]").forEach((btn) => {
      btn.classList.toggle("is-on", btn.dataset.cur === currency());
    });
    // The floating currency pill only exists for the English storefront: a
    // French interface means CFA is locked in, so the pill is hidden (and
    // the body class lets CSS hide it as a backstop).
    const locked = currencyLocked();
    try {
      if (document.body && document.body.classList) document.body.classList.toggle("ja-fr", locked);
    } catch (e) {}
    document.querySelectorAll("[data-cur-float]").forEach((el) => {
      el.hidden = locked;
    });
  }

  function bindChrome() {
    document.querySelectorAll("[data-cur]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setCurrency(btn.dataset.cur);
        toast(btn.dataset.cur === "NGN" ? tx("toast.ngn") : tx("toast.cfa"));
      });
    });
    const overlay = document.querySelector("[data-search]");
    const input = document.querySelector("[data-search-input]");
    let activeCat = "all";
    const paintSearch = () => {
      const box = document.querySelector("[data-search-results]");
      const meta = document.querySelector("[data-search-meta]");
      if (!box) return;
      const q = input?.value || "";
      const hits = searchProducts(q, activeCat);
      const shown = (q ? hits : products()).slice(0, 12);
      if (q) logSearchSoon(q, hits.length, activeCat === "all" ? "" : activeCat);
      if (meta) {
        meta.textContent = q
          ? tx(hits.length === 1 ? "search.results" : "search.resultsMany", { n: hits.length })
          : tx("search.type");
      }
      box.innerHTML = shown.map((p) => `
        <a class="search-hit" href="${productUrl(p)}">
          <img src="${asset(p.image)}" alt="${escape(p.name)}" data-fallback-img />
          <span><small>${categoryName(p.category)}</small><br>${escape(displayName(p))}</span>
          <span>${money(priceOf(p))}</span>
        </a>`).join("") + (q && hits.length > 12
        ? `<a class="search-more" href="shop.html?q=${encodeURIComponent(q)}">${tx("search.seeAll", { n: hits.length })}</a>`
        : `<a class="search-more" href="shop.html">${tx("search.browse")}</a>`);
    };
    const chips = document.querySelector("[data-search-chips]");
    const paintSearchChips = () => {
      const cBox = document.querySelector("[data-search-chips]");
      if (!cBox) return;
      cBox.innerHTML = `<button type="button" data-schip="all" class="${activeCat === "all" ? "is-on" : ""}">${tx("search.all")}</button>` +
        categories().map((c) => `<button type="button" data-schip="${escape(c.id)}" class="${activeCat === c.id ? "is-on" : ""}">${escape(categoryName(c.id))}</button>`).join("");
      if (!cBox.dataset.bound) {
        cBox.dataset.bound = "1";
        cBox.addEventListener("click", (e) => {
          const b = e.target.closest("[data-schip]");
          if (!b) return;
          activeCat = b.dataset.schip;
          cBox.querySelectorAll("button").forEach((x) => x.classList.toggle("is-on", x === b));
          paintSearch();
        });
      }
    };
    paintSearchChips();
    document.addEventListener("ja:categories", paintSearchChips);
    const openSearch = () => {
      document.querySelector("[data-mobile]")?.classList.remove("open");
      overlay?.classList.add("open");
      paintSearchChips();
      paintSearch();
      setTimeout(() => input?.focus(), 40);
    };
    document.querySelectorAll("[data-open-search]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        openSearch();
      });
    });
    document.querySelector("[data-menu-search]")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const q = (e.target.querySelector("input")?.value || "").trim();
      if (q) logSearch(q, searchProducts(q).length, "");
      location.href = q ? "shop.html?q=" + encodeURIComponent(q) : "shop.html";
    });
    const menuQ = document.querySelector("[data-menu-q]");
    const menuLive = document.querySelector("[data-menu-live]");
    const paintMenuLive = () => {
      if (!menuLive) return;
      const q = (menuQ?.value || "").trim();
      if (!q) {
        menuLive.hidden = true;
        menuLive.innerHTML = "";
        return;
      }
      const hits = searchProducts(q).slice(0, 8);
      logSearchSoon(q, searchProducts(q).length, "");
      menuLive.hidden = false;
      menuLive.innerHTML = (hits.length
        ? hits.map((p) => `<a class="au-hit" href="${productUrl(p)}">
            <img src="${asset(p.image)}" alt="" data-fallback-img />
            <span>${escape(displayName(p))}</span>
            <em>${money(priceOf(p))}</em>
          </a>`).join("")
        : `<p class="au-hit-empty">${tx("shop.empty")}</p>`) +
        `<a class="au-hit-more" href="shop.html?q=${encodeURIComponent(q)}">${tx("search.seeAll", { n: searchProducts(q).length })}</a>`;
    };
    menuQ?.addEventListener("input", paintMenuLive);
    overlay?.addEventListener("click", (e) => {
      if (e.target === overlay) overlay.classList.remove("open");
    });
    document.querySelector("[data-close-search]")?.addEventListener("click", () => {
      overlay?.classList.remove("open");
    });
    input?.addEventListener("input", paintSearch);
    input?.addEventListener("keydown", (e) => {
      if (e.key === "Escape") overlay.classList.remove("open");
      if (e.key === "Enter") {
        e.preventDefault();
        location.href = "shop.html?q=" + encodeURIComponent(input.value);
      }
    });
    document.querySelectorAll(".has-drop > span").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        el.parentElement.classList.toggle("open");
      });
    });
    if (!document.body.dataset.dropBound) {
      document.body.dataset.dropBound = "1";
      document.addEventListener("click", (e) => {
        if (!e.target.closest(".has-drop")) {
          document.querySelectorAll(".has-drop.open").forEach((n) => n.classList.remove("open"));
        }
      });
    }
    const openMenu = () => {
      document.querySelector("[data-mobile]")?.classList.add("open");
      document.body.classList.add("menu-open");
    };
    const closeMenu = () => {
      document.querySelector("[data-mobile]")?.classList.remove("open");
      document.body.classList.remove("menu-open");
    };
    document.querySelectorAll("[data-open-mini]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        openMini();
      });
    });
    document.querySelector("[data-open-menu]")?.addEventListener("click", openMenu);
    document.querySelector("[data-close-menu]")?.addEventListener("click", closeMenu);
    if (!document.body.dataset.addBound) {
      document.body.dataset.addBound = "1";
      document.body.addEventListener("click", (e) => {
        const wishBtn = e.target.closest("[data-wish]");
        if (wishBtn) {
          e.preventDefault();
          e.stopPropagation();
          toggleWish(wishBtn.dataset.wish);
          const on = isWished(wishBtn.dataset.wish);
          document.querySelectorAll(`[data-wish="${wishBtn.dataset.wish}"]`).forEach((b) => {
            b.classList.toggle("is-on", on);
          });
          refreshChrome();
          return;
        }
        const btn = e.target.closest("[data-add]");
        if (btn) {
          const piece = product(btn.dataset.add);
          if (piece && (piece.options || []).length) {
            location.href = productUrl(piece);
            return;
          }
          addToCart(btn.dataset.add);
        }
      });
    }
    if (!document.body.dataset.scrollBound) {
      document.body.dataset.scrollBound = "1";
      window.addEventListener("scroll", () => {
        document.querySelector("[data-header]")?.classList.toggle("is-solid", window.scrollY > 12);
      }, { passive: true });
    }
  }

  document.addEventListener("ja:cart", refreshChrome);
  document.addEventListener("ja:wish", refreshChrome);
  // The catalogue landing is what lets wishCount() verify persisted ids
  // against live products; without this repaint a stale id counted at
  // first paint would hang over an empty wishlist forever.
  document.addEventListener("ja:catalog", refreshChrome);
  document.addEventListener("ja:currency", () => {
    // 1. Repaint IMMEDIATELY from what is already in memory, so the prices
    //    flip the instant the pill is tapped (no spinner, no blank grid).
    refreshChrome();
    document.dispatchEvent(new CustomEvent("ja:rerender"));
    // 2. Then re-read the catalogue from the database. The repaint above used
    //    whatever this device was holding, and that copy can be stale or
    //    short (a box written mid-deploy, a phone that loaded the shop on a
    //    flaky connection, rows published since the page opened) - which is
    //    how switching ₦ -> CFA could show a truncated grid instead of the
    //    full catalogue. The cached box is dropped, every active/published
    //    row is refetched past every cache, and the page repaints again via
    //    "ja:catalog" when the answer differs from what is on screen.
    refreshCatalog().then(() => {
      document.dispatchEvent(new CustomEvent("ja:rerender"));
    });
  });
  document.addEventListener("ja:lang", () => {
    // Order matters, and the SECOND I18N.apply() is the important half.
    //
    // 1. mountChrome()  - rebuilds header/footer/menu in the new language.
    // 2. I18N.apply()   - translates what mountChrome just wrote.
    // 3. ja:rerender    - the page repaints (product grid, product page, cart)
    //                     from the store, which now answers French names and
    //                     descriptions through displayName/displayDescription.
    // 4. I18N.apply()   - AGAIN. Step 3 replaced big parts of the document with
    //                     freshly built English template strings (the phrases
    //                     are baked into the markup as it is generated, after
    //                     step 2 ran), so without a second sweep the newly
    //                     painted controls stay English until you reload.
    // 5. banner         - the moving line is text too, and it is owned by
    //                     site config rather than by the rerender.
    mountChrome();
    if (window.I18N) { try { I18N.apply(); } catch (e) {} }
    document.dispatchEvent(new CustomEvent("ja:rerender"));
    if (window.I18N) { try { I18N.apply(); } catch (e) {} }
    try { paintConvBanner(); } catch (e) {}
  });

  // First paint always waits for the authoritative API catalogue (never the
  // bundled/localStorage product list). The browser may reuse its short-lived
  // validated response, making a back-to-shop transition substantially faster
  // while the server cache is invalidated on every stock/product write.
  seed = [];
  window.JA_SEED = [];
  invalidateCatalogCache();
  ready = loadSeed(true);

  // Supabase Realtime is not exposed to browsers with a service credential.
  // This no-store change feed is the safe equivalent for this server-backed
  // app: check while visible, repaint only when the canonical rows differ,
  // and refresh immediately on focus/pageshow. Admin saves already dispatch
  // ja:catalog synchronously; this keeps other open devices in step too.
  let liveSyncBusy = false;
  const syncLiveCatalog = (force = false) => {
    if (liveSyncBusy || document.visibilityState === "hidden") return;
    liveSyncBusy = true;
    loadSeed(false, force ? { fresh: true } : {}).catch(() => {}).finally(() => { liveSyncBusy = false; });
  };
  // Realtime updates force a read immediately. The fallback poll is
  // intentionally gentle: the catalogue response is served with
  // no-cache + ETag, so an unchanged shop answers with a cheap 304 and a
  // changed one delivers the new rows - every 15 seconds while visible.
  setInterval(() => syncLiveCatalog(false), 15000);
  window.addEventListener("focus", () => syncLiveCatalog(true));
  window.addEventListener("pageshow", () => syncLiveCatalog(true));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) syncLiveCatalog(true); });

  // Subscribe directly to Supabase postgres_changes with the public anon key.
  // The service-role key never reaches the browser. Any INSERT/UPDATE/DELETE
  // triggers a canonical API reload, which preserves the server's visibility
  // filtering while delivering stock changes to open pages immediately.
  (async () => {
    try {
      const cfgRes = await fetch("api/realtime-config", { cache: "no-store" });
      const cfg = cfgRes.ok ? await cfgRes.json() : null;
      if (!cfg || !cfg.enabled || !cfg.url || !cfg.anonKey) return;
      if (!window.supabase || !window.supabase.createClient) {
        await new Promise((resolve, reject) => {
          const script = document.createElement("script");
          script.src = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2";
          script.onload = resolve; script.onerror = reject;
          document.head.appendChild(script);
        });
      }
      const realtime = window.supabase.createClient(cfg.url, cfg.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      realtime.channel("jaura-live-catalog")
        .on("postgres_changes", { event: "*", schema: "public", table: "products" }, syncLiveCatalog)
        .subscribe();
    } catch (e) { /* five-second no-store fallback above remains active */ }
  })();

  return {
    ready, CATEGORIES: [], pinnedCategoryIds: PINNED_CATEGORY_IDS.slice(), categories, loadServerCategories, saveCategories, deleteCategory, moveCategoryProducts, settings, saveSettings, setBanner, convBannerHTML,
    products, product, publicProductSlug, productUrl, searchProducts, normalizeCategoryId, categoryName, displayName,
    displayDescription, displayOptionValue, displayOptionRaw, inFrench,
    homepageFeatured, homepageFeaturedProducts, homepageFeaturedGroups, loadHomepageFeatured, saveHomepageFeatured,
    currency, setCurrency, currencyLocked, money, moneyExact, moneyRange, priceOf, compareOf, priceRangeOf, priceHTML, toCfa, toNgn, roundCfa, currentRate, bulkUnit, bulkPercent, bulkPercentFor, bulkDiscountTiers, displayCur,
    payUnitOf, flashSaleState, flashSalePercent, flashUnit, flashLabel, lineTags, repaintPrices, paintFlashBadges,
    referralEnabled, promosEnabled,
    cart, addToCart, setQty, clearCart, cartCount, cartDetailed, cartTotal,
    cartQtyFor, stockFor, stockLeft, productAvailableUnits, catalogLive: () => liveCatalogApplied, stockProblems, stockProblemLine,
    wish, isWished, toggleWish, wishDetailed, wishCount, openMini, closeMini,
    toast, upsertProduct, success, priceOnRequest, removeProduct, importProducts, applyServerProduct, syncPending, retryStrandedProducts, reloadCatalog,
    refreshCatalog, invalidateCatalogCache,
    orders, saveOrder, getOrder, updateOrder, nextOrderId,
    isAdmin, loginAdmin, logoutAdmin, adminSession,
    adminAnalytics, adminOrders, setOrderStatus, deleteOrder, flushEvents,
    customer, setCustomer, logoutCustomer, ordersForEmail, getProof, dataUrlToBlob,
    cardHTML, asset, escape, mountChrome, track, logSearch, getStats, setSeo, absUrl, SITE,
    galleryOf, startCardPlay, reviews, addReview, removeReview, setReviews, reviewStats, starsHTML,
    waCountry, setWaCountry, waRegionFor, waNumber, waLink, waInquiryUrl,
    waInquiryText, refreshWaLinks, WA_NG, WA_BJ,
    SOCIAL_NETWORKS, SOCIAL_ICONS, socialNetwork, socialIcon,
    normalizeSocialUrl, socialLinks, socialLinksHTML, paintSocialLinks,
    customerCare: care, careSummary, careWhatsAppHref, applyCustomerCare,
    hydrateFromCache, readCatalogCache,
    mediaHTML,
    lineThumb, mediaKind,
    getSiteConfig, applySiteBranding, applySiteConfig, normalizeServerProduct,
  };
})();
