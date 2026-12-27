const $ = (s, r = document) => r.querySelector(s);

/* =======================================================================
 * CLIENT-SIDE IMAGE COMPRESSION (owner request 2026-09-27)
 *
 * Every photo the owner adds comes straight out of a phone camera: 3-6 MB
 * of 4000px pixels for a card the shop paints ~600px wide. Uploading that
 * over mobile data is slow, times out on a weak signal, and burns Storage
 * for pixels no shopper ever sees.
 *
 * So the browser resizes and re-encodes the picture BEFORE it is sent:
 *
 *   * the longest side is capped at PHOTO_MAX_DIMENSION (1200px) - never
 *     upscaled, so a small photo keeps its own size;
 *   * the result is re-encoded to WebP when the browser can encode it
 *     (every current Chrome / Safari / Firefox), JPEG otherwise, at
 *     PHOTO_QUALITY - typically 3-6 MB down to 150-350 KB;
 *   * EXIF orientation is applied while decoding, so a portrait photo from
 *     a phone is never stored sideways;
 *   * the ORIGINAL is kept whenever the squeeze cannot help: animations
 *     (GIF), vectors (SVG), files the canvas refuses to decode, and any
 *     re-encode that does not actually come out smaller.
 *
 * The server still runs storage.optimize_image_bytes() on what it receives
 * - this does not replace that, it stops the megabytes from ever leaving
 * the phone. The upload's 30 MB ceiling is checked AFTER the browser squeeze; the server
 * also optimizes photos if browser compression is unavailable.
 * ===================================================================== */
const PHOTO_MAX_DIMENSION = 1200;                 // px kept on the longest side
const PHOTO_QUALITY = 0.82;                       // WebP / JPEG encoder quality
const PHOTO_SKIP_BYTES = 180 * 1024;              // already small: sent as-is
const PHOTO_DECODE_MAX_BYTES = 40 * 1024 * 1024;  // refuse to decode beyond this
const PHOTO_KEEP_AS_IS = /^image\/(gif|svg\+xml)$/i;   // animation / vector
const PHOTO_NAME_RE = /\.(jpe?g|png|webp|avif|heic|heif|bmp)$/i;

let _canEncodeWebp = null;
/** Can this browser's canvas actually ENCODE WebP? (asked once) */
function canEncodeWebp() {
  if (_canEncodeWebp !== null) return _canEncodeWebp;
  try {
    const probe = document.createElement("canvas");
    probe.width = 1; probe.height = 1;
    _canEncodeWebp = probe.toDataURL("image/webp").indexOf("data:image/webp") === 0;
  } catch (e) { _canEncodeWebp = false; }
  return _canEncodeWebp;
}

/** A still photo the canvas may redraw (not a video, GIF, SVG or document). */
function isCompressibleImage(file) {
  const type = String((file && file.type) || "");
  const name = String((file && file.name) || "");
  if (PHOTO_KEEP_AS_IS.test(type) || /\.(gif|svg)$/i.test(name)) return false;
  if (/^image\//i.test(type)) return true;
  return PHOTO_NAME_RE.test(name);               // some phones send no type
}

/** "IMG_20260927_112233.HEIC" + "webp" -> "IMG_20260927_112233.webp" */
function withExtension(name, ext) {
  const base = String(name || "photo").split(/[\\/]/).pop().replace(/\.[^.]+$/, "").trim();
  return (base || "photo").slice(0, 60) + "." + ext;
}

// Persistent, accessible feedback next to the upload controls (not a transient toast).
function uploadErrorMessage(error, fallback) {
  const message = typeof error === "string" ? error : (error && error.message);
  if ((error && error.status === 413) || message === "HTTP 413") {
    return "That upload is too large. Photos can be up to 30 MB, videos 50 MB, and category documents 15 MB.";
  }
  return message || fallback;
}
function showUploadError(anchor, message) {
  if (!anchor || !anchor.parentNode) return;
  let banner = anchor.previousElementSibling;
  if (!banner || !banner.classList.contains("upload-error-banner")) {
    banner = document.createElement("div");
    banner.className = "upload-error-banner";
    banner.setAttribute("role", "alert");
    anchor.parentNode.insertBefore(banner, anchor);
  }
  banner.textContent = message;
  banner.hidden = !message;
}

function readableBytes(n) {
  const size = Number(n) || 0;
  if (size >= 1048576) return (size / 1048576).toFixed(1) + " MB";
  return Math.max(1, Math.round(size / 1024)) + " KB";
}

/** Decode a file to something drawImage() accepts, honouring EXIF rotation.
 *  createImageBitmap is the fast path (off the main thread, and the only
 *  API that applies the camera's orientation for us); FileReader + <img> is
 *  the fallback for engines without it. */
function decodeImageFile(file) {
  return new Promise((resolve, reject) => {
    const viaReader = () => {
      if (typeof FileReader !== "function") { reject(new Error("no image decoder")); return; }
      const r = new FileReader();
      r.onerror = () => reject(new Error("could not read the file"));
      r.onload = () => {
        const img = new Image();
        img.onload = () => resolve({
          source: img,
          width: img.naturalWidth || img.width,
          height: img.naturalHeight || img.height,
          close: () => {},
        });
        img.onerror = () => reject(new Error("could not decode the image"));
        img.src = r.result;
      };
      r.readAsDataURL(file);
    };
    if (typeof createImageBitmap !== "function") { viaReader(); return; }
    let pending = null;
    try { pending = createImageBitmap(file, { imageOrientation: "from-image" }); } catch (e) { pending = null; }
    if (!pending || typeof pending.then !== "function") { viaReader(); return; }
    pending.then((bmp) => resolve({
      source: bmp,
      width: bmp.width,
      height: bmp.height,
      close: () => { try { bmp.close(); } catch (e) {} },
    }), viaReader);
  });
}

/** Draw the decoded picture into a canvas no wider/taller than `max`. */
function drawScaled(decoded, max, type) {
  const w = Math.max(1, Number(decoded.width) || 1);
  const h = Math.max(1, Number(decoded.height) || 1);
  const scale = Math.min(1, max / Math.max(w, h));        // never upscale
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d");
  try { ctx.imageSmoothingQuality = "high"; } catch (e) {}
  // JPEG has no alpha: flatten onto white so a transparent PNG does not come
  // out with a black background. WebP keeps the transparency as it is.
  if (type !== "image/webp") {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => {
    try {
      if (canvas.toBlob) { canvas.toBlob((b) => resolve(b || null), type, quality); return; }
      const url = canvas.toDataURL(type, quality);
      const parts = String(url).split(",");
      const mime = (/:(.*?);/.exec(parts[0]) || [])[1] || type;
      const bin = atob(parts[1] || "");
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      resolve(new Blob([bytes], { type: mime }));
    } catch (e) { resolve(null); }
  });
}

/** Resize + re-encode a picked photo in the browser.
 *
 *  Always resolves - never rejects - with a descriptor the uploader can use
 *  as-is: { blob, filename, type, size, originalSize, width, height,
 *  compressed }. When nothing could be gained, `blob` IS the original file
 *  and `compressed` is false, so every caller can send `blob` blindly. */
async function compressImageFile(file, opts) {
  const o = opts || {};
  const out = {
    blob: file,
    filename: (file && file.name) || "photo.jpg",
    type: (file && file.type) || "",
    size: (file && file.size) || 0,
    originalSize: (file && file.size) || 0,
    width: 0, height: 0, compressed: false,
  };
  if (!file || !isCompressibleImage(file)) return out;
  if (out.originalSize > PHOTO_DECODE_MAX_BYTES) return out;
  const max = Math.max(64, Number(o.maxSize) || PHOTO_MAX_DIMENSION);
  const quality = Number(o.quality) > 0 ? Number(o.quality) : PHOTO_QUALITY;
  const skipBytes = Number(o.skipBytes) >= 0 ? Number(o.skipBytes) : PHOTO_SKIP_BYTES;
  let decoded = null;
  try { decoded = await decodeImageFile(file); } catch (e) { return out; }
  try {
    const oversized = Math.max(decoded.width || 0, decoded.height || 0) > max;
    // A small picture that already fits keeps its own bytes: re-encoding it
    // would only cost quality.
    if (!oversized && out.originalSize <= skipBytes) return out;
    const type = o.type || (canEncodeWebp() ? "image/webp" : "image/jpeg");
    const canvas = drawScaled(decoded, max, type);
    const blob = await canvasToBlob(canvas, type, quality);
    // Keep the original unless the squeeze genuinely paid off.
    if (!blob || !blob.size || blob.size >= out.originalSize) return out;
    out.blob = blob;
    out.type = blob.type || type;
    out.filename = withExtension(file.name, out.type === "image/webp" ? "webp" : "jpg");
    out.size = blob.size;
    out.width = canvas.width;
    out.height = canvas.height;
    out.compressed = true;
    return out;
  } catch (e) {
    return out;
  } finally {
    try { decoded.close(); } catch (e) {}
  }
}

/** Legacy helper kept for callers that only want the bytes to upload. */
function fileToBlob(file, maxSize, quality) {
  if (!file) return Promise.resolve(null);
  return compressImageFile(file, { maxSize, quality }).then((r) => r.blob || file, () => file);
}

/** Same squeeze, handed back as a data URL (offline previews / fallbacks). */
function fileToData(file, maxSize, quality) {
  return new Promise((resolve, reject) => {
    if (!file) { reject(new Error("No file")); return; }
    if (typeof FileReader !== "function") { reject(new Error("No file reader")); return; }
    const read = (blob) => {
      const r = new FileReader();
      r.onerror = () => reject(new Error("Could not read that file."));
      r.onload = () => resolve(r.result);
      r.readAsDataURL(blob);
    };
    compressImageFile(file, { maxSize, quality }).then((r) => read(r.blob || file), () => read(file));
  });
}
function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}
let loginEmail = "";
let loginNeedsEmail = false;
function paintLogin(msg, needsEmail = loginNeedsEmail) {
  $("#admin-root").innerHTML = `
    <div class="adx-login">
      <div class="adx-login-card">
        <img class="adx-login-logo" src="images/brand/logo.jpg?v=274" alt="Jaura Store" />
        <h1 class="serif-title">Jaura Store</h1>
        <p class="adx-login-sub" data-no-i18n>Sign in to manage your store</p>
        ${msg ? `<p class="admin-err">${JA.escape(msg)}</p>` : ""}
        <form id="login-form" class="field adx-login-form">
          ${needsEmail ? `<label>Email</label>
          <input type="email" name="email" required autocomplete="username" value="${JA.escape(loginEmail)}" />` : ""}
          <label ${needsEmail ? 'style="margin-top:14px"' : ""} data-no-i18n>Password</label>
          <input type="password" name="password" required autocomplete="current-password" placeholder="Permanent admin password" />
          <button class="btn adx-login-btn" id="login-btn" data-no-i18n>Sign in</button>
        </form>
        <p class="admin-note" style="margin-top:16px">Admin access uses the permanent password configured by the store owner.</p>
      </div>
    </div>`;
  const form = $("#login-form");
  const btn = $("#login-btn");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    loginEmail = String(fd.get("email") || "").trim();
    btn.disabled = true;
    btn.textContent = "Signing in…";
    const res = await JA.loginAdmin(loginEmail, fd.get("password"));
    btn.disabled = false;
    btn.textContent = "Sign in";
    if (res.ok) {
      loginNeedsEmail = false;
      // The boot-time catalogue fetch ran BEFORE this session existed, so
      // the list in memory is still the public answer: stock numbers
      // stripped, "in" translated to the 9999 sentinel, per-variant
      // quantities gone. Refetch now that the admin cookie is set - or the
      // desk renders fake stock and an editor SAVE would commit it.
      try { await JA.reloadCatalog(); } catch (e) {}
      paintDesk();
      void autoSyncAdminPending(true);
    }
    else if (/email/i.test(res.error || "")) {
      loginNeedsEmail = true;
      paintLogin(res.error || "Could not sign in.");
    }
    else paintLogin(res.error || "Could not sign in.");
  });
}
let editingId = null;
function isPlaceholderPhoto(entry) {
  const s = String(imgSrc(entry) || (typeof entry === "string" ? entry : "") || "");
  return s.indexOf("_placeholder") >= 0;
}
function productImages(p) {
  // The branded "PHOTO COMING SOON" card is not a photo. A product that has
  // none showed it as tile #1 / "Main", so the owner's freshly added photo
  // became tile #2 and the SAVE kept the placeholder as the cover - the piece
  // still read "PHOTO COMING SOON" on the shop after every save. Real photos
  // now come first and the placeholder is only shown when there is nothing
  // else to show.
  const list = (p && p.images && p.images.length) ? p.images.slice(0, 20)
    : (p && p.image ? [p.image] : []);
  const real = list.filter((s) => s && !isPlaceholderPhoto(s));
  const placeholders = list.filter((s) => s && isPlaceholderPhoto(s));
  return real.concat(placeholders).slice(0, 20);
}
function imgSrc(entry) {
  if (!entry) return "";
  if (typeof entry === "string") return entry;
  return entry.preview || entry.url || "";
}

// Fresh media on every phone: append a per-upload cache-buster to every URL
// the server hands back after an upload (product photos, category assets,
// hero, logo, banner). The browser HTTP cache and the service worker's media
// cache are keyed by the FULL url, so ?v=<upload-time> guarantees no device
// keeps painting the previous picture once a new one is uploaded - and the
// same busted URL is what the DOM shows and what the form saves, so the
// saved row and every screen always agree.
function bustMediaCache(url) {
  const s = String(url || "");
  if (!s || /^(data:|blob:)/i.test(s)) return s;
  return s + (s.includes("?") ? "&" : "?") + "v=" + Date.now().toString(36);
}
const _VIDEO_EXT = /(\.mp4|\.webm|\.mov)(\?.*)?$/i;
const _DOC_EXT = /(\.pdf|\.doc|\.docx)(\?.*)?$/i;
function mediaKind(entry) {
  if (entry && entry.video) return "video";
  const s = imgSrc(entry) || (typeof entry === "string" ? entry : "");
  const u = String(s).split("?")[0].toLowerCase();
  if (_VIDEO_EXT.test(u)) return "video";
  if (_DOC_EXT.test(u)) return "doc";
  return "image";
}
function mediaTileHTML(src, i, poster) {
  const kind = mediaKind(src);
  const url = JA.asset(imgSrc(src) || (typeof src === "string" ? src : ""));
  const pending = src && src.pending;
  const pendingCls = pending ? " is-pending" : "";
  const main = i === 0 ? " is-main" : "";
  let body;
  if (kind === "video" && !pending) {
    const pos = poster ? `poster="${JA.asset(poster)}"` : "";
    body = `<video class="au-tile-video" src="${url}" ${pos} muted loop playsinline preload="metadata"></video>`;
  } else if (kind === "doc" && !pending) {
    const label = /\.docx?$/i.test(String(imgSrc(src) || "")) ? "DOC" : "PDF";
    body = `<a class="media-doc-chip" href="${url}" target="_blank" rel="noopener">${label}<span>View / Download</span></a>`;
  } else {
    body = `<img src="${url}" alt="" />`;
  }
  return `
    <div class="au-tile${main}${pendingCls}" data-img-i="${i}"${i === 0 ? "" : ` title="Tap to make this the main photo"`}>
      ${body}
      ${i === 0 ? `<span>Main</span>` : `<span>${isPlaceholderPhoto(src) ? "Placeholder" : "Tap to use"}</span>`}
      <button type="button" class="au-tile-x" data-del-img="${i}" aria-label="Remove">×</button>
    </div>`;
}
let _mediaPaint = 0;
function paintMedia(box) {
  const target = box || document.getElementById("media-box");
  if (!target) return;
  if (_mediaPaint) return;
  _mediaPaint = (typeof requestAnimationFrame === "function"
    ? requestAnimationFrame : (fn) => setTimeout(fn, 16))(() => {
    _mediaPaint = 0;
    const el = document.getElementById("media-box") || target;
    if (el) el.innerHTML = mediaStripHTML(window.__editImages || []);
  }) || 1;
}
const _PHOTO_LANES = 2;
let _photoBusy = 0;
const _photoWaiting = [];
function photoSlot(run) {
  return new Promise((resolve) => {
    const start = () => {
      _photoBusy += 1;
      Promise.resolve().then(run).then((v) => v, (e) => ({ error: (e && e.message) || "upload failed" }))
        .then((v) => {
          _photoBusy -= 1;
          const next = _photoWaiting.shift();
          if (next) next();
          resolve(v);
        });
    };
    if (_photoBusy < _PHOTO_LANES) start(); else _photoWaiting.push(start);
  });
}
function setMediaSaveStatus(message, isError = false) {
  window.__editMediaStatus = String(message || "");
  const status = document.getElementById("media-save-status");
  if (status) {
    status.textContent = window.__editMediaStatus;
    status.hidden = !window.__editMediaStatus;
    status.setAttribute("role", isError ? "alert" : "status");
  }
  const save = document.querySelector("#prod-form .au-save");
  if (save && isError && window.__editMediaNeedsSave) save.textContent = "Retry Save";
}
function markMediaNeedsSave(message) {
  window.__editMediaNeedsSave = true;
  markEditedMediaFields();
  setMediaSaveStatus(message || "Photo uploaded to storage, not saved to the product yet. Press Save Product to apply it.");
}
function mediaStripHTML(imgs) {
  const firstImg = (imgs || []).find((s) => mediaKind(s) === "image");
  const poster = firstImg ? imgSrc(firstImg) : "";
  const tiles = (imgs || []).map((src, i) => mediaTileHTML(src, i, poster)).join("");
  const plus = (imgs || []).length < 20 ? `<label class="au-tile au-plus">+<input type="file" id="more-media" accept="image/*,video/*" multiple hidden /></label>` : "";
  const status = window.__editMediaStatus || "";
  return `<div class="au-media-row">${tiles}${plus}</div>
    <p class="admin-note">Drag &amp; drop, or tap + to pick several at once. Photos are resized to 1200px and compressed automatically. Photos up to 30 MB can be uploaded. Videos up to 50 MB — up to 20 items.</p>
    <p class="admin-note" id="media-save-status" role="status"${status ? "" : " hidden"}>${JA.escape(status)}</p>
    <button type="button" class="au-view-media" id="view-media">Photos: ${(imgs || []).length} of 20 — tap + to add, × to remove</button>`;
}
function purgeRemovedMedia(entry) {
  const url = imgSrc(entry) || (typeof entry === "string" ? entry : "");
  if (!url || /^(data:|blob:)/i.test(url) || !window.JA_NET) return Promise.resolve(null);
  // Purge-only requests never carry productId: the endpoint must not mutate a
  // saved product. The storage reference guard rejects a still-live photo;
  // catalog.upsert hard-deletes it immediately after a replacement gallery is
  // confirmed. This also cleans a fresh upload discarded before it was saved.
  return window.JA_NET.api("api/admin/uploads/purge", {
    method: "DELETE",
    json: { url },
    label: "Media purge",
  }).catch(() => null);
}
function markEditedMediaFields() {
  if (!(window.__editDirty instanceof Set)) window.__editDirty = new Set();
  ["image", "image_url", "imageUrl", "images"].forEach((field) => window.__editDirty.add(field));
}
function editorOptions(p) {
  if (p && p.options && p.options.length) return p.options;
  if (p && p.colors && p.colors.length) return [{ title: "Colour", type: "COLOR", values: p.colors }];
  return [];
}
function generatedSku() {
  // The code the save used to invent silently. It is now only the fallback for
  // an empty field: the owner can type their own supplier/warehouse code.
  return "JAU-" + Date.now().toString(36).toUpperCase().slice(-6);
}
function productSku(typed, existing) {
  // The typed value wins, then the row's saved code, and only then a new one -
  // so re-saving a product from an older editor never renumbers it and never
  // overwrites a real supplier code with a generated one.
  const value = String(typed == null ? "" : typed).trim().toUpperCase();
  if (value) return value.slice(0, 40);
  const saved = String((existing && existing.sku) || "").trim();
  return saved || generatedSku();
}
function optionRowHTML(o, i) {
  const vals = (o && o.values) || [];
  return `
    <div class="au-opt" data-opt-row>
      <div class="au-opt-top">
        <strong>${JA.escape((o && o.title) || "New option")}</strong>
        <button type="button" class="au-opt-del" data-del-opt>Remove</button>
      </div>
      <div class="au-chips">${vals.map((v) => `<em>${JA.escape(v)}</em>`).join("")}</div>
      <input name="opt-title-${i}" aria-label="Option name" value="${JA.escape((o && o.title) || "")}" placeholder="Option name, e.g. Colour" />
      <input name="opt-vals-${i}" aria-label="Option values" value="${JA.escape(vals.join(", "))}" placeholder="Values separated by commas, e.g. Black, Brown" />
    </div>`;
}
function optionBlockHTML(opts) {
  const list = opts || [];
  if (!list.length) return `<p class="admin-note" data-opt-empty>Optional: add a colour, size or other choice to manage stock and supplier links per variant.</p>`;
  return list.map((o, i) => optionRowHTML(o, i)).join("");
}
function collectOptions(root) {
  const options = [];
  (root || document).querySelectorAll("[data-opt-row]").forEach((row) => {
    const title = (row.querySelector('input[name^="opt-title"]')?.value || "").trim();
    const vals = (row.querySelector('input[name^="opt-vals"]')?.value || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (title && vals.length) {
      options.push({ title, type: /colou?r/i.test(title) ? "COLOR" : "DROP_DOWN", values: vals });
    }
  });
  return options;
}
function refreshOptionChips() {
  const box = document.getElementById("opt-box");
  document.querySelectorAll("[data-opt-row]").forEach((row) => {
    const title = (row.querySelector('input[name^="opt-title"]')?.value || "").trim() || "New option";
    const strong = row.querySelector(".au-opt-top strong");
    if (strong) strong.textContent = title;
    const vals = (row.querySelector('input[name^="opt-vals"]')?.value || "").split(",").map((s) => s.trim()).filter(Boolean);
    const chips = row.querySelector(".au-chips");
    if (chips) chips.innerHTML = vals.map((v) => `<em>${JA.escape(v)}</em>`).join("");
  });
  const count = document.getElementById("opt-count");
  if (count) count.textContent = `${document.querySelectorAll("[data-opt-row]").length}/20`;
  const existing = editingId && editingId !== "new" ? (JA.product(editingId) || {}) : {};
  const options = collectOptions(box || document);
  const typedStock = keepActiveOptionMap(currentOptionStock(), options);
  const typedSupplier = keepActiveOptionMap(currentOptionSupplierSku(), options);
  const typedSku = keepActiveOptionMap(currentOptionSku(), options);
  // Typed variant prices/costs must be gathered BEFORE the repaint below -
  // they live in the same repainted box, so re-reading after innerHTML is
  // set would lose every figure the admin has typed this session.
  const typedPrices = keepActiveOptionMap(currentOptionPrices(), options);
  const typedCosts = keepActiveOptionMap(currentOptionSupplierCosts(), options);
  const optionStock = options.length
    ? { ...keepActiveOptionMap(existing.optionStock, options), ...typedStock } : {};
  const optionSupplierSku = options.length
    ? { ...keepActiveOptionMap(existing.optionSupplierSku, options), ...typedSupplier } : {};
  const optionSku = options.length
    ? { ...keepActiveOptionMap(existing.optionSku || existing.optionSkus, options), ...typedSku } : {};
  const optionPrices = options.length
    ? { ...keepActiveOptionMap(existing.optionPrices, options), ...typedPrices } : {};
  const optionCompareAt = keepActiveOptionMap(existing.optionCompareAt, options);
  const optionSupplierCost = options.length
    ? { ...keepActiveOptionMap(existing.optionSupplierCost || existing.optionSupplierCosts, options), ...typedCosts } : {};
  const qty = Math.max(0, Number(document.getElementById("stock-qty")?.value) || 0);
  const stock = options.length
    ? Object.values(optionStockValues(options, optionStock)).reduce((n, value) => n + value, 0)
    : qty;
  const fake = { ...existing, options, stock, optionStock, optionPrices,
    optionCompareAt, optionSupplierSku, optionSku, optionSupplierCost };
  const varBox = document.getElementById("var-box");
  if (varBox) {
    // Zero options left = a SIMPLE product: drop every variant section on
    // the spot (Stock by option matrix, per-variant Supplier URLs, per-
    // variant selling prices / compare-at prices / SKUs / supplier costs)
    // instead of repainting them from the row's leftover variant data.
    // With no variant inputs left, syncOptionStockTotals() below unlocks
    // the single Product quantity box.
    if (options.length) {
      varBox.innerHTML = optionPricesHTML(fake) + optionStockHTML(fake)
        + optionSupplierLinksHTML(fake) + optionSkuHTML(fake)
        + optionSupplierCostsHTML(fake);
    } else {
      varBox.innerHTML = "";
    }
  }
  // With nothing left to remove the one-tap wipe button hides itself; with
  // options on screen it is always offered.
  const clearAll = document.getElementById("del-all-opt")
    || document.getElementById("remove-all-options");
  if (clearAll) clearAll.hidden = options.length === 0;
  syncOptionStockTotals();
  refreshPriceOptionality();
}
function addOptionRow(title, values) {
  const box = document.getElementById("opt-box");
  if (!box) return;
  box.querySelector("[data-opt-empty]")?.remove();
  const n = box.querySelectorAll("[data-opt-row]").length;
  if (n >= 20) { JA.toast("Maximum 20 options."); return; }
  const wrap = document.createElement("div");
  wrap.innerHTML = optionRowHTML({ title: title || "", values: values ? String(values).split(",").map((s) => s.trim()).filter(Boolean) : [] }, n);
  box.appendChild(wrap.firstElementChild);
  refreshOptionChips();
}
/** Record that this admin deliberately changed the variant fields.
 *
 * Tapping "Remove" / "Remove all options" is a CLICK, not an input or
 * change event, so the delegated trackEditedField() never fires for it.
 * Without this the save would ship mergeFields WITHOUT "options" and the
 * variant maps, the server's dirty-column path would patch only the boxes
 * the admin did happen to type in, and every variant column - options,
 * colors, optionStock, optionPrices, optionSupplierSku (variant supplier
 * URLs), optionSku, optionSupplierCost - would stay behind in the
 * database. That is exactly how a removed option reappeared on the next
 * open, with its old stock, supplier links and prices. */
function markVariantFieldsEdited() {
  if (!(window.__editDirty instanceof Set)) window.__editDirty = new Set();
  ["options", "colors", "optionStock", "optionPrices", "optionCompareAt",
   "optionSupplierSku", "optionSupplierUrls", "option_supplier_urls",
   "optionSupplierCost", "optionSupplierCosts", "option_supplier_cost",
   "optionSku", "optionSkus", "option_sku",
   "stock", "stock_quantity", "stockStatus"].forEach((f) => window.__editDirty.add(f));
}
/** One tap wipes every option row and every variant field with it. */
function removeAllOptions() {
  const box = document.getElementById("opt-box");
  if (!box) return;
  box.innerHTML = `<p class="admin-note" data-opt-empty>Optional: add a colour, size or other choice to manage stock and supplier links per variant.</p>`;
  markVariantFieldsEdited();
  // Repaints #var-box as EMPTY (no stock matrix, no per-variant supplier
  // URLs, no per-variant prices) and unlocks the single quantity box.
  refreshOptionChips();
  if (JA.toast) JA.toast("All options removed. Variant stock, supplier links and variant prices are cleared - set the single product quantity below.");
}
function bindMedia() {
  const box = document.getElementById("media-box");
  if (!box || box.dataset.bound === "1") return;
  box.dataset.bound = "1";
  ["dragenter", "dragover"].forEach((ev) => box.addEventListener(ev, (e) => {
    e.preventDefault(); box.classList.add("is-drop");
  }));
  ["dragleave", "drop"].forEach((ev) => box.addEventListener(ev, (e) => {
    e.preventDefault(); box.classList.remove("is-drop");
  }));
  box.addEventListener("drop", (e) => {
    const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
    if (!files.length) return;
    if (!window.__editImages) window.__editImages = [];
    for (const file of files) {
      if (window.__editImages.length >= 20) break;
      trackUpload(uploadProductImage(file, box));
    }
  });
  box.addEventListener("change", async (e) => {
    const input = e.target && e.target.matches && e.target.matches("input[type=file]") ? e.target : null;
    if (!input || !input.files || !input.files.length) return;
    if (!window.__editImages) window.__editImages = [];
    for (const file of [...input.files]) {
      if (window.__editImages.length >= 20) break;
      trackUpload(uploadProductImage(file, box));
    }
    input.value = "";
  });
  // Every in-flight upload is registered so Save can AWAIT the real uploads
  // instead of guessing with a blind poll: a compressed camera photo that
  // finishes a second after Save used to be silently left out of the row.
  function trackUpload(p) {
    if (!p || typeof p.then !== "function") return;
    if (!Array.isArray(window.__editUploads)) window.__editUploads = [];
    const pr = p.catch(() => null).then(() => {
      const i = (window.__editUploads || []).indexOf(pr);
      if (i >= 0) window.__editUploads.splice(i, 1);
    });
    window.__editUploads.push(pr);
  }
  async function uploadProductImage(file, box) {
    const t = String(file.type || "");
    const n = String(file.name || "");
    const isVideo = /^video\//.test(t) || _VIDEO_EXT.test(n);
    const looksImage = /^image\//.test(t) || /\.(jpe?g|png|webp|gif|avif|heic)$/i.test(n);
    const endpoint = (isVideo || !looksImage) ? "api/admin/uploads/product" : "api/admin/uploads/image";
    const maxVideo = 50 * 1024 * 1024, maxPhoto = 30 * 1024 * 1024;
    showUploadError(box, "");
    if (isVideo && file.size > maxVideo) {
      showUploadError(box, "That video is " + (file.size / 1048576).toFixed(1) + " MB. The limit is 50 MB.");
      return;
    }
    if (!window.JA_NET) {
      try { window.__editImages.push(await fileToData(file)); } catch (err) {}
      paintMedia(box); return;
    }
    const preview = URL.createObjectURL(file);
    // Identity, not index: deleting/reordering a tile while this file is
    // still uploading must never let the answer land on the WRONG tile.
    const entry = { pending: true, preview, video: isVideo };
    window.__editImages.push(entry);
    const entryAt = () => (window.__editImages || []).indexOf(entry);
    paintMedia(box);
    // Resize + re-encode on the phone first: a 1200px WebP uploads in a
    // fraction of the time (and of the Storage) a camera original needs.
    let payload = file;
    let filename = file.name || (isVideo ? "video.mp4" : "photo.jpg");
    let squeezed = null;
    if (!isVideo && looksImage) {
      try {
        squeezed = await compressImageFile(file);
        payload = squeezed.blob || file;
        filename = squeezed.filename || filename;
      } catch (err) { payload = file; }
    }
    if (!isVideo && payload.size > maxPhoto) {
      const at = entryAt();
      if (at >= 0) window.__editImages.splice(at, 1);
      paintMedia(box);
      showUploadError(box, "That photo is " + (payload.size / 1048576).toFixed(1) + " MB after browser compression. The upload limit is 30 MB. Please choose a smaller file.");
      return;
    }
    // An OFFLINE upload waits in the outbox; when the connection returns and
    // the file finally lands, put its URL into the tile it came from - while
    // that editor is still open - so pressing Save after reconnection carries
    // the photo instead of silently dropping it.
    const swapEntry = (url) => {
      const at = entryAt();
      if (at < 0) return false;               // the owner deleted the tile meanwhile
      window.__editImages[at] = bustMediaCache(url);
      markMediaNeedsSave("Photo uploaded to storage, not saved to the product yet. Press Save Product to apply it.");
      paintMedia(box);
      return true;
    };
    const acceptUploadedUrl = (url, queued = false) => {
      if (!url) return false;
      if (!swapEntry(url)) {
        // The owner removed this pending tile while the upload was in flight.
        // It has never been attached to the product, so the guarded purge is safe.
        void purgeRemovedMedia(url);
        return false;
      }
      if (queued) JA.toast("Photo uploaded to storage, not saved to the product yet. Press Save Product to apply it.");
      return true;
    };
    let res;
    try {
      res = await photoSlot(() => window.JA_NET.api(endpoint, {
        method: "POST", blob: payload, field: "file", filename,
        queue: true, timeout: isVideo ? 300000 : 45000, label: isVideo ? "Video" : "Photo",
        onDone: (data) => {
          if (data && data.url) acceptUploadedUrl(data.url, true);
        },
      }));
    } catch (error) {
      const at = entryAt();
      if (at >= 0) window.__editImages[at] = { pending: true, preview, video: isVideo, failed: true };
      showUploadError(box, uploadErrorMessage(error, "That file did not upload. Please try again."));
      paintMedia(box);
      return;
    }
    if (res && res.url) {
      if (acceptUploadedUrl(res.url, false)) {
        const compressionNote = !isVideo && squeezed && squeezed.compressed
          ? " (" + readableBytes(squeezed.originalSize) + " → " + readableBytes(squeezed.size) + ")"
          : "";
        JA.toast((isVideo ? "Video" : "Photo") + " uploaded to storage" + compressionNote + ", not saved to the product yet. Press Save Product to apply it.");
      }
    } else if (res && res.queued) {
      window.__jaPendingPhoto = (window.__jaPendingPhoto || 0) + 1;
    } else {
      const at = entryAt();
      if (at >= 0) window.__editImages[at] = { pending: true, preview, video: isVideo, failed: true };
      showUploadError(box, uploadErrorMessage(res && res.error, "That file did not upload. Please try again."));
    }
    paintMedia(box);
  }
  box.addEventListener("click", (e) => {
    const del = e.target.closest("[data-del-img]");
    if (del) {
      e.preventDefault();
      const i = Number(del.getAttribute("data-del-img"));
      if (!window.__editImages) window.__editImages = [];
      const removed = window.__editImages.splice(i, 1)[0];
      // Gallery edits are staged until Save Product confirms the full row.
      // Keep removed objects intact until that confirmation so a failed save
      // never deletes the only currently saved copy.
      if (removed) {
        markMediaNeedsSave("Photo changes are not saved to the product yet. Press Save Product to apply them.");
        if (!Array.isArray(window.__editRemovedImages)) window.__editRemovedImages = [];
        window.__editRemovedImages.push(removed);
      }
      paintMedia(box);
      return;
    }
    const tile = e.target.closest(".au-tile");
    if (tile) {
      // Tap a photo to make it the product's main photo (the one the shop
      // card and the product page show). Before this the only way to change
      // the cover was to delete every photo ahead of the wanted one.
      const i = Number(tile.getAttribute("data-img-i"));
      const arr = window.__editImages || [];
      if (Number.isFinite(i) && i > 0 && arr[i] != null) {
        const picked = arr.splice(i, 1)[0];
        arr.unshift(picked);
        markMediaNeedsSave("Photo changes are not saved to the product yet. Press Save Product to apply them.");
        paintMedia(box);
        JA.toast("Main photo changed in this editor. Press Save Product to apply it.");
      }
      return;
    }
    if (e.target.closest("#view-media")) {
      // It used to answer with a toast and nothing else, so the owner could
      // not see which tiles the count referred to. Scroll them into view and
      // flash the row for a moment instead.
      const row = box.querySelector(".au-media-row");
      if (row) {
        if (typeof row.scrollIntoView === "function") {
          row.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        row.classList.remove("is-flash");
        void row.offsetWidth;                      // restart the animation
        row.classList.add("is-flash");
        setTimeout(() => row.classList.remove("is-flash"), 1400);
      }
      JA.toast((window.__editImages || []).length + " photo(s). Tap × to delete, + to add more (up to 20).");
    }
  });
}
function bindOptions() {
  const box = document.getElementById("opt-box");
  if (box && box.dataset.bound !== "1") {
    box.dataset.bound = "1";
    box.addEventListener("input", () => refreshOptionChips());
    box.addEventListener("click", (e) => {
      const del = e.target.closest("[data-del-opt]");
      if (!del) return;
      e.preventDefault();
      del.closest("[data-opt-row]")?.remove();
      if (!box.querySelector("[data-opt-row]")) {
        box.innerHTML = `<p class="admin-note" data-opt-empty>Optional: add a colour, size or other choice to manage stock and supplier links per variant.</p>`;
      }
      // A click is not an input event: tell the save path that the option
      // list AND every variant map changed, or the server keeps the old
      // variant columns and the option comes straight back.
      markVariantFieldsEdited();
      // Clears #var-box entirely (stock matrix, variant supplier URLs,
      // variant prices) when the last option is gone, and unlocks the
      // single Product quantity box either way.
      refreshOptionChips();
    });
  }
  const varBox = document.getElementById("var-box");
  if (varBox && varBox.dataset.bound !== "1") {
    varBox.dataset.bound = "1";
    varBox.addEventListener("input", (e) => {
      if (e.target && e.target.matches && e.target.matches("[data-opt-stock]")) syncOptionStockTotals();
      if (e.target && e.target.matches && e.target.matches("[data-opt-price]")) refreshPriceOptionality();
    });
  }
  document.getElementById("add-opt")?.addEventListener("click", () => addOptionRow("", ""));
  // The editor's one-tap wipe. Both ids are honoured: the shipped button uses
  // "del-all-opt", while the DOM harness in tests registers the descriptive
  // alias "remove-all-options".
  const clearAll = document.getElementById("del-all-opt")
    || document.getElementById("remove-all-options");
  clearAll?.addEventListener("click", () => removeAllOptions());
  syncOptionStockTotals();
}
function currentOptionStock() {
  const map = {};
  document.querySelectorAll("[data-opt-stock]").forEach((inp) => {
    const key = inp.getAttribute("data-opt-stock");
    if (key) map[key] = Math.max(0, parseInt(inp.value, 10) || 0);
  });
  return map;
}
function activeOptionKeys(options) {
  const keys = new Set();
  (options || []).forEach((opt) => {
    const title = String((opt && opt.title) || "Option").trim().toLowerCase();
    (opt && opt.values || []).forEach((value) => {
      const v = String(value || "").trim().toLowerCase();
      if (!v) return;
      keys.add(v);
      keys.add(`${title}: ${v}`);
    });
  });
  return keys;
}
function keepActiveOptionMap(map, options) {
  const valid = activeOptionKeys(options);
  if (!map || typeof map !== "object" || Array.isArray(map) || !valid.size) return {};
  return Object.fromEntries(Object.entries(map).filter(([raw]) => {
    const key = String(raw || "").trim().toLowerCase();
    return valid.has(key);
  }));
}
function optionStockValues(options, map) {
  const first = (options || [])[0];
  const values = (first && first.values) || [];
  const title = String((first && first.title) || "option").trim();
  const source = map && typeof map === "object" && !Array.isArray(map) ? map : {};
  return Object.fromEntries(values.map((value) => {
    const composite = `${title}: ${value}`;
    const lowerValue = String(value || "").trim().toLowerCase();
    const lowerComposite = composite.toLowerCase();
    const found = Object.entries(source).find(([key]) => {
      const normalized = String(key || "").trim().toLowerCase();
      return normalized === lowerValue || normalized === lowerComposite;
    });
    const raw = source[value] ?? source[composite] ?? (found && found[1]);
    return [value, Math.max(0, parseInt(raw, 10) || 0)];
  }));
}
function optionSupplierLinksHTML(p) {
  // Per-option Supplier URL: a plain, manual field per variant/component
  // (e.g. Serum, Shampoo, Conditioner) so each one can point at its own
  // supplier listing. The in-process supplier watchdog can read these URLs
  // to match stock per variant; it never rewrites or blanks the URL field.
  const options = p.options || [];
  const links = p.optionSupplierSku || {};
  const rows = options.flatMap((opt) => (opt.values || []).map((value) => {
    const key = `${opt.title}: ${value}`;
    const url = links[key] != null ? links[key] : (links[value] != null ? links[value] : "");
    const urlText = Array.isArray(url) ? url.join(", ") : String(url || "");
    return `<label class="adx-var" data-optlink-row>
      <span class="adx-var-name"><strong>${JA.escape(key)}</strong></span>
      <span class="adx-var-qty"><input type="text" inputmode="url" autocomplete="url" aria-label="Supplier URL for ${JA.escape(key)}" data-opt-supplier="${JA.escape(key)}" placeholder="Supplier URL (optional)" value="${JA.escape(urlText)}" /></span>
    </label>`;
  })).join("");
  return rows ? `<h3>Supplier URL per option</h3><div class="adx-vars">${rows}</div>` : "";
}
function currentOptionSupplierSku() {
  const map = {};
  document.querySelectorAll("[data-opt-supplier]").forEach((inp) => {
    const key = inp.getAttribute("data-opt-supplier");
    const values = String(inp.value || "").split(/[\n,]+/).map((v) => v.trim()).filter(Boolean);
    if (key && values.length) map[key] = values.length === 1 ? values[0] : values;
  });
  return map;
}
function optionSkuHTML(p) {
  // Per-variant SKU: the merchant/warehouse code for ONE variant (the
  // product_variants.sku column, and the supplier sheet that lists it). It is
  // deliberately a separate field from the supplier URL above it - a code is
  // not a link, and conflating the two is how a SKU ends up being fetched as
  // a web page. Blank rows are simply not saved.
  const options = p.options || [];
  const skus = p.optionSku || p.optionSkus || {};
  const rows = options.flatMap((opt) => (opt.values || []).map((value) => {
    const key = `${opt.title}: ${value}`;
    const sku = skus[key] != null ? skus[key] : (skus[value] != null ? skus[value] : "");
    return `<label class="adx-var" data-optsku-row>
      <span class="adx-var-name"><strong>${JA.escape(key)}</strong></span>
      <span class="adx-var-qty"><input type="text" autocomplete="off" maxlength="120" aria-label="SKU for ${JA.escape(key)}" data-opt-sku="${JA.escape(key)}" placeholder="SKU (optional)" value="${JA.escape(String(sku || ""))}" /></span>
    </label>`;
  })).join("");
  return rows ? `<h3>SKU per option</h3><div class="adx-vars">${rows}</div>` : "";
}
function currentOptionSku() {
  const map = {};
  document.querySelectorAll("[data-opt-sku]").forEach((inp) => {
    const key = inp.getAttribute("data-opt-sku");
    const value = String(inp.value || "").trim();
    if (key && value) map[key] = value;
  });
  return map;
}
function optionPricesHTML(p) {
  // Per-variant SELLING PRICE (what the shopper pays, in Naira). This is the
  // admin entry point for "Small pink = ₦2,500 vs Big pink = ₦3,200": each
  // option value gets its own price box, saved into the optionPrices map
  // keyed exactly like the stock maps ("Colour: Red"). A row left blank
  // simply keeps the product's base price - and when every row is filled
  // the storefront shows the price RANGE instead of the base figure.
  const options = p.options || [];
  const prices = p.optionPrices || {};
  const compares = p.optionCompareAt || {};
  const rows = options.flatMap((opt) => (opt.values || []).map((value) => {
    const key = `${opt.title}: ${value}`;
    const raw = prices[key] != null ? prices[key] : (prices[value] != null ? prices[value] : "");
    const wasRaw = compares[key] != null ? compares[key] : (compares[value] != null ? compares[value] : "");
    return `<label class="adx-var" data-optprice-row>
      <span class="adx-var-name"><strong>${JA.escape(key)}</strong></span>
      <span class="adx-var-qty au-price"><input type="number" min="0" inputmode="numeric" aria-label="Selling price for ${JA.escape(key)}" data-opt-price="${JA.escape(key)}" placeholder="Base price" value="${JA.escape(String(raw || ""))}" /><i>₦</i></span>
      <span class="adx-var-qty au-price"><input type="number" min="0" inputmode="numeric" aria-label="Compare-at price for ${JA.escape(key)}" data-opt-compareat="${JA.escape(key)}" placeholder="Was price" value="${JA.escape(String(wasRaw || ""))}" /><i>₦</i></span>
    </label>`;
  })).join("");
  return rows ? `<div class="variant-stock-section"><h4>Selling price per option</h4>
    <p class="admin-note">Optional. A blank row sells at the base PRICE (NAIRA ₦) above; fill every row and the shop shows the range (₦2,500 – ₦3,200) instead.</p>
    <div class="adx-vars">${rows}</div></div>` : "";
}
function currentOptionPrices() {
  const map = {};
  document.querySelectorAll("[data-opt-price]").forEach((inp) => {
    const key = inp.getAttribute("data-opt-price");
    const value = String(inp.value || "").trim();
    const n = parseInt(value, 10);
    if (key && Number.isFinite(n) && n >= 0) map[key] = n;
  });
  return map;
}
function currentOptionCompareAt() {
  const map = {};
  document.querySelectorAll("[data-opt-compareat]").forEach((inp) => {
    const key = inp.getAttribute("data-opt-compareat");
    const value = String(inp.value || "").trim();
    const n = parseInt(value, 10);
    if (key && Number.isFinite(n) && n >= 0) map[key] = n;
  });
  return map;
}
function optionSupplierCostsHTML(p) {
  // Per-variant SUPPLIER COST (what the owner pays the supplier for ONE unit
  // of that option, in Naira). Purely internal costing data: the storefront
  // never sees it. Blank means "not recorded yet" - the single-run supplier
  // backfill (scripts/backfill_variant_prices.py) can fill it from the
  // supplier link, but the owner's typed value always wins once present.
  const options = p.options || [];
  const costs = p.optionSupplierCost || {};
  const rows = options.flatMap((opt) => (opt.values || []).map((value) => {
    const key = `${opt.title}: ${value}`;
    const raw = costs[key] != null ? costs[key] : (costs[value] != null ? costs[value] : "");
    return `<label class="adx-var" data-optcost-row>
      <span class="adx-var-name"><strong>${JA.escape(key)}</strong></span>
      <span class="adx-var-qty au-price"><input type="number" min="0" inputmode="numeric" aria-label="Supplier cost for ${JA.escape(key)}" data-opt-cost="${JA.escape(key)}" placeholder="Supplier cost (optional)" value="${JA.escape(String(raw || ""))}" /><i>₦</i></span>
    </label>`;
  })).join("");
  return rows ? `<div class="variant-stock-section"><h4>Supplier cost per option</h4>
    <p class="admin-note">What you pay your supplier for ONE piece of that option, in Naira. Internal only - shoppers never see it. Leave blank if not recorded.</p>
    <div class="adx-vars">${rows}</div></div>` : "";
}
function currentOptionSupplierCosts() {
  const map = {};
  document.querySelectorAll("[data-opt-cost]").forEach((inp) => {
    const key = inp.getAttribute("data-opt-cost");
    const value = String(inp.value || "").trim();
    const n = parseInt(value, 10);
    if (key && Number.isFinite(n) && n >= 0) map[key] = n;
  });
  return map;
}
function optionStockHTML(p) {
  const opt = (p.options || [])[0];
  // ONLY the option rows this editor actually holds. The old `p.colors`
  // fallback re-painted a "Stock by colour" matrix straight from the row's
  // saved colours AFTER the last option had been removed - so the variant
  // stock boxes never left the screen and syncOptionStockTotals() kept the
  // single quantity box locked (it saw those leftover inputs) even though
  // the product had no options any more.
  const vals = (opt && opt.values) || [];
  if (!vals.length) return "";
  const quantities = optionStockValues(p.options, p.optionStock);
  const rows = vals.map((v) => {
    const qty = quantities[v];
    const state = qty > 0 ? "in" : "out";
    return `<div class="adx-var" data-var-row>
      <div class="adx-var-name"><strong>${JA.escape(v)}</strong></div>
      <label class="adx-var-qty">Quantity
        <input type="number" min="0" inputmode="numeric" data-opt-stock="${JA.escape(v)}" value="${qty}" />
      </label>
      <em class="adx-var-state ${state}" data-var-state>${qty > 0 ? "In stock" : "Sold out"}</em>
    </div>`;
  }).join("");
  const total = Object.values(quantities).reduce((n, quantity) => n + quantity, 0);
  const title = JA.escape(String((opt && opt.title) || "option").trim());
  return `<div class="variant-stock-section"><h4>Stock by ${title.toLowerCase()}</h4>
    <p class="admin-note">Unassigned or blank variant quantities are zero. Product quantity below is the total of these values.</p>
    <div class="adx-vars">${rows}</div>
    <p class="admin-note" id="opt-stock-total"><strong>Total: ${total}</strong> piece(s).</p></div>`;
}
function syncOptionStockTotals() {
  const inputs = [...document.querySelectorAll("[data-opt-stock]")];
  const qty = document.getElementById("stock-qty");
  if (!inputs.length) {
    // No variant quantity boxes left = a simple product: the single
    // Product quantity box must be typeable again. Drop the readonly
    // ATTRIBUTE as well as the property - the property alone left the
    // rendered attribute on some browsers, so the box still refused input.
    if (qty) {
      qty.readOnly = false;
      qty.removeAttribute("readonly");
    }
    return;
  }
  let total = 0;
  inputs.forEach((inp) => {
    const row = inp.closest("[data-var-row]");
    const state = row && row.querySelector("[data-var-state]");
    const n = Math.max(0, parseInt(inp.value, 10) || 0);
    total += n;
    if (state) {
      state.textContent = n > 0 ? "In stock" : "Sold out";
      state.className = "adx-var-state " + (n > 0 ? "in" : "out");
    }
  });
  const totalEl = document.getElementById("opt-stock-total");
  if (totalEl) totalEl.innerHTML = `<strong>Total: ${total}</strong> piece(s).`;
  if (qty) { qty.value = total; qty.readOnly = true; }
}
/** Show the base-price hint the moment every option row carries a price:
 * the base PRICE (NAIRA ₦) then becomes optional and the storefront shows
 * the range. Runs on option edits and while price/cost rows are typed. */
function refreshPriceOptionality() {
  const note = document.getElementById("price-optional-note");
  if (!note) return;
  const priceInputs = [...document.querySelectorAll("[data-opt-price]")];
  const anyVariants = priceInputs.length > 0;
  const allPriced = anyVariants && priceInputs.every((inp) => {
    const n = parseInt(String(inp.value || "").trim(), 10);
    return Number.isFinite(n) && n > 0;
  });
  note.hidden = !allPriced;
}
/* The CFA figure the shop will show, with its arithmetic spelled out.
 * Naira is the BASE currency and is stored exactly as typed; every CFA amount
 * is derived from it at the house rate and rounded UP to a clean 50 (see
 * currency.py, mirrored by JA.toCfa). Printing the derivation next to the
 * field means "the card shows 800 and I typed 1 800" is answered on the spot
 * instead of looking like a rounding bug. */
/* The one live exchange rate the admin desk converts with: the admin-set
 * growth setting, served by GET /api/site (cfaRate) and the admin
 * growth-settings endpoint. Never a hardcoded literal - a stale bundle must
 * still convert at the rate the owner actually set. */
function liveFxRate() {
  const fromSite = Number(((JA.getSiteConfig && JA.getSiteConfig()) || {}).cfaRate);
  if (fromSite > 0) return fromSite;
  const fromSettings = Number(JA.settings && JA.settings().rate);
  if (fromSettings > 0) return fromSettings;
  // `settingsFxRate` is a module-level binding (declared next to
  // bindExchangeRate); typeof keeps this safe when the function is extracted
  // on its own (the editor test harness) where that binding is absent.
  const saved = typeof settingsFxRate === "undefined" ? 0 : Number(settingsFxRate);
  return saved > 0 ? saved : 0;
}
function toCfaLive(ngn) {
  const rate = liveFxRate();
  if (!(rate > 0)) return 0;
  return Math.ceil((Number(ngn || 0) * rate) / 50) * 50;
}

function cfaProof(ngn) {
  const amount = Number(ngn) || 0;
  if (!(amount > 0)) return "CFA price will be calculated from the Naira price.";
  const rate = liveFxRate();
  const toCfa = JA.toCfa || toCfaLive;
  const cfa = toCfa(amount);
  const converted = Math.ceil(amount * rate);
  const money = JA.money ? JA.money(cfa, "CFA") : `${cfa} F CFA`;
  return `CFA price: ${money}. ${amount} NGN × ${rate} = ${converted} F CFA, rounded up to the nearest 50.`;
}
/* What the buyer reads where the custom note is asked for. Shown under the
 * field while the owner types, so the prompt can be read the way a customer
 * reads it - and so an empty prompt is visibly empty rather than a toggle the
 * owner cannot see the effect of. */
function notePromptPreview(prompt) {
  const text = String(prompt == null ? "" : prompt).trim();
  if (!text) return "The customer is not asked anything until you write a prompt.";
  return `The customer sees: "${text}"`;
}
/* One sentence describing the per-product bulk offer as it stands, so the
 * owner can read back what the two boxes mean before saving. Both values or
 * neither: a half-filled pair never fires (catalog.normalize drops it). */
function bulkPreview(p) {
  const row = p || {};
  const qty = Math.round(Number(row.bulkQty) || 0);
  const pct = Math.round(Number(row.bulkPercent) || 0);
  if (!(qty > 0) || !(pct > 0)) {
    return "No bulk discount on this product — this product always sells at its normal price.";
  }
  return `Buyers pay ${pct}% less per unit from ${qty + 1} units of this product upwards.`;
}
function bindCfaPreview() {
  const form = document.getElementById("prod-form");
  const el = document.getElementById("cfa-preview");
  if (!form || !el) return;
  const paint = () => {
    const ngn = Number(form.priceNgn && form.priceNgn.value) || 0;
    el.textContent = cfaProof(ngn);
  };
  form.addEventListener("input", paint);
  paint();
}
function bindNotePrompt() {
  const form = document.getElementById("prod-form");
  const textarea = form && form.querySelector('textarea[name="customNotePrompt"]');
  const out = document.getElementById("note-preview");
  if (!form || !textarea || !out) return;
  const paint = () => {
    out.textContent = notePromptPreview(textarea.value);
    const count = document.getElementById("note-count");
    if (count) count.textContent = `${String(textarea.value || "").length}/160`;
  };
  textarea.addEventListener("input", paint);
  paint();
}
/* Live read-back of the two bulk boxes: the sentence under them follows what
 * is typed, so the owner sees "from 11 units upwards" change as they type
 * rather than discovering the threshold is exclusive only at checkout. */
function bindBulkPreview() {
  const form = document.getElementById("prod-form");
  const out = document.getElementById("bulk-preview");
  if (!form || !out) return;
  const read = () => ({
    bulkQty: form.bulkQty ? form.bulkQty.value : "",
    bulkPercent: form.bulkPercent ? form.bulkPercent.value : "",
  });
  const paint = () => { out.textContent = bulkPreview(read()); };
  form.addEventListener("input", paint);
  paint();
}
/* ------------------------------------------------ which fields did we edit?
 * Maps a form control to the product fields its value ends up on, so the
 * server can merge per field. Only the controls whose meaning is unambiguous
 * are listed: an unlisted control simply is not reported as edited, and the
 * server falls back to comparing against the row as it was opened - which is
 * the behaviour that already shipped.
 *
 * `slug` is deliberately absent: the server re-derives it on every save, so
 * it is never merged from the editor's copy.
 */
const EDIT_FIELD_MAP = {
  name: ["name"],
  nameFr: ["nameFr"],
  sku: ["sku"],
  description: ["description"],
  descriptionFr: ["descriptionFr"],
  enableCustomNote: ["enableCustomNote"],
  customNotePrompt: ["customNotePrompt"],
  category: ["category", "category_id"],
  supplierSku: ["supplierSku", "supplierUrl", "supplier_url"],
  supplierCost: ["supplierCost"],
  // CFA is derived from the entered Naira price.
  priceNgn: ["priceNgn", "priceCfa"],
  compareNgn: ["compareNgn", "compareCfa"],
  stock: ["stock", "stock_quantity", "stockStatus"],
  // Per-product bulk discount. Tracked so a save that changed only the
  // threshold is reported as an edit of it (the pair is not in
  // product_merge.MERGEABLE_FIELDS, so the admin's value wins either way -
  // this is the audit trail, not the merge decision).
  bulkQty: ["bulkQty"],
  bulkPercent: ["bulkPercent"],
};
// Media, variant stock and per-option supplier controls use data attributes.
const EDIT_DATA_PREFIXES = [
  ["data-img-i", ["image", "image_url", "imageUrl", "images"]],
  ["data-opt-row", ["options", "colors", "optionStock", "optionPrices", "optionCompareAt",
                     "optionSupplierSku", "optionSupplierUrls", "option_supplier_urls",
                     "optionSupplierCost", "optionSupplierCosts", "option_supplier_cost",
                     "optionSku", "optionSkus", "option_sku",
                     "stock", "stock_quantity", "stockStatus"]],
  ["data-opt-stock", ["optionStock", "stock", "stock_quantity", "stockStatus"]],
  ["data-opt-supplier", ["optionSupplierSku", "optionSupplierUrls", "option_supplier_urls"]],
  ["data-opt-sku", ["optionSku", "optionSkus", "option_sku", "variantSku"]],
  ["data-opt-price", ["optionPrices"]],
  ["data-opt-compareat", ["optionCompareAt"]],
  ["data-opt-cost", ["optionSupplierCost", "optionSupplierCosts", "option_supplier_cost"]],
  ["data-var-row", ["stock", "stock_quantity"]],
  ["data-var-state", ["stock", "stock_quantity"]],
];

/** Record that the admin edited the field(s) behind a form control. */
function trackEditedField(el) {
  if (!el || !el.tagName) return;
  if (typeof window.__editDirty !== "object" || window.__editDirty === null) {
    window.__editDirty = new Set();
  }
  const byName = EDIT_FIELD_MAP[el.getAttribute && el.getAttribute("name")];
  if (byName) byName.forEach((f) => window.__editDirty.add(f));
  for (const [attr, fields] of EDIT_DATA_PREFIXES) {
    if (el.closest && el.closest("[" + attr + "]")) {
      fields.forEach((f) => window.__editDirty.add(f));
    }
  }
}

function productForm(p = {}) {
  const allCats = (JA.categories ? JA.categories() : JA.CATEGORIES) || [];
  // Preserve current filter category when adding new product
  const preCat = p.category || dashCat || prodCatSel || "";
  // A product's OWN category must always be selectable, even when it is not
  // in the list the page currently holds. If the category table came back
  // empty or incomplete (a slow/failed load, a category hidden from this
  // view), the select used to render with no options at all - and saving then
  // wrote an EMPTY category, quietly taking the product out of its category
  // and out of every category-filtered list the owner had set up. Offering
  // the stored value keeps the form honest about what the row actually is.
  const known = allCats.some((c) => c.id === preCat)
    ? allCats
    : (preCat ? allCats.concat([{ id: preCat, name: preCat }]) : allCats);
  const cats = known.map((c) =>
    `<option value="${c.id}" ${preCat === c.id ? "selected" : ""}>${JA.escape(c.name)}</option>`
  ).join("");
  window.__editImages = productImages(p);
  window.__editRemovedImages = [];
  window.__editMediaNeedsSave = false;
  window.__editMediaStatus = "";
  // The row's updated_at as it was when THIS editor was opened. It is NOT a
  // lock and can never block a save: it rides along so the server can tell us
  // afterwards whether we overwrote a newer row (see _product_save_response).
  // Saves are last-write-wins, so this is a receipt, not a guard.
  window.__editBaseUpdatedAt = String((p && p.updated_at) || "");
  // A DEEP COPY of the row as it was when the editor opened. The save ships
  // it so the server can do a three-way merge per field: what this admin
  // changed wins, and what they did not touch keeps whatever another admin
  // (or the supplier watchdog) has written since. Without it two admins
  // editing the same product silently undo each other - one typing a price,
  // the other swapping a photo. Cleared with the other per-editor state
  // below, so it can never leak from one product's editor into another's.
  window.__editBase = p && p.id ? JSON.parse(JSON.stringify(p)) : null;
  // ...and the per-editor record of which boxes this admin actually touched,
  // reset here with the rest of the per-editor state so it can never leak
  // from one product's editor into another's.
  window.__editDirty = new Set();
  window.__editUploads = [];
  const opts = editorOptions(p);
  const savedOptionStock = keepActiveOptionMap(p.optionStock, opts);
  const initialStock = opts.length
    ? Object.values(optionStockValues(opts, savedOptionStock)).reduce((n, value) => n + value, 0)
    : (p.id ? Math.max(0, Number(p.stock) || 0) : 0);
  const quantityReadonly = opts.length ? "readonly" : "";
  // Per-product bulk discount. Rendered as empty strings rather than 0/NaN
  // when unset: a literal "0" reads as a real threshold and the form-wide
  // undefined/NaN guard rejects a stray NaN in the markup.
  const bulkQtyValue = Math.round(Number(p.bulkQty) || 0) > 0
    ? String(Math.round(Number(p.bulkQty))) : "";
  const bulkPercentValue = Math.round(Number(p.bulkPercent) || 0) > 0
    ? String(Math.round(Number(p.bulkPercent))) : "";
  return `<form id="prod-form" class="au-edit">
    <button type="button" class="au-back" id="cancel-edit">← Store Products</button>
    <h2>${p.id ? "Edit product" : "New product"}${preCat ? ` · ${JA.escape(allCats.find(c=>c.id===preCat)?.name||preCat)}` : ""}</h2>
    <div id="media-box">${mediaStripHTML(window.__editImages)}</div>
    <input type="hidden" name="id" value="${JA.escape(p.id || "")}" />
    <div class="field"><label>Product title</label><input name="name" required maxlength="80" value="${JA.escape(p.name || "")}" /></div>
    <div class="field"><label>Name (French) / Title (Français)</label><input name="nameFr" maxlength="80" value="${JA.escape(p.nameFr || p.name_fr || "")}" placeholder="e.g. Parfum Élégance 50 ml" />
      <p class="admin-note">The exact French name YOU choose — shown to French shoppers and in French WhatsApp posts. Type it yourself for every new product (especially perfumes); nothing auto-translates a blank box for a brand-new item.</p>
    </div>
    <div class="field"><label>SKU (your code for this product)</label>
      <input name="sku" maxlength="40" autocomplete="off" value="${JA.escape(p.sku || "")}" placeholder="e.g. JAU-${JA.escape(String(p.id || "").replace(/^jau-/, "").slice(-6) || "000000")}" />
      <p class="admin-note">Used on your supplier sheets and in order item lines. Leave it blank to keep the saved code; a brand-new product is given one automatically.</p>
    </div>
    <div class="field"><label>Description</label><textarea name="description" rows="3" maxlength="2000">${JA.escape(p.description || "")}</textarea></div>
    <div class="field"><label>Description (Français)</label><textarea name="descriptionFr" rows="3" maxlength="2000" placeholder="Facultatif — la boutique utilise la traduction française automatique si ce champ reste vide.">${JA.escape(p.descriptionFr || p.description_fr || "")}</textarea>
      <p class="admin-note">Shown to French shoppers. Leave it blank to keep the automatic French translation; write here to override it.</p>
    </div>
    <div class="field"><label>Category</label><select name="category" required>${cats}</select></div>
    <div class="field"><label>Price (Naira ₦)</label><div class="au-price"><input name="priceNgn" type="number" min="0" inputmode="numeric" value="${p.priceNgn || ""}" /><i>₦</i></div>
      <p class="admin-note" id="cfa-preview">${JA.escape(cfaProof(p.priceNgn))}</p>
      <p class="admin-note" id="price-optional-note" hidden>Optional for this product: every option below has its own selling price, so the shop shows the price range. Fill this only if one option should sell at it.</p>
    </div>
    <div class="field"><label>Compare-at Price (Naira ₦)</label><div class="au-price"><input name="compareNgn" type="number" min="0" inputmode="numeric" value="${p.compareNgn || p.compare_at_price || p.compareAtPrice || ""}" /><i>₦</i></div>
      <p class="admin-note" id="compare-preview">The original "was" price, shown crossed out above the selling price whenever it is higher. Leave blank to show only the selling price.</p>
    </div>
    <div class="field"><label>Supplier cost (Naira ₦)</label><div class="au-price"><input name="supplierCost" type="number" min="0" inputmode="numeric" value="${p.supplierCost || ""}" /><i>₦</i></div>
      <p class="admin-note">What YOU pay your supplier for one piece, before your profit. Internal only - shoppers never see this figure.</p>
    </div>
    <div class="field"><label>Main supplier URL</label>
      <input name="supplierSku" type="url" inputmode="url" autocomplete="url" value="${JA.escape(p.supplierSku || p.supplierUrl || p.supplier_url || "")}" placeholder="https://…" />
    </div>
    <section class="product-variants" aria-labelledby="product-options-title">
      <h3 id="product-options-title">Options and variant supplier URLs <small id="opt-count">${opts.length}/20</small></h3>
      <div id="opt-box">${optionBlockHTML(opts)}</div>
      <button type="button" class="au-link-btn" id="add-opt">+ Add option</button>
      <button type="button" class="au-link-btn au-opt-clear" id="remove-all-options"${opts.length ? "" : " hidden"}>Remove all options</button>
      <div id="var-box">${optionPricesHTML({ ...p, options: opts }) + optionStockHTML({ ...p, options: opts, optionStock: savedOptionStock }) + optionSupplierLinksHTML({ ...p, options: opts }) + optionSkuHTML({ ...p, options: opts }) + optionSupplierCostsHTML({ ...p, options: opts })}</div>
    </section>
    <div class="field"><label>Stock quantity</label>
      <input name="stock" id="stock-qty" type="number" min="0" inputmode="numeric" value="${initialStock}" ${quantityReadonly} />
      <p class="admin-note">Zero or blank means out of stock. For products with options, enter each variant quantity above; this total is calculated automatically.</p>
    </div>
    <section class="product-bulk" aria-labelledby="product-bulk-title">
      <h3 id="product-bulk-title">Bulk volume discount <small>optional</small></h3>
      <div class="field"><label>Bulk Quantity Threshold (units)</label>
        <input name="bulkQty" type="number" min="2" step="1" inputmode="numeric" value="${bulkQtyValue}" placeholder="e.g. 10" />
        <p class="admin-note">Order <strong>more</strong> than this many units of this product — every variant combined — and the discount below is taken off each unit automatically at checkout.</p>
      </div>
      <div class="field"><label>Bulk Discount Percentage (%)</label>
        <input name="bulkPercent" type="number" min="1" max="90" step="1" inputmode="numeric" value="${bulkPercentValue}" placeholder="e.g. 15" />
        <p class="admin-note">1–90. Taken off this product's own unit price at checkout, on top of any running store-wide flash sale.</p>
      </div>
      <p class="admin-note" id="bulk-preview">${JA.escape(bulkPreview(p))}</p>
      <p class="admin-note">Both boxes are needed. A threshold with no percentage (or the other way round) is discarded on save, and the product simply sells at its normal price — there is no shop-wide bulk discount any more.</p>
    </section>
    <section class="product-custom-note" aria-labelledby="custom-note-title">
      <h3 id="custom-note-title">Custom order note</h3>
      <label class="au-tog"><span>Enable a note for this product</span>
        <input type="checkbox" name="enableCustomNote" ${p.enableCustomNote ? "checked" : ""} />
      </label>
      <div class="field"><label>Customer prompt</label>
        <textarea name="customNotePrompt" rows="3" maxlength="160" placeholder="e.g. preferred colour, size, or another detail">${JA.escape(p.customNotePrompt || "")}</textarea>
        <p class="admin-note" id="note-preview">${JA.escape(notePromptPreview(p.customNotePrompt))}</p>
        <p class="admin-note"><span id="note-count">${String(p.customNotePrompt || "").length}/160</span> characters - shown to the customer on the product page.</p>
      </div>
    </section>
    <button class="btn au-save" type="submit">Save Product</button>
    ${p.id ? `<button type="button" class="au-del-prod" data-del="${JA.escape(p.id)}">Permanently delete this product</button>` : ""}
  </form>`;
}
async function handleProductSubmit(e, existing) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const saveBtn = e.target.querySelector(".au-save");
  let rawImages = (window.__editImages || []).filter(Boolean);
  if (rawImages.some((s) => typeof s === "object") && window.JA_NET) {
    // A compressed camera photo can need more than the old 8s blind poll on
    // mobile data. Wait on the actual upload promises (they settle whether
    // they succeed, fail or queue), and keep waiting while ANY entry is
    // still an in-flight object, capped so a dead network cannot wedge Save.
    JA.toast("Finishing the photo upload…");
    const deadline = Date.now() + 45000;
    if (Array.isArray(window.__editUploads) && window.__editUploads.length) {
      try {
        await Promise.race([
          Promise.allSettled(window.__editUploads),
          new Promise((r) => setTimeout(r, 40000)),
        ]);
      } catch (err) {}
    }
    while (rawImages.some((s) => typeof s === "object" && s && !s.failed) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      rawImages = (window.__editImages || []).filter(Boolean);
    }
  }
  const stillUploading = rawImages.filter((s) => typeof s === "object" && !(s && s.failed));
  let images = rawImages.filter((s) => typeof s === "string" && s).slice(0, 20);
  if (!images.length && existing) {
    images = (existing.images && existing.images.length) ? existing.images.slice(0, 20) : (existing.image ? [existing.image] : []);
  }
  // Photos first, the branded placeholder last: only a product with no real
  // photo at all keeps the placeholder, and then it is the only entry (so it
  // can never be saved as the cover of a product that HAS a photo).
  const realPhotos = images.filter((s) => !isPlaceholderPhoto(s));
  const placeholderPhotos = images.filter((s) => isPlaceholderPhoto(s));
  images = realPhotos.length ? realPhotos.slice(0, 20) : placeholderPhotos.slice(0, 1);
  if (!images.length) {
    JA.toast(stillUploading.length ? "Your photo is still uploading. Wait a moment, then press Save again." : "Please add a photo from your gallery.");
    return;
  }
  if (stillUploading.length) {
    // Never write a pending blob: preview into the row, and never save in
    // silence either: the owner must know this save went ahead WITHOUT the
    // photo that is still on its way up, and to press Save again after upload.
    JA.toast(stillUploading.length + " photo(s) are still uploading and were NOT saved. Press Save Product again after the upload finishes.");
  }
  const image = images[0] || "";
  if (!image) { JA.toast("Please upload a photo."); return; }
  const name = String(fd.get("name") || "").trim();
  const id = fd.get("id") || ("jau-" + Date.now().toString(36));
  const num = (k) => { const v = fd.get(k); return v === "" || v == null ? null : Number(v); };
  const options = collectOptions(e.target);
  const variantValues = (options[0] && options[0].values) || [];
  const typedStock = keepActiveOptionMap(currentOptionStock(), options);
  const payloadOptionStock = variantValues.length
    ? Object.fromEntries(variantValues.map((value) => [value, Math.max(0, parseInt(typedStock[value], 10) || 0)]))
    : {};
  const stock = variantValues.length
    ? Object.values(payloadOptionStock).reduce((total, quantity) => total + quantity, 0)
    : Math.max(0, parseInt(num("stock"), 10) || 0);
  const isOnline = existing ? existing.online !== false : true;
  // Typed variant prices/costs win over the saved maps row for row, so the
  // owner can price one option without re-entering the others.
  const optionPrices = {
    ...keepActiveOptionMap(existing?.optionPrices, options),
    ...keepActiveOptionMap(currentOptionPrices(), options),
  };
  // Typed variant compare-at prices win over the saved map row for row, just
  // like optionPrices: an untouched row keeps the stored figure, a touched
  // blank row clears it, and a newly typed figure is saved.
  const optionCompareAt = {
    ...keepActiveOptionMap(existing?.optionCompareAt, options),
    ...keepActiveOptionMap(currentOptionCompareAt(), options),
  };
  const optionSupplierCost = {
    ...keepActiveOptionMap(existing?.optionSupplierCost || existing?.optionSupplierCosts, options),
    ...keepActiveOptionMap(currentOptionSupplierCosts(), options),
  };
  const optionSupplierSku = keepActiveOptionMap(currentOptionSupplierSku(), options);
  const optionSku = keepActiveOptionMap(currentOptionSku(), options);
  // The product's own code: typed, else the row's saved one, else generated.
  const sku = productSku(fd.get("sku"), existing);
  const supplierRef = String(fd.get("supplierSku") || "").trim();
  const supplierCostTyped = num("supplierCost");
  // Per-product bulk discount. Read straight off the form (never from
  // `existing`) so a cleared box really clears the offer: an empty string is
  // sent as null, and catalog.normalize keeps the pair only when BOTH halves
  // are present. Without these two lines the boxes rendered above were
  // decorative - the save shipped the row's old numbers back unchanged, and a
  // threshold the owner deleted came straight back on the next edit.
  const bulkQtyTyped = Number.isFinite(num("bulkQty")) ? Math.round(num("bulkQty")) : null;
  const bulkPercentTyped = Number.isFinite(num("bulkPercent")) ? Math.round(num("bulkPercent")) : null;
  const bulkQty = bulkQtyTyped && bulkQtyTyped > 0 ? bulkQtyTyped : null;
  const bulkPercent = bulkPercentTyped && bulkPercentTyped > 0 ? bulkPercentTyped : null;
  const colorOpt = options.find((o) => /colou?r/i.test(o.title || ""));
  // The base PRICE (NAIRA ₦) is optional for a fully variant-priced product
  // ("Small pink ₦2,500 / Big pink ₦3,200"): the storefront then shows the
  // range. Every variant still needs a price, and a product without options
  // still needs the base figure - a product with no price anywhere can never
  // be sold, checked out or broadcast.
  const priceTyped = num("priceNgn");
  const compareNgnTyped = num("compareNgn");
  const variantsAllPriced = (() => {
    const values = (options[0] && options[0].values) || [];
    if (!values.length) return false;
    const priced = (key) => {
      const direct = optionPrices[key];
      const raw = direct != null ? direct
        : optionPrices[String(key).split(":").pop().trim()];
      const n = Number(raw);
      return Number.isFinite(n) && n > 0;
    };
    return values.every((value) => priced(`${options[0].title}: ${value}`));
  })();
  let priceNgn = Math.max(0, priceTyped || 0);
  if (!(priceNgn > 0)) {
    if (variantsAllPriced) {
      // Optional base: keep the saved base price (if any) instead of wiping
      // it to zero just because the box was left empty.
      priceNgn = Math.max(0, Number(existing?.priceNgn) || 0);
    } else {
      JA.toast(variantValues.length ? "Enter a price for every option, or the base Naira price." : "Enter the Naira price.");
      return;
    }
  }
  const toCfa = JA.toCfa || toCfaLive;
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "Saving…"; }
  // Never let a save blank a category the row already has. The select is
  // populated from the category table, and that table can be empty or
  // incomplete for a moment (a reload that raced the category load, a
  // category hidden from this view). Writing "" in that case removed the
  // product from its category for good - and, because the admin is returned
  // to the list they came from, it looked like the save had thrown their
  // filters away. An absent selection means "leave it as it is".
  const formCategory = String(fd.get("category") || "").trim();
  const savedCategory = formCategory || String((existing && existing.category) || "").trim();
  // The select uses category IDs. Preserve an existing mapping when its
  // category list is unavailable; never invent a foreign key for a legacy
  // free-text category that is not present in the loaded category list.
  const selectedCategory = ((JA.categories ? JA.categories() : JA.CATEGORIES) || [])
    .find((c) => String(c.id) === savedCategory);
  const categoryId = selectedCategory ? String(selectedCategory.id)
    : (existing && savedCategory === existing.category ? existing.category_id || null : null);
  const res = await JA.upsertProduct({
      ...(existing || {}),
      // Non-blocking opened-at receipt (see productForm); stripped from the
      // local copy by upsertProduct and never persisted by catalog.normalize
      baseUpdatedAt: window.__editBaseUpdatedAt || "",
      // The row as it was when the editor opened, so the server can merge
      // field by field instead of letting this save revert the other admin's
      // work. It rides on the REQUEST only - never in the local copy, or an
      // outbox retry would carry a base that is hours old.
      mergeBase: window.__editBase || null,
      // Which boxes this admin actually touched. Without this the server
      // cannot distinguish "left alone" from "deliberately set back to the
      // same value", and a real edit would be silently discarded.
      mergeFields: window.__editDirty ? Array.from(window.__editDirty) : null,
      id,
      sku,
      slug: existing?.slug || slugify(name) || id,
      name,
      // Owner-typed French title (Name (French) / Title (Français) box).
      // Without this line a new product could never carry nameFr: the
      // form had no input for it and the payload dropped it, so French
      // shoppers and WhatsApp posts fell back to the English name.
      nameFr: String(fd.get("nameFr") || "").trim(),
      category: savedCategory,
      category_id: categoryId,
      online: isOnline,
      is_active: isOnline,
      is_deleted: false,
      priceNgn,
      priceCfa: toCfa(priceNgn),
      // Compare-at ("was") price: crossed out on the storefront when higher
      // than the selling price. CFA mirrors the Naira figure exactly like
      // priceCfa does.
      compareNgn: compareNgnTyped > 0 ? compareNgnTyped : (existing?.compareNgn ?? null),
      compareCfa: compareNgnTyped > 0 ? toCfa(compareNgnTyped) : (existing?.compareCfa ?? null),
      image,
      images,
      // image/image_url/imageUrl are ONE logical field. Keep all aliases in
      // lock-step so an old copy can never beat the newly selected cover.
      image_url: image,
      imageUrl: image,
      description: String(fd.get("description") || "").trim(),
      descriptionFr: String(fd.get("descriptionFr") || "").trim(),
      stock,
      stock_quantity: stock,
      stockStatus: stock > 0 ? "in" : "out",
      colors: colorOpt ? colorOpt.values : [],
      options,
      optionStock: payloadOptionStock,
      optionPrices,
      optionCompareAt,
      enableCustomNote: !!fd.get("enableCustomNote"),
      customNotePrompt: String(fd.get("customNotePrompt") || "").trim().slice(0, 160),
      // Manual, owner-entered supplier reference link. The consolidated
      // supplier watchdog may read it for stock, but never rewrites it.
      supplierSku: supplierRef,
      supplierUrl: supplierRef,
      supplier_url: supplierRef,
      // Per-option supplier URLs so each component (e.g. Serum / Shampoo /
      // Conditioner) can carry its own reference link.
      optionSupplierSku,
      optionSupplierUrls: optionSupplierSku,
      option_supplier_urls: optionSupplierSku,
      // Per-variant supplier costing (owner reference data, never public):
      // the product-level figure plus the per-option map, keyed like stock.
      // A figure the admin typed always wins; an EMPTY box they touched is a
      // deliberate clear (saved as "not set"); an untouched empty box keeps
      // the stored figure so opening + saving never silently blanks costs.
      supplierCost: (Number.isFinite(supplierCostTyped) && supplierCostTyped > 0)
        ? supplierCostTyped
        : ((window.__editDirty && window.__editDirty.has("supplierCost"))
          ? null : (existing?.supplierCost ?? null)),
      optionSupplierCost,
      optionSupplierCosts: optionSupplierCost,
      option_supplier_cost: optionSupplierCost,
      // Per-variant SKUs, keyed exactly like the stock and supplier maps
      // ("Colour: Red"), so the server's alias handling stores them together.
      optionSku,
      optionSkus: optionSku,
      // Per-product bulk discount, typed in the Inventory / Pricing section.
      // Sent on EVERY save - as an explicit null when a box is empty - so an
      // offer the owner removed stays removed. These keys are deliberately
      // NOT in product_merge.MERGEABLE_FIELDS, so the value this admin
      // submitted is the value that lands (last write wins); the form always
      // renders the row's current figures, so an open-and-save keeps them.
      bulkQty,
      bulkPercent,
  });
  if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "Save Product"; }
  // Only a server-confirmed save leaves this editor. A queued retry or a
  // Supabase failure keeps the form open with the error, so the admin never
  // believes a product is live when PostgreSQL rejected it.
  //
  // There is deliberately NO concurrency failure here any more: saves are
  // last-write-wins, so a save built on a copy the editor opened before the
  // row moved on still lands. Concurrent saves are recorded in the admin audit
  // log without a customer-facing or toast warning.
  if (res && res.queued) {
    // The outbox will retry, but a queued write is not a confirmed product save.
    // When the SERVER answered and refused, its reason ("the products table is
    // missing the column …", "the cover is not a public Storage URL", …) is
    // printed here; a silent queue entry made a rejected save look like it had
    // simply gone through.
    const why = res.error ? " The server said: " + res.error : "";
    if (window.__editMediaNeedsSave) {
      setMediaSaveStatus("Product save is queued but not yet confirmed." + why + " Your uploaded photo and form entries are still here; wait for confirmation or retry Save Product.", true);
    } else {
      JA.toast("Product save is queued but not confirmed — it is NOT on the shop yet." + why);
    }
    return;
  }
  if (res && res.ok === false) {
    const message = (res && res.error) || "Could not save the product. No changes are live.";
    if (window.__editMediaNeedsSave) {
      setMediaSaveStatus("Product save failed. Your photo changes and form entries are still here and are not live yet. Press Retry Save to try again. " + message, true);
    }
    JA.toast(message + (window.__editMediaNeedsSave ? " Your photo and form entries are still here; use Retry Save." : ""));
    return;
  }
  let savedMsg;
  const publish = (res && res.data) || null;
  const hiddenOnPurpose = publish && publish.live === false
    && String(publish.publishStage || "") === "hidden" && !isOnline;
  if (res && res.mirrored === false) {
    savedMsg = "Saved on the server only — not yet on the cloud copy. Tap Retry now.";
  } else if (hiddenOnPurpose) {
    // The owner just switched the product off: "not in the shop" is the point.
    savedMsg = stock > 0
      ? `Saved successfully · Hidden from the store · ${images.length} photo(s).`
      : "Saved successfully · Hidden from the store · Out of stock.";
  } else if (publish && publish.live === false) {
    // The write was confirmed but the catalogue build drops the row, so the
    // shop is NOT showing it. Say exactly that, with the server's reason
    // ("the id is still on the durable deleted list…", "the row is saved
    // with online = false", …) instead of the old unconditional "Live on the
    // store now" - that sentence is why a hidden product looked saved.
    savedMsg = "Saved, but the shop is NOT showing it yet: "
      + (publish.publishReason || "the catalogue is filtering this product out")
      + ".";
    if (window.__editMediaNeedsSave) {
      setMediaSaveStatus(savedMsg, true);
    }
  } else {
    const liveState = isOnline ? "Live on the store now" : "Hidden from the store";
    // The owner's wording: every confirmed save says "Saved successfully", even
    // to a screen reader, and the details follow it.
    savedMsg = stock > 0
      ? `Saved successfully · ${liveState} · ${images.length} photo(s).`
      : `Saved successfully · ${liveState} · Out of stock.`;
  }
  window.__editMediaNeedsSave = false;
  if (!(publish && publish.live === false && !hiddenOnPurpose)) {
    setMediaSaveStatus("", false);
  } else {
    window.__editMediaStatus = "";
  }
  // Only now may the UI purge media the owner removed. The product write has
  // succeeded, so a storage reference guard sees the replacement row rather
  // than unlinking a still-saved image. catalog.upsert already purges its old
  // media diff after persistence; this safe URL-only follow-up covers files
  // uploaded and then discarded before they ever belonged to that row.
  const mediaIdentity = (value) => {
    let raw = String(imgSrc(value) || (typeof value === "string" ? value : "") || "")
      .split("?")[0].split("#")[0];
    const m = raw.match(/(?:\/uploads\/|\/storage\/v1\/object\/(?:public|sign)\/[^/]+\/)(.+)$/i);
    try { return decodeURIComponent(m ? m[1] : raw); } catch (err) { return m ? m[1] : raw; }
  };
  const savedMedia = new Set(images.map(mediaIdentity));
  const removedMedia = Array.isArray(window.__editRemovedImages) ? window.__editRemovedImages.slice() : [];
  window.__editRemovedImages = [];
  removedMedia.filter((entry) => {
    const key = mediaIdentity(entry);
    return key && !savedMedia.has(key);
  }).forEach((entry) => { void purgeRemovedMedia(entry); });

  // Return THIS admin to their exact source page. The list position they
  // came from (category, search, page, scroll) was captured in
  // rememberProductsReturn() when the editor was opened and is stored in
  // THIS TAB's sessionStorage, so several admins saving at once each land
  // back on their own list - nobody is bounced to page one of "All
  // products" and nobody sees another admin's filters.
  restoreProductsReturn();
  // The success banner is raised AFTER the redirect, so it lands on the list
  // view the admin was sent back to rather than on the editor that is gone.
  JA.success(savedMsg);
}

let prodPage = 1;
const PROD_PER_PAGE = 20;
let prodSearchQ = "";
let prodCatSel = "";
let orderPage = 1;
const ORDER_PAGE = 10;   // ADMIN_PAGE_SIZE - ten records per page, everywhere
let dashRange = 30;
// The Dashboard's long lists are truncated by default (owner request
// 2026-11-16): top viewed products and visitor locations show five rows each,
// with a one-tap toggle for the rest so neither can bury the mobile page.
let dashShowAll = { products: false, locations: false };
// The Sales tab's timeframe switch. "today" / "week" / "month" / "year" are
// calendar windows resolved on the server; "all" is the legacy every-order
// range, and explicit From / To dates still win over all of them.
let salesRange = "month";
// The inline "missing cost price" quick fix on the Sales tab, and the orders
// the server says need a supplier cost in the current timeframe.
let salesCostFixOpen = false;
let salesMissingCosts = [];
let salesMissingCostsTruncated = false;
let salesProfitCurrency = "NGN";
let salesProfitPeriod = "month";
// The active NGN -> FCFA exchange rate shown in Store Settings (null = still
// loading from /api/admin/growth/settings).
let settingsFxRate = null;
let orderSearch = "";
let orderFrom = "";
let orderTo = "";
let selectedOrderIds = new Set();
let salesSearch = "";
let salesFrom = "";
let salesTo = "";
let marketingSearch = "";
let marketingFrom = "";
let marketingTo = "";
let selectedProductIds = new Set();
let dashTimer = null;
let dashCat = "";
// "all" | "live" | "hidden". The Hidden / Drafts tab is a first-class view,
// not a search: it collects every hidden product so the owner can restore
// one with a single tap, and it is part of the captured return state so a
// save from that tab comes back to the same tab.
let prodView = "all";
const PRODUCT_VIEWS = ["all", "live", "hidden"];
// "all" | "out". The out-of-stock quick filter (owner request 2026-11-23)
// collects every piece that cannot be sold right now - single items at zero
// and products whose EVERY variant has run out - so a restock run never means
// scrolling the whole catalogue. It is a FILTER, not a fourth tab: it composes
// with the visibility tabs, the category box and the search field, so
// "hidden and sold out" or "bags and sold out" are each one tap away.
let prodStock = "all";
const PRODUCT_STOCK_FILTERS = ["all", "out"];
// "newest" | "oldest". Newest first is the default so a freshly added piece
// appears at the top of the list instead of on page six.
let prodSort = "newest";
const PRODUCT_SORTS = ["newest", "oldest"];

/* ================================================== isolated return navigation
 *
 * When an admin opens a product to edit or create, the products list they
 * came from (its category filter, search box, page number and scroll) is
 * captured as a return URL. Saving (or cancelling) sends THEM back to that
 * exact page.
 *
 * The state lives in sessionStorage, which the browser scopes PER TAB: two
 * admins working at the same time - even on the same machine - each keep
 * their own list position and never overwrite each other's view. Nothing is
 * written to a store shared across tabs, nor to the server, so no other
 * admin's screen is affected by one admin's save.
 */
const PRODUCTS_RETURN_KEY = "jaura_admin_products_return";

/** The canonical list URL for the products desk's CURRENT state, e.g.
 *  "/admin/products?category=bags&page=2&q=tote". */
function productsReturnUrl() {
  const params = new URLSearchParams();
  // The live controls are authoritative at the moment the editor opens. In
  // particular, a filter may have been changed programmatically (or while a
  // category panel was being repainted) before the cached state variables
  // were updated; reading the DOM here keeps the return URL faithful to what
  // the admin is actually looking at.
  const catEl = document.getElementById("prod-cat");
  const searchEl = document.getElementById("prod-search");
  const sortEl = document.getElementById("prod-sort");
  const category = dashCat || String((catEl && catEl.value) || prodCatSel || "");
  const query = String((searchEl && searchEl.value) || prodSearchQ || "").trim();
  const sort = String((sortEl && sortEl.value) || prodSort || "newest").toLowerCase();
  if (category) params.set("category", category);
  if (prodView && prodView !== "all") params.set("view", prodView);
  if (prodStock && prodStock !== "all") params.set("stock", prodStock);
  if (sort && sort !== "newest") params.set("sort", sort);
  if (prodPage > 1) params.set("page", String(prodPage));
  if (query) params.set("q", query);
  const qs = params.toString();
  return "/admin/products" + (qs ? "?" + qs : "");
}

/** Read the captured return state for THIS tab (null when none). */
function readProductsReturn() {
  try {
    const raw = sessionStorage.getItem(PRODUCTS_RETURN_KEY);
    if (!raw) return null;
    const box = JSON.parse(raw);
    if (!box || typeof box !== "object" || !box.url) return null;
    return box;
  } catch (e) { return null; }
}

/** Capture where THIS admin is standing before an editor replaces the list. */
function rememberProductsReturn() {
  const catEl = document.getElementById("prod-cat");
  const searchEl = document.getElementById("prod-search");
  const category = dashCat || String((catEl && catEl.value) || prodCatSel || "");
  const query = String((searchEl && searchEl.value) || prodSearchQ || "")
    .toLowerCase().trim();
  // Keep the process-local state aligned with the visible controls before
  // paintDesk() removes them to open the editor.
  if (!dashCat) prodCatSel = category;
  prodSearchQ = query;
  const sortEl = document.getElementById("prod-sort");
  const sort = String((sortEl && sortEl.value) || prodSort || "newest").toLowerCase();
  if (PRODUCT_SORTS.indexOf(sort) >= 0) prodSort = sort;
  const box = {
    url: productsReturnUrl(),
    category,
    view: prodView || "all",
    stock: prodStock || "all",
    sort: prodSort,
    q: query,
    page: Math.max(1, prodPage || 1),
    scrollTop: Math.max(0, window.scrollY || 0),
    at: Date.now(),
  };
  try { sessionStorage.setItem(PRODUCTS_RETURN_KEY, JSON.stringify(box)); } catch (e) {}
  // Mirror the state into the address bar so the position survives a reload
  // and is visible/shareable: admin.html?return_url=<encoded list url>
  try {
    history.replaceState(null, "", "admin.html?return_url=" + encodeURIComponent(box.url));
  } catch (e) {}
  return box;
}

/** Parse a return URL ("/admin/products?category=bags&page=2") or a bare
 *  query string into products-desk state. Returns {} when nothing matches. */
function productsStateFromUrl(raw) {
  let qs = String(raw || "");
  const qmark = qs.indexOf("?");
  if (qmark >= 0) qs = qs.slice(qmark + 1);
  qs = qs.split("#")[0];
  const params = new URLSearchParams(qs);
  const state = {};
  const cat = (params.get("category") || params.get("cat") || "").trim();
  const page = parseInt(params.get("page"), 10);
  const q = (params.get("q") || params.get("search") || "").trim();
  const id = (params.get("id") || params.get("product") || params.get("edit") || "").trim();
  const view = (params.get("view") || "").trim().toLowerCase();
  const stock = (params.get("stock") || "").trim().toLowerCase();
  const sort = (params.get("sort") || "").trim().toLowerCase();
  // The stock/sort vocabularies are read defensively: functions extracted on
  // their own (the editor/list test harnesses) may not carry these globals.
  const stockFilters = typeof PRODUCT_STOCK_FILTERS === "undefined" ? ["all", "out"] : PRODUCT_STOCK_FILTERS;
  const sorts = typeof PRODUCT_SORTS === "undefined" ? ["newest", "oldest"] : PRODUCT_SORTS;
  if (cat) state.category = cat;
  if (PRODUCT_VIEWS.indexOf(view) > 0) state.view = view;
  if (stockFilters.indexOf(stock) > 0) state.stock = stock;
  if (sorts.indexOf(sort) >= 0) state.sort = sort;
  if (Number.isFinite(page) && page >= 1) state.page = page;
  if (q) state.q = q;
  if (id) state.id = id;
  return state;
}

/** Apply a captured/linked list state to the products desk module vars. */
function applyProductsState(state) {
  const s = state || {};
  if (typeof s.category === "string" && s.category) {
    const cats = (JA.categories ? JA.categories() : JA.CATEGORIES) || [];
    const known = cats.some((c) => String((c || {}).id || "") === s.category);
    // A saved return URL can outlive its category. Do not pin the desk to a
    // deleted/stale id (which otherwise renders an empty list and keeps the
    // hidden selection alive through later filter changes).
    dashCat = known ? s.category : "";
    prodCatSel = known ? s.category : "";
  } else if (typeof s.category === "string") {
    dashCat = "";
    prodCatSel = "";
  }
  prodView = PRODUCT_VIEWS.indexOf(String(s.view || "")) > 0 ? String(s.view) : "all";
  // A link without a stock/sort choice is the plain "everything, newest
  // first" desk - never a filter inherited from whatever was on screen before.
  const stockFilters = typeof PRODUCT_STOCK_FILTERS === "undefined" ? ["all", "out"] : PRODUCT_STOCK_FILTERS;
  const sorts = typeof PRODUCT_SORTS === "undefined" ? ["newest", "oldest"] : PRODUCT_SORTS;
  prodStock = stockFilters.indexOf(String(s.stock || "")) > 0 ? String(s.stock) : "all";
  prodSort = sorts.indexOf(String(s.sort || "")) >= 0 ? String(s.sort) : "newest";
  if (typeof s.q === "string") prodSearchQ = s.q;
  if (Number.isFinite(s.page) && s.page >= 1) prodPage = s.page; else prodPage = 1;
}

/** Leave the editor and land back on THIS admin's captured list position.
 *  Falls back to the plain products list when nothing was captured. */
function restoreProductsReturn(scrollToSaved) {
  const box = readProductsReturn();
  editingId = null;
  if (box) applyProductsState(productsStateFromUrl(box.url));
  else {
    dashCat = ""; prodCatSel = ""; prodSearchQ = ""; prodPage = 1; prodView = "all";
    prodStock = "all"; prodSort = "newest";
  }
  paintDesk("products");
  // paintDesk() rebuilds the filters from HTML but does not set their current
  // values - bootAdmin does that for a deep link, and the editor's exit has to
  // do it here. Without this the admin lands back on the right list while the
  // category box and search box read as if nothing were filtered: the first
  // tap on either of them jumped the list somewhere they did not ask for.
  const sel = document.getElementById("prod-cat");
  if (sel) sel.value = dashCat || prodCatSel || "";
  const qEl = document.getElementById("prod-search");
  if (qEl) qEl.value = prodSearchQ || "";
  const sortEl = document.getElementById("prod-sort");
  if (sortEl) sortEl.value = prodSort || "newest";
  // Clean the address bar: refreshing the restored list must not replay an
  // editor return_url forever.
  try { history.replaceState(null, "", "admin.html"); } catch (e) {}
  if (scrollToSaved !== false) {
    requestAnimationFrame(() => {
      try {
        if (box && box.scrollTop) { window.scrollTo({ top: box.scrollTop, behavior: "auto" }); return; }
        window.scrollTo({ top: 0, behavior: "auto" });
      } catch (e) {}
    });
  }
  return box;
}

/* ----------------------------------------------------------- stock state
 *
 * "Out of stock" is not just `stock === 0`. A product that sells options is
 * sold out once EVERY option has run to zero, even while its cached total or
 * an old product-level count still looks sellable, and the storefront's Buy
 * button is already disabled for it. The desk has to read inventory the same
 * way, or the owner's restock list would disagree with what customers see.
 */
function productStockUnits(p) {
  if (!p) return [0];
  const map = (p.optionStock && typeof p.optionStock === "object" && !Array.isArray(p.optionStock))
    ? p.optionStock : null;
  const hasVariants = (Array.isArray(p.options) && p.options.length > 0)
    || (Array.isArray(p.colors) && p.colors.length > 0);
  // The variant map is the truth only for a product that actually sells
  // options: a leftover map on a simple item must not outvote its quantity.
  if (map && hasVariants) {
    const keys = Object.keys(map);
    if (keys.length) {
      return keys.map((key) => Math.max(0, Math.round(Number(map[key]) || 0)));
    }
  }
  return [Math.max(0, Math.round(Number(p.stock) || 0))];
}
function productIsOutOfStock(p) {
  if (!p) return false;
  const units = productStockUnits(p);
  return units.length > 0 && units.every((quantity) => quantity <= 0);
}
function totalOutOfStock(products) {
  return (products || []).filter(productIsOutOfStock).length;
}

/* -------------------------------------------------------- newest / oldest
 *
 * Products carry `created_at` when the database has it; the shipped catalogue
 * and older rows predate that column, so the last update is the best stamp
 * they have, and a row with neither falls back to the order its id encodes
 * (the shipped legacy wix-NNN sequence, and jau-<base36> for pieces added in
 * the desk, which IS a timestamp). Never returns NaN, so a malformed date can
 * never scramble the whole list.
 */
function productAddedTime(p) {
  if (!p) return 0;
  const stamps = [p.created_at, p.createdAt, p.added_at, p.addedAt,
                  p.updated_at, p.updatedAt];
  for (let i = 0; i < stamps.length; i += 1) {
    const raw = stamps[i];
    if (raw == null || String(raw).trim() === "") continue;
    const parsed = Date.parse(String(raw));
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const id = String(p.id || "");
  const legacy = /^wix-(\d+)$/i.exec(id);
  if (legacy) return Number(legacy[1]) || 0;
  const added = /^jau-([0-9a-z]+)$/i.exec(id);
  if (added) {
    const stamp = parseInt(added[1], 36);
    if (Number.isFinite(stamp) && stamp > 1e12) return stamp;
  }
  return 0;
}
function sortProductsByDate(products, sort) {
  const newestFirst = String(sort || "newest").toLowerCase() !== "oldest";
  // Array.prototype.sort is stable, so equal stamps keep the order the
  // catalogue arrived in rather than shuffling on every repaint.
  return products.slice().sort((a, b) => {
    const left = productAddedTime(a);
    const right = productAddedTime(b);
    if (left === right) return 0;
    return (left < right ? -1 : 1) * (newestFirst ? -1 : 1);
  });
}

function getFilteredProducts() {
  const all = JA.products();
  const qEl = document.getElementById("prod-search");
  const cEl = document.getElementById("prod-cat");
  const q = String(prodSearchQ || qEl?.value || "").toLowerCase().trim();
  const catSel = String(prodCatSel || cEl?.value || "");
  const catFilter = dashCat || catSel;
  // Read the module state defensively: these helpers are also loaded on their
  // own by the list/editor test harnesses.
  const stockFilter = typeof prodStock === "string" && prodStock ? prodStock : "all";
  const sort = typeof prodSort === "string" && prodSort ? prodSort : "newest";
  const filtered = all.filter((p) => {
    // The Hidden / Drafts tab is its own listing. "Live" is the complement,
    // so the two tabs always add up to the full catalogue even if an older
    // row has no explicit `online` flag (absence means published).
    if (prodView === "hidden" && p.online !== false) return false;
    if (prodView === "live" && p.online === false) return false;
    // The out-of-stock quick filter composes with everything else: the tab,
    // the category and the search box all keep narrowing the same list.
    if (stockFilter === "out" && !productIsOutOfStock(p)) return false;
    if (catFilter && p.category !== catFilter) return false;
    if (q) {
      const blob = (p.name + " " + (p.nameFr || "") + " " + (p.sku || "") + " " + p.category).toLowerCase();
      if (!blob.includes(q)) return false;
    }
    return true;
  });
  return sortProductsByDate(filtered, sort);
}
function renderProdGrid() {
  const all = JA.products();
  const cats = JA.categories ? JA.categories() : JA.CATEGORIES;
  const catName = (id) => (cats.find((c) => c.id === id) || {}).name || id || "";
  const filtered = getFilteredProducts();
  const total = filtered.length;
  const pages = Math.max(1, Math.ceil(total / PROD_PER_PAGE));
  if (prodPage > pages) prodPage = pages;
  if (prodPage < 1) prodPage = 1;
  const start = (prodPage - 1) * PROD_PER_PAGE;
  const slice = filtered.slice(start, start + PROD_PER_PAGE);
  const cards = slice.map((p) => {
    const ngnNow = Number(p.priceNgn) || 0;
    const ngnWas = Number(p.compareNgn) || 0;
    // Multi-variant items show their real ₦ price range (e.g.
    // "₦1,800.00 – ₦2,500.00") instead of an unrelated base price.
    const range = ngnNow > 0 && JA.priceRangeOf ? JA.priceRangeOf(p, "NGN") : null;
    const rangeText = range && JA.moneyRange ? JA.moneyRange(range, "NGN") : "";
    const ngn = rangeText ? rangeText : (ngnNow > 0 ? JA.money(ngnNow, "NGN") : "");
    const ngnStrike = !rangeText && ngnWas > ngnNow ? JA.money(ngnWas, "NGN") : "";
    const cfaNowN = ngnNow > 0 ? (JA.toCfa ? JA.toCfa(ngnNow) : toCfaLive(ngnNow)) : (Number(p.priceCfa) || 0);
    const cfaNow = JA.money(cfaNowN, "CFA");
    const stockN = Number(p.stock) || 0;
    // A variant product can read "0 in stock" from its own total even while
    // one option still sells; the pill follows the same rule as the filter so
    // the card and the Out of Stock list can never contradict each other. The
    // "{n} in stock" label keeps speaking about the whole piece.
    const outOfStock = productIsOutOfStock(p);
    const inStock = productStockUnits(p).reduce((n, quantity) => n + quantity, 0) || stockN;
    const pill = outOfStock
      ? `<span class="adx-pill out">Out of stock</span>`
      : inStock <= 5
        ? `<span class="adx-pill low">${inStock} left</span>`
        : `<span class="adx-pill in">${inStock} in stock</span>`;
    const rowq = JA.escape((p.name + " " + (p.nameFr || "") + " " + (p.sku || "") + " " + p.category).toLowerCase());
    const productSelected = selectedProductIds.has(String(p.id)) ? " checked" : "";
    return `<article class="adx-card" data-row="${rowq}" data-cat="${JA.escape(p.category || "")}" data-edit="${JA.escape(p.id)}" role="button" tabindex="0" aria-label="Edit ${JA.escape(p.name)}">
      <input type="checkbox" class="adx-card-select" data-prod-select="${JA.escape(p.id)}"${productSelected} aria-label="Select ${JA.escape(p.name)}" />
      <div class="adx-card-pic"><img src="${JA.asset(p.image || "images/products/_placeholder.jpg")}" alt="${JA.escape(p.name || "")}" loading="lazy" decoding="async" data-ph="${JA.escape(p.placeholderImage || "images/products/_placeholder.jpg")}" onerror="fallbackImg(event)" />${p.badge ? `<span class="adx-ribbon">${JA.escape(p.badge)}</span>` : ""}${p.online === false ? `<span class="adx-hidden-tag">Hidden</span>` : ""}</div>
      <div class="adx-card-body"><div class="adx-card-title"><strong>${JA.escape(p.name)}</strong></div><span class="adx-card-cat">${JA.escape(catName(p.category))}</span><span class="adx-card-price${rangeText ? " adx-price-range" : ""}">${ngnStrike ? `<s>${ngnStrike}</s> ` : ""}${ngn || cfaNow}</span><span class="adx-card-cfa">${ngn && !rangeText ? cfaNow : ""}</span>${pill}${p.online === false ? `<button type="button" class="adx-unhide" data-unhide="${JA.escape(p.id)}">Unhide</button>` : ""}</div>
      <button type="button" class="adx-card-vis${p.online === false ? " is-off" : ""}" data-vis="${JA.escape(p.id)}" aria-label="${(p.online === false ? "Show " : "Hide ") + JA.escape(p.name)}" title="${p.online === false ? "Show on website" : "Hide from website"}"><svg viewBox="0 0 24 24">${p.online === false ? '<path d="M3 3l18 18M10.5 10.7a2.5 2.5 0 003.4 3.4M7 12a7.5 7.5 0 0113.2-2.4M4.5 8.6A10.5 10.5 0 0012 17.5c1.2 0 2.4-.2 3.4-.6M9.9 5.2A10.5 10.5 0 0112 5c2.9 0 5.6 1.4 7.5 3.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>' : '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8" fill="none" stroke="#fff" stroke-width="1.6"/>'}</svg></button>
      <button type="button" class="adx-card-del" data-del="${JA.escape(p.id)}" aria-label="Permanently delete ${JA.escape(p.name)}" title="Permanently delete"><svg viewBox="0 0 24 24"><path d="M6 7h12M9 7V5h6v2m-8 0l1 13h8l1-13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button>
    </article>`;
  }).join("");
  const grid = document.getElementById("prod-grid");
  const emptyCopy = (typeof prodStock === "string" && prodStock === "out")
    ? "No out-of-stock products here — every piece in this view has stock."
    : (prodView === "hidden"
      ? "No hidden products — every piece in the catalogue is live."
      : (prodView === "live"
        ? "No live products in this view yet."
        : "No products match that search."));
  if (grid) grid.innerHTML = cards || `<p class="empty">${emptyCopy}</p>`;
  // The catalogue counters ALWAYS speak about the whole catalogue, never only
  // the filtered slice: a hidden product must never look missing. The tab
  // badges and the header line share the same numbers.
  const liveCount = all.filter((p) => p.online !== false).length;
  const hiddenCount = all.length - liveCount;
  // The out-of-stock count is catalogue-wide, never page-wide: it is the
  // owner's restock to-do list, and it has to be the same number on every tab.
  const outCount = totalOutOfStock(all);
  const setText = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(value);
  };
  setText("prod-count", total);
  setText("prod-count-all", all.length);
  setText("prod-count-live", liveCount);
  setText("prod-count-hidden", hiddenCount);
  setText("prod-count-out", outCount);
  setText("prod-tab-all", all.length);
  setText("prod-tab-live", liveCount);
  setText("prod-tab-hidden", hiddenCount);
  setText("prod-stock-out", outCount);
  const stockFilter = typeof prodStock === "string" ? prodStock : "all";
  document.querySelectorAll("[data-prod-view]").forEach((b) => {
    const active = String(b.getAttribute("data-prod-view")) === prodView;
    b.classList.toggle("is-on", active);
    if (b.getAttribute("role") === "tab") b.setAttribute("aria-selected", active ? "true" : "false");
  });
  // The Out of Stock quick filter is a toggle, not a tab: it lights up red
  // while it is filtering and reads muted when the catalogue is fully stocked.
  document.querySelectorAll("[data-prod-stock]").forEach((b) => {
    const on = String(b.getAttribute("data-prod-stock") || "") === "out" && stockFilter === "out";
    b.classList.toggle("is-on", on);
    b.classList.toggle("is-clear", outCount === 0 && !on);
    if (b.hasAttribute("aria-pressed")) b.setAttribute("aria-pressed", on ? "true" : "false");
  });
  const none = document.getElementById("prod-none");
  if (none) none.hidden = total > 0;
  const pager = document.getElementById("prod-pager");
  if (pager) {
    if (pages <= 1) pager.innerHTML = "";
    else {
      const nums = [];
      for (let n = 1; n <= pages; n++) {
        if (n === 1 || n === pages || Math.abs(n - prodPage) <= 1) nums.push(n);
        else if (nums[nums.length - 1] !== "…") nums.push("…");
      }
      pager.innerHTML = `<div class="adx-pager"><button type="button" ${prodPage <= 1 ? "disabled" : ""} data-prod-goto="${prodPage - 1}">‹ Prev</button>${nums.map((n) => n === "…" ? `<span class="gap">…</span>` : `<button type="button" class="${n === prodPage ? "is-on" : ""}" data-prod-goto="${n}">${n}</button>`).join("")}<button type="button" ${prodPage >= pages ? "disabled" : ""} data-prod-goto="${prodPage + 1}">Next ›</button></div>`;
      pager.querySelectorAll("[data-prod-goto]").forEach((b) => {
        b.addEventListener("click", () => {
          const pg = Number(b.getAttribute("data-prod-goto"));
          if (!isNaN(pg)) { prodPage = pg; renderProdGrid(); bindProdGridEvents(); }
        });
      });
    }
  }
  updateProductBulkUI();
}
function updateProductBulkUI() {
  const bar = $("#product-bulk");
  if (!bar) return;
  const valid = new Set(JA.products().map((p) => String(p.id)));
  selectedProductIds.forEach((id) => { if (!valid.has(String(id))) selectedProductIds.delete(id); });
  const count = selectedProductIds.size;
  bar.hidden = !count;
  const label = $("#products-selected-count"); if (label) label.textContent = count;
  const visible = [...($("#prod-grid")?.querySelectorAll("[data-prod-select]") || [])];
  const select = $("#products-select-visible");
  if (select) { const n = visible.filter((input) => selectedProductIds.has(String(input.dataset.prodSelect))).length; select.checked = visible.length > 0 && n === visible.length; select.indeterminate = n > 0 && n < visible.length; }
}
function bindProductSelection() {
  document.querySelectorAll("#prod-grid [data-prod-select]").forEach((input) => {
    input.onchange = () => {
      const id = String(input.dataset.prodSelect);
      if (input.checked) selectedProductIds.add(id); else selectedProductIds.delete(id);
      updateProductBulkUI();
    };
    input.onclick = (e) => e.stopPropagation();
  });
  const select = $("#products-select-visible");
  if (select) select.onchange = () => {
    $("#prod-grid")?.querySelectorAll("[data-prod-select]").forEach((input) => {
      const id = String(input.dataset.prodSelect);
      if (select.checked) selectedProductIds.add(id); else selectedProductIds.delete(id);
      input.checked = select.checked;
    });
    updateProductBulkUI();
  };
}
function bindProductBulk() {
  const bar = $("#product-bulk"); if (!bar || bar.dataset.bound === "1") return;
  bar.dataset.bound = "1";
  bar.addEventListener("click", async (e) => {
    const button = e.target.closest("[data-product-bulk]"); if (!button) return;
    const action = button.dataset.productBulk;
    if (action === "clear") { selectedProductIds.clear(); renderProdGrid(); bindProdGridEvents(); return; }
    if (action === "select-visible") {
      $("#prod-grid")?.querySelectorAll("[data-prod-select]").forEach((input) => { selectedProductIds.add(String(input.dataset.prodSelect)); input.checked = true; });
      updateProductBulkUI(); return;
    }
    const products = [...selectedProductIds].map((id) => JA.product(id)).filter(Boolean);
    if (!products.length) return;
    if (action === "delete") {
      if (!confirm(`Permanently delete ${products.length} selected product${products.length === 1 ? "" : "s"}? Their records and any unshared photos will be destroyed for good. They will not go to Trash and cannot be restored. Use Hide selected if you only want to remove them from view temporarily.`)) return;
      button.disabled = true;
      const results = await Promise.all(products.map((p) => JA.removeProduct(p.id)));
      button.disabled = false;
      const ok = results.filter((r) => r && r.ok !== false).length;
      const queued = results.filter((r) => r && r.ok !== false && r.queued).length;
      selectedProductIds.clear(); (ok === products.length ? JA.success : JA.toast)(`${ok} product${ok === 1 ? "" : "s"} permanently deleted${queued ? " (files purging in the background)" : ""}${ok < products.length ? ` · ${products.length - ok} failed` : ""}.`);
      renderProdGrid(); bindProdGridEvents(); return;
    }
    const online = action === "show";
    if (!confirm(`${online ? "Show" : "Hide"} ${products.length} selected product${products.length === 1 ? "" : "s"} on the website?`)) return;
    button.disabled = true;
    const results = await Promise.all(products.map((p) => JA.upsertProduct({ ...p, online })));
    button.disabled = false;
    const ok = results.filter((r) => r && r.ok !== false).length;
    selectedProductIds.clear(); (ok === products.length ? JA.success : JA.toast)(`${ok} product${ok === 1 ? "" : "s"} updated${ok < products.length ? ` · ${products.length - ok} failed` : ""}.`);
    renderProdGrid(); bindProdGridEvents();
  });
}
function bindProdGridEvents() {
  document.querySelectorAll("#prod-grid [data-edit]").forEach((b) => {
    const open = () => { rememberProductsReturn(); editingId = b.dataset.edit; paintDesk("products"); window.scrollTo({ top: 0, behavior: "smooth" }); };
    b.onclick = open;
    b.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } };
  });
  // Explicit Hide / Show toggle on every product card (owner request
  // 2026-10-07). Hiding removes the piece from storefront categories and
  // search without deleting it or resetting its inventory metrics.
  document.querySelectorAll("#prod-grid [data-vis]").forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const id = String(b.dataset.vis);
      const product = JA.product(id);
      if (!product) return;
      const hiding = product.online !== false;
      b.disabled = true;
      const res = await JA.upsertProduct({ ...product, online: !hiding });
      b.disabled = false;
      if (!res || res.ok === false) {
        JA.toast((res && res.error) || "Could not change the visibility. No changes were made.");
      } else {
        JA.success(hiding ? "Hidden from the website — customers no longer see it." : "Back on the website.");
      }
      renderProdGrid(); bindProdGridEvents();
    };
  });
  // One-tap unhide from the Hidden / Drafts tab. The card stays in the same
  // listing until the repaint removes it, so the green confirmation lands on
  // the page the owner is already looking at.
  document.querySelectorAll("#prod-grid [data-unhide]").forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const id = String(b.dataset.unhide);
      const product = JA.product(id);
      if (!product) return;
      b.disabled = true;
      const res = await JA.upsertProduct({ ...product, online: true });
      b.disabled = false;
      if (!res || res.ok === false) {
        JA.toast((res && res.error) || "Could not unhide that product. No changes were made.");
        return;
      }
      JA.success("Product is live again — customers can see it now.");
      renderProdGrid(); bindProdGridEvents();
    };
  });
  // The All / Live / Hidden-Drafts tabs. repaint the whole desk so the
  // counters, the heading and the empty state all agree with the new view.
  document.querySelectorAll("[data-prod-view]").forEach((b) => {
    b.onclick = (e) => {
      const view = String(b.getAttribute("data-prod-view") || "all");
      if (PRODUCT_VIEWS.indexOf(view) < 0 || view === prodView) return;
      e.preventDefault();
      prodView = view;
      prodPage = 1;
      selectedProductIds.clear();
      paintDesk("products");
      window.scrollTo({ top: 0, behavior: "smooth" });
    };
  });
  // The Out of Stock quick filter. The chip toggles; the link in the counter
  // line only ever turns the filter ON (it is the number the owner taps when a
  // restock is due). Ticking products is cleared with the page, because a
  // selection made on a filtered list must not survive into a list where those
  // rows are no longer visible.
  document.querySelectorAll("[data-prod-stock]").forEach((b) => {
    b.onclick = (e) => {
      e.preventDefault();
      const wanted = String(b.getAttribute("data-prod-stock") || "all");
      const toggles = b.getAttribute("data-toggle-stock") === "1";
      const next = (toggles && wanted === prodStock) ? "all" : wanted;
      const value = PRODUCT_STOCK_FILTERS.indexOf(next) >= 0 ? next : "all";
      if (value === prodStock) return;
      prodStock = value;
      prodPage = 1;
      selectedProductIds.clear();
      paintDesk("products");
      window.scrollTo({ top: 0, behavior: "smooth" });
    };
  });
  document.querySelectorAll("#prod-grid [data-del]").forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      if (confirm("Permanently delete this product? Its record and any unshared photos will be destroyed for good. It will not go to Trash and cannot be restored. Use Hide if you only want it off the website temporarily.")) {
        const res = await JA.removeProduct(b.dataset.del);
        if (!res || res.ok === false) {
          JA.toast((res && res.error) || "Could not permanently delete the product. No changes were made.");
          renderProdGrid(); bindProdGridEvents();   // the server list is still the truth
          return;
        }
        JA.success(res.queued
          ? "Permanently deleted — photos are purging in the background."
          : "Permanently deleted.");
        editingId = null;
        renderProdGrid(); bindProdGridEvents();
        refreshTrashCount();
      }
    };
  });
  bindProductSelection();
  bindProductBulk();
}
function productsTable() {
  const all = JA.products();
  const cats = JA.categories ? JA.categories() : JA.CATEGORIES;
  const catName = (id) => (cats.find((c) => c.id === id) || {}).name || id || "";
  const activeCategory = String(dashCat || prodCatSel || "");
  const catOpts = cats.map((c) => `<option value="${JA.escape(c.id)}" ${activeCategory === c.id ? "selected" : ""}>${JA.escape(c.name)}</option>`).join("");
  const backBtn = dashCat ? `<button type="button" class="btn btn-line" id="back-all-products">← All products</button>` : "";
  const exportBtn = `<a class="btn btn-line" href="api/admin/products.csv" download="jaura-products.csv">Export CSV</a>`;
  const trashBtn = `<button type="button" class="btn btn-line" id="open-trash" aria-controls="trash-drawer">🗑 Legacy Trash <span id="trash-count" class="adx-trash-count" hidden>0</span></button>`;
  const liveCount = all.filter((p) => p.online !== false).length;
  const hiddenCount = all.length - liveCount;
  // Catalogue-wide restock counter: every sold-out piece, hidden ones included,
  // so the same number is stated on the chip, the counter line and every tab.
  const outCount = totalOutOfStock(all);
  const stockOn = String(prodStock || "all") === "out";
  const filteredNote = (activeCategory ? ` · <strong>${JA.escape(catName(activeCategory))}</strong>` : "")
    + (stockOn ? " · <strong>Out of stock</strong>" : "");
  const qVal = JA.escape(prodSearchQ);
  const pendingSync = JA.syncPending ? JA.syncPending() : 0;
  const syncBanner = `<div class="admin-card" id="products-sync-banner" ${pendingSync ? "" : "hidden"} style="margin:10px 0;padding:12px 14px"><p class="admin-note" id="products-sync-note" style="margin:0 0 8px">${pendingSync} product change(s) saved on this device are waiting to sync to the live website.</p><button type="button" class="btn btn-line" id="sync-products-now">Sync to live store</button></div>`;
  const viewTab = (id, label, count) =>
    `<button type="button" role="tab" data-prod-view="${id}" class="${prodView === id ? "is-on" : ""}" aria-selected="${prodView === id ? "true" : "false"}">${label} <b id="prod-tab-${id}">${count}</b></button>`;
  return `<div class="adx-list-head">
      <button type="button" class="btn adx-add-btn" id="add-product">+ New Product</button>
      ${backBtn}
      ${trashBtn}
      ${exportBtn}
      ${syncBanner}
      <div class="adx-filterbar">
        <div class="adx-viewtabs" role="tablist" aria-label="Product visibility">
          ${viewTab("all", "All", all.length)}${viewTab("live", "Live", liveCount)}${viewTab("hidden", "Hidden / Drafts", hiddenCount)}
        </div>
        <!-- One-tap restock list. Stays visible (and countable) on every tab,
             and composes with the search box, the category and the tab so
             "sold out", "sold out in bags" and "sold out and hidden" are all
             reachable without leaving this screen. -->
        <button type="button" class="adx-oos-chip${stockOn ? " is-on" : ""}${outCount === 0 && !stockOn ? " is-clear" : ""}" data-prod-stock="out" data-toggle-stock="1" aria-pressed="${stockOn ? "true" : "false"}" aria-controls="prod-grid">Out of Stock <b id="prod-stock-out">${outCount}</b></button>
      </div>
      <div class="adx-filters">
        <input id="prod-search" type="search" placeholder="Search products…" autocomplete="off" value="${qVal}" />
        <select id="prod-cat" aria-label="Filter by category"><option value="">All categories</option>${catOpts}</select>
        <select id="prod-sort" class="adx-sort" aria-label="Sort products by date added">
          <option value="newest"${prodSort === "oldest" ? "" : " selected"}>Newest to Oldest</option>
          <option value="oldest"${prodSort === "oldest" ? " selected" : ""}>Oldest to Newest</option>
        </select>
        <label class="adx-select-all"><input type="checkbox" id="products-select-visible" /> Select visible</label>
      </div>
      <div class="adx-bulkbar" id="product-bulk" hidden><strong><span id="products-selected-count">0</span> selected</strong><button type="button" class="btn btn-line" data-product-bulk="select-visible">Select visible</button><button type="button" class="btn btn-line" data-product-bulk="show">Show selected</button><button type="button" class="btn btn-line" data-product-bulk="hide">Hide selected</button><button type="button" class="btn btn-line btn-danger" data-product-bulk="delete">Permanently delete selected</button><button type="button" class="au-link-btn" data-product-bulk="clear">Clear selection</button></div>
      <p class="adx-count"><b><span id="prod-count-all">${all.length}</span> Products</b>: <span id="prod-count-live">${liveCount}</span> Active, <button type="button" class="au-cats-link" data-prod-view="hidden"><span id="prod-count-hidden">${hiddenCount}</span> Hidden</button>, <button type="button" class="au-cats-link adx-oos-link" data-prod-stock="out"><span id="prod-count-out">${outCount}</span> Out of stock</button> · <span id="prod-count">${all.length}</span> shown${filteredNote} · <button type="button" class="au-cats-link" data-tab="categories">Manage categories</button></p>
    </div>
    <div class="adx-trash-drawer" id="trash-drawer" hidden></div>
    <div class="adx-grid" id="prod-grid"></div>
    <p class="empty" id="prod-none" hidden>No products match that search.</p>
    <div id="prod-pager"></div>`;
}

/* ------------------------------------------------------------------ *
 * The legacy Trash / Recycler. Products deleted before the owner switched
 * the main Delete controls to immediate permanent deletion may still be
 * waiting here. They remain excluded from every active listing (so counts
 * never inflate), and each one can be restored intact or permanently
 * purged by hand. New product deletions never arrive here.
 * ------------------------------------------------------------------ */
async function refreshTrashCount() {
  const badge = $("#trash-count");
  if (!badge) return;
  try {
    const d = await timedFetch("api/admin/products/trash", { cache: "no-store" });
    const data = d.ok ? await d.json() : null;
    const count = Number((data || {}).count || 0);
    badge.textContent = count;
    badge.hidden = count === 0;
  } catch (e) { /* the count is informational; never block the list */ }
}

async function toggleTrashDrawer() {
  const drawer = $("#trash-drawer");
  if (!drawer) return;
  if (!drawer.hidden) { drawer.hidden = true; return; }
  drawer.hidden = false;
  await renderTrashDrawer();
}

async function renderTrashDrawer() {
  const drawer = $("#trash-drawer");
  if (!drawer) return;
  drawer.innerHTML = `<p class="empty">Loading the Trash…</p>`;
  let data = null;
  try {
    const res = await timedFetch("api/admin/products/trash", { cache: "no-store" });
    if (res.ok) data = await res.json();
  } catch (e) { data = null; }
  if (!data || data.ok === false) {
    drawer.innerHTML = `<p class="empty">Could not load the Trash. ${esc((data && data.error) || "")}</p>`;
    return;
  }
  const rows = data.items || [];
  if (!rows.length) {
    drawer.innerHTML = `<p class="empty">The Legacy Trash is empty. Only products deleted before immediate permanent deletion was enabled can appear here; new product deletions are permanent and never come to Trash.</p>`;
    return;
  }
  drawer.innerHTML = `
    <div class="adx-trash-head">
      <strong>Legacy Trash / Recycler — ${rows.length} item${rows.length === 1 ? "" : "s"}</strong>
      <span>These older deleted products are excluded from the storefront, search and inventory counts. Restore brings one back exactly as it was; Permanently Delete purges it forever. New deletions from the product list are permanent immediately and do not come here.</span>
    </div>
    <div class="adx-trash-grid">${rows.map((row) => `
      <article class="adx-trash-card">
        <div class="adx-trash-pic"><img src="${JA.asset(row.image)}" alt="" loading="lazy" onerror="fallbackImg(event)" /></div>
        <div class="adx-trash-body">
          <strong>${esc(row.name || row.id)}</strong>
          <small>${esc(row.sku || "")}${row.sku ? " · " : ""}${esc(String(row.deletedAt || "").slice(0, 10))}${row.stock ? ` · ${Number(row.stock)} in stock` : ""}</small>
        </div>
        <div class="adx-trash-actions">
          <button type="button" class="btn btn-line" data-trash-restore="${esc(row.id)}">Restore</button>
          <button type="button" class="btn btn-line btn-danger" data-trash-purge="${esc(row.id)}">Permanently delete</button>
        </div>
      </article>`).join("")}</div>`;
  drawer.querySelectorAll("[data-trash-restore]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        const res = await window.JA_NET.api(`api/admin/products/trash/${encodeURIComponent(b.dataset.trashRestore)}/restore`, { method: "POST", json: {} });
        if (res && res.ok === false) throw new Error(res.error || "Could not restore.");
        JA.success("Restored — the product is back on the website.");
        await JA.reloadCatalog();
        renderProdGrid(); bindProdGridEvents();
        await renderTrashDrawer();
        refreshTrashCount();
      } catch (err) {
        b.disabled = false;
        JA.toast(err.message || "Could not restore that product.");
      }
    };
  });
  drawer.querySelectorAll("[data-trash-purge]").forEach((b) => {
    b.onclick = async () => {
      if (!confirm("Permanently delete this product? The record, its photos and its inventory metrics are destroyed for good. This cannot be undone.")) return;
      b.disabled = true;
      try {
        const res = await window.JA_NET.api(`api/admin/products/trash/${encodeURIComponent(b.dataset.trashPurge)}`, { method: "DELETE" });
        if (res && res.ok === false) throw new Error(res.error || "Could not permanently delete.");
        JA.success("Permanently deleted.");
        await renderTrashDrawer();
        refreshTrashCount();
      } catch (err) {
        b.disabled = false;
        JA.toast(err.message || "Could not permanently delete that product.");
      }
    };
  });
}
function applyProductFilter(e) {
  const qEl = document.getElementById("prod-search");
  const cEl = document.getElementById("prod-cat");
  const sEl = document.getElementById("prod-sort");
  const categoryChanged = !!(e && e.target && e.target.id === "prod-cat");
  const sortChanged = !!(e && e.target && e.target.id === "prod-sort");
  // A sort change only reorders the rows already on the desk: the search box,
  // the category, the visibility tab and the stock filter all stay exactly as
  // the owner left them. Ticked products stay ticked - they are still visible,
  // just in a different place - and the list returns to page one so the newest
  // piece cannot sit on a page that the old order had put off screen.
  if (sortChanged) {
    const wanted = String((sEl && sEl.value) || "").toLowerCase();
    const sorts = typeof PRODUCT_SORTS === "undefined" ? ["newest", "oldest"] : PRODUCT_SORTS;
    prodSort = sorts.indexOf(wanted) >= 0 ? wanted : "newest";
    prodPage = 1;
    renderProdGrid(); bindProdGridEvents();
    return;
  }
  // A category opened from /admin/categories or a deep link pins dashCat.
  // The select is the new explicit choice when it changes, including the
  // empty "All categories" value; the old pin must not keep winning.
  if (categoryChanged) dashCat = "";
  selectedProductIds.clear();
  prodSearchQ = String(qEl?.value || "").toLowerCase().trim();
  prodCatSel = String(cEl?.value || "");
  prodPage = 1;
  if (categoryChanged) {
    // Rebuild the heading/count as well as the list so it cannot still name
    // the category that was pinned before this selection.
    paintDesk("products");
    const selected = document.getElementById("prod-cat");
    if (selected) selected.value = prodCatSel;
    return;
  }
  renderProdGrid(); bindProdGridEvents();
}

function esc(v) { return JA.escape(String(v == null ? "" : v)); }

/* ---- Store-Wide Flash Sale datetime helpers (Admin -> Marketing) ----
 *
 * The owner types the start/end in HER OWN clock (datetime-local). The
 * setting is stored as UTC ISO-8601 so the server's window check is
 * unambiguous for every visitor, and read back into the owner's local
 * clock. A blank box means "no gate on that side". */
function localInputValue(iso) {
  const raw = String(iso == null ? "" : iso).trim();
  if (!raw) return "";
  const d = new Date(/([zZ]|[+-]\d\d:?\d\d)$/.test(raw) ? raw : raw + "Z");
  if (!Number.isFinite(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function isoFromLocal(local) {
  const raw = String(local == null ? "" : local).trim();
  if (!raw) return "";
  const d = new Date(raw);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 19) : "";
}
function dtValue(local) {
  const raw = String(local == null ? "" : local).trim();
  if (!raw) return null;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? t : null;
}

/** A fetch that can never hang a dashboard poll.
 *
 *  The admin page refreshes live visitors, receipts, sales and settings on
 *  timers. A plain fetch() with no signal can wait forever on a flaky mobile
 *  connection, and the timers then stack request on request until the tab
 *  feels dead ("Could not reach the server"). Every timer-driven call goes
 *  through here, with the timeout dropped only on engines that have no
 *  AbortSignal.timeout (where the old behaviour is the safe fallback). */
function timedFetch(url, options = {}, ms = 8000) {
  const opts = Object.assign({ credentials: "same-origin" }, options);
  if (!opts.signal && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    opts.signal = AbortSignal.timeout(ms);
  }
  return fetch(url, opts);
}
// One small product photo for an order line. Used by the order list and the
// fulfillment view so the person packing the parcel can match the piece
// without reading the whole line. A line whose product has no photo (or an
// order placed before the field existed) falls back to the shop's branded
// placeholder instead of leaving a hole in the row.
function orderItemThumb(item) {
  const raw = String((item && item.image) || "").trim() || "images/products/_placeholder.jpg";
  // A plain <img> with the shop's own onerror handler: fallbackImg swaps in the
  // branded placeholder AND reports a genuinely missing photo to the server.
  // A <picture> with a .400w.webp <source> is deliberately NOT used here - a
  // source that 404s breaks the image instead of falling back, and it would
  // also make the photo-healing report fire for a companion that simply does
  // not exist yet (see tests/test_photo_fix.py).
  return `<img class="order-item-thumb" src="${esc(JA.asset(raw))}" alt="" ` +
    `width="40" height="40" loading="lazy" decoding="async" onerror="fallbackImg(event)" />`;
}
// How many rows the Dashboard's long lists show before the "show all" toggle
// (owner request 2026-11-16 — three to five keeps them short on a phone).
const DASH_LIST_LIMIT = 5;

/** The one-tap "show all / show less" control under a truncated list. */
function dashListToggle(key, total) {
  if (!total || (!dashShowAll[key] && total <= DASH_LIST_LIMIT)) return "";
  const label = dashShowAll[key] ? `Show top ${DASH_LIST_LIMIT}` : `Show all ${total} →`;
  return `<button type="button" class="au-link-btn adx-list-more" data-dash-more="${esc(key)}" aria-expanded="${Boolean(dashShowAll[key])}">${esc(label)}</button>`;
}

/* =====================================================================
 * ROUND 3 · HOME AND MONEY (owner directive 2026-12-27)
 *
 * The admin is meant to answer two questions on a phone, in one glance:
 *
 *   Home  - how much did I sell today, what did I keep, what came in, what
 *           still has to leave the shop.
 *   Money - sales, supplier cost, expenses and net profit for today / week /
 *           month / year, with N naira and F CFA ALWAYS kept apart.
 *
 * Both pages are painted from the server answers (/api/admin/home and
 * /api/admin/money), never from numbers this browser made up: the owner
 * checks the shop from two phones and the desk from a laptop, and they must
 * agree. The one rule that shapes every card below: an order with no supplier
 * cost never looks like pure profit. It is counted as "waiting for a cost",
 * with how many orders and how much money are waiting, until the owner types
 * the cost in.
 * ===================================================================== */
const HOME_SECTIONS = [["sales", "Today's sales"], ["profit", "Net profit"],
  ["newOrders", "New orders"], ["toDeliver", "To deliver"]];
const MONEY_PERIODS = [["today", "Today"], ["week", "Week"],
  ["month", "Month"], ["year", "Year"]];
let moneyPeriod = "month";
let moneyCache = null;
let moneyExpenses = [];
let moneyBusy = false;

function cashText(value, currency) {
  const n = Math.round(Number(value) || 0);
  const sign = n < 0 ? "−" : "";
  const body = Math.abs(n).toLocaleString("en-US");
  return `${sign}${currency === "CFA" ? "F CFA" : "₦"} ${body}`;
}
function todayLong() {
  return new Date().toLocaleDateString(undefined,
    { weekday: "long", day: "numeric", month: "long" });
}
function shortDay(iso) {
  const raw = String(iso || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return "";
  const d = new Date(raw + "T00:00:00");
  return isNaN(d.getTime()) ? ""
    : d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/* ------------------------------------------------------------------- home */
function homePanel() {
  return `
    <section class="hm">
      <p class="hm-today">${esc(todayLong())}</p>
      <div class="hm-cards" id="home-cards">
        ${HOME_SECTIONS.map(([key, label]) => `<article class="hm-card" data-card="${key}">
          <span>${esc(label)}</span><b>…</b><i></i></article>`).join("")}
      </div>
      <div class="hm-actions">
        <button type="button" class="btn hm-primary" data-open-add-order>Add order</button>
        <button type="button" class="btn btn-line" data-tab="orders">See orders</button>
      </div>
      <div class="hm-note" id="home-note" role="status" aria-live="polite"></div>
      <div class="hm-sheets" id="home-sheets"></div>
    </section>`;
}
function homeCardSet(key, main, sub, note) {
  const card = document.querySelector(`#home-cards [data-card="${key}"]`);
  if (!card) return;
  card.innerHTML = `<span>${esc((HOME_SECTIONS.find((s) => s[0] === key) || [])[1] || "")}</span>`
    + `<b>${esc(main)}</b><i>${esc(sub || "")}</i>${note ? `<em>${esc(note)}</em>` : ""}`;
}
function sheetsLine(sheets) {
  if (!sheets) return "";
  const connected = sheets.connected || (sheets.token && sheets.token.ready);
  const when = sheets.lastSync && sheets.lastSync.at
    ? ` · last sync ${esc(String(sheets.lastSync.at).slice(0, 16).replace("T", " "))}`
    : "";
  const auto = sheets.autoSync === false
    ? "Automatic sync is off." : "New orders and expenses sync by themselves.";
  // The line is also the door to the four-step checklist: "Drive is not
  // connected" is only useful if the owner can see WHICH step failed.
  return connected
    ? `<p class="hm-sheet-line"><span class="hm-dot is-ok" aria-hidden="true"></span>Google Sheets connected${when}. ${esc(auto)} <button type="button" class="au-link-btn" data-sheets-check>Check</button></p>`
    : `<p class="hm-sheet-line is-off"><span class="hm-dot" aria-hidden="true"></span>Google Sheets is not connected. ${esc(auto)} <button type="button" class="au-link-btn" data-sheets-check>Why? Fix it →</button></p>`;
}
function sheetsStepHTML(step) {
  const ok = !!step.ok;
  return `<li class="gs-step${ok ? " is-ok" : " is-off"}">
    <i aria-hidden="true">${ok ? "✓" : "!"}</i>
    <div><strong>${esc(step.label || step.key || "Check")}</strong>
      <span>${esc(step.detail || "")}</span>
      ${step.action && !ok ? `<em>${esc(step.action)}</em>` : ""}</div>
  </li>`;
}
async function openSheetsSheet() {
  const sheet = moneySheet("Google Sheets sync", `
    <div id="sheets-check" class="gs-check"><p class="empty">Checking the connection…</p></div>
    <div class="mn-form-actions" style="margin-top:14px">
      <a class="btn hm-primary" href="/api/admin/accounting/google/connect">Connect Google</a>
      <button type="button" class="btn btn-line" data-sheets-rerun>Check again</button>
    </div>
    <p class="mn-hint">Orders and expenses are written to your sheets automatically, once each,
      as soon as the four checks below pass. Nothing is written twice.</p>`);
  const run = async () => {
    const host = sheet.querySelector("#sheets-check");
    if (host) host.innerHTML = `<p class="empty">Checking the connection…</p>`;
    let data = null;
    try {
      data = await window.JA_NET.api("api/admin/accounting/google/verify");
    } catch (err) {
      if (host) host.innerHTML = `<p class="mn-error" role="alert">The check could not run: ${esc(String((err && err.message) || "network error"))}</p>`;
      return;
    }
    const check = (data && (data.verification || data.google)) || {};
    const steps = check.steps || [];
    if (host) {
      host.innerHTML = steps.length
        ? `<ul class="gs-steps">${steps.map(sheetsStepHTML).join("")}</ul>`
        : `<p class="mn-error">Google Sheets returned no checks. This is not an all-clear.</p>`;
    }
    if (data && data.google) {
      const line = $("#home-sheets");
      if (line) line.innerHTML = sheetsLine(data.google);
    }
  };
  sheet.querySelectorAll("[data-sheets-rerun]").forEach((b) => { b.onclick = run; });
  await run();
}
async function fillHome() {
  const cards = $("#home-cards");
  if (!cards) return;
  let data = null;
  try {
    data = await window.JA_NET.api("api/admin/home");
  } catch (err) {
    const detail = String((err && (err.message || (err.data && err.data.error))) || "").trim();
    const note = $("#home-note");
    if (note) note.innerHTML = `<p class="hm-error" role="alert"><strong>Today's numbers could not load.</strong> ${esc(detail || "Check the connection and try again.")} This is not an all-clear.</p>`;
    return;
  }
  const home = (data && data.home) || {};
  const sales = home.sales || {}, profit = home.profit || {};
  const done = home.profitComplete || {};
  const waiting = home.costNeeded || { orders: 0, sales: {} };
  const today = shortDay(home.date) || "";
  homeCardSet("sales", cashText(sales.NGN, "NGN"), cashText(sales.CFA, "CFA"),
    home.confirmedToday ? `${home.confirmedToday} order(s) confirmed` : "No confirmed order yet");
  homeCardSet("profit", cashText(profit.NGN, "NGN"), cashText(profit.CFA, "CFA"),
    done.NGN === false ? "Not final — a cost is missing" : "Sales − supplier cost − expenses");
  homeCardSet("newOrders", String(Number(home.newOrders) || 0), "waiting for you",
    (Number(home.newOrders) || 0) ? "Confirm or decline" : "Nothing pending");
  homeCardSet("toDeliver", String(Number(home.toDeliver) || 0), "confirmed, not delivered",
    (Number(home.toDeliver) || 0) ? "Tap Orders to deliver" : "All delivered");
  const note = $("#home-note");
  if (note) {
    const count = Number(waiting.orders) || 0;
    note.innerHTML = count
      ? `<p class="hm-waiting" role="status"><strong>${count} order(s) have no supplier cost.</strong>
           ${esc(cashText((waiting.sales || {}).NGN, "NGN"))} and ${esc(cashText((waiting.sales || {}).CFA, "CFA"))}
           of sales are left out of net profit until you add it.
           <button type="button" class="au-link-btn" data-tab="money">Add the cost →</button></p>`
      : `<p class="hm-clear">${today ? esc(today) + " is fully costed" : "Everything is costed"} — every confirmed sale has its supplier cost.</p>`;
    // The waiting note paints AFTER paintDesk() bound the docks, so its own
    // "Add the cost →" jump has to be wired here.
    note.querySelectorAll("[data-tab]").forEach((b) => {
      b.onclick = () => paintDesk(b.dataset.tab);
    });
  }
  const sheets = $("#home-sheets");
  if (sheets) {
    sheets.innerHTML = sheetsLine(data && data.sheets);
    sheets.querySelectorAll("[data-sheets-check]").forEach((b) => { b.onclick = openSheetsSheet; });
  }
}

/* ------------------------------------------------------------------ money */
function moneyPanel() {
  return `
    <section class="mn">
      <div class="mn-top">
        <div class="mn-periods" role="group" aria-label="Money period">
          ${MONEY_PERIODS.map(([key, label]) => `<button type="button" class="mn-chip${moneyPeriod === key ? " is-on" : ""}" data-money-period="${key}">${esc(label)}</button>`).join("")}
        </div>
      </div>
      <div class="mn-actions">
        <button type="button" class="btn hm-primary" data-open-add-expense>Add expense</button>
        <button type="button" class="btn btn-line" data-open-add-order>Add order</button>
      </div>
      <div id="money-body"><p class="empty">Adding up…</p></div>
    </section>`;
}
function moneyCurrencyBlock(cur, block, money) {
  const waiting = (block.costNeeded || { orders: 0 });
  const rows = [
    ["Sales", block.sales],
    ["Supplier cost", block.supplierCost],
    ["Expenses", block.expenses],
  ];
  if (Number(block.refunds)) rows.push(["Refunds returned", -Math.abs(Number(block.refunds))]);
  const flags = [];
  if (Number(waiting.orders)) {
    flags.push(`<p class="mn-flag">${Number(waiting.orders)} order(s) waiting for a supplier cost: ${esc(cashText((waiting.sales || 0), cur))} left out of profit.</p>`);
  }
  if (Number(block.refundDue)) {
    flags.push(`<p class="mn-flag is-due">Refund due: ${esc(cashText(block.refundDue, cur))} — paid money not yet returned.</p>`);
  }
  if (Number(block.costEstimated && block.costEstimated.orders)) {
    flags.push(`<p class="mn-flag">${Number(block.costEstimated.orders)} order(s) use an estimated cost.</p>`);
  }
  return `<article class="mn-block" data-currency="${cur}">
      <header>
        <div><span class="mn-cur">${cur === "CFA" ? "F CFA" : "Naira"}</span><small>${esc(money.periodLabel || "")}</small></div>
        <div class="mn-net"><b>${esc(cashText(block.netProfit, cur))}</b><small>Net profit</small></div>
      </header>
      <dl>${rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(cashText(value, cur))}</dd></div>`).join("")}
        <div class="mn-net-row"><dt>Net profit</dt><dd>${esc(cashText(block.netProfit, cur))}</dd></div>
      </dl>
      ${flags.join("")}
    </article>`;
}
function moneyWaitingHTML(waiting) {
  const count = Number((waiting || {}).orders) || 0;
  if (!count) {
    return `<section class="mn-waiting is-clear"><h3>Supplier costs</h3>
      <p>Every confirmed sale has a cost, so net profit is complete.</p></section>`;
  }
  const money = waiting.sales || {};
  const rows = (waiting.products || []).slice(0, 40).map((row) => {
    const sales = row.sales || {};
    const amount = ["NGN", "CFA"].filter((c) => Number(sales[c]))
      .map((c) => cashText(sales[c], c)).join(" · ");
    const suggested = Number(row.suggested) || 0;
    return `<li data-cost-row="${esc(row.productId)}" data-cost-variant="${esc(row.variant || "")}">
      <div><strong>${esc(row.name || row.productId || "Item")}</strong>
        <small>${row.variant ? esc(row.variant) + " · " : ""}${Number(row.orders) || 0} order(s) · ${Number(row.qty) || 0} item(s)</small>
        <small class="mn-wait-amount">${esc(amount)} of sales</small></div>
      <div class="mn-cost-form">
        <input type="number" min="0" step="1" inputmode="numeric"
               placeholder="${suggested ? "e.g. " + suggested : "Cost in NGN"}"
               aria-label="Supplier cost per item in NGN for ${esc(row.name || row.productId)}" />
        <button type="button" class="btn btn-line" data-save-cost="${esc(row.productId)}">Save</button>
      </div>
    </li>`;
  }).join("");
  return `<section class="mn-waiting">
      <h3>Waiting for a supplier cost</h3>
      <p><strong>${count} order(s)</strong> · ${esc(cashText(money.NGN, "NGN"))} and ${esc(cashText(money.CFA, "CFA"))}
        of sales are <em>not</em> counted in net profit yet. Type the cost once per product — every order that
        used it is costed at the same time.</p>
      <ul class="mn-wait-list">${rows}</ul>
    </section>`;
}
function moneyExpenseHTML(rows, money) {
  const labels = (money && money.expenseLabels) || {};
  if (!rows.length) {
    return `<p class="empty">No expense in this period. Transport, data, ads and anything else you paid for belong here.</p>`;
  }
  return `<ul class="mn-exp">${rows.map((row) => `<li data-expense="${esc(row.id)}">
      <div><strong>${esc(labels[row.kind] || row.note || "Expense")}</strong>
        <small>${esc(shortDay(row.at))}${row.note && labels[row.kind] ? " · " + esc(row.note) : ""}</small></div>
      <b>${esc(cashText(row.amount, row.currency))}</b>
      <div class="mn-exp-actions">
        <button type="button" data-edit-expense="${esc(row.id)}">Edit</button>
        <button type="button" data-del-expense="${esc(row.id)}">Delete</button>
      </div>
    </li>`).join("")}</ul>`;
}
async function fillMoney(period) {
  const body = $("#money-body");
  if (!body) return;
  if (period) moneyPeriod = period;
  let data = null;
  try {
    data = await window.JA_NET.api(`api/admin/money?period=${encodeURIComponent(moneyPeriod)}`);
  } catch (err) {
    const detail = String((err && (err.message || (err.data && err.data.error))) || "").trim();
    body.innerHTML = `<p class="mn-error" role="alert"><strong>Money could not load.</strong> ${esc(detail || "Check the connection and try again.")}</p>
      <button type="button" class="btn btn-line" data-money-retry>Try again</button>`;
    const retry = body.querySelector("[data-money-retry]");
    if (retry) retry.onclick = () => { body.innerHTML = `<p class="empty">Adding up…</p>`; fillMoney(moneyPeriod); };
    return;
  }
  moneyCache = data;
  const money = (data && data.money) || {};
  const currencies = money.currencies || {};
  moneyExpenses = (data && data.expenses) || [];
  const range = `${shortDay(money.periodStart)} – ${shortDay(money.periodEnd)}`;
  body.innerHTML = `
    <p class="mn-range">${esc(money.periodLabel || "")} · ${esc(range)}</p>
    <div class="mn-blocks">
      ${["NGN", "CFA"].map((cur) => moneyCurrencyBlock(cur, currencies[cur] || {}, money)).join("")}
    </div>
    ${moneyWaitingHTML(money.costNeeded)}
    <section class="mn-section">
      <div class="mn-section-head"><h3>Expenses</h3>
        <button type="button" class="btn btn-line" data-open-add-expense>Add</button></div>
      <div id="money-expenses">${moneyExpenseHTML(moneyExpenses, money)}</div>
    </section>
    <section class="mn-section">
      <div class="mn-section-head"><h3>Archive</h3></div>
      <div id="money-archive"><p class="empty">Loading old records…</p></div>
    </section>
    ${sheetsLine(data && data.sheets)}`;
  body.querySelectorAll("[data-open-add-expense]").forEach((b) => { b.onclick = openAddExpense; });
  body.querySelectorAll("[data-sheets-check]").forEach((b) => { b.onclick = openSheetsSheet; });
  body.querySelectorAll("[data-save-cost]").forEach((b) => {
    b.onclick = () => saveProductCost(b);
  });
  body.querySelectorAll("[data-edit-expense]").forEach((b) => {
    b.onclick = () => openAddExpense(b.dataset.editExpense);
  });
  body.querySelectorAll("[data-del-expense]").forEach((b) => {
    b.onclick = () => deleteExpense(b.dataset.delExpense);
  });
  fillMoneyArchive($("#money-archive"));
}
async function fillMoneyArchive(host) {
  if (!host) return;
  try {
    const data = await window.JA_NET.api("api/admin/money/archive");
    const archive = (data && data.archive) || {};
    const totals = archive.currencies || {};
    const rows = ["NGN", "CFA"].filter((cur) => Number((totals[cur] || {}).batches))
      .map((cur) => {
        const block = totals[cur] || {};
        return `<li><strong>${cur === "CFA" ? "F CFA" : "Naira"}</strong>
          <small>${esc(String(block.batches))} batch(es) · sales ${esc(cashText(block.sales, cur))} ·
          supplier ${esc(cashText(block.supplierCost, cur))} · transport ${esc(cashText(block.transport, cur))}</small></li>`;
      }).join("");
    host.innerHTML = `<p class="mn-note">${esc(archive.note || "Old batches and trips are kept here for reference.")}</p>`
      + (rows ? `<ul class="mn-archive">${rows}</ul>` : `<p class="empty">No retired batch to show.</p>`);
  } catch (err) {
    host.innerHTML = `<p class="empty">Old records could not load right now.</p>`;
  }
}

/* -------------------------------------------------------------- the sheet */
function moneySheet(title, bodyHTML) {
  let sheet = document.getElementById("money-sheet");
  if (!sheet) {
    sheet = document.createElement("div");
    sheet.id = "money-sheet";
    sheet.className = "mn-sheet";
    sheet.hidden = true;
    sheet.innerHTML = `<div class="mn-sheet-card" role="dialog" aria-modal="true" aria-labelledby="money-sheet-title">
      <div class="mn-sheet-head"><h2 id="money-sheet-title"></h2>
        <button type="button" class="mn-sheet-close" aria-label="Close" data-sheet-close>×</button></div>
      <div class="mn-sheet-body"></div></div>`;
    document.body.appendChild(sheet);
    sheet.addEventListener("click", (ev) => {
      if (ev.target === sheet || (ev.target.closest && ev.target.closest("[data-sheet-close]"))) closeMoneySheet();
    });
  }
  sheet.querySelector("#money-sheet-title").textContent = title;
  sheet.querySelector(".mn-sheet-body").innerHTML = bodyHTML;
  sheet.hidden = false;
  document.body.classList.add("mn-sheet-open");
  const first = sheet.querySelector("input, select, textarea");
  if (first) setTimeout(() => first.focus(), 30);
  return sheet;
}
function closeMoneySheet() {
  const sheet = document.getElementById("money-sheet");
  if (sheet) sheet.hidden = true;
  document.body.classList.remove("mn-sheet-open");
}
function sheetError(sheet, message) {
  if (!sheet) return;
  const box = sheet.querySelector("[data-sheet-error]");
  if (!box) return;
  box.textContent = message;
  box.hidden = !message;
}
function expenseTypes() {
  const labels = (moneyCache && moneyCache.money && moneyCache.money.expenseLabels) || {};
  const keys = Object.keys(labels);
  const fallback = [["transport", "Transport"], ["data", "Data / airtime"],
    ["ads", "Ads"], ["other", "Other"]];
  const options = keys.length ? keys.map((key) => [key, labels[key]]) : fallback;
  return options.map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`).join("");
}
function openAddExpense(expenseId) {
  const row = expenseId ? moneyExpenses.find((e) => e.id === expenseId) : null;
  const today = new Date().toISOString().slice(0, 10);
  const sheet = moneySheet(row ? "Edit expense" : "Add expense", `
    <form class="mn-form" id="expense-form">
      <label>What did you pay for?
        <select name="type" required>${expenseTypes()}</select></label>
      <div class="mn-pair">
        <label>Currency
          <select name="currency"><option value="NGN">₦ Naira</option><option value="CFA">F CFA</option></select></label>
        <label>Amount
          <input name="amount" type="number" min="1" step="1" inputmode="numeric" required
                 value="${row ? esc(String(row.amount)) : ""}" placeholder="0" /></label>
      </div>
      <label>Date
        <input name="date" type="date" value="${esc(row ? String(row.at || "").slice(0, 10) : today)}" /></label>
      <label>Note (optional)
        <input name="note" maxlength="300" value="${row ? esc(row.note || "") : ""}" placeholder="e.g. bike to Cotonou" /></label>
      <p class="mn-form-error" data-sheet-error hidden role="alert"></p>
      <div class="mn-form-actions">
        <button type="submit" class="btn hm-primary">${row ? "Save expense" : "Add expense"}</button>
        <button type="button" class="btn btn-line" data-sheet-close>Cancel</button>
      </div>
    </form>`);
  if (row) {
    sheet.querySelector('[name="type"]').value = row.kind;
    sheet.querySelector('[name="currency"]').value = row.currency;
  }
  sheet.querySelector("#expense-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (moneyBusy) return;
    const form = ev.target;
    const payload = {
      type: form.type.value, currency: form.currency.value,
      amount: Number(form.amount.value), date: form.date.value,
      note: form.note.value.trim(),
    };
    if (!(payload.amount > 0)) {
      sheetError(sheet, "Type the amount you paid — it must be more than zero.");
      return;
    }
    moneyBusy = true;
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    try {
      const url = row ? `api/admin/money/expenses/${encodeURIComponent(row.id)}` : "api/admin/money/expenses";
      await window.JA_NET.api(url, { method: row ? "PATCH" : "POST", body: payload });
      closeMoneySheet();
      JA.success(row ? "Expense updated." : "Expense added.");
      fillMoney(moneyPeriod);
      if (document.querySelector("#home-cards")) fillHome();
    } catch (err) {
      sheetError(sheet, String((err && (err.message || (err.data && err.data.error))) || "That expense could not be saved."));
    } finally {
      moneyBusy = false;
      if (submit) submit.disabled = false;
    }
  });
}
async function deleteExpense(expenseId) {
  const row = moneyExpenses.find((e) => e.id === expenseId);
  if (!row) return;
  if (!window.confirm(`Delete this ${cashText(row.amount, row.currency)} expense? Money totals will go back up by it.`)) return;
  try {
    await window.JA_NET.api(`api/admin/money/expenses/${encodeURIComponent(expenseId)}`, { method: "DELETE" });
    JA.success("Expense deleted.");
    fillMoney(moneyPeriod);
  } catch (err) {
    JA.error(String((err && (err.message || (err.data && err.data.error))) || "That expense could not be deleted."));
  }
}
async function saveProductCost(button) {
  const row = button.closest("[data-cost-row]");
  if (!row) return;
  const input = row.querySelector("input");
  const value = Math.round(Number(input && input.value));
  if (!(value >= 0) || !input || input.value === "") {
    JA.error("Type the supplier cost in NGN for one item.");
    return;
  }
  button.disabled = true;
  try {
    const payload = { id: row.dataset.costRow, costNgn: value };
    if (row.dataset.costVariant) payload.variant = row.dataset.costVariant;
    await window.JA_NET.api("api/admin/money/cost", { method: "POST", body: payload });
    JA.success("Cost saved — the waiting orders are in profit now.");
    fillMoney(moneyPeriod);
    if (document.querySelector("#home-cards")) fillHome();
  } catch (err) {
    JA.error(String((err && (err.message || (err.data && err.data.error))) || "That cost could not be saved."));
  } finally {
    button.disabled = false;
  }
}

/* -------------------------------------------------------- add order sheet */
let manualItems = [];
function manualOrderProducts() {
  // The admin catalogue (reloaded after sign-in) already carries hidden rows:
  // a voice order can be for something the shop has taken off the site.
  try { return (JA.products ? JA.products() : []) || []; } catch (e) { return []; }
}
function manualPrice(product, currency, variant) {
  try {
    if (JA.priceOf) return Number(JA.priceOf(product, currency, variant)) || 0;
  } catch (e) { /* fall through */ }
  return Number(currency === "CFA" ? product.priceCfa : product.priceNgn) || 0;
}
function manualItemRow(item, index) {
  return `<li class="mn-item" data-item-index="${index}">
    <span>${esc(item.name || item.id)}${item.variant ? " · " + esc(item.variant) : ""}</span>
    <small>${esc(String(item.qty))} × ${esc(cashText(item.price, item.currency))}</small>
    <button type="button" data-item-remove="${index}" aria-label="Remove ${esc(item.name || item.id)}">×</button>
  </li>`;
}
function manualItemsHTML() {
  if (!manualItems.length) return `<p class="empty">No item yet. Pick the product your customer ordered.</p>`;
  return `<ul class="mn-items">${manualItems.map(manualItemRow).join("")}</ul>`;
}
function openAddOrder() {
  manualItems = [];
  const products = manualOrderProducts();
  const options = products.map((p) => `<option value="${esc(p.id)}">${esc(p.name || p.id)}</option>`).join("");
  const sheet = moneySheet("Add order", `
    <form class="mn-form" id="manual-order-form">
      <label>How did it come in?
        <select name="channel">
          <option value="whatsapp">WhatsApp</option>
          <option value="voice">Voice call</option>
          <option value="other">Other</option>
        </select></label>
      <div class="mn-pair">
        <label>Customer name
          <input name="name" required maxlength="120" placeholder="Awa" /></label>
        <label>Phone (optional)
          <input name="phone" maxlength="40" inputmode="tel" placeholder="+229 90 00 00 00" /></label>
      </div>
      <label>Currency
        <select name="currency"><option value="NGN">₦ Naira</option><option value="CFA">F CFA</option></select></label>
      <fieldset class="mn-items-field">
        <legend>Items</legend>
        <div id="manual-items">${manualItemsHTML()}</div>
        <div class="mn-item-add">
          <select id="manual-product" ${products.length ? "" : "disabled"}>${options || `<option value="">No product yet</option>`}</select>
          <input id="manual-qty" type="number" min="1" step="1" value="1" inputmode="numeric" aria-label="Quantity" />
          <input id="manual-price" type="number" min="0" step="1" inputmode="numeric" placeholder="Price" aria-label="Unit price" />
          <button type="button" class="btn btn-line" id="manual-add-item">Add</button>
        </div>
        <p class="mn-hint">The price fills itself from the catalogue. Change it when you agreed something else.</p>
      </fieldset>
      <label>Delivery fee (optional)
        <input name="deliveryFee" type="number" min="0" step="1" inputmode="numeric" placeholder="0" /></label>
      <p class="mn-form-error" data-sheet-error hidden role="alert"></p>
      <div class="mn-form-actions">
        <button type="submit" class="btn hm-primary" name="confirm" value="1">Save &amp; confirm</button>
        <button type="submit" class="btn btn-line" name="pending" value="1">Save as pending</button>
      </div>
    </form>`);
  const form = sheet.querySelector("#manual-order-form");
  const paintItems = () => { const host = sheet.querySelector("#manual-items"); if (host) host.innerHTML = manualItemsHTML(); bindItemRemove(); };
  const bindItemRemove = () => {
    sheet.querySelectorAll("[data-item-remove]").forEach((b) => {
      b.onclick = () => { manualItems.splice(Number(b.dataset.itemRemove), 1); paintItems(); };
    });
  };
  bindItemRemove();
  const field = (name) => form.querySelector(`[name="${name}"]`);
  const currencySelect = field("currency");
  const productSelect = sheet.querySelector("#manual-product");
  const priceInput = sheet.querySelector("#manual-price");
  const fillPrice = () => {
    const product = products.find((p) => String(p.id) === String(productSelect.value));
    if (!product) return;
    priceInput.value = String(manualPrice(product, currencySelect.value) || "");
  };
  productSelect.onchange = fillPrice;
  currencySelect.onchange = () => {
    fillPrice();
    manualItems.forEach((item) => {
      const product = products.find((p) => String(p.id) === String(item.id));
      if (product) { item.currency = currencySelect.value; item.price = manualPrice(product, currencySelect.value, item.variant); }
    });
    paintItems();
  };
  fillPrice();
  sheet.querySelector("#manual-add-item").onclick = () => {
    const product = products.find((p) => String(p.id) === String(productSelect.value));
    if (!product) { sheetError(sheet, "Add the product to the catalogue first, then record this order."); return; }
    const qty = Math.max(1, Math.round(Number(sheet.querySelector("#manual-qty").value) || 1));
    const price = Math.max(0, Math.round(Number(priceInput.value) || 0));
    manualItems.push({ id: String(product.id), name: product.name || String(product.id),
      qty, price, currency: currencySelect.value, variant: "" });
    sheet.querySelector("#manual-qty").value = "1";
    sheetError(sheet, "");
    paintItems();
  };
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (moneyBusy) return;
    if (!manualItems.length) { sheetError(sheet, "Add at least one item to this order."); return; }
    const confirm = !!(ev.submitter && ev.submitter.name === "confirm");
    const payload = {
      channel: (field("channel") || {}).value || "whatsapp",
      customer: { name: String((field("name") || {}).value || "").trim(),
                  phone: String((field("phone") || {}).value || "").trim() },
      currency: (field("currency") || {}).value || "NGN",
      items: manualItems.map((item) => ({ id: item.id, qty: item.qty,
        price: item.price, variant: item.variant || "" })),
      deliveryFee: Math.max(0, Math.round(Number((field("deliveryFee") || {}).value) || 0)),
      confirm,
    };
    if (!payload.customer.name) { sheetError(sheet, "Type the customer's name."); return; }
    moneyBusy = true;
    const buttons = [...form.querySelectorAll('button[type="submit"]')];
    buttons.forEach((b) => { b.disabled = true; });
    try {
      const answer = await window.JA_NET.api("api/admin/orders/manual", { method: "POST", body: payload });
      closeMoneySheet();
      const id = (answer && (answer.id || (answer.order && answer.order.id))) || "";
      JA.success(confirm ? `Order ${id} saved and confirmed.` : `Order ${id} saved as pending.`);
      fillMoney(moneyPeriod);
      if (document.querySelector("#home-cards")) fillHome();
      fillOrders();
    } catch (err) {
      sheetError(sheet, String((err && (err.message || (err.data && err.data.error))) || "That order could not be saved."));
    } finally {
      moneyBusy = false;
      buttons.forEach((b) => { b.disabled = false; });
    }
  });
}

function analyticsPanel() {
  // Owner directive 2026-12-27: the five "needs attention" boxes are GONE.
  // Home now answers today's sales, profit, new orders and orders to deliver,
  // and Orders carries the pending work. This page is traffic only.
  return `
    <div class="supplier-alert-banner" id="supplier-alert-banner" hidden role="status" aria-live="polite"></div>
    <div class="an-top">
      <h3 class="admin-h" style="margin:0">Store insights</h3>
      <div class="an-range">
        ${[["1", "Today"], ["7", "7 days"], ["30", "30 days"], ["90", "90 days"]].map(([v, label]) => `<button type="button" class="an-rng${String(dashRange) === v ? " is-on" : ""}" data-range="${v}">${label}</button>`).join("")}
        <label class="an-rng an-rng-custom" title="Pick the number of days">Custom
          <input type="number" id="an-custom" min="1" max="400" value="${dashRange}" hidden />
        </label>
        <button type="button" class="an-rng" id="an-refresh">Refresh</button>
      </div>
    </div>
    <p class="admin-note">Counted on the server, so the numbers follow your store — not one phone or browser. Refreshes by itself: live feed every 10 seconds, everything else every 30.</p>
    <h3 class="admin-h">Visits</h3>
    <div class="adx-periods" id="an-periods"><div class="adx-period"><span>Today</span><b>…</b></div><div class="adx-period"><span>This week</span><b>…</b></div><div class="adx-period"><span>This month</span><b>…</b></div></div>
    <div class="stats" id="an-kpis"><div class="stat"><span class="kicker">Loading</span><b>…</b></div></div>
    <h3 class="admin-h">Live on the store right now <span class="adx-live-dot" aria-hidden="true"></span></h3>
    <div id="an-live-box" class="live-box">Loading live visitors…</div>
    <div id="an-feed" class="adx-feed"><p class="empty">Loading the live activity feed…</p></div>
    <h3 class="admin-h">Sales over time</h3><div class="an-chart" id="an-sales"><p class="empty">Loading…</p></div>
    <h3 class="admin-h">Visitors &amp; page views</h3><div class="an-chart" id="an-chart"><p class="empty">Loading…</p></div>
    <div class="adx-2col"><div><h3 class="admin-h">Top viewed products</h3><div id="an-products" class="empty">Loading…</div></div><div><h3 class="admin-h">Top selling products</h3><div id="an-sellers" class="empty">Loading…</div></div></div>
    <h3 class="admin-h">Conversion</h3><div class="stats" id="an-conv"></div><div id="an-revenue"></div>
    <h3 class="admin-h">Visitor locations</h3><p class="admin-note">Resolved from the visitor's own IP address at the CDN edge (never the server's), with crawlers and datacentre traffic filtered out — so this is where real customers are.</p><div id="an-loc" class="empty">Loading…</div>
    <p class="admin-note adx-orders-moved">Orders live on the <a href="/admin/orders">Orders</a> page — this dashboard stays focused on traffic, sales and stock.</p>`;
}
function dayLabel(day) { const d = new Date(day + "T00:00:00Z"); return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }); }
function svgBarChart(series, bars) {
  series = series || [];
  if (!series.length) return `<p class="empty">No activity in this period yet.</p>`;
  const width = Math.max(360, series.length * 30), height = 190, top = 12, bottom = 32, plot = height - top - bottom;
  const max = Math.max(1, ...series.flatMap((d) => bars.map((b) => Number(d[b.key]) || 0)));
  const grid = [0, .25, .5, .75, 1].map((n) => { const y = top + plot * (1-n); return `<line x1="34" y1="${y}" x2="${width-6}" y2="${y}" class="an-grid"/><text x="29" y="${y+4}" text-anchor="end" class="an-axis">${Math.round(max*n)}</text>`; }).join("");
  const cell = (width - 42) / series.length, groupW = Math.min(24, cell - 3), barW = Math.max(4, groupW / bars.length);
  const marks = series.map((d, i) => {
    const x0 = 36 + i * cell + (cell-groupW)/2;
    const rects = bars.map((bar, j) => { const v = Number(d[bar.key]) || 0, h = Math.max(v ? 3 : 0, v/max*plot); return `<rect x="${x0+j*barW}" y="${top+plot-h}" width="${Math.max(3,barW-2)}" height="${h}" rx="4" fill="${bar.color}"><title>${esc(d.day)} · ${v} ${esc(bar.label)}</title></rect>`; }).join("");
    const step = Math.max(1, Math.ceil(series.length / 7));
    return rects + (i % step === 0 ? `<text x="${36+i*cell+cell/2}" y="${height-8}" text-anchor="middle" class="an-axis">${esc(dayLabel(d.day))}</text>` : "");
  }).join("");
  return `<div class="an-svg-scroll"><svg class="an-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Analytics bar chart">${grid}${marks}</svg></div><p class="admin-note an-legend">${bars.map((b) => `<span style="--key:${b.color}"></span>${esc(b.label)}`).join(" &nbsp; ")}</p>`;
}
function trafficChart(series) {
  return svgBarChart(series, [{key:"views",label:"Page views",color:"#b4552f"},{key:"visitors",label:"Unique visitors",color:"#e2c8a8"}]);
}
function tableHTML(headers, rows) { return `<div class="table-wrap"><table><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`; }
function salesChart(series) {
  if (!series || !series.length) return `<p class="empty">No sales in this period yet.</p>`;
  const total = series.reduce((n, d) => n + (d.revenue || 0), 0), orders = series.reduce((n, d) => n + (d.orders || 0), 0);
  return svgBarChart(series, [{key:"revenue",label:"Revenue",color:"#b4552f"}]) + `<p class="admin-note">${orders} order(s) · ${esc(JA.money(total, "NGN"))} in this period.</p>`;
}
function timeAgo(iso) {
  if (!iso) return "";
  const t = new Date(iso.endsWith("Z") || iso.includes("+") ? iso : iso + "Z").getTime();
  if (!t) return "";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86400) + " day(s) ago";
}
function activityLine(a) {
  const what = a.productName || a.productId || "";
  const where = [a.city, a.country].filter(Boolean).join(", ");
  let icon = "👀", text = `Viewing <strong>${esc(what || a.page || "the store")}</strong>`;
  if (a.type === "cart") { icon = "🛒"; text = `Added <strong>${esc(what)}</strong> to their cart`; }
  else if (a.type === "checkout_start") { icon = "💳"; text = `Started checkout`; }
  else if (a.type === "purchase") { icon = "🎉"; text = `Placed an order${a.value ? " · <strong>" + esc(JA.money(a.value, a.currency || "NGN")) + "</strong>" : ""}`; }
  return `<li class="adx-feed-row is-${esc(a.type)}"><i>${icon}</i><div>${text}${where ? ` <span class="adx-feed-geo">· ${esc(where)}</span>` : ""}</div><em>${esc(timeAgo(a.at))}</em></li>`;
}
function countryFlag(code) {
  code = String(code || "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? String.fromCodePoint(...[...code].map((c) => 127397 + c.charCodeAt(0))) : "🌍";
}
function visitorNumber(vid) {
  let n = 0; for (const c of String(vid || "visitor")) n = (n * 31 + c.charCodeAt(0)) % 1000;
  return String(n).padStart(3, "0");
}
function renderLive(visitors, activity) {
  const liveBox = $("#an-live-box");
  if (liveBox) {
    liveBox.innerHTML = (visitors || []).length ? visitors.map((v) => `<div class="live-row"><i></i><span><strong>Visitor #${visitorNumber(v.vid)}</strong><small>${countryFlag(v.country)} ${esc([v.city, v.country].filter(Boolean).join(", ") || "Location unavailable")}</small></span><em>on ${esc(v.page || v.path || "the store")}</em><small>${esc(timeAgo(v.at))}</small></div>`).join("") : `<p class="empty">Nobody is browsing right now.</p>`;
  }
  const feed = $("#an-feed");
  if (feed) {
    feed.innerHTML = (activity || []).length ? `<ul class="adx-feed-list">${activity.slice(0, 25).map(activityLine).join("")}</ul>` : `<p class="empty">No activity in the last hour.</p>`;
  }
  const pill = $("#live-pill");
  if (pill && visitors) pill.textContent = visitors.length;
}
async function fillLiveFeed() {
  try {
    const res = await timedFetch("api/admin/live", { cache: "no-store" });
    if (!res.ok) return;
    const d = await res.json();
    renderLive(d.visitors || [], d.activity || []);
  } catch (e) {}
}
// The old five "needs attention" queues, their summary bars and the stock
// drawer are retired (owner directive 2026-12-27). Home carries today's
// sales, profit, new orders and orders to deliver; Orders carries the
// pending work; Supplier Alerts carries stock. Marking a supplier alert as
// seen therefore no longer has a dashboard to repaint.

async function markSupplierSeen(pid, button) {
  if (!pid) return;
  if (button) button.disabled = true;
  try {
    const csrf = await window.JA_NET.csrf();
    const response = await timedFetch(`api/admin/supplier-alerts/${encodeURIComponent(pid)}/mark-seen`, { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: "{}" });
    const result = await response.json();
    if (!response.ok || result.ok === false) throw new Error(result.error || "Could not mark as seen");
    JA.success("Marked as seen.");
    if ($("#supplier-alerts-list")) fillSupplierAlerts();
  } catch (error) {
    if (button) button.disabled = false;
    JA.toast(error.message || "Could not mark as seen.");
  }
}

async function fillAnalytics() {
  fillSupplierAlertBanner();
  const data = await JA.adminAnalytics(dashRange);
  if (!data) { const box = $("#panel-analytics"); if (box) box.innerHTML = `<p class="empty">Could not load analytics.</p>`; return; }
  if (!$("#an-kpis")) return;
  const t = data.totals || {}; const c = data.conversion || {}; const pr = data.periods || {};
  const periodCard = (label, p) => { p = p || {}; return `<div class="adx-period"><span>${label}</span><b>${p.visits || 0}</b><small>${p.pageViews || 0} page views · ${p.visitors || 0} visitor(s)</small><small class="adx-period-rev">${p.orders || 0} order(s)${p.revenue ? " · " + esc(JA.money(p.revenue, "NGN")) : ""}</small></div>`; };
  $("#an-periods").innerHTML = periodCard("Today", pr.today) + periodCard("This week", pr.week) + periodCard("This month", pr.month);
  $("#an-kpis").innerHTML = [["Live now", t.liveNow || 0, "on the site"], ["Unique visitors", t.uniqueVisitors || 0, `${t.newVisitors || 0} new`], ["Visits", t.visits || 0, "sessions"], ["Page views", t.pageViews || 0, `${t.lifetimePageViews || 0} since launch`], ["Orders", c.orders || 0, `${c.units || 0} items`], ["Revenue", (c.revenueByCurrency || []).map((r) => JA.money(r.value, r.currency)).join(" · ") || "—", `last ${dashRange} days`]].map(([k, v, s]) => `<div class="stat"><span class="kicker">${k}</span><b>${v}</b>${s ? `<i>${esc(s)}</i>` : ""}</div>`).join("");
  renderLive(data.live || [], data.activity || []);
  $("#an-sales").innerHTML = salesChart(data.sales || []);
  $("#an-chart").innerHTML = trafficChart(data.series || []);
  const prods = data.topProducts || [];
  // Owner request 2026-11-16: these two lists used to run the length of the
  // page on a phone. Five rows show by default and the rest sit behind a
  // toggle, so traffic and sales stay above the fold.
  const prodsByViews = prods.slice().sort((a, b) => (b.views || 0) - (a.views || 0));
  const viewed = dashShowAll.products ? prodsByViews : prodsByViews.slice(0, DASH_LIST_LIMIT);
  $("#an-products").innerHTML = viewed.length
    ? tableHTML(["Product", "Views", "In carts"], viewed.map((p) => `<tr><td>${esc(p.name || p.productId)}</td><td>${p.views || 0}</td><td>${p.carts || 0}</td></tr>`).join(""))
      + dashListToggle("products", prodsByViews.length)
    : `<p class="empty">No product activity yet.</p>`;
  const sellers = prods.filter((p) => (p.purchases || 0) > 0 || (p.carts || 0) > 0).sort((a, b) => (b.purchases || 0) - (a.purchases || 0) || (b.carts || 0) - (a.carts || 0)).slice(0, 8);
  $("#an-sellers").innerHTML = sellers.length ? tableHTML(["Product", "Sold", "In carts"], sellers.map((p) => `<tr><td>${esc(p.name || p.productId)}</td><td>${p.purchases || 0}</td><td>${p.carts || 0}</td></tr>`).join("")) : `<p class="empty">No sales recorded yet.</p>`;
  $("#an-conv").innerHTML = [["Total sales", (c.revenueByCurrency || []).map((r) => JA.money(r.value, r.currency)).join(" · ") || "—", `${c.orders || 0} orders`], ["Average order value", c.averageOrderValue ? JA.money(c.averageOrderValue, (c.revenueByCurrency || [{}])[0].currency) : "—", ""], ["Checkout attempts", c.checkoutAttempts || 0, `${c.checkoutCompletionRate || 0}% completed`], ["Added to cart", c.cartAdds || 0, `${c.productViews || 0} product views`], ["Visit → order", `${c.visitToOrderRate || 0}%`, "conversion rate"]].map(([k, v, s]) => `<div class="stat"><span class="kicker">${k}</span><b>${v}</b>${s ? `<i>${esc(s)}</i>` : ""}</div>`).join("");
  const status = c.statusBreakdown || [];
  $("#an-revenue").innerHTML = status.length ? `<p class="admin-note">${status.map((s) => `${esc(s.status)}: ${s.n}`).join(" · ")}</p>` : "";
  const locs = data.locations || [];
  const visibleLocs = dashShowAll.locations ? locs : locs.slice(0, DASH_LIST_LIMIT);
  $("#an-loc").innerHTML = visibleLocs.length
    ? tableHTML(["Location", "Sessions"], visibleLocs.map((l) => `<tr><td><span class="an-flag">${countryFlag(l.country)}</span>${esc([l.city, l.country].filter(Boolean).join(", "))}</td><td>${l.sessions || l.visitors}</td></tr>`).join(""))
      + dashListToggle("locations", locs.length)
    : `<p class="empty">No locations recorded yet.</p>`;
  // Orders deliberately stay on the Orders page: the dashboard no longer
  // renders a "Latest orders" table (owner request 2026-11-16).
  document.querySelectorAll("[data-dash-more]").forEach((button) => {
    button.onclick = () => {
      const key = button.dataset.dashMore;
      if (key !== "products" && key !== "locations") return;
      dashShowAll[key] = !dashShowAll[key];
      fillAnalytics();
    };
  });
  document.querySelectorAll("[data-range]").forEach((b) => { b.onclick = () => { dashRange = Number(b.dataset.range); paintDesk("analytics"); }; });
  const custom = $("#an-custom"); const customLabel = document.querySelector(".an-rng-custom");
  if (customLabel) customLabel.addEventListener("click", () => { if (custom) { custom.hidden = false; custom.focus(); custom.select(); } });
  if (custom) custom.addEventListener("change", () => { const v = Math.max(1, Math.min(400, Number(custom.value) || 30)); dashRange = v; custom.value = v; paintDesk("analytics"); });
  const ref = $("#an-refresh"); if (ref) ref.onclick = () => { paintDesk("analytics"); JA.toast("Refreshed."); };
}
let liveTimer = null;
function startDashTimer() {
  clearInterval(dashTimer);
  dashTimer = setInterval(() => {
    if (document.body.dataset.page !== "admin" || document.hidden) return;
    // Home is what the owner leaves open on her phone: keep today's four
    // numbers honest without her having to pull to refresh.
    if (document.querySelector("#panel-home.is-on")) { fillHome(); return; }
    if (document.querySelector("#panel-analytics.is-on")) fillAnalytics();
  }, 30000);
  clearInterval(liveTimer);
  liveTimer = setInterval(() => { if (document.body.dataset.page !== "admin") return; const on = document.querySelector("#panel-analytics.is-on"); if (on && !document.hidden && $("#an-feed")) fillLiveFeed(); }, 10000);
}
let serverOrders = [];
let orderAttentionCount = 0;
function orderStatusLabel(s) { return s === "confirmed" ? "Confirmed" : s === "declined" ? "Declined" : s === "past" ? "Past" : "Pending"; }
document.addEventListener("click", (e) => {
  const btn = e.target.closest && e.target.closest("[data-receipt-open]");
  if (btn) openReceiptModal(btn.getAttribute("data-receipt-open"), btn.getAttribute("data-receipt-label") || "Payment receipt", btn.getAttribute("data-receipt-name") || "receipt");
});
function fileTypeOf(url) { const u = String(url || "").split("?")[0].toLowerCase(); if (/\.pdf$/.test(u)) return "pdf"; if (/\.(png|jpe?g|webp|gif|avif|heic)$/.test(u)) return "image"; return "other"; }
function closeReceiptModal() { const mod = document.getElementById("receipt-modal"); if (mod) mod.classList.remove("is-open"); }
function openReceiptModal(url, label, name) {
  const kind = fileTypeOf(url); const title = (label || "Receipt"); const fname = esc(name || String(url).split("/").pop() || "receipt");
  let mod = document.getElementById("receipt-modal");
  if (!mod) {
    mod = document.createElement("div"); mod.id = "receipt-modal"; mod.className = "receipt-modal";
    mod.innerHTML = `<div class="receipt-modal-card"><button type="button" class="receipt-modal-close" aria-label="Close">×</button><div class="receipt-modal-head"></div><div class="receipt-modal-body"></div><div class="receipt-modal-actions"></div></div>`;
    document.body.appendChild(mod);
    mod.addEventListener("click", (e) => { if (e.target === mod || e.target.closest(".receipt-modal-close")) closeReceiptModal(); });
  }
  mod.classList.add("is-open");
  const head = mod.querySelector(".receipt-modal-head"); const body = mod.querySelector(".receipt-modal-body"); const actions = mod.querySelector(".receipt-modal-actions");
  head.textContent = title;
  actions.innerHTML = `<a class="btn btn-line" href="${esc(url)}" target="_blank" rel="noopener">Open full size</a><a class="btn btn-line" href="${esc(url)}" download="${fname}">Download ${kind === "pdf" ? "PDF" : "file"}</a>`;
  if (kind === "image") { body.innerHTML = `<img class="proof-preview" src="${esc(url)}" alt="${esc(title)}" />`; return; }
  body.innerHTML = `<p class="empty">Opening the receipt…</p>`;
  timedFetch(url, {}, 30000).then((r) => { if (!r.ok) throw new Error("bad"); return r.blob(); }).then((blob) => {
    const objectUrl = URL.createObjectURL(blob);
    body.innerHTML = `<iframe class="proof-frame receipt-modal-frame" src="${objectUrl}" title="${esc(title)}"></iframe>`;
  }).catch(() => { body.innerHTML = `<p class="empty">This file could not be opened here. Use the download link below.</p>`; });
}
function receiptViewer(url, label, name) {
  if (!url) return `<p class="empty">No receipt attached.</p>`;
  const kind = fileTypeOf(url); const safe = esc(url); const title = esc(label || "Receipt"); const fname = esc(name || String(url).split("/").pop() || "receipt");
  const body = kind === "image" ? `<img class="proof-preview" src="${safe}" alt="${title}" loading="lazy" />` : kind === "pdf" ? `<button type="button" class="btn btn-line" data-receipt-open="${safe}" data-receipt-label="${title}" data-receipt-name="${fname}">View the PDF here</button>` : `<button type="button" class="btn btn-line" data-receipt-open="${safe}" data-receipt-label="${title}" data-receipt-name="${fname}">View this file</button>`;
  return `<p class="proof-label">${title} — the original file, opened right here</p><div class="proof-frame-wrap">${body}</div><p class="proof-actions"><a class="btn btn-line" href="${safe}" target="_blank" rel="noopener">Open full size</a><a class="btn btn-line" href="${safe}" download="${fname}">Download ${esc(kind === "pdf" ? "PDF" : "file")}</a></p>`;
}
function orderActionsHTML(o) {
  const s = o.status || "pending";
  const del = `<button type="button" class="btn btn-line btn-danger" data-del-order="${esc(o.id)}">Delete</button>`;
  if (s === "pending") return `<button type="button" class="btn" data-confirm="${esc(o.id)}">Confirm payment</button><button type="button" class="btn btn-line" data-partial="${esc(o.id)}">Record partial payment</button><button type="button" class="btn btn-line btn-danger" data-decline="${esc(o.id)}">Decline invalid receipt</button>${del}`;
  if (s === "confirmed") {
    // Round 3: the money lives inside the order. Delivered, refund and cancel
    // are three actions on the order itself; none of them rewrites the sale
    // that was already counted.
    const delivered = o.delivered
      ? `<span class="status-pill past">Delivered${o.delivered.at ? " · " + esc(String(o.delivered.at).slice(0, 10)) : ""}</span>`
      : `<button type="button" class="btn" data-delivered="${esc(o.id)}">Mark delivered</button>`;
    const cancelled = o.cancelled
      ? `<span class="status-pill declined">Cancelled${o.cancelled.at ? " · " + esc(String(o.cancelled.at).slice(0, 10)) : ""}</span>`
      : `<button type="button" class="btn btn-line btn-danger" data-cancel-order="${esc(o.id)}">Cancel order</button>`;
    return `${delivered}<button type="button" class="btn btn-line" data-refund="${esc(o.id)}">Add refund</button>${cancelled}<button type="button" class="btn btn-line" data-reopen="${esc(o.id)}">Back to pending</button>${del}`;
  }
  return `<button type="button" class="btn btn-line" data-reopen="${esc(o.id)}">Reopen (back to pending)</button>${del}`;
}
function orderMoneyHTML(o) {
  const rows = (o.refunds || []);
  const cancelled = o.cancelled;
  if (!rows.length && !cancelled) return "";
  const total = rows.reduce((n, r) => n + (Number(r.amount) || 0), 0);
  const due = cancelled ? Math.max(0, Number(cancelled.refundDue) || 0) : 0;
  return `<div class="admin-note adx-order-money">
    ${rows.length ? `<p><strong>Refunds recorded: ${esc(JA.money(total, o.currency))}</strong> — ${rows.map((r) => `${esc(JA.money(r.amount, o.currency))}${r.reason ? " (" + esc(r.reason) + ")" : ""}${r.at ? " · " + esc(String(r.at).slice(0, 10)) : ""}`).join("; ")}</p>` : ""}
    ${cancelled ? `<p><strong>Cancelled${cancelled.reason ? " — " + esc(cancelled.reason) : ""}.</strong> ${due ? `Refund due: <strong>${esc(JA.money(due, o.currency))}</strong> — money received that was not returned yet.` : "All money received was returned."}</p>` : ""}
  </div>`;
}
function orderReviewHTML(o) {
  const review = o.payment_review || {};
  const notice = o.customer_notice || {};
  const reviewBox = review && review.paid != null ? `<div class="admin-payment-review"><strong>Payment review</strong><span>Received: ${esc(JA.money(review.paid, review.currency || o.currency))}</span><span>Pending balance: ${esc(JA.money(review.balance, review.currency || o.currency))}</span></div>` : "";
  const noticeBox = notice && notice.message ? `<p class="admin-customer-notice"><strong>Customer notification:</strong> ${esc(notice.message)}</p>` : "";
  return reviewBox + noticeBox;
}
function orderCardHTML(o) {
  const c = o.customer || {}; const shot = o.proofUrl || (JA.getProof && JA.getProof(o.id, o.proof)) || ""; const when = o.at ? new Date(o.at).toLocaleString() : ""; const s = o.status || "pending"; const nItems = (o.items || []).reduce((n, i) => n + (Number(i.qty) || 0), 0);
  const selected = selectedOrderIds.has(String(o.id)) ? " checked" : "";
  return `<details class="adx-order" data-order="${esc(o.id)}"><summary class="adx-order-row"><span class="adx-select-wrap"><input type="checkbox" class="adx-row-select" data-order-select="${esc(o.id)}"${selected} aria-label="Select order ${esc(o.id)}" /></span><span class="adx-order-id">${esc(o.id)}</span><span class="adx-order-who"><strong>${esc(c.name || "Customer")}</strong><small>${esc(when)} · ${nItems} item(s)</small></span><span class="adx-order-total">${esc(JA.money(o.total, o.currency))}</span><span class="status-pill ${esc(s)}">${esc(orderStatusLabel(s))}</span></summary><div class="adx-order-body"><div class="order-card-top"><div><p><strong>${esc(c.name || "Customer")}</strong></p><p>${esc(c.email || "")}</p><p>${esc(c.phone || "")} · ${esc([c.city, c.zone].filter(Boolean).join(" / "))}</p><p>${esc([c.address, c.country].filter(Boolean).join(", "))}</p>${c.note ? `<p class="order-note"><em>Note:</em> ${esc(c.note)}</p>` : ""}<p>${esc(when)}</p></div><div><p style="margin-top:8px"><strong>${esc(JA.money(o.total, o.currency))}</strong> · ${o.currency === "NGN" ? "Naira" : "CFA"}</p><p class="admin-note">Pay by ${esc(o.payment || o.currency || "")}</p></div></div><ul class="order-items">${(o.items || []).map((i) => `<li class="order-item">${orderItemThumb(i)}<span class="order-item-text">${i.qty}× ${esc(i.name)}${i.color ? " · " + esc(i.color) : ""}${i.note ? ` <small class="order-item-note">${esc(i.note)}</small>` : ""}${i.bulkPercent ? ` <em class="bulk-tag">bulk ${esc(String(i.bulkPercent))}% off</em>` : ""}</span></li>`).join("")}</ul>${(o.bulkDiscount && o.bulkDiscount.length) ? `<p class="admin-note">Automatic bulk discount applied: ${o.bulkDiscount.map((b) => `${esc(b.name)} (${b.qty} units → ${esc(String(b.percent))}%)`).join(", ")}.</p>` : ""}${orderReviewHTML(o)}${orderMoneyHTML(o)}${o.proofUploadFailed ? `<p class="proof-upload-failed" role="alert">⚠️ Proof Upload Failed — ask the customer to resend the receipt.</p>` : ""}${shot ? receiptViewer(shot, `Payment receipt for ${o.id}`, `${o.id}-receipt`) : `<p class="empty">No receipt attached.</p>`}<div class="order-actions">${orderActionsHTML(o)}</div></div></details>`;
}
let orderFilter = "all";
function supplierAlertsPanel() {
  const filters = [["all", "All"], ["out_of_stock", "Out of Stock"],
                   ["reduced", "Stock Reduced"], ["back_in_stock", "Back in Stock"]];
  return `<section class="admin-card supplier-watchdog-card" id="supplier-watchdog-card">
    <div class="an-top" style="margin-bottom:6px"><div><h2 class="admin-h" style="margin:0">Supplier Stock Changes</h2><p class="admin-note" style="margin:6px 0 0">Every supplier change the watchdog detected — went out of stock, stock reduced, or back in stock — with the old and new supplier quantity. Alerts also arrive by email the moment a change is found. Background checks are diagnostic only and never change your shop stock.</p></div><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button type="button" class="btn" id="supplier-watchdog-run">Check Supplier Stock Now</button><button type="button" class="btn btn-line" id="supplier-watchdog-refresh">Refresh</button></div></div>
    <p class="admin-note" id="supplier-watchdog-status" role="status" aria-live="polite"></p>
    <div class="stats" id="supplier-change-counts"></div>
    <div class="supplier-alert-filters" id="supplier-change-filters" role="tablist" aria-label="Filter supplier stock changes">${filters.map(([key, label]) => `<button type="button" role="tab" class="an-rng${supplierChangeFilter === key ? " is-on" : ""}" data-supplier-change-filter="${key}" aria-selected="${supplierChangeFilter === key ? "true" : "false"}">${label}<em data-supplier-filter-count="${key}"></em></button>`).join("")}</div>
    <div id="supplier-change-list"><p class="empty">Loading supplier stock changes…</p></div>
  </section>
  <div class="admin-card" style="margin-top:14px"><div class="an-top" style="margin-bottom:6px"><div><h2 class="admin-h" style="margin:0">Current supplier status</h2><p class="admin-note" style="margin:6px 0 0">Only products that are live and in stock on your website are listed here, and only those are emailed as low/out. Anything you have already hidden, trashed or set to zero is left out. Background supplier checks are diagnostic only and never change your shop — the storefront changes only when you press the toggle.</p></div><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><label class="admin-note" style="display:flex;gap:6px;align-items:center">Sort <select id="supplier-alerts-sort" class="btn btn-line" style="padding:6px 10px"><option value="urgent">Most urgent first</option><option value="newest">Newest first</option><option value="name">Name A–Z</option></select></label><button type="button" class="btn btn-line" id="supplier-alerts-refresh">Refresh</button></div></div><div class="stats" id="supplier-alerts-summary"></div><div id="supplier-alerts-list"><p class="empty">Loading supplier alerts…</p></div></div>`;
}

/* ------------------------------------------------ supplier stock CHANGE feed */
let supplierChangeFilter = "all";
let supplierAlertCounts = { unread: 0, outOfStock: 0, reduced: 0, backInStock: 0 };
let supplierWatchdogTimer = 0;

function supplierChangeTypeClass(type) {
  return type === "out_of_stock" ? "is-out"
    : type === "back_in_stock" ? "is-ok" : "is-low";
}
function supplierChangeIcon(type) {
  return type === "out_of_stock" ? "⛔" : type === "back_in_stock" ? "✅" : "📉";
}
function supplierStockArrow(oldStock, newStock) {
  const text = (value) => value === null || value === undefined ? "not recorded" : `${Number(value) || 0} left`;
  return `${text(oldStock)} → ${text(newStock)}`;
}
function supplierChangeCardHTML(a) {
  const type = String(a.changeType || "");
  const when = timeAgo(a.createdAt);
  const variant = a.variant || a.variantKey || "";
  const supplier = a.supplierUrl
    ? `<a href="${esc(a.supplierUrl)}" target="_blank" rel="noopener noreferrer">Supplier page ↗</a>`
    : `<span class="admin-note">No supplier link saved</span>`;
  const resolved = a.status === "resolved";
  return `<article class="supplier-change-card ${esc(type)}" data-supplier-change="${esc(a.id)}">
    <i aria-hidden="true">${supplierChangeIcon(type)}</i>
    <div class="supplier-change-main"><strong>${esc(a.productName || a.productId || "Product")}</strong>
      ${variant ? `<small>${esc(variant)}</small>` : ""}
      <span class="admin-note">${esc(supplierStockArrow(a.oldStock, a.newStock))}${when ? ` · ${esc(when)}` : ""}</span>
      <span class="supplier-change-links">${supplier}</span>
    </div>
    <span class="adx-badge ${supplierChangeTypeClass(type)}${resolved ? " is-muted" : ""}">${esc(a.changeLabel || "Supplier Changed")}</span>
    <div class="supplier-change-actions">
      ${a.productId ? `<button type="button" class="btn btn-line" data-supplier-open-product="${esc(a.productId)}">Open product</button>` : ""}
      ${resolved ? `<span class="admin-note">Resolved${a.resolvedAt ? ` ${esc(timeAgo(a.resolvedAt))}` : ""}</span>`
                 : `<button type="button" class="btn btn-line" data-supplier-resolve="${esc(a.id)}">Mark resolved</button>`}
    </div>
  </article>`;
}
function paintSupplierFilterCounts(counts) {
  counts = counts || {};
  const values = { all: Number(counts.unread) || 0,
                   out_of_stock: Number(counts.outOfStock) || 0,
                   reduced: Number(counts.reduced) || 0,
                   back_in_stock: Number(counts.backInStock) || 0 };
  document.querySelectorAll("[data-supplier-filter-count]").forEach((el) => {
    const n = values[el.dataset.supplierFilterCount] || 0;
    el.textContent = n ? ` ${n}` : "";
    el.hidden = !n;
  });
  paintSupplierAlertBadge(values.all);
}
function paintSupplierAlertBadge(n) {
  n = Math.max(0, Number(n) || 0);
  document.querySelectorAll("[data-supplier-alert-badge]").forEach((badge) => {
    badge.textContent = n;
    badge.hidden = n === 0;
  });
}
async function resolveSupplierChange(alertId, button) {
  if (!alertId) return;
  if (button) button.disabled = true;
  try {
    const csrf = await window.JA_NET.csrf();
    const response = await timedFetch(`api/admin/supplier-stock-alerts/${encodeURIComponent(alertId)}/resolve`, { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: "{}" });
    const result = await response.json();
    if (!response.ok || result.ok === false) throw new Error(result.error || "Could not resolve that alert.");
    JA.success("Alert marked resolved.");
    await fillSupplierChangeAlerts();
    await fillSupplierAlertBanner();
  } catch (error) {
    if (button) button.disabled = false;
    JA.toast(error.message || "Could not resolve that alert.");
  }
}
async function fillSupplierChangeAlerts() {
  const box = $("#supplier-change-list"); if (!box) return;
  const countsBox = $("#supplier-change-counts");
  const status = $("#supplier-watchdog-status");
  document.querySelectorAll("[data-supplier-change-filter]").forEach((button) => {
    const on = button.dataset.supplierChangeFilter === supplierChangeFilter;
    button.classList.toggle("is-on", on);
    button.setAttribute("aria-selected", on ? "true" : "false");
    if (!button.dataset.bound) {
      button.dataset.bound = "1";
      button.onclick = () => { supplierChangeFilter = button.dataset.supplierChangeFilter; fillSupplierChangeAlerts(); };
    }
  });
  const run = $("#supplier-watchdog-run");
  if (run && !run.dataset.bound) {
    run.dataset.bound = "1";
    run.onclick = () => checkSupplierStockNow(run);
  }
  const refresh = $("#supplier-watchdog-refresh");
  if (refresh && !refresh.dataset.bound) {
    refresh.dataset.bound = "1";
    refresh.onclick = () => { fillSupplierChangeAlerts(); fillSupplierAlerts(); };
  }
  try {
    const res = await timedFetch(`api/admin/supplier-stock-alerts?type=${encodeURIComponent(supplierChangeFilter)}&status=all&limit=100`, { cache: "no-store" });
    const data = await res.json();
    if (!res.ok || data.ok === false) throw new Error(data.error || "Supplier stock alerts unavailable");
    const rows = data.alerts || [];
    const counts = data.counts || {};
    supplierAlertCounts = counts;
    paintSupplierFilterCounts(counts);
    if (countsBox) countsBox.innerHTML = [
      ["Unread", counts.unread || 0, "need your attention"],
      ["Out of stock", counts.outOfStock || 0, "supplier says none"],
      ["Stock reduced", counts.reduced || 0, "supplier quantity dropped"],
      ["Back in stock", counts.backInStock || 0, "supplier restocked"],
      ["Resolved", counts.resolved || 0, "already handled"],
    ].map(([k, v, s]) => `<div class="stat"><span class="kicker">${esc(k)}</span><b>${esc(String(v))}</b>${s ? `<i>${esc(s)}</i>` : ""}</div>`).join("");
    if (status && !status.dataset.fixed) {
      const wd = data.watchdog || {};
      const lastSweep = wd.last || wd.summary || {};
      status.textContent = data.storageReady === false
        ? "The alert store could not be read, so this list may be incomplete. Try Refresh."
        : `${wd.running ? "A full check is running now. " : ""}Last check: ${lastSweep.at ? timeAgo(lastSweep.at) : "not recorded in this process yet"}. Full sweeps run every 20 minutes; a change is emailed as soon as it is found.`;
    }
    const body = rows.length
      ? rows.map(supplierChangeCardHTML).join("")
      : `<p class="empty">${supplierChangeFilter === "all" ? "No supplier stock changes recorded yet. Press “Check Supplier Stock Now” to run a full check." : "No alerts of this type."}</p>`;
    box.innerHTML = body;
    box.querySelectorAll("[data-supplier-resolve]").forEach((button) => {
      button.onclick = () => resolveSupplierChange(button.dataset.supplierResolve, button);
    });
    box.querySelectorAll("[data-supplier-open-product]").forEach((button) => {
      button.onclick = () => openSupplierAlertProduct(button.dataset.supplierOpenProduct);
    });
  } catch (error) {
    if (countsBox) countsBox.innerHTML = "";
    box.innerHTML = `<p class="empty" role="alert">${esc(error.message || "Supplier stock alerts unavailable")}</p>`;
  }
}
function openSupplierAlertProduct(productId) {
  const pid = String(productId || "");
  if (!pid) return;
  if (JA.product && JA.product(pid)) { editingId = pid; paintDesk("products"); }
  else JA.toast("That product is no longer in the catalogue.");
}
async function checkSupplierStockNow(button) {
  const status = $("#supplier-watchdog-status");
  if (button) { button.disabled = true; button.textContent = "Checking…"; }
  if (status) status.textContent = "Checking every product and variant with a supplier link. This can take a minute for a large catalogue…";
  try {
    const csrf = await window.JA_NET.csrf();
    const response = await timedFetch("api/admin/watchdog/run", { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify({ mode: "full", wait: true, waitSeconds: 25 }) });
    const result = await response.json();
    if (!response.ok || result.ok === false) throw new Error(result.error || "The supplier check could not start.");
    const state = result.state || {};
    if (state.running) {
      if (status) status.textContent = "The full check is still running in the background. This list refreshes automatically when it finishes.";
      if (supplierWatchdogTimer) clearTimeout(supplierWatchdogTimer);
      supplierWatchdogTimer = setTimeout(async () => {
        try {
          const sres = await timedFetch("api/admin/watchdog/status", { cache: "no-store" });
          const sdata = await sres.json();
          if (sdata && sdata.ok && !(sdata.watchdog || {}).running) {
            await fillSupplierChangeAlerts();
            await fillSupplierAlertBanner();
            await fillSupplierAlerts();
          } else {
            checkSupplierStockNow(null);
          }
        } catch (e) { /* the next visit refreshes */ }
      }, 5000);
    } else {
      const last = (state.last || state.summary || {});
      JA.success(`Supplier check finished: ${Number(last.checked) || 0} product(s) checked, ${Number(last.updated) || 0} updated.`);
      await fillSupplierChangeAlerts();
      await fillSupplierAlertBanner();
      await fillSupplierAlerts();
    }
  } catch (error) {
    if (status) status.textContent = "";
    JA.toast(error.message || "The supplier check could not start.");
  } finally {
    if (button) { button.disabled = false; button.textContent = "Check Supplier Stock Now"; }
  }
}
async function fillSupplierAlertBanner() {
  const box = $("#supplier-alert-banner"); if (!box) return;
  try {
    const res = await timedFetch("api/admin/supplier-stock-alerts?status=unread&limit=50", { cache: "no-store" });
    const data = await res.json();
    if (!res.ok || data.ok === false) throw new Error(data.error || "Supplier alerts unavailable");
    const counts = data.counts || {};
    supplierAlertCounts = counts;
    paintSupplierAlertBadge(counts.unread || 0);
    const unread = Number(counts.unread) || 0;
    if (!unread) { box.hidden = true; box.innerHTML = ""; return; }
    box.hidden = false;
    box.innerHTML = `<button type="button" class="supplier-alert-banner-main" data-supplier-alert-open>
      <i aria-hidden="true">🔔</i>
      <span><strong>${esc(String(unread))} new supplier stock alert${unread === 1 ? "" : "s"}</strong>
      <small>${Number(counts.outOfStock) || 0} Out of Stock · ${Number(counts.reduced) || 0} Stock Reduced · ${Number(counts.backInStock) || 0} Back in Stock</small></span>
      <em>Tap to review →</em></button>`;
    const open = box.querySelector("[data-supplier-alert-open]");
    if (open) open.onclick = () => paintDesk("supplierAlerts");
  } catch (error) {
    // Keep the last known badge instead of pretending the queue is empty.
  }
}

/** One flagged product: card details, supplier badge, direct link, 1-click toggle. */
function supplierAlertCardHTML(p) {
  const out = p.status === "out_of_stock";
  const badge = out ? "Supplier Out of Stock" : "Supplier Stock Low";
  const price = [Number(p.priceNgn) > 0 ? JA.money(Number(p.priceNgn), "NGN") : "",
                 Number(p.priceCfa) > 0 ? JA.money(Number(p.priceCfa), "CFA") : ""]
    .filter(Boolean).join(" · ");
  const stockLine = p.stock == null ? "Stock unknown" : `Shop stock ${Number(p.stock) || 0}`;
  const link = p.supplierUrl
    ? `<a href="${esc(p.supplierUrl)}" target="_blank" rel="noopener noreferrer">Open supplier listing ↗</a>`
    : `<span class="admin-note">No supplier link saved</span>`;
  return `<article class="admin-card supplier-alert" style="display:flex;gap:14px;align-items:center;margin:10px 0;flex-wrap:wrap">`
    + `<img src="${esc(JA.asset(p.image || "images/products/_placeholder.jpg"))}" alt="${esc(p.name || "Product")}" width="72" height="72" loading="lazy" decoding="async" style="object-fit:cover;border-radius:10px" data-ph="images/products/_placeholder.jpg" onerror="fallbackImg(event)"/>`
    + `<div style="flex:1;min-width:180px"><strong>${esc(p.name || p.id)}</strong>`
    + `<div class="admin-note">${esc([price, stockLine].filter(Boolean).join(" · "))}</div>`
    + `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:6px"><span class="adx-badge ${out ? "is-out" : "is-low"}">${esc(badge)}</span>`
    + `<span class="adx-badge is-ok">Live &amp; in stock</span>${link}</div></div>`
    + `<div style="display:flex;gap:8px;flex-wrap:wrap">${p.seen ? "" : `<button type="button" class="btn btn-line" data-supplier-seen="${esc(p.id)}">Mark as seen</button>`}<button type="button" class="btn" data-supplier-toggle="${esc(p.id)}">Toggle Out of Stock</button></div>`
    + `</article>`;
}

let supplierAlertsSort = "urgent";

async function fillSupplierAlerts() {
  const box = $("#supplier-alerts-list"); if (!box) return;
  const summary = $("#supplier-alerts-summary");
  const refresh = $("#supplier-alerts-refresh");
  const sortSel = $("#supplier-alerts-sort");
  if (refresh && !refresh.dataset.bound) { refresh.dataset.bound = "1"; refresh.onclick = () => fillSupplierAlerts(); }
  if (sortSel) { sortSel.value = supplierAlertsSort; if (!sortSel.dataset.bound) { sortSel.dataset.bound = "1"; sortSel.onchange = () => { supplierAlertsSort = sortSel.value; fillSupplierAlerts(); }; } }
  try {
    const res = await timedFetch(`api/admin/supplier-alerts?sort=${encodeURIComponent(supplierAlertsSort)}`, { cache: "no-store" });
    const data = await res.json(); if (!res.ok || data.ok === false) throw new Error(data.error || "Supplier alerts unavailable");
    const rows = data.alerts || [];
    const fresh = rows.filter((p) => !p.seen);
    const seen = rows.filter((p) => p.seen);
    const outCount = rows.filter((p) => p.status === "out_of_stock").length;
    const lowCount = rows.filter((p) => p.status === "low_stock").length;
    const excluded = Number((data.counts || {}).excluded) || 0;
    if (summary) summary.innerHTML = [
      ["New / unseen", fresh.length, "need your attention"],
      ["Previously seen", seen.length, "already acknowledged"],
      ["Out of stock", outCount, "supplier says none"],
      ["Low stock", lowCount, "supplier says few"],
      ["Left out", excluded, "already hidden or zero in your shop"],
    ].map(([k, v, s]) => `<div class="stat"><span class="kicker">${esc(k)}</span><b>${esc(String(v))}</b>${s ? `<i>${esc(s)}</i>` : ""}</div>`).join("");
    const ledgerNote = data.ledgerReady === false
      ? `<p class="admin-note">The record of which alerts you have already seen could not be read, so every alert is shown as new for now.</p>`
      : "";
    const freshHTML = fresh.length
      ? fresh.map(supplierAlertCardHTML).join("")
      : (rows.length
        ? `<p class="empty">No new supplier alerts. Everything flagged has been seen.</p>`
        : `<p class="empty">No supplier alerts right now. Every live, in-stock product with a checked supplier link reported stock — and nothing here can change your shop on its own.</p>`);
    const seenHTML = seen.length
      ? `<details class="supplier-seen-section" style="margin-top:14px"><summary style="cursor:pointer;font-weight:600">Previously Seen (${seen.length})</summary>${seen.map(supplierAlertCardHTML).join("")}</details>`
      : "";
    box.innerHTML = `${ledgerNote}<h3 class="admin-h" style="margin:14px 0 4px;font-size:1.05rem">New / Unseen Alerts</h3>${freshHTML}${seenHTML}`;
    box.querySelectorAll("[data-supplier-seen]").forEach((button) => {
      button.onclick = () => markSupplierSeen(button.dataset.supplierSeen, button);
    });
    box.querySelectorAll("[data-supplier-toggle]").forEach((button) => {
      button.onclick = async () => {
        button.disabled = true;
        try {
          const csrf = await window.JA_NET.csrf();
          const response = await timedFetch(`api/admin/supplier-alerts/${encodeURIComponent(button.dataset.supplierToggle)}/toggle-out-of-stock`, { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: "{}" });
          const result = await response.json();
          if (!response.ok || result.ok === false) throw new Error(result.error || "Could not change availability");
          JA.success(result.outOfStock ? "Store item marked out of stock." : "Store item returned to stock.");
          fillSupplierAlerts();
        } catch (error) {
          button.disabled = false;
          JA.toast(error.message || "Could not change availability.");
        }
      };
    });
  } catch (error) {
    if (summary) summary.innerHTML = "";
    box.innerHTML = `<p class="empty">${esc(error.message || "Supplier alerts unavailable")}</p>`;
  }
}

function ordersPanel() {
  return `<div style="display:flex;justify-content:flex-end;margin-bottom:12px"><button type="button" class="btn" id="walkin-open">Record Offline / Walk-In Sale</button></div><dialog id="walkin-dialog" class="admin-modal"><form id="walkin-form" method="dialog"><h2>Record Offline / Walk-In Sale</h2><p class="admin-note">No email or phone number needed. Stock is deducted in the same database transaction, the sale counts in the Sales dashboard, and a row is pushed to the Google Sheets ledger.</p><label>Customer name<input name="customerName" required maxlength="160" autocomplete="off" placeholder="e.g. Mama Ngozi" /></label><label>Product<select name="productId" id="walkin-product" required><option value="">Loading products…</option></select></label><div class="admin-grid"><label>Quantity<input name="quantity" type="number" min="1" step="1" value="1" required /></label><label>Sale price (each)<input name="salePrice" type="number" min="1" step="1" required /></label><label>Currency<select name="currency"><option value="NGN">NGN ₦</option><option value="CFA">CFA</option></select></label><label>Payment method<select name="paymentMethod"><option value="cash">Cash</option><option value="transfer">Bank Transfer</option><option value="pos">POS</option></select></label></div><p class="admin-note" id="walkin-preview" role="status" aria-live="polite">Choose a product to see stock and expected profit.</p><div style="display:flex;gap:8px"><button class="btn" type="submit" id="walkin-submit">Record Sale</button><button class="btn btn-line" type="button" id="walkin-cancel">Cancel</button></div><p id="walkin-feedback" role="status" aria-live="polite"></p></form></dialog><div class="adx-order-filters" id="order-filters">${["all", "pending", "past", "confirmed", "declined"].map((s) => `<button type="button" class="an-rng${orderFilter === s ? " is-on" : ""}" data-ofilter="${s}">${s === "all" ? "All" : orderStatusLabel(s)}</button>`).join("")}</div><div class="adx-filter-bar" aria-label="Filter orders"><input id="order-search" type="search" placeholder="Search order, customer, email…" autocomplete="off" value="${esc(orderSearch)}" /><label>From <input id="order-from" type="date" value="${esc(orderFrom)}" /></label><label>To <input id="order-to" type="date" value="${esc(orderTo)}" /></label><button type="button" class="btn btn-line" id="order-filter-clear">Clear</button><label class="adx-select-all"><input type="checkbox" id="orders-select-visible" /> Select visible</label><a class="au-link-btn" id="orders-csv" href="api/admin/orders.csv" download>Download CSV</a></div><div class="adx-bulkbar" id="orders-bulk" hidden><strong><span id="orders-selected-count">0</span> selected</strong><button type="button" class="btn btn-line" data-order-bulk="select-visible">Select visible</button><button type="button" class="btn btn-line" data-order-bulk="confirm">Confirm selected</button><button type="button" class="btn btn-line btn-danger" data-order-bulk="delete">Delete selected</button><button type="button" class="au-link-btn" data-order-bulk="clear">Clear selection</button></div><p class="admin-note">Search and dates apply before the list is paginated. Tap an order to see everything — customer details, items, the payment receipt and the action buttons.</p><div id="orders-box"><p class="empty">Loading orders…</p></div><div id="orders-pager"></div><h3 class="admin-h">Receipts customers uploaded</h3><p class="admin-note" id="mail-status" role="status" aria-live="polite" style="margin-bottom:10px">Checking receipt emails…</p><button type="button" class="btn btn-line" id="mail-test" hidden>Email a test</button><div id="proofs-box"><p class="empty">Loading receipts…</p></div><div id="proofs-pager"></div><h3 class="admin-h">Background job failures</h3><p class="admin-note">Scheduler ticks and notification sends that failed, newest first — each one carries the error, the stack trace, the memory the worker was using and the record it was working on. Ten per page. Delete a report once you have resolved it, or clear the whole list.</p><div id="crash-health"></div><div class="adx-bulkbar" id="crash-toolbar" style="margin-bottom:10px"><button type="button" class="btn btn-line btn-danger" id="crash-clear-all">Clear all</button></div><div id="crash-box"><p class="empty">Loading crash reports…</p></div><div id="crash-pager"></div>`;
}
async function refreshMailStatus() {
  const note = $("#mail-status"); if (!note) return;
  const btn = $("#mail-test");
  let d = null;
  try { const res = await timedFetch("api/admin/mail/status", { cache: "no-store" }); if (res.ok) d = await res.json(); } catch (e) { d = null; }
  if (!d || d.ok === false) { note.textContent = "Shop emails: status unavailable."; if (btn) btn.hidden = true; return; }
  if (d.enabled) {
    note.textContent = `Shop emails: on via ${d.provider} to ${d.to}`;
    if (btn) btn.hidden = false;
  } else {
    note.textContent = "Shop emails: off — set " + (d.missing || []).join(", ") + " in Render (see ENVIRONMENT_VARIABLES.md). Every order and receipt still shows up here.";
    if (btn) btn.hidden = true;
  }
}
async function sendTestEmail() {
  const note = $("#mail-status"); const btn = $("#mail-test");
  if (btn) { btn.disabled = true; btn.textContent = "Sending…"; }
  if (note) note.textContent = "Sending a test email…";
  let res = null;
  try { res = await window.JA_NET.api("api/admin/mail/test", { method: "POST", json: {} }); } catch (e) { res = { ok: false, error: e.message }; }
  if (btn) { btn.disabled = false; btn.textContent = "Email a test"; }
  if (!res || res.ok === false) {
    if (note) note.textContent = "Shop emails: test failed — " + ((res && res.error) || "check the mail settings in Render.");
    JA.toast((res && res.error) || "The test email could not be sent.");
    return;
  }
  if (note) note.textContent = `Shop emails: on via ${res.provider} to ${res.to} — test email sent, check the inbox (and spam).`;
  // A tap that worked must say so, in green, like every other save.
  JA.success(`Test email sent to ${res.to || "the store address"}.`);
}
// ------------------------------------------------------- admin list paging
// Every scaling admin list (orders, uploaded receipts, notifications, crash
// reports) shows TEN records per page with Previous / Next controls, and
// each record is a collapsible row so an admin reads them one at a time
// instead of scrolling a wall of markup. Nothing is ever hidden for good:
// a record stays on its page until an admin deletes it explicitly.
const ADMIN_PAGE_SIZE = 10;

function pagerHTML(key, page, pages, total, noun) {
  const label = total === 1 ? noun : noun + "s";
  if (pages <= 1) return `<p class="admin-note">Showing all ${total} ${esc(label)}.</p>`;
  const nums = [];
  for (let n = 1; n <= pages; n++) {
    if (n === 1 || n === pages || Math.abs(n - page) <= 1) nums.push(n);
    else if (nums[nums.length - 1] !== "…") nums.push("…");
  }
  return `<div class="adx-pager">` +
    `<button type="button" ${page <= 1 ? "disabled" : ""} data-${key}-goto="${page - 1}">‹ Previous</button>` +
    nums.map((n) => n === "…"
      ? `<span class="gap">…</span>`
      : `<button type="button" class="${n === page ? "is-on" : ""}" data-${key}-goto="${n}">${n}</button>`).join("") +
    `<button type="button" ${page >= pages ? "disabled" : ""} data-${key}-goto="${page + 1}">Next ›</button>` +
    `</div><p class="admin-note">Page ${page} of ${pages} · ${total} ${esc(label)} in total · ${ADMIN_PAGE_SIZE} per page.</p>`;
}

function bindPager(root, key, onGo) {
  if (!root) return;
  root.querySelectorAll(`[data-${key}-goto]`).forEach((b) => {
    b.addEventListener("click", () => {
      const n = Number(b.getAttribute(`data-${key}-goto`));
      if (!isNaN(n)) onGo(n);
    });
  });
}

function clampPage(page, pages) {
  return Math.min(Math.max(1, Number(page) || 1), Math.max(1, pages));
}

// --------------------------------------------------------------- receipts
let proofPage = 1;
let proofRows = [];
let proofTotal = 0;
let proofPages = 1;

function proofCardHTML(p) {
  const when = (p.at || "").replace("T", " ").slice(0, 16);
  const kb = p.file_size ? Math.max(1, Math.round((p.file_size || 0) / 1024)) + " KB" : "";
  const fname = esc(p.file_name || "receipt");
  const viewer = p.file_url
    ? (fileTypeOf(p.file_url) === "image"
        ? `<a href="${esc(p.file_url)}" target="_blank" rel="noopener"><img class="proof-preview" src="${esc(p.file_url)}" alt="Receipt for ${esc(p.order_id || "")}" loading="lazy" /></a>`
        : `<button type="button" class="btn btn-line" data-receipt-open="${esc(p.file_url)}" data-receipt-label="Receipt for ${esc(p.order_id || "")}" data-receipt-name="${fname}">View ${esc(String(p.file_name || "file").split(".").pop().toUpperCase())}</button>`)
      + `<p class="proof-actions"><a class="btn btn-line" href="${esc(p.file_url)}" target="_blank" rel="noopener">Open full size</a><a class="btn btn-line" href="${esc(p.file_url)}" download="${fname}">Download</a>${kb ? `<small>${esc(kb)}</small>` : ""}</p>`
    : `<p class="empty">No file attached to this receipt.</p>`;
  return `<details class="adx-order adx-receipt" data-receipt="${esc(String(p.id))}">
    <summary class="adx-order-row">
      <span class="adx-order-id">${esc(p.order_id || "No order")}</span>
      <span class="adx-order-who"><strong>${esc(p.name || "Customer")}</strong><small>${esc(when)}${p.method ? " · " + esc(p.method) : ""}</small></span>
      <span class="adx-order-total">${esc(p.amount || "")}</span>
    </summary>
    <div class="adx-order-body">
      <p><strong>${esc(p.name || "Customer")}</strong></p>
      <p>${esc(p.phone || "")}${p.email ? " · " + esc(p.email) : ""}</p>
      ${p.items ? `<p><small>${esc(p.items)}</small></p>` : ""}
      ${p.quantity ? `<p><small>Quantity: ${esc(p.quantity)}</small></p>` : ""}
      ${p.note ? `<p class="order-note"><em>Note:</em> ${esc(p.note)}</p>` : ""}
      <div class="proof-frame-wrap">${viewer}</div>
      <div class="order-actions"><button type="button" class="btn btn-line btn-danger proof-del" data-del-proof="${esc(String(p.id))}">Delete this receipt</button></div>
    </div>
  </details>`;
}

function renderProofPage() {
  const box = $("#proofs-box"); if (!box) return;
  const pager = $("#proofs-pager");
  if (!proofTotal) {
    box.innerHTML = `<p class="empty">No receipts uploaded yet.</p>`;
    if (pager) pager.innerHTML = "";
    return;
  }
  box.innerHTML = proofRows.map(proofCardHTML).join("") +
    `<p class="admin-note">Tap a receipt to open it. The original file stays in receipt storage and is kept until you delete it here.</p>`;
  if (pager) {
    pager.innerHTML = pagerHTML("proof", proofPage, proofPages, proofTotal, "receipt");
    bindPager(pager, "proof", (n) => { proofPage = clampPage(n, proofPages); fillProofs(); });
  }
  box.querySelectorAll("[data-del-proof]").forEach((b) => {
    b.onclick = async () => {
      const id = b.dataset.delProof;
      if (!confirm("Delete this payment receipt permanently? The uploaded file is removed too.")) return;
      b.disabled = true; let res = null;
      try { res = await window.JA_NET.api("api/admin/payment-proofs/" + encodeURIComponent(id), { method: "DELETE" }); } catch (e) { res = null; }
      if (!res || res.ok === false) { JA.toast((res && res.error) || "Could not delete that receipt."); b.disabled = false; return; }
      JA.success(res.queued ? "Receipt queued — the file is being removed now." : "Receipt deleted."); fillProofs();
    };
  });
}

async function fillProofs() {
  const box = $("#proofs-box"); if (!box) return;
  const params = new URLSearchParams({ page: String(proofPage), perPage: String(ADMIN_PAGE_SIZE) });
  let data = null;
  try {
    const res = await timedFetch("api/admin/payment-proofs?" + params, { cache: "no-store" });
    if (res.ok) data = await res.json();
  } catch (e) { data = null; }
  if (!data || data.ok === false) {
    box.innerHTML = `<p class="empty">Receipts are unavailable right now. Try again in a moment.</p>`;
    const pager = $("#proofs-pager"); if (pager) pager.innerHTML = "";
    return;
  }
  proofRows = data.proofs || [];
  proofTotal = Number(data.total != null ? data.total : proofRows.length) || 0;
  proofPages = Math.max(1, Number(data.pages) || Math.ceil(proofTotal / ADMIN_PAGE_SIZE) || 1);
  // A page that emptied out (the last receipt on it was deleted) falls back
  // to the previous one instead of showing a blank list.
  if (proofPage > proofPages) { proofPage = proofPages; return fillProofs(); }
  renderProofPage();
}

// ----------------------------------------------------- worker crash reports
// "Background scheduler workers are not healthy" used to be all the owner
// ever saw. Each failed job is stored with its exception, stack trace,
// memory use and payload id; they are listed here ten at a time, each one
// collapsible so a trace can be read without burying the page.
let crashPage = 1;
let crashRows = [];
let crashTotal = 0;
let crashPages = 1;
let crashHealth = null;

function crashCardHTML(f) {
  const when = String(f.at || "").replace("T", " ").slice(0, 19);
  return `<details class="adx-order adx-crash" data-crash="${esc(String(f.id || ""))}">
    <summary class="adx-order-row">
      <span class="adx-order-id">${esc(f.job || "job")}</span>
      <span class="adx-order-who"><strong>${esc(f.error_type || "Error")}</strong><small>${esc(when)}${f.payload_id ? " · " + esc(f.payload_id) : ""}</small></span>
      <span class="adx-order-total">${esc(f.rss_mb ? f.rss_mb + " MB" : "")}</span>
    </summary>
    <div class="adx-order-body">
      <p><strong>${esc(f.error_type || "Error")}</strong>: ${esc(f.message || "")}</p>
      <p class="admin-note">Worker ${esc(f.worker || "unknown")} · attempt ${esc(String(f.attempt || 1))} · host ${esc(f.host || "unknown")} · memory ${esc(String(f.rss_mb || 0))} MB${f.payload_id ? " · payload " + esc(f.payload_id) : ""}</p>
      ${f.traceback ? `<pre class="adx-trace">${esc(f.traceback)}</pre>` : `<p class="empty">No stack trace was captured for this failure.</p>`}
      <button type="button" class="btn btn-line btn-danger" data-crash-delete="${esc(String(f.id || ""))}" style="margin-top:10px">Delete this report</button>
    </div>
  </details>`;
}

function renderCrashPage() {
  const box = $("#crash-box"); if (!box) return;
  const pager = $("#crash-pager");
  const health = $("#crash-health");
  if (health) {
    const b = crashHealth;
    health.innerHTML = !b
      ? `<p class="admin-note">Background workers are not running in this environment.</p>`
      : `<p class="admin-note">Maintenance worker: <strong>${b.maintenanceAlive ? "running" : "stopped"}</strong> · Reminder worker: <strong>${b.remindersAlive ? "running" : "stopped"}</strong> · last maintenance run ${esc(b.maintenanceLastRun || "—")} · last reminder run ${esc(b.remindersLastRun || "—")} · ${Number(b.failures || 0)} failure(s) recorded${Number(b.restarts || 0) ? ` · ${Number(b.restarts)} worker restart(s)` : ""}.</p>`;
  }
  if (!crashTotal) {
    box.innerHTML = `<p class="empty">No background job has failed. Nothing to investigate.</p>`;
    if (pager) pager.innerHTML = "";
    return;
  }
  box.innerHTML = crashRows.map(crashCardHTML).join("");
  box.querySelectorAll("[data-crash-delete]").forEach((btn) => {
    btn.onclick = async (e) => {
      e.preventDefault();
      const id = btn.dataset.crashDelete;
      if (!id || !confirm("Delete this crash report? This only removes it from the list.")) return;
      try {
        await window.JA_NET.api("api/admin/job-failures/" + encodeURIComponent(id), { method: "DELETE" });
        fillCrashReports();
        JA.success("Crash report deleted.");
      } catch (err) { JA.toast(err.message || "Could not delete that report."); }
    };
  });
  if (pager) {
    pager.innerHTML = pagerHTML("crash", crashPage, crashPages, crashTotal, "crash report");
    bindPager(pager, "crash", (n) => { crashPage = clampPage(n, crashPages); fillCrashReports(); });
  }
}

async function fillCrashReports() {
  const box = $("#crash-box"); if (!box) return;
  const params = new URLSearchParams({ page: String(crashPage), limit: String(ADMIN_PAGE_SIZE) });
  let data = null;
  try { data = await window.JA_NET.api("api/admin/job-failures" + (params.toString() ? "?" + params : "")); } catch (e) { data = null; }
  if (!data || data.ok === false) {
    box.innerHTML = `<p class="empty">Crash reports are unavailable right now.</p>`;
    return;
  }
  crashRows = data.failures || [];
  crashTotal = Number(data.total || 0);
  crashPages = Math.max(1, Number(data.pages) || 1);
  crashHealth = data.background || null;
  if (crashPage > crashPages) { crashPage = crashPages; return fillCrashReports(); }
  renderCrashPage();
}

async function clearAllCrashReports() {
  if (!crashTotal) { JA.toast("There is nothing to clear."); return; }
  if (!confirm(`Clear all ${crashTotal} crash report(s)? This only wipes this list - it does not change anything the workers already did.`)) return;
  const button = $("#crash-clear-all");
  if (button) button.disabled = true;
  try {
    await window.JA_NET.api("api/admin/job-failures", { method: "DELETE" });
    crashPage = 1;
    await fillCrashReports();
    JA.toast("Crash reports cleared.");
  } catch (err) {
    JA.toast(err.message || "Could not clear the crash reports.");
  } finally {
    if (button) button.disabled = false;
  }
}

function renderOrderPage() {
  const box = $("#orders-box"); if (!box) return;
  const allFiltered = orderFilter === "all" ? serverOrders : orderFilter === "past" ? serverOrders.filter((o) => (o.status || "pending") !== "pending") : serverOrders.filter((o) => (o.status || "pending") === orderFilter);
  const total = allFiltered.length;
  const pages = Math.max(1, Math.ceil(total / ORDER_PAGE));
  if (orderPage > pages) orderPage = pages;
  if (orderPage < 1) orderPage = 1;
  const start = (orderPage - 1) * ORDER_PAGE;
  const slice = allFiltered.slice(start, start + ORDER_PAGE);
  if (!total) {
    box.innerHTML = `<p class="empty">${orderFilter === "all" ? "No orders yet." : "No " + orderStatusLabel(orderFilter).toLowerCase() + " orders."}</p>`;
    const pg = document.getElementById("orders-pager"); if (pg) pg.innerHTML = "";
    bindOrderSelection(); updateOrderBulkUI();
    return;
  }
  box.innerHTML = slice.map(orderCardHTML).join("");
  const pager = document.getElementById("orders-pager");
  if (pager) {
    pager.innerHTML = pagerHTML("order", orderPage, pages, total, "order");
    bindPager(pager, "order", (n) => { orderPage = clampPage(n, pages); renderOrderPage(); });
  }
  bindOrderButtons();
  bindOrderSelection();
  updateOrderBulkUI();
}
function updateOrderBulkUI() {
  const bar = $("#orders-bulk");
  if (!bar) return;
  const valid = new Set(serverOrders.map((o) => String(o.id)));
  selectedOrderIds.forEach((id) => { if (!valid.has(String(id))) selectedOrderIds.delete(id); });
  const count = selectedOrderIds.size;
  bar.hidden = !count;
  const label = $("#orders-selected-count"); if (label) label.textContent = count;
  const visible = [...($("#orders-box")?.querySelectorAll("[data-order-select]") || [])];
  const select = $("#orders-select-visible");
  if (select) { const n = visible.filter((input) => selectedOrderIds.has(String(input.dataset.orderSelect))).length; select.checked = visible.length > 0 && n === visible.length; select.indeterminate = n > 0 && n < visible.length; }
}
function bindOrderSelection() {
  const box = $("#orders-box"); if (!box) return;
  box.querySelectorAll("[data-order-select]").forEach((input) => {
    input.onchange = () => {
      const id = String(input.dataset.orderSelect);
      if (input.checked) selectedOrderIds.add(id); else selectedOrderIds.delete(id);
      updateOrderBulkUI();
    };
    input.onclick = (e) => e.stopPropagation();
  });
  const select = $("#orders-select-visible");
  if (select) select.onchange = () => {
    $("#orders-box")?.querySelectorAll("[data-order-select]").forEach((input) => {
      const id = String(input.dataset.orderSelect);
      if (select.checked) selectedOrderIds.add(id); else selectedOrderIds.delete(id);
      input.checked = select.checked;
    });
    updateOrderBulkUI();
  };
}
function bindOrderBulk() {
  const bar = $("#orders-bulk"); if (!bar || bar.dataset.bound === "1") return;
  bar.dataset.bound = "1";
  bar.addEventListener("click", async (e) => {
    const button = e.target.closest("[data-order-bulk]"); if (!button) return;
    const action = button.dataset.orderBulk;
    if (action === "clear") { selectedOrderIds.clear(); renderOrderPage(); return; }
    if (action === "select-visible") {
      $("#orders-box")?.querySelectorAll("[data-order-select]").forEach((input) => { selectedOrderIds.add(String(input.dataset.orderSelect)); input.checked = true; });
      updateOrderBulkUI(); return;
    }
    const ids = [...selectedOrderIds].filter((id) => serverOrders.some((o) => String(o.id) === id));
    if (!ids.length) return;
    if (action === "confirm") {
      const pending = ids.filter((id) => (serverOrders.find((o) => String(o.id) === id) || {}).status === "pending");
      if (!pending.length) { JA.toast("Select at least one pending order to confirm."); return; }
      if (!confirm(`Confirm payment for ${pending.length} selected order${pending.length === 1 ? "" : "s"}?`)) return;
      button.disabled = true;
      const results = await Promise.all(pending.map((id) => JA.setOrderStatus(id, "confirmed")));
      button.disabled = false;
      const ok = results.filter((r) => r && r.ok !== false).length;
      selectedOrderIds.clear(); (ok === pending.length ? JA.success : JA.toast)(`${ok} order${ok === 1 ? "" : "s"} confirmed${ok < pending.length ? ` · ${pending.length - ok} failed` : ""}.`);
      fillOrders(); return;
    }
    if (action === "delete") {
      if (!confirm(`Delete ${ids.length} selected order${ids.length === 1 ? "" : "s"} permanently? Payment receipts will also be removed.`)) return;
      button.disabled = true;
      const results = await Promise.all(ids.map((id) => JA.deleteOrder(id)));
      button.disabled = false;
      const ok = results.filter((r) => r && r.ok !== false).length;
      if (ok) serverOrders = serverOrders.filter((o) => !ids.includes(String(o.id)));
      selectedOrderIds.clear(); JA.toast(`${ok} order${ok === 1 ? "" : "s"} deleted${ok < ids.length ? ` · ${ids.length - ok} failed` : ""}.`);
      renderOrderPage(); fillProofs();
    }
  });
}
async function bindWalkinSale() {
  const open = $("#walkin-open"), dialog = $("#walkin-dialog"),
        form = $("#walkin-form"), select = $("#walkin-product");
  if (!open || !dialog || !form || !select) return;
  const preview = $("#walkin-preview"), feedback = $("#walkin-feedback"),
        submit = $("#walkin-submit");
  const money = (value, currency) => (window.JA && JA.money)
    ? JA.money(Number(value) || 0, currency)
    : (currency === "CFA" ? "FCFA " : "₦") + (Number(value) || 0).toLocaleString();
  let catalog = [];

  const selected = () => catalog.find((p) => String(p.id) === String(select.value)) || null;
  function paintPreview() {
    if (!preview) return;
    const p = selected();
    if (!p) { preview.textContent = "Choose a product to see stock and expected profit."; return; }
    const currency = form.elements.currency.value;
    const qty = Math.max(1, Number(form.elements.quantity.value) || 1);
    const price = Number(form.elements.salePrice.value) || 0;
    const unitCost = Number(currency === "CFA" ? p.supplierCostCfa : p.supplierCost) || 0;
    const profit = (price - unitCost) * qty;
    const bits = [`Stock left: ${Number(p.stock) || 0}`];
    if (price) bits.push(`Sale ${money(price * qty, currency)}`);
    bits.push(unitCost
      ? `Cost ${money(unitCost * qty, currency)} · Net profit ${money(profit, currency)}`
      : "No cost price saved for this product — profit will be flagged until you add one.");
    if (price && qty > (Number(p.stock) || 0)) bits.push("⚠ More than the stock left — the sale will be refused.");
    preview.textContent = bits.join(" · ");
  }

  open.onclick = async () => {
    dialog.showModal();
    if (feedback) feedback.textContent = "";
    try {
      const r = await timedFetch("api/admin/walk-in/products", { cache: "no-store" });
      const d = await r.json();
      if (!r.ok || d.ok === false) throw new Error(d.error || "Products unavailable");
      catalog = d.products || [];
      select.innerHTML = '<option value="">Choose a product</option>' + catalog.map((p) =>
        `<option value="${esc(p.id)}">${esc(p.name)} · stock ${Number(p.stock) || 0}</option>`).join("");
      paintPreview();
      form.elements.salePrice.value = "";
      form.elements.customerName.value = "";
      form.elements.quantity.value = "1";
    } catch (e) {
      select.innerHTML = `<option value="">${esc(e.message)}</option>`;
      if (preview) preview.textContent = e.message;
    }
  };
  $("#walkin-cancel").onclick = () => dialog.close();
  select.onchange = () => {
    const p = selected();
    const currency = form.elements.currency.value;
    if (p) {
      const price = currency === "CFA" ? p.priceCfa : p.priceNgn;
      if (price) form.elements.salePrice.value = Math.round(Number(price) || 0);
    }
    paintPreview();
  };
  form.elements.currency.onchange = () => select.dispatchEvent(new Event("change"));
  form.elements.quantity.oninput = paintPreview;
  form.elements.salePrice.oninput = paintPreview;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(form), body = Object.fromEntries(fd.entries());
    if (feedback) feedback.textContent = "Recording sale…";
    if (submit) submit.disabled = true;
    try {
      const csrf = await window.JA_NET.csrf();
      const r = await timedFetch("api/admin/walk-in-sales", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      if ((!r.ok && r.status !== 207) || d.ok === false) throw new Error(d.error || "Sale failed");
      const ledgerOk = !!(d.sheets && d.sheets.ok);
      if (feedback) {
        const profitLine = d.netProfit != null
          ? ` Net profit ${money(d.netProfit, d.currency || body.currency)}.` : "";
        feedback.textContent = (d.message || "Sale recorded.") + profitLine;
      }
      if (ledgerOk) JA.success(d.message || "Sale recorded.");
      else JA.toast(d.message || "Sale recorded, but the Google Sheets sync failed.", { kind: "error" });
      setTimeout(() => dialog.close(), 900);
      fillOrders();
      fillSales();
    } catch (err) {
      if (feedback) feedback.textContent = err.message || "Sale failed.";
      JA.toast(err.message || "Sale failed.", { kind: "error" });
    } finally {
      if (submit) submit.disabled = false;
    }
  };
}
async function fillOrders() {
  const box = $("#orders-box"); if (!box) return;
  bindWalkinSale();
  const opts = { limit: 1000 };
  if (orderSearch) opts.q = orderSearch;
  if (orderFrom) opts.from = orderFrom;
  if (orderTo) opts.to = orderTo;
  const ordersRequest = JA.adminOrders(opts);
  // The dock badge is Home's own "new orders" count (round 3), so the badge
  // and the Home card can never disagree.
  const homeRequest = window.JA_NET ? window.JA_NET.api("api/admin/home").catch(() => null) : Promise.resolve(null);
  serverOrders = await ordersRequest;
  const home = await homeRequest;
  if (home && home.ok !== false && home.home) setOrderBadge(home.home.newOrders || 0);
  bindOrderBulk();
  orderPage = 1;
  document.querySelectorAll("[data-ofilter]").forEach((b) => {
    b.onclick = () => {
      orderFilter = b.dataset.ofilter;
      selectedOrderIds.clear();
      orderPage = 1;
      document.querySelectorAll("[data-ofilter]").forEach((x) => x.classList.toggle("is-on", x === b));
      renderOrderPage();
    };
  });
  const search = $("#order-search"); const from = $("#order-from"); const to = $("#order-to");
  const apply = () => { selectedOrderIds.clear(); orderSearch = String(search?.value || "").trim(); orderFrom = String(from?.value || ""); orderTo = String(to?.value || ""); orderPage = 1; fillOrders(); };
  if (search) search.oninput = (() => { let timer; return () => { clearTimeout(timer); timer = setTimeout(apply, 250); }; })();
  if (from) from.onchange = apply; if (to) to.onchange = apply;
  const orderFilterClear = $("#order-filter-clear");
  if (orderFilterClear) orderFilterClear.onclick = () => { orderSearch = ""; orderFrom = ""; orderTo = ""; fillOrders(); };
  const csv = $("#orders-csv"); if (csv) { const p = new URLSearchParams(); if (orderSearch) p.set("q", orderSearch); if (orderFrom) p.set("from", orderFrom); if (orderTo) p.set("to", orderTo); csv.href = "api/admin/orders.csv" + (p.toString() ? "?" + p : ""); }
  renderOrderPage();
}
function bindOrderButtons() {
  const box = $("#orders-box"); if (!box) return;
  box.querySelectorAll("[data-confirm]").forEach((b) => {
    b.onclick = async () => {
      const id = b.dataset.confirm; b.disabled = true;
      const res = await JA.setOrderStatus(id, "confirmed");
      if (!res || res.ok === false) { JA.toast((res && res.error) || "Could not update the order."); b.disabled = false; return; }
      const o = serverOrders.find((x) => x.id === id);
      JA.success("Confirmed · " + id); fillOrders();
    };
  });
  box.querySelectorAll("[data-partial]").forEach((b) => {
    b.onclick = async () => {
      const id = b.dataset.partial;
      const order = serverOrders.find((o) => o.id === id) || {};
      const symbol = order.currency === "NGN" ? "₦" : "CFA";
      const raw = window.prompt(`Enter the amount received in ${symbol}. The order total is ${JA.money(order.total, order.currency)}.`, "");
      if (raw == null) return;
      const paidAmount = Number(String(raw).replace(/[^0-9]/g, ""));
      if (!paidAmount) { JA.toast("Enter the amount the customer paid."); return; }
      if (paidAmount >= Number(order.total || 0)) { JA.toast("That is not a partial payment. Confirm the order if the exact total was received."); return; }
      b.disabled = true;
      const res = await JA.setOrderStatus(id, "pending", { action: "partial_payment", paidAmount });
      if (!res || res.ok === false) { JA.toast((res && res.error) || "Could not record the partial payment."); b.disabled = false; return; }
      JA.success("Pending balance notification sent · " + id); fillOrders();
    };
  });
  box.querySelectorAll("[data-decline]").forEach((b) => {
    b.onclick = async () => {
      const id = b.dataset.decline;
      if (!window.confirm("Decline " + id + " because its payment image is invalid? The customer will be notified automatically.")) return;
      b.disabled = true;
      const res = await JA.setOrderStatus(id, "declined", { reason: "Invalid payment image uploaded" });
      if (!res || res.ok === false) { JA.toast((res && res.error) || "Could not update the order."); b.disabled = false; return; }
      JA.success("Declined and customer notified · " + id); fillOrders();
    };
  });
  box.querySelectorAll("[data-reopen]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      const res = await JA.setOrderStatus(b.dataset.reopen, "pending");
      if (!res || res.ok === false) { JA.toast((res && res.error) || "Could not update the order."); b.disabled = false; return; }
      JA.success("Reopened · " + b.dataset.reopen); fillOrders();
    };
  });
  box.querySelectorAll("[data-delivered]").forEach((b) => {
    b.onclick = async () => {
      const id = b.dataset.delivered; b.disabled = true;
      try {
        await window.JA_NET.api(`api/admin/orders/${encodeURIComponent(id)}/delivered`, { method: "POST", body: {} });
        JA.success("Marked delivered · " + id);
        fillOrders();
        if (document.querySelector("#home-cards")) fillHome();
      } catch (err) {
        b.disabled = false;
        JA.error(String((err && (err.message || (err.data && err.data.error))) || "Could not mark that order delivered."));
      }
    };
  });
  box.querySelectorAll("[data-refund]").forEach((b) => {
    b.onclick = () => openOrderMoneySheet(b.dataset.refund, "refund");
  });
  box.querySelectorAll("[data-cancel-order]").forEach((b) => {
    b.onclick = () => openOrderMoneySheet(b.dataset.cancelOrder, "cancel");
  });
  box.querySelectorAll("[data-del-order]").forEach((b) => {
    b.onclick = async () => {
      const id = b.dataset.delOrder;
      if (!confirm("Delete order " + id + " permanently? Its payment receipt is removed too.")) return;
      b.disabled = true;
      const res = await JA.deleteOrder(id);
      if (!res || res.ok === false) { JA.toast((res && res.error) || "Could not delete the order."); b.disabled = false; return; }
      JA.success("Deleted " + id + "."); serverOrders = serverOrders.filter((o) => o.id !== id); renderOrderPage(); fillProofs();
    };
  });
}
/* Money actions live INSIDE the order (round 3): a refund is an amount with a
 * reason and its own date, and a cancellation deducts only the money actually
 * returned. Both are recorded on the order itself, so the sale that was
 * already counted is never rewritten. */
function openOrderMoneySheet(orderId, kind) {
  const order = serverOrders.find((o) => o.id === orderId) || { id: orderId };
  const currency = order.currency === "CFA" ? "CFA" : "NGN";
  const today = new Date().toISOString().slice(0, 10);
  const total = Number(order.total) || 0;
  const body = kind === "refund" ? `
    <form class="mn-form" id="refund-form">
      <p class="mn-hint">This order total is <strong>${esc(cashText(total, currency))}</strong>. A refund is deducted from the day you record it, and the supplier cost stays unless the supplier refunded you too.</p>
      <div class="mn-pair">
        <label>Amount refunded
          <input name="amount" type="number" min="1" step="1" inputmode="numeric" required placeholder="0" /></label>
        <label>Date
          <input name="date" type="date" value="${today}" /></label>
      </div>
      <label>Reason
        <input name="reason" maxlength="200" placeholder="e.g. wrong colour" /></label>
      <label class="mn-check"><input type="checkbox" name="reverseCost" /> The supplier refunded this item too (remove its cost from profit)</label>
      <p class="mn-form-error" data-sheet-error hidden role="alert"></p>
      <div class="mn-form-actions">
        <button type="submit" class="btn hm-primary">Record refund</button>
        <button type="button" class="btn btn-line" data-sheet-close>Cancel</button>
      </div>
    </form>` : `
    <form class="mn-form" id="cancel-form">
      <p class="mn-hint">Cancelling deducts only the money you actually returned. Anything still held shows as <strong>Refund due</strong> on Money.</p>
      <label>Reason
        <input name="reason" maxlength="200" placeholder="e.g. customer changed her mind" /></label>
      <div class="mn-pair">
        <label>Money already returned
          <input name="refunded" type="number" min="0" step="1" inputmode="numeric" value="0" /></label>
        <label>Date
          <input name="date" type="date" value="${today}" /></label>
      </div>
      <label class="mn-check"><input type="checkbox" name="keepCost" checked /> I already bought the goods (keep their supplier cost)</label>
      <p class="mn-form-error" data-sheet-error hidden role="alert"></p>
      <div class="mn-form-actions">
        <button type="submit" class="btn hm-primary">Cancel this order</button>
        <button type="button" class="btn btn-line" data-sheet-close>Not now</button>
      </div>
    </form>`;
  const sheet = moneySheet(kind === "refund" ? `Refund · ${orderId}` : `Cancel · ${orderId}`, body);
  const form = sheet.querySelector(kind === "refund" ? "#refund-form" : "#cancel-form");
  const field = (name) => form.querySelector(`[name="${name}"]`);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (moneyBusy) return;
    const amount = Math.round(Number((field("amount") || field("refunded") || {}).value) || 0);
    const date = (field("date") || {}).value || "";
    const reason = String((field("reason") || {}).value || "").trim();
    if (kind === "refund" && !(amount > 0)) {
      sheetError(sheet, "Type the amount you returned — it must be more than zero.");
      return;
    }
    moneyBusy = true;
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    try {
      if (kind === "refund") {
        await window.JA_NET.api(`api/admin/orders/${encodeURIComponent(orderId)}/refund`, {
          method: "POST",
          body: { amount, reason, date, reverseCost: !!(field("reverseCost") || {}).checked },
        });
        JA.success("Refund recorded.");
      } else {
        await window.JA_NET.api(`api/admin/orders/${encodeURIComponent(orderId)}/cancel`, {
          method: "POST",
          body: { reason, refunded: amount, keepCost: !!(field("keepCost") || {}).checked, date },
        });
        JA.success("Order cancelled.");
      }
      closeMoneySheet();
      fillOrders();
      if (document.querySelector("#home-cards")) fillHome();
    } catch (err) {
      sheetError(sheet, String((err && (err.message || (err.data && err.data.error))) || "That could not be saved."));
    } finally {
      moneyBusy = false;
      if (submit) submit.disabled = false;
    }
  });
}
function accountPanel() {
  return `<div class="admin-card"><h3 class="admin-h">Your account</h3><p class="admin-note">Signed in as <strong id="acct-email">…</strong>. You sign in with <strong>ADMIN_MASTER_PASSWORD</strong> — that is your main admin password. <strong>ADMIN_BOOTSTRAP_PASSWORD</strong> is the backup one, and it still works if the master password is ever unset. Both are managed in Render (Environment → Environment Variables), not in this portal: change one there and the new password works at your next sign-in.</p></div><details class="adx-advanced" style="margin-top:22px"><summary class="admin-h">Advanced settings</summary><div class="admin-card"><h3 class="admin-h">Connection &amp; sync</h3><p class="admin-note" id="sync-note">Checking for unsaved changes…</p><div style="display:flex;gap:10px;flex-wrap:wrap"><button class="btn btn-line" id="retry-sync">Retry now</button><button class="btn btn-line" id="reload-cat">Reload catalogue</button><button class="btn btn-line" id="repair-photos">Repair missing photos</button><button class="btn" id="sync-github" hidden>Sync to GitHub</button></div><div id="sync-status" role="status" aria-live="polite" class="admin-note" style="margin-top:12px"></div><p class="admin-note" style="margin-top:12px">Everything you save goes straight to the live store. If your Wi-Fi drops, the change waits on this device and sends itself as soon as you are back online.</p></div><div class="admin-card"><h3 class="admin-h">Storage cleanup</h3><p class="admin-note">Photos and receipts that no product or order uses any more stay in storage forever and eat the quota. The scan never touches files a live product or order still shows, and never touches uploads from the last two days (they may still be being saved).</p><div style="display:flex;gap:10px;flex-wrap:wrap"><button class="btn btn-line" id="storage-cleanup-scan">Scan storage now</button><button class="btn" id="storage-cleanup-apply" hidden>Delete unused files</button></div><p class="admin-note" id="storage-cleanup-out" role="status" aria-live="polite" style="margin-top:12px">Nothing scanned yet.</p></div><div class="admin-card" id="catalog-recovery-card"><h3 class="admin-h">Catalogue recovery &amp; write lock</h3><p class="admin-note">Restores every soft-deleted or unavailable product — photos, prices and categories included — without re-uploading anything. Permanently deleted products stay deleted. Background supplier checks and audits can no longer hide, unpublish or blank a product; only these buttons and the admin editor can.</p><div style="display:flex;gap:10px;flex-wrap:wrap"><button class="btn btn-line" id="catalog-health-refresh">Check catalogue</button><button class="btn" id="catalog-recover">Recover unavailable products</button><button class="btn btn-line" id="catalog-fix-covers">Make cover URLs absolute</button></div><p class="admin-note" id="catalog-health" role="status" aria-live="polite" style="margin-top:12px">Not checked yet.</p><p class="admin-note" id="catalog-recovery-out" role="status" aria-live="polite"></p></div></details>`;
}
function bindAccount() {
  const email = $("#acct-email");
  if (email) JA.adminSession(true).then((e) => { email.textContent = e || "unknown"; });
  const note = $("#sync-note");
  const paintSync = () => { if (!note) return; const n = JA.syncPending ? JA.syncPending() : 0; note.textContent = n ? `${n} change(s) are waiting for a connection.` : "Everything you save goes straight to the live store."; };
  paintSync(); if (window.JA_NET) window.JA_NET.onStatus(paintSync);
  const statusBox = $("#sync-status");
  let actionStarted = false;
  const buttons = [$("#retry-sync"), $("#reload-cat"), $("#sync-github")].filter(Boolean);
  // Keep this panel mounted so the completion message stays visible.
  function bindAction(selector, progress, action) {
    $(selector)?.addEventListener("click", async () => {
      if (buttons.some((b) => b.disabled)) return;
      actionStarted = true;
      buttons.forEach((b) => { b.disabled = true; });
      if (statusBox) statusBox.textContent = progress;
      try {
        const message = await action();
        if (statusBox) statusBox.textContent = message;
      } catch (e) {
        if (statusBox) statusBox.textContent = "Failed: " + (e.message || "Check your connection and try again.");
      } finally {
        buttons.forEach((b) => { b.disabled = false; });
        paintSync();
      }
    });
  }
  bindAction("#retry-sync", "Retrying unsaved changes…", async () => {
    if (!window.JA_NET || !JA.retryStrandedProducts) throw new Error("Sync is unavailable. Reload this page.");
    await window.JA_NET.flush(true);
    await JA.retryStrandedProducts();
    const pending = JA.syncPending();
    if (pending) throw new Error(`${pending} change(s) still waiting. Check your connection or sign in again, then retry.`);
    return "Retry complete. All changes are synced; no pending changes.";
  });
  bindAction("#reload-cat", "Reloading the live catalogue…", async () => {
    if (!JA.reloadCatalog) throw new Error("Catalogue loading is unavailable. Reload this page.");
    const count = await JA.reloadCatalog();
    return `Catalogue reloaded from the server: ${count} products. Open Products to view them.`;
  });
  async function syncFetch(url, options = {}) {
    const res = await fetch(url, {
      credentials: "same-origin", cache: "no-store", ...options,
      signal: AbortSignal.timeout(60000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || `Request failed (${res.status}). Please sign in again or retry.`);
    return data;
  }
  async function refreshSyncStatus() {
    if (!statusBox) return;
    try {
      const res = await fetch("api/admin/sync/status", { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(30000) });
      if (actionStarted) return;
      if (!res.ok) {
        statusBox.textContent = "Could not read the sync status.";
        const ghBtn = $("#sync-github");
        if (ghBtn) ghBtn.hidden = true;
        return;
      }
      const d = await res.json();
      if (actionStarted) return;
      const health = d.supabaseHealth || "";
      const label = health === "ok" ? "OK"
        : health === "unreachable" ? "UNREACHABLE"
        : "not configured";
      // Only offer "Sync to GitHub" when a token is actually configured —
      // the button used to sit there permanently and always fail. Hidden on
      // error/timeout too (d.gitToken must be positively true).
      const ghBtn = $("#sync-github");
      if (ghBtn) ghBtn.hidden = !d.gitToken;
      const bits = [];
      bits.push(health === "ok"
        ? "Your store database is connected."
        : health === "unreachable"
          ? "Your store database cannot be reached right now."
          : "No store database is configured.");
      if (d.gitToken) {
        bits.push(d.onWrite
          ? "A backup copy of every change is also saved to GitHub automatically."
          : "GitHub backup is available — use the Sync button.");
      }
      statusBox.innerHTML = bits.map((b) => JA.escape(b)).join("<br>");
    } catch (e) {
      if (actionStarted) return;
      // Hide the button on a status-call failure too: we cannot confirm a token.
      const ghBtn = $("#sync-github");
      if (ghBtn) ghBtn.hidden = true;
      statusBox.textContent = "Sync status unavailable.";
    }
  }
  refreshSyncStatus();
  bindAction("#repair-photos", "Checking every product photo…", async () => {
    // A product whose uploaded photo no longer exists in Supabase Storage
    // shows "PHOTO COMING SOON" however often it is saved with a new one -
    // the row keeps pointing at the dead URL. This asks the server to swap
    // each dead link for a photo that does exist and save it.
    if (!window.JA_NET || !window.JA_NET.csrf) throw new Error("Repair is unavailable. Reload this page.");
    const token = await window.JA_NET.csrf();
    const d = await syncFetch("api/admin/photos/repair", {
      method: "POST", headers: { "X-CSRF-Token": token || "" },
    });
    const fixed = (d.repaired || []).length;
    const stuck = (d.unrecoverable || []).length;
    if (!fixed && !stuck) return "Every product photo is there. Nothing to repair.";
    return fixed + " product photo(s) restored"
      + (stuck ? " · " + stuck + " product(s) have no photo left to use — open them and add one." : ".")
      + (fixed ? " The shop shows them now." : "");
  });
  // Catalogue recovery: the one-click "bring my products back" action, plus
  // the cover-URL repair that makes every saved photo an absolute public
  // bucket address. Both are admin-only and CSRF-guarded server-side.
  {
    const healthNote = $("#catalog-health");
    const out = $("#catalog-recovery-out");
    const checkBtn = $("#catalog-health-refresh");
    const recoverBtn = $("#catalog-recover");
    const coverBtn = $("#catalog-fix-covers");
    const paintHealth = async () => {
      if (!healthNote) return;
      healthNote.textContent = "Checking every product…";
      try {
        const d = await syncFetch("api/admin/catalog/health", { method: "GET" });
        const h = d.health || {};
        const bits = [`${h.products || 0} products`, `${h.unavailable || 0} unavailable`];
        if (h.missingCover) bits.push(`${h.missingCover} without a photo`);
        if (h.relativeCover) bits.push(`${h.relativeCover} with a relative cover URL`);
        if (h.nonAbsoluteCover) bits.push(`${h.nonAbsoluteCover} on another host`);
        if (h.missingCategory) bits.push(`${h.missingCategory} without a category`);
        bits.push(h.writeLock ? "write lock active" : "write lock NOT installed — run recover_unavailable_products.sql");
        healthNote.textContent = bits.join(" · ");
      } catch (err) {
        healthNote.textContent = "Catalogue health unavailable: " + (err.message || "retry");
      }
    };
    if (checkBtn && !checkBtn.dataset.bound) {
      checkBtn.dataset.bound = "1";
      checkBtn.onclick = () => paintHealth();
    }
    if (recoverBtn && !recoverBtn.dataset.bound) {
      recoverBtn.dataset.bound = "1";
      recoverBtn.onclick = async () => {
        if (!confirm("Restore every soft-deleted / unavailable product to the shop?\n\nPermanently deleted products stay deleted. Every restored row is logged.")) return;
        recoverBtn.disabled = true;
        if (out) out.textContent = "Restoring products in the database…";
        try {
          const csrf = await window.JA_NET.csrf();
          const d = await syncFetch("api/admin/catalog/recover", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || "" },
            body: JSON.stringify({ reason: "Admin catalogue recovery" }),
          });
          const report = d.report || {};
          const extra = [];
          if (report.prunedDeletedIds) extra.push(`${report.prunedDeletedIds} old delete marker(s) cleared`);
          if (report.skippedPermanent) extra.push(`${report.skippedPermanent} permanently deleted kept out`);
          if (report.repairedImages) extra.push(`${report.repairedImages} cover(s) repaired`);
          if (out) out.textContent = d.message + (extra.length ? " " + extra.join(" · ") + "." : "");
          JA.success(d.message || "Catalogue recovered.");
          if (JA.reloadCatalog) await JA.reloadCatalog();
          paintHealth();
        } catch (err) {
          if (out) out.textContent = "Recovery failed: " + (err.message || "retry");
          JA.toast(err.message || "Recovery failed.");
        } finally {
          recoverBtn.disabled = false;
        }
      };
    }
    if (coverBtn && !coverBtn.dataset.bound) {
      coverBtn.dataset.bound = "1";
      coverBtn.onclick = async () => {
        coverBtn.disabled = true;
        if (out) out.textContent = "Checking every saved cover URL…";
        try {
          const csrf = await window.JA_NET.csrf();
          const d = await syncFetch("api/admin/catalog/repair-image-urls", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || "" },
            body: "{}",
          });
          if (out) out.textContent = d.message || "Covers checked.";
          JA.success(d.message || "Covers checked.");
          if (d.fixed && JA.reloadCatalog) await JA.reloadCatalog();
          paintHealth();
        } catch (err) {
          if (out) out.textContent = "Cover repair failed: " + (err.message || "retry");
          JA.toast(err.message || "Cover repair failed.");
        } finally {
          coverBtn.disabled = false;
        }
      };
    }
    paintHealth();
  }
  // Storage cleanup: a two-step flow - the scan only REPORTS (dry-run), and
  // the delete button appears once there is something safe to remove. The
  // server re-validates every file against the live catalogue at apply time,
  // so a photo saved between the scan and the click is never purged.
  {
    const scanBtn = $("#storage-cleanup-scan");
    const applyBtn = $("#storage-cleanup-apply");
    const out = $("#storage-cleanup-out");
    if (scanBtn && applyBtn && out && !scanBtn.dataset.bound) {
      scanBtn.dataset.bound = "1";
      const call = (body) => window.JA_NET.api("api/admin/storage/cleanup", {
        method: "POST", json: body || {}, queue: false, label: "Storage cleanup",
      });
      scanBtn.onclick = async () => {
        scanBtn.disabled = true; applyBtn.hidden = true;
        out.textContent = "Scanning every product, order, receipt and setting…";
        try {
          const d = await call({});
          if (d && d.ok === false) throw new Error(d.error || "The scan failed.");
          const n = Number(d.candidate_count || 0);
          const mb = Number(d.freedMb || 0) || (Number(d.candidate_bytes || 0) / 1048576);
          const dups = (d.duplicate_groups || []).length;
          out.textContent = n
            ? `${n} unused file(s) found (${mb.toFixed(1)} MB` + (dups ? `, ${dups} duplicate group(s)` : "") + `) out of ${Number(d.objects || 0)} stored. Files shown by a live product, order or the site itself are never touched.`
            : `Nothing to clean: every file is still used (scanned ${Number(d.objects || 0)}, referenced ${Number(d.referenced || 0)}).`;
          if (n) { applyBtn.hidden = false; applyBtn.textContent = `Delete ${n} unused file${n === 1 ? "" : "s"}`; }
        } catch (e) {
          out.textContent = "Failed: " + (e.message || "Check your connection and try again.");
        } finally { scanBtn.disabled = false; }
      };
      applyBtn.onclick = async () => {
        applyBtn.disabled = true;
        out.textContent = "Deleting the unused files…";
        try {
          const d = await call({ apply: true });
          if (d && d.ok === false) throw new Error((d.errors && d.errors[0]) || d.error || "The cleanup failed.");
          const n = (d.deleted || []).length;
          const mb = Number(d.freedMb || 0);
          out.textContent = d && d.errors && d.errors.length
            ? `Deleted ${n} file(s), freed ${mb.toFixed(1)} MB — but ${d.errors.length} file(s) could not be removed. Try again in a moment.`
            : `Done: deleted ${n} file(s) and freed ${mb.toFixed(1)} MB of storage.`;
          applyBtn.hidden = true;
        } catch (e) {
          out.textContent = "Failed: " + (e.message || "Check your connection and try again.");
        } finally { applyBtn.disabled = false; }
      };
    }
  }
  bindAction("#sync-github", "Syncing the catalogue backup to GitHub…", async () => {
    if (!window.JA_NET || !window.JA_NET.csrf) throw new Error("Sync is unavailable. Reload this page.");
    const token = await window.JA_NET.csrf();
    const d = await syncFetch("api/admin/sync/repo", {
      method: "POST", headers: { "X-CSRF-Token": token || "" },
    });
    if (d.pushed) return "Synced and pushed to GitHub" + (d.branch ? ` (${d.branch})` : "") + ".";
    return d.note || (d.committed ? "Committed locally, but not pushed to GitHub." : "Sync complete. No repository changes to push.");
  });
}
/* ==================================== compact "Products to feature" picker
 * Owner request 2026-10-05: the picker stays inside a compact, scrollable
 * dropdown instead of an expanded inline list, paints one page of matches at
 * a time (a 300-product catalogue never renders 300 rows on the dashboard),
 * and shows prices in the shop's CURRENT currency - Naira (₦) in an
 * English/NGN context, CFA Franc in a French/XOF context - rather than a
 * hardcoded one.
 */
const MK_PICKER_PAGE = 40;

/** The currency the admin is browsing in right now (English => NGN,
 *  French => CFA). Exported for the picker rows and asserted by tests. */
function marketingCurrency() {
  let raw = "NGN";
  try { raw = String((JA.currency && JA.currency()) || "NGN").toUpperCase(); } catch (e) { raw = "NGN"; }
  return (raw === "CFA" || raw === "XOF") ? "CFA" : "NGN";
}

/** One catalogue price, formatted for the active currency: ₦12,000 in NGN,
 *  "6,000 CFA" in XOF/French (the same ceiling the storefront uses).
 *  A variant-priced product (base price optional) reads "from ₦2,500". */
function marketingPickerPrice(p) {
  const range = JA.priceRangeOf ? JA.priceRangeOf(p, "NGN") : null;
  const ngn = (Number((p && p.priceNgn) || 0) > 0) ? Number(p.priceNgn)
    : (range ? range.min : 0);
  if (marketingCurrency() === "CFA") {
    const cfa = JA.toCfa ? JA.toCfa(ngn) : toCfaLive(ngn);
    return JA.money(cfa, "CFA");
  }
  return JA.money(ngn, "NGN");
}

/* =====================================================================
 * MARKETING ORDERING & ROTATION  (owner request 2026-12-10)
 *
 * "It only pulls from the oldest products and keeps repeating the same few
 * items." Three causes, three fixes, one shared core so the campaign
 * composer, the broadcast builder and the broadcast feed all behave the
 * same way:
 *
 *   1. ORDER - every marketing list is sorted NEWEST TO OLDEST using
 *      created_at DESC and falling back to updated_at DESC (and then to the
 *      numeric tail of the id) for rows that carry only one of the two.
 *   2. COVERAGE - the rotation walks the WHOLE eligible catalogue across
 *      every category instead of capping itself at one pick per category,
 *      and the price lists page through every row instead of a capped
 *      slice, so no product is unreachable.
 *   3. ROTATION - a deterministic day-plus-slot offset (or an explicit
 *      shuffle) starts each rotation at a different place in the list, so
 *      consecutive days cannot suggest the same slice back to back, and a
 *      recent-ids trail kept on the SERVER (growth setting
 *      `marketingRecentPicks` - the admin portal stores no setting in the
 *      browser) actively skips anything already suggested recently.
 * ===================================================================== */
// Days of history a rotation avoids repeating. Two days = a product is not
// suggested again on the very next rotation, which is the "same few items"
// complaint; with a catalogue large enough the window grows to five.
const MK_ROTATION_AVOID_DAYS = 3;

/** A product's creation time in ms, newest-first ordering support.
 *
 *  created_at is the owner's "Newest" anchor; a row that only carries
 *  updated_at still sorts sensibly, and a row with neither falls back to
 *  the numeric tail of its id (generated ids are time-ordered), then to its
 *  name so the order is always stable and never random.
 */
function marketingTimeValue(p) {
  const row = p || {};
  const parse = (raw) => {
    const text = String(raw == null ? "" : raw).trim();
    if (!text) return null;
    const iso = /([zZ]|[+-]\d\d:?\d\d)$/.test(text) ? text : text + "Z";
    const t = Date.parse(iso.replace(" ", "T"));
    return Number.isFinite(t) ? t : null;
  };
  const created = parse(row.created_at ?? row.createdAt);
  if (created !== null) return created;
  const updated = parse(row.updated_at ?? row.updatedAt);
  if (updated !== null) return updated;
  const tail = String(row.id || "").match(/(\d{6,})$/);
  return tail ? Number(tail[1]) : 0;
}

/** NEWEST TO OLDEST (created_at DESC, falling back to updated_at DESC). */
function marketingSortNewestFirst(rows) {
  return (Array.isArray(rows) ? rows.slice() : []).sort((a, b) =>
    marketingTimeValue(b) - marketingTimeValue(a)
    || String(b && b.id || "").localeCompare(String(a && a.id || ""))
    || String(a && a.name || "").localeCompare(String(b && b.name || "")));
}

/** Days since the epoch in LOCAL time - one seed per calendar day. */
function marketingDaySeed() {
  return Math.floor((Date.now() - new Date().getTimezoneOffset() * 60000) / 86400000);
}

/** The recent-suggestion trail, keyed by id -> last day-seed suggested.
 *
 *  It lives on the SERVER (growth setting `marketingRecentPicks`, mirrored to
 *  Supabase) because the admin portal never keeps a setting in the browser.
 *  The value is primed from the growth settings this desk already loads; a
 *  freshly computed rotation is pushed back with a small patch.
 */
let mkRotationState = { recentPicks: {}, segment: "all", category: "" };

function marketingHydrateRotation(settings) {
  const s = settings || {};
  const raw = s.marketingRecentPicks;
  let picks = raw;
  if (typeof raw === "string") {
    try { picks = JSON.parse(raw); } catch (e) { picks = {}; }
  }
  mkRotationState.recentPicks = (picks && typeof picks === "object" && !Array.isArray(picks))
    ? picks : {};
  const segment = String(s.marketingRotationSegment || "all").toLowerCase();
  mkRotationState.segment = ["all", "newest", "category"].includes(segment) ? segment : "all";
  mkRotationState.category = String(s.marketingRotationCategory || "");
  return mkRotationState;
}

function marketingRecentMap() {
  return mkRotationState.recentPicks || {};
}

/** Push the rotation state to the server (best effort, never blocks a paint). */
function marketingSaveRotation() {
  try {
    const api = window.JA_NET && window.JA_NET.api;
    if (!api) return;
    api("api/admin/growth/settings", {
      method: "POST",
      json: {
        marketingRecentPicks: mkRotationState.recentPicks || {},
        marketingRotationSegment: mkRotationState.segment || "all",
        marketingRotationCategory: mkRotationState.category || "",
      },
      queue: false,
      label: "Marketing rotation",
    }).catch(() => null);
  } catch (e) {}
}

function marketingRecentIds(days) {
  const map = marketingRecentMap();
  const today = marketingDaySeed();
  const window = Math.max(1, Number(days) || MK_ROTATION_AVOID_DAYS);
  const out = new Set();
  Object.keys(map).forEach((id) => {
    const seen = Number(map[id]);
    if (Number.isFinite(seen) && today - seen < window && seen <= today) out.add(String(id));
  });
  return out;
}

/** Remember today's suggestion so the NEXT rotation skips it. */
function marketingRememberPicks(rows) {
  try {
    const map = { ...(mkRotationState.recentPicks || {}) };
    const today = marketingDaySeed();
    // Expire anything older than a fortnight so the trail cannot grow forever.
    Object.keys(map).forEach((id) => { if (today - Number(map[id]) > 14) delete map[id]; });
    (rows || []).forEach((p) => { if (p && p.id) map[String(p.id)] = today; });
    mkRotationState.recentPicks = map;
    marketingSaveRotation();
  } catch (e) {}
}

/**
 * Rotate across the ENTIRE eligible catalogue, newest first.
 *
 * `rows` is the full candidate pool (already filtered for live/in-stock by
 * the caller). The rotation:
 *   1. sorts newest -> oldest,
 *   2. starts at a day+slot (and shuffle) dependent offset, so today's slice
 *      is never where yesterday's started,
 *   3. walks the WHOLE pool in that rotated order (wrapping), taking at most
 *      `perCategory` per category so every segment is represented,
 *   4. skips ids suggested in the last MK_ROTATION_AVOID_DAYS days, and only
 *      reuses them when the pool is too small to fill the batch otherwise.
 *
 * Returns {rows, pool, skipped, repeated}. `repeated` is the number of picks
 * that had to come from the recent trail (pool exhausted) - 0 on a healthy
 * catalogue, which is what the tests pin.
 */
function marketingRotate(rows, opts) {
  const options = opts || {};
  const size = Math.max(1, Number(options.size) || 4);
  const offset = Number.isFinite(Number(options.offset))
    ? Number(options.offset) : marketingDaySeed() * 2;
  const category = String(options.category || "");
  const avoidDays = Number.isFinite(Number(options.avoidDays))
    ? Number(options.avoidDays) : MK_ROTATION_AVOID_DAYS;
  const recent = options.ignoreRecent ? new Set() : marketingRecentIds(avoidDays);
  const perCategory = Math.max(1, Number(options.perCategory) || size);
  const sorted = marketingSortNewestFirst(rows || [])
    .filter((p) => p && p.id)
    .filter((p) => !category || String(p.category || "") === category);
  if (!sorted.length) return { rows: [], pool: 0, skipped: 0, repeated: 0 };
  const start = ((offset % sorted.length) + sorted.length) % sorted.length;
  const walk = sorted.slice(start).concat(sorted.slice(0, start));
  const picked = [];
  const used = new Set();
  const perCat = new Map();
  // Pass 1: honour the per-category cap AND the recent trail.
  walk.forEach((p) => {
    if (picked.length >= size) return;
    const id = String(p.id);
    if (used.has(id) || recent.has(id)) return;
    const cat = String(p.category || "uncategorised");
    const count = perCat.get(cat) || 0;
    if (count >= perCategory) return;
    picked.push(p); used.add(id); perCat.set(cat, count + 1);
  });
  const skipped = walk.filter((p) => recent.has(String(p.id))).length;
  // Pass 2: the pool is smaller than the batch, so the category cap (then
  // the recent trail) has to give way rather than show a short batch.
  let repeated = 0;
  if (picked.length < size) {
    walk.forEach((p) => {
      if (picked.length >= size) return;
      const id = String(p.id);
      if (used.has(id)) return;
      picked.push(p); used.add(id);
      if (recent.has(id)) repeated += 1;
    });
  }
  return { rows: picked, pool: sorted.length, skipped, repeated };
}

function marketingPickerRowHTML(p, name, checked) {
  return `<label class="mk-product-option"><input type="checkbox" name="${esc(name)}" value="${esc(p.id)}"${checked ? " checked" : ""} />`
    + `<img src="${esc(p.image_url || p.image || "images/products/_placeholder.jpg")}" alt="" loading="lazy" decoding="async" data-ph="images/products/_placeholder.jpg" onerror="fallbackImg(event)" />`
    + `<span><b>${esc(p.name || "Product")}</b><small>${esc(marketingPickerPrice(p))}${p.badge ? ` · ${esc(p.badge)}` : ""}</small></span></label>`;
}

/** The scrollable page of matches plus its "Show more" footer. */
function marketingPickerListHTML(rows, name, selected, shown, moreAttr) {
  if (!rows || !rows.length) return `<p class="empty">No matching products.</p>`;
  const page = rows.slice(0, Math.max(1, Number(shown) || MK_PICKER_PAGE));
  return page.map((p) => marketingPickerRowHTML(p, name, selected.has(String(p.id)))).join("")
    + (rows.length > page.length
      ? `<div class="mk-picker-more" ${moreAttr}><span>Showing ${page.length} of ${rows.length}</span><button type="button" class="btn btn-line" ${moreAttr}-btn>Show more</button></div>`
      : "");
}

/** The compact dropdown shell: closed by default, one scrollable panel. */
function marketingPickerHTML(idPrefix, legend) {
  return `<details class="mk-product-picker" id="${idPrefix}-picker">
    <summary><span>${legend}</span> <small>(optional, up to 12)</small><em class="mk-picker-chip" id="${idPrefix}-count">0 selected</em></summary>
    <div class="mk-picker-body">
      <div class="mk-picker-filters">
        <input id="${idPrefix}-search" type="search" placeholder="Search catalog…" autocomplete="off" />
        <select id="${idPrefix}-segment" aria-label="Rotate from">
          <option value="all">Across All Categories</option>
          <option value="newest">Newest Arrivals</option>
          <option value="category">Specific Category…</option>
        </select>
        <select id="${idPrefix}-category" aria-label="Category" hidden></select>
        <button type="button" class="btn btn-line" id="${idPrefix}-shuffle">Rotate / Shuffle</button>
      </div>
      <p class="admin-note mk-picker-order" id="${idPrefix}-order">Newest → oldest. Shows more as you scroll.</p>
      <div class="mk-picker-list" id="${idPrefix}-options"><p class="empty">Loading catalog…</p></div>
    </div>
  </details>`;
}

function marketingPickerCount(idPrefix, n) {
  const chip = document.getElementById(`${idPrefix}-count`);
  if (chip) chip.textContent = `${Number(n) || 0} selected`;
}

/** Repaint the pickers when the language (and so the currency) changes.

 *  paintDesk() rebuilds the Marketing desk on every visit, so the listeners
 *  are tracked and replaced instead of piling up - the old ones kept the
 *  previous card's DOM and closures alive for the rest of the session. */
const marketingCurrencyListeners = [];

function bindMarketingCurrency(repaint) {
  while (marketingCurrencyListeners.length) {
    const [evt, fn] = marketingCurrencyListeners.pop();
    try { document.removeEventListener(evt, fn); } catch (e) {}
  }
  ["ja:currency", "ja:lang"].forEach((evt) => {
    const fn = () => { try { repaint(); } catch (e) {} };
    document.addEventListener(evt, fn);
    marketingCurrencyListeners.push([evt, fn]);
  });
}

/* ============================================= email broadcast hub
 * The owner asked for the promotional hub at /admin/marketing/broadcast: see
 * who is on the list, compose, read the email before it goes out, then let the
 * server send it in the background. Nothing here waits for hundreds of
 * inboxes: queueing answers at once with a campaign id, and this card polls
 * that campaign's progress.
 *
 * It is deliberately separate from the "Broadcast feed" card below, which
 * builds copy for a social post - different job, different buttons.
 */
function broadcastHubCard() {
  return `<div class="admin-card mk-hub-card" id="mk-hub-card">
    <h3 class="admin-h">Email broadcast hub</h3>
    <p class="admin-note">Send to everyone who left an email at checkout or registered an account, minus anyone who unsubscribed. A big list goes out in small background batches, so this page never has to wait for it.</p>
    <div class="mk-hub-audience" id="mk-hub-audience"><p class="admin-note">Checking the audience…</p></div>
    <form id="mk-hub-form" class="mk-campaign-form">
      <label>Broadcast type <select name="kind" id="mk-hub-kind"></select></label>
      <label>Subject <input name="subject" id="mk-hub-subject" maxlength="180" required /></label>
      <label>Message <textarea name="content" id="mk-hub-content" rows="6" maxlength="10000" required></textarea></label>
      <label id="mk-hub-coupon-row" hidden>Coupon code to announce <input id="mk-hub-coupon" maxlength="40" placeholder="JAURA10" /></label>
      ${marketingPickerHTML("mk-hub-product", "Products to feature")}
      <div class="mk-campaign-foot">
        <button type="button" class="btn btn-line" id="mk-hub-preview">Preview</button>
        <button type="button" class="btn btn-line" id="mk-hub-refresh">Refresh audience</button>
        <a class="btn btn-line" href="api/admin/customers.csv" download="jaura-customers.csv">Export contacts</a>
        <button class="btn" type="submit" id="mk-hub-queue">Queue broadcast</button>
      </div>
      <p class="admin-note" id="mk-hub-status" role="status" aria-live="polite"></p>
    </form>
    <div class="mk-hub-preview" id="mk-hub-preview-wrap" hidden>
      <div class="mk-hub-preview-head"><strong>Preview</strong><span id="mk-hub-preview-meta"></span><button type="button" class="btn btn-line" id="mk-hub-preview-close">Close</button></div>
      <iframe id="mk-hub-preview-frame" title="Email preview" sandbox="" referrerpolicy="no-referrer"></iframe>
    </div>
    <div class="mk-hub-progress" id="mk-hub-progress"></div>
  </div>`;
}

function backgroundJobsCard() {
  return `<div class="admin-card mk-jobs-card" id="mk-jobs-card">
    <div class="mk-jobs-head">
      <h3 class="admin-h">Background jobs</h3>
      <div class="mk-jobs-head-actions">
        <button type="button" class="btn btn-line" id="mk-jobs-clear" title="Delete Completed Jobs" aria-label="Clear Log History / Delete Completed Jobs">Clear Log History</button>
        <button type="button" class="btn btn-line" id="mk-jobs-refresh">Refresh</button>
      </div>
    </div>
    <p class="admin-note">Deletions and broadcasts finish here. A queued job is work the server has accepted; a failed one carries its reason and can be retried without re-running the request. Completed jobs auto-archive after 24 hours.</p>
    <div class="mk-jobs-stats" id="mk-jobs-stats"></div>
    <div id="mk-jobs-list"><p class="empty">Loading…</p></div>
  </div>`;
}

let mkHubPoll = null;

async function fillBroadcastHub() {
  const card = $("#mk-hub-card");
  if (!card || card.dataset.bound === "1") return;
  card.dataset.bound = "1";
  // Every repaint of the Marketing desk rebuilds this card, so the previous
  // progress poller must go with the DOM it was painting into - otherwise a
  // finished broadcast keeps a timer alive for the rest of the session.
  if (mkHubPoll) { clearInterval(mkHubPoll); mkHubPoll = null; }
  const api = (path, opts) => window.JA_NET.api(path, opts);
  const paintAudience = (d) => {
    const box = $("#mk-hub-audience");
    if (!box) return;
    const total = Number(d.total || 0);
    window.__mkHubTotal = total;
    // The server decides which broadcast types exist (its stored campaign type
    // is CHECK-constrained), so the composer renders exactly that list.
    window.__mkHubKinds = d.kinds || window.__mkHubKinds || [];
    box.innerHTML = `<p class="mk-hub-count"><strong>${total.toLocaleString()}</strong> recipient${total === 1 ? "" : "s"}`
      + `<small>${Number(d.fromOrders || 0).toLocaleString()} from order history · ${Number(d.fromAccounts || 0).toLocaleString()} from registered accounts`
      + (Number(d.fromRemoteOnly || 0) ? ` · ${Number(d.fromRemoteOnly).toLocaleString()} from the server copy` : "")
      + ` · ${Number(d.suppressed || 0).toLocaleString()} unsubscribed (excluded)</small></p>`
      + (d.sample && d.sample.length ? `<p class="admin-note">Sample: ${d.sample.slice(0, 6).map((e) => esc(e)).join(", ")}${total > 6 ? " …" : ""}</p>` : "");
  };
  const loadAudience = async () => {
    try { paintAudience(await api("api/admin/marketing/broadcast/audience")); }
    catch (err) { const box = $("#mk-hub-audience"); if (box) box.innerHTML = `<p class="empty">The audience list is unavailable right now.</p>`; }
  };
  const paintKinds = () => {
    try {
      const kinds = window.__mkHubKinds || [];
      const select = $("#mk-hub-kind");
      if (select && kinds.length) select.innerHTML = kinds.map((k) => `<option value="${esc(k.kind)}">${esc(k.label)}</option>`).join("");
    } catch (err) {}
  };
  await loadAudience();
  paintKinds();
  $("#mk-hub-refresh")?.addEventListener("click", loadAudience);

  // Featured products: the same compact, scrollable dropdown the campaign
  // composer uses - one page of matches at a time, prices in the active
  // currency (₦ for NGN/English, CFA for XOF/French).
  const selected = new Set();
  const optionsBox = $("#mk-hub-product-options");
  let hubMatches = [];
  let hubShown = MK_PICKER_PAGE;
  const paintProducts = (rows) => {
    if (!optionsBox) return;
    hubMatches = rows || [];
    optionsBox.innerHTML = marketingPickerListHTML(hubMatches, "hubProduct", selected, hubShown, "data-hub-picker-more");
    marketingPickerCount("mk-hub-product", selected.size);
  };
  let catalog = [];
  try { catalog = (await api("api/catalog?all=1")).products || []; } catch (err) { if (optionsBox) optionsBox.innerHTML = `<p class="empty">Catalog unavailable.</p>`; }
  // Deleted/archived rows are dropped from the catalog BEFORE the search, so
  // the broadcast builder can never feature a retired piece (and the server
  // would reject it anyway - it only resolves live products). What is left is
  // ordered NEWEST -> OLDEST once, so the first page is the owner's latest
  // arrivals and every other row is reachable by scrolling / searching.
  catalog = marketingSortNewestFirst((catalog || []).filter(productIsBroadcastable));
  let hubShuffle = 0;
  const hubCategories = () => [...new Set(catalog.map((p) => String(p.category || "")).filter(Boolean))].sort();
  const paintHubCategories = () => {
    const sel = $("#mk-hub-product-category");
    if (!sel) return;
    const current = sel.value;
    sel.innerHTML = `<option value="">Choose a category…</option>`
      + hubCategories().map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
    if (current) sel.value = current;
  };
  paintHubCategories();
  const filter = () => {
    const q = String($("#mk-hub-product-search")?.value || "").trim().toLowerCase();
    const segment = String($("#mk-hub-product-segment")?.value || "all");
    const category = String($("#mk-hub-product-category")?.value || "");
    const catSel = $("#mk-hub-product-category");
    if (catSel) catSel.hidden = segment !== "category";
    hubShown = MK_PICKER_PAGE;
    let rows = catalog;
    if (segment === "category" && category) {
      rows = rows.filter((p) => String(p.category || "") === category);
    } else if (segment === "newest") {
      rows = rows.slice(0, Math.min(rows.length, 24));
    }
    if (q) rows = rows.filter((p) => `${p.name || ""} ${p.sku || ""}`.toLowerCase().includes(q));
    paintProducts(rows);
  };
  // "Rotate / Shuffle" walks the whole pool from a fresh offset so the top of
  // the list is a different set each time (never the same old rows).
  const shuffleHub = () => {
    hubShuffle += 1;
    const segment = String($("#mk-hub-product-segment")?.value || "all");
    const category = String($("#mk-hub-product-category")?.value || "");
    const pool = segment === "category" && category
      ? catalog.filter((p) => String(p.category || "") === category) : catalog;
    const rotation = marketingRotate(pool, {
      size: Math.min(pool.length, MK_PICKER_PAGE),
      offset: marketingDaySeed() * 3 + hubShuffle * MK_PICKER_PAGE,
      perCategory: MK_PICKER_PAGE,
      ignoreRecent: true,
    });
    const picked = new Set(rotation.rows.map((p) => String(p.id)));
    hubShown = MK_PICKER_PAGE;
    paintProducts(rotation.rows.concat(pool.filter((p) => !picked.has(String(p.id)))));
    JA.toast(`Shuffled across ${rotation.pool} product${rotation.pool === 1 ? "" : "s"}.`);
  };
  filter();
  $("#mk-hub-product-segment")?.addEventListener("change", filter);
  $("#mk-hub-product-category")?.addEventListener("change", filter);
  $("#mk-hub-product-shuffle")?.addEventListener("click", shuffleHub);
  optionsBox?.addEventListener("click", (e) => {
    if (!e.target.closest("[data-hub-picker-more]")) return;
    hubShown += MK_PICKER_PAGE;
    paintProducts(hubMatches);
  });
  optionsBox?.addEventListener("change", (e) => {
    const input = e.target.closest('input[name="hubProduct"]');
    if (!input) return;
    if (input.checked && selected.size >= 12) { input.checked = false; JA.toast("Choose no more than 12 products."); return; }
    input.checked ? selected.add(input.value) : selected.delete(input.value);
    marketingPickerCount("mk-hub-product", selected.size);
  });
  $("#mk-hub-product-search")?.addEventListener("input", filter);
  // Switching language/currency must repaint the ₦/CFA figures immediately.
  bindMarketingCurrency(filter);
  $("#mk-hub-kind")?.addEventListener("change", () => {
    const row = $("#mk-hub-coupon-row");
    if (row) row.hidden = $("#mk-hub-kind")?.value !== "coupon";
  });

  const payload = () => ({
    kind: $("#mk-hub-kind")?.value,
    subject: String($("#mk-hub-subject")?.value || "").trim(),
    content: String($("#mk-hub-content")?.value || "").trim(),
    couponCode: String($("#mk-hub-coupon")?.value || "").trim(),
    productIds: [...selected],
  });

  $("#mk-hub-preview")?.addEventListener("click", async () => {
    const wrap = $("#mk-hub-preview-wrap"), meta = $("#mk-hub-preview-meta"), frame = $("#mk-hub-preview-frame");
    const status = $("#mk-hub-status");
    try {
      const p = payload();
      if (!p.subject || !p.content) throw new Error("Add a subject and a message first.");
      const d = await api("api/admin/marketing/broadcast/preview", { method: "POST", json: p });
      if (d && d.ok === false) throw new Error(d.error || "Could not build the preview.");
      if (frame) frame.srcdoc = d.html || "";
      if (meta) meta.textContent = `${Number(d.recipients || 0).toLocaleString()} recipient${d.recipients === 1 ? "" : "s"} · nothing sent yet`;
      if (wrap) wrap.hidden = false;
      if (status) status.textContent = "Preview built. Nobody has received this email.";
    } catch (err) { if (status) status.textContent = err.message || "Could not build the preview."; JA.toast(err.message || "Could not build the preview."); }
  });
  $("#mk-hub-preview-close")?.addEventListener("click", () => { const wrap = $("#mk-hub-preview-wrap"); if (wrap) wrap.hidden = true; });

  $("#mk-hub-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (mkHubPoll) { clearInterval(mkHubPoll); mkHubPoll = null; }
    const btn = $("#mk-hub-queue"), status = $("#mk-hub-status");
    try {
      const p = payload();
      if (!p.subject || !p.content) throw new Error("Add a subject and a message first.");
      if (!confirm(`Queue this broadcast for ${Number(window.__mkHubTotal || 0).toLocaleString()} recipients? It sends in the background.`)) return;
      if (btn) { btn.disabled = true; btn.textContent = "Queueing…"; }
      const d = await api("api/admin/marketing/broadcast", { method: "POST", json: p });
      if (d && d.ok === false) throw new Error(d.error || "Could not queue the broadcast.");
      if (status) status.textContent = `Queued ${Number(d.recipientCount || 0).toLocaleString()} recipients as ${d.campaignId} (job ${d.jobId}). It is sending now — you can leave this page.`;
      JA.success("Broadcast queued.");
      trackBroadcast(d.campaignId);
    } catch (err) {
      if (status) status.textContent = err.message || "Could not queue the broadcast.";
      JA.toast(err.message || "Could not queue the broadcast.");
    } finally { if (btn) { btn.disabled = false; btn.textContent = "Queue broadcast"; } }
  });

  const trackBroadcast = (campaignId) => {
    const box = $("#mk-hub-progress");
    const paint = (c) => {
      if (!box) return;
      const sent = Number(c.sentCount || 0), failed = Number(c.failedCount || 0);
      const total = Math.max(1, Number(c.recipientCount || 0));
      const pct = Math.min(100, Math.round(((sent + failed) / total) * 100));
      box.innerHTML = `<div class="mk-hub-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></div>`
        + `<p class="admin-note">${esc(c.id)} · ${esc(c.status)} · ${sent.toLocaleString()} sent${failed ? ` · ${failed.toLocaleString()} failed` : ""} of ${Number(c.recipientCount || 0).toLocaleString()}`
        + `${/sent|partial|failed|cancelled/.test(String(c.status)) ? "" : " · sending in the background"}`
        + `${/queued|sending/.test(String(c.status)) ? ` <button type="button" class="btn btn-line" id="mk-hub-cancel">Stop</button>` : ""}</p>`;
      const stop = $("#mk-hub-cancel");
      if (stop) stop.onclick = async () => {
        if (!confirm("Stop this broadcast at the next batch?")) return;
        try { const d = await api("api/admin/marketing/broadcast/" + encodeURIComponent(campaignId) + "/cancel", { method: "POST" }); JA.success("Broadcast stopped."); if (d && d.campaign) paint(d.campaign); }
        catch (err) { JA.toast(err.message || "Could not stop the broadcast."); }
      };
    };
    const tick = async () => {
      try {
        const d = await api("api/admin/marketing/broadcast/" + encodeURIComponent(campaignId));
        if (d && d.campaign) paint(d.campaign);
        if (d && d.campaign && /sent|partial|failed|cancelled/.test(String(d.campaign.status))) {
          if (mkHubPoll) { clearInterval(mkHubPoll); mkHubPoll = null; }
          loadAudience();
        }
      } catch (err) {}
    };
    tick();
    mkHubPoll = setInterval(tick, 4000);
  };
  // A reload during a broadcast keeps tracking it (the campaign log carries the
  // current status, and the hub is where the owner watches it).
  const status = $("#mk-hub-status");
  if (status) status.textContent = "Compose a broadcast, preview it, then queue it. Queueing never blocks this page.";
}

async function fillBackgroundJobs() {
  const card = $("#mk-jobs-card");
  if (!card || card.dataset.bound === "1") return;
  card.dataset.bound = "1";
  const api = (path, opts) => window.JA_NET.api(path, opts);
  const JOB_RETENTION_MS = 24 * 60 * 60 * 1000;
  const isCompletedJob = (j) => j && (j.state === "done" || j.state === "completed");
  const isFreshJob = (j) => {
    if (!isCompletedJob(j)) return true;
    const raw = j.finishedAt || j.createdAt || "";
    const ts = Date.parse(String(raw));
    if (!Number.isFinite(ts)) return true;
    return (Date.now() - ts) <= JOB_RETENTION_MS;
  };
  const renderJobRow = (j) => `<article class="mk-jobs-row is-${esc(j.state || "")}"><div><strong>${esc(j.label || j.kind)}</strong><small>${esc(j.target || "")} ${j.attempts ? `· attempt ${Number(j.attempts)}` : ""}</small></div><div><b>${esc(j.state || "")}</b><small>${esc(j.finishedAt || j.createdAt || "")}</small>${j.state === "failed" ? `<button type="button" class="btn btn-line" data-job-retry="${esc(j.id)}">Retry</button>` : ""}</div>${j.lastError ? `<p class="admin-note">${esc(j.lastError)}</p>` : ""}</article>`;
  const paint = (d) => {
    const stats = $("#mk-jobs-stats"), list = $("#mk-jobs-list"), clearBtn = $("#mk-jobs-clear");
    const s = (d && d.stats) || {};
    const jobs = ((d && d.jobs) || []).filter(isFreshJob);
    const activeJobs = jobs.filter((j) => !isCompletedJob(j));
    const completedJobs = jobs.filter(isCompletedJob);
    if (stats) {
      stats.innerHTML = `<p class="mk-hub-count"><strong>${Number(s.pending || 0).toLocaleString()}</strong> waiting`
        + `<small>${completedJobs.length.toLocaleString()} recent done · ${Number(s.failed || 0).toLocaleString()} failed · chunks of ${Number(s.batchSize || 0)} · ${s.threadAlive ? "worker running" : "worker restarting"}</small></p>`;
    }
    if (clearBtn) clearBtn.disabled = completedJobs.length === 0 && Number(s.done || 0) === 0;
    if (!list) return;
    if (!jobs.length) {
      list.innerHTML = `<p class="empty">Nothing has run yet.</p>`;
      return;
    }
    const activeHTML = activeJobs.length
      ? `<div class="mk-jobs-list mk-jobs-active-list">${activeJobs.map(renderJobRow).join("")}</div>`
      : `<p class="admin-note mk-jobs-clean-note">No active background jobs right now.</p>`;
    const historyHTML = completedJobs.length
      ? `<details class="mk-jobs-history" id="mk-jobs-history">
          <summary class="mk-jobs-history-toggle">View Completed Jobs History <small>(${completedJobs.length})</small></summary>
          <div class="mk-jobs-list mk-jobs-completed-list">${completedJobs.map(renderJobRow).join("")}</div>
        </details>`
      : "";
    list.innerHTML = activeHTML + historyHTML;
    list.querySelectorAll("[data-job-retry]").forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        try { await api("api/admin/tasks/jobs/" + encodeURIComponent(b.dataset.jobRetry) + "/retry", { method: "POST" }); JA.success("Job re-queued."); load(); }
        catch (err) { JA.toast(err.message || "Could not re-queue that job."); b.disabled = false; }
      };
    });
  };
  const load = async () => {
    try { paint(await api("api/admin/tasks/jobs")); }
    catch (err) { const list = $("#mk-jobs-list"); if (list) list.innerHTML = `<p class="empty">The job list is unavailable right now.</p>`; }
  };
  $("#mk-jobs-refresh")?.addEventListener("click", load);
  $("#mk-jobs-clear")?.addEventListener("click", async () => {
    const clearBtn = $("#mk-jobs-clear");
    if (clearBtn) { clearBtn.disabled = true; clearBtn.textContent = "Clearing…"; }
    try {
      const res = await api("api/admin/tasks/jobs/clear", { method: "POST", json: {} });
      paint(res);
      JA.success("Completed background jobs cleared.");
    } catch (err) {
      JA.toast((err && err.message) || "Could not clear completed jobs.");
    } finally {
      if (clearBtn) clearBtn.textContent = "Clear Log History";
    }
  });
  await load();
}

/* ------------------------------------------------- evening broadcast post
 *
 * Builds the daily Telegram / WhatsApp drop from LIVE database stock rather
 * than from whatever this browser happens to have cached: the server groups
 * in-stock products by category, lists only verified-available colours, prices
 * them in Naira and F CFA, and appends the deep link to each product.
 *
 * The inventory watchdog has the last word. A colour it watched sell out is
 * excluded here even if this tab still shows it as available, because the
 * server cross-checks its own rows against the watchdog's durable stock
 * reading before replying. One click to build, one click to copy.
 */
let eveningPost = "";

function eveningPostCard() {
  return `<div class="admin-card" id="mk-evening-card">
    <h3 class="admin-h">Generate evening broadcast</h3>
    <p class="admin-note">Builds a Telegram / WhatsApp post from live database stock — grouped by category, only verified in-stock colours, prices in Naira and F CFA, with a direct link to every product. The inventory watchdog has the last word: a colour it watched sell out is left out even if this page still shows it as available.</p>
    <div class="mk-evening-form">
      <label>Title <input id="mk-evening-title" maxlength="120" value="Jaura Store — Evening Drop" /></label>
      <label>Footer <input id="mk-evening-footer" maxlength="300" value="Tap a link to order. Prices shown in Naira and F CFA." /></label>
      <div class="mk-evening-actions">
        <button type="button" class="btn" id="mk-evening-generate">Generate evening broadcast</button>
        <button type="button" class="btn btn-line" id="mk-evening-copy" disabled>Copy to clipboard</button>
      </div>
    </div>
    <p class="admin-note" id="mk-evening-status" role="status" aria-live="polite"></p>
    <p class="admin-note" id="mk-evening-meta" hidden></p>
    <textarea id="mk-evening-out" class="mk-evening-out" rows="14" readonly hidden></textarea>
  </div>`;
}

async function generateEveningPost() {
  const api = (path, opts) => window.JA_NET.api(path, opts);
  const btn = $("#mk-evening-generate");
  const status = $("#mk-evening-status");
  const meta = $("#mk-evening-meta");
  const out = $("#mk-evening-out");
  const copyBtn = $("#mk-evening-copy");
  if (btn) { btn.disabled = true; btn.textContent = "Generating…"; }
  if (status) status.textContent = "Reading live stock…";
  try {
    const d = await api("api/admin/broadcast/evening-post", {
      method: "POST",
      json: {
        title: ($("#mk-evening-title")?.value || "").trim(),
        footer: ($("#mk-evening-footer")?.value || "").trim(),
      },
    });
    if (!d || d.ok === false) throw new Error((d && d.error) || "Could not generate the post.");
    eveningPost = String(d.text || d.plain || "");
    if (out) { out.value = eveningPost; out.hidden = !eveningPost; }
    if (copyBtn) copyBtn.disabled = !eveningPost;
    const count = Number(d.productCount || 0);
    const options = Number(d.optionCount || 0);
    if (meta) {
      meta.textContent = `${count} product${count === 1 ? "" : "s"} · ${options} in-stock option${options === 1 ? "" : "s"} · ${(d.categories || []).length} categor${(d.categories || []).length === 1 ? "y" : "ies"} · rate ${d.rate}${d.skippedCount ? ` · ${d.skippedCount} skipped as out of stock or hidden` : ""}`;
      meta.hidden = false;
    }
    if (status) {
      status.textContent = count
        ? "Ready. Review it, then copy and paste into your channel."
        : "Everything is out of stock right now — there is nothing safe to post.";
    }
  } catch (err) {
    if (status) status.textContent = err.message || "Could not generate the post.";
    JA.toast(err.message || "Could not generate the post.");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "Generate evening broadcast"; }
  }
}

async function copyEveningPost() {
  if (!eveningPost) { JA.toast("Generate the post first."); return; }
  try {
    await navigator.clipboard.writeText(eveningPost);
    JA.toast("Evening broadcast copied.");
    return;
  } catch (e) { /* fall through to the manual selection below */ }
  // http:// or a denied permission: select the text so Ctrl+C still works.
  const out = $("#mk-evening-out");
  if (out) {
    out.hidden = false;
    out.focus();
    out.select();
    try {
      if (document.execCommand("copy")) { JA.toast("Evening broadcast copied."); return; }
    } catch (e) { /* nothing else to try */ }
  }
  JA.toast("Copy it manually — the post is selected below.");
}

function wireEveningPost() {
  $("#mk-evening-generate")?.addEventListener("click", generateEveningPost);
  $("#mk-evening-copy")?.addEventListener("click", copyEveningPost);
}

function marketingPanel() {
  return `<div class="admin-card mk-campaign-card" id="mk-campaign-card">
    <h3 class="admin-h">Send campaign</h3>
    <p class="admin-note">Email customers with an email on file from checkout — guests and account holders who haven’t opted out. Resend sends one private copy per recipient.</p>
    <form id="mk-campaign-form" class="mk-campaign-form">
      <label>Campaign type
        <select name="campaignType" id="mk-campaign-type">
          <option value="abandoned_cart">Abandoned Cart</option>
          <option value="price_drop">Price Drop / Discount Alert</option>
          <option value="new_arrivals">New Arrivals</option>
          <option value="customer_appreciation">Customer Appreciation / Special Offer</option>
        </select>
      </label>
      <label>Subject <input name="subject" id="mk-campaign-subject" maxlength="180" required /></label>
      <label>Message <textarea name="content" id="mk-campaign-content" rows="6" maxlength="10000" required></textarea></label>
      ${marketingPickerHTML("mk-product", "Products to feature")}
      <div class="mk-campaign-foot"><strong id="mk-recipient-count">Checking recipients…</strong><button type="button" class="btn btn-line" id="mk-refresh-recipients">Refresh count</button><a class="btn btn-line" href="api/admin/customers.csv" download="jaura-customers.csv">Export contacts</a><button class="btn" type="submit" id="mk-send-campaign">Send campaign</button></div>
      <p class="admin-note" id="mk-campaign-status" role="status" aria-live="polite"></p>
    </form>
    <h4 class="mk-campaign-log-title">Past campaigns</h4><div class="adx-filter-bar mk-campaign-filters" aria-label="Filter campaigns"><input id="marketing-search" type="search" placeholder="Search campaigns…" autocomplete="off" value="${esc(marketingSearch)}" /><label>From <input id="marketing-from" type="date" value="${esc(marketingFrom)}" /></label><label>To <input id="marketing-to" type="date" value="${esc(marketingTo)}" /></label><button type="button" class="btn btn-line" id="marketing-filter-clear">Clear</button></div><div id="mk-campaign-log"><p class="empty">Loading…</p></div>
  </div>
  ${eveningPostCard()}
  ${broadcastHubCard()}
  ${backgroundJobsCard()}
  ${broadcastFeedCardHTML()}
  <div class="admin-card" id="mk-settings-card"><h3 class="admin-h">Referral settings</h3><p class="admin-note">Loading…</p></div><div class="admin-card" id="mk-coupons-card"><h3 class="admin-h">Coupons</h3><p class="admin-note">Loading…</p></div><div class="admin-card mk-referrals-card" id="mk-referrals-card"><h3 class="admin-h">Referral codes</h3><p class="admin-note">Loading…</p></div><div class="admin-card" id="mk-backup-card"><h3 class="admin-h">Backups</h3><p class="admin-note">Product data is backed up to GitHub automatically every night at midnight. Customer orders stay on the server. You can also run a backup right now.</p><button type="button" class="btn" id="mk-backup-now">Back up now</button><p class="admin-note" id="mk-backup-out" hidden></p></div>`;
}

// =====================================================================
// Channel Broadcast Feed — owner request 2026-09-28.
//
// Rotates today's active, in-stock catalog across every category so the
// same items are not suggested every day, lets the owner batch-select a
// handful for a morning post and a handful for an evening post, and turns
// each pick into a ready WhatsApp message (name, price, store link) with
// one tap — nothing to type or copy.
//
// The rotation is entirely deterministic (day-of-year + slot), so it
// needs no server storage: reloading the page on the same day shows the
// same picks, and the picks change again tomorrow on their own.
// =====================================================================
let bcSlot = "morning";
let bcShuffle = 0;
const bcSelected = { morning: new Set(), evening: new Set() };
// Owner request 2026-09-28: "automatically queue... twice a day" - the
// first 4 rotated picks for a batch are pre-selected the first time it is
// shown (or right after a reshuffle), so there is already a ready queue
// the moment the tab opens; the owner only has to adjust it, not build it
// from nothing.
const BC_AUTO_QUEUE_SIZE = 4;
const bcAutoQueued = { morning: false, evening: false };
let bcPickerTarget = null;
// Feed segment controls (owner request 2026-12-10): rotate from the Newest
// Arrivals, Across All Categories (default), or one Specific Category. The
// choice survives a reload, and "Rotate now" forces a fresh sweep that
// ignores the recent-suggestion trail so the owner sees the whole catalogue.
const BC_NEWEST_WINDOW = 40;
let bcSegment = "all";
let bcCategory = "";
let bcIgnoreRecent = false;
if (!["all", "newest", "category"].includes(bcSegment)) bcSegment = "all";

/** Persist the rotation scope on the SERVER (never in the browser), so it
 *  follows the owner from phone to laptop and survives a clear-cache. */
function saveBroadcastSegment() {
  mkRotationState.segment = bcSegment;
  mkRotationState.category = bcCategory;
  marketingSaveRotation();
}

function broadcastFeedCategories() {
  const cats = new Set();
  (JA.products ? JA.products() : []).forEach((p) => {
    if (!productIsBroadcastable(p)) return;
    const cat = String(p.category || "").trim();
    if (cat) cats.add(cat);
  });
  return [...cats].sort();
}

/** The segment + category controls above the broadcast grid. */
function broadcastSegmentHTML() {
  const cats = broadcastFeedCategories();
  return `<div class="mk-bc-segment" role="group" aria-label="Rotate products from">
      <label>Rotate from
        <select id="mk-bc-segment" aria-label="Rotation scope">
          <option value="all"${bcSegment === "all" ? " selected" : ""}>Across All Categories</option>
          <option value="newest"${bcSegment === "newest" ? " selected" : ""}>Newest Arrivals</option>
          <option value="category"${bcSegment === "category" ? " selected" : ""}>Specific Category…</option>
        </select>
      </label>
      <select id="mk-bc-category" aria-label="Category to rotate from"${bcSegment === "category" ? "" : " hidden"}>
        <option value="">Choose a category…</option>
        ${cats.map((c) => `<option value="${esc(c)}"${bcCategory === c ? " selected" : ""}>${esc(c)}</option>`).join("")}
      </select>
      <button type="button" class="btn btn-line" id="mk-bc-rotate">Rotate / Shuffle Across Catalog</button>
    </div>`;
}

function broadcastOverrideStorageKey() {
  // Overrides belong to today's two rotations. Tomorrow's deterministic
  // feed starts clean while today's choices survive a refresh or lost signal.
  return `jaura_broadcast_overrides_${broadcastDaySeed()}`;
}

function loadBroadcastOverrides() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(broadcastOverrideStorageKey()) || "{}");
    const clean = (slot) => (Array.isArray(saved[slot]) ? saved[slot] : [])
      .filter((row) => row && row.id)
      .map((row) => ({ id: String(row.id), replaces: row.replaces ? String(row.replaces) : null }));
    return { morning: clean("morning"), evening: clean("evening") };
  } catch (e) { return { morning: [], evening: [] }; }
}
const bcOverrides = loadBroadcastOverrides();

function saveBroadcastOverrides() {
  try { sessionStorage.setItem(broadcastOverrideStorageKey(), JSON.stringify(bcOverrides)); } catch (e) {}
}

/** True when a catalogue row is soft-deleted / archived / inactive.
 *
 * The admin basket must never offer a piece the shop has retired. The server
 * already drops tombstoned ids from api/catalog, but a stale mirror row or an
 * older bundle can still carry a marker, so every marketing picker asks here
 * first and skips the row outright:
 *   deleted / is_deleted / isDeleted / deletedAt / trashed / in_trash
 *   archived / is_archived / isArchived
 *   active === false / enabled === false
 *   source in ("deleted", "replaced") / status in ("deleted", "archived")
 */
function productIsDeleted(p) {
  if (!p || typeof p !== "object") return true;
  if (!p.id) return true;
  if (p.deleted === true || p.deletedAt || p.is_deleted === true
      || p.isDeleted === true || p.trashed === true || p.in_trash === true
      || p.archived === true || p.is_archived === true || p.isArchived === true) return true;
  if (p.active === false || p.enabled === false) return true;
  const source = String(p.source || "").toLowerCase();
  if (source === "deleted" || source === "replaced") return true;
  const status = String(p.status || "").toLowerCase();
  return status === "deleted" || status === "archived";
}

/** A product the marketing screens may offer: not deleted and on the site.
 *  Hidden (online === false) rows are excluded from broadcasts, because a
 *  message that links to a hidden product cannot sell it. */
function productIsBroadcastable(p) {
  return !productIsDeleted(p) && p.online !== false;
}

function broadcastInStock(p) {
  // Availability gate for WhatsApp sharing (owner rule: only available items
  // may be posted). A variant product is in stock when ANY option still has
  // units; a simple product uses its own quantity. Never shares a sold-out
  // item or one whose every variant is 0.
  if (!p) return false;
  const os = (p.optionStock && typeof p.optionStock === "object") ? p.optionStock : {};
  if (Object.keys(os).length) return Object.values(os).some((q) => Number(q) > 0);
  return Number(p.stock) > 0;
}
function broadcastEligibleProducts() {
  // Deleted / archived pieces are excluded strictly - they must never reach a
  // WhatsApp broadcast batch or the email feed.
  const all = JA.products ? JA.products() : [];
  return all.filter((p) => productIsBroadcastable(p) && broadcastInStock(p));
}

function broadcastDaySeed() {
  // Days since the epoch, local time - changes once every calendar day.
  return Math.floor((Date.now() - new Date().getTimezoneOffset() * 60000) / 86400000);
}

/**
 * Today's rotation for one slot (morning / evening).
 *
 * Owner request 2026-12-10: the feed used to take exactly ONE product per
 * category, always the same one for a given day, and then re-shuffle which
 * category led - which is why the owner saw "the same few old items" over and
 * over. It now:
 *
 *   * rotates across the ENTIRE eligible catalogue (every live, in-stock
 *     product of every category), not one row per category;
 *   * orders that pool NEWEST -> OLDEST, so a new arrival is suggested
 *     first rather than last;
 *   * starts at a day+slot (and reshuffle) dependent offset, so today's
 *     batch is a different slice of the catalogue from yesterday's;
 *   * SKIPS anything suggested in the last MK_ROTATION_AVOID_DAYS days, and
 *     remembers today's picks so tomorrow's rotation avoids them too.
 *
 * `segment` narrows the pool: "newest" (the latest arrivals only),
 * "category" (one category, chosen with the segment picker) or "all"
 * (default - across every category).
 */
// The automatic rotation is memoised per (day, slot, segment, category,
// shuffle): a repaint must NEVER reshuffle the batch under the owner (a Swap
// would then replace a card that has already moved). The recent-picks trail
// is written once, when a genuinely new rotation is computed - not on every
// paint.
const bcFeedCache = new Map();

function broadcastFeedFor(slot, opts) {
  const options = opts || {};
  const eligible = broadcastEligibleProducts();
  if (!eligible.length) return [];
  // The pool is the WHOLE eligible catalogue, ordered newest first. A
  // single-category filter is applied AFTER the sort so "newest" means the
  // same thing everywhere.
  const pool = marketingSortNewestFirst(eligible);
  const segment = String(options.segment || bcSegment || "all");
  const category = String(options.category || bcCategory || "");
  const size = Math.max(1, Number(options.size) || BC_AUTO_QUEUE_SIZE);
  let scoped = pool;
  if (segment === "category" && category) {
    scoped = pool.filter((p) => String(p.category || "") === category);
  } else if (segment === "newest") {
    // The latest arrivals: the newest `size` rows only.
    scoped = pool.slice(0, Math.min(pool.length, Math.max(size * 3, BC_NEWEST_WINDOW)));
  }
  // Day + slot + reshuffle + segment: a real reshuffle moves the slice
  // forward by a WHOLE batch (not one row), so "Reshuffle" / "Rotate" always
  // lands on a genuinely different set instead of nudging the same items.
  // "Newest Arrivals" is the exception: it must START at the newest product
  // (offset 0) and only step forward when the owner reshuffles.
  const seed = segment === "newest"
    ? bcShuffle * Math.max(1, size)
    : broadcastDaySeed() * 2 + (slot === "evening" ? 1 : 0)
      + bcShuffle * Math.max(1, size);
  const offset = Number.isFinite(Number(options.offset))
    ? Number(options.offset) : seed;
  const ignoreRecent = !!(options.ignoreRecent || bcIgnoreRecent);
  // Cache key: everything that should produce the SAME batch on a repaint.
  // An explicit offset / ignoreRecent (used by Rotate and by tests) is a
  // deliberate, one-off sweep and is never cached.
  const cacheable = !ignoreRecent && options.offset === undefined;
  const cacheKey = [bcSegment, bcCategory, bcSlot, bcShuffle, size, offset].join("|");
  if (cacheable && bcFeedCache.has(cacheKey)) return bcFeedCache.get(cacheKey);
  const rotation = marketingRotate(scoped.length ? scoped : pool, {
    size,
    offset,
    // "Across All Categories": at most two rows per category in one batch,
    // so a batch covers several segments instead of four pieces of one.
    perCategory: segment === "all" ? 2 : size,
    avoidDays: MK_ROTATION_AVOID_DAYS,
    ignoreRecent,
  });
  // The owner asked for a full-catalogue sweep: remember what was suggested
  // so the NEXT rotation actively avoids it (once per computed batch).
  if (rotation.rows.length) marketingRememberPicks(rotation.rows);
  if (cacheable) {
    if (bcFeedCache.size > 40) bcFeedCache.clear();
    bcFeedCache.set(cacheKey, rotation.rows);
  }
  return rotation.rows;
}

function broadcastScheduledFeedFor(slot) {
  const automatic = broadcastFeedFor(slot);
  // Overrides may point at ANY catalogue row (an out-of-stock or hidden
  // piece the owner deliberately chose), so resolve them against the full
  // catalogue - only the AUTOMATIC rotation stays inside the eligible pool.
  // A pinned pick whose product was deleted or archived afterwards drops out
  // here too, so a retired piece can never be copied into a WhatsApp batch.
  const catalogue = (JA.products ? JA.products() : []).filter((p) => !productIsDeleted(p));
  const byId = new Map(catalogue.map((p) => [String(p && p.id), p]));
  const overrides = (bcOverrides[slot] || []).filter((row) => byId.has(String(row.id)));
  const manualIds = new Set(overrides.map((row) => String(row.id)));
  const used = new Set();
  const result = [];
  automatic.forEach((product) => {
    const replacement = overrides.find((row) => row.replaces === String(product.id));
    const chosen = replacement ? byId.get(replacement.id) : product;
    // If a manually chosen item also appears naturally today, keep it only
    // in its pinned position instead of rendering a duplicate card.
    if (!replacement && manualIds.has(String(product.id))) return;
    if (chosen && !used.has(String(chosen.id))) {
      result.push(chosen);
      used.add(String(chosen.id));
    }
  });
  // A custom "add" (and a replacement whose old category vanished) stays
  // alongside the automatic rotation rather than disabling it.
  overrides.forEach((row) => {
    const product = byId.get(row.id);
    if (product && !used.has(row.id)) { result.push(product); used.add(row.id); }
  });
  return result;
}

function broadcastOverrideForProduct(slot, id) {
  return (bcOverrides[slot] || []).find((row) => row.id === String(id)) || null;
}

function broadcastProductUrl(p) {
  const path = JA.productUrl ? JA.productUrl(p) : ("/products/" + encodeURIComponent(p.slug || p.name || "product"));
  return new URL(path, location.origin).href;
}
function broadcastPriceLine(p) {
  // Active selling price only, in both currencies - never priceCompare /
  // compareNgn, the struck-through "was" price shown elsewhere in admin.
  // A fully variant-priced product (base price optional) shows its NGN/CFA
  // range instead of a meaningless ₦0.
  const toCfa = JA.toCfa || toCfaLive;
  const range = JA.priceRangeOf ? JA.priceRangeOf(p, "NGN") : null;
  if (range && range.max > range.min) {
    return `${JA.money(range.min, "NGN")} – ${JA.money(range.max, "NGN")} • ${JA.money(toCfa(range.min), "CFA")} – ${JA.money(toCfa(range.max), "CFA")}`;
  }
  if (Number(p.priceNgn) > 0) {
    return `${JA.money(p.priceNgn, "NGN")} • ${JA.money(toCfa(p.priceNgn), "CFA")}`;
  }
  // A variant-priced row whose base box was left blank: price the post
  // "from" its cheapest option.
  const from = range ? range.min : 0;
  return `${JA.money(from, "NGN")} • ${JA.money(toCfa(from), "CFA")}`;
}
function broadcastDisplayName(p) {
  // Owner request 2026-09-28: the post's headline must read in English AND
  // French, not whichever language the admin dashboard happens to be in.
  const en = String(p.name || "").trim();
  const fr = String(p.nameFr || "").trim();
  if (fr && fr.toLowerCase() !== en.toLowerCase()) return `${en} / ${fr}`;
  return en || (JA.displayName ? JA.displayName(p) : "Product");
}
function broadcastOptionsLine(p) {
  // A short, readable list of what is in stock - colour/scent NAMES and
  // sizes only, never a raw hex swatch a customer cannot read.
  const seen = new Set();
  const names = [];
  (p.colors || []).forEach((c) => {
    const v = String(c || "").trim();
    if (v && !v.startsWith("#") && !seen.has(v.toLowerCase())) { seen.add(v.toLowerCase()); names.push(v); }
  });
  const sizes = [];
  const seenSizes = new Set();
  (p.options || []).forEach((o) => {
    const title = String((o && o.title) || "").toLowerCase();
    if (/colou?r|scent/.test(title)) {
      (o.values || []).forEach((v) => {
        v = String(v || "").trim();
        if (v && !v.startsWith("#") && !seen.has(v.toLowerCase())) { seen.add(v.toLowerCase()); names.push(v); }
      });
    } else if (/size|length/.test(title) && !/colou?r/.test(title)) {
      (o.values || []).forEach((v) => {
        v = String(v || "").trim();
        if (v && !seenSizes.has(v.toLowerCase())) { seenSizes.add(v.toLowerCase()); sizes.push(v); }
      });
    }
  });
  const bits = [];
  if (names.length) {
    const translations = window.I18N_OPTION_VALUES || {};
    const bilingual = names.slice(0, 6).map((name) => {
      const fr = translations[name] || translations[name.toLowerCase()] || "";
      return fr && fr.toLowerCase() !== name.toLowerCase() ? `${name} / ${fr}` : name;
    });
    bits.push(`Colours / Couleurs: ${bilingual.join(", ")}`);
  }
  if (sizes.length) bits.push(`Sizes / Tailles: ${sizes.slice(0, 8).join(", ")}`);
  return bits.join(" · ");
}
function broadcastFullText(p) {
  // One-tap "Copy Details" caption: exactly the merchandise details.
  //   1. Product name (EN / FR)
  //   2. Prices (₦ NGN / CFA)
  //   3. Colours / options, when the product has any
  const lines = [broadcastDisplayName(p), broadcastPriceLine(p)];
  const options = broadcastOptionsLine(p);
  if (options) lines.push(options);
  lines.push(broadcastProductUrl(p));
  return lines.join("\n");
}


/** Cover photo URL for a broadcast post (falls back to the placeholder). */
function broadcastPhotoUrl(p) {
  const raw = (p && (p.image || (Array.isArray(p.images) && p.images[0]))) || "";
  return raw ? JA.asset(raw) : JA.asset("images/products/_placeholder.jpg");
}

/** Fetch one product photo as a PNG-ready blob (null when unreachable). */
async function broadcastPhotoBlob(p) {
  try {
    const res = await timedFetch(broadcastPhotoUrl(p), {}, 30000);
    if (!res.ok) return null;
    return await res.blob();
  } catch (e) { return null; }
}

/** Best-effort native copy of the selected products' photos (Chromium/Safari
 *  support image ClipboardItems; Firefox and older browsers fall back to the
 *  photo drawer, which always works). Returns how many photos were copied. */
async function broadcastCopyPhotos(products) {
  if (!navigator.clipboard || typeof ClipboardItem === "undefined" || !products.length) return 0;
  const capped = products.slice(0, 10);
  const blobs = (await Promise.all(capped.map((p) => broadcastPhotoBlob(p)))).filter(Boolean);
  if (!blobs.length) return 0;
  try {
    await navigator.clipboard.write(blobs.map((blob) => new ClipboardItem({ [blob.type || "image/png"]: blob })));
    return blobs.length;
  } catch (e) {
    if (blobs.length === 1) return 0;
    try {
      // Some browsers only accept a single image at a time.
      await navigator.clipboard.write([new ClipboardItem({ [blobs[0].type || "image/png"]: blobs[0] })]);
      return 1;
    } catch (e2) { return 0; }
  }
}

/** The grid of downloadable photos for a selection. */
function broadcastPhotosGridHTML(products) {
  return products.map((p) => `<figure class="mk-bc-photo">
    <img src="${esc(broadcastPhotoUrl(p))}" alt="${esc(broadcastDisplayName(p))}" loading="lazy" onerror="fallbackImg(event)" />
    <figcaption>
      <b>${esc(broadcastDisplayName(p))}</b>
      <a class="btn btn-line" href="${esc(broadcastPhotoUrl(p))}" download target="_blank" rel="noopener">Download photo</a>
    </figcaption>
  </figure>`).join("");
}

/** Copy the caption for a selection AND extract its photos: the text lands
 *  on the clipboard, the photos are best-effort copied natively and always
 *  offered in a download drawer. Used by both "Copy Details" (one product)
 *  and "Copy details for selected" (the batch), for custom picks and
 *  automatic suggestions alike. */
async function copyBroadcastSelection(products) {
  const list = (products || []).filter(Boolean);
  if (!list.length) { JA.toast("Select at least one product first."); return; }
  const text = list.map(broadcastFullText).join("\n\n");
  let textCopied = false;
  try {
    await navigator.clipboard.writeText(text);
    textCopied = true;
    JA.toast(`Caption for ${list.length} product${list.length === 1 ? "" : "s"} copied.`);
  } catch (e) {
    JA.toast("Could not copy automatically. Details: " + text);
  }
  const photosCopied = await broadcastCopyPhotos(list);
  if (photosCopied) {
    JA.toast(photosCopied === 1
      ? "Photo copied to the clipboard too — paste it with the caption."
      : `${photosCopied} photos copied to the clipboard too — paste them with the caption.`);
  }
  // The drawer is the universal fallback: every photo, one tap to download.
  openBroadcastPhotosDrawer(list);
}

function openBroadcastPhotosDrawer(products) {
  const drawer = $("#mk-bc-photos");
  if (!drawer) return;
  const grid = drawer.querySelector(".mk-bc-photos-grid");
  if (grid) grid.innerHTML = broadcastPhotosGridHTML(products);
  const note = drawer.querySelector(".mk-bc-photos-note");
  if (note) note.textContent = `The caption is already on your clipboard. These are the photos for the ${products.length} selected product${products.length === 1 ? "" : "s"} — download them (or copy one straight from the page) and attach them to the same WhatsApp Channel post.`;
  drawer.hidden = false;
}

async function copyProductDetails(p) {
  // One product, same extraction as the batch button: formatted caption on
  // the clipboard plus its photo (native copy where supported, download
  // drawer always).
  await copyBroadcastSelection([p]);
}


function broadcastPickerStatus(p) {
  // Small availability badges so the owner can tell at a glance whether a
  // pick is ready to post (the rotation only suggests ready items, but ANY
  // catalogue product may be chosen deliberately).
  if (p && p.online === false) return { label: "Hidden", cls: "is-hidden" };
  if (!broadcastInStock(p)) return { label: "Out of stock", cls: "is-oos" };
  return { label: "In stock", cls: "is-in" };
}

function broadcastPickerMatches() {
  // The picker searches the WHOLE catalogue (owner request 2026-10-01:
  // "selecting ANY custom product"), not just today's rotation pool - but
  // soft-deleted / archived rows are filtered out strictly, so a retired
  // piece can never be picked, copied or posted.
  // Matches are ranked ready-to-post first (online + in stock), everything
  // else after, so the top of the list is still the safest to post.
  const term = String($("#mk-bc-picker-search")?.value || "").trim().toLowerCase();
  const category = String($("#mk-bc-picker-category")?.value || "");
  const all = JA.products ? JA.products() : [];
  const matches = all.filter((p) => {
    if (productIsDeleted(p)) return false;
    if (category && String(p.category || "") !== category) return false;
    if (!term) return true;
    const haystack = [p.name, p.nameFr, p.sku, p.category,
      JA.categoryName ? JA.categoryName(p.category) : ""].join(" ").toLowerCase();
    return haystack.includes(term);
  });
  // Ready-to-post rows first; within each group NEWEST -> OLDEST (owner
  // request 2026-12-10) so the latest arrivals are the first rows the owner
  // sees when swapping a pick.
  const rank = (p) => (p.online !== false && broadcastInStock(p) ? 0 : 1);
  return marketingSortNewestFirst(matches)
    .sort((a, b) => rank(a) - rank(b));
}

function broadcastPickerItemHTML(p) {
  const status = broadcastPickerStatus(p);
  return `<button type="button" class="mk-bc-picker-item" data-bc-choose="${esc(String(p.id))}">
    <img src="${esc(JA.asset(p.image || "images/products/_placeholder.jpg"))}" alt="" loading="lazy" onerror="fallbackImg(event)" />
    <span><b>${esc(broadcastDisplayName(p))}</b><small>${esc(p.sku || p.id || "")} · ${esc(JA.categoryName ? JA.categoryName(p.category) : (p.category || ""))} · ${broadcastPriceLine(p)}</small><em class="mk-bc-status ${status.cls}">${status.label}</em></span>
  </button>`;
}

// Smooth scroll pagination: only the first page of matches is rendered, and
// the next page is APPENDED as the admin scrolls near the bottom (or taps
// "Show more") - a 300-product catalogue never paints 300 rows at once.
const BC_PICKER_PAGE_SIZE = 24;
let bcPickerMatches = [];
let bcPickerShown = 0;

function broadcastPickerResultsHTML() {
  if (!bcPickerMatches.length) return `<p class="empty">No catalogue product matches that search.</p>`;
  return bcPickerMatches.slice(0, bcPickerShown).map(broadcastPickerItemHTML).join("")
    + broadcastPickerMoreHTML();
}

function broadcastPickerMoreHTML() {
  if (!bcPickerMatches.length || bcPickerShown >= bcPickerMatches.length) return "";
  return `<div class="mk-bc-picker-more" data-bc-picker-more>
    <span class="mk-bc-picker-count">Showing ${bcPickerShown} of ${bcPickerMatches.length}</span>
    <button type="button" class="btn btn-line" data-bc-picker-more-btn>Show more</button>
  </div>`;
}

function broadcastPickerRefresh(reset) {
  if (reset) { bcPickerMatches = broadcastPickerMatches(); bcPickerShown = BC_PICKER_PAGE_SIZE; }
  if (bcPickerShown > bcPickerMatches.length) bcPickerShown = bcPickerMatches.length;
  const results = $("#mk-bc-picker-results");
  if (results) results.innerHTML = broadcastPickerResultsHTML();
}

function broadcastPickerShowMore() {
  if (bcPickerShown >= bcPickerMatches.length) return;
  const results = $("#mk-bc-picker-results");
  if (!results) { broadcastPickerRefresh(false); return; }
  // Append the next page instead of re-rendering: the list keeps its scroll
  // position, so loading more while scrolling is seamless.
  const from = bcPickerShown;
  bcPickerShown = Math.min(bcPickerShown + BC_PICKER_PAGE_SIZE, bcPickerMatches.length);
  const more = results.querySelector("[data-bc-picker-more]");
  if (more) more.remove();
  results.insertAdjacentHTML("beforeend",
    bcPickerMatches.slice(from, bcPickerShown).map(broadcastPickerItemHTML).join("")
    + broadcastPickerMoreHTML());
}

function closeBroadcastPicker() {
  const picker = $("#mk-bc-picker");
  if (picker) picker.hidden = true;
  bcPickerTarget = null;
}

function chooseBroadcastProduct(id) {
  const productId = String(id || "");
  // ANY catalogue product may be pinned into a batch (owner request
  // 2026-10-01); the availability badges in the picker make the state
  // obvious, and a not-ready pick is confirmed with a note rather than
  // silently refused.
  const catalogue = JA.products ? JA.products() : [];
  const chosenProduct = catalogue.find((p) => p && String(p.id) === productId);
  if (!chosenProduct) return;
  const overrides = bcOverrides[bcSlot];
  const visible = broadcastScheduledFeedFor(bcSlot);
  const current = bcPickerTarget ? visible.find((p) => String(p.id) === bcPickerTarget) : null;

  if (current) {
    const prior = broadcastOverrideForProduct(bcSlot, current.id);
    const replacementTarget = prior ? prior.replaces : String(current.id);
    if (prior) overrides.splice(overrides.indexOf(prior), 1);
    // Moving a product already pinned elsewhere must not leave a duplicate
    // override that wins before this newly selected slot.
    const duplicate = overrides.find((row) => row.id === productId);
    if (duplicate) overrides.splice(overrides.indexOf(duplicate), 1);
    overrides.push({ id: productId, replaces: replacementTarget || null });
    if (bcSelected[bcSlot].delete(String(current.id))) bcSelected[bcSlot].add(productId);
  } else if (!visible.some((p) => String(p.id) === productId)) {
    overrides.push({ id: productId, replaces: null });
    bcSelected[bcSlot].add(productId);
  } else {
    bcSelected[bcSlot].add(productId);
  }
  // One product can only occupy one manual slot.
  bcOverrides[bcSlot] = overrides.filter((row, index, rows) =>
    rows.findIndex((candidate) => candidate.id === row.id) === index
  );
  bcAutoQueued[bcSlot] = true;
  saveBroadcastOverrides();
  closeBroadcastPicker();
  paintBroadcastFeed();
  const status = broadcastPickerStatus(chosenProduct);
  JA.toast(status.cls === "is-in"
    ? (current ? "Broadcast item swapped." : "Custom product added to this batch.")
    : `${current ? "Broadcast item swapped" : "Custom product added"} — note: ${status.label.toLowerCase()}.`);
}

function openBroadcastPicker(targetId) {
  const picker = $("#mk-bc-picker");
  const search = $("#mk-bc-picker-search");
  const title = $("#mk-bc-picker-title");
  if (!picker || !search) return;
  bcPickerTarget = targetId ? String(targetId) : null;
  if (title) title.textContent = bcPickerTarget ? "Swap item" : "Select custom product";
  search.value = "";
  const cat = $("#mk-bc-picker-category");
  if (cat) cat.value = "";
  picker.hidden = false;
  broadcastPickerRefresh(true);
  setTimeout(() => search.focus(), 0);
}

function restoreAutomaticBroadcastProduct(productId) {
  const row = broadcastOverrideForProduct(bcSlot, productId);
  if (!row) return;
  bcOverrides[bcSlot].splice(bcOverrides[bcSlot].indexOf(row), 1);
  bcSelected[bcSlot].delete(String(productId));
  saveBroadcastOverrides();
  paintBroadcastFeed();
  JA.toast("Automatic rotation restored.");
}

function broadcastFeedCardHTML() {
  return `<div class="admin-card" id="mk-broadcast-card">
    <h3 class="admin-h">Channel Broadcast Feed</h3>
    <p class="admin-note">Today's rotation across the WHOLE catalogue, newest arrivals first — every live, in-stock product is reachable, and the rotation skips anything it suggested in the last ${MK_ROTATION_AVOID_DAYS} days so you never see the same few items twice. A batch of ${BC_AUTO_QUEUE_SIZE} is already queued when you open a tab. Swap any card for any product with <strong>Swap item</strong>, then share the exact photo straight to your WhatsApp Channel with one tap — nothing to copy or type.</p>
    <div class="adx-filter-bar">
      <div class="mk-bc-tabs" role="tablist" aria-label="Broadcast batch">
        <button type="button" class="an-rng is-on" data-bc-slot="morning">☀️ Morning batch</button>
        <button type="button" class="an-rng" data-bc-slot="evening">🌙 Evening batch</button>
      </div>
      <button type="button" class="btn btn-line" id="mk-bc-custom">Select custom product</button>
      <button type="button" class="au-link-btn" id="mk-bc-reshuffle">Reshuffle today's picks</button>
    </div>
    ${broadcastSegmentHTML()}
    <p class="admin-note mk-bc-override-note">Custom products are saved for today's selected batch. Automatic morning and evening rotation keeps running around them.</p>
    <div class="mk-bc-picker" id="mk-bc-picker" hidden role="dialog" aria-modal="true" aria-labelledby="mk-bc-picker-title">
      <div class="mk-bc-picker-panel">
        <div class="mk-bc-picker-head"><h3 id="mk-bc-picker-title">Select custom product</h3><button type="button" class="au-link-btn" id="mk-bc-picker-close" aria-label="Close product picker">Close</button></div>
        <div class="mk-bc-picker-filters"><input type="search" id="mk-bc-picker-search" placeholder="Search by title, SKU or category…" autocomplete="off" /><select id="mk-bc-picker-category" aria-label="Filter products by category"><option value="">All Categories</option>${[...new Set((JA.products ? JA.products() : []).map((p) => p.category).filter(Boolean))].sort().map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("")}</select></div>
        <p class="admin-note mk-bc-picker-hint">Every catalogue product is listed <strong>newest to oldest</strong> — ready-to-post items first. Search, or scroll for more; the list loads as you scroll.</p>
        <div class="mk-bc-picker-results" id="mk-bc-picker-results" tabindex="0"></div>
      </div>
    </div>
    <div class="mk-bc-photos" id="mk-bc-photos" hidden role="dialog" aria-modal="true" aria-labelledby="mk-bc-photos-title">
      <div class="mk-bc-picker-panel mk-bc-photos-panel">
        <div class="mk-bc-picker-head"><h3 id="mk-bc-photos-title">Photos for your post</h3><button type="button" class="au-link-btn" id="mk-bc-photos-close" aria-label="Close photos drawer">Close</button></div>
        <p class="admin-note mk-bc-photos-note">The caption is already on your clipboard.</p>
        <div class="mk-bc-photos-grid"></div>
        <div class="mk-bc-photos-actions"><button type="button" class="btn" id="mk-bc-photos-download-all">Download all photos</button></div>
      </div>
    </div>
    <div class="adx-bulkbar" id="mk-bc-bulk" hidden>
      <strong><span id="mk-bc-count">0</span> selected</strong>
      <button type="button" class="btn" id="mk-bc-copy-batch">Copy details for selected</button>
      <button type="button" class="au-link-btn" id="mk-bc-clear">Clear selection</button>
    </div>
    <div id="mk-bc-grid" class="mk-bc-grid"><p class="empty">Loading today's rotation…</p></div>
  </div>`;
}

function broadcastCardHTML(p) {
  const checked = bcSelected[bcSlot].has(String(p.id)) ? "checked" : "";
  const custom = broadcastOverrideForProduct(bcSlot, p.id);
  return `<article class="mk-bc-card${custom ? " is-custom" : ""}" data-bc-pid="${esc(String(p.id))}">
    ${custom ? `<span class="mk-bc-custom-badge">Custom pick</span>` : ""}
    <label class="mk-bc-pick"><input type="checkbox" data-bc-select="${esc(String(p.id))}" ${checked} /> Select</label>
    <img src="${esc(JA.asset(p.image || "images/products/_placeholder.jpg"))}" alt="" onerror="fallbackImg(event)" />
    <div class="mk-bc-body">
      <b>${esc(broadcastDisplayName(p))}</b>
      <small>${esc(JA.categoryName ? JA.categoryName(p.category) : (p.category || ""))} · ${esc(p.sku || p.id || "")}</small>
      <span class="mk-bc-price">${broadcastPriceLine(p)}</span>
      ${broadcastOptionsLine(p) ? `<small class="mk-bc-options">${esc(broadcastOptionsLine(p))}</small>` : ""}
    </div>
    <div class="mk-bc-actions">
      <a class="btn btn-line" href="${esc(broadcastProductUrl(p))}" target="_blank" rel="noopener">View</a>
      <button type="button" class="btn btn-line" data-bc-swap="${esc(String(p.id))}">Swap item</button>
      <button type="button" class="btn" data-bc-copy="${esc(String(p.id))}">Copy Details</button>
    </div>
    ${custom ? `<button type="button" class="au-link-btn mk-bc-restore" data-bc-restore="${esc(String(p.id))}">Restore automatic item</button>` : ""}
  </article>`;
}

function updateBroadcastBulkUI() {
  const bar = $("#mk-bc-bulk");
  if (!bar) return;
  const count = bcSelected[bcSlot].size;
  bar.hidden = !count;
  const label = $("#mk-bc-count");
  if (label) label.textContent = count;
}

function paintBroadcastFeed() {
  const grid = $("#mk-bc-grid");
  if (!grid) return;
  const feed = broadcastScheduledFeedFor(bcSlot);
  // Automatically queue the first BC_AUTO_QUEUE_SIZE picks the first time
  // this batch is shown (or right after a reshuffle) - a ready-made queue
  // is already sitting there, not a blank list to build from scratch.
  if (!bcAutoQueued[bcSlot] && bcSelected[bcSlot].size === 0 && feed.length) {
    // Manual choices are pinned into the ready-to-share queue; automatic
    // products then fill the remaining places up to the normal batch size.
    (bcOverrides[bcSlot] || []).forEach((row) => bcSelected[bcSlot].add(String(row.id)));
    feed.forEach((p) => {
      if (bcSelected[bcSlot].size < BC_AUTO_QUEUE_SIZE) bcSelected[bcSlot].add(String(p.id));
    });
  }
  bcAutoQueued[bcSlot] = true;
  grid.innerHTML = feed.length
    ? feed.map(broadcastCardHTML).join("")
    : `<p class="empty">No active, in-stock products are available to feature yet.</p>`;
  const byId = new Map(feed.map((p) => [String(p.id), p]));
  grid.querySelectorAll("[data-bc-select]").forEach((input) => {
    input.onchange = () => {
      const id = String(input.dataset.bcSelect);
      if (input.checked) bcSelected[bcSlot].add(id); else bcSelected[bcSlot].delete(id);
      updateBroadcastBulkUI();
    };
  });
  grid.querySelectorAll("[data-bc-swap]").forEach((btn) => {
    btn.onclick = () => openBroadcastPicker(btn.dataset.bcSwap);
  });
  grid.querySelectorAll("[data-bc-copy]").forEach((btn) => {
    btn.onclick = async () => {
      const p = byId.get(String(btn.dataset.bcCopy));
      if (p) await copyProductDetails(p);
    };
  });
  grid.querySelectorAll("[data-bc-restore]").forEach((btn) => {
    btn.onclick = () => restoreAutomaticBroadcastProduct(btn.dataset.bcRestore);
  });
  updateBroadcastBulkUI();
}

function bindBroadcastFeed() {
  const card = $("#mk-broadcast-card");
  if (!card || card.dataset.bound === "1") return;
  card.dataset.bound = "1";
  paintBroadcastFeed();
  $("#mk-bc-custom")?.addEventListener("click", () => openBroadcastPicker(null));
  $("#mk-bc-picker-close")?.addEventListener("click", closeBroadcastPicker);
  $("#mk-bc-picker")?.addEventListener("click", (event) => {
    if (event.target.id === "mk-bc-picker") closeBroadcastPicker();
  });
  // Searchable picker: filter by title, SKU or category; the result list
  // renders one page at a time and appends more as the admin scrolls.
  const refreshPicker = () => broadcastPickerRefresh(true);
  $("#mk-bc-picker-search")?.addEventListener("input", refreshPicker);
  $("#mk-bc-picker-category")?.addEventListener("change", refreshPicker);
  $("#mk-bc-picker-results")?.addEventListener("click", (event) => {
    const choice = event.target.closest("[data-bc-choose]");
    if (choice) { chooseBroadcastProduct(choice.dataset.bcChoose); return; }
    if (event.target.closest("[data-bc-picker-more-btn]")) broadcastPickerShowMore();
  });
  // Smooth scroll pagination: nearing the bottom of the results appends the
  // next page in place (throttled to one frame at a time).
  const pickerResults = $("#mk-bc-picker-results");
  if (pickerResults) {
    let pickerScrollBusy = false;
    pickerResults.addEventListener("scroll", () => {
      if (pickerScrollBusy) return;
      pickerScrollBusy = true;
      requestAnimationFrame(() => {
        pickerScrollBusy = false;
        const nearBottom = pickerResults.scrollTop + pickerResults.clientHeight
          >= pickerResults.scrollHeight - 180;
        if (nearBottom) broadcastPickerShowMore();
      });
    }, { passive: true });
  }
  // Photos drawer: close on the button or the backdrop.
  $("#mk-bc-photos-close")?.addEventListener("click", () => { const d = $("#mk-bc-photos"); if (d) d.hidden = true; });
  $("#mk-bc-photos")?.addEventListener("click", (event) => {
    if (event.target.id === "mk-bc-photos") event.currentTarget.hidden = true;
  });
  $("#mk-bc-photos-download-all")?.addEventListener("click", () => {
    document.querySelectorAll("#mk-bc-photos .mk-bc-photo a[download]").forEach((link, i) => {
      setTimeout(() => link.click(), i * 350);   // browsers throttle simultaneous downloads
    });
    JA.toast("Downloading the photos — attach them to the same post.");
  });
  card.querySelectorAll("[data-bc-slot]").forEach((btn) => {
    btn.onclick = () => {
      bcSlot = btn.dataset.bcSlot;
      card.querySelectorAll("[data-bc-slot]").forEach((b) => b.classList.toggle("is-on", b === btn));
      paintBroadcastFeed();
    };
  });
  $("#mk-bc-reshuffle")?.addEventListener("click", () => {
    bcShuffle += 1;
    // A reshuffle is a fresh rotation - re-queue automatically from it too.
    bcSelected[bcSlot].clear();
    bcAutoQueued[bcSlot] = false;
    paintBroadcastFeed();
  });
  // ---- segment controls (owner request 2026-12-10) ----
  // "Across All Categories" (default), "Newest Arrivals" or one "Specific
  // Category". The choice is remembered, and the automatic daily rotation
  // respects it from the next paint onwards.
  $("#mk-bc-segment")?.addEventListener("change", (event) => {
    bcSegment = String(event.target.value || "all");
    const cat = $("#mk-bc-category");
    if (cat) cat.hidden = bcSegment !== "category";
    bcShuffle += 1;
    bcSelected[bcSlot].clear();
    bcAutoQueued[bcSlot] = false;
    saveBroadcastSegment();
    paintBroadcastFeed();
  });
  $("#mk-bc-category")?.addEventListener("change", (event) => {
    bcCategory = String(event.target.value || "");
    bcShuffle += 1;
    bcSelected[bcSlot].clear();
    bcAutoQueued[bcSlot] = false;
    saveBroadcastSegment();
    paintBroadcastFeed();
  });
  // Rotate / Shuffle Across Catalog: a fresh sweep of the WHOLE pool that
  // deliberately ignores the recent-suggestion trail, so the owner can walk
  // to any corner of the catalogue on demand.
  $("#mk-bc-rotate")?.addEventListener("click", () => {
    bcShuffle += 1;
    bcIgnoreRecent = true;
    bcSelected[bcSlot].clear();
    bcAutoQueued[bcSlot] = false;
    paintBroadcastFeed();
    bcIgnoreRecent = false;
    const pool = broadcastEligibleProducts().length;
    JA.toast(`Rotated across ${pool} live in-stock product${pool === 1 ? "" : "s"}.`);
  });
  $("#mk-bc-clear")?.addEventListener("click", () => { bcSelected[bcSlot].clear(); paintBroadcastFeed(); });
  $("#mk-bc-copy-batch")?.addEventListener("click", async () => {
    // Whichever items the admin selected - custom picks (including
    // deliberately chosen out-of-stock pieces) or batch suggestions.
    const catalogue = JA.products ? JA.products() : [];
    const chosen = catalogue.filter((p) => p && bcSelected[bcSlot].has(String(p.id)));
    if (!chosen.length) { JA.toast("Select at least one product first."); return; }
    await copyBroadcastSelection(chosen);
  });
}
async function fillMarketing() {
  const api = (path, opts) => window.JA_NET.api(path, opts);
  try { wireEveningPost(); } catch (err) {}
  try { await fillBroadcastHub(); } catch (err) {}
  try { await fillBackgroundJobs(); } catch (err) {}
  const num = (v) => esc(String(v == null ? "" : v));
  const campaignDefaults = {
    abandoned_cart: { subject: "Your Jaura Store cart is waiting", content: "You left something special behind. Complete your order while your favourites are still available." },
    price_drop: { subject: "Price drop at Jaura Store", content: "Good news — selected favourites are now available at a special price for a limited time." },
    new_arrivals: { subject: "New arrivals at Jaura Store", content: "Meet the latest arrivals from Jaura Store. Find your next favourite piece today." },
    customer_appreciation: { subject: "A special offer, just for you", content: "Thank you for shopping with Jaura Store. Enjoy this special offer selected for our valued customers." },
  };
  const campaignTypeLabel = (type) => ({ abandoned_cart: "Abandoned Cart", price_drop: "Price Drop / Discount Alert", new_arrivals: "New Arrivals", customer_appreciation: "Customer Appreciation / Special Offer" }[type] || type || "Campaign");
  const paintCampaignLog = (rows) => {
    const box = $("#mk-campaign-log");
    if (!box) return;
    box.innerHTML = rows.length ? `<div class="mk-campaign-log">${rows.map((r) => `<article class="mk-campaign-log-row"><div><strong>${esc(campaignTypeLabel(r.campaign_type))}</strong><small>${esc(r.subject || "")}</small></div><div><b>${num(r.sent_count || 0)} / ${num(r.recipient_count || 0)}</b><small>${esc(r.status || "sent")} · ${esc(r.sent_at || "")}</small></div></article>`).join("")}</div>` : `<p class="empty">No campaigns sent yet.</p>`;
  };
  const loadCampaignLog = async () => {
    const params = new URLSearchParams();
    if (marketingSearch) params.set("q", marketingSearch);
    if (marketingFrom) params.set("from", marketingFrom);
    if (marketingTo) params.set("to", marketingTo);
    try { const d = await api("api/admin/marketing/campaigns" + (params.toString() ? "?" + params : "")); paintCampaignLog(d.campaigns || []); }
    catch (e) { const box = $("#mk-campaign-log"); if (box) box.innerHTML = `<p class="empty">Campaign history is unavailable right now.</p>`; }
  };
  // "Send campaign" is QUEUED now, not sent inside the request, so the status
  // line follows the campaign row the worker is filling in. Polling stops on
  // its own at a terminal state, so a forgotten admin tab leaves nothing
  // running.
  const trackCampaign = (campaignId, statusEl) => {
    let tries = 0;
    const tick = async () => {
      tries += 1;
      try {
        const d = await api("api/admin/marketing/broadcast/" + encodeURIComponent(campaignId));
        const c = (d && d.campaign) || {};
        const done = Number(c.sentCount || 0), failed = Number(c.failedCount || 0);
        const total = Number(c.recipientCount || 0);
        if (statusEl && c.id) {
          statusEl.textContent = `${c.id} · ${c.status} · ${done.toLocaleString()} sent`
            + (failed ? ` · ${failed.toLocaleString()} failed` : "")
            + ` of ${total.toLocaleString()}`
            + (/sent|partial|failed|cancelled/.test(String(c.status)) ? "" : " — sending in the background");
        }
        if (/sent|partial|failed|cancelled/.test(String(c.status))) {
          await loadCampaignLog();
          return;
        }
      } catch (err) { /* a blip must not stop the tracker */ }
      if (tries < 150) setTimeout(tick, 4000);
    };
    tick();
  };
  const bindCampaignFilters = () => {
    const search = $("#marketing-search"); const from = $("#marketing-from"); const to = $("#marketing-to");
    const apply = () => { marketingSearch = String(search?.value || "").trim(); marketingFrom = String(from?.value || ""); marketingTo = String(to?.value || ""); loadCampaignLog(); };
    if (search) search.oninput = (() => { let timer; return () => { clearTimeout(timer); timer = setTimeout(apply, 250); }; })();
    if (from) from.onchange = apply; if (to) to.onchange = apply;
    const marketingFilterClear = $("#marketing-filter-clear");
    if (marketingFilterClear) marketingFilterClear.onclick = () => { marketingSearch = ""; marketingFrom = ""; marketingTo = ""; loadCampaignLog(); };
  };
  bindCampaignFilters();
  const refreshCampaignRecipients = async () => {
    const count = $("#mk-recipient-count");
    if (count) count.textContent = "Checking recipients…";
    try {
      const d = await api("api/admin/marketing/recipients");
      const n = Number(d.count || 0);
      if (count) count.textContent = `${n.toLocaleString()} recipient${n === 1 ? "" : "s"} will receive this campaign`;
      return n;
    } catch (err) {
      if (count) count.textContent = "Could not count recipients — refresh to try again.";
      return 0;
    }
  };
  const campaignForm = $("#mk-campaign-form");
  if (campaignForm) {
    const type = $("#mk-campaign-type");
    const subject = $("#mk-campaign-subject");
    const content = $("#mk-campaign-content");
    let campaignProducts = []; const selectedProducts = new Set();
    let campaignMatches = [];
    let campaignShown = MK_PICKER_PAGE;
    let campaignShuffle = 0;
    // NEWEST -> OLDEST, whole catalogue (owner request 2026-12-10): the
    // first page is the latest arrivals, and every row is reachable.
    const paintProducts = () => {
      const box = $("#mk-product-options"); const q = String($("#mk-product-search")?.value || "").trim().toLowerCase();
      if (!box) return;
      // Deleted / archived / hidden products never appear in the feature list.
      campaignProducts = (campaignProducts || []).filter(productIsBroadcastable);
      const segment = String($("#mk-product-segment")?.value || "all");
      const category = String($("#mk-product-category")?.value || "");
      const catSel = $("#mk-product-category");
      if (catSel) catSel.hidden = segment !== "category";
      let rows = campaignProducts;
      if (segment === "category" && category) {
        rows = rows.filter((p) => String(p.category || "") === category);
      } else if (segment === "newest") {
        rows = rows.slice(0, Math.min(rows.length, 24));
      }
      if (q) rows = rows.filter((p) => `${p.name || ""} ${p.sku || ""}`.toLowerCase().includes(q));
      campaignMatches = marketingSortNewestFirst(rows);
      if (campaignShown < MK_PICKER_PAGE) campaignShown = MK_PICKER_PAGE;
      box.innerHTML = marketingPickerListHTML(campaignMatches, "campaignProduct", selectedProducts, campaignShown, "data-campaign-picker-more");
      const order = $("#mk-product-order");
      if (order) {
        order.textContent = `Newest → oldest · ${campaignMatches.length} product${campaignMatches.length === 1 ? "" : "s"}${segment === "all" ? " across every category" : ""}. Scroll for more.`;
      }
      marketingPickerCount("mk-product", selectedProducts.size);
    };
    const paintCampaignCategories = () => {
      const sel = $("#mk-product-category");
      if (!sel) return;
      const cats = [...new Set(campaignProducts.map((p) => String(p.category || "")).filter(Boolean))].sort();
      sel.innerHTML = `<option value="">Choose a category…</option>`
        + cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
    };
    try {
      const catalog = await api("api/catalog?all=1");
      campaignProducts = marketingSortNewestFirst(catalog.products || []);
      paintCampaignCategories();
      paintProducts();
    } catch (_err) { const box = $("#mk-product-options"); if (box) box.innerHTML = `<p class="empty">Catalog unavailable.</p>`; }
    $("#mk-product-search")?.addEventListener("input", () => { campaignShown = MK_PICKER_PAGE; paintProducts(); });
    $("#mk-product-segment")?.addEventListener("change", () => { campaignShown = MK_PICKER_PAGE; paintProducts(); });
    $("#mk-product-category")?.addEventListener("change", () => { campaignShown = MK_PICKER_PAGE; paintProducts(); });
    // Rotate / Shuffle: a fresh offset through the WHOLE pool, so the list is
    // never the same capped slice twice in a row.
    $("#mk-product-shuffle")?.addEventListener("click", () => {
      campaignShuffle += 1;
      const segment = String($("#mk-product-segment")?.value || "all");
      const category = String($("#mk-product-category")?.value || "");
      const pool = segment === "category" && category
        ? campaignProducts.filter((p) => String(p.category || "") === category) : campaignProducts;
      const rotation = marketingRotate(pool, {
        size: Math.min(pool.length, MK_PICKER_PAGE),
        offset: marketingDaySeed() * 3 + campaignShuffle * MK_PICKER_PAGE,
        perCategory: MK_PICKER_PAGE,
        ignoreRecent: true,
      });
      const picked = new Set(rotation.rows.map((p) => String(p.id)));
      campaignShown = MK_PICKER_PAGE;
      campaignMatches = marketingSortNewestFirst(rotation.rows)
        .concat(pool.filter((p) => !picked.has(String(p.id))));
      const box = $("#mk-product-options");
      if (box) box.innerHTML = marketingPickerListHTML(campaignMatches, "campaignProduct", selectedProducts, campaignShown, "data-campaign-picker-more");
      const order = $("#mk-product-order");
      if (order) order.textContent = `Shuffled across all ${rotation.pool} product${rotation.pool === 1 ? "" : "s"} — newest first within each page.`;
      JA.toast(`Shuffled across ${rotation.pool} product${rotation.pool === 1 ? "" : "s"}.`);
    });
    $("#mk-product-options")?.addEventListener("click", (e) => {
      if (!e.target.closest("[data-campaign-picker-more]")) return;
      campaignShown += MK_PICKER_PAGE;
      paintProducts();
    });
    $("#mk-product-options")?.addEventListener("change", (e) => { const input = e.target.closest('input[name="campaignProduct"]'); if (!input) return; if (input.checked && selectedProducts.size >= 12) { input.checked = false; JA.toast("Choose no more than 12 products."); return; } input.checked ? selectedProducts.add(input.value) : selectedProducts.delete(input.value); marketingPickerCount("mk-product", selectedProducts.size); });
    // Prices are currency-dependent: repaint them the moment the shop's
    // language or currency changes, so the picker can never show a stale ₦.
    bindMarketingCurrency(paintProducts);
    const applyDefaults = () => {
      const preset = campaignDefaults[type?.value] || campaignDefaults.custom;
      if (subject) subject.value = preset.subject;
      if (content) content.value = preset.content;
    };
    applyDefaults();
    type?.addEventListener("change", applyDefaults);
    $("#mk-refresh-recipients")?.addEventListener("click", refreshCampaignRecipients);
    campaignForm.onsubmit = async (e) => {
      e.preventDefault();
      const recipientCount = await refreshCampaignRecipients();
      if (!recipientCount) { JA.toast("There are no customer emails on file yet."); return; }
      if (!String(subject?.value || "").trim() || !String(content?.value || "").trim()) {
        JA.toast("Add a subject and message before sending."); return;
      }
      if (!confirm(`Send this ${campaignTypeLabel(type?.value)} campaign to ${recipientCount.toLocaleString()} customer${recipientCount === 1 ? "" : "s"}?`)) return;
      const btn = $("#mk-send-campaign"); const status = $("#mk-campaign-status");
      if (btn) { btn.disabled = true; btn.textContent = "Queueing…"; }
      if (status) status.textContent = "Queueing the campaign…";
      try {
        const queued = await api("api/admin/marketing/campaigns", {
          method: "POST",
          json: { type: type?.value, subject: subject?.value, content: content?.value, productIds: [...selectedProducts] },
          // The server now answers as soon as the broadcast is QUEUED, not when
          // the last inbox is done. The deadline is raised from the 5-second
          // default anyway: on mobile data even this small request can crawl,
          // and a false "Request timed out after 5 seconds" used to make the
          // owner retry a campaign that had already started.
          timeout: 60000,
          // Deliberately NOT queued for an offline retry: a retried POST
          // would create a SECOND campaign and mail everyone twice. A lost
          // connection shows the message below and Past campaigns tells the
          // owner whether the first attempt landed.
          label: "Send campaign",
        });
        if (queued && queued.queued === false) throw new Error(queued.error || "Could not queue the campaign.");
        const recipients = Number(queued.recipientCount || recipientCount);
        const label = String(queued.campaignId || "campaign");
        if (status) status.textContent = `Queued ${recipients.toLocaleString()} recipient${recipients === 1 ? "" : "s"} as ${label}. It sends in the background — you can leave this page.`;
        JA.success("Campaign queued.");
        await loadCampaignLog();
        if (queued.campaignId) trackCampaign(queued.campaignId, status);
      } catch (err) {
        const msg = (err && err.timeout)
          ? "The connection dropped before the campaign was queued. Nothing was sent — check Past campaigns before trying again."
          : ((err && err.message) || "Could not send the campaign.");
        if (status) status.textContent = msg;
        JA.toast(msg);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = "Send campaign"; }
      }
    };
    refreshCampaignRecipients();
  }
  await loadCampaignLog();
  let mkGrowthSettings = {};
  try {
    // The Marketing rotation state (recent suggestions + scope) and the
    // discount settings arrive in the same server row: prime the rotation
    // BEFORE the feed first paints, so it never suggests a set the server
    // already showed this week, and the owner's scope choice is honoured
    // without touching browser storage.
    const rotationPreload = await api("api/admin/growth/settings").catch(() => null);
    if (rotationPreload && rotationPreload.settings) {
      marketingHydrateRotation(rotationPreload.settings);
      bcSegment = mkRotationState.segment;
      bcCategory = mkRotationState.category;
    }
  } catch (e) {}
  try {
    const d = await api("api/admin/growth/settings"); const s = d.settings || {}; mkGrowthSettings = s; const card = $("#mk-settings-card");
    if (card) {
      card.innerHTML = `<h3 class="admin-h">Discounts, promos & referral settings</h3><form id="mk-set-form" class="admin-form"><label class="mk-toggle"><input type="checkbox" name="promosEnabled" ${s.promosEnabled === 0 || s.promosEnabled === false ? "" : "checked"} /> Promotions ON — promo codes, coupons and per-product bulk discounts are live at checkout</label><p class="admin-note">Master switch for every promo-code discount: when it is OFF, the checkout promo box disappears, no coupon can be redeemed, and no per-product bulk discount is applied — your coupons are kept intact and come back the moment you switch it back ON.</p><h4>Store-Wide Flash Sale</h4><p class="admin-note">One scheduled sale for the <strong>whole shop</strong>, applied automatically at checkout with <strong>no promo code</strong>. While it is ON and inside the dates below, every product price drops by this percentage and the shop labels it <em>Store-Wide Sale</em>. It is separate from per-product bulk discounts (those live on each product). When you switch it OFF or the end time passes, all prices return to normal and every sale badge disappears on its own.</p><label class="mk-toggle"><input type="checkbox" name="flashSaleEnabled" data-flash-toggle ${s.flashSaleEnabled === 1 || s.flashSaleEnabled === true ? "checked" : ""} /> Store-Wide Flash Sale ON</label><div class="admin-grid"><label>Discount %<input name="flashSalePercent" type="number" min="0" max="90" step="1" value="${num(s.flashSalePercent)}" placeholder="e.g. 15" /></label><label>Starts (your local time)<input name="flashSaleStart" type="datetime-local" value="${localInputValue(s.flashSaleStart)}" /></label><label>Ends (your local time)<input name="flashSaleEnd" type="datetime-local" value="${localInputValue(s.flashSaleEnd)}" /></label><label>Banner text (optional)<input name="flashSaleBanner" type="text" maxlength="200" value="${esc(s.flashSaleBanner || "")}" placeholder="Flash Sale — 15% Off Everything!" /></label></div><p class="admin-note" id="mk-flash-note"></p><hr /><h4>Minimum order rule — Benin &amp; Togo deliveries</h4><label class="mk-toggle"><input type="checkbox" name="minimumOrderEnabled" ${s.minimumOrderEnabled === 0 || s.minimumOrderEnabled === false ? "" : "checked"} /> Minimum order requirement ON</label><div class="admin-grid"><label>Minimum order (CFA)<input name="minOrderCfa" type="number" min="0" step="50" value="${num(s.minOrderCfa === undefined || s.minOrderCfa === null ? 5000 : s.minOrderCfa)}" /></label></div><p class="admin-note">Deliveries to Benin &amp; Togo must reach this basket total. Type <strong>0</strong> to switch the rule OFF completely. The naira floor follows automatically from the live exchange rate (managed in <a href="/admin.html?tab=settings">Settings → Store settings</a>): <span id="mk-min-note"></span></p><hr /><label class="mk-toggle"><input type="checkbox" name="referralEnabled" ${s.referralEnabled ? "checked" : ""} /> Referral programme ON — qualifying orders get a shareable code</label><div class="admin-grid"><label>Minimum spend for a code (₦)<input name="minSpendNgn" type="number" min="0" value="${num(s.minSpendNgn)}" /></label><label>Friend's promo discount %<input name="buyerPercent" type="number" min="1" max="50" value="${num(s.buyerPercent)}" /></label><label>Referrer reward coupon % (max 10)<input name="referrerPercent" type="number" min="1" max="10" value="${num(s.referrerPercent)}" /></label><label>Orders needed for the reward<input name="milestone" type="number" min="1" max="100" value="${num(s.milestone)}" /></label></div><p class="admin-note" id="mk-cfa-note"></p><hr /><h4>Season Preset Vault</h4><p class="admin-note">One click dresses the <strong>home hero</strong>, the <strong>shop welcome plaque</strong> and the <strong>/deals header</strong> in the same season, and switching to <strong>Off</strong> strips every piece on the next page load — no rebuild, no countdown timer, nothing cached.</p><label>Season<select name="seasonalDecor" data-season-picker>${(window.JA_SEASON_PRESETS || [["off","Off (clean baseline)"],["christmas_new_year","Christmas & New Year"],["valentines","Valentine's Day"],["easter","Easter"],["mothers_day","Mother's Day"],["fathers_day","Father's Day"],["childrens_day","Children's Day"],["boyfriends_day","Boyfriend's Day / National Gifting"],["harmattan","Harmattan / Dry Season Edit"],["independence","Nigeria & Benin Independence"],["black_friday","Black Friday / Year-End Clearance"],["custom","Custom occasion"]]).map(([id, label]) => `<option value="${id}" ${s.seasonalDecor === id ? "selected" : ""}>${label}</option>`).join("")}</select></label><div class="admin-grid" data-season-custom ${s.seasonalDecor === "custom" ? "" : "hidden"}><label>Custom label<input name="seasonCustomLabel" maxlength="60" value="${esc((s.seasonalCustom || {}).label || "")}" placeholder="e.g. Cotonou Pop-Up Week" /></label><label>Accent trim<input name="seasonCustomAccent" type="color" value="${esc((s.seasonalCustom || {}).accent || "#D4AF6A")}" /></label><label>Decor image URL (optional)<input name="seasonCustomImage" maxlength="600" value="${esc((s.seasonalCustom || {}).image || "")}" placeholder="https://… or images/brand/…" /></label></div><p class="admin-note">Every season is drawn in the house material palette (pine, brushed brass, silk, champagne hairline) — never clip-art. A season can also be attached to a campaign in <a href="/admin.html?tab=deals">Deals &amp; Campaigns</a>.</p><p class="admin-note">NGN → CFA exchange rate: <strong>1 ₦ = ${num(s.cfaRate)} CFA</strong> — edit it in <a href="/admin.html?tab=settings">Settings → Store settings</a>, next to the bank details. It drives storefront prices, the minimum-order floor and FCFA supplier-cost conversion; each confirmed order locks in the rate that was live at confirmation.</p><button class="btn" type="submit">Save settings</button></form>`;
      const cfaNote = () => { const f = $("#mk-set-form"); const note = $("#mk-cfa-note"); if (!f || !note) return; const spend = Number(f.minSpendNgn.value) || 0; const rate = Number((mkGrowthSettings || {}).cfaRate) || 0; note.textContent = rate > 0 ? `CFA shoppers qualify from ${Math.round(spend * rate).toLocaleString()} CFA (₦${spend.toLocaleString()} × ${rate}).` : ""; };
      const minNote = () => { const f = $("#mk-set-form"); const note = $("#mk-min-note"); if (!f || !note) return; const minCfa = Number(f.minOrderCfa.value) || 0; const rate = Number((mkGrowthSettings || {}).cfaRate) || 0; note.textContent = minCfa <= 0 ? "the rule is OFF — any basket total is accepted." : rate > 0 ? `${Math.round(minCfa).toLocaleString()} CFA ≈ ₦${Math.round(minCfa / rate).toLocaleString()}.` : ""; };
      cfaNote(); minNote(); ["minSpendNgn"].forEach((n) => { const el = $("#mk-set-form") && $("#mk-set-form")[n]; if (el) el.addEventListener("input", cfaNote); });
      ["minOrderCfa"].forEach((n) => { const el = $("#mk-set-form") && $("#mk-set-form")[n]; if (el) el.addEventListener("input", minNote); });
      // ---- Store-Wide Flash Sale: a live summary under the controls ----
      const flashNote = () => {
        const f = $("#mk-set-form"); const note = $("#mk-flash-note"); if (!f || !note) return;
        const on = !!f.flashSaleEnabled?.checked;
        const pct = Math.max(0, Math.min(90, Math.round(Number(f.flashSalePercent?.value) || 0)));
        const start = dtValue(f.flashSaleStart?.value);
        const end = dtValue(f.flashSaleEnd?.value);
        const now = Date.now();
        let state;
        if (!on) state = "the sale is switched OFF — prices are normal.";
        else if (pct <= 0) state = "set a discount percentage above 0 to start the sale.";
        else if (start && now < start) state = `scheduled: ${pct}% off everything starts ${new Date(start).toLocaleString()}.`;
        else if (end && now >= end) state = `expired: the sale ended ${new Date(end).toLocaleString()} — prices are normal again.`;
        else state = `LIVE now: ${pct}% off everything${end ? " until " + new Date(end).toLocaleString() : ""}.`;
        note.textContent = state;
      };
      flashNote();
      ["flashSaleEnabled", "flashSalePercent", "flashSaleStart", "flashSaleEnd"].forEach((n) => {
        const el = $("#mk-set-form") && $("#mk-set-form")[n];
        if (el) { el.addEventListener("input", flashNote); el.addEventListener("change", flashNote); }
      });
      // The Season Preset Vault's custom fields are toggled by a document-level
      // listener installed once at boot (syncSeasonPickers), so a later growth
      // refresh that re-renders this form can never lose the binding.
      syncSeasonPickers();
      $("#mk-set-form").onsubmit = async (e) => {
        e.preventDefault(); const fd = new FormData(e.target);
        const pct = Math.max(0, Math.min(90, Math.round(Number(fd.get("flashSalePercent")) || 0)));
        const start = isoFromLocal(fd.get("flashSaleStart"));
        const end = isoFromLocal(fd.get("flashSaleEnd"));
        if (fd.get("flashSaleEnabled") && pct > 0 && start && end && end <= start) {
          JA.toast("The end time must be after the start time.");
          return;
        }
        const patch = {
          referralEnabled: e.target.referralEnabled.checked,
          promosEnabled: e.target.promosEnabled.checked,
          minimumOrderEnabled: e.target.minimumOrderEnabled.checked,
          minOrderCfa: Math.max(0, Math.round(Number(fd.get("minOrderCfa")) || 0)),
          minSpendNgn: Number(fd.get("minSpendNgn")),
          buyerPercent: Number(fd.get("buyerPercent")),
          referrerPercent: Number(fd.get("referrerPercent")),
          milestone: Number(fd.get("milestone")),
          // The store-wide Flash Sale. Independent of promosEnabled: it has
          // its own toggle and its own window.
          flashSaleEnabled: !!e.target.flashSaleEnabled.checked,
          flashSalePercent: pct,
          flashSaleStart: start,
          flashSaleEnd: end,
          flashSaleBanner: String(fd.get("flashSaleBanner") || "").trim(),
          // The Season Preset Vault: one id, plus the custom season's own
          // label / accent / decor image when "custom" is picked.
          seasonalDecor: String(fd.get("seasonalDecor") || "off").trim(),
          seasonalCustom: {
            label: String(fd.get("seasonCustomLabel") || "").trim(),
            accent: String(fd.get("seasonCustomAccent") || "#D4AF6A").trim(),
            image: String(fd.get("seasonCustomImage") || "").trim(),
          },
        };
        try {
          const saved = await api("api/admin/growth/settings", { method: "POST", json: patch });
          if (saved && saved.settings) marketingHydrateRotation(saved.settings);
          JA.success("Marketing settings saved.");
          fillMarketing();
        } catch (err) { JA.toast(err.message || "Could not save."); }
      };
    }
  } catch (e) {}
  try {
    const d = await api("api/admin/coupons"); const card = $("#mk-coupons-card");
    if (card) {
      const promosOff = mkGrowthSettings && (mkGrowthSettings.promosEnabled === 0 || mkGrowthSettings.promosEnabled === false);
      const rows = (d.coupons || []).map((c) => `<tr><td><strong>${esc(c.code)}</strong>${c.kind === "reward" ? ' <small>(auto reward)</small>' : ""}</td><td>${num(c.percent)}%</td><td>${num(c.uses)}${c.max_uses ? " / " + num(c.max_uses) : ""}</td><td>${c.expires_at ? esc(c.expires_at) : "—"}</td><td>${c.active ? "Active" : "Off"}</td><td class="mk-row-actions"><button type="button" class="btn btn-line" data-mk-cp-toggle="${esc(c.code)}" data-on="${c.active ? 1 : 0}">${c.active ? "Turn off" : "Turn on"}</button><button type="button" class="btn btn-line" data-mk-cp-del="${esc(c.code)}">Delete</button></td></tr>`).join("");
      card.innerHTML = `<h3 class="admin-h">Coupons</h3>${promosOff ? `<p class="admin-note"><strong>Promotions are currently OFF.</strong> Your coupons stay saved below, but customers cannot redeem any code until Promotions are switched back ON above.</p>` : ""}<form id="mk-cp-form" class="mk-inline-form"><input name="code" placeholder="Code (blank = auto)" maxlength="24" /><input name="percent" type="number" placeholder="%" min="1" max="90" required style="width:80px" /><input name="maxUses" type="number" placeholder="Max uses" min="1" style="width:110px" /><input name="expiresAt" type="date" title="Expiry date (optional)" /><input name="note" placeholder="Note (optional)" maxlength="200" /><button class="btn" type="submit">Create coupon</button></form>${rows ? `<table class="mk-table"><thead><tr><th>Code</th><th>%</th><th>Uses</th><th>Expires</th><th>State</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="empty">No coupons yet.</p>`}`;
      $("#mk-cp-form").onsubmit = async (e) => {
        e.preventDefault(); const fd = new FormData(e.target); const body = { code: fd.get("code"), percent: Number(fd.get("percent")), note: fd.get("note") }; if (fd.get("maxUses")) body.maxUses = Number(fd.get("maxUses")); if (fd.get("expiresAt")) body.expiresAt = fd.get("expiresAt") + " 23:59:59";
        try { const res = await api("api/admin/coupons", { method: "POST", json: body }); JA.success("Coupon created: " + res.code); fillMarketing(); } catch (err) { JA.toast(err.message || "Could not create the coupon."); }
      };
      card.querySelectorAll("[data-mk-cp-toggle]").forEach((b) => { b.onclick = async () => { try { await api("api/admin/coupons/" + encodeURIComponent(b.dataset.mkCpToggle), { method: "PATCH", json: { active: b.dataset.on !== "1" } }); JA.success("Coupon saved."); fillMarketing(); } catch (err) { JA.toast(err.message || "Could not update."); } }; });
      card.querySelectorAll("[data-mk-cp-del]").forEach((b) => { b.onclick = async () => { if (!confirm("Delete coupon " + b.dataset.mkCpDel + "?")) return; try { await api("api/admin/coupons/" + encodeURIComponent(b.dataset.mkCpDel), { method: "DELETE" }); JA.success("Coupon deleted."); fillMarketing(); } catch (err) { JA.toast(err.message || "Could not delete."); } }; });
    }
  } catch (e) {}
  try {
    const d = await api("api/admin/referrals"); const card = $("#mk-referrals-card");
    if (card) {
      const rows = (d.referrals || []).map((r) => `<tr>
        <td data-label="Code"><strong>${esc(r.code)}</strong></td>
        <td data-label="Customer">${esc(r.name || "")}<br /><small>${esc(r.email)}</small></td>
        <td data-label="Uses">${num(r.uses)}</td>
        <td data-label="Reward">${r.reward_issued ? "Rewarded — " + esc(r.reward_coupon || "") : "Not yet"}</td>
        <td data-label="Created"><small>${esc(r.created_at || "")}</small></td>
        <td data-label="Action" class="referrals-table-action"><button type="button" class="btn btn-line btn-danger" data-mk-ref-del="${esc(r.code)}">Delete</button></td>
      </tr>`).join("");
      card.innerHTML = `<h3 class="admin-h">Referral codes</h3><p class="admin-note">Delete a code to retire it — any reward coupon it already earned keeps working.</p>${rows ? `<table class="mk-table referrals-table"><thead><tr><th>Code</th><th>Customer</th><th>Uses</th><th>Reward</th><th>Created</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="empty">No referral codes yet.</p>`}`;
      card.querySelectorAll("[data-mk-ref-del]").forEach((b) => {
        b.onclick = async () => {
          if (!confirm("Delete referral code " + b.dataset.mkRefDel + "? It will no longer work for new orders.")) return;
          try { await api("api/admin/referrals/" + encodeURIComponent(b.dataset.mkRefDel), { method: "DELETE" }); JA.success("Referral code deleted."); fillMarketing(); }
          catch (err) { JA.toast(err.message || "Could not delete that referral code."); }
        };
      });
    }
  } catch (e) {}
  const bk = $("#mk-backup-now");
  if (bk && !bk.dataset.bound) {
    bk.dataset.bound = "1";
    bk.onclick = async () => {
      bk.disabled = true; bk.textContent = "Backing up…"; const out = $("#mk-backup-out");
      try { const res = await api("api/admin/backup", { method: "POST", json: {} }); if (out) { out.hidden = false; out.textContent = res.ok ? "Backup completed." : (res.error || res.note || "Backup finished with warnings."); } } catch (err) { if (out) { out.hidden = false; out.textContent = err.message || "Backup failed."; } }
      bk.disabled = false; bk.textContent = "Back up now";
    };
  }
}
function salesPanel() {
  // Owner request 2026-11-16: Today / This week / This month / This year are
  // the primary timeframe buttons. "All time" stays for the full history, and
  // the From / To boxes still narrow any of them to exact dates.
  const opts = [["today", "Today"], ["week", "This week"], ["month", "This month"],
                ["year", "This year"], ["all", "All time"]];
  const periods = [["week", "Weekly"], ["month", "Monthly"], ["year", "Yearly"]];
  return `
    <div class="an-top">
      <h3 class="admin-h" style="margin:0">Profit analytics · pushed batches</h3>
      <div class="an-range">
        <div class="sales-cur-switch" role="group" aria-label="Profit currency">
          <button type="button" class="an-rng${salesProfitCurrency === "NGN" ? " is-on" : ""}" data-sales-cur="NGN">₦ NGN</button>
          <button type="button" class="an-rng${salesProfitCurrency === "CFA" ? " is-on" : ""}" data-sales-cur="CFA">FCFA</button>
        </div>
        ${periods.map(([v, label]) => `<button type="button" class="an-rng${salesProfitPeriod === v ? " is-on" : ""}" data-sales-period="${v}">${label}</button>`).join("")}
        <a class="btn btn-line" href="/admin/accounting">Accounting queue</a>
        <a class="btn btn-line" href="/admin/accounting#import">📥 Import historical CSV</a>
      </div>
    </div>
    <p class="admin-note">Revenue, supplier cost, transport and net profit for the batches you pushed off the accounting desk, organised by batch name and date. Batch snapshots are immutable, so history stays exactly as it was the day you pushed it.</p>
    <div class="stats" id="sales-profit-kpis"><div class="stat"><span class="kicker">Loading</span><b>…</b></div></div>
    <div class="sales-balance-strip" id="sales-balance-strip"></div>
    <h3 class="admin-h">Pushed batches</h3><div id="sales-batches" class="empty">Loading…</div>
    <hr class="admin-sep" />
    <div class="an-top">
      <h3 class="admin-h" style="margin:0">Confirmed sales</h3>
      <div class="an-range">
        ${opts.map(([v, label]) => `<button type="button" class="an-rng${String(salesRange) === v ? " is-on" : ""}" data-sales-range="${v}" aria-pressed="${String(salesRange) === v}">${label}</button>`).join("")}
        <a class="an-rng" id="sales-csv" href="api/admin/sales.csv?days=30">Export CSV</a>
      </div>
    </div>
    <div class="adx-filter-bar sales-filters" aria-label="Filter sales"><input id="sales-search" type="search" placeholder="Search customer, order, product…" autocomplete="off" value="${esc(salesSearch)}" /><label>From <input id="sales-from" type="date" value="${esc(salesFrom)}" /></label><label>To <input id="sales-to" type="date" value="${esc(salesTo)}" /></label><button type="button" class="btn btn-line" id="sales-filter-clear">Clear</button></div>
    <p class="admin-note">Only confirmed orders count as sales. Pending orders are listed separately below. Today, This week, This month and This year are calendar windows (a week starts Monday, a month on the 1st); All time covers the full history, and the From / To boxes narrow any of them. Every card, the top products and the CSV export follow the window you pick.</p>
    <div class="stats" id="sales-kpis"><div class="stat"><span class="kicker">Loading</span><b>…</b></div></div>
    <p class="admin-note sales-cost-note" id="sales-cost-note" role="status" aria-live="polite"></p>
    <div class="sales-cost-fix" id="sales-cost-fix" hidden></div>
    <p class="admin-note" id="sales-pending">Loading…</p>
    <h3 class="admin-h">Top products</h3><div id="sales-top" class="empty">Loading…</div>`;
}
async function fillSales() {
  fillSalesInsights();
  const box = $("#sales-kpis");
  if (!box) return;
  let d = null;
  const params = new URLSearchParams();
  // Calendar windows go to the server as ?period=…; "all" and any legacy day
  // count keep the original ?days=… contract, so CSV links and bookmarks from
  // before this release still work unchanged.
  if (SALES_TIMEFRAMES.indexOf(String(salesRange)) >= 0) params.set("period", salesRange);
  else params.set("days", salesRange);
  if (salesSearch) params.set("q", salesSearch);
  if (salesFrom) params.set("from", salesFrom);
  if (salesTo) params.set("to", salesTo);
  try {
    const res = await timedFetch("api/admin/sales?" + params, { cache: "no-store" });
    if (res.ok) d = await res.json();
  } catch (e) { d = null; }
  if (!d || d.ok === false) {
    box.innerHTML = `<p class="empty">Could not load sales.</p>`;
    const staleFix = $("#sales-cost-fix");
    if (staleFix) { staleFix.hidden = true; staleFix.innerHTML = ""; }
    salesMissingCosts = [];
    return;
  }
  const rev = (d.revenueByCurrency || []).map((r) => JA.money(r.value, r.currency)).join(" · ") || "—";
  const avg = (d.averageByCurrency || []).length > 1
    ? (d.averageByCurrency || []).map((r) => JA.money(r.average, r.currency)).join(" · ")
    : ((d.averageByCurrency || [])[0] ? JA.money((d.averageByCurrency || [])[0].average, (d.averageByCurrency || [])[0].currency) : (d.averageOrderValue ? JA.money(d.averageOrderValue, ((d.revenueByCurrency || [])[0] || {}).currency || "NGN") : "—"));
  const rangeLab = (salesFrom || salesTo) ? "selected dates"
    : (d.periodLabel || (String(salesRange) === "all" ? "all time"
      : (d.period === "custom" ? "selected dates" : `last ${salesRange} days`)));
  // Net profit = selling price - cost price - delivery fee, per ledger
  // currency. Wallet-share rows (walk-in sales included) carry the same
  // accounting snapshot the ledger gets, so this figure matches the sheet.
  const profitChips = (d.profitByCurrency || [])
    .map((b) => JA.money(Number(b.netProfit) || 0, b.currency)).join(" · ") || "—";
  box.innerHTML = [
    ["Confirmed revenue", rev, rangeLab],
    ["Net profit", profitChips, "after cost + delivery"],
    ["Orders", d.orders || 0, "confirmed"],
    ["Average order value", avg, "confirmed"],
    ["Units", d.units || 0, "items sold"],
  ].map(([k, v, s]) => `<div class="stat"><span class="kicker">${esc(k)}</span><b>${esc(String(v))}</b>${s ? `<i>${esc(s)}</i>` : ""}</div>`).join("");
  // The missing-cost warning is a button, not a dead end: it opens the exact
  // orders right here with their product lines, so a supplier cost and the
  // delivery expense can be typed in without hunting through the catalogue.
  salesMissingCosts = Array.isArray(d.missingCostOrders) ? d.missingCostOrders : [];
  salesMissingCostsTruncated = Boolean(d.missingCostOrdersTruncated);
  const costNote = $("#sales-cost-note");
  if (costNote) {
    const missing = Number(d.ordersMissingCost) || 0;
    if (missing > 0) {
      costNote.innerHTML = `⚠ <strong>${missing} order${missing === 1 ? "" : "s"}</strong> in this period ${missing === 1 ? "has" : "have"} no cost price recorded, so ${missing === 1 ? "it is" : "they are"} counted in revenue but left out of net profit. `
        + `<button type="button" class="au-link-btn sales-cost-toggle" id="sales-cost-fix-toggle" aria-expanded="${salesCostFixOpen}" aria-controls="sales-cost-fix">${salesCostFixOpen ? "Hide the cost editor" : "Add their supplier cost here →"}</button>`;
    } else {
      costNote.textContent = "Every order in this period has a cost price, so net profit is complete.";
    }
  }
  renderSalesCostFix();
  const pend = $("#sales-pending");
  if (pend) {
    const n = d.pendingCount != null ? d.pendingCount : (d.pendingOrders || 0);
    pend.textContent = `${n} order${Number(n) === 1 ? "" : "s"} awaiting confirmation — not counted in sales.`;
  }
  const top = $("#sales-top");
  if (top) {
    const rows = d.topProducts || [];
    top.innerHTML = rows.length
      ? tableHTML(["Product", "Units", "Orders"], rows.map((p) => `<tr><td>${esc(p.name || p.id)}</td><td>${p.units || 0}</td><td>${p.orders || 0}</td></tr>`).join(""))
      : `<p class="empty">No confirmed sales in this period yet.</p>`;
  }
  document.querySelectorAll("[data-sales-range]").forEach((b) => {
    b.onclick = () => {
      salesRange = b.dataset.salesRange;
      document.querySelectorAll("[data-sales-range]").forEach((x) => x.classList.toggle("is-on", x === b));
      updateSalesCsv();
      fillSales();
    };
  });
  const search = $("#sales-search"); const from = $("#sales-from"); const to = $("#sales-to");
  const apply = () => { salesSearch = String(search?.value || "").trim(); salesFrom = String(from?.value || ""); salesTo = String(to?.value || ""); fillSales(); };
  if (search) search.oninput = (() => { let timer; return () => { clearTimeout(timer); timer = setTimeout(apply, 250); }; })();
  if (from) from.onchange = apply; if (to) to.onchange = apply;
  const salesFilterClear = $("#sales-filter-clear");
  if (salesFilterClear) salesFilterClear.onclick = () => { salesSearch = ""; salesFrom = ""; salesTo = ""; fillSales(); };
  bindSalesCostFix();
  updateSalesCsv();
}

/* --------------------------------------------------------- Sales quick fix
 * Owner request 2026-11-16: an order flagged as missing a cost price can be
 * opened and costed on the Sales tab itself. Each product line gets its own
 * supplier-cost box (the same line ids the accounting desk validates) plus the
 * delivery expense, saved through the accounting order PATCH, so the net
 * profit card updates the moment it lands. */
const SALES_TIMEFRAMES = ["today", "week", "month", "year"];

function renderSalesCostFix() {
  const box = $("#sales-cost-fix");
  if (!box) return;
  if (!salesCostFixOpen || !salesMissingCosts.length) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  box.hidden = false;
  box.innerHTML = `
    <div class="sales-cost-head">
      <strong>Add the missing cost price</strong>
      <span>Type the supplier cost for each product line and the delivery expense. The order's net profit updates as soon as you save.</span>
    </div>
    ${salesMissingCosts.map((order) => {
      const ccy = order.currency === "CFA" ? "FCFA" : "NGN";
      const locked = Boolean(order.archived);
      const lines = (order.lineItems || []).map((line, index) => `
        <label class="sales-cost-line">
          <span>${esc(String(line.qty || 1))}× ${esc(line.name || "Item")}${line.variant ? ` · ${esc(line.variant)}` : ""}</span>
          <input type="number" min="0" step="1" inputmode="numeric"
                 data-cost-line="${index}" data-line-id="${esc(line.lineId || "")}"
                 value="${Number(line.supplierCostNgn || 0)}"${locked ? " disabled" : ""}
                 aria-label="Supplier cost in Naira for ${esc(line.name || "item")}" />
          <small>₦ line total</small>
        </label>`).join("");
      return `
        <article class="sales-cost-order" data-cost-order="${esc(order.id)}">
          <header>
            <span><strong>${esc(order.id)}</strong> · ${esc(order.customer || "Customer")}</span>
            <small>${esc(order.date || "")} · ${esc(order.itemsSummary || "")} · sale ${esc(JA.money(Number(order.saleAmount || 0), order.currency))} ${order.currency === "CFA" ? "(cost entered in ₦, converted at the locked rate)" : ""}</small>
          </header>
          <div class="sales-cost-lines">
            ${lines}
            <label class="sales-cost-line">
              <span>Delivery expense</span>
              <input type="number" min="0" step="1" inputmode="numeric"
                     data-cost-delivery value="${Number(order.deliveryExpenseNgn || 0)}"${locked ? " disabled" : ""}
                     aria-label="Delivery expense in Naira for ${esc(order.customer || "customer")}" />
              <small>₦ transport</small>
            </label>
          </div>
          <div class="sales-cost-actions">
            ${locked
              ? `<small class="sales-cost-locked">This order is already inside a pushed Google Sheets batch, so its cost is locked. Cost it on the batch before pushing next time.</small>`
              : `<button type="button" class="btn" data-cost-save="${esc(order.id)}">Save cost</button>`}
            <span class="sales-cost-feedback" data-cost-feedback="${esc(order.id)}" role="status" aria-live="polite"></span>
          </div>
        </article>`;
    }).join("")}
    ${salesMissingCostsTruncated
      ? `<p class="admin-note">Showing the ${salesMissingCosts.length} most recent orders still missing a cost. Older ones can be costed on the <a href="/admin/accounting">accounting desk</a>.</p>`
      : ""}`;
}

function bindSalesCostFix() {
  const toggle = $("#sales-cost-fix-toggle");
  if (toggle) {
    toggle.onclick = () => {
      salesCostFixOpen = !salesCostFixOpen;
      fillSales();
    };
  }
  const box = $("#sales-cost-fix");
  if (!box) return;
  box.querySelectorAll("[data-cost-save]").forEach((button) => {
    button.onclick = () => saveSalesOrderCost(button.dataset.costSave);
  });
}

/** Save one flagged order's supplier costs + delivery expense, then refresh. */
async function saveSalesOrderCost(orderId) {
  const card = [...document.querySelectorAll("[data-cost-order]")]
    .find((node) => String(node.dataset.costOrder) === String(orderId));
  if (!card) return;
  const order = salesMissingCosts.find((row) => String(row.id) === String(orderId));
  if (!order) return;
  const lines = [...card.querySelectorAll("[data-cost-line]")].map((input) => {
    const index = Number(input.dataset.costLine || 0);
    const base = (order.lineItems || [])[index] || {};
    const raw = String(input.value || "").trim();
    return {
      lineId: input.dataset.lineId || base.lineId,
      supplierCostNgn: raw === "" ? Number(base.supplierCostNgn || 0) : Math.max(0, Math.round(Number(raw) || 0)),
    };
  });
  const delivery = card.querySelector("[data-cost-delivery]");
  const body = { lineItems: lines };
  if (delivery) body.deliveryExpense = Math.max(0, Math.round(Number(delivery.value || 0)));
  const feedback = [...card.querySelectorAll("[data-cost-feedback]")]
    .find((node) => String(node.dataset.costFeedback) === String(orderId));
  const button = card.querySelector("[data-cost-save]");
  if (button) { button.disabled = true; button.textContent = "Saving…"; }
  try {
    const result = await window.JA_NET.api(
      "api/admin/accounting/orders/" + encodeURIComponent(orderId),
      { method: "PATCH", json: body });
    if (result && result.ok === false) throw new Error(result.error || "Could not save the cost.");
    JA.success(`Supplier cost saved for ${orderId}. Net profit updated.`);
    fillSales();
  } catch (err) {
    if (feedback) feedback.textContent = err.message || "Could not save the cost.";
    if (button) { button.disabled = false; button.textContent = "Save cost"; }
    JA.toast(err.message || "Could not save the cost.");
  }
}

/** Save one batch's Batch Transportation Fee from the Sales table.
 *  Blank clears it and the batch falls back to its per-order transport fees. */
async function saveBatchTransportFee(batchId, rawValue) {
  await saveBatchLedgerField(batchId, "batchTransportFee", rawValue, "Batch transportation fee saved.");
}

/**
 * Edit one archived batch in place: its transport fee, a second itemised cost
 * ("other costs" — customs, packaging, the buying trip), or a hand-set net
 * profit that overrides the calculator. Blank clears the field, and a cleared
 * net profit hands the number back to the arithmetic.
 */
async function saveBatchLedgerField(batchId, field, rawValue, okMessage) {
  const value = String(rawValue ?? "").trim();
  const labels = {
    batchTransportFee: "transport fee",
    customCost: "custom cost",
    netProfitOverride: "net profit override",
  };
  const name = labels[field] || field;
  try {
    const d = await window.JA_NET.api("api/admin/accounting/batches/" + encodeURIComponent(batchId), {
      method: "PUT",
      json: { [field]: value === "" ? null : Number(value) },
    });
    if (d && d.ok === false) throw new Error(d.error || `Could not save the ${name}.`);
    JA.success(value === "" && field === "netProfitOverride"
      ? "Net profit reset to the calculated figure."
      : (okMessage || `${name[0].toUpperCase()}${name.slice(1)} saved.`));
    if (typeof fillSalesInsights === "function") fillSalesInsights();
  } catch (err) {
    JA.toast(err.message || `Could not save the ${name}.`);
    if (typeof fillSalesInsights === "function") fillSalesInsights();
  }
}

function updateSalesCsv() {
  const link = $("#sales-csv"); if (!link) return;
  const p = new URLSearchParams();
  if (SALES_TIMEFRAMES.indexOf(String(salesRange)) >= 0) p.set("period", salesRange);
  else p.set("days", salesRange);
  if (salesSearch) p.set("q", salesSearch);
  if (salesFrom) p.set("from", salesFrom);
  if (salesTo) p.set("to", salesTo);
  link.href = "api/admin/sales.csv?" + p;
}

/* ------------------------------------------------------------------ *
 * Sales / History page: profit analytics over PUSHED accounting batches
 * (owner request 2026-10-07 — moved off the accounting desk so staging and
 * history stay cleanly separated). Reads /api/admin/sales/insights, which
 * computes everything from the immutable batch snapshots.
 * ------------------------------------------------------------------ */
async function fillSalesInsights() {
  const kpis = $("#sales-profit-kpis");
  if (!kpis) return;
  const params = new URLSearchParams({ currency: salesProfitCurrency, period: salesProfitPeriod });
  let d = null;
  try {
    const res = await timedFetch("api/admin/sales/insights?" + params, { cache: "no-store" });
    if (res.ok) d = await res.json();
  } catch (e) { d = null; }
  if (!d || d.ok === false) {
    kpis.innerHTML = `<p class="empty">Could not load profit analytics.</p>`;
    const batches = $("#sales-batches"); if (batches) batches.innerHTML = `<p class="empty">Could not load pushed batches.</p>`;
    return;
  }
  const s = d.summary || {};
  const cur = s.currency || salesProfitCurrency;
  const money = (v) => JA.money(Number(v || 0), cur);
  const coverage = s.periodStart && s.periodEnd ? `${s.periodStart} – ${s.periodEnd}` : "current period";
  kpis.innerHTML = [
    ["Revenue", money(s.revenue), "pushed batch sales"],
    ["Supplier cost", money(s.supplierCosts), "order costs + unlinked purchases"],
    ["Transport & charges", money(s.transport), "delivery + bank fees"],
    ["Net profit", money(s.netProfit), `${s.batchCount || 0} batch${Number(s.batchCount) === 1 ? "" : "es"} · ${s.orderCount || 0} orders`],
  ].map(([k, v, note], i) => `<div class="stat${i === 3 ? " sales-profit-card" : ""}"><span class="kicker">${esc(k)} · ${esc(coverage)}</span><b>${esc(String(v))}</b><i>${esc(note)}</i></div>`).join("");

  const strip = $("#sales-balance-strip");
  if (strip) {
    const b = (d.balances || {})[cur] || {};
    strip.innerHTML = `<span><strong>Live ${cur === "CFA" ? "FCFA" : "NGN"} bank balance: ${esc(money(b.balance))}</strong> — starting profit / opening balance ${esc(money(b.startingBalance))} + batch net profit ${esc(money(b.salesNetProfit))} − expenses ${esc(money(b.manualExpenses))} − charges ${esc(money(b.bankCharges))}. Set the opening balance on the <a href="/admin/accounting">accounting desk</a>.</span>`;
  }

  const box = $("#sales-batches");
  if (box) {
    const rows = d.batches || [];
    box.innerHTML = rows.length
      ? tableHTML(["Batch", "Pushed", "Orders", "Revenue", "Discounts", "Supplier", "Transport", "Other costs", "Fee", "Net profit", "Sheet"],
          rows.map((b) => `<tr>
            <td><strong>${esc(b.name || b.id)}</strong><br /><small class="muted">${esc(b.currency)}${b.exchangeRate ? ` · rate ${Number(b.exchangeRate)}` : ""}</small></td>
            <td>${esc(String(b.pushedAt || "").slice(0, 10))}</td>
            <td>${Number(b.orderCount || 0)}</td>
            <td>${esc(JA.money(Number(b.revenue || 0), b.currency))}</td>
            <td>${b.discounts ? esc(JA.money(Number(b.discounts), b.currency)) : "—"}</td>
            <td>${esc(JA.money(Number(b.supplierCosts || 0), b.currency))}</td>
            <td>
              <input type="number" min="0" step="1" inputmode="numeric" class="sales-batch-transport"
                     data-batch-transport="${esc(b.id)}"
                     value="${b.batchTransportFee === null || b.batchTransportFee === undefined ? "" : Number(b.batchTransportFee)}"
                     placeholder="${Number(b.perOrderTransport || 0)}" title="Batch transportation fee — blank uses the per-order fees (${esc(JA.money(Number(b.perOrderTransport || 0), b.currency))})" />
              <br /><small class="muted">${b.transportSource === "batch" ? "single batch cost" : "per-order fees"}</small>
            </td>
            <td>
              <input type="number" min="0" step="1" inputmode="numeric" class="sales-batch-transport"
                     data-batch-cost="${esc(b.id)}"
                     value="${b.customCost === null || b.customCost === undefined ? "" : Number(b.customCost)}"
                     placeholder="0" title="Other costs for this batch — customs, packaging, a buying trip. Subtracted from net profit in ${esc(b.currency)}." />
            </td>
            <td>${esc(JA.money(Number(b.transferFee || 0), b.currency))}</td>
            <td><strong>${esc(JA.money(Number(b.netProfit || 0), b.currency))}</strong>
              <input type="number" step="1" inputmode="numeric" class="sales-batch-transport"
                     data-batch-net="${esc(b.id)}"
                     value="${b.netProfitOverride === null || b.netProfitOverride === undefined ? "" : Number(b.netProfitOverride)}"
                     placeholder="auto" title="Your own net profit for this batch. Blank = use the calculated figure." />
              <br /><small class="muted">${b.profitSource === "manual" ? "your figure" : "calculated"}</small>
            </td>
            <td>${b.sheet && b.sheet.url ? `<a href="${esc(b.sheet.url)}" target="_blank" rel="noopener">↗ ${esc(b.sheet.tab || "open")}</a>` : "—"}</td>
          </tr>`).join(""))
      : `<p class="empty">No batches pushed in this period yet. Push confirmed orders off the <a href="/admin/accounting">accounting queue</a> and their profit summary appears here.</p>`;
  }
  box?.querySelectorAll("[data-batch-transport]").forEach((input) => {
    input.onchange = () => saveBatchTransportFee(input.dataset.batchTransport, input.value);
  });
  // The two other editable batch figures, saved the same way (one PUT per
  // field, so editing a cost never rewrites the transport fee and vice versa).
  box?.querySelectorAll("[data-batch-cost]").forEach((input) => {
    input.onchange = () => saveBatchLedgerField(input.dataset.batchCost, "customCost", input.value, "Batch cost saved.");
  });
  box?.querySelectorAll("[data-batch-net]").forEach((input) => {
    input.onchange = () => saveBatchLedgerField(input.dataset.batchNet, "netProfitOverride", input.value, "Net profit overridden.");
  });
  document.querySelectorAll("[data-sales-cur]").forEach((b) => {
    b.onclick = () => {
      salesProfitCurrency = b.dataset.salesCur;
      document.querySelectorAll("[data-sales-cur]").forEach((x) => x.classList.toggle("is-on", x === b));
      fillSalesInsights();
    };
  });
  document.querySelectorAll("[data-sales-period]").forEach((b) => {
    b.onclick = () => {
      salesProfitPeriod = b.dataset.salesPeriod;
      document.querySelectorAll("[data-sales-period]").forEach((x) => x.classList.toggle("is-on", x === b));
      fillSalesInsights();
    };
  });
}
const TAB_TITLES = { home: "Home", analytics: "Traffic", deals: "Deals", products: "Products", orders: "Orders", sales: "Batch sales", money: "Money", marketing: "Marketing", supplierAlerts: "Supplier Stock Alerts", categories: "Categories", delivery: "Delivery", settings: "Settings", account: "Account", };
// The pinned bottom dock carries the five sections the shop runs on (owner
// directive 2026-12-27): Home, Orders, Products, Money, More. Home answers
// today's sales/profit/new orders/to deliver; Money answers sales − supplier
// cost − expenses per currency. Everything else — the old dashboard traffic
// charts, deals, marketing, supplier alerts, categories, delivery, settings,
// account and the retired batch ledger — stays one tap away behind "More", so
// no admin capability is lost.
const ADMIN_DOCK_TABS = ["home", "orders", "products", "money"];
const ADMIN_MORE_TABS = ["deals", "sales", "marketing", "supplierAlerts", "categories", "delivery", "analytics", "settings", "account"];
const ADX_ICONS = {
  analytics: `<svg viewBox="0 0 24 24"><path d="M4 19V9h3v10H4zm6.5 0V5h3v14h-3zm6.5 0v-7h3v7h-3z"/></svg>`,
  products: `<svg viewBox="0 0 24 24"><path d="M4 8l8-4 8 4v9l-8 4-8-4V8zm8 4l8-4M12 12v9M12 12L4 8" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`,
  orders: `<svg viewBox="0 0 24 24"><path d="M5 4h14v16l-2.3-1.5L14.4 20l-2.4-1.5L9.6 20l-2.3-1.5L5 20V4zm3 5h8M8 12.5h8" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`,
  sales: `<svg viewBox="0 0 24 24"><path d="M4 20V10m5.5 10V4m5.5 16v-8m5 8V7" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`,
  marketing: `<svg viewBox="0 0 24 24"><path d="M3 11l12-5v12L3 13v-2zm12-1.5L20 6v12l-5-3.5M7 14v5h3v-4" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`,
  categories: `<svg viewBox="0 0 24 24"><path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`,
  delivery: `<svg viewBox="0 0 24 24"><path d="M3 7h11v9H3zM14 10h4l3 3v3h-7z" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="7" cy="18" r="1.8" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="17.5" cy="18" r="1.8" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`,
  settings: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6l2.1 2.1m0-12.8l-2.1 2.1M7.7 16.3l-2.1 2.1" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`,
  account: `<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.4" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M4.5 20c1.4-3.6 4.2-5.4 7.5-5.4s6.1 1.8 7.5 5.4" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`,
  accounting: `<svg viewBox="0 0 24 24"><path d="M4 19.5h16M6.5 16V9.5h3V16m2.5 0V5h3v11m2.5 0v-4.5h3V16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  deals: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.9 12.7 11 5.6A2 2 0 0 1 12.4 5H18a2 2 0 0 1 2 2v5.6a2 2 0 0 1-.6 1.4l-7.1 7.1a2 2 0 0 1-2.8 0l-5.6-5.6a2 2 0 0 1 0-2.8Z"/><circle cx="15.6" cy="8.4" r="1.15"/><path d="M8.6 15.4l3.4-3.4"/></svg>`,
  home: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.6 10.4 12 3.8l8.4 6.6V20a.8.8 0 0 1-.8.8h-4.4v-6.2H8.8v6.2H4.4a.8.8 0 0 1-.8-.8z"/></svg>`,
  money: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6.2" width="18" height="11.6" rx="2.2"/><circle cx="12" cy="12" r="2.6"/><path d="M6.2 9.4v.01M17.8 14.6v.01"/></svg>`,
  more: `<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.9" fill="currentColor" stroke="none"/></svg>`,
};

// The site_settings columns that carry checkout payment details. Kept in one
// list so the form, the POST payload and the server-confirmed repaint can
// never drift apart.
const PAYMENT_FIELDS = [
  "naira_payment_bank", "naira_payment_name", "naira_payment_account",
  "naira_payment_instructions",
  "cfa_payment_provider", "cfa_payment_name", "cfa_payment_account",
  "cfa_payment_instructions",
  "togo_payment_provider", "togo_payment_name", "togo_payment_account",
  "togo_payment_instructions",
];

// The row the server last confirmed (GET /api/site, or the answer to a save).
// The Settings form only ever sends:
//   * fields whose value the admin actually changed, and
//   * `_clear: [...]` for a field that HAD a value here and was emptied.
// An empty input that was never loaded (slow fetch, a cached bundle from
// before a deploy, a tab left open) is therefore never sent, and can no
// longer blank the bank details it could not display. That failure is what
// made an account number "disappear again" after an unrelated save.
let loadedSiteRow = null;
function loadedSiteValue(site, key) {
  if (!site) return null;
  if (site[key] !== undefined && site[key] !== null) return String(site[key]).trim();
  // Legacy front-end aliases /api/site serves alongside the canonical
  // Supabase columns. (banner_from / banner_to are retired: the delivery
  // window date pickers are gone and nothing maps them any more.)
  const alias = { shipping_note: "shippingNote", conv_banner: "convBanner",
                  conv_banner_fr: "convBannerFr", conv_bold: "convBold" }[key];
  if (alias && site[alias] !== undefined && site[alias] !== null) {
    return String(site[alias]).trim();
  }
  return null;
}
function siteFieldPatch(candidate, site) {
  const payload = {};
  const clear = [];
  Object.keys(candidate).forEach((key) => {
    const before = loadedSiteValue(site, key);
    const now = String(candidate[key] == null ? "" : candidate[key]).trim();
    if (before === null) {           // nothing loaded: only ever add a value
      if (now) payload[key] = now;
      return;
    }
    if (now === before) return;      // untouched by the admin
    if (!now) { clear.push(key); return; }
    payload[key] = now;
  });
  if (clear.length) payload._clear = clear;
  return payload;
}

function setOrderBadge(count) {
  const n = Math.max(0, Number(count) || 0);
  orderAttentionCount = n;
  document.querySelectorAll("[data-orders-badge]").forEach((badge) => {
    badge.textContent = n;
    badge.hidden = n === 0;
  });
}
function paintDesk(tab = "home") {
  const pending = orderAttentionCount;
  const supplierUnread = Math.max(0, Number(supplierAlertCounts.unread) || 0);
  const navBtn = (id, badge) => `<button type="button" data-tab="${id}" class="adx-nav-btn ${tab === id ? "is-on" : ""}">${ADX_ICONS[id]}<span>${TAB_TITLES[id]}</span>${id === "orders" ? `<em class="adx-badge" data-orders-badge${badge ? "" : " hidden"}>${badge || 0}</em>` : id === "supplierAlerts" ? `<em class="adx-badge is-supplier" data-supplier-alert-badge${supplierUnread ? "" : " hidden"}>${supplierUnread}</em>` : ""}</button>`;
  $("#admin-root").innerHTML = `
    <div class="adx">
      <aside class="adx-side">
        <div class="adx-brand"><img src="images/brand/logo.jpg?v=274" alt="" /><div><strong>Jaura Store</strong><span>Store manager</span></div></div>
        <nav class="adx-nav">${navBtn("home")}${navBtn("orders", pending || "")}${navBtn("products")}${navBtn("money")}${navBtn("deals")}${navBtn("sales")}${navBtn("marketing")}${navBtn("supplierAlerts")}${navBtn("categories")}${navBtn("delivery")}${navBtn("analytics")}${navBtn("settings")}${navBtn("account")}<a class="adx-nav-btn" href="/admin/accounting">${ADX_ICONS.accounting}<span>Accounting</span></a></nav>
        <div class="adx-side-foot"><a class="adx-nav-btn" href="index.html"><svg viewBox="0 0 24 24"><path d="M14 5h5v5M19 5l-8 8M9 5H5v14h14v-4" fill="none" stroke="currentColor" stroke-width="1.6"/></svg><span>View store</span></a><button type="button" class="adx-nav-btn" id="logout"><svg viewBox="0 0 24 24"><path d="M9 5H5v14h4M13 8l4 4-4 4M17 12H8" fill="none" stroke="currentColor" stroke-width="1.6"/></svg><span>Sign out</span></button></div>
      </aside>
      <main class="adx-main">
        <header class="adx-head"><h1>${TAB_TITLES[tab] || "Home"}</h1><div class="adx-head-actions"><a class="btn btn-line" href="index.html">View store</a><button type="button" class="btn btn-line" id="logout-m">Sign out</button></div></header>
        <section class="panel ${tab === "home" ? "is-on" : ""}" id="panel-home">${tab === "home" ? homePanel() : ""}</section>
        <section class="panel ${tab === "money" ? "is-on" : ""}" id="panel-money">${tab === "money" ? moneyPanel() : ""}</section>
        <section class="panel ${tab === "analytics" ? "is-on" : ""}" id="panel-analytics">${tab === "analytics" ? analyticsPanel() : ""}</section>
        <section class="panel ${tab === "deals" ? "is-on" : ""}" id="panel-deals">${tab === "deals" ? dealsPanel() : ""}</section>
        <section class="panel ${tab === "products" ? "is-on" : ""}" id="panel-products">${tab !== "products" ? "" : editingId === "new" ? `<div id="form-slot">${productForm()}</div>` : (editingId ? `<div id="form-slot">${productForm(JA.product(editingId) || {})}</div>` : productsTable())}</section>
        <section class="panel ${tab === "orders" ? "is-on" : ""}" id="panel-orders">${tab === "orders" ? ordersPanel() : ""}</section>
        <section class="panel ${tab === "sales" ? "is-on" : ""}" id="panel-sales">${tab === "sales" ? salesPanel() : ""}</section>
        <section class="panel ${tab === "marketing" ? "is-on" : ""}" id="panel-marketing">${tab === "marketing" ? marketingPanel() : ""}</section>
        <section class="panel ${tab === "supplierAlerts" ? "is-on" : ""}" id="panel-supplierAlerts">${tab === "supplierAlerts" ? supplierAlertsPanel() : ""}</section>
        <section class="panel ${tab === "categories" ? "is-on" : ""}" id="panel-categories">${tab === "categories" ? categoryManager() : ""}</section>
        <section class="panel ${tab === "delivery" ? "is-on" : ""}" id="panel-delivery">${tab === "delivery" ? deliveryDesk() : ""}</section>
        <section class="panel ${tab === "settings" ? "is-on" : ""}" id="panel-settings">${tab === "settings" ? settingsForm() : ""}</section>
        <section class="panel ${tab === "account" ? "is-on" : ""}" id="panel-account">${tab === "account" ? accountPanel() : ""}</section>
      </main>
    </div>
    <nav class="admin-app-nav" aria-label="Admin sections">
      <button type="button" data-tab="home" class="${tab === "home" ? "is-on" : ""}">${ADX_ICONS.home}<span>Home</span></button>
      <button type="button" data-tab="orders" class="${tab === "orders" ? "is-on" : ""}">${ADX_ICONS.orders}<span>Orders</span><em class="adx-badge" data-orders-badge${pending ? "" : " hidden"}>${pending || 0}</em></button>
      <button type="button" data-tab="products" class="${tab === "products" ? "is-on" : ""}">${ADX_ICONS.products}<span>Products</span></button>
      <button type="button" data-tab="money" class="${tab === "money" ? "is-on" : ""}">${ADX_ICONS.money}<span>Money</span></button>
      <button type="button" data-admin-more aria-expanded="false" aria-controls="admin-more-sheet" class="${ADMIN_MORE_TABS.indexOf(tab) >= 0 ? "is-on" : ""}">${ADX_ICONS.more}<span>More</span></button>
    </nav>
    <div class="admin-more-sheet" id="admin-more-sheet" role="group" aria-label="More sections" hidden>
      <button type="button" data-tab="deals" class="${tab === "deals" ? "is-on" : ""}">${ADX_ICONS.deals}<span>Deals</span></button>
      <button type="button" data-tab="sales" class="${tab === "sales" ? "is-on" : ""}">${ADX_ICONS.sales}<span>Batch sales</span></button>
      <button type="button" data-tab="marketing" class="${tab === "marketing" ? "is-on" : ""}">${ADX_ICONS.marketing}<span>Marketing</span></button>
      <button type="button" data-tab="analytics" class="${tab === "analytics" ? "is-on" : ""}">${ADX_ICONS.analytics}<span>Traffic</span></button>
      <button type="button" data-tab="supplierAlerts" class="${tab === "supplierAlerts" ? "is-on" : ""}">${ADX_ICONS.marketing}<span>Supplier Alerts</span><em class="adx-badge is-supplier" data-supplier-alert-badge${supplierUnread ? "" : " hidden"}>${supplierUnread}</em></button>
      <button type="button" data-tab="categories" class="${tab === "categories" ? "is-on" : ""}">${ADX_ICONS.categories}<span>Categories</span></button>
      <button type="button" data-tab="delivery" class="${tab === "delivery" ? "is-on" : ""}">${ADX_ICONS.delivery}<span>Delivery</span></button>
      <button type="button" data-tab="settings" class="${tab === "settings" ? "is-on" : ""}">${ADX_ICONS.settings}<span>Settings</span></button>
      <button type="button" data-tab="account" class="${tab === "account" ? "is-on" : ""}">${ADX_ICONS.account}<span>Account</span></button>
      <a class="admin-more-link" href="/admin/accounting">${ADX_ICONS.accounting}<span>Accounting</span></a>
    </div>`;
  const signOut = async () => { await JA.logoutAdmin(); paintLogin("Signed out."); };
  const logout = $("#logout"); if (logout) logout.onclick = signOut;
  const logoutM = $("#logout-m"); if (logoutM) logoutM.onclick = signOut;
  document.querySelectorAll("[data-tab]").forEach((b) => { b.onclick = () => paintDesk(b.dataset.tab); });
  // "More" opens the secondary-sections sheet that sits just above the dock.
  // paintDesk() re-renders the sheet hidden, so tapping any section (or
  // anywhere outside) closes it again.
  const moreBtn = document.querySelector("[data-admin-more]");
  const moreSheet = document.getElementById("admin-more-sheet");
  if (moreBtn && moreSheet) {
    moreBtn.onclick = (ev) => {
      ev.stopPropagation();
      const opening = moreSheet.hidden;
      moreSheet.hidden = !opening;
      moreBtn.setAttribute("aria-expanded", opening ? "true" : "false");
    };
  }
  if (tab === "home") { fillHome(); startDashTimer(); }
  if (tab === "money") { fillMoney(moneyPeriod); }
  document.querySelectorAll("[data-open-add-order]").forEach((b) => { b.onclick = openAddOrder; });
  document.querySelectorAll("[data-open-add-expense]").forEach((b) => { b.onclick = () => openAddExpense(); });
  document.querySelectorAll("[data-money-period]").forEach((b) => {
    b.onclick = () => {
      moneyPeriod = b.dataset.moneyPeriod;
      document.querySelectorAll("[data-money-period]").forEach((chip) => {
        chip.classList.toggle("is-on", chip.dataset.moneyPeriod === moneyPeriod);
      });
      const body = $("#money-body");
      if (body) body.innerHTML = `<p class="empty">Adding up…</p>`;
      fillMoney(moneyPeriod);
    };
  });
  if (tab === "analytics") { fillAnalytics(); startDashTimer(); }
  if (tab === "deals") { fillDeals(); }
  if (tab === "orders") { proofPage = 1; crashPage = 1; fillOrders(); fillProofs(); fillCrashReports(); refreshMailStatus(); const mt = $("#mail-test"); if (mt) mt.onclick = sendTestEmail; const cc = $("#crash-clear-all"); if (cc) cc.onclick = clearAllCrashReports; }
  if (tab === "sales") fillSales();
  if (tab === "supplierAlerts") { fillSupplierAlerts(); fillSupplierChangeAlerts(); }
  if (tab === "marketing") { fillMarketing(); bindBroadcastFeed(); }
  if (tab === "account") bindAccount();
  if (tab === "settings") {
    bindHeroVideo(); bindHomepageFeatured(); bindBanner(); bindWelcome(); bindCustomerCare(); bindSocialLinks(); bindSiteBranding(); bindExchangeRate();
    const statusToggle = $("#store-active-toggle");
    if (statusToggle) statusToggle.addEventListener("change", async () => {
      const wanted = statusToggle.checked; statusToggle.disabled = true;
      const label = $("#store-active-label"), err = $("#store-active-error");
      try { const saved = await saveSiteConfig({ store_active: wanted }); if (!saved || saved.ok === false) throw new Error((saved && saved.error) || "Could not update store status.");
        if (label) label.textContent = `Store Status: ${wanted ? "ONLINE 🟢" : "PAUSED 🔴"}`;
        if (err) err.hidden = true; window.dispatchEvent(new CustomEvent("ja:store-status", { detail: { active: wanted } })); JA.success("Store status updated.");
      } catch (e) { statusToggle.checked = !wanted; if (err) { err.textContent = e.message; err.hidden = false; } }
      statusToggle.disabled = false;
    });
  }
  if (tab === "delivery") {
    bindDeliveryPage();
    // Zones render from dzCache, so bind first and repaint the card list
    // once the server list arrives - no full repaint, which would drop the
    // admin out of a half-filled zone form.
    bindDeliveryZones();
    loadDeliveryZones().then(() => paintZoneTable()).catch(() => {});
  }

  const form = $("#prod-form");
  const existing = editingId && editingId !== "new" ? JA.product(editingId) : null;
  if (form) {
    form.addEventListener("submit", (e) => handleProductSubmit(e, existing));
    form.dataset.submitBound = "1";
    // Remember WHICH fields this admin actually touched. Without it the
    // server cannot tell "never opened this box" from "deliberately set it
    // back to what it already was", and guessing wrong there silently throws
    // away a real edit. Delegated so it also covers the option rows, variant
    // rows and gallery strip, which are re-rendered as the admin types.
    form.addEventListener("input", (e) => trackEditedField(e.target), true);
    form.addEventListener("change", (e) => trackEditedField(e.target), true);
    // "Permanently delete this product" inside the editor: clear the
    // Tombstone FIRST so a failed delete is never reported as done.
    $(".au-del-prod", form)?.addEventListener("click", async () => {
      const pid = String(editingId || "");
      if (!pid || pid === "new" || !confirm("Permanently delete this product? Its record and any unshared photos will be destroyed for good. It will not go to Trash and cannot be restored. Use Hide/Show if you only want to change its visibility temporarily.")) return;
      const res = await JA.removeProduct(pid);
      if (!res || res.ok === false) {
        JA.toast((res && res.error) || "Could not permanently delete the product. No changes were made.");
        return;
      }
      JA.toast(res.queued
        ? "Permanently deleted — photos are purged in the background."
        : "Permanently deleted.");
      restoreProductsReturn();
    });
  }
  $("#cancel-edit")?.addEventListener("click", () => { restoreProductsReturn(); });
  $("#add-product")?.addEventListener("click", () => { rememberProductsReturn(); editingId = "new"; paintDesk("products"); });
  $("#open-trash")?.addEventListener("click", () => { toggleTrashDrawer(); });
  $("#sync-products-now")?.addEventListener("click", () => { void autoSyncAdminPending(false); });
  bindMedia(); bindOptions(); bindCategories(); bindCfaPreview(); bindNotePrompt(); bindBulkPreview();

  if (tab === "products" && !editingId) {
    renderProdGrid(); bindProdGridEvents();
    refreshTrashCount();
  }

  $("#prod-search")?.addEventListener("input", applyProductFilter);
  $("#prod-cat")?.addEventListener("change", applyProductFilter);
  // Newest / Oldest. A re-sort never repaints the whole desk: the filters, the
  // tab and the ticked products all have to survive it.
  $("#prod-sort")?.addEventListener("change", applyProductFilter);
  if (dashCat && tab === "products" && !editingId) {
    const sel = document.getElementById("prod-cat");
    if (sel) sel.value = dashCat;
  }
  $("#back-all-products")?.addEventListener("click", () => { dashCat = ""; prodCatSel = ""; prodSearchQ = ""; prodPage = 1; prodStock = "all"; paintDesk("products"); });

  $("#set-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const btn = $("#set-form-save");
    const errBox = $("#set-form-error");
    if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }
    if (errBox) { errBox.hidden = true; errBox.textContent = ""; }
    // EXACT canonical fields; the server validates referral 0-100 and writes
    // the row into Supabase site_settings (id=1).
    //
    // Only what the admin changed is sent, and an emptied field is sent as a
    // `_clear` instruction - never as a bare "". A form that has not loaded
    // the live row must not be able to blank the payment details it is not
    // showing (the bug behind "the bank details disappeared again").
    const candidate = {
      bank_name: String(fd.get("bank_name") || "").trim(),
      account_number: String(fd.get("account_number") || "").trim(),
      account_name: String(fd.get("account_name") || "").trim(),
      referral_commission_percentage: String(fd.get("referral_commission_percentage") || "0").trim(),
      // hero_banner_title / hero_banner_subtitle / contact_email /
      // contact_phone / site_logo_url are RETIRED from the Settings form
      // (nothing on the storefront ever read them). The submit handler
      // deliberately does not send them, so a stale stored value is
      // preserved rather than wiped. fillSiteForm still carries the
      // columns for the same reason.
    };
    PAYMENT_FIELDS.forEach((k) => { candidate[k] = String(fd.get(k) || "").trim(); });
    const payload = siteFieldPatch(candidate, loadedSiteRow);
    // include logo/banner if already uploaded (legacy aliases still map to
    // the same Supabase columns)
    const logoUrl = e.target.dataset.logoUrl || "";
    const shopBannerUrl = e.target.dataset.shopBannerUrl || "";
    if (logoUrl) payload.logoUrl = logoUrl;
    if (shopBannerUrl) payload.shopBannerUrl = shopBannerUrl;
    if (!Object.keys(payload).length) {
      // Nothing changed: re-read instead of writing an identical row (and
      // never write the empty fields the form happened to be showing).
      try {
        const r = await timedFetch("api/site", { cache: "no-store" }, 5000);
        const d = r.ok ? await r.json() : null;
        if (d && d.site) fillSiteForm(d.site);
      } catch (err) {}
      if (btn) { btn.disabled = false; btn.textContent = "Save settings"; }
      JA.toast("Nothing changed.");
      return;
    }
    let saved = null;
    try { saved = await saveSiteConfig(payload); } catch (err) { saved = null; }
    if (btn) { btn.disabled = false; btn.textContent = "Save settings"; }
    if (!saved || saved.ok === false) {
      const msg = (saved && saved.error) || "Could not save the settings. No changes were made.";
      if (errBox) { errBox.textContent = msg; errBox.hidden = false; }
      JA.toast(msg);
      return;
    }
    // server-confirmed: repaint the form from the saved row
    const site = (saved && saved.site) || {};
    if (site) { try { fillSiteForm(site); } catch (err) {} }
    JA.success("Settings saved — live on the site now.");
    JA.mountChrome();
  });
}

// Paint the exact site_settings fields back into the settings form.
function fillSiteForm(site) {
  if (!site) return;
  // Remember what the server confirmed: the next save only sends fields that
  // differ from this row (see siteFieldPatch).
  loadedSiteRow = site;
  const set = {
    bank_name: site.bank_name, account_number: site.account_number,
    account_name: site.account_name,
    referral_commission_percentage: site.referral_commission_percentage,
    hero_banner_title: site.hero_banner_title,
    hero_banner_subtitle: site.hero_banner_subtitle,
    contact_email: site.contact_email, contact_phone: site.contact_phone,
    site_logo_url: site.site_logo_url,
  };
  // Repaint the payment columns from the saved server row too, so what the
  // admin sees after Save is what Supabase actually stored.
  PAYMENT_FIELDS.forEach((k) => { set[k] = site[k]; });
  const form = $("#set-form");
  if (!form) return;
  Object.keys(set).forEach((name) => {
    const el = form.elements && form.elements[name];
    if (el && set[name] !== undefined && set[name] !== null) el.value = String(set[name]);
  });
}

function categoryManager() {
  const cats = JA.categories();
  const rows = cats.map((c, i) => {
    const n = JA.products().filter((p) => p.category === c.id).length;
    return `<article class="au-cat-card" data-cat-i="${i}" data-cat-id="${JA.escape(c.id)}" data-cat-stored="${JA.escape(c.image || "")}">
      <div class="au-cat-pic">${_catAssetHTML(c.image)}
        <label class="au-cat-up">Change asset<input type="file" accept="image/*,.pdf,.doc,.docx" data-cat-img="${i}" hidden /></label>
      </div><div class="au-cat-moves">
        <button type="button" data-cat-move="-1" aria-label="Move category up" title="Move up" ${i === 0 ? "disabled" : ""}>↑</button><button type="button" data-cat-move="1" aria-label="Move category down" title="Move down" ${i >= cats.length - 1 ? "disabled" : ""}>↓</button></div>
      <div class="au-cat-fields">
        <input name="cat-id-${i}" type="hidden" value="${JA.escape(c.id)}" />
        <label>Name (English)</label><input name="cat-name-${i}" value="${JA.escape(c.name || "")}" />
        <label>Name (French)</label><input name="cat-fr-${i}" value="${JA.escape(c.nameFr || "")}" />
        <label class="au-tog"><span>Show on website</span><input type="checkbox" name="cat-on-${i}" ${c.hidden ? "" : "checked"} /></label>
        <p class="admin-note">${n} product${n === 1 ? "" : "s"} · <button type="button" class="au-link-btn" data-view-cat="${JA.escape(c.id)}">View products in this category</button></p>
        <button type="button" class="au-opt-del" data-cat-del="${JA.escape(c.id)}">Delete category</button>
      </div>
    </article>`;
  }).join("");
  return `<div class="au-cats-admin">
    <h2>Categories</h2>
    <p class="admin-note">Add or delete categories here. They show on the shop and in filters instantly. Tap a card to see its products. When you add a product inside a category, it stays in that category after save.</p>
    <div id="cat-list">${rows}</div>
    <div class="au-cat-new">
      <h3>Add a category</h3>
      <div class="au-2"><div class="field"><label>Name</label><input id="new-cat-name" placeholder="e.g. Jewellery" /></div><div class="field"><label>French name</label><input id="new-cat-fr" placeholder="ex. Bijoux" /></div></div>
      <button type="button" class="au-link-btn" id="add-cat">+ Add category</button>
    </div>
    <button type="button" class="btn au-save" id="save-cats">Save categories</button>
  </div>`;
}
function _catAssetHTML(image) {
  const u = String(image || "");
  if (/\.(pdf|doc|docx)(\?.*)?$/i.test(u.split("?")[0])) {
    const label = /\.docx?$/i.test(u) ? "DOC" : "PDF";
    return `<a class="media-doc-chip cat-doc-chip" href="${JA.asset(u)}" target="_blank" rel="noopener">${label}<span>View / Download</span></a>`;
  }
  // The shop's own onerror handler: a transient failure (deploy, cache
  // purge, offline tab) swaps in the branded placeholder instead of the
  // broken-image icon. The STORED url is never touched by that repaint -
  // collectCats() keeps saving the original (see the data-cat-stored
  // anchor), so a network hiccup can never permanently blank a category
  // image the way it used to.
  const onErr = typeof window.fallbackImg === "function" ? ' onerror="fallbackImg(event)"' : "";
  return `<img src="${JA.asset(u)}" alt="" loading="lazy" decoding="async" data-cat-original="${JA.escape(u)}"${onErr} />`;
}
function collectCats() {
  // A category cover whose <img> failed to load is repainted by fallbackImg
  // with the branded placeholder. That repaint is DISPLAY ONLY: reading the
  // live src back into the save would permanently overwrite the stored
  // image_url with a placeholder - the exact way category covers used to
  // disappear. The persisted value is therefore resolved as: this session's
  // fresh upload, then the STORED url the row was rendered with (anchored in
  // data-cat-stored), then a live non-placeholder src, then the doc chip.
  const PLACEHOLDER_RE = /(?:^|\/)(?:_placeholder|placeholder)\.(?:jpe?g|png|webp)(?:$|\?)|images\/brand\/logo/i;
  const isPlaceholder = (u) => !u || PLACEHOLDER_RE.test(u);
  const out = [];
  document.querySelectorAll("[data-cat-i]").forEach((row, position) => {
    const i = row.getAttribute("data-cat-i");
    const id = (row.querySelector(`[name="cat-id-${i}"]`)?.value || "").trim();
    const name = (row.querySelector(`[name="cat-name-${i}"]`)?.value || "").trim();
    if (!id || !name) return;
    // The uploaded Storage URL (dataset.catUrl) wins: it is the complete
    // HTTPS URL the server must store; the DOM img is only the preview.
    const uploadUrl = row.querySelector("[data-cat-img]")?.dataset.catUrl || "";
    const stored = row.getAttribute("data-cat-stored") || "";
    const liveSrc = row.querySelector(".au-cat-pic img")?.getAttribute("src") || "";
    const docHref = row.querySelector(".au-cat-pic a.media-doc-chip")?.getAttribute("href") || "";
    const asset = uploadUrl
      || (!isPlaceholder(liveSrc) ? liveSrc : "")
      || stored
      || docHref
      || "";
    out.push({ id, name, nameFr: (row.querySelector(`[name="cat-fr-${i}"]`)?.value || "").trim(), image: asset, hidden: !row.querySelector(`[name="cat-on-${i}"]`)?.checked, order: position, });
  });
  return out;
}
function bindCategories() {
  const list = document.getElementById("cat-list");
  if (!list) return;
  const persist = async (msg, options) => {
    const cats = collectCats();
    const res = await JA.saveCategories(cats);
    if (!res || res.ok === false) {
      JA.toast((res && res.error) || "Could not save categories. No changes are live.");
      return false;
    }
    const text = msg || "Categories saved. They show on the shop now.";
    if (options && options.redirect) {
      // Every confirmed category/photo save returns the admin to the catalog
      // list, exactly like a product save. The green toast is raised AFTER
      // the redirect so it lands on the list the admin is looking at.
      restoreProductsReturn();
      JA.success(text);
    } else {
      JA.success(text);
    }
    return true;
  };
  list.addEventListener("change", async (e) => {
    const input = e.target.closest("[data-cat-img]");
    if (!input || !input.files || !input.files[0]) return;
    const f = input.files[0];
    const isDoc = /\.(pdf|doc|docx)$/i.test(f.name || "") || /pdf|word|msword|document/.test(f.type || "");
    showUploadError(list, "");
    if (isDoc && f.size > 15 * 1024 * 1024) { showUploadError(list, "That document is " + (f.size / 1048576).toFixed(1) + " MB. The limit is 15 MB."); input.value = ""; return; }
    const card = input.closest("[data-cat-i]"); const pic = card?.querySelector(".au-cat-pic");
    // Category covers get the same browser-side squeeze as product photos
    // (1200px WebP/JPEG); documents and videos pass through untouched.
    try {
      const squeezed = await compressImageFile(f);
      if (window.JA_NET) {
        const res = await window.JA_NET.api("api/admin/uploads/category", { method: "POST", blob: squeezed.blob || f, field: "file", filename: squeezed.filename || f.name || "category.jpg", timeout: 300000, label: "Category asset", });
        if (res && res.url) {
          // complete HTTPS Storage URL with a cache-buster: repaint the
          // preview from it, then persist the same URL into
          // categories.image_url through the server
          const freshUrl = bustMediaCache(res.url);
          input.dataset.catUrl = freshUrl;
          if (pic) {
            const upLabel = pic.querySelector(".au-cat-up");
            pic.innerHTML = _catAssetHTML(freshUrl);
            if (upLabel) pic.appendChild(upLabel);
            else pic.innerHTML += `<label class="au-cat-up">Change asset<input type="file" accept="image/*,.pdf,.doc,.docx,application/pdf" data-cat-img="${card.getAttribute("data-cat-i")}" hidden /></label>`;
          }
          await persist("Asset saved — banner will use this image on shop page.",
                        { redirect: true });
          return;
        }
        // never claim success when the upload was only queued or failed:
        // the old asset stays, the admin can retry
        showUploadError(list, uploadErrorMessage(res && res.error, "Could not upload that asset. No changes are live."));
        return;
      }
      // no live server (test/dev static hosting): keep the local preview
      const data = await fileToData(f);
      if (pic) { const upLabel = pic.querySelector(".au-cat-up"); pic.innerHTML = `<img src="${data}" alt="" />`; if (upLabel) pic.appendChild(upLabel); }
      persist("Photo saved.", { redirect: true });
    } catch (err) { showUploadError(list, uploadErrorMessage(err, "Could not upload that asset. No changes are live.")); }
    finally { input.value = ""; }
  });
  list.addEventListener("click", async (e) => {
    const move = e.target.closest("[data-cat-move]");
    if (move) {
      const card = move.closest("[data-cat-id]");
      const delta = Number(move.dataset.catMove);
      const sibling = delta < 0 ? card.previousElementSibling : card.nextElementSibling;
      if (!sibling) return;
      // Move live DOM nodes: swapping outerHTML lost edits and upload handlers.
      if (delta < 0) list.insertBefore(card, sibling);
      else list.insertBefore(sibling, card);
      list.querySelectorAll("[data-cat-move]").forEach(b => { b.disabled = true; });
      const ok = await persist("Category order saved. The storefront now uses this order.");
      if (!ok) {
        // Roll back the visual move; failed saves must not look published.
        if (delta < 0) list.insertBefore(sibling, card);
        else list.insertBefore(card, sibling);
      }
      const cards = [...list.querySelectorAll("[data-cat-i]")];
      cards.forEach((row, i) => {
        row.querySelector('[data-cat-move="-1"]').disabled = i === 0;
        row.querySelector('[data-cat-move="1"]').disabled = i === cards.length - 1;
      });
      return;
    }
    const viewBtn = e.target.closest("[data-view-cat]");
    if (viewBtn) { dashCat = viewBtn.getAttribute("data-view-cat"); prodCatSel = dashCat; prodPage = 1; editingId = null; paintDesk("products"); window.scrollTo({ top: 0, behavior: "smooth" }); return; }
    const card = e.target.closest("[data-cat-id]");
    if (card && !e.target.closest("input,label,button,a,select")) {
      dashCat = card.getAttribute("data-cat-id"); prodCatSel = dashCat; prodPage = 1; editingId = null; paintDesk("products"); window.scrollTo({ top: 0, behavior: "smooth" }); return;
    }
    const del = e.target.closest("[data-cat-del]");
    if (!del) return;
    const id = del.getAttribute("data-cat-del");
    const n = JA.products().filter((p) => p.category === id).length;
    const ask = n ? ("Move " + n + " product(s) into Beauty & skincare and delete this category?")
                  : "Delete this category?";
    if (!confirm(ask)) return;
    if (JA.deleteCategory) {
      const res = await JA.deleteCategory(id, "beauty");
      if (!res || res.ok === false) { JA.toast((res && res.error) || "Could not delete the category. No changes are live."); return; }
    }
    JA.success("Category deleted.");
    if (dashCat === id || prodCatSel === id) {
      dashCat = ""; prodCatSel = ""; prodSearchQ = ""; prodPage = 1;
    }
    paintDesk("categories");
  });
  document.getElementById("add-cat")?.addEventListener("click", async () => {
    const name = (document.getElementById("new-cat-name")?.value || "").trim();
    const nameFr = (document.getElementById("new-cat-fr")?.value || "").trim();
    if (!name) { JA.toast("Type a category name."); return; }
    const id = slugify(name) || ("cat-" + Date.now().toString(36));
    if (collectCats().some((c) => c.id === id) || JA.categories().some((c) => c.id === id)) { JA.toast("That category already exists."); return; }
    const next = collectCats().concat([{ id, name, nameFr, image: "images/brand/logo.jpg?v=274", hidden: false, order: collectCats().length }]);
    const res = await JA.saveCategories(next);
    if (!res || res.ok === false) { JA.toast((res && res.error) || "Could not add the category. No changes are live."); return; }
    JA.success("Category added — now you can add products in " + name + ". It shows on website instantly.");
    paintDesk("categories");
  });
  document.getElementById("save-cats")?.addEventListener("click", async () => {
    // persist() paints the products list and raises the green toast itself.
    await persist("Categories saved. They show on the shop now.",
                  { redirect: true });
  });
}

function homepageFeaturedSection() {
  return `<details class="admin-settings-section" open>
    <summary>Homepage Featured Products</summary>
    <div class="admin-card" id="home-featured-admin">
      <p class="admin-note">Choose the products that appear in <strong>More from the house</strong>. Products are grouped by category below. You can select up to <strong>12 total</strong>; categories with no custom picks fall back to the normal homepage sort.</p>
      <div class="adx-filter-bar"><strong><span id="home-featured-count">0</span> / 12 selected</strong><button type="button" class="au-link-btn" id="home-featured-refresh">Refresh from server</button></div>
      <div id="home-featured-products"><p class="empty">Loading products…</p></div>
      <div class="field full" style="margin-top:16px"><p class="admin-err" id="home-featured-error" hidden></p><button type="button" class="btn" id="home-featured-save">Save homepage featured products</button></div>
    </div>
  </details>`;
}

function homeFeaturedCheckedCount() {
  return document.querySelectorAll('[data-home-featured-pid]:checked').length;
}
function updateHomeFeaturedCount() {
  const count = homeFeaturedCheckedCount();
  const label = document.getElementById("home-featured-count");
  if (label) label.textContent = count;
  document.querySelectorAll('[data-home-featured-pid]:not(:checked)').forEach((el) => {
    el.disabled = count >= 12;
  });
  document.querySelectorAll('[data-home-featured-admin-cat]').forEach((section) => {
    const small = section.querySelector("summary small");
    if (!small) return;
    const boxes = section.querySelectorAll('[data-home-featured-pid]');
    const picked = section.querySelectorAll('[data-home-featured-pid]:checked').length;
    const total = boxes.length;
    small.textContent = `${total} product${total === 1 ? "" : "s"}${picked ? ` · ${picked} selected` : ""}`;
  });
}
function collectHomepageFeaturedSelections() {
  // The picker may be grouped for convenience, but persistence is one ordered
  // list. DOM order is deterministic and keeps the saved order stable.
  return [...document.querySelectorAll('[data-home-featured-pid]:checked')]
    .map((input) => input.getAttribute("data-home-featured-pid") || input.value || "")
    .filter(Boolean);
}
function paintHomepageFeaturedPicker() {
  const box = document.getElementById("home-featured-products");
  if (!box) return;
  const settings = JA.homepageFeatured ? JA.homepageFeatured() : { featured_products: [] };
  const selected = new Set((settings.featured_products || []).map(String));
  const all = (JA.products ? JA.products() : []).slice().sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
  const cats = (JA.categories ? JA.categories() : []).slice();
  const known = new Set(cats.map((c) => c.id));
  all.forEach((p) => {
    const cid = String((p && p.category) || "uncategorized");
    if (!known.has(cid)) { cats.push({ id: cid, name: JA.categoryName ? JA.categoryName(cid) : cid }); known.add(cid); }
  });
  // Each category is a compact, collapsible accordion selector, collapsed
  // by default so the admin sees a clean list of category headers with selection counters.
  const html = cats.map((c) => {
    const rows = all.filter((p) => String((p && p.category) || "uncategorized") === String(c.id));
    if (!rows.length) return "";
    const pickedHere = rows.filter((p) => selected.has(String(p.id))).length;
    const catName = JA.categoryName(c.id);
    return `<details class="home-featured-admin-cat" name="home-featured-cat-accordion" data-home-featured-admin-cat="${JA.escape(c.id)}">
      <summary class="admin-h">${JA.escape(catName)} <small>${rows.length} product${rows.length === 1 ? "" : "s"}${pickedHere ? ` · ${pickedHere} selected` : ""}</small></summary>
      <div class="home-featured-cat-filter-wrap">
        <input type="search" class="admin-input home-featured-cat-search" placeholder="Filter ${JA.escape(catName)}…" data-home-featured-filter="${JA.escape(c.id)}" autocomplete="off" />
      </div>
      <div class="home-featured-admin-grid">${rows.map((p) => `
        <label class="home-featured-choice">
          <input type="checkbox" value="${JA.escape(p.id)}" data-home-featured-pid="${JA.escape(p.id)}" data-home-featured-cat="${JA.escape(c.id)}" ${selected.has(String(p.id)) ? "checked" : ""} />
          <img src="${JA.escape(JA.asset(p.image || "images/products/_placeholder.jpg"))}" alt="" onerror="fallbackImg(event)" />
          <span><b>${JA.escape(JA.displayName ? JA.displayName(p) : p.name || "Product")}</b><small>${JA.escape(p.sku || p.id || "")}</small></span>
        </label>`).join("")}</div>
    </details>`;
  }).join("");
  box.innerHTML = html || `<p class="empty">No products are available to feature yet.</p>`;
  updateHomeFeaturedCount();
}
function bindHomepageFeatured() {
  const root = document.getElementById("home-featured-admin");
  if (!root || root.dataset.bound === "1") return;
  root.dataset.bound = "1";
  paintHomepageFeaturedPicker();
  if (JA.ready && typeof JA.ready.then === "function") JA.ready.then(paintHomepageFeaturedPicker).catch(() => {});
  if (JA.loadHomepageFeatured) JA.loadHomepageFeatured().then(paintHomepageFeaturedPicker).catch(() => {});
  document.addEventListener("ja:catalog", paintHomepageFeaturedPicker);
  root.addEventListener("change", (e) => {
    const input = e.target.closest && e.target.closest('[data-home-featured-pid]');
    if (!input) return;
    if (input.checked && homeFeaturedCheckedCount() > 12) {
      input.checked = false;
      JA.toast("Choose no more than 12 homepage featured products.");
    }
    updateHomeFeaturedCount();
  });
  root.addEventListener("input", (e) => {
    const filterInput = e.target.closest && e.target.closest('[data-home-featured-filter]');
    if (!filterInput) return;
    const q = String(filterInput.value || "").trim().toLowerCase();
    const section = filterInput.closest('[data-home-featured-admin-cat]');
    if (!section) return;
    section.querySelectorAll('.home-featured-choice').forEach((choice) => {
      const text = (choice.textContent || "").toLowerCase();
      choice.hidden = q ? !text.includes(q) : false;
    });
  });
  root.addEventListener("toggle", (e) => {
    if (e.target && e.target.tagName === "DETAILS" && e.target.classList.contains("home-featured-admin-cat") && e.target.open) {
      root.querySelectorAll('details.home-featured-admin-cat[open]').forEach((other) => {
        if (other !== e.target) other.open = false;
      });
    }
  }, true);
  document.getElementById("home-featured-refresh")?.addEventListener("click", async () => {
    if (JA.loadHomepageFeatured) await JA.loadHomepageFeatured();
    paintHomepageFeaturedPicker();
    JA.toast("Homepage featured selections refreshed.");
  });
  document.getElementById("home-featured-save")?.addEventListener("click", async () => {
    const btn = document.getElementById("home-featured-save");
    const err = document.getElementById("home-featured-error");
    if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }
    if (err) { err.hidden = true; err.textContent = ""; }
    let res = null;
    try { res = await JA.saveHomepageFeatured(collectHomepageFeaturedSelections()); } catch (e) { res = null; }
    if (btn) { btn.disabled = false; btn.textContent = "Save homepage featured products"; }
    if (!res || res.ok === false) {
      const msg = (res && res.error) || "Could not save homepage featured products.";
      if (err) { err.textContent = msg; err.hidden = false; }
      JA.toast(msg);
      return;
    }
    paintHomepageFeaturedPicker();
    JA.success("Homepage featured products updated!");
  });
}

/* ------------------------------------------------------------------ *
 * Store Settings: the NGN -> FCFA exchange rate control (relocated here
 * from Referral/Marketing settings on the owner's request, 2026-10-07).
 * Saves through the growth-settings endpoint, which is the same durable
 * row the server reads for every FCFA conversion and order snapshot.
 * ------------------------------------------------------------------ */
async function bindExchangeRate() {
  const form = $("#fx-form");
  if (!form || form.dataset.bound === "1") return;
  form.dataset.bound = "1";
  // This helper must be in this function's scope. The similarly named helpers
  // in the marketing screens are intentionally function-local.
  const api = (path, opts) => window.JA_NET.api(path, opts);
  const input = form.elements && form.elements.cfaRate;
  const preview = $("#fx-preview");
  const paint = () => {
    const rate = Number(input && input.value) || 0;
    if (preview) {
      preview.textContent = rate > 0
        ? `₦10,000 ≈ FCFA ${(Math.round(10000 * rate)).toLocaleString()}`
        : "Type a rate to see the preview.";
    }
  };
  if (input) input.addEventListener("input", paint);
  if (settingsFxRate == null) {
    try {
      const d = await api("api/admin/growth/settings");
      // No hardcoded fallback: an unreadable answer leaves the input blank
      // ("type a rate to see the preview") instead of inventing a rate.
      settingsFxRate = Number((d.settings || {}).cfaRate) || 0;
    } catch (e) { settingsFxRate = 0; }
    if (input && !input.value && settingsFxRate > 0) input.value = settingsFxRate;
  }
  paint();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const errBox = $("#fx-form-error");
    const btn = $("#fx-form-save");
    const rate = Number(input && input.value);
    if (errBox) { errBox.hidden = true; }
    if (!(rate > 0) || rate > 100) {
      if (errBox) { errBox.textContent = "Enter a rate between 0.01 and 100 (for example 0.45)."; errBox.hidden = false; }
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }
    try {
      await api("api/admin/growth/settings", { method: "POST", json: { cfaRate: rate } });
      settingsFxRate = rate;
      JA.toast(`Exchange rate saved: 1 ₦ = ${rate} FCFA.`);
    } catch (err) {
      if (errBox) { errBox.textContent = err.message || "Could not save the exchange rate."; errBox.hidden = false; }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "Save exchange rate"; }
    }
  };
}

function settingsForm() {
  // server row first (if already fetched), localStorage only as an offline
  // paint convenience - the live Supabase row is the source of truth
  const s = { ...JA.settings(), ...(JA.getSiteConfig ? (JA.getSiteConfig() || {}) : {}) };
  // The NGN -> FCFA rate lives in the growth settings row; it is filled in
  // by bindExchangeRate() the moment the tab opens (owner request 2026-10-07:
  // the input moved OUT of Referral/Marketing and INTO Store Settings).
  const fxRate = settingsFxRate == null ? "" : settingsFxRate;
  return `
  <details class="admin-settings-section" open>
    <summary>Homepage hero video</summary>
    <div class="admin-card adx-hero-card">
    <p class="admin-note">Upload a video (MP4/WebM/MOV, up to 50 MB) and it plays silently on a loop at the top of the homepage. You can also attach a PDF or document (up to 15 MB). A photo sets the hero poster.</p>
    <div id="hero-video-now"><p class="empty">Checking the current hero…</p></div>
    <div class="adx-hero-actions"><label class="btn adx-upload-btn">Upload video / document<input type="file" id="hero-video-file" accept="image/*,video/*,.pdf,.doc,.docx,application/pdf" hidden /></label><button type="button" class="btn btn-line" id="hero-video-remove" hidden>Remove hero asset</button></div>
    <p class="admin-note" id="hero-video-msg"></p>
    </div>
  </details>
  ${homepageFeaturedSection()}
  <details class="admin-settings-section" open>
    <summary>Store branding — logo &amp; shop banner</summary>
    <div class="admin-card" style="margin-top:22px">
    <p class="admin-note">Upload your main store logo and the Shop page cursive banner image. They update sitewide instantly.</p>
    <div class="au-2">
      <div class="field"><label>Main store logo (J Aura logo)</label><div id="logo-now"><p class="admin-note">Checking current logo…</p></div><label class="btn adx-upload-btn" style="margin-top:8px">Upload / Change logo<input type="file" id="logo-file" accept="image/*" hidden /></label><button type="button" class="btn btn-line" id="logo-remove" hidden style="margin-top:8px">Remove custom logo</button></div>
      <div class="field"><label>Shop Banner Cursive Image (wordmark-bg)</label><div id="shop-banner-now"><p class="admin-note">Checking current shop banner…</p></div><label class="btn adx-upload-btn" style="margin-top:8px">Upload / Change shop banner<input type="file" id="shop-banner-file" accept="image/*" hidden /></label><button type="button" class="btn btn-line" id="shop-banner-remove" hidden style="margin-top:8px">Remove custom banner</button></div>
    </div>
    <p class="admin-note" id="branding-msg"></p>
    </div>
  </details>
  <details class="admin-settings-section" open>
    <summary>Moving banner text</summary>
    <form id="banner-form" class="form-grid admin-card" style="margin-top:22px">
    <p class="admin-note full">The moving line under the header on every page. Write your own message here and it shows to every visitor, live, the moment you save. Shoppers reading the site in <strong>FR</strong> see the French line; leave it empty and they see the English one instead of a blank bar. The <strong>bold highlight</strong> shows in gold at the end of the line. Clear both boxes to bring the default banner back.</p>
    <div class="field full"><label>Banner text (English — shown when EN is selected)</label><input name="convBanner" id="conv-banner" maxlength="300" placeholder="e.g. Back-to-school sale: 10% off every bag" /></div>
    <div class="field full"><label>Banner text (French — shown when FR is selected)</label><input name="convBannerFr" id="conv-banner-fr" maxlength="300" placeholder="e.g. Soldes de rentrée : -10% sur tous les sacs" /></div>
    <div class="field full"><label>Bold highlight (optional)</label><input name="convBold" id="conv-bold" maxlength="300" placeholder="e.g. ends Sunday" /></div>
    <div class="field full"><p class="admin-err" id="banner-form-error" hidden></p><button class="btn">Save banner</button></div>
    </form>
  </details>
  <details class="admin-settings-section" open>
    <summary>Welcome pop-up</summary>
    <form id="welcome-form" class="form-grid admin-card" style="margin-top:22px">
      <p class="admin-note full">Customize the greeting shown once per visit. Empty fields use the built-in storefront defaults. <strong>No promotion running?</strong> Untick the switch below and the pop-up is removed from the storefront completely — no empty banner, no box, nothing renders at all.</p>
      <div class="field full welcome-active-row">
        <span><strong>Pop-up banner Active</strong><small>Turn OFF to remove the promotional pop-up everywhere on the storefront.</small></span>
        <label class="admin-switch" for="welcome-enabled"><input type="checkbox" id="welcome-enabled" role="switch" aria-label="Pop-up banner active" /><i aria-hidden="true"></i><b id="welcome-active-label">ON</b></label>
      </div>
      <div class="field"><label>Heading (English)</label><input name="welcome_title" maxlength="200" /></div>
      <div class="field"><label>Heading (French)</label><input name="welcome_title_fr" maxlength="200" /></div>
      <div class="field"><label>Message (English)</label><textarea name="welcome_body" maxlength="500"></textarea></div>
      <div class="field"><label>Message (French)</label><textarea name="welcome_body_fr" maxlength="500"></textarea></div>
      <div class="field full"><label>Image URL</label><input name="welcome_image_url" maxlength="500" /><div id="welcome-image-preview"></div></div>
      <div class="field"><label>Button text (English)</label><input name="welcome_cta_label" maxlength="120" /></div>
      <div class="field"><label>Button text (French)</label><input name="welcome_cta_label_fr" maxlength="120" /></div>
      <div class="field full"><label>Button link</label><input name="welcome_cta_href" maxlength="500" placeholder="shop.html" /></div>
      <div class="field full"><p class="admin-err" id="welcome-form-error" hidden></p><button class="btn">Save welcome pop-up</button></div>
    </form>
  </details>
  ${customerCareSection()}
  <details class="admin-settings-section" open>
    <summary>Social media links</summary>
    <form id="social-form" class="form-grid admin-card" style="margin-top:22px">
      <p class="admin-note full">Paste the address of each account and the storefront footer shows it with the right logo — <strong>WhatsApp, Instagram, TikTok and Facebook</strong>. The logo is detected from the link itself, so a link pasted into the wrong box still shows the correct platform. A short handle (<code>@j_aura_store</code>) or a bare address (<code>facebook.com/jaurastore</code>) works too. Leave a box empty to keep the built-in default, or type <strong>OFF</strong> to remove that icon from the site completely.</p>
      <div class="field"><label>WhatsApp link</label><div class="social-input"><span class="social-ico" data-social-preview="social_whatsapp_url" data-social="whatsapp" aria-hidden="true"></span><input name="social_whatsapp_url" maxlength="500" placeholder="https://wa.me/2349161670236" /></div></div>
      <div class="field"><label>Instagram link</label><div class="social-input"><span class="social-ico" data-social-preview="social_instagram_url" data-social="instagram" aria-hidden="true"></span><input name="social_instagram_url" maxlength="500" placeholder="https://www.instagram.com/j_aura_store" /></div></div>
      <div class="field"><label>TikTok link</label><div class="social-input"><span class="social-ico" data-social-preview="social_tiktok_url" data-social="tiktok" aria-hidden="true"></span><input name="social_tiktok_url" maxlength="500" placeholder="https://www.tiktok.com/@j_aura_store" /></div></div>
      <div class="field"><label>Facebook link</label><div class="social-input"><span class="social-ico" data-social-preview="social_facebook_url" data-social="facebook" aria-hidden="true"></span><input name="social_facebook_url" maxlength="500" placeholder="https://www.facebook.com/jaurastore" /></div></div>
      <div class="field full"><p class="admin-note" id="social-form-preview"></p></div>
      <div class="field full"><p class="admin-err" id="social-form-error" hidden></p><button class="btn">Save social links</button></div>
    </form>
  </details>
  <details class="admin-settings-section" open>
    <summary>Store availability</summary>
    <div class="admin-card"><label class="mk-toggle" style="font-size:1.05rem"><input id="store-active-toggle" type="checkbox" ${s.store_active === false ? "" : "checked"} /> <strong id="store-active-label">Store Status: ${s.store_active === false ? "PAUSED 🔴" : "ONLINE 🟢"}</strong></label><p class="admin-note">Pausing immediately blocks browsing, cart additions and checkout. Customers can still contact you on WhatsApp.</p><p class="admin-err" id="store-active-error" hidden></p></div>
  </details>
  <details class="admin-settings-section" open>
    <summary>Site settings — live from Supabase</summary>
    <form id="set-form" class="form-grid admin-card" style="margin-top:22px">
    <p class="admin-note full">These fields are stored in the Supabase <code>site_settings</code> row (id=1) and shown on the site immediately after saving. Only the fields you change are sent, so a field that has not loaded yet can never blank what is stored.</p>
    <div class="field"><label>Bank name (fallback)</label><input name="bank_name" maxlength="120" value="${JA.escape(s.bank_name || "")}" /><p class="admin-note">Used only when the Naira bank below is empty — the checkout prefers the Naira section.</p></div>
    <div class="field"><label>Account number (fallback)</label><input name="account_number" maxlength="60" value="${JA.escape(s.account_number || "")}" /></div>
    <div class="field"><label>Account name (fallback)</label><input name="account_name" maxlength="120" value="${JA.escape(s.account_name || "")}" /></div>
    <div class="field"><label>Referral commission % (0–100)</label><input name="referral_commission_percentage" id="referral-pct" type="number" min="0" max="100" step="0.01" value="${Number(s.referral_commission_percentage ?? 0)}" /><p class="admin-note">The % an order's referral code pays out. Saved straight into site_settings.</p></div>
    <h3 class="admin-h full">Checkout payment details</h3>
    <p class="admin-note full">Shown to the customer at checkout. These live in Supabase and the storefront carries <strong>no hardcoded fallback</strong> — an empty field hides that line, it never invents an account number. Changing an account here is live immediately, with no redeploy.</p>
    <div class="field"><label>Naira — bank</label><input name="naira_payment_bank" maxlength="120" value="${JA.escape(s.naira_payment_bank || "")}" /></div>
    <div class="field"><label>Naira — account name</label><input name="naira_payment_name" maxlength="120" value="${JA.escape(s.naira_payment_name || "")}" /></div>
    <div class="field"><label>Naira — account number</label><input name="naira_payment_account" maxlength="60" value="${JA.escape(s.naira_payment_account || "")}" /></div>
    <div class="field"><label>Naira — instructions</label><input name="naira_payment_instructions" maxlength="300" value="${JA.escape(s.naira_payment_instructions || "")}" /></div>
    <div class="field"><label>CFA (Benin) — provider</label><input name="cfa_payment_provider" maxlength="120" value="${JA.escape(s.cfa_payment_provider || "")}" placeholder="e.g. MTN MoMo Benin" /></div>
    <div class="field"><label>CFA (Benin) — account name</label><input name="cfa_payment_name" maxlength="120" value="${JA.escape(s.cfa_payment_name || "")}" /></div>
    <div class="field"><label>CFA (Benin) — account number</label><input name="cfa_payment_account" maxlength="60" value="${JA.escape(s.cfa_payment_account || "")}" /></div>
    <div class="field"><label>CFA (Benin) — instructions</label><input name="cfa_payment_instructions" maxlength="300" value="${JA.escape(s.cfa_payment_instructions || "")}" /></div>
    <div class="field"><label>Togo — provider</label><input name="togo_payment_provider" maxlength="120" value="${JA.escape(s.togo_payment_provider || "")}" placeholder="e.g. Moov Money Togo" /></div>
    <div class="field"><label>Togo — account name</label><input name="togo_payment_name" maxlength="120" value="${JA.escape(s.togo_payment_name || "")}" /></div>
    <div class="field"><label>Togo — account number</label><input name="togo_payment_account" maxlength="60" value="${JA.escape(s.togo_payment_account || "")}" /></div>
    <div class="field"><label>Togo — instructions</label><input name="togo_payment_instructions" maxlength="300" value="${JA.escape(s.togo_payment_instructions || "")}" /></div>
    <div class="field full"><p class="admin-err" id="set-form-error" hidden></p><button class="btn" id="set-form-save">Save settings</button></div>
    </form>
    <h3 class="admin-h full" style="margin-top:26px">Currency &amp; exchange rate</h3>
    <form id="fx-form" class="form-grid admin-card" style="margin-top:14px">
      <p class="admin-note full">The NGN → FCFA rate every part of the store uses: storefront prices, the Benin &amp; Togo minimum-order floor, and the FCFA supplier-cost conversion on the accounting desk (<strong>FCFA cost = NGN cost × this rate</strong>). Each confirmed order locks in the rate that was live at the moment of confirmation, so changing it never rewrites history.</p>
      <div class="field"><label>NGN → FCFA rate (1 ₦ = ? CFA)<input name="cfaRate" type="number" min="0.01" max="100" step="0.0001" value="${fxRate}" required /></label><p class="admin-note admin-note-spaced">The live preview below shows what ₦10,000 becomes at the rate you type.</p></div>
      <div class="field"><label>Live preview<span id="fx-preview" class="admin-note admin-fx-preview"></span></label></div>
      <div class="field full"><p class="admin-err" id="fx-form-error" hidden></p><button class="btn" id="fx-form-save">Save exchange rate</button></div>
    </form>
  </details>`;
}

/* ------------------------------------------------------------------ *
 * Admin -> Delivery. Two things the owner could never change without a
 * developer live here: the Delivery PAGE customers read (delivery.html
 * was frozen in the repo) and the delivery ZONES checkout offers.
 * ------------------------------------------------------------------ */

// Whatever the store is serving right now; the form is painted from this and
// re-painted from the server's answer after every save.
let dpCache = null;

const DP_FALLBACK = {
  title: "Delivery Locations",
  lead: "Accessible hubs and regions across Nigeria, Benin Republic and Togo",
  blocks: [
    { heading: "Nigeria", locations: [
      { name: "Lagos Mainland", detail: "Ikeja, Yaba, Surulere, Oshodi, Iyana-Ipaja, Ojodu Berger, Agege, Gbagada, Ketu, Ikorodu" },
      { name: "Lagos Island", detail: "Victoria Island, Lekki Phase 1, Ajah, Ikoyi, Lagos Island, Epe" },
      { name: "Ogun State", detail: "Abeokuta, Sagamu, Mowe/Ibafo, Ijebu-Ode, Ota" },
      { name: "Abuja (FCT)", detail: "Maitama, Wuse, Garki, Jabi, Asokoro, Kubwa, Lugbe" },
      { name: "Regional hubs", detail: "Rivers (Port Harcourt), Edo (Benin City), Delta (Warri, Asaba), Ekiti (Ado-Ekiti), Osun (Osogbo, Ile-Ife), Oyo (Ibadan), Kwara (Ilorin), Abia (Aba, Umuahia), Anambra (Awka, Onitsha)" },
    ]},
    { heading: "Benin Republic", locations: [
      { name: "Cotonou", detail: "Haie Vive, Ganhi, Akpakpa, Cadjehoun, Zongo, Fidjrosse" },
      { name: "Abomey-Calavi", detail: "Godomey, Togoudo, Zogbadje, Arconville" },
      { name: "Porto-Novo", detail: "Catchi, Ouando, Djassin" },
    ]},
    { heading: "Togo", locations: [
      { name: "Lomé", detail: "Deck, Hedzranawoe, Agoè, Akodesséwa" },
    ]},
  ],
};

function dpCurrent() {
  if (dpCache && Array.isArray(dpCache.blocks) && dpCache.blocks.length) return dpCache;
  const site = (JA.getSiteConfig && JA.getSiteConfig()) || {};
  const page = site.delivery_page;
  if (page && Array.isArray(page.blocks) && page.blocks.length) return page;
  return DP_FALLBACK;
}

function dpLocationRow(loc, bi, li) {
  return `
    <div class="dp-loc" data-dp-loc="${bi}:${li}">
      <input class="dp-loc-name" data-dp-name="${bi}:${li}" maxlength="80" placeholder="Town or area" value="${JA.escape((loc && loc.name) || "")}" />
      <input class="dp-loc-detail" data-dp-detail="${bi}:${li}" maxlength="300" placeholder="Districts covered (optional)" value="${JA.escape((loc && loc.detail) || "")}" />
      <button type="button" class="au-link-btn au-danger" data-dp-loc-del="${bi}:${li}">Remove</button>
    </div>`;
}

function dpBlockHTML(b, bi) {
  const locs = (Array.isArray(b.locations) ? b.locations : []);
  return `
    <section class="admin-block dp-block" data-dp-block="${bi}">
      <div class="field full">
        <label>Section heading</label>
        <input data-dp-heading="${bi}" maxlength="80" placeholder="e.g. Nigeria" value="${JA.escape(b.heading || "")}" />
      </div>
      <div class="dp-locs">${locs.map((l, li) => dpLocationRow(l, bi, li)).join("")}</div>
      <div class="field full">
        <button type="button" class="btn btn-line" data-dp-loc-add="${bi}">Add a location</button>
        <button type="button" class="au-link-btn au-danger" data-dp-block-del="${bi}">Remove this section</button>
      </div>
    </section>`;
}

function deliveryPagePanel() {
  const p = dpCurrent();
  const blocks = (Array.isArray(p.blocks) ? p.blocks : []);
  return `
  <div class="admin-card" id="delivery-page">
    <h3 class="admin-h">The Delivery page customers read</h3>
    <p class="admin-note">This is the page at <strong>delivery.html</strong>. Add a town here and it appears on the live site straight away \u2014 no developer needed. Leave it untouched and the page keeps showing what is already there.</p>
    <p class="admin-err" id="dp-error" hidden></p>
    <div class="field full"><label>Page title</label><input id="dp-title" maxlength="120" value="${JA.escape(p.title || "")}" /></div>
    <div class="field full"><label>Intro line</label><input id="dp-lead" maxlength="240" value="${JA.escape(p.lead || "")}" /></div>
    <div id="dp-blocks">${blocks.map((b, i) => dpBlockHTML(b, i)).join("")}</div>
    <div class="field full" style="margin-top:14px">
      <button type="button" class="btn btn-line" id="dp-add-block">Add a section</button>
      <button type="button" class="btn" id="dp-save">Save the delivery page</button>
    </div>
  </div>`;
}

/** Read the whole form back into a page object. */
function dpReadForm() {
  const title = ($("#dp-title") || {}).value || "";
  const lead = ($("#dp-lead") || {}).value || "";
  const blocks = [];
  document.querySelectorAll("[data-dp-block]").forEach((el) => {
    const bi = el.getAttribute("data-dp-block");
    const heading = (el.querySelector(`[data-dp-heading="${bi}"]`) || {}).value || "";
    const locations = [];
    el.querySelectorAll("[data-dp-loc]").forEach((row) => {
      const key = row.getAttribute("data-dp-loc");
      const name = (row.querySelector(`[data-dp-name="${key}"]`) || {}).value || "";
      const detail = (row.querySelector(`[data-dp-detail="${key}"]`) || {}).value || "";
      if (String(name).trim()) locations.push({ name: String(name).trim(), detail: String(detail).trim() });
    });
    if (String(heading).trim() || locations.length) {
      blocks.push({ heading: String(heading).trim(), locations });
    }
  });
  return { title: String(title).trim(), lead: String(lead).trim(), blocks };
}

function dpError(msg) {
  const el = $("#dp-error");
  if (!el) return;
  el.textContent = msg || "";
  el.hidden = !msg;
}

function bindDeliveryPage() {
  const box = $("#delivery-page");
  if (!box || box.dataset.bound === "1") return;
  box.dataset.bound = "1";

  // Every structural edit works on the CURRENT form contents, so a half-typed
  // town is never lost when the owner adds another row.
  const repaint = (page) => { dpCache = page; paintDesk("delivery"); };

  box.addEventListener("click", (e) => {
    const addLoc = e.target.closest("[data-dp-loc-add]");
    if (addLoc) {
      const page = dpReadForm();
      const bi = Number(addLoc.getAttribute("data-dp-loc-add"));
      if (!page.blocks[bi]) page.blocks[bi] = { heading: "", locations: [] };
      page.blocks[bi].locations.push({ name: "", detail: "" });
      repaint(page);
      return;
    }
    const delLoc = e.target.closest("[data-dp-loc-del]");
    if (delLoc) {
      const page = dpReadForm();
      const [bi, li] = delLoc.getAttribute("data-dp-loc-del").split(":").map(Number);
      if (page.blocks[bi] && page.blocks[bi].locations) page.blocks[bi].locations.splice(li, 1);
      repaint(page);
      return;
    }
    const delBlock = e.target.closest("[data-dp-block-del]");
    if (delBlock) {
      const page = dpReadForm();
      page.blocks.splice(Number(delBlock.getAttribute("data-dp-block-del")), 1);
      repaint(page);
      return;
    }
    if (e.target.closest("#dp-add-block")) {
      const page = dpReadForm();
      page.blocks.push({ heading: "", locations: [{ name: "", detail: "" }] });
      repaint(page);
    }
  });

  $("#dp-save")?.addEventListener("click", async () => {
    dpError("");
    const page = dpReadForm();
    if (!page.blocks.some((b) => (b.locations || []).length)) {
      dpError("Add at least one location before saving.");
      return;
    }
    const btn = $("#dp-save");
    if (btn) btn.disabled = true;
    const res = window.JA_NET
      ? await window.JA_NET.api("api/admin/delivery-page", { method: "POST", json: { page } })
      : null;
    if (btn) btn.disabled = false;
    if (!res || !res.ok) {
      dpError((res && res.error) || "Could not save the delivery page. Nothing changed.");
      return;
    }
    // Repaint from what the server actually stored, not from the form.
    dpCache = res.page || page;
    JA.success("Delivery page saved \u2014 it is live on the store now.");
    paintDesk("delivery");
  });
}

function deliveryDesk() {
  return deliveryPagePanel() + deliveryZonesPanel();
}

/* ------------------------------------------------------------------ *
 * Delivery zones and fares. These are the authoritative list the
 * storefront renders at checkout (GET /api/site -> delivery_zones), and
 * the server rejects any zone it does not recognise. The fare is a RANGE
 * because transport varies with weight; the exact figure is agreed with
 * the customer after payment.
 * ------------------------------------------------------------------ */
function zoneKindLabel(k) {
  return k === "pickup" ? "Pickup (free)" : k === "quote" ? "Quote on WhatsApp" : "Delivery range";
}
function zoneFareLabel(z) {
  if (z.kind === "pickup") return "Free collection";
  if (z.kind === "quote") return "Agreed per order";
  const sym = z.currency === "NGN" ? "\u20A6" : "";
  const suf = z.currency === "CFA" ? " CFA" : "";
  return sym + Number(z.fare_min || 0).toLocaleString("en-US") + suf + " \u2013 "
       + sym + Number(z.fare_max || 0).toLocaleString("en-US") + suf;
}
function zoneRowsHTML() {
  const list = (dzCache && dzCache.length) ? dzCache : [];
  return list.map((z) => `
    <article class="au-zone-card ${z.active ? "is-live" : "is-hidden"}">
      <div class="au-zone-card-head"><div><span class="au-zone-kicker">${JA.escape(zoneKindLabel(z.kind))}</span><h4>${JA.escape(z.name)}</h4></div><span class="au-zone-status">${z.active ? "Live" : "Hidden"}</span></div>
      <div class="au-zone-card-meta"><div><small>Fare</small><strong>${zoneFareLabel(z)}</strong></div><div><small>Currency</small><strong>${JA.escape(z.currency)}</strong></div><div><small>Display order</small><strong>${Number(z.sort_order || 0)}</strong></div></div>
      <div class="au-zone-actions"><button type="button" class="btn btn-line" data-zone-edit="${JA.escape(z.id)}">Edit zone</button><button type="button" class="btn btn-line btn-danger" data-zone-del="${JA.escape(z.id)}">Delete</button></div>
    </article>`).join("");
}
function paintZoneTable() {
  const body = document.querySelector("#zone-cards");
  if (!body) return;
  body.innerHTML = zoneRowsHTML() || `<p class="empty">No zones yet. Add the first one below.</p>`;
}
function deliveryZonesPanel() {
  return `
  <section class="admin-block" id="delivery-zones">
    <h3 class="admin-h">Delivery zones and fares</h3>
    <p class="admin-note">Checkout offers exactly these zones and the server refuses any other value, so editing here changes the storefront immediately. A fare is a range: transport varies with weight and the final figure is confirmed with the customer after payment.</p>
    <p class="admin-err" id="zone-error" hidden></p>
    <div class="au-zone-cards" id="zone-cards">${zoneRowsHTML() || `<p class="empty">No zones yet. Add the first one below.</p>`}</div>
    <form id="zone-form" autocomplete="off">
      <input type="hidden" name="zone_id" value="" />
      <div class="field"><label>Zone name *</label><input name="zone_name" maxlength="80" required placeholder="e.g. Lagos Mainland" /></div>
      <div class="field"><label>Currency</label><select name="zone_currency"><option value="CFA">CFA (XOF)</option><option value="NGN">Naira (NGN)</option></select></div>
      <div class="field"><label>Type</label><select name="zone_kind">
        <option value="delivery">Delivery range</option>
        <option value="pickup">Pickup (free)</option>
        <option value="quote">Quote on WhatsApp</option>
      </select></div>
      <div class="field"><label>Fare from</label><input name="zone_fare_min" type="number" min="0" step="1" value="0" /></div>
      <div class="field"><label>Fare to</label><input name="zone_fare_max" type="number" min="0" step="1" value="0" /></div>
      <div class="field"><label>Display order</label><input name="zone_sort" type="number" step="1" value="0" /></div>
      <div class="field"><label>Status</label><select name="zone_active"><option value="1">Live</option><option value="0">Hidden</option></select></div>
      <div class="field full"><button type="submit" class="btn" id="zone-save">Save zone</button>
        <button type="button" class="btn btn-line" id="zone-cancel" hidden>Cancel edit</button></div>
    </form>
  </section>`;
}

let dzCache = [];
// Once a zone save (or delete) has confirmed, paintDesk("delivery") must NOT
// let a late/failed zones GET wipe the table back to the pre-save list — that
// is exactly what made a successful zone edit look like it never saved.
let dzAuthoritative = false;

async function loadDeliveryZones() {
  const res = window.JA_NET ? await window.JA_NET.api("api/admin/delivery-zones") : null;
  if (res && res.ok && Array.isArray(res.zones)) {
    dzCache = res.zones;
    return dzCache;
  }
  // A failed or empty refetch must never blank a cache the owner just wrote.
  if (dzAuthoritative) return dzCache;
  dzCache = [];
  return dzCache;
}

function zoneError(msg) {
  const el = $("#zone-error");
  if (!el) return;
  el.textContent = msg || "";
  el.hidden = !msg;
}

// Puts the zone editor back to "add a new zone". Shared by Cancel edit, by a
// successful save and by deleting the zone currently being edited, so the
// button can never be left reading "Update zone" over an empty form - that
// stale label is what made a saved zone look like it had not been saved.
function resetZoneForm(form) {
  const f = form || $("#zone-form");
  if (!f) return;
  f.reset();
  if (f.zone_id) f.zone_id.value = "";
  const cancel = $("#zone-cancel");
  if (cancel) cancel.hidden = true;
  const btn = $("#zone-save");
  if (btn) {
    btn.disabled = false;
    btn.textContent = "Save zone";
  }
  zoneError("");
}

function bindDeliveryZones() {
  const form = $("#zone-form");
  if (!form || form.dataset.bound === "1") return;
  form.dataset.bound = "1";
  const block = $("#delivery-zones");
  if (!block) return;

  block.addEventListener("click", async (e) => {
    const del = e.target.closest("[data-zone-del]");
    if (del) {
      const id = del.getAttribute("data-zone-del");
      if (!window.confirm("Delete this delivery zone? Existing orders keep their saved snapshot.")) return;
      const origLabel = del.textContent;
      del.disabled = true;
      del.textContent = "Deleting…";
      let res = null;
      try {
        res = window.JA_NET
          ? await window.JA_NET.api("api/admin/delivery-zones/" + encodeURIComponent(id), { method: "DELETE" })
          : null;
      } catch (err) {
        res = { ok: false, error: (err && err.message) || "Network error while deleting the zone." };
      }
      // The row is about to be re-rendered, so un-stick the button first.
      del.disabled = false;
      del.textContent = origLabel || "Delete";
      if (!res || !res.ok) {
        const msg = (res && res.error) ? String(res.error) : "Could not delete the zone.";
        zoneError(msg);
        JA.toast(msg);
        return;
      }
      dzCache = res.zones || [];
      dzAuthoritative = true;
      // Repaint the card list only. A full desk repaint would rebuild the
      // form above it and throw away whatever the owner was typing.
      paintZoneTable();
      if ((form.zone_id.value || "").trim() === String(id || "").trim()) resetZoneForm(form);
      JA.success("Zone deleted — live now.");
      return;
    }
    const edit = e.target.closest("[data-zone-edit]");
    if (edit) {
      const zid = edit.getAttribute("data-zone-edit");
      const z = dzCache.find((x) => String(x.id) === String(zid));
      if (!z) {
        // The row came from a stale cache - refetch, repaint, then the admin
        // can click Edit again on the row the server actually has.
        loadDeliveryZones().then(() => paintZoneTable()).catch(() => {});
        return;
      }
      form.zone_id.value = z.id;
      form.zone_name.value = z.name || "";
      form.zone_currency.value = z.currency || "CFA";
      form.zone_kind.value = z.kind || "delivery";
      form.zone_fare_min.value = z.fare_min;
      form.zone_fare_max.value = z.fare_max;
      form.zone_sort.value = z.sort_order;
      form.zone_active.value = z.active ? "1" : "0";
      const cancel = $("#zone-cancel");
      if (cancel) cancel.hidden = false;
      const btn = $("#zone-save");
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Update zone";
      }
      zoneError("");
      form.zone_name.focus();
      try {
        if (typeof form.scrollIntoView === "function") form.scrollIntoView({ behavior: "smooth", block: "nearest" });
      } catch (_) { /* scrolling is cosmetic only */ }
    }
  });

  const cancel = $("#zone-cancel");
  if (cancel) cancel.addEventListener("click", () => resetZoneForm(form));

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    zoneError("");
    const btn = $("#zone-save");
    const isUpdate = !!(form.zone_id.value || "").trim();
    const name = (form.zone_name.value || "").trim();
    if (!name) {
      const msg = "Give the zone a name, e.g. Lagos Mainland.";
      zoneError(msg);
      JA.toast(msg);
      form.zone_name.focus();
      return;
    }
    const payload = {
      id: form.zone_id.value || "",
      name: name,
      currency: form.zone_currency.value,
      kind: form.zone_kind.value,
      fare_min: Number(form.zone_fare_min.value || 0),
      fare_max: Number(form.zone_fare_max.value || 0),
      sort_order: Number(form.zone_sort.value || 0),
      active: form.zone_active.value === "1",
    };
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Saving…";
    }
    let res = null;
    try {
      res = window.JA_NET
        ? await window.JA_NET.api("api/admin/delivery-zones", { method: "POST", json: payload })
        : null;
    } catch (err) {
      res = { ok: false, error: (err && err.message) || "Network error while saving the zone." };
    }
    // ALWAYS put the button back, on failure too. Left reading "Saving…" or
    // "Update zone" it is a stale control: it looks busy, or it looks like the
    // edit never landed.
    if (btn) {
      btn.disabled = false;
      btn.textContent = isUpdate ? "Update zone" : "Save zone";
    }
    if (!res || !res.ok) {
      const msg = (res && res.error) ? String(res.error) : "Could not save the zone. Nothing changed.";
      zoneError(msg);
      JA.toast(msg);
      return;
    }
    // The server's list is the truth. Repaint the cards from it immediately,
    // before anything else can repaint, so the new fare is on screen at once.
    dzCache = res.zones || [];
    dzAuthoritative = true;
    paintZoneTable();
    const z = res.zone || (dzCache.find((x) => String(x.id) === String(payload.id || "").toLowerCase()) || null);
    if (z) {
      let fareTxt = "";
      if (z.kind === "pickup") fareTxt = "free pickup";
      else if (z.kind === "quote") fareTxt = "quote";
      else fareTxt = `${Number(z.fare_min || 0).toLocaleString()}–${Number(z.fare_max || 0).toLocaleString()} ${z.currency || payload.currency || ""}`.trim();
      JA.success(`${z.name}: ${fareTxt} saved — live now.`);
    } else {
      JA.success("Zone saved — live now.");
    }
    // Clear the editor WITHOUT paintDesk(): rebuilding the whole delivery desk
    // is what used to swallow the repaint and leave a stale Update button.
    resetZoneForm(form);
  });
}
async function saveSiteConfig(patch) {
  return window.JA_NET ? window.JA_NET.api("api/admin/site", { method: "POST", json: patch }) : Promise.resolve(null);
}

/* ------------------------------------------------------------------ *
 * Customer care & contact information. This is intentionally its own admin
 * card rather than a few retired Site-settings fields: it is the single
 * public source for the phone numbers, email, support details and business
 * contact information painted in the footer, Contact page, FAQ and policies.
 * ------------------------------------------------------------------ */
const CUSTOMER_CARE_FIELDS = [
  "phone_primary", "phone_secondary", "whatsapp", "email",
  "business_contact_info", "support_hours", "support_details",
];
function customerCareSection() {
  return `<details class="admin-settings-section" open>
    <summary>Customer care &amp; contact information</summary>
    <form id="customer-care-form" class="form-grid admin-card" style="margin-top:22px">
      <p class="admin-note full">This is the <strong>live public contact panel</strong>. Save a change here and the footer, Customer Care page, FAQ and policy contact links all use the same details. Add a full WhatsApp link, a number, or leave it blank to keep the store's standard WhatsApp button.</p>
      <div class="field"><label>Primary customer care number</label><input name="phone_primary" maxlength="120" placeholder="+229 68 95 31 10" /></div>
      <div class="field"><label>Additional customer care number</label><input name="phone_secondary" maxlength="120" placeholder="+234 916 167 0236" /></div>
      <div class="field"><label>WhatsApp number or link</label><input name="whatsapp" maxlength="500" placeholder="+229 68 95 31 10 or https://wa.me/22968953110" /></div>
      <div class="field"><label>Customer care email</label><input name="email" type="email" maxlength="254" placeholder="care@example.com" /></div>
      <div class="field"><label>Support hours</label><input name="support_hours" maxlength="120" placeholder="Monday – Saturday, 9am – 6pm" /></div>
      <div class="field"><label>Business contact information / locations</label><textarea name="business_contact_info" maxlength="500" rows="3" placeholder="Lagos, Nigeria&#10;Cotonou, Benin Republic"></textarea></div>
      <div class="field full"><label>Support details</label><textarea name="support_details" maxlength="900" rows="3" placeholder="Tell customers what the care team can help with."></textarea></div>
      <div class="field full"><p class="admin-err" id="customer-care-form-error" hidden></p><button class="btn" id="customer-care-save">Save customer care details</button></div>
    </form>
  </details>`;
}
function bindCustomerCare() {
  const form = $("#customer-care-form"); if (!form || form.dataset.bound === "1") return;
  form.dataset.bound = "1";
  let current = {};
  const repaint = (care) => {
    current = care && typeof care === "object" ? care : {};
    CUSTOMER_CARE_FIELDS.forEach((name) => {
      const el = form.elements.namedItem(name);
      if (el) el.value = current[name] == null ? "" : String(current[name]);
    });
  };
  const initial = (JA.getSiteConfig && JA.getSiteConfig()) || {};
  repaint(initial.customer_care || {});
  timedFetch("api/site", { cache: "no-store" }, 5000).then((r) => r.ok ? r.json() : null)
    .then((d) => repaint((d && d.site && d.site.customer_care) || current)).catch(() => {});
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const errorBox = $("#customer-care-form-error");
    const button = $("#customer-care-save");
    if (errorBox) { errorBox.hidden = true; errorBox.textContent = ""; }
    const customer_care = {};
    CUSTOMER_CARE_FIELDS.forEach((name) => {
      customer_care[name] = String(form.elements.namedItem(name)?.value || "").trim();
    });
    if (button) { button.disabled = true; button.textContent = "Saving…"; }
    let saved = null;
    try {
      saved = window.JA_NET
        ? await window.JA_NET.api("api/admin/customer-care", { method: "POST", json: { customer_care } })
        : null;
    } catch (err) { saved = null; }
    if (button) { button.disabled = false; button.textContent = "Save customer care details"; }
    if (!saved || saved.ok === false) {
      const message = (saved && saved.error) || "Could not save customer care details. No changes were made.";
      if (errorBox) { errorBox.textContent = message; errorBox.hidden = false; }
      JA.toast(message);
      return;
    }
    repaint(saved.customer_care || customer_care);
    // Keep the current Admin bundle's site object in step with the server;
    // new storefront visits read the same object from GET /api/site.
    try {
      const site = { ...((JA.getSiteConfig && JA.getSiteConfig()) || {}), customer_care: saved.customer_care || customer_care };
      if (JA.applySiteConfig) JA.applySiteConfig(site);
    } catch (err) {}
    JA.success("Customer care details saved — live across the storefront now.");
  });
}

const WELCOME_FIELDS = ["welcome_title", "welcome_title_fr", "welcome_body", "welcome_body_fr",
  "welcome_image_url", "welcome_cta_label", "welcome_cta_label_fr", "welcome_cta_href"];
function bindWelcome() {
  const form = $("#welcome-form"); if (!form) return;
  const enabled = $("#welcome-enabled");
  const activeLabel = $("#welcome-active-label");
  const preview = $("#welcome-image-preview");
  let loadedRow = null;
  const setActiveLabel = () => {
    if (!activeLabel || !enabled) return;
    activeLabel.textContent = enabled.checked ? "ON" : "OFF";
    activeLabel.classList.toggle("is-off", !enabled.checked);
  };
  const repaint = (site) => {
    loadedRow = site || {};
    WELCOME_FIELDS.forEach((name) => { const el = form.elements.namedItem(name); if (el) el.value = loadedRow[name] || ""; });
    if (enabled) {
      const active = loadedRow.popup_banner_active;
      enabled.checked = active === undefined || active === null || active === ""
        ? loadedRow.welcome_enabled !== "0"
        : (active === true || String(active) === "1" || String(active).toLowerCase() === "true");
      setActiveLabel();
    }
    const url = loadedRow.welcome_image_url || "";
    if (preview) preview.innerHTML = url ? `<img src="${JA.escape(url)}" alt="Welcome preview" style="max-width:96px;max-height:96px;margin-top:8px" />` : "";
  };
  timedFetch("api/site", { cache: "no-store" }, 5000).then((r) => r.ok ? r.json() : null)
    .then((d) => repaint((d && d.site) || {})).catch(() => {});
  form.elements.namedItem("welcome_image_url")?.addEventListener("input", (e) => {
    if (preview) preview.innerHTML = e.target.value ? `<img src="${JA.escape(e.target.value)}" alt="Welcome preview" style="max-width:96px;max-height:96px;margin-top:8px" />` : "";
  });
  enabled?.addEventListener("change", setActiveLabel);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errorBox = $("#welcome-form-error");
    if (errorBox) { errorBox.hidden = true; errorBox.textContent = ""; }
    const candidate = {};
    WELCOME_FIELDS.forEach((name) => { candidate[name] = String(form.elements.namedItem(name)?.value || "").trim(); });
    const patch = siteFieldPatch(candidate, loadedRow);
    // Keep the legacy text flag in step with the canonical boolean while old
    // storefront bundles roll over. The browser reads popup_banner_active
    // first, so an OFF save prevents the modal from being rendered at all.
    patch.welcome_enabled = enabled && enabled.checked ? "1" : "0";
    patch.popup_banner_active = !!(enabled && enabled.checked);
    try {
      const saved = await saveSiteConfig(patch);
      if (!saved || saved.ok === false) throw new Error((saved && saved.error) || "Could not save welcome pop-up.");
      repaint(saved.site || { ...loadedRow, ...patch });
      if (JA.applySiteConfig) JA.applySiteConfig(saved.site || patch);
      JA.success("Welcome pop-up saved — changes are live on the next page load.");
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (errorBox) { errorBox.textContent = message; errorBox.hidden = false; }
      JA.toast(message);
    }
  });
}

/* ---------------------------------------------------------------- *
 * Social media links (owner request 2026-09-28).
 *
 * Four plain inputs — WhatsApp, Instagram, TikTok, Facebook — saved into
 * the Supabase site_settings row (social_*_url) through the same
 * only-what-changed patch every other settings form uses, so a form that
 * has not loaded the live row yet can never blank a stored link.
 *
 * The logo shown next to each box is NOT hardcoded to the field: it is
 * detected from the address as the owner types (JA.socialNetwork), which
 * is exactly what the storefront footer does when it renders them.
 * ---------------------------------------------------------------- */
const SOCIAL_FIELDS = ["social_whatsapp_url", "social_instagram_url",
  "social_tiktok_url", "social_facebook_url"];
const SOCIAL_FIELD_NETWORK = {
  social_whatsapp_url: "whatsapp", social_instagram_url: "instagram",
  social_tiktok_url: "tiktok", social_facebook_url: "facebook",
};
function socialPreview(form) {
  if (!form) return;
  const names = [];
  SOCIAL_FIELDS.forEach((name) => {
    const input = form.elements.namedItem(name);
    const box = form.querySelector(`[data-social-preview="${name}"]`);
    if (!box) return;
    const fallback = SOCIAL_FIELD_NETWORK[name];
    const value = String((input && input.value) || "").trim();
    // Empty box -> the platform the field stands for; a typed link -> the
    // platform the LINK belongs to.
    const net = value && JA.socialNetwork ? JA.socialNetwork(value, fallback) : fallback;
    box.setAttribute("data-social", net || "");
    box.innerHTML = JA.socialIcon ? JA.socialIcon(net || value, fallback) : "";
    const href = JA.normalizeSocialUrl ? JA.normalizeSocialUrl(value, fallback) : value;
    if (value && href) names.push(`${net || "link"} → ${href}`);
    else if (value && !href) names.push(`${fallback}: hidden`);
  });
  const note = document.getElementById("social-form-preview");
  if (note) {
    note.textContent = names.length
      ? "Recognised: " + names.join("   ·   ")
      : "No custom links yet — the storefront shows the built-in defaults.";
  }
}
function bindSocialLinks() {
  const form = $("#social-form"); if (!form) return;
  let loadedRow = null;
  const repaint = (site) => {
    loadedRow = site || {};
    SOCIAL_FIELDS.forEach((name) => {
      const el = form.elements.namedItem(name);
      if (el) el.value = loadedRow[name] || "";
    });
    socialPreview(form);
  };
  repaint(JA.getSiteConfig ? (JA.getSiteConfig() || {}) : {});
  fetch("api/site", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null))
    .then((d) => repaint((d && d.site) || {})).catch(() => {});
  form.addEventListener("input", () => socialPreview(form));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errorBox = $("#social-form-error");
    if (errorBox) { errorBox.hidden = true; errorBox.textContent = ""; }
    const candidate = {};
    SOCIAL_FIELDS.forEach((name) => {
      candidate[name] = String(form.elements.namedItem(name)?.value || "").trim();
    });
    const patch = siteFieldPatch(candidate, loadedRow);
    if (!Object.keys(patch).length) { JA.toast("Social links are already up to date."); return; }
    try {
      const saved = await saveSiteConfig(patch);
      if (!saved || saved.ok === false) throw new Error((saved && saved.error) || "Could not save the social links.");
      repaint(saved.site || { ...loadedRow, ...patch });
      if (JA.applySiteConfig) JA.applySiteConfig(saved.site || patch);
      if (JA.paintSocialLinks) JA.paintSocialLinks();
      JA.success("Social links saved — live on the storefront now.");
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (errorBox) { errorBox.textContent = message; errorBox.hidden = false; }
      JA.toast(message);
    }
  });
}

function bindBanner() {
  const form = $("#banner-form"); if (!form) return;
  // The row this form was painted from; an empty box can only clear a line
  // that actually had one (same rule as the Settings form).
  let bannerLoaded = null;
  fetch("api/site", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((d) => {
    const site = (d && d.site) || {}; bannerLoaded = site; const conv = $("#conv-banner"); const fr = $("#conv-banner-fr"); const bold = $("#conv-bold");
    if (conv) conv.value = site.convBanner || ""; if (fr) fr.value = site.convBannerFr || ""; if (bold) bold.value = site.convBold || "";
  }).catch(() => {});
  form.addEventListener("submit", async (e) => {
    e.preventDefault(); const fd = new FormData(form);
    const errorBox = $("#banner-form-error");
    if (errorBox) { errorBox.hidden = true; errorBox.textContent = ""; }
    const conv = String(fd.get("convBanner") || "").trim(); const convFr = String(fd.get("convBannerFr") || "").trim(); const bold = String(fd.get("convBold") || "").trim();
    let saved = null;
    try {
      saved = await saveSiteConfig(siteFieldPatch(
        { convBanner: conv, convBannerFr: convFr, convBold: bold }, bannerLoaded));
    } catch (err) {
      // JA_NET normally returns the JSON error body; retain the thrown
      // network/Flask error as well so the admin gets an actionable message.
      const message = err && err.message ? err.message : String(err || "Unknown error");
      if (errorBox) { errorBox.textContent = "Could not save the banner: " + message; errorBox.hidden = false; }
      JA.toast("Could not save the banner: " + message);
      return;
    }
    if (saved && saved.ok !== false) {
      // Repaint from the SERVER's answer (not the form), and re-fill both
      // inputs so what the admin sees is what Supabase stored. applySiteConfig
      // also fires ja:site so every open page (and the admin chrome) picks it up.
      const site = (saved && saved.site) || { convBanner: conv, convBannerFr: convFr, convBold: bold };
      bannerLoaded = site;
      const liveConv = ("convBanner" in site) ? (site.convBanner || "") : conv;
      const liveConvFr = ("convBannerFr" in site) ? (site.convBannerFr || "") : convFr;
      const liveBold = ("convBold" in site) ? (site.convBold || "") : bold;
      const convEl = $("#conv-banner"); const frEl = $("#conv-banner-fr"); const boldEl = $("#conv-bold");
      if (convEl) convEl.value = liveConv;
      if (frEl) frEl.value = liveConvFr;
      if (boldEl) boldEl.value = liveBold;
      try {
        if (JA.applySiteConfig) JA.applySiteConfig(site);
        else if (JA.setBanner) JA.setBanner(liveConv, liveBold, liveConvFr);
      } catch (err) {}
      JA.toast(liveConv || liveConvFr ? "Banner saved — it moves under the header on every page now." : "Banner cleared — default is back.");
    }
    else {
      const message = (saved && saved.error) || "Could not save the banner. No changes were made.";
      if (errorBox) { errorBox.textContent = message; errorBox.hidden = false; }
      JA.toast(message);
    }
  });
}
function paintHeroVideoNow(site) {
  const box = $("#hero-video-now"); const rm = $("#hero-video-remove"); if (!box) return; site = site || {};
  const video = site.heroVideo || ""; const doc = site.heroDoc || ""; const poster = site.heroPoster || "";
  if (video) { box.innerHTML = `<video class="adx-hero-preview" src="${JA.escape(video)}" ${poster ? `poster="${JA.escape(JA.asset(poster))}"` : ""} muted loop playsinline controls preload="metadata"></video><p class="admin-note">This video is live on the homepage right now.</p>`; if (rm) rm.hidden = false; }
  else if (doc) { box.innerHTML = `<a class="media-doc-chip adx-hero-doc" href="${JA.escape(JA.asset(doc))}" target="_blank" rel="noopener">${/\.docx?$/i.test(doc) ? "DOC" : "PDF"}<span>View / Download</span></a><p class="admin-note">This document is linked from the homepage hero.</p>`; if (rm) rm.hidden = false; }
  else if (poster) { box.innerHTML = `<img class="adx-hero-preview" src="${JA.escape(JA.asset(poster))}" alt="Hero poster" /><p class="admin-note">This photo is the homepage hero poster.</p>`; if (rm) rm.hidden = false; }
  else { box.innerHTML = `<p class="empty">No hero asset uploaded — default static hero shows.</p>`; if (rm) rm.hidden = true; }
}
function bindHeroVideo() {
  const file = $("#hero-video-file"); const msg = $("#hero-video-msg"); if (!file) return;
  fetch("api/site", { cache: "no-store" }).then((r) => r.json()).then((d) => {
    const site = (d && d.site) || {};
    // server (Supabase) values are the source of truth for every field
    paintHeroVideoNow(site);
    try { fillSiteForm(site); } catch (e) {}
    // also fill logo/banner preview
    paintBrandingNow(site);
  }).catch(() => paintHeroVideoNow({}));
  file.addEventListener("change", async () => {
    const f = file.files && file.files[0]; if (!f) return;
    if (!window.JA_NET) { JA.toast("Hero upload needs the live server."); return; }
    const isVideo = /^video\//.test(f.type || "") || _VIDEO_EXT.test(String(f.name || ""));
    const cap = isVideo ? 40 * 1024 * 1024 : 15 * 1024 * 1024;
    if (f.size > cap) { if (msg) msg.textContent = "That file is " + (f.size / 1048576).toFixed(1) + " MB. Limit is " + (cap / (1024 * 1024)) + " MB."; JA.toast("Too big."); file.value = ""; return; }
    if (msg) msg.textContent = "Uploading " + (f.name || "asset") + "… keep this tab open.";
    const res = await window.JA_NET.api("api/admin/uploads/hero", { method: "POST", blob: f, field: "file", filename: f.name || "hero.mp4", timeout: 180000, });
    file.value = "";
    if (!res || !res.url) { if (msg) msg.textContent = (res && res.error) || "Upload failed."; JA.toast((res && res.error) || "Could not upload."); return; }
    const freshUrl = bustMediaCache(res.url);
    const patch = res.kind === "video" ? { heroVideo: freshUrl, heroDoc: "", heroPoster: "" } : res.kind === "document" ? { heroVideo: "", heroDoc: freshUrl, heroPoster: "" } : { heroVideo: "", heroPoster: freshUrl, heroDoc: "" };
    const saved = await saveSiteConfig(patch);
    if (saved && saved.ok !== false) { if (msg) msg.textContent = res.kind === "video" ? "Done — homepage hero now plays your video." : res.kind === "document" ? "Done — homepage hero links to your document." : "Done — homepage hero uses your photo."; JA.success("Hero asset is on the homepage."); paintHeroVideoNow(patch); }
    else { if (msg) msg.textContent = (saved && saved.error) || "Uploaded, but saving failed."; }
  });
  $("#hero-video-remove")?.addEventListener("click", async () => {
    if (!confirm("Remove the hero asset? Homepage goes back to default.")) return;
    // Explicit clear: an empty value alone means "leave what is stored".
    const saved = await saveSiteConfig({ _clear: ["heroVideo", "heroDoc", "heroPoster"] });
    if (saved && saved.ok !== false) { JA.success("Hero removed."); paintHeroVideoNow({}); if (msg) msg.textContent = ""; } else JA.toast((saved && saved.error) || "Could not remove.");
  });
}
function paintBrandingNow(site) {
  site = site || {};
  const logoBox = $("#logo-now"); const logoRm = $("#logo-remove");
  const bannerBox = $("#shop-banner-now"); const bannerRm = $("#shop-banner-remove");
  const form = $("#set-form");
  // canonical site_settings column wins; the legacy alias is only a fallback
  const logoUrl = site.site_logo_url || site.logoUrl || "";
  const shopBannerUrl = site.shop_banner_url || site.shopBannerUrl || "";
  if (logoBox) {
    if (logoUrl) {
      logoBox.innerHTML = `<img class="adx-logo-preview" src="${JA.escape(JA.asset(logoUrl))}" alt="Logo" /><p class="admin-note">Live logo now.</p>`;
      if (logoRm) logoRm.hidden = false;
      if (form) form.dataset.logoUrl = logoUrl;
      if (form && form.elements && form.elements.site_logo_url) form.elements.site_logo_url.value = logoUrl;
    } else {
      logoBox.innerHTML = `<p class="empty">No custom logo — default logo.jpg shows. Upload to change sitewide.</p>`;
      if (logoRm) logoRm.hidden = true;
      if (form) form.dataset.logoUrl = "";
    }
  }
  if (bannerBox) {
    if (shopBannerUrl) {
      bannerBox.innerHTML = `<img class="adx-logo-preview" style="width:200px" src="${JA.escape(JA.asset(shopBannerUrl))}" alt="Shop banner" /><p class="admin-note">Live shop banner now.</p>`;
      if (bannerRm) bannerRm.hidden = false;
      if (form) form.dataset.shopBannerUrl = shopBannerUrl;
    } else {
      bannerBox.innerHTML = `<p class="empty">No custom shop banner — wordmark-bg.jpg shows. Upload to change sitewide.</p>`;
      if (bannerRm) bannerRm.hidden = true;
      if (form) form.dataset.shopBannerUrl = "";
    }
  }
}
function bindSiteBranding() {
  const logoFile = $("#logo-file"); const bannerFile = $("#shop-banner-file"); const msg = $("#branding-msg");
  const form = $("#set-form");
  if (!logoFile && !bannerFile) return;
  if (logoFile) {
    logoFile.addEventListener("change", async () => {
      const f = logoFile.files && logoFile.files[0]; if (!f) return;
      if (!window.JA_NET) { JA.toast("Logo upload needs live server."); return; }
      if (msg) msg.textContent = "Uploading logo…";
      // Squeeze first, then measure: a phone original never trips the 6 MB cap.
      const logoImg = await compressImageFile(f, { maxSize: 1200 });
      if ((logoImg.blob || f).size > 6 * 1024 * 1024) { JA.toast("Logo too big — 6 MB max."); logoFile.value = ""; if (msg) msg.textContent = ""; return; }
      try {
        const res = await window.JA_NET.api("api/admin/uploads/image", { method: "POST", blob: logoImg.blob || f, field: "file", filename: logoImg.filename || f.name || "logo.jpg", timeout: 60000 });
        if (res && res.url) {
          const freshUrl = bustMediaCache(res.url);
          const saved = await saveSiteConfig({ logoUrl: freshUrl });
          if (saved && saved.ok !== false) {
            JA.success("Logo saved — live sitewide now.");
            if (msg) msg.textContent = "Logo live now.";
            if (form) form.dataset.logoUrl = freshUrl;
            // repaint from the server-confirmed row (canonical site_logo_url)
            paintBrandingNow(saved.site || { logoUrl: freshUrl });
          } else {
            const m = (saved && saved.error) || "Uploaded, but the logo could not be saved. No changes were made.";
            if (msg) msg.textContent = m; JA.toast(m);
          }
        } else JA.toast((res && res.error) || "Logo upload failed.");
      } catch (e) { JA.toast("Logo upload failed."); }
      logoFile.value = "";
    });
  }
  if (bannerFile) {
    bannerFile.addEventListener("change", async () => {
      const f = bannerFile.files && bannerFile.files[0]; if (!f) return;
      if (!window.JA_NET) { JA.toast("Banner upload needs live server."); return; }
      if (msg) msg.textContent = "Uploading shop banner…";
      // Same squeeze as every other picture: 1200px WebP/JPEG before the wire.
      const bannerImg = await compressImageFile(f, { maxSize: 1200 });
      if ((bannerImg.blob || f).size > 6 * 1024 * 1024) { JA.toast("Banner too big — 6 MB max."); bannerFile.value = ""; if (msg) msg.textContent = ""; return; }
      try {
        const res = await window.JA_NET.api("api/admin/uploads/image", { method: "POST", blob: bannerImg.blob || f, field: "file", filename: bannerImg.filename || f.name || "banner.jpg", timeout: 60000 });
        if (res && res.url) {
          const freshUrl = bustMediaCache(res.url);
          const saved = await saveSiteConfig({ shopBannerUrl: freshUrl });
          if (saved && saved.ok !== false) {
            JA.success("Shop banner saved — live sitewide now.");
            if (msg) msg.textContent = "Shop banner live now.";
            if (form) form.dataset.shopBannerUrl = freshUrl;
            // repaint from the server-confirmed row (canonical shop_banner_url)
            paintBrandingNow(saved.site || { shopBannerUrl: freshUrl });
          } else {
            const m = (saved && saved.error) || "Uploaded, but the banner could not be saved. No changes were made.";
            if (msg) msg.textContent = m; JA.toast(m);
          }
        } else JA.toast((res && res.error) || "Banner upload failed.");
      } catch (e) { JA.toast("Banner upload failed."); }
      bannerFile.value = "";
    });
  }
  $("#logo-remove")?.addEventListener("click", async () => {
    if (!confirm("Remove custom logo? Default returns.")) return;
    const saved = await saveSiteConfig({ _clear: ["logoUrl"] });
    if (saved && saved.ok !== false) { JA.toast("Logo removed."); paintBrandingNow(saved.site || {}); if (form) form.dataset.logoUrl = ""; if (form && form.elements && form.elements.site_logo_url) form.elements.site_logo_url.value = ""; }
    else JA.toast((saved && saved.error) || "Could not remove the logo. No changes were made.");
  });
  $("#shop-banner-remove")?.addEventListener("click", async () => {
    if (!confirm("Remove custom shop banner? Default returns.")) return;
    const saved = await saveSiteConfig({ _clear: ["shopBannerUrl"] });
    if (saved && saved.ok !== false) { JA.toast("Shop banner removed."); paintBrandingNow(saved.site || {}); if (form) form.dataset.shopBannerUrl = ""; }
    else JA.toast((saved && saved.error) || "Could not remove the banner. No changes were made.");
  });
}


// ---- Pinned bottom dock helpers (owner directive 2026-09-12) --------------
// The dock stays position:fixed at every width. Two behaviours keep it from
// ever getting in the way: tapping outside the dock/sheet closes the "More"
// sheet, and while the phone keyboard is open (focus inside a field) both the
// dock and the sheet slide out of view so they can never cover the input
// being typed in - the regression that originally forced the bar in-flow.
(function () {
  // Tapping anywhere outside the dock / sheet closes the "More" sheet.
  document.addEventListener("click", (e) => {
    if (!e.target || !e.target.closest) return;
    if (e.target.closest(".admin-app-nav") || e.target.closest(".admin-more-sheet")) return;
    const sheet = document.getElementById("admin-more-sheet");
    const btn = document.querySelector("[data-admin-more]");
    if (sheet && !sheet.hidden) {
      sheet.hidden = true;
      if (btn) btn.setAttribute("aria-expanded", "false");
    }
  });

  const KB = "admin-kb-open";
  const isField = (el) => !!el && /^(input|select|textarea)$/i.test(el.tagName || "");
  document.addEventListener("focusin", (e) => {
    if ((document.body.dataset.page || "") !== "admin") return;
    if (isField(e.target)) document.body.classList.add(KB);
  });
  document.addEventListener("focusout", (e) => {
    if ((document.body.dataset.page || "") !== "admin") return;
    if (!isField(e.target)) return;
    // Wait for the next tick: moving focus between two fields keeps the dock
    // tucked away instead of flashing it back for a single frame.
    setTimeout(() => {
      if (!isField(document.activeElement)) document.body.classList.remove(KB);
    }, 80);
  });
})();

/** Apply a ?return_url=/admin/products?category=bags&page=2 deep link (or the
 *  loose un-encoded spelling) so a reload / shared link reopens the exact
 *  products list position. Returns the requested desk, if any. */
// Real URLs under /admin: the shell is one file for every desk, so the path
// is what the browser shows while the portal picks the tab. Deep links keep
// working exactly as before via ?desk=/?tab= - a path only ever ADDS a way in.
const ADMIN_PATH_DESKS = {
  // The portal opens on Home - today's sales, profit, new orders and what is
  // left to deliver - because that is the page the owner opens on her phone.
  // Traffic is still one tap away and keeps its own deep link.
  "": "home", analytics: "analytics", products: "products",
  orders: "orders", sales: "sales", marketing: "marketing",
  "marketing/broadcast": "marketing", categories: "categories",
  delivery: "delivery", settings: "settings", account: "account",
};

function adminPathDesk(pathname) {
  const raw = String(pathname || "").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
  if (raw === "admin.html" || raw === "admin") return "home";
  if (!raw.startsWith("admin")) return "";
  return ADMIN_PATH_DESKS[raw.slice("admin".length).replace(/^\/+/, "")] || "";
}

function applyAdminDeepLink() {
  let desk = "";
  let state = {};
  let wantedId = "";
  // A real path wins over nothing, and loses to nothing: /admin/marketing/
  // broadcast is the URL the owner asked for, so it opens the Marketing desk.
  const pathDesk = adminPathDesk(window.location.pathname);
  if (pathDesk) desk = pathDesk;
  try {
    const search = new URLSearchParams(window.location.search);
    let target = search.get("return_url") || search.get("returnUrl") || "";
    // Loose spelling: ?return_url=/admin/products?category=bags&page=2 - the
    // inner "&" split off into sibling params. Re-attach any list-state
    // siblings so the full position survives.
    if (target && !target.includes("page") && search.get("page")) {
      target += "&page=" + search.get("page");
    }
    if (target && !target.includes("category") && !target.includes("cat") && search.get("category")) {
      target += "&category=" + search.get("category");
    }
    if (target && !target.includes("q=") && search.get("q")) {
      target += "&q=" + search.get("q");
    }
    if (target && !target.includes("view=") && search.get("view")) {
      target += "&view=" + search.get("view");
    }
    // ...and the two controls added 2026-11-23 (stock filter, date sort), so a
    // send-to-myself link still opens the exact restock list it was copied from.
    if (target && !target.includes("stock=") && search.get("stock")) {
      target += "&stock=" + search.get("stock");
    }
    if (target && !target.includes("sort=") && search.get("sort")) {
      target += "&sort=" + search.get("sort");
    }
    // /admin/products?id=<ID> (the link the low-stock drawer uses) opens that
    // product's editor directly. It may arrive on its own or inside a
    // return_url, so both spellings are read.
    wantedId = String(search.get("id") || search.get("product") || search.get("edit") || "").trim();
    // A ?desk=/?tab= in the URL still wins; the path is the fallback, so an
    // old bookmark keeps working exactly as it did.
    desk = search.get("desk") || search.get("tab") || desk;
    if (target) {
      const parsed = productsStateFromUrl(target);
      if (Object.keys(parsed).length) { state = parsed; desk = desk || "products"; }
    } else if (desk === "products") {
      state = productsStateFromUrl(window.location.search);
    }
  } catch (e) { return ""; }
  if (Object.keys(state).length) applyProductsState(state);
  if (state.id) wantedId = wantedId || String(state.id);
  if (wantedId) {
    // Never open an editor for a row that no longer exists: the admin would
    // land on an empty "new product" form with no explanation.
    if (JA.product && JA.product(wantedId)) editingId = wantedId;
    else if (JA.toast) JA.toast("That product is no longer in the catalogue.");
    desk = "products";
  }
  return desk;
}

let __adminAutoSyncBusy = false;
function updateProductsSyncBanner() {
  const banner = document.getElementById("products-sync-banner");
  const note = document.getElementById("products-sync-note");
  const pending = JA.syncPending ? JA.syncPending() : 0;
  if (note) {
    note.textContent = `${pending} product change(s) saved on this device are waiting to sync to the live website.`;
  }
  if (banner) banner.hidden = !pending;
}

async function autoSyncAdminPending(quiet = true) {
  if (__adminAutoSyncBusy) return false;
  const before = JA.syncPending ? JA.syncPending() : 0;
  if (!before) {
    updateProductsSyncBanner();
    return false;
  }
  __adminAutoSyncBusy = true;
  const btn = document.getElementById("sync-products-now");
  if (btn) { btn.disabled = true; btn.textContent = "Syncing…"; }
  try {
    if (window.JA_NET && typeof window.JA_NET.flush === "function") {
      await window.JA_NET.flush(true);
    }
    const netPending = window.JA_NET && typeof window.JA_NET.pending === "function"
      ? window.JA_NET.pending() : 0;
    const totalPending = JA.syncPending ? JA.syncPending() : 0;
    if (totalPending > netPending && typeof JA.retryStrandedProducts === "function") {
      await JA.retryStrandedProducts();
    }
    const after = JA.syncPending ? JA.syncPending() : 0;
    if (after === 0) {
      if (typeof JA.reloadCatalog === "function") {
        try { await JA.reloadCatalog(); } catch (e) {}
      }
      if (!editingId && document.getElementById("prod-grid")) {
        renderProdGrid();
        bindProdGridEvents();
      }
      JA.success("Synced pending product(s) to the live store.");
      return true;
    }
    if (!quiet) {
      JA.toast(`${after} change(s) still waiting to sync. Check your connection and try again.`);
    }
    return false;
  } catch (err) {
    if (!quiet) {
      JA.toast((err && err.message) || "Could not sync pending changes yet. Try again.");
    }
    return false;
  } finally {
    __adminAutoSyncBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = "Sync to live store"; }
    updateProductsSyncBanner();
  }
}

async function bootAdmin() {
  const root = document.getElementById("admin-root");
  if (root) root.innerHTML = `<div class="admin-live-loading" role="status" aria-live="polite"><div class="catalog-skeleton-head"></div><div class="catalog-skeleton-grid">${"<i></i>".repeat(6)}</div><strong>Loading live catalogue and stock…</strong></div>`;
  // JA.ready is now the uncached api/catalog request. No product title, image
  // or stock count is rendered until that authoritative response resolves.
  try { await JA.ready; } catch (e) {}
  JA.mountChrome();
  await (JA.loadServerCategories ? JA.loadServerCategories() : Promise.resolve());
  try { bindSeasonPicker(); } catch (e) {}
  const ok = await JA.isAdmin();
  if (ok) {
    const desk = applyAdminDeepLink();
    paintDesk(TAB_TITLES[desk] ? desk : "home");
    if (/\/admin\/marketing\/broadcast\/?$/.test(window.location.pathname || "")) {
      // Straight to the hub, the section the URL names.
      try { document.getElementById("mk-hub-card")?.scrollIntoView({ block: "start" }); } catch (e) {}
    }
    // A deep-linked products desk must show its filters, not just carry them.
    if (desk === "products" && !editingId) {
      const sel = document.getElementById("prod-cat");
      if (sel && (dashCat || prodCatSel)) sel.value = dashCat || prodCatSel;
      const sortSel = document.getElementById("prod-sort");
      if (sortSel) sortSel.value = prodSort || "newest";
    }
    void autoSyncAdminPending(true);
  } else paintLogin();
}
document.addEventListener("DOMContentLoaded", bootAdmin);
window.addEventListener("online", () => {
  if (!editingId && !document.getElementById("login-form")) void autoSyncAdminPending(true);
});
if (window.JA_NET && typeof window.JA_NET.onStatus === "function") {
  window.JA_NET.onStatus(() => { updateProductsSyncBanner(); });
}

/* ================================================== fresh data on refocus
 *
 * The products list is fetched once at boot: writes made by ANOTHER admin
 * (or any API integration) never appear in a tab that stays open - the
 * desk keeps rendering a frozen catalogue until someone reloads. When the
 * tab comes back to the foreground, quietly refetch it. Never while an
 * editor is open - a repaint would throw away the admin's in-progress edits -
 * and throttled to one refetch per minute so a fidgety tab-switcher cannot
 * hammer the API.
 */
let __lastCatalogRefetchAt = 0;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (editingId) return;                              // never repaint under an open editor
  if (document.getElementById("login-form")) return;  // not signed in yet
  const now = Date.now();
  if (now - __lastCatalogRefetchAt < 60000) return;
  __lastCatalogRefetchAt = now;
  if (typeof JA.reloadCatalog !== "function") return;
  const hadGrid = !!document.getElementById("prod-grid");
  JA.reloadCatalog()
    .then(() => {
      // Re-render the products grid with the fresh rows, keeping the
      // admin's current search / page / category exactly as they were.
      if (hadGrid && !editingId) { renderProdGrid(); bindProdGridEvents(); }
    })
    .catch(() => {});
});
;
/* ========================================================================
 * DEALS — the Admin campaign manager
 *
 * Everything on /deals is configured HERE: the deal type (flash sale,
 * midnight sale, combo, tiered price reduction, BOGO, coupon, or a custom
 * promo the owner types), the occasion (any preset - New Year, Valentine,
 * Gifting, Easter, Back to School, Boyfriend Day, Girlfriend Day, Kids'
 * Birthdays - or free text), and an optional ON/OFF countdown (a fixed
 * date/time, or a repeating daily midnight window).
 *
 * The composer never invents a stored shape: it posts the same campaign
 * object deals.py validates and serves back, so what the owner sees here is
 * exactly what the storefront renders.
 * ====================================================================== */
const DEAL_FALLBACK_TYPES = [
  ["flash_sale", "Flash Sale"],
  ["midnight_sale", "Midnight Sale"],
  ["combo", "Combo Deals"],
  ["price_reduction", "Price Reduction / Tiered Bulk"],
  ["bogo", "Buy One, Get One"],
  ["coupon", "Discount Coupon"],
  ["custom", "Custom Typed Promo"],
];
const DEAL_FALLBACK_OCCASIONS = [
  "New Year", "Valentine", "Gifting", "Easter", "Back to School",
  "Boyfriend Day", "Girlfriend Day", "Kids' Birthdays",
];
const DEAL_FALLBACK_DURATIONS = [
  ["24h", "24 hours"], ["3d", "3 days"], ["7d", "7 days"],
  ["14d", "14 days"], ["30d", "30 days"], ["open", "Open-ended"],
];
const DEAL_FALLBACK_SEASONS = [
  ["off", "Off (clean baseline)"],
  ["christmas_new_year", "Christmas & New Year"],
  ["valentines", "Valentine's Day"],
  ["easter", "Easter"],
  ["mothers_day", "Mother's Day"],
  ["fathers_day", "Father's Day"],
  ["childrens_day", "Children's Day"],
  ["boyfriends_day", "Boyfriend's Day / National Gifting"],
  ["harmattan", "Harmattan / Dry Season Edit"],
  ["independence", "Nigeria & Benin Independence"],
  ["black_friday", "Black Friday / Year-End Clearance"],
  ["custom", "Custom occasion"],
];
// A countdown may only ever attach to an urgency campaign (owner rule).
const DEAL_URGENCY_TYPES = ["flash_sale", "midnight_sale", "bogo"];
let dealPresets = {
  types: DEAL_FALLBACK_TYPES.map(([id, label]) => ({ id, label })),
  occasions: DEAL_FALLBACK_OCCASIONS.slice(),
  durations: DEAL_FALLBACK_DURATIONS.map(([id, label]) => ({ id, label })),
  seasons: DEAL_FALLBACK_SEASONS.map(([id, label]) => ({ id, label })),
};
let dealBulkRows = [];
let dealRows = [];

function dealTypeLabel(id) {
  const hit = (dealPresets.types || []).find((row) => row.id === id);
  return hit ? hit.label : (id || "Deal");
}

function dealFormHTML(campaign) {
  const c = campaign || {};
  const types = (dealPresets.types && dealPresets.types.length)
    ? dealPresets.types : DEAL_FALLBACK_TYPES.map(([id, label]) => ({ id, label }));
  const occasions = (dealPresets.occasions && dealPresets.occasions.length)
    ? dealPresets.occasions : DEAL_FALLBACK_OCCASIONS;
  const tiers = Array.isArray(c.tiers) && c.tiers.length ? c.tiers : [{ qty: 2, percent: 5 }];
  return `<form class="deal-form admin-card" data-deal-form autocomplete="off">
    <input type="hidden" name="id" value="${JA.escape(c.id || "")}" />
    <div class="field">
      <label for="deal-type">Deal type</label>
      <select id="deal-type" name="type">
        ${types.map((row) => `<option value="${JA.escape(row.id)}"${(c.type || "flash_sale") === row.id ? " selected" : ""}>${JA.escape(row.label)}</option>`).join("")}
      </select>
    </div>
    <div class="field">
      <label for="deal-custom-type">Custom type (only for “Custom Typed Promo”)</label>
      <input id="deal-custom-type" name="customType" maxlength="80" placeholder="e.g. Weekend Bundle" value="${JA.escape(c.customType || "")}" />
    </div>
    <div class="field">
      <label for="deal-status">Status</label>
      <select id="deal-status" name="status">
        <option value="draft"${(c.status || (c.id ? "live" : "draft")) === "draft" ? " selected" : ""}>Draft — OFF (not on /deals)</option>
        <option value="live"${(c.status || (c.id ? "live" : "draft")) === "live" ? " selected" : ""}>Live — ON</option>
      </select>
      <p class="hint">New promos start as a Draft. Nothing reaches the storefront until you switch it to Live.</p>
    </div>
    <div class="field">
      <label for="deal-second-percent">BOGO — discount on the 2nd item (%)</label>
      <input id="deal-second-percent" name="secondPercent" type="number" min="0" max="100" step="1" value="${Number(c.secondPercent) || 0}" />
      <p class="hint">100 = the second item is free. Used by “Buy One, Get One”.</p>
    </div>
    <div class="field">
      <label for="deal-season">Link to a season (optional)</label>
      <select id="deal-season" name="season">
        <option value=""${!c.season ? " selected" : ""}>No season link</option>
        ${((dealPresets.seasons || DEAL_FALLBACK_SEASONS.map(([id, label]) => ({ id, label })))
          .filter((row) => row.id && row.id !== "off")
          .map((row) => `<option value="${JA.escape(row.id)}"${c.season === row.id ? " selected" : ""}>${JA.escape(row.label)}</option>`).join(""))}
      </select>
    </div>
    <div class="field full">
      <label for="deal-occasion">Occasion</label>
      <input id="deal-occasion" name="occasion" maxlength="80" list="deal-occasion-list" placeholder="Pick a preset or type any occasion" value="${JA.escape(c.occasion || "")}" />
      <datalist id="deal-occasion-list">${occasions.map((o) => `<option value="${JA.escape(o)}"></option>`).join("")}</datalist>
      <div class="deal-occasions" data-deal-occasions>${occasions.map((o) => `<button type="button" data-occasion="${JA.escape(o)}" class="${c.occasion === o ? "is-on" : ""}">${JA.escape(o)}</button>`).join("")}</div>
      <p class="hint">Anything you type is kept exactly as written — no release needed for a new occasion.</p>
    </div>
    <div class="field">
      <label for="deal-title">Card title</label>
      <input id="deal-title" name="title" maxlength="120" placeholder="New Year deals &amp; drops" value="${JA.escape(c.title || "")}" />
    </div>
    <div class="field">
      <label for="deal-subtitle">Subtitle</label>
      <input id="deal-subtitle" name="subtitle" maxlength="140" placeholder="Midnight &amp; combo specials" value="${JA.escape(c.subtitle || "")}" />
    </div>
    <div class="field">
      <label for="deal-headline">Editorial headline</label>
      <input id="deal-headline" name="headline" maxlength="160" placeholder="Midnight hours, softer prices" value="${JA.escape(c.headline || "")}" />
    </div>
    <div class="field full">
      <label for="deal-pitch">Editorial pitch</label>
      <textarea id="deal-pitch" name="pitch" maxlength="400" rows="2" placeholder="A short paragraph in your own voice — it sits under the headline on /deals.">${JA.escape(c.pitch || "")}</textarea>
    </div>
    <div class="field full">
      <label for="deal-description">Description (short)</label>
      <textarea id="deal-description" name="description" maxlength="600" rows="3">${JA.escape(c.description || "")}</textarea>
    </div>
    <div class="field">
      <label for="deal-badge">Badge text (optional)</label>
      <input id="deal-badge" name="badge" maxlength="40" placeholder="Best Seller" value="${JA.escape(c.badge || "")}" />
    </div>
    <div class="field">
      <label for="deal-percent">Discount % off (0 = none)</label>
      <input id="deal-percent" name="percent" type="number" min="0" max="90" step="1" value="${Number(c.percent) || 0}" />
    </div>
    <div class="field">
      <label for="deal-code">Coupon / promo code</label>
      <input id="deal-code" name="code" maxlength="32" placeholder="JAURA10" value="${JA.escape(c.code || "")}" />
    </div>
    <div class="field">
      <label for="deal-cta-label">Button label</label>
      <input id="deal-cta-label" name="ctaLabel" maxlength="40" placeholder="Browse All Products" value="${JA.escape(c.ctaLabel || "")}" />
    </div>
    <div class="field">
      <label for="deal-cta-href">Button link</label>
      <input id="deal-cta-href" name="ctaHref" maxlength="400" placeholder="shop.html" value="${JA.escape(c.ctaHref || "")}" />
    </div>
    <div class="field">
      <label for="deal-image">Card image URL (optional)</label>
      <input id="deal-image" name="image" maxlength="600" placeholder="Leave blank to use the first product photo" value="${JA.escape(c.image || "")}" />
    </div>
    <div class="field">
      <label for="deal-products">Product IDs (comma separated)</label>
      <input id="deal-products" name="productIds" maxlength="1200" placeholder="jau-001, jau-004" value="${JA.escape((c.productIds || []).join(", "))}" />
      <p class="hint">These products ride inside the deal card with their own photos and Add to Cart.</p>
    </div>
    <div class="field full">
      <label>Tiered bulk discounts (e.g. 15+ pcs = 10% off)</label>
      <div class="deal-tiers-rows" data-deal-tier-rows>
        ${tiers.map((tier) => dealTierRowHTML(tier)).join("")}
      </div>
      <div class="deal-admin__actions"><button type="button" class="btn btn-line" data-deal-add-tier>+ Add tier</button></div>
    </div>
    <div class="field">
      <label for="deal-countdown">Countdown target</label>
      <select id="deal-countdown" name="countdown">
        <option value="off"${(c.countdown || "off") === "off" ? " selected" : ""}>OFF</option>
        <option value="datetime"${c.countdown === "datetime" ? " selected" : ""}>Until a date &amp; time</option>
        <option value="midnight"${c.countdown === "midnight" ? " selected" : ""}>Daily midnight window</option>
      </select>
    </div>
    <div class="field">
      <label><input type="checkbox" name="showCountdown" data-deal-countdown-toggle ${c.showCountdown ? "checked" : ""} /> Show the countdown badge</label>
      <p class="hint" data-deal-countdown-note>Optional, and only for Flash Sale, Midnight Sale and BOGO. Bulk discounts and seasonal presets never carry a clock.</p>
    </div>
    <div class="field">
      <label for="deal-priority">Priority (higher shows first)</label>
      <input id="deal-priority" name="priority" type="number" min="-100" max="100" step="1" value="${Number(c.priority) || 0}" />
    </div>
    <div class="field">
      <label for="deal-duration">Schedule preset</label>
      <select id="deal-duration" name="duration">
        ${((dealPresets.durations || DEAL_FALLBACK_DURATIONS.map(([id, label]) => ({ id, label })))
          .map((row) => `<option value="${JA.escape(row.id)}"${(c.duration || "open") === row.id ? " selected" : ""}>${JA.escape(row.label)}</option>`).join(""))}
      </select>
      <p class="hint">Counted from the moment you save. A typed end date always wins over the preset.</p>
    </div>
    <div class="field">
      <label for="deal-starts">Starts (optional)</label>
      <input id="deal-starts" name="startsAt" type="datetime-local" value="${dealLocalValue(c.startsAt)}" />
    </div>
    <div class="field">
      <label for="deal-ends">Ends (optional)</label>
      <input id="deal-ends" name="endsAt" type="datetime-local" value="${dealLocalValue(c.endsAt)}" />
    </div>
    <div class="field">
      <label for="deal-daily-start">Daily window starts</label>
      <input id="deal-daily-start" name="dailyStart" type="time" value="${JA.escape(c.dailyStart || "00:00")}" />
    </div>
    <div class="field">
      <label for="deal-daily-end">Daily window ends</label>
      <input id="deal-daily-end" name="dailyEnd" type="time" value="${JA.escape(c.dailyEnd || "23:59")}" />
    </div>
    <div class="field full">
      <p class="hint" data-deal-msg></p>
    </div>
    <div class="field full deal-admin__actions">
      <button type="submit" class="btn" data-deal-save>Save campaign</button>
      <button type="button" class="btn btn-line" data-deal-reset>New campaign</button>
      <a class="btn btn-line" href="deals.html" target="_blank" rel="noopener">Preview /deals</a>
    </div>
  </form>`;
}

function dealTierRowHTML(tier) {
  return `<div class="row" data-deal-tier>
    <input name="tierQty" type="number" min="2" step="1" value="${Number(tier && tier.qty) || 2}" aria-label="Quantity" />
    <input name="tierPercent" type="number" min="1" max="90" step="1" value="${Number(tier && tier.percent) || 5}" aria-label="Percent off" />
    <button type="button" class="btn btn-line" data-deal-drop-tier aria-label="Remove tier">×</button>
  </div>`;
}

function dealLocalValue(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function dealsPanel() {
  return `<div class="deal-admin">
    <div class="deal-admin__intro">
      <h2>Deals engine</h2>
      <p>Configure any occasion and any deal type. The storefront’s /deals page shows a live stack of what is running; when nothing is running it keeps its warm card and a compact shelf of your tiered bulk items and gift picks.</p>
    </div>
    <div class="deal-admin__grid">
      <div data-deal-form-host>${dealFormHTML({})}</div>
      <div>
        <div class="section-head"><div><div class="kicker">Live, draft &amp; scheduled</div><h3>Your campaigns</h3></div></div>
        <div class="deal-list" data-deal-list><p class="admin-note">Loading…</p></div>
      </div>
    </div>
    <div class="deal-bulk-admin admin-card">
      <div class="section-head"><div><div class="kicker">Automatic catalogue scan</div><h3>Bulk discounts found right now</h3></div></div>
      <p class="admin-note">Every product already carrying its own tier rule is listed here automatically — there is nothing to configure. Pin one to the top of /deals, exclude it from the listing (its discount still applies at checkout), or give it your own label.</p>
      <div data-deal-bulk-list><p class="admin-note">Scanning the catalogue…</p></div>
    </div>
  </div>`;
}

function readDealForm(form) {
  if (!form) return null;
  const val = (name) => {
    const el = form.querySelector(`[name="${name}"]`);
    return el ? String(el.value || "").trim() : "";
  };
  const tiers = Array.from(form.querySelectorAll("[data-deal-tier]")).map((row) => ({
    qty: Number(row.querySelector('[name="tierQty"]').value) || 0,
    percent: Number(row.querySelector('[name="tierPercent"]').value) || 0,
  })).filter((tier) => tier.qty >= 2 && tier.percent > 0);
  const iso = (name) => {
    const raw = val(name);
    if (!raw) return "";
    const d = new Date(raw);
    return isNaN(d.getTime()) ? "" : d.toISOString();
  };
  return {
    id: val("id"),
    type: val("type") || "flash_sale",
    customType: val("customType"),
    occasion: val("occasion"),
    title: val("title"),
    subtitle: val("subtitle"),
    description: val("description"),
    badge: val("badge"),
    percent: Number(val("percent")) || 0,
    code: val("code"),
    ctaLabel: val("ctaLabel"),
    ctaHref: val("ctaHref"),
    image: val("image"),
    productIds: val("productIds").split(/[\s,]+/).filter(Boolean),
    tiers,
    countdown: val("countdown") || "off",
    priority: Number(val("priority")) || 0,
    startsAt: iso("startsAt"),
    endsAt: iso("endsAt"),
    dailyStart: val("dailyStart") || "00:00",
    dailyEnd: val("dailyEnd") || "23:59",
    // Draft/live is the switch the server honours; `active` is only kept for
    // a row whose status was never posted.
    status: val("status") === "live" ? "live" : "draft",
    duration: val("duration") || "open",
    headline: val("headline"),
    pitch: val("pitch"),
    secondPercent: Number(val("secondPercent")) || 0,
    season: val("season"),
    showCountdown: !!(form.querySelector('[name="showCountdown"]') || {}).checked,
  };
}

function paintDealList(rows) {
  const host = document.querySelector("[data-deal-list]");
  if (!host) return;
  dealRows = Array.isArray(rows) ? rows : [];
  if (!dealRows.length) {
    host.innerHTML = `<p class="admin-note">No campaigns yet. Fill the composer and save the first one — /deals currently shows its warm empty state.</p>`;
    return;
  }
  host.innerHTML = dealRows.map((row) => {
    const state = (row.state || {});
    const phase = state.phase || (state.live ? "live" : "paused");
    const cls = state.live ? "is-live" : (phase === "paused" ? "is-paused" : "");
    const countdown = row.countdown && row.countdown !== "off" && row.showCountdown
      ? ` · countdown ${row.countdown === "midnight" ? "daily " + row.dailyStart + "–" + row.dailyEnd : "until " + (row.endsAt || row.startsAt || "—")}`
      : "";
    const tiers = (row.tiers || []).map((t) => `${t.qty}+ = ${t.percent}%`).join(", ");
    return `<div class="deal-list__row">
      <div>
        <strong>${JA.escape(row.title || "Deal")}</strong>
        <small>${JA.escape(row.occasion || dealTypeLabel(row.type))} · ${JA.escape(dealTypeLabel(row.type))}${row.percent ? " · " + Number(row.percent) + "% off" : ""}${tiers ? " · " + JA.escape(tiers) : ""}${countdown ? " · " + JA.escape(countdown) : ""}</small>
      </div>
      <div>
        <span class="deal-list__state ${cls}">${JA.escape(row.status === "draft" ? "draft — off" : (state.live ? "live" : phase))}</span>
        <div class="deal-admin__actions">
          <button type="button" class="btn btn-line" data-deal-edit="${JA.escape(row.id)}">Load</button>
          <button type="button" class="btn btn-line" data-deal-delete="${JA.escape(row.id)}">Delete</button>
        </div>
      </div>
    </div>`;
  }).join("");
  host.querySelectorAll("[data-deal-edit]").forEach((btn) => {
    btn.onclick = () => {
      const row = dealRows.find((r) => r.id === btn.getAttribute("data-deal-edit"));
      const box = document.querySelector("[data-deal-form-host]");
      if (row && box) { box.innerHTML = dealFormHTML(row); bindDeals(); }
    };
  });
  host.querySelectorAll("[data-deal-delete]").forEach((btn) => {
    btn.onclick = () => deleteDeal(btn.getAttribute("data-deal-delete"));
  });
}

let seasonPickerBound = false;

/* Show the custom-season fields only when "Custom occasion" is picked.
 * Bound once on the document: the settings form is re-rendered every time the
 * growth row is refreshed, and a per-render listener would be lost. */
function syncSeasonPickers() {
  const picker = $("#mk-set-form [data-season-picker]");
  const box = $("#mk-set-form [data-season-custom]");
  if (picker && box) box.hidden = picker.value !== "custom";
}

function bindSeasonPicker() {
  if (seasonPickerBound || !document.addEventListener) return;
  document.addEventListener("change", (ev) => {
    const el = ev && ev.target;
    if (el && el.closest && el.closest("[data-season-picker]")) syncSeasonPickers();
  });
  seasonPickerBound = true;
}

function paintBulkPanel(rows, overrides) {
  const host = document.querySelector("[data-deal-bulk-list]");
  if (!host) return;
  dealBulkRows = Array.isArray(rows) ? rows : [];
  const map = overrides || {};
  if (!dealBulkRows.length) {
    host.innerHTML = `<p class="admin-note">No product in the catalogue carries a bulk tier yet. Add “Bulk qty” and “Bulk %” in a product editor and it will appear here on its own.</p>`;
    return;
  }
  host.innerHTML = dealBulkRows.map((row) => {
    const id = String(row.id);
    const ov = map[id] || {};
    return `<div class="deal-bulk-row" data-bulk-row="${JA.escape(id)}" data-variant="${JA.escape(row.variant || "")}">
      <div class="deal-bulk-row__main">
        <strong>${JA.escape(row.name || id)}</strong>
        <small>${JA.escape(row.label || row.autoLabel || `${row.minQty || row.qty}+ pcs → ${row.percent}% off`)}${row.variant ? " · " + JA.escape(row.variant) : ""}${row.customLabel ? " · your label" : ""}</small>
      </div>
      <label class="deal-bulk-row__toggle"><input type="checkbox" data-bulk-pin ${ov.pinned ? "checked" : ""} /> Pin</label>
      <label class="deal-bulk-row__toggle"><input type="checkbox" data-bulk-exclude ${ov.excluded ? "checked" : ""} /> Exclude</label>
      <input class="deal-bulk-row__label" data-bulk-label maxlength="80" placeholder="Custom label (optional)" value="${JA.escape(ov.label || "")}" />
      <button type="button" class="btn btn-line" data-bulk-save>Save</button>
    </div>`;
  }).join("");
  host.querySelectorAll("[data-bulk-row]").forEach((row) => {
    const btn = row.querySelector("[data-bulk-save]");
    if (btn) btn.onclick = () => saveBulkOverride(row);
  });
}

async function saveBulkOverride(row) {
  const id = row.getAttribute("data-bulk-row");
  if (!id) return;
  const body = {
    id,
    pinned: !!(row.querySelector("[data-bulk-pin]") || {}).checked,
    excluded: !!(row.querySelector("[data-bulk-exclude]") || {}).checked,
    label: ((row.querySelector("[data-bulk-label]") || {}).value || "").trim(),
  };
  const btn = row.querySelector("[data-bulk-save]");
  if (btn) btn.disabled = true;
  try {
    const answer = window.JA_NET
      ? await window.JA_NET.api("api/admin/deals/bulk", { method: "POST", json: body })
      : null;
    if (!answer || answer.ok === false) throw new Error((answer && answer.error) || "Could not save that override.");
    paintBulkPanel((answer.bulk && answer.bulk.items) || [], answer.bulkOverrides || {});
    if (JA.toast) JA.toast("Bulk listing updated.");
  } catch (err) {
    if (JA.toast) JA.toast(err && err.message ? err.message : "Could not save that override.");
  } finally {
    if (btn) btn.disabled = false;
  }
}

function bindDeals() {
  const form = document.querySelector("[data-deal-form]");
  if (!form || form.dataset.bound === "1") return;
  form.dataset.bound = "1";
  // The countdown is opt-in AND urgency-only: switching the type to a bulk,
  // combo, coupon or custom promo unchecks and disables it, so a clock can
  // never be saved onto a permanent discount by accident.
  const syncCountdown = () => {
    const type = (form.querySelector('[name="type"]') || {}).value || "";
    const box = form.querySelector("[data-deal-countdown-toggle]");
    const note = form.querySelector("[data-deal-countdown-note]");
    const urgency = DEAL_URGENCY_TYPES.indexOf(type) !== -1;
    if (box) {
      box.disabled = !urgency;
      if (!urgency) box.checked = false;
    }
    if (note) {
      note.textContent = urgency
        ? "Optional. When ON, /deals shows a compact emerald countdown badge that disappears at zero."
        : "Not available for this deal type: only Flash Sale, Midnight Sale and BOGO can carry a countdown.";
      note.classList.toggle("is-bad", !urgency);
    }
  };
  const typeSel = form.querySelector('[name="type"]');
  if (typeSel) typeSel.addEventListener("change", syncCountdown);
  syncCountdown();
  form.querySelectorAll("[data-occasion]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = form.querySelector('[name="occasion"]');
      if (input) input.value = btn.getAttribute("data-occasion") || "";
      form.querySelectorAll("[data-occasion]").forEach((b) => b.classList.toggle("is-on", b === btn));
    });
  });
  form.addEventListener("click", (e) => {
    if (e.target.closest("[data-deal-add-tier]")) {
      const rows = form.querySelector("[data-deal-tier-rows]");
      if (rows) rows.insertAdjacentHTML("beforeend", dealTierRowHTML({ qty: 5, percent: 10 }));
      return;
    }
    const drop = e.target.closest("[data-deal-drop-tier]");
    if (drop) {
      const row = drop.closest("[data-deal-tier]");
      if (row) row.remove();
      return;
    }
    if (e.target.closest("[data-deal-reset]")) {
      const box = document.querySelector("[data-deal-form-host]");
      if (box) { box.innerHTML = dealFormHTML({}); bindDeals(); }
    }
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = readDealForm(form);
    const msg = form.querySelector("[data-deal-msg]");
    const btn = form.querySelector("[data-deal-save]");
    if (btn) btn.disabled = true;
    try {
      const saved = window.JA_NET
        ? await window.JA_NET.api("api/admin/deals", { method: "POST", json: payload })
        : null;
      if (!saved || saved.ok === false) throw new Error((saved && saved.error) || "Could not save the campaign.");
      paintDealList(saved.campaigns || []);
      if (msg) { msg.textContent = saved.message || "Campaign saved."; msg.classList.remove("is-bad"); }
      const box = document.querySelector("[data-deal-form-host]");
      if (box) { box.innerHTML = dealFormHTML({}); bindDeals(); }
      if (JA.toast) JA.toast("Campaign saved — live on /deals.");
    } catch (err) {
      if (msg) { msg.textContent = err && err.message ? err.message : "Could not save the campaign."; msg.classList.add("is-bad"); }
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

async function deleteDeal(id) {
  if (!id) return;
  const api = window.JA_NET
    ? window.JA_NET.api("api/admin/deals/delete", { method: "POST", json: { id } })
    : Promise.resolve(null);
  try {
    const answer = await api;
    if (!answer || answer.ok === false) throw new Error((answer && answer.error) || "Could not delete the campaign.");
    paintDealList(answer.campaigns || []);
    if (JA.toast) JA.toast(answer.message || "Campaign removed.");
  } catch (err) {
    if (JA.toast) JA.toast(err && err.message ? err.message : "Could not delete the campaign.");
  }
}

async function fillDeals() {
  bindDeals();
  try {
    const res = await fetch("api/admin/deals", { credentials: "same-origin", cache: "no-store" });
    const payload = await res.json();
    if (payload && payload.presets) {
      if (Array.isArray(payload.presets.types) && payload.presets.types.length) dealPresets.types = payload.presets.types;
      if (Array.isArray(payload.presets.occasions) && payload.presets.occasions.length) dealPresets.occasions = payload.presets.occasions;
      if (Array.isArray(payload.presets.durations) && payload.presets.durations.length) dealPresets.durations = payload.presets.durations;
      if (Array.isArray(payload.presets.seasons) && payload.presets.seasons.length) dealPresets.seasons = payload.presets.seasons;
    }
    paintDealList(payload && payload.campaigns ? payload.campaigns : []);
    paintBulkPanel((payload && payload.bulk && payload.bulk.items) || [],
                   (payload && payload.bulkOverrides) || {});
    // Repaint the composer with the server's presets (only while it is still
    // blank, so a half-typed campaign is never thrown away by a refresh).
    const form = document.querySelector("[data-deal-form]");
    const box = document.querySelector("[data-deal-form-host]");
    if (box && form && !form.querySelector('[name="id"]').value
        && !form.querySelector('[name="title"]').value) {
      box.innerHTML = dealFormHTML({});
      bindDeals();
    }
  } catch (err) {
    const host = document.querySelector("[data-deal-list]");
    if (host) host.innerHTML = `<p class="admin-note">Campaigns could not be loaded right now. The composer still works — saving will retry.</p>`;
  }
}
