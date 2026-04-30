// Background service worker.
// When the user clicks the toolbar icon, open the dashboard in a NEW CHROME WINDOW
// (separate Chrome window, not a tab), positioned so it sits beside the source page.

chrome.runtime.onInstalled.addListener(() => {
  console.log("[Open Data Scraper] Installed. 100% local, no network calls.");
});

chrome.action.onClicked.addListener(async (tab) => {
  const sourceTabId = tab.id;
  const dashboardBaseUrl = chrome.runtime.getURL("src/dashboard.html");
  const dashboardUrl = `${dashboardBaseUrl}#tab=${sourceTabId}`;

  // 1. Look for an existing dashboard window already opened for this source tab.
  const allWindows = await chrome.windows.getAll({ populate: true });
  for (const w of allWindows) {
    const match = (w.tabs || []).find(
      (t) => t.url && t.url.startsWith(dashboardBaseUrl) && t.url.includes(`#tab=${sourceTabId}`)
    );
    if (match) {
      await chrome.windows.update(w.id, { focused: true });
      await chrome.tabs.update(match.id, { active: true });
      return;
    }
  }

  // 2. Compute geometry: dashboard window on the right side of the screen,
  //    leaving room for the source page on the left.
  let width = 1100;
  let height = 800;
  let left = 100;
  let top = 80;
  try {
    const screenW = (typeof self !== "undefined" && self.screen && self.screen.availWidth) || 1920;
    const screenH = (typeof self !== "undefined" && self.screen && self.screen.availHeight) || 1080;
    width = Math.min(1100, Math.floor(screenW * 0.55));
    height = Math.min(900, Math.floor(screenH * 0.9));
    left = Math.max(0, screenW - width - 20);
    top = 60;
  } catch (e) {}

  await chrome.windows.create({
    url: dashboardUrl,
    type: "normal",
    focused: true,
    width,
    height,
    left,
    top
  });
});

// Relay messages from dashboard → content script and back.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "RELAY_TO_TAB") {
    (async () => {
      try {
        const res = await chrome.tabs.sendMessage(msg.tabId, msg.payload);
        sendResponse({ ok: true, res });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  }
  return false;
});
