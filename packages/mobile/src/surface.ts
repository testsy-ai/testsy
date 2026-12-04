// The only boundary between the mobile brain and a device. Adapters (Maestro, AXe+adb, Appium)
// implement `Surface`; the loop, prompts, warm locks and audit see nothing else.
//
// Keep `UiNode` to what the model needs to pick a target. Platform extras go in `attrs`, which
// prompts ignore unless a surface vocabulary opts in.

import { z } from 'zod';

export const UiRole = z.enum([
  'button',
  'link',
  'text',
  'textfield',
  'securefield',
  'image',
  'switch',
  'checkbox',
  'radio',
  'slider',
  'tab',
  'cell',
  'list',
  'scroll',
  'picker',
  'alert',
  'dialog',
  'keyboard',
  'other',
]);
export type UiRole = z.infer<typeof UiRole>;

export const UiBounds = z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() });
export type UiBounds = z.infer<typeof UiBounds>;

export type UiNode = {
  /** Stable within one observation; expires after any action. */
  ref: string;
  role: UiRole;
  /** Accessibility label / content description / visible text — what a person would call it. */
  name?: string;
  /** Current value: field text, switch state as text, slider value. */
  value?: string;
  /** Developer identifier: accessibilityIdentifier / resource-id / testID. */
  id?: string;
  state: {
    enabled: boolean;
    selected?: boolean;
    checked?: boolean;
    focused?: boolean;
  };
  bounds: UiBounds;
  scrollable?: boolean;
  /** Platform extras (e.g. className, package, traits). Ignored by prompts unless opted in. */
  attrs?: Record<string, string | number | boolean>;
  /** Cut at its top by the scrolling container around it (clipToScrollers): the list is not at its start. */
  clippedTop?: boolean;
  children?: UiNode[];
};

export const UiNodeSchema: z.ZodType<UiNode> = z.lazy(() =>
  z.object({
    ref: z.string().min(1),
    role: UiRole,
    name: z.string().optional(),
    value: z.string().optional(),
    id: z.string().optional(),
    state: z.object({
      enabled: z.boolean(),
      selected: z.boolean().optional(),
      checked: z.boolean().optional(),
      focused: z.boolean().optional(),
    }),
    bounds: UiBounds,
    scrollable: z.boolean().optional(),
    attrs: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
    children: z.array(UiNodeSchema).optional(),
  }),
);

export const Observation = z.object({
  /** App + screen identity + tree hash; the warm-lock key. */
  screenKey: z.string(),
  app: z.object({ id: z.string(), foreground: z.boolean(), screen: z.string().optional() }),
  viewport: z.object({ w: z.number(), h: z.number(), scale: z.number() }),
  keyboardVisible: z.boolean(),
  tree: UiNodeSchema,
  capturedAt: z.string(),
  /** The screen is outside the app under test (a system screen, prompt or sheet, another app): why. The controller then
   *  works from the screenshot alone (OUTSIDE_MODE). */
  outside: z.string().optional(),
});
/** How screens outside the app are handled: 'vision' (default) — screenshot and grid only, no element list; 'tree' —
 *  the element list as read (with the system readers), plus the screenshot. */
/** Android: why the screen is outside the app — another activity in front (permission dialog, another app, the launcher)
 *  or the system UI's notification shade / quick settings pulled over it. */
export function androidOutside(
  tree: UiNode,
  foreground: boolean,
  screen: string | undefined,
): string | undefined {
  if (!foreground)
    return screen?.includes('permissioncontroller')
      ? 'a system permission prompt'
      : `another screen of the phone (${screen ?? 'not the app'})`;
  let shade = false;
  const walk = (n: UiNode) => {
    if (
      /com\.android\.systemui:id\/(notification_stack_scroller|notification_panel|quick_settings_panel|qs_frame|expanded_qs_scroll_view)/.test(
        n.id ?? '',
      ) &&
      n.bounds.h > 300
    )
      shade = true;
    n.children?.forEach(walk);
  };
  walk(tree);
  return shade ? 'the notification shade (system UI)' : undefined;
}
export const OUTSIDE_MODE: 'vision' | 'tree' =
  process.env.QA_OUTSIDE_MODE === 'tree' ? 'tree' : 'vision';
export type Observation = z.infer<typeof Observation>;

/** Device-level actions (hardware buttons, OS states, device settings); implemented in device/hardware.ts. */
export const DEVICE_OPS = [
  'background',
  'killInBackground',
  'appSwitcher',
  'lock',
  'volumeUp',
  'volumeDown',
  'rotate',
  'shake',
  'appearance',
  'textSize',
  'location',
  'biometric',
  'network',
  'notification',
  'notifications',
  'tapNotification',
  'calendar',
  'clipboard',
  'locale',
  'call',
  'sms',
  // Device knowledge pack, step 1 (2026-10-19): direct actions read off the pinned images (device-packs/catalog.json).
  'permission',
  'addPhoto',
  'addContact',
  'contacts',
  'addEvent',
  'openSettings',
  'airplane',
  'battery',
  'cameraImage',
  'contrast',
  'reduceMotion',
  'locationRoute',
  'clipboardRead',
  // Gaps against Appium's device commands (2026-10-20): Android memory pressure, Doze, App Standby, TalkBack.
  'memoryPressure',
  'doze',
  'standby',
  'screenReader',
  'liveActivities',
  'appState',
  'addFile',
  'deviceLogs',
  'pressKey',
  'hideKeyboard',
  'clearKeychain',
  'navMode',
  'quickSettings',
  'listSms',
  // From the ledger's engine gaps (2026-10-20): the app's files, its granted permissions, its memory / CPU / jank, Android Location Services and signal.
  'appFiles',
  'permissions',
  'perf',
  'locationServices',
  'signal',
  'displayCutout',
  'sensor',
  'powerDoublePress',
  'intent',
  'switchApp',
  'openApp',
  // The way back to the app from a system surface with its state kept (launch restarts the process).
  'activate',
  // Ledger triage 2026-10-21: restart the phone, take the app off and put it back, Bluetooth, split screen, a cancelled
  // back gesture, a test screen lock (Android; it also opens fingerprint enrolment).
  'reboot',
  'uninstallApp',
  'installApp',
  'bluetooth',
  'splitScreen',
  'backPeek',
  'screenLock',
  // Engine gaps 2026-10-21: erase the phone (iOS), an accessibility audit of the screen, Safari's settings (iOS).
  'erase',
  'accessibilityAudit',
  'safariPrefs',
  'stylus',
  'statusBar',
  'brightness',
  // Step 3: the same through the phone's own screens, on the video (src/device/recipes.ts).
  'recipe',
  'navigate',
  'howTo',
] as const;
export type DeviceOp = (typeof DEVICE_OPS)[number];

/** A gesture point: an element of the current observation (its centre) or a screen position in percent. */
/** Where inside an element a point lies (a drag's end: "the bottom-right of the grey area"); centre when absent. */
export const ANCHORS = [
  'center',
  'top',
  'bottom',
  'left',
  'right',
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
] as const;
export const Point = z.union([
  z.object({ ref: z.string(), at: z.enum(ANCHORS).optional() }).strict(),
  z.object({ x: z.number().min(0).max(100), y: z.number().min(0).max(100) }).strict(),
]);
/** An anchor as fractions of the element's box (a quarter in from its edges: well inside, not on the border). */
export function anchorFraction(at?: (typeof ANCHORS)[number]): { fx: number; fy: number } {
  const a = at ?? 'center';
  return {
    fx: /left/.test(a) ? 0.25 : /right/.test(a) ? 0.75 : 0.5,
    fy: /top/.test(a) ? 0.25 : /bottom/.test(a) ? 0.75 : 0.5,
  };
}
export type Point = z.infer<typeof Point>;

export const Action = z.discriminatedUnion('kind', [
  /** long = press and hold (~0.8 s); double = two quick taps (zoom an image or map, like a post); taps = 3–5 quick taps
   *  (select a paragraph, a hidden debug menu); fingers 2 = a two-finger tap (zoom a map out, an accessibility gesture). */
  z.object({
    kind: z.literal('tap'),
    ref: z.string(),
    long: z.boolean().optional(),
    double: z.boolean().optional(),
    taps: z.number().int().min(2).max(5).optional(),
    fingers: z.literal(2).optional(),
  }),
  /** A position on the screen in percent (grid cell centre): for targets the accessibility tree does not have. */
  /** Tap the words shown on the screen (resolved by the engine to a position: the tree, else text recognition). */
  z.object({
    kind: z.literal('tapText'),
    text: z.string().min(1).max(200),
    long: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('tapAt'),
    x: z.number().min(0).max(100),
    y: z.number().min(0).max(100),
    long: z.boolean().optional(),
    double: z.boolean().optional(),
    taps: z.number().int().min(2).max(5).optional(),
    fingers: z.literal(2).optional(),
  }),
  z.object({
    kind: z.literal('type'),
    ref: z.string(),
    text: z.string(),
    submit: z.boolean().optional(),
    /** A credential value: adapters never log it and verify it without reading it back. */ secret:
      z.boolean().optional(),
  }),
  /** Type into the field that has focus (after a grid tap on content the tree does not list, or with the keyboard up). */
  z.object({
    kind: z.literal('typeFocused'),
    text: z.string(),
    submit: z.boolean().optional(),
    secret: z.boolean().optional(),
  }),
  z.object({ kind: z.literal('clear'), ref: z.string() }),
  /** ms: how long the finger moves (engine-internal: scrollTo drags slowly — a quick swipe flings past rows). */
  z.object({
    kind: z.literal('swipe'),
    ref: z.string().optional(),
    direction: z.enum(['up', 'down', 'left', 'right']),
    ms: z.number().int().min(100).max(3000).optional(),
    /** Finger travel, percent of the screen's height (up/down) or width (left/right), centred on the element or screen; default: the adapter's usual swipe. */ distance:
      z.number().min(2).max(80).optional(),
  }),
  /** Scroll until an element showing `text` is fully on the screen. direction: through the content (down = further down the list; default down, then back up); ref = the list. */
  z.object({
    kind: z.literal('scrollTo'),
    text: z.string().min(1).max(200),
    direction: z.enum(['up', 'down', 'left', 'right']).optional(),
    ref: z.string().optional(),
    max: z.number().int().min(1).max(30).optional(),
  }),
  /** Set a slider (ref = the slider) to a position on its track: 0 = start (left, or bottom when vertical) … 1 = end. */
  z.object({ kind: z.literal('slide'), ref: z.string(), to: z.number().min(0).max(1) }),
  /** One finger: press at `from`, optionally hold still first (hold = long-press-then-drag: drag-and-drop, list reorder,
   *  moving an icon), move to `to`, release. Without hold it is a pan (move a map, a canvas, a bottom sheet). */
  z.object({
    kind: z.literal('drag'),
    from: Point,
    to: Point.optional(),
    /** Instead of `to`: a straight move from the start (percent of the screen's width for left/right, height for up/down). */ by: z
      .object({
        direction: z.enum(['up', 'down', 'left', 'right']),
        distance: z.number().min(1).max(100),
      })
      .optional(),
    hold: z.boolean().optional(),
    /** Waypoints between from and to: a freehand stroke (signature, drawing, a pattern lock). */ via: z
      .array(Point)
      .max(30)
      .optional(),
  }),
  /** Choose a value on a picker wheel / number picker (ref = the wheel): the value as the wheel shows it. */
  z.object({ kind: z.literal('pick'), ref: z.string(), value: z.string().min(1).max(120) }),
  /** Two fingers around a point (the element's centre, a screen position, or the screen centre): zoom > 1 spreads them
   *  (zoom in), < 1 pinches them together (zoom out), 1 keeps their distance; degrees turns them (rotate a map / photo). */
  z.object({
    kind: z.literal('pinch'),
    at: Point.optional(),
    zoom: z.number().min(0.1).max(10),
    degrees: z.number().min(-360).max(360).optional(),
  }),
  /** A swipe that starts at the very edge of the screen (iOS back / drawer from the left edge, notification shade from
   *  the top, Android gesture-navigation back from either side, the home indicator from the bottom). */
  z.object({ kind: z.literal('edgeSwipe'), edge: z.enum(['left', 'right', 'top', 'bottom']) }),
  /** The phone itself, not the app: see DEVICE_OPS (value: rotate landscape|portrait, appearance dark|light, textSize
   *  small|default|large|largest, location "lat,lon", biometric match|fail, network offline|online|slow (slow: Android), notification <text>, notifications (open the notification list; value close closes it), tapNotification <part of its text> (wait for it, up to ms, and open it), calendar [part of a title] (read the phone's calendar),
   *  clipboard <text>, locale <BCP-47 tag>, call / sms: the caller's number (sms: "number: text"); ms: how long the app stays in the background / the screen locked). */
  z.object({
    kind: z.literal('device'),
    op: z.enum(DEVICE_OPS),
    value: z.string().max(200).optional(),
    ms: z.number().int().min(0).max(60_000).optional(),
    /** tapNotification: the element to tap first (what sends the notification); the notification is opened as soon as it shows. */
    ref: z.string().optional(),
  }),
  z.object({ kind: z.literal('back') }),
  z.object({ kind: z.literal('home') }),
  z.object({
    kind: z.literal('launch'),
    appId: z.string(),
    reset: z.boolean().optional(),
    /** Permissions to pre-set at launch (e.g. { location: 'allow', notifications: 'deny' }). */
    permissions: z.record(z.enum(['allow', 'deny', 'unset'])).optional(),
    /** iOS launch arguments / environment; Android intent extras and optional activity. Used e.g. to switch a fixture's seeded defect on. */
    args: z.array(z.string()).optional(),
    env: z.record(z.string()).optional(),
    extras: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
    activity: z.string().optional(),
  }),
  z.object({ kind: z.literal('terminate'), appId: z.string() }),
  z.object({ kind: z.literal('openUrl'), url: z.string() }),
  z.object({ kind: z.literal('permission'), name: z.string(), grant: z.boolean() }),
  z.object({ kind: z.literal('wait'), ms: z.number().int().positive().max(30_000) }),
]);
export type Action = z.infer<typeof Action>;

/** The point of a `slide`'s target, in the element's own units (points / px): on the track's centre line, inset by the
 * thumb (≈ the track's thickness), so 0 and 1 are the thumb's centre at either end. Horizontal when wider than tall. */
export function slidePoint(
  b: { x: number; y: number; w: number; h: number },
  v: number,
  inset?: number,
) {
  const f = Math.min(1, Math.max(0, v)),
    horizontal = b.w >= b.h,
    r = inset ?? Math.min(horizontal ? b.h : b.w, (horizontal ? b.w : b.h) / 4) / 2;
  return horizontal
    ? { x: b.x + r + f * (b.w - 2 * r), y: b.y + b.h / 2 }
    : { x: b.x + b.w / 2, y: b.y + b.h - r - f * (b.h - 2 * r) };
}
/** A slider's current position 0–1 from its accessibility value ("50%", "0.5", "7 of 10", "30" with range attrs), if readable. */
export function sliderFraction(n: Pick<UiNode, 'value' | 'attrs'>): number | null {
  const v = n.value == null ? '' : String(n.value).trim();
  if (!v) return null;
  let m: RegExpExecArray | null;
  if ((m = /^(-?\d+(?:\.\d+)?)\s*%$/.exec(v))) return clamp01(Number(m[1]) / 100);
  if ((m = /^(-?\d+(?:\.\d+)?)\s+(?:of|\/)\s+(\d+(?:\.\d+)?)$/i.exec(v)))
    return Number(m[2]) > 0 ? clamp01(Number(m[1]) / Number(m[2])) : null;
  const min = Number(n.attrs?.min ?? NaN),
    max = Number(n.attrs?.max ?? NaN);
  if ((m = /^-?\d+(?:\.\d+)?$/.exec(v))) {
    const x = Number(v);
    if (Number.isFinite(min) && Number.isFinite(max) && max > min)
      return clamp01((x - min) / (max - min));
    if (x >= 0 && x <= 1 && v.includes('.')) return x;
  }
  return null;
}
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** A slow drag (press on the thumb, move, release): a quick swipe can be read as a scroll. */
export const SLIDE_MS = 900;

/** A gesture point in the element's own units: an element's centre, or a percent position on the viewport. */
/** Bounds as far as they are seen: a node partly scrolled under its list's edge (a row half under a fixed header) has
 *  its bounds cut to the scrolling containers around it, so its centre — where a tap or a drag starts — is on the part
 *  that shows. a1108L (Android 16 phone in landscape): "Item 2" reached 63 px above its list's top, under the readout;
 *  every pull from its centre started on the readout and the list never moved (Refreshed stayed 0). Nodes wholly
 *  outside a container are left as they are. `onClip` hears each cut node. */
export function clipToScrollers(root: UiNode, onClip?: (n: UiNode) => void): void {
  const walk = (n: UiNode, clip: UiBounds | null) => {
    const b = n.bounds;
    if (clip && n !== root && b.w > 0 && b.h > 0) {
      const x0 = Math.max(b.x, clip.x),
        y0 = Math.max(b.y, clip.y),
        x1 = Math.min(b.x + b.w, clip.x + clip.w),
        y1 = Math.min(b.y + b.h, clip.y + clip.h);
      if (x1 > x0 && y1 > y0 && (x0 > b.x || y0 > b.y || x1 < b.x + b.w || y1 < b.y + b.h)) {
        if (y0 > b.y) n.clippedTop = true;
        n.bounds = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
        onClip?.(n);
      }
    }
    const nb = n.bounds,
      inner =
        n.scrollable && nb.w > 0 && nb.h > 0
          ? clip
            ? {
                x: Math.max(nb.x, clip.x),
                y: Math.max(nb.y, clip.y),
                w: Math.min(nb.x + nb.w, clip.x + clip.w) - Math.max(nb.x, clip.x),
                h: Math.min(nb.y + nb.h, clip.y + clip.h) - Math.max(nb.y, clip.y),
              }
            : nb
          : clip;
    n.children?.forEach((c) => walk(c, inner && inner.w > 0 && inner.h > 0 ? inner : clip));
  };
  walk(root, null);
}
export function pointOf(
  p: Point,
  viewport: { w: number; h: number },
  node: (ref: string) => UiNode,
): { x: number; y: number } {
  if ('ref' in p) {
    const b = node(p.ref).bounds,
      { fx, fy } = anchorFraction(p.at);
    return { x: b.x + b.w * fx, y: b.y + b.h * fy };
  }
  return { x: (p.x / 100) * viewport.w, y: (p.y / 100) * viewport.h };
}
/** Which way the two fingers of a pinch line up: along an element's long side (more room, and Android's scale detector
 *  needs the fingers ~27 mm apart before it scales), diagonal on a squarish element or the whole screen. */
export function pinchAxis(area?: UiBounds): 'horizontal' | 'vertical' | 'diagonal' {
  if (!area) return 'diagonal';
  return area.w > area.h * 1.3 ? 'horizontal' : area.h > area.w * 1.3 ? 'vertical' : 'diagonal';
}
/** Where a drag by a distance starts: the point asked for — moved inside the dragged element when the travel would run
 *  off the screen from there, so the finger covers the distance asked for, as a person pulls a list down from near its
 *  top. a1108L (Android 16 phone in landscape): "drag the list down 40 %" from its centre (y 687) had 391 px to the
 *  bottom edge; the list scrolled its last 1.5 rows back and the pull left was short of the refresh threshold. Never
 *  closer than 24 px (or 10 %) to the element's edge. */
export function dragStart(
  d: {
    from: Point;
    to?: Point;
    by?: { direction: 'up' | 'down' | 'left' | 'right'; distance: number };
  },
  viewport: { w: number; h: number },
  node: (ref: string) => UiNode,
): { x: number; y: number } {
  const a = pointOf(d.from, viewport, node);
  if (d.to || !d.by || !('ref' in d.from)) return a;
  const b = node(d.from.ref).bounds,
    dir = d.by.direction,
    vertical = dir === 'up' || dir === 'down';
  const dist = (d.by.distance / 100) * (vertical ? vSpan(viewport) : viewport.w),
    inY = Math.min(24, b.h * 0.1),
    inX = Math.min(24, b.w * 0.1);
  switch (dir) {
    case 'down':
      return { x: a.x, y: Math.min(a.y, Math.max(b.y + inY, viewport.h - 2 - dist)) };
    case 'up':
      return { x: a.x, y: Math.max(a.y, Math.min(b.y + b.h - inY, 2 + dist)) };
    case 'right':
      return { x: Math.min(a.x, Math.max(b.x + inX, viewport.w - 2 - dist)), y: a.y };
    case 'left':
      return { x: Math.max(a.x, Math.min(b.x + b.w - inX, 2 + dist)), y: a.y };
  }
}
/** Where a drag ends: its `to` point, or the start moved by `by` (kept on screen). */
/** The length a vertical "percent of the screen" is taken of: the screen's height — on a phone on its side (wider than
 *  1.8 × its height) its width, so a drag or a pull travels as far as on the upright phone. 40 % of a landscape phone's
 *  1080 px never pulled a Compose list to refresh (21 tries; a1107 Android 16 phone in landscape); the same 40 % of
 *  the upright 2400 px did every time. Tablets and iPads on their side (1.4–1.6) keep their height. Ends stay on the
 *  screen (clamped). */
export function vSpan(v: { w: number; h: number }): number {
  return v.w > v.h * 1.8 ? v.w : v.h;
}
export function dragEnd(
  d: {
    from: Point;
    to?: Point;
    by?: { direction: 'up' | 'down' | 'left' | 'right'; distance: number };
  },
  viewport: { w: number; h: number },
  node: (ref: string) => UiNode,
): { x: number; y: number } {
  if (d.to && 'ref' in d.to && d.to.at && d.to.at !== 'center' && 'ref' in d.from) {
    // An element dragged to an edge or corner of another: the finger ends where the dragged element's centre should be
    // for it to sit flush there — half its size plus a margin in from the edge (a quarter of the target at most), not a
    // quarter of the target in, which left "bottom-right" looking mid-area (b2/b3 gestures).
    const t = node(d.to.ref).bounds,
      f = node(d.from.ref).bounds,
      at = d.to.at;
    const mx = Math.min(t.w / 4, f.w / 2 + 6),
      my = Math.min(t.h / 4, f.h / 2 + 6);
    return {
      x: /left/.test(at) ? t.x + mx : /right/.test(at) ? t.x + t.w - mx : t.x + t.w / 2,
      y: /top/.test(at) ? t.y + my : /bottom/.test(at) ? t.y + t.h - my : t.y + t.h / 2,
    };
  }
  if (d.to) return pointOf(d.to, viewport, node);
  if (!d.by) throw new Error('drag needs to (a point) or by (direction + distance)');
  const a = dragStart(d, viewport, node),
    dx = (d.by.distance / 100) * viewport.w,
    dy = (d.by.distance / 100) * vSpan(viewport);
  const p =
    d.by.direction === 'left'
      ? { x: a.x - dx, y: a.y }
      : d.by.direction === 'right'
        ? { x: a.x + dx, y: a.y }
        : d.by.direction === 'up'
          ? { x: a.x, y: a.y - dy }
          : { x: a.x, y: a.y + dy };
  return {
    x: Math.min(viewport.w - 2, Math.max(2, p.x)),
    y: Math.min(viewport.h - 2, Math.max(2, p.y)),
  };
}
/** How far each finger is from the centre at the start and end of a pinch, kept on screen; with the element's bounds,
 *  the fingers also start inside it (a pinch that starts outside a view does not reach it). */
export function pinchPaths(
  c: { x: number; y: number },
  viewport: { w: number; h: number },
  zoom: number,
  area?: UiBounds,
) {
  const m = Math.min(viewport.w, viewport.h),
    k = Math.SQRT1_2,
    axis = pinchAxis(area);
  const roomX = Math.min(c.x, viewport.w - c.x),
    roomY = Math.min(c.y, viewport.h - c.y);
  const room = Math.max(
    8,
    (axis === 'horizontal'
      ? roomX
      : axis === 'vertical'
        ? roomY
        : Math.min(roomX, roomY, m * 0.42) / k) - 4,
  );
  const startRoom = !area
    ? room
    : Math.max(
        8,
        axis === 'horizontal'
          ? area.w / 2 - 6
          : axis === 'vertical'
            ? area.h / 2 - 6
            : (Math.min(area.w, area.h) / 2 - 6) / k,
      );
  if (zoom === 1) {
    const r = Math.min(room, startRoom, m * 0.2);
    return { d0: r, d1: r };
  }
  // Zoom in starts with the fingers well apart (Android ignores spans under ~27 mm), so they have room to spread.
  let d0 =
      zoom > 1
        ? Math.min(m * 0.18, startRoom, Math.max(m * 0.1, room / zoom))
        : Math.min(room, startRoom),
    d1 = d0 * zoom;
  if (d1 > room) {
    d1 = room;
    d0 = Math.min(d0, room / Math.max(zoom, 1));
  }
  d1 = Math.max(d1, m * 0.03);
  return { d0, d1 };
}
/** Two finger paths (positions per step, element units) for a pinch and / or two-finger rotation around c: the fingers
 *  start on opposite sides of c (see pinchAxis), move from d0 to d1 from the centre and turn by `degrees` (clockwise
 *  positive). Shared by every platform's multi-touch driver. */
/** Which finger goes down first in a turn. Flutter reads the turn as the angle of the line from the second finger to the
 *  first minus its starting angle, with no wrap at ±180°: with the first finger on the left that line starts at 180°, so
 *  a 90° clockwise turn read −270° (QA Lab Flutter, iOS 18 phone and iOS 27 iPad, qg1102). The first finger is the one
 *  whose angle stays inside (−180°, 180°) through the whole turn; UIKit and SwiftUI read the same turn either way. */
export function turnOrder(bases: [number, number], degrees: number): [number, number] {
  const inside = (b: number) => {
    const n = ((b + 540) % 360) - 180;
    return n > -180 && n < 180 && n + degrees > -180 && n + degrees < 180;
  };
  return !degrees || inside(bases[0]) ? bases : [bases[1], bases[0]];
}
/** Where the two fingers start for a turn of `degrees`, whichever of them the toolkit takes as its first pointer.
 *  Flutter on iOS builds its pointer packet by iterating the UITouch NSSet of the event (FlutterViewController.mm
 *  dispatchTouches:, `for (UITouch* touch in touches)`, device = the UITouch's address) — an unordered collection, so two
 *  fingers that land in the same event get their order from set iteration, and ScaleGestureRecognizer's line runs from
 *  _pointerQueue[0] to [1] in that order (scale.dart _updateLines). The same code read 90° on the iPad 27 (val1102) and
 *  −270° on the iPhone 18 (g1103 Flutter gestures): the line started at 180° that time. The fingers start on the one diagonal where the line's angle in either direction, plus the turn, stays
 *  inside (−180°, 180°): for +90° at −135° and 45° (lines −135° → −45° or 45° → 135°), for −90° at 135° and −45°. A turn
 *  of 180° or more cannot avoid the cut for both orders: `fallback` then. */
export function turnBases(degrees: number, fallback: [number, number]): [number, number] {
  if (!degrees || Math.abs(degrees) >= 180) return fallback;
  const b = degrees > 0 ? -90 - degrees / 2 : 90 - degrees / 2;
  return [b, b + 180];
}

export function twoFingerPaths(
  c: { x: number; y: number },
  viewport: { w: number; h: number },
  zoom: number,
  degrees = 0,
  area?: UiBounds,
  steps = 12,
): Array<Array<{ x: number; y: number }>> {
  const { d0, d1 } = pinchPaths(c, viewport, zoom, area),
    axis = pinchAxis(area);
  const bases = turnBases(
    degrees,
    axis === 'horizontal' ? [180, 0] : axis === 'vertical' ? [-90, 90] : [-135, 45],
  );
  return bases.map((base) =>
    Array.from({ length: steps + 1 }, (_, i) => {
      const t = i / steps,
        d = d0 + (d1 - d0) * t,
        a = ((base + degrees * t) * Math.PI) / 180;
      return { x: c.x + d * Math.cos(a), y: c.y + d * Math.sin(a) };
    }),
  );
}

/** Where an edge swipe starts and ends (element units): from 1 unit inside the edge to 60 % across, mid-way along it. */
/** The element of an open Android notification shade that shows `text` (title or text first; never the status bar's
 * icon, whose label also names it). For tapNotification. */
export function shadeTarget(tree: UiNode, text: string): UiNode | null {
  const want = text.toLowerCase(),
    all: UiNode[] = [];
  const walk = (n: UiNode) => {
    all.push(n);
    n.children?.forEach(walk);
  };
  walk(tree);
  const hits = all.filter(
    (n) =>
      (n.name ?? '').toLowerCase().includes(want) &&
      n.bounds.w > 0 &&
      n.bounds.h > 0 &&
      !/\bnotification:/i.test(n.name ?? ''),
  );
  return (
    hits.find((n) => /android:id\/(title|text|big_text)/.test(n.id ?? '')) ??
    hits.find((n) => n.role === 'text') ??
    hits[0] ??
    null
  );
}

export function edgeSwipePoints(
  edge: 'left' | 'right' | 'top' | 'bottom',
  v: { w: number; h: number },
) {
  const midX = v.w / 2,
    midY = v.h / 2;
  switch (edge) {
    case 'left':
      return { x1: 1, y1: midY, x2: v.w * 0.6, y2: midY };
    case 'right':
      return { x1: v.w - 2, y1: midY, x2: v.w * 0.4, y2: midY };
    case 'top':
      return { x1: midX, y1: 1, x2: midX, y2: v.h * 0.6 };
    case 'bottom':
      return { x1: midX, y1: v.h - 2, x2: midX, y2: v.h * 0.6 };
  }
}

export type ActionReceipt = {
  action: Action;
  startedAt: string;
  endedAt: string;
  /** Device-level outcome only. Never evidence that the app behaved correctly. */
  applied: boolean;
  error?: string;
  /** What the device itself reported during the action (e.g. the notification tapNotification opened, as the system
   *  shows it): a device fact, not a judgement of the app. */
  fact?: string;
};

export type Screenshot = {
  bytes: Uint8Array;
  mime: 'image/png' | 'image/jpeg';
  w?: number;
  h?: number;
  capturedAt: string;
};

export type EvidenceCapture = {
  /** Device / app log lines since the previous capture, if the surface can provide them. */
  logs?: string[];
  /** Process facts: pid, foreground app, etc. */
  process?: Record<string, string | number | boolean>;
  /** Crashes, hangs, exceptions and unexpected exits of the app under test seen since the previous capture (device/app-errors.ts). */
  appErrors?: import('./device/app-errors.js').AppError[];
};

export type Platform = 'ios' | 'android';

export interface Surface {
  readonly platform: Platform;
  readonly adapter: string;
  readonly deviceId: string;
  /** The app under test (bundle id / package), when the adapter knows it. */
  readonly appId?: string;
  ready(): Promise<void>;
  observe(): Promise<Observation>;
  act(action: Action): Promise<ActionReceipt>;
  screenshot(): Promise<Screenshot>;
  /** A flick from (x0, y0) to (x1, y1) in `ms` with a steady reach — Android: events with set, evenly spaced times
   *  (device/touch-android.ts fling), whatever the device's load; iOS: XCTest's touches through WebDriverAgent — false
   *  when the surface cannot send one. */
  fling?(x0: number, y0: number, x1: number, y1: number, ms: number): Promise<boolean>;
  /** A drag from (x0, y0) to (x1, y1) in about `ms` that stops where the finger stops (held still before the lift, with
   *  timestamps set by us, so no momentum whatever the load) — false when the surface cannot send one. */
  dragTo?(x0: number, y0: number, x1: number, y1: number, ms: number): Promise<boolean>;
  /** iOS: tap the status bar, which scrolls the screen's list to its top (UIKit scrollsToTop) — false when not sent. */
  tapStatusBar?(): Promise<boolean>;
  /** expectExit: the last action ended the app on purpose (terminate), so its process going away is not an error. */
  evidence(opts?: { expectExit?: boolean }): Promise<EvidenceCapture>;
  startVideo(path: string): Promise<void>;
  stopVideo(): Promise<void>;
  close(): Promise<void>;
}

/** A tap's variant beyond one quick tap: n quick taps, or two fingers side by side (about 4% of the width apart). */
export function tapVariant(a: {
  taps?: number;
  fingers?: number;
}): { taps: number; fingers: number } | null {
  return (a.taps && a.taps > 2) || a.fingers === 2
    ? { taps: a.taps ?? 1, fingers: a.fingers ?? 1 }
    : null;
}
export function fingerPoints(p: { x: number; y: number }, vp: { w: number }, fingers: number) {
  const d = vp.w * 0.04;
  return fingers === 2
    ? [
        { x: p.x - d, y: p.y },
        { x: p.x + d, y: p.y },
      ]
    : [p];
}
