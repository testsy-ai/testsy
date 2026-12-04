import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planActors,
  reachesPhone,
  mobileControlPrompt,
  ROLE_BLOCKS,
  actorsPlanSchema,
} from '../src/brain/actors.js';
import { MOBILE_CONTROL_PROMPT } from '../src/brain/prompts.js';
import { decisionSchema } from '../src/brain/schemas.js';
import { compileMobileLock, mobileLockSchema } from '../src/brain/warm.js';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const plan = {
  obligations: [
    {
      id: 'signin',
      kind: 'action',
      requirement: 'Tap Sign in on the Device tab',
      sourceQuote: 'tap Sign in',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'allow',
      kind: 'action',
      requirement: 'Allow the notification permission prompt',
      sourceQuote: 'allow them',
      phase: 'checkpoint',
      dependsOn: ['signin'],
    },
    {
      id: 'welcome',
      kind: 'observation',
      requirement: 'A "Welcome to Gesture Lab" notification arrives',
      sourceQuote: 'receives a welcome notification',
      phase: 'checkpoint',
      dependsOn: ['allow'],
    },
    {
      id: 'opened',
      kind: 'observation',
      requirement: 'The app shows "Opened from notification: Order 42"',
      sourceQuote: 'verify the app shows',
      phase: 'final',
      dependsOn: ['welcome'],
    },
  ],
} as any;

test('reachesPhone: notification/permission/calendar wording triggers actor planning; plain in-app journeys do not', () => {
  assert.ok(
    reachesPhone(
      'When the app asks to send notifications, allow them and verify a notification arrives',
    ),
  );
  assert.ok(reachesPhone("verify the phone's calendar now has the event"));
  assert.ok(
    reachesPhone(
      'Two people each use the app on their own phone. User A signs in; User B, on a separate phone B, verifies nobody is signed in',
    ),
  );
  assert.ok(!reachesPhone('Add a note titled Hello and verify it appears in the list'));
  assert.ok(
    !reachesPhone(
      'Skip or dismiss any onboarding or sign-in prompts. Search for Ada Lovelace and open the article.',
    ),
  );
  assert.ok(reachesPhone('Deny the location prompt, then verify the map still shows the city'));
});

test('planActors: assignments by id or text, idle actors rejected with one retry, single actor → null', async () => {
  const log: string[] = [];
  let calls = 0;
  const good = {
    actors: [
      { name: 'app', role: 'drives Gesture Lab', kind: 'app', isolation: 'device' },
      {
        name: 'system',
        role: 'notification shade and prompts',
        kind: 'system',
        isolation: 'device',
      },
    ],
    assignments: [
      { obligation: 'signin', actor: 'app' },
      { obligation: 'Allow the notification permission prompt', actor: 'system' },
      { obligation: 'welcome', actor: 'system' },
      { obligation: 'opened', actor: 'app' },
    ],
  };
  const ask = async (_p: string, _i: any, purpose: string) => {
    calls++;
    assert.equal(purpose, 'plan-actors');
    return calls === 1
      ? { ...good, assignments: good.assignments.filter((a) => a.actor === 'app') }
      : good;
  };
  const actors = await planActors(ask as any, 'x', plan, (m) => log.push(m));
  assert.equal(calls, 2, 'first answer left system idle → retried');
  assert.deepEqual(
    actors!.map((a) => [a.name, a.obligations]),
    [
      ['app', ['signin', 'opened']],
      ['system', ['allow', 'welcome']],
    ],
  );
  assert.ok(log.some((l) => /carry no checklist item/.test(l)));
  const single = await planActors(
    (async () => ({
      actors: [{ name: 'app', role: 'r', kind: 'app', isolation: 'device' }],
      assignments: [],
    })) as any,
    'x',
    plan,
    () => {},
  );
  assert.equal(single, null);
  assert.ok(!actorsPlanSchema.safeParse({ actors: [], assignments: [] }).success);
});

test('prompts: single-actor prompt is the mobile control prompt; actors add the addendum and a role block; handoff validates', () => {
  const before = process.env.QA_PROMPT_SET;
  process.env.QA_PROMPT_SET = 'v1';
  try {
    assert.equal(mobileControlPrompt({ actors: false, role: 'app' }), MOBILE_CONTROL_PROMPT);
  } finally {
    if (before === undefined) delete process.env.QA_PROMPT_SET;
    else process.env.QA_PROMPT_SET = before;
  }
  const sys = mobileControlPrompt({ actors: true, role: 'system' });
  assert.ok(
    sys.includes('actors:') && sys.includes('role — system') && !sys.includes('role — app'),
  );
  assert.ok(
    ROLE_BLOCKS.system.includes('never sign in') &&
      ROLE_BLOCKS.app.includes('Do not open the notification shade'),
  );
  const d = {
    state: { screen: 's', phase: 'p', previousActionEffect: 'confirmed', effectEvidence: 'e' },
    next: { type: 'handoff', to: 'system', note: 'the prompt is up', requirements: ['allow'] },
  };
  assert.ok(decisionSchema.parse(d));
});

test("warm lock carries actors and each step's actor", () => {
  const dir = mkdtempSync(join(tmpdir(), 'mob-lock-'));
  const tree = {
    ref: 'r1',
    role: 'button',
    name: 'Sign in',
    bounds: { x: 0, y: 0, w: 10, h: 10 },
    children: [],
  };
  const result = {
    runId: 'm1',
    engine: 'v11-mobile',
    verdict: 'passed',
    request: { appId: 'a', platform: 'ios', scenario: 'x' },
    plan,
    category: 'passed',
    build: null,
    actors: [
      {
        name: 'app',
        role: 'r',
        kind: 'app',
        isolation: 'device',
        obligations: ['signin', 'opened'],
      },
      {
        name: 'system',
        role: 's',
        kind: 'system',
        isolation: 'device',
        obligations: ['allow', 'welcome'],
      },
    ],
    steps: [
      {
        id: 'step-01',
        kind: 'act',
        status: 'done',
        label: 'tap r1: Sign in',
        requirements: ['signin'],
        actor: 'app',
        action: { kind: 'tap', ref: 'r1' },
        target: 'button "Sign in"',
        signature: { role: 'button', name: 'Sign in' },
        tree: 'o1',
        at: 'now',
        ms: 1,
      },
      {
        id: 'step-02',
        kind: 'verify',
        status: 'done',
        label: 'verify allow',
        requirements: ['allow'],
        actor: 'system',
        at: 'now',
        ms: 1,
      },
    ],
    captures: [],
  };
  writeFileSync(join(dir, 'result.json'), JSON.stringify(result));
  writeFileSync(join(dir, 'captures.json'), '[]');
  mkdirSync(join(dir, 'trees'));
  writeFileSync(
    join(dir, 'trees', 'o1.json'),
    JSON.stringify({
      screenKey: 'app/#1',
      app: { id: 'a', foreground: true },
      viewport: { w: 393, h: 852, scale: 3 },
      keyboardVisible: false,
      tree,
      capturedAt: 'now',
      template: 't1',
    }),
  );
  const lock = compileMobileLock(dir);
  assert.ok(mobileLockSchema.parse(lock));
  assert.deepEqual(
    lock.actors?.map((a) => a.name),
    ['app', 'system'],
  );
  assert.deepEqual(
    lock.steps.map((s) => [s.id, s.actor]),
    [
      ['step-01', 'app'],
      ['step-02', 'system'],
    ],
  );
});
