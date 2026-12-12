/* Pure helpers for HKO's 9-day forecast (dataType=fnd).
   Classic script for the browser, CommonJS for `node --test`. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Wx = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* BMP dingbats, not emoji: they render in every font stack */
  const ICON = { 50: '☀', 51: '☀', 52: '☁', 53: '☁', 54: '☂', 60: '☂', 61: '☂', 62: '☂', 63: '☂', 64: '☂', 65: '☂',
    70: '☁', 71: '☁', 72: '☁', 73: '☁', 74: '☁', 75: '☁', 76: '☁', 77: '☁',
    80: '⚡', 81: '⚡', 82: '⚡', 83: '⚡', 84: '⚡', 85: '⚡', 90: '☀', 91: '❄', 92: '☂', 93: '≋' };
  const DESC = { 50: '天晴', 51: '間有陽光', 52: '多雲', 53: '多雲', 54: '有幾陣雨', 60: '有雨', 61: '有雨',
    62: '大雨', 63: '大雨', 64: '大雨', 65: '大雨', 70: '有霧', 71: '有霧', 72: '有霧', 73: '有霧', 74: '有霧',
    75: '有霧', 76: '有霧', 77: '有霧', 80: '驟雨及雷暴', 81: '驟雨及雷暴', 82: '驟雨及雷暴', 83: '驟雨及雷暴',
    84: '驟雨及雷暴', 85: '驟雨及雷暴', 90: '酷熱', 91: '寒冷', 92: '潮濕', 93: '大風' };

  const HKT = 8 * 3600e3;
  const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

  const icon = code => ICON[code] || '☁';
  const desc = code => DESC[code] || '';

  /** raw fnd JSON → {upd, situation, days:[…]} */
  function parse(raw) {
    const out = { upd: (raw && raw.updateTime) || '', situation: (raw && raw.generalSituation) || '', days: [] };
    for (const d of (raw && raw.weatherForecast) || []) {
      const date = String(d.forecastDate || '');
      const md = /^\d{8}$/.test(date) ? Number(date.slice(4, 6)) + '月' + Number(date.slice(6, 8)) + '日' : date;
      out.days.push({
        date,
        md,
        week: d.week || '',
        desc: (d.forecastWeather || '').trim(),
        wind: (d.forecastWind || '').trim(),
        min: num(d.forecastMintemp && d.forecastMintemp.value),
        max: num(d.forecastMaxtemp && d.forecastMaxtemp.value),
        minrh: num(d.forecastMinrh && d.forecastMinrh.value),
        maxrh: num(d.forecastMaxrh && d.forecastMaxrh.value),
        psr: (d.PSR || '').trim(),
        icon: d.ForecastIcon != null ? d.ForecastIcon : null,
      });
    }
    return out;
  }

  function fmtTemp(day) {
    if (!day || (day.min == null && day.max == null)) return '—';
    if (day.min == null || day.min === day.max) return (day.max == null ? day.min : day.max) + '°C';
    return day.min + '–' + day.max + '°C';
  }

  function fmtRh(day) {
    if (!day || (day.minrh == null && day.maxrh == null)) return '';
    if (day.minrh == null || day.minrh === day.maxrh) return (day.maxrh == null ? day.minrh : day.maxrh) + '%';
    return day.minrh + '–' + day.maxrh + '%';
  }

  const hkKey = ms => new Date(ms + HKT).toISOString().slice(0, 10).replace(/-/g, '');

  /** '今天' / '明天' / 星期X for a forecast day, compared in HK time. */
  function dayLabel(day, nowMs) {
    const now = nowMs == null ? Date.now() : nowMs;
    if (day && day.date === hkKey(now)) return '今天';
    if (day && day.date === hkKey(now + 864e5)) return '明天';
    return (day && day.week) || '';
  }

  /** '雨 中' / '雨 高' — 低 is the default, so it is not worth a chip. */
  function rainChip(psr) {
    const p = String(psr || '').trim();
    return p && p !== '低' ? '雨 ' + p : '';
  }

  return { ICON, DESC, icon, desc, parse, fmtTemp, fmtRh, dayLabel, rainChip };
});
