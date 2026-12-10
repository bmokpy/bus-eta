/* Pure helpers for the TD headway snapshot (data/schedules.json).
   Classic script for the browser, CommonJS for `node --test`. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Sched = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DAY_NAME = { wk: '平日', sa: '星期六', su: '星期日' };
  const HKT = 8 * 3600e3;                 // 班次表只有 HK 時間，唔可以用裝置時區

  /** raw JSON → Map('K|87D' → {nv,cir,var,wk,sa,su}) with `.upd`. */
  function parse(raw) {
    const m = new Map();
    const src = (raw && raw.r) || {};
    for (const k of Object.keys(src)) m.set(k.toUpperCase(), src[k]);
    m.upd = (raw && raw.upd) || '';
    return m;
  }

  /** Index row (co + route number) → schedule entry, or null. */
  function lookup(map, co, route) {
    if (!map || !co || !route) return null;
    return map.get(String(co).toUpperCase() + '|' + String(route).toUpperCase()) || null;
  }

  /** 'wk' | 'sa' | 'su' for a timestamp (HK weekday, not device weekday). */
  function dayType(ts) {
    const t = ts == null ? Date.now() : ts;
    const wd = new Date(t + HKT).getUTCDay();
    return wd === 0 ? 'su' : wd === 6 ? 'sa' : 'wk';
  }

  /** 330 → '05:30'; 1458 → '00:18' (times past midnight wrap). */
  function fmtHM(min) {
    if (min == null || !Number.isFinite(Number(min))) return '';
    const t = ((Math.round(Number(min)) % 1440) + 1440) % 1440;
    return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
  }

  /** entry + day type → '平日 05:30–00:18 · 約 7 分鐘' ('' when it does not run). */
  function label(entry, day) {
    const arr = entry && entry[day];
    if (!Array.isArray(arr) || arr.length < 2) return '';
    const [first, last, hd] = arr;
    const base = DAY_NAME[day] + ' ' + fmtHM(first) + '–' + fmtHM(last);
    if (hd == null) return base;
    const mins = Number(hd);
    return base + (mins >= 60 ? ' · 約 ' + Math.round(mins / 60) + ' 小時' : ' · 約 ' + mins + ' 分鐘');
  }

  /** Headway spread for a tooltip: '4–12 分鐘' (falls back to ''). */
  function spread(entry, day) {
    const arr = entry && entry[day];
    if (!Array.isArray(arr) || arr.length < 5) return '';
    const [, , , lo, hi] = arr;
    if (!Number.isFinite(Number(lo)) || !Number.isFinite(Number(hi)) || hi <= lo) return '';
    return lo + '–' + hi + ' 分鐘';
  }

  /** Tags for a search row: 循環線 / 特別班次 (multiple GTFS variants). */
  function tags(entry) {
    if (!entry) return [];
    const out = [];
    if (entry.cir) out.push('循環線');
    if (entry.nv > 1) out.push('特別班次');
    return out;
  }

  return { DAY_NAME, parse, lookup, dayType, fmtHM, label, spread, tags };
});
