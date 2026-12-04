/** Explore's export: a passed run's lock, trace and captures become a test file, which then runs with no act model call. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  checkTimeout,
  exportTest,
  e2eLocatorCode,
  keptSteps,
  locatorCode,
  valueChecks,
} from '../src/project/codegen.js';
import { resolveConfig } from '../src/project/config.js';
import { collectTests, findTestFiles } from '../src/project/load.js';
import { runTests } from '../src/project/runner.js';
import { project, serveTodo, todoModel } from './helpers/project-app.js';

const sig = (o: any) => ({
  tag: 'input',
  role: null,
  name: '',
  text: '',
  sig: {},
  ordinal: 0,
  structureKey: 'k',
  ...o,
});
const lockFor = (url: string): any => ({
  request: {
    url: url + '/',
    scenario: 'Add the todo Buy milk.\nCheck it is listed with 1 item left.',
  },
  contract: {
    obligations: [
      { id: 'add', kind: 'action', requirement: 'Add the todo Buy milk.' },
      {
        id: 'listed',
        kind: 'observation',
        requirement: 'Buy milk is listed and the counter says 1 item left.',
      },
    ],
  },
  steps: [
    {
      id: 'a1',
      kind: 'act',
      action: { type: 'fill', ref: 'e2', text: 'Buy milk' },
      target: sig({ role: 'textbox', name: 'New todo' }),
      requirements: ['add'],
      expect: {},
    },
    {
      id: 'a2',
      kind: 'act',
      action: { type: 'click', ref: 'e9' },
      target: sig({ tag: 'h1', role: 'heading', text: 'Todos' }),
      requirements: ['add'],
      expect: { outcome: 'The click had no observed effect.' },
    },
    {
      id: 'a3',
      kind: 'act',
      action: { type: 'press', ref: 'e2', key: 'Enter' },
      target: sig({ role: 'textbox', name: 'New todo' }),
      requirements: ['add'],
      expect: {},
    },
    {
      id: 'c0',
      kind: 'capture',
      name: 'Todo',
      subject: 'todo',
      property: 'text',
      targets: [
        sig({ tag: 'li', role: 'listitem', text: 'Buy milk', sig: { testid: 'todo-item' } }),
      ],
      requirements: ['listed'],
    },
    {
      id: 'c1',
      kind: 'capture',
      name: 'Counter',
      subject: 'counter',
      property: 'text',
      targets: [sig({ tag: 'span', sig: { testid: 'count' }, text: 'item left' })],
      requirements: ['listed'],
    },
    {
      id: 'a4',
      kind: 'act',
      action: { type: 'drag_ref', ref: 'e5', to: 'e6' },
      target: sig({}),
      requirements: ['add'],
      expect: {},
    },
  ],
});

test("export to e2e: its screen takes the same queries; a CSS-only target or a role outside its vocabulary is the agent's", () => {
  assert.equal(
    e2eLocatorCode(sig({ tag: 'button', role: 'button', name: 'Save' })),
    'screen.getByRole("button", { name: "Save", exact: true })',
  );
  assert.equal(e2eLocatorCode(sig({ tag: 'div', sig: { classes: ['card'] } as any })), null);
  assert.equal(e2eLocatorCode(sig({ tag: 'div', role: 'generic', name: 'Panel' })), null);
});

test('export: a click that changed the page is kept even when the same button is clicked next; a name many elements share gets its place', () => {
  const next = sig({ tag: 'button', role: 'button', name: 'Next month', structureKey: 'nav' });
  const suspend = sig({ tag: 'button', role: 'button', name: 'Suspend', structureKey: 'row-btn' });
  const lock: any = {
    request: {
      url: 'https://app.test/',
      scenario: 'Go two months on, then suspend the second member',
    },
    contract: { obligations: [{ id: 'go', kind: 'action', requirement: 'Go on and suspend.' }] },
    steps: [
      {
        id: 'a1',
        kind: 'act',
        action: { type: 'click', ref: 'e1' },
        target: next,
        requirements: ['go'],
        expect: {},
      },
      {
        id: 'a2',
        kind: 'act',
        action: { type: 'click', ref: 'e1' },
        target: next,
        requirements: ['go'],
        expect: {},
      },
      {
        id: 'a3',
        kind: 'act',
        action: { type: 'click', ref: 'e9' },
        target: suspend,
        requirements: ['go'],
        expect: {},
      },
    ],
  };
  const trace = [
    { id: 'a1', op: 'act', effect: { assessment: 'confirmed' } },
    { id: 'a2', op: 'act', effect: { assessment: 'confirmed' } },
    { id: 'a3', op: 'act', before: 's3', effect: { assessment: 'confirmed' } },
  ];
  const row = (ref: string, y: number) => ({
    ref,
    tag: 'button',
    name: 'Suspend',
    at: [10, y, 50, 20],
  });
  const observation = (id: string) =>
    id === 's3' ? { elements: [row('e9', 140), row('e8', 100), row('e7', 180)] } : null;
  for (const format of ['testsy', 'e2e'] as const) {
    const ex = exportTest({ lock, trace, captures: [], observation, name: 'two months', format });
    assert.equal(ex.code.match(/name: "Next month"/g)?.length, 2, `${format}: both clicks kept`);
    assert.match(
      ex.code,
      /getByRole\("button", \{ name: "Suspend", exact: true \}\)\.nth\(1\)\.click\(\)/,
    );
  }
});

test('export: a reading step of the plan is not exported as an assert', () => {
  const lock: any = {
    request: { url: 'https://shop.test/', scenario: 'Book the date the page asks for' },
    contract: {
      obligations: [
        { id: 'read', kind: 'observation', requirement: 'Read the exact date the page requires.' },
        {
          id: 'done',
          kind: 'observation',
          requirement: 'The page says the appointment is booked.',
        },
      ],
    },
    steps: [],
  };
  const ex = exportTest({ lock, trace: [], captures: [], observation: () => null, name: 'books' });
  assert.doesNotMatch(ex.code, /agent\.assert\("Read the exact date/);
  assert.match(ex.code, /agent\.assert\("The page says the appointment is booked\."\)/);
});

test('export: locators prefer test id, then role and name, then text', () => {
  assert.equal(
    locatorCode(sig({ tag: 'li', text: 'Buy milk', sig: { testid: 'todo-item' } })),
    'page.getByTestId("todo-item").filter({ hasText: "Buy milk" })',
  );
  assert.equal(
    locatorCode(sig({ role: 'textbox', name: 'Email' })),
    'page.getByRole("textbox", { name: "Email", exact: true })',
  );
  assert.equal(
    locatorCode(sig({ tag: 'a', role: 'link', text: 'Active', ordinal: 1 })),
    'page.getByRole("link", { name: "Active" })',
  );
  assert.equal(
    locatorCode(sig({ tag: 'li', sig: { testid: 'row' }, ordinal: 2 })),
    'page.getByTestId("row").nth(2)',
  );
  assert.equal(
    locatorCode(sig({ tag: 'div', text: 'Hello' })),
    'page.getByText("Hello", { exact: true })',
  );
  assert.equal(
    locatorCode(sig({ tag: 'canvas', sig: { classes: ['board'] } })),
    'page.locator("canvas.board").first()',
  );
});

test('export: a passed run becomes agent.act with exact steps, expects from captured values, an assert per check', async () => {
  const app = await serveTodo();
  try {
    const lock = lockFor(app.url);
    const captures = [
      { id: 'c0', value: 'Buy milk' },
      { id: 'c1', value: '1 item left' },
    ];
    const ex = exportTest({
      lock,
      trace: [{ id: 'a1', op: 'act', intent: { description: 'Type the todo' } }],
      captures,
      observation: () => null,
      name: 'adds a todo',
      baseURL: app.url,
    });
    assert.match(ex.code, /import \{ test \} from '@testsy-ai\/testsy';/);
    assert.match(ex.code, /await page\.goto\("\/"\);/);
    assert.match(
      ex.code,
      /await agent\.act\("Add the todo Buy milk\.", async \(\) => \{\n\s+await page\.getByRole\("textbox", \{ name: "New todo", exact: true \}\)\.fill\("Buy milk"\);\n\s+await page\.getByRole\("textbox", \{ name: "New todo", exact: true \}\)\.press\("Enter"\);/,
    );
    assert.match(ex.code, /toContainText\("1 item left"\)/);
    assert.match(
      ex.code,
      /await agent\.assert\("Buy milk is listed and the counter says 1 item left\."\);/,
    );
    assert.deepEqual(ex.dropped.length, 1, 'the click that did nothing is left out');
    assert.equal(ex.agentOnly.length, 1, 'the drag is left to the agent');
    assert.match(ex.code, /await agent\.act\("drag_ref"\);|await agent\.act\(".*"\);/);
    const pw = exportTest({
      lock,
      trace: [],
      captures,
      observation: () => null,
      name: 'adds a todo',
      baseURL: app.url,
      format: 'playwright',
    });
    assert.match(pw.code, /from '@playwright\/test'/);
    assert.doesNotMatch(pw.code, /agent\./);
    // The same run as an e2e test: exact steps on e2e's screen locators under the goal, the drag left to its agent.
    const e2e = exportTest({
      lock,
      trace: [],
      captures,
      observation: () => null,
      name: 'adds a todo',
      baseURL: app.url,
      format: 'e2e',
    });
    assert.match(
      e2e.code,
      /import \{ test \} from '@e2e-dev\/web';\nimport \{ expect \} from 'e2e';/,
    );
    assert.match(
      e2e.code,
      /test\("adds a todo", async \(\{ app, agent, screen \}\) => \{\n\s+await app\.open\("\/"\);/,
    );
    assert.match(
      e2e.code,
      /\/\/ Add the todo Buy milk\.\n\s+await screen\.getByRole\("textbox", \{ name: "New todo", exact: true \}\)\.fill\("Buy milk"\);/,
    );
    assert.match(e2e.code, /await expect\(screen\..*\)\.toContainText\("1 item left"\)/);
    assert.match(
      e2e.code,
      /await agent\.assert\("Buy milk is listed and the counter says 1 item left\."\);/,
    );
    assert.match(e2e.code, /await agent\.act\("[^"]*"\);/, "the drag is the agent's");
    assert.doesNotMatch(e2e.code, /\bpage\./);

    // The exported test, minus the drag left to the agent, runs: exact steps first, so no act model call.
    const root = await project({});
    const code = ex.code
      .replace("from '@testsy-ai/testsy'", "from 'TESTSY_API'")
      .replace(/\n\n\s+await agent\.act\("[^"]*"\);\n/, '\n');
    await mkdir(join(root, 'tests'), { recursive: true });
    await writeFile(
      join(root, 'tests/adds.testsy.ts'),
      code.replaceAll(
        'TESTSY_API',
        (await import('node:url')).pathToFileURL(join(process.cwd(), 'src/project/index.ts')).href,
      ),
    );
    const config = resolveConfig({ baseURL: app.url }, root, null, {});
    const m = todoModel();
    const [r] = await runTests(await collectTests(findTestFiles(config.testDir), root), config, {
      actLoop: 'snapshot',
      ask: m.ask,
    });
    assert.equal(r.status, 'passed', r.error);
    assert.equal(r.steps.find((s) => s.kind === 'act')!.how, 'code');
    assert.deepEqual(m.calls, { 'agent-assert': 1 });
  } finally {
    await app.close();
  }
});

test('export: exploration is left out (a click that did nothing, a toggle the run undid)', () => {
  const box = sig({
    tag: 'input',
    role: 'checkbox',
    name: 'Mark all as complete',
    structureKey: 'toggle',
  });
  const label = sig({ tag: 'label', text: 'Buy milk', structureKey: 'label' });
  const steps: any[] = [
    {
      id: 'a5',
      kind: 'act',
      action: { type: 'click' },
      target: label,
      expect: { outcome: 'dispatched but the receipt reports retry effect none-observed' },
    },
    {
      id: 'a7',
      kind: 'act',
      action: { type: 'click' },
      target: box,
      expect: { outcome: 'completed both todos' },
    },
    {
      id: 'a8',
      kind: 'act',
      action: { type: 'click' },
      target: box,
      expect: { outcome: 'the counter is back to 2 items left' },
    },
    {
      id: 'a11',
      kind: 'act',
      action: { type: 'click' },
      target: sig({ tag: 'li', role: 'listitem', text: 'Buy milk' }),
      expect: {},
    },
    {
      id: 'a12',
      kind: 'act',
      action: { type: 'click' },
      target: sig({ tag: 'a', role: 'link', text: 'Active' }),
      expect: {},
    },
    {
      id: 'a13',
      kind: 'act',
      action: { type: 'click' },
      target: sig({ tag: 'a', role: 'link', text: 'Active' }),
      expect: {},
    },
  ];
  const r = keptSteps(
    steps,
    new Map([['a8', { intent: { description: 'Restore both todos to active' } }]]),
  );
  assert.deepEqual(
    r.kept.map((s) => s.id),
    ['a11', 'a13'],
    'a link clicked twice in a row is kept once (it is not a toggle that cancels out)',
  );
  assert.equal(r.dropped.length, 4);
});

test('export: a captured value becomes checks on the elements that show it', () => {
  const strong = sig({ tag: 'strong', text: '1', structureKey: 's' });
  const count = sig({
    tag: 'span',
    text: 'item left',
    sig: { testid: 'todo-count' },
    structureKey: 'c',
  });
  const item = sig({ tag: 'li', text: 'Buy milk', sig: { testid: 'todo-item' } });
  assert.deepEqual(
    valueChecks('1\n1 item left', [strong, count]),
    [[count, '1 item left']],
    'the line inside a longer one is dropped; test id first',
  );
  assert.deepEqual(
    valueChecks('Buy milk\nBuy milk', [item]),
    [[item, 'Buy milk']],
    'repeated lines once',
  );
  const option = sig({ tag: 'button', text: 'Trail Mix 500 g', sig: { testid: 'option' } });
  assert.deepEqual(
    valueChecks('Search for trail mix and pick exactly Trail Mix 500 g.', [option]),
    [],
    'a sentence that names an element is not on it',
  );
  assert.deepEqual(
    valueChecks('$54.00', [sig({ tag: 'canvas' })]),
    [],
    'nothing shows it: left to the assert',
  );
});

test('export: more detours from live runs are left out', () => {
  const box = sig({
    tag: 'input',
    role: 'checkbox',
    name: 'Mark all as complete',
    structureKey: 'toggle',
  });
  const label = sig({ tag: 'label', text: 'Buy milk', structureKey: 'label' });
  const row = sig({ tag: 'li', role: 'listitem', text: 'Buy milk', structureKey: 'li' });
  const act = (id: string, target: any, action: any = { type: 'click' }) => ({
    id,
    kind: 'act',
    action,
    target,
    requirements: ['done'],
    expect: {},
  });
  const ids = (steps: any[]) => keptSteps(steps, new Map()).kept.map((s) => s.id);
  assert.deepEqual(
    ids([act('b1', label), act('b2', row)]),
    ['b2'],
    'a label click its row click replaced',
  );
  assert.deepEqual(
    ids([
      act('d1', box),
      act('d2', sig({ tag: 'label', text: 'Walk the dog', structureKey: 'label' })),
      act('d3', box),
      act('d4', row),
    ]),
    ['d2', 'd4'],
    'a toggle set back with a step in between',
  );
  assert.deepEqual(
    ids([act('e1', row), act('e2', row, { type: 'click', viaCoordinates: { x: 388, y: 271 } })]),
    ['e2'],
    'the same row clicked again at another spot',
  );
  assert.deepEqual(
    ids([act('f1', row, { type: 'click', count: 2 }), act('f2', row)]),
    ['f1', 'f2'],
    'a double click is not an attempt',
  );
  // Two unlabelled checkboxes in one form look alike except for their place: ticking one and unticking the other
  // is not a toggle set back (the-internet.herokuapp.com/checkboxes, found by the model benchmark).
  const first = sig({
    tag: 'input',
    role: 'checkbox',
    structureKey: 'input|checkbox||form#checkboxes|',
    ordinal: 0,
  });
  const second = { ...first, ordinal: 1, anchor: { key: 'k', index: 1 } };
  assert.deepEqual(
    ids([act('g1', first), act('g2', second)]),
    ['g1', 'g2'],
    'two look-alike checkboxes',
  );
  assert.deepEqual(
    ids([act('h1', second), act('h2', second)]),
    [],
    'the same checkbox ticked and unticked',
  );
});

test('export: a check of a value that came late waits for it (a spinner, then the result)', () => {
  const trace = [
    { id: 'a0', op: 'navigate', at: '2026-12-03T03:32:45.000Z' },
    { id: 'a1', op: 'act', at: '2026-12-03T03:32:48.000Z' },
  ];
  // the-internet dynamic loading: Hello World! read 7.5 s after clicking Start (found by the model benchmark).
  assert.equal(checkTimeout({ at: '2026-12-03T03:32:55.500Z' }, trace), 12000);
  assert.equal(checkTimeout({ at: '2026-12-03T03:32:50.000Z' }, trace), undefined);
  assert.equal(checkTimeout({ at: '2026-12-03T03:34:48.000Z' }, trace), 30000);
  assert.equal(checkTimeout({ at: '2026-12-03T03:32:46.000Z' }, trace), undefined);
  assert.equal(checkTimeout({}, trace), undefined);
});
