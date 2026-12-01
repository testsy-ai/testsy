/** Focus regions: the part of a screenshot a check is about, clipped to the image. */
import { boxSchema } from '../protocol/plan.js';
import type { z } from 'zod';
export type Box = z.infer<typeof boxSchema>;
type Viewport = { width: number; height: number };
/** A tiny rounding overflow clips only source pixels; the supplied box stays immutable. */
export function normalizeBox(box: Box, view: Viewport) {
  boxSchema.parse(box);
  const overflow = {
    right: Math.max(0, box.x + box.width - view.width),
    bottom: Math.max(0, box.y + box.height - view.height),
  };
  if (overflow.right > 2 || overflow.bottom > 2 || box.x >= view.width || box.y >= view.height)
    throw Error('Focus box outside source screenshot');
  return {
    rawBox: { ...box },
    box: {
      ...box,
      width: Math.min(box.width, view.width - box.x),
      height: Math.min(box.height, view.height - box.y),
    },
    clipped: overflow.right > 0 || overflow.bottom > 0,
    overflow,
  };
}
export function validateBox(box: Box, view: Viewport) {
  return normalizeBox(box, view);
}
/** Context frames evidence, never expands the actionable target or captured value. */
export function focusRegion(box: Box, view: Viewport, contextBox?: Box | null) {
  const target = normalizeBox(box, view).box;
  let context: Box | undefined;
  if (contextBox) {
    context = normalizeBox(contextBox, view).box;
    const gaps = [
      context.x - target.x,
      context.y - target.y,
      target.x + target.width - context.x - context.width,
      target.y + target.height - context.y - context.height,
    ];
    if (gaps.some((gap) => gap > 2))
      throw Error('Focus contextBox must contain the complete target/capture box');
    // Reconcile tiny coordinate rounding only for the derived evidence frame.
    // Neither raw box nor the actual clickable/captured target is expanded.
    const x = Math.min(context.x, target.x),
      y = Math.min(context.y, target.y);
    context = {
      x,
      y,
      width: Math.max(context.x + context.width, target.x + target.width) - x,
      height: Math.max(context.y + context.height, target.y + target.height) - y,
    };
  }
  const frame = context ?? target,
    padding = context ? 24 : 12;
  const x = Math.max(0, Math.floor(frame.x) - padding),
    y = Math.max(0, Math.floor(frame.y) - padding);
  return {
    x,
    y,
    width: Math.min(view.width - x, Math.ceil(frame.x + frame.width) + padding - x),
    height: Math.min(view.height - y, Math.ceil(frame.y + frame.height) + padding - y),
  };
}
export const FOCUS_FRAMING_PROMPT = `Focused screenshots: request a meaningful screenshot region in the SAME response, with no separate screenshot/model call. For an action, targetBox identifies the exact control/item containing the click; optional contextBox requests the surrounding complete component for the screenshot and must contain targetBox. For a capture, bbox identifies the actual value(s); optional contextBox includes their enclosing component, labels, units and distinguishing subject. Use contextBox whenever the tight target/value alone would lose meaning. Include sufficient breathing room and visible component boundaries: a calendar needs its month/year heading, relevant date grid and selection prompt; a form value needs its label and selected state; an item value needs the item's identity. These are examples, not site rules. Exclude unrelated neighboring components when possible, but do not sacrifice meaning to minimize area. verification.bbox and state.resultBox should likewise frame the complete outcome component, not merely the clicked point. All boxes use original viewport coordinates and must stay within visible pixels. If necessary context is offscreen, reveal/scroll then observe again; enlarging a crop cannot recover unseen pixels. Context does not change click coordinates, captured values or QA expectations. A wide context box does not imply every element inside is a target. Full source screenshots remain available when context is still insufficient.`;
