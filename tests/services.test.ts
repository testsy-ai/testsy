import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import {
  ServiceClient,
  loadServiceCatalog,
  serviceSource,
  serviceResponseSchema,
} from '../src/services/client.js';
import { serviceOperationSchema, v12DecisionSchema } from '../src/protocol/decision.js';
import { v10StructuredOutput } from '../src/model/structured-output.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  mailbox,
  site,
  platform,
  scenario,
  scriptedAsk,
  type Mailbox,
} from './helpers/v12-signup.js';

async function listen(server: any) {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return 'http://127.0.0.1:' + (server.address() as any).port;
}
async function run(mb: Mailbox, onFailure: 'stop' | 'retry' = 'stop') {
  const s = site(mb);
  const siteUrl = await listen(s);
  const p = platform(mb, () => siteUrl);
  const platformUrl = await listen(p);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-svc-')), 'run'),
    log: string[] = [];
  const prev = { url: process.env.QA_SERVICES_URL, token: process.env.QA_LIVE_TOKEN };
  process.env.QA_SERVICES_URL = platformUrl + '/jobs/j_test1/services';
  process.env.QA_LIVE_TOKEN = 'job-token-1';
  try {
    const { result } = await runV12(
      {
        url: siteUrl + '/',
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out, ask: scriptedAsk(log, onFailure), usage: () => ({ calls: log.length, costUsd: 0 }) },
    );
    return { result, out, log };
  } finally {
    if (prev.url === undefined) delete process.env.QA_SERVICES_URL;
    else process.env.QA_SERVICES_URL = prev.url;
    if (prev.token === undefined) delete process.env.QA_LIVE_TOKEN;
    else process.env.QA_LIVE_TOKEN = prev.token;
    s.close();
    p.close();
  }
}

test('email activation journey: catalog from the platform, identity typed into the form, service answer opened, verifier cites the exchange', async () => {
  const mb = mailbox();
  const { result, out } = await run(mb);
  assert.equal(
    result.status,
    'passed',
    JSON.stringify(
      { category: result.category, error: result.error, checks: result.audit?.checks },
      null,
      1,
    ),
  );
  assert.equal(result.engine, 'v12-services');
  assert.deepEqual((result as any).services, {
    origin: 'platform',
    tools: ['email.await', 'email.send'],
    calls: 1,
    failed: 0,
  });
  assert.equal(mb.calls.length, 1);
  assert.equal(mb.calls[0].auth, 'Bearer job-token-1');
  assert.match(mb.calls[0].prompt, /activation link/);
  assert.equal(mb.calls[0].body.timeoutMs, 120000);
  assert.deepEqual(mb.calls[0].body.params, { subjectContains: 'activate' });
  assert.ok(mb.tokens.has(mb.address), 'site registered the run mailbox, not an invented address');
  const files = await readdir(out);
  assert.ok(files.includes('services.json'));
  assert.ok(files.includes('service-exchanges.json'));
  const x = JSON.parse(await readFile(join(out, 'services', 'svc1.json'), 'utf8'));
  assert.equal(x.response.ok, true);
  assert.equal(x.response.extracted.links.length, 1);
  assert.equal(x.response.evidence.kind, 'email');
  const checks = JSON.parse(await readFile(join(out, 'checks.json'), 'utf8'));
  assert.deepEqual(
    checks.find((c: any) => c.id === 'email').sources,
    ['svc1'],
    'the verifier cited the service exchange',
  );
  const captures = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8'));
  assert.match(captures.find((c: any) => c.name === 'activeNotice').value, /is active/);
  const trace = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8'));
  assert.ok(
    trace.some((t: any) => t.action?.type === 'open' && /activate\?token=/.test(t.action.url)),
    'the activation link was opened in the browser',
  );
});

test('service failure: the exchange is recorded, the controller stops with the blocker, never a pass', async () => {
  const mb = mailbox();
  mb.delivered = false;
  const { result, out } = await run(mb);
  assert.notEqual(result.status, 'passed');
  // V11's stop handling asks the controller once more before accepting a stop, so the scripted controller may ask the service twice.
  const svc = (result as any).services;
  assert.equal(svc.origin, 'platform');
  assert.ok(svc.calls >= 1 && svc.calls <= 2, 'calls ' + svc.calls);
  assert.equal(svc.failed, svc.calls);
  const x = JSON.parse(await readFile(join(out, 'services', 'svc1.json'), 'utf8'));
  assert.equal(x.response.ok, false);
  assert.match(x.response.error, /No email arrived/);
});

test('repeated service failures end the run instead of burning the call budget', async () => {
  const mb = mailbox();
  mb.delivered = false;
  const { result } = await run(mb, 'retry');
  assert.equal(result.status, 'failed');
  assert.equal(result.category, 'evidence_failure');
  assert.match(String(result.error), /failed three times/);
  assert.equal(mb.calls.length, 3);
});

test('services client: unknown action, no endpoint, non-JSON and HTTP errors become ok=false exchanges; catalog loading; protocol', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'v12-svc-client-'));
  const catalog = [
    {
      service: 'sms',
      actions: [{ name: 'await', description: 'd' }],
      identity: { number: '+61400000000' },
    },
  ];
  const none = new ServiceClient('run-1', catalog, dir, null);
  assert.deepEqual(none.tools, [{ service: 'sms', action: 'await', description: 'd' }]);
  assert.deepEqual(none.identities, { sms: { number: '+61400000000' } });
  let x = await none.call({ service: 'email', action: 'await', prompt: 'p' });
  assert.equal(x.response.ok, false);
  assert.match(x.response.error!, /Unknown service action email.await/);
  x = await none.call({ service: 'sms', action: 'await', prompt: 'p' });
  assert.equal(x.response.ok, false);
  assert.match(x.response.error!, /No service endpoint/);
  const fake: typeof fetch = async (url) => {
    const u = String(url);
    assert.match(u, /^http:\/\/platform.test\/jobs\/j1\/services\/sms\//);
    if (u.endsWith('/boom')) return new Response('<html>', { status: 200 });
    if (u.endsWith('/await'))
      return new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 });
    return new Response(
      JSON.stringify({ ok: true, answer: 'code is 123456', extracted: { codes: ['123456'] } }),
      { status: 200 },
    );
  };
  const dir2 = await mkdtemp(join(tmpdir(), 'v12-svc-client2-'));
  const c = new ServiceClient(
    'run-1',
    [
      {
        service: 'sms',
        actions: [
          { name: 'await', description: 'd' },
          { name: 'boom', description: 'd' },
          { name: 'code', description: 'd' },
        ],
      },
    ],
    dir2,
    { base: 'http://platform.test/jobs/j1/services', token: 't' },
    undefined,
    fake,
  );
  x = await c.call({ service: 'sms', action: 'boom', prompt: 'p' });
  assert.match(x.response.error!, /non-JSON/);
  x = await c.call({ service: 'sms', action: 'await', prompt: 'p' });
  assert.match(x.response.error!, /HTTP 429.*rate limited/);
  x = await c.call({ service: 'sms', action: 'code', prompt: 'p' });
  assert.equal(x.response.ok, true);
  assert.deepEqual(x.response.extracted.codes, ['123456']);
  assert.equal(x.id, 'svc3');
  assert.equal((await readdir(join(dir, 'services'))).length, 2);
  assert.equal((await readdir(join(dir2, 'services'))).length, 3);
  assert.equal(c.evidence()[2].kind, 'service');
  assert.equal(c.summaries().length, 3);
  const fetchCatalog: typeof fetch = async () =>
    new Response(JSON.stringify({ services: catalog }), { status: 200 });
  assert.equal(
    (await loadServiceCatalog('r', [], { base: 'http://p', token: 't' }, fetchCatalog)).origin,
    'platform',
  );
  assert.deepEqual(
    await loadServiceCatalog(
      'r',
      [],
      { base: 'http://p', token: 't' },
      async () => new Response('', { status: 404 }),
    ),
    { catalog: [], origin: 'none' },
  );
  assert.equal((await loadServiceCatalog('r', catalog, null)).origin, 'request');
  assert.deepEqual(
    serviceSource({
      QA_SERVICES_URL: 'https://services-test-engine.testsy.dev/jobs/j1/services/',
      QA_LIVE_TOKEN: 'j',
    }),
    { base: 'https://services-test-engine.testsy.dev/jobs/j1/services', token: 'j' },
  );
  assert.equal(serviceSource({}), null);
  assert.throws(() => serviceResponseSchema.parse({ ok: true, extra: 1 }));
  assert.ok(
    serviceOperationSchema.parse({
      type: 'service',
      service: 'email',
      action: 'await',
      prompt: 'p',
      requirements: ['r'],
    }),
  );
  const d = {
    state: {
      page: 'p',
      subject: 's',
      phase: 'f',
      previousActionEffect: 'confirmed',
      effectEvidence: 'e',
    },
    goal: { requirementIds: ['r'], goal: 'g', progress: 'advanced', evidence: 'e' },
  };
  assert.ok(
    v12DecisionSchema.parse({
      ...d,
      next: {
        type: 'service',
        service: 'email',
        action: 'await',
        prompt: 'p',
        requirements: ['r'],
      },
    }),
  );
  assert.ok(
    !v12DecisionSchema.safeParse({
      ...d,
      next: {
        type: 'batch',
        operations: [
          { type: 'service', service: 'email', action: 'await', prompt: 'p', requirements: ['r'] },
        ],
      },
    }).success,
  );
  assert.ok(v12DecisionSchema.parse({ ...d, next: { type: 'finish' } }));
  // The model client converts the decision schema for strict structured output: every keyword must be one it supports (a live run failed on propertyNames).
  assert.ok(v10StructuredOutput(zodToJsonSchema(v12DecisionSchema), 'decide'));
});

test('botChallengeOn: challenge endpoints and wording count; a normal page that only loads the reCAPTCHA library does not', async () => {
  const { chromium } = await import('playwright');
  const { botChallengeOn } = await import('../src/run.js');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.route('**/*', (r) =>
    r.request().url().startsWith('data:') ? r.continue() : r.abort(),
  );
  try {
    await page.setContent(
      '<h1>Shop</h1><script src="https://db02.us-east-1.captcha.awswaf.com/db02/x/captcha.js"></script>',
    );
    assert.equal(await botChallengeOn(page), 'AWS WAF captcha on the page');
    await page.setContent(
      '<title>Just a moment...</title><p>Please verify you are human by completing the action below.</p>',
    );
    assert.match(String(await botChallengeOn(page)), /verify you are human/i);
    await page.setContent(
      '<h1>Sign in</h1><form><input name=email><button>Sign in</button></form><script src="https://www.google.com/recaptcha/api.js"></script>',
    );
    assert.equal(await botChallengeOn(page), null);
    await page.setContent('<h1>Access denied</h1><p>Your request was blocked.</p>');
    assert.match(String(await botChallengeOn(page)), /access denied|request was blocked/i);
  } finally {
    await browser.close();
  }
});
