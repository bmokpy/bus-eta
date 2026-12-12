import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Wx = require('../lib/weather.js');

const RAW = {
  updateTime: '2026-12-12T08:50:00+08:00',
  generalSituation: '東北季候風正影響廣東沿岸。',
  weatherForecast: [
    { forecastDate: '20261212', week: '星期六', forecastWeather: '大致多雲，有一兩陣雨。',
      forecastMaxtemp: { value: 22, unit: 'C' }, forecastMintemp: { value: 19, unit: 'C' },
      forecastMaxrh: { value: 95, unit: 'percent' }, forecastMinrh: { value: 75, unit: 'percent' },
      ForecastIcon: 62, PSR: '低', forecastWind: '東至東北風4至5級。' },
    { forecastDate: '20261213', week: '星期日', forecastWeather: '天晴。',
      forecastMaxtemp: { value: 24, unit: 'C' }, forecastMintemp: { value: 18, unit: 'C' },
      forecastMaxrh: { value: 80, unit: 'percent' }, forecastMinrh: { value: 55, unit: 'percent' },
      ForecastIcon: 50, PSR: '低', forecastWind: '北風3級。' },
    { forecastDate: '20261214', week: '星期一', forecastWeather: '有雨。', PSR: '中' },
  ],
};

test('parse() normalises the HKO 9-day payload', () => {
  const f = Wx.parse(RAW);
  assert.equal(f.days.length, 3);
  const d0 = f.days[0];
  assert.equal(d0.date, '20261212');
  assert.equal(d0.md, '12月12日');
  assert.equal(d0.week, '星期六');
  assert.equal(d0.min, 19);
  assert.equal(d0.max, 22);
  assert.equal(d0.minrh, 75);
  assert.equal(d0.maxrh, 95);
  assert.equal(d0.psr, '低');
  assert.equal(d0.icon, 62);
  assert.equal(d0.desc, '大致多雲，有一兩陣雨。');
  assert.match(f.situation, /東北季候風/);
});

test('parse() tolerates a day without temperatures or humidity', () => {
  const d = Wx.parse(RAW).days[2];
  assert.equal(d.min, null);
  assert.equal(d.max, null);
  assert.equal(d.minrh, null);
  assert.equal(d.psr, '中');
  assert.equal(Wx.fmtTemp(d), '—');
});

test('parse() is safe on junk', () => {
  assert.deepEqual(Wx.parse(null).days, []);
  assert.deepEqual(Wx.parse({}).days, []);
  assert.equal(Wx.parse(null).situation, '');
});

test('fmtTemp() and fmtRh()', () => {
  const days = Wx.parse(RAW).days;
  assert.equal(Wx.fmtTemp(days[0]), '19–22°C');
  assert.equal(Wx.fmtTemp({ min: 20, max: 20 }), '20°C');
  assert.equal(Wx.fmtRh(days[0]), '75–95%');
  assert.equal(Wx.fmtRh({ minrh: 60, maxrh: 60 }), '60%');
  assert.equal(Wx.fmtRh({}), '');
});

test('icon() and desc() map HKO codes', () => {
  assert.equal(Wx.icon(50), '☀');
  assert.equal(Wx.icon(62), '☂');
  assert.equal(Wx.icon(9999), '☁');
  assert.equal(Wx.desc(80), '驟雨及雷暴');
  assert.equal(Wx.desc(9999), '');
});

test('dayLabel() marks 今天 and 明天 against the HK date', () => {
  const days = Wx.parse(RAW).days;
  // 2026-12-12 09:00 HKT
  const now = Date.parse('2026-12-12T09:00:00+08:00');
  assert.equal(Wx.dayLabel(days[0], now), '今天');
  assert.equal(Wx.dayLabel(days[1], now), '明天');
  assert.equal(Wx.dayLabel(days[2], now), '星期一');
  // after midnight in HK the first entry is still "today" only if the date matches
  const later = Date.parse('2026-12-13T01:00:00+08:00');
  assert.equal(Wx.dayLabel(days[0], later), '星期六');
  assert.equal(Wx.dayLabel(days[1], later), '今天');
});

test('rainChip() only surfaces meaningful rain probability', () => {
  assert.equal(Wx.rainChip('低'), '');
  assert.equal(Wx.rainChip('中'), '雨 中');
  assert.equal(Wx.rainChip('高'), '雨 高');
  assert.equal(Wx.rainChip(''), '');
});
