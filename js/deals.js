/* JauraStore — the /deals storefront controller.
 *
 * Everything on this page is a presentation of what the owner configured in
 * Admin -> Deals: the campaign type, the occasion, the optional countdown,
 * the tiered bulk rules. Nothing about an occasion is hard-coded here, and
 * the page never invents a deal: with zero live campaigns it keeps its warm
 * stacked card and shows the compact fallback shelf (the shop's own tiered
 * bulk items + gift picks) instead of an empty white page.
 *
 * The card is deliberately NOT a copy of any other shop's mart design: the
 * stack, the badge rhythm and the countdown are JauraStore's own warm
 * terracotta/sand/champagne treatment, built on the same tokens as the rest
 * of the storefront.
 */
(function () {
  "use strict";

  var state = {
    payload: null,
    loading: false,
    failed: false,
    filter: "",
    top: 0,
    products: [],
  };
  var countdownTimer = null;

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  /* The shopper-facing copy this page builds, in the active language.
     window.I18N is the engine's public handle; the fallback keeps the English
     wording if a very old cached i18n.js is still in a visitor's browser. */
  function tx(key, vars) {
    try {
      if (window.I18N && typeof window.I18N.t === "function") {
        var s = window.I18N.t(key, vars);
        if (s && s !== key) return s;
      }
    } catch (e) {}
    var table = {
      "deals.liveTitle": "{occasion} deals & drops.",
      "deals.liveOne": "One live deal, configured by the house.",
      "deals.liveMany": "{n} live deals, configured by the house.",
      "deals.title": "Something lovely is on the way.",
      "deals.lede": "Season\u2019s greetings from Jaura Store.",
    };
    var out = table[key] == null ? key : table[key];
    if (vars) {
      Object.keys(vars).forEach(function (k) { out = out.split("{" + k + "}").join(String(vars[k])); });
    }
    return out;
  }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }
  /* store.js exposes its API as a top-level `const JA` — a GLOBAL LEXICAL
     binding, not a window property. Reading only window.JA silently returned
     null here (so every product photo, price line and shelf card vanished),
     which is why both routes are honoured. */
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
  function photoOf(product) {
    var JA = JAorNull();
    if (!product) return "";
    var src = product.image || (product.images && product.images[0]) || "";
    if (!src) return "";
    try { return JA && JA.asset ? JA.asset(src) : src; } catch (e) { return src; }
  }
  function productUrl(product) {
    var JA = JAorNull();
    try { return JA && JA.productUrl ? JA.productUrl(product) : ("/products/" + encodeURIComponent(product.slug || product.id)); }
    catch (e) { return "shop.html"; }
  }
  function priceHTML(product) {
    var JA = JAorNull();
    try { return JA && JA.priceHTML ? JA.priceHTML(product) : ""; } catch (e) { return ""; }
  }
  function stockOf(product) {
    var JA = JAorNull();
    try { return JA && JA.stockFor ? JA.stockFor(product, "") : Number(product.stock) || 0; }
    catch (e) { return 0; }
  }

  /* ------------------------------------------------------------ countdown */
  function pad(n) { return (n < 10 ? "0" : "") + n; }

  function countdownHTML(cd) {
    // Opt-in only: the server sets `show` for an urgency campaign whose owner
    // switched the clock on. A permanent bulk tier or a seasonal preset can
    // never carry one, so this returns nothing for them.
    if (!cd || !cd.show || !cd.mode || cd.mode === "off") return "";
    if (Number(cd.secondsLeft || 0) <= 0) return "";
    return '' +
      '<div class="deal-count deal-count--emerald" data-deal-countdown data-target="' + esc(cd.target || "") + '" data-seconds="' + Number(cd.secondsLeft || 0) + '">' +
        '<div class="deal-count__cells">' +
          '<span class="deal-count__cell"><b data-cd="d">00</b><i>Days</i></span>' +
          '<span class="deal-count__cell"><b data-cd="h">00</b><i>Hours</i></span>' +
          '<span class="deal-count__cell"><b data-cd="m">00</b><i>Mins</i></span>' +
          '<span class="deal-count__cell"><b data-cd="s">00</b><i>Secs</i></span>' +
        '</div>' +
        (cd.mode === "midnight"
          ? '<p class="deal-count__note">Daily window ' + esc(cd.dailyStart || "00:00") + " – " + esc(cd.dailyEnd || "23:59") + '</p>'
          : "") +
      '</div>';
  }

  function paintCountdowns() {
    $$("[data-deal-countdown]").forEach(function (box) {
      var stamp = box.getAttribute("data-target");
      var left = Number(box.getAttribute("data-seconds") || 0);
      if (stamp) {
        var target = Date.parse(stamp);
        if (!isNaN(target)) left = Math.max(0, Math.round((target - Date.now()) / 1000));
      }
      box.setAttribute("data-seconds", String(left));
      var d = Math.floor(left / 86400);
      var h = Math.floor((left % 86400) / 3600);
      var m = Math.floor((left % 3600) / 60);
      var s = left % 60;
      var set = function (key, value) {
        var node = $('[data-cd="' + key + '"]', box);
        if (node) node.textContent = pad(value);
      };
      set("d", d); set("h", h); set("m", m); set("s", s);
      box.classList.toggle("is-done", left <= 0);
      // A finished clock is never left sitting at 00:00:00 — it leaves.
      if (left <= 0) {
        box.hidden = true;
        box.setAttribute("aria-hidden", "true");
        if (box.parentNode) box.parentNode.removeChild(box);
      }
    });
  }

  function startCountdown() {
    if (countdownTimer) return;
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      paintCountdowns();          // still correct, just not animated by CSS
    }
    countdownTimer = setInterval(function () {
      if (document.visibilityState === "hidden") return;
      paintCountdowns();
    }, 1000);
    paintCountdowns();
  }

  /* --------------------------------------------------------- campaign card */
  function campaignProducts(campaign) {
    return (campaign.productIds || []).map(productById).filter(Boolean);
  }

  /* A card photo with the shop's high-DPI srcset (JA.mediaHTML emits the
     400w WebP companion + the full-size original). A campaign that carries
     its own image uses that; otherwise the first product's own photo does. */
  function photoHTML(src, alt) {
    var JA = JAorNull();
    if (JA && JA.mediaHTML) {
      try { return JA.mediaHTML(src, { alt: alt || "", cls: "deal-photo" }); } catch (e) {}
    }
    return '<img src="' + esc(src) + '" alt="' + esc(alt || "") + '" loading="lazy" decoding="async" onerror="fallbackImg(event)" />';
  }

  function mediaHTMLFor(campaign) {
    var products = campaignProducts(campaign);
    var own = campaign.image || "";
    var first = own || photoOf(products[0]);
    if (!first) return "";
    var second = photoOf(products[1]);
    // The campaign's own photo (or its first product's) opens that product's
    // detail page, exactly like every other image on the storefront.
    var lead = products[0] ? productUrl(products[0]) : (campaign.ctaHref || "shop.html");
    return '' +
      '<div class="deal-media' + (second ? " deal-media--pair" : "") + '">' +
        '<a class="deal-media__plate" href="' + esc(lead) + '" aria-label="' + esc(campaign.title || "Deal") + '">' + photoHTML(first, campaign.title) + '</a>' +
        (second ? '<span class="deal-media__plate deal-media__plate--back" aria-hidden="true">' + photoHTML(second, "") + '</span>' : "") +
      '</div>';
  }

  function tiersHTML(campaign) {
    var tiers = campaign.tiers || [];
    if (!tiers.length) return "";
    return '<ul class="deal-tiers">' + tiers.map(function (tier) {
      return '<li><b>' + esc(tier.qty) + '+ pcs</b><span>' + esc(tier.percent) + '% off</span></li>';
    }).join("") + '</ul>';
  }

  function productRail(campaign) {
    var products = campaignProducts(campaign);
    if (!products.length) return "";
    return '' +
      '<div class="deal-rail-head"><span>' + esc(campaign.type === "price_reduction" ? "Tiered savings" : "In this deal") + '</span>' +
        '<a class="deal-rail-more" href="shop.html">Shop all &rarr;</a></div>' +
      '<div class="deal-rail">' + products.slice(0, 8).map(function (product) {
        var sold = stockOf(product) <= 0;
        var photo = photoOf(product);
        return '' +
          '<article class="deal-product' + (sold ? " is-oos" : "") + '">' +
            '<a class="deal-product__media" href="' + esc(productUrl(product)) + '">' +
              (photo ? photoHTML(product.image || product.images && product.images[0], product.name) : "") +
              (sold ? '<span class="pill oos">Out of stock</span>' : "") +
            '</a>' +
            '<h3><a href="' + esc(productUrl(product)) + '">' + esc(product.name || "") + '</a></h3>' +
            priceHTML(product) +
            '<button type="button" class="add-mini" data-add="' + esc(product.id) + '"' + (sold ? " disabled" : "") + '>' +
              (sold ? "Out of stock" : "Add to Cart") + '</button>' +
          '</article>';
      }).join("") + '</div>';
  }

  function campaignCard(campaign, index) {
    var occasion = campaign.occasion || campaign.typeLabel || "";
    var badge = campaign.badge || campaign.typeLabel || "";
    var percent = Number(campaign.percent || 0);
    return '' +
      '<article class="deal-card" data-deal-id="' + esc(campaign.id) + '" data-pos="' + index + '">' +
        '<span class="deal-card__sheet" aria-hidden="true"></span>' +
        '<div class="deal-card__inner">' +
          '<div class="deal-card__copy">' +
            '<div class="deal-badges">' +
              (occasion ? '<span class="deal-badge deal-badge--occasion">' + esc(String(occasion).toUpperCase()) + '</span>' : "") +
              (badge ? '<span class="deal-badge">' + esc(badge) + '</span>' : "") +
              (percent ? '<span class="deal-badge deal-badge--off">' + esc(percent) + '% off</span>' : "") +
              (campaign.code ? '<span class="deal-badge deal-badge--code">Code ' + esc(campaign.code) + '</span>' : "") +
              // A campaign the owner tied to the season the shop is wearing:
              // the season slot, labelled so it reads as part of the edit.
              (campaign.seasonLinked
                ? '<span class="deal-badge deal-badge--season">' + esc((state.payload && state.payload.season && state.payload.season.label) || "Season edit") + '</span>'
                : "") +
            '</div>' +
            '<h2 class="serif-title deal-card__title">' + esc(campaign.title || "Deal") + '</h2>' +
            // The owner's own editorial voice, when they wrote one.
            (campaign.headline ? '<p class="deal-card__headline">' + esc(campaign.headline) + '</p>' : "") +
            (campaign.pitch ? '<p class="deal-card__pitch">' + esc(campaign.pitch) + '</p>' : "") +
            (campaign.subtitle ? '<p class="deal-card__sub">' + esc(campaign.subtitle) + '</p>' : "") +
            (campaign.description ? '<p class="deal-card__desc">' + esc(campaign.description) + '</p>' : "") +
            countdownHTML(campaign.countdown) +
            tiersHTML(campaign) +
            '<div class="deal-card__actions">' +
              '<a class="btn deal-card__cta" href="' + esc(campaign.ctaHref || "shop.html") + '">' + esc(campaign.ctaLabel || "Browse All Products") + '</a>' +
              '<span class="deal-card__type">' + esc(campaign.typeLabel || "") + '</span>' +
            '</div>' +
          '</div>' +
          mediaHTMLFor(campaign) +
        '</div>' +
        productRail(campaign) +
      '</article>';
  }

  function emptyCard(payload) {
    var copy = (payload && payload.empty) || {};
    return '' +
      '<article class="deal-card deal-card--empty" data-pos="0">' +
        '<span class="deal-card__sheet" aria-hidden="true"></span>' +
        '<div class="deal-card__inner">' +
          '<div class="deal-card__copy">' +
            '<div class="deal-badges"><span class="deal-badge deal-badge--occasion">' + esc(String(copy.title || "Gift a little joy").toUpperCase()) + '</span></div>' +
            '<h2 class="serif-title deal-card__title">Gift a little joy</h2>' +
            '<p class="deal-card__desc">' + esc(copy.message || "Thank you for shopping with us — no active deals right now") + '</p>' +
            '<div class="deal-card__actions">' +
              '<a class="btn deal-card__cta" href="' + esc(copy.ctaHref || "shop.html") + '">' + esc(copy.ctaLabel || "Browse All Products") + '</a>' +
            '</div>' +
          '</div>' +
          '<div class="deal-media deal-media--empty" aria-hidden="true"><span class="deal-gift">🎁</span></div>' +
        '</div>' +
      '</article>';
  }

  /* ------------------------------------------------------------- rendering */
  function filteredCampaigns() {
    var campaigns = (state.payload && state.payload.campaigns) || [];
    if (!state.filter) return campaigns;
    return campaigns.filter(function (c) {
      return (c.occasion || "") === state.filter || (c.type || "") === state.filter;
    });
  }

  function paintChips() {
    var box = $("[data-deals-chips]");
    if (!box) return;
    var campaigns = (state.payload && state.payload.campaigns) || [];
    var seen = {};
    var chips = [];
    campaigns.forEach(function (c) {
      var label = c.occasion || c.typeLabel;
      if (!label) return;
      var key = c.occasion || c.type;
      if (seen[key]) return;
      seen[key] = 1;
      chips.push({ key: key, label: label });
    });
    var presets = (state.payload && state.payload.presets && state.payload.presets.occasions) || [];
    if (chips.length < 2 && !campaigns.length) {
      chips = presets.slice(0, 4).map(function (label) { return { key: label, label: label, upcoming: true }; });
    }
    box.hidden = chips.length < 2;
    if (box.hidden) { box.innerHTML = ""; return; }
    box.innerHTML = '<button type="button" class="deal-chip' + (state.filter ? "" : " is-on") + '" data-deal-filter="">All deals</button>' +
      chips.map(function (chip) {
        return '<button type="button" class="deal-chip' + (state.filter === chip.key ? " is-on" : "") + '" data-deal-filter="' + esc(chip.key) + '">' + esc(chip.label) + '</button>';
      }).join("");
    $$("[data-deal-filter]", box).forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.filter = btn.getAttribute("data-deal-filter") || "";
        state.top = 0;
        paintStack();
        paintChips();
      });
    });
  }

  function paintStack() {
    var host = $("[data-deals-stack]");
    if (!host) return;
    var campaigns = filteredCampaigns();
    if (!campaigns.length) {
      host.innerHTML = emptyCard(state.payload);
      host.setAttribute("data-empty", "1");
      paintDots(0);
      startCountdown();
      return;
    }
    host.removeAttribute("data-empty");
    host.innerHTML = campaigns.map(campaignCard).join("");
    layoutStack(host, campaigns.length);
    paintDots(campaigns.length);
    startCountdown();
  }

  function layoutStack(host, count) {
    var cards = $$(".deal-card", host);
    cards.forEach(function (card, i) {
      var off = (i - state.top + count) % count;
      if (off > 2) { card.setAttribute("data-pos", "9"); card.style.zIndex = "1"; return; }
      card.setAttribute("data-pos", String(off));
      card.style.zIndex = String(50 - off);
      if (off > 0) card.setAttribute("aria-hidden", "true");
      else card.removeAttribute("aria-hidden");
    });
  }

  function paintDots(count) {
    var dots = $("[data-deals-dots]");
    var controls = $(".deals-controls");
    if (controls) controls.hidden = count < 2;
    if (!dots) return;
    dots.innerHTML = count < 2 ? "" : new Array(count).fill(0).map(function (_, i) {
      return '<button type="button" class="bstack-dot' + (i === state.top ? " is-on" : "") + '" data-deal-dot="' + i + '" aria-label="Deal ' + (i + 1) + '"></button>';
    }).join("");
    $$("[data-deal-dot]", dots).forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.top = Number(btn.getAttribute("data-deal-dot")) || 0;
        layoutStack($("[data-deals-stack]"), filteredCampaigns().length);
        paintDots(filteredCampaigns().length);
      });
    });
  }

  function shelf() {
    var host = $("[data-deals-shelf]");
    if (!host || !state.payload) return;
    var JA = JAorNull();
    if (!JA || !JA.cardHTML) return;
    var campaigns = (state.payload.campaigns || []);
    var shown = {};
    campaigns.forEach(function (c) { (c.productIds || []).forEach(function (id) { shown[id] = 1; }); });
    var fallback = state.payload.fallback || {};
    var bulk = (fallback.bulk || []).filter(function (row) { return !shown[row.id]; });
    var gifts = (fallback.gifts || []).filter(function (id) { return !shown[id]; });
    var out = "";

    function rail(title, sub, items) {
      if (!items.length) return "";
      return '' +
        '<div class="deals-shelf-block">' +
          '<div class="deals-shelf-head"><div><p class="kicker">' + esc(sub) + '</p><h2 class="serif-title">' + esc(title) + '</h2></div>' +
            '<a class="just-arrow" href="shop.html">Shop all &rarr;</a></div>' +
          '<div class="deals-shelf-rail">' + items.map(function (item) { return JA.cardHTML(item.product); }).join("") + '</div>' +
        '</div>';
    }

    if (bulk.length) {
      out += rail("Bulk & tiered savings", "Save more per piece",
        bulk.map(function (row) {
          var product = productById(row.id);
          return product ? { product: product } : null;
        }).filter(Boolean));
    }
    if (gifts.length) {
      out += rail("Gift ideas for the season", "Seasonal picks",
        gifts.map(function (id) {
          var product = productById(id);
          return product ? { product: product } : null;
        }).filter(Boolean));
    }
    if (!out && (state.payload.campaigns || []).length === 0) {
      out = '<div class="deals-shelf-block"><div class="deals-shelf-head"><div><p class="kicker">Just in</p><h2 class="serif-title">More from the house</h2></div><a class="just-arrow" href="shop.html">Shop all &rarr;</a></div>' +
        '<div class="deals-shelf-rail">' + (state.products || []).slice(0, 10).map(function (p) { return JA.cardHTML(p); }).join("") + '</div></div>';
    }
    host.innerHTML = out;
    startShelfScroll(host);
  }

  /* -------------------------------------------------- auto-scanned bulk list
   * Every product the catalogue ALREADY prices for quantity, each with its own
   * configured rule ("10+ pcs: 10% off", "15+ pcs: 10% off"). The scan runs on
   * the server (deals.scan_bulk_discounts); this only renders what came back,
   * so no threshold is ever hard-coded in the browser.
   */
  function savingText(product, percent) {
    var JA = JAorNull();
    if (!JA) return "";
    var cur = "NGN";
    var price = 0;
    try {
      cur = JA.displayCur ? JA.displayCur(product) : (JA.currency ? JA.currency() : "NGN");
      price = JA.priceOf ? Number(JA.priceOf(product, cur)) : Number(product.priceNgn || 0);
    } catch (e) { price = Number(product.priceNgn || 0); }
    if (!(price > 0) || !(percent > 0)) return "";
    var save = Math.round(price * percent / 100);
    if (!(save > 0)) return "";
    var money = JA.money ? JA.money(save, cur) : String(save);
    return "Save " + money + " per piece";
  }

  function bulkSection() {
    var host = $("[data-deals-bulk]");
    if (!host) return;
    var JA = JAorNull();
    var bulk = (state.payload && state.payload.bulk) || null;
    var items = (bulk && bulk.items) || [];
    if (!JA || !items.length) {
      host.innerHTML = "";
      host.hidden = true;
      return;
    }
    var rows = items.map(function (row) {
      var product = productById(row.id);
      if (!product) return "";
      var photo = photoOf(product);
      var save = savingText(product, row.percent);
      var soldOut = stockOf(product) <= 0;
      return '' +
        '<article class="bulk-row' + (row.pinned ? " is-pinned" : "") + '" data-bulk-id="' + esc(row.id) + '">' +
          '<a class="bulk-row__media" href="' + esc(productUrl(product)) + '" aria-label="' + esc(product.name || "") + '">' +
            (photo ? photoHTML(photo, product.name) : "") +
            (row.pinned ? '<span class="bulk-row__pin">' + tx("deals.pinned", {}) + '</span>' : "") +
          '</a>' +
          '<div class="bulk-row__body">' +
            '<h3 class="bulk-row__name"><a href="' + esc(productUrl(product)) + '">' + esc(product.name || "") + '</a></h3>' +
            '<p class="bulk-row__tier">' + esc(row.label) + (row.variant ? ' <em>· ' + esc(row.variant) + '</em>' : '') + '</p>' +
            (save ? '<p class="bulk-row__save">' + esc(save) + '</p>' : '') +
            '<div class="bulk-row__price">' + priceHTML(product) + '</div>' +
          '</div>' +
          '<button type="button" class="add-mini bulk-row__add" data-add="' + esc(row.id) + '"' + (soldOut ? " disabled" : "") + '>' +
            (soldOut ? (JA.t ? JA.t("card.oos") : "Out of stock") : (JA.t ? JA.t("card.add") : "Add to Cart")) +
          '</button>' +
        '</article>';
    }).filter(Boolean).join("");
    if (!rows) { host.innerHTML = ""; host.hidden = true; return; }
    host.hidden = false;
    host.innerHTML = '' +
      '<div class="deals-bulk__head">' +
        '<div><p class="kicker">Automatic catalogue scan</p>' +
          '<h2 class="serif-title">' + esc(bulk.heading || "Bulk Discounts") + '</h2></div>' +
        '<span class="deals-bulk__count">' + items.length + ' live rule' + (items.length === 1 ? "" : "s") + '</span>' +
      '</div>' +
      '<div class="deals-bulk__list">' + rows + '</div>';
  }

  /* ------------------------------------------------------------ season trim
   * The Season Preset Vault paints the same preset on the home hero (store.js)
   * and on this header: one admin switch, two surfaces, no rebuild.
   */
  function paintSeason(host) {
    var box = host || $("[data-deals-season]");
    if (!box) return;
    var season = (state.payload && state.payload.season) || null;
    if (!season || !season.on || season.id === "off") {
      box.innerHTML = "";
      box.hidden = true;
      document.documentElement.classList.remove("has-season");
      return;
    }
    box.hidden = false;
    box.style.setProperty("--season-accent", season.accent || "#D4AF6A");
    var kicker = season.id === "custom" ? "Season" : "Season edit";
    box.innerHTML = '' +
      (season.image
        ? '<img class="deals-season__img" src="' + esc(season.image) + '" alt="" loading="lazy" decoding="async" />'
        : '<span class="deals-season__spray" aria-hidden="true"></span>') +
      '<p class="deals-season__label"><span class="deals-season__kicker">' + esc(kicker) + '</span>' + esc(season.label) + '</p>';
  }

  function startShelfScroll(host) {
    $$(".deals-shelf-rail", host).forEach(function (rail) {
      if (rail.__jaAuto) return;
      if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      if (typeof requestAnimationFrame !== "function") return;
      var pausedUntil = 0;
      var pause = function () { pausedUntil = performance.now() + 2600; };
      ["pointerdown", "touchstart", "wheel"].forEach(function (ev) {
        try { rail.addEventListener(ev, pause, { passive: true }); } catch (e) {}
      });
      var last = performance.now();
      var step = function (now) {
        var dt = Math.min(50, Math.max(0, now - last));
        last = now;
        if (rail.isConnected && document.visibilityState === "visible" && now >= pausedUntil) {
          var max = rail.scrollWidth - rail.clientWidth;
          if (max > 8) {
            rail.scrollLeft += dt * 0.04;
            if (rail.scrollLeft >= max - 1) rail.scrollLeft = 0;
          }
        }
        rail.__jaAuto = requestAnimationFrame(step);
      };
      rail.__jaAuto = requestAnimationFrame(step);
    });
  }

  function headline() {
    var campaigns = (state.payload && state.payload.campaigns) || [];
    var title = $("[data-deals-headline]");
    var lede = $("[data-deals-lede]");
    if (!title) return;
    if (campaigns.length) {
      // The occasion is the owner's own words (a preset label or typed text);
      // only the sentence around it is translated.
      var occasion = campaigns[0].occasion || campaigns[0].typeLabel || tx("deals.kicker");
      title.textContent = tx("deals.liveTitle", { occasion: occasion });
      if (lede) lede.textContent = campaigns.length === 1
        ? tx("deals.liveOne")
        : tx("deals.liveMany", { n: campaigns.length });
    } else {
      title.textContent = tx("deals.title");
      if (lede) lede.textContent = tx("deals.lede");
    }
  }

  function paintAll() {
    headline();
    paintSeason();
    paintChips();
    paintStack();
    bulkSection();
    shelf();
    startCountdown();
  }

  function loadProducts() {
    var JA = JAorNull();
    try {
      state.products = JA && JA.products ? JA.products() : [];
    } catch (e) { state.products = []; }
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
      .catch(function () {
        state.payload = null;
        state.failed = true;
      })
      .then(function () {
        state.loading = false;
        if (!state.payload) {
          state.payload = { ok: true, campaigns: [], activeCount: 0, empty: {}, fallback: { bulk: [], gifts: [] }, presets: { types: [], occasions: [] } };
        }
        paintAll();
      });
  }

  function bind() {
    var prev = $("[data-deals-prev]");
    var next = $("[data-deals-next]");
    var host = $("[data-deals-stack]");
    var step = function (dir) {
      var total = filteredCampaigns().length;
      if (total < 2) return;
      state.top = (state.top + dir + total) % total;
      layoutStack(host, total);
      paintDots(total);
    };
    if (prev) prev.addEventListener("click", function () { step(-1); });
    if (next) next.addEventListener("click", function () { step(1); });
    if (host) {
      var dragX = null;
      host.addEventListener("pointerdown", function (e) { dragX = e.clientX; });
      host.addEventListener("pointerup", function (e) {
        if (dragX === null) return;
        var dx = e.clientX - dragX;
        dragX = null;
        if (Math.abs(dx) > 48) step(dx < 0 ? 1 : -1);
      });
      host.addEventListener("pointercancel", function () { dragX = null; });
      host.addEventListener("keydown", function (e) {
        if (e.key === "ArrowRight") step(1);
        if (e.key === "ArrowLeft") step(-1);
      });
    }
    document.addEventListener("ja:currency", function () { shelf(); paintStack(); });
    // A language switch re-translates the static dictionary over the hero
    // sentence, so the dynamic part is re-applied on top of it.
    document.addEventListener("ja:lang", function () { headline(); paintChips(); });
    document.addEventListener("ja:catalog", function () {
      loadProducts();
      shelf();
      paintStack();
      paintChips();
    });
  }

  function boot() {
    if ((document.body && document.body.dataset.page) !== "deals") return;
    bind();
    load();
  }

  window.JA_DEALS = { reload: load, paint: paintAll };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
