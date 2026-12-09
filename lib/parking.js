/* Pure helpers for the parking layer: local snapshot (data/carparks.json, DPO/TD
   停車場資訊) + the live vacancy feed (api.data.gov.hk, data=vacancy).
   Classic script for the browser, CommonJS for `node --test`. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Parking = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* facility letters → labels (fetch_carparks.py writes the letters) */
  const FAC = { e: 'EV充電', d: '傷健位', u: '上落貨', w: '洗車', v: '代客泊車' };
  /* vehicle types the vacancy feed publishes */
  const VEH = {
    privateCar: '私家車', motorCycle: '電單車',
    LGV: '輕型貨車', HGV: '重型貨車', coach: '旅遊巴', CV: '貨櫃車',
  };
  const VEH_ORDER = ['privateCar', 'motorCycle', 'LGV', 'HGV', 'coach', 'CV'];

  const num = v => (v == null || v === '' ? NaN : Number(v));

  /** Snapshot rows [id, name, addr, lat, lon, height, price, fac, spaces, fee?] → objects. */
  function parse(raw) {
    const out = [];
    for (const r of raw || []) {
      if (!Array.isArray(r) || r.length < 6) continue;
      const id = String(r[0] || '').trim();
      const name = String(r[1] || '').trim();
      const lat = num(r[3]), lon = num(r[4]);
      if (!id || !name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      out.push({
        id, name,
        addr: String(r[2] || '').trim(),
        lat, lon,
        h: Number.isFinite(num(r[5])) ? num(r[5]) : null,
        price: Number.isFinite(num(r[6])) ? num(r[6]) : null,
        fac: String(r[7] || ''),
        spaces: Number.isFinite(num(r[8])) ? num(r[8]) : null,
        fee: String(r[9] || '').trim(),
      });
    }
    return out;
  }

  function dist(a, b) {
    const R = 6371000;
    const dLat = ((b.lat - a.lat) * Math.PI) / 180;
    const dLon = ((b.lon - a.lon) * Math.PI) / 180;
    const la1 = (a.lat * Math.PI) / 180, la2 = (b.lat * Math.PI) / 180;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  /** Attach straight-line metres, drop duplicate ids, nearest first. */
  function rank(rows, origin) {
    const seen = new Set();
    const out = [];
    for (const r of rows || []) {
      if (!r || seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(origin ? { ...r, m: dist(origin, r) } : { ...r, m: null });
    }
    out.sort((a, b) => (a.m ?? Infinity) - (b.m ?? Infinity) || a.name.localeCompare(b.name, 'zh-Hant'));
    return out;
  }

  /** Live vacancy feed → { <parkId>: {privateCar: [...], ...} }. */
  function index(results) {
    const map = {};
    for (const r of results || []) {
      if (!r || r.park_Id == null) continue;
      map[String(r.park_Id)] = r;
    }
    return map;
  }

  /**
   * One vehicle type's vacancy entry → { state, n, total, at }.
   * states: ok (n = spaces), full, open (「有車位」, no number), closed, unknown, none.
   * A park can publish several entries per vehicle (HOURLY / DAILY / MONTHLY) —
   * the hourly one is what a driver wants, so prefer it.
   */
  function vacancy(entries, total) {
    const list = (entries || []).filter(e => e && typeof e === 'object');
    if (!list.length) return { state: 'none', n: null, total: null, at: '' };
    const pick = list.find(e => e.category === 'HOURLY') || list[0];
    const type = String(pick.vacancy_type || '').toUpperCase();
    const n = Number(pick.vacancy);
    const at = String(pick.lastupdate || '');
    const tot = Number.isFinite(total) ? total : null;
    if (type === 'C') return { state: 'closed', n: 0, total: tot, at };
    if (type === 'A') {
      if (!Number.isFinite(n) || n < 0) return { state: 'unknown', n: null, total: tot, at };
      return { state: n > 0 ? 'ok' : 'full', n, total: tot, at };
    }
    if (type === 'B') {
      if (n === 1) return { state: 'open', n: null, total: tot, at };
      if (n === 0) return { state: 'full', n: null, total: tot, at };
      return { state: 'unknown', n: null, total: tot, at };
    }
    return { state: 'unknown', n: null, total: tot, at };
  }

  const LABEL = {
    ok: '', full: '滿', open: '有車位', closed: '關閉',
    unknown: '未提供', none: '冇資料',
  };

  function vacLabel(v) {
    if (!v || v.state === 'none') return LABEL.none;
    if (v.state === 'ok') return String(v.n);
    return LABEL[v.state] || LABEL.unknown;
  }

  /** Minutes since the operator last pushed a number (feed is hourly→real-time). */
  function ageMin(lastupdate, now) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(lastupdate || ''));
    if (!m) return null;
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);   // feed is HKT (UTC+8)
    const mins = Math.round((now - (t - 8 * 3600e3)) / 60000);
    return mins >= 0 ? mins : 0;
  }

  function ageLabel(mins) {
    if (mins == null) return '';
    if (mins < 1) return '剛剛更新';
    if (mins < 60) return `${mins} 分鐘前更新`;
    const h = Math.floor(mins / 60);
    if (h < 24) return `${h} 小時前更新`;
    return `${Math.floor(h / 24)} 日前更新`;
  }

  function facLabels(str) {
    return String(str || '').split('').map(c => FAC[c] || null).filter(Boolean);
  }

  function fmtDist(m) {
    if (!Number.isFinite(m)) return '';
    return m < 1000 ? Math.round(m) + ' 米' : (m / 1000).toFixed(1) + ' 公里';
  }

  return { FAC, VEH, VEH_ORDER, parse, dist, rank, index, vacancy, vacLabel, LABEL, ageMin, ageLabel, facLabels, fmtDist };
});
