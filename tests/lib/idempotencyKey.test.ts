import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { buildIdempotencyKey } from '../../src/lib/exapp/idempotencyKey.js';
import type { HistoryKey } from '../../src/repositories/invokeHistoryRepository.js';

const base: HistoryKey = {
  teamId: 'team-1',
  exAppId: 'app-1',
  userId: 'user-secret-id',
  createdDate: new Date('2026-06-02T00:00:00.000Z'),
};

test('the same history key gives the same value', () => {
  const again: HistoryKey = { ...base, createdDate: new Date(base.createdDate.getTime()) };
  assert.equal(buildIdempotencyKey(base), buildIdempotencyKey(again));
});

test('a different teamId, exAppId, userId or createdDate gives a different value', () => {
  const v = buildIdempotencyKey(base);
  assert.notEqual(buildIdempotencyKey({ ...base, teamId: 'team-2' }), v);
  assert.notEqual(buildIdempotencyKey({ ...base, exAppId: 'app-2' }), v);
  assert.notEqual(buildIdempotencyKey({ ...base, userId: 'user-other' }), v);
  assert.notEqual(buildIdempotencyKey({ ...base, createdDate: new Date('2026-06-02T00:00:00.001Z') }), v);
});

test('values that would collide under plain concatenation stay distinct', () => {
  const a = buildIdempotencyKey({ ...base, teamId: 'a:b', exAppId: 'c' });
  const b = buildIdempotencyKey({ ...base, teamId: 'a', exAppId: 'b:c' });
  const c = buildIdempotencyKey({ ...base, teamId: 'ab', exAppId: 'c' });
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.notEqual(b, c);
});

test('the value is 64 hex characters and does not contain the userId', () => {
  const v = buildIdempotencyKey(base);
  assert.match(v, /^[0-9a-f]{64}$/);
  assert.equal(v.includes(base.userId), false);
});

test('the value is sha256 of the JSON array of the four fields with an ISO 8601 date', () => {
  const material = JSON.stringify(['team-1', 'app-1', 'user-secret-id', '2026-06-02T00:00:00.000Z']);
  const expected = createHash('sha256').update(material, 'utf8').digest('hex');
  assert.equal(buildIdempotencyKey(base), expected);
});

test('an invalid createdDate throws', () => {
  assert.throws(() => buildIdempotencyKey({ ...base, createdDate: new Date('not a date') }), RangeError);
});
