const SHELL = 'buseta-shell-v6';
const RUNTIME = 'buseta-runtime-v6';
const SHELL_FILES = ['./', './index.html', './app.css', './app.js', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './data/index.json'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== SHELL && k !== RUNTIME).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

async function netFirst(req) {
  const cache = await caches.open(RUNTIME);
  try {
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  } catch {
    // offline: replay the last response so the bus times at least show, banner flags it
    return (await cache.match(req))
      || new Response('{"data":[]}', { headers: { 'Content-Type': 'application/json' } });
  }
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      try { return await fetch(req); }
      catch { return (await caches.match('./index.html')) || Response.error(); }
    })());
    return;
  }

  if (url.origin === location.origin) {
    // network-first so a redeploy is picked up immediately; cache is the offline fallback
    e.respondWith((async () => {
      try {
        const res = await fetch(req, { cache: 'no-store' });   // ignore HTTP cache: a redeploy must land immediately
        if (res && res.ok) {
          const c = await caches.open(SHELL);
          c.put(req, res.clone());
        }
        return res;
      } catch {
        return (await caches.match(req)) || Response.error();
      }
    })());
    return;
  }

  // KMB / Citybus live APIs — always fresh when online, cached copy when offline
  if (/etabus\.gov\.hk|rt\.data\.gov\.hk/.test(url.hostname)) {
    e.respondWith(netFirst(req));
  }
});
