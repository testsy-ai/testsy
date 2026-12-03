// The native Anthropic client (src/model/anthropic-ask.ts) against a fake Messages API: what is sent (cache marks, forced
// tools, images), how answers are read, the repair round, cost and the dollar cap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { v12DecisionSchema } from '../src/protocol/decision.js';
import { anthropicAsk, anthropicCost, unstring } from '../src/model/anthropic-ask.js';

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
const usage = {
  input_tokens: 1000,
  cache_read_input_tokens: 20000,
  cache_creation_input_tokens: 0,
  output_tokens: 100,
};
const toolUse = (name: string, input: unknown, id = 'toolu_1') => ({
  content: [{ type: 'tool_use', id, name, input }],
  stop_reason: 'tool_use',
  usage,
});

function provider(replies: any[]) {
  const sent: any[] = [];
  const fake = (async (url: any, init: any) => {
    sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const next = replies.shift();
    if (next?.status) return new Response(next.text, { status: next.status });
    return new Response(JSON.stringify(next), { status: 200 });
  }) as typeof fetch;
  return { sent, fake };
}
const client = (fake: typeof fetch, extra: Record<string, unknown> = {}) =>
  anthropicAsk({
    apiKey: 'k',
    model: 'claude-haiku-5-5',
    decisionSchema: v12DecisionSchema,
    fetch: fake,
    retryDelayMs: 0,
    ...extra,
  });

test('anthropic ask: a decision is one forced tool call, with the tools and the system prompt cached', async () => {
  const { sent, fake } = provider([toolUse('click', clickArgs)]);
  const { ask, usage: used } = client(fake);
  const decision = await ask('You are the tester.', decisionInput, 'control');
  assert.deepEqual(decision.next.browser, { type: 'click', ref: 'e7' });
  assert.deepEqual(v12DecisionSchema.parse(decision), decision);
  const [{ url, headers, body }] = sent;
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(headers['x-api-key'], 'k');
  assert.equal(headers['anthropic-version'], '2023-06-01');
  assert.equal(body.model, 'claude-haiku-5-5');
  assert.deepEqual(body.tool_choice, { type: 'any' });
  assert.deepEqual(body.tools.at(-1).cache_control, { type: 'ephemeral' });
  assert.equal(body.tools.filter((t: any) => t.cache_control).length, 1);
  assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral' });
  assert.match(body.system[0].text, /calling exactly one tool/);
  // The schema travels in the tools, not a second time in the input.
  assert.doesNotMatch(JSON.stringify(body.messages), /responseSchema/);
  const u = used();
  assert.equal(u.calls, 1);
  assert.equal(u.cacheReadTokens, 20000);
  assert.ok(Math.abs(u.knownCostUsd! - (1000 * 0.1 + 20000 * 0.01 + 100 * 0.5) / 1e6) < 1e-12);
});

test('anthropic ask: a rejected call goes back once as an error tool result', async () => {
  const { sent, fake } = provider([
    toolUse('click', { ...clickArgs, ref: undefined }, 'toolu_bad'),
    toolUse('click', clickArgs, 'toolu_ok'),
  ]);
  const { ask, usage: used } = client(fake);
  const decision = await ask('p', decisionInput, 'control');
  assert.equal(decision.next.browser.ref, 'e7');
  const second = sent[1].body.messages;
  assert.equal(second.at(-2).role, 'assistant');
  const result = second.at(-1).content[0];
  assert.equal(result.type, 'tool_result');
  assert.equal(result.tool_use_id, 'toolu_bad');
  assert.equal(result.is_error, true);
  assert.match(result.content, /^Rejected: /);
  assert.equal(used().repairs, 1);
});

test('anthropic ask: a model that refuses a forced tool choice is asked with auto from then on', async () => {
  const { sent, fake } = provider([
    {
      status: 400,
      text: '{"error":{"message":"tool_choice forced is not supported with thinking"}}',
    },
    toolUse('click', clickArgs),
    toolUse('click', clickArgs),
  ]);
  const { ask } = client(fake);
  await ask('p', decisionInput, 'control');
  await ask('p', decisionInput, 'control');
  assert.deepEqual(
    sent.map((s) => s.body.tool_choice),
    [{ type: 'any' }, { type: 'auto' }, { type: 'auto' }],
  );
});

test('anthropic ask: other calls answer through a forced answer tool with the full schema, nested JSON strings parsed', async () => {
  const responseSchema = {
    type: 'object',
    properties: {
      gaps: { type: 'array', items: { type: 'string' }, maxItems: 5 },
      detail: {
        type: 'object',
        properties: { n: { type: 'number' } },
        required: ['n'],
        additionalProperties: false,
      },
    },
    required: ['gaps', 'detail'],
    additionalProperties: false,
  };
  const { sent, fake } = provider([toolUse('answer', { gaps: ['a'], detail: '{"n":2}' })]);
  const answer = await client(fake).ask(
    'Check the plan.',
    { responseSchema, plan: {} },
    'plan-coverage',
  );
  assert.deepEqual(answer, { gaps: ['a'], detail: { n: 2 } });
  const { body } = sent[0];
  assert.deepEqual(body.tool_choice, { type: 'tool', name: 'answer' });
  assert.equal(body.tools.length, 1);
  assert.equal(body.tools[0].name, 'answer');
  assert.equal(JSON.stringify(body.tools[0].input_schema).includes('maxItems'), true);
});

test('anthropic ask: images become base64 image blocks; earlier turns carry a cache mark', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'anthropic-'));
  const png = join(dir, 's1.png');
  await writeFile(png, Buffer.from('89504e470d0a1a0a', 'hex'));
  const { sent, fake } = provider([toolUse('click', clickArgs)]);
  const input = {
    ...decisionInput,
    conversation: {
      turns: [{ user: { turn: 1 }, assistant: { next: 'x' } }],
      journal: ['a | b | c'],
    },
    originalRequest: 'r',
    checklist: [],
  };
  await client(fake).ask('p', input, 'control', [{ id: 's1', path: png }]);
  const messages = sent[0].body.messages;
  const current = messages.at(-1).content;
  const image = current.find((c: any) => c.type === 'image');
  assert.equal(image.source.type, 'base64');
  assert.equal(image.source.media_type, 'image/png');
  assert.equal(image.source.data, Buffer.from('89504e470d0a1a0a', 'hex').toString('base64'));
  const marked = messages.flatMap((m: any) => m.content).filter((c: any) => c.cache_control);
  assert.equal(marked.length, 1);
  assert.equal(
    messages.at(-1).content.some((c: any) => c.cache_control),
    false,
  );
  // At most four cache marks per request (the API's limit): tools, system, history.
  const body = sent[0].body;
  const marks =
    body.tools.filter((t: any) => t.cache_control).length +
    body.system.filter((s: any) => s.cache_control).length +
    marked.length;
  assert.ok(marks <= 4);
});

test('anthropic ask: the dollar cap stops the run before the next call; unknown models report no cost', async () => {
  const big = {
    ...toolUse('click', clickArgs),
    usage: { input_tokens: 2_000_000, output_tokens: 0 },
  };
  const { fake } = provider([big, toolUse('click', clickArgs)]);
  const { ask, usage: used } = client(fake, { capUsd: 0.1 });
  await ask('p', decisionInput, 'control');
  assert.ok(used().knownCostUsd! >= 0.1);
  await assert.rejects(ask('p', decisionInput, 'control'), /Run budget would be exceeded/);
  const other = provider([toolUse('click', clickArgs)]);
  const unknown = client(other.fake, { model: 'claude-future-9' });
  await unknown.ask('p', decisionInput, 'control');
  assert.equal(unknown.usage().knownCostUsd, null);
});

test('anthropic ask: 429 and 5xx are retried; prices switch above the long-prompt limit', async () => {
  const { sent, fake } = provider([
    { status: 529, text: 'overloaded' },
    { status: 429, text: 'rate limited' },
    toolUse('click', clickArgs),
  ]);
  await client(fake).ask('p', decisionInput, 'control');
  assert.equal(sent.length, 3);
  const short = anthropicCost('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 1000 })!;
  const long = anthropicCost('claude-haiku-5-5', { input_tokens: 150_000, output_tokens: 1000 })!;
  assert.ok(Math.abs(short - (50_000 * 0.1 + 1000 * 0.5) / 1e6) < 1e-12);
  assert.ok(Math.abs(long - (150_000 * 0.5 + 1000 * 2.5) / 1e6) < 1e-12);
  assert.equal(anthropicCost('claude-unknown', { input_tokens: 1 }), null);
});

test('unstring: only JSON strings where the schema wants an object or array are parsed', () => {
  const schema = {
    type: 'object',
    properties: {
      a: { type: 'object' },
      b: { type: 'string' },
      c: { type: 'array', items: { type: 'object' } },
    },
  };
  assert.deepEqual(unstring({ a: '{"x":1}', b: '{"y":2}', c: ['{"z":3}'] }, schema), {
    a: { x: 1 },
    b: '{"y":2}',
    c: [{ z: 3 }],
  });
  assert.equal(unstring('not json', { type: 'object' }), 'not json');
  // Through anyOf alternatives and nullable objects, as agent.act's decision is shaped (found by the benchmark).
  const act = {
    type: 'object',
    properties: {
      action: {
        anyOf: [
          { type: 'object', properties: { type: { type: 'string' }, ref: { type: 'string' } } },
          { type: 'null' },
        ],
      },
    },
  };
  assert.deepEqual(unstring({ action: '{"type":"click","ref":"e3"}' }, act), {
    action: { type: 'click', ref: 'e3' },
  });
  assert.deepEqual(unstring({ action: null }, act), { action: null });
});
