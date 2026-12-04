// Model-facing contracts for the mobile brain. Kept simple on purpose: flat objects, enums, nullable fields — the
// strict structured-output subset V11's client enforces.
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { ANCHORS, DEVICE_OPS, type Action, type Point } from '../surface.js';
import { cellCenter, cellCount, type GridSpec } from './grid.js';

export const modelActionSchema = z
  .object({
    kind: z.enum([
      'tap',
      'longPress',
      'doubleTap',
      'tripleTap',
      'twoFingerTap',
      'tapBox',
      'tapCell',
      'tapText',
      'type',
      'typeCredential',
      'clear',
      'swipe',
      'scrollTo',
      'slide',
      'drag',
      'pinch',
      'edgeSwipe',
      'device',
      'pick',
      'back',
      'home',
      'launch',
      'terminate',
      'openUrl',
      'wait',
    ]),
    /** Element ref from the CURRENT observation (tap/longPress/type/clear; optional container for swipe). */
    ref: z.string().nullable(),
    text: z.string().max(500).nullable(),
    /** typeCredential: the supplied credential's name and which part to type (the engine types the value; the model never sees it). */
    credential: z.string().max(80).nullable(),
    field: z.enum(['username', 'password']).nullable(),
    /** tapBox: the target's bounding box on the attached screenshot, in pixels of that image (targets the tree does not
     *  have): the engine taps its centre. Offline test 2026-11-13 (docs/point-vs-grid-2026-11-13.md): the box's centre was
     *  inside the target 205 times of 216 on real screens against 46 for a grid cell's centre, and a box with no area is
     *  how the model says the target is not on the screen. */
    box: z
      .object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() })
      .strict()
      .nullable(),
    /** tapCell: the numbered grid cell on the attached screenshot (drags, strokes and pinches at places the tree does not have; taps when the grid is shown). */
    cell: z.number().int().nullable(),
    submit: z.boolean().nullable(),
    direction: z.enum(['up', 'down', 'left', 'right']).nullable(),
    url: z.string().max(500).nullable(),
    /** wait / background / lock: up to 60 s per turn (a map download, a sync: the request may say to wait minutes). */
    ms: z.number().int().min(100).max(60_000).nullable(),
    /** slide: where the slider should end up, 0 = start of the track … 1 = end. */
    to: z.number().min(0).max(1).nullable(),
    /** drag: where to drop / move to — an element ref or a grid cell (the drag starts at ref or cell). */
    toRef: z.string().nullable(),
    toCell: z.number().int().nullable(),
    /** drag: grid cells the finger passes through between the start and the end (a freehand stroke: signature, drawing, pattern lock). */
    path: z.array(z.number().int()).max(30).nullable(),
    /** drag without toRef/toCell: how far to move from the start in direction (percent of the screen's width for left/right, height for up/down). */
    distance: z.number().min(1).max(100).nullable(),
    /** drag: press and hold before moving (drag-and-drop, reordering a list, moving an icon); false = pan / move. */
    hold: z.boolean().nullable(),
    /** pinch: 2 = zoom in ×2, 0.5 = zoom out ×2 (null = 1); degrees turns the two fingers (rotate), clockwise positive. */
    zoom: z.number().min(0.2).max(5).nullable(),
    degrees: z.number().min(-360).max(360).nullable(),
    /** edgeSwipe: the screen edge the swipe starts from. */
    edge: z.enum(['left', 'right', 'top', 'bottom']).nullable(),
    /** device: what to do with the phone itself (its value, when it takes one, goes in text; a duration in ms). */
    op: z.enum(DEVICE_OPS).nullable(),
  })
  .strict();
export type ModelAction = z.infer<typeof modelActionSchema>;

export const decisionSchema = z
  .object({
    state: z
      .object({
        screen: z.string().max(160),
        phase: z.string().max(200),
        previousActionEffect: z.enum([
          'confirmed',
          'not-observed',
          'unexpected',
          'loading',
          'not-applicable',
        ]),
        effectEvidence: z.string().max(400),
      })
      .strict(),
    next: z.discriminatedUnion('type', [
      z
        .object({
          type: z.literal('act'),
          action: modelActionSchema,
          target: z.string().max(200),
          expectedEffect: z.string().max(300),
          requirements: z.array(z.string()).max(12),
          checkpoint: z.boolean(),
        })
        .strict(),
      z
        .object({
          type: z.literal('capture'),
          captures: z
            .array(
              z
                .object({
                  requirementIds: z.array(z.string()).min(1).max(8),
                  subject: z.string().max(160),
                  property: z.string().max(120),
                  value: z.string().max(500),
                  ref: z.string(),
                })
                .strict(),
            )
            .min(1)
            .max(8),
        })
        .strict(),
      z
        .object({ type: z.literal('verify'), requirements: z.array(z.string()).min(1).max(40) })
        .strict(),
      /** Ask for the current screenshot next turn: the tree lacks what is needed (a month name, an image, a chart). */
      z.object({ type: z.literal('look'), reason: z.string().min(1).max(300) }).strict(),
      z.object({ type: z.literal('finish') }).strict(),
      z.object({ type: z.literal('stop'), reason: z.string().min(1).max(700) }).strict(),
      /** V12 services (src/services/client.ts): ask a service-agent (email, sms, call, http) in words; the answer and the
       *  deterministic extractions (links, codes, fields) come back as feedback. One turn by itself, like a checkpoint. */
      z
        .object({
          type: z.literal('service'),
          service: z.string().min(1).max(40),
          action: z.string().min(1).max(40),
          prompt: z.string().min(1).max(1500),
          params: z
            .array(
              z.object({ name: z.string().min(1).max(80), value: z.string().max(2000) }).strict(),
            )
            .max(20)
            .nullable(),
          timeoutMs: z.number().int().min(1000).max(600000).nullable(),
          requirements: z.array(z.string()).min(1).max(12),
        })
        .strict(),
      /** Multi-actor runs (actors.ts): switch to another actor before this one can continue. */
      z
        .object({
          type: z.literal('handoff'),
          to: z.string().min(1).max(40),
          note: z.string().min(1).max(300),
          requirements: z.array(z.string()).min(1).max(12),
        })
        .strict(),
    ]),
  })
  .strict();
export type Decision = z.infer<typeof decisionSchema>;

export const checkSchema = z
  .object({
    id: z.string(),
    status: z.enum(['verified', 'mismatch', 'missing', 'agent_error']),
    reason: z.string().min(1).max(1200),
    sources: z.array(z.string()).max(12),
  })
  .strict();
export const verifySchema = z.object({ checks: z.array(checkSchema).min(1).max(40) }).strict();
export type Check = z.infer<typeof checkSchema>;

export const decisionJsonSchema = () => zodToJsonSchema(decisionSchema);
export const verifyJsonSchema = () => zodToJsonSchema(verifySchema);
export const planJsonSchema = (planSchema: z.ZodTypeAny) => zodToJsonSchema(planSchema);

/** Model action → Surface action. Throws on refs the current observation does not have (the engine reports it as feedback). */
/** The screenshot as the model got it this turn: its pixel size, and the part of the screen it shows (percent; the whole
 *  screen unless it is a close-up). A tapBox is given in these pixels. */
export type SentImage = {
  w: number;
  h: number;
  region?: { x: number; y: number; w: number; h: number };
};
export const NEEDS_SCREENSHOT = 'needs the screenshot';
export const NEEDS_GRID = 'needs the numbered grid';
/** The centre of a model's box as a point in percent of the screen. Refused: no screenshot this turn, a box with no
 *  area (the model's way of saying the target is not there), one outside the image, one too large to be one control. */
export function boxPoint(
  box: ModelAction['box'],
  image: SentImage | null,
  what: string,
): { x: number; y: number } {
  if (!image)
    throw new Error(
      `${what} ${NEEDS_SCREENSHOT}: it is attached next turn - answer again then, with box in that image's pixels`,
    );
  if (!box)
    throw new Error(
      `${what} needs box: x1,y1 (top left) and x2,y2 (bottom right) of the target in pixels of the attached image (${image.w} × ${image.h})`,
    );
  const x1 = Math.min(box.x1, box.x2),
    x2 = Math.max(box.x1, box.x2),
    y1 = Math.min(box.y1, box.y2),
    y2 = Math.max(box.y1, box.y2);
  // Four zeros (or a box with no area at the corner) is the model saying "not there"; a box with no area elsewhere is
  // a point, taken as given (a drag's start was answered as 80,740,80,740 - j_mweyw2819d4486cea3).
  if ((x2 - x1 < 1 || y2 - y1 < 1) && x2 <= 1 && y2 <= 1)
    throw new Error(
      `${what}: the box has no area. If the target is not visible in the attached screenshot it is not on this screen: do not tap a guess - scroll to it, close what covers it, wait, or go back`,
    );
  if (x1 < -2 || y1 < -2 || x2 > image.w + 2 || y2 > image.h + 2)
    throw new Error(
      `${what}: the box (${Math.round(x1)},${Math.round(y1)} to ${Math.round(x2)},${Math.round(y2)}) is outside the attached image, which is ${image.w} × ${image.h} pixels: give the box in that image's pixels`,
    );
  if ((x2 - x1) * (y2 - y1) > 0.5 * image.w * image.h)
    throw new Error(
      `${what}: the box covers more than half of the image: give the box of the one control to tap, tight around what is drawn`,
    );
  const r = image.region ?? { x: 0, y: 0, w: 100, h: 100 },
    cx = (x1 + x2) / 2 / image.w,
    cy = (y1 + y2) / 2 / image.h;
  return {
    x: Math.round((r.x + cx * r.w) * 100) / 100,
    y: Math.round((r.y + cy * r.h) * 100) / 100,
  };
}
export type CredentialSecrets = Map<string, { name: string; username: string; password: string }>;
export function toAction(
  a: ModelAction,
  appId: string,
  knownRefs: Set<string>,
  launch: {
    permissions?: Record<string, 'allow' | 'deny' | 'unset'>;
    args?: string[];
    env?: Record<string, string>;
    extras?: Record<string, string | number | boolean>;
    activity?: string;
  },
  secrets: CredentialSecrets = new Map(),
  grid: GridSpec | null = null,
  focusedOk = false,
  image: SentImage | null = null,
): Action {
  const needRef = () => {
    if (!a.ref || !knownRefs.has(a.ref))
      throw new Error(
        `ref ${a.ref ?? '(none)'} is not on the current screen; refs expire after every action`,
      );
    return a.ref;
  };
  const cellAt = (cell: number | null, what: string) => {
    if (!grid)
      throw new Error(
        `${what} by cell ${NEEDS_GRID}: it is attached next turn - answer again then`,
      );
    const c = cell != null ? cellCenter(cell, grid) : null;
    if (!c) throw new Error(`cell ${cell ?? '(none)'} is not on the grid (1–${cellCount(grid)})`);
    return c;
  };
  const refOk = (r: string | null): r is string => !!r && knownRefs.has(r);
  /** A gesture point from a ref (preferred) or a grid cell. */
  const pointFrom = (ref: string | null, cell: number | null, what: string): Point => {
    if (ref) {
      if (!refOk(ref))
        throw new Error(`ref ${ref} is not on the current screen; refs expire after every action`);
      return { ref };
    }
    if (a.box) return boxPoint(a.box, image, what);
    if (cell != null) return cellAt(cell, what);
    throw new Error(
      `${what} needs an element ref, a box on the attached screenshot, or a grid cell`,
    );
  };
  switch (a.kind) {
    case 'tap':
      return { kind: 'tap', ref: needRef() };
    case 'doubleTap': {
      const p = pointFrom(a.ref, a.cell, 'doubleTap');
      return 'ref' in p
        ? { kind: 'tap', ref: p.ref, double: true }
        : { kind: 'tapAt', x: p.x, y: p.y, double: true };
    }
    case 'tripleTap':
    case 'twoFingerTap': {
      const p = pointFrom(a.ref, a.cell, a.kind),
        v = a.kind === 'tripleTap' ? { taps: 3 } : { fingers: 2 as const };
      return 'ref' in p
        ? { kind: 'tap', ref: p.ref, ...v }
        : { kind: 'tapAt', x: p.x, y: p.y, ...v };
    }
    case 'drag': {
      let via = a.path?.length ? a.path.map((c) => cellAt(c, 'drag path')) : undefined;
      // A path given without a start begins at its first cell.
      let from: Point;
      if (!a.ref && a.cell == null && via?.length) {
        from = via[0]!;
        via = via.slice(1);
      } else from = pointFrom(a.ref, a.cell, 'drag (start)');
      // A straight move by direction + distance (no end target): the end is computed from the start's position.
      if (!a.toRef && a.toCell == null && a.direction && a.distance)
        return {
          kind: 'drag',
          from,
          by: { direction: a.direction, distance: a.distance },
          hold: a.hold ?? undefined,
        };
      // A freehand path without an explicit end ends at its last cell.
      if (via?.length && !a.toRef && a.toCell == null) {
        const end = via[via.length - 1]!;
        return {
          kind: 'drag',
          from,
          to: end,
          hold: a.hold ?? undefined,
          ...(via.length > 1 ? { via: via.slice(0, -1) } : {}),
        };
      }
      if (via && !via.length) via = undefined;
      // No end given: say exactly what is missing (the model sent "to" 0–1, a slider's field, or degrees, a pinch's).
      if (!a.toRef && a.toCell == null)
        throw new Error(
          `drag needs where it ends: toRef or toCell, or direction${a.direction ? ` (${a.direction}, given)` : ''} + distance = percent of the screen (1–100)${a.to != null ? '; "to" is for slide, not drag' : ''}${a.degrees != null ? '; to turn something use pinch with degrees' : ''}`,
        );
      // toRef with text = where inside it ("bottom-right", "top", "centre"): the end lands there, not on its centre.
      const toPt = pointFrom(
        a.toRef,
        a.toCell,
        'drag (where it ends: toRef / toCell, or direction + distance)',
      );
      const at = a.text
        ?.trim()
        .toLowerCase()
        .replace(/[\s_]+/g, '-')
        .replace('centre', 'center')
        .replace(/^(lower|bottom)-?/, 'bottom-')
        .replace(/^(upper|top)-?/, 'top-')
        .replace(/-$/, '');
      const anchored =
        'ref' in toPt && at && (ANCHORS as readonly string[]).includes(at)
          ? { ...toPt, at: at as (typeof ANCHORS)[number] }
          : toPt;
      return {
        kind: 'drag',
        from,
        to: anchored,
        hold: a.hold ?? undefined,
        ...(via ? { via } : {}),
      };
    }
    case 'pick':
      if (!a.text) throw new Error('pick needs text: the value to choose, as the picker shows it');
      return { kind: 'pick', ref: needRef(), value: a.text };
    case 'pinch': {
      if (a.zoom === null && !a.degrees)
        throw new Error('pinch needs zoom (2 = zoom in, 0.5 = zoom out) and / or degrees (rotate)');
      const at = a.ref || a.cell != null ? pointFrom(a.ref, a.cell, 'pinch') : undefined;
      return {
        kind: 'pinch',
        zoom: a.zoom ?? 1,
        ...(a.degrees ? { degrees: a.degrees } : {}),
        ...(at ? { at } : {}),
      };
    }
    case 'device': {
      if (!a.op) throw new Error(`device needs op (${DEVICE_OPS.join(', ')})`);
      const value = a.text?.trim() || undefined;
      // a recipe written under another op (appFiles / appState "appSettings.ui app=QA Lab", bench qf1101) is that recipe
      if (a.op !== 'recipe' && value && /^[a-z][a-zA-Z]*\.ui\s+\w+=/.test(value))
        return { kind: 'device', op: 'recipe', value };
      if (
        [
          'rotate',
          'appearance',
          'textSize',
          'location',
          'biometric',
          'network',
          'notification',
          'tapNotification',
          'clipboard',
          'locale',
          'sms',
        ].includes(a.op) &&
        !value
      )
        throw new Error(
          `device ${a.op} needs its value in text (rotate: landscape|portrait; appearance: dark|light; textSize: small|default|large|largest; location: "lat,lon"; biometric: match|fail; network: offline|online; notification / clipboard: the text; locale: e.g. fr-FR)`,
        );
      return {
        kind: 'device',
        op: a.op,
        ...(value ? { value } : {}),
        ...(a.ms != null ? { ms: a.ms } : {}),
        ...(a.op === 'tapNotification' && a.ref ? { ref: needRef() } : {}),
      };
    }
    case 'edgeSwipe':
      if (!a.edge) throw new Error('edgeSwipe needs edge (left, right, top or bottom)');
      return { kind: 'edgeSwipe', edge: a.edge };
    case 'tapBox': {
      const c = boxPoint(a.box, image, 'tapBox');
      return { kind: 'tapAt', x: c.x, y: c.y, long: a.text === 'long' ? true : undefined };
    }
    case 'tapCell': {
      if (!grid)
        throw new Error(
          `tapCell ${NEEDS_GRID}: it is attached next turn - answer again then (for a tap, tapBox on the screenshot is exact and needs no grid)`,
        );
      const c = a.cell != null ? cellCenter(a.cell, grid) : null;
      if (!c)
        throw new Error(`cell ${a.cell ?? '(none)'} is not on the grid (1–${cellCount(grid)})`);
      return { kind: 'tapAt', x: c.x, y: c.y, long: a.text === 'long' ? true : undefined };
    }
    case 'tapText': {
      const t = a.text?.replace(/^long:\s*/i, '').trim();
      if (!t)
        throw new Error('tapText needs text: the words on the target, as the screen shows them');
      return { kind: 'tapText', text: t, ...(/^long:/i.test(a.text ?? '') ? { long: true } : {}) };
    }
    case 'longPress': {
      // A box or a cell instead of a ref (an empty spot of the Home Screen, a widget, things the tree does not list): held there.
      if (!a.ref && a.box) {
        const c = boxPoint(a.box, image, 'longPress');
        return { kind: 'tapAt', x: c.x, y: c.y, long: true };
      }
      if (!a.ref && a.cell != null && grid) {
        const c = cellCenter(a.cell, grid);
        if (!c) throw new Error(`cell ${a.cell} is not on the grid (1–${cellCount(grid)})`);
        return { kind: 'tapAt', x: c.x, y: c.y, long: true };
      }
      if (!a.ref)
        throw new Error(
          'longPress needs ref (an element of the list) or box (on the attached screenshot: a widget, an empty spot of the Home Screen, anything the list does not have)',
        );
      return { kind: 'tap', ref: needRef(), long: true };
    }
    case 'type':
      if (a.text === null) throw new Error('type needs text');
      // No ref: type into the focused field — only right after a grid tap or with the keyboard up (else the ref is required).
      if (a.ref === null && focusedOk)
        return { kind: 'typeFocused', text: a.text, submit: a.submit ?? undefined };
      return { kind: 'type', ref: needRef(), text: a.text, submit: a.submit ?? undefined };
    case 'typeCredential': {
      const c = a.credential ? secrets.get(a.credential) : undefined;
      if (!c)
        throw new Error(
          `unknown credential "${a.credential ?? ''}"; supplied: ${[...secrets.keys()].join(', ') || 'none'}${secrets.size ? '' : ' — no credentials are stored for this run: a username/password written in the request is typed with type'}`,
        );
      if (a.field !== 'username' && a.field !== 'password')
        throw new Error('typeCredential needs field username or password');
      const value = a.field === 'password' ? c.password : c.username;
      if (a.ref === null && focusedOk)
        return {
          kind: 'typeFocused',
          text: value,
          submit: a.submit ?? undefined,
          secret: a.field === 'password',
        };
      return {
        kind: 'type',
        ref: needRef(),
        text: value,
        submit: a.submit ?? undefined,
        secret: a.field === 'password',
      };
    }
    case 'clear':
      return { kind: 'clear', ref: needRef() };
    case 'scrollTo': {
      if (!a.text?.trim())
        throw new Error('scrollTo needs text: the words of the row / element to bring into view');
      return {
        kind: 'scrollTo',
        text: a.text.trim(),
        ...(a.direction ? { direction: a.direction } : {}),
        ...(a.ref && knownRefs.has(a.ref) ? { ref: a.ref } : {}),
      };
    }
    case 'swipe':
      if (!a.direction) throw new Error('swipe needs direction');
      return {
        kind: 'swipe',
        direction: a.direction,
        ref: a.ref && knownRefs.has(a.ref) ? a.ref : undefined,
      };
    case 'slide': {
      if (a.to === null)
        throw new Error('slide needs to (where the slider should end up, 0–1 along the track)');
      return { kind: 'slide', ref: needRef(), to: a.to };
    }
    case 'back':
      return { kind: 'back' };
    case 'home':
      return { kind: 'home' };
    case 'launch':
      return {
        kind: 'launch',
        appId,
        reset: false,
        permissions: launch.permissions,
        args: launch.args,
        env: launch.env,
        extras: launch.extras,
        activity: launch.activity,
      };
    case 'terminate':
      return { kind: 'terminate', appId };
    case 'openUrl':
      if (!a.url) throw new Error('openUrl needs url');
      return { kind: 'openUrl', url: a.url };
    case 'wait':
      return { kind: 'wait', ms: a.ms ?? 1500 };
  }
}

/** The step label of a model action, with the parameters a reader (the verifier, the report) needs to see what was done:
 *  the gesture's direction, hold, distance, destination, value — "swipe r42: Echo row" alone could not show that Echo was
 *  swiped LEFT, and "tapCell 40" could not show a touch-and-hold (bench img-1023, 2026-10-23). Starts with the kind so the
 *  engine's repeat check (same label three times) keeps working. Credential values never appear (typeCredential names the account). */
export function labelOf(a: ModelAction, target: string): string {
  const q = (t: string | null | undefined, n = 40) =>
    t ? ` "${t.length > n ? t.slice(0, n - 1) + '…' : t}"` : '';
  const at = a.ref
    ? ` ${a.ref}`
    : a.box
      ? ` box ${[a.box.x1, a.box.y1, a.box.x2, a.box.y2].map((v) => Math.round(v / 10) * 10).join(',')}`
      : a.cell != null
        ? ` cell ${a.cell}`
        : '';
  const to = a.toRef
    ? ` → ${a.toRef}${a.text ? ` (${a.text})` : ''}`
    : a.toCell != null
      ? ` → cell ${a.toCell}`
      : a.direction && a.distance
        ? ` ${a.direction} ${a.distance}%`
        : '';
  let head: string;
  switch (a.kind) {
    case 'tapBox':
      head = `tapBox${at}${a.text === 'long' ? ' (long press)' : ''}`;
      break;
    case 'tapCell':
      head = `tapCell${at}${a.text === 'long' ? ' (long press)' : a.text === 'zoom' ? ' (zoom)' : ''}`;
      break;
    case 'tapText':
      head = `tapText${q(a.text?.replace(/^long:\s*/i, ''))}${/^long:/i.test(a.text ?? '') ? ' (long press)' : ''}`;
      break;
    case 'swipe':
      head = `swipe ${a.direction ?? '?'}${at}`;
      break;
    case 'scrollTo':
      head = `scrollTo${q(a.text)}${a.direction ? ` ${a.direction}` : ''}${at}`;
      break;
    case 'drag':
      head = `drag${at}${a.path?.length ? ` via ${a.path.length} cells` : ''}${to}${a.hold ? ' (hold)' : ''}`;
      break;
    case 'slide':
      head = `slide${at} to ${a.to ?? '?'}`;
      break;
    case 'pinch':
      head = `pinch${at}${a.zoom != null ? ` zoom ${a.zoom}` : ''}${a.degrees ? ` ${a.degrees}°` : ''}`;
      break;
    case 'pick':
      head = `pick${at}${q(a.text)}`;
      break;
    case 'edgeSwipe':
      head = `edgeSwipe ${a.edge ?? '?'}`;
      break;
    // tapNotification with a ref taps that control first (the action the request asked for) and opens the notification it
    // sends: the tap leads, or a reader sees only "a notification tap" and no tap on the button (notify rerun, 2026-10-24).
    case 'device':
      head =
        a.op === 'tapNotification' && a.ref
          ? `tap ${a.ref} then open the notification${q(a.text, 60)}`
          : `device ${a.op ?? '?'}${q(a.text, 60)}${a.ref ? ` (ref ${a.ref})` : ''}${a.ms != null ? ` ${a.ms} ms` : ''}`;
      break;
    case 'type':
      head = `type${at}${q(a.text)}${a.submit ? ' + submit' : ''}`;
      break;
    case 'typeCredential':
      head = `typeCredential${at} ${a.credential ?? '?'}.${a.field ?? '?'}${a.submit ? ' + submit' : ''}`;
      break;
    case 'openUrl':
      head = `openUrl${q(a.url, 80)}`;
      break;
    case 'wait':
      head = `wait ${a.ms ?? 1500} ms`;
      break;
    default:
      head = `${a.kind}${at}`; // tap, longPress, doubleTap, tripleTap, twoFingerTap, clear, back, home, launch, terminate
  }
  return `${head}: ${target}`;
}

/** tapText "Edit > Add Widget": the texts to tap one after another in one turn (a single text = one item). */
export function tapChain(text: string): string[] {
  const parts = text.split(/\s+>\s+/).map((t) => t.trim());
  return parts.length > 1 && parts.every(Boolean) ? parts : [text.trim()];
}
