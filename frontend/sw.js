const CACHE_NAME = 'life-bio-2026-12-08-v2-river';
const BUILD_ID = '2026-12-08-v2-river';

// Every ES module is part of the shell: one missing module breaks the next
// offline launch, so this list changes whenever js/ gains or renames a file.
const APP_SHELL_CRITICAL = [
  './',
  './index.html',
  './styles.css',
  './js/app.js',
  './js/api.js',
  './js/audio-capture.js',
  './js/grok-live.js',
  './js/aai-record.js',
  './pcm-worklet.js',
  './manifest.json',
  './vendor/vue.global.prod.js',
];

const APP_SHELL_OPTIONAL = [
  './assets/icon.svg',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/icon-maskable-512.png',
  './assets/apple-touch-icon.png',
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

  // Private archive data and all voice traffic (AssemblyAI streaming, xAI
  // realtime) bypass Cache Storage.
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

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME)
            .then((cache) => cache.put('./index.html', copy))
            .catch(() => {});

          return response;
        })
        .catch(() => caches.match('./index.html')),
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
