import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import {
  trackerPatterns,
  blockTrackers,
  topHosts,
  TRACKER_DOMAINS,
  type TrackerStats,
} from '../src/web/browser/trackers.js';

test('tracker patterns cover the domain, its subdomains and path-scoped entries', () => {
  const p = trackerPatterns(['doubleclick.net', 'facebook.com/tr']);
  assert.deepEqual(p, [
    '*://doubleclick.net/*',
    '*://*.doubleclick.net/*',
    '*://facebook.com/tr*',
    '*://*.facebook.com/tr*',
  ]);
  // UI the tests may need is never blocked as a whole host.
  for (const h of [
    'www.googletagmanager.com',
    'cdn.cookielaw.org',
    'consent.cookiebot.com',
    'js.stripe.com',
    'www.google.com',
    'www.youtube.com',
    'fonts.googleapis.com',
    'maps.googleapis.com',
    'www.facebook.com',
  ])
    for (const d of TRACKER_DOMAINS.filter((x) => !x.includes('/')))
      assert.ok(!(h === d || h.endsWith('.' + d)), h + ' is blocked by ' + d);
});

test('Chromium refuses tracker requests and the page still loads its own resources', async () => {
  const srv = createServer((req, res) => {
    if (req.url === '/app.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end('document.body.dataset.app="ok"');
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(
      '<!doctype html><body><script src="/app.js"></script><img src="https://www.google-analytics.com/collect?v=1"><script src="https://static.hotjar.com/c/hotjar-1.js"></script><img src="https://www.facebook.com/tr?id=1"></body>',
    );
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as any).port;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const stats: TrackerStats = { mode: 'block', blocked: 0, hosts: {} };
    await blockTrackers(page, stats);
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => document.body.dataset.app), 'ok');
    assert.equal(stats.blocked, 3);
    assert.deepEqual(Object.keys(topHosts(stats)).sort(), [
      'static.hotjar.com',
      'www.facebook.com',
      'www.google-analytics.com',
    ]);
  } finally {
    await browser.close();
    srv.close();
  }
});
