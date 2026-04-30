# Security policy

## Threat model

This extension is designed for users who **cannot trust closed-source scraping extensions** with their browsing data — investigators, researchers, OSINT analysts, security teams, journalists.

### Guarantees

1. **No external network calls at runtime.** The extension never talks to a server we control.
2. **No telemetry, analytics, error reporting, or "anonymous usage stats".**
3. **No code is loaded dynamically.** Everything ships in the `.zip` / `.crx`. No `eval`, no `new Function()`, no remote scripts.
4. **Permissions are minimal.** See `README.md` for the full list and rationale.

### Non-guarantees

- We cannot prevent the **target website** from detecting that you scraped it. Use delays.
- We cannot bypass anti-bot systems (Cloudflare, DataDome, etc.). Out of scope.
- Scraped data is stored in extension memory only until you export it. If you close the tab, it's gone.

## Reporting a vulnerability

Open a GitHub issue with the `[security]` tag, or contact the maintainers privately if the issue is sensitive.

## Reproducing the build

The extension is plain JavaScript — no transpilation, no bundler. The `.zip` you load is byte-identical to the source tree.

```bash
cd extension
zip -r ../open-data-scraper.zip . -x "*.DS_Store" -x ".git*"
sha256sum ../open-data-scraper.zip
```

If the published release SHA does not match what you produce locally, do not trust the release.
