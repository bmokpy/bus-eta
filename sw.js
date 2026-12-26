const SHELL = 'buseta-shell-v230';
const RUNTIME = 'buseta-runtime-v230';
// 食肆快照（data/restaurants.json，1.9 MB / 655 KB gz）放獨立 cache：
// 只下載一次，之後每次改版都唔會重新拉；用 stale-while-revalidate 更新。
const FOOD = 'buseta-food-v1';
const FOOD_URL = new URL('./data/restaurants.json', self.location.href).href;
const SHELL_FILES = ['./', './index.html', './app.css', './app.js', './lib/fare.js', './lib/food.js',
  './lib/weather.js', './lib/search.js', './lib/place.js', './lib/parking.js', './lib/fuel.js', './lib/schedule.js', './lib/regexq.js', './lib/nlb.js',
  './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png',
  './data/index.json', './data/toilets.json', './data/carparks.json', './data/fuel.json', './data/schedules.json',
  './data/gmb.json', './data/nlb.json', './data/mtr.json', './data/places.json'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(SHELL);
    await c.addAll(SHELL_FILES);
    const f = await caches.open(FOOD);
    if (!(await f.match(FOOD_URL))) {
      try { await f.add(FOOD_URL); } catch { /* offline install: 第一次開食肆頁再抓 */ }
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== SHELL && k !== RUNTIME && k !== FOOD).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

async function netFirst(req) {
  const cache = await caches.open(RUNTIME);
  try {
    // build a clean CORS request: replaying the page's `cache: no-store` Request can fail
    const res = await fetch(new Request(req.url, { mode: 'cors', credentials: 'omit', cache: 'no-store' }));
    if (res && res.ok) {
      try { await cache.put(new Request(req.url), res.clone()); } catch { /* quota / opaque */ }
    }
    return res;
  } catch {
    const hit = await cache.match(req.url);
    // offline: replay the last response so the bus times at least show
    return hit || new Response('{"data":[]}', { headers: { 'Content-Type': 'application/json' } });
  }
}

/** 食肆快照：cache 先行（即時開），背景更新；離線交返 cache，完全冇就空陣列。 */
async function foodSnapshot() {
  const c = await caches.open(FOOD);
  const hit = await c.match(FOOD_URL);
  const net = fetch(new Request(FOOD_URL, { cache: 'no-store' }))
    .then(res => { if (res && res.ok) c.put(FOOD_URL, res.clone()).catch(() => {}); return res; })
    .catch(() => null);
  if (hit) { net; return hit; }
  const res = await net;
  return res || new Response('[]', { headers: { 'Content-Type': 'application/json' } });
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.href.split('?')[0] === FOOD_URL) {
    e.respondWith(foodSnapshot());
    return;
  }

  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      try { return await fetch(req, { cache: 'no-store' }); }   // never serve a stale shell
      catch { return (await caches.match('./index.html')) || Response.error(); }
    })());
    return;
  }

  if (url.origin === location.origin) {
    if (url.pathname.includes('/data/')) {
      // 資料快照（index/gmb 等約 2.8MB）：cache-first stale-while-revalidate，唔好每次冷開重新下載。
      // 資料只喺 deploy＋bump 版本嗰陣變，嗰陣新 SW install 會 precache 全部，唔會食舊資料。
      e.respondWith((async () => {
        const c = await caches.open(SHELL);
        const hit = await c.match(req);
        const net = fetch(req, { cache: 'no-store' })
          .then(res => { if (res && res.ok) c.put(req, res.clone()).catch(() => {}); return res; })
          .catch(() => null);
        if (hit) { net; return hit; }
        return (await net) || Response.error();
      })());
      return;
    }
    // shell（html/js/css）：network-first so a redeploy is picked up immediately; cache is the offline fallback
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
