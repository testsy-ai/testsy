/** agent.act's cache-friendly memory (src/engine/act-transcript.ts): the page is sent as its changes within a page. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { observationFor, feedbackFor } from '../src/engine/act-transcript.js';

const el = (ref: string, text: string, extra: Record<string, unknown> = {}) => ({
  ref,
  tag: 'button',
  text,
  at: [0, 0, 10, 10] as [number, number, number, number],
  ...extra,
});
const page = (url: string, elements: any[], scroll = { x: 0, y: 0 }): any => ({
  url,
  title: 'Shop',
  viewport: { width: 1280, height: 800 },
  scroll,
  dialogs: [],
  elements,
  truncation: {
    listed: elements.length,
    total: elements.length,
    omitted: 0,
    omittedInteractive: 0,
    note: '',
  },
  canvases: 0,
  canvasCoverage: 0,
  iframes: 0,
  shadowRoots: 0,
  nativeSelects: 0,
});
const many = Array.from({ length: 30 }, (_, n) => el('e' + n, 'Item ' + n));

test('act transcript: the first turn and a new page are sent complete', () => {
  const now = page('https://shop.test/', many);
  assert.equal(observationFor(null, now), now);
  const moved = page('https://shop.test/cart', many);
  assert.equal(observationFor(now, moved), moved);
});

test('act transcript: within a page only what changed is sent; most of the page changed sends it complete', () => {
  const before = page('https://shop.test/', many);
  const after = page(
    'https://shop.test/',
    [
      ...many.slice(1, 29).map((e) => (e.ref === 'e5' ? { ...e, text: 'Item 5 (added)' } : e)),
      el('e99', 'Checkout'),
    ],
    { x: 0, y: 400 },
  );
  assert.deepEqual(observationFor(before, after), {
    changesSincePreviousTurn: true,
    scroll: { x: 0, y: 400 },
    truncation: after.truncation,
    changed: [{ ...many[5], text: 'Item 5 (added)' }, el('e99', 'Checkout')],
    removed: ['e0', 'e29'],
    unchanged: 27,
  });
  const rebuilt = page(
    'https://shop.test/',
    many.map((e) => ({ ...e, text: e.text + '!' })),
  );
  assert.equal(observationFor(before, rebuilt), rebuilt);
});

test("act transcript: feedback keeps each receipt's outcome and drops diagnostics and standing reminders", () => {
  const receipt = {
    dispatched: true,
    target: { ref: 'e19', tag: 'button', text: 'Delete', box: { x: 1, y: 2, width: 3, height: 4 } },
    urlBefore: 'https://shop.test/a',
    urlAfter: 'https://shop.test/b',
    navigated: true,
    newTab: false,
    dialogs: [],
    readiness: { quiet: true, elapsedMs: 576 },
    modality: 'mouse',
  };
  assert.deepEqual(
    feedbackFor({
      operation: 'batch',
      operations: [{ index: 0, status: 'dispatched', receipt }],
      changes: { appeared: ['button "Remove"'] },
      instruction: 'Only saved/dispatched operations ran; skipped operations were not executed.',
    }),
    {
      operation: 'batch',
      operations: [
        {
          index: 0,
          status: 'dispatched',
          receipt: { dispatched: true, navigated: true, urlAfter: '/b', modality: 'mouse' },
        },
      ],
      changes: { appeared: ['button "Remove"'] },
    },
  );
  const goalCheck = {
    operation: 'goal-check',
    instruction: 'The page does not show the goal reached yet.',
  };
  assert.deepEqual(feedbackFor(goalCheck), goalCheck);
});
