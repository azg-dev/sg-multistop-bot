import test from 'node:test';
import assert from 'node:assert/strict';
import { sgParts } from '../tgcloud/lib/sgtime.js';

test('sgParts converts UTC to Singapore wall time', () => {
  // 2026-12-08 02:53:07 UTC = 10:53:07 SGT.
  const { date, time } = sgParts(Date.UTC(2026, 11, 8, 2, 53, 7));
  assert.equal(date, '12-08-2026');
  assert.equal(time, '10:53:07');
});

test('sgParts rolls over midnight correctly', () => {
  // 2026-12-08 20:00:00 UTC = 2026-12-09 04:00:00 SGT.
  const { date, time } = sgParts(Date.UTC(2026, 11, 8, 20, 0, 0));
  assert.equal(date, '12-09-2026');
  assert.equal(time, '04:00:00');
});
