// Android gestures and text through adb, shared by the adb and Maestro adapters: double tap, drag, picker wheel, slider,
// the text `input text` takes, the runtime permission names.
import type { UiNode } from '../../surface.js';
import { sliderFraction, slidePoint, SLIDE_MS } from '../../surface.js';
import * as touch from '../../device/touch-android.js';

type Px = { x: number; y: number };
type Shell = (args: string[]) => Promise<unknown>;
const r = (v: number) => String(Math.round(v));
/** Two taps < 300 ms apart: raw touch events (two `input tap` processes can land too far apart to count); `input
 *  tap` twice as the fallback when the touchscreen cannot be written. Shared with the Maestro adapter. */
export async function androidDoubleTap(
  serial: string,
  viewport: { w: number; h: number },
  p: Px,
  shell: Shell,
) {
  try {
    await touch.doubleTap(serial, p);
  } catch {
    await shell(['input', 'tap', r(p.x), r(p.y), ';', 'input', 'tap', r(p.x), r(p.y)]);
  }
}
/** Hold = long-press-then-drag (raw events; `input draganddrop` as the fallback). Without hold: a steady 700 ms stroke
 *  with timestamps set by us (QaTouch), so whether it dismisses a sheet or flings a list does not depend on the load:
 *  `input swipe` stamps its events when sent, and the same share-sheet drag closed it on one run and not the next
 *  (a1102 dialogs-share). `input swipe` only when the helper fails. */
export async function androidDrag(
  serial: string,
  viewport: { w: number; h: number },
  a: Px,
  b: Px,
  hold: boolean,
  shell: Shell,
  via?: Px[],
) {
  if (via?.length) {
    await touch.stroke(serial, [a, ...via, b], hold);
    return;
  } // a freehand stroke through every point
  if (!hold) {
    try {
      await touch.fling(serial, a, b, 700, 24);
    } catch {
      await shell(['input', 'swipe', r(a.x), r(a.y), r(b.x), r(b.y), '700']);
    }
    return;
  }
  try {
    await touch.drag(serial, a, b, true);
  } catch {
    await shell(['input', 'draganddrop', r(a.x), r(a.y), r(b.x), r(b.y), '1500']);
  }
}
/** A number picker / wheel on Android is an editable field between two buttons: type the value into it. */
export async function androidPick(n: Pick<UiNode, 'bounds'>, value: string, shell: Shell) {
  const c = { x: n.bounds.x + n.bounds.w / 2, y: n.bounds.y + n.bounds.h / 2 };
  await shell(['input', 'tap', r(c.x), r(c.y)]);
  await shell(['input', 'keyevent', '123']);
  await shell(['input', 'keyevent', ...Array(12).fill('67')]);
  await shell(['input', 'text', adbText(value)]);
  await shell(['input', 'keyevent', '66']);
}
/** Android sliders (SeekBar, Material and Compose sliders) jump to a tap on the track; when the current position is
 *  readable the thumb is dragged there instead (sliders that only follow the thumb). */
export async function androidSlide(
  serial: string,
  viewport: { w: number; h: number; scale?: number },
  n: Pick<UiNode, 'bounds' | 'value' | 'attrs'>,
  to: number,
  shell: Shell,
) {
  // SeekBar / Material / Compose sliders inset their track by ~16 dp on each side (the thumb's room).
  const inset = viewport.scale ? 16 * viewport.scale : undefined,
    target = slidePoint(n.bounds, to, inset),
    now = sliderFraction(n);
  if (now === null) {
    await shell(['input', 'tap', r(target.x), r(target.y)]);
    return;
  }
  const from = slidePoint(n.bounds, now, inset);
  await shell(['input', 'swipe', r(from.x), r(from.y), r(target.x), r(target.y), String(SLIDE_MS)]);
}

/** `input text` needs spaces as %s and shell metacharacters escaped. */
export function adbText(s: string): string {
  return s.replace(/([\\"'`$&|;<>()])/g, '\\$1').replace(/ /g, '%s');
}

const PERMS: Record<string, string> = {
  location: 'android.permission.ACCESS_FINE_LOCATION',
  camera: 'android.permission.CAMERA',
  microphone: 'android.permission.RECORD_AUDIO',
  notifications: 'android.permission.POST_NOTIFICATIONS',
  contacts: 'android.permission.READ_CONTACTS',
  photos: 'android.permission.READ_MEDIA_IMAGES',
  calendar: 'android.permission.READ_CALENDAR',
};
export function androidPermission(name: string): string {
  return PERMS[name] ?? name;
}
