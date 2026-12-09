import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Food = require('../lib/food.js');
const DB = JSON.parse(readFileSync(new URL('../data/restaurants.json', import.meta.url)));

const MAONSHAN = { lat: 22.4246, lon: 114.2316 };

test('data/restaurants.json is a full, well-formed snapshot', () => {
  assert.ok(Array.isArray(DB), 'top level must be an array');
  assert.ok(DB.length > 15000, `expected >15000 licences, got ${DB.length}`);
  for (const r of DB.slice(0, 200)) {
    assert.ok(r.length >= 6 && r.length <= 7, 'row = [name, addr, type, lat, lon, tags, en?]');
    const [name, addr, type, lat, lon, tags] = r;
    assert.ok(typeof name === 'string' && name.length > 0, 'name');
    assert.ok(typeof addr === 'string', 'addr');
    assert.ok(['普', '小', '水'].includes(type), `type: ${type}`);
    assert.ok(lat > 22.1 && lat < 22.6, `lat out of HK: ${lat}`);
    assert.ok(lon > 113.8 && lon < 114.5, `lon out of HK: ${lon}`);
    assert.match(tags, /^[A-H]*$/, `tags: ${tags}`);
  }
  const types = new Set(DB.map(r => r[2]));
  assert.deepEqual([...types].sort(), ['小', '普', '水']);
});

test('parse turns snapshot rows into objects and drops broken rows', () => {
  const rows = Food.parse([
    ['大糖', '馬鞍山 鞍誠街28號', '小', 22.4248, 114.2333, 'A'],
    ['', 'x', '普', 22.42, 114.23, ''],
    ['無座標', 'y', '普', null, 114.2, ''],
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    name: '大糖', addr: '馬鞍山 鞍誠街28號', type: '小', typeCode: '小',
    lat: 22.4248, lon: 114.2333, tags: ['A'], en: '',
  });
});

test('rank sorts by metres, dedupes name+address, tolerates no origin', () => {
  const rows = Food.parse([
    ['B', 'x', '普', 22.43, 114.2316, ''],
    ['A', 'y', '普', 22.4247, 114.2316, ''],
    ['A', 'y', '普', 22.4247, 114.2316, ''],
  ]);
  const out = Food.rank(rows, MAONSHAN);
  assert.equal(out.length, 2);
  assert.equal(out[0].name, 'A');
  assert.ok(out[0].m < 50, 'nearest ~11 m, got ' + out[0].m);
  assert.equal(Food.rank(rows, null)[0].m, null);
});

test('search matches Chinese name, English name and address, case-insensitively for EN', () => {
  const rows = Food.parse([
    ['麥當勞', '馬鞍山 鞍誠街28號', '普', 22.4248, 114.2333, '', "McDonald's"],
    ['大糖', '馬鞍山 富輝花園', '小', 22.4249, 114.2337, 'A'],
  ]);
  assert.equal(Food.search(rows, '麥當勞').length, 1);
  assert.equal(Food.search(rows, 'mcdonald').length, 1);
  assert.equal(Food.search(rows, '富輝').length, 1);
  assert.equal(Food.search(rows, '不存在').length, 0);
  assert.equal(Food.search(rows, '  ').length, 2, 'blank term returns everything');
});

test('typeLabel and tagLabels map FEHD codes to Chinese', () => {
  assert.equal(Food.typeLabel('普'), '普通食肆');
  assert.equal(Food.typeLabel('小'), '小食食肆');
  assert.equal(Food.typeLabel('水'), '水上食肆');
  assert.equal(Food.typeLabel('?'), '');
  assert.deepEqual(Food.tagLabels(['A', 'G', 'H']), ['露天座位', '刺身', '壽司']);
  assert.deepEqual(Food.tagLabels(['Z']), []);
});

test('fmtDist switches to kilometres at 1000 m', () => {
  assert.equal(Food.fmtDist(0), '0 米');
  assert.equal(Food.fmtDist(999), '999 米');
  assert.equal(Food.fmtDist(1234), '1.2 公里');
  assert.equal(Food.fmtDist(null), '');
});

test('nearby list from the real snapshot at 馬鞍山 is dense but sane', () => {
  const rows = Food.rank(Food.parse(DB), MAONSHAN).slice(0, 40);
  assert.ok(rows.length === 40, 'should fill 40 rows');
  assert.ok(rows[0].m < 200, 'nearest 馬鞍山 licence should be <200 m, got ' + rows[0].m);
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].m >= rows[i - 1].m, 'must be sorted');
  const within600 = Food.rank(Food.parse(DB), MAONSHAN).filter(r => r.m <= 600).length;
  assert.ok(within600 > 50 && within600 < 200, '600 m count looks wrong: ' + within600);
});

test('real snapshot search finds McDonalds and KFC by English name', () => {
  const rows = Food.parse(DB);
  const mcd = Food.search(rows, '麥當勞');
  assert.ok(mcd.length > 100, 'expected >100 麥當勞, got ' + mcd.length);
  const kfc = Food.search(rows, 'KFC');
  assert.ok(kfc.length > 50, 'expected >50 KFC, got ' + kfc.length);
});
