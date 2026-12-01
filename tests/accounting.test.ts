import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runModel, accountingMode, budgetPreflight, ledgerFor } from '../src/model/run-model.js';

const transport: typeof fetch = async (url) => {
  if (String(url).endsWith('/input_tokens'))
    return new Response(JSON.stringify({ input_tokens: 500 }), { status: 200 });
  return new Response(
    JSON.stringify({
      id: 'resp_acc',
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '{"ok":true}' }],
        },
      ],
      usage: { input_tokens: 500, output_tokens: 20, input_tokens_details: { cached_tokens: 0 } },
    }),
    { status: 200 },
  );
};

test('accounting: each run keeps its own usage ledger; QA_LEDGER=shared keeps a cumulative one, with the same monitoring', async () => {
  assert.equal(accountingMode({}), 'run-only');
  assert.equal(accountingMode({ QA_LEDGER: 'shared' }), 'shared-ledger');
  assert.equal(accountingMode({ QA_LEDGER: 'run-only' }), 'run-only');
  assert.equal(accountingMode({ V11_LEDGER: 'run-only' }), 'run-only');
  const shared = resolve('.qa/spend.json'),
    before = existsSync(shared) ? statSync(shared).mtimeMs : 0;
  const prev = { env: process.env.QA_ENV, key: process.env.OPENAI_API_KEY };
  process.env.QA_ENV = 'production';
  process.env.OPENAI_API_KEY = 'synthetic-accounting-test-key';
  try {
    assert.equal(
      budgetPreflight().accounting,
      'run-only',
      'production has no shared-ledger preflight',
    );
    const out = await mkdtemp(join(tmpdir(), 'v12-acc-'));
    assert.equal(ledgerFor(out).path, join(out, 'usage-ledger.json'));
    const session = runModel(out, 'acc-run', 0.5, 3, new AbortController().signal, { transport });
    const value = await session.ask(
      'SYSTEM',
      {
        x: 1,
        responseSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
          additionalProperties: false,
        },
      },
      'decide',
    );
    assert.deepEqual(value, { ok: true });
    const usage: any = session.usage();
    assert.equal(usage.accounting, 'run-only');
    assert.equal(usage.calls, 1);
    assert.ok(usage.knownCostUsd > 0, 'token-accounted cost recorded');
    const ledger = JSON.parse(await readFile(join(out, 'usage-ledger.json'), 'utf8'));
    assert.equal(ledger.entries.length, 1);
    assert.equal(ledger.entries[0].state, 'settled');
    assert.equal(ledger.entries[0].generationId, 'resp_acc');
    assert.equal(
      existsSync(shared) ? statSync(shared).mtimeMs : 0,
      before,
      'shared ledger untouched in production',
    );
    // Per-run caps still bind: a 3-call run refuses its 4th reservation.
    await session.ask(
      'S',
      {
        x: 2,
        responseSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
          additionalProperties: false,
        },
      },
      'decide',
    );
    await session.ask(
      'S',
      {
        x: 3,
        responseSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
          additionalProperties: false,
        },
      },
      'decide',
    );
    await assert.rejects(
      session.ask(
        'S',
        {
          x: 4,
          responseSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
            additionalProperties: false,
          },
        },
        'decide',
      ),
    );
  } finally {
    if (prev.env === undefined) delete process.env.QA_ENV;
    else process.env.QA_ENV = prev.env;
    if (prev.key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prev.key;
  }
});
