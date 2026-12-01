import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

// The File Lab's Archived video notice (fixtures/file-lab/media.html) must appear even when the video's 404 comes back
// before the page's script has run — what happened through the proxy in release-check runs (2026-10-20): the page
// arrived in two chunks, the error event fired before the listener existed, and no notice was ever shown.
test('File Lab media: the archived-video notice shows even when the 404 beats the page script', async () => {
  const html = readFileSync('fixtures/file-lab/media.html', 'utf8'),
    cut = html.indexOf('<script>');
  assert.ok(cut > 0);
  let videoAsked: () => void = () => {};
  const asked = new Promise<void>((r) => {
    videoAsked = r;
  });
  const server = createServer(async (req, res) => {
    if (req.url?.startsWith('/files/archived')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('missing');
      videoAsked();
      return;
    }
    if (req.url === '/media.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.write(html.slice(0, cut)); // the video element arrives first …
      await Promise.race([asked, new Promise((r) => setTimeout(r, 3000))]);
      await new Promise((r) => setTimeout(r, 400)); // … and its 404 is back before the script below
      res.end(html.slice(cut));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${(server.address() as any).port}/media.html`);
    await page.waitForFunction(
      () =>
        document.getElementById('archived-status')?.textContent === 'This video is unavailable.',
      null,
      { timeout: 5000 },
    );
  } finally {
    await browser.close();
    server.close();
  }
});
