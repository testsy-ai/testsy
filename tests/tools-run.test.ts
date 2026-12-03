// The whole engine driven through the tool-calling model client (src/model/tools-ask.ts, src/model/select.ts;
// docs/open-source-plan-2026-11-30.md, step 2a) with a fake provider behind it: the run ends the way it ends when the
// same answers are given to the engine directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Ask } from '../src/model/ask.js';
import { decisionCodec } from '../src/model/decision-tools.js';
import { modelFromEnv } from '../src/model/select.js';
import { v12DecisionSchema } from '../src/protocol/decision.js';
import { run, scripted } from './replay/desk-run.js';

const env = {
  QA_MODEL_PROTOCOL: 'tools',
  QA_MODEL_BASE_URL: 'https://models.example/v1',
  QA_MODEL: 'any-model',
};

/** A provider that gives the scripted model's answers the way a tool-calling provider gives them. */
function throughProvider(shape: 'split' | 'grouped') {
  const codec = decisionCodec(v12DecisionSchema, { split: shape === 'split' });
  const seen: { purpose: string; tool?: string; images: number; messages: number }[] = [];
  const model = scripted();
  const ask: Ask = async (prompt, input, purpose, images) => {
    const answer = await model(prompt, input, purpose, images);
    const fake = (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      const call = body.tools ? codec.toToolCall(answer) : undefined;
      seen.push({
        purpose,
        tool: call?.name,
        images: JSON.stringify(body.messages).split('data:image/png').length - 1,
        messages: body.messages.length,
      });
      const message = call
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_' + seen.length,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              },
            ],
          }
        : { role: 'assistant', content: JSON.stringify(answer) };
      return new Response(
        JSON.stringify({
          choices: [{ message }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
      );
    }) as typeof fetch;
    return modelFromEnv({ ...env, QA_MODEL_TOOLS: shape }, { fetch: fake })!.ask(
      prompt,
      input,
      purpose,
      images,
    );
  };
  return { ask, seen };
}

test('tools run: a whole run through a tool-calling provider ends like the same run asked directly', async () => {
  const direct = await run('$317', () => scripted());
  assert.equal(direct.result.status, 'passed', direct.result.error ?? '');
  for (const shape of ['split', 'grouped'] as const) {
    const provider = throughProvider(shape);
    const viaTools = await run('$317', () => provider.ask);
    assert.equal(viaTools.result.status, 'passed', viaTools.result.error ?? '');
    assert.deepEqual(viaTools.outcome, direct.outcome, shape);
    const decisions = provider.seen.filter((call) => call.tool);
    assert.deepEqual(
      decisions.map((call) => call.tool),
      ['capture_visual', 'finish'],
      'both controller decisions were tool calls',
    );
    assert.ok(decisions[0].images > 0, 'the decision call carries the screenshot');
    assert.ok(
      provider.seen.some((call) => !call.tool && call.purpose === 'plan'),
      'planning is a JSON call',
    );
  }
});

test('tools run: the environment chooses the client, and the built-in one stays the default', () => {
  assert.equal(modelFromEnv({}), undefined);
  assert.equal(modelFromEnv({ QA_MODEL_PROTOCOL: 'strict-schema' }), undefined);
  assert.throws(() => modelFromEnv({ QA_MODEL_PROTOCOL: 'xml' }), /strict-schema or tools/);
  assert.throws(
    () => modelFromEnv({ QA_MODEL_PROTOCOL: 'tools' }),
    /QA_MODEL_BASE_URL and QA_MODEL/,
  );
  assert.throws(() => modelFromEnv({ ...env, QA_MODEL_TOOLS: 'many' }), /split or grouped/);
  const client = modelFromEnv(env)!;
  assert.deepEqual(client.usage(), {
    protocol: 'tools',
    provider: 'compatible',
    model: 'any-model',
    tools: 'split',
    calls: 0,
    repairs: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    knownCostUsd: null,
  });
});
