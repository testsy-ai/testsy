// Engine gaps built 2026-10-21: scrollTo (Appium's scrollToElement), iOS hardware-keyboard keys (HID usages).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hidKey } from '../src/device/hardware.js';
import { holdsWords, scrollTo } from '../src/device/scroll-to.js';
const norm3 = (t: string) => t.toLowerCase();
import { toAction, modelActionSchema } from '../src/brain/schemas.js';
import type { Action, Observation, Surface, UiNode } from '../src/surface.js';

const base = {
  ref: null,
  text: null,
  submit: null,
  direction: null,
  url: null,
  ms: null,
  credential: null,
  field: null,
  cell: null,
  to: null,
  toRef: null,
  toCell: null,
  box: null,
  path: null,
  distance: null,
  hold: null,
  zoom: null,
  degrees: null,
  edge: null,
  op: null,
} as const;

test('hidKey: names, letters, digits and modifiers → HID keyboard usages', () => {
  assert.equal(hidKey('enter'), 40);
  assert.equal(hidKey('a'), 4);
  assert.equal(hidKey('z'), 29);
  assert.equal(hidKey('1'), 30);
  assert.equal(hidKey('0'), 39);
  assert.equal(hidKey('3'), 32);
  assert.equal(hidKey('cmd'), 227);
  assert.equal(hidKey('Shift'), 225);
  assert.equal(hidKey('f10'), 67);
  assert.equal(hidKey('up'), 82);
  assert.equal(hidKey('nope'), null);
});

test('scrollTo: the model action needs the words; ref kept only when it is on the screen', () => {
  const a = modelActionSchema.parse({ ...base, kind: 'scrollTo', text: ' Privacy ', ref: 'r9' });
  assert.deepEqual(toAction(a, 'app', new Set(['r9']), {}, new Map(), null), {
    kind: 'scrollTo',
    text: 'Privacy',
    ref: 'r9',
  });
  assert.deepEqual(toAction(a, 'app', new Set(), {}, new Map(), null), {
    kind: 'scrollTo',
    text: 'Privacy',
  });
  assert.throws(
    () => toAction({ ...a, text: null }, 'app', new Set(), {}, new Map(), null),
    /scrollTo needs text/,
  );
});

/** A list of 40 rows, 10 on the screen at a time; a swipe up moves 5 rows on. */
function fakeList(start = 0) {
  let top = start;
  const swipes: string[] = [];
  const row = (i: number, y: number): UiNode => ({
    ref: `r${i}`,
    role: 'cell',
    name: `Row ${i}`,
    state: { enabled: true },
    bounds: { x: 0, y, w: 400, h: 70 },
  });
  const s = {
    platform: 'ios',
    adapter: 'fake',
    deviceId: 'x',
    async observe(): Promise<Observation> {
      const kids = Array.from({ length: 10 }, (_, k) => row(top + k, 100 + k * 70));
      return {
        screenKey: `k${top}`,
        app: { id: 'a', foreground: true },
        viewport: { w: 400, h: 874, scale: 3 },
        keyboardVisible: false,
        tree: {
          ref: 'root',
          role: 'other',
          state: { enabled: true },
          bounds: { x: 0, y: 0, w: 400, h: 874 },
          children: kids,
        },
        capturedAt: '',
      };
    },
    async act(a: Action) {
      if (a.kind === 'swipe') {
        swipes.push(a.direction);
        // further down: a slow drag (the list stops where the finger lifts); back up: a short flick that cannot pull to refresh
        if (a.direction === 'up') assert.ok((a.ms ?? 0) >= 600, 'scrollTo drags slowly');
        else assert.ok((a.distance ?? 100) <= 12 && (a.ms ?? 1000) < 300, 'back up: a short flick');
        top = Math.max(0, Math.min(30, top + (a.direction === 'up' ? 5 : -8)));
      }
      return { applied: true, startedAt: '', durationMs: 0 };
    },
    async screenshot() {
      throw new Error('no screenshot here');
    },
  } as unknown as Surface;
  return {
    s,
    swipes,
    toTop: () => {
      top = 0;
    },
  };
}

test('scrollTo: swipes further down until the row is on the screen, then back up when the list was left scrolled down', async () => {
  const a = fakeList();
  assert.match(await scrollTo(a.s, { text: 'Row 23' }, { settleMs: 1 }), /after 3 swipe/);
  assert.deepEqual(a.swipes, ['up', 'up', 'up'], 'further down = the finger moves up');
  const d = fakeList();
  assert.match(
    await scrollTo(d.s, { text: 'Row 23', direction: 'up' }, { settleMs: 1 }),
    /on the screen/,
  );
  assert.equal(
    d.swipes[0],
    'up',
    'asked up, but the rows are numbered and Row 23 is further down: no swipe the wrong way',
  );
  const b = fakeList(30);
  assert.match(await scrollTo(b.s, { text: 'row 2' }, { settleMs: 1 }), /"row 2" is on the screen/);
  assert.ok(b.swipes.includes('down'));
  const c = fakeList();
  await assert.rejects(
    scrollTo(c.s, { text: 'Row 99', max: 30 }, { settleMs: 1 }),
    /did not come into view \(reached the end of the list/,
  );
});

test("scrollTo: with the list named, words outside it do not count (the screen's instructions name the row to find)", async () => {
  let top = 0;
  const swipes: string[] = [];
  const s = {
    platform: 'ios',
    adapter: 'fake',
    deviceId: 'x',
    async observe(): Promise<Observation> {
      const rows = Array.from({ length: 10 }, (_, k): UiNode => ({
        ref: `c${top + k}`,
        role: 'cell',
        name: `Row ${top + k}`,
        state: { enabled: true },
        bounds: { x: 0, y: 200 + k * 60, w: 400, h: 60 },
      }));
      return {
        screenKey: `k${top}`,
        app: { id: 'a', foreground: true },
        viewport: { w: 400, h: 874, scale: 3 },
        keyboardVisible: false,
        capturedAt: '',
        tree: {
          ref: 'root',
          role: 'other',
          state: { enabled: true },
          bounds: { x: 0, y: 0, w: 400, h: 874 },
          children: [
            {
              ref: 'r1',
              role: 'text',
              name: 'Scroll to Row 23 and tap it',
              state: { enabled: true },
              bounds: { x: 0, y: 80, w: 400, h: 40 },
            },
            {
              ref: 'list',
              role: 'scroll',
              scrollable: true,
              state: { enabled: true },
              bounds: { x: 0, y: 200, w: 400, h: 674 },
              children: rows,
            },
          ],
        },
      };
    },
    async act(a: Action) {
      if (a.kind === 'swipe') {
        swipes.push(a.direction);
        top = Math.max(0, Math.min(30, top + (a.direction === 'up' ? 5 : -8)));
      }
      return { applied: true, startedAt: '', durationMs: 0 };
    },
    async screenshot() {
      throw new Error('no screenshot here');
    },
  } as unknown as Surface;
  assert.match(
    await scrollTo(s, { text: 'Row 23', ref: 'list' }, { settleMs: 1 }),
    /cell "Row 23"/,
  );
  assert.ok(swipes.length >= 3, `swiped to the row (${swipes.join(',')})`);
});

test('scrollTo: a numbered list is steered by its numbers — flings while the row is far, the right way from the start', async () => {
  let top = 0;
  const moves: string[] = [];
  const s = {
    platform: 'android',
    adapter: 'fake',
    deviceId: 'x',
    async observe(): Promise<Observation> {
      const rows = Array.from({ length: 10 }, (_, k): UiNode => ({
        ref: `c${k}`,
        role: 'button',
        name: `Row ${String(top + k + 1).padStart(4, '0')}`,
        state: { enabled: true },
        bounds: { x: 0, y: 200 + k * 60, w: 400, h: 60 },
      }));
      return {
        screenKey: `k${top}`,
        app: { id: 'a', foreground: true },
        viewport: { w: 400, h: 874, scale: 3 },
        keyboardVisible: false,
        capturedAt: '',
        tree: {
          ref: 'root',
          role: 'other',
          state: { enabled: true },
          bounds: { x: 0, y: 0, w: 400, h: 874 },
          children: [
            {
              ref: 'list',
              role: 'scroll',
              scrollable: true,
              state: { enabled: true },
              bounds: { x: 0, y: 140, w: 400, h: 734 },
              children: [
                {
                  ref: 'h',
                  role: 'text',
                  name: 'All 600 rows are loaded. Scroll to Row 0512 and tap it.',
                  state: { enabled: true },
                  bounds: { x: 0, y: 140, w: 400, h: 50 },
                },
                ...rows,
              ],
            },
          ],
        },
      };
    },
    async fling() {
      moves.push('fling');
      top = Math.min(590, top + 120);
      return true;
    },
    async dragTo(_x0: number, y0: number, _x1: number, y1: number) {
      moves.push(y1 < y0 ? 'drag-on' : 'drag-back');
      top = Math.max(0, Math.min(590, top + (y1 < y0 ? 8 : -8)));
      return true;
    },
    async act() {
      moves.push('swipe');
      return { applied: true, startedAt: '', durationMs: 0 };
    },
    async screenshot() {
      throw new Error('no screenshot here');
    },
  } as unknown as Surface;
  assert.match(
    await scrollTo(s, { text: 'Row 0512', ref: 'list' }, { settleMs: 1 }),
    /button "Row 0512"/,
  );
  assert.ok(
    moves.filter((m) => m === 'fling').length >= 3 && moves.length < 25,
    `flings, then drags (${moves.join(',')})`,
  );
});

test('scrollTo: the words match whole words — "Row 3" is not "Row 30"', async () => {
  const a = fakeList(30);
  assert.match(
    await scrollTo(a.s, { text: 'Row 3', direction: 'up' }, { settleMs: 1 }),
    /"Row 3" is on the screen \(cell "Row 3"/,
  );
  assert.ok(
    holdsWords('Item 3, Row 3 of 100', norm3('item 3')) &&
      !holdsWords('Item 37', norm3('item 3')) &&
      holdsWords('Total: 30', norm3('total:')) &&
      !holdsWords('Subtotal: 30', norm3('total: 30')),
  );
});

test('scrollTo (Android): a swipe that opens a row is reported, not taken for the end of the list', async () => {
  let opened = false;
  const list = (): UiNode => ({
    ref: 'r1',
    role: 'scroll',
    scrollable: true,
    state: { enabled: true },
    bounds: { x: 0, y: 100, w: 400, h: 700 },
    children: [
      {
        ref: 'r2',
        role: 'cell',
        name: 'Item 40',
        state: { enabled: true },
        bounds: { x: 0, y: 120, w: 400, h: 70 },
      },
    ],
  });
  const s = {
    platform: 'android',
    adapter: 'fake',
    deviceId: 'x',
    async observe(): Promise<Observation> {
      return {
        screenKey: 'k',
        app: { id: 'a', foreground: true },
        viewport: { w: 400, h: 874, scale: 3 },
        keyboardVisible: false,
        capturedAt: '',
        tree: {
          ref: 'root',
          role: 'other',
          state: { enabled: true },
          bounds: { x: 0, y: 0, w: 400, h: 874 },
          children: opened
            ? [
                {
                  ref: 'r9',
                  role: 'text',
                  name: 'Item 24 details',
                  state: { enabled: true },
                  bounds: { x: 0, y: 100, w: 400, h: 60 },
                },
              ]
            : [list()],
        },
      };
    },
    async act() {
      opened = true;
      return { applied: true, startedAt: '', durationMs: 0 };
    },
    async screenshot() {
      throw new Error('no screenshot here');
    },
  } as unknown as Surface;
  await assert.rejects(
    scrollTo(s, { text: 'Item 3', direction: 'up' }, { settleMs: 1 }),
    /no longer on the screen \(now: "Item 24 details"\)/,
  );
});

test('scrollTo (Android): back toward the start is a fling with set times (short finger travel); a plain swipe only when the surface has none', async () => {
  const f = fakeList(30),
    flings: number[][] = [];
  const s = Object.assign(Object.create(null), f.s, {
    platform: 'android',
    async fling(x0: number, y0: number, x1: number, y1: number, ms: number) {
      flings.push([x0, y0, x1, y1, ms]);
      return true;
    },
  }) as Surface;
  // the fake list does not move on a fling: it reports the end of the list after two still observations
  await assert.rejects(scrollTo(s, { text: 'Row 2', direction: 'up' }, { settleMs: 1 }));
  assert.ok(
    flings.length >= 2 && f.swipes.every((d) => d !== 'down'),
    'the way back flings, it does not swipe',
  );
  const [x0, y0, x1, y1, ms] = flings[0]!;
  assert.equal(x0, x1);
  assert.ok(y1 > y0 && y1 - y0 <= 874 * 0.12 && ms! < 100, 'down, short, quick');
  const g = fakeList(30),
    h = Object.assign(Object.create(null), g.s, {
      platform: 'android',
      async fling() {
        return false;
      },
    }) as Surface;
  assert.match(await scrollTo(h, { text: 'row 2' }, { settleMs: 1 }), /"row 2" is on the screen/);
  assert.ok(g.swipes.includes('down'), 'no fling: the swipe');
});

test('scrollTo (iOS): the drag back stays inside the list (its scroll bar) and ends at its start, never a pull', async () => {
  const acts: Action[] = [];
  let pct = 5;
  const s = {
    platform: 'ios',
    adapter: 'fake',
    deviceId: 'x',
    async observe(): Promise<Observation> {
      return {
        screenKey: 'k',
        app: { id: 'a', foreground: true },
        viewport: { w: 393, h: 852, scale: 3 },
        keyboardVisible: false,
        capturedAt: '',
        tree: {
          ref: 'root',
          role: 'other',
          state: { enabled: true },
          bounds: { x: 0, y: 0, w: 393, h: 852 },
          children: [
            {
              ref: 'b',
              role: 'slider',
              name: 'Vertical scroll bar, 11 pages',
              value: `${pct}%`,
              state: { enabled: true },
              bounds: { x: 360, y: 177, w: 30, h: 626 },
            },
            {
              ref: 'r',
              role: 'button',
              name: `Item ${pct}`,
              state: { enabled: true },
              bounds: { x: 0, y: 300, w: 393, h: 68 },
            },
          ],
        },
      };
    },
    async act(a: Action) {
      acts.push(a);
      pct = Math.max(0, pct - 1);
      return { applied: true, startedAt: '', durationMs: 0 };
    },
    async screenshot() {
      throw new Error('no screenshot here');
    },
  } as unknown as Surface;
  await scrollTo(s, { text: 'Item 1', direction: 'up', max: 2 }, { settleMs: 1 }).catch(
    () => undefined,
  );
  const a = acts[0] as Extract<Action, { kind: 'swipe' }>;
  // 5 % of 10 pages of a 626 pt bar = 313 pt above: 90 % of it + 20 pt = 302 pt = 35 % of the screen (under the 58 % that fits the bar)
  assert.equal(a.direction, 'down');
  assert.equal(a.distance, 35);
  assert.ok((a.ms ?? 0) >= 600, 'a slow drag, not a flick');
});

test('scrollTo (iOS, no scroll bar in the tree): a status-bar tap takes the list to its top, then the search goes forward', async () => {
  const f = fakeList(30);
  let taps = 0;
  const s = Object.assign(Object.create(null), f.s, {
    async tapStatusBar() {
      taps++;
      f.toTop();
      return true;
    },
  }) as Surface;
  assert.match(
    await scrollTo(s, { text: 'Row 12', direction: 'up' }, { settleMs: 1 }),
    /"Row 12" is on the screen/,
  );
  assert.equal(taps, 1);
  assert.ok(!f.swipes.includes('down'), 'no flicks back');
  assert.deepEqual(f.swipes, ['up'], 'forward from the top: Row 0 → Row 5 shows rows 5–14');
});

test('scrollTo: drags go through Surface.dragTo (set times, stops where the finger stops) where the surface has it', async () => {
  const f = fakeList(),
    drags: number[][] = [];
  const s = Object.assign(Object.create(null), f.s, {
    platform: 'android',
    async dragTo(x0: number, y0: number, x1: number, y1: number, ms: number) {
      drags.push([x0, y0, x1, y1, ms]);
      return f.s.act({ kind: 'swipe', direction: 'up', ms: 900 } as Action).then(() => true);
    },
  }) as Surface;
  assert.match(await scrollTo(s, { text: 'Row 23' }, { settleMs: 1 }), /"Row 23" is on the screen/);
  assert.equal(drags.length, 3);
  const [x0, y0, x1, y1, ms] = drags[0]!;
  assert.equal(x0, x1);
  assert.ok(y0 > y1 && y0 <= 874 * 0.92 && y1 >= 874 * 0.12, 'finger up, inside 12–92 %');
  assert.ok(Math.abs(y0 - y1 - 874 * 0.6) < 2, '60 % of the screen');
  assert.ok(ms! <= 300);
});

test('orientation read off the screen: a frame that is the screen or the screen turned decides; anything else is ignored', async () => {
  const { turnedOf, AndroidHardware } = await import('../src/device/hardware.js');
  const phone = { w: 1080, h: 2400 },
    tablet = { w: 2560, h: 1600 },
    ipad = { w: 820, h: 1180 };
  assert.equal(turnedOf(1080, 2400, phone), false);
  assert.equal(turnedOf(2400, 1080, phone), true);
  assert.equal(
    turnedOf(1080, 2274, phone),
    false,
    'a window above a 3-button bar (−5 %) is still the screen',
  );
  assert.equal(turnedOf(2560, 1600, tablet), false, "a tablet's own (landscape) is not turned");
  assert.equal(turnedOf(1600, 2560, tablet), true);
  assert.equal(turnedOf(1180, 820, ipad), true);
  assert.equal(turnedOf(600, 400, ipad), undefined, 'a sheet or a window: no reading');
  const hw = new AndroidHardware('emulator-0', 'x');
  hw.syncRotation(1);
  assert.equal(hw.landscape, true);
  hw.syncRotation(2);
  assert.equal(hw.landscape, false);
  hw.syncRotation(3);
  assert.equal(hw.landscape, true);
  hw.syncShape(1080, 2400, phone);
  assert.equal(hw.landscape, false);
  hw.syncShape(500, 500, phone);
  assert.equal(hw.landscape, false, 'unchanged');
});
