function param(name) {
  const value = new URLSearchParams(location.search).get(name);
  if (value != null && (name !== "slug" || String(value).trim())) return value;
  if (name !== "slug") return null;
  const match = String(location.pathname || "").match(/^\/products\/([^/]+)\/?$/i);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch (e) { return match[1]; }
}

function compressImage(file, max = 1280, quality = 0.82, targetBytes = 900 * 1024) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error("Please upload an image screenshot."));
      return;
    }
    const dataUrlSize = (url) => {
      const b64 = String(url || "").split(",")[1] || "";
      return Math.floor(b64.length * 3 / 4);
    };
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let longest = Math.min(max, Math.max(img.width, img.height) || max);
        let best = "";
        for (let pass = 0; pass < 8; pass += 1) {
          const scale = Math.min(1, longest / Math.max(img.width, img.height));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          const ctx = canvas.getContext("2d", { alpha: false });
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const q = Math.max(0.46, quality - pass * 0.06);
          const candidate = canvas.toDataURL("image/jpeg", q);
          best = candidate;
          if (dataUrlSize(candidate) <= targetBytes) {
            resolve(candidate);
            return;
          }
          longest = Math.max(480, Math.floor(longest * 0.84));
        }
        // If a pathological screenshot is still slightly over target, submit
        // the smallest version we produced rather than the original multi-MB
        // camera file. The server's receipt cap remains the final guard.
        resolve(best);
      };
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function t(key, vars) {
  try {
    if (window.I18N && typeof window.I18N.t === "function") {
      const s = window.I18N.t(key, vars);
      if (s && s !== key) return s;
    }
  } catch (e) {}
  const tail = String(key || "").split(".").pop();
  let s = tail.replace(/([A-Z])/g, " $1").replace(/[-_]/g, " ").replace(/^\w/, (c) => c.toUpperCase()).trim();
  if (vars) {
    Object.keys(vars).forEach((k) => {
      s = s.split("{" + k + "}").join(String(vars[k]));
    });
  }
  return s;
}

function catCover(c) {
  const img = (c && c.image) || "";
  // A document can never render in an <img>, so fall back to the cover art.
  if (img && JA.mediaKind && JA.mediaKind(img) !== "image") return "images/brand/logo.jpg?v=292";
  return img ? (JA.asset ? JA.asset(img) : img) : "images/brand/logo.jpg?v=292";
}

function renderCategories() {
  const box = document.querySelector("[data-cat-list]");
  if (!box) return;
  box.innerHTML = JA.categories().map((c) => {
    const n = JA.products().filter((p) => p.category === c.id).length;
    return `<a class="cat-tile" href="shop.html?cat=${encodeURIComponent(c.id)}">
      ${JA.mediaHTML(catCover(c), { alt: JA.categoryName(c.id) })}
      <small>${t("cats.shop")}</small>
      <h3>${JA.escape(JA.categoryName(c.id))}</h3>
      <span>${t(n === 1 ? "cats.piece" : "cats.pieces", { n })}</span>
    </a>`;
  }).join("");
}

/** Milliseconds of a product's own creation/edit stamp, or 0.
 *
 * The catalogue carries whichever spelling the backend wrote: Supabase rows
 * have created_at/updated_at, the admin editor writes updatedAt, and the
 * bundled seed rows carry no date at all. 0 keeps those rows in catalogue
 * order (Array.sort is stable), so the row an owner just saved - the only
 * one with a real timestamp - sorts to the front without reshuffling the
 * rest of the shop. */
function productStamp(p) {
  if (!p) return 0;
  const raw = p.createdAt || p.created_at || p.updated_at || p.updatedAt || p.at || "";
  const n = Date.parse(String(raw));
  return Number.isFinite(n) ? n : 0;
}

function newestTwelve() {
  const all = JA.products();
  // Products the owner flagged "New Product Arrival" on the product editor's
  // promo ribbon lead the row - that dropdown is the control for this
  // section, and before this it only drove the card's pill, so ticking it
  // never actually moved a product into "Just in". Within each group the
  // newest row wins, so a product created without a badge still surfaces as
  // soon as its group is reached (featured, then everything else).
  const isNew = (p) => p.badge === "new";
  const newest = (a, b) => productStamp(b) - productStamp(a);
  const arrivals = all.filter(isNew).sort(newest);
  const featured = all.filter((p) => !isNew(p) && p.featured).sort(newest);
  const rest = all.filter((p) => !isNew(p) && !p.featured).sort(newest);
  return arrivals.concat(featured, rest).slice(0, 12);
}

function startCatSlide() {
  const el = document.querySelector("[data-home-cats]");
  if (!el) return;
  clearInterval(window.__jaCat);
  window.__jaCat = setInterval(() => {
    const max = el.scrollWidth - el.clientWidth;
    if (max <= 8) return;
    const next = el.scrollLeft + Math.max(120, el.clientWidth * 0.45);
    el.scrollTo({ left: next >= max - 6 ? 0 : next, behavior: "smooth" });
  }, 2800);
}

/* A storefront read that can never hang the page.
 *
 * These calls decorate the shop (site settings, most-viewed rail). A plain
 * fetch with no signal waits forever on a dropped mobile connection, so the
 * page keeps its skeleton spinner and the request stacks up on the next
 * navigation. JA_NET already gives this guarantee to every storefront API
 * call; this is the same guard for the few direct reads. */
function timedFetch(url, options = {}, ms = 8000) {
  const opts = Object.assign({ credentials: "same-origin" }, options);
  if (!opts.signal && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    opts.signal = AbortSignal.timeout(ms);
  }
  return fetch(url, opts);
}

function renderHome() {
  const newIn = document.querySelector("[data-new]");
  if (newIn) {
    let list = [];
    try { list = JA.homepageFeaturedProducts ? JA.homepageFeaturedProducts(12) : []; } catch (e) { list = []; }
    if (!list.length) {
      try { list = newestTwelve(); } catch (e) { list = []; }
      if (!list.length) {
        const raw = (typeof JA.products === "function" ? JA.products() : []) || window.JA_SEED || [];
        list = raw.slice(0, 12);
      }
    }
    try {
      newIn.innerHTML = list.map(JA.cardHTML).join("");
    } catch (e) {
      newIn.innerHTML = list.map((p) => {
        const img = (p.images && p.images[0]) || p.image || "";
        const url = JA.productUrl ? JA.productUrl(p) : ("/products/" + encodeURIComponent(p.slug || p.name || "product"));
        const name = p.name || "";
        return `<article class="card"><a class="card-media" href="${url}"><img src="${img}" alt="" loading="lazy" decoding="async" data-fallback-img></a><div class="card-body"><h3><a href="${url}">${name}</a></h3></div></article>`;
      }).join("");
    }
  }
  const cats = document.querySelector("[data-home-cats]");
  if (cats) {
    // The tiles the shopper sees before touching anything load eagerly: the
    // category row is the first thing under the hero on a phone, and leaving
    // all of it lazy made the top of the page a row of grey boxes. The rest
    // stay lazy (and none of them are marked low - see mediaHTML in store.js).
    const EAGER_TILES = 4;
    cats.innerHTML = JA.categories().map((c, index) => {
      return `<a class="home-cat" href="shop.html?cat=${encodeURIComponent(c.id)}">
        ${JA.mediaHTML(catCover(c), { alt: JA.categoryName(c.id), eager: index < EAGER_TILES })}
        <span>${JA.escape(JA.categoryName(c.id))}</span>
      </a>`;
    }).join("");
    startCatSlide();
  }
  // The Best Sellers wall lives INSIDE the brown hero (owner directive):
  // there is no separate Best Sellers section below it any more.
  renderHeroWall();
  observeHowSteps();
}

/* The shop's filter state.
 *
 * `min` / `max` are PRICE BOUNDS IN THE ACTIVE CURRENCY, which is why `cur`
 * is part of the state. 1 ₦ converts to a fraction of a CFA at the live
 * admin rate, so a bound captured in Naira is roughly double the same
 * product's CFA price: leaving it in place across a currency switch silently
 * filtered out every product that fell under the old Naira floor, and the
 * grid came back short (the "27 products in ₦, 17 in CFA" report).
 * renderShop() re-derives the bounds from the catalogue whenever `cur` no
 * longer matches JA.currency(). */
const shopFilter = {
  min: 0, max: 0, color: "", size: "", inited: false, cat: "", cur: "",
  // Whether the PRICE bounds were actually chosen by the shopper. The drawer
  // still paints sensible lo/hi sliders, but an untouched range must never
  // filter the catalogue: the first paint can happen before /api/site hands
  // over the live exchange rate, when every Naira-anchored product converts
  // to 0 and the derived floor (`lo`) is then a price most of the shop sits
  // below. That single frozen bound is what reduced a 259-product catalogue
  // to one visible card for a French visitor (French locks the currency to
  // F CFA), and it is also how a brand-new unpriced product disappeared from
  // the grid while still showing on the admin order form.
  touched: false,
};

/** Forget price bounds captured in a currency that is no longer active. */
function resetShopFilterForCurrency() {
  let cur = "NGN";
  try { cur = JA.currency(); } catch (e) { cur = "NGN"; }
  if (shopFilter.cur === cur) return false;
  shopFilter.cur = cur;
  shopFilter.min = 0;
  shopFilter.max = 0;
  shopFilter.inited = false;        // paintFilterDrawer re-derives lo/hi
  shopFilter.touched = false;       // a new currency means an untouched range
  return true;
}

function colorKey(v) {
  const s = String(v || "").trim();
  if (!s || /^#/.test(s)) return "";
  return s;
}
function productColors(p) {
  const out = [];
  (p.colors || []).forEach((c) => { const k = colorKey(c); if (k) out.push(k); });
  (p.options || []).forEach((o) => {
    const t = String(o.title || "").toLowerCase();
    if (/colou?r|scents/.test(t)) (o.values || []).forEach((v) => { const k = colorKey(v); if (k) out.push(k); });
  });
  return [...new Set(out)];
}
function productSizes(p) {
  const out = [];
  (p.options || []).forEach((o) => {
    const t = String(o.title || "").toLowerCase();
    if (/size|length/.test(t) && !/colou?r/.test(t)) (o.values || []).forEach((v) => out.push(String(v)));
  });
  return [...new Set(out)];
}
/** The visible label for a variant (colour/size) value.
 *
 * Translation is for reading only: every data-* attribute, cart line and order
 * row keeps the raw value, because that string is the variant's identity -
 * optionStock is keyed by it and stock would silently read 0 if the French
 * label ever reached it. */
function variantLabel(p, value) {
  const raw = String(value == null ? "" : value);
  if (!raw) return "";
  let prod = p;
  // A stored order line is not a product row - it carries the id only, so look
  // the variant table up from the catalogue. Missing product = shared
  // vocabulary only, which is still a correct label.
  if (!prod || !Array.isArray(prod.options)) {
    const id = p && p.id;
    prod = null;
    if (id) { try { prod = JA.product(id) || null; } catch (e) { prod = null; } }
  }
  const list = (prod && Array.isArray(prod.options)) ? prod.options : [];
  return JA.displayOptionValue(list.length ? list[0] : null, raw);
}
function translateOptionTitle(title) {
  const s = String(title || "").trim();
  if (window.I18N && I18N.lang() === "fr") {
    const lower = s.toLowerCase();
    if (/colou?r/.test(lower)) return "Couleur";
    if (/shoe\s*size/.test(lower)) return "Pointure";
    if (/size/.test(lower)) return "Taille";
    if (/length/.test(lower)) return "Longueur";
    if (/scents?/.test(lower)) return "Parfum";
    if (/type/.test(lower)) return "Type";
    if (/number/.test(lower)) return "Nombre";
    if (/quantity/.test(lower)) return "Quantité";
  }
  return s;
}
/** A product's active-currency price, or 0 when it is not known yet.
 *
 *  0 is a real state, not a cheap product: a row can be created before its
 *  price is entered ("price on request"), and every Naira-anchored row reads
 *  0 in F CFA until the live exchange rate arrives. Callers must never treat
 *  that as "below the floor". */
function shopPrice(p) {
  try {
    const n = Number(JA.priceOf(p));
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch (e) {
    return 0;
  }
}

function applyShopFilters(list) {
  return list.filter((p) => {
    const price = shopPrice(p);
    // Price bounds apply only when the shopper set them, and only to rows
    // whose price is known. An untouched range (or a price still awaiting
    // the live rate) never hides a product.
    if (shopFilter.touched && price > 0) {
      if (shopFilter.min != null && price < shopFilter.min) return false;
      if (shopFilter.max != null && shopFilter.max > 0 && price > shopFilter.max) return false;
    }
    if (shopFilter.color) {
      const want = shopFilter.color.toLowerCase();
      if (!productColors(p).some((c) => c.toLowerCase() === want)) return false;
    }
    if (shopFilter.size && !productSizes(p).includes(shopFilter.size)) return false;
    return true;
  });
}
function paintFilterDrawer(baseList) {
  const body = document.querySelector("[data-filt-body]");
  if (!body) return;
  const prices = baseList.map(shopPrice).filter((n) => n > 0);
  const lo = prices.length ? Math.min(...prices) : 0;
  const hi = prices.length ? Math.max(...prices) : 0;
  // The slider POSITIONS are always re-derived from the live catalogue. They
  // only become an actual filter once the shopper moves one (see syncLab),
  // so a range painted before the exchange rate arrived cannot hide rows.
  if (!shopFilter.inited || !shopFilter.touched) {
    shopFilter.min = lo;
    shopFilter.max = hi;
    shopFilter.inited = true;
  }
  if (hi && shopFilter.max > hi) shopFilter.max = hi;
  if (shopFilter.min < lo) shopFilter.min = lo;
  const colorCount = {};
  const sizeCount = {};
  baseList.forEach((p) => {
    productColors(p).forEach((c) => { colorCount[c] = (colorCount[c] || 0) + 1; });
    productSizes(p).forEach((s) => { sizeCount[s] = (sizeCount[s] || 0) + 1; });
  });
  const colors = Object.keys(colorCount).sort((a, b) => a.localeCompare(b));
  const sizes = Object.keys(sizeCount).sort((a, b) => {
    const na = Number(a), nb = Number(b);
    if (!isNaN(na) && !isNaN(nb)) return na - nb;
    return a.localeCompare(b);
  });
  const minV = shopFilter.min || lo;
  const maxV = shopFilter.max || hi;
  const cfa = JA.currency() === "CFA";
  const step = cfa ? 50 : 1;
  body.innerHTML = `
    <section class="filt-block">
      <h3>${t("filt.price")}</h3>
      <div class="filt-range">
        <input type="range" data-fmin min="${lo}" max="${hi}" step="${step}" value="${minV}" />
        <input type="range" data-fmax min="${lo}" max="${hi}" step="${step}" value="${maxV}" />
      </div>
      <div class="filt-price-row">
        <p data-fprice-lab>${t("filt.priceLab")} ${JA.money(minV)} — ${JA.money(maxV)}</p>
        <button type="button" class="filt-apply" data-apply-filter>${t("filt.apply")}</button>
      </div>
    </section>
    <section class="filt-block">
      <h3>${t("filt.color")}</h3>
      ${colors.length ? colors.map((c) => `
        <button type="button" class="filt-row ${shopFilter.color === c ? "is-on" : ""}" data-fcolor="${JA.escape(c)}">
          <span>${JA.escape(JA.displayOptionValue(null, c))}</span>
          <i>${colorCount[c]}</i>
        </button>`).join("") : `<p class="filt-empty">${t("filt.noColor")}</p>`}
    </section>
    <section class="filt-block">
      <h3>${t("filt.size")}</h3>
      ${sizes.length ? sizes.map((s) => `
        <button type="button" class="filt-row ${shopFilter.size === s ? "is-on" : ""}" data-fsize="${JA.escape(s)}">
          <span>${JA.escape(JA.displayOptionValue(null, s))}</span>
          <i>${sizeCount[s]}</i>
        </button>`).join("") : `<p class="filt-empty">${t("filt.noSize")}</p>`}
    </section>
    <button type="button" class="filt-clear" data-clear-filter>${t("filt.clear")}</button>`;
  const lab = body.querySelector("[data-fprice-lab]");
  const minEl = body.querySelector("[data-fmin]");
  const maxEl = body.querySelector("[data-fmax]");
  const syncLab = () => {
    let a = Number(minEl.value), b = Number(maxEl.value);
    if (cfa) { a = JA.roundCfa(a); b = JA.roundCfa(b); }
    if (a > b) { const t = a; a = b; b = t; }
    minEl.value = String(a);
    maxEl.value = String(b);
    shopFilter.min = a;
    shopFilter.max = b;
    // This is the shopper's own choice, so from here the bounds DO filter.
    shopFilter.touched = true;
    if (lab) lab.textContent = t("filt.priceLab") + " " + JA.money(a) + " — " + JA.money(b);
  };
  minEl?.addEventListener("input", syncLab);
  maxEl?.addEventListener("input", syncLab);
}
function openShopFilter() {
  const draw = document.querySelector("[data-filt-draw]");
  const mask = document.querySelector("[data-filt-mask]");
  if (!draw) return;
  draw.removeAttribute("hidden");
  mask?.removeAttribute("hidden");
  draw.classList.add("open");
  mask?.classList.add("open");
  document.body.classList.add("filt-open");
}
function closeShopFilter() {
  document.querySelector("[data-filt-draw]")?.classList.remove("open");
  document.querySelector("[data-filt-mask]")?.classList.remove("open");
  document.body.classList.remove("filt-open");
  setTimeout(() => {
    document.querySelector("[data-filt-draw]")?.setAttribute("hidden", "");
    document.querySelector("[data-filt-mask]")?.setAttribute("hidden", "");
  }, 280);
}
function bindShopFilter() {
  if (document.body.dataset.filtBound) return;
  document.body.dataset.filtBound = "1";
  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-open-filter]")) {
      e.preventDefault();
      openShopFilter();
      return;
    }
    if (e.target.closest("[data-close-filter]") || e.target.closest("[data-filt-mask]")) {
      closeShopFilter();
      return;
    }
    if (e.target.closest("[data-apply-filter]")) {
      renderShop();
      closeShopFilter();
      return;
    }
    if (e.target.closest("[data-clear-filter]")) {
      shopFilter.color = "";
      shopFilter.size = "";
      shopFilter.inited = false;
      // Clearing the filter means "show everything" - including products
      // whose price is not known yet, so the price range must stop filtering.
      shopFilter.touched = false;
      shopFilter.min = 0;
      shopFilter.max = 0;
      renderShop();
      return;
    }
    const col = e.target.closest("[data-fcolor]");
    if (col) {
      const v = col.getAttribute("data-fcolor");
      shopFilter.color = shopFilter.color === v ? "" : v;
      renderShop();
      openShopFilter();
      return;
    }
    const sz = e.target.closest("[data-fsize]");
    if (sz) {
      const v = sz.getAttribute("data-fsize");
      shopFilter.size = shopFilter.size === v ? "" : v;
      renderShop();
      openShopFilter();
    }
  });
}

/** "257 products" / "257 produits", singular included.
 *
 * The count line is painted by renderShop() on every catalogue repaint (a
 * currency switch, an admin save arriving over the live sync), so it cannot
 * rely on a later I18N sweep to fix it: a shopper reading French saw the
 * English word between two paints. The plural is decided here, where the
 * number is known. */
function productCountLabel(n) {
  const total = Math.max(0, Number(n) || 0);
  let fr = false;
  try { fr = !!(window.I18N && I18N.lang && I18N.lang() === "fr"); } catch (e) { fr = false; }
  if (fr) return total + (total === 1 ? " produit" : " produits");
  return total + (total === 1 ? " product" : " products");
}

/** Every category id the shop must offer as a filter pill.
 *
 * The category table first (that is the owner's order and the shipped copy),
 * then any id a live product carries but the table does not know. A product
 * saved with a brand-new or legacy category used to be reachable only through
 * "All products": no pill could open it, so it read as missing from the shop.
 * An empty category is deliberately skipped - those rows stay in All products.
 */
function shopCategoryIds() {
  const ids = [];
  const push = (raw) => {
    const id = JA.normalizeCategoryId(raw);
    if (id && !ids.includes(id)) ids.push(id);
  };
  try { (JA.categories() || []).forEach((c) => push(c && c.id)); } catch (e) {}
  try { (JA.products() || []).forEach((p) => push(p && p.category)); } catch (e) {}
  // Global order (Round 7): household, perfume and bags lead even when a
  // product carries a category the category table has not caught up with
  // yet - JA.categories() is already pinned storefront-side, and this keeps
  // a product-only id from landing at the end of the pill grid. Every other
  // id keeps its existing (table-first, then first-seen) position. The
  // "All Products" pill itself is rendered ahead of this list in
  // renderShop(), so it always leads the grid.
  const pinned = (JA.pinnedCategoryIds && JA.pinnedCategoryIds.length)
    ? JA.pinnedCategoryIds : ["household", "perfume", "bags"];
  return ids
    .map((id, i) => ({ id, i }))
    .sort((a, b) => {
      const pa = pinned.indexOf(a.id);
      const pb = pinned.indexOf(b.id);
      const ra = pa === -1 ? pinned.length : pa;
      const rb = pb === -1 ? pinned.length : pb;
      return (ra - rb) || (a.i - b.i);
    })
    .map((entry) => entry.id);
}

/** The grid's HTML, one card at a time.
 *
 * A single malformed row must never blank the whole catalogue: the old
 * `slice.map(JA.cardHTML).join("")` threw away every card when one product
 * broke a template. Each card is now isolated, and a failure is logged (never
 * silently swallowed) so the owner can report the exact product id.
 */
function renderCards(list) {
  const out = [];
  (list || []).forEach((p) => {
    try {
      const html = JA.cardHTML(p);
      if (html) out.push(html);
    } catch (e) {
      try { console.error("card render failed for", p && p.id, e); } catch (_) {}
    }
  });
  return out.join("");
}

function renderShop() {
  const rawCat = param("cat") || "all";
  const cat = JA.normalizeCategoryId ? JA.normalizeCategoryId(rawCat) : rawCat;
  // A currency switch invalidates the price bounds before anything is
  // filtered, so the grid always reopens on the whole catalogue.
  resetShopFilterForCurrency();
  if (shopFilter.cat !== cat) {
    shopFilter.cat = cat;
    shopFilter.inited = false;
    shopFilter.color = "";
    shopFilter.size = "";
    // A price range chosen for one category must not silently hide products
    // in the next one: entering a category always starts from "all prices".
    shopFilter.touched = false;
  }
  // --- Shop banner auto-switches to selected category's custom image ---
  try {
    const bannerImg = document.querySelector(".shop-banner img, [data-shop-banner]");
    if (bannerImg) {
      if (cat !== "all") {
        const cats = (typeof JA.categories === "function" ? JA.categories() : []);
        const found = cats.find((c) => c.id === cat);
        const img = found && found.image ? (JA.asset ? JA.asset(found.image) : found.image) : "";
        if (img && JA.mediaKind && JA.mediaKind(img) === "image") {
          // Only switch if valid image
          if (bannerImg.getAttribute("src") !== img) {
            bannerImg.style.opacity = "0.2";
            bannerImg.src = img;
            bannerImg.onload = () => { bannerImg.style.opacity = "1"; };
            setTimeout(() => { bannerImg.style.opacity = "1"; }, 300);
          }
        }
      } else {
        // Reset to site custom banner or default
        const site = (JA.getSiteConfig && JA.getSiteConfig()) || {};
        const fallback = site.shopBannerUrl || "";
        if (fallback && bannerImg.src !== fallback) {
          bannerImg.src = fallback;
        } else if (!fallback) {
          // keep default static if no custom
          const curSrc = bannerImg.getAttribute("src") || "";
          if (curSrc.includes("categories/") || curSrc.startsWith("/uploads/")) {
            bannerImg.src = "images/banners/wordmark-bg.jpg";
          }
        }
      }
    }
  } catch (e) {}
  const live = document.querySelector("[data-shop-q]");
  const q = (live?.value || param("q") || "").trim();
  const sortEl = document.querySelector("[data-sort]");
  const sort = param("sort") || sortEl?.value || "newest";
  if (sortEl && sortEl.value !== sort) sortEl.value = sort;
  // searchProducts() owns the legacy category aliases as well as text
  // matching. Using it for an empty query keeps /shop?cat=skincare and the
  // other retired category URLs pointing at the folded live category.
  let list = JA.searchProducts(q, cat);
  // Count the search on the server so the owner sees the demand (and the
  // terms that found nothing). Deduplicated per session inside JA.logSearch.
  if (q) { try { JA.logSearch(q, list.length, cat === "all" ? "" : cat); } catch (e) {} }

  list = [...list];
  try { paintFilterDrawer(list); } catch (e) {}
  try { list = applyShopFilters(list); } catch (e) {}
  if (sort === "price-asc") list.sort((a, b) => shopPrice(a) - shopPrice(b));
  if (sort === "price-desc") list.sort((a, b) => shopPrice(b) - shopPrice(a));
  if (sort === "name") list.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
  // "Newest" used to mean "whatever order the server sent", which is id order:
  // a product saved this morning landed on the LAST page of the shop and read
  // as missing. Sort on the row's own timestamps (stable for the bundled
  // seed rows, which carry none) so a freshly created product opens page 1.
  if (sort === "newest") list.sort((a, b) => productStamp(b) - productStamp(a));

  // Clean pagination: 24 products per page with numbered controls plus
  // Previous/Next. Every product stays reachable — the pages cover the whole
  // list the server returns (see store.js dedupeProducts / catalog.merged).
  const per = 24;
  const pages = Math.max(1, Math.ceil(list.length / per));
  const page = Math.min(Math.max(1, parseInt(param("page") || "1", 10) || 1), pages);
  const slice = list.slice((page - 1) * per, page * per);

  document.querySelectorAll("[data-shop-title]").forEach((title) => {
    title.textContent = q ? t("shop.resultsFor", { q }) : (cat === "all" ? t("shop.all") : JA.categoryName(cat));
  });
  const count = document.querySelector("[data-shop-count]");
  if (count) count.textContent = productCountLabel(list.length);
  if (live && param("q") && !live.dataset.filled) {
    live.value = param("q");
    live.dataset.filled = "1";
  }

  const filters = document.querySelector("[data-filters]");
  if (filters) {
    // One horizontal row of rounded pills auto-scrolling right to left in an
    // endless seamless loop: All, Home & Kitchen, Perfume, Bags, then the rest.
    // Pauses on touch or hover; manual swipe and selection remain available.
    mountCategoryPills(filters, {
      allHref: "shop.html",
      catHref: (id) => "shop.html?cat=" + encodeURIComponent(id),
      active: cat,
    });
  }

  const grid = document.querySelector("[data-shop-grid]");
  if (grid) grid.innerHTML = slice.length ? renderCards(slice) : `<p class="empty">${t("shop.empty")}</p>`;

  const pager = document.querySelector("[data-pager]");
  if (pager && pages > 1) {
    // data-href, not onclick: inline handlers are blocked by our CSP
    const url = (n) => `shop.html?cat=${encodeURIComponent(cat)}&q=${encodeURIComponent(q)}&sort=${encodeURIComponent(sort)}&page=${n}`;
    // page-number window: 1 … around current … last, with ellipses
    const nums = [];
    for (let n = 1; n <= pages; n++) {
      if (n === 1 || n === pages || Math.abs(n - page) <= 1) nums.push(n);
      else if (nums[nums.length - 1] !== "…") nums.push("…");
    }
    pager.innerHTML =
      `<button type="button" class="pager-nav" ${page <= 1 ? "disabled" : ""} data-goto="${JA.escape(url(page - 1))}" aria-label="${t("pager.prevLabel")}">‹ <span data-i18n="pager.prev">Prev</span></button>`
      + nums.map((n) => n === "…"
        ? `<span class="pager-gap">…</span>`
        : `<button type="button" ${n === page ? 'class="is-on" disabled aria-current="page"' : ""} data-goto="${JA.escape(url(n))}">${n}</button>`).join("")
      + `<button type="button" class="pager-nav" ${page >= pages ? "disabled" : ""} data-goto="${JA.escape(url(page + 1))}" aria-label="${t("pager.nextLabel")}"><span data-i18n="pager.next">Next</span> ›</button>`;
    pager.querySelectorAll("[data-goto]:not([disabled])").forEach((b) => {
      b.addEventListener("click", () => { location.href = b.dataset.goto; });
    });
    if (window.I18N && typeof window.I18N.apply === "function") try { window.I18N.apply(pager); } catch (e) {}
  } else if (pager) pager.innerHTML = "";
}

function paintMostViewed(host, items) {
  const cur = JA.currency();
  const live = (items || [])
    .map((x) => JA.product(x.productId || x.id || (x.p && x.p.id)))
    .filter(Boolean);
  if (live.length < 4) return false;
  host.dataset.done = "1";
  host.__jaMostViewedItems = live.map((p) => ({ productId: p.id }));
  // The trending shelf: the store's own standard product cards, so every
  // tile shares the grid's height, width, full-bleed photo, bold
  // single-currency price and Add to Cart geometry - no slim bespoke tiles.
  host.innerHTML = `
    <div class="mv-head">
      <h2 class="serif-title">${t("home.mostViewed")}</h2>
      <a class="mv-more" href="shop.html">${t("home.shopAllArrow")}</a>
    </div>
    <div class="mv-rail trending-rail">${live.map((p) => JA.cardHTML(p)).join("")}</div>`;
  startTrendingAutoScroll(host);
  return true;
}

function startCatPillsAutoScroll(host) {
  if (!host) return;
  if (host.__jaCatRaf) { cancelAnimationFrame(host.__jaCatRaf); host.__jaCatRaf = null; }
  if (typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (typeof requestAnimationFrame !== "function") return;
  let paused = false;
  let resumeAt = 0;
  // Pause on interaction, resume on release. Desktop pauses while the cursor
  // hovers (mouseenter/leave never fire on touch); touch/press pauses on
  // pointerdown/touchstart and resumes on pointerup — so a phone rail keeps
  // auto-scrolling on its own and a tap never traps it in a sticky :hover.
  const pause = () => { paused = true; resumeAt = performance.now() + 2600; };
  const resume = () => { paused = false; };
  host.addEventListener("mouseenter", pause, { passive: true });
  host.addEventListener("mouseleave", resume, { passive: true });
  ["pointerdown", "touchstart", "wheel"].forEach((ev) => {
    host.addEventListener(ev, pause, { passive: true });
  });
  ["pointerup", "pointercancel", "blur"].forEach((ev) => {
    host.addEventListener(ev, resume, { passive: true });
  });
  let last = performance.now();
  const speedPxPerSec = 36;
  const step = (now) => {
    const dt = Math.min(50, Math.max(0, now - last));
    last = now;
    if (host.isConnected && document.visibilityState === "visible" && !paused && now >= resumeAt) {
      const half = host.scrollWidth / 2;
      if (half > 20) {
        let next = host.scrollLeft + (speedPxPerSec * dt) / 1000;
        if (next >= half) next -= half;
        host.scrollLeft = next;
      }
    }
    host.__jaCatRaf = requestAnimationFrame(step);
  };
  host.__jaCatRaf = requestAnimationFrame(step);
}

/** Paint one auto-scrolling category-pill marquee inside `host`.
 *
 *  Locked order, identical on /shop and /deals: "All" first, then the pinned
 *  leaders (Home & Kitchen, Perfume, Bags), then every remaining category —
 *  the order is fixed by shopCategoryIds(). The set is duplicated inside a
 *  .cat-pills-track so the rail loops seamlessly, and the auto-scroll is
 *  started (it self-pauses on hover/touch and keeps going otherwise). */
function mountCategoryPills(host, opts) {
  if (!host) return;
  const o = opts || {};
  const allHref = o.allHref || "shop.html";
  const catHref = o.catHref || ((id) => "shop.html?cat=" + encodeURIComponent(id));
  const allLabel = o.allLabel || t("shop.all");
  const active = o.active || "all";
  const pill = (href, label, isOn) =>
    `<a class="cat-pill ${isOn ? "is-on" : ""}" href="${JA.escape(href)}" aria-current="${isOn ? "true" : "false"}">${JA.escape(label)}</a>`;
  const pillMarkup =
    pill(allHref, allLabel, active === "all") +
    shopCategoryIds().map((id) =>
      pill(catHref(id), JA.categoryName(id), active === id)
    ).join("");
  host.innerHTML = `<div class="cat-pills-track">${pillMarkup}<span class="cat-pills-dup" aria-hidden="true">${pillMarkup}</span></div>`;
  host.querySelectorAll(".cat-pills-dup a").forEach((a) => a.setAttribute("tabindex", "-1"));
  startCatPillsAutoScroll(host);
}

/** /deals category rail: mount once, re-mount only if the category set changes. */
function mountDealsCategoryPills() {
  const host = document.querySelector("[data-deals-cats]");
  if (!host) return;
  const sig = shopCategoryIds().join("|");
  if (host.dataset.sig === sig && host.querySelector(".cat-pills-track")) return;
  mountCategoryPills(host, {
    allHref: "shop.html",
    catHref: (id) => "shop.html?cat=" + encodeURIComponent(id),
    active: "all",
  });
  host.dataset.sig = sig;
}

function startTrendingAutoScroll(host) {
  const rail = host && host.querySelector ? host.querySelector(".mv-rail") : null;
  if (!rail) return;
  if (host.__jaTr) { cancelAnimationFrame(host.__jaTr); host.__jaTr = null; }
  if ((document.body.dataset.page || "") !== "home") return;
  if (typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (typeof requestAnimationFrame !== "function") return;
  let pausedUntil = 0;
  const pause = () => { pausedUntil = performance.now() + 2500; };
  ["pointerdown", "touchstart", "wheel"].forEach((ev) => {
    try { rail.addEventListener(ev, pause, { passive: true }); } catch (e) {}
  });
  let last = performance.now();
  const step = (now) => {
    const dt = Math.min(50, Math.max(0, now - last));
    last = now;
    if (rail.isConnected && document.visibilityState === "visible" && now >= pausedUntil) {
      const max = rail.scrollWidth - rail.clientWidth;
      if (max > 8) {
        rail.scrollLeft += dt * 0.045;
        if (rail.scrollLeft >= max - 1) rail.scrollLeft = 0;
      }
    }
    host.__jaTr = requestAnimationFrame(step);
  };
  host.__jaTr = requestAnimationFrame(step);
}

/* Best Sellers: ONE source list shared by the homepage hero wall and the
 * Best Sellers page. The server derives real best sellers from confirmed
 * sales (top lifetime quantities get badge "bestseller" / bestSeller —
 * see api.py _apply_confirmed_best_sellers), so those rows, when present,
 * are ALL of them. A catalogue carrying no sales-derived badges at all
 * (the bundled seed, or a shop with no confirmed orders yet) falls back
 * to the picks the old stack showed: featured products first (then sale,
 * then the first rows). The hero wall caps itself at 8 photographable
 * pieces; the page lists the whole source list. */
function isRealBestSeller(prod) {
  return !!(prod && (prod.badge === "bestseller" || prod.bestSeller === true));
}

function bestSellerSource() {
  let all = [];
  try { all = JA.products() || []; } catch (e) { all = []; }
  if (!all.length) {
    try { all = window.JA_SEED || []; } catch (e) { all = []; }
  }
  const real = (all || []).filter(isRealBestSeller);
  if (real.length) return real;
  const row = [];
  const seen = new Set();
  const push = (prod) => {
    if (prod && prod.id && !seen.has(prod.id)) { seen.add(prod.id); row.push(prod); }
  };
  (all || []).filter((prod) => prod.featured).forEach(push);
  if (!row.length) (all || []).filter((prod) => prod.badge === "sale").forEach(push);
  if (!row.length) (all || []).slice(0, 4).forEach(push);
  return row;
}

/* The hero wall shows PICTURES only, one per product, never the same
 * picture twice: placeholder photos are skipped (several products share
 * the one placeholder graphic, which would read as a repeated picture)
 * and duplicate image URLs are shown once. */
function heroWallProducts() {
  const seenIds = new Set();
  const seenImgs = new Set();
  const out = [];
  for (const prod of bestSellerSource()) {
    if (!prod || !prod.id || seenIds.has(prod.id)) continue;
    seenIds.add(prod.id);
    let src = "";
    try {
      const gals = JA.galleryOf ? JA.galleryOf(prod) : [prod.image];
      src = (gals || []).find((s) => s && JA.mediaKind && JA.mediaKind(s) === "image") || "";
    } catch (e) { src = prod.image || ""; }
    if (!src || prod.usesPlaceholder || /_placeholder/.test(String(src))) continue;
    if (seenImgs.has(src)) continue;
    seenImgs.add(src);
    out.push({ prod, src });
    if (out.length >= 8) break;
  }
  return out;
}

/* Render the moving Best Sellers wall inside the brown homepage hero.
 * Two columns move upwards (the second slower); each column loops by
 * translating -50% of a track that holds the column's pictures twice.
 * The duplicate set is only added when one unique set is at least as
 * tall as the visible wall — otherwise the same picture could appear
 * twice on screen at once, so the wall stays still instead (and flags
 * data-hero-too-few). Reduced-motion shoppers never get the duplicate
 * set or the animation at all. */
function renderHeroWall(force) {
  const host = document.querySelector("[data-hero-wall]");
  if (!host) return;
  const items = heroWallProducts();
  host.dataset.heroCount = String(items.length);
  if (!items.length) {
    host.__jaHeroSig = "";
    host.innerHTML = "";
    host.dataset.heroMoving = "0";
    host.classList.remove("is-moving");
    return;
  }
  let lang = "";
  try { lang = (window.I18N && I18N.lang()) || ""; } catch (e) { lang = ""; }
  const sig = items.map((x) => x.prod.id + "|" + x.src).join(",") + "|" + lang;
  // Signature first, token second: a repaint that changes nothing (the
  // catalogue/site promises landing after the first paint) must not
  // invalidate the measurement already queued for this exact wall.
  if (!force && host.__jaHeroSig === sig && host.querySelector(".hero-wall-set")) return;
  host.__jaHeroSig = sig;
  const token = (host.__jaHeroToken = (host.__jaHeroToken || 0) + 1);
  const cols = [[], []];
  items.forEach((item, i) => cols[i % 2].push(item));
  const urlOf = (prod) => JA.productUrl ? JA.productUrl(prod) : ("/products/" + encodeURIComponent(prod.slug || prod.name || "product"));
  const itemHTML = (entry, eager) => {
    const url = urlOf(entry.prod);
    const photo = JA.mediaHTML
      ? JA.mediaHTML(entry.src, { alt: "", ph: entry.prod.placeholderImage, eager: !!eager })
      : `<img src="${JA.asset(entry.src)}" alt="" loading="lazy" decoding="async" data-fallback-img />`;
    return `<a class="hero-wall-item" href="${url}" aria-label="${JA.escape(JA.displayName(entry.prod))}">${photo}</a>`;
  };
  host.innerHTML = cols.map((col, ci) => `
    <div class="hero-wall-col" data-col="${ci}">
      <div class="hero-wall-track">
        <div class="hero-wall-set">${col.map((entry, ii) => itemHTML(entry, ii < 2)).join("")}</div>
      </div>
    </div>`).join("");
  host.dataset.heroMoving = "0";
  host.classList.remove("is-moving");
  delete host.dataset.heroTooFew;
  const reduceMotion = typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduceMotion) return;
  const measure = () => {
    if (token !== host.__jaHeroToken || !host.isConnected) return;
    const wallH = host.clientHeight || 0;
    const tracks = [...host.querySelectorAll(".hero-wall-track")];
    const sets = tracks.map((track) => track.querySelector(".hero-wall-set"));
    if (!wallH || sets.length < 2 || sets.some((set) => !set)) return;
    const enough = sets.every((set) => (set.offsetHeight || 0) >= wallH);
    if (!enough) { host.dataset.heroTooFew = "1"; return; }
    tracks.forEach((track) => {
      if (track.querySelectorAll(".hero-wall-set").length > 1) return;
      const set = track.querySelector(".hero-wall-set");
      const dup = set.cloneNode(true);
      dup.setAttribute("aria-hidden", "true");
      dup.querySelectorAll("a").forEach((a) => {
        a.setAttribute("tabindex", "-1");
        a.removeAttribute("aria-label");
      });
      track.appendChild(dup);
    });
    host.dataset.heroMoving = "1";
    host.classList.add("is-moving");
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(measure);
  else measure();
  if (!host.__jaHeroResizeBound) {
    host.__jaHeroResizeBound = true;
    let resizeTimer = null;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { if (host.isConnected) renderHeroWall(true); }, 180);
    }, { passive: true });
    document.addEventListener("visibilitychange", () => {
      host.classList.toggle("is-paused", document.visibilityState !== "visible");
    });
  }
}

/* The Best Sellers page (bestsellers.html): every product from the same
 * source list the hero wall uses, as ordinary shop cards — photo linking
 * to the product page, shopper-currency price, and the shop's own
 * Add to Cart button (data-add is bound once in store.js). */
function renderBestSellersPage() {
  const host = document.querySelector("[data-best-grid]");
  if (!host) return;
  let list = [];
  try { list = bestSellerSource(); } catch (e) { list = []; }
  const countEl = document.querySelector("[data-best-count]");
  if (countEl) countEl.textContent = list.length ? t("best.count", { n: list.length }) : "";
  const emptyEl = document.querySelector("[data-best-empty]");
  if (emptyEl) emptyEl.hidden = list.length > 0;
  try {
    host.innerHTML = list.map((prod) => JA.cardHTML(prod)).join("");
  } catch (e) {
    host.innerHTML = "";
  }
}

/* How to Order: play the staggered five-step entrance (line draws,
 * steps slide in, numbered circles pop) the first time the section
 * scrolls into view — the reference hero's steps animation, adapted to
 * the shop's existing five steps and words. The hidden start state is
 * only applied when this runs, so no-JS shoppers always see the steps. */
function observeHowSteps() {
  const row = document.querySelector(".how-row");
  if (!row || row.__jaHowBound) return;
  row.__jaHowBound = true;
  const reduceMotion = typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduceMotion || typeof IntersectionObserver !== "function") {
    row.classList.add("in");
    return;
  }
  row.classList.add("how-wait");
  const io = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.classList.add("in");
        io.unobserve(entry.target);
      }
    });
  }, { threshold: 0.2 });
  io.observe(row);
}

async function renderMostViewed() {
  const host = document.querySelector("[data-most-viewed]");
  if (!host) return;
  if (host.__jaMostViewedItems && host.__jaMostViewedItems.length) {
    paintMostViewed(host, host.__jaMostViewedItems);
    return;
  }
  if (host.dataset.loading === "1") return;
  host.dataset.loading = "1";
  let items = [];
  try {
    const res = await timedFetch("api/most-viewed?limit=12", { cache: "no-store" }, 6000);
    const d = await res.json();
    if (d && d.ok) {
      items = (d.items || []).map((x) => ({ productId: x.productId }));
    }
  } catch (e) { items = []; }
  host.dataset.loading = "0";
  paintMostViewed(host, items);                 // an empty rail is worse than none
}

function namedSwatch(val) {
  const v = String(val || "").trim();
  if (/^#[0-9A-Fa-f]{3,8}$/.test(v)) return v;
  const map = {
    black: "#1a1410", white: "#f7f3ee", red: "#b03a2e", gold: "#c4a574",
    silver: "#c5c8ce", brown: "#6b4a32", burgundy: "#6b1d2a", pink: "#e8b4ad",
    purple: "#6b3d7a", blue: "#3d5a8b", green: "#3d5a3d", grey: "#8a847c",
    gray: "#8a847c", nude: "#e8d5c4", peach: "#f3d6d0", ash: "#9aa0a6",
    "mint green": "#a4c6a4", mint: "#a4c6a4",
    "black&brown": "#3a2a22", "black & brown": "#3a2a22",
  };
  const key = v.toLowerCase().replace(/\s+/g, " ").trim();
  return map[key] || "";
}

/* The colour a variant pill should show as its dot.
 *
 * A "Colour & Size" option stores "Black / L": the pill must show the BLACK
 * dot beside the full written name (owner request 2026-12-27), so the first
 * recognisable colour token wins. A value with no colour at all (a plain
 * size) returns "" and the pill renders a small brass ring instead - never a
 * made-up colour. */
function swatchDotFor(val) {
  const direct = namedSwatch(val);
  if (direct) return direct;
  const parts = String(val || "").split(/[\/|,·]|\s-\s/).map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    const hex = namedSwatch(part);
    if (hex) return hex;
  }
  return "";
}

function starsOf(n, pick) {
  try {
    if (JA.starsHTML) return JA.starsHTML(n, pick);
  } catch (e) {}
  const s = Math.max(0, Math.min(5, Math.round(Number(n) || 0)));
  return `<span class="star-row">${"★".repeat(s)}${"☆".repeat(5 - s)}</span>`;
}

function reviewSortItems(items, sort, filter) {
  const list = (items || []).filter((r) => !filter || Number(r.rating != null ? r.rating : r.stars) === Number(filter));
  const time = (r) => { const n = Date.parse(r.created_at || r.at || ""); return Number.isFinite(n) ? n : 0; };
  if (sort === "oldest") list.sort((a, b) => time(a) - time(b));
  else if (sort === "highest") list.sort((a, b) => (Number(b.rating != null ? b.rating : b.stars) - Number(a.rating != null ? a.rating : a.stars)) || (time(b) - time(a)));
  else if (sort === "lowest") list.sort((a, b) => (Number(a.rating != null ? a.rating : a.stars) - Number(b.rating != null ? b.rating : b.stars)) || (time(b) - time(a)));
  else list.sort((a, b) => time(b) - time(a));
  return list;
}
function reviewCardsHTML(list) {
  return (list || []).map((r) => `<article class="rev-note">
    ${starsOf(r.rating != null ? r.rating : r.stars)}
    <strong>${JA.escape(r.name || "Customer")}</strong>
    ${r.title ? `<p class="rev-title"><strong>${JA.escape(r.title)}</strong></p>` : ""}
    <p>${JA.escape(r.body != null ? r.body : (r.note || ""))}</p>
  </article>`).join("");
}
/* The product page's tiered-savings prompt.
 *
 * Restored 2026-11-07 (it was purged on 2026-10-05 with the rest of the PDP
 * information boxes). It is one line, not a box, and it counts the shopper UP
 * to the next threshold as they change the quantity: the server's rule is
 * "MORE than bulkQty", so a buyer who types 10 against a threshold of 10 gets
 * no discount and deserves to be told before checkout, not after.
 *
 * A product with its own bulkQty/bulkPercent quotes that; anything else gets
 * NO line at all. There are no shop-wide quantity tiers any more (owner
 * directive 2026-12-10), so a product that was never given a bulk rule must
 * never be told a discount is one order away. */
function pdpBulkText(p, qty) {
  if (typeof JA !== "undefined" && JA.promosEnabled && !JA.promosEnabled()) return null;
  const row = p || {};
  const n = Math.max(0, Math.round(Number(qty) || 0));
  const clean = (v) => Math.max(1, Math.min(90, Math.round(Number(v) || 0)));
  const ownQty = Math.round(Number(row.bulkQty) || 0);
  const ownPct = Math.round(Number(row.bulkPercent) || 0);
  // Per-product offer: exclusive ("more than"), so the first qualifying
  // quantity is bulkQty + 1.
  if (ownQty > 0 && ownPct > 0) {
    const min = ownQty + 1;
    return n >= min
      ? { text: t("pdp.bulkReady", { p: clean(ownPct) }), on: true }
      : { text: t("pdp.bulkNext", { n: min - n, p: clean(ownPct) }), on: false };
  }
  return null;
}

// Availability resolves from the LIVE catalogue only. Until it does, the PDP
// paints a neutral skeleton: never "Out of stock" from stale or bundled rows.
function pdpCatalogLive() {
  try { return !JA.catalogLive || !!JA.catalogLive(); } catch (e) { return true; }
}

function renderProduct() {
  const root = document.querySelector("[data-pdp]");
  if (!root) return;
  let p = null;
  try {
    p = JA.product(param("id") || param("sku") || param("slug"));
  } catch (e) { p = null; }
  if (!p) {
    root.innerHTML = `<p class="empty">${t("pdp.missing")} <a href="shop.html">${t("pdp.return")}</a>.</p>`;
    return;
  }
  try {
    paintProduct(root, p);
  } catch (e) {
    // The gallery must survive: if painting the full page throws, show every
    // photo the product has (thumbs + arrows included) rather than one bare
    // <img>, and say out loud which product failed and why.
    console.error("paintProduct failed for " + (p.id || "?") + ":", e);
    const gallery = (JA.galleryOf ? JA.galleryOf(p) : (p.images || [])).filter(Boolean).slice(0, 20);
    const ph = p.placeholderImage || "images/products/_placeholder.jpg";
    const main = gallery.length
      ? JA.mediaHTML(gallery[0], { full: true, eager: true, alt: p.name, ph })
      : "";
    const thumbs = gallery.length > 1
      ? `<div class="pdp-thumbs">${gallery.map((src, i) => `<button type="button" class="pdp-thumb${i === 0 ? " is-on" : ""}" data-src="${JA.escape(JA.asset(src))}" data-thumb="${i}">${JA.mediaHTML(src, { alt: p.name, ph })}</button>`).join("")}</div>`
      : "";
    const pendingFallback = !pdpCatalogLive();
    let soldOut = false;
    if (!pendingFallback) {
      try {
        const units = JA.productAvailableUnits ? JA.productAvailableUnits(p)
          : (JA.stockFor ? JA.stockFor(p, "") : Number(p.stock));
        soldOut = !(Number(units) > 0);
      } catch (e) { soldOut = !(Number(p.stock) > 0); }
    }
    const rightCol = `<div>
        <h1>${JA.escape(p.name || "")}</h1>
        ${JA.priceHTML(p)}
        ${pendingFallback ? `<p class="stock-line is-pending" role="status">${t("pdp.checking")}</p>` : ""}
        ${soldOut ? `<p class="stock-line is-low">${t("pdp.oos")}</p>` : ""}
        <div class="pdp-actions"><button class="btn" data-buy ${soldOut || pendingFallback ? "disabled" : ""}>${soldOut ? t("pdp.oos") : (pendingFallback ? t("pdp.checking") : t("pdp.add"))}</button></div>
      </div>`;
    root.innerHTML = `<div class="pdp-gallery">
        <div class="pdp-img" data-media-slot>
          ${gallery.length > 1 ? `<button type="button" class="pdp-nav pdp-prev" data-gal="-1" aria-label="Previous">‹</button>` : ""}
          ${main}
          ${gallery.length > 1 ? `<button type="button" class="pdp-nav pdp-next" data-gal="1" aria-label="Next">›</button>` : ""}
        </div>
        ${thumbs}
      </div>
      ${rightCol}`;
    // The fallback must never be the one place a sold-out product still
    // offers Add to cart: this page is exactly what a shopper sees when the
    // full editor failed, so the disabled state is set from BOTH the
    // published per-variant status and the availability helper, not from the
    // raw quantity alone.
    const buy = root.querySelector("[data-buy]");
    if (buy && !buy.disabled && JA.stockLeft) {
      let left = 0;
      try { left = JA.stockLeft(p, ""); } catch (e) { left = Number(p.stock) || 0; }
      if (left <= 0) {
        buy.disabled = true;
        buy.textContent = t("pdp.oos");
      }
    }
    buy?.addEventListener("click", () => JA.addToCart(p.id, 1));
  }
}

// Incremented on every PDP paint so an async reviews answer or stock-limit
// event from a previous render can never flash an old banner or button state.
let pdpPaintSeq = 0;
function paintProduct(root, p) {
  const pdpSeq = ++pdpPaintSeq;
  try { JA.track("view", { id: p.id, name: p.name, page: "product" }); } catch (e) {}
  // Meta ViewContent: the pixel fires here and the server sends the matching
  // Conversions API copy with the SAME event id (deduplicated by Meta).
  try {
    if (window.JA_META) {
      const cur = JA.currency ? JA.currency() : "NGN";
      const price = JA.priceOf ? JA.priceOf(p, cur, "") : 0;
      window.JA_META.viewContent(p, { price, currency: cur });
    }
  } catch (e) {}
  try {
    const name = JA.displayName(p);
    const desc = String(JA.displayDescription(p) || "").trim() || (name + " at Jaura Store. Pay in ₦ or CFA.");
    const publicUrl = JA.productUrl ? JA.productUrl(p) : ("/products/" + encodeURIComponent(p.slug || p.name || "product"));
    const url = new URL(publicUrl, JA.SITE || "https://jaurastore.com.ng").href;
    const img = (p.images && p.images[0]) || p.image;
    const cur = Number(p.priceNgn) > 0 ? "NGN" : "XOF";
    const price = Number(p.priceNgn) > 0 ? p.priceNgn : p.priceCfa;
    JA.setSeo({
      title: name + " · Jaura Store",
      description: desc.slice(0, 160),
      url,
      image: img,
      type: "product",
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "Product",
        name,
        sku: p.sku || p.id,
        image: JA.absUrl ? JA.absUrl(img) : img,
        description: desc,
        brand: { "@type": "Brand", name: "Jaura Store" },
        offers: {
          "@type": "Offer",
          url,
          priceCurrency: cur,
          price: String(price || 0),
          availability: (JA.productAvailableUnits ? JA.productAvailableUnits(p)
            : (JA.stockFor ? JA.stockFor(p, "") : Number(p.stock) || 0)) > 0
            ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
          seller: { "@type": "Organization", name: "Jaura Store" }
        }
      }
    });
  } catch (e) {}
  const opts = (p.options && p.options.length) ? p.options : (
    (p.colors || []).length ? [{ title: t("pdp.colour"), type: "DROP_DOWN", values: p.colors }] : []
  );
  const optHTML = opts.map((opt, oi) => {
    const isColor = /colou?r|metal|type/i.test(opt.title || "") || opt.type === "COLOR";
    // A variant the server's availability map marks "out" renders struck
    // through (the shopper can still tap it to see the price and the Out of
    // Stock line, but Add to cart is blocked by the stock gate).
    const soldOutVal = (v) => {
      try {
        if (!JA.stockFor || !p.optionStockStatus) return false;
        const raw = String(JA.displayOptionRaw ? JA.displayOptionRaw(v) : v);
        const fold = (s) => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]/g, "");
        const fk = fold(raw);
        const tracked = Object.keys(p.optionStockStatus).some((k) => fold(k) === fk);
        return tracked && JA.stockFor(p, raw) <= 0;
      } catch (e) { return false; }
    };
    const btns = (opt.values || []).map((v) => {
      const hex = swatchDotFor(v);
      const sold = soldOutVal(v);
      // data-val carries the RAW value - it is the variant's identity (the key
      // of optionStock, the cart line, the order row). Only the visible <span>
      // is translated, so a French shopper reads "Noir" while the shop still
      // sells and stocks the variant stored as "Black".
      // Every pill carries a dot: the real colour when the value names one
      // (including "Black / L"), a brass ring when it is a plain size, so the
      // swatch and the written name are always read together.
      const rawVal = String(JA.displayOptionRaw ? JA.displayOptionRaw(v) : v).trim();
      return `<button type="button" class="opt-chip has-dot${sold ? " is-oos" : ""}" data-opt="${oi}" data-val="${JA.escape(rawVal)}"${sold ? ' aria-disabled="true" title="Out of stock"' : ""}>
        ${hex ? `<i class="opt-dot" style="background:${hex}"></i>` : '<i class="opt-dot is-ring"></i>'}
        <span>${JA.escape(JA.displayOptionValue(opt, v))}</span>
      </button>`;
    }).join("");
    return `<div class="pdp-opt" data-opt-wrap="${oi}">
      <div class="kicker">${JA.escape(translateOptionTitle(opt.title))} *</div>
      <div class="swatches">${btns}</div>
    </div>`;
  }).join("");
  const desc = String(JA.displayDescription(p) || "").trim();
  // Compare against the name in the SAME language: a row whose French
  // description merely repeats its French name is still an empty description.
  const showDesc = desc && desc.toLowerCase() !== String(JA.displayName(p) || "").toLowerCase();
  // Compact, single-line note field. The merchant's own prompt is the LABEL
  // when they wrote one (e.g. "Enter preferred color or scent"), because a
  // placeholder vanishes the moment the shopper starts typing and is faint on
  // a phone; the translated label is the fallback for a product whose prompt
  // is blank. One line of the form, one line of screen.
  const notePrompt = String(p.customNotePrompt || "").trim();
  const productNoteHTML = p.enableCustomNote
    ? `<label class="pdp-product-note"><span>${JA.escape(notePrompt || t("pdp.productNote"))}</span><input type="text" name="productNote" maxlength="300" autocomplete="off" enterkeyhint="done" placeholder="${JA.escape(notePrompt ? "" : t("pdp.productNote"))}" /></label>`
    : "";
  const gallery = (JA.galleryOf ? JA.galleryOf(p) : ((p.images && p.images.length ? p.images : [p.image]) || [])).filter(Boolean).slice(0, 20);
  // Active variants decide availability first; fall back to parent stock only
  // when there are no variants. A stale parent stock_status="out" cannot disable
  // Add to Cart while a variant still has units.
  const pdpPending = !pdpCatalogLive();
  const stockN = pdpPending ? 1 : (JA.productAvailableUnits ? JA.productAvailableUnits(p)
    : (JA.stockFor ? JA.stockFor(p, "") : (Number(p.stock) || 0)));
  const rev = (JA.reviews && JA.reviews(p.id)) || [];
  const revStats = (JA.reviewStats && JA.reviewStats(p.id)) || { n: 0, avg: 0 };
  let reviewSort = "newest";
  let reviewFilter = "";
  const initialReviews = reviewSortItems(rev, reviewSort, reviewFilter);
  const reviewSummary = (list) => {
    const n = list.length;
    const avg = n ? list.reduce((sum, r) => sum + Number(r.rating != null ? r.rating : r.stars) || 0, 0) / n : 0;
    if (!n) return reviewFilter ? t("rev.noMatch") : "";
    return starsOf(avg) + ` ${avg.toFixed(1)} · ` + t(n === 1 ? "rev.count" : "rev.countMany", { n });
  };
  // A document in the gallery must not turn the PDP into a download page:
  // the PDP shows the product photo/video, and a doc renders as a plain
  // label chip with no download link (owner request 2026-10-05).
  // ---- the cinema stage -------------------------------------------------
  // EVERY photo is rendered once, stacked in the same frame, and the active
  // one fades/zooms in (see .pdp-slide in atelier.css). The old code replaced
  // the whole <img> on each step, which meant a blank frame while the next
  // file loaded and no crossfade at all - the opposite of the smooth gallery
  // a 10-photo product needs.
  const stageHTML = gallery.map((src, i) => `
    <figure class="pdp-slide${i === 0 ? " is-on is-kb" : ""}" data-gal-slide="${i}"${i === 0 ? "" : ' aria-hidden="true"'}>
      ${JA.mediaHTML(src, {
        full: true, eager: i === 0, alt: `${p.name}${gallery.length > 1 ? " - " + (i + 1) : ""}`,
        ph: p.placeholderImage, docLink: false, attrs: { "data-main-img": "" },
      })}
    </figure>`).join("");
  root.innerHTML = `
    <div class="pdp-gallery">
      <div class="pdp-img" data-media-slot>
        ${gallery.length > 1 ? `<button type="button" class="pdp-nav pdp-prev" data-gal="-1" aria-label="Previous">‹</button>` : ""}
        <div class="pdp-stage" data-pdp-stage>${stageHTML}</div>
        ${gallery.length > 1 ? `<button type="button" class="pdp-nav pdp-next" data-gal="1" aria-label="Next">›</button>` : ""}
      </div>
      ${gallery.length > 1 ? `<div class="pdp-thumbs" data-pdp-thumbs>${gallery.map((src, i) => `<button type="button" class="pdp-thumb${i === 0 ? " is-on" : ""}" data-src="${JA.escape(JA.asset(src))}" data-thumb="${i}" aria-label="${JA.escape(p.name)} ${i + 1}">${JA.mediaHTML(src, { alt: p.name, ph: p.placeholderImage, docLink: false })}</button>`).join("")}</div>` : ""}
    </div>
    <div class="pdp-detail">
      <a class="kicker pdp-cat" href="shop.html?cat=${encodeURIComponent(p.category || "")}">${JA.categoryName(p.category)}</a>
      <h1>${JA.escape(JA.displayName(p))}</h1>
      ${JA.priceHTML(p)}
      ${stockN > 0 ? "" : `<p class="stock-line is-low">${t("pdp.oos")}</p>`}
      <p class="stock-line${pdpPending ? " is-pending" : ""}" data-stock-line role="status" aria-live="polite">${pdpPending ? t("pdp.checking") : ""}</p>
      ${showDesc ? `<p class="pdp-desc">${JA.escape(desc)}</p>` : ""}
      ${optHTML}
      ${productNoteHTML}
      <div class="kicker">${t("pdp.qty")}</div>
      <div class="qty">
        <button type="button" data-q="-">−</button>
        <input type="number" min="1" step="1" value="1" data-qty />
        <button type="button" data-q="+">+</button>
      </div>
      <p class="stock-line is-low" data-qty-stock-error role="alert" aria-live="assertive" hidden></p>
      <p class="pdp-flash" data-flash-hint role="status" aria-live="polite" hidden></p>
      <p class="pdp-bulk" data-bulk-hint role="status" aria-live="polite" hidden></p>
      <div class="pdp-actions">
        <button class="btn pdp-add" data-buy ${stockN <= 0 || pdpPending ? "disabled" : ""}><span data-buy-label>${pdpPending ? t("pdp.checking") : (stockN <= 0 ? t("pdp.oos") : t("pdp.add"))}</span></button>
        <button type="button" class="wish-btn pdp-wish ${JA.isWished(p.id) ? "is-on" : ""}" data-wish="${p.id}" aria-label="${t("nav.wishlist")}"><svg class="wish-heart" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg></button>
      </div>
      <section class="pdp-reviews" id="reviews" data-reviews="${JA.escape(p.id)}">
        <h3>${t("rev.title")}</h3>
        <p class="rev-avg">${reviewSummary(initialReviews)}</p>
        <div class="rev-controls" aria-label="${t("rev.filters")}">
          <label>${t("rev.sort")}<select data-review-sort>
            <option value="newest">${t("rev.newest")}</option>
            <option value="oldest">${t("rev.oldest")}</option>
            <option value="highest">${t("rev.highest")}</option>
            <option value="lowest">${t("rev.lowest")}</option>
          </select></label>
          <label>${t("rev.filter")}<select data-review-filter>
            <option value="">${t("rev.allRatings")}</option>
            ${[5, 4, 3, 2, 1].map((n) => `<option value="${n}">${n} ★</option>`).join("")}
          </select></label>
        </div>
        <div class="rev-list">${reviewCardsHTML(initialReviews)}</div>
        <form class="rev-form" data-rev-form>
          <h4>${t("rev.write")}</h4>
          <p class="rev-gate-note">${t("rev.gate")}</p>
          <label>${t("rev.name")}<input name="name" maxlength="60" required autocomplete="name" /></label>
          <label>${t("rev.email")}<input name="email" type="email" maxlength="120" required autocomplete="email" /></label>
          <p class="rev-pick-lab">${t("rev.stars")}</p>
          <div class="rev-pick" data-star-pick>${starsOf(5, true)}</div>
          <input type="hidden" name="rating" value="5" />
          <label>${t("rev.title") || "Title (optional)"}<input name="title" maxlength="120" autocomplete="off" /></label>
          <label>${t("rev.note")}<textarea name="body" rows="3" maxlength="600" required></textarea></label>
          <button class="btn" type="submit">${t("rev.send")}</button>
        </form>
      </section>
    </div>`;

  const reviewBox = root.querySelector("[data-reviews]");
  const paintReviews = (items) => {
    const filtered = reviewSortItems(items, reviewSort, reviewFilter);
    const avgEl = reviewBox?.querySelector(".rev-avg");
    const listEl = reviewBox?.querySelector(".rev-list");
    if (avgEl) avgEl.innerHTML = reviewSummary(filtered);
    if (listEl) listEl.innerHTML = reviewCardsHTML(filtered);
  };
  reviewBox?.querySelector("[data-review-sort]")?.addEventListener("change", (e) => {
    reviewSort = e.target.value || "newest";
    paintReviews((JA.reviews && JA.reviews(p.id)) || []);
  });
  reviewBox?.querySelector("[data-review-filter]")?.addEventListener("change", (e) => {
    reviewFilter = e.target.value || "";
    paintReviews((JA.reviews && JA.reviews(p.id)) || []);
  });
  const showSlide = (i) => {
    const thumbs = [...root.querySelectorAll("[data-thumb]")];
    const slides = [...root.querySelectorAll("[data-gal-slide]")];
    if (!gallery.length || !slides.length) return;
    const n = ((i % gallery.length) + gallery.length) % gallery.length;
    const stage = root.querySelector("[data-pdp-stage]");
    // Crossfade, never a re-mount: each frame stays in the DOM, so the next
    // photo is already decoded when it is revealed and the transition is a
    // real dissolve instead of a white flash.
    slides.forEach((slide, si) => {
      const on = si === n;
      slide.classList.toggle("is-on", on);
      if (on) {
        slide.removeAttribute("aria-hidden");
        // restart the Ken Burns drift from its first frame
        slide.classList.remove("is-kb");
        void slide.offsetWidth;
        slide.classList.add("is-kb");
      } else {
        slide.setAttribute("aria-hidden", "true");
      }
    });
    if (stage) {
      stage.classList.remove("is-zoom");
      stage.style.removeProperty("--zoom-x");
      stage.style.removeProperty("--zoom-y");
    }
    thumbs.forEach((th, ti) => th.classList.toggle("is-on", ti === n));
    // keep the active thumbnail in view on a long (10+) strip
    const strip = root.querySelector("[data-pdp-thumbs]");
    const active = thumbs[n];
    if (strip && active && strip.scrollWidth > strip.clientWidth + 4) {
      try {
        strip.scrollTo({ left: active.offsetLeft - strip.clientWidth / 2 + active.offsetWidth / 2, behavior: "smooth" });
      } catch (e) { strip.scrollLeft = Math.max(0, active.offsetLeft - strip.clientWidth / 2); }
    }
    root.dataset.slide = String(n);
  };
  root.dataset.slide = "0";
  root.querySelectorAll("[data-src]").forEach((b) => {
    b.addEventListener("click", () => showSlide(Number(b.dataset.thumb) || 0));
  });
  root.querySelectorAll("[data-gal]").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.preventDefault();
      showSlide((Number(root.dataset.slide) || 0) + Number(b.dataset.gal));
    });
  });
  const chosen = {};
  // Auto-select the first available in-stock variant per option group on PDP load
  // so shoppers never land on a sold-out first option when another shade/type is in stock.
  if (opts.length && JA.stockFor) {
    opts.forEach((opt, oi) => {
      const vals = opt.values || [];
      if (!vals.length) return;
      const group = root.querySelector(`[data-opt="${oi}"]`);
      const firstInStock = vals.find((v) => {
        const raw = String(JA.displayOptionRaw ? JA.displayOptionRaw(v) : v);
        try { return JA.stockFor(p, raw) > 0; } catch (e) { return true; }
      });
      const pick = firstInStock != null ? firstInStock : null;
      if (pick != null) {
        const rawPick = String(JA.displayOptionRaw ? JA.displayOptionRaw(pick) : pick).trim();
        chosen[oi] = rawPick;
        if (group) {
          group.querySelectorAll("[data-val]").forEach((b) => {
            const on = b.dataset.val === rawPick;
            b.classList.toggle("is-on", on);
            b.setAttribute("aria-pressed", on ? "true" : "false");
          });
        }
      }
    });
  }
  const qty = root.querySelector("[data-qty]");
  const stockLine = root.querySelector("[data-stock-line]");
  const qtyStockError = root.querySelector("[data-qty-stock-error]");
  const buyBtn = root.querySelector("[data-buy]");
  const variantFull = () => opts.map((opt, i) => opt.title.replace(/\s+/g, " ").trim() + ": " + chosen[i]).join(" · ");
  const variantPartial = () => opts.map((opt, i) => (chosen[i] ? opt.title.replace(/\s+/g, " ").trim() + ": " + chosen[i] : null)).filter(Boolean).join(" · ");
  let qtyStockMessage = "";
  const paintStockPending = () => {
    if (stockLine) {
      stockLine.textContent = t("pdp.checking");
      stockLine.classList.add("is-pending");
      stockLine.classList.remove("is-low", "is-out-of-stock", "is-in-stock");
    }
    if (buyBtn) {
      buyBtn.disabled = true;
      const label = buyBtn.querySelector("[data-buy-label]") || buyBtn;
      label.textContent = t("pdp.checking");
    }
    if (qty) qty.disabled = true;
    root.querySelectorAll("[data-q]").forEach((b) => { b.disabled = true; });
  };
  const updateStockUI = (inspectQuantity = false) => {
    if (!stockLine || !JA.stockFor) return;
    if (!pdpCatalogLive()) { paintStockPending(); return; }
    stockLine.classList.remove("is-pending");
    let variant = "";
    let avail = 0;
    let inCart = 0;
    try {
      if (!opts.length) {
        variant = "";
        avail = JA.stockFor(p, "");
        inCart = JA.cartQtyFor(p.id, "");
      } else {
        const allChosen = opts.every((opt, i) => !!chosen[i]);
        if (allChosen) {
          variant = variantFull();
          avail = JA.stockFor(p, variant);
          inCart = JA.cartQtyFor(p.id, variant);
        } else {
          // Nothing (or not every option) chosen yet: the product is in stock
          // when ANY active variant has units. The parent total is never used
          // here, so a stale zero total cannot show a false Out of Stock.
          variant = variantPartial();
          avail = JA.productAvailableUnits ? JA.productAvailableUnits(p) : JA.stockFor(p, variant);
          inCart = JA.cartQtyFor(p.id);
        }
      }
    } catch (e) {
      avail = Number(p.stock) || 0;
      inCart = 0;
    }
    const left = Math.max(0, avail - inCart);
    if (avail <= 0 || left <= 0) {
      stockLine.textContent = "Out of Stock";
      stockLine.classList.add("is-low", "is-out-of-stock");
      stockLine.classList.remove("is-in-stock");
    } else {
      stockLine.textContent = "In Stock";
      stockLine.classList.remove("is-low", "is-out-of-stock");
      stockLine.classList.add("is-in-stock");
    }
    if (qty) {
      const requested = Math.max(1, parseInt(qty.value, 10) || 1);
      const room = Math.min(10 ** 7, left);
      if (inspectQuantity) {
        if (requested > room) {
          qtyStockMessage = room > 0
            ? stockCopy("The requested quantity is not available")
            : t("cart.oos");
        } else {
          qtyStockMessage = "";
        }
      }
      const inputMax = Math.max(1, room);
      qty.value = String(Math.min(requested, inputMax));
      qty.max = String(inputMax);
      qty.disabled = room <= 0;
      root.querySelectorAll("[data-q]").forEach((b) => {
        if (b.dataset.q === "-") b.disabled = room <= 0 || (parseInt(qty.value, 10) || 1) <= 1;
        else b.disabled = room <= 0 || (parseInt(qty.value, 10) || 1) >= inputMax;
      });
    }
    if (qtyStockError) {
      qtyStockError.textContent = stockCopy(qtyStockMessage);
      qtyStockError.hidden = !qtyStockMessage;
    }
    // The savings prompt follows the quantity, so it is repainted from the
    // same place the stock line is: every qty keystroke, +/- press and
    // stock-limit event already lands here.
    // The store-wide Flash Sale label, kept separate from the per-product
    // bulk prompt so the two are never confused. Hidden the moment the sale
    // is OFF or its window has closed.
    const flashHint = root.querySelector("[data-flash-hint]");
    if (flashHint) {
      const sale = JA.flashSaleState ? JA.flashSaleState() : { active: false };
      flashHint.textContent = sale.active ? (sale.banner || t("flash.label", { p: sale.percent })) : "";
      flashHint.hidden = !sale.active;
      flashHint.classList.toggle("is-on", !!sale.active);
    }
    const bulkHint = root.querySelector("[data-bulk-hint]");
    if (bulkHint) {
      const offer = pdpBulkText(p, qty ? qty.value : 1);
      bulkHint.textContent = offer ? offer.text : "";
      bulkHint.hidden = !offer;
      bulkHint.classList.toggle("is-on", !!(offer && offer.on));
    }
    if (buyBtn) {
      const inStock = avail > 0 && left > 0;
      buyBtn.disabled = !inStock;
      // Round 7: the single ADD TO CART button carries NO price text - the
      // live price (NGN/CFA, variant and flash-sale aware) stays in the
      // price block above the actions, where it always was.
      const label = buyBtn.querySelector("[data-buy-label]") || buyBtn;
      label.textContent = inStock ? t("pdp.add") : t("pdp.oos");
    }
  };
  window.addEventListener("ja:stock-limit", (event) => {
    if (pdpSeq !== pdpPaintSeq || !root.isConnected) return;
    const detail = event && event.detail || {};
    if (String(detail.id || "") !== String(p.id)) return;
    const exactVariant = String(detail.variant || "");
    const exactAvailable = Number(detail.available);
    if (Number.isFinite(exactAvailable) && exactAvailable >= 0) {
      if (exactVariant) {
        p.optionStock = Object.assign({}, p.optionStock || {}, { [exactVariant]: exactAvailable });
        p.optionStockStatus = Object.assign({}, p.optionStockStatus || {}, { [exactVariant]: exactAvailable });
      } else {
        p.stock = exactAvailable;
        p.stock_status = exactAvailable > 0 ? "in" : "out";
      }
    }
    qtyStockMessage = stockCopy(detail.message || t("cart.oos"));
    if (qtyStockError) {
      qtyStockError.textContent = stockCopy(qtyStockMessage);
      qtyStockError.hidden = false;
    }
    updateStockUI(false);
  });
  root.querySelectorAll("[data-opt]").forEach((b) => {
    b.addEventListener("click", () => {
      const oi = b.dataset.opt;
      root.querySelectorAll(`[data-opt="${oi}"]`).forEach((x) => x.classList.remove("is-on"));
      b.classList.add("is-on");
      chosen[oi] = b.dataset.val;
      const selectedVariant = variantPartial();
      const priceEl = root.querySelector(`[data-price-for="${p.id}"]`);
      if (priceEl) {
        // A selection is an exact purchasable variant (or a configured option
        // override), so replace the initial product range with its own price.
        // displayCur keeps a variant-priced product (base price optional) in
        // the shopper's currency with exact Naira maths, instead of forcing
        // a zero-priced CFA conversion.
        const cur = JA.displayCur ? JA.displayCur(p) : (Number(p.priceNgn) > 0 ? JA.currency() : "CFA");
        const now = JA.priceOf(p, cur, selectedVariant);
        const was = JA.compareOf ? JA.compareOf(p, cur, selectedVariant) : 0;
        priceEl.dataset.priceState = "exact";
        priceEl.innerHTML = (was && was > now)
          ? `<s>${JA.money(was, cur)}</s><span class="now">${JA.money(now, cur)}</span>`
          : `<span class="now">${JA.money(now, cur)}</span>`;
      }
      updateStockUI(true);
    });
  });
  root.querySelectorAll("[data-q]").forEach((b) => {
    b.addEventListener("click", () => {
      const n = parseInt(qty.value, 10) || 1;
      qty.value = Math.max(1, n + (b.dataset.q === "+" ? 1 : -1));
      updateStockUI(true);
    });
  });
  qty?.addEventListener("input", () => updateStockUI(true));
  qty?.addEventListener("change", () => updateStockUI(false));
  updateStockUI();
  // The one add path: the option gate, the stock guard and the note. There
  // is deliberately no second "buy it now" button any more (Round 7) - the
  // single ADD TO CART button above is the only purchase action on the PDP.
  const addCurrentToCart = () => {
    for (let i = 0; i < opts.length; i += 1) {
      if (!chosen[i]) {
        JA.toast(t("pdp.needOpt", { name: opts[i].title }));
        return Promise.resolve(false);
      }
    }
    const variant = variantFull();
    // The selector's max comes from this exact product/variant's remaining
    // count. addToCart repeats the guard before writing the local cart, and
    // checkout atomically verifies/reserves the same boundary on the server.
    const want = Math.max(1, parseInt(qty.value, 10) || 1);
    const productNote = root.querySelector("[name=productNote]")?.value || "";
    const result = JA.addToCart(p.id, want, variant, productNote);
    setTimeout(updateStockUI, 50);
    return Promise.resolve(result).catch(() => false);
  };
  root.querySelector("[data-buy]")?.addEventListener("click", () => { addCurrentToCart(); });
  // Tap the photo to inspect it (a second tap, or a swipe, puts it back), and
  // let a mouse drag step the gallery exactly like a finger does.
  const stage = root.querySelector("[data-pdp-stage]");
  if (stage) {
    let downX = 0, downY = 0, dragged = false;
    stage.addEventListener("pointerdown", (e) => {
      downX = e.clientX; downY = e.clientY; dragged = false;
    }, { passive: true });
    stage.addEventListener("pointermove", (e) => {
      if (Math.abs(e.clientX - downX) > 9 || Math.abs(e.clientY - downY) > 9) dragged = true;
    }, { passive: true });
    stage.addEventListener("click", (e) => {
      if (dragged) return;
      const box = stage.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const zoomed = stage.classList.contains("is-zoom");
      if (zoomed) {
        stage.classList.remove("is-zoom");
        return;
      }
      // zoom around the point the shopper actually touched
      const x = Math.max(0, Math.min(100, ((e.clientX - box.left) / box.width) * 100));
      const y = Math.max(0, Math.min(100, ((e.clientY - box.top) / box.height) * 100));
      stage.style.setProperty("--zoom-x", x.toFixed(1) + "%");
      stage.style.setProperty("--zoom-y", y.toFixed(1) + "%");
      stage.classList.add("is-zoom");
    });
    stage.addEventListener("keydown", (e) => {
      if (e.key === "Escape") stage.classList.remove("is-zoom");
    });
    if (gallery.length > 1) {
      let px = null;
      stage.addEventListener("pointerdown", (e) => { px = e.clientX; });
      stage.addEventListener("pointerup", (e) => {
        if (px === null) return;
        const dx = e.clientX - px;
        px = null;
        if (Math.abs(dx) < 48) return;
        showSlide((Number(root.dataset.slide) || 0) + (dx < 0 ? 1 : -1));
      });
      stage.addEventListener("pointercancel", () => { px = null; });
    }
  }
  const frame = root.querySelector(".pdp-img");
  if (frame && gallery.length > 1) {
    let x0 = 0;
    frame.addEventListener("touchstart", (e) => { x0 = e.changedTouches[0].clientX; }, { passive: true });
    frame.addEventListener("touchend", (e) => {
      const dx = e.changedTouches[0].clientX - x0;
      if (Math.abs(dx) < 40) return;
      showSlide((Number(root.dataset.slide) || 0) + (dx < 0 ? 1 : -1));
    }, { passive: true });
  }
  const pickBox = root.querySelector("[data-star-pick]");
  const starInp = root.querySelector("[name=rating]");
  const paintPick = (n) => {
    if (!pickBox) return;
    pickBox.innerHTML = starsOf(n, true);
    pickBox.querySelectorAll("[data-pick-star], .star").forEach((el, i) => {
      const v = Number(el.getAttribute("data-pick-star") || i + 1);
      el.classList.toggle("is-on", v <= n);
      el.classList.remove("is-half");
    });
  };
  paintPick(5);
  pickBox?.addEventListener("click", (e) => {
    const b = e.target.closest(".star");
    if (!b) return;
    e.preventDefault();
    const n = Number(b.getAttribute("data-pick-star") || [...pickBox.querySelectorAll(".star")].indexOf(b) + 1);
    if (starInp) starInp.value = String(n);
    paintPick(n);
  });
  root.querySelector("[data-rev-form]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const bodyText = String(fd.get("body") || "").trim();
    const name = String(fd.get("name") || "").trim();
    const email = String(fd.get("email") || "").trim();
    const title = String(fd.get("title") || "").trim();
    if (!bodyText || !name || !email) { JA.toast(t("rev.need")); return; }
    const body = { productId: p.id, name, email, body: bodyText, title,
                   rating: Number(fd.get("rating") || 5) };
    const btn = e.target.querySelector("button[type=submit]");
    if (btn) btn.disabled = true;
    const req = window.JA_NET
      ? JA_NET.api("api/reviews", { method: "POST", json: body })
      : Promise.reject(new Error("offline"));
    req.then((d) => {
      if (d && d.ok) {
        if (JA.setReviews) JA.setReviews(p.id, d.reviews || []);
        JA.toast(t("rev.thanks"));
        renderProduct();
      } else {
        JA.toast((d && d.error) || t("rev.notBought"));
      }
    }).catch((err) => {
      if (err && err.status === 403) JA.toast(t("rev.notBought"));
      else JA.toast((err && err.message) || t("rev.notBought"));
    }).finally(() => { if (btn) btn.disabled = false; });
  });
  // Pull the shared, server-stored reviews so every visitor sees the same
  // verified list (the local copy is only a cache for offline viewing).
  fetch("api/reviews/" + encodeURIComponent(p.id))
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (pdpSeq !== pdpPaintSeq || !root.isConnected) return;
      if (!d || !d.ok || !Array.isArray(d.reviews)) return;
      const cur = (JA.reviews && JA.reviews(p.id)) || [];
      if (JA.setReviews && JSON.stringify(cur) !== JSON.stringify(d.reviews)) {
        JA.setReviews(p.id, d.reviews);
        const box = document.querySelector(`[data-reviews="${(window.CSS && CSS.escape) ? CSS.escape(p.id) : p.id}"]`);
        if (box) paintReviews(d.reviews);
      }
    })
    .catch(() => {});

  const related = JA.products().filter((x) => x.category === p.category && x.id !== p.id).slice(0, 4);
  const rel = document.querySelector("[data-related]");
  if (rel) rel.innerHTML = related.map(JA.cardHTML).join("");
}

function renderCart() {
  const rows = document.querySelector("[data-cart-rows]");
  const items = JA.cartDetailed();
  if (!rows) return;
  const stockProblems = JA.stockProblems ? JA.stockProblems() : [];
  const stockNotice = stockProblems.length
    ? `<div class="stock-warn" role="alert">${JA.escape(JA.stockProblemLine(stockProblems))}</div>`
    : "";
  if (!items.length) {
    rows.innerHTML = `<div class="empty splend-empty">
      <p>${t("cart.empty")}</p>
      <p>${t("cart.emptyLead")}</p>
      <a class="btn" href="shop.html">${t("ck.return")}</a>
    </div>`;
  } else {
    rows.innerHTML = `${stockNotice}<table class="cart-table">
      <thead><tr><th></th><th>${t("ck.product")}</th><th>Price</th><th>${t("pdp.qty")}</th><th>${t("ck.subtotal")}</th></tr></thead>
      <tbody>${items.map((i) => {
        const avail = JA.stockFor ? JA.stockFor(i.product, i.color || "") : 0;
        const inCartForVariant = JA.cartQtyFor
          ? JA.cartQtyFor(i.product.id, i.color || "")
          : Number(i.qty);
        const atMax = Number(inCartForVariant) >= avail;
        const atMin = Number(i.qty) <= 1;
        return `
      <tr class="cart-row-tr">
        <td><a href="${JA.productUrl ? JA.productUrl(i.product) : ("/products/" + encodeURIComponent(i.product.slug || i.product.name || "product"))}"><img src="${JA.asset(i.product.image)}" alt="" data-fallback-img /></a></td>
        <td>
          <a href="${JA.productUrl ? JA.productUrl(i.product) : ("/products/" + encodeURIComponent(i.product.slug || i.product.name || "product"))}"><strong>${JA.escape(JA.displayName(i.product))}</strong></a>
          ${i.color ? `<div class="card-cat">${JA.escape(variantLabel(i.product, i.color))}</div>` : ""}
          ${i.note ? `<div class="cart-item-note"><strong>${t("pdp.productNote")}:</strong> ${JA.escape(i.note)}</div>` : ""}
        </td>
        <td>${(i.bulk || i.flashPercent) ? `<s>${JA.money(i.unit, i.cur)}</s> ${JA.money(i.payUnit, i.cur)}` : JA.priceHTML(i.product)}${(i.bulk || i.flashPercent) ? `<div class="line-tags">${JA.lineTags ? JA.lineTags(i, t) : ""}</div>` : ""}</td>
        <td>
          <div class="qty">
            <button type="button" data-set="${i.id}" data-color="${JA.escape(i.color)}" data-note="${JA.escape(i.note || "")}" data-n="${i.qty - 1}"${atMin ? " disabled" : ""}>−</button>
            <input value="${i.qty}" readonly />
            <button type="button" data-set="${i.id}" data-color="${JA.escape(i.color)}" data-note="${JA.escape(i.note || "")}" data-n="${i.qty + 1}"${atMax ? " disabled" : ""}>+</button>
          </div>
        </td>
        <td><strong>${JA.money(i.line, i.cur)}</strong>
          <button class="icon-btn" data-set="${i.id}" data-color="${JA.escape(i.color)}" data-note="${JA.escape(i.note || "")}" data-n="0" aria-label="Remove">✕</button>
        </td>
      </tr>`; }).join("")}</tbody>
    </table>`;
  }
  rows.querySelectorAll("[data-set]").forEach((b) => {
    b.addEventListener("click", () => JA.setQty(b.dataset.set, b.dataset.color, parseInt(b.dataset.n, 10), b.dataset.note || ""));
  });
  const sum = document.querySelector("[data-summary]");
  if (sum) {
    const cur = JA.currency();
    sum.innerHTML = `
      <h3>${t("cart.summary")}</h3>
      <div class="line"><span>${t("cart.items", { n: JA.cartCount() })}</span><span>${JA.money(JA.cartTotal(cur), cur)}</span></div>
      <div class="line total"><span>${t("cart.toPay", { cur: cur === "NGN" ? "₦" : "CFA" })}</span><span>${JA.money(JA.cartTotal(cur), cur)}</span></div>
      <p style="font-size:13px;color:var(--taupe);margin:12px 0 18px">${t("cart.switchHint")}</p>
      <a class="btn" href="checkout.html" style="width:100%">${t("cart.checkout", { cur: cur === "NGN" ? "₦" : "CFA" })}</a>`;
  }
}

/* ---------------------------------------------------------- WhatsApp fares
 * After checkout the customer confirms payment and agrees the transport fare
 * on WhatsApp. The shop answers on two lines, so the thank-you screen carries
 * a Nigeria / Benin-Togo toggle: the buttons always open the line for the
 * market currently selected (pre-selected from the Country field the customer
 * filled in at checkout).
 */
function orderSummaryLines(order) {
  const items = (order && order.items) || [];
  return items.map((i) => {
    const qty = Number(i.qty) || 0;
    const name = i.name || "";
    const variant = i.color ? " (" + variantLabel(i, i.color) + ")" : "";
    const productNote = i.note ? " — " + t("pdp.productNote") + ": " + i.note : "";
    const line = JA.money((Number(i.price) || 0) * qty, order.currency);
    return "- " + qty + " x " + name + variant + productNote + " = " + line;
  }).join("\n");
}

/** The exact message the customer sends to confirm payment + transport fare.
 * Order-completion channel ONLY (owner directive 2026-09-12): it compiles the
 * customer name, Order ID, items, total price (NGN or CFA), delivery
 * location and the transport-fare question in one message. General product
 * questions stay on the floating widget's own pre-filled message. */
function fareWaText(order) {
  const c = (order && order.customer) || {};
  const loc = [c.city, c.zone, c.address].filter(Boolean).join(" / ");
  return [
    "Hello Jaura Store, my name is " + (c.name || [c.firstName, c.lastName].filter(Boolean).join(" ") || "your customer") + ".",
    "Order ID: " + (order.id || ""),
    "I have completed my order and would like to confirm my payment.",
    "",
    "Items:",
    orderSummaryLines(order),
    "",
    "Total: " + JA.money(order.total, order.currency),
    "Delivery location: " + (loc || "not stated"),
    "",
    "Please confirm my transport fare for delivery. Thank you!",
  ].join("\n");
}

function fareWaUrl(order, country) {
  return JA.waLink(fareWaText(order), country);
}

/** Keep every fare button on the thank-you screen pointed at one market. */
function paintFareWaButtons(order, root) {
  const scope = root || document;
  scope.querySelectorAll("[data-fare-wa]").forEach((el) => {
    el.setAttribute("href", fareWaUrl(order));
  });
  scope.querySelectorAll("[data-wa-toggle]").forEach((btn) => {
    btn.classList.toggle("is-on", btn.dataset.waToggle === JA.waCountry());
    btn.setAttribute("aria-pressed", btn.dataset.waToggle === JA.waCountry() ? "true" : "false");
  });
}

function bindFareWaToggle(order, root) {
  const scope = root || document;
  scope.querySelectorAll("[data-wa-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      JA.setWaCountry(btn.dataset.waToggle);
      paintFareWaButtons(order, scope);
    });
  });
  paintFareWaButtons(order, scope);
}

/* ---------------------------------------------- WhatsApp line at checkout
 * Country routing (owner directive 2026-09-12): the checkout page itself
 * carries the Nigeria / Benin-Togo chooser so buyers pick their WhatsApp
 * line BEFORE placing the order. The choice is remembered (JA.setWaCountry),
 * the floating inquiry widget follows it, and the thank-you screen's
 * order-completion button opens that same line.
 */
function paintWaLineChooser(scope) {
  (scope || document).querySelectorAll("[data-wa-toggle]").forEach((btn) => {
    const on = btn.dataset.waToggle === JA.waCountry();
    btn.classList.toggle("is-on", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
  });
}

function bindWaLineChooser(scope) {
  const buttons = (scope || document).querySelectorAll("[data-wa-toggle]");
  if (!buttons.length) return;
  buttons.forEach((btn) => {
    btn.addEventListener("click", () => {
      JA.setWaCountry(btn.dataset.waToggle);
      paintWaLineChooser(scope);
    });
  });
  // Start from the market the visitor is already on (IP guess / earlier pick).
  paintWaLineChooser(scope);
}

// Payment details come ONLY from GET /api/site, whose source of truth is the
// Supabase site_settings row. There is deliberately no hardcoded bank, account
// number or holder-name fallback in the bundle: an unconfigured row must show
// "contact us", never an account number that may belong to nobody.
//   NGN  -> naira_payment_* (older rows still carry bank_name/account_number/
//           account_name, which are equally server-side, so they are honoured)
//   CFA  -> cfa_payment_*    (MTN MoMo Benin)
//   TOGO -> togo_payment_*   (Moov Money Togo)
// Hide an account row entirely when the server has no value for it, and show
// the "not configured" notice when a whole method is missing.
function _togglePayRow(sel, show) {
  const el = document.querySelector(sel);
  if (el) el.hidden = !show;
}

function payDetails(kind) {
  const s = JA.settings() || {};
  const g = (k) => String(s[k] || "").trim();
  if (kind === "CFA") {
    return { provider: g("cfa_payment_provider"), name: g("cfa_payment_name"),
             account: g("cfa_payment_account"), instructions: g("cfa_payment_instructions") };
  }
  if (kind === "TOGO") {
    return { provider: g("togo_payment_provider"), name: g("togo_payment_name"),
             account: g("togo_payment_account"), instructions: g("togo_payment_instructions") };
  }
  return { provider: g("naira_payment_bank") || g("bank_name"),
           name: g("naira_payment_name") || g("account_name"),
           account: g("naira_payment_account") || g("account_number"),
           instructions: g("naira_payment_instructions") };
}

// True when the server actually has something to show for this method.
function payConfigured(d) {
  return !!(d && (d.provider || d.name || d.account));
}

function showOrderDone(order) {
  const root = document.querySelector("[data-checkout-root]") || document.querySelector("[data-checkout]");
  if (!root) return;
  // Meta Purchase — the browser half only. The authoritative server copy was
  // already sent from the order row with event id "ja-purchase-<ORDER>"; this
  // pixel call carries the SAME id, so Meta counts the sale ONCE. It runs on
  // both paths (fresh submit and a reloaded confirmation), guarded per session
  // inside js/meta-pixel.js.
  try { if (window.JA_META) window.JA_META.purchase(order); } catch (e) {}
  const customerCountry = String(order.customer?.country || "");
  const method = ["naira", "benin_cfa", "togo_cfa"].includes(order.paymentMethod)
    ? order.paymentMethod
    : (order.currency === "NGN" ? "naira" : (/togo/i.test(customerCountry + " " + String(order.payment || "")) ? "togo_cfa" : "benin_cfa"));
  const payName = paymentMethodLabel(method);
  const locale = (window.I18N && I18N.lang() === "fr") ? "fr-FR" : "en-GB";
  // Payment details: the live Supabase row, via GET /api/site. No fallback -
  // if nothing is configured the customer is pointed at support instead of
  // being shown a baked-in account number.
  const pay = payDetails(method === "naira" ? "NGN" : method === "togo_cfa" ? "TOGO" : "CFA");
  // Only print the live details for the method the customer selected.
  const note = payConfigured(pay)
    ? [pay.provider, pay.account, pay.name, pay.instructions].filter(Boolean).join(" · ")
    : "";
  const feeNotice = method === "togo_cfa" ? t("ck.togoFeeNotice") : "";
  const customer = order.customer || {};
  const customerRows = [
    [t("ck.name"), customer.name],
    [t("ck.phone"), customer.phone],
    [t("ck.email"), customer.email],
    [t("ck.street"), customer.address],
    [t("ck.city"), customer.city],
    [t("ck.zone"), customer.zone],
    [t("ck.country"), customer.country],
    [t("ck.notes"), customer.note],
  ].filter((row) => String(row[1] || "").trim());
  const customerInfo = customerRows.length ? `
    <section class="order-customer-info">
      <h3>${t("ck.customerInfo")}</h3>
      <dl>${customerRows.map((row) => `<div><dt>${JA.escape(String(row[0]).replace(/\s*\*$/, ""))}</dt><dd>${JA.escape(row[1])}</dd></div>`).join("")}</dl>
    </section>` : "";
  root.innerHTML = `
    <div class="order-done">
      <p class="kicker">${t("ck.doneKicker")}</p>
      <h2 class="serif-title">${t("ck.thanks")}</h2>
      <p class="order-id-label">${t("ck.orderNo")}</p>
      <p class="order-id" id="ja-order-id">${JA.escape(order.id)}</p>
      <p class="ck-id-help">${t("ck.idHelp")}</p>
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin:10px 0 18px">
        <button type="button" class="btn" data-copy-id="${JA.escape(order.id)}">${t("ck.copyId")}</button>
        <a class="btn btn-line" data-fare-wa href="${fareWaUrl(order)}" target="_blank" rel="noopener">${t("ck.waId")}</a>
      </div>
      <div data-referral-slot></div>
      <ul class="woo-meta">
        <li><span>${t("ck.orderNo")}</span><strong>${JA.escape(order.id)}</strong></li>
        <li><span>${t("ck.date")}</span><strong>${new Date(order.at).toLocaleString(locale)}</strong></li>
        <li><span>${t("ck.total")}</span><strong>${JA.money(order.total, order.currency)}</strong></li>
        <li><span>${t("ck.payMethod")}</span><strong>${payName}</strong></li>
      </ul>
      ${customerInfo}
      <p class="status-pill ${order.status}">${t("ck.waiting")}</p>
      <p>${t("ck.saveId")}</p>
      <p class="ck-email-confirmation" role="note">${t("ck.emailConfirmation")}</p>
      <p class="ck-fare-help">${t("ck.fareRange")}</p>
      <div class="wa-country-toggle" role="group" aria-label="${t("ck.waPick")}">
        <span class="wa-country-label">${t("ck.waPick")}</span>
        <button type="button" class="btn btn-line" data-wa-toggle="nigeria">${t("ck.waNg")}</button>
        <button type="button" class="btn btn-line" data-wa-toggle="benin">${t("ck.waBj")}</button>
      </div>
      ${(note || feeNotice) ? `<div class="pay-box" style="margin-top:16px">
        ${note ? `<p class="proof-label">${t("ck.account")}</p><p class="pay-note">${JA.escape(note)}</p>` : ""}
        ${feeNotice ? `<p class="ck-togo-fee-notice">${JA.escape(feeNotice)}</p>` : ""}
      </div>` : ""}
      ${((JA.getProof && JA.getProof(order.id, order.proof)) || (String(order.proof || "").startsWith("data:") ? order.proof : "")) ? `<p class="proof-label">${t("ck.uploadReceipt")}</p><img class="proof-preview" src="${(JA.getProof && JA.getProof(order.id, order.proof)) || order.proof}" alt="Payment screenshot" />` : ""}
      <table class="ck-table" style="margin-top:22px">
        <thead><tr><th>${t("ck.product")}</th><th>${t("ck.total")}</th></tr></thead>
        <tbody>${order.items.map((i) => `<tr><td><span class="receipt-line">${JA.lineThumb ? JA.lineThumb(i, null, i.name) : ""}<span>${i.qty}× ${JA.escape(i.name)}${i.color ? " · " + JA.escape(variantLabel(i, i.color)) : ""}${i.note ? `<small class="ck-line-note">${t("pdp.productNote")}: ${JA.escape(i.note)}</small>` : ""}${i.bulkPercent ? ` <em class="bulk-tag">${t("bulk.label")} ${i.bulkPercent}%</em>` : ""}</span></span></td><td>${JA.money(i.price * i.qty, order.currency)}</td></tr>`).join("")}</tbody>
        <tfoot><tr class="ck-total"><th>${t("ck.total")}</th><td>${JA.money(order.total, order.currency)}</td></tr></tfoot>
      </table>
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:22px">
        <a class="btn" data-fare-wa href="${fareWaUrl(order)}" target="_blank" rel="noopener">${t("ck.uploadNow")}</a>
        <a class="btn btn-line" href="shop.html">${t("ck.return")}</a>
      </div>
    </div>`;
  paintReferralSlot(order.id);
  // The customer's checkout country pre-selects the WhatsApp line, then the
  // toggle above lets them switch markets before tapping through.
  try {
    const country = (order.customer && order.customer.country) || "";
    if (JA.waRegionFor(country)) JA.setWaCountry(country);
  } catch (e) {}
  bindFareWaToggle(order, root);
}

/* The server mints a referral code for qualifying orders. It arrives in the
   order-sync response (store.js stashes it and fires "ja:referral"), which
   can land before or after this screen is painted — cover both. */
function paintReferralSlot(orderId) {
  const paint = (code) => {
    const slot = document.querySelector("[data-referral-slot]");
    if (!slot || !code || slot.dataset.done) return;
    // Programme switched off in Admin -> Marketing: show nothing. The server
    // stops minting codes, but a code stashed in localStorage from an earlier
    // order would otherwise keep advertising a dead programme.
    if (JA.referralEnabled && !JA.referralEnabled()) return;
    slot.dataset.done = "1";
    const shopUrl = location.origin + location.pathname.replace(/[^/]*$/, "") + "shop.html";
    const shareText = t("ref.shareText", { code, url: shopUrl });
    slot.innerHTML = `
      <div class="referral-card">
        <p class="kicker">${t("ref.kicker")}</p>
        <p class="referral-code">${JA.escape(code)}</p>
        <p class="referral-blurb">${t("ref.blurb")}</p>
        <div class="referral-actions">
          <button type="button" class="btn" data-ref-share>${t("ref.share")}</button>
          <a class="btn btn-line" data-ref-wa href="${JA.waLink(shareText)}" target="_blank" rel="noopener">WhatsApp</a>
          <button type="button" class="btn btn-line" data-ref-copy>${t("ref.copy")}</button>
        </div>
      </div>`;
    slot.querySelector("[data-ref-copy]")?.addEventListener("click", () => {
      navigator.clipboard?.writeText(code).then(() => JA.toast(t("ref.copied")));
    });
    slot.querySelector("[data-ref-share]")?.addEventListener("click", () => {
      if (navigator.share) {
        navigator.share({ title: "J Aura Store", text: shareText, url: shopUrl }).catch(() => {});
      } else {
        navigator.clipboard?.writeText(shareText).then(() => JA.toast(t("ref.copied")));
      }
    });
  };
  let stash = null;
  try { stash = JSON.parse(localStorage.getItem("ja_referral_last") || "null"); } catch (e) {}
  if (stash && stash.orderId === orderId && stash.code) paint(stash.code);
  document.addEventListener("ja:referral", (e) => {
    if (e.detail && e.detail.orderId === orderId && e.detail.code) paint(e.detail.code);
  });
}

function checkoutPaymentMethod(form) {
  return form.querySelector("[name=paymentMethod]:checked")?.value || "naira";
}
function checkoutCurrency(form) {
  return checkoutPaymentMethod(form) === "naira" ? "NGN" : "CFA";
}
function paymentMethodLabel(method) {
  if (method === "togo_cfa") return t("ck.payTogoCfa");
  if (method === "benin_cfa") return t("ck.payBeninCfa");
  return t("ck.payNgn");
}

/* The promo/referral code applied at checkout — validated by the server. */
let ckPromo = null;
function ckDiscountFor(sub) {
  if (!ckPromo || !ckPromo.percent) return 0;
  return Math.round(sub * ckPromo.percent / 100);
}
function ckCeiledDiscount(sub, cur) {
  const disc = ckDiscountFor(sub);
  if (cur === "CFA" && disc) return Math.max(0, sub - JA.roundCfa(sub - disc));
  return disc;
}

function paintCheckoutTotals(form) {
  // Payment method and order currency are separate values: Naira maps to
  // NGN, while either country-specific CFA method maps to CFA.
  const method = checkoutPaymentMethod(form);
  const cur = method === "naira" ? "NGN" : "CFA";
  const items = JA.cartDetailed(cur);
  const lines = document.querySelector("[data-ck-lines]");
  if (lines) {
    lines.innerHTML = items.map((i) => `
      <tr>
        <td>
          <div class="ck-line">
            <img src="${JA.asset(i.product.image)}" alt="" data-fallback-img />
            <span>${JA.escape(JA.displayName(i.product))}${i.color ? " — " + JA.escape(variantLabel(i.product, i.color)) : ""} <b>× ${i.qty}</b>${i.note ? `<small class="ck-line-note">${t("pdp.productNote")}: ${JA.escape(i.note)}</small>` : ""}${JA.lineTags ? JA.lineTags(i, t) : ""}</span>
          </div>
        </td>
        <td>${(i.bulk || i.flashPercent) ? `<s>${JA.money(i.unit * i.qty, cur)}</s> ` : ""}${JA.money(i.payUnit * i.qty, cur)}</td>
      </tr>`).join("");
  }
  const sub = document.querySelector("[data-ck-sub]");
  const tot = document.querySelector("[data-ck-total]");
  const subVal = JA.cartTotal(cur);
  const disc = ckCeiledDiscount(subVal, cur);
  const discRow = document.querySelector("[data-ck-disc-row]");
  const discCell = document.querySelector("[data-ck-disc]");
  if (sub) sub.textContent = JA.money(subVal, cur);
  if (discRow) discRow.hidden = !disc;
  if (discCell) discCell.textContent = disc
    ? "− " + JA.money(disc, cur) + " (" + ckPromo.percent + "%)" : "—";
  if (tot) tot.textContent = JA.money(subVal - disc, cur);

  // Each method reads only its own live admin-configured provider, account
  // and holder details. No payment number is baked into the storefront.
  const setText = (sel, val) => {
    const el = document.querySelector(sel);
    if (el) el.textContent = val || "";
  };
  const ngn = payDetails("NGN");
  const benin = payDetails("CFA");
  const togo = payDetails("TOGO");
  const methods = [
    { id: "naira", box: "[data-bank-ngn]", data: ngn, rows: [
      ["[data-ngn-row-bank]", "[data-ngn-bank]", ngn.provider],
      ["[data-ngn-row-acc]", "[data-ngn-acc]", ngn.account],
      ["[data-ngn-row-name]", "[data-ngn-name]", ngn.name],
    ], instructions: ["[data-ngn-instructions]", ngn.instructions], missing: "[data-ngn-unconfigured]" },
    { id: "benin_cfa", box: "[data-bank-benin]", data: benin, rows: [
      ["[data-benin-row-provider]", "[data-benin-provider]", benin.provider],
      ["[data-benin-row-acc]", "[data-benin-acc]", benin.account],
      ["[data-benin-row-name]", "[data-benin-name]", benin.name],
    ], instructions: ["[data-benin-instructions]", benin.instructions], missing: "[data-benin-unconfigured]" },
    { id: "togo_cfa", box: "[data-bank-togo]", data: togo, rows: [
      ["[data-togo-row-provider]", "[data-togo-provider]", togo.provider],
      ["[data-togo-row-acc]", "[data-togo-acc]", togo.account],
      ["[data-togo-row-name]", "[data-togo-name]", togo.name],
    ], instructions: ["[data-togo-instructions]", togo.instructions], missing: "[data-togo-unconfigured]" },
  ];
  methods.forEach((entry) => {
    const active = entry.id === method;
    const box = document.querySelector(entry.box);
    if (box) box.hidden = !active;
    entry.rows.forEach(([rowSel, textSel, value]) => {
      setText(textSel, value);
      _togglePayRow(rowSel, !!value);
    });
    setText(entry.instructions[0], entry.instructions[1]);
    _togglePayRow(entry.instructions[0], !!entry.instructions[1]);
    _togglePayRow(entry.missing, active && !payConfigured(entry.data));
  });
  const countryNote = document.querySelector("[data-ck-min-cfa]");
  if (countryNote) countryNote.hidden = method === "naira";
  form.querySelectorAll(".pay-card").forEach((card) => {
    card.classList.toggle("is-on", card.querySelector("input")?.checked);
  });
}

/** One zone -> the label a customer should read. The fare is a RANGE because
 *  transport varies with weight; a single number would over-promise. */
function zoneLabel(z) {
  const sym = z.currency === "NGN" ? "\u20A6" : "";
  const suf = z.currency === "CFA" ? " CFA" : "";
  const fmt = (n) => sym + Number(n || 0).toLocaleString("en-US") + suf;
  if (z.kind === "pickup" || /pickup|retrait/i.test(z.name)) {
    // Location-neutral by design (owner request 2026-10-07): every pickup
    // zone - Cotonou house, Nigeria hub, anywhere else the owner adds -
    // reads the same simple label, and the free fare comes from the zone's
    // kind, never from this text.
    return t("ck.fare.pickup") || "Pick up only";
  }
  const name = String(z.name || "");
  if (/lagos\s*mainland/i.test(name)) {
    return `🇳🇬 Lagos State (Express Delivery) — Lagos Mainland (${fmt(z.fare_min || 2000)} – ${fmt(z.fare_max || 5000)})`;
  }
  if (/lagos\s*island/i.test(name)) {
    return `🇳🇬 Lagos State (Express Delivery) — Lagos Island (${fmt(z.fare_min || 3500)} – ${fmt(z.fare_max || 6000)})`;
  }
  if (/other\s*nigeria|other\s*states\s*in\s*nigeria/i.test(name)) {
    return "🇳🇬 Other States in Nigeria (Inter-State Dispatch)";
  }
  if (z.kind === "quote") return z.name + " \u2014 fare agreed on WhatsApp";
  return z.name + " \u2014 " + fmt(z.fare_min) + " to " + fmt(z.fare_max);
}

/** The zone list, split into the three groups with clean hierarchy:
 *  1. Top: Pickup / collection ("Pick up only")
 *  2. Nigeria Options: Lagos (Express Delivery) & Other States (Inter-State Dispatch)
 *  3. Benin Republic & Togo options intact following Nigeria. */
function zoneGroups(list) {
  const zones = Array.isArray(list) ? list.filter((z) => z && z.name) : [];
  const groups = [
    { id: "pickup", label: t("ck.zoneGroupPickup") || "Pickup / collection", zones: [] },
    { id: "ngn", label: t("ck.zoneGroupNaira") || "Nigeria (₦ Naira)", zones: [] },
    { id: "cfa", label: t("ck.zoneGroupCfa") || "Benin & Togo (CFA)", zones: [] },
  ];
  const by = { pickup: groups[0], ngn: groups[1], cfa: groups[2] };
  zones.forEach((z) => {
    if (z.kind === "pickup" || /pickup|retrait/i.test(z.name)) { by.pickup.zones.push(z); return; }
    if (String(z.currency).toUpperCase() === "NGN") { by.ngn.zones.push(z); return; }
    by.cfa.zones.push(z);
  });
  return groups.filter((g) => g.zones.length);
}

/** Which delivery-window pill a zone should show once it is picked at
 *  checkout (owner request 2026-09-28). Lagos (any name containing "Lagos
 *  Mainland"/"Lagos Island") is the fast lane; any other Naira zone is the
 *  rest of Nigeria; any CFA zone is Benin Republic or Togo, which share
 *  the same wider window; a pickup zone has no delivery wait at all. */
function zoneEtaKey(z) {
  if (!z) return "";
  if (z.kind === "pickup") return "ck.zoneEta.pickup";
  const name = String(z.name || "").toLowerCase();
  if (/lagos\s*mainland|lagos\s*island/.test(name)) return "ck.zoneEta.lagos";
  if (String(z.currency || "").toUpperCase() === "NGN") return "ck.zoneEta.ngOther";
  if (String(z.currency || "").toUpperCase() === "CFA") return "ck.zoneEta.west";
  return "";
}

/** The Benin & Togo minimum-order figures, read live off the admin setting
 *  (Admin -> Marketing, growth setting minOrderCfa / minOrderNgn on
 *  GET /api/site) - never a hardcoded number. A saved 0 switches the rule
 *  off entirely. Shared by the always-visible explainer lines below AND the
 *  under-minimum warning shown at submit time, so the two can never disagree
 *  about what the current floor actually is. */
function minOrderFigures() {
  const siteRow = (JA.getSiteConfig && JA.getSiteConfig()) || {};
  const _minRaw = siteRow.minOrderCfa;
  const minOrderCfa = (_minRaw === undefined || _minRaw === null || _minRaw === "")
    ? 5000 : (Number(_minRaw) || 0);
  // The live admin rate (/api/site cfaRate) - never a hardcoded literal.
  const liveRate = Number(siteRow.cfaRate) || (JA.settings && Number(JA.settings().rate)) || 0;
  const minOrderNgn = Number(siteRow.minOrderNgn)
    || (minOrderCfa && liveRate > 0 ? Math.round(minOrderCfa / liveRate) : 0);
  const fr = (window.I18N && I18N.lang && I18N.lang() || "en").toLowerCase().indexOf("fr") === 0;
  const grp = (n) => String(Math.max(0, Math.round(Number(n) || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return { minOrderCfa, minOrderNgn, fr, grp };
}

/** Paint the ALWAYS-VISIBLE Benin/Togo minimum-order explainer line -
 *  .ck-pay-country-note above the CFA bank details - from the live admin setting
 *  instead of a hardcoded "5,000 CFA" that used to stay wrong forever once the owner changed the
 *  minimum. Called on checkout init, again whenever a fresh "ja:site" lands,
 *  and again on a language switch ("ja:lang") - both languages are built
 *  here directly rather than through data-i18n, since the text depends on a
 *  live number the static dictionary cannot hold. */
function paintMinOrderNotices() {
  const { minOrderCfa, minOrderNgn, fr, grp } = minOrderFigures();
  const bjMin = document.querySelector(".ck-bj-min");
  if (bjMin) {
    bjMin.remove();
  }
  const payNote = document.querySelector(".ck-pay-country-note");
  if (payNote) {
    payNote.textContent = minOrderCfa <= 0
      ? (fr
          ? "Clients du Bénin et du Togo : payez en CFA via MTN MoMo (Bénin) ou Moov Money (Togo) avec les coordonnées ci-dessous."
          : "Benin and Togo customers: pay in CFA via MTN MoMo (Benin) or Moov Money (Togo) using the details below.")
      : (fr
          ? `Clients du Bénin et du Togo : payez en CFA via MTN MoMo (Bénin) ou Moov Money (Togo) avec les coordonnées ci-dessous. Commande minimum : ${grp(minOrderCfa)} CFA (₦${grp(minOrderNgn)}).`
          : `Benin and Togo customers: pay in CFA via MTN MoMo (Benin) or Moov Money (Togo) using the details below. Minimum order is ${grp(minOrderCfa)} CFA (₦${grp(minOrderNgn)}).`);
  }
}

function updateInterStateNotice(sel) {
  const notice = document.querySelector("[data-interstate-notice]");
  if (!notice) return;
  const val = String(sel?.value || "").toLowerCase();
  const opt = sel?.selectedOptions && sel.selectedOptions[0];
  const text = String(opt?.textContent || "").toLowerCase();
  const isInterState = /other\s*nigeria|other\s*states\s*in\s*nigeria/i.test(val) || /other\s*states\s*in\s*nigeria|inter-state/i.test(text);
  notice.hidden = !isInterState;
}

/** Paint the [data-zone-eta] line and toggle inter-state banner for whatever zone is currently selected
 *  in the checkout form - called right after the <select> is (re)built and
 *  again every time the shopper changes their choice. */
function paintZoneEta(sel) {
  updateInterStateNotice(sel);
  const etaEl = document.querySelector("[data-zone-eta]");
  if (!etaEl) return;
  const opt = sel && sel.selectedOptions && sel.selectedOptions[0];
  const key = opt && opt.value ? zoneEtaKey({
    name: opt.value,
    kind: opt.dataset.zoneKind || "delivery",
    currency: opt.dataset.currency || "",
  }) : "";
  if (!key) {
    etaEl.hidden = true;
    etaEl.textContent = "";
    return;
  }
  etaEl.textContent = t(key);
  etaEl.hidden = false;
}

/** Rebuild the zone <select> from the server's zone list.
 *  Falls back to whatever checkout.html already contains if the server gave
 *  nothing, so a static host or a failed fetch still shows a working form. */
function paintDeliveryZones(form) {
  const sel = form.querySelector("select[name=zone], select[data-delivery-zones]");
  if (!sel) return;
  if (!sel.dataset.etaBound) {
    sel.dataset.etaBound = "1";
    sel.addEventListener("change", () => paintZoneEta(sel));
  }
  const site = (JA.getSiteConfig && JA.getSiteConfig()) || {};
  const list = Array.isArray(site.delivery_zones) ? site.delivery_zones : null;
  if (!list || !list.length) { paintZoneEta(sel); return; }
  const previous = sel.value;
  sel.textContent = "";
  const ph = document.createElement("option");
  ph.value = "";
  // t() (defined above) already reads window.I18N.t with an English
  // fallback — the previous window.JA_i18n reference never existed, so
  // this placeholder was silently stuck in English regardless of the
  // active locale.
  ph.textContent = t("ck.zonePlaceholder");
  ph.selected = true;
  sel.appendChild(ph);
  zoneGroups(list).forEach((group) => {
    const og = document.createElement("optgroup");
    og.label = group.label;
    group.zones.forEach((z) => {
      const opt = document.createElement("option");
      // The server matches on the zone NAME, so that is the value we send.
      opt.value = z.name;
      opt.textContent = zoneLabel(z);
      opt.dataset.zoneId = z.id || "";
      opt.dataset.zoneKind = z.kind || "delivery";
      opt.dataset.fareMin = String(z.fare_min || 0);
      opt.dataset.fareMax = String(z.fare_max || 0);
      opt.dataset.currency = z.currency || "";
      if (previous && previous === z.name) { opt.selected = true; ph.selected = false; }
      og.appendChild(opt);
    });
    sel.appendChild(og);
  });
  sel.dataset.zonesFrom = "server";
  paintZoneEta(sel);
}

/* ------------------------------------------------------------------ *
 * The Delivery page. The static markup in delivery.html stays as the
 * FALLBACK (it is what a static host, an offline phone or a failed fetch
 * shows). When the owner has saved a Delivery page in Admin -> Delivery it
 * arrives on the site row as delivery_page and is painted over the static
 * content, so the locations customers read are the ones the owner edited
 * rather than a list frozen in the HTML at deploy time.
 * ------------------------------------------------------------------ */
// A location's saved `detail` may end with its own delivery-window sentence
// ("... Ikorodu. Delivery within 24 to 72 hours."), attached server-side in
// api.DETAILED_DELIVERY_PAGE (owner request 2026-09-28). Pull that sentence
// out into its own small pill instead of leaving it buried in the prose, so
// the exact timeframe reads as data at a glance - same treatment the static
// delivery.html fallback gets.
const DELIVERY_ETA_RE = /\s*(Delivery(?: is)? within [^.]*\.)\s*$/i;
function splitDeliveryEta(detail) {
  const raw = String(detail || "").trim();
  const m = raw.match(DELIVERY_ETA_RE);
  if (!m) return { rest: raw, eta: "" };
  return { rest: raw.slice(0, m.index).trim(), eta: m[1].trim() };
}

function deliveryPageHTML(page) {
  const esc = (v) => JA.escape(String(v == null ? "" : v));
  const blocks = (Array.isArray(page.blocks) ? page.blocks : []).map((b) => {
    const rows = (Array.isArray(b.locations) ? b.locations : []).map((loc) => {
      const name = esc(loc && loc.name);
      const { rest, eta } = splitDeliveryEta(loc && loc.detail);
      if (!name) return "";
      const detailHTML = rest ? " \u2014 <span>" + esc(rest) + "</span>" : "";
      const etaHTML = eta ? ` <em class="del-eta">${esc(eta)}</em>` : "";
      return `<p><strong>${name}</strong>${detailHTML}${etaHTML}</p>`;
    }).join("");
    if (!esc(b && b.heading) && !rows) return "";
    return `<section class="del-block"><h2>${esc(b && b.heading)}</h2>${rows}</section>`;
  }).join("");
  if (!blocks) return "";
  return `
    <header class="del-hero">
      <h1>${esc(page.title)}</h1>
      <i class="del-rule"></i>
      ${page.lead ? `<p class="del-kicker">${esc(page.lead)}</p>` : ""}
    </header>
    ${blocks}`;
}

function renderDeliveryPage() {
  const root = document.querySelector("[data-delivery-root]");
  if (!root) return;
  const paint = () => {
    const site = (JA.getSiteConfig && JA.getSiteConfig()) || {};
    const page = site.delivery_page;
    if (!page || typeof page !== "object") return;   // keep the static fallback
    const html = deliveryPageHTML(page);
    if (!html) return;                                // nothing usable saved
    root.innerHTML = html;
    root.dataset.deliveryFrom = "server";
  };
  paint();
  // The site row may land after the first draw (or the owner may save while
  // the page is open): repaint on ja:site, bound once.
  if (root.dataset.siteBound !== "1") {
    root.dataset.siteBound = "1";
    document.addEventListener("ja:site", paint);
  }
}

/* Checkout validation is deliberately explicit instead of relying on the
   browser's native invalid bubble. Native validation does not fire the submit
   event, and on a long two-column form that can look like the Place order
   button did nothing. We show every problem together, link each one to its
   exact field, and focus the first fix. */
function checkoutFieldControl(form, name) {
  if (!form || !name) return null;
  const safeName = (window.CSS && typeof window.CSS.escape === "function") ? window.CSS.escape(name) : name;
  return form.querySelector(`[name="${safeName}"]`);
}

function checkoutFieldErrorHost(control) {
  return control?.closest(".field, .ck-upload, .fare-field") || control?.parentElement || null;
}

function clearCheckoutFieldError(form, name) {
  const control = checkoutFieldControl(form, name);
  if (!control) return;
  const host = checkoutFieldErrorHost(control);
  host?.classList.remove("has-error");
  control.removeAttribute("aria-invalid");
  control.classList.remove("field-input-error");
  const error = host?.querySelector(".field-error");
  if (error) error.remove();
  const describedBy = (control.getAttribute("aria-describedby") || "").split(/\s+/)
    .filter((id) => id && id !== `${control.id || name}-error`);
  if (describedBy.length) control.setAttribute("aria-describedby", describedBy.join(" "));
  else control.removeAttribute("aria-describedby");
}

function clearCheckoutValidation(form) {
  if (!form) return;
  form.querySelectorAll("[aria-invalid=\"true\"]").forEach((control) => {
    clearCheckoutFieldError(form, control.name);
  });
  form.querySelectorAll(".has-error").forEach((host) => host.classList.remove("has-error"));
  form.querySelectorAll(".field-error").forEach((error) => error.remove());
  const summary = document.querySelector("[data-checkout-errors]");
  if (summary) {
    summary.hidden = true;
    const list = summary.querySelector("[data-checkout-error-list]");
    if (list) list.textContent = "";
  }
}

function checkoutValidationMessage(key, fallback) {
  const value = t(key);
  return value && value !== key ? value : fallback;
}

function validateCheckoutForm(form, options = {}) {
  const failures = [];
  const value = (name) => String(form.querySelector(`[name="${name}"]`)?.value || "").trim();
  const add = (name, message) => failures.push({ name, message });
  const requiredMsg = checkoutValidationMessage("ck.errorRequired", "Please fill in this detail to complete your order.");
  const fieldRequired = {
    firstName: "Please fill in your first name to complete your order.",
    lastName: "Please fill in your last name to complete your order.",
    country: "Please select your country to complete your order.",
    address: "Please fill in your delivery address to complete your order.",
    city: "Please fill in your town or city to complete your order.",
    zone: "Please select a delivery zone to complete your order.",
    phone: "Please fill in your phone number to complete your order.",
    email: "Please fill in your email address to complete your order.",
    proof: "Please upload your payment proof to complete your order."
  };
  const requiredFor = (name) => fieldRequired[name] || requiredMsg;
  const namePattern = /^[\p{L}][\p{L} .'-]*$/u;
  const phonePattern = /^\+?[0-9][0-9 ()-]{6,24}$/;
  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  const first = value("firstName");
  if (!first) add("firstName", requiredFor("firstName"));
  else if (first.length < 2 || !namePattern.test(first)) add("firstName", checkoutValidationMessage("ck.errorFirstNameInvalid", "Enter a valid first name using letters only."));

  const last = value("lastName");
  if (!last) add("lastName", requiredFor("lastName"));
  else if (last.length < 2 || !namePattern.test(last)) add("lastName", checkoutValidationMessage("ck.errorLastNameInvalid", "Enter a valid last name using letters only."));

  if (!value("country")) add("country", requiredFor("country"));

  const address = value("address");
  if (!address) add("address", requiredFor("address"));
  else if (address.length < 5) add("address", checkoutValidationMessage("ck.errorAddressInvalid", "Enter a little more detail for your street address."));

  const city = value("city");
  if (!city) add("city", requiredFor("city"));
  else if (city.length < 2) add("city", checkoutValidationMessage("ck.errorCityInvalid", "Enter a valid town or city."));

  if (!value("zone")) add("zone", requiredFor("zone"));

  const phone = value("phone");
  const phoneDigits = phone.replace(/\D/g, "");
  if (!phone) add("phone", requiredFor("phone"));
  else if (!phonePattern.test(phone) || phoneDigits.length < 7) add("phone", checkoutValidationMessage("ck.errorPhoneInvalid", "Enter a valid phone number, including the country code if possible."));

  const email = value("email");
  if (!email) add("email", requiredFor("email"));
  else if (!emailPattern.test(email)) add("email", checkoutValidationMessage("ck.errorEmailInvalid", "Enter a valid email address, for example name@example.com."));

  const proof = form.querySelector("[name=proof]");
  if (proof && !form.dataset.proof && !options.proofReady && !(proof.files && proof.files.length)) {
    add("proof", requiredFor("proof"));
  }

  // Keep this guard future-proof: any newly added required control gets a
  // useful error instead of silently bypassing the order handler.
  const known = new Set(failures.map((failure) => failure.name));
  form.querySelectorAll("[required]").forEach((control) => {
    const name = control.name;
    if (!name || known.has(name) || name === "proof") return;
    if (!String(control.value || "").trim()) {
      add(name, requiredMsg);
    } else if (typeof control.checkValidity === "function" && !control.checkValidity()) {
      add(name, checkoutValidationMessage("ck.errorRequiredInvalid", "Check this required field and try again."));
    }
  });

  clearCheckoutValidation(form);
  if (!failures.length) return { ok: true, failures };

  const summary = document.querySelector("[data-checkout-errors]");
  const list = summary?.querySelector("[data-checkout-error-list]");
  failures.forEach(({ name, message }) => {
    const control = checkoutFieldControl(form, name);
    if (!control) return;
    const host = checkoutFieldErrorHost(control);
    host?.classList.add("has-error");
    control.setAttribute("aria-invalid", "true");
    control.classList.add("field-input-error");
    const errorId = `${control.id || name}-error`;
    const error = document.createElement("p");
    error.className = "field-error ck-inline-tooltip";
    error.id = errorId;
    error.setAttribute("role", "alert");
    error.textContent = message;
    host?.appendChild(error);
    const describedBy = (control.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
    if (!describedBy.includes(errorId)) describedBy.push(errorId);
    control.setAttribute("aria-describedby", describedBy.join(" "));
    if (list) {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = `#${control.id || name}`;
      link.textContent = message;
      link.addEventListener("click", () => control.focus());
      item.appendChild(link);
      list.appendChild(item);
    }
  });
  if (summary) {
    summary.hidden = false;
  }
  const firstControl = checkoutFieldControl(form, failures[0].name);
  if (firstControl) {
    // Direct the shopper to the exact missing field: focus, smooth-scroll,
    // and a highlight that re-fires on every submit. The hash makes the
    // position survive an accidental reload as well.
    const host = checkoutFieldErrorHost(firstControl) || firstControl;
    host.classList.add("is-missing");
    window.setTimeout(() => host.classList.remove("is-missing"), 1800);
    if (firstControl.id) {
      try { history.replaceState(history.state, "", `#${firstControl.id}`); } catch (e) {}
    }
    firstControl.focus?.({ preventScroll: true });
    firstControl.scrollIntoView?.({ behavior: "smooth", block: "center" });
  }
  return { ok: false, failures };
}

function showCheckoutFieldError(form, name, message) {
  if (!form || !name || !message) return;
  const control = checkoutFieldControl(form, name);
  if (!control) return;
  clearCheckoutFieldError(form, name);
  const host = checkoutFieldErrorHost(control);
  host?.classList.add("has-error");
  control.setAttribute("aria-invalid", "true");
  control.classList.add("field-input-error");
  const errorId = `${control.id || name}-error`;
  const error = document.createElement("p");
  error.className = "field-error ck-inline-tooltip";
  error.id = errorId;
  error.setAttribute("role", "alert");
  error.textContent = message;
  host?.appendChild(error);
  const describedBy = (control.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
  if (!describedBy.includes(errorId)) describedBy.push(errorId);
  control.setAttribute("aria-describedby", describedBy.join(" "));
}

function showProofUploadFailure(form, message = RECEIPT_UPLOAD_FAILED_MESSAGE) {
  showCheckoutFieldError(form, "proof", message);
  try { JA.toast(message); } catch (e) {}
  const proof = checkoutFieldControl(form, "proof");
  proof?.focus?.();
}

function rememberEmptyCartCheckout() {
  const message = checkoutValidationMessage("ck.emptyRedirect", "Your cart is empty. Add items to your cart first. Taking you to the shop now.");
  try { sessionStorage.setItem("jaura_checkout_notice", message); } catch (e) {}
  if (window.location?.pathname?.endsWith("/checkout.html") || window.location?.pathname === "/checkout.html") {
    window.setTimeout(() => {
      try { window.location.replace("shop.html?checkout=empty-cart"); } catch (e) { window.location.href = "shop.html?checkout=empty-cart"; }
    }, 450);
  }
}

function showEmptyCartShopNotice() {
  if (param("checkout") !== "empty-cart") return;
  let message = checkoutValidationMessage("ck.emptyRedirect", "Your cart is empty. Add items to your cart first.");
  try { message = sessionStorage.getItem("jaura_checkout_notice") || message; sessionStorage.removeItem("jaura_checkout_notice"); } catch (e) {}
  if (document.querySelector("[data-empty-cart-redirect]") || !message) return;
  const notice = document.createElement("p");
  notice.className = "empty-cart-redirect-notice";
  notice.setAttribute("data-empty-cart-redirect", "");
  notice.setAttribute("role", "alert");
  notice.textContent = message;
  const root = document.querySelector("[data-shop-grid]")?.parentElement || document.querySelector("main") || document.body;
  root.insertBefore(notice, root.firstChild);
  setTimeout(() => JA.toast(message), 0);
}

const CHECKOUT_CART_TOKEN_KEY = "jaura_checkout_cart_token";
const CHECKOUT_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const RECEIPT_UPLOAD_FAILED_MESSAGE = "Receipt upload failed. Please try choosing the photo again.";

function checkoutCartToken() {
  try {
    const existing = String(localStorage.getItem(CHECKOUT_CART_TOKEN_KEY) || "").trim();
    if (existing) return existing;
    const random = window.crypto?.randomUUID?.() || Math.random().toString(36).slice(2) + Date.now().toString(36);
    const token = "cart-" + random.replace(/[^a-z0-9-]/gi, "").slice(0, 64);
    localStorage.setItem(CHECKOUT_CART_TOKEN_KEY, token);
    return token;
  } catch (e) {
    return "cart-" + Math.random().toString(36).slice(2, 18);
  }
}

function captureCheckoutCart(form) {
  if (!form || !window.JA_NET?.api) return Promise.resolve(null);
  const email = String(form.querySelector("[name=email]")?.value || "").trim().toLowerCase();
  if (!CHECKOUT_EMAIL_PATTERN.test(email)) return Promise.resolve(null);
  const currency = checkoutCurrency(form);
  const items = JA.cartDetailed(currency).map((item) => ({
    id: item.id,
    name: item.product?.name || "Item",
    qty: item.qty,
    price: item.payUnit,
    color: item.color || "",
  }));
  if (!items.length) return Promise.resolve(null);
  const first = String(form.querySelector("[name=firstName]")?.value || "").trim();
  const last = String(form.querySelector("[name=lastName]")?.value || "").trim();
  const payload = {
    token: checkoutCartToken(),
    email,
    customerName: [first, last].filter(Boolean).join(" "),
    currency,
    total: JA.cartTotal(currency),
    items,
  };
  return window.JA_NET.api("api/abandoned-carts", {
    method: "POST", json: payload, queue: true, label: "Cart reminder",
  }).catch(() => null);
}

/* Capture the cart from anywhere on the shop, not just the checkout form.
 *
 * Reminders used to depend entirely on the shopper reaching the checkout AND
 * typing a valid email: filling a cart and leaving - the most common way a
 * cart is actually abandoned - was never recorded, so no reminder could ever
 * be sent. A signed-in shopper's email is known server-side, so the capture
 * POST carries no address and the server fills it in from the session.
 * Guests are untouched: the server refuses a capture with no email. */
function captureCartForAccount() {
  if (!window.JA_NET?.api) return Promise.resolve(null);
  let items = [];
  try {
    items = JA.cartDetailed().map((item) => ({
      id: item.id,
      name: item.product?.name || "Item",
      qty: item.qty,
      price: item.payUnit,
      color: item.color || "",
    }));
  } catch (e) { items = []; }
  if (!items.length) return Promise.resolve(null);
  return window.JA_NET.api("api/abandoned-carts", {
    method: "POST",
    json: { token: checkoutCartToken(), currency: JA.currency(), total: JA.cartTotal(), items },
    queue: false,
    label: "Cart reminder",
  }).catch(() => null);
}

function closeCapturedCheckoutCart() {
  let token = "";
  try { token = String(localStorage.getItem(CHECKOUT_CART_TOKEN_KEY) || "").trim(); } catch (e) {}
  if (!token || !window.JA_NET?.api) return;
  window.JA_NET.api("api/abandoned-carts/complete", {
    method: "POST", json: { token }, queue: true, label: "Completed cart",
  }).catch(() => null);
}

/* ------------------------------------------------ checkout draft (no data loss)
 * An accidental refresh, a back-swipe or a phone that kills the tab must not
 * cost a shopper the shipping address they just typed. Every text field,
 * the zone select, the order note and the payment method are stashed in
 * localStorage as they are edited, restored the moment the checkout paints,
 * and dropped only when the order has actually been placed. Payment proof is
 * a File handle and deliberately never stored - it cannot be re-attached to a
 * file input without the shopper picking it again.
 */
const CHECKOUT_DRAFT_KEY = "jaura_checkout_draft";
const CHECKOUT_DRAFT_FIELDS = ["firstName", "lastName", "country", "address",
  "city", "zone", "phone", "email", "note"];

function checkoutFieldInput(form, name) {
  return form.querySelector(`[name="${name}"]`);
}

function readCheckoutDraft() {
  try {
    const raw = localStorage.getItem(CHECKOUT_DRAFT_KEY);
    const box = raw ? JSON.parse(raw) : null;
    if (!box || typeof box !== "object") return null;
    return (box.fields && typeof box.fields === "object") ? box : null;
  } catch (e) { return null; }
}

function saveCheckoutDraft(form) {
  if (!form) return;
  try {
    const fields = {};
    CHECKOUT_DRAFT_FIELDS.forEach((name) => {
      const el = checkoutFieldInput(form, name);
      if (!el) return;
      const value = String(el.value == null ? "" : el.value);
      if (value.trim() || name === "zone" || name === "country") fields[name] = value;
    });
    const picked = form.querySelector("[name=paymentMethod]:checked");
    const data = { at: Date.now(), fields };
    if (picked && picked.value) data.paymentMethod = picked.value;
    localStorage.setItem(CHECKOUT_DRAFT_KEY, JSON.stringify(data));
  } catch (e) { /* private mode / quota: the form still works */ }
}

function restoreCheckoutDraft(form) {
  const box = readCheckoutDraft();
  if (!form || !box) return false;
  let restored = false;
  CHECKOUT_DRAFT_FIELDS.forEach((name) => {
    const el = checkoutFieldInput(form, name);
    const value = box.fields ? box.fields[name] : undefined;
    if (!el || value == null || value === "") return;
    // Never overwrite a value the page already knows (an account email, a
    // server-painted zone list) - the draft only fills blanks.
    if (String(el.value || "").trim()) return;
    el.value = String(value);
    restored = true;
  });
  if (box.paymentMethod) {
    const radio = form.querySelector(`[name=paymentMethod][value="${box.paymentMethod}"]`);
    if (radio && !radio.checked) { radio.checked = true; restored = true; }
  }
  return restored;
}

function clearCheckoutDraft() {
  try { localStorage.removeItem(CHECKOUT_DRAFT_KEY); } catch (e) {}
  try { sessionStorage.removeItem(CHECKOUT_DRAFT_KEY); } catch (e) {}
}

function renderCheckout() {
  const form = document.querySelector("[data-checkout]");
  const empty = document.querySelector("[data-empty]");
  const instruction = document.querySelector("[data-form-instruction]");
  if (!form) return;
  // Keep the submit event available for our accessible, field-by-field error
  // summary. Without this, native validation stops the event before we can
  // explain which of a long form's fields needs attention.
  form.noValidate = true;
  if (form.dataset.done === "1") return;

  const items = JA.cartDetailed();
  if (!items.length) {
    if (empty) empty.hidden = false;
    if (instruction) instruction.hidden = true;
    form.hidden = true;
    if (form.dataset.emptyRedirecting !== "1") {
      form.dataset.emptyRedirecting = "1";
      rememberEmptyCartCheckout();
    }
    return;
  }
  if (empty) empty.hidden = true;
  if (instruction) instruction.hidden = false;
  form.hidden = false;

  if (form.dataset.paymentInitialized !== "1") {
    const country = String(form.querySelector("[name=country]")?.value || "");
    // Payment method is a separate shopper choice, not an alias for the
    // storefront currency. Pick a language-friendly initial method (with
    // Togo's distinct provider taking precedence for a Togo checkout); never
    // let a late currency restore overwrite the locale default.
    const language = window.I18N && typeof I18N.lang === "function"
      ? String(I18N.lang()).toLowerCase() : "en";
    const initialMethod = /togo/i.test(country)
      ? "togo_cfa"
      : (language === "fr" ? "benin_cfa" : "naira");
    const initialRadio = form.querySelector(`[name=paymentMethod][value="${initialMethod}"]`);
    if (initialRadio) initialRadio.checked = true;
    form.dataset.paymentInitialized = "1";
  }

  // Draft first (an accidental refresh must not lose the typed address),
  // then the signed-in email may fill a still-empty field.
  const draftRestored = restoreCheckoutDraft(form);
  paintCheckoutTotals(form);
  const me = JA.customer && JA.customer();
  if (me?.email && form.querySelector("[name=email]") && !form.querySelector("[name=email]").value) {
    form.querySelector("[name=email]").value = me.email;
  }

  if (form.dataset.bound) return;
  form.dataset.bound = "1";
  // Remove a field's old error as soon as the customer starts fixing it. A
  // submit still runs the complete validation pass, including all fields.
  let captureTimer = null;
  const scheduleCartCapture = () => {
    window.clearTimeout(captureTimer);
    captureTimer = window.setTimeout(() => captureCheckoutCart(form), 500);
  };
  const scheduleDraftSave = () => {
    window.clearTimeout(form.__jaDraftTimer);
    form.__jaDraftTimer = window.setTimeout(() => saveCheckoutDraft(form), 250);
  };
  form.querySelectorAll("[required]").forEach((control) => {
    ["input", "change"].forEach((eventName) => {
      control.addEventListener(eventName, () => {
        clearCheckoutFieldError(form, control.name);
        if (control.name !== "proof") { scheduleCartCapture(); scheduleDraftSave(); }
      });
    });
  });
  // Optional fields (the order note) and the payment radios persist too.
  ["note", "zone", "country"].forEach((name) => {
    const el = checkoutFieldInput(form, name);
    if (el) ["input", "change"].forEach((eventName) => el.addEventListener(eventName, scheduleDraftSave));
  });
  form.querySelectorAll("[name=paymentMethod]").forEach((radio) => {
    radio.addEventListener("change", scheduleDraftSave);
  });
  if (draftRestored) scheduleCartCapture();
  // Capture any prefilled/account email, and refresh the inactivity clock as
  // the guest edits the checkout. No account creation or password is needed.
  scheduleCartCapture();
  // ---- Delivery zones come from the server ----
  // The list used to be hardcoded in checkout.html and then regex-filtered
  // here, guessing which options counted as "pickup". The zone table is now
  // admin-editable and served by GET /api/site, and the server rejects any
  // zone it does not know - so the options are built from the data and no
  // client-side guessing is left.
  try { paintDeliveryZones(form); } catch (e) {}
  try { paintMinOrderNotices(); } catch (e) {}
  document.addEventListener("ja:lang", () => { try { paintMinOrderNotices(); } catch (e) {} });
  try { JA.track("checkout_start", { page: "checkout" }); } catch (e) {}
  // Meta InitiateCheckout: server-side + pixel, one shared event id.
  try {
    if (window.JA_META && JA.cartDetailed) {
      const method = checkoutPaymentMethod(form);
      const cur = method === "naira" ? "NGN" : "CFA";
      const lines = JA.cartDetailed(cur).map((i) => ({
        id: i.product.id, qty: i.qty, price: i.payUnit,
      }));
      window.JA_META.initiateCheckout(lines, { currency: cur });
    }
  } catch (e) {}

  // ---- Shipping note dynamic from Admin Settings ----
  try {
    const site = (JA.getSiteConfig && JA.getSiteConfig()) || {};
    const s = JA.settings();
    const shipNote = site.shippingNote || s.shippingNote || "";
    let noteEl = document.querySelector("[data-shipping-note]");
    if (!noteEl) {
      // Create dynamic note element after totals or before proof
      const anchor = form.querySelector("[data-ck-lines]")?.closest("table") || form.querySelector("[data-bank-cfa]") || form;
      noteEl = document.createElement("div");
      noteEl.className = "ck-ship-note-dynamic";
      noteEl.setAttribute("data-shipping-note", "");
      if (anchor && anchor.parentElement) {
        anchor.parentElement.insertBefore(noteEl, anchor.nextSibling);
      } else {
        form.prepend(noteEl);
      }
    }
    if (shipNote) {
      noteEl.textContent = shipNote;
      noteEl.hidden = false;
    } else {
      noteEl.hidden = true;
    }
    // Listen for site updates
    document.addEventListener("ja:site", (ev) => {
      const sd = ev.detail || {};
      if (sd.shippingNote) {
        const el = document.querySelector("[data-shipping-note]");
        if (el) { el.textContent = sd.shippingNote; el.hidden = false; }
      }
      // The bank details and the zone list live in that same site row. When
      // it lands (or the owner changes it) the checkout must repaint, or the
      // customer keeps reading the details from the previous load.
      try { paintDeliveryZones(form); } catch (e) {}
      try { paintCheckoutTotals(form); } catch (e) {}
      try { paintMinOrderNotices(); } catch (e) {}
    });
  } catch (e) {}

  // ---- Delivery fares stay SILENT and in the shopper's active currency ----
  // The old Benin/Togo delivery confirm() currency popup was removed on
  // purpose (owner request 2026-09-27): picking a zone or a country must
  // never interrupt the checkout. The zone list still labels each fare range
  // (paintDeliveryZones) and the order totals repaint in the currency the
  // shopper already has active (paintCheckoutTotals) - no dialog, no forced
  // switch.
  const countryField = form.querySelector("[name=country]");
  if (countryField) {
    // Remember the checkout country so the order-completed page can route its
    // single WhatsApp action correctly. The old two-button chooser was removed
    // from the form to keep checkout focused.
    try { if (JA.waRegionFor(countryField.value)) JA.setWaCountry(countryField.value); } catch (e) {}
    countryField.addEventListener("change", (e) => {
      try { JA.setWaCountry(e.target.value); } catch (err) {}
    });
  }

  form.addEventListener("change", (e) => {
    if (e.target.name === "paymentMethod") {
      form.dataset.paymentTouched = "1";
    } else if (e.target.name === "country" && form.dataset.paymentTouched !== "1") {
      const country = String(e.target.value || "");
      const nextMethod = /togo/i.test(country) ? "togo_cfa"
        : /benin/i.test(country) ? "benin_cfa"
          : /nigeria/i.test(country) ? "naira"
            : (JA.currency() === "NGN" ? "naira" : "benin_cfa");
      const nextRadio = form.querySelector(`[name=paymentMethod][value="${nextMethod}"]`);
      if (nextRadio) nextRadio.checked = true;
    }
    paintCheckoutTotals(form);
  });

  // ---- referral / promo code (server-validated, discount shown at once) ----
  const promoInput = document.querySelector("[data-ck-promo-input]");
  const promoBtn = document.querySelector("[data-ck-promo-apply]");
  const promoMsg = document.querySelector("[data-ck-promo-msg]");
  const setPromoMsg = (text, good) => {
    if (!promoMsg) return;
    promoMsg.hidden = !text;
    promoMsg.textContent = text || "";
    promoMsg.classList.toggle("is-good", !!good);
    promoMsg.classList.toggle("is-bad", !!text && !good);
  };
  promoBtn?.addEventListener("click", () => {
    const code = String(promoInput?.value || "").trim().toUpperCase();
    if (!code) {
      ckPromo = null;
      setPromoMsg("", true);
      paintCheckoutTotals(form);
      return;
    }
    promoBtn.disabled = true;
    const req = window.JA_NET
      ? JA_NET.api("api/promo/check", { method: "POST", json: { code } })
      : fetch("api/promo/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) })
        .then((r) => r.json().then((d) => (r.ok ? d : Promise.reject(d))));
    req.then((d) => {
      if (d && d.ok) {
        ckPromo = { code: d.code, percent: d.percent, kind: d.kind };
        setPromoMsg(t("ck.promoOk", { p: d.percent }), true);
      } else {
        ckPromo = null;
        setPromoMsg(t("ck.promoBad"), false);
      }
    }).catch(() => {
      ckPromo = null;
      setPromoMsg(t("ck.promoBad"), false);
    }).finally(() => {
      promoBtn.disabled = false;
      paintCheckoutTotals(form);
    });
  });
  promoInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); promoBtn?.click(); }
  });
  // When the owner has switched BOTH the referral programme AND promotions
  // off (Admin -> Marketing), no code of any kind can be accepted - so the
  // Referral / Promo field must not keep offering an input that can only
  // ever answer "not recognised". Hidden, cleared, and any earlier code
  // dropped from the totals. Re-evaluated when the live site row lands.
  const paintPromoGate = () => {
    const box = document.querySelector("[data-ck-promo]");
    if (!box) return;
    const refOn = !JA.referralEnabled || JA.referralEnabled();
    const promoOn = !JA.promosEnabled || JA.promosEnabled();
    const usable = refOn || promoOn;
    box.hidden = !usable;
    if (!usable && ckPromo) {
      ckPromo = null;
      try { promoInput.value = ""; } catch (e) {}
      setPromoMsg("", true);
      paintCheckoutTotals(form);
    }
  };
  paintPromoGate();
  document.addEventListener("ja:site", paintPromoGate);

  const shot = form.querySelector("[name=proof]");
  const preview = form.querySelector("[data-proof-preview]");
  let proofJob = null;            // the compression still running, if any
  let proofFailed = false;
  let proofFile = null;           // a PDF (or any non-image) travels as-is
  const isPdf = (f) => /pdf/i.test(f?.type || "")
    || /\.(pdf|doc|docx)$/i.test(f?.name || "") || /word|msword|document|pdf/i.test(f?.type || "");

  shot?.addEventListener("change", () => {
    const file = shot.files?.[0];
    if (!file) return;
    proofFailed = false;
    proofFile = null;
    delete form.dataset.proof;

    // A PDF cannot be drawn on a canvas, and shrinking it would mean the shop
    // no longer holds the customer's real receipt - send it untouched.
    if (isPdf(file)) {
      if (file.size > 24 * 1024 * 1024) {
        proofFailed = true;
        showProofUploadFailure(form, RECEIPT_UPLOAD_FAILED_MESSAGE);
        return;
      }
      proofFile = file;
      proofJob = Promise.resolve(file);
      if (preview) {
        preview.hidden = true;
        const box = form.querySelector("[data-proof-pdf]");
        if (box) {
          box.hidden = false;
          box.innerHTML = `<iframe class="proof-frame" src="${URL.createObjectURL(file)}"
            title="Your payment receipt"></iframe>`;
        }
      }
      return;
    }
    if (preview) {
      const box = form.querySelector("[data-proof-pdf]");
      if (box) { box.hidden = true; box.innerHTML = ""; }
    }
    proofJob = compressImage(file).then((data) => {
      if (preview) {
        preview.src = data;
        preview.hidden = false;
      }
      form.dataset.proof = data;
      return data;
    }).catch(() => {
      proofFailed = true;         // a camera photo can be huge - wait for it
      showProofUploadFailure(form, RECEIPT_UPLOAD_FAILED_MESSAGE);
      return null;
    });
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = form.querySelector(".ck-place");
    const resetButton = () => {
      if (btn) {
        btn.disabled = false;
        btn.classList.remove("is-loading");
        btn.textContent = t("ck.place");
      }
    };
    const setButtonLoading = (msgKey, fallback) => {
      if (btn) {
        btn.disabled = true;
        btn.classList.add("is-loading");
        btn.innerHTML = `<span class="ck-spinner" aria-hidden="true"></span> ${JA.escape(t(msgKey) || fallback)}`;
      }
    };

    const data = Object.fromEntries(new FormData(form).entries());
    const paymentMethod = checkoutPaymentMethod(form);
    const cur = checkoutCurrency(form);
    const liveItems = JA.cartDetailed(cur);
    if (!liveItems.length) {
      const empty = document.querySelector("[data-empty]");
      if (empty) empty.hidden = false;
      form.hidden = true;
      rememberEmptyCartCheckout();
      return;
    }
    const validation = validateCheckoutForm(form, {
      // A selected file is enough to pass this first check. Compression of a
      // camera photo can still be running and is awaited below.
      proofReady: !!(form.dataset.proof || proofFile || form.querySelector("[name=proof]")?.files?.length),
    });
    if (!validation.ok) {
      resetButton();
      return;
    }
    // Give checkout the same exact inventory boundary as the product selector
    // and cart. The server rechecks against live stock during reservation, so
    // this is only an early inline guard; the server remains authoritative.
    const stockProblems = JA.stockProblems ? JA.stockProblems() : [];
    if (stockProblems.length) {
      const stockMessage = JA.stockProblemLine
        ? JA.stockProblemLine(stockProblems)
        : (Number(stockProblems[0].available) > 0
          ? stockCopy("The requested quantity is not available")
          : t("cart.oos"));
      try {
        let warn = form.querySelector("[data-ck-stock-warn]");
        if (!warn) {
          warn = document.createElement("div");
          warn.setAttribute("data-ck-stock-warn", "");
          warn.className = "stock-warn";
          form.insertBefore(warn, form.querySelector(".ck-place")?.parentElement || form.firstChild);
        }
        warn.textContent = stockMessage;
        warn.hidden = false;
      } catch (e) {}
      JA.toast(stockMessage);
      resetButton();
      return;
    }
    try {
      const warn = form.querySelector("[data-ck-stock-warn]");
      if (warn) warn.hidden = true;
    } catch (e) {}
    // Benin & Togo deliveries: the minimum order is an ADMIN SETTING
    // (Admin -> Marketing, growth setting minOrderCfa, served on /api/site).
    // It used to be hardcoded at 5,000 CFA / 12,000 naira; now the guard
    // reads the live value, and a saved 0 switches the rule OFF (no guard,
    // the server skips it the same way). Runs before any proof handling /
    // queueing so an under-minimum order is never saved locally or sent.
    const zoneStr = String(data.zone || "");
    const countryStr = String(data.country || "");
    const isBeninTogo = /benin|togo|cotonou|calavi|porto|lom[ée]|lome/i.test(zoneStr) || /benin|togo/i.test(countryStr);
    const { minOrderCfa, minOrderNgn, fr: _fr, grp: _grp } = minOrderFigures();
    const minOrderMsg = (cur_) => {
      // Always built from the live figure - even when it happens to equal
      // the original 5,000/12,000 default. A special-cased static phrase
      // here used to silently diverge in wording (and drop the Naira
      // equivalent / Togo) the moment anything about the live copy changed.
      // One currency at a time: quote only the figure the shopper is paying
      // in, built from the live admin setting on both sides.
      if (cur_ === "CFA") {
        return _fr
          ? `Bénin & Togo : commande minimum ${_grp(minOrderCfa)} CFA. Ajoutez quelques articles de plus.`
          : `Benin & Togo: minimum order ${_grp(minOrderCfa)} CFA. Please add more items.`;
      }
      return _fr
        ? `Bénin & Togo : commande minimum ${_grp(minOrderNgn)} nairas. Ajoutez quelques articles de plus.`
        : `Benin & Togo: minimum order ${_grp(minOrderNgn)} naira. Please add more items.`;
    };
    const showMinWarn = (cur_) => {
      const msg = minOrderMsg(cur_);
      JA.toast(msg);
      try {
        let warn = document.querySelector("[data-ck-min-warn]");
        if (!warn) {
          warn = document.createElement("div");
          warn.setAttribute("data-ck-min-warn", "");
          warn.style.cssText = "margin:10px 0;padding:10px 12px;background:#fff3cd;border:1px solid #ffc107;border-radius:8px;color:#664d03;font-size:13px;";
          form.insertBefore(warn, form.querySelector(".ck-place")?.parentElement || form.firstChild);
        }
        warn.textContent = msg;
        warn.hidden = false;
      } catch (e) {}
      resetButton();
      shot?.focus?.();
    };
    const totalNow = JA.cartTotal(cur);
    if (isBeninTogo && minOrderCfa > 0) {
      if (cur === "CFA" && totalNow < minOrderCfa) { showMinWarn("CFA"); return; }
      if (cur === "NGN" && totalNow < minOrderNgn) { showMinWarn("NGN"); return; }
      try {
        const warn = document.querySelector("[data-ck-min-warn]");
        if (warn) warn.hidden = true;
      } catch (e) {}
    }
    // A big phone photo can still be compressing when the customer taps
    // "Place order". Wait for it instead of refusing the order.
    if (!form.dataset.proof && proofJob) {
      setButtonLoading("ck.preparing", "Preparing your photo…");
      await proofJob.catch(() => null);
    }
    if (!form.dataset.proof && !proofFile) {
      resetButton();
      if (proofFailed) showProofUploadFailure(form, RECEIPT_UPLOAD_FAILED_MESSAGE);
      else {
        const msg = t("toast.needShot");
        JA.toast(msg);
        showCheckoutFieldError(form, "proof", msg);
        shot?.focus();
      }
      return;
    }
    setButtonLoading("ck.placing", "Placing your order…");
    const clean = (v) => String(v || "").replace(/[<>]/g, "").trim().slice(0, 400);
    const fullName = [clean(data.firstName), clean(data.lastName)].filter(Boolean).join(" ") || clean(data.name);
    const proofBlob = proofFile
      || ((JA.dataUrlToBlob && form.dataset.proof) ? JA.dataUrlToBlob(form.dataset.proof) : null);
    const subNow = JA.cartTotal(cur);
    const discNow = ckCeiledDiscount(subNow, cur);
    const order = JA.saveOrder({
      id: JA.nextOrderId(),
      proofBlob: proofBlob || undefined,
      at: new Date().toISOString(),
      status: "pending",
      promoCode: ckPromo ? ckPromo.code : "",
      customer: {
        name: fullName,
        firstName: clean(data.firstName),
        lastName: clean(data.lastName),
        phone: clean(data.phone),
        email: clean(data.email),
        city: clean(data.city),
        zone: clean(data.zone),
        country: clean(data.country),
        address: clean(data.address),
        note: clean(data.note),
      },
      currency: cur,
      paymentMethod,
      payment: paymentMethodLabel(paymentMethod),
      total: subNow - discNow,
      proof: form.dataset.proof || "",
      items: liveItems.map((i) => ({
        id: i.id,
        name: i.product.name,
        qty: i.qty,
        color: i.color,
        note: String(i.note || "").trim().slice(0, 300),
        price: JA.bulkUnit(i.product, JA.cartQtyFor(i.id), cur, i.color),
        // The line's photo, so the receipt the customer sees immediately has
        // its thumbnail; the server re-resolves the same field from the live
        // catalogue when the order is stored.
        image: i.product.image || "",
      })),
    });
    // A completed checkout must close the captured cart before the twenty-minute
    // reminder job gets a chance to consider it.
    closeCapturedCheckoutCart();

    // Restore the instant checkout experience: the locally saved order is
    // painted as soon as the shopper taps Place order. Keep this document alive
    // while the server request continues in the background so a page navigation
    // cannot abort a receipt upload. The address bar still becomes the dedicated
    // completion URL, and refreshing it loads order-complete.html normally.
    const submission = order.submission;
    const finishOrder = () => {
      clearCheckoutDraft();
      JA.clearCart();
      ckPromo = null;
      form.dataset.done = "1";
      const target = "order-complete.html?order=" + encodeURIComponent(order.id);
      try { window.history.replaceState({ orderId: order.id }, "", target); } catch (e) {}
      paintOrderCompleteChrome();
      showOrderDone(order);
      bindOrderDoneCopy();
      window.scrollTo({ top: 0, behavior: "smooth" });
    };
    // A definitive server rejection (409 out of stock, 400 validation) must
    // never look like a completed order: the cart stays, the shopper is told
    // exactly what the server said, and the Place order button comes back.
    const rejectOrder = (err) => {
      const data = (err && err.data) || {};
      const isReceiptError = data.code === "receipt_upload_failed" || data.field === "proof" || /receipt upload failed/i.test(String((err && err.message) || ""));
      const msg = isReceiptError ? RECEIPT_UPLOAD_FAILED_MESSAGE : ((err && err.message) || "Your order could not be placed. Please try again.");
      try { JA.updateOrder(order.id, { failed: true, error: String(msg).slice(0, 300) }); } catch (e) {}
      if (isReceiptError) showProofUploadFailure(form, msg);
      else JA.toast(msg);
      try {
        let warn = document.querySelector("[data-ck-order-error]");
        if (!warn) {
          warn = document.createElement("div");
          warn.setAttribute("data-ck-order-error", "");
          warn.className = "stock-warn";
          form.insertBefore(warn, form.querySelector(".ck-place")?.parentElement || form.firstChild);
        }
        warn.textContent = msg;
        warn.hidden = false;
      } catch (e) {}
      resetButton();
    };
    if (submission && typeof submission.then === "function") {
      submission.then((result) => {
        if (result && result.queued) {
          try { JA.updateOrder(order.id, { queued: true }); } catch (e) {}
          const queuedTarget = "order-complete.html?order=" + encodeURIComponent(order.id) + "&queued=1";
          try { window.history.replaceState({ orderId: order.id }, "", queuedTarget); } catch (e) {}
          paintQueuedOrderNote(result.persisted === true);
        }
        finishOrder();
      }).catch((err) => {
        // Only definitive rejections reach here: a network failure is queued
        // by JA_NET and resolves as {queued: true} above, so this is the
        // server saying NO (out of stock, validation, ...). Show it.
        rejectOrder(err);
      });
      return;
    }

    finishOrder();
  });
}

function paintOrderCompleteChrome() {
  document.body.dataset.page = "order-complete";
  const steps = document.querySelector(".ck-steps");
  if (steps) {
    steps.innerHTML = `
      <li><a href="cart.html">${t("cart.stepCart")}</a></li>
      <li><a href="checkout.html">${t("cart.stepCheck")}</a></li>
      <li class="is-on">${t("ck.doneKicker")}</li>`;
  }
  const heading = document.querySelector(".ck-hero h1");
  if (heading) heading.textContent = t("ck.completedTitle");
}

function paintQueuedOrderNote(persisted) {
  const root = document.querySelector("[data-checkout-root]");
  if (!root || root.querySelector("[data-order-queued]")) return;
  const note = document.createElement("p");
  note.className = "ck-queued";
  note.setAttribute("data-order-queued", "");
  note.setAttribute("role", "status");
  note.textContent = t(persisted ? "ck.queuedSaved" : "ck.queuedWaiting");
  root.insertBefore(note, root.firstChild);
}

function bindOrderDoneCopy() {
  document.querySelector("[data-copy-id]")?.addEventListener("click", (ev) => {
    const id = ev.currentTarget.getAttribute("data-copy-id");
    navigator.clipboard?.writeText(id).then(() => JA.toast(t("toast.orderIdCopied", { id })));
  });
}

async function renderOrderComplete() {
  const root = document.querySelector("[data-checkout-root]");
  if (!root) return;
  const params = new URLSearchParams(location.search);
  const id = String(params.get("order") || "").trim().toUpperCase();
  let order = id && JA.getOrder ? JA.getOrder(id) : null;
  // The accepted order normally comes from localStorage. If storage was full,
  // disabled, or cleared between checkout and this page, recover the canonical
  // server copy by order ID rather than showing a false completion failure.
  if (!order && id && window.JA_NET) {
    try {
      const response = await window.JA_NET.api("api/orders/" + encodeURIComponent(id));
      order = response && response.order;
    } catch (e) {}
  }
  if (!order) {
    root.innerHTML = `<div class="order-done">
      <h2 class="serif-title">${t("ck.completedTitle")}</h2>
      <p>${t("ck.orderMissing")}</p>
      <a class="btn" href="shop.html">${t("ck.return")}</a>
    </div>`;
    return;
  }
  showOrderDone(order);
  if (params.get("queued") === "1" || order.queued) paintQueuedOrderNote(true);
  bindOrderDoneCopy();
  window.scrollTo({ top: 0, behavior: "auto" });
}

function renderWishlist() {
  const box = document.querySelector("[data-wish-grid]");
  if (!box) return;
  const items = JA.wishDetailed();
  if (!items.length) {
    box.innerHTML = `<div class="empty splend-empty">
      <p>${t("wish.empty")}</p>
      <p>${t("wish.add")}</p>
      <a class="btn" href="shop.html">${t("wish.shop")}</a>
    </div>`;
    return;
  }
  box.innerHTML = `<div class="product-grid">${items.map(JA.cardHTML).join("")}</div>`;
}

function accountApi(path, opts) {
  opts = opts || {};
  const req = window.JA_NET
    ? JA_NET.api("/api/account/" + path, opts)
    : fetch("/api/account/" + path, {
        method: opts.method || "GET",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: opts.json ? JSON.stringify(opts.json) : undefined,
      }).then((r) => r.json().then((d) => {
        if (!r.ok) { const e = new Error((d && d.error) || "HTTP " + r.status); e.data = d; throw e; }
        return d;
      }));
  return req;
}

function accountMsg(el, text, bad) {
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || "";
  el.classList.toggle("is-bad", !!bad);
  el.classList.toggle("is-good", !!text && !bad);
}

function paintAccountGuest(root, notice) {
  root.innerHTML = `
    <div class="acct-grid">
      ${notice ? `<p class="acct-msg is-good">${JA.escape(notice)}</p>` : ""}
      <form class="acct-card" data-account-login>
        <h2>${t("account.login")}</h2>
        <p class="acct-lead">${t("account.lead")}</p>
        <div class="field"><label>${t("account.email")}</label><input name="email" type="email" required autocomplete="email" /></div>
        <div class="field"><label>${t("account.password")}</label><input name="password" type="password" required autocomplete="current-password" /></div>
        <p class="acct-msg" data-login-msg hidden></p>
        <button class="btn" type="submit">${t("account.login")}</button>
      </form>
      <form class="acct-card" data-account-register>
        <h2>${t("account.register")}</h2>
        <p class="acct-lead">${t("account.registerLead")}</p>
        <div class="field"><label>${t("account.name")}</label><input name="name" autocomplete="name" /></div>
        <div class="field"><label>${t("account.email")}</label><input name="email" type="email" required autocomplete="email" /></div>
        <div class="field"><label>${t("account.password")}</label><input name="password" type="password" required autocomplete="new-password" /></div>
        <p class="acct-hint">${t("account.pwHint")}</p>
        <p class="acct-msg" data-reg-msg hidden></p>
        <button class="btn" type="submit">${t("account.register")}</button>
      </form>
    </div>
    <p class="acct-guest">${t("account.guestOk")}</p>`;
  const loginForm = root.querySelector("[data-account-login]");
  loginForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const msg = root.querySelector("[data-login-msg]");
    accountApi("login", { method: "POST", json: { email: fd.get("email"), password: fd.get("password") } })
      .then((d) => { if (d && d.ok) renderAccount(); else accountMsg(msg, (d && d.error) || t("account.badLogin"), true); })
      .catch((err) => accountMsg(msg, (err && err.data && err.data.error) || err.message || t("account.badLogin"), true));
  });
  root.querySelector("[data-account-register]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const msg = root.querySelector("[data-reg-msg]");
    accountApi("register", { method: "POST", json: { name: fd.get("name"), email: fd.get("email"), password: fd.get("password") } })
      .then((d) => { if (d && d.ok) renderAccount(); else accountMsg(msg, (d && d.error) || t("account.badRegister"), true); })
      .catch((err) => accountMsg(msg, (err && err.data && err.data.error) || err.message || t("account.badRegister"), true));
  });
}

function orderStatusKey(status) {
  if (status === "confirmed") return "order.confirmed";
  if (status === "declined") return "order.declined";
  return "order.pending";
}

function paintAccountHome(root, me, orders) {
  const list = Array.isArray(orders) ? orders : [];
  root.innerHTML = `
    <p class="ck-confirm-note">${t("account.hello", { email: me.email })}</p>
    <p class="acct-actions">
      <button type="button" class="btn btn-line" data-account-out>${t("account.logout")}</button>
      <a class="btn btn-line" data-wa-inquiry data-wa-country="${JA.waRegionFor(me.country) || "benin"}" href="${JA.waInquiryUrl(me.country || "benin")}" target="_blank" rel="noopener">${t("footer.contactUs")}</a>
    </p>
    <div class="acct-grid">
      <form class="acct-card" data-account-profile>
        <h2>${t("account.profile")}</h2>
        <div class="field"><label>${t("account.name")}</label><input name="name" value="${JA.escape(me.name || "")}" autocomplete="name" /></div>
        <div class="field"><label>${t("account.email")}</label><input name="email" type="email" required value="${JA.escape(me.email || "")}" autocomplete="email" /></div>
        <div class="field"><label>${t("ck.phone")}</label><input name="phone" value="${JA.escape(me.phone || "")}" autocomplete="tel" /></div>
        <div class="field"><label>${t("ck.country")}</label><input name="country" value="${JA.escape(me.country || "")}" /></div>
        <div class="field"><label>${t("ck.city")}</label><input name="city" value="${JA.escape(me.city || "")}" /></div>
        <div class="field"><label>${t("ck.street")}</label><input name="delivery_address" value="${JA.escape(me.delivery_address || "")}" /></div>
        <div class="field"><label>${t("account.currency")}</label><select name="preferred_currency"><option value="NGN" ${me.preferred_currency === "NGN" ? "selected" : ""}>NGN</option><option value="CFA" ${me.preferred_currency === "CFA" ? "selected" : ""}>CFA</option></select></div>
        <p class="acct-msg" data-profile-msg hidden></p>
        <button class="btn" type="submit">${t("account.saveProfile")}</button>
      </form>
      <form class="acct-card" data-account-password>
        <h2>${t("account.changePassword")}</h2>
        <div class="field"><label>${t("account.currentPassword")}</label><input name="currentPassword" type="password" required autocomplete="current-password" /></div>
        <div class="field"><label>${t("account.newPassword")}</label><input name="newPassword" type="password" required autocomplete="new-password" /></div>
        <p class="acct-hint">${t("account.pwHint")}</p>
        <p class="acct-msg" data-pw-msg hidden></p>
        <button class="btn" type="submit">${t("account.savePassword")}</button>
      </form>
    </div>
    <section class="acct-orders">
      <h2 class="serif-title" style="font-size:22px;margin-bottom:14px">${t("account.orders")}</h2>
      ${list.length ? list.slice(0, 40).map((o) => `
        <article class="order-card">
          <div class="order-card-top">
            <strong>${JA.escape(o.id)}</strong>
            <span class="status-pill ${o.status || "pending"}">${t(orderStatusKey(o.status))}</span>
          </div>
          <p>${JA.money(o.total, o.currency)}</p>
          <p style="font-size:12px;color:var(--muted)">${o.at ? new Date(o.at).toLocaleString() : ""}</p>
          ${(o.items || []).length ? `<p class="acct-items">${(o.items || []).map((i) => JA.escape((i.qty || 1) + "× " + (i.name || ""))).join(" · ")}</p>` : ""}
          ${o.customer_notice && o.customer_notice.message ? `<p class="acct-order-notice" role="status">${JA.escape(o.customer_notice.message)}</p>` : ""}
        </article>`).join("") : `<p class="empty">${t("account.empty")}</p>`}
    </section>`;
  root.querySelector("[data-account-out]")?.addEventListener("click", () => {
    accountApi("logout", { method: "POST" }).catch(() => {}).finally(() => {
      try { JA.logoutCustomer && JA.logoutCustomer(); } catch (e) {}
      renderAccount();
    });
  });
  root.querySelector("[data-account-profile]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const msg = root.querySelector("[data-profile-msg]");
    accountApi("profile", { method: "PATCH", json: {
      name: fd.get("name"), email: fd.get("email"), phone: fd.get("phone"),
      country: fd.get("country"), city: fd.get("city"), delivery_address: fd.get("delivery_address"),
      preferred_currency: fd.get("preferred_currency"),
    } }).then((d) => {
      // Rehydrate the WHOLE account view from the server, not just the
      // fields this form owns: the old flow left every other rendered
      // value (and any other admin-normalized field) stale on screen
      // until the next full page load.
      return Promise.resolve(renderAccount()).then(() => {
        const freshMsg = root.querySelector("[data-profile-msg]") || msg;
        accountMsg(freshMsg, t("account.saved"), false);
      });
    })
      .catch((err) => accountMsg(msg, (err && err.data && err.data.error) || err.message, true));
  });
  root.querySelector("[data-account-password]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const msg = root.querySelector("[data-pw-msg]");
    accountApi("password", { method: "POST", json: {
      currentPassword: fd.get("currentPassword"), newPassword: fd.get("newPassword"),
    } }).then(() => { accountMsg(msg, t("account.pwSaved"), false); e.target.reset(); })
      .catch((err) => accountMsg(msg, (err && err.data && err.data.error) || err.message, true));
  });
}

function renderAccount() {
  const root = document.querySelector("[data-account-root]");
  if (!root) return;
  const path = (location.pathname || "").replace(/\/+$/, "") || "/";
  const q = new URLSearchParams(location.search);
  accountApi("session").then((d) => {
    const me = d && d.authenticated ? d.customer : null;
    if (!me) {
      paintAccountGuest(root);
      return;
    }
    return accountApi("orders").catch(() => ({ orders: [] })).then((ord) => {
      paintAccountHome(root, me, (ord && ord.orders) || []);
    });
  }).catch(() => paintAccountGuest(root));
}

/** The stock message a shopper reads, in their language.
 *
 * The catalogue and cart API may return legacy numeric stock errors. The
 * storefront redacts those counts at the customer-copy boundary and translates
 * the numberless status instead. Anything else passes through.
 */
function stockCopy(message) {
  const text = String(message == null ? "" : message).trim();
  if (!text) return "";
  // Translate only when a loaded engine really has the key. Without I18N (a
  // harness, or the engine not yet parsed) t() derives a label from the key
  // name - a legacy key would become "Only Left", which is worse than the
  // numberless sentence the storefront should show.
  const say = (key, vars) => {
    try {
      if (window.I18N && typeof window.I18N.t === "function") {
        const out = window.I18N.t(key, vars);
        if (out && out !== key) return out;
      }
    } catch (e) { /* fall through to the server's sentence */ }
    return "";
  };
  if (/^out of stock$/i.test(text)) return say("cart.oos") || text;
  if (/^only\s+\d+\s+items?\s+remaining\s+in\s+stock$/i.test(text)
      || /remaining\s+in\s+stock/i.test(text)) {
    return say("cart.quantityUnavailable") || "The requested quantity is not available";
  }
  return text;
}

function bindContactForm() {
  const form = document.querySelector("[data-contact-form]");
  if (!form || form.dataset.bound) return;
  form.dataset.bound = "1";
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    JA.toast(t("contact.whatsapp"));
  });
}

function watchReveal() {
  const io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (en.isIntersecting) {
        en.target.classList.add("in");
        io.unobserve(en.target);
      }
    });
  }, { threshold: 0.12, rootMargin: "0px 0px -40px 0px" });
  document.querySelectorAll(".reveal, .reveal-left, .reveal-right").forEach((el) => io.observe(el));
}

/** Warm a product's hero image before the shopper lands on its page. */
const _warmed = new Set();
function warmProduct(id) {
  if (!id || _warmed.has(id)) return;
  _warmed.add(id);
  try {
    const p = JA.product(id);
    if (!p) return;
    const gallery = (JA.galleryOf && JA.galleryOf(p)) || [p.image];
    const src = JA.asset(gallery[0] || p.image);
    if (!src) return;
    const img = new Image();
    img.decoding = "async";
    img.src = src;
  } catch (e) {}
}

/** Bind the prefetch to every product link, once per page. */
function installProductPrefetch() {
  if (document.documentElement.dataset.jaPrefetchBound) return;
  document.documentElement.dataset.jaPrefetchBound = "1";
  const idFrom = (el) => {
    const a = el && el.closest && el.closest('a[href*="product.html?"]');
    if (!a) return "";
    try {
      const params = new URL(a.getAttribute("href"), location.href).searchParams;
      return params.get("slug") || params.get("id") || params.get("sku") || "";
    } catch (e) { return ""; }
  };
  const warm = (e) => { const id = idFrom(e.target); if (id) warmProduct(id); };
  document.addEventListener("pointerdown", warm, { passive: true });
  document.addEventListener("touchstart", warm, { passive: true });
  document.addEventListener("mouseover", warm, { passive: true });
}

async function boot() {
  /* Boot used to await THREE network roundtrips (catalogue, categories,
   * site config) before a single pixel was drawn - on a slow mobile network
   * that is a blank screen for seconds, and tapping a product felt broken.
   *
   * Now: the cached catalogue paints immediately, and the three fetches run
   * CONCURRENTLY in the background, repainting when they land. The only
   * page that still waits is the checkout, whose bank details and delivery
   * zones must be correct before the form is usable - and even there the
   * wait is capped so a dead network can never hang the page.
   */
  const page = document.body.dataset.page;
  const needsSiteFirst = page === "checkout" || page === "order-complete";

  // Checkout payment choice is deliberately independent from the global
  // storefront currency toggle. All three payment methods remain available
  // in every language; renderCheckout derives NGN/CFA from the selected method.

  // The page shell (header, nav, footer, cart badges) is painted NOW, before
  // the catalogue roundtrip: it needs no product data, and leaving the whole
  // document blank while the API answers is what read as a "slow white
  // screen". The catalogue-dependent sections keep their skeleton (which the
  // inline critical CSS paints immediately) until the live rows land.
  try { JA.mountChrome(); } catch (e) { console.error(e); }

  const draw = () => {
    if (page === "home") renderHome();
    if (page === "categories") renderCategories();
    if (page === "shop") {
      renderShop();
      showEmptyCartShopNotice();
    }
    if (page === "deals") mountDealsCategoryPills();
    if (page === "bestsellers") renderBestSellersPage();
    if (page === "product") renderProduct();
    if (page === "home" || page === "shop") renderMostViewed();
    try { JA.startCardPlay && JA.startCardPlay(); } catch (e) {}
    if (page === "cart") renderCart();
    if (page === "checkout") renderCheckout();
    if (page === "order-complete") renderOrderComplete();
    if (page === "delivery") renderDeliveryPage();
    if (page === "wishlist") renderWishlist();
    if (page === "account") renderAccount();
    if (page === "contact") bindContactForm();
    if (window.I18N && typeof window.I18N.apply === "function") window.I18N.apply();
    watchReveal();
  };

  // Never paint cached catalogue rows or stock. A short skeleton is honest;
  // a stale in-stock card that disappears a second later is not.
  const catalogPages = new Set(["home", "shop", "categories", "product", "cart", "checkout", "wishlist", "bestsellers"]);
  let loading = null;
  if (catalogPages.has(page)) {
    loading = document.createElement("div");
    loading.className = "catalog-live-loading";
    loading.setAttribute("role", "status");
    loading.setAttribute("aria-live", "polite");
    loading.innerHTML = `<div class="catalog-skeleton-head"></div><div class="catalog-skeleton-grid">${"<i></i>".repeat(8)}</div><span>${t("shop.loadingLive")}</span>`;
    document.body.appendChild(loading);
  }

  let catalogReady = null;
  try {
    catalogReady = JA.ready;
    await catalogReady;
  } catch (e) {
    // The ordinary empty/error states below remain usable when offline.
  } finally {
    if (loading) loading.remove();
  }

  // The shell was mounted ONCE, before the catalogue roundtrip. It is
  // deliberately not rebuilt here: mountChrome() replaces the entire
  // header/footer DOM, and rebuilding it the instant the (prefetched)
  // catalogue landed swapped live nodes out from under real taps - and made
  // header geometry checks flaky in CI. Live banner, branding and social
  // repaints all arrive through the ja:site listener bound by that mount.

  // The owner's category table and the live site row (banner text, branding,
  // bank details, delivery zones, the editable Delivery page). Both are
  // started NOW, in parallel, and repaint the page when they resolve.
  const categoriesReady = (async () => {
    try { await JA.loadServerCategories(); } catch (e) {}
  })();

  const siteReady = (async () => {
    try {
      const r = await fetch("api/site", { cache: "no-store" });
      const d = r.ok ? await r.json() : null;
      const site = (d && d.site) || {};
      if (JA.applySiteConfig) JA.applySiteConfig(site);
      else if (JA.setBanner) JA.setBanner(site.convBanner || "", site.convBold || "");
    } catch (e) {}
  })();

  if (needsSiteFirst) {
    // Cap the wait: a dead network must degrade to the offline fallback,
    // never to a page that never finishes loading.
    const cap = new Promise((res) => setTimeout(res, 4000));
    await Promise.race([Promise.all([siteReady, categoriesReady]), cap]);
  }
  draw();
  // Instant product transitions: the moment a shopper touches (or hovers) a
  // product card we warm its hero image, so by the time product.html paints
  // the photo is already in the browser cache. Costs nothing when the tap
  // never happens - and needs no backend roundtrip at all, because the
  // catalogue the card came from already holds the image URL.
  installProductPrefetch();
  document.addEventListener("ja:rerender", draw);
  document.addEventListener("ja:homepage-featured", draw);
  document.addEventListener("ja:categories", draw);
  // A background catalogue refresh that actually changed something repaints
  // the page; an identical answer never causes a flicker.
  document.addEventListener("ja:catalog", draw);
  // The category table and the site row land after the first paint on every
  // page except the checkout: repaint once each, so the shopper sees the
  // instant render first and the live data a moment later.
  if (!needsSiteFirst) {
    categoriesReady.then(draw).catch(() => {});
    siteReady.then(draw).catch(() => {});
  }
  if (catalogReady) { catalogReady.then(() => {}).catch(() => {}); }
  let accountCaptureTimer = null;
  document.addEventListener("ja:cart", () => {
    if (page === "cart") draw();
    // Record the cart shortly after it settles, so leaving the shop without
    // checking out can still be reminded. Debounced so a burst of quantity
    // changes sends one capture, and skipped on the checkout page where the
    // form's own capture (with the typed email) owns the cart.
    if (page !== "checkout" && page !== "admin") {
      window.clearTimeout(accountCaptureTimer);
      accountCaptureTimer = window.setTimeout(() => {
        try { captureCartForAccount(); } catch (e) {}
      }, 1500);
    }
  });
  document.addEventListener("ja:wish", () => {
    if (page === "wishlist") draw();
  });
  document.querySelector("[data-sort]")?.addEventListener("change", (e) => {
    const url = new URL(location.href);
    if (e.target.value && e.target.value !== "newest") url.searchParams.set("sort", e.target.value);
    else url.searchParams.delete("sort");
    url.searchParams.delete("page");
    try { history.replaceState({}, "", url); } catch (err) {}
    renderShop();
  });
  document.querySelector("[data-shop-q]")?.addEventListener("input", renderShop);
  if (page === "shop") bindShopFilter();
}

document.addEventListener("DOMContentLoaded", boot);
