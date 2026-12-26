/* 出行通HK — KMB + Citybus + GMB real-time ETA PWA */
(() => {
  'use strict';

  const API = {
    kmbStop: id => `https://data.etabus.gov.hk/v1/transport/kmb/stop-eta/${encodeURIComponent(id)}`,
    ctbEta: (id, route) => `https://rt.data.gov.hk/v2/transport/citybus/eta/CTB/${encodeURIComponent(id)}/${encodeURIComponent(route)}`,
    /* 綠色專線小巴（TD data.etagmb.gov.hk）：一個站嘅所有小巴線／一條線指定站 */
    gmbStop: id => `https://data.etagmb.gov.hk/eta/stop/${encodeURIComponent(id)}`,
    gmbRouteStop: (rid, seq, sseq) => `https://data.etagmb.gov.hk/eta/route-stop/${rid}/${seq}/${sseq}`,
    /* 嶼巴（新大嶼山巴士）：一條線一個方向一個 routeId，要指定站 */
    nlbEta: (rid, sid) => `https://rt.data.gov.hk/v2/transport/nlb/stop.php?action=estimatedArrivals&routeId=${encodeURIComponent(rid)}&stopId=${encodeURIComponent(sid)}&language=tc`,
    /* 港鐵巴士（Light Rail Feeder Bus，K 線／506）：POST 一次過攞成條線所有站 */
    mtrBus: 'https://rt.data.gov.hk/v1/transport/mtr/bus/getSchedule',
  };
  const CO = { K: '九巴', C: '城巴', G: '小巴', N: '嶼巴', M: '鐵巴' };
  const COC = { K: 'kmb', C: 'ctb', G: 'gmb', N: 'nlb', M: 'mtr' };
  const SAVED_KEY = 'buseta.saved.v2';
  const OLD_KEY = 'buseta.saved.v1';
  const PREF_KEY = 'buseta.prefs.v1';
  const REFRESH_MS = 15000;
  const GEO_AUTO_MS = 300000;   // autotick／onResume 自動定位嘅最短間隔（手動 ⟳ 強制跳過）
  const BUILD = 'v230';
  // one bus reported twice (two service types / two platforms) lands inside this window
  const DUP_MS = 150000;

  let STOPS = [], ROUTES = [], ROUTE_BY_KEY = new Map(), STOP_ROUTES = [];
  let GROUPS = [], GROUP_BY_KEY = new Map(), STOP_GROUP = [];
  const STOP_INDEX_BY_ID = new Map();   // 官方 stop id → STOPS index（收藏單一方向要用）
  const MEMBER_DIR = new Map(), SIDES_CACHE = new Map();
  let saved = [], geo = null, geoAt = 0, posErr = false, timer = null, seq = 0;
  let geoTryAt = 0, geoFixBusy = null;   // 上次試定位嘅時間（成功經 setGeo／失敗經 autoGeo 更新，只用嚟 throttle）
  let PLACES = null, STOP_NAMES = [], STOP_PTS = [];
  const GMB_BY_ID = new Map();          // "route_id|route_seq" → route key（小巴 ETA 只回 id）
  const PREF_DEFAULTS = { groupDirs: true, weather: true, swapTrip: true, showFare: true, walkSpeed: 1.0, interchangeM: 500, boardM: 1000, alightM: 1000, placeM: 450, placeOn: true, wakeLock: false, skin: 'default', airportLines: true };
  let prefs = { ...PREF_DEFAULTS };
  /** 機場／口岸線（A／E／NA）：由 prefs.airportLines 開關決定入唔入路線規劃。
   *  入嘅時候排最低：普通線（0）→ A／E（1）→ NA 通宵（2）。 */
  const isAirportLine = no => /^(A|E|NA)\d/i.test(String(no || '')) || /機場|口岸|港珠澳/.test(String(no || ''));
  const airTier = no => /^NA\d/i.test(String(no || '')) ? 2 : (isAirportLine(no) ? 1 : 0);
  /** 目的地本身就係機場／口岸／博覽館 → 即使 setting 熄咗機場線，都仍然計（舊有例外） */
  const destIsAirport = () => /機場|口岸|港珠澳|Airport|博覽館/i.test((dest && dest.name) || '');

  /** 班次表（schedOf）判斷：係唔係繁忙時間線（今日／平日有 早上／黃昏／繁忙時間 tag）。
   *  planner 用佢嚟排低優先（剛剛喺機場線之上）同埋顯示 badge。 */
  const _rushCache = new Map();
  function isRushRoute(r) {
    if (!r) return false;
    const hit = _rushCache.get(r.k);
    if (hit !== undefined) return hit;
    let v = false;
    try {
      const e = schedOf(r);
      if (e) v = ['wk', 'sa', 'su'].some(d => (Sched.tags(e, d) || []).some(t => /繁忙時間/.test(t)));
    } catch { v = false; }
    _rushCache.set(r.k, v);
    return v;
  }
  /** 班次表 tags（app 用）：N 字頭路線一律標「通宵線」，唔用 早上／傍晚／繁忙時間 */
  const NIGHT_RE = /^N\w?\d+\w?$/i;   // N241 / NA21 / N40A … 都算通宵線
  function schedTagsOf(r, day) {
    let t = [];
    try { t = Sched.tags(schedOf(r), day) || []; } catch { t = []; }
    if (NIGHT_RE.test(String(r.r || ''))) {
      const hasSp = t.includes('含特別班次');
      const out = [];
      for (const x of t) {
        const y = /繁忙時間/.test(x) ? '通宵線' : x;
        if (y !== '含特別班次' && !out.includes(y)) out.push(y);
      }
      if (!out.includes('通宵線')) out.push('通宵線');   // 冇班次表資料都要出
      if (hasSp) out.push('含特別班次');                 // 含特別班次 永遠最後
      t = out;
    }
    return t;
  }
  /** planner 卡上嘅班次 badge（繁忙時間／只限平日／今日唔服務）；冇就用返 kindTag */
  function plannerTag(r) {
    let keep = [];
    try {
      keep = (Sched.tags(schedOf(r), Sched.dayType()) || []).filter(x => /繁忙時間|只限平日|今日唔服務/.test(x));
    } catch { keep = []; }
    if (keep.length) return keep.map(x => `<span class="stag${x === '今日唔服務' ? ' off' : ''}">${esc(x)}</span>`).join('');
    return kindTag(r);
  }

  function readPrefs() {
    try { prefs = Object.assign({ ...PREF_DEFAULTS }, JSON.parse(localStorage.getItem(PREF_KEY) || '{}')); }
    catch { prefs = { ...PREF_DEFAULTS }; }
  }
  const writePrefs = () => localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  readPrefs();                                        // 一定要先讀，否則下面遷移會用預設覆寫用戶設定
  if (!prefs._mig1) {                                 // 一次性：舊預設 1000 → 500
    if (Number(prefs.interchangeM) === 1000) prefs.interchangeM = 500;
    prefs._mig1 = 1;
    writePrefs();
  }

  /* 設計風格（skin）：default = 原本青色圓潤風；chase = Chase DESIGN.md 那套
     （Chase Blue、Open Sans、4–8px 圓角、hairline + 單層陰影）。 */
  const SKIN_FONTS = {
    chase: 'https://fonts.googleapis.com/css2?family=Open+Sans:wght@300;400;600;700&display=swap',
    wise: 'https://fonts.googleapis.com/css2?family=Inter:wght@400;600;900&display=swap',
  };
  function applySkin() {
    const skin = SKIN_FONTS[prefs.skin] ? prefs.skin : 'default';
    document.documentElement.dataset.skin = skin;
    /* 只有非預設風格先載入字體（預設零額外 request）；離線就 fallback 系統字 */
    let link = document.getElementById('skinfont');
    const href = SKIN_FONTS[skin];
    if (href) {
      if (!link) {
        const pc = document.createElement('link');
        pc.rel = 'preconnect'; pc.href = 'https://fonts.gstatic.com'; pc.crossOrigin = 'anonymous';
        link = document.createElement('link');
        link.id = 'skinfont'; link.rel = 'stylesheet';
        document.head.append(pc, link);
      }
      if (link.href !== href) link.href = href;
    } else if (link) {
      link.remove();
    }
    const mt = document.querySelector('meta[name="theme-color"]');
    if (mt) {
      const tc = getComputedStyle(document.documentElement).getPropertyValue('--theme-color').trim();
      if (tc) mt.content = tc;
    }
  }
  applySkin();
  const darkMq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
  if (darkMq && darkMq.addEventListener) darkMq.addEventListener('change', applySkin);
  if (!prefs._mig2) {                                 // 一次性：舊預設步行速度 0.5 → 1.0 m/s
    if (Number(prefs.walkSpeed) === 0.5) prefs.walkSpeed = 1.0;
    prefs._mig2 = 1;
    writePrefs();
  }

  const $view = document.getElementById('view');
  const $refresh = document.getElementById('refresh');

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ---------- data ---------- */
  async function loadDb() {
    const res = await fetch('data/index.json');
    if (!res.ok) throw new Error('data ' + res.status);
    const db = await res.json();
    STOPS = db.stops;
    ROUTES = db.routes;
    ROUTE_BY_KEY = new Map(ROUTES.map(r => [r.k, r]));
    STOP_ROUTES = STOPS.map(() => []);
    for (const r of ROUTES) for (const i of r.p) STOP_ROUTES[i].push(r.k);
    STOP_NAMES = STOPS.map(s => ((s[2] || '') + ' ' + (s[3] || '')).toLowerCase());
    STOP_PTS = STOPS.map(s => [s[4], s[5]]);
  }

  let _gmbDone = false;
  async function loadGmb() {
    if (_gmbDone) return false;
    _gmbDone = true;
    try { await mergeGmb(); return true; } catch (e) { console.warn('gmb skipped', e); return false; }
  }

  async function mergeGmb() {
    const res = await fetch('./data/gmb.json');
    if (!res.ok) return;
    const db = await res.json();
    const base = STOPS.length;
    for (const s of (db.stops || [])) {
      STOPS.push(['G', String(s[0]), s[1] || s[2] || '', s[2] || '', s[3], s[4]]);
      STOP_ROUTES.push([]);              // 新站要有自己嘅路線清單，否則 buildGroups 會爆
    }
    for (const r of (db.routes || [])) {
      const p = (r.p || []).map(i => base + i).filter(i => i >= base && i < STOPS.length);
      if (p.length < 2) continue;
      const route = {
        k: r.k, co: 'G', r: r.r, b: r.s === '2' ? 'I' : 'O', s: String(r.s || '1'),
        id: r.id, reg: r.reg, o: r.o || '', d: r.d || '', oe: r.oe || '', de: r.de || '',
        desc: r.desc || '', hw: r.hw || [], p,
      };
      if (ROUTE_BY_KEY.has(route.k)) continue;
      ROUTES.push(route);
      ROUTE_BY_KEY.set(route.k, route);
      for (const i of p) STOP_ROUTES[i].push(route.k);
      GMB_BY_ID.set(r.id + '|' + String(r.s || '1'), route.k);
    }
  }

  let _nlbDone = false;
  async function loadNlb() {
    if (_nlbDone) return false;
    _nlbDone = true;
    try { await mergeNlb(); return true; } catch (e) { console.warn('nlb skipped', e); return false; }
  }

  /** 嶼巴併入同一套 STOPS／ROUTES（co='N'）。每條 routeId 係單一方向，所以 b 固定 'O'。 */
  async function mergeNlb() {
    const res = await fetch('./data/nlb.json');
    if (!res.ok) return;
    const db = await res.json();
    const base = STOPS.length;
    for (const s of (db.stops || [])) {
      STOPS.push(['N', String(s[0]), s[1] || s[2] || '', s[2] || '', s[3], s[4]]);
      STOP_ROUTES.push([]);
    }
    for (const r of (db.routes || [])) {
      const p = (r.p || []).map(i => base + i).filter(i => i >= base && i < STOPS.length);
      if (p.length < 2) continue;
      const route = {
        k: r.k, co: 'N', r: r.r, b: r.b === 'I' ? 'I' : 'O', s: '1', id: r.id,
        reg: '', o: r.o || '', d: r.d || '', oe: '', de: '', desc: '', hw: [], p,
      };
      if (ROUTE_BY_KEY.has(route.k)) continue;
      ROUTES.push(route);
      ROUTE_BY_KEY.set(route.k, route);
      for (const i of p) STOP_ROUTES[i].push(route.k);
    }
  }

  let extrasReady = false;            // 小巴／嶼巴／港鐵巴士併入完成（cold-start deep link 要等佢）
  let _mtrDone = false;
  async function loadMtr() {
    if (_mtrDone) return false;
    _mtrDone = true;
    try { await mergeMtr(); return true; } catch (e) { console.warn('mtr skipped', e); return false; }
  }

  /** 港鐵巴士（Light Rail Feeder Bus，K12／K51／K53／506…）併入同一套 STOPS／ROUTES（co='M'）。
   *  站 ID 同 MTR getSchedule 嘅 busStopId 一樣（例 K53-U010），所以 ETA 直接對得返。 */
  async function mergeMtr() {
    const res = await fetch('./data/mtr.json');
    if (!res.ok) return;
    const db = await res.json();
    const base = STOPS.length;
    for (const s of (db.stops || [])) {
      STOPS.push(['M', String(s[0]), s[1] || s[2] || '', s[2] || '', s[3], s[4]]);
      STOP_ROUTES.push([]);
    }
    for (const r of (db.routes || [])) {
      const p = (r.p || []).map(i => base + i).filter(i => i >= base && i < STOPS.length);
      if (p.length < 2) continue;
      const route = {
        k: r.k, co: 'M', r: r.r, b: r.b === 'I' ? 'I' : 'O', s: '1', id: r.id,
        reg: '', o: r.o || '', d: r.d || '', oe: r.oe || '', de: r.de || '', desc: '', hw: [], p,
      };
      if (ROUTE_BY_KEY.has(route.k)) continue;
      ROUTES.push(route);
      ROUTE_BY_KEY.set(route.k, route);
      for (const i of p) STOP_ROUTES[i].push(route.k);
    }
  }

  /* ---------- 地名層（data/places.json）----------
     站名 ≠ 地名：260X 屯門→紅磡嘅「尖沙咀」落車站叫「廣東道,新港中心」；2B/2F 停
     「橫頭磡邨」而唔係「樂富」。所以打地名時要連方圓 prefs.placeM 米內嘅站一齊配對。 */
  const loadPlaces = Snapshot.createLoader({
    url: './data/places.json',
    parse: raw => (PLACES = Place.build(raw)),
    fallback: () => (PLACES = Place.build(null)),
  });

  /** Same-name stops within 150 m collapse into one 站, so platforms don't split a card. */
  function buildGroups() {
    const buckets = new Map();
    STOPS.forEach((s, i) => {
      const k = s[0] + '|' + (window.Names ? Names.groupKey(s[2] || s[3]) : (s[2] || s[3]));
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(i);
    });
    GROUPS = []; GROUP_BY_KEY = new Map(); STOP_GROUP = new Array(STOPS.length); NAME_CLUSTERS.clear(); NAME_GROUPS.clear(); NAME_DIR.clear(); DIR_CACHE.clear(); NAME_ALL.clear();
    MEMBER_DIR.clear(); SIDES_CACHE.clear(); STOP_INDEX_BY_ID.clear();
    for (const idxs of buckets.values()) {
      const clusters = [];
      for (const i of idxs) {
        const s = STOPS[i];
        let c = null;
        for (const cand of clusters) {
          if (s[4] && cand.lat && dist({ lat: s[4], lon: s[5] }, { lat: cand.lat, lon: cand.lon }) <= 150) { c = cand; break; }
        }
        if (!c) { c = { co: s[0], name: s[2] || s[3], nameEn: s[3], lat: s[4], lon: s[5], members: [] }; clusters.push(c); }
        c.members.push(i);
      }
      clusters.forEach((c, n) => {
        c.n = n;
        c.key = c.co + '|' + c.name + '|' + n;
        const seen = new Set();
        for (const i of c.members) for (const rk of STOP_ROUTES[i]) seen.add(rk);
        c.routes = [...seen].map(k => ROUTE_BY_KEY.get(k)).filter(Boolean);
        GROUPS.push(c);
        GROUP_BY_KEY.set(c.key, c);
        const nk = c.co + '|' + c.name;
        NAME_CLUSTERS.set(nk, (NAME_CLUSTERS.get(nk) || 0) + 1);
        if (!NAME_GROUPS.has(nk)) NAME_GROUPS.set(nk, []);
        NAME_GROUPS.get(nk).push(c);
        NAME_ALL.set(c.name, (NAME_ALL.get(c.name) || 0) + 1);
        for (const i of c.members) { STOP_GROUP[i] = c; if (STOPS[i][1]) STOP_INDEX_BY_ID.set(STOPS[i][1], i); }
      });
    }
  }

  /* ---------- 400 m interchange pockets ----------------------------------------------------------
     Stop names are a poor join key (屯門公路轉車站 vs 屯門公路轉車站(屯門方向), 九巴 vs 城巴),
     so interchanges are matched by grid cell (~400 m square) instead of by name.
     Cells are used as-is (no union-find) so a long road can't chain a whole district into one "interchange". */
  /** 轉車站配對半徑（米，設定可調，預設 500）→ 換算成緯度格 */
  const gridDeg = () => Math.max(100, Math.min(1500, Number(prefs.interchangeM) || 500)) / 111320;
  const cellOf = i => {
    const s = STOPS[i];
    if (!s || !s[4]) return null;
    const c = gridDeg();
    return Math.floor(s[4] / c) + ',' + Math.floor(s[5] / c);
  };
  let CELLS = null;
  function buildCells() {
    CELLS = new Map();
    for (let i = 0; i < STOPS.length; i++) {
      const k = cellOf(i);
      if (!k) continue;
      if (!CELLS.has(k)) CELLS.set(k, []);
      CELLS.get(k).push(i);
    }
    return CELLS;
  }
  const ikey = i => {
    const k = cellOf(i);
    return k ? 'P' + k : (STOP_GROUP[i] ? STOP_GROUP[i].co + '|' + STOP_GROUP[i].name : '#' + i);
  };
  /** Next bus at a stop: 400 m pocket → exact platform → same-name group (a missing platform
   *  must not read as "no service"). */
  async function busAt(i, route, dir) {
    const seen = new Set();
    let unknown = false;
    for (const g of [clusterGroup(i), STOP_GROUP[i], { co: STOPS[i][0], name: STOPS[i][2], members: [i], key: 'one|' + i }]) {
      if (!g || seen.has(g.key)) continue;
      seen.add(g.key);
      const r = await nextBus(g, route, dir);
      if (r && r.ok === true) return r;
      if (!r || r.ok == null) unknown = true;
    }
    return unknown ? { ok: null } : { ok: false };
  }

  /** ETA group for a stop: every platform in its 400 m cell, whatever its name or company. */
  function clusterGroup(i) {
    if (!CELLS) buildCells();
    const all = CELLS.get(cellOf(i)) || [i];
    const near = all.length > 8
      ? all.map(n => [dist({ lat: STOPS[n][4], lon: STOPS[n][5] }, { lat: STOPS[i][4], lon: STOPS[i][5] }), n])
        .sort((a, b) => a[0] - b[0]).slice(0, 8).map(x => x[1])
      : all;
    return { co: STOPS[i][0], name: STOPS[i][2], members: near, key: 'C' + cellOf(i) };
  }

  /* ---------- saved: [{t:'stop'|'trip', k, r?, d?}] ---------- */
  function readSaved() {
    let raw = [];
    try { raw = JSON.parse(localStorage.getItem(SAVED_KEY) || '[]'); } catch { raw = []; }
    if (!raw.length) {
      try {
        const old = JSON.parse(localStorage.getItem(OLD_KEY) || '[]');
        if (Array.isArray(old) && old.length) {
          raw = old.map(k => ({ t: 'stop', k }));
          localStorage.removeItem(OLD_KEY);          // migrate once, then v2 is the only truth
          localStorage.setItem(SAVED_KEY, JSON.stringify(raw));
        }
      } catch { /* ignore */ }
    }
    /* 唔可以喺呢度按「key 存唔存在」丟棄：小巴（GMB）係首屏畫完先背景併入，
       開機時 GROUP_BY_KEY 未有 G 站，一丟就等於小巴收藏永遠消失（連 localStorage 都無咗）。
       所以全部保留，畫嘅時候先跳過未識別嘅，等合併完再 prune。 */
    saved = raw.filter(x => x && x.k && (x.t === 'stop' || x.t === 'route' || x.t === 'trip') && (x.t !== 'trip' || x.r));
    for (const t of saved) {
      if (t.t === 'trip' && !t.rk) {
        const g = GROUP_BY_KEY.get(t.k);
        if (g) t.rk = routeKeyFor(g, t.r, t.d) || '';
      }
    }
  }
  const writeSaved = () => localStorage.setItem(SAVED_KEY, JSON.stringify(saved));

  const sameSet = (a, b) => (a || []).toSorted().join(',') === (b || []).toSorted().join(',');
  const isStopSaved = (k, ids) => saved.some(x => x.t === 'stop' && x.k === k && sameSet(x.m, ids && ids.length ? ids : null));
  const isRouteSaved = k => saved.some(x => x.t === 'route' && x.k === k);
  function toggleRoute(k) {
    const i = saved.findIndex(x => x.t === 'route' && x.k === k);
    if (i >= 0) saved.splice(i, 1); else saved.unshift({ t: 'route', k });
    writeSaved();
  }
  const isTripSaved = (k, r, d) => saved.some(x => x.t === 'trip' && x.k === k && x.r === r && x.d === d);
  const trips = () => saved.filter(x => x.t === 'trip');

  /** Route key (company:route:bound:service_type) for a route+direction at this stop group. */
  function routeKeyFor(g, route, dir) {
    const memberSet = new Set(g.members);
    const cands = ROUTES.filter(r => r.co === g.co && r.r === route && r.b === dir);
    if (!cands.length) return '';
    return (cands.find(r => r.p.some(i => memberSet.has(i))) || cands[0]).k;
  }

  /** 收藏站：ids 有值＝只收藏某個方向嘅月台（P1 就唔會兩邊撈埋）。 */
  function toggleStop(k, ids) {
    const list = ids && ids.length ? ids : null;
    const i = saved.findIndex(x => x.t === 'stop' && x.k === k && sameSet(x.m, list));
    if (i >= 0) saved.splice(i, 1);
    else saved.unshift(list ? { t: 'stop', k, m: list } : { t: 'stop', k });
    writeSaved();
  }
  function toggleTrip(k, r, d, dest, rk) {
    const i = saved.findIndex(x => x.t === 'trip' && x.k === k && x.r === r && x.d === d);
    if (i >= 0) saved.splice(i, 1);
    else saved.unshift({ t: 'trip', k, r, d, rk: rk || '', dest: dest || '' });
    writeSaved();
  }

  /* ---------- api ---------- */
  const jsonCache = new Map();
  async function getJson(url, tmo = 6000) {
    const hit = jsonCache.get(url);
    if (hit && Date.now() - hit.t < 8000) return hit.d;
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetchTimed(url, { cache: 'no-store' }, tmo);
        if (!r.ok) throw new Error('http ' + r.status);
        const d = await r.json();
        jsonCache.set(url, { t: Date.now(), d });
        return d;
      } catch (e) {
        if (attempt >= 1) throw e;                 // one retry: transient 429s happen
        await new Promise(res => setTimeout(res, 350));
      }
    }
  }

  /* 港鐵巴士 ETA：一個 POST 回晒成條線所有站（U／D 兩邊），10 秒快取——同一站頁幾條線共用 */
  const mtrCache = new Map();
  async function mtrSched(routeNo) {
    const hit = mtrCache.get(routeNo);
    if (hit && Date.now() - hit.t < 10000) return hit.d;
    const r = await fetchTimed(API.mtrBus, {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'zh', routeName: routeNo }),
    }, 6000);
    if (!r.ok) throw new Error('mtr http ' + r.status);
    const d = await r.json();
    mtrCache.set(routeNo, { t: Date.now(), d });
    return d;
  }
  /** 一個港鐵巴士班次仲有幾多秒：arrival／departure 取最細而合理嗰個（108000 之類係佔位） */
  function mtrSec(b) {
    const okv = v => (Number.isFinite(v) && v > 0 && v < 7200) ? v : Infinity;
    const sec = Math.min(okv(Number(b.arrivalTimeInSecond)), okv(Number(b.departureTimeInSecond)));
    return Number.isFinite(sec) ? sec : null;
  }

  /** All departures from a stop group: [{co,route,dir,dest,etas:[{eta,rmk,src}]}] */
  async function fetchGroup(g, tally) {
    const map = new Map();
    const add = (route, dir, st, dest, eta, rmk, src, mi) => {
      const k = route + '|' + dir;                    // merge service-type variants of one direction
      if (!map.has(k)) map.set(k, { key: k, co: g.co, route, dir, dest, etas: [], si: mi, siSet: new Set() });
      if (mi != null) map.get(k).siSet.add(mi);
      if (eta || rmk) map.get(k).etas.push({ eta: eta || null, rmk: rmk || '', src });
    };

    await Promise.all(g.members.map(async i => {
      const id = STOPS[i][1];
      let badHere = false;
      try {
        if (STOPS[i][0] === 'K') {
          const j = await getJson(API.kmbStop(id));
          for (const e of (j.data || [])) add(e.route, e.dir, e.service_type, e.dest_tc || e.dest_en, e.eta, e.rmk_tc, i + '|' + e.service_type, i);
        } else if (STOPS[i][0] === 'G') {
          const j = await getJson(API.gmbStop(id));
          for (const e of (j.data || [])) {
            if (!e.enabled) continue;
            const k = GMB_BY_ID.get(e.route_id + '|' + e.route_seq);
            const R = k && ROUTE_BY_KEY.get(k);
            if (!R) continue;
            for (const t of (e.eta || [])) add(R.r, R.b, '', R.d, t.timestamp, t.remarks_tc, 'g' + i, i);
          }
        } else if (STOPS[i][0] === 'N') {
          const keys = STOP_ROUTES[i].filter(k => k.startsWith('N:'));
          const res = await Promise.all(keys.map(async k => {
            const R = ROUTE_BY_KEY.get(k);
            if (!R) return null;
            try { return await getJson(API.nlbEta(R.id, id)); } catch { badHere = true; return null; }
          }));
          res.forEach((j, n) => {
            const R = ROUTE_BY_KEY.get(keys[n]);
            if (!R || !j) return;
            for (const t of Nlb.norm(j)) {
              if (t.departed) continue;
              add(R.r, R.b, '', R.d, t.eta, t.variant, 'n' + i, i);
            }
          });
        } else if (STOPS[i][0] === 'M') {
          const keys = STOP_ROUTES[i].filter(k => k.startsWith('M:'));
          const rnos = [...new Set(keys.map(k => (ROUTE_BY_KEY.get(k) || {}).r).filter(Boolean))];
          const scheds = await Promise.all(rnos.map(async rn => {
            try { return [rn, await mtrSched(rn)]; } catch { badHere = true; return [rn, null]; }
          }));
          const byRoute = new Map(scheds);
          for (const k of keys) {
            const R = ROUTE_BY_KEY.get(k);
            const j = R && byRoute.get(R.r);
            if (!j) continue;
            const st = (j.busStop || []).find(bs => bs.busStopId === id);
            if (!st) continue;
            for (const b of (st.bus || [])) {
              const sec = mtrSec(b);
              if (sec == null) continue;
              add(R.r, R.b, '', R.d, new Date(Date.now() + sec * 1000).toISOString(), '', 'm' + i, i);
            }
          }
        } else {
          const keys = STOP_ROUTES[i].filter(k => k.startsWith('C:'));
          const res = await Promise.all(keys.map(async k => {
            try { return await getJson(API.ctbEta(id, ROUTE_BY_KEY.get(k).r)); } catch { badHere = true; return { data: [] }; }
          }));
          for (const j of res) for (const e of (j.data || [])) add(e.route, e.dir, '', e.dest_tc || e.dest_en, e.eta, e.rmk_tc, String(i), i);
        }
        if (tally) { if (badHere) tally.bad++; else tally.ok++; }
      } catch { if (tally) tally.bad++; /* one platform failing shouldn't blank the card */ }
    }));

    const rows = [...map.values()];
    /* 邊個方向：睇邊幾個月台返到呢條線（並行 fetch 唔可以靠「邊個先寫入」，會唔穩定）。
       多數月台方向一致就用佢；分歧就當判斷唔到。 */
    for (const r of rows) {
      const cnt = new Map();
      for (const i of (r.siSet || [])) {
        const d = memberDir(i);
        if (d) cnt.set(d, (cnt.get(d) || 0) + 1);
      }
      let best = '', bn = 0;
      for (const [k, v] of cnt) if (v > bn) { best = k; bn = v; }
      r.side = best;
    }
    for (const r of rows) {
      r.rmk = (r.etas.find(e => e.rmk) || {}).rmk || '';
      const sorted = r.etas.filter(e => e.eta).sort((a, b) => new Date(a.eta) - new Date(b.eta));
      const kept = [];
      for (const e of sorted) {
        const t = new Date(e.eta).getTime();
        // Drop only when a *different* source already reported this same bus. Two buses from
        // the same source a minute apart are real and must both stay.
        const dup = kept.some(k => Math.abs(new Date(k.eta).getTime() - t) <= DUP_MS && k.src !== e.src);
        if (!dup) kept.push(e);
      }
      r.etas = kept.slice(0, 5);   // keep spares; chips() shows the first 3 distinct minutes
      r.next = r.etas.length ? new Date(r.etas[0].eta).getTime() : Infinity;
    }
    rows.sort((a, b) => a.next - b.next || a.route.localeCompare(b.route, 'en', { numeric: true }) || a.dir.localeCompare(b.dir));
    return rows;
  }

  function chips(row) {
    if (!row.etas.length) {
      const st = window.Eta ? Eta.statusFor(row) : { kind: 'none', short: '—', label: '暫無班次', title: row.rmk || '暫無班次' };
      return `<span class="eta none eta-${st.kind}" title="${esc(st.title)}" aria-label="${esc(st.label)}">${esc(st.short)}</span>`;
    }
    const out = [], seen = new Set();
    for (const e of row.etas) {
      const m = Math.round((new Date(e.eta).getTime() - Date.now()) / 60000);
      const bucket = m <= 0 ? 0 : m;
      if (seen.has(bucket)) continue;        // never print the same minute twice
      seen.add(bucket);
      const soon = out.length === 0 && m <= 3;
      const label = m <= 0 ? '即將' : m + '<small>分</small>';
      const hhmm = new Date(e.eta).toLocaleTimeString('zh-HK', { hour: '2-digit', minute: '2-digit', hour12: false });
      out.push(`<span class="eta${soon ? ' soon' : ''}" title="${hhmm}">${label}</span>`);
      if (out.length === 3) break;
    }
    return out.join('');
  }

  function dist(a, b) {
    const R = 6371000, dLat = (b.lat - a.lat) * Math.PI / 180, dLon = (b.lon - a.lon) * Math.PI / 180;
    const la1 = a.lat * Math.PI / 180, la2 = b.lat * Math.PI / 180;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  /* ---------- 洗手間資料（build-time 生成，見 scripts/fetch_toilets.py） ---------- */
  let TOILETS = null;
  const loadToilets = Snapshot.createLoader({
    url: './data/toilets.json',
    parse: rows => (TOILETS = rows || []),
    fallback: () => (TOILETS = []),
  });
  /* ---------- 同名站分辨（行車方向）--------------------------------------------------
     同名但相隔 >150 m 嘅站唔會合併，淨靠站名分唔清（例如兩個「牛頭角下邨」）。
     用經呢個站嘅路線「下一站」方位角做圓平均，得出 北行／東南行 等標籤；
     方向太散（總站、迴旋處）就唔標 —— 寧願唔講都好過講錯。 */
  const DIR8 = ['北行', '東北行', '東行', '東南行', '南行', '西南行', '西行', '西北行'];
  const NAME_CLUSTERS = new Map();   // 'co|name' → 有幾個 cluster（>1＝有同名站）
  const NAME_GROUPS = new Map();     // 'co|name' → 同一個名嘅幾個 cluster
  const NAME_ALL = new Map();        // name（唔分營運商）→ 有幾個 cluster
  const NAME_DIR = new Map();        // 'co|name' → 各 cluster 方向（唔夠信心就 null）
  const DIR_CACHE = new Map();

  function bearingDeg(a, b) {
    const la1 = a[4] * Math.PI / 180, la2 = b[4] * Math.PI / 180;
    const dlo = (b[5] - a[5]) * Math.PI / 180;
    const y = Math.sin(dlo) * Math.cos(la2);
    const x = Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dlo);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }

  function groupDir(g) {
    if (DIR_CACHE.has(g.key)) return DIR_CACHE.get(g.key);
    let x = 0, y = 0, n = 0;
    const dirs = [];
    for (const i of g.members) {
      for (const rk of STOP_ROUTES[i]) {
        const r = ROUTE_BY_KEY.get(rk);
        if (!r) continue;
        for (let at = 0; at < r.p.length - 1; at++) {
          if (r.p[at] !== i) continue;                 // 循環線可能出現兩次，兩次都要計
          const a = STOPS[i], b = STOPS[r.p[at + 1]];
          if (!a[4] || !b[4]) continue;
          if (dist({ lat: a[4], lon: a[5] }, { lat: b[4], lon: b[5] }) < 5) continue;
          const bd = bearingDeg(a, b);
          dirs.push(bd);
          const t = bd * Math.PI / 180;
          x += Math.cos(t); y += Math.sin(t); n++;
        }
      }
    }
    const r = n ? Math.hypot(x, y) / n : 0;
    const deg = n ? (Math.atan2(y, x) * 180 / Math.PI + 360) % 360 : 0;
    // 大型轉車站幾十條線四散，圓平均會被拉散（r 細）→ 用「眾數 45° 格」補底：
    // 邊個方位最多路線去，就當係主要行車方向（要佔 ≥50% 先算）。
    const buckets = new Array(8).fill(0);
    for (const t of dirs) buckets[Math.floor(((t + 22.5) % 360) / 45)]++;
    let bi = 0;
    for (let i = 1; i < 8; i++) if (buckets[i] > buckets[bi]) bi = i;
    const out = {
      dir: n ? DIR8[Math.round(((deg + 22.5) % 360) / 45) % 8] : '',
      r,
      mode: n ? DIR8[bi] : '',
      mshare: n ? buckets[bi] / n : 0,
    };
    DIR_CACHE.set(g.key, out);
    return out;
  }

  /** 同名站嘅方向標籤：**每個** cluster 都要方向夠集中（r≥0.55，即 ≥66% 路線同一邊）
      而且彼此唔同方向，先至標 —— 否則（例如兩個都「北行」）標咗反而更亂。 */
  function nameDirs(nk) {
    if (NAME_DIR.has(nk)) return NAME_DIR.get(nk);
    const gs = NAME_GROUPS.get(nk) || [];
    // 圓平均夠集中（r≥0.55）就用佢；散就用眾數（≥50% 路線同一邊）
    const ds = gs.map(g => {
      const d = groupDir(g);
      return d.r >= 0.55 && d.dir ? d.dir : (d.mshare >= 0.5 ? d.mode : '');
    });
    const ok = gs.length > 1 && ds.every(Boolean) && new Set(ds).size === ds.length;
    const out = ok ? ds : null;
    NAME_DIR.set(nk, out);
    return out;
  }

  /** 單一個月台（stop）嘅行車方向 —— 收藏「單一方向」要用嚟分組。 */
  function memberDir(i) {
    if (MEMBER_DIR.has(i)) return MEMBER_DIR.get(i);
    let x = 0, y = 0, n = 0;
    const degs = [];
    for (const rk of STOP_ROUTES[i]) {
      const r = ROUTE_BY_KEY.get(rk);
      if (!r) continue;
      for (let at = 0; at < r.p.length - 1; at++) {
        if (r.p[at] !== i) continue;
        const a = STOPS[i], b = STOPS[r.p[at + 1]];
        if (!a[4] || !b[4]) continue;
        if (dist({ lat: a[4], lon: a[5] }, { lat: b[4], lon: b[5] }) < 5) continue;
        const bd = bearingDeg(a, b);
        degs.push(bd);
        const t = bd * Math.PI / 180;
        x += Math.cos(t); y += Math.sin(t); n++;
      }
    }
    let out = '';
    if (n) {
      const r = Math.hypot(x, y) / n;
      if (r >= 0.55) {
        const deg = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
        out = DIR8[Math.round(((deg + 22.5) % 360) / 45) % 8];
      } else {
        const buck = new Array(8).fill(0);
        for (const t of degs) buck[Math.floor(((t + 22.5) % 360) / 45)]++;
        let bi = 0;
        for (let k = 1; k < 8; k++) if (buck[k] > buck[bi]) bi = k;
        if (buck[bi] / n >= 0.5) out = DIR8[bi];
      }
    }
    MEMBER_DIR.set(i, out);
    return out;
  }

  /** 一個站（group）入面有冇「唔同方向」嘅月台；有就回 [{dir, members}]（多的在前）。 */
  function groupSides(g) {
    if (SIDES_CACHE.has(g.key)) return SIDES_CACHE.get(g.key);
    const by = new Map();
    for (const i of g.members) {
      const d = memberDir(i);
      if (!d) continue;
      if (!by.has(d)) by.set(d, []);
      by.get(d).push(i);
    }
    let list = [...by].map(([dir, members]) => ({ dir, members })).sort((a, b) => b.members.length - a.members.length);
    /* 大型轉車站可能出現 3–4 個方位（東南／東／南／西北）。人只想知「兩邊」：
       揀最多月台嗰個做第一邊，再揀同佢最相反（≥120°）而又最多月台嘅做第二邊，
       其餘按角度就近歸邊。 */
    if (list.length > 2) {
      const ang = d => DIR8.indexOf(d) * 45;
      const diff = (a, b) => { const x = Math.abs(a - b) % 360; return Math.min(x, 360 - x); };
      const first = list[0];
      const cands = list.slice(1).filter(x => diff(ang(x.dir), ang(first.dir)) >= 120);
      const second = cands.length ? cands[0] : list[1];
      const merged = [{ dir: first.dir, members: first.members.slice() }, { dir: second.dir, members: second.members.slice() }];
      for (const x of list) {
        if (x === first || x === second) continue;
        const side = diff(ang(x.dir), ang(first.dir)) <= diff(ang(x.dir), ang(second.dir)) ? merged[0] : merged[1];
        side.members.push(...x.members);
      }
      list = merged;
    }
    const out = list.length >= 2 ? list : null;
    SIDES_CACHE.set(g.key, out);
    return out;
  }

  const idsOf = members => members.map(i => STOPS[i][1]).filter(Boolean);

  /** 用官方 stop id 砌返一個「只得呢個方向」嘅 group（cache key 唔同，唔會撞）。 */
  function filteredGroup(g0, ids) {
    const members = ids.map(id => STOP_INDEX_BY_ID.get(id)).filter(v => v != null);
    return { ...g0, members, key: g0.key + '#' + ids.join(',') };
  }

  function savedSide(g0, ids) {
    const cnt = new Map();
    for (const id of ids) {
      const i = STOP_INDEX_BY_ID.get(id);
      if (i == null) continue;
      const d = memberDir(i);
      if (d) cnt.set(d, (cnt.get(d) || 0) + 1);
    }
    let best = '', bn = 0;
    for (const [k, v] of cnt) if (v > bn) { best = k; bn = v; }
    return best;
  }

  /** 只有「同一個名有幾個站、而且方向分得開」先標，否則唔加（唔好嘈）。 */
  /** 呢個站自己嘅行車方向（唔理有冇同名站）：圓平均夠集中（r≥0.55）就用，
      散就用眾數（該方位 ≥50% 路線先算）。計唔到就回空字串。 */
  function groupDirLabel(g) {
    /* 先用「各月台方向嘅眾數」：一個站合併咗兩邊月台時，平均方位會變成
       「中間」方向（南＋東 → 東南），同段頭顯示唔一致。 */
    const cnt = new Map();
    for (const i of g.members) {
      const d = memberDir(i);
      if (d) cnt.set(d, (cnt.get(d) || 0) + 1);
    }
    let best = '', bn = 0, tie = false;
    for (const [k, v] of cnt) {
      if (v > bn) { best = k; bn = v; tie = false; }
      else if (v === bn) tie = true;
    }
    if (best && !tie) return best;
    if (!best) {
      const d = groupDir(g);
      if (d.r >= 0.55 && d.dir) return d.dir;
      return d.mshare >= 0.5 ? d.mode : '';
    }
    return '';                     // 月台一半一半：唔標，免得講錯
  }

  /** 任何站都標方向（v156）：同名站靠佢分辨，獨名站就當係「呢個站係邊個方向」。 */
  function dirTag(g) {
    const lbl = groupDirLabel(g);
    return lbl ? ` <span class="dirchip">${esc(lbl)}</span>` : '';
  }

  function groupDist(g) {
    if (!geo) return null;
    let best = null;
    for (const i of g.members) {
      const s = STOPS[i];
      if (!s[4]) continue;
      const d = dist(geo, { lat: s[4], lon: s[5] });
      if (best == null || d < best) best = d;
    }
    return best;
  }
  const GEOP = 'buseta.geo.v1';
  function readGeo() {
    try {
      const g = JSON.parse(localStorage.getItem(GEOP) || 'null');
      if (g && isFinite(g.lat) && isFinite(g.lon) && Date.now() - (g.t || 0) < 864e5) { geo = { lat: g.lat, lon: g.lon, acc: g.acc || null }; geoAt = g.t || 0; }
    } catch { /* ignore */ }
  }
  /** 設定位置並記住幾時攞：P5 要講「幾分鐘前」，否則用舊座標會計錯步行時間。 */
  function setGeo(g) {
    geo = { lat: g.lat, lon: g.lon, acc: g.acc || null };
    geoAt = Date.now();
    geoTryAt = geoAt;
    posErr = false;
  }

  function saveGeo() {
    if (!geo) return;
    try { localStorage.setItem(GEOP, JSON.stringify({ lat: geo.lat, lon: geo.lon, acc: geo.acc || null, t: Date.now() })); } catch { /* ignore */ }
  }

  /** One-shot position request; resolves null on refusal/timeout. */
  function getPosition(opts) {
    return new Promise(resolve => {
      if (!navigator.geolocation) return resolve(null);
      let done = false;
      const finish = v => { if (!done) { done = true; resolve(v); } };
      navigator.geolocation.getCurrentPosition(
        p => finish({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy || null }),
        () => finish(null),
        Object.assign({ enableHighAccuracy: false, timeout: 6000, maximumAge: 0 }, opts || {})
      );
      setTimeout(() => finish(null), 7000);
    });
  }


  /** 自動更新 GPS：autotick（15 秒）／onResume 共用，GEO_AUTO_MS 節流——失敗都計，唔好每 tick 打一次。
      force=true（手動 ⟳）跳過節流。模擬位置唔郁。成功先寫 geo，有舊座標就保留。 */
  async function autoGeo(force) {
    if (!navigator.geolocation || simOrigin) return false;
    if (geoFixBusy) return geoFixBusy;
    if (!force && geoTryAt && Date.now() - geoTryAt < GEO_AUTO_MS) return false;
    geoTryAt = Date.now();
    geoFixBusy = (async () => {
      const pos = await getPosition(force ? undefined : { maximumAge: 60000 });
      if (pos) { setGeo(pos); saveGeo(); return true; }
      posErr = true;                      // 保留舊位置，geoTag 會標「更新失敗」
      return false;
    })();
    try { return await geoFixBusy; } finally { geoFixBusy = null; }
  }

  const stopDistM = i => {
    const s = STOPS[i];
    if (!geo || !s[4]) return null;
    return dist(geo, { lat: s[4], lon: s[5] });
  };
  const fmtDist = m => m == null ? '' : m < 1000 ? Math.round(m) + ' 米' : (m / 1000).toFixed(1) + ' 公里';

  /** 直線距離 → 步行分鐘：×1.25 當繞路，除 prefs.walkSpeed（米／秒）。 */
  function walkEst(m) {
    if (m == null || !isFinite(m)) return null;
    const sp = prefs.walkSpeed || 1.0;
    return Math.max(1, Math.round((m * 1.25) / sp / 60));
  }

  /** 「實時定位」會誤導：位置可能係手機上次成功定位時嘅，所以照實講幾耐之前。 */
  function geoTag() {
    if (!geo) return '未定位';
    if (!geoAt) return posErr ? '位置（更新失敗）' : '位置（時間未知）';
    const min = Math.round((Date.now() - geoAt) / 60000);
    const age = min < 1 ? '啱啱定位' : min < 60 ? min + ' 分鐘前' : Math.round(min / 60) + ' 小時前';
    return posErr ? age + ' · 更新失敗' : age;
  }

  const fmtCoord = pt => pt.lat.toFixed(5) + ', ' + pt.lon.toFixed(5);
  const mapsUrl = pt => `https://www.google.com/maps/search/?api=1&query=${pt.lat},${pt.lon}`;

  /** 最接近嘅站（巴士＋小巴）—— 香港最有用嘅「位置名」，離線都用得。 */
  function nearestGroupTo(pt) {
    let best = null;
    for (const g of GROUPS) {
      if (!g.lat) continue;
      const d = dist(pt, { lat: g.lat, lon: g.lon });
      if (!best || d < best.m) best = { g, m: d };
    }
    return best;
  }

  /* 區名：BigDataCloud reverse-geocode（免費、無 key、CORS 開放）。
     官方 Nominatim 唔發 CORS header，瀏覽器用唔到。每 ~110 米一格，快取 30 日。 */
  const RGEO = 'buseta.rgeo.v2';
  let rgeoMem = null;
  function rgeoLoad() {
    if (rgeoMem) return rgeoMem;
    try { rgeoMem = JSON.parse(localStorage.getItem(RGEO) || '{}') || {}; } catch { rgeoMem = {}; }
    return rgeoMem;
  }
  async function areaName(pt) {
    if (!pt) return '';
    const cell = pt.lat.toFixed(3) + ',' + pt.lon.toFixed(3);
    const cache = rgeoLoad();
    if (cache[cell] && Date.now() - cache[cell].t < 30 * 864e5) return cache[cell].n;
    try {
      const r = await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${pt.lat.toFixed(3)}&longitude=${pt.lon.toFixed(3)}&localityLanguage=zh`, { cache: 'no-store' });
      if (!r.ok) return '';
      const d = await r.json();
      /* 行政區堆疊尾段係 [區域?, 區]；直接取尾兩個會變「深水埗區 · 深水埗」。
         所以分開認：區域（九龍／新界／港島）＋ 最尾一個區名。 */
      const adm = (((d.localityInfo || {}).administrative) || []).map(a => a && a.name).filter(Boolean);
      let region = '', district = '';
      for (const raw of adm) {
        const n = (raw === '香港岛' || raw === '香港島') ? '港島' : raw;
        if (n === '港島' || n === '九龍' || n === '新界') region = n;
        else if (!/^(中华人民共和国|中國|中国|香港)$/.test(n)) district = n;
      }
      const parts = [district, region === district ? '' : region].filter(Boolean);
      const n = parts.join(' · ') || d.locality || '';
      if (n) {
        cache[cell] = { n, t: Date.now() };
        try { localStorage.setItem(RGEO, JSON.stringify(cache)); } catch { /* quota */ }
      }
      return n;
    } catch { return ''; }
  }

  /** 「目前定位：近 白田邨昌田樓（35 米）」——P5 起點卡同旅程卡共用。 */
  function originText() {
    if (simOrigin) return '模擬位置：' + simOrigin.name;
    if (!geo) return '目前定位：未定位';
    const n = nearestGroupTo(geo);
    return '目前定位：' + (n ? '近 ' + n.g.name + '（' + fmtDist(n.m) + '）' : fmtCoord(geo));
  }

  /** 起點卡第二行：區名（後補）· 座標 · 準確度 · 幾時定位 · 地圖 */
  function geoMetaHtml() {
    if (!geo) return '未定位 —— 開定位或用上方搜尋。';
    /* 用 flex 逐段排：窄機換行時分隔符唔會孤零零掛喺行頭（中文會逐字斷）。 */
    const bits = ['<span id="geoarea">…</span>', `<span>${esc(fmtCoord(geo))}</span>`];
    if (geo.acc) bits.push(`<span>±${Math.round(geo.acc)} 米</span>`);
    bits.push(`<span>${esc(geoTag())}</span>`);
    bits.push(`<a href="${mapsUrl(geo)}" target="_blank" rel="noopener">喺地圖睇</a>`);
    return `<span class="geoline">${bits.join('')}</span>`;
  }

  /** Google Maps universal link for a stop group (centroid of its platforms). */
  function mapLink(g) {
    let lat = 0, lon = 0, n = 0;
    for (const i of g.members) {
      const s = STOPS[i];
      if (!s[4]) continue;
      lat += s[4]; lon += s[5]; n++;
    }
    if (!n) return '';
    return `https://www.google.com/maps/search/?api=1&query=${(lat / n).toFixed(6)}%2C${(lon / n).toFixed(6)}`;
  }
  const mapBtn = g => {
    const u = mapLink(g);
    return u ? `<a class="mapbtn" href="${u}" target="_blank" rel="noopener" aria-label="喺 Google 地圖睇位置">
      <svg viewBox="0 0 24 24" width="11" height="11" aria-hidden="true"><path d="M12 2.2c-3.9 0-7 3.1-7 7 0 5.2 7 12.6 7 12.6s7-7.4 7-12.6c0-3.9-3.1-7-7-7zm0 9.6a2.6 2.6 0 110-5.2 2.6 2.6 0 010 5.2z" fill="currentColor"/></svg>地圖</a>` : '';
  };
  const labels = r => (r.co === 'C' && r.b === 'I')
    ? { o: r.d || '', d: r.o || '' }
    : { o: r.o || '', d: r.d || '' };

  /** Closest stop of a route to the user, if location is known. */
  function nearestOnRoute(r) {
    if (!geo) return null;
    let best = null;
    for (const i of r.p) {
      const s = STOPS[i];
      if (!s[4]) continue;
      const d = dist(geo, { lat: s[4], lon: s[5] });
      if (!best || d < best.d) best = { d, name: STOP_GROUP[i].name, key: STOP_GROUP[i].key };
    }
    return best;
  }

  const routeSummary = g => {
    const seen = new Set();
    for (const r of g.routes) seen.add(r.r);
    return [...seen].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).slice(0, 4).join(' · ')
      + (seen.size > 4 ? ` +${seen.size - 4}` : '');
  };

  /* ---------- weather (HKO, CORS-open) ---------- */
  const WX_URL = 'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=tc';
  const WX_ICON = Wx.ICON, WX_DESC = Wx.DESC;   // keep one copy of the code tables (lib/weather.js)
  // HKO rhrread reports by station, not by coordinates — nearest station wins
  const WX_STATIONS = [
    ['京士柏', 22.3119, 114.1722], ['香港天文台', 22.3022, 114.1742], ['黃竹坑', 22.2480, 114.1700],
    ['打鼓嶺', 22.5286, 114.1567], ['流浮山', 22.4689, 113.9836], ['大埔', 22.4483, 114.1783],
    ['沙田', 22.4025, 114.2100], ['屯門', 22.3883, 113.9667], ['將軍澳', 22.3117, 114.2603],
    ['西貢', 22.3822, 114.2736], ['赤鱲角', 22.3092, 113.9147], ['青衣', 22.3450, 114.1067],
    ['石崗', 22.4333, 114.0833], ['荃灣可觀', 22.3722, 114.1167], ['荃灣城門谷', 22.3833, 114.1333],
    ['香港公園', 22.2783, 114.1617], ['筲箕灣', 22.2794, 114.2285], ['九龍城', 22.3300, 114.1900],
    ['跑馬地', 22.2700, 114.1833], ['黃大仙', 22.3400, 114.1967], ['赤柱', 22.2167, 114.2167],
    ['觀塘', 22.3167, 114.2167], ['深水埗', 22.3300, 114.1600], ['啟德跑道公園', 22.3050, 114.2130],
    ['元朗公園', 22.4428, 114.0247], ['大美督', 22.4667, 114.2333],
  ];
  let wxCache = null;

  /** Nearest HKO station to the user (falls back to 沙田 when location is unknown). */
  function wxPlace() {
    if (!geo) return '沙田';
    let best = null;
    for (const [name, lat, lon] of WX_STATIONS) {
      const d = dist(geo, { lat, lon });
      if (!best || d < best.d) best = { name, d };
    }
    return best ? best.name : '沙田';
  }

  let wxBusy = null;
  async function loadWeather(force) {
    const el = document.getElementById('wx');
    if (!el) return;
    if (!prefs.weather) { el.hidden = true; return; }
    el.hidden = false;
    if (!force && wxCache && Date.now() - wxCache.t < 600000) { paintWeather(el, wxCache.d); return; }
    if (wxBusy) return wxBusy;
    wxBusy = (async () => {
      try {
        const d = await getJson(WX_URL);
        wxCache = { t: Date.now(), d };
        paintWeather(el, d);
      } catch {
        if (wxCache && wxCache.d) paintWeather(el, wxCache.d);   // 抓唔到就保留上次內容，唔好用「暫無資料」蓋走好資料
        else el.innerHTML = '<span class="wxi">🌡</span><span>天氣暫無資料</span>';
      }
    })();
    try { await wxBusy; } finally { wxBusy = null; }
  }
  function paintWeather(el, d) {
    if (!d || !d.temperature) { el.hidden = true; return; }
    const want = wxPlace();
    const temps = d.temperature.data || [];
    const t = temps.find(x => x.place === want) || temps[0] || {};
    const h = (d.humidity.data || [])[0] || {};
    const code = d.icon && d.icon[0];
    const warn = (d.warningMessage || []).filter(Boolean)[0] || '';
    el.innerHTML = `<span class="wxi">${WX_ICON[code] || '☁'}</span>`
      + `<b>${esc(t.place || want)}<span class="wxtemp">${t.value != null ? t.value + '°C' : '—'}</span></b>`
      + '<span class="wxrange" id="wxrange"></span>'
      + `<span class="wxdesc">${WX_DESC[code] || ''}${h.value != null ? ' · 濕度 ' + h.value + '%' : ''}</span>`
      + (warn ? `<span class="warnchip">⚠ ${esc(warn)}</span>` : '')
      + '<span class="wxchev" aria-hidden="true">›</span>';
    el.title = '香港天文台 ' + (d.updateTime || '') + ' · 撳入去睇九日預報';
    /* 今日最低／最高：嚟自九日預報第一日（banner 本身只得即時溫度）。
       未載入就背景抓一次再補返，唔會拖慢 banner 出現。 */
    const paintRange = f => {
      const box = el.querySelector('#wxrange');
      if (!box) return;
      const day = f && f.d ? Wx.dayFor(f.d.days) : null;
      const min = day ? day.min : null, max = day ? day.max : null;
      if (min == null && max == null) { box.textContent = ''; return; }
      box.textContent = (min != null && max != null) ? `${min}–${max}°C`
        : (max != null ? `高 ${max}°C` : `低 ${min}°C`);
      const lab = Wx.dayLabel(day) || '今天';
      box.title = `${lab}預測 最低 ${min != null ? min + '°C' : '—'} · 最高 ${max != null ? max + '°C' : '—'}`;
    };
    /* 即時畫手頭快取，背景再抓最新預報（loadFnd 有 30 分鐘 cache，唔會每個 tick 打網絡） */
    paintRange(fndCache || readFndStore());
    loadFnd().then(paintRange).catch(() => {});
  }

  /* ---------- 九天天氣預報（#/weather，P9） ---------- */
  const FND_URL = 'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=fnd&lang=tc';
  const FND_KEY = 'buseta.fnd.v1';
  let fndCache = null;

  function readFndStore() {
    try {
      const j = JSON.parse(localStorage.getItem(FND_KEY) || 'null');
      return j && j.d && Array.isArray(j.d.days) && j.d.days.length ? j : null;
    } catch { return null; }
  }

  async function loadFnd(force) {
    if (!force && fndCache && Date.now() - fndCache.t < 1800000) return fndCache;
    try {
      const raw = await getJson(FND_URL, 9000);
      const d = Wx.parse(raw);
      if (!d.days.length) throw new Error('empty forecast');
      fndCache = { t: Date.now(), d, stale: false };
      try { localStorage.setItem(FND_KEY, JSON.stringify({ t: fndCache.t, d })); } catch { /* quota */ }
    } catch (e) {
      const old = readFndStore();
      if (!old) throw e;
      fndCache = { t: old.t, d: old.d, stale: true };
    }
    return fndCache;
  }

  function renderWeather() {
    $view.innerHTML = `<div class="backline"><button id="back">‹ 返回</button><span class="t">九天天氣預報</span></div>
      <div id="wbody"><div class="empty">載入中…</div></div>`;
    document.getElementById('back').onclick = () => (history.length > 1 ? history.back() : (location.hash = '#/saved'));
    const body = document.getElementById('wbody');

    const paint = res => {
      const { d, stale } = res;
      const now = Date.now();
      const upd = (d.upd || '').slice(11, 16);
      const rows = d.days.map((day, i) => {
        const lab = Wx.dayLabel(day, now);
        const rh = Wx.fmtRh(day), rain = Wx.rainChip(day.psr);
        const meta = [rh ? '濕度 ' + rh : '', rain ? `<span class="rage">${esc(rain)}</span>` : ''].filter(Boolean).join(' ');
        return `<li class="wd${i === 0 ? ' on' : ''}"${day.wind ? ` title="${esc(day.wind)}"` : ''}>
          <div class="wd-h">
            <b>${esc(lab)}</b>
            <span class="wd-date">${esc(day.md)}${day.week && lab !== day.week ? ' · ' + esc(day.week) : ''}</span>
            <span class="wd-t">${esc(Wx.fmtTemp(day))}</span>
          </div>
          <div class="wd-b">
            <span class="wd-i" aria-hidden="true">${esc(Wx.icon(day.icon))}</span>
            <span class="wd-desc">${esc(day.desc || Wx.desc(day.icon) || '—')}</span>
          </div>
          ${meta ? `<div class="wd-meta">${meta}</div>` : ''}
        </li>`;
      }).join('');

      body.innerHTML = `<div class="card">
        <div class="card-h"><div class="grow">
          <h2>九天天氣預報</h2>
          <div class="meta">香港天文台${upd ? ' · 更新 ' + esc(upd) : ''}${stale ? ' · 連唔到，顯示 ' + esc((new Date(res.t)).toLocaleString('zh-HK', { hour: '2-digit', minute: '2-digit' })) + ' 嘅資料' : ''}</div>
        </div><button class="pill" id="fndrefresh">更新</button></div>
        ${d.situation ? `<div class="wxgen">${esc(d.situation)}</div>` : ''}
        <ul class="wxdays">${rows}</ul>
      </div>
      <div class="hint">資料來源：香港天文台開放數據（九天天氣預報）。溫度為當日預測最低至最高。</div>`;
      const btn = document.getElementById('fndrefresh');
      if (btn) btn.onclick = async () => {
        btn.disabled = true; btn.textContent = '更新中…';
        try { paint(await loadFnd(true)); } catch { btn.disabled = false; btn.textContent = '更新'; }
      };
    };

    loadFnd().then(paint).catch(() => {
      body.innerHTML = '<div class="empty"><b>攞唔到天氣預報</b>請連上網絡再試。</div>';
    });
  }

  /* ---------- home ---------- */
  function renderSaved() {
    if (!SCHED) loadSched().then(() => {
      if ((location.hash || '#/saved') === '#/saved') renderSaved();   // repaint once with 班次
    });
    const myTrips = trips().filter(t => GROUP_BY_KEY.has(t.k));   // 未併入嘅（例如小巴）暫時唔畫
    const myStops = saved.filter(x => x.t === 'stop' && GROUP_BY_KEY.has(x.k));
    const myRoutes = saved.filter(x => x.t === 'route').map(x => ROUTE_BY_KEY.get(x.k)).filter(Boolean);
    if (!myTrips.length && !myStops.length && !myRoutes.length) {
      $view.innerHTML = `<div class="card"><div class="empty">
        <b>仲未有收藏</b>去「搜尋」搵車站。搜尋路線後撳右邊 ★ 收藏成條線，<br>撳路線入面站名右邊 ☆ 收藏「路線＋站」，撳站名右上大 ☆ 就收藏成個站。
      </div></div>`;
      return;
    }

    const routeHtml = myRoutes.length ? `<div class="card">
      <div class="card-h"><div class="grow">
        <h2>收藏路線</h2>
        <div class="meta">${myRoutes.length} 條 · 撳入去睇全線到站</div>
      </div></div>
      <ul class="rows rows-link">${myRoutes.map(r => {
        const e = schedOf(r), n = nearestOnRoute(r), day = Sched.dayType();
        const line = schedText(e, day);
        const tags = schedTagsOf(r, day).map(t => `<span class="stag${t === '今日唔服務' ? ' off' : ''}">${esc(t)}</span>`).join('');
        return `<li class="row triplink" data-rk="${esc(r.k)}">
          <span class="badge ${COC[r.co]}">${esc(r.r)}</span>
          <span class="dest">${esc(labels(r).o)} → ${esc(labels(r).d)}
            <div class="sub wrap"${line || n ? ` title="${esc((line || '') + (n ? ' · 最近 ' + n.name + ' ' + fmtDist(n.d) : ''))}"` : ''}>${tags}${tags ? ' ' : ''}${esc((line || (r.p.length + ' 個站')).replace(' · 約 ', ' · '))}</div></span>
          <span class="etas"><span class="dist">${n ? fmtDist(n.d) : ''}</span></span>
          <button class="pin on" data-rstar="${esc(r.k)}" aria-pressed="true" aria-label="移除路線">★</button>
        </li>`;
      }).join('')}</ul>
    </div>` : '';

    const tripHtml = myTrips.length ? `<div class="card">
      <div class="card-h"><div class="grow">
        <h2>我嘅班次</h2>
        <div class="meta">${myTrips.length} 個已釘班次</div>
      </div></div>
      <ul class="rows">${tripsRows(myTrips)}</ul>
    </div>` : '';

    const stopHtml = myStops.map(x => {
      const g0 = GROUP_BY_KEY.get(x.k);
      if (!g0) return '';
      const ids = x.m && x.m.length ? x.m : null;
      const g = ids ? filteredGroup(g0, ids) : g0;
      const side = ids ? savedSide(g0, ids) : '';
      const d = groupDist(g0);
      return `<div class="card" data-g="${esc(g0.key)}"${ids ? ` data-m="${esc(ids.join(','))}"` : ''}>
        <div class="card-h">
          <div class="grow">
            <h2>${esc(g0.name)}${side ? ` <span class="dirchip">${side}</span>` : ''}${mapBtn(g0)}</h2>
            <div class="meta">${esc(CO[g0.co])}${g.members.length > 1 ? ' · ' + g.members.length + ' 個月台' : ''}${d != null ? ' · ' + fmtDist(d) : ''}</div>
          </div>
          <button class="star on" data-star="${esc(g0.key)}" data-m="${ids ? esc(ids.join(',')) : ''}" aria-label="移除">★</button>
        </div>
        <ul class="rows rows-link"><li class="row"><span class="dest muted">載入中…</span></li></ul>
      </div>`;
    }).join('');

    $view.innerHTML = routeHtml + tripHtml + stopHtml + '<div class="updated" id="stamp"></div>';
    $view.querySelectorAll('[data-rk]').forEach(li => li.onclick = ev => {
      if (ev.target.closest('[data-rstar]')) return;
      location.hash = '#/route/' + encodeURIComponent(li.dataset.rk);
    });
    refreshAll();
  }

  function flatTripRow(t, n) {
    const g = GROUP_BY_KEY.get(t.k);
    return `<li class="row triplink" data-tr="${n}">
      <span class="badge ${COC[g.co]}">${esc(t.r)}</span>
      <span class="dest">${prefs.swapTrip ? esc(g.name) : '往 ' + esc(t.dest || g.name)}<div class="sub">${prefs.swapTrip ? '往 ' + esc(t.dest || g.name) : esc(g.name)}</div></span>
      <span class="etas">…</span>
      <button class="pin on" data-untrip="${n}" aria-pressed="true" aria-label="移除">★</button>
    </li>`;
  }

  function dirTripRow(t, n) {
    const g = GROUP_BY_KEY.get(t.k);
    return `<li class="row triplink dirrow" data-tr="${n}">
      <span class="arrow">${t.d === 'O' ? '→' : '←'}</span>
      <span class="dest">${prefs.swapTrip ? esc(g.name) : esc(t.dest || '')}<div class="sub">${prefs.swapTrip ? esc(t.dest || '') : esc(g.name)}</div></span>
      <span class="etas">…</span>
      <button class="pin on" data-untrip="${n}" aria-pressed="true" aria-label="移除">★</button>
    </li>`;
  }

  /** Rows for 我嘅班次: both directions of one route at one stop become one labelled group. */
  function tripsRows(list) {
    if (!prefs.groupDirs) return list.map(flatTripRow).join('');
    const order = [], byKey = new Map();
    list.forEach((t, n) => {
      const k = t.k.split('|')[0] + '|' + t.r;        // company + route number: any stop, any direction
      if (!byKey.has(k)) { byKey.set(k, []); order.push(k); }
      byKey.get(k).push({ t, n });
    });
    return order.map(k => {
      const items = byKey.get(k);
      if (items.length === 1) return flatTripRow(items[0].t, items[0].n);
      const g0 = GROUP_BY_KEY.get(items[0].t.k);
      const sorted = items.toSorted((a, b) =>
        (a.t.d === b.t.d ? 0 : a.t.d === 'O' ? -1 : 1) ||
        GROUP_BY_KEY.get(a.t.k).name.localeCompare(GROUP_BY_KEY.get(b.t.k).name, 'zh-Hant'));
      const dests = [...new Set(items.map(x => x.t.dest).filter(Boolean))];
      const places = new Set(items.map(x => x.t.k)).size;
      return `<li class="ghead">
          <span class="badge ${COC[g0.co]}">${esc(items[0].t.r)}</span>
          <span class="gname" data-rk="${esc(items[0].t.rk || '')}" data-gk="${esc(items[0].t.k)}">${esc(dests.slice(0, 2).join(' · ') || CO[g0.co])}${places > 1 ? ' · ' + places + ' 個站' : ''}</span>
        </li>` + sorted.map(({ t, n }) => dirTripRow(t, n)).join('');
    }).join('');
  }

  const groupCache = new Map();
  async function groupRows(g, tally) {
    const c = groupCache.get(g.key);
    if (c && Date.now() - c.t < 8000) return c.rows;
    const rows = await fetchGroup(g, tally);
    groupCache.set(g.key, { t: Date.now(), rows });
    return rows;
  }

  async function refreshAll() {
    const tally = { ok: 0, bad: 0 };
    const my = ++seq;
    await Promise.all([refreshTrips(my, tally), refreshCards(my, tally)]);
    if (my === seq) stamp(tally);
  }

  async function refreshTrips(my, tally) {
    const list = trips();
    if (!list.length) return;
    const byStop = new Map();
    list.forEach((t, n) => {
      if (!byStop.has(t.k)) byStop.set(t.k, []);
      byStop.get(t.k).push(n);
    });
    await Promise.all([...byStop].map(async ([k, ns]) => {
      const g = GROUP_BY_KEY.get(k);
      if (!g) return;
      try {
        const rows = await groupRows(g, tally);
        if (my !== seq) return;
        for (const n of ns) {
          const li = $view.querySelector(`[data-tr="${n}"]`);
          if (!li) continue;
          const t = list[n];
          const r = rows.find(x => x.route === t.r && x.dir === t.d);
          const dest = r && r.dest ? r.dest : (t.dest || g.name);
          li.querySelector('.etas').innerHTML = r ? chips(r) : '<span class="eta none">—</span>';
          const destEl = li.querySelector('.dest'), sub = li.querySelector('.sub');
          const grouped = li.classList.contains('dirrow');
          const destText = grouped ? dest : '往 ' + dest;
          if (sub) {
            destEl.childNodes[0].textContent = prefs.swapTrip ? g.name : destText;
            sub.textContent = prefs.swapTrip ? destText : g.name;
          } else {
            destEl.textContent = dest;
          }
        }
      } catch {
        for (const n of ns) {
          const li = $view.querySelector(`[data-tr="${n}"]`);
          if (li) li.querySelector('.etas').innerHTML = '<span class="eta none">離線</span>';
        }
      }
    }));
  }

  async function refreshCards(my, tally) {
    const cards = [...$view.querySelectorAll('[data-g]')];
    await Promise.all(cards.map(async c => {
      const g0 = GROUP_BY_KEY.get(c.dataset.g);
      const ids = (c.dataset.m || '').split(',').filter(Boolean);
      const g = g0 && (ids.length ? filteredGroup(g0, ids) : g0);
      const ul = c.querySelector('.rows');
      if (!g || !ul) return;
      try {
        const rows = await groupRows(g, tally);
        if (my !== seq) return;
        ul.innerHTML = rows.slice(0, 5).map(r => `<li class="row rowlink" data-route="${esc(routeKeyFor(g, r.route, r.dir))}">
            <span class="badge ${COC[r.co]}">${esc(r.route)}</span>
            <span class="dest">${esc(r.dest || '')}</span>
            <span class="etas">${chips(r)}</span>
            <span class="chev">›</span>
          </li>`).join('') || '<li class="row"><span class="dest muted">暫無班次資料</span></li>';
      } catch {
        if (my !== seq) return;
        ul.innerHTML = '<li class="row"><span class="dest warn">未能取得資料，請檢查網絡</span></li>';
      }
    }));
  }

  let _srText = '', _srTimer = null;
  /** 讀屏播報：內容冇變就唔重讀；自動刷新（15 秒）唔經 announce，唔好打斷讀屏用戶。 */
  function announce(text) {
    if (!text || text === _srText) return;
    _srText = text;
    clearTimeout(_srTimer);
    _srTimer = setTimeout(() => {
      const el = document.getElementById('sr-status');
      if (el) el.textContent = text;
    }, 300);
  }

  let etaGoodAt = 0;
  function stamp(tally) {
    const el = document.getElementById('stamp');
    if (!el) return;
    if (!navigator.onLine) { el.textContent = '離線 · 顯示已儲存資料'; return; }
    if (tally && tally.bad > 0 && !tally.ok) {           // 成版都抓唔到：唔好扮啱啱更新咗
      el.textContent = etaGoodAt ? '未能更新 · 顯示 ' + new Date(etaGoodAt).toLocaleTimeString('zh-HK', { hour12: false }) + ' 資料' : '未能取得資料';
      return;
    }
    etaGoodAt = Date.now();
    el.textContent = '更新 ' + new Date().toLocaleTimeString('zh-HK', { hour12: false }) + (tally && tally.bad > 0 ? ' · 部份資料未取得' : '');
  }
  /* ---------- stop page ---------- */
  /** P3 站 ID：一個站可能合併咗幾個月台（屯門公路轉車站 25 個），預設只出 4 個，撳「＋N」展開。
      撳一下 copy（方便報問題／對官方 API）。 */
  function stopIdsHtml(g) {
    const ids = [...new Set(g.members.map(i => STOPS[i][1]).filter(Boolean))];
    if (!ids.length) return '';
    return `<div class="ids" id="ids"><span class="idslbl">站 ID</span>${ids.map((id, i) =>
      `<button class="idchip${i >= 1 ? ' hid' : ''}" data-id="${esc(id)}" title="撳一下複製站 ID">${esc(id)}</button>`).join('')}${ids.length > 1
      ? `<button class="idchip more" id="idmore">＋${ids.length - 1} 個</button>` : ''}</div>`;
  }

  function wireIds() {
    const box = document.getElementById('ids');
    if (!box) return;
    box.querySelectorAll('.idchip[data-id]').forEach(b => {
      b.onclick = async e => {
        e.stopPropagation();
        const id = b.dataset.id;
        try { await navigator.clipboard.writeText(id); b.textContent = '已複製'; setTimeout(() => { b.textContent = id; }, 1200); }
        catch (_) { b.textContent = id; }
      };
    });
    const more = document.getElementById('idmore');
    if (more) more.onclick = e => {
      e.stopPropagation();
      box.querySelectorAll('.idchip.hid').forEach(c => c.classList.remove('hid'));
      more.remove();
    };
  }

  function renderStop(key, hl, sideIds) {
    const g = GROUP_BY_KEY.get(key);
    if (!g) {
      /* 同 renderRoute：小巴／嶼巴／鐵巴未併入前唔好即刻跳去搜尋 */
      if (!extrasReady) { $view.innerHTML = '<div class="empty">載入中…</div>'; return; }
      location.hash = '#/search'; return;
    }
    /* 由「只收藏某方向」嘅卡入嚟（?m=ids）→ 一入嚟就淨係顯示嗰個方向 */
    const wantIds = (sideIds || '').split(',').filter(Boolean);
    const startDir = wantIds.length ? savedSide(g, wantIds) : '';
    hlCtx = hl ? { groupKey: key, hl, until: Date.now() + HL_MS } : null;
    pinCtx = hl ? { groupKey: key, key: hl } : null;
    const d = groupDist(g);
    const sides = groupSides(g);
    $view.innerHTML = `
      <div class="backline"><button id="back">‹ 返回</button><span class="t">${esc(CO[g.co])}</span></div>
      <div class="card">
        <div class="card-h">
          <div class="grow">
            <h2>${esc(g.name)}<span class="dirchip" id="dirchip" hidden></span>${mapBtn(g)}</h2>
            <div class="meta">${esc(g.nameEn)}${g.members.length > 1 ? ' · ' + g.members.length + ' 個月台' : ''}${d != null ? ' · ' + fmtDist(d) : ''}</div>
            ${stopIdsHtml(g)}
          </div>
          <button class="star ${isStopSaved(key) ? 'on' : ''}" id="star" aria-label="收藏成個站">★</button>
        </div>
        ${sides ? `<div class="sidesave" id="sidesave">
          <span class="ss-lbl">顯示</span>
          <button class="ss-b" data-f="">全部</button>
          ${sides.map(x => `<button class="ss-b" data-f="${esc(x.dir)}">${esc(x.dir)}</button>`).join('')}
        </div>` : ''}
        <ul class="rows" id="srows"><li class="row"><span class="dest muted">載入中…</span></li></ul>
      </div>
      <div class="hint">撳路線一行 → 睇該路線全部站；撳段頭 ☆ → 只收藏呢個方向；撳右邊 ☆ → 只收藏呢條線喺呢個站</div>
      <div class="updated" id="stamp"></div>`;

    wireIds();
    document.getElementById('back').onclick = () => history.back();
    /* 「顯示」= 只係過濾清單，唔會改收藏；收藏請撳段頭 ☆ 或者右上 ★（全部） */
    const paintFilter = () => {
      const cur = stopFilter.key === key ? stopFilter.dir : '';
      const box = document.getElementById('sidesave');
      const st = document.getElementById('star');
      const chip = document.getElementById('dirchip');
      if (st) st.classList.toggle('on', isStopSaved(key));
      if (chip) { const t = cur || groupDirLabel(g); chip.textContent = t; chip.hidden = !t; }
      if (!box) return;
      box.querySelectorAll('.ss-b').forEach(x => x.classList.toggle('on', (x.dataset.f || '') === cur));
    };
    document.getElementById('star').onclick = () => { toggleStop(key); paintFilter(); };
    document.querySelectorAll('#sidesave .ss-b').forEach(btn => {
      btn.onclick = () => {
        stopFilter = { key, dir: btn.dataset.f || '' };
        paintFilter();
        loadGroupRows(g, '');
      };
    });
    if (wantIds.length) stopFilter = { key, dir: startDir };
    else if (stopFilter.key !== key) stopFilter = { key, dir: '' };
    paintFilter();
    loadGroupRows(g, hl);
  }

  const HL_MS = 20000;            // how long the searched route stays highlighted
  let stopFilter = { key: '', dir: '' };   // P3「顯示」過濾（全部／某個方向），只影響畫面
  let hlCtx = null;               // { groupKey, hl, until } — survives the 15 s auto-refresh
  let pinCtx = null;              // { groupKey, key } — stays pinned to the top until you leave the stop

  /* 等車唔熄屏（opt-in，設定「等車唔熄屏」）：下一班 ≤3 分鐘攞 wake lock，≤1 分鐘震一次；離開頁面即放返。 */
  let wakeSentinel = null, wakeTier = 99;
  function releaseWakeLock() {
    wakeTier = 99;
    if (!wakeSentinel) return;
    const s = wakeSentinel; wakeSentinel = null;
    try { s.release().catch(() => {}); } catch { /* ignore */ }
  }
  async function updateWakeLock(mins) {
    const want = !!(prefs.wakeLock && mins != null && mins <= 3);
    if (want) {
      if (mins <= 1 && wakeTier > 1 && navigator.vibrate) { try { navigator.vibrate(180); } catch { /* ignore */ } }
      if (!wakeSentinel && navigator.wakeLock) {
        try { wakeSentinel = await navigator.wakeLock.request('screen'); wakeSentinel.addEventListener('release', () => { wakeSentinel = null; }); } catch { wakeSentinel = null; }
      }
    } else if (wakeSentinel) releaseWakeLock();
    wakeTier = mins == null ? 99 : mins;
  }

  async function loadGroupRows(g, hl) {
    seq++;                                   // 令其他頁未完成嘅 render 失效
    const ul = document.getElementById('srows');
    if (!ul) return;
    const active = (hl || (hlCtx && hlCtx.groupKey === g.key && Date.now() < hlCtx.until ? hlCtx.hl : '')) || '';
    const pinned = pinCtx && pinCtx.groupKey === g.key ? pinCtx.key : '';
    const tally = { ok: 0, bad: 0 };
    try {
      const rows = await fetchGroup(g, tally);
      /* 每個 route|dir 屬於邊個方向：由 static 資料（邊幾個月台有呢條線）決定。
         ETA API 有時漏一個月台，靠佢判斷方向會一時一樣，所以唔用。 */
      const sideVotes = new Map();
      for (const m of g.members) {
        const d = memberDir(m);
        if (!d) continue;
        for (const rk of STOP_ROUTES[m]) {
          const rr = ROUTE_BY_KEY.get(rk);
          if (!rr) continue;
          const kk = rr.r + '|' + rr.b;
          if (!sideVotes.has(kk)) sideVotes.set(kk, new Map());
          sideVotes.get(kk).set(d, (sideVotes.get(kk).get(d) || 0) + 1);
        }
      }
      const sideOf = kk => {
        const c = sideVotes.get(kk);
        if (!c) return '';
        let b = '', bn = 0, tie = false;
        for (const [d, v] of c) {
          if (v > bn) { b = d; bn = v; tie = false; }
          else if (v === bn) tie = true;
        }
        return tie ? '' : b;                 // 兩個方向都有份＝判斷唔到
      };
      for (const r of rows) r.side = sideOf(r.key) || '';
      // Citybus omits routes that are not running, so a special route like 694S would vanish
      // from the stop page entirely. Add every route that serves this stop, ETA or not.
      const have = new Set(rows.map(r => r.key));
      for (const sr of (g.routes || [])) {
        const key = sr.r + '|' + sr.b;
        if (have.has(key)) continue;
        have.add(key);
        const mi = g.members.find(m => STOP_ROUTES[m].includes(sr.k));
        rows.push({ key, co: g.co, route: sr.r, dir: sr.b, dest: labels(sr).d, etas: [], rmk: '今日／而家冇班次', next: Infinity, static: true, si: mi, side: mi != null ? memberDir(mi) : '' });
      }
      rows.sort((a, b) => (a.next ?? Infinity) - (b.next ?? Infinity)
        || a.route.localeCompare(b.route, 'en', { numeric: true })
        || String(a.dir).localeCompare(String(b.dir)));
      groupCache.set(g.key, { t: Date.now(), rows });
      /* 只在「呢個 #srows 仍然係當前站頁」時才畫：用 DOM identity 而唔係全域 seq，
         否則 boot 嘅 refreshAll／第二次 route 會令呢一版永遠畫唔出（會停在「載入中…」等 15 秒）。 */
      if (!ul.isConnected || ul !== document.getElementById('srows')) return;
      const top = active || pinned;
      const ordered = top
        ? rows.toSorted((a, b) => Number(b.route + '|' + b.dir === top) - Number(a.route + '|' + a.dir === top))
        : rows;
      const singleCo = new Set(ordered.map(r => r.co)).size === 1;
      const rowHtml = r => {
        const on = isTripSaved(g.key, r.route, r.dir);
        const isHl = active && active === r.route + '|' + r.dir;
        /* 週末／平日限制已經由 chips() 出「假日先有／平日先有」（title 帶原文），
           副行唔好再重複印同一句 「服務只限於星期六、日及公眾假期」。 */
        const st = !r.etas.length && window.Eta ? Eta.statusFor(r) : null;
        const rmk = st && (st.kind === 'weekendOnly' || st.kind === 'weekdayOnly') ? '' : r.rmk;
        return `<li class="row rowlink${isHl ? ' hl' : ''}" data-route="${esc(routeKeyFor(g, r.route, r.dir))}" data-hl="${esc(r.route + '|' + r.dir)}">
          <span class="badge ${COC[r.co]}">${esc(r.route)}</span>
          <span class="dest">${esc(r.dest || '')}<div class="sub">${singleCo ? (rmk ? esc(rmk) : '') : esc(CO[r.co]) + (rmk ? ' · ' + esc(rmk) : '')}</div></span>
          <span class="etas">${chips(r)}</span>
          <button class="pin ${on ? 'on' : ''}" data-trip="${esc(r.route + '|' + r.dir)}" data-gk="${esc(g.key)}" data-dest="${esc(r.dest || '')}" aria-pressed="${on}" aria-label="${on ? '取消收藏' : '收藏班次'}">★</button>
        </li>`;
      };
      /* 同一個站合併咗兩個方向嘅月台時，唔好兩邊撈埋一份清單 —— 分開兩段，
         每段寫明方向（北行／南行），咁就知自己應該行去邊一邊等車。 */
      const sides = groupSides(g);
      const want = stopFilter.key === g.key ? stopFilter.dir : '';
      let listHtml;
      if (sides) {
        const buckets = new Map(sides.map(x => [x.dir, []]));
        const rest = [];
        /* 每條線歸邊：睇佢服務邊幾個月台，再同每個「顯示方向」比對（多數者勝，打和就唔標）。
           咁樣就算方向被合併（東南＋東＋南 → 東南行）都唔會跌入「未能判斷」。 */
        const sideSets = sides.map(x => new Set(x.members));
        const sideOfRow = r => {
          let cand = r.siSet && r.siSet.size ? [...r.siSet] : [];
          if (!cand.length) {
            cand = g.members.filter(m => STOP_ROUTES[m].some(kk => {
              const rr = ROUTE_BY_KEY.get(kk);
              return rr && rr.r + '|' + rr.b === r.key;
            }));
          }
          const cnt = sides.map(() => 0);
          for (const m of cand) sideSets.forEach((set, i) => { if (set.has(m)) cnt[i]++; });
          let bi = -1, bn = 0, tie = false;
          cnt.forEach((v, i) => {
            if (v > bn) { bn = v; bi = i; tie = false; }
            else if (v === bn && v > 0) tie = true;
          });
          return bi >= 0 && !tie ? sides[bi].dir : '';
        };
        for (const r of ordered) {
          const d = sideOfRow(r);
          (buckets.has(d) ? buckets.get(d) : rest).push(r);
        }
        const head = (dir, n, ids) => `<li class="sechead" data-dir="${esc(dir)}">
            <span>${esc(dir)}</span><span class="sc-n">${n} 條線</span>
            ${ids ? `<button class="pin sidesave-b${isStopSaved(g.key, ids) ? ' on' : ''}" data-side="${esc(ids.join(','))}" aria-pressed="${isStopSaved(g.key, ids)}" aria-label="收藏 ${esc(dir)} 方向">★</button>` : ''}
          </li>`;
        listHtml = [...buckets].filter(([dir, rs]) => rs.length && (!want || want === dir)).map(([dir, rs]) => {
          const side = sides.find(x => x.dir === dir);
          return head(dir, rs.length, side ? idsOf(side.members) : null) + rs.map(rowHtml).join('');
        }).join('') + (rest.length && !want
          ? head('未能判斷方向', rest.length, null) + rest.map(rowHtml).join('')
          : '');
      } else {
        listHtml = ordered.map(rowHtml).join('');
      }
      ul.innerHTML = listHtml || '<li class="row"><span class="dest muted">暫無班次資料</span></li>';
      ul.querySelectorAll('.sidesave-b').forEach(btn => {
        btn.onclick = ev => {
          ev.stopPropagation();
          const ids = btn.dataset.side.split(',');
          toggleStop(g.key, ids);
          const savedNow = isStopSaved(g.key, ids);
          btn.classList.toggle('on', savedNow);
          btn.setAttribute('aria-pressed', String(savedNow));
        };
      });
      try {
        const wms = rows.flatMap(x => x.etas || []).map(x => (new Date(x.eta).getTime() - Date.now()) / 60000).filter(m => Number.isFinite(m) && m >= -1);
        updateWakeLock(wms.length ? Math.min(...wms) : null);
      } catch { /* 螢幕常亮只係輔助，唔好拖垮列表 */ }
      try {
        const r0 = rows[0];
        const firstTxt = !r0 ? '暫時冇班次資料'
          : (r0.etas.length
              ? `最近 ${r0.route} ${Math.max(0, Math.round((new Date(r0.etas[0].eta).getTime() - Date.now()) / 60000))} 分鐘`
              : `最近 ${r0.route} ${window.Eta ? Eta.statusFor(r0).label : '暫無班次'}`);
        announce(`${g.name}：${rows.length} 條路線，${firstTxt}`);
      } catch { /* announce 只係輔助，唔好拖垮列表 */ }
    } catch (e) {
      tally.bad++;
      window.__busErr = String((e && e.stack) || e);
      ul.innerHTML = '<li class="row"><span class="dest warn">未能取得資料，請檢查網絡</span></li>';
    }
    stamp(tally);
    if (active) {
      const row = ul.querySelector('.row.hl');
      if (row && hl) setTimeout(() => row.scrollIntoView({ block: 'center' }), 60);   // only on arrival
      const left = hlCtx && hlCtx.groupKey === g.key ? Math.max(0, hlCtx.until - Date.now()) : HL_MS;
      clearTimeout(loadGroupRows._t);
      loadGroupRows._t = setTimeout(() => {
        const el = document.querySelector('#srows .row.hl');
        if (el) el.classList.remove('hl');          // CSS transition fades it back
      }, left);
    }
  }

  /* ---------- destination: address → walking distance ---------- */
  const PHOTON = 'https://photon.komoot.io/api/';
  const OSRM_FOOT = 'https://routing.openstreetmap.de/routed-foot/route/v1/foot/';
  let dest = null;
  // debug: pretend to be somewhere else, e.g. typing "[荔景] 掃管笏" in the address box
  let simOrigin = null;
  const readSimOrigin = () => {
    try { simOrigin = JSON.parse(localStorage.getItem('buseta.origin.v1') || 'null'); } catch { simOrigin = null; }
    if (simOrigin && !(isFinite(simOrigin.lat) && isFinite(simOrigin.lon))) simOrigin = null;
  };
  const writeSimOrigin = () => {
    if (simOrigin) localStorage.setItem('buseta.origin.v1', JSON.stringify(simOrigin));
    else localStorage.removeItem('buseta.origin.v1');
  };

  function readDest() {
    try { dest = JSON.parse(localStorage.getItem('buseta.dest.v1') || 'null'); } catch { dest = null; }
    if (dest && !(isFinite(dest.lat) && isFinite(dest.lon))) dest = null;
  }
  const writeDest = () => localStorage.setItem('buseta.dest.v1', JSON.stringify(dest));

  const inHK = p => p.lat > 22.13 && p.lat < 22.57 && p.lon > 113.82 && p.lon < 114.45;

  const GEO_RANK = t => ({ city: 0, town: 0, district: 1, locality: 2, suburb: 2, neighbourhood: 3, quarter: 3,
    village: 5, hamlet: 6, isolated_dwelling: 7, street: 8, house: 9 }[t] ?? 5);

  /** HK names resolve badly on global geocoders (馬鞍山 → 馬鞍山村); our own stop list is the best gazetteer. */
  function fromStops(term) {
    const q = Rxq.parse(term);
    const k = q.isRe ? '' : String(term || '').replace(/\s+/g, '');
    if (q.isRe ? !!q.error : k.length < 2) return null;
    const bias = geo || { lat: 22.32, lon: 114.17 };
    const hits = [];
    for (const g of GROUPS) {
      if (!g.lat || !g.lon) continue;
      const hit = q.isRe
        ? (Rxq.test(q, g.name) || Rxq.test(q, g.nameEn || ''))
        : g.name.replace(/\s+/g, '').startsWith(k);
      if (hit) hits.push(g);
    }
    if (!hits.length) return null;                    // 一個站名都對唔上：交返 Photon
    // a district name matches stops all over the map (荃灣 = 30 stops); take the busiest
    // 400 m pocket instead of the average, which would land in the middle of nowhere
    const cells = new Map();
    for (const g of hits) {
      const k = `${Math.floor(g.lat / 0.0045)},${Math.floor(g.lon / 0.0045)}`;
      if (!cells.has(k)) cells.set(k, []);
      cells.get(k).push(g);
    }
    let best = null;
    for (const list of cells.values()) {
      const d = Math.min(...list.map(g => dist(g, bias)));
      if (!best || list.length > best.list.length || (list.length === best.list.length && d < best.d)) {
        best = { list, d };
      }
    }
    const top = best.list.slice(0, 8);
    return {
      name: hits.length === 1 ? top[0].name : `${term}（附近 ${hits.length} 個站）`,
      detail: hits.length === 1 ? '巴士站名' : '由巴士站名定位 · 最密嗰一帶',
      lat: top.reduce((s, g) => s + g.lat, 0) / top.length,
      lon: top.reduce((s, g) => s + g.lon, 0) / top.length,
      type: 'locality',
    };
  }

  async function geocodeRemote(q) {
    const near = geo ? `&lat=${geo.lat}&lon=${geo.lon}` : '&lat=22.32&lon=114.17';
    const j = await getJson(`${PHOTON}?q=${encodeURIComponent(q)}&limit=6&lang=default${near}`, 4000);
    return (j.features || []).map(f => {
      const p = f.properties || {};
      const [lon, lat] = f.geometry.coordinates;
      const main = [p.name, p.street, p.housenumber].filter(Boolean).join(' ');
      const detail = [...new Set([p.district, p.city, p.state].filter(Boolean))].join(' · ');
      return { name: main || detail, detail, lat, lon, type: p.type || p.osm_value || 'other' };
    }).filter(x => isFinite(x.lat) && isFinite(x.lon))
      // Hong Kong hits first (沙田 also exists in 深圳), then towns before villages:
      // 馬鞍山 must resolve to the town, not 馬鞍山村 up the hill.
      .sort((a, b) => (inHK(a) ? 0 : 1) - (inHK(b) ? 0 : 1) || GEO_RANK(a.type) - GEO_RANK(b.type));
  }

  /** Local stop-name match first; Photon is best-effort. A Photon timeout must NOT hide
   *  a place our own data knows (樂富, 橫頭磡 …) — it just costs the extra street hits. */
  async function geocode(q) {
    const own = fromStops(q);
    try {
      const out = await geocodeRemote(q);
      return own ? [own, ...out] : out;             // 網上冇呢個名唔算失敗，只係少咗街名結果
    } catch (e) {
      if (!own) throw e;
      const only = [own];
      only.offline = true;
      return only;
    }
  }

  const KMB_FARE = 'https://search.kmb.hk/KMBWebSite/Function/FunctionRequest.ashx?action=getstops';
  const FARE_KEY = 'buseta.fare.v1';

  const readFareCache = () => { try { return JSON.parse(localStorage.getItem(FARE_KEY) || '{}'); } catch { return {}; } };
  const writeFareCache = o => { try { localStorage.setItem(FARE_KEY, JSON.stringify(o)); } catch { /* quota */ } };

  /** Section fares for one KMB route-direction, aligned to r.p; null when unknown. */
  async function fareFor(r) {
    if (!prefs.showFare || !r || r.co !== 'K') return null;
    const cache = readFareCache();
    const hit = cache[r.k];
    if (hit && Date.now() - hit.t < 7 * 864e5) return hit.f;
    try {
      const bound = r.b === 'O' ? 1 : 2;
      const url = `${KMB_FARE}&route=${encodeURIComponent(r.r)}&bound=${bound}&serviceType=${encodeURIComponent(r.s || '1')}`;
      const j = await getJson(url);
      const fare = window.Fare;
      const fares = fare && fare.alignToStops(fare.parseRoute(j), r.p);
      if (fares) { cache[r.k] = { t: Date.now(), f: fares }; writeFareCache(cache); }
      return fares || null;
    } catch { return null; }
  }

  const VALHALLA = 'https://valhalla1.openstreetmap.de/route';
  const r5 = x => Math.round(x * 1e5) / 1e5;
  const walkCache = new Map();
  const WALK_KEY = 'buseta.walk.v1';

  (function loadWalkCache() {
    try {
      const o = JSON.parse(localStorage.getItem(WALK_KEY) || '{}');
      for (const k of Object.keys(o)) walkCache.set(k, o[k]);
    } catch { /* ignore */ }
  })();
  function saveWalkCache() {
    try {
      const o = {};
      let n = 0;
      for (const [k, v] of walkCache) { if (n++ > 400) break; o[k] = v; }
      localStorage.setItem(WALK_KEY, JSON.stringify(o));
    } catch { /* quota */ }
  }

  /** fetch with a hard timeout so a dead routing server can never freeze the UI.
   *  AbortSignal.timeout() 取代手砌 AbortController + setTimeout（WWG: js/abort-signal-timeout）；
   *  3 個 caller 都冇傳自己嘅 signal，所以唔需要 AbortSignal.any()。逾時會 reject 一個
   *  name === 'TimeoutError' 嘅 DOMException（舊版係 'AbortError'；程式碼冇任何地方讀呢個 name）。 */
  function fetchTimed(url, opts, ms) {
    return fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
  }

  /**
   * Real walking route between two points.
   * Valhalla (FOSSGIS) first, OSRM foot as fallback, straight-line estimate as last resort.
   */
  async function walkRoute(a, b) {
    const key = `${r5(a.lat)},${r5(a.lon)}>${r5(b.lat)},${r5(b.lon)}`;
    if (walkCache.has(key)) return walkCache.get(key);
    let out = null;
    try {
      const r = await fetchTimed(VALHALLA, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          locations: [{ lat: a.lat, lon: a.lon }, { lat: b.lat, lon: b.lon }],
          costing: 'pedestrian',
          directions_options: { units: 'kilometers' },
        }),
      }, 5000);
      const j = await r.json();
      const sm = j && j.trip && j.trip.summary;
      if (sm && sm.length) out = { m: sm.length * 1000, s: sm.time };
    } catch { /* try next */ }
    if (!out) {
      try {
        const r = await fetchTimed(`${OSRM_FOOT}${a.lon},${a.lat};${b.lon},${b.lat}?overview=false`, null, 4000);
        const j = await r.json();
        const q = j && j.routes && j.routes[0];
        if (q) out = { m: q.distance, s: q.duration };
      } catch { /* estimate */ }
    }
    if (!out) {
      const d = dist(a, b) * 1.35, sec = d / 1.25;   // street grid detour + 4.5 km/h
      out = { m: d, s: sec, est: true };
    }
    walkCache.set(key, out);
    saveWalkCache();
    return out;
  }

  /** Run fn over items with a small concurrency cap (public routing server, be polite). */
  async function mapLimit(items, limit, fn) {
    const res = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) { const i = next++; res[i] = await fn(items[i], i); }
    }));
    return res;
  }

  /* 路線站序倒排索引：站群組 key（公司|站名）→ [[route, 站序]…]。planner 由 board／alight
     站群組直接查候選線，取代兩次全掃（2,263 線 × 23.6 站）。ROUTES 長度變（GMB／NLB／鐵巴併入）就重建。 */
  let PLAN_IDX = null, PLAN_IDX_N = -1, PLAN_ORD = null;
  function plannerIndex() {
    if (PLAN_IDX && PLAN_IDX_N === ROUTES.length) return PLAN_IDX;
    PLAN_IDX = new Map(); PLAN_ORD = new Map(); PLAN_IDX_N = ROUTES.length;
    for (const r of ROUTES) {
      PLAN_ORD.set(r, PLAN_ORD.size);
      for (let n = 0; n < r.p.length; n++) {
        const g = STOP_GROUP[r.p[n]];
        if (!g) continue;
        const k = g.co + '|' + g.name;
        let a = PLAN_IDX.get(k);
        if (!a) PLAN_IDX.set(k, a = []);
        a.push([r, n]);
      }
    }
    return PLAN_IDX;
  }
  const plannerOrder = r => (PLAN_ORD && PLAN_ORD.has(r)) ? PLAN_ORD.get(r) : 0;

  /** One-bus journeys: walk → board → ride → walk to destination. */
  async function planJourneys(destPt, originPt) {
    const origin = originPt || geo;
    if (!origin) return { direct: [], transfer: [] };
    try { await loadSched(); } catch { /* 冇班次表就當全部普通線 */ }
    /** Transfer matching keys on 公司+站名 (not the raw stop id, not the 150 m cluster):
     *  an interchange like 屯門公路轉車站 is one name spread over several platforms/ids,
     *  so 61M and 252 only line up if we ignore both the id and the distance. */
    const gkey = i => (STOP_GROUP[i] ? `${STOP_GROUP[i].co}|${STOP_GROUP[i].name}` : '#' + i);
    if (!CELLS) buildCells();               // 400 m interchange pockets, built once per session

    // 12 bus groups each end (in dense areas the 8 nearest are often one street's platforms,
    // which hides the stop a direct route actually serves) + 4 GMB groups.
    /* 小巴站好密（4,700 幾個），唔可以同巴士爭同一個排名 —— 會霸晒 12 位 → 直達 5→0 條。
       所以每端點分開配額：巴士 12 + 小巴 4（GMB_SLOTS）；小巴有自己嘅位，巴士 coverage 不變。 */
    const BUS_SLOTS = 12, GMB_SLOTS = 4;
    const nearPick = pt => {
      const near = [];
      for (const g of GROUPS) if (g.lat) near.push([dist(pt, { lat: g.lat, lon: g.lon }), g]);
      near.sort((a, b) => a[0] - b[0]);
      const bus = [], gmb = [];
      for (const x of near) {
        if (x[1].co === 'G') { if (gmb.length < GMB_SLOTS) gmb.push(x); }
        else if (bus.length < BUS_SLOTS) bus.push(x);
        if (bus.length >= BUS_SLOTS && gmb.length >= GMB_SLOTS) break;
      }
      return bus.concat(gmb).sort((a, b) => a[0] - b[0]);
    };
    const nearMe = nearPick(origin);
    const nearDest = nearPick(destPt);

    // walking routes are the slow part; cap the whole batch and fall back to a straight-line detour
    const walkBatch = async (from, list) => {
      const run = mapLimit(list, 6, ([, g]) => walkRoute(from, { lat: g.lat, lon: g.lon }));
      const res = await Promise.race([run, new Promise(r => setTimeout(() => r(null), 5000))]);
      return res || list.map(([, g]) => ({ m: dist(from, { lat: g.lat, lon: g.lon }) * 1.35, s: 0, est: true }));
    };
    const [bw, aw] = await Promise.all([walkBatch(origin, nearMe), walkBatch(destPt, nearDest)]);

    const board = new Map(), alight = new Map();
    const BOARD_M = Math.max(200, Math.min(3000, Number(prefs.boardM) || 1000));
    const ALIGHT_M = Math.max(200, Math.min(3000, Number(prefs.alightM) || 1000));
    nearMe.forEach(([, g], n) => { const w = bw[n]; if (w && w.m <= BOARD_M) board.set(`${g.co}|${g.name}`, { g, w }); });
    nearDest.forEach(([, g], n) => { const w = aw[n]; if (w && w.m <= ALIGHT_M) alight.set(`${g.co}|${g.name}`, { g, w }); });
    window.__plan = { board: board.size, alight: alight.size, nearMe: nearMe.length, nearDest: nearDest.length,
      bw: bw.map(x => x && Math.round(x.m)), aw: aw.map(x => x && Math.round(x.m)),
      names: nearMe.map(([, g]) => g.name + '@' + g.lat.toFixed(4) + ',' + g.lon.toFixed(4)) };
    if (!board.size || !alight.size) return { direct: [], transfer: [] };

    const night = new Date().getHours() < 5 || new Date().getHours() >= 23;
    /* 通宵線（N／NA）日頭唔建議；機場線（A／E／NA）由 prefs.airportLines 開關，
       但「目的地本身就係機場／口岸／博覽館」例外，照計。
       小巴（co='G'）由 v213 起入 planner（每端點 4 個位，見上）。 */
    const airportOk = prefs.airportLines || destIsAirport();
    const usable = ROUTES.filter(r =>
      (night || !/^NA?\d/i.test(r.r))
      && (airportOk || !isAirportLine(r.r)));

    /* 候選線由倒排索引攞：只有「有站落入 board／alight 站群組」嘅線才入 cand（唔再全掃）。
       bs = 起點附近嘅站序、as = 終點附近嘅站序。 */
    const idx = plannerIndex();
    const usableSet = new Set(usable);
    const cand = new Map();                       // route → { r, bs, as }
    const addHit = (keys, field) => {
      for (const k of keys) {
        for (const [r, n] of (idx.get(k) || [])) {
          if (!usableSet.has(r)) continue;
          let c = cand.get(r);
          if (!c) cand.set(r, c = { r, bs: [], as: [] });
          c[field].push(n);
        }
      }
    };
    addHit(board.keys(), 'bs');
    addHit(alight.keys(), 'as');
    const cands = [...cand.values()].sort((x, y) => plannerOrder(x.r) - plannerOrder(y.r));

    const out = [];
    for (const c of cands) {
      const r = c.r;
      if (!c.bs.length || !c.as.length) continue;
      let b = Infinity;
      for (const n of c.bs) if (n < b) b = n;
      if (b === Infinity) continue;
      let a = -1, aBest = Infinity;
      for (const n of c.as) {
        if (n <= b) continue;
        const st = STOPS[r.p[n]];
        const d = (st && st[4]) ? dist({ lat: st[4], lon: st[5] }, destPt) : Infinity;
        if (d < aBest) { aBest = d; a = n; }
      }
      if (a < 0) continue;
      const boW = board.get(gkey(r.p[b])), alW = alight.get(gkey(r.p[a]));
      // use the platform's own group: same-name clusters 100 m apart may not serve this route
      const bo = { g: STOP_GROUP[r.p[b]], w: boW.w };
      const al = { g: STOP_GROUP[r.p[a]], w: alW.w };
      out.push({ r, b, a, bo, al, walk: bo.w.m + al.w.m, ride: a - b });
    }
    out.sort((x, y) => x.walk - y.walk || x.ride - y.ride);
    /* 普通線最多 6 個組合；機場線（A／E／NA）另外再收最多 3 個，唔會霸走普通線嘅位 */
    const seen = new Set(), uniq = [];
    let nNorm = 0, nAir = 0, nRush = 0;
    for (const j of out) {
      const k = `${j.r.r}|${j.bo.g.key}|${j.al.g.key}`;
      if (seen.has(k)) continue;
      if (airTier(j.r.r)) { if (nAir >= 3) continue; nAir++; }
      else if (isRushRoute(j.r)) { if (nRush >= 3) continue; nRush++; }   // 繁忙時間線另計，唔搶普通線位
      else { if (nNorm >= 6) continue; nNorm++; }
      seen.add(k); uniq.push(j);
      if (nNorm >= 6 && nAir >= 3 && nRush >= 3) break;
    }

    /* ---- one interchange: A → transfer stop → B ---- */
    const fwd = new Map(), back = new Map();
    for (const c of cands) {
      const r = c.r;
      let bi = -1;
      for (const n of c.bs) if (bi < 0 || n < bi) bi = n;
      let ai = -1, aiBest = Infinity;
      for (const n of c.as) {
        const st = STOPS[r.p[n]];
        const d = (st && st[4]) ? dist({ lat: st[4], lon: st[5] }, destPt) : Infinity;
        if (d < aiBest) { aiBest = d; ai = n; }
      }
      const direct = bi >= 0 && ai > bi;          // already in the direct list, no transfer needed
      if (bi >= 0) {
        const bo = { g: STOP_GROUP[r.p[bi]], w: board.get(gkey(r.p[bi])).w };
        for (let n = bi; n < r.p.length; n++) {
          const k = ikey(r.p[n]);
          if (board.has(gkey(r.p[n]))) continue;   // don't "transfer" where you got on
          if (!fwd.has(k)) fwd.set(k, []);
          const arr = fwd.get(k);
          if (arr.length < 6) arr.push({ r, n, bo, direct, bi });
        }
      }
      if (ai >= 0) {
        const al = { g: STOP_GROUP[r.p[ai]], w: alight.get(gkey(r.p[ai])).w };
        for (let n = ai; n >= 0; n--) {
          const k = ikey(r.p[n]);
          if (alight.has(gkey(r.p[n]))) continue;  // don't "transfer" where you get off
          if (!back.has(k)) back.set(k, []);
          const arr = back.get(k);
          if (arr.length < 6) arr.push({ r, n, al, ai, direct });
        }
      }
    }
    const two = [];
    for (const [k, fw] of fwd) {
      const bk = back.get(k);
      if (!bk) continue;
      for (const f of fw) for (const b of bk) {
        if (f.direct || b.direct) continue;               // one bus already does it
        if (f.r.k === b.r.k || f.r.r === b.r.r) continue; // same bus, no point
        const rideA = f.n - f.bi, rideB = b.ai - b.n;
        if (rideA <= 0 || rideB <= 0) continue;
        if (rideA < 2) continue;                          // 坐一兩個站就轉，冇意思
        // the change must be away from where you started, otherwise it's just a local hop
        const tx = STOPS[f.r.p[f.n]];
        if (tx && tx[4] && dist(origin, { lat: tx[4], lon: tx[5] }) < 900) continue;
        const tg = STOP_GROUP[f.r.p[f.n]];
        const isBbi = /轉車站/.test(tg ? tg.name : '');   // official interchange: prefer it
        const aStop = f.r.p[f.n], bStop = b.r.p[b.n];
        two.push({
          a: f, b, t: k, tName: tg ? tg.name : '', tGroup: tg, rideA, rideB, aStop, bStop,
          walk: f.bo.w.m + b.al.w.m,
          // minutes: walking + the ride + a waiting penalty at each end
          score: walkMin(f.bo.w) + rideEstimate(f.r, f.bi, f.n) + rideEstimate(b.r, b.n, b.ai)
            + walkMin(b.al.w) + 8 + 8 - (isBbi ? 3 : 0),
        });
      }
    }
    two.sort((x, y) => x.score - y.score);
    /* 轉車：普通最多 24 個組合；機場線（任何一程 A／E／NA）另外收最多 4 個，唔會霸走普通線嘅位 */
    const seenT = new Set(), transfer = [];
    let tNorm = 0, tAir = 0, tRush = 0;
    for (const j of two) {
      const k = `${j.a.r.r}|${j.b.r.r}`;
      if (seenT.has(k)) continue;
      if (airTier(j.a.r.r) || airTier(j.b.r.r)) { if (tAir >= 4) continue; tAir++; }
      else if (isRushRoute(j.a.r) || isRushRoute(j.b.r)) { if (tRush >= 6) continue; tRush++; }
      else { if (tNorm >= 24) continue; tNorm++; }
      seenT.add(k); transfer.push(j);
      if (tNorm >= 24 && tAir >= 4 && tRush >= 6) break;
    }

    /* how far you actually walk between the two platforms at the interchange —
       same stop = 0, close by = straight line, otherwise ask the walking router */
    const pt = i => ({ lat: STOPS[i][4], lon: STOPS[i][5] });
    const tRun = mapLimit(transfer, 6, async j => {
      const A = pt(j.aStop), B = pt(j.bStop);
      if (!A.lat || !B.lat) { j.tWalk = null; return j; }
      const straight = dist(A, B);
      if (j.aStop === j.bStop) j.tWalk = { m: 0, s: 0 };
      else if (straight < 120) j.tWalk = { m: straight * 1.15, s: straight * 1.15 / 1.25, est: true };
      else j.tWalk = await walkRoute(A, B);
      return j;
    });
    await Promise.race([tRun, new Promise(r => setTimeout(r, 5000))]);
    transfer.forEach(j => {
      if (!j.tWalk) {
        const A = pt(j.aStop), B = pt(j.bStop);
        j.tWalk = (A.lat && B.lat) ? { m: dist(A, B) * 1.15, s: 0, est: true } : null;
      }
    });
    const kept = transfer.filter(j => !j.tWalk || j.tWalk.m <= 600);   // >600 m isn't really one interchange
    kept.forEach(j => { j.score += (j.tWalk ? j.tWalk.m * 1.5 : 0); });
    kept.sort((x, y) => x.score - y.score);

    /* ---- two interchanges: A → C → B (expensive, so computed on demand) ----
       暫停：準確度未夠，等 Bn 再提出先開返。 */
    const ALLOW_TRIPLE = false;
    const buildTriples = () => {
    if (!ALLOW_TRIPLE) return [];
    const triples = [];
    for (const r of usable) {
      const fPos = [], bPos = [];
      for (let n = 0; n < r.p.length; n++) {
        const k = ikey(r.p[n]);
        if (fwd.has(k)) fPos.push({ n, k });
        if (back.has(k)) bPos.push({ n, k });
      }
      if (!fPos.length || !bPos.length) continue;
      let pairs = 0;
      for (const f of fPos) for (const b of bPos) {
        if (b.n <= f.n + 1) continue;
        if (++pairs > 8) break;
        for (const A of fwd.get(f.k).slice(0, 3)) for (const B of back.get(b.k).slice(0, 3)) {
          if (A.direct || B.direct) continue;
          if (A.r.r === B.r.r || r.r === A.r.r || r.r === B.r.r) continue;
          // 任何一程唔係常規路線：保留但唔會當「現成方案」——最後一定放去「而家冇班次」
          const legA = A.n - A.bi, legM = b.n - f.n, legB = B.ai - B.n;
          if (legA <= 0 || legM <= 0 || legB <= 0) continue;
          const stops = legA + legM + legB;
          if (stops > 70) continue;
          const sA = A.r.p[A.n], sC1 = r.p[f.n], sC2 = r.p[b.n], sB = B.r.p[B.n];
          const gap = (x, y) => (STOPS[x][4] && STOPS[y][4])
            ? dist({ lat: STOPS[x][4], lon: STOPS[x][5] }, { lat: STOPS[y][4], lon: STOPS[y][5] }) * 1.15
            : 60;
          const t1Walk = x => x <= 15 ? 0 : x;
          const w1 = t1Walk(sA === sC1 ? 0 : gap(sA, sC1));
          const w2 = t1Walk(sC2 === sB ? 0 : gap(sC2, sB));
          if (w1 > 500 || w2 > 500) continue;
          // rank by an actual time estimate, not by stop count (which favours silly express chains)
          // letter-suffixed variants (263C, 252S…) serve fewer stops and often have no ETA feed
          const odd = n => /[A-Z]$/.test(n) ? 4 : 0;
          const st = k => ((k.split(':')[3] || '1') !== '1' ? 4 : 0);   // prefer the plain service_type
          
          const mins = walkMin(A.bo.w) + walkMin({ m: w1 }) + walkMin({ m: w2 }) + walkMin(B.al.w)
            + rideEstimate(A.r, A.bi, A.n) + rideEstimate(r, f.n, b.n) + rideEstimate(B.r, B.n, B.ai)
            + 8 + 8 + odd(A.r.r) + odd(r.r) + odd(B.r.r) + st(A.r.k) + st(r.k) + st(B.r.k);
          if (triples.length > 120) break;
          triples.push({
            a: A, mid: { r, bi: f.n, ai: b.n }, b: B,
            t1: f.k, t2: b.k, stops, w1, w2, sA, sC1, sC2, sB, score: mins,
          });
        }
      }
    }
    triples.sort((x, y) => x.score - y.score);
    const seen3 = new Set(), triple = [];
    for (const j of triples) {
      const k = `${j.a.r.r}|${j.mid.r.r}|${j.b.r.r}`;
      if (seen3.has(k)) continue;
      seen3.add(k); triple.push(j);
      if (triple.length === 8) break;
    }
    return triple;
    };
    return { direct: uniq, transfer: kept.slice(0, 24), buildTriples };
  }

  /** Next bus for a route at a stop: { ok:true, wait } | { ok:false } | { ok:null } when unknown */
  const rowsCache = new Map();   // stop group → departures, 60 s TTL: one fetch serves every route at that stop
  async function rowsFor(g) {
    const hit = rowsCache.get(g.key);
    if (hit && Date.now() - hit.t < 60000) return hit.rows;
    let rows = [];
    try { rows = await fetchGroup(g); } catch { rows = []; }
    rowsCache.set(g.key, { t: Date.now(), rows });
    return rows;
  }

  /** Next bus for a route at a stop: { ok:true, wait } | { ok:false } | { ok:null } when unknown */
  async function nextBus(g, routeNo, dir) {
    if (!g) return { ok: null };
    const rows = await rowsFor(g);
    if (!rows.length) return { ok: null };
    const r = dir ? rows.find(x => x.route === routeNo && x.dir === dir) : rows.find(x => x.route === routeNo);
    if (!r) return { ok: false };
    const waits = (r.etas || [])
      .filter(e => e.eta)
      .map(e => (new Date(e.eta) - Date.now()) / 60000)
      .filter(m => m > -0.5)
      .sort((a, b) => a - b);
    return waits.length ? { ok: true, waits: waits.map(m => Math.max(0, Math.round(m))) } : { ok: false };
  }

  /** 班次表話而家有冇服務、大概等幾耐。嶼巴 API 只公布未來 60 分鐘班次，
   *  疏線（60–90 分鐘一班）會回空 → 唔可以當成「今日冇車」。 */
  function schedNow(r) {
    const e = schedOf(r);
    if (!e) return null;
    const day = Sched.dayType();
    const t = e[day];
    if (!t || !t.length) return null;
    const hk = new Date(Date.now() + 8 * 3600 * 1000);          // 資料係香港時間
    const hm = hk.getUTCHours() * 60 + hk.getUTCMinutes();
    const first = t[0], last = t[1], typ = t[2] || t[4] || 15;
    if (hm < first || hm > last + 10) return null;              // 服務時間外
    return { wait: Math.max(1, Math.round(typ / 2)), headway: typ };
  }

  /** When every known ETA leaves before you get there, guess the next one from the observed headway. */
  function headwayWait(waits, arrive) {
    const w = (waits || []).filter(x => x != null).sort((a, b) => a - b);
    if (w.length < 2 || arrive == null) return null;
    const diffs = [];
    for (let i = 1; i < w.length; i++) diffs.push(w[i] - w[i - 1]);
    const hw = Math.max(6, Math.round(diffs.reduce((a, b) => a + b, 0) / diffs.length));
    const last = w[w.length - 1];
    if (arrive <= last + 1) return null;
    const k = Math.max(1, Math.ceil((arrive - last) / hw));
    const m = Math.round(last + k * hw - arrive);
    return m > hw + 2 ? null : m;                      // don't pretend when the gap is huge
  }

  /** Driving time between two stop positions: highway hops fast, city hops slow. */
  function rideEstimate(r, from, to) {
    if (!r || from == null || to == null || to <= from) return 2;
    let m = 0;
    for (let n = from; n < to; n++) {
      const a = STOPS[r.p[n]], b = STOPS[r.p[n + 1]];
      const d = (a && b && a[4] && b[4])
        ? dist({ lat: a[4], lon: a[5] }, { lat: b[4], lon: b[5] }) / 1000
        : 1;
      m += d / (d > 0.8 ? 45 : 18) * 60 + 0.3;
    }
    return Math.max(2, Math.round(m));
  }
  const walkMin = w => {
    if (!w) return 0;
    if (w.s > 0) return Math.max(1, Math.round(w.s / 60));      // 真實步行路由時間
    const ms = Number(prefs.walkSpeed) > 0 ? Number(prefs.walkSpeed) : 1.0;   // metres per second
    return Math.max(1, Math.round(w.m / (ms * 60)));
  };

  const clockOf = mins => new Date(Date.now() + mins * 60000)
    .toLocaleTimeString('zh-HK', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Hong_Kong' });

  /** First bus you can still catch after walking `lead` minutes; null when none is published. */
  function pickWait(waits, lead) {
    if (!Array.isArray(waits) || !waits.length) return null;
    const cands = waits.map(w => w - lead).filter(v => v >= -0.5);
    return cands.length ? Math.max(0, Math.round(cands[0])) : null;
  }

  /** 由 autotick／resume 呼叫：只重算「等車／到達」時間，唔重跑路線規劃（唔再打 Valhalla）。 */
  let planRefresh = null;

  async function renderJourneys(slot, destPt, originPt, originLabel) {
    planRefresh = null;
    const origin = originPt || geo;
    if (!slot) return;
    if (!origin) { slot.innerHTML = '<div class="notice">開定位先計到由你位置出發嘅路線。</div>'; return; }
    slot.innerHTML = '<div class="notice">計緊由你位置點去…</div>';
    let plan = { direct: [], transfer: [] };
    try {
      plan = await Promise.race([
        planJourneys(destPt, origin),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 28000)),
      ]);
    } catch (e) { window.__planErr = String((e && e.stack) || e); plan = { direct: [], transfer: [] }; }
    if (!slot.isConnected) return;

    const base = [
      ...plan.direct.map(j => ({ kind: 'direct', j })),
      ...plan.transfer.map(j => ({ kind: 'transfer', j })),
    ];
    let triCache = null;
    const triples = () => {
      if (triCache) return triCache;
      try { triCache = (plan.buildTriples ? plan.buildTriples() : (plan.triple || [])) || []; }
      catch { triCache = []; }
      return triCache;
    };
    const tripleItems = () => triples().map(j => ({ kind: 'triple', j }));
    if (!base.length && !tripleItems().length) {
      slot.innerHTML = '<div class="notice">附近 1.5 公里內冇直達或一轉車嘅路線，試下用「附近」睇有咩車搭。</div>';
      return;
    }

    slot.innerHTML = '<div class="notice">查緊班次同計時間…</div>';
    const judge = async it => {
      const j = it.j;
      let a, b = null, c = null;
      if (it.kind === 'direct') {
        a = await busAt(j.r.p[j.b], j.r.r, j.r.b);
        if (a.ok === false || a.ok == null) {       // 實時班次窗口外／未確認，但班次表話有車
          const sw = schedNow(j.r);
          if (sw) a = { ok: 'sched', waits: [sw.wait], sched: true };
        }
      }
      else if (it.kind === 'transfer') {
        a = await busAt(j.a.r.p[j.a.bi], j.a.r.r, j.a.r.b);
        if (a.ok !== false) b = await busAt(j.bStop, j.b.r.r, j.b.r.b);
      } else {
        // exact platform first, then the merged stop group (same name, all platforms)
        const one = i => ({ co: STOPS[i][0], name: STOPS[i][2], members: [i], key: `one|${i}` });
        const at = async (i, route) => {
          const seen = [];
          let best = { ok: false };
          for (const g of [clusterGroup(i), one(i)]) {
            if (!g || seen.includes(g.key)) continue;
            seen.push(g.key);
            const r = await nextBus(g, route);
            if (r && r.ok === true) return r;
            if (!r || r.ok == null) best = { ok: null };
          }
          return best;
        };
        a = await nextBus(clusterGroup(j.a.r.p[j.a.bi]), j.a.r.r);
        if (a.ok === false || a.ok == null) {
          const sw = schedNow(j.a.r);
          if (sw) a = { ok: 'sched', waits: [sw.wait], sched: true };
        }
        if (a.ok !== false) b = await at(j.mid.r.p[j.mid.bi], j.mid.r.r);
        if (b && b.ok !== false) c = await at(j.b.r.p[j.b.n], j.b.r.r);
      }
      return { ...it, a, b, c };
    };
    const judgeAll = async list => {
      const got = new Array(list.length).fill(null);
      await Promise.race([
        mapLimit(list.map((_, i) => i), 3, async i => { got[i] = await judge(list[i]); }),
        new Promise(r => setTimeout(r, 12000)),
      ]);
      // 超時都保留已完成嘅結果，唔會一次過變成全部「未確認」
      return list.map((it, i) => got[i] || { ...it, a: { ok: null }, b: null, c: null });
    };

    const toJudged = x => {
      const j = x.j, a = x.a || { ok: null }, b = x.b, c = x.c;
      const legKinds = x.kind === 'direct' ? [j.r]
        : x.kind === 'transfer' ? [j.a.r, j.b.r]
        : [j.a.r, j.mid.r, j.b.r];
      const special = legKinds.some(r => routeKind(r).k !== 'regular');
      const air = Math.max(...legKinds.map(r => airTier(r.r)));   // 0 普通 · 1 A／E · 2 NA
      const rush = legKinds.some(r => isRushRoute(r));             // 繁忙時間線：排低，剛剛喺機場線之上
      const prio = air === 2 ? 3 : air === 1 ? 2 : rush ? 1 : 0;   // 0 普通 → 1 繁忙時間 → 2 A／E → 3 NA
      if (x.kind === 'triple') {
        const live = !special && a.ok === true && b && b.ok === true && c && c.ok === true;
        return {
          ...x, live, a, b, c, air, rush, prio, special,
          wIn: j.a.bo.w, wOut: j.b.al.w,
          walkIn: walkMin(j.a.bo.w), walkOut: walkMin(j.b.al.w),
          tWalkM: walkMin({ m: (j.w1 || 0) + (j.w2 || 0) }),
          tW1: Math.max(0, Math.round((j.w1 || 0) / (Number(prefs.walkSpeed) * 60))),
          tW2: Math.max(0, Math.round((j.w2 || 0) / (Number(prefs.walkSpeed) * 60))),
          w1: j.w1 || 0, w2: j.w2 || 0,
          rideA: rideEstimate(j.a.r, j.a.bi, j.a.n),
          rideM: rideEstimate(j.mid.r, j.mid.bi, j.mid.ai),
          rideB: rideEstimate(j.b.r, j.b.n, j.b.ai),
        };
      }
      // 首程一定要有實時班次；轉車程「未確認」都照顯示（ok:null），只有明確冇服務（ok:false）才唔要
      const okA = a.ok === true || a.ok === 'sched';
      const live = x.kind === 'direct'
        ? !special && okA
        : !special && okA && (!b || b.ok !== false);
      const wIn = x.kind === 'direct' ? j.bo.w : j.a.bo.w;
      const wOut = x.kind === 'direct' ? j.al.w : j.b.al.w;
      const rideA = x.kind === 'direct' ? rideEstimate(j.r, j.b, j.a) : rideEstimate(j.a.r, j.a.bi, j.a.n);
      const rideB = x.kind === 'direct' ? 0 : rideEstimate(j.b.r, j.b.n, j.b.ai);
      return {
        ...x, live, a, b, air, rush, prio, special,
        walkIn: walkMin(wIn), walkOut: walkMin(wOut), wIn, wOut,
        tWalkM: x.kind === 'direct' ? 0 : walkMin(j.tWalk),
        rideA, rideB,
      };
    };

    const est = x => x.kind === 'direct'
      ? x.walkIn + x.rideA + x.walkOut
      : x.walkIn + x.rideA + x.tWalkM + x.rideB + x.walkOut + 16;
    let res = await judgeAll(base);
    let judged = res.map(toJudged);
    const avail = judged.filter(x => x.live === true);
    const availTransfer = avail.filter(x => x.kind === 'transfer');
    const directTimes = avail.filter(x => x.kind === 'direct').map(est);
    const bestDirect = directTimes.length ? Math.min(...directTimes) : Infinity;
    const bestTriple = triples().length ? Math.min(...triples().map(j => j.score)) : Infinity;
    // 有一轉車有班次就一律唔出轉兩次車；但若轉兩次車快過直達車，照出
    const showTriple = triples().length &&
      ((!avail.length) || (!availTransfer.length && bestTriple + 10 < bestDirect));
    if (showTriple) {
      slot.innerHTML = '<div class="notice">' + (avail.length ? '比較緊轉兩次車…' : '冇現成班次，搵緊轉兩次車…') + '</div>';
      res = res.concat(await judgeAll(tripleItems()));
      judged = res.map(toJudged);
    }
    if (!judged.length) {
      slot.innerHTML = '<div class="notice">附近 1.5 公里內冇直達或一轉車嘅路線，試下用「附近」睇有咩車搭。</div>';
      return;
    }
    if (!slot.isConnected) return;

    const measure = x => {
      if (x.kind === 'triple') {
        /* 班次表 fallback 冇「邊一班車」概念，唔可以用 lead 去篩走（步行 6 分鐘就會當等唔到） */
      const waitA = pickWait(x.a && x.a.waits, x.walkIn)
        ?? ((x.a && x.a.sched && x.a.waits && x.a.waits.length) ? x.a.waits[0] : null);
        const boardA = x.walkIn + (waitA ?? 5);
        const alightA = boardA + x.rideA;
        const arrive1 = alightA + x.tW1;
        const wM = pickWait(x.b && x.b.waits, arrive1);
        const hwM = wM == null ? headwayWait(x.b && x.b.waits, arrive1) : null;
        const waitM = wM != null ? wM : (hwM != null ? hwM : null);
        const estM = wM == null && hwM != null;
        const boardM = arrive1 + (waitM ?? 8);
        const alightM = boardM + x.rideM;
        const arrive2 = alightM + x.tW2;
        const wB = pickWait(x.c && x.c.waits, arrive2);
        const hwB = wB == null ? headwayWait(x.c && x.c.waits, arrive2) : null;
        const waitB = wB != null ? wB : (hwB != null ? hwB : null);
        const estB = wB == null && hwB != null;
        const boardB = arrive2 + (waitB ?? 8);
        const alightB = boardB + x.rideB;
        const destAt = alightB + x.walkOut;
        return { waitA, boardAt: boardA, alightAt: alightA, waitM, estM, boardM, alightM, waitB, estB, boardB, alightB, destAt, total: destAt };
      }
      /* 班次表 fallback 冇「邊一班車」概念，唔可以用 lead 去篩走（步行 6 分鐘就會當等唔到） */
      const waitA = pickWait(x.a && x.a.waits, x.walkIn)
        ?? ((x.a && x.a.sched && x.a.waits && x.a.waits.length) ? x.a.waits[0] : null);
      const boardAt = x.walkIn + (waitA ?? 5);
      const alightAt = boardAt + x.rideA;
      let waitB = null, waitBEst = false, arriveB = alightAt + x.tWalkM;
      if (x.kind !== 'direct') {
        const ws = (x.b && x.b.waits) || [];
        const direct = pickWait(ws, arriveB);
        if (direct != null) waitB = direct;
        else if (ws.length) {
          const gaps = ws.slice(1).map((w, i) => w - ws[i]).filter(g => g > 0).sort((p, q) => p - q);
          const headway = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 15;
          waitB = Math.max(2, Math.round(headway / 2));
          waitBEst = true;
        }
      }
      const alightB = arriveB + (waitB ?? 8) + x.rideB;
      const destAt = (x.kind === 'direct' ? alightAt : alightB) + x.walkOut;
      return { waitA, boardAt, alightAt, arriveB, waitB, waitBEst, alightB, destAt, total: destAt };
    };

    const badgeText = r => `<span class="badge ${COC[r.co]}">${esc(r.r)}</span>`;
    const markBadge = r => `<span class="jmark"><span class="badge ${COC[r.co]}">${esc(r.r)}</span></span>`;
    const markDot = '<span class="jmark"><span class="dot"></span></span>';
    const step = (at, mark, title, sub) => `
      <div class="jstep"><span class="jtime">${clockOf(at)}</span>${mark}<div class="jbody">
        <div class="jt1">${title}</div>
        ${sub ? `<div class="jt2">${sub}</div>` : ''}
      </div></div>`;

    const stepsFor = (x, m, bad) => {
      const j = x.j;
      const parts = [];
      const waitA = bad ? '' : (m.waitA == null ? '班次未確認'
        : `到站後約等 ${m.waitA} 分鐘${(x.a && x.a.sched) ? '（按班次表）' : ''}`);
      const walk = (at, w, extra) => step(at, markDot, `步行：${fmtDist(w ? w.m : 0)}`,
        `${walkTimeText(w)}${extra ? ' · ' + extra : ''}`);
      /* 任何一程冇實時班次（冇 live ETA、又冇班次表 fallback）→ 喺該程路線 badge 隔籬加紅 badge */
      const noLive = '<span class="offtag sm">暫無班次</span>';
      const legA = (x.a && (x.a.ok === true || x.a.ok === 'sched')) ? '' : noLive;
      const legB = (x.b && x.b.ok === true) ? '' : noLive;
      const legC = (x.c && x.c.ok === true) ? '' : noLive;

      if (x.kind === 'direct') {
        parts.push(walk(0, x.wIn));
        parts.push(step(m.boardAt, markBadge(j.r), `上車：${esc(j.bo.g.name)}${plannerTag(j.r)}${legA}`, waitA));
        parts.push(step(m.alightAt, markDot, `落車：${esc(STOPS[j.r.p[j.a]][2])}`,
          `車程約 <b data-ride="a">${x.rideA}</b> 分鐘`));
        parts.push(step(m.destAt, markDot, `到達：再行 ${fmtDist(x.wOut ? x.wOut.m : 0)}`, walkTimeText(x.wOut)));
      } else if (x.kind === 'triple') {
        const wait = (v, est) => v == null ? '班次未確認' : `到站後約等 ${v} 分鐘${est ? '（按班距估）' : ''}`;
        parts.push(walk(0, x.wIn));
        parts.push(step(m.boardAt, markBadge(j.a.r), `上車：${esc(j.a.bo.g.name)}${plannerTag(j.a.r)}${legA}`, wait(m.waitA)));
        parts.push(step(m.alightAt, markDot, `落車：${esc(STOPS[j.sA][2])}`, `車程約 <b data-ride="a">${x.rideA}</b> 分鐘`));
        parts.push(step(m.alightAt, markDot, `轉車：行 ${fmtDist(x.w1)}（去下一月台）`, x.tW1 ? `約 ${x.tW1} 分鐘` : ''));
        parts.push(step(m.boardM, markBadge(j.mid.r), `上車：${esc(STOPS[j.sC1][2])}${plannerTag(j.mid.r)}${legB}`, wait(m.waitM, m.estM)));
        parts.push(step(m.alightM, markDot, `落車：${esc(STOPS[j.sC2][2])}`, `車程約 <b data-ride="m">${x.rideM}</b> 分鐘`));
        parts.push(step(m.alightM, markDot, `轉車：行 ${fmtDist(x.w2)}（去下一月台）`, x.tW2 ? `約 ${x.tW2} 分鐘` : ''));
        parts.push(step(m.boardB, markBadge(j.b.r), `上車：${esc(STOPS[j.sB][2])}${plannerTag(j.b.r)}${legC}`, wait(m.waitB, m.estB)));
        parts.push(step(m.alightB, markDot, `落車：${esc(STOPS[j.b.r.p[j.b.ai]][2])}`, `車程約 <b data-ride="c">${x.rideB}</b> 分鐘`));
        parts.push(step(m.destAt, markDot, `到達：再行 ${fmtDist(x.wOut ? x.wOut.m : 0)}`, walkTimeText(x.wOut)));
      } else {
        const sameStop = j.aStop === j.bStop || (j.tWalk && j.tWalk.m < 40);
        const offName = STOPS[j.aStop][2], boardName = STOPS[j.bStop][2];
        const tTitle = sameStop ? '轉車：原站上車'
          : (boardName === offName ? '轉車：附近月台' : `轉車：${esc(boardName)}`);
        const waitB = bad ? '' : (m.waitB == null ? '轉車後班次未確認'
          : `到站後約等 ${m.waitB} 分鐘${m.waitBEst ? '（按班距估）' : ''}`);

        parts.push(walk(0, x.wIn));
        parts.push(step(m.boardAt, markBadge(j.a.r), `上車：${esc(j.a.bo.g.name)}${plannerTag(j.a.r)}${legA}`, waitA));
        parts.push(step(m.alightAt, markDot, `落車：${esc(offName)}`, `車程約 <b data-ride="a">${x.rideA}</b> 分鐘`));
        parts.push(step(m.alightAt, markDot,
          sameStop ? tTitle : `轉車：行 ${fmtDist(j.tWalk.m)}（去下一月台）`,
          sameStop ? '' : walkTimeText(j.tWalk)));
        parts.push(step(m.alightAt + x.tWalkM + (m.waitB ?? 0), markBadge(j.b.r), `上車：${esc(boardName)}${legB}`, waitB));
        parts.push(step(m.alightB, markDot, `落車：${esc(STOPS[j.b.r.p[j.b.ai]][2])}`,
          `車程約 <b data-ride="b">${x.rideB}</b> 分鐘`));
        parts.push(step(m.destAt, markDot, `到達：再行 ${fmtDist(x.wOut ? x.wOut.m : 0)}`, walkTimeText(x.wOut)));
      }
      return parts.join('');
    };

    const paint = (card, x, bad) => {
      const m = measure(x);
      card.dataset.min = String(m.total);   // 真實車程返嚟後重排用（唔使 parse 卡面字）
      card.dataset.tier = String(x.prio || 0);
      const stepsEl = card.querySelector('.jsteps');
      if (stepsEl) stepsEl.innerHTML = stepsFor(x, m, bad);
      const big = card.querySelector('.jbig');
      if (big) big.innerHTML = `${m.total}<em>分鐘</em>`;
      const chips = card.querySelector('.chips');
      if (chips && !bad) {
        const waitTotal = (m.waitA ?? 5) + (x.kind === 'direct' ? 0 : (m.waitB ?? 8));
        const rideTotal = x.rideA + x.rideB;
        const walkTotal = x.walkIn + x.tWalkM + x.walkOut;
        chips.innerHTML = `<i>行 ${walkTotal}</i><i>等 ${waitTotal}</i><i>車 ${rideTotal}</i>`;
      }
      const arrive = card.querySelector('.jarrive');
      if (arrive) arrive.textContent = `${clockOf(m.destAt)} 到`;
      return m;
    };

    const skeleton = (x, bad, i) => {
      const j = x.j;
      if (x.kind === 'triple') {
        return `<button class="jcard${bad ? ' off' : ''}" data-i="${i}" data-rk="${esc(j.a.r.k)}" data-st="${j.a.r.p[j.a.n]}"
          data-route-a="" data-route-b="" data-fare-a="" data-fare-b="">
          <div class="jhead"><span class="jbig">…<em>分鐘</em></span><span class="jarrive"></span><span class="chips"></span>
          ${bad ? '<span class="offtag">而家冇班次</span>' : ''}</div>
          <div class="jaddr">${esc(originLabel || originText())}　→　目的地：${esc(destPt.name || "/")}</div><div class="jsteps"></div></button>`;
      }
      const rk = x.kind === 'direct' ? j.r.k : j.b.r.k;
      const st = x.kind === 'direct' ? j.r.p[j.a] : j.b.r.p[j.b.ai];
      const routeA = x.kind === 'direct' ? j.r.k : j.a.r.k;
      const routeB = x.kind === 'direct' ? '' : j.b.r.k;
      const fareA = x.kind === 'direct' ? j.b : j.a.bi;
      const fareB = x.kind === 'direct' ? '' : j.b.n;
      return `<button class="jcard${bad ? ' off' : ''}" data-i="${i}" data-rk="${esc(rk)}" data-st="${st}"
        data-route-a="${esc(routeA)}" data-route-b="${esc(routeB)}"
        data-fare-a="${fareA}" data-fare-b="${fareB}">
        <div class="jhead">
          <span class="jbig">…<em>分鐘</em></span>
          <span class="jarrive"></span>
          <span class="chips"></span>
          ${bad ? '<span class="offtag">而家冇班次</span>' : ''}
        </div>
        <div class="jfrom">${esc(originLabel || originText())}</div>
        <div class="jsteps"></div>
        <div class="jto">目的地：${esc(destPt.name || '')}</div>
      </button>`;
    };

    // 時間差 ≤2 分鐘當平手，改比較總步行距離（避免為快 1 分鐘行多 400 米）
    const band = x => Math.round(measure(x).total / 2);
    /* 機場線（A／E／NA）排最低：普通(0) → A／E(1) → NA(2)；同級先按時間、再按步行 */
    const tierKey = x => (x.prio || 0);       // 0 普通 → 1 繁忙時間 → 2 機場 A／E → 3 NA
    const onRaw = judged.filter(x => x.live === true)
      .sort((x, y) => tierKey(x) - tierKey(y) || band(x) - band(y) || (x.walkIn + x.walkOut) - (y.walkIn + y.walkOut));
    const seenPair = new Set();
    const on = onRaw.filter(x => {
      const j = x.j;
      const key = x.kind === 'direct' ? 'd|' + j.r.r : 't|' + j.a.r.r + '|' + j.b.r.r;
      if (seenPair.has(key)) return false;                 // 同一路線組合只留最快嗰張
      seenPair.add(key);
      return true;
    });
    /* 冇實時班次嘅方案唔再全部收埋：放去最底「而家冇班次」區，卡面有紅 badge（最多 10 張，普通線行先）。
       排序同 live 卡一致（band＝總時間 2 分鐘一級，再比步行），咁 K53→B15 之類唔會被 est 粗略估算法切走。
       特別線（通宵／賽馬／繁忙時間）唔算冇班次，維持唔顯示。 */
    const seenOff = new Set();
    const off = judged.filter(x => x.live !== true && !x.special)
      .sort((x, y) => tierKey(x) - tierKey(y) || band(x) - band(y) || (x.walkIn + x.walkOut) - (y.walkIn + y.walkOut))
      .filter(x => {
        const j = x.j;
        const key = x.kind === 'direct' ? 'd|' + j.r.r : 't|' + j.a.r.r + '|' + j.b.r.r;
        if (seenOff.has(key) || seenPair.has(key)) return false;
        seenOff.add(key);
        return true;
      })
      .slice(0, 10);

    // sections in fastest-first order, so a quicker two-transfer plan isn't buried under a slow one-transfer
    // （機場線行先嘅 section 排最後：先比 section 內最低 tier，再比最快時間）
    const SECS = [
      { kind: 'direct', label: '一程車', id: 'jlist-direct', base: 0 },
      { kind: 'transfer', label: '轉一次車', id: 'jlist-transfer', base: 100 },
      { kind: 'triple', label: '轉兩次車', id: 'jlist-triple', base: 300 },
    ].map(sec => {
      const rows = on.filter(x => x.kind === sec.kind);
      return { ...sec, rows, best: rows.length ? Math.min(...rows.map(x => measure(x).total)) : Infinity,
        tier: rows.length ? Math.min(...rows.map(tierKey)) : 9 };
    }).filter(sec => sec.rows.length).sort((a, b) => a.tier - b.tier || a.best - b.best);
    let html = '';
    for (const sec of SECS) {
      html += `<div class="sec-title big">${sec.label}</div><div class="jlist" id="${sec.id}">`
        + sec.rows.map((x, i) => skeleton(x, false, sec.base + i)).join('') + '</div>';
    }
    if (off.length) {
      html += '<div class="sec-title big">而家冇班次</div><div class="jlist" id="jlist-off">'
        + off.map((x, i) => skeleton(x, true, 200 + i)).join('') + '</div>';
    }
    if (!on.length && !off.length) html += '<div class="notice">而家冇任何現成班次；等一陣再撳更新，或者用「附近」睇其他路線。</div>';
    slot.innerHTML = html;

    const all = [...on.filter(x => x.kind === 'direct'), ...on.filter(x => x.kind === 'transfer'), ...off];
    const byIndex = new Map();
    on.filter(x => x.kind === 'direct').forEach((x, i) => byIndex.set(i, { x, bad: false }));
    on.filter(x => x.kind === 'transfer').forEach((x, i) => byIndex.set(100 + i, { x, bad: false }));
    on.filter(x => x.kind === 'triple').forEach((x, i) => byIndex.set(300 + i, { x, bad: false }));
    off.forEach((x, i) => byIndex.set(200 + i, { x, bad: true }));

    slot.querySelectorAll('.jcard').forEach(card => {
      const entry = byIndex.get(+card.dataset.i);
      if (!entry) return;
      card._state = entry;
      paint(card, entry.x, entry.bad);
      card.onclick = () => {
        const j = entry.x.j;
        const rk = entry.x.kind === 'direct' ? j.r.k : j.b.r.k;
        const st = entry.x.kind === 'direct' ? j.r.p[j.a] : j.b.r.p[j.b.ai];
        location.hash = `#/route/${encodeURIComponent(rk)}?s=${encodeURIComponent(STOP_GROUP[st].key)}`;
      };
    });

    // real ETA-derived ride times + fares arrive later; repaint the affected card
    const jobs = [...slot.querySelectorAll('.jcard')].map(card => (async () => {
      const entry = card._state;
      if (!entry) return;
      const { x, bad } = entry;
      const j = x.j;
      const ra = ROUTE_BY_KEY.get(card.dataset.routeA);
      const rb = card.dataset.routeB ? ROUTE_BY_KEY.get(card.dataset.routeB) : null;
      const rideOf = async (r, from, to) => {
        if (!r || from == null || to == null || to === '') return null;
        try {
          const mins = await routeMins(r);
          const v = mins[+to] - mins[+from];
          return v > 0 ? Math.round(v) : null;
        } catch { return null; }
      };
      const [rA, rB] = await Promise.all([
        rideOf(ra, x.kind === 'direct' ? j.b : j.a.bi, x.kind === 'direct' ? j.a : j.a.n),
        rideOf(rb, x.kind === 'direct' ? null : j.b.n, x.kind === 'direct' ? null : j.b.ai),
      ]);
      if (!card.isConnected) return;
      if (rA != null) x.rideA = rA;
      if (rB != null) x.rideB = rB;
      if (rA != null || rB != null) paint(card, x, bad);

      if (!prefs.showFare) return;
      const [fa, fb] = await Promise.all([ra ? fareFor(ra) : null, rb ? fareFor(rb) : null]);
      const f1 = fa ? window.Fare.legFare(fa, +card.dataset.fareA) : null;
      const f2 = fb && card.dataset.fareB !== '' ? window.Fare.legFare(fb, +card.dataset.fareB) : null;
      const fare = window.Fare.journeyFare([f1, f2]);
      const head = card.querySelector('.jhead');
      if (!fare || !head || head.querySelector('.farechip') || !card.isConnected) return;
      const partial = (rb && !Number.isFinite(f2)) || (ra && !Number.isFinite(f1));
      const label = window.Fare.fmtFare(fare) + (partial ? '+' : '');
      head.insertAdjacentHTML('beforeend', `<span class="chips farechip"${partial ? ' title="有路段未計車費（城巴或未有資料）"' : ''}><i>${label}</i></span>`);
    })());

    // once real ride times are in, sort every list by the final total (shortest first)
    // 機場線（tier 1／2）永遠排喺非機場線之後
    Promise.allSettled(jobs).then(() => {
      slot.querySelectorAll('.jlist').forEach(list => {
        const cards = [...list.querySelectorAll('.jcard')];
        const mins = c => Number(c.dataset.min) || 1e9;
        const tr = c => Number(c.dataset.tier) || 0;
        cards.sort((a, b) => tr(a) - tr(b) || mins(a) - mins(b));
        cards.forEach(c => list.appendChild(c));
      });
    });

    /* 只重算班次（ETA）——上車站、步行、車程一律照舊，只重畫「等 N 分／HH:MM 到」。
       唔重新排序：卡片位置一路跳會睇唔到。 */
    planRefresh = async () => {
      const cards = [...slot.querySelectorAll('.jcard')].filter(c => c._state && c.isConnected);
      if (!cards.length) return false;
      const tally = { ok: 0, bad: 0 };
      rowsCache.clear(); jsonCache.clear(); mtrCache.clear();
      await Promise.all(cards.map(async card => {
        const st = card._state;
        try {
          const nx = await judge({ kind: st.x.kind, j: st.x.j });
          if (!card.isConnected) return;
          st.x.a = nx.a; st.x.b = nx.b; st.x.c = nx.c;
          paint(card, st.x, st.bad); tally.ok++;
        } catch { tally.bad++; /* 一張卡失敗唔影響其他 */ }
      }));
      stamp(tally);
      return true;
    };
  }

  const gmapWalk = (a, b) =>
    `https://www.google.com/maps/dir/?api=1&origin=${a.lat},${a.lon}&destination=${b.lat},${b.lon}&travelmode=walking`;

  const walkLabel = w => w ? `${fmtDist(w.m)} · ${walkMin(w)} 分鐘` : '—';
  const walkTimeText = w => w ? `約 ${walkMin(w)} 分鐘` : '';

  /* ---------- settings ---------- */
  function renderSettings() {
    const row = (key, label, note) => `<div class="setrow">
        <div class="grow"><div class="setlabel">${label}</div><div class="meta">${note}</div></div>
        <button class="switch${prefs[key] ? ' on' : ''}" data-toggle="${key}" role="switch" aria-checked="${!!prefs[key]}"><i></i></button>
      </div>`;
    $view.innerHTML = `
      <div class="backline"><button id="back">‹ 返回</button><span class="t">設定</span></div>
      <div class="card">
        ${row('weather', '顯示天氣', '頂部顯示香港天文台即時氣溫，跟隨你目前位置最近嘅氣象站')}
        ${row('groupDirs', '同一路線合併', '同一路線嘅唔同方向／站合併成一組')}
        ${row('swapTrip', '站名排前', '我嘅班次入面，站名做主行、目的地做副行（熄咗就相反）')}
        ${row('showFare', '顯示車費', '路線頁同旅程卡顯示九巴分段車費（成人八達通上車票價）')}
        ${row('wakeLock', '等車唔熄屏', '車站頁下一班車 3 分鐘內到達時螢幕保持亮住，1 分鐘內到達會震一次。預設熄')}
        ${row('airportLines', '路線規劃包含機場線', 'A／E／NA（機場、東涌、口岸）線都會計入路線規劃，但排最低：A／E 之後到 NA 通宵線。熄咗就唔計（目的地本身係機場／口岸例外）')}
        <div class="setrow">
          <div class="grow"><div class="setlabel">設計風格</div>
            <div class="meta">預設＝本來嘅青色圓潤風；Chase＝Chase Blue + Open Sans + 細圓角、hairline 邊框；Wise＝Wise 綠 + Inter</div></div>
          <select id="skin" class="numinput">${[['default', '預設'], ['chase', 'Chase'], ['wise', 'Wise']]
            .map(([v, l]) => `<option value="${v}"${(prefs.skin || 'default') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
        </div>
        <div class="setrow">
          <div class="grow"><div class="setlabel">步行速度</div>
            <div class="meta">米／秒，用嚟計步行時間（預設 1.0，行得快可以調高）</div></div>
          <div class="setrow-flex">
            <input id="walkspeed" class="numinput" type="number" inputmode="decimal" step="0.05" min="0.2" max="2" aria-label="步行速度（米／秒）" value="${Number(prefs.walkSpeed) || 1.0}">
            <button class="pill" id="ws-reset">預設</button>
          </div>
        </div>
        <div class="setrow">
          <div class="grow"><div class="setlabel">起點 → 第一個站 步行上限</div>
            <div class="meta">米（預設 1000，可調 200–3000）。超出嘅站唔會做上車站</div></div>
          <div class="setrow-flex">
            <input id="boardm" class="numinput" type="number" inputmode="numeric" step="50" min="200" max="3000" aria-label="上車步行上限（米）" value="${Number(prefs.boardM) || 1000}">
            <button class="pill" id="bm-reset">預設</button>
          </div>
        </div>
        <div class="setrow">
          <div class="grow"><div class="setlabel">最後一個站 → 目的地 步行上限</div>
            <div class="meta">米（預設 1000，可調 200–3000）。超出嘅站唔會做落車站</div></div>
          <div class="setrow-flex">
            <input id="alightm" class="numinput" type="number" inputmode="numeric" step="50" min="200" max="3000" aria-label="落車步行上限（米）" value="${Number(prefs.alightM) || 1000}">
            <button class="pill" id="am-reset">預設</button>
          </div>
        </div>
        <div class="setrow">
          <div class="grow"><div class="setlabel">轉車站配對半徑</div>
            <div class="meta">米（預設 500）。同一個半徑範圍內嘅月台當同一個轉車站，細啲更嚴、大啲更容易配對</div></div>
          <div class="setrow-flex">
            <input id="interchangem" class="numinput" type="number" inputmode="numeric" step="50" min="100" max="1500" aria-label="轉車配對半徑（米）" value="${Number(prefs.interchangeM) || 500}">
            <button class="pill" id="ic-reset">預設</button>
          </div>
        </div>
        <div class="setrow">
          <div class="grow"><div class="setlabel">地名搜尋半徑</div>
            <div class="meta">米（預設 450，可調 200–1500）。打「尖沙咀」「樂富」呢類地名時，站名以外方圓幾多米內嘅站都當同一區——細啲更準，大啲更容易搵到路線</div></div>
          <div class="setrow-flex">
            <input id="placem" class="numinput" type="number" inputmode="numeric" step="50" min="200" max="1500" aria-label="地名搜尋半徑（米）" value="${Number(prefs.placeM) || 450}">
            <button class="pill" id="pm-reset">預設</button>
          </div>
        </div>
      </div>
      <div class="card">
        <div class="setrow"><div class="grow"><div class="setlabel">自動更新</div>
          <div class="meta">我的最愛／班次每 15 秒更新一次</div></div></div>
        <div class="setrow"><div class="grow">
          <div class="setlabel">頁面編號</div>
          <div class="meta">${PAGE_IDS.map(([id, name]) => `<b>${id}</b> ${esc(name)}`).join('　·　')}</div>
        </div></div>
        <div class="setrow"><div class="grow">
          <div class="setlabel">私隱</div>
          <div class="meta">計算步行時間同區名時，你目前座標會送去 OpenStreetMap（Valhalla／OSRM）同 BigDataCloud；地址搜尋會經 Photon。地圖按鈕要撳先會開 Google 地圖。</div>
        </div></div>
        <div class="setrow setfoot">
          <div class="grow meta">版本 ${BUILD}</div>
          <button class="pill" id="reload-app">重新載入</button>
        </div>
      </div>`;
    document.getElementById('back').onclick = () => (history.length > 1 ? history.back() : (location.hash = '#/saved'));
    const icIn = document.getElementById('interchangem');
    if (icIn) icIn.onchange = () => {
      const v = Math.min(1500, Math.max(100, Math.round(Number(icIn.value) || 500)));
      prefs.interchangeM = v;
      icIn.value = v;
      CELLS = null;                                   // rebuild the grid next time it's needed
      writePrefs();
    };
    const skIn = document.getElementById('skin');
    if (skIn) skIn.onchange = () => {
      prefs.skin = SKIN_FONTS[skIn.value] ? skIn.value : 'default';
      writePrefs();
      applySkin();
    };
    const bmReset = document.getElementById('bm-reset');
    if (bmReset) bmReset.onclick = () => {
      prefs.boardM = 1000; writePrefs(); renderSettings();
    };
    const amReset = document.getElementById('am-reset');
    if (amReset) amReset.onclick = () => {
      prefs.alightM = 1000; writePrefs(); renderSettings();
    };
    const bmIn = document.getElementById('boardm');
    if (bmIn) bmIn.onchange = () => {
      const v = Math.min(3000, Math.max(200, Math.round(Number(bmIn.value) || 1000)));
      prefs.boardM = v; bmIn.value = v; writePrefs();
    };
    const amIn = document.getElementById('alightm');
    if (amIn) amIn.onchange = () => {
      const v = Math.min(3000, Math.max(200, Math.round(Number(amIn.value) || 1000)));
      prefs.alightM = v; amIn.value = v; writePrefs();
    };
    const icReset = document.getElementById('ic-reset');
    if (icReset) icReset.onclick = () => {
      prefs.interchangeM = 500; writePrefs();
      const el = document.getElementById('interchangem');
      if (el) el.value = 500;
      CELLS = null;
    };
    const pmIn = document.getElementById('placem');
    if (pmIn) pmIn.onchange = () => {
      const v = Math.min(1500, Math.max(200, Math.round(Number(pmIn.value) || 450)));
      prefs.placeM = v; pmIn.value = v; writePrefs();
    };
    const pmReset = document.getElementById('pm-reset');
    if (pmReset) pmReset.onclick = () => {
      prefs.placeM = 450; writePrefs();
      const el = document.getElementById('placem');
      if (el) el.value = 450;
    };
    const wsIn = document.getElementById('walkspeed');
    if (wsIn) wsIn.onchange = () => {
      const v = Math.min(2, Math.max(0.2, Number(wsIn.value) || 1.0));
      prefs.walkSpeed = v;
      wsIn.value = v;
      writePrefs();
    };
    const wsReset = document.getElementById('ws-reset');
    if (wsReset) wsReset.onclick = () => {
      prefs.walkSpeed = 1.0; writePrefs(); renderSettings();
    };
  }

  /* ---------- destination view ---------- */
  function renderDest() {
    $view.innerHTML = `
      <div class="backline"><button id="back">‹ 返回</button><span class="t">路線規劃</span></div>
      <div class="searchbox">
        <input id="dq" type="search" aria-label="地址搜尋" placeholder="地址（例：三陂坊 荃灣）｜/…/ 正則站名｜測試：[荔景] 掃管笏" autocomplete="off" enterkeyhint="search">
        <button class="pill" id="dgo" type="button">搜尋</button>
      </div>
      <div id="dout"></div>`;
    const q = document.getElementById('dq');
    const out = document.getElementById('dout');
    document.getElementById('back').onclick = () => (history.length > 1 ? history.back() : (location.hash = '#/saved'));

    const simBar = () => simOrigin ? `<div class="card simcard"><div class="setrow"><div class="grow">
          <div class="setlabel">模擬位置（測試模式）</div>
          <div class="meta">${esc(simOrigin.name)} · ${simOrigin.lat.toFixed(4)}, ${simOrigin.lon.toFixed(4)} · 唔會用你實際位置</div>
        </div><button class="pill" id="clearsim">清除</button></div></div>` : '';
    const wireSim = () => {
      const b = document.getElementById('clearsim');
      if (b) b.onclick = () => { simOrigin = null; writeSimOrigin(); renderDest(); };
    };

    const paintWalk = async chosen => {
      const fromName = originText();
      const fromTag = simOrigin
        ? `${simOrigin.lat.toFixed(4)}, ${simOrigin.lon.toFixed(4)} · 唔會用你實際位置`
        : geoMetaHtml();
      out.innerHTML = `<div class="card tripcard">
        <div class="setrow"><div class="grow">
          <div class="setlabel">${esc(fromName)}</div>
          <div class="meta${simOrigin ? ' simtag' : ''}">${fromTag}</div>
        </div>${simOrigin ? '<button class="pill" id="clearsim">清除</button>' : ''}</div>
        <div class="setrow"><div class="grow">
          <div class="setlabel">目的地：${esc(chosen.name)}</div>
          <div class="meta">${esc(chosen.detail || '')}</div>
        </div><button class="pill" id="cleardest">清除</button></div>
      </div>
        <div id="jslot"></div>
        <div class="empty" id="dloading">計算最近嘅站…</div>`;
      document.getElementById('cleardest').onclick = () => { dest = null; writeDest(); renderDest(); };
      if (!simOrigin && geo) {
        areaName(geo).then(n => {
          const el = document.getElementById('geoarea');
          if (!el) return;
          if (n) el.textContent = n; else el.remove();
        });
      }
      const cs = document.getElementById('clearsim');
      if (cs) cs.onclick = () => { simOrigin = null; writeSimOrigin(); renderDest(); };

      // nearest to the DESTINATION, not to me
      renderJourneys(document.getElementById('jslot'), chosen, simOrigin, originText());

      const cands = GROUPS.map(g => {
        let d = Infinity;
        for (const m of g.members) {
          const st = STOPS[m];
          if (!st[4]) continue;
          d = Math.min(d, dist({ lat: st[4], lon: st[5] }, { lat: chosen.lat, lon: chosen.lon }));
        }
        return [d, g];
      }).filter(([d]) => isFinite(d)).sort((a, b) => a[0] - b[0]).slice(0, 6);
      const rows = [];
      for (const [, g] of cands) {
        const i = g.members.find(m => STOPS[m][4]);
        if (i == null) continue;
        const w = await walkRoute({ lat: STOPS[i][4], lon: STOPS[i][5] }, chosen).catch(() => null);
        rows.push({ g, w, s: STOPS[i] });
      }
      rows.sort((a, b) => (a.w ? a.w.m : 1e9) - (b.w ? b.w.m : 1e9));
      const load = document.getElementById('dloading');
      if (load) load.remove();
      out.insertAdjacentHTML('beforeend', `<div class="sec-title">終點附近嘅站（步行距離）</div><div class="group">${rows.map(({ g, w, s }) => `
        <div class="hit pairhit">
          <button class="t linkish" data-g="${esc(g.key)}">
            <div class="n">${esc(g.name)}${w ? ` <span class="dist">${walkLabel(w)}</span>` : ''}</div>
            <div class="s">${esc(routeSummary(g))}</div>
          </button>
          ${w ? `<a class="mapbtn" href="${gmapWalk({ lat: s[4], lon: s[5] }, chosen)}" target="_blank" rel="noopener">路線</a>` : ''}
        </div>`).join('')}</div>`);
      out.querySelectorAll('[data-g]').forEach(b => b.onclick = () => { location.hash = '#/stop/' + encodeURIComponent(b.dataset.g); });
    };

    const idleSearch = () => {
      if (dest) paintWalk(dest);
      else { out.innerHTML = simBar() + '<div class="empty">打地址，或者用 <b>[地點] 目的地</b> 模擬你喺第二度出發（測試用）。</div>'; wireSim(); }
    };

    let timer2 = null;
    let destSeq = 0;                                   // 只有最新一次輸入可以寫畫面

    const hitsHtml = hits => `<div class="sec-title">地址</div><div class="group">${hits.map((h, i) => `
            <button class="hit" data-d="${i}">
              <span class="t"><div class="n">${esc(h.name)}</div><div class="s">${esc(h.detail || '')}</div></span>
            </button>`).join('')}</div>`;
    const wireHits = hits => {
      wireSim();
      out.querySelectorAll('[data-d]').forEach(b => b.onclick = () => {
        dest = hits[+b.dataset.d]; dest.name = dest.name || dest.detail; writeDest(); paintWalk(dest);
      });
    };
    const offlineNote = '<div class="hint">網上地址搜尋連唔到，以下係巴士站名匹配。</div>'
      + '<div class="retryrow"><button class="pill" id="retry">再試</button></div>';
    const wireRetry = () => {
      const b = document.getElementById('retry');
      if (b) b.onclick = () => q.dispatchEvent(new Event('input'));
    };

    const runDestSearch = immediate => {
      clearTimeout(timer2);
      destSeq++;                                       // 慢咗返嚟嘅舊 request 一律作廢
      const term0 = q.value.trim();
      if (!term0) { idleSearch(); return; }
      const mm = term0.match(/^\[([^\]]+)\]\s*(.*)$/);
      const m = mm;
      const originTerm = mm ? mm[1].trim() : '';
      const term = mm ? mm[2].trim() : term0;
      timer2 = setTimeout(async () => {
        const my = ++destSeq;
        /* /…/ 正則：只搜本地站名（地址 geocoder 唔識正則），直接列站畀你揀 */
        const rq = term ? Rxq.parse(term) : null;
        if (rq && rq.isRe) {
          const err = Rxq.errorOf(rq);
          if (err) {
            out.innerHTML = simBar() + `<div class="empty"><b>正則式有錯</b>${esc(err)}<br>例：<code>/旺角.*站/</code></div>`;
            wireSim(); return;
          }
          const gs = GROUPS.filter(g => g.lat && (Rxq.test(rq, g.name) || Rxq.test(rq, g.nameEn || ''))).slice(0, 10);
          if (!gs.length) {
            out.innerHTML = simBar() + '<div class="empty">冇站名符合呢個正則式。試闊啲嘅寫法，例如 <code>/旺角/</code>。</div>';
            wireSim(); return;
          }
          const hits = gs.map(g => ({ name: g.name, detail: `${CO[g.co]} 站`, lat: g.lat, lon: g.lon, type: 'stop' }));
          out.innerHTML = simBar() + hitsHtml(hits) + '<div class="hint">正則式只搜本地站名（唔會上網搵地址）。</div>';
          wireHits(hits);
          return;
        }
        const own = term ? fromStops(term) : null;
        // 本地站名資料先行：唔等 Photon，網絡死都仲有結果撳
        if (m) out.innerHTML = '<div class="empty">搵模擬位置…</div>';
        else if (own) { out.innerHTML = simBar() + hitsHtml([own]) + '<div class="hint">網上地址搜尋中…</div>'; wireHits([own]); }
        else out.innerHTML = '<div class="empty">搵地址…</div>';
        try {
          if (m) {                                   // "[荔景] 掃管笏" → simulate being at 荔景
            const [oh] = await geocode(originTerm);
            if (my !== destSeq) return;
            if (!oh) { out.innerHTML = simBar() + '<div class="empty">搵唔到模擬位置，試下加地區名。</div>'; wireSim(); return; }
            simOrigin = { name: oh.name, lat: oh.lat, lon: oh.lon };
            writeSimOrigin();
            if (!term) { out.innerHTML = simBar() + '<div class="empty">已設模擬位置，再打目的地。</div>'; wireSim(); return; }
          }
          const hits = await geocode(term);
          if (my !== destSeq) return;
          if (!hits.length) { out.innerHTML = simBar() + '<div class="empty">搵唔到呢個地址，試下加地區名（例：三陂坊 荃灣）。</div>'; wireSim(); return; }
          out.innerHTML = simBar() + hitsHtml(hits) + (hits.offline ? offlineNote : '');
          wireHits(hits); wireRetry();
        } catch {
          if (my !== destSeq) return;
          if (own) { out.innerHTML = simBar() + hitsHtml([own]) + offlineNote; wireHits([own]); }
          else {
            out.innerHTML = simBar() + '<div class="empty"><b>搵地址失敗</b>網絡連唔到；可以打站名（例：樂富邨）或者撳再試。</div>'
              + '<div class="retryrow"><button class="pill" id="retry">再試</button></div>';
          }
          wireRetry();
        }
      }, immediate ? 0 : 600);
    };
    q.oninput = () => runDestSearch(false);
    const dgo = document.getElementById('dgo');
    if (dgo) dgo.onclick = () => runDestSearch(true);

    idleSearch();
  }

  /* ---------- 路線班次（data/schedules.json，TD GTFS 快照） ---------- */
  let SCHED = null;
  const loadSched = Snapshot.createLoader({
    url: './data/schedules.json',
    parse: j => (SCHED = Sched.parse(j || {})),
    fallback: () => (SCHED = Sched.parse({})),
  });
  /** 班次 snapshot：先按「公司|路線號」搵，再用方向揀返啱嘅走線（962 去程早上、回程傍晚） */
  const schedOf = r => {
    const e = SCHED ? Sched.lookup(SCHED, r.co, r.r) : null;
    if (!e) return null;
    const L = labels(r);
    const v = e.d && Sched.forDir(e, L.o, L.d, r.b);
    /* 走線物件本身冇 nv／cir（喺父 entry 度），要帶落去，否則「特別班次／循環線」標籤會消失 */
    const sp = Array.isArray(e.sp) ? e.sp.filter(x => !x.b || x.b === r.b) : [];
    return v ? Object.assign({ nv: e.nv, cir: e.cir, sp }, v) : Object.assign({}, e, { sp: e.sp });
  };

  /** 小巴班次：API 嘅 headway 表 → 「約 X 分鐘一班」；唔喺服務時間就顯示服務時段。 */
  function gmbLine(r) {
    const hw = r.hw || [];
    if (!hw.length) return '';
    const hk = new Date(Date.now() + 8 * 3600 * 1000);       // 資料係香港時間，唔可以用機身時區
    const wd = (hk.getUTCDay() + 6) % 7;                     // 0 = 星期一
    const hm = String(hk.getUTCHours()).padStart(2, '0') + ':' + String(hk.getUTCMinutes()).padStart(2, '0');
    let cur = null, first = '', last = '';
    for (const [mask, st, en, f, fu] of hw) {
      if (String(mask).replace('H', '')[wd] !== '1') continue;
      if (st && (!first || st < first)) first = st;
      if (en && en > last) last = en;
      if ((!st || hm >= st) && (!en || hm <= en)) cur = f || fu || cur;
    }
    if (cur) return '約 ' + cur + ' 分鐘一班';
    if (first) return '服務 ' + first + (last ? '–' + last : ' 起');
    return '';
  }

  /* ---------- 附近（#/toilet，P8）：洗手間 ｜ 持牌食肆 ｜ 泊車 ｜ 加油站 ---------- */
  let nearTab = 'toilet';                              // 'toilet' | 'food' | 'parking' | 'fuel'
  let FOOD_ROWS = null, fqTimer = null;

  const loadFood = Snapshot.createLoader({
    url: './data/restaurants.json',
    parse: raw => (FOOD_ROWS = (window.Food ? Food.parse(raw) : [])),
    fallback: () => (FOOD_ROWS = []),
  });

  const SEG_ORDER = ['toilet', 'food', 'parking', 'fuel'];
  let segPrev = 'toilet';                              // 上一次嘅分頁（用嚟做 rubber 動畫起點）

  const segBar = () => `<div class="tabs rtabs" role="tablist">
      <span class="rthumb" aria-hidden="true"></span>
      <button class="tab${nearTab === 'toilet' ? ' on' : ''}" data-seg="toilet" role="tab" aria-selected="${nearTab === 'toilet'}">洗手間</button>
      <button class="tab${nearTab === 'food' ? ' on' : ''}" data-seg="food" role="tab" aria-selected="${nearTab === 'food'}">食肆</button>
      <button class="tab${nearTab === 'parking' ? ' on' : ''}" data-seg="parking" role="tab" aria-selected="${nearTab === 'parking'}">泊車</button>
      <button class="tab${nearTab === 'fuel' ? ' on' : ''}" data-seg="fuel" role="tab" aria-selected="${nearTab === 'fuel'}">加油站</button>
    </div>`;

  /* Rubber segmented control（React Bits 嘅 rubber-segment 做法，純 CSS/JS 版）：
     1) 先將 thumb 拉長覆蓋「起點 → 終點」兩個 tab（stretch）
     2) 150ms 後收窄到目標，用彈性 easing 做橡筋回彈（squash）
     選中文字同 thumb 位置同步，唔用 transform 以免同 sticky 打架。 */
  function rubberTabs(fromTab) {
    const wrap = document.querySelector('.rtabs');
    if (!wrap) return;
    const thumb = wrap.querySelector('.rthumb');
    const btns = [...wrap.querySelectorAll('.tab')];
    if (!thumb || btns.length < 2) return;
    const idx = Math.max(0, SEG_ORDER.indexOf(nearTab));
    const from = Math.max(0, SEG_ORDER.indexOf(fromTab || nearTab));
    const rel = el => {
      const t = wrap.getBoundingClientRect(), r = el.getBoundingClientRect();
      return { l: r.left - t.left, r: r.right - t.left };
    };
    const S = btns.map(rel);
    if (!S[idx] || S[idx].r - S[idx].l < 1) return;      // 未 layout 好就唔動
    const a = S[from], b = S[idx];
    const L = Math.min(a.l, b.l), R = Math.max(a.r, b.r);
    const put = (x0, x1) => { thumb.style.left = x0 + 'px'; thumb.style.width = Math.max(0, x1 - x0) + 'px'; };

    /* 先寫死最終位置（任何情況都唔會錯位），再手動 tween 一段「拉長 → 彈返」。
       用 setTimeout 驅動而唔用 rAF／WAAPI：背景 tab 同某啲 webview 會凍結動畫時鐘，
       但 timer 照跑，所以唔會卡喺半途。 */
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    thumb.style.transition = 'none';
    if (from === idx || reduce) { put(b.l, b.r); return; }
    const F = 24;                                        // 24 格 × 16ms ≈ 380ms（唔靠時鐘，凍結環境都行完）
    const easeOut = t => 1 - Math.pow(1 - t, 3);
    const easeBack = t => { const c1 = 1.16, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); };
    const aW = a.r - a.l, uW = R - L, bW = b.r - b.l;
    let f = 0;
    setTimeout(() => put(b.l, b.r), 900);                 // 保險：timer 被 throttle 都一定停喺終點
    const step = () => {
      f += 1;
      const p = Math.min(1, f / F);
      let l, w;
      if (p < 0.42) {
        const t = easeOut(p / 0.42);
        l = a.l + (L - a.l) * t;
        w = aW + (uW - aW) * t;
      } else {
        const t = easeBack((p - 0.42) / 0.58);
        l = L + (b.l - L) * t;
        w = uW + (bW - uW) * t;
      }
      put(l, l + w);
      if (f < F) setTimeout(step, 16); else put(b.l, b.r);
    };
    step();

    if (!rubberTabs._bound) {
      rubberTabs._bound = true;
      window.addEventListener('resize', () => {
        const w = document.querySelector('.rtabs');
        if (!w) return;
        const th = w.querySelector('.rthumb');
        const el = w.querySelectorAll('.tab')[Math.max(0, SEG_ORDER.indexOf(nearTab))];
        if (!th || !el) return;
        const g = rel(el);
        th.style.transition = 'none';
        th.style.left = g.l + 'px';
        th.style.width = (g.r - g.l) + 'px';
      }, { passive: true });
    }
  }

  async function renderToilets() {
    clearInterval(parkTimer); parkTimer = null;       // 離開泊車頁就唔好再 poll
    const here = geo || simOrigin;          // 真 GPS 優先，模擬位置只係後備（否則會靜靜地用錯位置）
    const simTag = (!geo && simOrigin) ? ' <span class="simtag">模擬位置</span>' : '';
    $view.innerHTML = `<div class="backline"><button id="back">‹ 返回</button><span class="t">附近</span></div>
      ${segBar()}
      <div id="nearbody"><div class="empty">載入中…</div></div>`;
    document.getElementById('back').onclick = () => (history.length > 1 ? history.back() : (location.hash = '#/saved'));
    $view.querySelectorAll('[data-seg]').forEach(b => b.onclick = () => {
      if (nearTab === b.dataset.seg) return;
      nearTab = b.dataset.seg;
      renderToilets();
    });
    rubberTabs(segPrev);
    segPrev = nearTab;
    const body = document.getElementById('nearbody');
    if (nearTab === 'food') return renderFood(body, here, simTag);
    if (nearTab === 'parking') return renderParking(body, here, simTag);
    if (nearTab === 'fuel') return renderFuel(body, here, simTag);
    return renderToiletList(body, here, simTag);
  }

  async function renderToiletList(box, here, simTag) {
    box.innerHTML = `<div class="card"><div class="setrow"><div class="grow">
        <div class="setlabel">${here ? '附近洗手間（按步行距離）' : '全港洗手間'}</div>
        <div class="meta">食環署公廁 + 港鐵站洗手間${simTag} · 手動更新資料</div>
      </div></div></div>
      ${here ? '' : '<div class="empty">未定位 —— 開定位或者用 ?geo=lat,lon 先可以按距離排。</div>'}
      <div id="tlist"><div class="empty">載入中…</div></div>`;

    const rows = await loadToilets();
    const listBox = document.getElementById('tlist');
    if (!rows.length) { listBox.innerHTML = '<div class="empty">載入唔到洗手間資料（離線未快取？）</div>'; return; }

    const all = rows.map(([name, addr, lat, lon, hours, kind]) => {
      const m = here ? dist(here, { lat, lon }) : null;
      return { name, addr, lat, lon, hours, kind, m };
    }).sort((a, b) => (a.m ?? 0) - (b.m ?? 0) || a.name.localeCompare(b.name));

    let list = here ? all.filter(t => t.m <= 2000).slice(0, 40) : all.slice(0, 40);
    let note = '';
    if (here && list.length < 5) {                       // fallback：附近太少就出最近 10 個
      list = all.slice(0, 10);
      note = '<div class="meta note-pad">2 公里內少於 5 個，以下係最近嘅 10 個</div>';
    }
    if (!list.length) { listBox.innerHTML = '<div class="empty">搵唔到洗手間資料。</div>'; return; }

    if (here) {                                          // 真實步行路徑（最多 12 條，4.5 秒上限）
      listBox.innerHTML = '<div class="empty">計步行路線…</div>';
      const head = list.slice(0, 12);
      await Promise.race([
        mapLimit(head, 4, async t => {
          const w = await walkRoute(here, { lat: t.lat, lon: t.lon });
          if (w && w.m > 0) { t.m = w.m; t.s = w.s; }
        }),
        new Promise(r => setTimeout(r, 4500)),
      ]);
      list.sort((a, b) => (a.m ?? 0) - (b.m ?? 0) || a.name.localeCompare(b.name));
    }

    listBox.innerHTML = note + `<div class="group">${list.map(t => {
      let addr = t.addr || '';
      if (t.kind === 'MTR') {
        addr = addr.replace(/^站內洗手間[:：]\s*/, '').replace(/^Station Concourse\s*/i, '')
          .replace(/\s*\((Paid|Unpaid) Area\)\s*$/i, '').trim() || '站內';
      }
      const paid = /paid area/i.test(t.addr || '');
      const sub = esc(addr)
        + (paid ? ' · <b class="paidtag">收費區</b>' : (/unpaid area/i.test(t.addr || '') ? ' · <b class="paidtag free">非收費區</b>' : ''))
        + (t.hours ? ' · ' + esc(t.hours) : '');
      return `
      <div class="hit pairhit">
        <button class="t linkish" data-lat="${t.lat}" data-lon="${t.lon}">
          <div class="n">${t.kind === 'MTR' ? '🚇 ' : ''}${esc(t.name)}${t.m != null ? ` <span class="dist">${walkLabel({ m: t.m, s: t.s || 0 })}</span>` : ''}</div>
          <div class="s">${sub}</div>
        </button>
        <a class="mapbtn" href="https://www.google.com/maps/dir/?api=1&destination=${t.lat},${t.lon}&travelmode=walking" target="_blank" rel="noopener">路線</a>
      </div>`;
    }).join('')}</div>`;
    listBox.querySelectorAll('[data-lat]').forEach(btn => btn.onclick = () => {
      window.open(`https://www.google.com/maps/search/?api=1&query=${btn.dataset.lat},${btn.dataset.lon}`, '_blank', 'noopener');
    });
  }

  /* 持牌食肆：本機 snapshot（data/restaurants.json，食環署牌照資料）*/
  async function renderFood(box, here, simTag) {
    box.innerHTML = `<div class="card"><div class="setrow"><div class="grow">
        <div class="setlabel">${here ? '附近持牌食肆' : '全港持牌食肆'}</div>
        <div class="meta">食環署食肆牌照${simTag} · 手動更新資料</div>
      </div></div></div>
      <div class="searchbox"><input id="fq" type="search" aria-label="店名或地址搜尋" placeholder="店名或地址（例：麥當勞 荃灣）｜/…/ 正則式" autocapitalize="off" autocomplete="off" enterkeyhint="search"></div>
      <div id="flist"><div class="empty">載入牌照資料…</div></div>`;

    const rows = await loadFood();
    const listBox = document.getElementById('flist');
    if (!rows.length) { listBox.innerHTML = '<div class="empty">載入唔到食肆資料（離線未快取？）</div>'; return; }
    const q = document.getElementById('fq');
    let seq = 0;

    const paint = async term => {
      const my = ++seq;
      const fq = Rxq.parse(term);
      if (fq.isRe && fq.error) {
        listBox.innerHTML = `<div class="empty"><b>正則式有錯</b>${esc(fq.error)}<br>例：<code>/茶餐廳/</code>、<code>/^Mc/i</code></div>`;
        return;
      }
      const pool = fq.isRe
        ? rows.filter(t => Rxq.test(fq, t.name) || Rxq.test(fq, t.en || '') || Rxq.test(fq, t.addr || ''))
        : Food.search(rows, term);
      const hits = Food.rank(pool, here);
      const cap = term ? 60 : 40;
      const shown = hits.slice(0, cap);
      if (!shown.length) {
        listBox.innerHTML = `<div class="empty">搵唔到「${esc(term)}」嘅持牌食肆。<br>試短啲嘅名（例：茶餐廳、McDonald）。</div>`;
        return;
      }
      if (here) {                                        // 頭 12 間計真步行距離（同洗手間一致）
        listBox.innerHTML = '<div class="empty">計步行路線…</div>';
        await Promise.race([
          mapLimit(shown.slice(0, 12), 4, async t => {
            const w = await walkRoute(here, { lat: t.lat, lon: t.lon });
            if (w && w.m > 0) { t.m = w.m; t.s = w.s; }
          }),
          new Promise(r => setTimeout(r, 4500)),
        ]);
        if (my !== seq) return;
        shown.sort((a, b) => (a.m ?? 0) - (b.m ?? 0) || a.name.localeCompare(b.name));
      }
      const note = term
        ? `搵到 ${hits.length} 間${hits.length > cap ? `，顯示最近 ${cap} 間` : ''}`
        : `最近 ${shown.length} 間`;
      listBox.innerHTML = `<div class="sec-title">${note}</div>`
        + `<div class="group">${shown.map(t => `
        <div class="hit pairhit">
          <button class="t linkish" data-lat="${t.lat}" data-lon="${t.lon}">
            <div class="n">${esc(t.name)}${t.m != null ? ` <span class="dist">${here ? walkLabel({ m: t.m, s: t.s || 0 }) : Food.fmtDist(t.m)}</span>` : ''}</div>
            <div class="s fsub"><span class="ftag">${esc(Food.typeLabel(t.type) || '持牌')}</span>${Food.tagLabels(t.tags).map(x => `<span class="ftag soft">${esc(x)}</span>`).join('')}${esc(t.addr)}</div>
          </button>
          <a class="mapbtn" href="https://www.google.com/maps/dir/?api=1&destination=${t.lat},${t.lon}&travelmode=walking" target="_blank" rel="noopener">路線</a>
        </div>`).join('')}</div>`
        + `<div class="hint">全港 ${rows.length.toLocaleString('en-US')} 間 · 資料：食環署食肆牌照（每日更新，app 用快照）· 牌照不代表食物質素</div>`;
      listBox.querySelectorAll('[data-lat]').forEach(btn => btn.onclick = () => {
        window.open(`https://www.google.com/maps/search/?api=1&query=${btn.dataset.lat},${btn.dataset.lon}`, '_blank', 'noopener');
      });
    };

    q.oninput = () => { clearTimeout(fqTimer); fqTimer = setTimeout(() => paint(q.value), 300); };
    await paint('');
  }

  /* 泊車：本機 snapshot（data/carparks.json）+ 運輸署實時空位 feed（api.data.gov.hk，CORS *）*/
  const PARK_VAC_URL = 'https://api.data.gov.hk/v1/carpark-info-vacancy?data=vacancy&lang=zh_TW';
  const PARK_VEHS = [['privateCar', '私家車'], ['motorCycle', '電單車'], ['LGV', '輕型貨車']];
  const PARK_VAC_KEY = 'buseta.parkvac.v1';
  let PARK_ROWS = null, parkTimer = null, parkVeh = 'privateCar';
  let parkVac = null, parkVacAt = 0, parkVacErr = false, parkWalks = null;

  const loadParks = Snapshot.createLoader({
    url: './data/carparks.json',
    parse: raw => (PARK_ROWS = (window.Parking ? Parking.parse(raw) : [])),
    fallback: () => (PARK_ROWS = []),
  });

  /** 實時空位：60 秒 cache，失敗就沿用上次（離線時用 localStorage 最後一份）。 */
  async function fetchVacancy(force) {
    if (!force && parkVac && Date.now() - parkVacAt < 45000) return parkVac;
    try {
      const d = await getJson(PARK_VAC_URL, 7000);
      parkVac = Parking.index((d && d.results) || []);
      parkVacAt = Date.now();
      parkVacErr = false;
      try { localStorage.setItem(PARK_VAC_KEY, JSON.stringify({ at: parkVacAt, d: parkVac })); } catch { /* quota */ }
    } catch {
      parkVacErr = true;
      if (!parkVac) {
        try {
          const c = JSON.parse(localStorage.getItem(PARK_VAC_KEY) || 'null');
          if (c && c.at && c.d) { parkVac = c.d; parkVacAt = c.at; }
        } catch { /* ignore */ }
      }
    }
    return parkVac;
  }

  const vacClass = { ok: 'vok', open: 'vok', full: 'vfull', closed: 'voff', unknown: 'vd', none: 'vd' };

  /** 空位徽章：A=實際數目、B=只有「有／滿」、C=關閉、-1=營運商未提供 */
  function parkBadge(p) {
    const rec = parkVac && parkVac[p.id];
    const v = Parking.vacancy(rec ? rec[parkVeh] : null, parkVeh === 'privateCar' ? p.spaces : null);
    const unit = v.state === 'ok' ? (v.total ? `<span class="vtot">/${v.total}</span>` : '<span class="vtot"> 位</span>') : '';
    const age = Parking.ageLabel(Parking.ageMin(v.at, Date.now()));
    const tip = [v.state === 'ok' ? v.n + ' 個空位' : Parking.vacLabel(v), age].filter(Boolean).join(' · ');
    return { v, html: `<span class="vb ${vacClass[v.state] || 'vd'}"${tip ? ` title="${esc(tip)}" aria-label="${esc(tip)}"` : ''}>${esc(Parking.vacLabel(v))}${unit}</span>` };
  }

  const parkClock = at => {
    if (!at) return '';
    const d = new Date(at);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  /** 第二行：步行時間 · 限高 · 時租 · 設施；營運商原文收費另開第三行 */
  function parkMeta(p, here) {
    const bits = [];
    if (here && p.m != null) bits.push(walkLabel({ m: p.m, s: p.s || 0 }));
    if (p.h) bits.push(`限高 ${p.h} 米`);
    if (p.price) bits.push(`時租 $${p.price}`);
    const fac = Parking.facLabels(p.fac);
    if (fac.length) bits.push(fac.join(' · '));
    return esc(bits.join(' · '));
  }
  const parkFee = p => (!p.price && p.fee ? (p.fee.length > 52 ? p.fee.slice(0, 52) + '…' : p.fee) : '');

  async function renderParking(box, here, simTag) {
    /* 子分類（車種）放喺「泊車」分頁裏面，唔好再浮喺卡片外面 */
    const vehBar = () => `<div class="subtabs">${PARK_VEHS.map(([k, l]) =>
      `<button class="subtab${parkVeh === k ? ' on' : ''}" data-veh="${k}">${l}</button>`).join('')}</div>`;
    box.innerHTML = `<div class="card"><div class="setrow"><div class="grow">
        <div class="setlabel">${here ? '附近' : '全港'}${Parking.VEH[parkVeh]}停車場${here ? '（按步行距離）' : ''}</div>
        <div class="meta">運輸署開放數據 · 空位每分鐘更新${simTag}</div>
      </div></div>
      ${vehBar()}
      </div>
      <div id="plist"><div class="empty">載入停車場資料…</div></div>`;
    box.querySelectorAll('[data-veh]').forEach(b => b.onclick = () => { parkVeh = b.dataset.veh; renderToilets(); });

    const rows = await loadParks();
    const listBox = document.getElementById('plist');
    if (!listBox) return;
    if (!rows.length) { listBox.innerHTML = '<div class="empty">載入唔到停車場資料（離線未快取？）</div>'; return; }
    await fetchVacancy(false);
    if (!parkWalks) parkWalks = new Map();

    /** 呢種車有冇實時空位資料 —— 冇就唔應該出現在呢個 filter */
    const hasVeh = p => {
      if (!parkVac) return true;                       // 未拿到 feed：全部照列，只標「冇資料」
      const rec = parkVac[p.id];
      return !!(rec && Array.isArray(rec[parkVeh]) && rec[parkVeh].length);
    };

    let shown = [], seq = 0;

    const paint = async () => {
      const my = ++seq;
      const all = Parking.rank(rows, here).filter(hasVeh);
      const total = all.length;
      let list = here ? all.filter(p => p.m <= 1200).slice(0, 40) : all.slice(0, 40);
      const fallback = here && list.length < 3;
      if (!list.length) list = all.slice(0, 10);
      if (!list.length) {
        listBox.innerHTML = `<div class="empty">${here ? '附近 1.2 公里內冇${Parking.VEH[parkVeh]}停車場。' : '搵唔到停車場資料。'}</div>`;
        return;
      }
      list = list.map(p => ({ ...p }));

      if (here) {                                        // 頭 10 個計真步行距離（同洗手間／食肆一致）
        listBox.innerHTML = '<div class="empty">計步行路線…</div>';
        await Promise.race([
          mapLimit(list.slice(0, 10), 4, async p => {
            const w = parkWalks.get(p.id) || await walkRoute(here, { lat: p.lat, lon: p.lon });
            if (w && w.m > 0) { p.m = w.m; p.s = w.s; parkWalks.set(p.id, w); }
          }),
          new Promise(r => setTimeout(r, 4500)),
        ]);
        if (my !== seq) return;
        list.sort((a, b) => (a.m ?? Infinity) - (b.m ?? Infinity));
      }
      shown = list;

      const note = fallback
        ? `1.2 公里內少過 3 個${Parking.VEH[parkVeh]}停車場，以下係最近 ${list.length} 個`
        : (here ? `最近 ${list.length} 個${Parking.VEH[parkVeh]}停車場` : `全港 ${list.length} 個${Parking.VEH[parkVeh]}停車場`);
      const offline = parkVacErr && !parkVac
        ? '<div class="notice">連唔到實時空位 —— 以下只有停車場位置。</div>'
        : '';
      listBox.innerHTML = offline + `<div class="sec-title">${note}</div>`
        + `<div class="group">${list.map(p => `
        <div class="hit pairhit">
          <button class="t linkish" data-lat="${p.lat}" data-lon="${p.lon}">
            <div class="n">${esc(p.name)}</div>
            <div class="s">${parkMeta(p, here)}</div>
            ${parkFee(p) ? `<div class="s pfee" title="${esc(p.fee)}">${esc(parkFee(p))}</div>` : ''}
          </button>
          <span class="vbwrap" data-pid="${esc(p.id)}">${parkBadge(p).html}</span>
          <a class="mapbtn" href="https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lon}&travelmode=driving" target="_blank" rel="noopener">駕車</a>
        </div>`).join('')}</div>`
        + `<div class="hint" id="pfoot">${parkVac
          ? `空位資料：${esc(parkClock(parkVacAt))} 由運輸署／數字政策辦公室開放數據取得${parkVacErr ? '（連唔到更新，顯示上次結果）' : ''}`
          : '空位資料暫時攞唔到'} · 全港 ${total.toLocaleString('en-US')} 個${Parking.VEH[parkVeh]}停車場有實時資料 · 位置資料手動更新</div>`;
      listBox.querySelectorAll('[data-lat]').forEach(btn => btn.onclick = () => {
        window.open(`https://www.google.com/maps/search/?api=1&query=${btn.dataset.lat},${btn.dataset.lon}`, '_blank', 'noopener');
      });
    };

    await paint();

    // 每分鐘更新徽章（唔重繪整個列表，保留 scroll 位同算好嘅步行距離）
    clearInterval(parkTimer);
    parkTimer = setInterval(async () => {
      if (nearTab !== 'parking' || document.hidden || !document.getElementById('plist')) {
        clearInterval(parkTimer); parkTimer = null; return;
      }
      const before = parkVacAt;
      await fetchVacancy(true);
      if (parkVacAt === before) return;
      listBox.querySelectorAll('.vbwrap').forEach(w => {
        const p = shown.find(x => x.id === w.dataset.pid);
        if (p) w.innerHTML = parkBadge(p).html;
      });
      const foot = document.getElementById('pfoot');
      if (foot) foot.innerHTML = `空位資料：${esc(parkClock(parkVacAt))} 由運輸署／數字政策辦公室開放數據取得${parkVacErr ? '（連唔到更新，顯示上次結果）' : ''} · 位置資料手動更新`;
    }, 60000);
  }

  /* 加油站：本機 snapshot（data/fuel.json，消費者委員會「油價資訊通」油站資料）*/
  let FUEL_ROWS = null, fuelMode = 'all';

  const loadFuel = Snapshot.createLoader({
    url: './data/fuel.json',
    parse: raw => (FUEL_ROWS = (window.Fuel ? Fuel.parse(raw) : [])),
    fallback: () => (FUEL_ROWS = []),
  });

  async function renderFuel(box, here, simTag) {
    /* 油種子分類（同泊車車種一樣）放喺卡片裏面 */
    const fuelBar = () => `<div class="subtabs">${Fuel.FILTERS.map(([k, l]) =>
      `<button class="subtab${fuelMode === k ? ' on' : ''}" data-fuel="${k}">${l}</button>`).join('')}</div>`;
    box.innerHTML = `<div class="card"><div class="setrow"><div class="grow">
        <div class="setlabel">${here ? '附近' : '全港'}加油站${here ? '（按直線距離）' : ''}</div>
        <div class="meta">消費者委員會油價資訊通${simTag} · 手動更新資料</div>
      </div></div>
      ${fuelBar()}
      </div>
      <div id="glist"><div class="empty">載入加油站資料…</div></div>`;
    box.querySelectorAll('[data-fuel]').forEach(b => b.onclick = () => { fuelMode = b.dataset.fuel; renderToilets(); });

    const rows = await loadFuel();
    const listBox = document.getElementById('glist');
    if (!listBox) return;
    if (!rows.length) { listBox.innerHTML = '<div class="empty">載入唔到加油站資料（離線未快取？）</div>'; return; }

    const cur = Fuel.FILTERS.find(([k]) => k === fuelMode) || ['all', '全部'];
    const fname = fuelMode === 'all' ? '' : cur[1];
    const all = Fuel.rank(Fuel.filter(rows, fuelMode), here);
    if (!all.length) { listBox.innerHTML = `<div class="empty">搵唔到${fname}加油站資料。</div>`; return; }

    let list = here ? all.filter(r => r.m <= 3000).slice(0, 20) : all.slice(0, 20);
    const fallback = here && list.length < 3;
    if (fallback) list = all.slice(0, 10);

    const petrol = rows.filter(r => r.fuels.includes('g')).length;
    const lpg = rows.filter(r => r.fuels.includes('l')).length;
    const note = fallback
      ? `3 公里內少過 3 個${fname}加油站，以下係最近 ${list.length} 個`
      : (here ? `最近 ${list.length} 個${fname}加油站`
              : `全港 ${all.length} 個${fname}加油站${all.length > list.length ? `（只列前 ${list.length} 個）` : ''}`);
    listBox.innerHTML = `<div class="sec-title">${note}</div>`
      + `<div class="group">${list.map(r => `
      <div class="hit pairhit">
        <button class="t linkish" data-lat="${r.lat}" data-lon="${r.lon}">
          <div class="n">${esc(r.name)}${r.m != null ? ` <span class="dist">${Fuel.fmtDist(r.m)}</span>` : ''}</div>
          <div class="s fsub">${r.co ? `<span class="ftag">${esc(r.co)}</span>` : ''}${Fuel.fuelLabels(r.fuels).map(x => `<span class="ftag soft">${esc(x)}</span>`).join('')}${r.hours ? `<span class="ftag soft">${esc(r.hours)}</span>` : ''}${esc(r.addr)}</div>
        </button>
        <a class="mapbtn" href="https://www.google.com/maps/dir/?api=1&destination=${r.lat},${r.lon}&travelmode=driving" target="_blank" rel="noopener">駕車</a>
      </div>`).join('')}</div>`
      + `<div class="hint">全港 ${rows.length} 個站（${petrol} 個有汽油、${lpg} 個有石油氣）· 資料：消費者委員會「油價資訊通」（手動快照）· 距離為直線</div>`;
    listBox.querySelectorAll('[data-lat]').forEach(btn => btn.onclick = () => {
      window.open(`https://www.google.com/maps/search/?api=1&query=${btn.dataset.lat},${btn.dataset.lon}`, '_blank', 'noopener');
    });
  }

  /* ---------- search ---------- */
  const HIST_KEY = 'buseta.hist.v1';
  const readHist = () => { try { return JSON.parse(localStorage.getItem(HIST_KEY) || '[]'); } catch { return []; } };
  function pushHist(term) {
    const t = (term || '').trim();
    if (t.length < 1) return;
    const h = readHist().filter(x => x !== t);
    h.unshift(t);
    try { localStorage.setItem(HIST_KEY, JSON.stringify(h.slice(0, 8))); } catch { /* ignore */ }
  }
  function dropHist(term) {
    try { localStorage.setItem(HIST_KEY, JSON.stringify(readHist().filter(x => x !== term))); } catch { /* ignore */ }
  }
  function renderHist() {
    const box = document.getElementById('hist');
    if (!box) return;
    const h = readHist();
    if (!h.length) { box.hidden = true; box.replaceChildren(); return; }
    box.hidden = false;
    box.innerHTML = h.map(t => `<span class="hchip"><button class="hgo" data-h="${esc(t)}">${esc(t)}</button><button class="hx" data-x="${esc(t)}" aria-label="刪除">×</button></span>`).join('');
    box.querySelectorAll('.hgo').forEach(b => b.onclick = () => {
      const q = document.getElementById('q');
      q.value = b.dataset.h;
      runSearch(b.dataset.h);
      q.focus();
    });
    box.querySelectorAll('.hx').forEach(b => b.onclick = e => {
      e.stopPropagation();
      dropHist(b.dataset.x);
      renderHist();
    });
  }

  function renderSearch() {
    $view.innerHTML = `
      <div class="searchbox">
        <input id="q" type="search" aria-label="路線號、站名或兩地搜尋" placeholder="路線號 / 站名 / 兩地（例：屯門 美孚）｜/…/ 正則式" autocapitalize="characters" autocomplete="off" enterkeyhint="search">
        <button class="pill" id="go">搜尋</button>
      </div>
      <div class="hist" id="hist" hidden></div>
      <div id="results"></div>`;
    const q = document.getElementById('q');
    q.oninput = () => runSearch(q.value.trim());
    const doSearch = () => {
      const v = q.value.trim();
      if (v) { pushHist(v); renderHist(); }
      runSearch(v);
      q.blur();
    };
    /* IME：中文輸入法組字中嘅 Enter 係「揀字」，唔係送出搜尋。冇 isComposing 檢查就會喺
       打「旺角」未揀字就跳去搜尋，而且 q.blur() 會斬斷組字（keyCode 229 係舊 Android WebView）。 */
    q.onkeydown = e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); doSearch(); }
    };
    document.getElementById('go').onclick = doSearch;
    renderHist();
    runSearch('');
    setTimeout(() => q.focus(), 60);
  }

  /** Routes whose stop list contains every token (e.g. 屯門 + 美孚). */
  /* sets[k] ＝ 第 k 個關鍵字嘅站集合（已包含地名展開）；strictSets[k] ＝ 只靠站名命中嗰啲。
     loose ＝ 有幾個關鍵字係「靠地名範圍」而唔係站名直接命中（細＝越貼題）。 */
  function routesTouching(sets, strictSets) {
    const hits = [];
    for (const r of ROUTES) {
      /* 每邊攞全部命中站序，再由頭揀第一個 ≥ 上一個嘅，組成非遞減序列。
         只攞第一個命中會誤剔：目的地集合有個早站、但上車站之後仲有另一個落車站嗰陣，
         pos 倒轉就當反方向剔走（離線 probe：約 3.3% 有序站對中招）。 */
      const allHits = [];
      let ok = true;
      for (let k = 0; k < sets.length; k++) {
        const arr = [];
        for (let n = 0; n < r.p.length; n++) if (sets[k].has(r.p[n])) arr.push(n);
        if (!arr.length) { ok = false; break; }
        allHits.push(arr);
      }
      if (!ok) continue;
      let pos = [];
      let prev = -1, loose = 0;
      for (let k = 0; k < sets.length; k++) {
        const pick = allHits[k].find(n => n >= prev);
        if (pick == null) {   // 冇非遞減配對（循環線繞圈嗰種）：退返第一個命中嗰對，交 downstream 判循環線例外
          pos = allHits.map(a => a[0]);
          loose = allHits.reduce((acc, a, kk) => acc + ((strictSets && strictSets[kk] && !strictSets[kk].has(r.p[a[0]])) ? 1 : 0), 0);
          break;
        }
        pos.push(pick); prev = pick;
        if (strictSets && strictSets[k] && !strictSets[k].has(r.p[pick])) loose += 1;
      }
      if (ok) hits.push({ r, pos, loose });
    }
    // 站名直接命中排先，然後先睇車站序／距離
    hits.sort((a, b) => {
      const aAsc = a.pos.every((v, i) => i === 0 || v > a.pos[i - 1]) ? 0 : 1;
      const bAsc = b.pos.every((v, i) => i === 0 || v > b.pos[i - 1]) ? 0 : 1;
      const da = stopDistM(a.r.p[a.pos[0]]), db = stopDistM(b.r.p[b.pos[0]]);
      return (a.loose - b.loose)
        || aAsc - bAsc
        || (da == null ? Infinity : da) - (db == null ? Infinity : db)
        || a.r.r.localeCompare(b.r.r, 'en', { numeric: true })
        || a.r.co.localeCompare(b.r.co);
    });
    return hits;
  }
  /* 同一個 row 用喺所有「路線」結果（單字詞搜尋、兩地搜尋都一樣）：
     公司 chip + 路線號 + 起→終 + tag + 班次 + ★，額外資訊用 opts.extra 塞一行。 */
  function routeRowHtml(r, opts) {
    const o = opts || {};
    const e = schedOf(r), day = Sched.dayType();
    const line = r.co === 'G' ? gmbLine(r) : schedText(e, day);
    const chips = kindTag2(r) + schedTagsOf(r, day).map(x => `<span class="stag${x === '今日唔服務' ? ' off' : ''}">${esc(x)}</span>`).join('');

    /* Template B（v143）：共同資料（路線、tag、班次）先出，上車站放最底一行，
       站名靠左、距離＋步行時間靠右對齊（tabular），同兩地搜尋嘅上車／落車 block 一致。 */
    const stop = o.extra ? null : (() => {
      if (o.stopName) return { name: o.stopName, m: o.stopDist, role: o.role || '上車', g: o.g || null };
      const n = nearestOnRoute(r);
      return n ? { name: n.name, m: n.d, role: '上車', g: GROUP_BY_KEY.get(n.key) } : null;
    })();
    const walk = stop && stop.m != null && stop.m <= 1500 ? walkEst(stop.m) : null;
    const stopRow = o.extra || (stop
      ? `<div class="marks"><div class="mk brow">
          <span class="mkrole">${stop.role}</span>
          <span class="bname" title="${esc(stop.name)}">${esc(stop.name)}${stop.g ? dirTag(stop.g) : ''}</span>
          <span class="bnum">${stop.m != null ? `<span class="bmet">${fmtDist(stop.m)}</span>` : ''}${walk ? `<span class="bsep"> · </span><span class="bunit">${walk} 分鐘</span>` : ''}</span>
        </div></div>`
      : '');

    return `<div class="hit pairhit rrow">
      <span class="co ${COC[r.co]}">${CO[r.co]}</span>
      <button class="t linkish" data-route="${esc(r.k)}" data-near="${esc(o.nearKey || '')}" data-hl="${esc(r.r + '|' + r.b)}">
        <div class="n"><b>${esc(r.r)}</b>　${esc(labels(r).o)} → ${esc(labels(r).d)}</div>
        ${chips || !stopRow ? `<div class="s">${chips}${chips && !stopRow ? '<span class="gapw"></span>' : ''}${!stopRow ? r.p.length + ' 個站' : ''}</div>` : ''}
        ${line ? `<div class="s sched" title="${esc(line + (Sched.spread(e, day) ? ' · 全日 ' + Sched.spread(e, day) : ''))}">${esc(line)}</div>` : ''}
        ${stopRow}
      </button>
      <button class="star ${isRouteSaved(r.k) ? 'on' : ''}" data-rstar="${esc(r.k)}" aria-label="${isRouteSaved(r.k) ? '移除路線' : '收藏路線'}">★</button>
    </div>`;
  }

  function wireRouteStars(box) {
    box.querySelectorAll('[data-rstar]').forEach(b => b.onclick = ev => {
      ev.stopPropagation();
      toggleRoute(b.dataset.rstar);
      b.classList.toggle('on', isRouteSaved(b.dataset.rstar));
      b.setAttribute('aria-label', isRouteSaved(b.dataset.rstar) ? '移除路線' : '收藏路線');
    });
  }

  function renderPairSearch(box, tokens) {
    const bad = tokens.map(tk => Rxq.errorOf(Rxq.parse(tk))).find(Boolean);
    if (bad) {
      box.innerHTML = `<div class="empty"><b>正則式有錯</b>${esc(bad)}<br>例：<code>/^9\\d{2}$/</code>、<code>/旺角.*街/i</code></div>`;
      return;
    }
    /* 文字 → 原本嘅地名層（站名 ∪ 方圓）；/…/ → 直接喺站名試正則（唔做地名範圍） */
    const res = tokens.map(tk => {
      const q = Rxq.parse(tk);
      if (!q.isRe) {
        return Place.resolve(PLACES, tk, {
          names: STOP_NAMES, pts: STOP_PTS, radius: prefs.placeM, on: prefs.placeOn !== false,
        });
      }
      const set = new Set();
      if (!q.error) STOPS.forEach((s, i) => { if (Rxq.test(q, s[2] || '') || Rxq.test(q, s[3] || '')) set.add(i); });
      return { place: null, r: prefs.placeM, strict: set, geo: new Set(), set };
    });
    const hits = routesTouching(res.map(r => r.set), res.map(r => r.strict));
    const seen = new Set();
    const list = [];
    for (const h of hits) {
      const k = h.r.co + '|' + h.r.r + '|' + h.r.b;
      if (seen.has(k)) continue;              // 同線同方向，唔好重複
      // 站序一定要跟輸入次序（非遞減）；否則係「反方向」配對（上車站喺落車站之後），
      // 坐唔到。循環線例外：繞一圈係合理。
      const e = schedOf(h.r);
      const circ = !!(e && e.cir);
      const mono = h.pos.every((v, i) => i === 0 || v >= h.pos[i - 1]);
      if (!mono && !circ) continue;
      seen.add(k);
      list.push(h);
      if (list.length === 40) break;          // 同單字詞搜尋一樣上限
    }

    /* 車站：每個地名各自一段（最多 6 個，按距離）。分開列出係因為「乜都搵唔到」通常
       只係另一邊嘅站被距離排到好後，唔代表冇站。 */
    const stopGroups = tokens.map((tk, ti) => {
      const q = Rxq.parse(tk);
      const set = res[ti] ? res[ti].set : null;
      const gk = new Set();                          // 地名展開到嘅站 → 佢哋所屬 group
      if (set) for (const i of set) { const g = STOP_GROUP[i]; if (g) gk.add(g.key); }
      const gs = GROUPS.filter(g =>
        Rxq.test(q, g.name) || Rxq.test(q, g.nameEn || '') || gk.has(g.key));
      gs.sort((a, b) => {
        const da = groupDist(a), db = groupDist(b);
        if (da != null && db != null) return da - db;
        return a.name.length - b.name.length;
      });
      return gs.slice(0, 6);
    });

    const stopRow = g => {
      const d = groupDist(g);
      return `<button class="hit stophit" data-g="${esc(g.key)}">
          <span class="co ${COC[g.co]}">${CO[g.co]}</span>
          <span class="t"><div class="n">${esc(g.name)}${dirTag(g)}</div><div class="s">${esc(routeSummary(g))}</div></span>
          ${d != null ? `<span class="d">${fmtDist(d)}</span>` : ''}
        </button>`;
    };

    const routeHtml = list.length
      ? `<div class="sec-title">路線 <span class="sechint">同時途經 ${list.length} 條</span></div>
      <div class="group">${list.map(h => {
        const r = h.r;
        /* 每個「獨特車站」一行：多個關鍵字命中同一個站就合併（打「k11 musea」唔會出兩次），
           角色由輸入次序決定（第一個＝上車、最後一個＝落車），顯示時跟返行車站序。 */
        const stopMap = new Map();               // stop index → role
        h.pos.forEach((n, i) => {
          const role = i === 0 ? '上車' : i === tokens.length - 1 ? '落車' : '途經';
          const cur = stopMap.get(n);
          if (!cur) stopMap.set(n, role);
          else if (role !== '途經') stopMap.set(n, role);     // 上車／落車蓋過途經
        });
        const ROLE_ORDER = { 上車: 0, 途經: 1, 落車: 2 };
        const marks = [...stopMap.entries()]
          .sort((a, b) => (ROLE_ORDER[a[1]] - ROLE_ORDER[b[1]]) || (a[0] - b[0]))
          .map(([n, role]) => {
            const g = STOP_GROUP[r.p[n]];
            const dm = stopDistM(r.p[n]);
            const label = stopMap.size === 1 ? '途經' : role;
            return `<div class="mk brow">
              <span class="mkrole">${label}</span>
              <span class="bname">${esc(g.name)}${dirTag(g)} <span class="seq">#${n + 1}</span></span>
              <span class="bnum">${label === '上車' && dm != null ? `<span class="bmet">${fmtDist(dm)}</span>` : ''}${label === '上車' && dm != null && dm <= 1500 ? `<span class="bsep"> · </span><span class="bunit">${walkEst(dm)} 分鐘</span>` : ''}</span>
            </div>`;
          }).join('');
        return routeRowHtml(r, { hideNear: true, nearKey: STOP_GROUP[r.p[h.pos[0]]].key, extra: `<div class="marks">${marks}</div>` });
      }).join('')}</div>`
      : `<div class="notice"><b>冇一條線同時停「${tokens.map(esc).join('、')}」</b><br>
          可能兩個地方之間要轉車。<br>
          <button class="pill mt8" id="pairdest">用路線規劃搵轉車</button></div>`;

    const stopsHtml = stopGroups.map((gs, i) => gs.length
      ? `<div class="sec-title">${esc(tokens[i])} <span class="sechint">車站 ${gs.length}</span></div>
         <div class="group">${gs.map(stopRow).join('')}</div>`
      : `<div class="sec-title">${esc(tokens[i])} <span class="sechint">冇符合嘅站</span></div>`).join('');

    if (!list.length && !stopGroups.some(g => g.length)) {
      box.innerHTML = `<div class="empty"><b>搵唔到</b>「${tokens.map(esc).join('、')}」<br>試下用路線號或者站名關鍵字。</div>`;
      return;
    }

    /* 兩個詞其實係同一個地方（例如「尖沙咀 尖沙咀」／「尖東 尖沙咀」）→ 提示，照出結果 */
    const overlapMsg = (() => {
      for (let i = 0; i < res.length; i++) {
        for (let j = i + 1; j < res.length; j++) {
          const A = res[i].set, B = res[j].set;
          if (!A.size || !B.size) continue;
          let inter = 0;
          for (const x of A) if (B.has(x)) inter += 1;
          if (inter / Math.min(A.size, B.size) >= 0.6) {
            return `<div class="notice sm">「${esc(tokens[i])}」同「${esc(tokens[j])}」係同一個地方，試下用更明確嘅地名。</div>`;
          }
        }
      }
      return '';
    })();

    /* 一個 row 講晒所有地名（多數情況得一個），唔好逐個地名各佔一行 */
    const onPlace = prefs.placeOn !== false;
    const placeBits = res.map((r, i) => (r.place
      ? `${esc(tokens[i])} <b>${r.set.size}</b> 站${r.place.geo ? '' : '（站名）'}`
      : '')).filter(Boolean);
    const chips = placeBits.length
      ? `<div class="placerow"><span>${onPlace ? `地名範圍 方圓 ${Math.round(res.find(r => r.place).r)} 米` : '只計站名'}：${placeBits.join(' · ')}</span>
          <button class="pill" data-placeoff="${onPlace ? '1' : '0'}">${onPlace ? '只搜站名' : '用地名範圍'}</button></div>`
      : '';

    box.innerHTML = overlapMsg + chips + routeHtml + stopsHtml;
    box.querySelectorAll('[data-placeoff]').forEach(b => b.onclick = () => {
      prefs.placeOn = b.dataset.placeoff !== '1';
      writePrefs();
      runSearch(tokens.join(' '));
    });
    box.querySelectorAll('[data-route]').forEach(b => b.onclick = () => {
      const here = b.dataset.near;
      location.hash = '#/route/' + encodeURIComponent(b.dataset.route) + (here ? '?s=' + encodeURIComponent(here) : '');
    });
    box.querySelectorAll('[data-g]').forEach(b => b.onclick = () => { location.hash = '#/stop/' + encodeURIComponent(b.dataset.g); });
    const pd = document.getElementById('pairdest');
    if (pd) pd.onclick = () => { location.hash = '#/dest'; };
    wireRouteStars(box);
  }

  function runSearch(term) {
    const box = document.getElementById('results');
    if (!term) { nearby(); return; }
    if (!SCHED) loadSched().then(() => {
      const q = document.getElementById('q');
      if (q && q.value.trim() === term) runSearch(term);   // repaint once, now with 班次
    });
    const tokens = Rxq.split(term);
    if (tokens.length >= 2) {
      if (!PLACES) loadPlaces().then(() => {
        const q = document.getElementById('q');
        if (q && q.value.trim() === term) runSearch(term);      // 載完再畫一次（多咗地名範圍）
      });
      renderPairSearch(box, tokens);
      return;
    }
    const t = term.toLowerCase();
    const q = Rxq.parse(term);
    if (Rxq.errorOf(q)) {
      box.innerHTML = `<div class="empty"><b>正則式有錯</b>${esc(q.error)}<br>例：<code>/^9\\d{2}$/</code>、<code>/旺角.*街/i</code></div>`;
      return;
    }

    /* 路線號同地名用同一套規則，唔再係兩條唔同嘅路：
       1. 路線號 完全／前綴／包含 → 高分
       2. 站名包含 → 站，再由站反查「經過呢度嘅路線」（地名都搵到路線）
       3. 兩邊都冇 → 空狀態
       結果永遠係「路線」＋「車站」兩段，排序同 cap 一致。 */
    const numMatches = [];
    for (const r of ROUTES) {
      const sc = Rxq.score(q, r.r);
      if (sc >= 0) numMatches.push({ score: sc, r });
    }

    /* 文字＝原本嘅包含搜尋；/…/ 就逐個站名試正則（站名英文都試） */
    const nameGroups = GROUPS.filter(g => Rxq.test(q, g.name) || Rxq.test(q, g.nameEn || ''));

    const viaStop = new Map();                       // route key → 令呢條線命中嘅站（最近嗰個）
    for (const g of nameGroups) {
      for (const r of g.routes || []) {
        const cur = viaStop.get(r.k), d = groupDist(g);
        if (!cur || (d != null && (groupDist(cur) == null || d < groupDist(cur)))) viaStop.set(r.k, g);
      }
    }
    const stopMatches = [...viaStop.keys()].map(k => ROUTE_BY_KEY.get(k)).filter(Boolean)
      .map(r => ({ score: 3, r }));                 // 經過命中站嘅線：排喺路線號命中之後

    const nd = r => { const n = nearestOnRoute(r); return n ? n.d : null; };
    const routes = Search.rank({ matches: numMatches.concat(stopMatches), nd, cap: 40, perCo: 20, capByCo: { G: 10 } });

    /* 地名 → 名稱命中嘅站；路線號 → 呢條線沿線嘅站（冇站名命中時）。
       兩者最後都按距離排（冇 GPS 就保持原本次序）。 */
    let stops;
    if (nameGroups.length) {
      stops = nameGroups;
    } else {
      const seen = new Map();
      for (const r of routes) {
        r.p.forEach((i, n) => {
          const g = STOP_GROUP[i];
          if (!g) return;
          const cur = seen.get(g.key);
          if (!cur || n < cur.n) seen.set(g.key, { g, n });
        });
      }
      stops = [...seen.values()].sort((a, b) => a.n - b.n).map(x => x.g);
    }
    stops = stops.toSorted((a, b) => {
        const da = groupDist(a), db = groupDist(b);
        if (da != null && db != null) return da - db;
        if (da != null) return -1;
        if (db != null) return 1;
        return 0;
      })
      .slice(0, 12);

    const routeHtml = routes.length ? `<div class="sec-title">路線</div><div class="group">${routes.map(r => {
        const via = viaStop.get(r.k) || null;
        return via
          ? routeRowHtml(r, { stopName: via.name, stopDist: groupDist(via), role: '上車', nearKey: via.key, g: via })
          : routeRowHtml(r);
      }).join('')}</div>` : '';
    const stopHtml = stops.length ? `<div class="sec-title">車站</div><div class="group">${stops.map(g => {
        const d = groupDist(g);
        return `<button class="hit stophit" data-g="${esc(g.key)}">
            <span class="co ${COC[g.co]}">${CO[g.co]}</span>
            <span class="t"><div class="n">${esc(g.name)}${dirTag(g)}</div><div class="s">${esc(routeSummary(g))}</div></span>
            ${d != null ? `<span class="d">${fmtDist(d)}</span>` : ''}
          </button>`;
      }).join('')}</div>` : '';
    /* 打嘅字**完全等於**站名（例如「海栢花園」）＝你想要嗰個站 → 車站段擺前；
       打路線號（87D）或者部分字（馬鞍山）就照舊路線先行。 */
    const exactStop = !q.isRe && GROUPS.some(g => {
      const n = (g.name || '').trim().toLowerCase(), en = (g.nameEn || '').trim().toLowerCase();
      return n === t.trim() || (en && en === t.trim());
    });
    box.innerHTML = (exactStop ? stopHtml + routeHtml : routeHtml + stopHtml)
      || '<div class="empty"><b>搵唔到</b>試吓路線號（87D）、站名（海栢花園）、地區（馬鞍山），或者用正則：<code>/^9\\d{2}$/</code>。</div>';

    wireHits(box);
  }

  function wireHits(box) {
    const remember = () => { const q = document.getElementById('q'); if (q) { pushHist(q.value); renderHist(); } };
    box.querySelectorAll('[data-route]').forEach(b => b.onclick = () => {
      remember();
      if (b.dataset.near) {   // show arrivals at your closest stop, not the whole stop list
        location.hash = '#/stop/' + encodeURIComponent(b.dataset.near) + (b.dataset.hl ? '?h=' + encodeURIComponent(b.dataset.hl) : '');
        return;
      }
      location.hash = '#/route/' + encodeURIComponent(b.dataset.route);
    });
    box.querySelectorAll('[data-g]').forEach(b => b.onclick = () => { remember(); location.hash = '#/stop/' + encodeURIComponent(b.dataset.g); });
    wireRouteStars(box);
  }

  function renderNearbyList(limit) {
    const box = document.getElementById('results');
    const scored = GROUPS.map(g => [groupDist(g), g]).filter(([d]) => d != null);
    scored.sort((a, b) => a[0] - b[0]);
    box.innerHTML = `<div class="sec-title">最近嘅站</div><div class="group">${scored.slice(0, limit || 12).map(([d, g]) => `
      <button class="hit stophit" data-g="${esc(g.key)}">
        <span class="co ${COC[g.co]}">${CO[g.co]}</span>
        <span class="t"><div class="n">${esc(g.name)}${dirTag(g)}</div><div class="s">${esc(routeSummary(g))}</div></span>
        <span class="d">${fmtDist(d)}</span>
      </button>`).join('')}</div>`;
    wireHits(box);
  }

  function nearby() {
    const box = document.getElementById('results');
    const idle = () => { const q = document.getElementById('q'); return !q || !q.value.trim(); };

    // known position: paint immediately, then refresh quietly in the background
    if (geo) renderNearbyList(12); else box.innerHTML = '<div class="empty">定位中…</div>';
    if (!navigator.geolocation) {
      if (!geo) box.innerHTML = '<div class="empty">此瀏覽器不支援定位，可以直接搜尋站名。</div>';
      return;
    }

    const fallback = setTimeout(() => {
      if (!geo && idle()) box.innerHTML = '<div class="empty"><b>攞唔到位置</b>可以喺上面搜尋站名，或者喺手機設定開啟定位。</div>';
    }, 9000);

    navigator.geolocation.getCurrentPosition(p => {
      clearTimeout(fallback);
      setGeo({ lat: p.coords.latitude, lon: p.coords.longitude });
      saveGeo();
      loadWeather();
      if (idle()) renderNearbyList(12);
      else { const q = document.getElementById('q'); runSearch(q.value.trim()); }
    }, () => {
      clearTimeout(fallback);
      if (!geo && idle()) box.innerHTML = '<div class="empty"><b>攞唔到位置</b>可以喺上面直接搜尋站名，或者喺瀏覽器設定開啟定位。</div>';
    }, { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 });
  }

  /* ---------- route page ---------- */
  let routeKeepTop = false;          // 切換方向時：保持喺頂部，唔好自動捲去 ?s= 嗰個站
  let p4Flash = { k: '', n: -1 };    // P4 捷徑跳去嗰行嘅紅標：留住，直到離開呢一頁

  function renderRoute(key, here) {
    const my = seq;                       // stale-response guard: only paint the route still on screen
    const r = ROUTE_BY_KEY.get(key);
    if (!r) {
      /* 小巴／嶼巴／港鐵巴士喺 boot 之後才背景併入：冷開深層連結時先等一等，唔好即刻跳去搜尋 */
      if (!extrasReady) { $view.innerHTML = '<div class="empty">載入中…</div>'; return; }
      location.hash = '#/search'; return;
    }
    const nearIdx = (() => {
      if (!geo) return -1;
      let best = -1, bd = Infinity;
      r.p.forEach((i, n) => { const d = stopDistM(i); if (d != null && d < bd) { bd = d; best = n; } });
      return best;
    })();
    const schE = schedOf(r), schDay = Sched.dayType();
    const schLine = schedText(schE, schDay);
    const schTags = schedTagsOf(r, schDay).map(x => `<span class="stag${x === '今日唔服務' ? ' off' : ''}">${esc(x)}</span>`).join('');

    const spList = (schE && Array.isArray(schE.sp)) ? schE.sp.filter(x => Array.isArray(x.st) && x.st.length) : [];
    /* 主線站表：如果班次表有主走線站序（schE.st），就只顯示主走線經過嘅站（例如 962 主線唔經掃管笏） */
    const mainItems = (() => {
      const base = r.p.map((i, n) => ({ i, n }));
      const st = (schE && Array.isArray(schE.st) && schE.st.length) ? schE.st : null;
      if (!st) return base;
      const keep = new Set(st);
      const out = base.filter(x => keep.has(x.i));
      return out.length >= 2 ? out : base;
    })();
    /* 捷徑卡嘅 data-jump 要係 mainItems（而家畫出嚟嗰份站表）嘅索引，唔係 r.p 索引：
       主線有 schE.st 過濾嗰陣兩者可以唔同，否則跳轉會指錯行／超界。 */
    const jumpIdx = nearIdx >= 0 ? mainItems.findIndex(x => x.i === r.p[nearIdx]) : -1;
    const rowsHtml = (items, isVar) => items.map((it, k) => {
      const i = it.i, n = it.n;
      const g = STOP_GROUP[i];
      if (!g) return '';
      const on = isTripSaved(g.key, r.r, r.b);
      const dm = stopDistM(i);
      return `<div class="hit statichit${here && g.key === here ? ' here' : ''}" data-row="${k}">
          <span class="co num">${k + 1}</span>
          <button class="t linkish" data-g="${esc(g.key)}"><div class="n">${esc(g.name)}${!isVar && n === nearIdx ? ' <span class="nearest">最近</span>' : ''}${dm != null ? ` <span class="dist">${fmtDist(dm)}</span>` : ''}</div></button>
          <span class="pmeta">${isVar ? '' : `<span class="fare" data-fare-i="${n}"></span><span class="dur"><span data-dur="${n}">…</span><span class="from" data-from="${n}"></span></span>`}${mapBtn(g)}</span>
          <button class="pin ${on ? 'on' : ''}" data-trip="${esc(r.r + '|' + r.b)}" data-gk="${esc(g.key)}" data-dest="${esc(r.d || '')}" aria-pressed="${on}" aria-label="${on ? '取消收藏' : '收藏班次'}">★</button>
        </div>`;
    }).join('');
    $view.innerHTML = `
      <div class="backline"><button id="back">‹ 返回</button><span class="t">${esc(CO[r.co])} ${esc(r.r)}</span>${(() => {
        const opp = [...ROUTE_BY_KEY.values()].find(x => x.k !== r.k && x.co === r.co && x.r === r.r && x.b !== r.b)
          || [...ROUTE_BY_KEY.values()].find(x => x.k !== r.k && x.co === r.co && x.r === r.r && x.d && x.d !== r.d);
        if (!opp || labels(r).o === labels(r).d) return '';
        return `<button class="dirswap" data-dirswap="${esc(opp.k)}" aria-label="切換至反方向（往${esc(labels(opp).d)}）"><span class="dsa" aria-hidden="true">⇄</span> 轉方向</button>`;
      })()}</div>
      <div class="card rtcard">
        <div class="card-h"><div class="grow">
          <h2><span class="badge ${COC[r.co]}">${esc(r.r)}</span><span class="rttext">${esc(labels(r).o)} → ${esc(labels(r).d)}</span></h2>
          <div class="meta rmeta"><span id="total">${esc(CO[r.co])}${r.b === 'O' ? '' : ' · 反方向'}${kindTag2(r)}</span><span id="fareline"></span></div>
          ${(schTags || schLine) ? `<div class="meta sched rmeta" id="rtsched">${schTags}${schLine ? `<span class="sched-txt">${esc(schLine)}</span>` : ''}</div>` : ''}
        </div>
        <button class="star ${isRouteSaved(r.k) ? 'on' : ''}" data-rstar="${esc(r.k)}" aria-label="${isRouteSaved(r.k) ? '移除路線' : '收藏路線'}">★</button></div>
      </div>
      ${nearIdx >= 0 ? (() => {
        const g = STOP_GROUP[r.p[nearIdx]];
        const dm = stopDistM(r.p[nearIdx]);
        if (!g) return '';
        const wm = dm != null ? walkEst(dm) : null;
        const on = isTripSaved(g.key, r.r, r.b);
        return `<div class="njcard">
          <button class="njbody" id="nearjump" data-jump="${jumpIdx}" aria-label="跳去最近嘅站（第 ${jumpIdx >= 0 ? jumpIdx + 1 : nearIdx + 1} 站）">
            <span class="jrow1"><span class="jtag">最近嘅站</span></span>
            <span class="jrow2"><b>#${nearIdx + 1}</b><span class="jname">${esc(g.name)}</span><span class="jetas" id="njchips"></span></span>
            <span class="jrow3">${dm != null ? `距離 ${fmtDist(dm)}。` : ''}${wm ? `步行約 ${wm} 分鐘` : ''}</span>
          </button>
          <button class="pin ${on ? 'on' : ''}" data-trip="${esc(r.r + '|' + r.b)}" data-gk="${esc(g.key)}" data-dest="${esc(r.d || '')}" aria-pressed="${on}" aria-label="${on ? '移除班次收藏' : '收藏班次'}">★</button>
        </div>`;
      })() : ''}
      ${spList.length ? `<div class="subtabs" id="rtvar">${['主線'].concat(spList.map(x => '特別班次 (' + (x.n || '特別') + ')')).map((lab, k) => `<button class="subtab${k === 0 ? ' on' : ''}" data-vi="${k - 1}">${esc(lab)}</button>`).join('')}</div>
      <div class="meta rtnote" id="rtvarnote" hidden></div>` : ''}
      <div class="group" id="rtgroup">${rowsHtml(mainItems, false)}</div>`;
    document.getElementById('back').onclick = () => history.back();
    /* 長標題（例如「屯門市中心 → 九龍城碼頭」）唔好斷行：逐級縮字直到一行放得落 */
    (() => {
      const h2 = $view.querySelector('.rtcard h2');
      if (!h2) return;
      const tt = $view.querySelector('.rtcard .rttext');
      if (!tt) return;
      const fits = () => tt.scrollWidth <= tt.clientWidth;      // 1px 都會出省略號，所以要嚴格
      let fs = 25.5;
      const set = v => { fs = v; h2.style.fontSize = v + 'px'; };
      set(25.5);
      while (fs > 18 && !fits()) set(fs - 0.5);
      while (fs > 15 && !fits()) set(fs - 0.5);   // 超長標題就縮到 15px 為止（tags 已搬去 meta 行，唔會再被收起）
    })();
    /* 特別班次 chips：主線／各特別走線 切換站表（C 方案） */
    const varBox = document.getElementById('rtvar');
    if (varBox) {
      varBox.onclick = e => {
        const b = e.target.closest('.subtab');
        if (!b) return;
        const vi = +b.dataset.vi;
        varBox.querySelectorAll('.subtab').forEach(x => x.classList.toggle('on', x === b));
        const grp = document.getElementById('rtgroup');
        const note = document.getElementById('rtvarnote');
        if (!grp) return;
        if (vi < 0) {
          grp.innerHTML = rowsHtml(mainItems, false);
          if (note) { note.hidden = true; note.innerHTML = ''; }
        } else {
          const sp = spList[vi];
          grp.innerHTML = rowsHtml((sp.st || []).map(i => ({ i, n: null })), true);
          if (note) {
            const lab = Sched.label(sp, schDay) || '';
            note.hidden = !lab;
            note.innerHTML = lab ? `<span class="stag">特別班次</span><span class="sched-txt">${esc((sp.n ? sp.n + ' · ' : '') + lab)}</span>` : '';
          }
        }
      };
    }
    const swap = $view.querySelector('[data-dirswap]');
    if (swap) swap.onclick = () => {
      routeKeepTop = true;
      const keep = new URLSearchParams((location.hash.split('?')[1]) || '').get('s');
      location.hash = '#/route/' + encodeURIComponent(swap.dataset.dirswap) + (keep ? '?s=' + encodeURIComponent(keep) : '');
    };
    const mark = $view.querySelector('.hit.here');
    if (routeKeepTop) { routeKeepTop = false; window.scrollTo(0, 0); }
    else if (mark) mark.scrollIntoView({ block: 'center' });
    const jump = document.getElementById('nearjump');
    if (jump) jump.onclick = () => {
      let rowIdx = +jump.dataset.jump;
      /* 最近站只喺特別班次走線出現：先切去嗰個分頁，再搵返嗰行 */
      if (rowIdx < 0 && nearIdx >= 0) {
        const vi = spList.findIndex(x => (x.st || []).includes(r.p[nearIdx]));
        const tab = vi >= 0 && document.querySelector(`#rtvar .subtab[data-vi="${vi}"]`);
        if (tab) {
          tab.click();
          const wantKey = STOP_GROUP[r.p[nearIdx]] && STOP_GROUP[r.p[nearIdx]].key;
          rowIdx = [...document.querySelectorAll('#rtgroup .statichit')].findIndex(x => x.querySelector('.t.linkish')?.dataset.g === wantKey);
        }
      }
      const row = rowIdx >= 0 ? $view.querySelector(`.statichit[data-row="${rowIdx}"]`) : null;
      if (!row) return;
      const sv = $view.querySelector('.stickvar');
      if (sv && sv._setTop) sv._setTop();      /* 跳轉前重算兩層貼頂高度，避免字體／換行令 offset 漂移 */
      /* scrollIntoView 喺呢個版面會停喺半路（實測只到 210px），所以自己計目標位置：
         站行頂 - 頂部固定區高度（包埋子分頁 .stickvar） */
      const max = document.documentElement.scrollHeight - window.innerHeight;
      const y = row.getBoundingClientRect().top + (window.scrollY || document.documentElement.scrollTop || 0) - p4TopOffset();
      /* behavior:'smooth' 喺部分 WebView／headless 完全冇效（實測唔動），所以即時跳，靠高亮話畀用戶知跳咗去邊 */
      window.scrollTo({ top: Math.max(0, Math.min(y, max)), behavior: 'auto' });
      p4Flash = { k: r.k, n: rowIdx };
      row.classList.add('flash');          // 留住；離開呢一頁（或轉路線）才清
    };
    applyP4StickyTop();
    applyP4VarSticky();
    if (p4Flash.k === r.k && p4Flash.n >= 0) {
      const fr = $view.querySelector(`.statichit[data-row="${p4Flash.n}"]`);
      if (fr) fr.classList.add('flash');   // 手動更新／重畫之後都仲見到
    }
    fillDurations(r, here, my);
    if (nearIdx >= 0) fillNearChips(r, nearIdx);
    fareFor(r).then(fares => {
      if (!fares || my !== seq) return;
      const first = fares[0];
      const line = document.getElementById('fareline');
      if (line && first) line.textContent = ` · 全程 ${window.Fare.fmtFare(first)}`;
      $view.querySelectorAll('[data-fare-i]').forEach(el => {
        el.textContent = window.Fare.fmtFare(fares[+el.dataset.fareI]);
      });
    });
  }

  /* ---------- running-time estimate (first stop → each stop) ---------- */
  const durCache = new Map();

  /** Seconds between two stops on the ground. */
  function segDist(a, b) {
    if (!a[4] || !b[4]) return null;
    return dist({ lat: a[4], lon: a[5] }, { lat: b[4], lon: b[5] });
  }

  async function stopEtas(r, idxs) {
    // per stop seq -> [ms]
    const out = idxs.map(() => []);
    if (r.co === 'K') {
      const j = await getJson(`https://data.etabus.gov.hk/v1/transport/kmb/route-eta/${encodeURIComponent(r.r)}/${encodeURIComponent(r.s || '1')}`);
      const bySeq = new Map();
      for (const e of (j.data || [])) {
        if (e.dir !== r.b || !e.eta) continue;
        const k = +e.seq;
        if (!bySeq.has(k)) bySeq.set(k, []);
        bySeq.get(k).push(Date.parse(e.eta));
      }
      idxs.forEach((_, n) => { out[n] = bySeq.get(n + 1) || []; });
    } else if (r.co === 'G') {
      const res = await Promise.all(idxs.map(async (_, n) => {
        try { return await getJson(API.gmbRouteStop(r.id, r.s || '1', n + 1)); } catch { return null; }
      }));
      res.forEach((j, n) => {
        out[n] = ((j && j.data && j.data.eta) || []).filter(t => t.timestamp).map(t => Date.parse(t.timestamp));
      });
    } else if (r.co === 'N') {
      /* 嶼巴冇「整條線」ETA，要逐個站問；限 24 個站、同時 6 條請求，唔好打爆政府 API */
      const cap = Math.min(idxs.length, 24);
      let next = 0;
      const work = async () => {
        while (next < cap) {
          const n = next++;
          const i = idxs[n];
          try {
            const j = await getJson(API.nlbEta(r.id, STOPS[i][1]));
            out[n] = Nlb.norm(j).filter(t => !t.departed).map(t => Date.parse(t.eta));
          } catch { /* 單一站失敗唔好影響其他 */ }
        }
      };
      await Promise.all([work(), work(), work(), work(), work(), work()]);
    } else {
      const res = await Promise.all(idxs.map(async i => {
        try { return await getJson(API.ctbEta(STOPS[i][1], r.r)); } catch { return null; }
      }));
      res.forEach((j, n) => {
        out[n] = (j && j.data ? j.data : []).filter(e => e.eta && e.dir === r.b).map(e => Date.parse(e.eta));
      });
    }
    return out;
  }

  /** Minutes from the first stop to every stop: ETA deltas where a bus is visible in both
   *  adjacent stops, otherwise a speed estimate from the stop distance. */
  function estimateMinutes(r, etas) {
    const idxs = r.p, mins = [0];
    for (let n = 1; n < idxs.length; n++) {
      const dKm = (segDist(STOPS[idxs[n - 1]], STOPS[idxs[n]]) || 0) / 1000;
      // long hops are highway (45 km/h), short ones are city streets with lights (18 km/h);
      // one flat speed made 15 km motorway runs look like an hour
      const speed = dKm > 0.8 ? 45 : 18;
      const guess = Math.max(0.35, dKm / speed * 60 + 0.3);
      const lo = Math.max(0.3, dKm / 60 * 60), hi = dKm / 8 * 60 + 2.5;
      const cands = [];
      for (const a of etas[n - 1]) for (const b of etas[n]) {
        const m = (b - a) / 60000;
        if (m >= lo && m <= hi) cands.push(m);
      }
      let seg;
      if (cands.length) {
        cands.sort((x, y) => x - y);
        seg = cands[Math.floor(cands.length / 2)];
      } else {
        seg = guess;                                                  // late night / sparse data
      }
      mins.push(mins[n - 1] + seg);
    }
    return mins;
  }

  /** Cumulative minutes from the first stop, using real ETA deltas when available. */
  async function routeMins(r) {
    const hit = durCache.get(r.k);
    if (hit && Date.now() - hit.t < 180000) return hit.mins;
    const etas = await stopEtas(r, r.p);
    const mins = estimateMinutes(r, etas);
    durCache.set(r.k, { t: Date.now(), mins });
    return mins;
  }

  /** 「平日 05:15–00:00 · 約 6 分鐘」→「… · 每約 6 分鐘一班」
   *  今日唔服務（例如星期日冇班）→「今日（星期日）唔服務 · 平日 05:50–08:35」 */
  function schedText(e, day) {
    if (!e) return '';
    const lab = Sched.label(e, day) || '';
    if (lab) return lab.replace(/ · 約 (\d+) 分鐘$/, ' · 每約 $1 分鐘一班');
    const other = ['wk', 'sa', 'su'].find(k => Sched.label(e, k));
    const dn = Sched.DAY_NAME[day] || '';
    if (!other) return '';
    const ref = Sched.label(e, other).replace(/ · 約 .*$/, '');
    return `今日（${dn}）唔服務 · ${ref}`;
  }

  /** 最近站嘅即時班次 —— 同「我的班次」用同一套 chips（即將／5 分／11 分）。 */
  async function fillNearChips(r, n, keep) {
    const el = document.getElementById('njchips');
    if (!el) return;
    if (!keep) el.innerHTML = '<span class="eta none">…</span>';
    try {
      /* 同「我的班次」完全一樣嘅來源：睇呢個站所有路線嘅到站，揀返自己嗰條 */
      const i = r.p[n];
      const g = clusterGroup(i) || STOP_GROUP[i] || { co: STOPS[i][0], name: STOPS[i][2], members: [i], key: 'one|' + i };
      const rows = await rowsFor(g);
      const row = rows.find(x => x.route === r.r && (x.dir === r.b || !x.dir)) || rows.find(x => x.route === r.r);
      el.innerHTML = (row && row.etas && row.etas.length) ? chips(row) : '<span class="eta none">—</span>';
    } catch { el.innerHTML = '<span class="eta none">—</span>'; }
  }


  let njBusy = false;
  /** 路線頁自動更新：只 patch「最近嘅站」班次 chips，唔成頁重畫（scroll／標題縮放照舊）。 */
  async function patchNearChips() {
    const el = document.getElementById('njchips'), btn = document.getElementById('nearjump');
    if (!el || !btn || njBusy) return;
    const m = (location.hash || '').match(/^#\/route\/(.+)$/);
    if (!m) return;
    let r = null;
    try { r = ROUTE_BY_KEY.get(decodeURIComponent(m[1].split('?')[0])); } catch { return; }
    if (!r) return;
    njBusy = true;
    try { await fillNearChips(r, +btn.dataset.jump || 0, true); } finally { njBusy = false; }
  }

  /* ---------- P4 頂部凍結 ---------- */
  function p4TopbarPx() {
    const tb = document.querySelector('.topbar');
    const h = tb ? Math.round(tb.getBoundingClientRect().height) : 69;
    document.documentElement.style.setProperty('--topbar-h', h + 'px');
    return h;
  }

  /** 站行要顯示喺頂部固定區之下：計埋子分頁 .stickvar（主線／特別班次 chips）嘅高度。 */
  function p4TopOffset() {
    const stick = document.querySelector('.sticktop');
    if (!stick) return 160;
    const sv = document.querySelector('.stickvar');
    return Math.round(p4TopbarPx() + stick.getBoundingClientRect().height
      + (sv ? sv.getBoundingClientRect().height : 0) + 8);
  }

  /** P4：返回列＋路線卡＋最近站捷徑卡一齊凍結喺頂 bar 下面，站列自己捲。 */
  /** 主線／特別班次 chips 亦貼頂：包一層 .stickvar，top = topbar + .sticktop 高度 */
  function applyP4VarSticky() {
    const box = $view.querySelector('#rtvar');
    if (!box || box.parentNode.classList.contains('stickvar')) return;
    const note = $view.querySelector('#rtvarnote');
    const wrap = document.createElement('div');
    wrap.className = 'stickvar';
    box.parentNode.insertBefore(wrap, box);
    wrap.appendChild(box);
    if (note) wrap.appendChild(note);
    const setTop = () => {
      const stick = $view.querySelector('.sticktop');
      wrap.style.setProperty('--var-top', Math.round(p4TopbarPx() + (stick ? stick.getBoundingClientRect().height : 0)) + 'px');
    };
    setTop();
    wrap._setTop = setTop;
    window.addEventListener('resize', setTop);
    if (window.ResizeObserver && stick) new ResizeObserver(setTop).observe(stick);
  }

  function applyP4StickyTop() {
    p4TopbarPx();
    const back = $view.querySelector('.backline');
    const rt = $view.querySelector('.rtcard');
    const nj = $view.querySelector('.njcard');
    if (!back || !rt || !nj) return;                 // 冇定位＝冇捷徑卡，唔使凍結
    const wrap = document.createElement('div');
    wrap.className = 'sticktop';
    back.parentNode.insertBefore(wrap, back);
    [back, rt, nj].forEach(el => wrap.appendChild(el));
  }

  async function fillDurations(r, here, token) {
    const key = r.k;
    const totalEl = document.getElementById('total');
    /* ?s=<站> 可能嚟自書籤（你唔一定企喺嗰個站）；只有真係 150 米內才當「由呢站」 */
    const hRaw = here ? r.p.findIndex(i => STOP_GROUP[i].key === here) : -1;
    const hIdx = (hRaw >= 0 && geo) ? (() => { const d = stopDistM(r.p[hRaw]); return d != null && d <= 150 ? hRaw : -1; })() : -1;
    const paint = mins => {
      if (token != null && token !== seq) return;      // page changed while the ESTAs were loading
      $view.querySelectorAll('[data-dur]').forEach(el => {
        const n = +el.dataset.dur;
        const m = mins[n];
        el.textContent = m == null ? '' : (m < 0.5 ? '起點' : '約 ' + Math.round(m) + ' 分');
        const f = $view.querySelector(`[data-from="${n}"]`);
        if (!f) return;
        if (hIdx < 0 || n < hIdx) { f.textContent = ''; return; }
        const d = mins[n] - mins[hIdx];
        f.textContent = d < 0.5 ? '由此站' : '＋' + Math.round(d) + ' 分';
      });
      if (totalEl) {
        const total = Math.round(mins[mins.length - 1]);
        const rest = hIdx >= 0 ? Math.round(mins[mins.length - 1] - mins[hIdx]) : null;
        totalEl.innerHTML = `${esc(CO[r.co])}${r.b === 'O' ? '' : ' · 反方向'}${kindTag2(r)} · 全程約 <b>${total} 分</b>`
          + (rest != null ? ` · 由呢站去總站約 <b>${rest} 分</b>` : '');
      }
    };

    const cached = durCache.get(key);
    if (cached && Date.now() - cached.t < 120000) { paint(cached.mins); return; }

    try {
      const etas = await stopEtas(r, r.p);
      const mins = estimateMinutes(r, etas);
      durCache.set(key, { t: Date.now(), mins });
      if (document.getElementById('total') && $view.querySelector('[data-dur]')) paint(mins);
    } catch {
      $view.querySelectorAll('[data-dur]').forEach(el => { el.textContent = ''; });
    }
  }

  /* ---------- router ---------- */
  /** '#/stop/<key>?h=<route|dir>' → {kind, key, params} — keys must never swallow the query. */
  function parseHash() {
    const h = location.hash || '#/saved';
    const m = h.match(/^#\/(stop|route)\/([^?]+)(?:\?(.*))?$/);
    return {
      hash: h,
      kind: m ? m[1] : '',
      key: m ? decodeURIComponent(m[2]) : '',
      params: new URLSearchParams(m && m[3] ? m[3] : ''),
    };
  }

  const PAGE_IDS = [
    ['P1', '我的最愛（首頁／收藏）'],
    ['P2', '搜尋'],
    ['P3', '車站頁'],
    ['P4', '路線頁（站序）'],
    ['P5', '路線規劃（地址→落車站）'],
    ['P6', '設定'],
    ['P7', '路線自測'],
    ['P8', '附近（洗手間／持牌食肆／泊車／加油站）'],
    ['P9', '九天天氣預報'],
  ];
  const setPid = id => { const el = document.getElementById('pid'); if (el) el.textContent = id; };
  const showVer = () => { const el = document.getElementById('ver'); if (el) el.textContent = BUILD; };

  /** If the cached shell is older than app.js (e.g. "v??" or an old page), drop caches once and reload. */
  async function healStaleShell() {
    const shell = document.querySelector('meta[name="app-build"]')?.content;
    if (!shell || shell === BUILD || sessionStorage.getItem('buseta.healed') === BUILD) return;
    sessionStorage.setItem('buseta.healed', BUILD);
    try {
      for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
      for (const k of await caches.keys()) await caches.delete(k);
    } catch { /* ignore */ }
    location.reload();
  }

  /** Regular vs special service, from the number pattern + KMB's service_type field. */
  function routeKind(r) {
    const n = r.r || '';
    if (NIGHT_RE.test(n)) return { k: 'night', label: '通宵線' };
    if (/\dR$/i.test(n) || /^R\d/i.test(n)) return { k: 'special', label: '賽馬/特別' };
    if (/^P[A-Z]?\d/i.test(n)) return { k: 'special', label: '特別路線' };   // P960/PB4 等貴價特別線
    // 舊規則「P／S 尾 = 繁忙時間」已刪（v208）：K53S 全日 06:20–21:00 都被誤標；繁忙時間交由班次表窗口判斷
    // KMB service_type 2/3/4… 係短途/循環班次，唔係「特別線」：唔可以用嚟封鎖方案，交返 ETA 判斷
    if (r.co === 'K' && r.s && String(r.s) !== '1') return { k: 'regular', label: '' };
    return { k: 'regular', label: '' };
  }
  const kindTag = r => { const t = routeKind(r).label; return t ? ` <span class="ktag">${esc(t)}</span>` : ''; };

  /** 班次表已經標咗「繁忙時間」就唔再出舊 kindTag（避免「繁忙時間 早上繁忙時間」重複） */
  function kindTag2(r) {
    try {
      const t = schedTagsOf(r, Sched.dayType());
      if (t.some(x => /繁忙時間|通宵線/.test(x))) return '';
    } catch { /* 冇班次表就用返 kindTag */ }
    return kindTag(r);
  }

  /* ---------- 路線正確性自測（P7：#/selftest） ----------------------------------
     結構檢查（有冇直達 / 有冇轉車）係穩定嘅；「而家開唔開」取決於實時 ETA。 */
  const TEST_CASES = [
    { id: 1, q: '[荃灣] 屯門', expect: 'direct' },
    { id: 2, q: '[荔景] lepont', expect: 'transfer' },
    { id: 3, q: '[葵芳] 掃管笏路', expect: 'transfer' },
    { id: 4, q: '[荔景] 黃金海岸', expect: 'direct' },
  ];

  async function selfTest() {
    const out = [];
    for (const c of TEST_CASES) {
      const m = String(c.q).match(/^\[([^\]]+)\]\s*(.*)$/);
      const t0 = Date.now();
      const row = { id: c.id, q: c.q, expect: c.expect, ok: false, why: '' };
      try {
        const src = m ? m[1].trim() : '';
        const dstTxt = m ? m[2].trim() : c.q;
        const [origin] = await geocode(src);
        const [destPt] = await geocode(dstTxt);
        if (!origin || !destPt) { row.why = '地址搵唔到'; out.push(row); continue; }
        row.origin = origin.name; row.dest = destPt.name;
        const plan = await planJourneys(destPt, origin);
        row.direct = plan.direct.length;
        row.transfer = plan.transfer.length;
        // 睇頭一條相關方案而家有冇班次
        // 結構（一定有／一定冇）＝ 測試標準；「而家有冇班次」只作參考，
        // 因為 KMB 公唔公開下一班車同時間有關，深夜成日冇。
        if (c.expect === 'direct') {
          if (!plan.direct.length) row.why = '冇直達路線';
          else for (const j of plan.direct.slice(0, 5)) {
            if ((await busAt(j.r.p[j.b], j.r.r)).ok) { row.live = true; break; }
          }
        } else {
          // 通宵/特別線嘅「直達」唔算（例如 N252 日頭唔開），只擋常規直達
          const regularDirect = plan.direct.filter(j => routeKind(j.r).k === 'regular');
          if (regularDirect.length) row.why = `應該只靠轉車，但有 ${regularDirect.length} 條常規直達（${regularDirect.map(j => j.r.r).join('/')}）`;
          else if (!plan.transfer.length) row.why = '冇轉車路線';
          // 同 UI 完全一樣嘅判斷：首程要有實時班次，轉車程只要唔係「明確冇服務」就當未確認照顯示
          else for (const j of plan.transfer) {
            const a = await busAt(j.a.r.p[j.a.bi], j.a.r.r, j.a.r.b);
            if (!a.ok) continue;
            const b = await busAt(j.bStop, j.b.r.r, j.b.r.b);
            if (!b || b.ok !== false) { row.live = true; row.pick = j.a.r.r + '→' + j.b.r.r; break; }
          }
        }
        row.ok = !row.why;
      } catch (e) {
        row.why = String((e && e.message) || e);
      }
      row.ms = Date.now() - t0;
      out.push(row);
    }
    const pass = out.filter(r => r.ok).length;
    const live = out.filter(r => r.ok && r.live).length;
    return { at: new Date().toISOString(), pass, total: out.length, live, rows: out };
  }
  window.__selfTest = selfTest;

  function renderSelfTest() {
    const slot = $view;
    slot.innerHTML = `
      <div class="backline"><button id="back">‹ 返回</button><span class="t">路線自測</span></div>
      <div class="card"><div class="setrow"><div class="grow">
        <div class="setlabel">正確性測試</div>
        <div class="meta">1&amp;4 應該有直達；2&amp;3 應該只有轉車</div></div>
        <button class="pill" id="run">重跑</button></div></div>
      <div id="stout" class="card"><div class="empty">跑緊…</div></div>`;
    document.getElementById('back').onclick = () => (location.hash = '#/settings');
    const run = async () => {
      const box = document.getElementById('stout');
      box.innerHTML = '<div class="empty">跑緊…（每題要查地址同班次，大約 10–20 秒）</div>';
      const res = await selfTest();
      window.__selftest = res;
      box.innerHTML = `<div class="setrow"><div class="grow"><div class="setlabel">${res.pass}/${res.total} 結構正確 · ${res.live}/${res.total} 而家有班次</div>
          <div class="meta">${esc(res.at)}</div></div></div>` +
        res.rows.map(r => `<div class="setrow"><div class="grow">
            <div class="setlabel">${r.ok ? '✅' : '❌'} #${r.id} ${esc(r.q)}</div>
            <div class="meta">${r.ok ? '' : esc(r.why) + ' · '}直達 ${r.direct ?? '-'} · 轉車 ${r.transfer ?? '-'}${r.live == null ? '' : ' · ' + (r.live ? '有班次' : '冇班次')} · ${r.ms}ms</div>
          </div></div>`).join('');
    };
    document.getElementById('run').onclick = run;
    run();
  }

  function route() {
    seq++;
    releaseWakeLock();
    const h = location.hash || '#/saved';
    const m = h.match(/^#\/(stop|route)\/(.+)$/);
    if (!h.startsWith('#/route')) p4Flash = { k: '', n: -1 };   // 離開路線頁就清紅標
    if (h.startsWith('#/search')) setTab('search');
    else if (h.startsWith('#/saved')) setTab('saved');
    else if (h.startsWith('#/settings')) setTab(null);
    else if (h.startsWith('#/dest')) setTab('dest');
    if (m) {
      const [raw, qs] = m[2].split('?');
      const arg = decodeURIComponent(raw);
      const params = new URLSearchParams(qs || '');
      setPid(m[1] === 'stop' ? 'P3' : 'P4');
      if (m[1] === 'stop') renderStop(arg, params.get('h') || '', params.get('m') || '');
      else renderRoute(arg, params.get('s') || '');
      return;
    }
    if (h.startsWith('#/selftest')) { setPid('P7'); renderSelfTest(); }
    else if (h.startsWith('#/search')) { setPid('P2'); renderSearch(); }
    else if (h.startsWith('#/settings')) { setPid('P6'); renderSettings(); }
    else if (h.startsWith('#/dest')) { setPid('P5'); setTab('dest'); renderDest(); }
    else if (h.startsWith('#/toilet')) { setPid('P8'); setTab('toilet'); renderToilets(); }
    else if (h.startsWith('#/weather')) { setPid('P9'); setTab(null); renderWeather(); }
    else { setPid('P1'); renderSaved(); }
  }

  function setTab(tab) {
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  }

  document.querySelectorAll('.tab').forEach(b => b.onclick = () => {
    location.hash = ({ search: '#/search', dest: '#/dest', toilet: '#/toilet' })[b.dataset.tab] || '#/saved';
  });

  $view.addEventListener('click', e => {
    if (e.target.closest('a[href]')) return;      // let map links through untouched
    const pin = e.target.closest('[data-trip]');
    if (pin) {
      const [r, d] = pin.dataset.trip.split('|');
      const gk = pin.dataset.gk, g = GROUP_BY_KEY.get(gk);
      toggleTrip(gk, r, d, pin.dataset.dest || '', g ? routeKeyFor(g, r, d) : '');
      const on = isTripSaved(pin.dataset.gk, r, d);
      pin.classList.toggle('on', on);
      pin.setAttribute('aria-label', on ? '移除班次收藏' : '收藏班次');
      return;
    }

    if (e.target.closest('#reload-app')) {
      (async () => {
        try {
          const rs = await navigator.serviceWorker.getRegistrations();
          await Promise.all(rs.map(r => r.unregister()));
          const ks = await caches.keys();
          await Promise.all(ks.map(k => caches.delete(k)));
        } catch { /* ignore */ }
        location.href = location.pathname + '?fresh=' + Date.now();
      })();
      return;
    }

    const sw = e.target.closest('[data-toggle]');
    if (sw) {
      const key = sw.dataset.toggle;
      prefs[key] = !prefs[key];
      writePrefs();
      sw.classList.toggle('on', !!prefs[key]);
      sw.setAttribute('aria-checked', String(!!prefs[key]));
      if (key === 'weather') loadWeather();
      if (key === 'wakeLock' && !prefs.wakeLock) releaseWakeLock();
      if (key === 'showFare') route();
      return;
    }

    const ghead = e.target.closest('.gname');
    if (ghead) {
      if (ghead.dataset.rk) location.hash = '#/route/' + encodeURIComponent(ghead.dataset.rk) + '?s=' + encodeURIComponent(ghead.dataset.gk);
      return;
    }

    const untrip = e.target.closest('[data-untrip]');
    if (untrip) {
      const t = trips()[+untrip.dataset.untrip];
      if (t) { toggleTrip(t.k, t.r, t.d); renderSaved(); }
      return;
    }

    const star = e.target.closest('[data-star]');
    if (star) {
      const ids = star.dataset.m ? star.dataset.m.split(',') : null;
      toggleStop(star.dataset.star, ids);
      star.classList.toggle('on', isStopSaved(star.dataset.star, ids));
      if ((location.hash || '#/saved') === '#/saved') renderSaved();
      return;
    }

    const rstar = e.target.closest('[data-rstar]');
    if (rstar) {
      toggleRoute(rstar.dataset.rstar);
      rstar.classList.toggle('on', isRouteSaved(rstar.dataset.rstar));
      if ((location.hash || '#/saved') === '#/saved') renderSaved();
      return;
    }

    const tripLink = e.target.closest('[data-tr]');
    if (tripLink) {
      const t = trips()[+tripLink.dataset.tr];
      if (!t) return;
      if (t.rk) location.hash = '#/route/' + encodeURIComponent(t.rk) + '?s=' + encodeURIComponent(t.k);
      else location.hash = '#/stop/' + encodeURIComponent(t.k);
      return;
    }

    const routeLink = e.target.closest('[data-route]');
    if (routeLink && routeLink.dataset.route && !routeLink.closest('#results')) {
      location.hash = '#/route/' + encodeURIComponent(routeLink.dataset.route);
      return;
    }

    const link = e.target.closest('[data-g]');
    if (link) {
      const mm = link.dataset.m ? '?m=' + encodeURIComponent(link.dataset.m) : '';
      location.hash = '#/stop/' + encodeURIComponent(link.dataset.g) + mm;
      return;
    }
  });

  $refresh.onclick = async () => {
    armTick();
    $refresh.querySelector('.spin-target')?.classList.add('spin');
    try {
      const h = location.hash || '#/saved';
      const { kind, key } = parseHash();
      groupCache.clear(); jsonCache.clear(); mtrCache.clear();
      // ⟳ = 一次過更新 GPS＋天氣＋班次：GPS 強制（模擬位置除外；P5 未揀目的地時唔抓，免無謂權限彈窗），天氣強制繞過 10 分鐘 cache
      if (!simOrigin && !(h.startsWith('#/dest') && !dest)) await autoGeo(true);
      loadWeather(true);
      if (kind === 'stop') { const g = GROUP_BY_KEY.get(key); if (g) await loadGroupRows(g); }
      else if (kind === 'route') { durCache.clear(); route(); }
      else if (h.startsWith('#/dest')) {
        // GPS 已喺上面統一更新；renderDest 重畫起點卡（顯示位置年齡）＋重算旅程
        rowsCache.clear();                         // 攞最新一班車
        renderDest();                              // 重畫起點卡（顯示位置年齡）＋重算旅程
      }
      else if (!h.startsWith('#/search')) await refreshAll();
      else {
        const q = document.getElementById('q');
        if (q && q.value.trim()) runSearch(q.value.trim()); else nearby();
      }
    } finally { setTimeout(() => $refresh.querySelector('.spin-target')?.classList.remove('spin'), 700); }
  };

  /* ---------- lifecycle ---------- */
  const online = on => { document.getElementById('offline').hidden = on; };

  function autotick() {
    clearInterval(timer);
    armTick();
    timer = setInterval(async () => {
      armTick();
      if (document.hidden) return;
      await autoGeo(false);   // 5 分鐘節流：未到時即刻 return，唔拖慢每 15 秒班次更新；到時先定位，確保下面用新座標
      loadWeather();          // 10 分鐘 wxCache 節流：未到時只重畫快取（換地點後會重算最近氣象站）
      const { kind, key } = parseHash();
      if (kind === 'stop') { const g = GROUP_BY_KEY.get(key); if (g) loadGroupRows(g); }
      else if ((location.hash || '').startsWith('#/dest')) { if (planRefresh) planRefresh(); }
      else if (kind === 'route') patchNearChips();
      else if (!(location.hash || '').startsWith('#/search')) { groupCache.clear(); refreshAll(); }
    }, REFRESH_MS);
  }
  /* 下次自動更新倒數：細字放喺 ⟳ 掣下面（nextTickAt 由 autotick／手動更新／resume 重設） */
  let nextTickAt = 0;
  const armTick = () => { nextTickAt = Date.now() + REFRESH_MS; };
  function startNextUp() {
    const el = document.getElementById('nextup');
    if (!el) return;
    const paint = () => {
      if (!nextTickAt) return;
      const s = Math.max(0, Math.ceil((nextTickAt - Date.now()) / 1000));
      const txt = String(s);                        // 圓箭嘴內只夠位放數字（"12s" 15px 寬，圈內只有 ~13px）
      if (el.textContent !== txt) el.textContent = txt;
      el.title = '下次自動更新 ' + new Date(nextTickAt).toLocaleTimeString('zh-HK', { hour12: false });
    };
    paint();
    setInterval(paint, 1000);
  }

  /* 由背景／鎖屏／bfcache 返嚟：即刻抓一次新班次，唔等 15 秒 tick。
     以前冇呢個 handler，OS 凍結過 timer 之後畫面可以一路停喺離開前嗰手數，要手動撳更新。 */
  let lastResume = 0;
  async function onResume() {
    if (document.hidden) return;
    if (Date.now() - lastResume < 5000) return;        // 連環 focus／visibility 只算一次
    lastResume = Date.now();
    armTick();
    groupCache.clear(); jsonCache.clear(); mtrCache.clear(); rowsCache.clear();
    const h = location.hash || '#/saved';
    const { kind, key } = parseHash();
    try {
      await autoGeo(false);   // 離開超過 5 分鐘先會真的再定位；返嚟即刻用新座標畫班次
      loadWeather();
      if (kind === 'stop') { const g = GROUP_BY_KEY.get(key); if (g) await loadGroupRows(g); }
      else if (kind === 'route') { durCache.clear(); route(); }
      else if (h.startsWith('#/dest')) { if (planRefresh) await planRefresh(); }
      else if (h.startsWith('#/search')) {
        const q = document.getElementById('q');
        if (q && !q.value.trim() && document.activeElement !== q) nearby();   // 打字中／有查詢詞就唔郁佢
      }
      else await refreshAll();
    } catch { /* 一次失敗唔好影響畫面 */ }
  }
  addEventListener('visibilitychange', () => { if (!document.hidden) onResume(); });
  addEventListener('pageshow', e => { if (e.persisted) onResume(); });
  addEventListener('focus', () => onResume());

  async function boot() {
    addEventListener('online', () => online(true));
    addEventListener('offline', () => online(false));
    online(navigator.onLine);
    const wxEl = document.getElementById('wx');
    if (wxEl) {                                     // 天氣 chip = 九日預報入口
      wxEl.setAttribute('role', 'button');
      wxEl.tabIndex = 0;
      wxEl.setAttribute('aria-label', '九天天氣預報');
      wxEl.onclick = () => { location.hash = '#/weather'; };
      wxEl.onkeydown = e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); location.hash = '#/weather'; }
      };
    }
    addEventListener('hashchange', route);

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
        .then(r => r.update()).catch(() => {});
    }

    // ?geo=22.4246,114.2316 pins a location (handy for testing / sharing a fixed spot)
    try {
      const g = new URLSearchParams(location.search).get('geo');
      if (g) {
        const [lat, lon] = g.split(',').map(Number);
        if (isFinite(lat) && isFinite(lon)) { setGeo({ lat, lon }); saveGeo(); }
      }
    } catch { /* ignore */ }

    $view.innerHTML = '<div class="empty">載入路線資料…</div>';
    try {
      await loadDb();
      buildGroups();
      readPrefs();
      readDest();
      readSimOrigin();
      readGeo();
      showVer();
      healStaleShell();
      window.addEventListener('unhandledrejection', e => { window.__err = String((e.reason && e.reason.stack) || e.reason); });
      readSaved();
      route();
      loadWeather();
      autoGeo(false).then(fixed => { if (fixed) loadWeather(); });   // 開 app 順手更新 GPS（有快取都更新），成功後重畫做最近氣象站
      /* 班次表（data/schedules.json）要喺路線頁都用得：冷開 P4／P2 時唔會有人叫過 loadSched，
         所以 boot 主動載入，返嚟之後重畫一次（服務時間、繁忙時間 tag 先會出） */
      loadSched().then(() => {
        const h = location.hash || '#/saved';
        if (h.startsWith('#/route/') || h.startsWith('#/search')) route();
      }).catch(() => {});
      autotick();
      startNextUp();
      /* 綠色專線小巴（data/gmb.json，~1 MB）唔阻塞首屏：畫完先背景抓，併入同一套
         STOPS／ROUTES，再重建分組同重畫。失敗就當冇小巴，唔影響巴士。 */
      Promise.all([loadGmb(), loadNlb(), loadMtr()]).then(() => {
        extrasReady = true;
        if (!STOPS.some(s => s[0] === 'G') && !STOPS.some(s => s[0] === 'N') && !STOPS.some(s => s[0] === 'M')) { route(); return; }
        buildGroups();
        STOP_NAMES = STOPS.map(s => ((s[2] || '') + ' ' + (s[3] || '')).toLowerCase());
        STOP_PTS = STOPS.map(s => [s[4], s[5]]);
        /* 小巴併入後：補返收藏班次嘅 rk，然後先清走真正失效嘅收藏（例如路線已取消）*/
        let dirty = false;
        for (const t of saved) {
          if (t.t === 'trip' && !t.rk) {
            const g = GROUP_BY_KEY.get(t.k);
            if (g) { t.rk = routeKeyFor(g, t.r, t.d) || ''; dirty = true; }
          }
        }
        const before = saved.length;
        saved = saved.filter(x => (x.t === 'route' ? ROUTE_BY_KEY.has(x.k) : GROUP_BY_KEY.has(x.k)));
        if (saved.length !== before) dirty = true;
        if (dirty) writeSaved();
        route();
        /* 只有 P1（我的班次）需要呢個補畫；喺其他頁跑只會白白多打一輪 request */
        if ((location.hash || '#/saved').startsWith('#/saved')) refreshAll().catch(() => {});
      }).catch(() => { extrasReady = true; });
      setTimeout(() => { extrasReady = true; }, 15000);   // 網絡死都唔好永遠「載入中…」
    } catch (e) {
      window.__bootErr = String((e && e.stack) || e);
      $view.innerHTML = '<div class="empty"><b>載入失敗</b>請連上網絡再開一次。</div>';
    }
  }

  boot();
})();
