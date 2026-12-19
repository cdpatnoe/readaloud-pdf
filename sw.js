const CACHE_NAME = 'readaloud-pdf-v13';
const VENDOR_CACHE_NAME = 'readaloud-pdf-vendor-v1';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './tts-worker.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-maskable.svg'
];

const EXTERNAL_ASSETS = [
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS)),
      caches.open(VENDOR_CACHE_NAME).then((vendorCache) =>
        Promise.allSettled(
          EXTERNAL_ASSETS.map(async (url) => {
            const existing = await vendorCache.match(url);
            if (existing) return undefined;
            const response = await fetch(url, { mode: 'cors' });
            if (response.ok) {
              return vendorCache.put(url, response);
            }
            return undefined;
          })
        )
      )
    ])
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  const keepCaches = new Set([CACHE_NAME, VENDOR_CACHE_NAME]);
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => !keepCaches.has(key))
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const isSameOrigin = url.origin === self.location.origin;
  const isTrustedPdfCdn =
    url.origin === 'https://cdnjs.cloudflare.com' &&
    url.pathname.startsWith('/ajax/libs/pdf.js/3.11.174/');
  const isTrustedTtsCdn =
    (url.origin === 'https://cdnjs.cloudflare.com' &&
      url.pathname.startsWith('/ajax/libs/onnxruntime-web/1.18.0/')) ||
    (url.origin === 'https://cdn.jsdelivr.net' &&
      (url.pathname.includes('vits-web') ||
        url.pathname.includes('onnxruntime-web') ||
        url.pathname.includes('piper')));

  if (!isSameOrigin && !isTrustedPdfCdn && !isTrustedTtsCdn) return;

  // Same-origin app shell: network-first with cache fallback so updates appear on the first refresh,
  // while still working 100% offline when there is no connection.
  if (isSameOrigin) {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then(async (response) => {
          if (response && response.ok && response.type === 'basic') {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
            return response;
          }
          const cached = await caches.match(request);
          return cached || response;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // Pinned third-party CDN assets (PDF.js, ONNX Runtime, Piper WASM): cache-first in persistent vendor cache
  event.respondWith(
    caches.open(VENDOR_CACHE_NAME).then(async (vendorCache) => {
      const cached = await vendorCache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response && response.ok && (response.type === 'basic' || response.type === 'cors')) {
        vendorCache.put(request, response.clone());
      }
      return response;
    })
  );
});
