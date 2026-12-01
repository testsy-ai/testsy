/** The browser actions the controller may ask for, as a schema. Plain data: no browser here. */
import { z } from 'zod';

export const point = { x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() };

export const actionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('click'), ...point }).strict(),
  z.object({ type: z.literal('fill'), ...point, text: z.string().max(2000) }).strict(),
  z.object({ type: z.literal('inspect'), ...point }).strict(),
  z.object({ type: z.literal('select'), target: z.string(), label: z.string().max(500) }).strict(),
  z
    .object({ type: z.literal('scroll'), ...point, dy: z.number().finite().min(-1600).max(1600) })
    .strict(),
  z
    .object({
      type: z.literal('key'),
      key: z.enum([
        'Enter',
        'Tab',
        'Escape',
        'Backspace',
        'ControlOrMeta+A',
        'ArrowDown',
        'ArrowUp',
        'Home',
        'End',
        'PageDown',
        'PageUp',
      ]),
    })
    .strict(),
  z.object({ type: z.literal('wait') }).strict(),
  z.object({ type: z.literal('back') }).strict(),
  z.object({ type: z.literal('switch'), tab: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal('upload'), file: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal('review') }).strict(),
]);
