import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Observation, UiNode } from '../src/surface.js';
import {
  WarmReplayer,
  buildHash,
  compileMobileLock,
  resolveSignature,
  signatureOf,
} from '../src/brain/warm.js';

const node = (
  ref: string,
  role: UiNode['role'],
  name?: string,
  id?: string,
  extra: Partial<UiNode> = {},
): UiNode => ({
  ref,
  role,
  name,
  id,
  state: { enabled: true },
  bounds: { x: 0, y: 0, w: 10, h: 10 },
  ...extra,
});
const obsOf = (children: UiNode[]): Observation => ({
  screenKey: 'k',
  app: { id: 'com.example', foreground: true },
  viewport: { w: 1080, h: 2400, scale: 2.625 },
  keyboardVisible: false,
  tree: {
    ref: 'root',
    role: 'other',
    state: { enabled: true },
    bounds: { x: 0, y: 0, w: 1080, h: 2400 },
    children,
  },
  capturedAt: '',
});

const login = obsOf([
  node('r1', 'textfield', 'Email', 'com.example:id/email'),
  node('r2', 'securefield', 'Password', 'com.example:id/password'),
  node('r3', 'button', 'Log in', 'com.example:id/login'),
  node('r4', 'text', 'v1.2.0'),
]);
const cart = obsOf([
  node('r1', 'text', 'Cart', 'com.example:id/title'),
  node('r2', 'text', 'Item 1 — $5.00'),
  node('r3', 'text', 'Item 2 — $15.00'),
  node('r4', 'button', 'Remove'),
  node('r5', 'button', 'Remove'),
  node('r6', 'text', 'Subtotal: $20.00', 'com.example:id/subtotal'),
]);

test('signatures resolve by developer id, then name, then wildcarded digits and ordinal', () => {
  const strip = (x: any) => {
    const { near: _n, ...rest } = x;
    return rest;
  };
  const sigLogin = signatureOf(login.tree.children![2]!, login);
  assert.deepEqual(strip(sigLogin), {
    role: 'button',
    name: 'Log in',
    id: 'com.example:id/login',
    ordinal: 0,
    of: 1,
  });
  const renamed = obsOf([node('r9', 'button', 'Sign in', 'com.example:id/login')]);
  const r1 = resolveSignature(renamed, sigLogin);
  assert.equal(r1.status, 'unique');
  assert.equal(r1.status === 'unique' && r1.node.ref, 'r9');
  const sigRemove2 = signatureOf(cart.tree.children![4]!, cart);
  assert.deepEqual(strip(sigRemove2), { role: 'button', name: 'Remove', ordinal: 1, of: 2 });
  const r2 = resolveSignature(cart, sigRemove2);
  assert.ok(r2.status === 'unique' && r2.node.ref === 'r5' && /ordinal 2\/2/.test(r2.basis));
  const sigSubtotal = signatureOf(cart.tree.children![5]!, cart);
  const changed = obsOf([node('r1', 'text', 'Subtotal: $25.00', 'com.example:id/subtotal')]);
  const r3 = resolveSignature(changed, sigSubtotal);
  assert.ok(
    r3.status === 'unique' && r3.node.name === 'Subtotal: $25.00',
    'id wins even when the value changed',
  );
  const noIds = obsOf([node('r1', 'text', 'Item 3 — $7.00')]);
  const r4 = resolveSignature(noIds, signatureOf(cart.tree.children![1]!, cart));
  assert.ok(r4.status === 'unique' && /digits wildcarded/.test(r4.basis));
  const threeRemoves = obsOf([
    node('a', 'button', 'Remove'),
    node('b', 'button', 'Remove'),
    node('c', 'button', 'Remove'),
  ]);
  assert.equal(resolveSignature(threeRemoves, sigRemove2).status, 'ambiguous');
  assert.equal(resolveSignature(login, sigSubtotal).status, 'missing');
});

test('a lock compiles from a passed cold artifact and replays against a live screen with changed values', () => {
  const out = mkdtempSync(path.join(tmpdir(), 'cold-'));
  mkdirSync(path.join(out, 'trees'));
  const plan = {
    obligations: [
      {
        id: 'signed_in',
        kind: 'action',
        requirement: 'sign in',
        sourceQuote: 'sign in',
        phase: 'checkpoint',
        dependsOn: [],
      },
      {
        id: 'subtotal',
        kind: 'comparison',
        requirement: 'subtotal is $20',
        sourceQuote: 'subtotal is $20',
        phase: 'final',
        dependsOn: ['signed_in'],
      },
    ],
  };
  writeFileSync(path.join(out, 'trees/o1.json'), JSON.stringify({ ...login, template: 's1' }));
  writeFileSync(path.join(out, 'trees/o2.json'), JSON.stringify({ ...cart, template: 's2' }));
  const steps = [
    {
      id: 'step-00',
      index: 0,
      kind: 'act',
      label: 'launch',
      status: 'done',
      requirements: [],
      action: { kind: 'launch' },
      at: '',
      ms: 0,
    },
    {
      id: 'step-01',
      index: 1,
      kind: 'act',
      label: 'type r1: Email field',
      detail: 'email entered',
      status: 'done',
      requirements: [],
      action: { kind: 'type', ref: 'r1', text: 'a@b.c' },
      signature: signatureOf(login.tree.children![0]!, login),
      tree: 'o1',
      at: '',
      ms: 0,
    },
    {
      id: 'step-02',
      index: 2,
      kind: 'act',
      label: 'tap r3: Log in button',
      detail: 'cart opens',
      status: 'done',
      requirements: ['signed_in'],
      action: { kind: 'tap', ref: 'r3' },
      signature: signatureOf(login.tree.children![2]!, login),
      tree: 'o1',
      at: '',
      ms: 0,
    },
    {
      id: 'step-03',
      index: 3,
      kind: 'look',
      label: 'look: x',
      status: 'done',
      requirements: [],
      tree: 'o2',
      at: '',
      ms: 0,
    },
    {
      id: 'step-04',
      index: 4,
      kind: 'capture',
      label: 'capture c1=Subtotal: $20.00',
      status: 'done',
      requirements: ['subtotal'],
      tree: 'o2',
      at: '',
      ms: 0,
    },
    {
      id: 'step-05',
      index: 5,
      kind: 'verify',
      label: 'verify subtotal',
      status: 'done',
      requirements: ['subtotal'],
      tree: 'o2',
      at: '',
      ms: 0,
    },
  ];
  writeFileSync(
    path.join(out, 'result.json'),
    JSON.stringify({
      engine: 'v11-mobile',
      verdict: 'passed',
      category: 'passed',
      runId: 'mcold1',
      request: {
        appId: 'com.example',
        platform: 'android',
        scenario: 'Sign in and check the subtotal',
      },
      plan,
      steps,
    }),
  );
  writeFileSync(
    path.join(out, 'captures.json'),
    JSON.stringify([
      {
        id: 'c1',
        observation: 'o2',
        requirementIds: ['subtotal'],
        subject: 'cart',
        property: 'subtotal',
        value: 'Subtotal: $20.00',
        ref: 'r6',
        element: 'text',
        signature: signatureOf(cart.tree.children![5]!, cart),
      },
    ]),
  );
  const lock = compileMobileLock(out);
  assert.equal(lock.steps.length, 4);
  assert.deepEqual(
    lock.compile.skipped.map((s) => s.id),
    ['step-03'],
  );
  assert.equal(lock.steps[0]!.kind, 'act');
  assert.equal((lock.steps[0] as any).intent, 'Email field');

  const live1 = obsOf([
    node('x1', 'textfield', 'Email address', 'com.example:id/email'),
    node('x2', 'securefield', 'Password', 'com.example:id/password'),
    node('x3', 'button', 'Log in', 'com.example:id/login'),
  ]);
  const rp = new WarmReplayer(lock);
  const p1 = rp.propose(live1);
  assert.equal(p1.kind, 'decision');
  assert.ok(
    p1.kind === 'decision' &&
      p1.decision.next.type === 'act' &&
      p1.decision.next.action.ref === 'x1' &&
      p1.decision.next.action.text === 'a@b.c',
  );
  rp.advance();
  const p2 = rp.propose(live1);
  assert.ok(
    p2.kind === 'decision' &&
      p2.decision.next.type === 'act' &&
      p2.decision.next.action.ref === 'x3',
  );
  rp.advance();
  const live2 = obsOf([
    node('y1', 'text', 'Cart', 'com.example:id/title'),
    node('y2', 'text', 'Item 1 — $5.00'),
    node('y6', 'text', 'Subtotal: $25.00', 'com.example:id/subtotal'),
  ]);
  const p3 = rp.propose(live2);
  assert.ok(
    p3.kind === 'decision' &&
      p3.decision.next.type === 'capture' &&
      p3.decision.next.captures[0]!.value === 'Subtotal: $25.00',
    'captures read the live value, never the cold one',
  );
  rp.advance();
  const p4 = rp.propose(live2);
  assert.ok(p4.kind === 'decision' && p4.decision.next.type === 'verify');
  rp.advance();
  assert.equal(rp.propose(live2).kind, 'done');
});

test('a wrong screen waits twice then falls back; a missing target waits once then falls back', () => {
  const lockSteps = [
    {
      kind: 'act',
      id: 'step-01',
      action: { kind: 'tap' },
      target: { role: 'button', name: 'Log in', id: 'com.example:id/login', ordinal: 0, of: 1 },
      intent: 'Log in button',
      requirements: [],
      screen: {
        template: 's1',
        parts: [
          'button#com.example:id/login',
          'button:Log in',
          'textfield#com.example:id/email',
          'textfield:Email',
          'securefield#com.example:id/password',
          'securefield:Password',
          'image#com.example:id/logo',
          'text#com.example:id/header',
        ],
      },
    },
  ];
  const lock = {
    version: 'v11-mobile-warm-1',
    id: 'lock-x',
    coldRunId: 'c',
    coldOut: '/x',
    request: { appId: 'com.example', platform: 'android', scenario: 's', buildHash: null },
    plan: {
      obligations: [
        {
          id: 'x',
          kind: 'action',
          requirement: 'x',
          sourceQuote: 'x',
          phase: 'final',
          dependsOn: [],
        },
      ],
    },
    steps: lockSteps,
    compile: { skipped: [] },
  } as any;
  const rp = new WarmReplayer(lock);
  const other = obsOf([
    node('r1', 'text', 'Cart', 'com.example:id/title'),
    node('r2', 'button', 'Checkout', 'com.example:id/checkout'),
  ]);
  assert.equal(rp.propose(other).kind, 'wait');
  assert.equal(rp.propose(other).kind, 'wait');
  assert.equal(rp.propose(other).kind, 'fallback');
  const rp2 = new WarmReplayer(lock);
  const sameScreenNoButton = obsOf([
    node('r0', 'image', undefined, 'com.example:id/logo'),
    node('r00', 'text', 'Welcome', 'com.example:id/header'),
    node('r1', 'textfield', 'Email', 'com.example:id/email'),
    node('r2', 'securefield', 'Password', 'com.example:id/password'),
    node('r3', 'button', 'Continue', 'com.example:id/next'),
  ]);
  assert.equal(rp2.propose(sameScreenNoButton).kind, 'wait');
  assert.equal(rp2.propose(sameScreenNoButton).kind, 'fallback');
  assert.ok(
    rp2.fallbackHitsSavedStep(
      'tap',
      node('z', 'button', 'Log in', 'com.example:id/login'),
      obsOf([node('z', 'button', 'Log in', 'com.example:id/login')]),
    ),
  );
});

test('typing into the focused field replays without the model right after the replayed tap on that field', () => {
  const screen = {
    template: 's1',
    parts: ['textfield#com.example:id/user', 'textfield:Username', 'button:Submit'],
  };
  const steps = [
    {
      kind: 'act',
      id: 'step-01',
      action: { kind: 'tap' },
      target: { role: 'textfield', name: 'Username', id: 'com.example:id/user', ordinal: 0, of: 1 },
      intent: 'Username field',
      requirements: [],
      screen,
    },
    {
      kind: 'act',
      id: 'step-02',
      action: { kind: 'typeFocused', text: 'tester' },
      intent: 'type the username',
      requirements: [],
      screen,
    },
  ];
  const lock = {
    version: 'v11-mobile-warm-1',
    id: 'lock-y',
    coldRunId: 'c',
    coldOut: '/x',
    request: { appId: 'com.example', platform: 'android', scenario: 's', buildHash: null },
    plan: {
      obligations: [
        {
          id: 'x',
          kind: 'action',
          requirement: 'x',
          sourceQuote: 'x',
          phase: 'final',
          dependsOn: [],
        },
      ],
    },
    steps,
    compile: { skipped: [] },
  } as any;
  const form = (kb: boolean): Observation => ({
    ...obsOf([
      node('r1', 'textfield', 'Username', 'com.example:id/user'),
      node('r2', 'button', 'Submit'),
    ]),
    keyboardVisible: kb,
  });
  const rp = new WarmReplayer(lock);
  const p1 = rp.propose(form(false));
  assert.ok(
    p1.kind === 'decision' &&
      p1.decision.next.type === 'act' &&
      p1.decision.next.action.ref === 'r1',
  );
  rp.advance();
  const p2 = rp.propose(form(true));
  assert.ok(
    p2.kind === 'decision' &&
      p2.decision.next.type === 'act' &&
      p2.decision.next.action.kind === 'type' &&
      p2.decision.next.action.ref === null &&
      p2.decision.next.action.text === 'tester',
  );
  const rp2 = new WarmReplayer(lock);
  rp2.propose(form(false));
  rp2.advance();
  assert.equal(
    rp2.propose(form(false)).kind,
    'fallback',
    'no keyboard: the field did not take focus — the controller types',
  );
});

test('nameless containers are signed by their inner text; after a fallback the replay re-syncs to the first upcoming step that resolves', () => {
  const row = (ref: string, label: string): UiNode => ({
    ...node(ref, 'button'),
    children: [node(ref + 't', 'text', label)],
  });
  const list = obsOf([
    row('r1', 'Add a new location'),
    row('r2', 'Add current location'),
    node('r3', 'button'),
  ]);
  const sig = signatureOf(list.tree.children![0]!, list);
  assert.deepEqual(sig, { role: 'button', inner: 'Add a new location', ordinal: 0, of: 1 });
  const live = obsOf([
    node('x0', 'button'),
    row('x1', 'Add current location'),
    row('x2', 'Add a new location'),
  ]);
  const r = resolveSignature(live, sig);
  assert.ok(r.status === 'unique' && r.node.ref === 'x2' && /inner text/.test(r.basis));
  const bare = signatureOf(list.tree.children![2]!, list);
  assert.deepEqual(
    { role: bare.role, ordinal: bare.ordinal, of: bare.of },
    { role: 'button', ordinal: 0, of: 1 },
  );
  assert.equal(
    resolveSignature(live, bare).status,
    'ambiguous',
    'position-only targets never replay',
  );

  const screen = { template: 's1', parts: [] as string[] };
  const steps: any[] = [
    {
      kind: 'act',
      id: 'step-01',
      action: { kind: 'tap' },
      target: { role: 'button', name: 'Gone', ordinal: 0, of: 1 },
      intent: 'Gone button',
      requirements: [],
      screen,
    },
    {
      kind: 'act',
      id: 'step-02',
      action: { kind: 'tap' },
      target: { role: 'button', name: 'Also gone', ordinal: 0, of: 1 },
      intent: 'Also gone',
      requirements: [],
      screen,
    },
    { kind: 'verify', id: 'step-03', requirements: ['x'] },
    {
      kind: 'act',
      id: 'step-04',
      action: { kind: 'tap' },
      target: { role: 'button', name: 'Save', id: 'com.example:id/save', ordinal: 0, of: 1 },
      intent: 'Save',
      requirements: [],
      screen,
    },
  ];
  const lock = {
    version: 'v11-mobile-warm-1',
    id: 'lock-y',
    coldRunId: 'c',
    coldOut: '/x',
    request: { appId: 'com.example', platform: 'android', scenario: 's', buildHash: null },
    plan: {
      obligations: [
        {
          id: 'x',
          kind: 'action',
          requirement: 'x',
          sourceQuote: 'x',
          phase: 'final',
          dependsOn: [],
        },
      ],
    },
    steps,
    compile: { skipped: [] },
  } as any;
  const rp = new WarmReplayer(lock);
  const saveScreen = obsOf([node('s1', 'button', 'Save', 'com.example:id/save')]);
  assert.equal(rp.propose(saveScreen).kind, 'wait', 'first miss waits');
  // step-01 served no requirement and the saved path goes on from this very screen (Save is here): optional, skipped
  // without a controller turn (2026-11-05); step-02 likewise; then Save replays.
  const p = rp.propose(saveScreen);
  assert.ok(
    p.kind === 'decision' && p.step.id === 'step-03',
    'optional steps that are not needed are skipped; the saved checkpoint comes next: ' +
      JSON.stringify(p),
  );
  rp.advance();
  const p4 = rp.propose(saveScreen);
  assert.ok(p4.kind === 'decision' && p4.step.id === 'step-04', 'then Save replays');
  assert.deepEqual(
    rp.changes.map((c) => c.kind + ':' + c.step),
    ['optional-skipped:step-01', 'optional-skipped:step-02'],
  );
  assert.equal(rp.fallbacks, 0);

  // The same shape with a REQUIRED step (it served an obligation): never skipped — wait, then the controller, then re-sync.
  const required = {
    ...lock,
    steps: steps.map((x: any) => (x.id === 'step-01' ? { ...x, requirements: ['x'] } : x)),
  };
  const rq = new WarmReplayer(required);
  assert.equal(rq.propose(saveScreen).kind, 'wait', 'first miss waits');
  assert.equal(rq.propose(saveScreen).kind, 'fallback', 'then the controller gets a turn');
  const q = rq.propose(saveScreen);
  assert.ok(
    q.kind === 'decision' && q.step.id === 'step-04',
    'after the fallback the replay jumps to the step that resolves here',
  );
  assert.ok(rq.events.some((e) => /re-sync: skipped step-01, step-02, step-03/.test(e)));
  assert.deepEqual(
    rq.changes.map((c) => c.kind + ':' + c.step),
    ['controller:step-01', 'resumed:step-04'],
  );
});

test('time bound: a replay that has run longer than the cold run is abandoned at its next fallback; a fresh one is not', () => {
  const screen = { template: 's1', parts: [] as string[] };
  const steps: any[] = [
    {
      kind: 'act',
      id: 'step-01',
      action: { kind: 'tap' },
      target: { role: 'button', name: 'Gone', ordinal: 0, of: 1 },
      intent: 'Gone',
      requirements: ['x'],
      screen,
    },
  ];
  const base = {
    version: 'v11-mobile-warm-1',
    id: 'lock-t',
    coldRunId: 'c',
    coldOut: '/x',
    request: { appId: 'com.example', platform: 'android', scenario: 's', buildHash: null },
    plan: {
      obligations: [
        {
          id: 'x',
          kind: 'action',
          requirement: 'x',
          sourceQuote: 'x',
          phase: 'checkpoint',
          dependsOn: [],
        },
      ],
    },
    steps,
    compile: { skipped: [] },
    mode: { recommend: 'warm', reason: 'r' },
  } as any;
  let t = 0;
  const clock = () => t;
  const rp = new WarmReplayer({ ...base, coldMs: 100_000 }, 0.5, clock);
  const empty = obsOf([node('z', 'text', 'Nothing')]);
  assert.equal(rp.abandonReason(), null);
  t = 90_000;
  rp.propose(empty);
  rp.propose(empty);
  assert.equal(rp.abandonReason(), null, 'under the cold time: the controller gets its turn');
  t = 101_000;
  assert.match(rp.abandonReason() ?? '', /longer than the cold run \(100 s\)/);
  t = 0;
  const older = new WarmReplayer(base, 0.5, clock);
  t = 200_000;
  assert.equal(older.abandonReason(), null, 'no cold time recorded: 240 s default');
  t = 241_000;
  assert.ok(older.abandonReason());
  t = 0;
  const quick = new WarmReplayer({ ...base, coldMs: 5_000 }, 0.5, clock);
  t = 30_000;
  assert.equal(quick.abandonReason(), null, '60 s floor');
  t = 61_000;
  assert.ok(quick.abandonReason());
});

test('build hash covers an apk file or every file of an .app directory, in a stable order', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'build-'));
  writeFileSync(path.join(dir, 'app.apk'), 'bytes-v1');
  const h1 = buildHash(path.join(dir, 'app.apk'));
  writeFileSync(path.join(dir, 'app.apk'), 'bytes-v2');
  assert.notEqual(h1, buildHash(path.join(dir, 'app.apk')));
  mkdirSync(path.join(dir, 'X.app/Frameworks'), { recursive: true });
  writeFileSync(path.join(dir, 'X.app/Info.plist'), 'plist');
  writeFileSync(path.join(dir, 'X.app/Frameworks/a.dylib'), 'lib');
  const a = buildHash(path.join(dir, 'X.app'));
  writeFileSync(path.join(dir, 'X.app/Frameworks/a.dylib'), 'lib2');
  assert.notEqual(a, buildHash(path.join(dir, 'X.app')));
  assert.equal(a.length, 64);
});

test('a missing capture target is skipped as transient evidence when the next act step resolves strongly here', () => {
  const screen = { template: 's1', parts: [] as string[] };
  const steps: any[] = [
    {
      kind: 'capture',
      id: 'step-01',
      captures: [
        {
          requirementIds: ['added'],
          subject: 'snackbar',
          property: 'text',
          target: {
            role: 'text',
            name: '1 card added',
            id: 'com.app:id/snackbar_text',
            ordinal: 0,
            of: 1,
          },
          coldValue: '1 card added',
        },
      ],
      screen,
    },
    {
      kind: 'act',
      id: 'step-02',
      action: { kind: 'tap' },
      target: { role: 'button', name: 'Navigate up', ordinal: 0, of: 1 },
      intent: 'Navigate up',
      requirements: [],
      screen,
    },
  ];
  const lock = {
    version: 'v11-mobile-warm-1',
    id: 'lock-z',
    coldRunId: 'c',
    coldOut: '/x',
    request: { appId: 'com.app', platform: 'android', scenario: 's', buildHash: null },
    build: null,
    plan: {
      obligations: [
        {
          id: 'added',
          kind: 'observation',
          requirement: 'x',
          sourceQuote: 'x',
          phase: 'checkpoint',
          dependsOn: [],
        },
      ],
    },
    steps,
    compile: { skipped: [] },
  } as any;
  const rp = new WarmReplayer(lock);
  const editor = obsOf([node('n1', 'button', 'Navigate up'), node('f1', 'textfield', 'Front')]);
  const ctx = { evidenced: new Set(['added']) };
  let p = rp.propose(editor, ctx);
  let waits = 0;
  while (p.kind === 'wait') {
    waits++;
    p = rp.propose(editor, ctx);
  }
  assert.equal(waits, 3);
  assert.ok(
    p.kind === 'decision' && p.step.id === 'step-02',
    'the capture was skipped and the act step proposed',
  );
  assert.ok(rp.events.some((e) => /redundant evidence skipped/.test(e)));
  const rp2 = new WarmReplayer(lock);
  let q = rp2.propose(editor);
  while (q.kind === 'wait') q = rp2.propose(editor);
  assert.equal(
    q.kind,
    'fallback',
    'without earlier evidence for the requirement the controller recovers it',
  );
});

test('a control whose name is a per-run value resolves by the static label beside it', () => {
  const row = (ref: string, label: string, value: string): UiNode => ({
    ...node(ref, 'other'),
    children: [node(ref + 'l', 'text', label), node(ref + 'b', 'button', value)],
  });
  const cold = obsOf([row('r1', 'Device name', 'Smart Potato'), row('r2', 'Port', '53317')]);
  const sig = signatureOf(cold.tree.children![0]!.children![1]!, cold);
  assert.equal(sig.near, 'Device name');
  const live = obsOf([row('x1', 'Device name', 'Fine Orange'), row('x2', 'Port', '53317')]);
  const r = resolveSignature(live, sig);
  assert.ok(
    r.status === 'unique' && r.node.ref === 'x1b' && /label beside it/.test(r.basis),
    JSON.stringify(r),
  );
});

test('Flutter section labels merged into the parent name label the children by line', () => {
  const section: UiNode = {
    ...node('s1', 'text', 'Network\nServer\nDevice name'),
    children: [
      node('b1', 'button'),
      node('b2', 'button'),
      node('b3', 'button', 'Bright Raspberry'),
    ],
  };
  const cold = obsOf([section]);
  const sig = signatureOf(section.children![2]!, cold);
  assert.equal(sig.near, 'Device name');
  const live = obsOf([
    {
      ...node('s1', 'text', 'Network\nServer\nDevice name'),
      children: [node('c1', 'button'), node('c2', 'button'), node('c3', 'button', 'Calm Mango')],
    },
  ]);
  const r = resolveSignature(live, sig);
  assert.ok(r.status === 'unique' && r.node.ref === 'c3', JSON.stringify(r));
});

test('a notice line inside a Flutter section does not shift the row labels', () => {
  const section: UiNode = {
    ...node(
      's1',
      'text',
      'Network\nRestart the server to apply the settings!\nServer\nDevice name',
    ),
    children: [node('b1', 'button'), node('b2', 'button'), node('b3', 'button', 'QA Lantern')],
  };
  const obs = obsOf([section]);
  assert.equal(signatureOf(section.children![1]!, obs).near, 'Server');
  assert.equal(signatureOf(section.children![2]!, obs).near, 'Device name');
});

test('a controller fallback on one of the ambiguous candidates completes the saved step', () => {
  const steps: any[] = [
    {
      kind: 'act',
      id: 'step-08',
      action: { kind: 'tap' },
      target: { role: 'button', name: 'Add', ordinal: 1, of: 2 },
      intent: 'Add',
      requirements: [],
      screen: { template: 's2', parts: [] },
    },
  ];
  const lock = {
    version: 'v11-mobile-warm-1',
    id: 'l',
    coldRunId: 'c',
    coldOut: '/x',
    request: { appId: 'a', platform: 'ios', scenario: 's', buildHash: null },
    build: null,
    plan: {
      obligations: [
        {
          id: 'x',
          kind: 'action',
          requirement: 'x',
          sourceQuote: 'x',
          phase: 'final',
          dependsOn: [],
        },
      ],
    },
    steps,
    compile: { skipped: [] },
  } as any;
  const rp = new WarmReplayer(lock);
  const form = obsOf([
    node('a1', 'button', 'Add'),
    node('t', 'textfield', 'Title'),
    node('a2', 'button', 'Add'),
    node('a3', 'button', 'Add'),
  ]);
  assert.ok(rp.fallbackHitsSavedStep('tap', form.tree.children![2]!, form));
  assert.ok(!rp.fallbackHitsSavedStep('tap', form.tree.children![1]!, form));
});

test('a lock is refused for a different requirement, app or platform', async () => {
  const { loadMobileLock } = await import('../src/brain/warm.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'lock-'));
  const lock = {
    version: 'v11-mobile-warm-1',
    id: 'lock-x',
    coldRunId: 'c',
    coldOut: '/x',
    request: {
      appId: 'com.app',
      platform: 'android',
      scenario: 'Verify the total is $20.',
      buildHash: null,
    },
    build: null,
    plan: {
      obligations: [
        {
          id: 'x',
          kind: 'action',
          requirement: 'x',
          sourceQuote: 'x',
          phase: 'final',
          dependsOn: [],
        },
      ],
    },
    steps: [{ kind: 'verify', id: 'v', requirements: ['x'] }],
    compile: { skipped: [] },
  };
  writeFileSync(path.join(dir, 'warm.json'), JSON.stringify(lock));
  const f = path.join(dir, 'warm.json');
  assert.doesNotThrow(() =>
    loadMobileLock(f, {
      appId: 'com.app',
      platform: 'android',
      scenario: 'Verify the total is $20.',
    }),
  );
  assert.throws(
    () =>
      loadMobileLock(f, {
        appId: 'com.app',
        platform: 'android',
        scenario: 'Verify the total is $25.',
      }),
    /different scenario/,
  );
  assert.throws(() =>
    loadMobileLock(f, {
      appId: 'com.other',
      platform: 'android',
      scenario: 'Verify the total is $20.',
    }),
  );
  assert.throws(() =>
    loadMobileLock(f, { appId: 'com.app', platform: 'ios', scenario: 'Verify the total is $20.' }),
  );
});
