// Service worker for She Already Knows PWA.
// Strategy: network-first for all requests (app is dynamic/API-driven).
// Caches the shell on install so the app opens instantly on repeat visits
// even with a slow connection, then fetches fresh content in the background.

const CACHE = "sak-shell-v1";

const SHELL = [
  "/",
  "/manifest.json",
  "https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,500;1,400&family=DM+Sans:wght@300;400;500;600&display=swap",
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  // Skip cross-origin API calls (Supabase, Stripe, Netlify functions, CDN scripts).
  const url = new URL(e.request.url);
  const isSameOrigin = url.origin === self.location.origin;
  const isNavigate = e.request.mode === "navigate";

  if (!isSameOrigin && !isNavigate) return;

  e.respondWith(
    fetch(e.request)
      .then((res) => {
        // Cache successful same-origin GET responses.
        if (isSameOrigin && e.request.method === "GET" && res.ok) {
          const clone = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
