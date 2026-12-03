// The tool-calling model client (src/model/tools-ask.ts; docs/open-source-plan-2026-11-30.md, step 2a), against a fake
// provider: what is sent, how the answer is read, and the repair round.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { v12DecisionSchema } from '../src/protocol/decision.js';
import { toolsAsk } from '../src/model/tools-ask.js';

const state = {
  page: 'Desk',
  subject: 'desk',
  phase: 'reading',
  previousActionEffect: 'confirmed',
  effectEvidence: 'the page shows the desk',
};
const goal = {
  requirementIds: ['open'],
  goal: 'open the link',
  progress: 'advanced',
  evidence: 'link',
};
const fact = { description: 'open', target: 'link', value: null, expectedEffect: 'new tab' };
const clickArgs = { state, goal, ref: 'e7', requirements: ['open'], fact, checkpoint: true };
const decisionInput = {
  responseSchema: zodToJsonSchema(v12DecisionSchema),
  turn: 3,
  observation: { url: 'https://example.test/', elements: [{ ref: 'e7', name: 'Open' }] },
};
const toolReply = (name: string, args: unknown, id = 'call_1') => ({
  choices: [
    {
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
    },
  ],
  usage: {
    prompt_tokens: 1000,
    completion_tokens: 50,
    prompt_tokens_details: { cached_tokens: 800 },
  },
});

/** A provider that answers from a list and keeps what it was sent. */
function provider(replies: (unknown | { status: number; text: string })[]) {
  const sent: any[] = [];
  const fake = (async (url: any, init: any) => {
    sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const next: any = replies.shift();
    if (next?.status) return new Response(next.text, { status: next.status });
    return new Response(JSON.stringify(next), { status: 200 });
  }) as typeof fetch;
  return { sent, fake };
}
const client = (fake: typeof fetch) =>
  toolsAsk({
    baseUrl: 'https://models.example/v1/',
    apiKey: 'k',
    model: 'any-model',
    decisionSchema: v12DecisionSchema,
    fetch: fake,
  });

test('tools ask: a decision is asked for as one forced tool call and read back as the decision', async () => {
  const { sent, fake } = provider([toolReply('click', clickArgs)]);
  const { ask, usage } = client(fake);
  const decision = await ask('You are the tester.', decisionInput, 'control');
  assert.deepEqual(decision.next.browser, { type: 'click', ref: 'e7' });
  assert.equal(decision.next.type, 'act');
  assert.deepEqual(v12DecisionSchema.parse(decision), decision);
  const [{ url, headers, body }] = sent;
  assert.equal(url, 'https://models.example/v1/chat/completions');
  assert.equal(headers.authorization, 'Bearer k');
  assert.equal(body.model, 'any-model');
  assert.equal(body.tool_choice, 'required');
  assert.ok(body.tools.some((t: any) => t.type === 'function' && t.function.name === 'click'));
  assert.match(body.messages[0].content, /^You are the tester\./);
  assert.match(body.messages[0].content, /calling exactly one tool/);
  const user = JSON.stringify(body.messages.at(-1).content);
  assert.match(user, /example\.test/);
  assert.ok(!user.includes('responseSchema'), 'the schema travels as tools, not inside the input');
  assert.deepEqual(usage(), {
    calls: 1,
    repairs: 0,
    inputTokens: 1000,
    cachedTokens: 800,
    outputTokens: 50,
  });
});

test('tools ask: a rejected call goes back to the model once as the tool result', async () => {
  const { ref: _ref, ...noRef } = clickArgs;
  const { sent, fake } = provider([
    toolReply('click', noRef, 'call_a'),
    toolReply('click', clickArgs),
  ]);
  const { ask, usage } = client(fake);
  const decision = await ask('p', decisionInput, 'control');
  assert.equal(decision.next.browser.ref, 'e7');
  assert.equal(usage().repairs, 1);
  const retry = sent[1].body.messages;
  assert.equal(retry.at(-2).tool_calls[0].id, 'call_a');
  assert.equal(retry.at(-1).role, 'tool');
  assert.equal(retry.at(-1).tool_call_id, 'call_a');
  assert.match(retry.at(-1).content, /Rejected: .*ref/);
  // A second bad answer is an error, never a guess.
  const twice = provider([toolReply('click', noRef), toolReply('click', noRef)]);
  await assert.rejects(
    client(twice.fake).ask('p', decisionInput, 'control'),
    /rejected after 2 attempts/,
  );
  // Prose with no tool call is rejected the same way.
  const prose = provider([
    { choices: [{ message: { role: 'assistant', content: 'I will click.' } }] },
    toolReply('finish', { state, goal }),
  ]);
  const finished = await client(prose.fake).ask('p', decisionInput, 'control');
  assert.equal(finished.next.type, 'finish');
  assert.equal(prose.sent[1].body.messages.at(-1).role, 'user');
});

test('tools ask: a provider that refuses a forced tool choice is asked with auto', async () => {
  const { sent, fake } = provider([
    { status: 400, text: '{"error":{"message":"tool_choice required is not supported"}}' },
    toolReply('finish', { state, goal }),
    toolReply('finish', { state, goal }),
  ]);
  const { ask } = client(fake);
  assert.equal((await ask('p', decisionInput, 'control')).next.type, 'finish');
  assert.deepEqual(
    sent.map((s) => s.body.tool_choice),
    ['required', 'auto'],
  );
  await ask('p', decisionInput, 'control');
  assert.equal(sent[2].body.tool_choice, 'auto', 'and stays on auto');
  const down = provider([{ status: 500, text: 'upstream down' }]);
  await assert.rejects(client(down.fake).ask('p', decisionInput, 'control'), /HTTP 500/);
});

test('tools ask: every other call is plain JSON under its own schema', async () => {
  const { sent, fake } = provider([
    { choices: [{ message: { role: 'assistant', content: '{"gaps":[]}' } }], usage: {} },
  ]);
  const answer = await client(fake).ask(
    'Check the plan.',
    {
      responseSchema: {
        type: 'object',
        properties: { gaps: { type: 'array', items: { type: 'string' } } },
        required: ['gaps'],
        additionalProperties: false,
      },
      plan: { obligations: [] },
    },
    'plan-coverage',
  );
  assert.deepEqual(answer, { gaps: [] });
  const { body } = sent[0];
  assert.equal(body.tools, undefined);
  assert.equal(body.response_format.type, 'json_schema');
  assert.deepEqual(body.response_format.json_schema.schema.required, ['gaps']);
});

const gapsInput = {
  responseSchema: {
    type: 'object',
    properties: { gaps: { type: 'array', items: { type: 'string' }, maxItems: 5 } },
    required: ['gaps'],
    additionalProperties: false,
  },
};
const plainReply = (content: string) => ({
  choices: [{ message: { role: 'assistant', content } }],
});

test('tools ask: a provider that refuses a schema limit gets the schema without limits, from then on', async () => {
  const { sent, fake } = provider([
    {
      status: 400,
      text: `{"error":{"message":"response_format.json_schema.schema: For 'array' type, property 'maxItems' is not supported"}}`,
    },
    plainReply('{"gaps":[]}'),
    plainReply('{"gaps":["x"]}'),
  ]);
  const { ask } = client(fake);
  assert.deepEqual(await ask('p', gapsInput, 'plan-coverage'), { gaps: [] });
  assert.deepEqual(await ask('p', gapsInput, 'plan-coverage'), { gaps: ['x'] });
  assert.equal(sent[0].body.response_format.json_schema.schema.properties.gaps.maxItems, 5);
  for (const later of sent.slice(1)) {
    const wire = later.body.response_format.json_schema.schema;
    assert.equal(wire.properties.gaps.maxItems, undefined);
    assert.deepEqual(wire.required, ['gaps']);
    assert.match(later.body.messages[0].content, /responseSchema: .*"maxItems":5/);
  }
});

test('tools ask: a provider without schema output steps down to json_object, then to no format', async () => {
  const refused = {
    status: 400,
    text: '{"error":{"message":"response_format json_schema is not supported"}}',
  };
  const { sent, fake } = provider([refused, refused, plainReply('{"gaps":[]}')]);
  assert.deepEqual(await client(fake).ask('p', gapsInput, 'plan-coverage'), { gaps: [] });
  assert.deepEqual(
    sent.map((s) => s.body.response_format.type),
    ['json_schema', 'json_schema', 'json_object'],
  );
  const only = {
    status: 400,
    text: `{"error":{"message":"response_format.type: Input should be 'json_schema'"}}`,
  };
  const second = provider([
    refused,
    refused,
    only,
    plainReply('Here it is:\n```json\n{"gaps":["a"]}\n```'),
  ]);
  assert.deepEqual(await client(second.fake).ask('p', gapsInput, 'plan-coverage'), { gaps: ['a'] });
  assert.equal(second.sent[3].body.response_format, undefined);
  assert.match(second.sent[3].body.messages[0].content, /responseSchema: /);
});
