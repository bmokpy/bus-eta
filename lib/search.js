/* Pure helpers shared by both kinds of P2 search (route number / place name).
   Classic script for the browser, CommonJS for `node --test`. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Search = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** 0 = exact route number, 1 = prefix, 2 = number contains, -1 = no match. */
  function score(routeNumber, term) {
    const rn = String(routeNumber || '').toLowerCase();
    const t = String(term || '').toLowerCase();
    if (!rn || !t) return -1;
    if (rn === t) return 0;
    if (rn.startsWith(t)) return 1;
    if (rn.includes(t)) return 2;
    return -1;
  }

  const cmpNum = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true });

  /**
   * matches: [{score, r}] — r = {co, r, b}. nd(route) = metres to its nearest stop (or null).
   * Same rule for every query type: best score first, then nearest, then route number,
   * then operator; de-duped per operator|route|bound; never one operator in every slot.
   */
  function rank(opts) {
    const o = opts || {};
    const matches = o.matches || [];
    const nd = o.nd || (() => null);
    const cap = o.cap || 40;
    const perCo = o.perCo || 20;

    const best = new Map();
    for (const m of matches) {
      if (!m || !m.r) continue;
      const r = m.r;
      const k = r.co + '|' + r.r + '|' + r.b;
      const prev = best.get(k);
      if (!prev || m.score < prev.score) best.set(k, { score: m.score, r });
    }
    const all = [...best.values()];
    const dist = x => { const d = nd(x.r); return d == null || !Number.isFinite(d) ? Infinity : d; };
    all.sort((a, b) => a.score - b.score || dist(a) - dist(b)
      || cmpNum(a.r.r, b.r.r) || String(a.r.co).localeCompare(String(b.r.co)));

    // fair split first (at most perCo per operator), then top up with whatever is left
    const per = new Map();
    const first = [];
    const rest = [];
    for (const x of all) {
      const used = per.get(x.r.co) || 0;
      if (used >= perCo) { rest.push(x.r); continue; }
      per.set(x.r.co, used + 1);
      first.push(x.r);
    }
    return first.concat(rest).slice(0, cap);
  }

  /** [{key,n}] → one entry per key keeping the smallest sequence number. */
  function stopOrder(list) {
    const best = new Map();
    for (const x of list || []) {
      if (!x || !x.key) continue;
      const prev = best.get(x.key);
      if (!prev || x.n < prev.n) best.set(x.key, { key: x.key, n: x.n });
    }
    return [...best.values()].sort((a, b) => a.n - b.n);
  }

  return { score, rank, stopOrder };
});
