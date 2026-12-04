import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRoute, routeFact } from '../src/device/seed.js';

test('route speed: plain, m/s, words, km/h, mph, none', () => {
  const sp = (s: string) => parseRoute(`35.6586,139.7454; 35.6600,139.7454${s}`).speed;
  assert.equal(sp(' @ 10'), 10);
  assert.equal(sp(' @ 10 m/s'), 10);
  assert.equal(sp(' @ 10 metres per second'), 10);
  assert.equal(sp(' @ 36 km/h'), 10);
  assert.equal(sp(' @ 22 mph'), 9.8);
  assert.equal(sp(''), 15);
});
test('route fact: its length and the time to cover it', () => {
  assert.match(
    routeFact(parseRoute('35.6586,139.7454; 35.6600,139.7454 @ 10 m/s')),
    /about 156 m, which takes about 16 s/,
  );
});
