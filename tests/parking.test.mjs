import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const P = require('../lib/parking.js');
const DB = JSON.parse(readFileSync(new URL('../data/carparks.json', import.meta.url)));

const MAONSHAN = { lat: 22.4246, lon: 114.2316 };

test('data/carparks.json is a well-formed snapshot', () => {
  assert.ok(Array.isArray(DB), 'top level must be an array');
  assert.ok(DB.length >= 400, `expected >=400 car parks, got ${DB.length}`);
  for (const r of DB.slice(0, 300)) {
    assert.ok(r.length >= 9 && r.length <= 10, 'row = [id, name, addr, lat, lon, height, price, fac, spaces, fee?]');
    const [id, name, addr, lat, lon, height, price, fac, spaces] = r;
    assert.ok(typeof id === 'string' && id.length > 0, 'id');
    assert.ok(typeof name === 'string' && name.length > 0, 'name');
    assert.ok(typeof addr === 'string', 'addr');
    assert.ok(lat > 22.1 && lat < 22.6, `lat out of HK: ${lat}`);
    assert.ok(lon > 113.8 && lon < 114.5, `lon out of HK: ${lon}`);
    assert.ok(height === null || height > 1.4, `height must be a real limit, got ${height}`);
    assert.ok(price === null || price > 0, `price, got ${price}`);
    assert.match(fac, /^[deuwv]*$/, `fac: ${fac}`);
    assert.ok(spaces === null || spaces >= 0, `spaces, got ${spaces}`);
  }
  const ids = new Set(DB.map(r => r[0]));
  assert.equal(ids.size, DB.length, 'park ids must be unique');
  assert.ok(DB.filter(r => /[\u4e00-\u9fff]/.test(r[1])).length > DB.length * 0.9, 'zh_TW names expected');
});

test('parse drops broken rows and keeps optional fields nullable', () => {
  const rows = P.parse([
    ['27', '油麗商場停車場', '油塘', 22.29851, 114.2374, 2, 17, 'de', 11, ''],
    ['', 'x', 'y', 22.3, 114.2, 2, 17, '', 5, ''],
    ['30', '', 'y', 22.3, 114.2, 2, 17, '', 5, ''],
    ['31', '無座標', 'y', null, 114.2, 2, 17, '', 5, ''],
    ['32', '冇高度', 'y', 22.3, 114.2, null, null, 'e', null],
  ]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    id: '27', name: '油麗商場停車場', addr: '油塘', lat: 22.29851, lon: 114.2374,
    h: 2, price: 17, fac: 'de', spaces: 11, fee: '',
  });
  assert.equal(rows[1].h, null);
  assert.equal(rows[1].price, null);
  assert.equal(rows[1].spaces, null);
  assert.equal(rows[1].fee, '');
});

test('rank sorts by metres, dedupes by park id, tolerates no origin', () => {
  const rows = P.parse([
    ['b', 'B', 'x', 22.43, 114.2316, null, null, '', null],
    ['a', 'A', 'y', 22.4247, 114.2316, null, null, '', null],
    ['a', 'A', 'y', 22.4247, 114.2316, null, null, '', null],
  ]);
  const out = P.rank(rows, MAONSHAN);
  assert.equal(out.length, 2);
  assert.equal(out[0].name, 'A');
  assert.ok(out[0].m < 50, 'nearest ~11 m, got ' + out[0].m);
  assert.equal(P.rank(rows, null)[0].m, null);
});

test('vacancy honours type A / B / C and the -1 "no data" sentinel', () => {
  const A = P.vacancy([{ vacancy_type: 'A', vacancy: 43, lastupdate: '2026-12-10 01:00:00' }], 170);
  assert.equal(A.state, 'ok');
  assert.equal(A.n, 43);
  assert.equal(A.total, 170);
  assert.equal(P.vacLabel(A), '43');

  const full = P.vacancy([{ vacancy_type: 'A', vacancy: 0 }]);
  assert.equal(full.state, 'full');
  assert.equal(P.vacLabel(full), '滿');

  const openB = P.vacancy([{ vacancy_type: 'B', vacancy: 1 }]);
  assert.equal(openB.state, 'open');
  assert.equal(P.vacLabel(openB), '有車位');

  assert.equal(P.vacancy([{ vacancy_type: 'B', vacancy: 0 }]).state, 'full');
  assert.equal(P.vacancy([{ vacancy_type: 'C', vacancy: 0 }]).state, 'closed');
  assert.equal(P.vacLabel(P.vacancy([{ vacancy_type: 'C', vacancy: 0 }])), '關閉');
  assert.equal(P.vacancy([{ vacancy_type: 'A', vacancy: -1 }]).state, 'unknown');
  assert.equal(P.vacLabel(P.vacancy([{ vacancy_type: 'B', vacancy: -1 }])), '未提供');
  assert.equal(P.vacancy([], 20).state, 'none');
  assert.equal(P.vacLabel(P.vacancy(undefined)), '冇資料');
});

test('vacancy prefers the HOURLY entry when a park publishes several', () => {
  const v = P.vacancy([
    { vacancy_type: 'A', vacancy: 5, category: 'MONTHLY' },
    { vacancy_type: 'A', vacancy: 61, category: 'HOURLY' },
  ]);
  assert.equal(v.n, 61);
  const noCat = P.vacancy([{ vacancy_type: 'A', vacancy: 7 }]);
  assert.equal(noCat.n, 7);
});

test('index is keyed by park_Id so a park with no live entry simply misses', () => {
  const map = P.index([{ park_Id: '27', privateCar: [{ vacancy_type: 'A', vacancy: 4 }] }, { privateCar: [] }]);
  assert.deepEqual(Object.keys(map), ['27']);
  assert.equal(P.vacancy((map['27'] || {}).privateCar).n, 4);
  assert.equal(P.vacancy((map['99'] || {}).privateCar).state, 'none');
});

test('ageMin treats lastupdate as HKT wall-clock', () => {
  const now = Date.UTC(2026, 11, 10, 1, 30, 0);        // 09:30 HKT
  assert.equal(P.ageMin('2026-12-10 09:00:00', now), 30);
  assert.equal(P.ageMin('2026-12-09 23:00:00', now), 630);
  assert.equal(P.ageMin('garbage', now), null);
  assert.equal(P.ageMin('2026-12-10 10:00:00', now), 0, 'future stamp clamps to 0');
  assert.equal(P.ageLabel(0), '剛剛更新');
  assert.equal(P.ageLabel(45), '45 分鐘前更新');
  assert.equal(P.ageLabel(150), '2 小時前更新');
  assert.equal(P.ageLabel(60 * 50), '2 日前更新');
});

test('facLabels and fmtDist', () => {
  assert.deepEqual(P.facLabels('edv'), ['EV充電', '傷健位', '代客泊車']);
  assert.deepEqual(P.facLabels(''), []);
  assert.deepEqual(P.facLabels('z'), []);
  assert.equal(P.fmtDist(0), '0 米');
  assert.equal(P.fmtDist(1234), '1.2 公里');
  assert.equal(P.fmtDist(null), '');
});

test('real snapshot near 馬鞍山 / 荃灣 is dense and sorted', () => {
  const rows = P.rank(P.parse(DB), MAONSHAN);
  assert.ok(rows[0].m < 500, 'nearest 馬鞍山 car park <500 m, got ' + rows[0].m);
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].m >= rows[i - 1].m, 'must be sorted');
  const within1km = rows.filter(r => r.m <= 1000).length;
  assert.ok(within1km >= 4 && within1km < 40, '1 km count looks wrong: ' + within1km);
  const tsuen = P.rank(P.parse(DB), { lat: 22.3714, lon: 114.1135 });
  assert.ok(tsuen.filter(r => r.m <= 1000).length > within1km, '荃灣 should be denser than 馬鞍山');
});
