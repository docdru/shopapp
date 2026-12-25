/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />

// Caches the app shell so the app opens without signal (store basements).
// API calls are never cached here: the app keeps its own copy of the data
// (src/lib/storage.ts).

import { self as sw } from '$app/service-worker';
import { version } from '$app/env';
import { assets, immutable } from '$app/manifest';

const NAVIGATE_MS = 3000;
const CACHE = `shell-${version}`;
// Manifest paths are relative to the base path. The app sets no base path
// (it's served at /), so a leading slash makes them absolute URLs.
const SHELL = [
  ...immutable.map((f) => `/${f.path}`), // Vite output (JS, CSS)
  ...assets.map((f) => `/${f.path}`), // everything in static/
  '/'
];

sw.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => sw.skipWaiting())
  );
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => sw.clients.claim())
  );
});

sw.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== sw.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/_/')) return;

  // Page navigations: network first, but fall back to the cached app shell
  // when there's no answer within a moment (weak signal) or the server is down.
  if (req.mode === 'navigate') {
    event.respondWith(
      Promise.race([
        fetch(req),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), NAVIGATE_MS))
      ])
        .then((res) => (res.status >= 500 ? Promise.reject(res) : res))
        .catch(async (failed) => {
          const shell = await caches.match('/', { ignoreVary: true });
          return shell ?? (failed instanceof Response ? failed : Response.error());
        })
    );
    return;
  }

  // Static assets: cache first. PocketBase sends `Vary: Origin`, which would
  // make module scripts miss the cache; the files are the same for everyone.
  event.respondWith(caches.match(req, { ignoreVary: true }).then((hit) => hit ?? fetch(req)));
});
