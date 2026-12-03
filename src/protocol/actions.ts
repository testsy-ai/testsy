/** The browser actions the controller may ask for: their schema, keys and modifiers, and which need vision. */
import { z } from 'zod';

export /** controller contract: DOM-first, vision on demand.
 * The model acts on engine-assigned refs. It never supplies selectors, code or
 * coordinates. Captured values are read by the engine from the element, never
 * transcribed by the model. Screenshots are evidence and an optional aid.
 */
const ref = z
  .string()
  .regex(/^e[0-9]+$/, 'Use an exact ref from the current observation (e.g. e12)');

export const KEYS = [
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowDown',
  'ArrowUp',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageDown',
  'PageUp',
  'Space',
] as const;

// A key, or a shortcut: up to three modifiers + one key (Control+Z, Shift+ArrowRight, ControlOrMeta+A, Alt+/).
// A single printable character is a key too: site shortcuts such as / ? j k g n.
export const keySchema = z.union([
  z.enum(KEYS),
  z.string().regex(/^[!-~]$/, 'one printable character'),
  z
    .string()
    .regex(
      /^((Control|Alt|Shift|Meta|ControlOrMeta)\+){1,3}([A-Za-z0-9]|F[1-9]|F1[0-2]|Enter|Tab|Escape|Backspace|Delete|ArrowDown|ArrowUp|ArrowLeft|ArrowRight|Home|End|PageDown|PageUp|Space|[\/\-=\[\];',.`])$/,
      'a key or Modifier+Key shortcut',
    ),
]);

export const MODIFIERS = z
  .array(z.enum(['Shift', 'Alt', 'Control', 'Meta', 'ControlOrMeta']))
  .max(3);

export // Where a ref-anchored drag ends: on another element (a list slot, a drop zone, a column), by an offset in CSS px from
// the dragged element's centre (resize handles, splitters, map pans, swipes), or at a fraction of a slider track
// (0 = start, 1 = end; the track is found from the thumb unless given). The engine takes every point from the live
// element boxes, so the model never supplies pixel coordinates for DOM elements.
const dragTarget = z.union([
  z.object({ ref, side: z.enum(['before', 'after']).nullable().optional() }).strict(),
  z
    .object({
      dx: z.number().finite().min(-4000).max(4000),
      dy: z.number().finite().min(-4000).max(4000),
    })
    .strict(),
  z
    .object({
      fraction: z.number().min(0).max(1),
      track: ref.nullable().optional(),
      axis: z.enum(['x', 'y']).nullable().optional(),
    })
    .strict(),
]);

/** What an upload sends: a supplied file's index (f# in suppliedFiles), or a download id (d0) the run saved. */
const uploadFile = z.union([
  z.number().int().min(0).max(99),
  z.string().regex(/^d[0-9]{1,3}$/, 'a download id such as d0'),
]);
export const browserActionSchema = z.discriminatedUnion('type', [
  // count 2 = double-click (double-tap), 3 = triple-click; button right = context menu (a long press on touch);
  // modifiers are held during the click (Shift to extend a selection, ControlOrMeta to add to it).
  z
    .object({
      type: z.literal('click'),
      ref,
      count: z
        .union([z.literal(1), z.literal(2), z.literal(3)])
        .nullable()
        .optional(),
      button: z.enum(['left', 'right', 'middle']).nullable().optional(),
      modifiers: MODIFIERS.nullable().optional(),
    })
    .strict(),
  z.object({ type: z.literal('fill'), ref, text: z.string().max(2000) }).strict(),
  // Type a stored test credential (credentials lists name + username; the password is never shown to the controller).
  z
    .object({
      type: z.literal('fill_credential'),
      ref,
      credential: z.string().min(1).max(80),
      field: z.enum(['username', 'password']),
    })
    .strict(),
  z.object({ type: z.literal('select'), ref, option: z.string().min(1).max(200) }).strict(),
  z.object({ type: z.literal('check'), ref, checked: z.boolean() }).strict(),
  z.object({ type: z.literal('press'), ref: ref.nullable(), key: keySchema }).strict(),
  z.object({ type: z.literal('hover'), ref }).strict(),
  z
    .object({
      type: z.literal('scroll'),
      ref: ref.nullable(),
      direction: z.enum(['down', 'up']),
      container: ref.nullable().optional(),
      // Jump to this fraction of the scroll range (0 top, 1 end), as dragging the scrollbar does.
      to: z.number().min(0).max(1).nullable().optional(),
    })
    .strict(),
  z.object({ type: z.literal('back') }).strict(),
  z.object({ type: z.literal('wait'), seconds: z.number().int().min(1).max(5) }).strict(),
  z.object({ type: z.literal('switch_tab'), index: z.number().int().min(0).max(8) }).strict(),
  z
    .object({
      type: z.literal('upload'),
      ref: ref.nullable(),
      // A supplied file's index, or a download id (d0) to upload a file this run downloaded.
      file: uploadFile,
      files: z.array(uploadFile).max(10).optional(),
    })
    .strict(),
  // Open a downloaded file (d#) or a supplied/library file (f#) in an engine file-viewer tab: facts, rows, text, pages, frames.
  z
    .object({
      type: z.literal('open_file'),
      file: z.string().regex(/^[df][0-9]{1,3}$/, 'a download id (d0) or a supplied file (f3)'),
    })
    .strict(),
  // Return to a page this run already visited (its exact recorded URL). Never an invented URL.
  z.object({ type: z.literal('revisit'), url: z.string().url() }).strict(),
  // Open a URL the request names (the start URL, a URL written in the request) or another page of a site this run is already on;
  // tab 'new' keeps the current page open to come back to (multi-site flows: create in an admin site, confirm on the public site).
  z
    .object({
      type: z.literal('open'),
      url: z.string().url(),
      tab: z.enum(['current', 'new']).optional(),
    })
    .strict(),
  // Ref-anchored gestures (DOM mode, no vision needed): a person's drag (press, hold, move, linger, release; it waits at
  // the edge of a scrolling list until an off-screen target scrolls in), a wheel turn over an element, a press held for
  // ms (hold-to-confirm), and a two-finger pinch on an element (touch devices).
  z
    .object({
      type: z.literal('drag_ref'),
      ref,
      grip: z
        .enum([
          'center',
          'left',
          'right',
          'top',
          'bottom',
          'top-left',
          'top-right',
          'bottom-left',
          'bottom-right',
        ])
        .nullable()
        .optional(),
      to: dragTarget,
      holdMs: z.number().int().min(0).max(3000).nullable().optional(),
      modifiers: MODIFIERS.nullable().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('wheel_ref'),
      ref,
      dx: z.number().finite().min(-3000).max(3000).nullable().optional(),
      dy: z.number().finite().min(-3000).max(3000).nullable().optional(),
      modifiers: MODIFIERS.nullable().optional(),
    })
    .strict(),
  z
    .object({ type: z.literal('press_hold'), ref, ms: z.number().int().min(200).max(5000) })
    .strict(),
  // Select text with the mouse: a drag from the first to the last character of text (an exact part of the element's text), or of the whole element text.
  z
    .object({
      type: z.literal('select_text'),
      ref,
      text: z.string().min(1).max(500).nullable().optional(),
    })
    .strict(),
  z.object({ type: z.literal('pinch_ref'), ref, scale: z.number().min(0.25).max(4) }).strict(),
  // A quick swipe (flick) as a finger or mouse makes it: no hold, released while still moving, so velocity-based
  // recognisers (swipe to delete, card swipes, sheet dismiss, carousel flicks) and finger scrolling with momentum see it.
  // edge = start at the screen edge (drawers, edge-swipe back); ref null = the middle of the screen.
  z
    .object({
      type: z.literal('swipe'),
      ref: ref.nullable(),
      direction: z.enum(['left', 'right', 'up', 'down']),
      distance: z.number().int().min(20).max(2000).nullable().optional(),
      speed: z.enum(['flick', 'normal', 'slow']).nullable().optional(),
      edge: z.boolean().nullable().optional(),
    })
    .strict(),
  // Several fingers on an element (touch devices): rotate by degrees, pan together by dx/dy, pinch by scale, or tap.
  z
    .object({
      type: z.literal('multi_touch'),
      ref,
      gesture: z.enum(['rotate', 'pan', 'pinch', 'tap']),
      fingers: z
        .union([z.literal(2), z.literal(3)])
        .nullable()
        .optional(),
      degrees: z.number().min(-360).max(360).nullable().optional(),
      dx: z.number().finite().min(-2000).max(2000).nullable().optional(),
      dy: z.number().finite().min(-2000).max(2000).nullable().optional(),
      scale: z.number().min(0.25).max(4).nullable().optional(),
    })
    .strict(),
  // Turn the phone or tablet (touch-device runs): the viewport swaps sides and the page gets orientation events.
  z.object({ type: z.literal('rotate'), orientation: z.enum(['portrait', 'landscape']) }).strict(),
  // Vision-mode actions: accepted only while the engine reports visionActive=true.
  z
    .object({
      type: z.literal('click_at'),
      x: z.number().finite().nonnegative(),
      y: z.number().finite().nonnegative(),
      button: z.enum(['left', 'right']).optional(),
      count: z.union([z.literal(1), z.literal(2)]).optional(),
      modifiers: z
        .array(z.enum(['Shift', 'Alt', 'Control', 'Meta', 'ControlOrMeta']))
        .max(3)
        .optional(),
    })
    .strict(),
  // drag: press at from, move through optional via points (curves, freehand strokes, arcs around a rotation centre), release at to.
  z
    .object({
      type: z.literal('drag'),
      holdMs: z.number().int().min(0).max(3000).nullable().optional(),
      from: z
        .object({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() })
        .strict(),
      via: z
        .array(
          z
            .object({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() })
            .strict(),
        )
        .max(16)
        .optional(),
      to: z
        .object({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() })
        .strict(),
      modifiers: z
        .array(z.enum(['Shift', 'Alt', 'Control', 'Meta', 'ControlOrMeta']))
        .max(3)
        .optional(),
    })
    .strict(),
  // Touch screens only: two-finger pinch centred on (x,y); scale>1 spreads the fingers (zoom in), <1 pinches (zoom out).
  z
    .object({
      type: z.literal('pinch'),
      x: z.number().finite().nonnegative(),
      y: z.number().finite().nonnegative(),
      scale: z.number().min(0.25).max(4),
    })
    .strict(),
  z.object({ type: z.literal('type_text'), text: z.string().min(1).max(500) }).strict(),
  // Pointer moved over (x,y) without clicking: canvas tooltips, hover cards on charts/maps.
  z
    .object({
      type: z.literal('hover_at'),
      x: z.number().finite().nonnegative(),
      y: z.number().finite().nonnegative(),
    })
    .strict(),
  // V12's point scroll: a mouse wheel turned over (x,y), e.g. to zoom a map or scroll a canvas/inner panel. dy<0 = wheel up.
  z
    .object({
      type: z.literal('wheel'),
      x: z.number().finite().nonnegative(),
      y: z.number().finite().nonnegative(),
      dy: z.number().finite().min(-1600).max(1600),
    })
    .strict(),
]);

export const VISION_ACTIONS = new Set([
  'click_at',
  'hover_at',
  'drag',
  'type_text',
  'wheel',
  'pinch',
]);
