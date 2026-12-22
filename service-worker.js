/**
 * Offline shell for Breathe.
 *
 * The filename must stay `service-worker.js`. The previous build registered
 * that exact path with a cache-first strategy and no revalidation, so renaming
 * it would leave the old worker installed and serving the old app from cache
 * indefinitely. Keeping the name lets the browser byte-compare the script,
 * install this one, and drop every old cache on activate.
 *
 * Strategy:
 *   navigations     cache-first from the versioned shell (atomic updates via VERSION),
 *                   falling back to the network if uncached
 *   precached shell pure cache-first (updates roll over atomically via VERSION)
 *   other assets    cache-first, revalidated in the background via waitUntil
 *   cross-origin    left alone
 */

const VERSION = 'v1.16.8';
const CACHE = `breathe-${VERSION}`;

const SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './src/main.js',
  './src/dom.js',
  './src/engine.js',
  './src/exercises.js',
  './src/storage.js',
  './src/audio.js',
  './src/haptics.js',
  './src/wakelock.js',
  './src/voice.js',
  './src/ui/ring.js',
  './src/ui/controls.js',
  './src/ui/sheet.js',
  './src/ui/home.js',
  './src/ui/session.js',
  './src/ui/complete.js',
  './src/ui/settings.js',
  './src/ui/history.js',
  './icons/icon-192x192.PNG',
  './icons/icon-512x512.PNG'
];

const SHELL_URLS = new Set(SHELL.map((path) => new URL(path, self.location.href).href));

let cachePromise = null;
function openCache() {
  if (!cachePromise) {
    cachePromise = caches.open(CACHE).catch((err) => {
      cachePromise = null;
      throw err;
    });
  }
  return cachePromise;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    openCache().then((cache) =>
      // Individually, so one bad entry cannot fail the whole install.
      Promise.all(
        SHELL.map((url) =>
          cache.add(new Request(url, { cache: 'reload' }))
            .catch((err) => console.warn('[sw] could not precache', url, err))
        )
      )
    )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(navigateStrategy(event, request));
    return;
  }

  event.respondWith(assetStrategy(event, request));
});

/**
 * Cache-first from the versioned shell so installed launches are instant even
 * on slow or flaky networks and index.html stays in lockstep with cached JS/CSS.
 * Updates arrive atomically via registration.update() and a bumped VERSION.
 */
async function navigateStrategy(event, request) {
  const cache = await openCache();
  const cached = (await cache.match('./index.html')) || (await cache.match('./'));
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (response && response.ok) {
      event.waitUntil(cache.put('./index.html', response.clone()));
    }
    return response;
  } catch (e) {
    return offlineResponse();
  }
}

/**
 * Precached shell assets are served purely from the versioned cache — zero
 * startup network/disk churn and no risk of mixing files from two versions if
 * connectivity drops mid-refresh. Any uncached or non-shell same-origin asset
 * falls back to the network and refreshes under event.waitUntil().
 */
async function assetStrategy(event, request) {
  const cache = await openCache();
  const cached = await cache.match(request);

  if (cached) {
    if (!SHELL_URLS.has(request.url)) {
      event.waitUntil(
        fetch(request)
          .then((response) => {
            if (response && response.ok && response.type === 'basic') {
              return cache.put(request, response.clone());
            }
          })
          .catch(() => null)
      );
    }
    return cached;
  }

  try {
    const response = await fetch(request);
    if (response && response.ok && response.type === 'basic') {
      event.waitUntil(cache.put(request, response.clone()));
    }
    return response || offlineResponse();
  } catch (e) {
    return offlineResponse();
  }
}

function offlineResponse() {
  return new Response('Offline', {
    status: 503,
    statusText: 'Offline',
    headers: { 'Content-Type': 'text/plain' }
  });
}

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
