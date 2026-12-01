// The controller's decision as tool calls (src/model/decision-tools.ts; docs/open-source-plan-2026-11-30.md, step 2a).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { v12DecisionSchema } from '../src/protocol/decision.js';
import { browserActionSchema } from '../src/protocol/controller.js';
import { decisionCodec } from '../src/model/decision-tools.js';

const codec = decisionCodec(v12DecisionSchema);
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
  evidence: 'link in view',
};
const click = {
  state,
  goal,
  next: {
    type: 'act',
    browser: { type: 'click', ref: 'e7' },
    requirements: ['open'],
    fact: { description: 'open', target: 'link', value: null, expectedEffect: 'new tab' },
    checkpoint: true,
  },
};
const roundTrip = (decision: unknown) => {
  const valid = v12DecisionSchema.parse(decision);
  const call = codec.toToolCall(valid);
  const back = codec.toDecision(call);
  assert.ok(back.ok, back.ok ? '' : back.error);
  assert.deepEqual(back.decision, valid);
  return call;
};

test('decision tools: one tool per next step, and per browser action in place of "act"', () => {
  const actions = browserActionSchema.options.map((o) => o.shape.type.value);
  for (const name of [...actions, 'finish', 'stop', 'capture', 'batch', 'service', 'handoff'])
    assert.ok(codec.names.includes(name), `tool ${name}`);
  assert.ok(!codec.names.includes('act'), 'an action is its own tool');
  assert.equal(new Set(codec.names).size, codec.names.length);
  for (const tool of codec.tools) {
    const schema = tool.parameters as any;
    assert.equal(schema.type, 'object', tool.name);
    assert.equal(schema.additionalProperties, false, tool.name);
    for (const key of ['state', 'goal']) assert.ok(key in schema.properties, `${tool.name}.${key}`);
    for (const key of ['next', 'browser', 'type'])
      assert.ok(!(key in schema.properties), `${tool.name} is flat: no ${key}`);
  }
});

test('decision tools: a decision turned into a tool call and back is the same decision', () => {
  const call = roundTrip(click);
  assert.equal(call.name, 'click');
  assert.equal(call.arguments.ref, 'e7');
  assert.deepEqual(call.arguments.requirements, ['open']);
  assert.equal(roundTrip({ state, goal, next: { type: 'finish' } }).name, 'finish');
  const stop = roundTrip({
    state,
    goal,
    next: {
      type: 'stop',
      reason: 'the site asks for a human check',
      blocker: 'human-verification',
    },
  });
  assert.equal(stop.name, 'stop');
  assert.equal(stop.arguments.blocker, 'human-verification');
  assert.equal(
    roundTrip({
      state,
      goal,
      next: { type: 'screenshot', reason: 'the chart is drawn on a canvas' },
    }).name,
    'screenshot',
  );
  // A batch keeps its operations as they are: it is one decision.
  const batch = roundTrip({ state, goal, next: { type: 'batch', operations: [click.next] } });
  assert.equal(batch.name, 'batch');
});

test('decision tools: grouped, "act" is one tool with the action nested, and still the same decision', () => {
  const grouped = decisionCodec(v12DecisionSchema, { split: false });
  assert.ok(grouped.names.includes('act') && !grouped.names.includes('click'));
  assert.ok(grouped.names.length < codec.names.length);
  const valid = v12DecisionSchema.parse(click);
  const call = grouped.toToolCall(valid);
  assert.equal(call.name, 'act');
  assert.deepEqual(call.arguments.browser, { type: 'click', ref: 'e7' });
  const back = grouped.toDecision(call);
  assert.ok(back.ok && assert.deepEqual(back.decision, valid) === undefined);
});

test('decision tools: a wrong call comes back as an error the model can act on', () => {
  const unknown = codec.toDecision({ name: 'tap', arguments: {} });
  assert.ok(!unknown.ok && /Unknown tool "tap"/.test(unknown.error) && /click/.test(unknown.error));
  const call = codec.toToolCall(v12DecisionSchema.parse(click));
  const extra = codec.toDecision({ ...call, arguments: { ...call.arguments, selector: '#a' } });
  assert.ok(!extra.ok && /does not take "selector"/.test(extra.error));
  const { ref: _ref, ...noRef } = call.arguments;
  const missing = codec.toDecision({ name: 'click', arguments: noRef });
  assert.ok(!missing.ok && /browser\.ref/.test(missing.error), missing.ok ? '' : missing.error);
  // The schema's own rules still apply: in a batch, captures come before actions.
  const late = codec.toDecision({
    name: 'batch',
    arguments: {
      state,
      goal,
      operations: [click.next, { type: 'find', query: 'price', reason: 'look for the price' }],
    },
  });
  assert.ok(!late.ok);
});
