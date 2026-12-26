/* ============================================================================
   Jaura Store — WARM LUXURY PREVIEW (prototype layer, branch-only)
   ----------------------------------------------------------------------------
   Safe runtime layer loaded last on index.html + shop.html. It:
     * removes the homepage video block + duplicate Best Sellers rail from
       the DOM BEFORE js/app.js' DOMContentLoaded init runs — so the old
       mountHeroVideo()/renderHome() best-seller auto-scroll simply find
       nothing and return (no core file edited, no behaviour half-changed);
     * replaces the hero copy and builds a swipeable 3D stack from the SAME
       best-seller pool renderHome() used (badge "bestseller", then
       featured/sale), reusing JA.priceHTML (live ₦/CFA via the existing
       [data-cur] toggle + repaintPrices), JA.productUrl, JA.mediaHTML,
       JA.galleryOf and the delegated [data-add] / [data-wish] handlers in
       js/store.js — cart, wishlist, search, account and routing untouched;
     * hides butterflies / welcome popup / review widgets (CSS does the
       visual work; nodes are also stripped here when present);
     * adds a scroll-reveal for product cards (transform/opacity only).
   Removing its <script> tag (and the preview CSS link) reverts everything.
   ============================================================================ */
(function () {
  "use strict";
  var doc = document;
  if (!doc.body) return;
  doc.body.classList.add("ja-lux-preview");

  var reduced = false;
  try { reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) {}

  function q(sel, root) { return (root || doc).querySelector(sel); }
  function qa(sel, root) { return Array.prototype.slice.call((root || doc).querySelectorAll(sel)); }

  /* --- 1. Remove video + duplicate best sellers + clutter nodes ---------- */
  qa(".home-promo-wrap, .home-promo").forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
  qa(".header-flies, .foot-flies, .welcome-fly").forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
  var bestRail = q("[data-bestsellers]");
  if (bestRail) {
    var section = bestRail.closest("section") || bestRail;
    if (section.parentNode) section.parentNode.removeChild(section);
  }
  if (window.__jaBest) { clearInterval(window.__jaBest); window.__jaBest = null; }
  qa("[data-welcome]").forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
  doc.body.classList.remove("welcome-open");

  /* --- 2. Hero copy -------------------------------------------------------- */
  var hero = q("#home-hero, .home-hero-static");
  if (hero) {
    var docSlot = q("#hero-doc-slot", hero);
    if (docSlot && docSlot.parentNode) docSlot.parentNode.removeChild(docSlot);

    var kicker = q(".kicker", hero);
    if (kicker) {
      kicker.textContent = "Jaura Store";
      kicker.removeAttribute("data-i18n");
    }
    var title = q("h1", hero);
    if (title) {
      title.textContent = "Curated Luxury, Delivered Fast.";
      title.removeAttribute("data-i18n");
    }
    var sub = q(".ja-lux-sub", hero);
    if (!sub) {
      sub = doc.createElement("p");
      sub.className = "ja-lux-sub";
      sub.textContent = "Signature fashion, bags & essentials across Benin & Nigeria.";
      if (title && title.parentNode) title.parentNode.insertBefore(sub, title.nextSibling);
    }
    var ctaBtn = q(".home-hero-static__cta .btn, .home-hero-static__cta a", hero);
    if (ctaBtn) {
      ctaBtn.className = "btn ja-lux-btn-gold";
      ctaBtn.textContent = "Shop now";
      ctaBtn.setAttribute("href", "shop.html");
      ctaBtn.removeAttribute("data-i18n");
    }
    var chip = q(".ja-lux-chip", hero);
    if (!chip) {
      chip = doc.createElement("p");
      chip.className = "ja-lux-chip";
      chip.textContent = "Visual preview — not live yet";
      var ctaRow = q(".home-hero-static__cta", hero);
      if (ctaRow && ctaRow.parentNode) ctaRow.parentNode.insertBefore(chip, ctaRow.nextSibling);
      else if (sub && sub.parentNode) sub.parentNode.insertBefore(chip, sub.nextSibling);
    }
  }

  /* --- 3. Best-seller pool: exactly the old renderHome() source list ------ */
  /* store.js declares `const JA` — a lexical global, reachable as the bare
     identifier JA from classic scripts but NOT as window.JA. Resolve it
     lazily (and null-safely) at each use instead of capturing it once. */
  function getJA() { try { return JA; } catch (e) { return null; } }

  function galleryFirst(p) {
    var JA = getJA();
    try {
      var g = JA && JA.galleryOf ? JA.galleryOf(p) : null;
      return (g && g[0]) || (p && (p.image || "")) || "";
    } catch (e) { return (p && p.image) || ""; }
  }
  function isPriced(p) {
    var JA = getJA();
    try {
      var n = JA && JA.priceOf ? JA.priceOf(p, JA.currency()) : 0;
      if (Number(n) > 0) return true;
    } catch (e) {}
    return Number(p.priceNgn) > 0 || Number(p.priceCfa) > 0;
  }
  function isPlaceholder(img) { return !img || String(img).indexOf("_placeholder") >= 0; }

  function bestSellerPool() {
    var JA = getJA();
    var all = [];
    try { all = (JA && JA.products && JA.products()) || []; } catch (e) { all = []; }
    if (!all.length && Array.isArray(window.JA_SEED)) all = window.JA_SEED;
    var seen = {}, row = [];
    function push(list) {
      (list || []).forEach(function (p) {
        if (p && p.id && !seen[p.id]) { seen[p.id] = 1; row.push(p); }
      });
    }
    push(all.filter(function (p) { return String(p.badge || "").toLowerCase() === "bestseller"; }));
    push(all.filter(function (p) { return p.featured || String(p.badge || "").toLowerCase() === "sale"; }));
    push(all);
    var qual = row.filter(function (p) { return !isPlaceholder(galleryFirst(p)) && isPriced(p); });
    var pool = (qual.length >= 4 ? qual : row).slice(0, 12);
    /* Same pool, presentation order only: fashion/bags/beauty first so the
       hero stack photographs like the store it promotes. No product is
       invented or fetched from anywhere new. */
    var fashionFirst = { bags: 0, shoes: 0, clothing: 0, ankara: 0, accessories: 0, beauty: 1, skincare: 1, "gift-set": 2, gadgets: 3, household: 4 };
    pool = pool.map(function (p, i) { return { p: p, i: i, r: (p.category in fashionFirst ? fashionFirst[p.category] : 5) }; })
      .sort(function (a, b) { return (a.r - b.r) || (a.i - b.i); })
      .map(function (x) { return x.p; })
      .slice(0, 8);
    return pool;
  }

  var HEART = '<svg class="wish-heart" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06-1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0-7.78 7.78z"/></svg>';

  function stackCardHTML(p, idx) {
    var JA = getJA();
    var name = "";
    try { name = JA && JA.displayName ? JA.displayName(p) : (p.name || ""); } catch (e) { name = p.name || ""; }
    var url = "";
    try { url = JA && JA.productUrl ? JA.productUrl(p) : ("product.html?id=" + encodeURIComponent(p.id)); } catch (e) { url = "shop.html"; }
    var cat = "";
    try { cat = JA && JA.categoryName ? JA.categoryName(p.category) : (p.category || ""); } catch (e) { cat = p.category || ""; }
    var sold = "stock" in p && !(Number(p.stock) > 0);
    var loved = "";
    try { loved = JA && JA.isWished && JA.isWished(p.id) ? " is-on" : ""; } catch (e) {}
    var img = galleryFirst(p);
    var ph = p.placeholderImage || "images/products/_placeholder.jpg";
    var media = "";
    try {
      media = JA && JA.mediaHTML
        ? JA.mediaHTML(img, { alt: name, ph: ph, eager: idx < 2 })
        : '<img src="' + img + '" alt="" onerror="fallbackImg(event)" />';
    } catch (e) { media = '<img src="' + img + '" alt="" onerror="fallbackImg(event)" />'; }
    var price = "";
    try { price = JA && JA.priceHTML ? JA.priceHTML(p) : ""; } catch (e) {}
    var esc = function (s) { return JA && JA.escape ? JA.escape(s) : String(s); };
    return '<article class="ja-stack-card" data-ja-stack-card data-ja-id="' + esc(p.id) + '">' +
      '<a class="ja-stack-media" href="' + url + '" aria-label="' + esc(name) + '">' + media +
      '<span class="ja-stack-badge">Best Seller</span></a>' +
      '<button type="button" class="ja-stack-wish' + loved + '" data-wish="' + esc(p.id) + '" aria-label="Wishlist">' + HEART + "</button>" +
      '<div class="ja-stack-body">' +
        '<div class="ja-stack-cat">' + esc(cat) + "</div>" +
        '<h3><a href="' + url + '">' + esc(name) + "</a></h3>" +
        price +
        '<button type="button" class="ja-stack-cta ja-lux-btn-gold" data-add="' + esc(p.id) + '"' + (sold ? " disabled" : "") + ">" +
          (sold ? "Out of stock" : "Add to bag") + "</button>" +
      "</div></article>";
  }

  /* --- 4. Build + drive the 3D stack --------------------------------------- */
  var mount = q("[data-ja-stack-mount]", hero);
  if (hero && !mount) {
    mount = doc.createElement("div");
    mount.className = "ja-stack-mount";
    mount.setAttribute("data-ja-stack-mount", "");
    var wrap = q(".wrap", hero) || hero;
    wrap.appendChild(mount);
  }
  if (mount) {

  var current = 0;
  var currentId = "";
  var signature = "";
  var cards = [];
  var dotsBox = null, countEl = null, hintEl = null, viewport = null;

  function layout(dragDx) {
    var n = cards.length;
    if (!n) return;
    cards.forEach(function (card, i) {
      var off = i - current;
      var abs = Math.abs(off);
      var x = off * 58, y = abs * 10, z = -abs * 72, ry = off * -16, sc = 1 - abs * 0.07;
      var transform;
      if (off === 0 && dragDx) {
        transform = "translateX(calc(-50% + " + dragDx + "px)) translateY(0px) translateZ(40px) rotateY(" + (dragDx / 14) + "deg) scale(1)";
      } else {
        transform = "translateX(calc(-50% + " + x + "%)) translateY(" + y + "px) translateZ(" + z + "px) rotateY(" + ry + "deg) scale(" + sc + ")";
      }
      card.style.transform = transform;
      card.style.zIndex = String(100 - abs * 10);
      card.style.opacity = abs === 0 ? "1" : abs === 1 ? "0.78" : abs === 2 ? "0.38" : "0";
      card.style.pointerEvents = abs === 0 ? "auto" : abs === 1 ? "auto" : "none";
      card.classList.toggle("is-front", off === 0);
      var links = card.querySelectorAll("a, button");
      for (var k = 0; k < links.length; k++) {
        if (off === 0) links[k].removeAttribute("tabindex");
        else links[k].setAttribute("tabindex", "-1");
      }
    });
    qa(".ja-stack-dot", dotsBox).forEach(function (d, i) {
      d.classList.toggle("is-on", i === current);
      if (i === current) d.setAttribute("aria-current", "true"); else d.removeAttribute("aria-current");
    });
    if (countEl) countEl.textContent = String(current + 1) + " / " + n;
    var front = cards[current];
    if (front) currentId = front.getAttribute("data-ja-id") || "";
  }

  function go(i) {
    var n = cards.length;
    if (!n) return;
    current = ((i % n) + n) % n;
    layout(0);
    if (hintEl) hintEl.classList.add("is-done");
  }

  function build(keepIndex) {
    var pool = bestSellerPool();
    var jaNow = getJA();
    var sig = pool.map(function (p) { return p.id; }).join(",") + "|" + (jaNow && jaNow.priceHTML ? "ja" : "noja");
    if (!pool.length) { mount.innerHTML = ""; signature = ""; cards = []; return; }
    if (sig === signature && cards.length) { layout(0); return; }
    signature = sig;

    var prevIndex = current;
    mount.innerHTML =
      '<div class="ja-stack" data-ja-stack role="region" aria-roledescription="carousel" aria-label="Best sellers" tabindex="0">' +
        pool.map(stackCardHTML).join("") +
        '<div class="ja-stack-pedestal" aria-hidden="true"></div>' +
      "</div>" +
      '<div class="ja-stack-controls">' +
        '<button type="button" class="ja-stack-arrow" data-ja-prev aria-label="Previous best seller">‹</button>' +
        '<div class="ja-stack-dots" data-ja-dots role="tablist" aria-label="Choose best seller"></div>' +
        '<button type="button" class="ja-stack-arrow" data-ja-next aria-label="Next best seller">›</button>' +
      "</div>" +
      '<div class="ja-stack-count" data-ja-count aria-live="polite"></div>' +
      '<p class="ja-stack-hint" data-ja-hint>Swipe to explore</p>' +
      '<p class="ja-stack-note">Preview concept — try Add to bag, the ₦ / CFA pill, search and the heart.</p>';

    viewport = q("[data-ja-stack]", mount);
    cards = qa("[data-ja-stack-card]", mount);
    dotsBox = q("[data-ja-dots]", mount);
    countEl = q("[data-ja-count]", mount);
    hintEl = q("[data-ja-hint]", mount);

    pool.forEach(function (p, i) {
      var d = doc.createElement("button");
      d.type = "button";
      d.className = "ja-stack-dot";
      d.setAttribute("role", "tab");
      d.setAttribute("aria-label", "Show best seller " + (i + 1));
      d.addEventListener("click", function () { go(i); });
      dotsBox.appendChild(d);
    });

    var keep = pool.findIndex(function (p) { return String(p.id) === String(currentId); });
    current = keep >= 0 ? keep : (keepIndex ? Math.min(prevIndex, pool.length - 1) : 0);
    if (current < 0) current = 0;

    var prevBtn = q("[data-ja-prev]", mount), nextBtn = q("[data-ja-next]", mount);
    prevBtn.addEventListener("click", function () { go(current - 1); });
    nextBtn.addEventListener("click", function () { go(current + 1); });

    viewport.addEventListener("keydown", function (e) {
      if (e.key === "ArrowRight") { e.preventDefault(); go(current + 1); }
      if (e.key === "ArrowLeft") { e.preventDefault(); go(current - 1); }
    });

    /* Drag / swipe (pointer events cover touch + mouse; pan-y keeps vertical
       scrolling native so the page never gets trapped by the stack). */
    var startX = null, dragging = false, startT = 0, suppress = false;
    function frontCard() { return cards[current]; }
    viewport.addEventListener("pointerdown", function (e) {
      if (e.target.closest("[data-ja-prev], [data-ja-next], .ja-stack-dot")) return;
      startX = e.clientX; startT = Date.now(); dragging = true;
      var fc = frontCard(); if (fc) fc.classList.add("is-dragging");
      try { viewport.setPointerCapture(e.pointerId); } catch (err) {}
    });
    viewport.addEventListener("pointermove", function (e) {
      if (!dragging || startX === null) return;
      layout(e.clientX - startX);
    });
    function endDrag(e) {
      if (!dragging) return;
      dragging = false;
      var fc = frontCard(); if (fc) fc.classList.remove("is-dragging");
      var dx = startX === null ? 0 : e.clientX - startX;
      var dt = Math.max(1, Date.now() - startT);
      var velocity = Math.abs(dx) / dt;
      startX = null;
      if (Math.abs(dx) > 56 || (Math.abs(dx) > 22 && velocity > 0.45)) {
        suppress = true;
        setTimeout(function () { suppress = false; }, 350);
        go(dx < 0 ? current + 1 : current - 1);
      } else {
        layout(0);
      }
    }
    viewport.addEventListener("pointerup", endDrag);
    viewport.addEventListener("pointercancel", endDrag);
    viewport.addEventListener("click", function (e) {
      if (!suppress) return;
      e.preventDefault(); e.stopPropagation();
    }, true);

    /* Desktop pointer tilt on the front card (fine pointers only). */
    if (!reduced && window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
      viewport.addEventListener("pointermove", function (e) {
        if (dragging || !cards[current]) return;
        var r = viewport.getBoundingClientRect();
        if (!r.width) return;
        var px = (e.clientX - r.left) / r.width - 0.5;
        var py = (e.clientY - r.top) / r.height - 0.5;
        cards[current].style.transform =
          "translateX(-50%) translateY(0px) translateZ(40px) rotateY(" + (px * 10) + "deg) rotateX(" + (-py * 8) + "deg) scale(1)";
      });
      viewport.addEventListener("pointerleave", function () { if (!dragging) layout(0); });
    }

    layout(0);
  }

  build(false);

  /* The catalogue arrives asynchronously (store.js wipes the bundled seed
     and waits for api/catalog), so rebuild once JA.ready settles and poll
     briefly until the pool is non-empty. On a catalogue-less static host
     this simply expires and the hero keeps its copy without an empty stack. */
  var jaReady = getJA();
  if (jaReady && jaReady.ready && typeof jaReady.ready.then === "function") {
    jaReady.ready.then(function () { build(true); }, function () { build(true); });
  }
  var buildTries = 0;
  var buildPoll = setInterval(function () {
    var jaNow = getJA();
    var readyBuilt = cards.length && jaNow && jaNow.priceHTML && signature.indexOf("|ja") >= 0;
    if (readyBuilt || ++buildTries > 30) { clearInterval(buildPoll); return; }
    build(true);
  }, 700);

  /* Rebuild only when the live catalogue actually changes the pool
     (prices still repaint themselves via repaintPrices/[data-price-for]). */
  var rebuildTimer = null;
  function queueRebuild() {
    if (rebuildTimer) clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(function () { build(true); }, 250);
  }
  doc.addEventListener("ja:catalog", queueRebuild);
  doc.addEventListener("ja:rerender", queueRebuild);
  doc.addEventListener("ja:currency", function () { layout(0); });
  } /* end if (mount) — shop page has no hero stack, still gets card reveal below */

  /* --- 5. Product-card scroll reveal (transform/opacity only) ------------- */
  var io = null;
  if (!reduced && "IntersectionObserver" in window) {
    io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) { en.target.classList.add("is-in"); io.unobserve(en.target); }
      });
    }, { threshold: 0.08, rootMargin: "0px 0px -6% 0px" });
  }
  function watchCards() {
    qa(".card").forEach(function (c) {
      if (c.closest(".ja-stack")) return;
      if (c.classList.contains("ja-lux-watched")) return;
      c.classList.add("ja-lux-watched");
      if (!io) { c.classList.add("is-in"); return; }
      c.classList.add("ja-lux-reveal");
      io.observe(c);
    });
  }
  watchCards();
  doc.addEventListener("ja:rerender", function () { setTimeout(watchCards, 60); });
  doc.addEventListener("ja:catalog", function () { setTimeout(watchCards, 60); });
  if (io) {
    window.addEventListener("scroll", function () {}, { passive: true });
    /* Safety net: anything the observer somehow missed becomes visible. */
    setTimeout(function () {
      qa(".card.ja-lux-reveal:not(.is-in)").forEach(function (c) {
        var r = c.getBoundingClientRect();
        if (r.top < window.innerHeight) c.classList.add("is-in");
      });
    }, 1800);
  }
})();
