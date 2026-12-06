/*
 * Service worker — deliberately minimal.
 *
 * Rules:
 *  - Never cache authentication, API calls, or anything with a session in it.
 *    A stale authenticated page served to the wrong user is a security bug, not
 *    a caching bug.
 *  - Navigations are network-first with an offline fallback page. HTML is
 *    never cached, so a deploy is visible on the next page load.
 *  - App code (/_next/static) is NOT handled here (2026-12-06). It is
 *    content-hashed and served immutable, so the browser's own HTTP cache
 *    already keeps it, and it ages out on its own. When this worker cached it,
 *    every deploy's chunks piled up in one cache that was never cleared,
 *    because this file did not change between deploys.
 *  - Icons and brand images keep their names when they are regenerated
 *    (npm run brand:assets), so they are network-first: the cache is only the
 *    offline fallback. Cache-first served the first copy forever.
 *
 * Bump CACHE_VERSION whenever the offline page, the precache list or a rule
 * above changes: activate deletes every cache with another name.
 */
const CACHE_VERSION = "v2";
const CACHE_NAME = `crouse-barn-${CACHE_VERSION}`;
const OFFLINE_URL = "/offline.html";

const PRECACHE = [OFFLINE_URL, "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** Paths that must always hit the network. */
function isNeverCached(url) {
  return (
    url.pathname.startsWith("/auth/") ||
    url.pathname.startsWith("/api/") ||
    url.pathname === "/sign-in"
  );
}

self.addEventListener("fetch", (event) => {
  const { request } = event;

  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Cross-origin (Supabase, fonts) and auth traffic: straight to the network.
  if (url.origin !== self.location.origin || isNeverCached(url)) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match(OFFLINE_URL)) ?? Response.error();
      }),
    );
    return;
  }

  const isNamedImage = url.pathname.startsWith("/icons/") || url.pathname.startsWith("/brand/");

  // Everything else, app code included, is the browser's business.
  if (!isNamedImage) return;

  // Network first; keep the newest copy for when there is no network.
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => (await caches.match(request)) ?? Response.error()),
  );
});
