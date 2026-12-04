// Tap-point geometry shared by the device adapters. Pure.
import type { UiNode, UiRole } from '../surface.js';

const CONTROL_ROLES = new Set<UiRole>([
  'button',
  'textfield',
  'securefield',
  'switch',
  'checkbox',
  'radio',
  'slider',
  'picker',
  'link',
  'tab',
]);

/** The y of the tallest horizontal band of `node` crossed by none of the other controls inside it, or null when it holds
 *  none (or no band is usable). */
export function freeBand(node: UiNode, all: UiNode[]): number | null {
  const b = node.bounds;
  const nested = all.filter(
    (n) =>
      n.ref !== node.ref &&
      CONTROL_ROLES.has(n.role) &&
      n.bounds.w > 0 &&
      n.bounds.h > 0 &&
      n.bounds.x >= b.x - 1 &&
      n.bounds.y >= b.y - 1 &&
      n.bounds.x + n.bounds.w <= b.x + b.w + 1 &&
      n.bounds.y + n.bounds.h <= b.y + b.h + 1 &&
      n.bounds.w * n.bounds.h < b.w * b.h * 0.6 &&
      n.bounds.w >= b.w * 0.25,
  ); // icon-sized end buttons (a mic, a clear ×) are caretEndPoint's
  if (!nested.length) return null;
  const spans = nested
    .map((n) => [n.bounds.y, n.bounds.y + n.bounds.h] as const)
    .sort((p, q) => p[0] - q[0]);
  const bands: Array<[number, number]> = [];
  let y = b.y;
  for (const [s0, e0] of spans) {
    if (s0 > y) bands.push([y, s0]);
    y = Math.max(y, e0);
  }
  if (b.y + b.h > y) bands.push([y, b.y + b.h]);
  // the tallest band; on a near tie the upper one (a field's input sits above its helper text and buttons)
  const best = bands.reduce<[number, number] | null>(
    (m, c) => (!m || c[1] - c[0] > (m[1] - m[0]) * 1.2 ? c : m),
    null,
  );
  return best && best[1] - best[0] >= 16 ? Math.round((best[0] + best[1]) / 2) : null;
}
