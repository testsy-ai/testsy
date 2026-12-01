import { test } from 'node:test';
import assert from 'node:assert/strict';
import { siteLogOf } from '../src/report/model.js';

test('report logs: the engine site log becomes console and network tabs, capped and typed; nothing logged is null', () => {
  assert.equal(siteLogOf(undefined), null);
  assert.equal(siteLogOf({ console: [], network: [] }), null);
  const l = siteLogOf({
    console: [
      { at: 1200, level: 'error', text: 'Uncaught TypeError', url: 'https://shop.example/app.js' },
      { at: 'x', level: 'warning', text: 'w' },
    ],
    network: [...Array(320)].map((_, i) => ({
      at: i,
      method: 'GET',
      url: `https://shop.example/api/${i}`,
      status: i % 2 ? 500 : null,
      error: i % 2 ? null : 'net::ERR_FAILED',
    })),
  })!;
  assert.deepEqual(l.console[0], {
    at: 1200,
    level: 'error',
    text: 'Uncaught TypeError',
    url: 'https://shop.example/app.js',
  });
  assert.equal(l.console[1]!.at, null);
  assert.equal(l.console[1]!.url, null);
  assert.equal(l.network.length, 300);
  assert.deepEqual(
    l.network.slice(0, 2).map((n) => [n.status, n.error]),
    [
      [null, 'net::ERR_FAILED'],
      [500, null],
    ],
  );
  assert.deepEqual(l.device, []);
});
