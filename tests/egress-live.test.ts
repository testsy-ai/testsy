import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  egressConfig,
  detectBotWall,
  decideEgress,
  launchExtras,
  urlsInRequest,
  firstLoadWaits,
  PROXY_ERROR,
} from '../src/services/egress.js';
import {
  liveConfig,
  liveDue,
  livePlan,
  headerJson,
  IDLE_FRAME_MS,
  IDLE_STATE_MS,
} from '../src/web/browser/live.js';

const cfg = (env: Record<string, string>) => egressConfig(env as NodeJS.ProcessEnv);
const respond = (status: number, body: string, url = 'https://shop.example.au/') =>
  (async () =>
    new Response(body, {
      status,
      headers: { 'Content-Type': 'text/html' },
    })) as unknown as typeof fetch;

test('egress config: no proxy locally, credentials parsed and never echoed', () => {
  assert.equal(cfg({}).proxy, null);
  const c = cfg({
    QA_PROXY_URL: 'http://qa-user:p%40ss@203.0.113.9:8080',
    QA_PROXY_LABEL: 'Sydney ISP',
  });
  assert.deepEqual(c.proxy, {
    server: 'http://203.0.113.9:8080',
    username: 'qa-user',
    password: 'p@ss',
  });
  assert.equal(c.mode, 'auto');
  assert.equal(c.locale, 'en-AU');
  assert.equal(c.timezoneId, 'Australia/Sydney');
  assert.equal(c.label, 'Sydney ISP');
  assert.equal(cfg({ QA_PROXY_URL: 'ftp://x' }).proxy, null, 'unsupported scheme is ignored');
  assert.equal(cfg({ QA_PROXY_MODE: 'ALWAYS' }).mode, 'always');
  assert.equal(cfg({ QA_PROXY_MODE: 'weird' }).mode, 'auto');
});

test('bot walls: Cloudflare/Akamai/PerimeterX/DataDome pages and empty refusals are walls; ordinary pages are not', () => {
  assert.equal(
    detectBotWall(
      403,
      '<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>',
    ).blocked,
    true,
  );
  assert.equal(
    detectBotWall(200, '<title>Just a moment...</title>').blocked,
    true,
    'a 200 challenge page is still a wall',
  );
  assert.equal(
    detectBotWall(
      403,
      '<h1>Access Denied</h1><p>You don\'t have permission to access "http://www.officeworks.com.au/" on this server.</p><p>Reference #18.6f1d2c17.1760000000.2a3b4c5d</p>',
    ).blocked,
    true,
  );
  assert.equal(
    detectBotWall(
      403,
      '<html><body><div id="px-captcha"></div><script>window._pxAppId="PXabc"</script></body></html>',
    ).blocked,
    true,
  );
  assert.equal(
    detectBotWall(403, '<script src="https://ct.captcha-delivery.com/c.js"></script>').blocked,
    true,
  );
  assert.equal(
    detectBotWall(
      429,
      '<html><body><p>Too many requests. Complete the captcha to continue.</p></body></html>',
    ).blocked,
    true,
    'weak marker counts with a refusing status',
  );
  assert.equal(
    detectBotWall(403, '<html><body>Forbidden</body></html>').blocked,
    true,
    'a bare refusal has no site content',
  );
  const shop =
    '<html><head><title>Wireless headphones | Example Shop</title></head><body>' +
    '<p>Sign in to continue. This form is protected by reCAPTCHA.</p>'.repeat(40) +
    '</body></html>';
  assert.equal(
    detectBotWall(200, shop).blocked,
    false,
    'a legitimate page mentioning captcha is not a wall',
  );
  assert.equal(
    detectBotWall(404, '<title>Page not found</title>' + 'x'.repeat(2000)).blocked,
    false,
  );
  const own403 =
    '<html><head><title>Members only</title></head><body>' +
    '<p>This area needs a membership. Browse our catalogue instead.</p>'.repeat(60) +
    '</body></html>';
  assert.equal(
    detectBotWall(403, own403).blocked,
    false,
    'a full 403 page of the site itself is not a wall',
  );
});

test('decision: direct without a proxy; proxy only when the probe meets a wall; network failure stays direct', async () => {
  const none = cfg({});
  assert.deepEqual((await decideEgress('https://a.example/', none)).mode, 'direct');
  const c = cfg({ QA_PROXY_URL: 'http://u:p@proxy.example:3128', QA_PROXY_LABEL: 'AU exit' });
  const ok = await decideEgress('https://a.example/', c, {
    fetchImpl: respond(200, '<title>Home</title>' + 'x'.repeat(3000)),
  });
  assert.equal(ok.mode, 'direct');
  assert.equal(ok.probe?.status, 200);
  assert.equal(ok.exit, null);
  const wall = await decideEgress('https://a.example/', c, {
    fetchImpl: respond(403, '<title>Just a moment...</title>'),
  });
  assert.equal(wall.mode, 'proxy');
  assert.equal(wall.exit, 'AU exit');
  assert.equal(wall.locale, 'en-AU');
  assert.match(wall.reason, /bot wall/);
  assert.ok(
    !JSON.stringify(wall).includes('proxy.example') && !JSON.stringify(wall).includes(':p@'),
    'the decision never carries the proxy address or credentials',
  );
  const down = await decideEgress('https://a.example/', c, {
    fetchImpl: (async () => {
      throw Error('fetch failed: ECONNRESET');
    }) as unknown as typeof fetch,
  });
  assert.equal(down.mode, 'direct');
  assert.match(down.probe?.error ?? '', /ECONNRESET/);
  assert.equal(
    (
      await decideEgress(
        'https://a.example/',
        cfg({ QA_PROXY_URL: 'http://proxy.example:3128', QA_PROXY_MODE: 'always' }),
      )
    ).mode,
    'proxy',
  );
  assert.equal(
    (
      await decideEgress(
        'https://a.example/',
        cfg({ QA_PROXY_URL: 'http://proxy.example:3128', QA_PROXY_MODE: 'never' }),
      )
    ).mode,
    'direct',
  );
});

test('launch extras: nothing for direct runs; proxy, locale, timezone, channel and anti-automation flags for proxied runs', async () => {
  const c = cfg({ QA_PROXY_URL: 'http://u:p@proxy.example:3128' });
  assert.deepEqual(
    launchExtras({ mode: 'direct', reason: '', exit: null, locale: null, timezoneId: null }, c),
    { args: [] },
  );
  const x = launchExtras(
    await decideEgress(
      'https://a.example/',
      cfg({ QA_PROXY_URL: 'http://u:p@proxy.example:3128', QA_PROXY_MODE: 'always' }),
    ),
    c,
  );
  assert.deepEqual(x.proxy, { server: 'http://proxy.example:3128', username: 'u', password: 'p' });
  assert.equal(x.locale, 'en-AU');
  assert.equal(x.timezoneId, 'Australia/Sydney');
  assert.equal(x.channel, 'chromium');
  assert.ok(x.args.includes('--disable-blink-features=AutomationControlled'));
  assert.equal(
    launchExtras(
      await decideEgress(
        'https://a.example/',
        cfg({ QA_PROXY_URL: 'http://p.example:1', QA_PROXY_MODE: 'always', QA_PROXY_CHANNEL: '' }),
      ),
      cfg({ QA_PROXY_URL: 'http://p.example:1', QA_PROXY_CHANNEL: '' }),
    ).channel,
    undefined,
  );
});

test('live view: off without QA_LIVE_URL; the job token stands in; sends are rate-limited and only on change', () => {
  assert.equal(liveConfig({} as NodeJS.ProcessEnv), null);
  assert.equal(
    liveConfig({ QA_LIVE_URL: 'http://control.internal/v1/jobs/j1/live' } as NodeJS.ProcessEnv),
    null,
    'no token → off',
  );
  assert.deepEqual(
    liveConfig({
      QA_LIVE_URL: 'http://control.internal/v1/jobs/j1/live',
      OPENAI_API_KEY: 'tok',
    } as NodeJS.ProcessEnv),
    { url: 'http://control.internal/v1/jobs/j1/live', token: 'tok' },
  );
  assert.equal(
    liveDue({ lastSentAt: 0, now: 1000, minIntervalMs: 400, inFlight: false, changed: true }),
    true,
  );
  assert.equal(
    liveDue({ lastSentAt: 900, now: 1000, minIntervalMs: 400, inFlight: false, changed: true }),
    false,
    'too soon',
  );
  assert.equal(
    liveDue({ lastSentAt: 0, now: 1000, minIntervalMs: 400, inFlight: true, changed: true }),
    false,
    'one in flight',
  );
  assert.equal(
    liveDue({ lastSentAt: 0, now: 1000, minIntervalMs: 400, inFlight: false, changed: false }),
    false,
    'nothing new',
  );
});

test('urlsInRequest: start URL first, URLs written in the request, punctuation stripped, deduplicated, junk dropped', () => {
  const s =
    '1. Sign in at https://shop.example.au/login.\n2. Open https://admin.shop.example.au/posts/new and create a post titled "Hello".\n3. Go back to https://shop.example.au/login and check the post is listed (see https://admin.shop.example.au/posts/new).';
  assert.deepEqual(urlsInRequest('https://shop.example.au/login', s), [
    'https://shop.example.au/login',
    'https://admin.shop.example.au/posts/new',
  ]);
  assert.deepEqual(urlsInRequest('https://a.example/', 'No links here'), ['https://a.example/']);
});

test('live view slows to a state line and a rare poster frame when nobody is watching', () => {
  const base = {
    now: 100_000,
    lastSentAt: 0,
    lastFrameAt: 0,
    minIntervalMs: 250,
    inFlight: false,
    frameChanged: true,
    stateChanged: true,
  };
  assert.equal(livePlan({ ...base, watching: true }), 'frame');
  assert.equal(livePlan({ ...base, watching: true, frameChanged: false }), 'state');
  assert.equal(
    livePlan({ ...base, watching: true, lastSentAt: 99_900 }),
    'none',
    'full rate still spaced',
  );
  assert.equal(livePlan({ ...base, watching: false }), 'frame', 'first poster frame');
  assert.equal(
    livePlan({ ...base, watching: false, lastFrameAt: 100_000 - IDLE_FRAME_MS + 1 }),
    'state',
    'frames held back',
  );
  assert.equal(
    livePlan({
      ...base,
      watching: false,
      lastFrameAt: 100_000 - 1000,
      lastSentAt: 100_000 - IDLE_STATE_MS + 1,
    }),
    'none',
    'state every few seconds',
  );
  assert.equal(livePlan({ ...base, watching: false, inFlight: true }), 'none');
});

test('live state header is ASCII so a page title with a dash or emoji cannot break every send', () => {
  const state = {
    label: 'Click “Save”',
    tabs: [{ title: 'Profile photo — QA File Lab 📷', url: 'https://x.test/ü', active: true }],
  };
  const h = headerJson(state);
  assert.ok(/^[\x20-\x7e]*$/.test(h), h);
  assert.deepEqual(JSON.parse(h), state);
  assert.doesNotThrow(() => new Headers({ 'X-QA-Live-State': h }));
});

test('a failing live endpoint backs off instead of stopping the stream within seconds; a gone job stops it', async () => {
  const { LiveView } = await import('../src/web/browser/live.js');
  let n = 0,
    fail = true;
  const lv = new LiveView({
    url: 'http://x',
    token: 't',
    state: () => ({
      phase: 'test',
      step: 0,
      label: null,
      url: '',
      calls: 0,
      actions: 0,
      costUsd: null,
      checks: { verified: 0, total: 0 },
      captures: 0,
      elapsedMs: Date.now(),
    }),
    fetchImpl: (async () => {
      n++;
      if (fail) return new Response('busy', { status: 503 });
      return new Response('{"ok":true,"watching":true}', { status: 200 });
    }) as unknown as typeof fetch,
  });
  await new Promise((r) => setTimeout(r, 3000));
  assert.ok(!lv.stats.stopped, 'still running after 3 s of 503s');
  assert.ok(n <= 6, `backed off (${n} attempts)`);
  fail = false;
  await new Promise((r) => setTimeout(r, 4500));
  assert.ok(lv.stats.sent > 0, 'recovers once the endpoint answers');
  await lv.stop();
  let g = 0;
  const gone = new LiveView({
    url: 'http://x',
    token: 't',
    state: () => ({
      phase: 'test',
      step: 0,
      label: null,
      url: '',
      calls: 0,
      actions: 0,
      costUsd: null,
      checks: { verified: 0, total: 0 },
      captures: 0,
      elapsedMs: Date.now(),
    }),
    fetchImpl: (async () => {
      g++;
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch,
  });
  await new Promise((r) => setTimeout(r, 4000));
  assert.ok(gone.stats.stopped, `stopped after the job was gone (${g} attempts)`);
});

test('finished steps and check changes are posted in order to /live/step, once each', async () => {
  const { LiveView } = await import('../src/web/browser/live.js');
  const posts: { url: string; step: any; checks: any }[] = [];
  let items = [{ id: 'r1', text: 'Heading shows “Sign in”', status: 'open' as const }];
  const lv = new LiveView({
    url: 'http://c/v1/jobs/j1/live',
    token: 't',
    checks: () => items,
    state: () => ({
      phase: 'test',
      step: 0,
      label: null,
      url: '',
      calls: 0,
      actions: 0,
      costUsd: null,
      checks: { verified: 0, total: 1 },
      captures: 0,
      elapsedMs: 0,
    }),
    fetchImpl: (async (u: string, o: any) => {
      if (u.endsWith('/live/step'))
        posts.push({
          url: u,
          step: JSON.parse(o.headers['X-QA-Live-Step'] ?? 'null'),
          checks: JSON.parse(o.headers['X-QA-Live-Checks'] ?? 'null'),
        });
      return new Response('{"ok":true,"watching":true}', { status: 200 });
    }) as unknown as typeof fetch,
  });
  const meta = (n: number) => ({
    id: 'a' + n,
    n,
    label: 'Step ' + n,
    kind: 'click',
    status: 'passed',
    url: 'https://x.test/',
    navigated: false,
    tab: 0,
    at: new Date().toISOString(),
  });
  lv.step(meta(1));
  lv.step(meta(2));
  await new Promise((r) => setTimeout(r, 1200));
  items = [{ id: 'r1', text: 'Heading shows “Sign in”', status: 'verified' as any }];
  lv.step(meta(3));
  await lv.stop();
  const steps = posts.filter((p) => p.step).map((p) => p.step.id);
  assert.deepEqual(steps, ['a1', 'a2', 'a3']);
  const checks = posts.filter((p) => p.checks).map((p) => p.checks[0].status);
  assert.deepEqual(checks, ['open', 'verified']);
  assert.equal(posts.filter((p) => p.checks)[0].checks[0].text, 'Heading shows “Sign in”');
});

test('proxy manager: the chosen proxy is echoed (id, country, exit IP — never the address) and the fingerprint follows the exit', async () => {
  const env = {
    QA_PROXY_URL: 'http://u:secret@gw.example:12323',
    QA_PROXY_MODE: 'always',
    QA_PROXY_LOCALE: 'en-US',
    QA_PROXY_TIMEZONE: 'America/New_York',
    QA_PROXY_LABEL: 'United States (static ISP)',
    QA_PROXY_ID: 'px_abc',
    QA_PROXY_COUNTRY: 'us',
    QA_PROXY_EXIT_IP: '198.51.100.7',
    QA_PROXY_GEO: '40.7143,-74.0060',
  };
  const c = cfg(env);
  assert.deepEqual(c.meta, { id: 'px_abc', country: 'US', exitIp: '198.51.100.7' });
  assert.deepEqual(c.geo, { latitude: 40.7143, longitude: -74.006 });
  const d = await decideEgress('https://a.example/', c);
  assert.equal(d.mode, 'proxy');
  assert.deepEqual(d.proxy, { id: 'px_abc', country: 'US', exitIp: '198.51.100.7' });
  assert.equal(d.exit, 'United States (static ISP)');
  assert.ok(!JSON.stringify(d).includes('gw.example') && !JSON.stringify(d).includes('secret'));
  const x = launchExtras(d, c);
  assert.equal(x.locale, 'en-US');
  assert.equal(x.timezoneId, 'America/New_York');
  assert.deepEqual(x.geolocation, { latitude: 40.7143, longitude: -74.006 });
  // auto mode that stays direct still records which proxy was on standby
  const auto = await decideEgress('https://a.example/', cfg({ ...env, QA_PROXY_MODE: 'auto' }), {
    fetchImpl: respond(200, '<title>Home</title>' + 'x'.repeat(3000)),
  });
  assert.equal(auto.mode, 'direct');
  assert.equal(auto.proxy?.id, 'px_abc');
  assert.deepEqual(launchExtras(auto, c), { args: [] });
  assert.equal(cfg({ ...env, QA_PROXY_GEO: '999,1' }).geo, null, 'a bad location is ignored');
  assert.equal(
    cfg({ QA_PROXY_URL: 'http://u:p@x.example:1' }).meta,
    undefined,
    'legacy single proxy: no identity',
  );
});

test('first page load: a failed proxy tunnel is tried four more times, other network failures once', () => {
  assert.deepEqual(
    firstLoadWaits('Error: page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://a.example/'),
    [3000, 6000, 12000, 20000],
  );
  assert.deepEqual(
    firstLoadWaits('Error: page.goto: net::ERR_PROXY_CONNECTION_FAILED at https://a.example/'),
    [3000, 6000, 12000, 20000],
  );
  assert.deepEqual(
    firstLoadWaits('Error: page.goto: net::ERR_CONNECTION_RESET at https://a.example/'),
    [3000],
  );
  assert.deepEqual(firstLoadWaits('TimeoutError: page.goto: Timeout 30000ms exceeded.'), [3000]);
  assert.ok(!PROXY_ERROR.test('net::ERR_NAME_NOT_RESOLVED'));
});
