import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { chromium, type Page } from 'playwright';
import { actionReadiness } from '../src/web/browser/readiness.js';

async function fixture(
  handler: (url: string, res: ServerResponse) => void,
  run: (page: Page, url: string) => Promise<void>,
) {
  const sockets = new Set<any>(),
    server = createServer((req, res) => handler(req.url ?? '/', res));
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true }),
    page = await browser.newPage();
  try {
    await run(page, `http://127.0.0.1:${(server.address() as any).port}`);
  } finally {
    await browser.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  }
}
function html(res: ServerResponse, body: string) {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(body);
}

test('readiness returns early around500ms and exposes timing signals without page values', async () => {
  const browser = await chromium.launch(),
    page = await browser.newPage(),
    r = actionReadiness(page);
  try {
    await page.setContent(
      "<button onclick=\"document.querySelector('output').textContent='PRIVATE-RESULT-123'\">Update</button><output>Old</output>",
    );
    await r.before();
    await page.getByRole('button').click();
    const receipt = await r.settle();
    assert.equal(receipt.quiet, true);
    assert.ok(receipt.elapsedMs >= 500);
    assert.ok(receipt.elapsedMs < 1500);
    assert.ok(receipt.remainingMs > 0);
    assert.equal(receipt.pendingRequests, 0);
    assert.equal(await page.locator('output').innerText(), 'PRIVATE-RESULT-123');
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE|RESULT|Old|value|textContent/);
    const quick = await r.settle();
    assert.ok(quick.waitedMs < 100);
    assert.equal(quick.additionalWaitMs, quick.waitedMs);
  } finally {
    await r.dispose();
    await browser.close();
  }
});

test('the500ms snapshot remains pending until delayed API and later SPA mutation are quiet', async () => {
  await fixture(
    (url, res) => {
      if (url === '/api') {
        setTimeout(() => res.end('New record'), 650);
        return;
      }
      html(
        res,
        "<button onclick=\"fetch('/api').then(r=>r.text()).then(t=>setTimeout(()=>document.querySelector('output').textContent=t,150))\">Load</button><output>Old record</output>",
      );
    },
    async (page, url) => {
      const r = actionReadiness(page);
      try {
        await page.goto(url);
        await r.before();
        await page.getByRole('button').click();
        await page.waitForTimeout(500);
        const early = await r.snapshot();
        assert.equal(early.quiet, false);
        assert.ok(early.pendingRequests > 0);
        assert.equal(await page.locator('output').innerText(), 'Old record');
        const settled = await r.settle();
        assert.equal(settled.quiet, true);
        assert.equal(settled.pendingRequests, 0);
        assert.ok(settled.elapsedMs >= 1100);
        assert.ok(settled.waitedMs > 400);
        assert.equal(await page.locator('output').innerText(), 'New record');
        assert.doesNotMatch(JSON.stringify(settled), /New record|Old record/);
      } finally {
        await r.dispose();
      }
    },
  );
});

test('prior persistent requests do not gate a later action; current persistent requests stay bounded', async () => {
  await fixture(
    (url, res) => {
      if (url === '/persistent') return;
      html(
        res,
        '<button onclick="document.querySelector(\'output\').textContent=\'Changed\'">Change</button><button onclick="fetch(\'/persistent\')">Start request</button><output>Ready</output><script>fetch("/persistent")</script>',
      );
    },
    async (page, url) => {
      const r = actionReadiness(page);
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(100);
        await r.before();
        await page.getByRole('button', { name: 'Change', exact: true }).click();
        const old = await r.settle();
        assert.equal(old.quiet, true);
        assert.ok(old.priorPendingRequests >= 1);
        assert.ok(old.elapsedMs < 1800);
        await r.before();
        await page.getByRole('button', { name: 'Start request' }).click();
        await page.waitForTimeout(500);
        const before = await r.snapshot();
        assert.equal(before.quiet, false);
        const current = await r.settle();
        assert.equal(current.quiet, false);
        assert.equal(current.timedOut, true);
        assert.ok(current.pendingRequests >= 1);
        assert.equal(current.remainingMs, 0);
        assert.ok(current.elapsedMs >= 3000);
        assert.ok(current.waitedMs < 3000, 'settle uses only the remaining window, not a fresh3s');
      } finally {
        await r.dispose();
      }
    },
  );
});

test('visible finite animations wait while infinite decoration and offscreen busy UI do not block', async () => {
  const browser = await chromium.launch(),
    page = await browser.newPage(),
    r = actionReadiness(page);
  try {
    await page.setContent(
      '<style>@keyframes slide{from{transform:translateX(0)}to{transform:translateX(50px)}}.moving{animation:slide 850ms linear}i{display:block;width:10px;height:10px;animation:slide 1s infinite} [role=progressbar]{position:absolute;top:2000px}</style><button onclick="this.className=\'moving\'">Move</button><i></i><div role=progressbar>Busy elsewhere</div>',
    );
    await r.before();
    await page.getByRole('button').click();
    await page.waitForTimeout(500);
    const early = await r.snapshot();
    assert.equal(early.quiet, false);
    assert.ok(early.finiteAnimations! > 0);
    assert.equal(early.busyElements, 0);
    const settled = await r.settle();
    assert.equal(settled.quiet, true);
    assert.equal(settled.finiteAnimations, 0);
    assert.ok(settled.elapsedMs >= 750);
    assert.ok(settled.elapsedMs < 1800);
  } finally {
    await r.dispose();
    await browser.close();
  }
});

test('visible busy states and continual SPA mutations reach the cap as hints, never assertion results', async () => {
  const browser = await chromium.launch(),
    page = await browser.newPage(),
    r = actionReadiness(page, { timeoutMs: 900 });
  try {
    await page.setContent(
      "<button onclick=\"document.querySelector('div').setAttribute('aria-busy','true');window.t=setInterval(()=>document.querySelector('output').textContent=Date.now(),80)\">Process</button><div>Panel</div><output>Old</output>",
    );
    await r.before();
    await page.getByRole('button').click();
    const result = await r.settle();
    assert.equal(result.quiet, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.busyElements, 1);
    assert.ok(result.domQuietMs! < 400);
    assert.equal('passed' in result, false);
    assert.equal('failed' in result, false);
  } finally {
    await r.dispose();
    await browser.close();
  }
});

test('redirect/new-document requests and failed requests are tracked without stale DOM observers', async () => {
  await fixture(
    (url, res) => {
      if (url === '/redirect') {
        res.writeHead(302, { location: '/next' });
        res.end();
        return;
      }
      if (url === '/api') {
        setTimeout(() => res.end('Ready after redirect'), 700);
        return;
      }
      if (url === '/next') {
        html(
          res,
          '<output>Loading</output><script>fetch("/api").then(r=>r.text()).then(t=>document.querySelector("output").textContent=t);fetch("/failed").catch(()=>{})</script>',
        );
        return;
      }
      if (url === '/failed') {
        res.destroy();
        return;
      }
      html(res, '<h1>Start</h1>');
    },
    async (page, url) => {
      const r = actionReadiness(page);
      try {
        await page.goto(url);
        await r.before();
        await page.goto(url + '/redirect', { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(500);
        assert.equal((await r.snapshot()).quiet, false);
        const result = await r.settle();
        assert.equal(result.quiet, true);
        assert.equal(result.pendingRequests, 0);
        assert.ok(result.elapsedMs >= 1000);
        assert.equal(await page.locator('output').innerText(), 'Ready after redirect');
      } finally {
        await r.dispose();
      }
    },
  );
});

test('an action opening an event stream does not wait for that stream to end', async () => {
  await fixture(
    (url, res) => {
      if (url === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: keepalive\n\n');
        return;
      }
      html(res, '<button onclick="fetch(\'/events\')">Listen</button>');
    },
    async (page, url) => {
      const r = actionReadiness(page);
      try {
        await page.goto(url);
        await r.before();
        await page.getByRole('button').click();
        const result = await r.settle();
        assert.equal(result.quiet, true);
        assert.equal(result.pendingRequests, 0);
        assert.ok(result.elapsedMs < 1800);
      } finally {
        await r.dispose();
      }
    },
  );
});

test('a blocked page main thread cannot make browser signal probes exceed the bounded window', async () => {
  const browser = await chromium.launch(),
    page = await browser.newPage(),
    r = actionReadiness(page, { timeoutMs: 900 });
  try {
    await page.setContent('<p>Ready</p>');
    await r.before();
    await page.evaluate(() => {
      setTimeout(() => {
        const end = performance.now() + 1200;
        while (performance.now() < end) {}
      }, 0);
    });
    const began = Date.now(),
      result = await r.settle();
    assert.equal(result.quiet, false);
    assert.equal(result.timedOut, true);
    assert.ok(result.errors.some((e) => /probe timed out/.test(e)));
    assert.ok(Date.now() - began < 1150);
  } finally {
    await r.dispose();
    await browser.close();
  }
});

test('disposing removes browser listeners and DOM observer state; interrupted monitors stop waiting', async () => {
  const browser = await chromium.launch(),
    page = await browser.newPage(),
    before = ['request', 'requestfinished', 'requestfailed', 'response', 'framenavigated'].map(
      (n) => (page as any).listenerCount(n),
    );
  const controller = new AbortController(),
    r = actionReadiness(page, { signal: controller.signal });
  try {
    await page.setContent('<div aria-busy=true>Processing</div>');
    await r.before();
    assert.ok(
      await page.evaluate(() => Object.keys(window).some((k) => k.startsWith('__qaV10Readiness_'))),
    );
    controller.abort(Error('Stop test'));
    await assert.rejects(() => r.settle(), /Stop test/);
    await r.dispose();
    assert.deepEqual(
      ['request', 'requestfinished', 'requestfailed', 'response', 'framenavigated'].map((n) =>
        (page as any).listenerCount(n),
      ),
      before,
    );
    assert.equal(
      await page.evaluate(() => Object.keys(window).some((k) => k.startsWith('__qaV10Readiness_'))),
      false,
    );
    await assert.rejects(() => r.before(), /disposed/);
  } finally {
    await r.dispose();
    await browser.close();
  }
});
