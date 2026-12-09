/* Pure helpers for the FEHD licensed-restaurant snapshot (data/restaurants.json).
   Classic script for the browser, CommonJS for `node --test`. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Food = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* 牌照類型：FEHD RL / RR / MR */
  const TYPES = { 普: '普通食肆', 小: '小食食肆', 水: '水上食肆' };
  /* 附加 tag：FEHD INFO_CODE（見 fehd.gov.hk/datagovhk/LP_Restaurants.xsd） */
  const TAGS = {
    A: '露天座位', B: '卡拉OK', C: '卡拉OK', D: 'ISO 22000',
    E: '生肉', F: '生蠔', G: '刺身', H: '壽司',
  };

  const num = v => (v == null || v === '' ? NaN : Number(v));

  /** Snapshot rows [name, addr, type, lat, lon, tags, en?] → objects. Drops broken rows. */
  function parse(raw) {
    const out = [];
    for (const r of raw || []) {
      if (!Array.isArray(r) || r.length < 6) continue;
      const name = String(r[0] || '').trim();
      const lat = num(r[3]), lon = num(r[4]);
      if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      out.push({
        name,
        addr: String(r[1] || '').trim(),
        type: String(r[2] || ''),
        typeCode: String(r[2] || ''),
        lat, lon,
        tags: String(r[5] || '').split(''),
        en: String(r[6] || '').trim(),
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

  /** Attach straight-line metres, drop exact duplicates (same name + address), nearest first. */
  function rank(rows, origin) {
    const seen = new Set();
    const out = [];
    for (const r of rows || []) {
      if (!r) continue;
      const k = r.name + '|' + r.addr;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(origin ? { ...r, m: dist(origin, r) } : { ...r, m: null });
    }
    out.sort((a, b) => (a.m ?? Infinity) - (b.m ?? Infinity) || a.name.localeCompare(b.name, 'zh-Hant'));
    return out;
  }

  /** Whole-territory filter: Chinese name, English name, address (either language). */
  function search(rows, term) {
    const q = String(term || '').trim().toLowerCase();
    if (!q) return (rows || []).slice();
    return (rows || []).filter(r =>
      r.name.toLowerCase().includes(q) ||
      (r.en && r.en.toLowerCase().includes(q)) ||
      (r.addr && r.addr.toLowerCase().includes(q)));
  }

  function typeLabel(code) {
    return TYPES[code] || '';
  }

  function tagLabels(codes) {
    return (codes || []).map(c => TAGS[c] || null).filter(Boolean);
  }

  function fmtDist(m) {
    if (!Number.isFinite(m)) return '';
    return m < 1000 ? Math.round(m) + ' 米' : (m / 1000).toFixed(1) + ' 公里';
  }

  return { TYPES, TAGS, parse, dist, rank, search, typeLabel, tagLabels, fmtDist };
});
