const shell = "watchdog-shell-v17";
const assets = [
  "/", "/app.css", "/app.js", "/agent-limits.js", "/profile-editor.js", "/profile-flow.js", "/profile-visual.js",
  "/skill-mentions.js", "/icon.svg", "/icon-192.png", "/icon-512.png", "/manifest.webmanifest",
];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(shell).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith("watchdog-shell-") && name !== shell) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || !assets.includes(url.pathname)) return;
  event.respondWith(fetch(event.request).catch(async () => {
    const cache = await caches.open(shell);
    return (await cache.match(url.pathname)) ?? Response.error();
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = new URL(`/#task=${event.notification.data.id}`, self.location.origin).href;
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = clients.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) {
      await existing.navigate(url);
      await existing.focus();
    } else await self.clients.openWindow(url);
  })());
});
