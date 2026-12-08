import test from 'node:test';
import assert from 'node:assert/strict';
import {
  haversineM,
  coordMatrix,
  pathCost,
  nearestNeighbor,
  twoOpt,
  relocate,
  orderByCoords,
  orderByCost,
} from '../tgcloud/lib/geo.js';

test('haversineM: known Singapore pair', () => {
  // Central SG (1.3521, 103.8198) to Marina Bay (1.2833, 103.8607), ~8.9 km.
  const d = haversineM(1.3521, 103.8198, 1.2833, 103.8607);
  assert.ok(d > 8500 && d < 9500, `got ${d}`);
});

test('pathCost: roundtrip adds the return edge', () => {
  const m = [
    [0, 5],
    [7, 0],
  ];
  assert.equal(pathCost([0, 1], m), 5);
  assert.equal(pathCost([0, 1], m, { roundtrip: true }), 12);
});

test('nearestNeighbor: keeps stop 0 first, visits all', () => {
  const pts = [
    { lat: 1.3, lon: 103.8 },
    { lat: 1.31, lon: 103.8 },
    { lat: 1.3, lon: 103.81 },
    { lat: 1.29, lon: 103.79 },
  ];
  const m = coordMatrix(pts);
  const o = nearestNeighbor(m);
  assert.equal(o[0], 0);
  assert.deepEqual([...o].sort(), [0, 1, 2, 3]);
});

test('twoOpt: uncrosses a bad order (roundtrip)', () => {
  // Rectangle corners. Order [0,1,2,3] crosses; optimal roundtrip is 6.
  const pts = [
    { lat: 0, lon: 0 },
    { lat: 0, lon: 0.018 }, // ~2 km east
    { lat: 0.009, lon: 0 }, // ~1 km north
    { lat: 0.009, lon: 0.018 },
  ];
  const m = coordMatrix(pts);
  const before = pathCost([0, 1, 2, 3], m, { roundtrip: true });
  const o = twoOpt([0, 1, 2, 3], m, { roundtrip: true });
  const after = pathCost(o, m, { roundtrip: true });
  assert.equal(o[0], 0);
  assert.ok(after < before, `${after} should beat ${before}`);
  // Optimal loop: 2 + 1 + 2 + 1 km.
  assert.ok(after < 6800, `got ${after}`);
});

test('relocate: fixes greedy mistakes on asymmetric costs', () => {
  // Directed: 0->2 is slightly cheaper than 0->1, but 2->1 is terrible.
  const m = [
    [0, 2, 1.9],
    [2, 0, 1],
    [2, 10, 0],
  ];
  const nn = nearestNeighbor(m);
  assert.deepEqual(nn, [0, 2, 1]); // greedy trap
  const o = relocate(nn, m);
  assert.deepEqual(o, [0, 1, 2]);
  assert.equal(pathCost(o, m), 3);
});

test('orderByCoords and orderByCost never lose stops', () => {
  const pts = Array.from({ length: 8 }, (_, i) => ({
    lat: 1.3 + 0.005 * Math.sin(i * 2.1),
    lon: 103.8 + 0.005 * Math.cos(i * 1.7),
  }));
  const { order } = orderByCoords(pts);
  assert.equal(order[0], 0);
  assert.deepEqual([...order].sort(), [0, 1, 2, 3, 4, 5, 6, 7]);

  const m = coordMatrix(pts);
  const o2 = orderByCost(m, { roundtrip: true });
  assert.equal(o2[0], 0);
  assert.deepEqual([...o2].sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
});
