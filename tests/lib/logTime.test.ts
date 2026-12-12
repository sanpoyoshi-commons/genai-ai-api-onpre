import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatIsoWithOffset, isoTimeWithOffset } from '../../src/lib/logTime.js';

const instant = new Date('2026-12-12T09:00:00.123Z');

test('formatIsoWithOffset: UTC is written as +00:00, not Z', () => {
  assert.equal(formatIsoWithOffset(instant, 0), '2026-12-12T09:00:00.123+00:00');
});

test('formatIsoWithOffset: Asia/Tokyo (+09:00) shows local wall-clock time', () => {
  assert.equal(formatIsoWithOffset(instant, 540), '2026-12-12T18:00:00.123+09:00');
});

test('formatIsoWithOffset: negative and non-hour offsets', () => {
  assert.equal(formatIsoWithOffset(instant, -210), '2026-12-12T05:30:00.123-03:30');
  assert.equal(formatIsoWithOffset(instant, 345), '2026-12-12T14:45:00.123+05:45');
});

test('formatIsoWithOffset: crossing the date and year boundary', () => {
  const lateUtc = new Date('2026-12-31T20:00:00.000Z');
  assert.equal(formatIsoWithOffset(lateUtc, 540), '2027-01-01T05:00:00.000+09:00');
  const earlyUtc = new Date('2027-01-01T01:00:00.007Z');
  assert.equal(formatIsoWithOffset(earlyUtc, -300), '2026-12-31T20:00:00.007-05:00');
});

test('formatIsoWithOffset: the string parses back to the same instant', () => {
  for (const offset of [0, 540, -210, 345, -720, 840]) {
    assert.equal(new Date(formatIsoWithOffset(instant, offset)).getTime(), instant.getTime());
  }
});

test('formatIsoWithOffset: default offset follows the process time zone', () => {
  const s = formatIsoWithOffset(instant);
  assert.match(s, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
  assert.equal(new Date(s).getTime(), instant.getTime());
});

test('isoTimeWithOffset: returns a pino time fragment that is valid JSON', () => {
  const fragment = isoTimeWithOffset();
  assert.match(fragment, /^,"time":"[^"]+"$/);
  const { time } = JSON.parse(`{${fragment.slice(1)}}`) as { time: string };
  assert.ok(!Number.isNaN(new Date(time).getTime()));
  assert.match(time, /[+-]\d{2}:\d{2}$/);
});
