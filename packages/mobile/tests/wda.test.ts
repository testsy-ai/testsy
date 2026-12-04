import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fingersFromPaths, portFor, w3cActions, sliderReading } from '../src/device/wda.js';
import { twoFingerPaths } from '../src/surface.js';

test('wda: W3C touch actions, one pointer per finger', () => {
  const body = w3cActions(
    fingersFromPaths(twoFingerPaths({ x: 200, y: 400 }, { w: 402, h: 874 }, 3), 600),
  );
  assert.equal(body.actions.length, 2);
  const f = body.actions[0]!;
  assert.deepEqual(f.parameters, { pointerType: 'touch' });
  assert.deepEqual(
    f.actions.slice(0, 3).map((a) => a.type),
    ['pointerMove', 'pointerDown', 'pause'],
  );
  assert.equal(f.actions.at(-1)!.type, 'pointerUp');
  assert.equal(f.actions.length, 3 + 12 + 1);
  const [s1, e1] = [
    f.actions[0] as { x: number; y: number },
    f.actions.at(-2) as { x: number; y: number },
  ];
  assert.ok(Math.hypot(e1.x - 200, e1.y - 400) > Math.hypot(s1.x - 200, s1.y - 400) * 2.5); // fingers spread
});

test('wda: a stable port per simulator in 8200–8799', () => {
  const p = portFor('E227F1F1-0277-4450-904D-DA4432A60AE2');
  assert.equal(p, portFor('E227F1F1-0277-4450-904D-DA4432A60AE2'));
  assert.ok(p >= 8200 && p < 8800);
  assert.notEqual(p, portFor('511CF1B0-F740-485F-88A6-AA09631DE81B'));
});

test('sliderReading: percent or a 0–1 decimal; counts and units are unknown', () => {
  assert.equal(sliderReading('94%'), 0.94);
  assert.equal(sliderReading('0.4399999976158142'), 0.4399999976158142);
  assert.equal(sliderReading('.5'), 0.5);
  assert.equal(sliderReading('1'), null);
  assert.equal(sliderReading('12.5'), null);
  assert.equal(sliderReading('10 minutes'), null);
  assert.equal(sliderReading(undefined), null);
});

test('sourceElements: the share sheet header (a labelled leaf Other) is listed as text; containers named like code are not', async () => {
  const { sourceElements } = await import('../src/device/wda.js');
  const R = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
  // ios-share-source-probe, iPhone 18, Flutter QA Lab: WebDriverAgent's JSON source of the share sheet (abridged)
  const src = {
    type: 'Application',
    label: 'QA Lab',
    rect: R(0, 0, 393, 852),
    children: [
      { type: 'Other', label: 'dismiss popup', rect: R(-393, -852, 1179, 2556) },
      {
        type: 'Other',
        label: 'ShareSheet.RemoteContainerView',
        rect: R(0, 0, 393, 852),
        children: [
          { type: 'NavigationBar', label: 'UIActivityContentView', rect: R(0, 398, 393, 73) },
          { type: 'Other', label: 'example.com', rect: R(64, 423, 254, 23) },
          { type: 'Button', label: 'Close', rect: R(342, 404, 43, 45) },
          {
            type: 'Cell',
            label: 'Copy',
            rect: R(16, 602, 361, 56),
            children: [
              {
                type: 'Other',
                label: 'titleStackView',
                rect: R(36, 617, 279, 26),
                children: [{ type: 'StaticText', label: 'Copy', rect: R(36, 617, 279, 26) }],
              },
            ],
          },
          { type: 'Other', label: 'collectionView.footerEditView', rect: R(16, 721, 361, 64) },
        ],
      },
    ],
  };
  const els = sourceElements(src, { w: 393, h: 852 }).map((e) => `${e.type} ${e.label}`);
  assert.deepEqual(els, ['StaticText example.com', 'Button Close', 'Cell Copy', 'StaticText Copy']);
});
