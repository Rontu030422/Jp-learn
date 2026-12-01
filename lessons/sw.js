/* 日语新概念课 shell cache. Bump CACHE when lesson files change. */
const CACHE = "jp-lessons-v2";
const SHELL = [
  "./",
  "./index.html",
  "./app.css",
  "./app.js",
  "./lessons.js",
  "./check.js",
  "./manifest.webmanifest",
  "./favicon.svg",
  "./icon-180.png",
  "./icon-192.png",
  "./icon-512.png",
  "./apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await Promise.all(
        SHELL.map(async (url) => {
          try {
            const res = await fetch(new URL(url, self.location.href), { cache: "no-cache" });
            if (res && res.status === 200) await cache.put(url, res);
          } catch {
            /* one missing file should not block install */
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    (async () => {
      try {
        const res = await fetch(req, { cache: "no-cache" });
        if (res && res.status === 200 && res.type === "basic") {
          const copy = res.clone();
          const cache = await caches.open(CACHE);
          await cache.put(req, copy);
        }
        return res;
      } catch {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(req);
        if (cached) return cached;
        if (req.mode === "navigate") {
          return (
            (await cache.match("./index.html")) ||
            (await cache.match("./")) ||
            new Response("暂时打不开。请连上网络后再试一次。", {
              status: 503,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            })
          );
        }
        throw new Error("offline");
      }
    })()
  );
});
