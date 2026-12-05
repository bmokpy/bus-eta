/* Pure fare helpers. Classic script for the browser, CommonJS for `node --test`. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Fare = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** KMB getstops payload → { fares:[number], flags:{overnight,racecourse,airport,special} } */
  function parseRoute(json) {
    const rows = json && json.data && json.data.routeStops;
    if (!Array.isArray(rows) || !rows.length) return null;
    const ordered = rows
      .map(r => ({ seq: Number(r.Seq) === 999 ? Infinity : Number(r.Seq), fare: Number(r.AirFare) }))
      .filter(r => Number.isFinite(r.fare))
      .sort((a, b) => a.seq - b.seq);
    if (!ordered.length) return null;
    const bo = (json.data.basicInfo || {});
    const flag = v => String(v || 'N').toUpperCase() === 'Y';
    return {
      fares: ordered.map(r => Math.round(r.fare * 10) / 10),
      flags: {
        overnight: flag(bo.Overnight),
        racecourse: flag(bo.Racecourse),
        airport: flag(bo.Airport),
        special: flag(bo.Special),
      },
    };
  }

  /** Fares are only trusted when the API and the index agree on the stop count. */
  function alignToStops(parsed, stopIdxList) {
    if (!parsed || !Array.isArray(stopIdxList)) return null;
    return parsed.fares.length === stopIdxList.length ? parsed.fares : null;
  }

  function fmtFare(n) {
    if (!Number.isFinite(n) || n <= 0) return '';
    const r = Math.round(n * 10) / 10;
    return '$' + (Number.isInteger(r) ? String(r) : r.toFixed(1));
  }

  /** Fare at a boarding position, or null when the array is missing that stop. */
  function legFare(fares, pos) {
    if (!Array.isArray(fares) || !Number.isInteger(pos) || pos < 0 || pos >= fares.length) return null;
    const v = fares[pos];
    return Number.isFinite(v) && v > 0 ? v : null;
  }

  function journeyFare(list) {
    const vals = (list || []).filter(v => Number.isFinite(v) && v > 0);
    return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) * 10) / 10 : null;
  }

  return { parseRoute, alignToStops, fmtFare, legFare, journeyFare };
});
