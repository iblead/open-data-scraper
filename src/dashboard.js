// Dashboard controller — runs in a full-page tab.
// Communicates with the source tab's content script through chrome.tabs.sendMessage.

const els = {
  btnDetect: document.getElementById("btnDetect"),
  btnLocateNext: document.getElementById("btnLocateNext"),
  btnInfiniteScroll: document.getElementById("btnInfiniteScroll"),
  btnStart: document.getElementById("btnStart"),
  btnStop: document.getElementById("btnStop"),
  btnCSV: document.getElementById("btnCSV"),
  btnXLSX: document.getElementById("btnXLSX"),
  btnReset: document.getElementById("btnReset"),
  minDelay: document.getElementById("minDelay"),
  maxDelay: document.getElementById("maxDelay"),
  maxPages: document.getElementById("maxPages"),
  pagesCount: document.getElementById("pagesCount"),
  rowsCount: document.getElementById("rowsCount"),
  lastRows: document.getElementById("lastRows"),
  workTime: document.getElementById("workTime"),
  statusMsg: document.getElementById("statusMsg"),
  previewTable: document.getElementById("previewTable"),
  previewCount: document.getElementById("previewCount"),
  modeIndicator: document.getElementById("modeIndicator"),
  nextButtonInfo: document.getElementById("nextButtonInfo"),
  nextButtonText: document.getElementById("nextButtonText")
};

// Parse the source tab id from URL hash: #tab=123
const sourceTabId = (() => {
  const h = location.hash.replace(/^#/, "");
  const m = h.match(/tab=(\d+)/);
  return m ? parseInt(m[1], 10) : null;
})();

const stateUI = {
  mode: null,
  headers: [],
  preview: [],
  fullRows: [],
  visibleHeaderIdx: [],
  headerLabels: {},
  workTimer: null,
  workStart: 0
};

// ---------- Tab relay ----------
async function ensureContentInjected() {
  if (!sourceTabId) throw new Error("No source tab id.");
  try {
    const ping = await chrome.tabs.sendMessage(sourceTabId, { type: "PING" });
    if (ping && ping.ok) return;
  } catch (e) {}
  await chrome.scripting.executeScript({
    target: { tabId: sourceTabId },
    files: ["src/content.js"]
  });
  await new Promise((r) => setTimeout(r, 100));
}

async function sendToTab(payload) {
  await ensureContentInjected();
  return chrome.tabs.sendMessage(sourceTabId, payload);
}

async function focusSourceTab() {
  if (!sourceTabId) return;
  try {
    const tab = await chrome.tabs.get(sourceTabId);
    if (tab && tab.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    await chrome.tabs.update(sourceTabId, { active: true });
  } catch (e) {}
}

// ---------- Status / timer ----------
function setStatus(text, kind = "info") {
  els.statusMsg.textContent = text;
  els.statusMsg.className = kind === "error" ? "small error" : "muted small";
}

function setMode(m) {
  stateUI.mode = m;
  const label = m === "next" ? "Next button" : m === "scroll" ? "Infinite scroll" : "none selected";
  els.modeIndicator.innerHTML = `Mode: <strong>${label}</strong>`;
}

function startTimer() {
  stateUI.workStart = Date.now();
  if (stateUI.workTimer) clearInterval(stateUI.workTimer);
  stateUI.workTimer = setInterval(() => {
    const s = Math.round((Date.now() - stateUI.workStart) / 1000);
    els.workTime.textContent = `${s}s`;
  }, 500);
}
function stopTimer() {
  if (stateUI.workTimer) clearInterval(stateUI.workTimer);
  stateUI.workTimer = null;
}

// ---------- Preview rendering ----------
function renderPreview() {
  const headers = stateUI.headers;
  const visIdx = stateUI.visibleHeaderIdx.length
    ? stateUI.visibleHeaderIdx
    : headers.map((_, i) => i);

  els.previewTable.innerHTML = "";

  if (!headers.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = 'No data yet. Switch to your target page and click "Try another table".';
    els.previewTable.appendChild(empty);
    els.previewCount.textContent = "No data yet";
    return;
  }

  const t = document.createElement("table");
  const thead = document.createElement("thead");
  const trh = document.createElement("tr");

  visIdx.forEach((i) => {
    const th = document.createElement("th");
    th.className = "col-header";

    const headerKey = headers[i];
    const currentLabel = stateUI.headerLabels[headerKey] || headerKey;

    const labelEl = document.createElement("span");
    labelEl.className = "col-label";
    labelEl.textContent = currentLabel;
    labelEl.title = "Click to rename";
    labelEl.tabIndex = 0;
    labelEl.addEventListener("click", () => editColumnInline(labelEl, headerKey));
    labelEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        editColumnInline(labelEl, headerKey);
      }
    });

    const closeBtn = document.createElement("span");
    closeBtn.className = "col-close";
    closeBtn.textContent = "×";
    closeBtn.title = "Hide column";
    closeBtn.setAttribute("role", "button");
    closeBtn.tabIndex = 0;
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      hideColumn(i);
    });
    closeBtn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        hideColumn(i);
      }
    });

    th.appendChild(labelEl);
    th.appendChild(closeBtn);
    trh.appendChild(th);
  });
  thead.appendChild(trh);
  t.appendChild(thead);

  const tbody = document.createElement("tbody");
  const sourceRows = stateUI.fullRows.length ? stateUI.fullRows : stateUI.preview;
  const rowsToShow = sourceRows.slice(0, 100);
  for (const row of rowsToShow) {
    const tr = document.createElement("tr");
    visIdx.forEach((i) => {
      const td = document.createElement("td");
      const v = row[i] ?? "";
      td.textContent = String(v).slice(0, 300);
      td.title = String(v);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  t.appendChild(tbody);
  els.previewTable.appendChild(t);

  const total = sourceRows.length;
  els.previewCount.textContent = `${total} rows · showing first ${rowsToShow.length}`;
}

function editColumnInline(labelEl, headerKey) {
  if (labelEl.dataset.editing === "1") return;
  labelEl.dataset.editing = "1";

  const current = stateUI.headerLabels[headerKey] || headerKey;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "col-label-input";
  input.value = current;

  labelEl.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const commit = (save) => {
    if (done) return;
    done = true;
    if (save) {
      const v = input.value.trim();
      if (v) stateUI.headerLabels[headerKey] = v;
    }
    renderPreview();
  };

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); commit(true); }
    else if (e.key === "Escape") { e.preventDefault(); commit(false); }
  });
  input.addEventListener("blur", () => commit(true));
}

function hideColumn(idx) {
  if (!stateUI.visibleHeaderIdx.length) {
    stateUI.visibleHeaderIdx = stateUI.headers.map((_, i) => i);
  }
  stateUI.visibleHeaderIdx = stateUI.visibleHeaderIdx.filter((i) => i !== idx);
  renderPreview();
}

function resetColumns() {
  stateUI.visibleHeaderIdx = [];
  stateUI.headerLabels = {};
  renderPreview();
}

// ---------- Export ----------
function buildExportRows() {
  const headers = stateUI.headers;
  const visIdx = stateUI.visibleHeaderIdx.length
    ? stateUI.visibleHeaderIdx
    : headers.map((_, i) => i);
  const labels = visIdx.map((i) => stateUI.headerLabels[headers[i]] || headers[i]);
  const rows = (stateUI.fullRows.length ? stateUI.fullRows : stateUI.preview).map(
    (row) => visIdx.map((i) => row[i] ?? "")
  );
  return { labels, rows };
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, 200);
}

function csvEscape(v) {
  const s = String(v ?? "");
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function exportCSV() {
  const { labels, rows } = buildExportRows();
  const lines = [labels.map(csvEscape).join(",")];
  for (const r of rows) lines.push(r.map(csvEscape).join(","));
  const blob = new Blob(["﻿" + lines.join("\n")], {
    type: "text/csv;charset=utf-8;"
  });
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  downloadBlob(blob, `scraped_${ts}.csv`);
}

function exportXLSX() {
  if (typeof XLSX === "undefined") {
    setStatus("XLSX library not loaded.", "error");
    return;
  }
  const { labels, rows } = buildExportRows();
  const aoa = [labels, ...rows];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Scraped");
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  XLSX.writeFile(wb, `scraped_${ts}.xlsx`);
}

// ---------- Wiring ----------
els.btnDetect.addEventListener("click", async () => {
  setStatus("Detecting…");
  try {
    const res = await sendToTab({ type: "DETECT" });
    if (!res || !res.ok) {
      setStatus(res?.error || "Detection failed.", "error");
      return;
    }
    stateUI.headers = res.headers;
    stateUI.preview = res.preview;
    stateUI.fullRows = res.preview.slice();
    stateUI.visibleHeaderIdx = [];
    stateUI.headerLabels = {};
    els.pagesCount.textContent = "1";
    els.rowsCount.textContent = String(res.preview.length);
    els.lastRows.textContent = String(res.preview.length);
    els.btnCSV.disabled = false;
    els.btnXLSX.disabled = false;
    setStatus(`Detected ${res.count} items — yellow on the source page shows what was captured.`);
    renderPreview();
    focusSourceTab();
  } catch (e) {
    setStatus(e.message, "error");
  }
});

els.btnLocateNext.addEventListener("click", async () => {
  setMode("next");
  setStatus("Switch to the target page and click the 'Next' button. Press ESC to cancel.");
  els.nextButtonInfo.classList.add("hidden");
  try {
    await sendToTab({ type: "PICK_NEXT" });
    focusSourceTab();
  } catch (e) {
    setStatus(e.message, "error");
  }
});

els.btnInfiniteScroll.addEventListener("click", () => {
  setMode("scroll");
  els.nextButtonInfo.classList.add("hidden");
  setStatus("Mode: infinite scroll. Click 'Start crawling'.");
});

els.btnStart.addEventListener("click", async () => {
  if (!stateUI.mode) {
    setStatus("Pick a pagination mode first (Next button or Infinite scroll).", "error");
    return;
  }
  const opts = {
    minDelay: Math.max(0, parseFloat(els.minDelay.value) || 0),
    maxDelay: Math.max(1, parseFloat(els.maxDelay.value) || 20),
    maxPages: Math.max(1, parseInt(els.maxPages.value, 10) || 500),
    mode: stateUI.mode
  };
  els.btnStart.disabled = true;
  els.btnStop.disabled = false;
  els.btnCSV.disabled = true;
  els.btnXLSX.disabled = true;
  startTimer();
  setStatus(`Crawling (mode: ${opts.mode})…`);
  focusSourceTab();
  try {
    await sendToTab({ type: "START_CRAWL", opts });
  } catch (e) {
    setStatus(e.message, "error");
    els.btnStart.disabled = false;
    els.btnStop.disabled = true;
    stopTimer();
  }
});

els.btnStop.addEventListener("click", async () => {
  try {
    await sendToTab({ type: "STOP_CRAWL" });
  } catch (e) {}
  setStatus("Stop requested.");
});

els.btnCSV.addEventListener("click", exportCSV);
els.btnXLSX.addEventListener("click", exportXLSX);
els.btnReset.addEventListener("click", resetColumns);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "CRAWL_UPDATE") {
    const u = msg.payload;
    if (u.error) {
      setStatus(u.error, "error");
      els.btnStart.disabled = false;
      els.btnStop.disabled = true;
      stopTimer();
      return;
    }
    if (u.headers) stateUI.headers = u.headers;
    if (u.preview) stateUI.preview = u.preview;
    if (u.fullRows) stateUI.fullRows = u.fullRows;
    if (typeof u.pages === "number") els.pagesCount.textContent = String(u.pages);
    if (typeof u.rows === "number") els.rowsCount.textContent = String(u.rows);
    if (typeof u.lastRows === "number") els.lastRows.textContent = String(u.lastRows);
    if (typeof u.elapsed === "number") els.workTime.textContent = `${u.elapsed}s`;
    renderPreview();
    if (u.done) {
      els.btnStart.disabled = false;
      els.btnStop.disabled = true;
      els.btnCSV.disabled = false;
      els.btnXLSX.disabled = false;
      stopTimer();
      setStatus(u.reason || "Done.");
    }
  } else if (msg.type === "PICKER_RESULT") {
    if (msg.canceled) {
      setStatus("Picker canceled.");
      els.nextButtonInfo.classList.add("hidden");
    } else {
      const txt = msg.text || msg.selector;
      els.nextButtonText.textContent = txt;
      els.nextButtonInfo.classList.remove("hidden");
      setStatus("Next button locked.");
    }
  }
});

renderPreview();
setStatus("Ready. Click 'Try another table' to detect data on the source page.");

if (!sourceTabId) {
  setStatus("This dashboard must be opened by clicking the extension icon on a target page.", "error");
}
