const CACHE_NAME = 'readaloud-pdf-v11';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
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
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(APP_SHELL_ASSETS);
      // Best-effort cache of pinned PDF.js CDN assets for offline reading
      await Promise.allSettled(
        EXTERNAL_ASSETS.map((url) =>
          fetch(url, { mode: 'cors' })
            .then((response) => {
              if (response.ok) {
                return cache.put(url, response);
              }
              return undefined;
            })
            .catch(() => undefined)
        )
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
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

  // Cache-first for app shell and pinned PDF.js assets, updating cache in background for same-origin
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.ok && (response.type === 'basic' || response.type === 'cors')) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => cached);

      if (cached) {
        if (isSameOrigin) {
          event.waitUntil(networkFetch);
        }
        return cached;
      }
      return networkFetch;
    })
  );
});
