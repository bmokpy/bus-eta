import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Search = require('../lib/search.js');

test('score() ranks exact before prefix before substring', () => {
  assert.equal(Search.score('87D', '87d'), 0);
  assert.equal(Search.score('87D', '87'), 1);
  assert.equal(Search.score('N87D', '87'), 2);
  assert.equal(Search.score('11', '87'), -1);
  assert.equal(Search.score('', '87'), -1);
});

test('rank() dedupes by operator|route|bound keeping the best score', () => {
  const m = [
    { score: 4, r: { co: 'K', r: '87D', b: 'O' } },
    { score: 0, r: { co: 'K', r: '87D', b: 'O' } },
    { score: 0, r: { co: 'K', r: '87D', b: 'I' } },
  ];
  const out = Search.rank({ matches: m, nd: () => 100 });
  assert.equal(out.length, 2, 'same bound twice, both directions kept');
  assert.equal(out[0].b, 'O');
  assert.equal(out[1].b, 'I');
});

test('rank() puts closer routes first inside the same score', () => {
  const m = [
    { score: 0, r: { co: 'K', r: '87D', b: 'O' } },
    { score: 0, r: { co: 'C', r: '87D', b: 'O' } },
  ];
  const out = Search.rank({ matches: m, nd: r => (r.co === 'C' ? 50 : 900) });
  assert.equal(out[0].co, 'C');
});

test('rank() never lets one operator fill every slot', () => {
  const m = [];
  for (let i = 0; i < 30; i++) m.push({ score: 3, r: { co: 'K', r: '9' + i, b: 'O' } });
  m.push({ score: 3, r: { co: 'C', r: '999X', b: 'O' } });
  const out = Search.rank({ matches: m, nd: () => 500, cap: 10, perCo: 5 });
  assert.equal(out.length, 10);
  assert.ok(out.some(r => r.co === 'C'), 'the minority operator still gets a slot');
});

test('rank() sorts numbers numerically, not lexically', () => {
  const m = [
    { score: 1, r: { co: 'K', r: '100', b: 'O' } },
    { score: 1, r: { co: 'K', r: '99', b: 'O' } },
  ];
  const out = Search.rank({ matches: m, nd: () => null });
  assert.deepEqual(out.map(r => r.r), ['99', '100']);
});

test('rank() tolerates empty input', () => {
  assert.deepEqual(Search.rank({ matches: [], nd: () => 0 }), []);
  assert.deepEqual(Search.rank({}), []);
});

test('stopOrder() dedupes groups and keeps the earliest sequence', () => {
  const out = Search.stopOrder([
    { key: 'a', n: 5 },
    { key: 'b', n: 2 },
    { key: 'a', n: 1 },
  ]);
  assert.deepEqual(out, [{ key: 'a', n: 1 }, { key: 'b', n: 2 }]);
});
