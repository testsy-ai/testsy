import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluate, findNode } from '../src/run/scripted.js';
import { verdictFor } from '../src/run/result.js';
import { MobileRequest } from '../src/run/request.js';
import { mapAxe } from '../src/adapters/axe/tree.js';
import type { Observation } from '../src/surface.js';

const vp = { w: 393, h: 852, scale: 3 };
const tree = mapAxe(
  JSON.parse(readFileSync(new URL('./fixtures/axe-describe-ui.json', import.meta.url), 'utf8')),
  vp,
).root;
const obs: Observation = {
  screenKey: 'app/#x',
  app: { id: 'a', foreground: true },
  viewport: vp,
  keyboardVisible: true,
  tree,
  capturedAt: new Date().toISOString(),
};

test('evaluate: present / text includes / text equals / absent, with reasons', () => {
  assert.equal(
    evaluate({ id: 'r', requirement: '', check: { find: { any: 'email' } } }, obs).status,
    'verified',
  );
  assert.equal(
    evaluate(
      { id: 'r', requirement: '', check: { find: { any: 'email' }, textIncludes: 'a@b' } },
      obs,
    ).status,
    'verified',
  );
  const bad = evaluate(
    { id: 'r', requirement: '', check: { find: { any: 'email' }, textEquals: 'x@y' } },
    obs,
  );
  assert.equal(bad.status, 'failed');
  assert.match(bad.reason, /expected "x@y"/);
  assert.equal(
    evaluate({ id: 'r', requirement: '', check: { find: { any: 'nope' }, absent: true } }, obs)
      .status,
    'verified',
  );
  assert.equal(
    evaluate({ id: 'r', requirement: '', check: { find: { any: 'nope' } } }, obs).status,
    'failed',
  );
});

test('findNode prefers exact matches over substring matches', () => {
  assert.equal(findNode(tree, { any: 'Sign in' })?.role, 'text');
  assert.equal(findNode(tree, { any: 'Sign', role: 'button' })?.role, 'button');
});

test('verdict mapping and request defaults', () => {
  assert.equal(verdictFor('assertion_failure'), 'failed');
  assert.equal(verdictFor('evidence_failure'), 'inconclusive');
  assert.equal(verdictFor('engine_failure'), 'error');
  assert.equal(verdictFor('passed'), 'passed');
  const req = MobileRequest.parse(
    JSON.parse(
      readFileSync(new URL('../requests/demo-android-defect.json', import.meta.url), 'utf8'),
    ),
  );
  assert.equal(req.launch.reset, true);
  assert.deepEqual(req.launch.extras, { qaDefect: true });
  assert.equal(req.limits.maxActions, 120);
  assert.equal(req.video, true);
});
