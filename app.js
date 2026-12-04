/* 巴士到站 — KMB + Citybus real-time ETA PWA */
(() => {
  'use strict';

  const API = {
    kmbStop: id => `https://data.etabus.gov.hk/v1/transport/kmb/stop-eta/${encodeURIComponent(id)}`,
    ctbEta: (id, route) => `https://rt.data.gov.hk/v2/transport/citybus/eta/CTB/${encodeURIComponent(id)}/${encodeURIComponent(route)}`,
  };
  const CO = { K: '九巴', C: '城巴' };
  const SAVED_KEY = 'buseta.saved.v1';
  const REFRESH_MS = 30000;

  let STOPS = [], ROUTES = [], ROUTE_BY_KEY = new Map(), STOP_ROUTES = [];
  let GROUPS = [], GROUP_BY_KEY = new Map(), STOP_GROUP = [];
  let saved = [], geo = null, timer = null, seq = 0;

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
  }

  /** Cluster same-name stops within 150 m into one "站" (several platforms = one card). */
  function buildGroups() {
    const buckets = new Map();
    STOPS.forEach((s, i) => {
      const k = s[0] + '|' + (s[2] || s[3]);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(i);
    });
    GROUPS = []; GROUP_BY_KEY = new Map(); STOP_GROUP = new Array(STOPS.length);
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
        for (const i of c.members) STOP_GROUP[i] = c;
      });
    }
  }

  function readSaved() {
    try { saved = JSON.parse(localStorage.getItem(SAVED_KEY) || '[]'); } catch { saved = []; }
    saved = saved.filter(k => GROUP_BY_KEY.has(k));
  }
  const writeSaved = () => localStorage.setItem(SAVED_KEY, JSON.stringify(saved));

  /* ---------- api ---------- */
  const jsonCache = new Map();
  async function getJson(url) {
    const hit = jsonCache.get(url);
    if (hit && Date.now() - hit.t < 8000) return hit.d;
    const r = await fetch(url, { cache: 'no-store' });
    const d = await r.json();
    jsonCache.set(url, { t: Date.now(), d });
    return d;
  }

  /** All departures from a stop group: [{co,route,dir,st,dest,etas:[{eta,rmk}]}] */
  async function fetchGroup(g) {
    const map = new Map();
    const add = (route, dir, st, dest, eta, rmk) => {
      const k = route + '|' + dir;               // merge service-type variants of the same direction
      if (!map.has(k)) map.set(k, { key: k, co: g.co, route, dir, st, dest, variant: false, etas: [] });
      const r = map.get(k);
      if (st !== r.st) r.variant = true;
      if (eta || rmk) r.etas.push({ eta: eta || null, rmk: rmk || '' });
    };

    await Promise.all(g.members.map(async i => {
      const id = STOPS[i][1];
      try {
        if (g.co === 'K') {
          const j = await getJson(API.kmbStop(id));
          for (const e of (j.data || [])) add(e.route, e.dir, e.service_type, e.dest_tc || e.dest_en, e.eta, e.rmk_tc);
        } else {
          const keys = STOP_ROUTES[i].filter(k => k.startsWith('C:'));
          const res = await Promise.all(keys.map(async k => {
            try { return await getJson(API.ctbEta(id, ROUTE_BY_KEY.get(k).r)); } catch { return { data: [] }; }
          }));
          for (const j of res) for (const e of (j.data || [])) add(e.route, e.dir, '', e.dest_tc || e.dest_en, e.eta, e.rmk_tc);
        }
      } catch { /* one platform failing shouldn't blank the card */ }
    }));

    const rows = [...map.values()];
    for (const r of rows) {
      r.rmk = (r.etas.find(e => e.rmk) || {}).rmk || '';
      const seen = new Set();
      r.etas = r.etas.filter(e => e.eta && !seen.has(e.eta) && seen.add(e.eta))
        .sort((a, b) => new Date(a.eta) - new Date(b.eta)).slice(0, 3);
      r.next = r.etas.length ? new Date(r.etas[0].eta).getTime() : Infinity;
    }
    rows.sort((a, b) => a.next - b.next || a.route.localeCompare(b.route, 'en', { numeric: true }) || a.dir.localeCompare(b.dir));
    return rows;
  }

  function chips(row) {
    if (!row.etas.length) return `<span class="eta none">${row.rmk ? esc(row.rmk) : '—'}</span>`;
    return row.etas.map((e, i) => {
      const m = Math.round((new Date(e.eta).getTime() - Date.now()) / 60000);
      const soon = i === 0 && m <= 3;
      const label = m <= 0 ? '即將' : m + '<small>分</small>';
      const hhmm = new Date(e.eta).toLocaleTimeString('zh-HK', { hour: '2-digit', minute: '2-digit', hour12: false });
      return `<span class="eta${soon ? ' soon' : ''}" title="${hhmm}">${label}</span>`;
    }).join('');
  }

  function dist(a, b) {
    const R = 6371000, dLat = (b.lat - a.lat) * Math.PI / 180, dLon = (b.lon - a.lon) * Math.PI / 180;
    const la1 = a.lat * Math.PI / 180, la2 = b.lat * Math.PI / 180;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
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
  const fmtDist = m => m == null ? '' : m < 1000 ? Math.round(m) + ' 米' : (m / 1000).toFixed(1) + ' 公里';

  const routeSummary = g => {
    const seen = new Set();
    for (const r of g.routes) seen.add(r.r);
    return [...seen].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).slice(0, 4).join(' · ')
      + (seen.size > 4 ? ` +${seen.size - 4}` : '');
  };

  /* ---------- views ---------- */
  function renderSaved() {
    if (!saved.length) {
      $view.innerHTML = `<div class="card"><div class="empty">
        <b>仲未有收藏嘅站</b>去「搜尋」搵你常搭嘅車站，撳 ☆ 就可以加到呢度，<br>之後每次開 app 一眼睇到下一班車。
      </div></div>`;
      return;
    }
    $view.innerHTML = saved.map(k => {
      const g = GROUP_BY_KEY.get(k), d = groupDist(g);
      return `<div class="card" data-g="${esc(g.key)}">
        <div class="card-h">
          <div class="grow">
            <h2>${esc(g.name)}</h2>
            <div class="meta">${esc(CO[g.co])}${g.members.length > 1 ? ' · ' + g.members.length + ' 個月台' : ''}${d != null ? ' · ' + fmtDist(d) : ''}</div>
          </div>
          <button class="star on" data-star="${esc(g.key)}" aria-label="移除">★</button>
        </div>
        <ul class="rows rows-link"><li class="row"><span class="dest muted">載入中…</span></li></ul>
      </div>`;
    }).join('') + '<div class="updated" id="stamp"></div>';
    refreshCards();
  }

  async function refreshCards() {
    const my = ++seq;
    const cards = [...$view.querySelectorAll('[data-g]')];
    await Promise.all(cards.map(async c => {
      const g = GROUP_BY_KEY.get(c.dataset.g);
      const ul = c.querySelector('.rows');
      if (!g) return;
      try {
        const rows = await fetchGroup(g);
        if (my !== seq) return;
        ul.innerHTML = rows.slice(0, 5).map(r => `<li class="row">
            <span class="badge">${esc(r.route)}</span>
            <span class="dest">${esc(r.dest || '')}</span>
            <span class="etas">${chips(r)}</span>
          </li>`).join('') || '<li class="row"><span class="dest muted">暫無班次資料</span></li>';
      } catch {
        if (my !== seq) return;
        ul.innerHTML = '<li class="row"><span class="dest warn">未能取得資料，請檢查網絡</span></li>';
      }
    }));
    stamp();
  }

  function stamp() {
    const el = document.getElementById('stamp');
    if (!el) return;
    el.textContent = navigator.onLine
      ? '更新 ' + new Date().toLocaleTimeString('zh-HK', { hour12: false })
      : '離線 · 顯示已儲存資料';
  }

  function renderStop(key) {
    const g = GROUP_BY_KEY.get(key);
    if (!g) { location.hash = '#/search'; return; }
    const on = saved.includes(g.key), d = groupDist(g);
    $view.innerHTML = `
      <div class="backline"><button id="back">‹ 返回</button><span class="t">${esc(CO[g.co])}</span></div>
      <div class="card">
        <div class="card-h">
          <div class="grow">
            <h2>${esc(g.name)}</h2>
            <div class="meta">${esc(g.nameEn)}${g.members.length > 1 ? ' · ' + g.members.length + ' 個月台' : ''}${d != null ? ' · ' + fmtDist(d) : ''}</div>
          </div>
          <button class="star ${on ? 'on' : ''}" id="star" aria-label="收藏">★</button>
        </div>
        <ul class="rows" id="srows"><li class="row"><span class="dest muted">載入中…</span></li></ul>
      </div>
      <div class="updated" id="stamp"></div>`;

    document.getElementById('back').onclick = () => history.back();
    document.getElementById('star').onclick = e => {
      toggleSave(g.key);
      e.currentTarget.classList.toggle('on', saved.includes(g.key));
    };
    loadGroupRows(g);
  }

  async function loadGroupRows(g) {
    const my = ++seq, ul = document.getElementById('srows');
    if (!ul) return;
    try {
      const rows = await fetchGroup(g);
      if (my !== seq) return;
      ul.innerHTML = rows.map(r => `<li class="row">
          <span class="badge">${esc(r.route)}</span>
          <span class="dest">${esc(r.dest || '')}<div class="sub">${esc(CO[r.co])}</div></span>
          <span class="etas">${chips(r)}</span>
        </li>`).join('') || '<li class="row"><span class="dest muted">暫無班次資料</span></li>';
    } catch {
      ul.innerHTML = '<li class="row"><span class="dest warn">未能取得資料，請檢查網絡</span></li>';
    }
    stamp();
  }

  function toggleSave(k) {
    const i = saved.indexOf(k);
    if (i >= 0) saved.splice(i, 1); else saved.unshift(k);
    writeSaved();
  }

  /* ---------- search ---------- */
  function renderSearch() {
    $view.innerHTML = `
      <div class="searchbox">
        <input id="q" type="search" placeholder="路線號 / 站名（例：87D、馬鞍山）" autocapitalize="characters" autocomplete="off" enterkeyhint="search">
        <button class="pill" id="near">📍 附近</button>
      </div>
      <div id="results"></div>`;
    const q = document.getElementById('q');
    q.oninput = () => runSearch(q.value.trim());
    document.getElementById('near').onclick = nearby;
    runSearch('');
    setTimeout(() => q.focus(), 60);
  }

  function runSearch(term) {
    const box = document.getElementById('results');
    if (!term) { nearby(); return; }
    const t = term.toLowerCase();

    const routes = ROUTES.filter(r =>
      r.r.toLowerCase() === t || r.r.toLowerCase().startsWith(t) ||
      (r.d || '').toLowerCase().includes(t) || (r.o || '').toLowerCase().includes(t)
    ).slice(0, 8);

    let groups = GROUPS.filter(g => {
      const tc = g.name.toLowerCase(), en = (g.nameEn || '').toLowerCase();
      return tc.includes(t) || en.includes(t);
    });
    groups.sort((a, b) => {
      const da = groupDist(a), db = groupDist(b);
      if (da != null && db != null) return da - db;
      return a.name.length - b.name.length;
    });
    groups = groups.slice(0, 10);

    box.innerHTML =
      (routes.length ? `<div class="sec-title">路線</div><div class="group">${routes.map(r => `
        <button class="hit" data-route="${esc(r.k)}">
          <span class="co">${CO[r.co]}</span>
          <span class="t"><div class="n"><b>${esc(r.r)}</b>　${esc(r.o || '')} → ${esc(r.d || '')}</div>
          <div class="s">${r.p.length} 個站</div></span>
        </button>`).join('')}</div>` : '')
      + (groups.length ? `<div class="sec-title">車站</div><div class="group">${groups.map(g => {
        const d = groupDist(g);
        return `<button class="hit" data-g="${esc(g.key)}">
            <span class="co">${CO[g.co]}</span>
            <span class="t"><div class="n">${esc(g.name)}</div><div class="s">${esc(routeSummary(g))}</div></span>
            ${d != null ? `<span class="d">${fmtDist(d)}</span>` : ''}
          </button>`;
      }).join('')}</div>` : '')
      || '<div class="empty"><b>搵唔到</b>試吓路線號（87D）或者站名關鍵字。</div>';

    wireHits(box);
  }

  function wireHits(box) {
    box.querySelectorAll('[data-route]').forEach(b => b.onclick = () => { location.hash = '#/route/' + encodeURIComponent(b.dataset.route); });
    box.querySelectorAll('[data-g]').forEach(b => b.onclick = () => { location.hash = '#/stop/' + encodeURIComponent(b.dataset.g); });
  }

  function nearby() {
    const box = document.getElementById('results');
    if (!navigator.geolocation) { box.innerHTML = '<div class="empty">此瀏覽器不支援定位，可以直接搜尋站名。</div>'; return; }
    box.innerHTML = '<div class="empty">定位中…</div>';
    navigator.geolocation.getCurrentPosition(p => {
      geo = { lat: p.coords.latitude, lon: p.coords.longitude };
      const scored = GROUPS.map(g => [groupDist(g), g]).filter(([d]) => d != null);
      scored.sort((a, b) => a[0] - b[0]);
      box.innerHTML = `<div class="sec-title">最近嘅站</div><div class="group">${scored.slice(0, 12).map(([d, g]) => `
        <button class="hit" data-g="${esc(g.key)}">
          <span class="co">${CO[g.co]}</span>
          <span class="t"><div class="n">${esc(g.name)}</div><div class="s">${esc(routeSummary(g))}</div></span>
          <span class="d">${fmtDist(d)}</span>
        </button>`).join('')}</div>`;
      wireHits(box);
    }, () => {
      box.innerHTML = '<div class="empty"><b>攞唔到位置</b>可以喺上面直接搜尋站名，或者喺瀏覽器設定開啟定位。</div>';
    }, { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 });
  }

  function renderRoute(key) {
    const r = ROUTE_BY_KEY.get(key);
    if (!r) { location.hash = '#/search'; return; }
    $view.innerHTML = `
      <div class="backline"><button id="back">‹ 返回</button><span class="t">${esc(CO[r.co])} ${esc(r.r)}</span></div>
      <div class="card">
        <div class="card-h"><div class="grow">
          <h2>${esc(r.r)}　${esc(r.o || '')} → ${esc(r.d || '')}</h2>
          <div class="meta">${esc(CO[r.co])}${r.b === 'O' ? '' : ' · 反方向'} · 撳站名睇到站時間</div>
        </div></div>
      </div>
      <div class="group">${r.p.map((i, n) => {
        const g = STOP_GROUP[i];
        return `<button class="hit" data-g="${esc(g.key)}">
          <span class="co num">${n + 1}</span>
          <span class="t"><div class="n">${esc(g.name)}</div></span>
        </button>`;
      }).join('')}</div>`;
    document.getElementById('back').onclick = () => history.back();
    wireHits($view);
  }

  /* ---------- router ---------- */
  function route() {
    seq++;
    const h = location.hash || '#/saved';
    const m = h.match(/^#\/(stop|route)\/(.+)$/);
    if (h.startsWith('#/search')) setTab('search');
    else if (h.startsWith('#/saved')) setTab('saved');
    if (m) {
      const arg = decodeURIComponent(m[2]);
      if (m[1] === 'stop') renderStop(arg); else renderRoute(arg);
      return;
    }
    if (h.startsWith('#/search')) renderSearch();
    else renderSaved();
  }

  function setTab(tab) {
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  }

  document.querySelectorAll('.tab').forEach(b => b.onclick = () => {
    location.hash = b.dataset.tab === 'search' ? '#/search' : '#/saved';
  });

  $view.addEventListener('click', e => {
    const st = e.target.closest('[data-star]');
    if (!st) {
      const card = e.target.closest('[data-g].card');
      if (card && (location.hash || '#/saved') === '#/saved') location.hash = '#/stop/' + encodeURIComponent(card.dataset.g);
      return;
    }
    const k = st.dataset.star;
    toggleSave(k);
    st.classList.toggle('on', saved.includes(k));
    if ((location.hash || '#/saved') === '#/saved' && !saved.includes(k)) renderSaved();
  });

  $refresh.onclick = async () => {
    $refresh.classList.add('spin');
    try {
      const h = location.hash || '#/saved';
      const m = h.match(/^#\/stop\/(.+)$/);
      if (m) await loadGroupRows(GROUP_BY_KEY.get(decodeURIComponent(m[1])));
      else if (!h.startsWith('#/search')) await refreshCards();
      else runSearch(document.getElementById('q').value.trim());
    } finally { setTimeout(() => $refresh.classList.remove('spin'), 500); }
  };

  /* ---------- lifecycle ---------- */
  const online = on => { document.getElementById('offline').hidden = on; };

  function autotick() {
    clearInterval(timer);
    timer = setInterval(() => {
      if (document.hidden) return;
      const h = location.hash || '#/saved';
      const m = h.match(/^#\/stop\/(.+)$/);
      if (m) loadGroupRows(GROUP_BY_KEY.get(decodeURIComponent(m[1])));
      else if (!h.startsWith('#/search')) refreshCards();
    }, REFRESH_MS);
  }

  async function boot() {
    addEventListener('online', () => online(true));
    addEventListener('offline', () => online(false));
    online(navigator.onLine);
    addEventListener('hashchange', route);

    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    let deferred = null;
    addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      deferred = e;
      const hint = document.getElementById('install');
      if (standalone) return;
      hint.hidden = false;
      hint.querySelector('span').textContent = '加到主畫面，開 app 快啲';
      hint.querySelector('button').textContent = '安裝';
      hint.querySelector('button').onclick = async () => { hint.hidden = true; await deferred.prompt(); };
    });
    const hint = document.getElementById('install');
    if (!standalone && /iphone|ipad|ipod/i.test(navigator.userAgent) && !localStorage.getItem('buseta.nohint')) {
      hint.hidden = false;
      document.getElementById('install-x').onclick = () => { hint.hidden = true; localStorage.setItem('buseta.nohint', '1'); };
    }

    $view.innerHTML = '<div class="empty">載入路線資料…</div>';
    try {
      await loadDb();
      buildGroups();
      readSaved();
      route();
      autotick();
    } catch {
      $view.innerHTML = '<div class="empty"><b>載入失敗</b>請連上網絡再開一次。</div>';
    }
  }

  boot();
})();
