// The on-screen keyboard on Android: where it starts, and a tap target it covers. uiautomator and QaTree list what the
// keyboard covers as if it were not there (the app's window is not resized under it), so a tap at such an element's
// centre lands on a key (a Log in button under the keyboard typed a character into the password field), and a swipe
// that starts or ends on it types too (a scroll with the keyboard up wrote "By by" into a name field). Found on the
// Android 15 emulator with e2e's mobile benchmark (Login Form, Sequential Onboarding).
import type { Observation, UiNode } from '../../surface.js';
import { adb } from '../../device/android.js';

export const focusedField = (n: UiNode): boolean =>
  ((n.role === 'textfield' || n.role === 'securefield') && !!n.state.focused) ||
  (n.children ?? []).some(focusedField);

/** The top edge of the on-screen keyboard in screen pixels, or null when no keyboard shows: the input method window's
 *  touchable region while it is visible (window manager dump; one shell call). A tap below this line lands on a key. */
export async function keyboardTop(serial: string): Promise<number | null> {
  const r = await adb(serial, ['shell', 'dumpsys window InputMethod'], 10_000).catch(() => null);
  return r ? keyboardTopOf(r.stdout) : null;
}
export function keyboardTopOf(dump: string): number | null {
  if (!/isVisible=true/.test(dump)) return null;
  const m =
    /touchable region=SkRegion\(\((\d+),(\d+),(\d+),(\d+)\)/.exec(dump) ??
    /type=ime frame=\[(\d+),(\d+)\]\[(\d+),(\d+)\][^\n]*visible=true/.exec(dump);
  return m ? Number(m[2]) : null;
}
/** The keyboard closed: Escape, then Back if it stays (Back with the keyboard up closes only the keyboard). */
export async function closeKeyboard(
  deviceId: string,
  shell: (a: string[]) => Promise<unknown>,
): Promise<void> {
  await shell(['input', 'keyevent', '111']);
  await new Promise((r) => setTimeout(r, 400));
  if ((await keyboardTop(deviceId)) !== null) {
    await shell(['input', 'keyevent', '4']);
    await new Promise((r) => setTimeout(r, 400));
  }
}

/** The element, clear of the keyboard: the keyboard closed, the screen read again and the same element found (by id,
 *  else role and name). */
export async function clearOfKeyboard(
  n: UiNode,
  d: {
    deviceId: string;
    kbTop: number | null;
    centre: (n: UiNode) => { x: number; y: number };
    shell: (a: string[]) => Promise<unknown>;
    observe: () => Promise<Observation>;
  },
): Promise<UiNode> {
  if (d.kbTop === null || d.centre(n).y < d.kbTop) return n;
  await closeKeyboard(d.deviceId, d.shell);
  const found = sameIn(n, flat((await d.observe()).tree));
  if (!found)
    throw new Error('the target was under the keyboard and is not on the screen after closing it');
  return found;
}

const flat = (t: UiNode): UiNode[] => {
  const all: UiNode[] = [];
  const walk = (x: UiNode) => {
    all.push(x);
    x.children?.forEach(walk);
  };
  walk(t);
  return all;
};
/** The same element on a newer read: by id, else role and name (else value). */
const sameIn = (n: UiNode, all: UiNode[]): UiNode | undefined =>
  all
    .filter((x) =>
      n.id
        ? x.id === n.id
        : x.role === n.role &&
          (x.name ?? '') === (n.name ?? '') &&
          (!!n.name || (x.value ?? '') === (n.value ?? '')),
    )
    .sort((a, b) => Math.abs(a.bounds.x - n.bounds.x) - Math.abs(b.bounds.x - n.bounds.x))[0];
/** The words a screen shows (names and values), for "did anything change". */
export const wordsOf = (nodes: Iterable<UiNode>): string =>
  [...new Set([...nodes].flatMap((x) => [x.name, x.value].filter((v): v is string => !!v)))]
    .sort()
    .join('\n');

/** A tap with the keyboard up that the app took as a tap outside the field: a React Native list or ScrollView (the default
 *  keyboardShouldPersistTaps) closes the keyboard on the first tap and drops it. When the keyboard went down and the
 *  screen's words are what they were, the same element is tapped again (e2e's Debounced Search: the result row needed a
 *  second tap, and a replay that tapped once stopped there). Anything else that changed means the tap did something. */
export async function retapIfKeyboardAte(
  n: UiNode,
  before: string,
  d: { deviceId: string; observe: () => Promise<Observation>; tap: (n: UiNode) => Promise<void> },
): Promise<string | undefined> {
  await new Promise((r) => setTimeout(r, 350));
  if ((await keyboardTop(d.deviceId)) !== null) return undefined;
  const all = flat((await d.observe()).tree);
  if (wordsOf(all) !== before) return undefined;
  const again = sameIn(n, all);
  if (!again) return undefined;
  await d.tap(again);
  return 'the first tap only closed the keyboard (the app took it as a tap outside the field); tapped it again';
}
