// Content script — runs in the target page.
// Detects repeating items, runs the Locate-Next picker, extracts rows,
// drives pagination / infinite scroll.

(() => {
  if (window.__ODS_LOADED__) return;
  window.__ODS_LOADED__ = true;

  // ---------- State ----------
  const state = {
    container: null,
    itemSelector: null,
    nextSelector: null,
    nextElement: null,           // Persistent reference for visual confirmation
    persistentBadge: null,       // The fixed green outline overlay we keep on screen
    detectionItems: [],          // Last-detected repeating items (for yellow highlight)
    detectionOverlays: [],       // Fixed-position yellow rects shown after detection
    detectionUpdater: null,
    detectionRaf: null,
    detectionTimeout: null,
    pickerActive: false,
    pickerCallback: null,
    pickerHover: null,
    crawling: false,
    stopRequested: false
  };

  // ============================================================
  // 1. HEURISTIC DETECTOR
  // ============================================================
  function detectRepeatingContainer() {
    const candidates = document.querySelectorAll("body *");
    let best = { score: 0, parent: null, sig: null };

    for (const el of candidates) {
      if (el.children.length < 3) continue;
      const sigCounts = new Map();
      for (const child of el.children) {
        const sig = childSignature(child);
        sigCounts.set(sig, (sigCounts.get(sig) || 0) + 1);
      }
      for (const [sig, count] of sigCounts) {
        if (count < 3) continue;
        const sample = [...el.children].find((c) => childSignature(c) === sig);
        if (!sample) continue;
        const textDensity = (sample.innerText || "").trim().length;
        const score = count * 10 + Math.min(textDensity, 500) / 5;
        if (score > best.score) {
          best = { score, parent: el, sig };
        }
      }
    }

    if (!best.parent) return null;

    const items = [...best.parent.children].filter(
      (c) => childSignature(c) === best.sig
    );
    return { container: best.parent, items, signature: best.sig };
  }

  function childSignature(el) {
    const tag = el.tagName;
    const cls = (el.className && typeof el.className === "string"
      ? el.className.split(/\s+/).filter(Boolean).sort().join(".")
      : "");
    const childTags = [...el.children].slice(0, 5).map((c) => c.tagName).join(",");
    return `${tag}.${cls}|${childTags}`;
  }

  // ============================================================
  // 2. ROW EXTRACTION — VISUALLY ORDERED COLUMNS
  // ============================================================
  // Walk DOM in document order and assign each leaf a stable "column key"
  // based on (depth, child-index path) so all items map to the same columns.
  // Sort columns by the visual position (top, left) of their first occurrence.
  function extractRows(items) {
    if (!items || items.length === 0) return { headers: [], rows: [] };

    // Per-column metadata: first visual position seen across all items.
    const columnMeta = new Map(); // key -> { topAvg, leftAvg, count, firstOrder }
    const rowsRaw = [];
    let globalOrder = 0;

    for (const item of items) {
      const fields = {};
      const visited = new WeakSet();

      const walk = (el, path) => {
        if (visited.has(el)) return;
        visited.add(el);

        // Anchor → record href + text under one stable key.
        if (el.tagName === "A" && el.href) {
          const key = `${path}|A`;
          assignField(fields, columnMeta, key, el.href, el, globalOrder++);
          const txt = (el.innerText || "").trim();
          if (txt && txt !== el.href) {
            const tkey = `${path}|A_text`;
            assignField(fields, columnMeta, tkey, txt, el, globalOrder++);
          }
          return;
        }

        // Image → src + alt.
        if (el.tagName === "IMG" && el.src) {
          const key = `${path}|IMG`;
          assignField(fields, columnMeta, key, el.src, el, globalOrder++);
          if (el.alt) {
            const akey = `${path}|IMG_alt`;
            assignField(fields, columnMeta, akey, el.alt, el, globalOrder++);
          }
          return;
        }

        // Leaf-ish text node container.
        if (el.children.length === 0) {
          const txt = (el.innerText || el.textContent || "").trim();
          if (txt) {
            const key = `${path}|T`;
            assignField(fields, columnMeta, key, txt, el, globalOrder++);
          }
          return;
        }

        // Recurse using positional path so columns align across items.
        for (let i = 0; i < el.children.length; i++) {
          const child = el.children[i];
          walk(child, `${path}>${i}:${child.tagName}`);
        }
      };

      walk(item, item.tagName);
      rowsRaw.push(fields);
    }

    // Sort headers by (avgTop, avgLeft, firstOrder) for true visual reading order.
    const sortedKeys = [...columnMeta.entries()]
      .sort((a, b) => {
        const A = a[1], B = b[1];
        const at = A.topSum / A.count, bt = B.topSum / B.count;
        if (Math.abs(at - bt) > 8) return at - bt;
        const al = A.leftSum / A.count, bl = B.leftSum / B.count;
        if (Math.abs(al - bl) > 8) return al - bl;
        return A.firstOrder - B.firstOrder;
      })
      .map(([k]) => k);

    // Build human-friendly header labels (text_1, link_1, image_1, …).
    const headers = [];
    const labelMap = {};
    let textN = 0, linkN = 0, imgN = 0;
    for (const k of sortedKeys) {
      let label;
      if (k.endsWith("|A")) label = `link_${++linkN}`;
      else if (k.endsWith("|A_text")) label = `link_${linkN}_text`;
      else if (k.endsWith("|IMG")) label = `image_${++imgN}`;
      else if (k.endsWith("|IMG_alt")) label = `image_${imgN}_alt`;
      else label = `text_${++textN}`;
      labelMap[k] = label;
      headers.push(label);
    }

    const rows = rowsRaw.map((r) => sortedKeys.map((k) => r[k] ?? ""));
    return { headers, rows };
  }

  function assignField(fields, columnMeta, key, value, el, order) {
    if (key in fields) return; // first occurrence wins per item
    fields[key] = value;
    let meta = columnMeta.get(key);
    if (!meta) {
      meta = { topSum: 0, leftSum: 0, count: 0, firstOrder: order };
      columnMeta.set(key, meta);
    }
    try {
      const r = el.getBoundingClientRect();
      // Only count visible-ish elements.
      if (r.width > 0 && r.height > 0) {
        meta.topSum += r.top + window.scrollY;
        meta.leftSum += r.left + window.scrollX;
        meta.count += 1;
      } else {
        meta.count += 1; // still counted to avoid div-by-zero
      }
    } catch (e) {
      meta.count += 1;
    }
  }

  // ============================================================
  // 3. PICKER — TOLERANT + PERSISTENT GREEN OUTLINE
  // ============================================================
  function startPicker(callback) {
    if (state.pickerActive) return;
    state.pickerActive = true;
    state.pickerCallback = callback;

    document.body.style.cursor = "crosshair";
    document.addEventListener("mouseover", onPickerHover, true);
    document.addEventListener("mouseout", onPickerOut, true);
    document.addEventListener("click", onPickerClick, true);
    document.addEventListener("keydown", onPickerKey, true);
    showToast('Click on or near the "Next" button. ESC to cancel.');
  }

  function stopPicker() {
    state.pickerActive = false;
    state.pickerCallback = null;
    if (state.pickerHover) clearHoverHighlight(state.pickerHover);
    state.pickerHover = null;
    document.body.style.cursor = "";
    document.removeEventListener("mouseover", onPickerHover, true);
    document.removeEventListener("mouseout", onPickerOut, true);
    document.removeEventListener("click", onPickerClick, true);
    document.removeEventListener("keydown", onPickerKey, true);
    hideToast();
  }

  function onPickerHover(e) {
    if (!state.pickerActive) return;
    e.stopPropagation();
    // Resolve to a real clickable target. If null, do nothing (no green hover).
    const target = resolveClickableTarget(e.target);
    if (state.pickerHover && state.pickerHover !== target) clearHoverHighlight(state.pickerHover);
    if (target) {
      state.pickerHover = target;
      applyHoverHighlight(target);
      document.body.style.cursor = "pointer";
    } else {
      state.pickerHover = null;
      document.body.style.cursor = "not-allowed";
    }
  }

  function onPickerOut(e) {
    if (!state.pickerActive) return;
    if (state.pickerHover) {
      clearHoverHighlight(state.pickerHover);
      state.pickerHover = null;
    }
  }

  function onPickerClick(e) {
    if (!state.pickerActive) return;
    e.preventDefault();
    e.stopPropagation();
    const target = resolveClickableTarget(e.target);
    if (!target) {
      // Not a clickable element — refuse the click, keep picker active.
      flashToast("That's not a clickable element. Click on a button or link.");
      return;
    }
    const sel = uniqueSelector(target);
    const cb = state.pickerCallback;

    state.nextElement = target;
    state.nextSelector = sel;

    stopPicker();
    showPersistentBadge(target);

    if (cb) cb({
      selector: sel,
      text: shortText(target)
    });
  }

  function onPickerKey(e) {
    if (e.key === "Escape") {
      const cb = state.pickerCallback;
      stopPicker();
      if (cb) cb({ canceled: true });
    }
  }

  // -- CLICKABLE-ONLY RESOLUTION --
  // Given the raw element under the cursor, return the actual clickable element
  // (the visible button/link the user perceives). If nothing clickable is found
  // within reach, return null — the picker will refuse to highlight/select.
  //
  // Cases handled:
  //   - User clicks an SVG/icon/<span> inside a <button> → returns the <button>
  //   - User clicks an <img> inside an <a> → returns the <a>
  //   - User clicks a wrapper <div> that has an `onclick` or `role=button` → returns it
  //   - User clicks pure text/image with no clickable ancestor → returns null
  function resolveClickableTarget(el) {
    if (!el || el === document.body || el === document.documentElement) return null;

    // 1. Walk UP to the nearest strict-clickable ancestor (≤ 6 levels).
    let cur = el;
    for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
      if (isStrictClickable(cur)) return cur;
      cur = cur.parentElement;
    }

    // 2. Walk UP looking for a soft-clickable ancestor (cursor:pointer + onclick listener)
    //    — this catches custom "buttonish" wrappers like <div role=link onClick={...}>.
    cur = el;
    for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
      if (isSoftClickable(cur)) return cur;
      cur = cur.parentElement;
    }

    // 3. As a last resort, look DOWN: if the user clicked a wrapper that contains
    //    exactly one prominent clickable child (e.g. a list-item containing a "Next" link),
    //    return that child.
    if (el.children && el.children.length > 0 && el.children.length < 10) {
      const buttons = el.querySelectorAll("a, button, [role=button], [role=link]");
      if (buttons.length === 1 && isStrictClickable(buttons[0])) {
        return buttons[0];
      }
    }

    return null;
  }

  // Strict: standard clickable elements as recognized by the browser.
  function isStrictClickable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.disabled) return false;
    const aria = el.getAttribute && el.getAttribute("aria-disabled");
    if (aria === "true") return false;
    const tag = el.tagName;
    if (tag === "A" && el.hasAttribute("href")) return true;
    if (tag === "BUTTON") return true;
    if (tag === "INPUT" && /^(button|submit|reset)$/i.test(el.type || "")) return true;
    if (tag === "SUMMARY") return true;
    const role = el.getAttribute && el.getAttribute("role");
    if (role === "button" || role === "link" || role === "menuitem") return true;
    if (el.hasAttribute && el.hasAttribute("tabindex")) {
      const ti = parseInt(el.getAttribute("tabindex"), 10);
      if (!isNaN(ti) && ti >= 0 && (el.onclick || el.hasAttribute("onclick"))) return true;
    }
    return false;
  }

  // Soft: heuristic for custom click handlers (cursor:pointer + onclick).
  // We require BOTH signals to avoid catching every styled paragraph.
  function isSoftClickable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.disabled) return false;
    if (el === document.body) return false;
    if (!(el.onclick || el.hasAttribute("onclick"))) return false;
    try {
      const cs = getComputedStyle(el);
      if (cs && cs.cursor === "pointer") return true;
    } catch (e) {}
    return false;
  }

  const NEXT_PATTERNS = /\b(next|suivant|próximo|siguiente|weiter|forward)\b|^[›»→⟶]$|^→|^›|^»/i;

  function isNextLooking(el) {
    if (!el || el.nodeType !== 1) return false;
    if (!isStrictClickable(el) && !isSoftClickable(el)) return false;
    const txt = (el.innerText || el.textContent || "").trim();
    if (txt && NEXT_PATTERNS.test(txt) && txt.length < 30) return true;
    const aria = el.getAttribute("aria-label") || "";
    if (aria && NEXT_PATTERNS.test(aria)) return true;
    const title = el.getAttribute("title") || "";
    if (title && NEXT_PATTERNS.test(title)) return true;
    const cls = (typeof el.className === "string" ? el.className : "") || "";
    if (/\b(next|pagination__next|pager__next)\b/i.test(cls)) return true;
    const rel = el.getAttribute && el.getAttribute("rel");
    if (rel && /\bnext\b/i.test(rel)) return true;
    return false;
  }

  // -- HOVER HIGHLIGHT (transient while picking) --
  function applyHoverHighlight(el) {
    if (!el) return;
    el.dataset.__odsPrevOutline = el.style.outline;
    el.dataset.__odsPrevOutlineOffset = el.style.outlineOffset;
    el.dataset.__odsPrevBoxShadow = el.style.boxShadow;
    el.style.outline = "3px solid #2e7d32";
    el.style.outlineOffset = "2px";
    el.style.boxShadow = "0 0 0 2px rgba(46,125,50,0.25)";
  }

  function clearHoverHighlight(el) {
    if (!el) return;
    el.style.outline = el.dataset.__odsPrevOutline || "";
    el.style.outlineOffset = el.dataset.__odsPrevOutlineOffset || "";
    el.style.boxShadow = el.dataset.__odsPrevBoxShadow || "";
    delete el.dataset.__odsPrevOutline;
    delete el.dataset.__odsPrevOutlineOffset;
    delete el.dataset.__odsPrevBoxShadow;
  }

  // -- PERSISTENT BADGE (overlay that stays after click) --
  // Uses a fixed-position overlay div positioned over the target's bounding rect,
  // re-positioned on scroll/resize, NOT injected into the page DOM.
  function showPersistentBadge(target) {
    removePersistentBadge();

    const wrap = document.createElement("div");
    wrap.id = "__ods_persistent_badge";
    Object.assign(wrap.style, {
      position: "fixed",
      pointerEvents: "none",
      border: "3px solid #2e7d32",
      borderRadius: "4px",
      boxShadow: "0 0 0 2px rgba(46,125,50,0.25), 0 0 12px rgba(46,125,50,0.4)",
      zIndex: "2147483646",
      transition: "all 0.15s ease-out"
    });

    const tag = document.createElement("div");
    Object.assign(tag.style, {
      position: "absolute",
      top: "-22px",
      left: "0",
      background: "#2e7d32",
      color: "white",
      fontSize: "11px",
      fontWeight: "600",
      fontFamily: "system-ui, sans-serif",
      padding: "2px 6px",
      borderRadius: "3px",
      whiteSpace: "nowrap"
    });
    tag.textContent = "Next button (locked)";
    wrap.appendChild(tag);

    document.body.appendChild(wrap);
    state.persistentBadge = wrap;

    const updatePos = () => {
      if (!state.nextElement || !document.body.contains(state.nextElement)) {
        removePersistentBadge();
        return;
      }
      const r = state.nextElement.getBoundingClientRect();
      wrap.style.left = `${r.left - 3}px`;
      wrap.style.top = `${r.top - 3}px`;
      wrap.style.width = `${r.width + 6}px`;
      wrap.style.height = `${r.height + 6}px`;
    };
    updatePos();

    // Re-position on scroll, resize, mutation.
    state._badgeUpdater = updatePos;
    window.addEventListener("scroll", updatePos, true);
    window.addEventListener("resize", updatePos, true);
    state._badgeRaf = requestAnimationFrame(function tick() {
      if (state.persistentBadge) {
        updatePos();
        state._badgeRaf = requestAnimationFrame(tick);
      }
    });
  }

  function removePersistentBadge() {
    if (state.persistentBadge) {
      state.persistentBadge.remove();
      state.persistentBadge = null;
    }
    if (state._badgeUpdater) {
      window.removeEventListener("scroll", state._badgeUpdater, true);
      window.removeEventListener("resize", state._badgeUpdater, true);
      state._badgeUpdater = null;
    }
    if (state._badgeRaf) {
      cancelAnimationFrame(state._badgeRaf);
      state._badgeRaf = null;
    }
  }

  function shortText(el) {
    const txt = (el.innerText || el.textContent || "").trim();
    if (txt) return txt.slice(0, 80);
    const aria = el.getAttribute && el.getAttribute("aria-label");
    if (aria) return aria.slice(0, 80);
    const title = el.getAttribute && el.getAttribute("title");
    if (title) return title.slice(0, 80);
    return el.tagName + (el.className && typeof el.className === "string" ? "." + el.className.split(/\s+/)[0] : "");
  }

  // ============================================================
  // 4-bis. DETECTION HIGHLIGHT (yellow overlays after "Try another table")
  // ============================================================
  // Draws a translucent yellow rectangle over each detected item, plus a label
  // saying "Detected — N items". Overlays are fixed-position divs (do NOT modify
  // page DOM), updated on scroll/resize via rAF, and auto-cleared after 8s or
  // when the user starts crawling / re-detects.
  function showDetectionHighlight(items) {
    clearDetectionHighlight();
    if (!items || items.length === 0) return;

    state.detectionItems = items;

    const layer = document.createElement("div");
    layer.id = "__ods_detection_layer";
    Object.assign(layer.style, {
      position: "fixed",
      top: "0",
      left: "0",
      width: "0",
      height: "0",
      pointerEvents: "none",
      zIndex: "2147483645"
    });
    document.body.appendChild(layer);

    const overlays = [];
    for (const item of items) {
      const ov = document.createElement("div");
      Object.assign(ov.style, {
        position: "fixed",
        background: "rgba(255, 235, 59, 0.28)",
        border: "2px solid #f9a825",
        borderRadius: "3px",
        boxShadow: "0 0 0 1px rgba(249,168,37,0.4)",
        pointerEvents: "none",
        boxSizing: "border-box"
      });
      layer.appendChild(ov);
      overlays.push({ el: ov, target: item });
    }

    // Floating label.
    const label = document.createElement("div");
    Object.assign(label.style, {
      position: "fixed",
      top: "16px",
      right: "16px",
      background: "#f9a825",
      color: "#1f1f1f",
      fontSize: "13px",
      fontWeight: "600",
      fontFamily: "system-ui, sans-serif",
      padding: "6px 12px",
      borderRadius: "4px",
      boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
      pointerEvents: "none",
      zIndex: "2147483646"
    });
    label.textContent = `Detected ${items.length} items — yellow = will be scraped`;
    layer.appendChild(label);

    state.detectionOverlays = overlays;

    const updatePositions = () => {
      let alive = 0;
      for (const { el, target } of overlays) {
        if (!document.body.contains(target)) {
          el.style.display = "none";
          continue;
        }
        const r = target.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) {
          el.style.display = "none";
          continue;
        }
        el.style.display = "block";
        el.style.left = `${r.left}px`;
        el.style.top = `${r.top}px`;
        el.style.width = `${r.width}px`;
        el.style.height = `${r.height}px`;
        alive++;
      }
      if (alive === 0) clearDetectionHighlight();
    };
    updatePositions();
    state.detectionUpdater = updatePositions;
    window.addEventListener("scroll", updatePositions, true);
    window.addEventListener("resize", updatePositions, true);
    state.detectionRaf = requestAnimationFrame(function tick() {
      if (state.detectionOverlays.length) {
        updatePositions();
        state.detectionRaf = requestAnimationFrame(tick);
      }
    });

    // Auto-clear after 8 seconds.
    state.detectionTimeout = setTimeout(clearDetectionHighlight, 8000);
  }

  function clearDetectionHighlight() {
    state.detectionItems = [];
    state.detectionOverlays = [];
    if (state.detectionUpdater) {
      window.removeEventListener("scroll", state.detectionUpdater, true);
      window.removeEventListener("resize", state.detectionUpdater, true);
      state.detectionUpdater = null;
    }
    if (state.detectionRaf) {
      cancelAnimationFrame(state.detectionRaf);
      state.detectionRaf = null;
    }
    if (state.detectionTimeout) {
      clearTimeout(state.detectionTimeout);
      state.detectionTimeout = null;
    }
    const layer = document.getElementById("__ods_detection_layer");
    if (layer) layer.remove();
  }

  // ---------- Unique selector ----------
  function uniqueSelector(el) {
    if (!el || el.nodeType !== 1) return "body";
    if (el.id) return `#${CSS.escape(el.id)}`;
    const path = [];
    while (el && el.nodeType === 1 && el !== document.body) {
      let part = el.tagName.toLowerCase();
      if (el.className && typeof el.className === "string") {
        const classes = el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2);
        if (classes.length) part += "." + classes.map(CSS.escape).join(".");
      }
      const parent = el.parentNode;
      if (parent) {
        const siblings = [...parent.children].filter((s) => s.tagName === el.tagName);
        if (siblings.length > 1) {
          const idx = siblings.indexOf(el) + 1;
          part += `:nth-of-type(${idx})`;
        }
      }
      path.unshift(part);
      el = el.parentElement;
      if (path.length > 6) break;
    }
    return path.join(" > ");
  }

  // ---------- Toast ----------
  let toastEl = null;
  function showToast(msg) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.id = "__ods_toast";
      Object.assign(toastEl.style, {
        position: "fixed",
        top: "16px",
        left: "50%",
        transform: "translateX(-50%)",
        background: "rgba(0,0,0,0.85)",
        color: "white",
        padding: "8px 14px",
        borderRadius: "4px",
        fontSize: "13px",
        fontFamily: "sans-serif",
        zIndex: "2147483647",
        pointerEvents: "none"
      });
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.display = "block";
  }
  function hideToast() {
    if (toastEl) toastEl.style.display = "none";
  }

  let flashTimer = null;
  function flashToast(msg) {
    showToast(msg);
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      if (state.pickerActive) {
        showToast('Click on or near the "Next" button. ESC to cancel.');
      } else {
        hideToast();
      }
    }, 1500);
  }

  // ============================================================
  // 4. PAGINATION + CRAWL
  // ============================================================
  function findNextButton() {
    // Prefer the live-cached element if still in the DOM.
    if (state.nextElement && document.body.contains(state.nextElement) && isClickable(state.nextElement)) {
      return state.nextElement;
    }
    if (state.nextSelector) {
      try {
        const el = document.querySelector(state.nextSelector);
        if (el && isClickable(el)) {
          state.nextElement = el;
          return el;
        }
      } catch (e) {}
    }
    return null;
  }

  function isClickable(el) {
    if (!el) return false;
    if (el.disabled) return false;
    const aria = el.getAttribute("aria-disabled");
    if (aria === "true") return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    return true;
  }

  function clickNext() {
    const btn = findNextButton();
    if (!btn) return false;
    btn.scrollIntoView({ behavior: "instant", block: "center" });
    btn.click();
    return true;
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  async function waitForChange(prevSig, minMs, maxMs) {
    const start = Date.now();
    await sleep(minMs);
    while (Date.now() - start < maxMs) {
      const detected = detectRepeatingContainer();
      if (detected) {
        const sig = detected.items.map((i) => i.outerHTML.slice(0, 80)).join("|");
        if (sig !== prevSig) return detected;
      }
      await sleep(250);
    }
    return null;
  }

  async function crawl({ minDelay, maxDelay, maxPages, mode, sendUpdate }) {
    state.crawling = true;
    state.stopRequested = false;

    const allRows = [];
    let allHeaders = [];
    const startTime = Date.now();
    let pages = 0;
    let lastRowsCount = 0;
    const seenItemKeys = new Set();

    let detected = detectRepeatingContainer();
    if (!detected) {
      sendUpdate({ error: "No repeating data structure detected on this page." });
      state.crawling = false;
      return;
    }

    while (state.crawling && !state.stopRequested && pages < maxPages) {
      const { headers, rows } = extractRows(detected.items);

      // Add new headers (preserving order from first appearance).
      for (const h of headers) {
        if (!allHeaders.includes(h)) allHeaders.push(h);
      }

      let newOnPage = 0;
      for (let i = 0; i < rows.length; i++) {
        const row = headers.reduce((acc, h, idx) => {
          acc[h] = rows[i][idx];
          return acc;
        }, {});
        const key = JSON.stringify(row);
        if (seenItemKeys.has(key)) continue;
        seenItemKeys.add(key);
        allRows.push(allHeaders.map((h) => row[h] ?? ""));
        newOnPage++;
      }

      pages++;
      lastRowsCount = newOnPage;

      sendUpdate({
        pages,
        rows: allRows.length,
        lastRows: lastRowsCount,
        elapsed: Math.round((Date.now() - startTime) / 1000),
        headers: allHeaders,
        preview: allRows.slice(0, 100),
        fullRows: allRows
      });

      if (newOnPage === 0 && pages > 1) {
        sendUpdate({ done: true, reason: "No new rows on this page — stopping.", fullRows: allRows, headers: allHeaders });
        break;
      }

      const prevSig = detected.items.map((i) => i.outerHTML.slice(0, 80)).join("|");
      const minMs = minDelay * 1000;
      const maxMs = maxDelay * 1000;

      if (mode === "next") {
        if (!clickNext()) {
          sendUpdate({ done: true, reason: "Next button no longer found — done.", fullRows: allRows, headers: allHeaders });
          break;
        }
      } else if (mode === "scroll") {
        window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" });
      } else {
        sendUpdate({ done: true, reason: "Single page only.", fullRows: allRows, headers: allHeaders });
        break;
      }

      const next = await waitForChange(prevSig, minMs, maxMs);
      if (!next) {
        sendUpdate({ done: true, reason: "No new content loaded — done.", fullRows: allRows, headers: allHeaders });
        break;
      }
      detected = next;
    }

    state.crawling = false;
    sendUpdate({
      done: true,
      pages,
      rows: allRows.length,
      lastRows: lastRowsCount,
      elapsed: Math.round((Date.now() - startTime) / 1000),
      headers: allHeaders,
      fullRows: allRows
    });
  }

  // ============================================================
  // 5. MESSAGE BRIDGE
  // ============================================================
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    (async () => {
      try {
        if (msg.type === "PING") {
          sendResponse({ ok: true });
        } else if (msg.type === "DETECT") {
          const d = detectRepeatingContainer();
          if (!d) {
            clearDetectionHighlight();
            sendResponse({ ok: false, error: "No repeating data found." });
            return;
          }
          const { headers, rows } = extractRows(d.items);
          showDetectionHighlight(d.items);
          sendResponse({
            ok: true,
            headers,
            preview: rows.slice(0, 100),
            count: d.items.length
          });
        } else if (msg.type === "CLEAR_HIGHLIGHT") {
          clearDetectionHighlight();
          sendResponse({ ok: true });
        } else if (msg.type === "PICK_NEXT") {
          startPicker((res) => {
            if (res.canceled) {
              chrome.runtime.sendMessage({ type: "PICKER_RESULT", canceled: true });
              return;
            }
            chrome.runtime.sendMessage({
              type: "PICKER_RESULT",
              selector: res.selector,
              text: res.text
            });
          });
          sendResponse({ ok: true });
        } else if (msg.type === "START_CRAWL") {
          const { minDelay, maxDelay, maxPages, mode } = msg.opts;
          clearDetectionHighlight();
          crawl({
            minDelay,
            maxDelay,
            maxPages,
            mode,
            sendUpdate: (u) => chrome.runtime.sendMessage({ type: "CRAWL_UPDATE", payload: u })
          });
          sendResponse({ ok: true });
        } else if (msg.type === "STOP_CRAWL") {
          state.stopRequested = true;
          sendResponse({ ok: true });
        } else if (msg.type === "RESET") {
          state.nextSelector = null;
          state.nextElement = null;
          removePersistentBadge();
          clearDetectionHighlight();
          sendResponse({ ok: true });
        }
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  });
})();
