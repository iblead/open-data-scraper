# Open Data Scraper

> Open-source clone of Instant Data Scraper — Chrome extension to extract tables and lists from any webpage.
> **100% local. No telemetry. No external network calls. Code auditable.**

---

## Why this exists

The original *Instant Data Scraper* extension by Web Robots was sold to **Flavr Technology, LP** (Wilmington, DE).
Web Robots themselves [confirm the handover](https://webrobots.io/instantdata/): *"no longer owned, developed or supported by Web Robots."*

This is a textbook pattern for popular free extensions:
1. Author sells the extension to a third party.
2. New owner ships a silent update injecting tracking, ad-injection, or credential-harvesting code.
3. Millions of users get compromised because Chrome auto-updates extensions without re-prompting permissions.

OSINT investigators, researchers, and anyone scraping pages with sensitive context (logged-in dashboards, internal tools, customer data) cannot rely on a closed-source extension under unknown ownership.

**This project is a from-scratch reimplementation** of the same UX, with the source visible to anyone, no network calls, and a reproducible build.

---

## Features

- AI-style heuristic detection of repeating data structures (tables, cards, list items)
- **"Locate Next button"** picker — click any element on the page to lock it as the pagination target
- **Infinite scroll** mode for endlessly-loading pages
- Min/Max delay configuration to pace requests
- Live preview of extracted rows with column rename / hide
- Export to **CSV** and **XLSX** (offline, via bundled SheetJS)
- Stop button + max-pages safety cap
- Zero telemetry, zero analytics, zero external requests at runtime

---

## Install (developer mode)

1. Clone this repo or download the `extension/` folder.
2. Open Chrome → `chrome://extensions`
3. Enable **Developer mode** (top-right toggle)
4. Click **Load unpacked**
5. Select the `extension/` folder

The extension icon appears in the toolbar. Pin it for easy access.

---

## Usage

1. Go to the page you want to scrape.
2. Click the extension icon.
3. Click **Try another table** → the extension auto-detects the dominant repeating structure and shows a preview.
4. For multi-page scraping:
   - **Pagination with Next button**: click *Locate "Next" button*, then click the actual Next button on the page (it gets a green outline on hover). Then click **Start crawling**.
   - **Infinite scroll**: click *Infinite scroll mode*, then **Start crawling**.
5. Adjust **Min delay** / **Max delay** as needed (default 1s / 20s).
6. When done, click **Download CSV** or **Download XLSX**.

---

## Permissions explained

| Permission | Why we need it |
|---|---|
| `activeTab` | To run the detector / crawler in the tab you click on |
| `scripting` | To inject the content script that does the DOM analysis |
| `storage` | To remember your last min/max delay settings (local only) |
| `<all_urls>` | Required so the extension can run on any site you visit |

The extension does **not** read pages you didn't ask it to scrape. The content script is only injected when you open the popup on the active tab.

---

## Security audit

You can audit this extension yourself:

```bash
# 1. No external URLs anywhere in the code
grep -rEn "https?://" extension/ --include="*.js" --include="*.html" --include="*.json"
# Expected: only the SheetJS attribution comment + manifest description references.

# 2. No fetch / XMLHttpRequest / WebSocket
grep -rEn "fetch\(|XMLHttpRequest|WebSocket" extension/src/

# 3. No eval / Function() constructor
grep -rEn "\beval\(|new Function" extension/src/

# 4. SheetJS is the only third-party dep, vendored locally (no CDN at runtime)
sha256sum extension/lib/xlsx.full.min.js
```

If any of these checks return suspicious results in a future release, do not trust it.

---

## Roadmap

- [ ] Dark mode
- [ ] Saved scrape templates per domain
- [ ] CSV append mode for incremental crawls
- [ ] XPath fallback when CSS selector breaks across pages
- [ ] Optional headless mode via Native Messaging

---

## License

MIT — see `LICENSE`.

## Third-party

- [SheetJS](https://sheetjs.com/) (Apache-2.0) for XLSX export — bundled locally in `lib/xlsx.full.min.js`.
