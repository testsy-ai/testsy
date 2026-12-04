import { test } from 'node:test';
import assert from 'node:assert/strict';
import { situationalGuidance } from '../src/brain/prompts-v2.js';

test('outside the app: a system sheet read through XCTest is listed by ref; without one, the grid only', () => {
  const node = (ref: string, role: string, name: string, y: number) => ({
    ref,
    role: role as never,
    name,
    state: { enabled: true },
    bounds: { x: 16, y, w: 361, h: 45 },
  });
  const tree = {
    ref: 'r1',
    role: 'other' as never,
    name: 'QA Lab',
    state: { enabled: true },
    bounds: { x: 0, y: 0, w: 393, h: 852 },
    children: [
      {
        ...node('rsheet', 'dialog', 'System sheet over the app', 404),
        children: [node('rs1', 'button', 'Close', 404), node('rs6', 'cell', 'Copy', 602)],
      },
    ],
  };
  const obs = {
    screenKey: 's',
    app: { id: 'a', foreground: true },
    viewport: { w: 393, h: 852 },
    keyboardVisible: false,
    tree,
    capturedAt: '',
  } as never;
  const g = situationalGuidance(obs, {
    outside: 'a system sheet over the app',
    pureVision: true,
    platform: 'ios',
  })!;
  assert.match(g, /system sheet's own controls are listed \(rs refs/);
  const bare = { ...(obs as object), tree: { ...tree, children: [] } } as never;
  assert.match(
    situationalGuidance(bare, {
      outside: 'Notification Center',
      pureVision: true,
      platform: 'ios',
    })!,
    /There is no element list/,
  );
});
