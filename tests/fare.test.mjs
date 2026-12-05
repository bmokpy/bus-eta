import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Fare = require('../lib/fare.js');
const FIX = JSON.parse(readFileSync(new URL('./fixtures/kmb-58M.json', import.meta.url)));

test('parseRoute returns fares ordered by Seq, 999 last', () => {
  const p = Fare.parseRoute(FIX);
  assert.deepEqual(p.fares, [10.8, 10.8, 5.8, 5.8, 0]);
  assert.equal(p.flags.overnight, false);
});

test('parseRoute returns null when the API payload is broken', () => {
  assert.equal(Fare.parseRoute({}), null);
  assert.equal(Fare.parseRoute({ data: { routeStops: [] } }), null);
});

test('fmtFare drops trailing .0 and keeps one decimal', () => {
  assert.equal(Fare.fmtFare(10.8), '$10.8');
  assert.equal(Fare.fmtFare(5), '$5');
  assert.equal(Fare.fmtFare(0), '');
});

test('alignToStops refuses mismatched lengths', () => {
  const p = Fare.parseRoute(FIX);
  assert.equal(Fare.alignToStops(p, [0, 1, 2, 3, 4]), p.fares);
  assert.equal(Fare.alignToStops(p, [0, 1, 2]), null);
});

test('journeyFare sums legs and ignores zeros', () => {
  assert.equal(Fare.journeyFare([10.8, 5.8]), 16.6);
  assert.equal(Fare.journeyFare([10.8, null, 0]), 10.8);
  assert.equal(Fare.journeyFare([null, null]), null);
});

test('legFare picks the boarding stop and rejects bad positions', () => {
  const p = Fare.parseRoute(FIX);
  assert.equal(Fare.legFare(p.fares, 0), 10.8);
  assert.equal(Fare.legFare(p.fares, 2), 5.8);
  assert.equal(Fare.legFare(p.fares, 4), null);   // terminus = $0
  assert.equal(Fare.legFare(p.fares, 99), null);
  assert.equal(Fare.legFare(null, 0), null);
});
