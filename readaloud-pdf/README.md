# ReadAloud PDF

A private, dyslexia-friendly, mobile-first PDF reader and Progressive Web App (PWA) built for Android Chrome and desktop browsers.

All PDFs, pasted text, and reading progress stay **100% on your device** — nothing is ever uploaded to a server.

## Features
- **On-Device PDF Text Extraction** via PDF.js (`isEvalSupported: false`, PDF header validation, 50 MB client-side safety limit)
- **Android-Reliable Text-to-Speech** with sentence-by-sentence highlighting, clause chunking for long sentences, clean pause/resume, Screen Wake Lock, and Media Session controls
- **On-Device Library (IndexedDB)** saving multiple PDFs and pasted texts with automatic page/sentence progress tracking and two-tap delete
- **Dyslexia-Friendly Comfort Controls**: 5 low-glare themes, adjustable text size and spacing, and a touch-draggable Reading Ruler
- **Installable Offline PWA**: install directly to your Android home screen via Chrome

## Running Locally
```bash
python3 -m http.server 8765 --bind 127.0.0.1
```
Then open `http://127.0.0.1:8765/`.
