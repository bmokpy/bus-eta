import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const F = JSON.parse(readFileSync(new URL('../data/toilets.json', import.meta.url)));

test('toilets.json covers FEHD + MTR, 6 fields each', () => {
  assert.ok(Array.isArray(F));
  assert.ok(F.length > 850, `expected >850 records (806 FEHD + ~90 MTR), got ${F.length}`);
  for (const t of F) {
    assert.equal(t.length, 6, 'record = [name, addr, lat, lon, hours, kind]');
    const [name, addr, lat, lon, hours, kind] = t;
    assert.ok(typeof name === 'string' && name.length > 1);
    assert.ok(typeof addr === 'string');
    assert.ok(lat > 22.1 && lat < 22.6, `lat out of HK range: ${lat}`);
    assert.ok(lon > 113.8 && lon < 114.5, `lon out of HK range: ${lon}`);
    assert.ok(typeof hours === 'string');
    assert.ok(kind === 'FEHD' || kind === 'MTR', `bad kind ${kind}`);
  }
});

test('both sources present, no duplicate coordinates', () => {
  const kinds = new Set(F.map(t => t[5]));
  assert.ok(kinds.has('FEHD') && kinds.has('MTR'));
  const seen = new Set();
  for (const [, , lat, lon] of F) {
    const k = `${lat},${lon}`;
    assert.ok(!seen.has(k), `duplicate coordinate ${k}`);
    seen.add(k);
  }
});
