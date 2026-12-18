# ReadAloud PDF — Project Guide for Agents

Private, dyslexia-friendly, mobile-first PDF reader PWA designed for Android Chrome and desktop browsers.
- **Repository:** `https://github.com/cdpatnoe/readaloud-pdf`
- **Live GitHub Pages URL:** `https://cdpatnoe.github.io/readaloud-pdf/`

## Multi-Mac Git Workflow (Autonomous)
The user has explicitly authorized the agent to manage Git automatically on this repository across both Macs without asking for confirmation on routine pulls, commits, or pushes:
- **Start of session / before editing:** Automatically run `git pull --rebase` so you have the latest commits from the other Mac.
- **After completing and verifying changes:** Automatically stage (`git add`), commit with a clear message, and push (`git push`) to `origin main`. GitHub Pages auto-deploys from the root of `main`.
- **Service Worker cache busting & version:** Whenever `index.html`, `styles.css`, or `app.js` changes, bump both `CACHE_NAME` in `sw.js` (e.g., `readaloud-pdf-v8`) and `APP_VERSION` in `app.js` (plus the fallback label in `index.html`) before committing so installed Android PWAs receive the update and show the current version in the Comfort settings panel.

## Architecture & Conventions
- **Zero-build static PWA:** `index.html`, `styles.css`, `app.js`, `manifest.webmanifest`, `sw.js`, and `icons/`. Keep all asset and manifest paths relative (`./`) so GitHub Pages subpath hosting works seamlessly.
- **Security & Strict CSP:**
  - Never use inline `<script>`, inline `style="..."` attributes, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `alert()`, `confirm()`, or `prompt()`.
  - Build DOM nodes strictly with `document.createElement()`, `document.createElementNS()`, `textContent`, and `replaceChildren()`.
  - Keep PDF.js `isEvalSupported: false`, validate `%PDF-` magic bytes, and enforce the 50 MB client-side file size limit.
- **Android Chrome TTS & UX:**
  - Do not rely on `speechSynthesis.pause()` / `resume()` (unreliable on Android Chrome). Keep the cancel-on-pause + `60ms`-delayed re-speak pattern and ~220-character clause chunking.
  - Preserve Screen Wake Lock (`navigator.wakeLock`), Media Session handlers, touch-draggable Reading Ruler, swipe page navigation, `env(safe-area-inset-bottom)` safe-area padding, and WCAG AA+ contrast across all 5 themes.
- **On-Device Persistence:**
  - Settings live in `localStorage` (`readaloud_pdf_settings_v1`) with strict schema validation/clamping.
  - Multi-document Library and page/sentence reading progress live in `IndexedDB` (`readaloud_pdf_db`, store `documents`), with active document ID in `localStorage` (`readaloud_pdf_active_doc_v1`).

## Local Verification
Serve locally on `127.0.0.1` only (never `0.0.0.0`):
```bash
python3 -m http.server 8765 --bind 127.0.0.1
```
Verify in a `390×844` mobile viewport with zero console errors, zero CSP violations, and zero horizontal overflow.
