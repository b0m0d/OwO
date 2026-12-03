"use strict";

const CACHE = "owo-mobile-shell-v1";
const ROOT = "/mobile/";
const FILES = [
  ROOT, ROOT + "app.v1.js", ROOT + "style.v1.css", ROOT + "manifest.webmanifest",
  ROOT + "icon-192.png", ROOT + "icon-512.png", ROOT + "icon-maskable.png",
];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith("owo-mobile-shell-") && key !== CACHE)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || !FILES.includes(url.pathname) ||
      (request.mode !== "navigate" && url.search)) return;
  if (request.mode === "navigate" && url.pathname === ROOT) {
    event.respondWith(fetch(request).then(response => {
      if (!response.ok) return caches.match(ROOT).then(fallback => fallback || response);
      const shell = response.clone();
      return caches.open(CACHE).then(cache => cache.put(ROOT, shell)).then(() => response, () => response);
    }).catch(() => caches.match(ROOT)));
    return;
  }
  event.respondWith(caches.match(url.pathname).then(hit => hit || fetch(request)));
});
