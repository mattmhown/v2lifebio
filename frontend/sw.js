const CACHE_NAME = 'life-bio-v2-2026-12-08-r4';
const BUILD_ID = 'life-bio-v2-2026-12-08-r4';

// Every ES module of the v2 app is critical: missing one module would
// break the app shell on the next offline launch. The list must be
// updated atomically whenever js/ modules are added or renamed.
const APP_SHELL_CRITICAL = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './pcm-worklet.js',
  './vendor/vue.global.prod.js',
  './js/api.js',
  './js/audio-capture.js',
  './js/grok-live.js',
  './js/aai-record.js',
  './js/app.js',
];

const APP_SHELL_OPTIONAL = [
  './assets/icon.svg',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/icon-maskable-512.png',
  './assets/apple-touch-icon.png',
  './assets/background.svg',
];

self.addEventListener('install', (event) => {
  // Do not replace an active voice client without the owner's explicit action.
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Bypass the HTTP cache so a new worker never precaches stale files.
    const fresh = (url) => new Request(url, { cache: 'reload' });
    await cache.addAll(APP_SHELL_CRITICAL.map(fresh));
    await Promise.all(
      APP_SHELL_OPTIONAL.map((url) => (
        cache.add(fresh(url)).catch(() => {})
      )),
    );
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      )),
      self.clients.claim(),
    ]),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (request.method !== 'GET') return;

  // Private application data and all voice-provider traffic bypass Cache
  // Storage. This covers the api.php proxy, ephemeral token flows, and
  // the direct browser sockets to xAI and AssemblyAI.
  if (
    url.pathname.endsWith('/api.php') ||
    url.hostname.endsWith('assemblyai.com') ||
    url.hostname.endsWith('x.ai')
  ) {
    return;
  }

  if (url.origin !== self.location.origin) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;

        return fetch(request).then((response) => {
          if (!response || response.status !== 200) return response;

          const copy = response.clone();
          caches.open(CACHE_NAME)
            .then((cache) => cache.put(request, copy))
            .catch(() => {});

          return response;
        }).catch(() => cached);
      }),
    );
    return;
  }

  // The shell is served from this worker's own cache, so index.html and
  // the cache-first modules always come from the same build. A new build
  // arrives through the worker update banner, never as a half-mixed shell.
  if (request.mode === 'navigate') {
    event.respondWith(
      caches.match('./index.html', { cacheName: CACHE_NAME })
        .then((cached) => cached || fetch(request)),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;

      return fetch(request).then((response) => {
        if (!response || response.status !== 200) return response;

        const copy = response.clone();
        caches.open(CACHE_NAME)
          .then((cache) => cache.put(request, copy))
          .catch(() => {});

        return response;
      });
    }),
  );
});

console.info(`Life Bio service worker ${BUILD_ID}`);
