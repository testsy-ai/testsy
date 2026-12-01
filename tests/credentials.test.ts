import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadCredentials } from '../src/services/credentials.js';
import { openAIRedact, hasRegisteredSecrets } from '../src/common/redact.js';

const ok = (body: unknown) =>
  (async (_u: any, init: any) => {
    assert.match(String(init?.headers?.Authorization), /^Bearer job-token$/);
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;

test('no credentials named: nothing is fetched', async () => {
  const m = await loadCredentials(
    [],
    {} as NodeJS.ProcessEnv,
    (async () => {
      throw Error('must not fetch');
    }) as unknown as typeof fetch,
  );
  assert.equal(m.size, 0);
});

test('loads named credentials from the doorway with the job token and registers passwords for redaction', async () => {
  const env = {
    QA_CREDENTIALS_URL: 'http://control.internal/v1/jobs/j1/inputs/credentials',
    OPENAI_API_KEY: 'job-token',
  } as unknown as NodeJS.ProcessEnv;
  const m = await loadCredentials(
    [{ name: 'staff', username: 'ann@example.com' }],
    env,
    ok({
      credentials: [
        { name: 'staff', username: 'ann@example.com', password: 'S3cret-pass!' },
        { name: 'other', username: 'x', password: 'zzzz-zzzz' },
      ],
    }),
  );
  assert.equal(m.get('staff')?.password, 'S3cret-pass!');
  assert.equal(m.has('other'), false, 'only the named ones');
  assert.equal(hasRegisteredSecrets(), true);
  assert.equal(
    openAIRedact('{"value":"S3cret-pass!","text":"typed S3cret-pass! here"}'),
    '{"value":"[SECRET]","text":"typed [SECRET] here"}',
  );
  assert.equal(openAIRedact('ann@example.com'), 'ann@example.com', 'usernames are not secret');
});

test('a credential the run names but the source lacks is an error; no source is an error', async () => {
  const env = {
    QA_CREDENTIALS_URL: 'http://x/c',
    OPENAI_API_KEY: 'job-token',
  } as unknown as NodeJS.ProcessEnv;
  await assert.rejects(
    loadCredentials([{ name: 'gone', username: 'u' }], env, ok({ credentials: [] })),
    /Credential "gone" is not available/,
  );
  await assert.rejects(
    loadCredentials([{ name: 'a', username: 'u' }], {} as NodeJS.ProcessEnv),
    /no credential source/,
  );
  await assert.rejects(
    loadCredentials(
      [{ name: 'a', username: 'u' }],
      env,
      (async () => new Response('no', { status: 403 })) as unknown as typeof fetch,
    ),
    /HTTP 403/,
  );
});

test('a password with quotes or backslashes is scrubbed from JSON output too', async () => {
  const pw = 'Qu"ote\\Back9';
  await loadCredentials(
    [{ name: 'q', username: 'u' }],
    { QA_CREDENTIALS_URL: 'http://c/x', OPENAI_API_KEY: 'job-token' } as NodeJS.ProcessEnv,
    ok({ credentials: [{ name: 'q', username: 'u', password: pw }] }),
  );
  const out = openAIRedact(JSON.stringify({ typed: pw, nested: { v: 'x' + pw } }));
  assert.ok(!out.includes(pw) && !out.includes(JSON.stringify(pw).slice(1, -1)), out);
  assert.deepEqual(JSON.parse(out), { typed: '[SECRET]', nested: { v: 'x[SECRET]' } });
});
