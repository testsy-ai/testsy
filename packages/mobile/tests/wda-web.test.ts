import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webElements } from '../src/device/wda.js';

const r = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const source = {
  type: 'XCUIElementTypeApplication',
  rect: r(0, 0, 402, 874),
  children: [
    { type: 'XCUIElementTypeButton', label: 'Open Web Lab', rect: r(12, 179, 378, 43) },
    {
      type: 'XCUIElementTypeWebView',
      rect: r(0, 235, 402, 639),
      children: [
        {
          type: 'XCUIElementTypeOther',
          rect: r(0, 235, 402, 2000),
          children: [
            { type: 'XCUIElementTypeStaticText', label: 'Web Lab', rect: r(20, 300, 200, 40) },
            {
              type: 'XCUIElementTypeLink',
              label: 'Text fields',
              rect: r(20, 600, 180, 50),
              children: [
                {
                  type: 'XCUIElementTypeStaticText',
                  label: 'Text fields',
                  rect: r(30, 610, 120, 30),
                },
              ],
            },
            {
              type: 'XCUIElementTypeTextField',
              label: 'Your name',
              value: '',
              rect: r(20, 700, 300, 44),
            },
            { type: 'XCUIElementTypeStaticText', label: '•', rect: r(20, 760, 10, 10) },
            { type: 'XCUIElementTypeLink', label: 'Deep link', rect: r(20, 1500, 180, 50) },
          ],
        },
      ],
    },
  ],
};

test("web view content: controls and worded text inside the web view, a control's own text folded in, off-view and symbols left out", () => {
  const els = webElements(source);
  assert.deepEqual(
    els.map((e) => `${e.type}:${e.label}`),
    ['StaticText:Web Lab', 'Link:Text fields', 'TextField:Your name'],
  );
  assert.deepEqual(els[0]!.webView, { x: 0, y: 235, w: 402, h: 639 });
});
test('no web view: nothing', () => {
  assert.deepEqual(
    webElements({
      type: 'XCUIElementTypeApplication',
      children: [{ type: 'XCUIElementTypeButton', label: 'x', rect: r(0, 0, 10, 10) }],
    }),
    [],
  );
});

test('JSON source types without the XCUIElementType prefix (as WDA sends them)', () => {
  const strip = (n: any): any => ({
    ...n,
    type: n.type.replace('XCUIElementType', ''),
    children: (n.children ?? []).map(strip),
  });
  assert.deepEqual(
    webElements(strip(source)).map((e) => e.label),
    ['Web Lab', 'Text fields', 'Your name'],
  );
});

test('a <select> picker wheel and the Done bar outside the web view are listed with the page', () => {
  const withPicker = {
    ...source,
    children: [
      ...source.children,
      {
        type: 'XCUIElementTypeOther',
        rect: r(0, 600, 402, 274),
        children: [
          {
            type: 'XCUIElementTypeToolbar',
            rect: r(0, 600, 402, 44),
            children: [{ type: 'XCUIElementTypeButton', label: 'Done', rect: r(340, 605, 50, 34) }],
          },
          {
            type: 'XCUIElementTypePicker',
            rect: r(0, 644, 402, 216),
            children: [
              { type: 'XCUIElementTypePickerWheel', value: 'Australia', rect: r(0, 644, 402, 216) },
            ],
          },
        ],
      },
    ],
  };
  assert.deepEqual(
    webElements(withPicker)
      .slice(-2)
      .map((e) => `${e.type}:${e.label || e.value}`),
    ['Button:Done', 'PickerWheel:Australia'],
  );
});
