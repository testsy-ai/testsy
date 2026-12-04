// AdbSurface: Android via plain adb — `uiautomator dump` for the tree, `input` for actions. No server, no agent.
import { scrollTo } from '../../device/scroll-to.js';
import type {
  Action,
  ActionReceipt,
  EvidenceCapture,
  Observation,
  Screenshot,
  Surface,
  UiNode,
} from '../../surface.js';
import {
  dragStart,
  vSpan,
  androidOutside,
  fingerPoints,
  tapVariant,
  edgeSwipePoints,
  shadeTarget,
  twoFingerPaths,
  pointOf,
  dragEnd,
  sliderFraction,
  slidePoint,
  SLIDE_MS,
} from '../../surface.js';
import * as touch from '../../device/touch-android.js';
import * as android from '../../device/android.js';
import { mapUiautomator } from './tree.js';
import { AndroidHardware } from '../../device/hardware.js';
import { readTree, treeHelperOn } from '../../device/tree-android.js';
import { recipeOr } from '../../device/recipes.js';
import { AppErrorWatch } from '../../device/app-errors.js';

export type AdbSurfaceOptions = {
  serial: string;
  appId: string;
  viewport: { w: number; h: number; scale: number };
  /** the app's build (.apk), for uninstallApp / installApp */ buildPath?: string;
};

const KEY = { back: 4, home: 3, enter: 66, del: 67, moveEnd: 123 } as const;

export class AdbSurface implements Surface {
  readonly platform = 'android' as const;
  readonly adapter = 'adb-uiautomator';
  fling(x0: number, y0: number, x1: number, y1: number, ms: number) {
    return touch.fling(this.deviceId, { x: x0, y: y0 }, { x: x1, y: y1 }, ms).then(
      () => true,
      () => false,
    );
  }
  dragTo(x0: number, y0: number, x1: number, y1: number, ms: number) {
    return touch.fling(this.deviceId, { x: x0, y: y0 }, { x: x1, y: y1 }, ms, 12, 100).then(
      () => true,
      () => false,
    );
  }
  readonly deviceId: string;
  private nodes = new Map<string, UiNode>();
  private video: android.AdbVideo | null = null;
  private log: android.Logcat | null = null;
  private errors: AppErrorWatch | null = null;
  readonly timings: Array<{ op: string; ms: number }> = [];

  private readonly hw: AndroidHardware;
  private treeMisses = 0;
  private treeHelperOff = false;
  constructor(private readonly opts: AdbSurfaceOptions) {
    this.deviceId = opts.serial;
    this.hw = new AndroidHardware(opts.serial, opts.appId, async (text) => {
      const n = shadeTarget((await this.observe()).tree, text);
      if (!n) return false;
      return (await this.act({ kind: 'tap', ref: n.ref })).applied;
    });
    this.hw.buildPath = opts.buildPath;
  }
  /** The screen in its current orientation (width and height swap after a rotate to landscape). */
  private get vp() {
    const v = this.opts.viewport;
    return this.hw.landscape ? { ...v, w: v.h, h: v.w } : v;
  }

  private async shell(args: string[], timeoutMs = 30_000) {
    const r = await android.adb(this.deviceId, ['shell', ...args], timeoutMs);
    if (r.code !== 0)
      throw new Error(`adb shell ${args[0]}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    return r.stdout;
  }

  async ready(): Promise<void> {
    const t = Date.now();
    await android.releaseUiAutomation(this.deviceId);
    await this.dump();
    this.timings.push({ op: 'connect', ms: Date.now() - t });
    this.errors = new AppErrorWatch('android', this.deviceId, this.opts.appId);
    this.log = new android.Logcat(this.deviceId);
    await this.log.start();
    await this.hw.prepare();
    await this.hw.noteCalendar();
  }

  /** `uiautomator dump`: try streaming to /dev/tty, then the sdcard file route. Retries on the "could not get idle state" failure. */
  private async dump(): Promise<string> {
    // QaTree first (fast, no idle wait); uiautomator when it cannot read the screen.
    if (treeHelperOn() && !this.treeHelperOff) {
      const x = await readTree(this.deviceId, {
        windows: process.env.QA_ANDROID_TREE_WINDOWS === '1',
      }).catch(() => null);
      if (x) {
        this.treeMisses = 0;
        return x;
      }
      this.treeMisses++;
      if (this.treeMisses >= 3) this.treeHelperOff = true;
    }
    let last = '';
    // (5 tries: an Android 11 App info page opened by its intent gave three empty dumps in a row once, 2026-10-28)
    for (let attempt = 0; attempt < 5; attempt++) {
      const r = await android.adb(
        this.deviceId,
        ['exec-out', 'uiautomator', 'dump', '/dev/tty'],
        30_000,
      );
      let i = r.stdout.indexOf('<?xml');
      if (r.code === 0 && i >= 0)
        return r.stdout.slice(i).replace(/UI hierchary dumped to: \/dev\/tty\s*$/, '');
      last = (r.stderr || r.stdout).trim().slice(0, 200);
      const f = await android.adb(
        this.deviceId,
        ['shell', 'uiautomator', 'dump', '/sdcard/qa-ui.xml'],
        30_000,
      );
      if (f.code === 0 && /dumped to/.test(f.stdout + f.stderr)) {
        const c = await android.adb(
          this.deviceId,
          ['exec-out', 'cat', '/sdcard/qa-ui.xml'],
          30_000,
        );
        i = c.stdout.indexOf('<?xml');
        if (c.code === 0 && i >= 0) return c.stdout.slice(i);
      }
      last = (f.stderr || f.stdout).trim().slice(0, 200) || last;
      await new Promise((res) => setTimeout(res, 500 + attempt * 300));
    }
    throw new Error(`uiautomator dump failed: ${last || 'no output'}`);
  }

  async observe(): Promise<Observation> {
    const t = Date.now();
    const xml = await this.dump();
    // The orientation from the display itself (whatever turned it), before the tree is mapped against the screen.
    const rot = /<hierarchy[^>]*\brotation="(\d)"/.exec(xml);
    if (rot) this.hw.syncRotation(Number(rot[1]));
    const mapped = mapUiautomator(xml, this.vp);
    this.nodes.clear();
    const index = (n: UiNode) => {
      this.nodes.set(n.ref, n);
      n.children?.forEach(index);
    };
    index(mapped.root);
    const screen = await android.foregroundActivity(this.deviceId);
    const obs: Observation = {
      screenKey: `${this.opts.appId}/${screen ?? ''}#${mapped.treeHash}`,
      app: {
        id: this.opts.appId,
        foreground: (screen ?? mapped.pkg ?? '').startsWith(this.opts.appId),
        screen,
      },
      viewport: this.vp,
      keyboardVisible: mapped.keyboardVisible,
      tree: mapped.root,
      capturedAt: new Date().toISOString(),
    };
    const outside = androidOutside(mapped.root, obs.app.foreground, screen);
    if (outside) obs.outside = outside;
    this.timings.push({ op: 'observe', ms: Date.now() - t });
    return obs;
  }

  private node(ref: string): UiNode {
    const n = this.nodes.get(ref);
    if (!n) throw new Error(`unknown ref ${ref} (refs expire after every action; observe again)`);
    return n;
  }
  private centre(n: UiNode) {
    return {
      x: Math.round(n.bounds.x + n.bounds.w / 2),
      y: Math.round(n.bounds.y + n.bounds.h / 2),
    };
  }

  async act(action: Action): Promise<ActionReceipt> {
    const startedAt = new Date().toISOString();
    const t = Date.now();
    let applied = false;
    let error: string | undefined;
    let fact: string | undefined;
    try {
      switch (action.kind) {
        case 'tapAt': {
          const p = pointOf({ x: action.x, y: action.y }, this.vp, (r) => this.node(r));
          await this.tapPoint(p, action);
          break;
        }
        case 'tap':
          await this.tapPoint(this.centre(this.node(action.ref)), action);
          break;
        case 'typeFocused': {
          await this.shell(['input', 'text', adbText(action.text)]);
          if (action.submit) await this.shell(['input', 'keyevent', String(KEY.enter)]);
          break;
        }
        case 'type': {
          const c = this.centre(this.node(action.ref));
          await this.shell(['input', 'tap', String(c.x), String(c.y)]);
          await this.shell(['input', 'keyevent', String(KEY.moveEnd)]);
          await this.shell(['input', 'text', adbText(action.text)]);
          if (action.submit) await this.shell(['input', 'keyevent', String(KEY.enter)]);
          break;
        }
        case 'clear': {
          const n = this.node(action.ref);
          const c = this.centre(n);
          await this.shell(['input', 'tap', String(c.x), String(c.y)]);
          await this.shell(['input', 'keyevent', String(KEY.moveEnd)]);
          const dels = Array(Math.min((n.value ?? '').length + 5, 100)).fill(String(KEY.del));
          await this.shell(['input', 'keyevent', ...dels]);
          break;
        }
        case 'slide':
          await androidSlide(this.deviceId, this.vp, this.node(action.ref), action.to, (a) =>
            this.shell(a),
          );
          break;
        case 'drag': {
          const v = this.vp,
            node = (r: string) => this.node(r);
          await androidDrag(
            this.deviceId,
            v,
            dragStart(action, v, node),
            dragEnd(action, v, node),
            !!action.hold,
            (a) => this.shell(a),
            action.via?.map((p) => pointOf(p, v, node)),
          );
          break;
        }
        case 'pick':
          await androidPick(this.node(action.ref), action.value, (a) => this.shell(a));
          break;
        case 'pinch': {
          const v = this.vp,
            c = action.at ? pointOf(action.at, v, (r) => this.node(r)) : { x: v.w / 2, y: v.h / 2 },
            area = action.at && 'ref' in action.at ? this.node(action.at.ref).bounds : undefined;
          await touch.twoFinger(
            this.deviceId,
            twoFingerPaths(c, v, action.zoom, action.degrees ?? 0, area),
          );
          break;
        }
        case 'edgeSwipe': {
          // A second pull from the top while the shade is down expands it to Quick Settings — the status bar does that itself (a synthesized swipe on the shade did not).
          if (action.edge === 'top' && (await android.shadeDown((c) => this.shell(c.split(' '))))) {
            await this.shell(['cmd', 'statusbar', 'expand-settings']);
            break;
          }
          const p = edgeSwipePoints(action.edge, this.vp);
          await this.shell([
            'input',
            'swipe',
            ...[p.x1, p.y1, p.x2, p.y2].map((x) => String(Math.round(x))),
            '300',
          ]);
          break;
        }
        case 'scrollTo':
          fact = await scrollTo(this, action);
          break;
        case 'swipe': {
          const n = action.ref
            ? this.node(action.ref)
            : { bounds: { x: 0, y: 0, w: this.vp.w, h: this.vp.h } };
          const cx = n.bounds.x + n.bounds.w / 2,
            cy = n.bounds.y + n.bounds.h / 2,
            dx = action.distance
              ? (this.vp.w * action.distance) / 200
              : n.bounds.w * (action.ref ? 0.35 : 0.3),
            dy = action.distance
              ? (vSpan(this.vp) * action.distance) / 200
              : n.bounds.h * (action.ref ? 0.35 : 0.2);
          const [sx, sy, ex, ey] =
            action.direction === 'up'
              ? [cx, cy + dy, cx, cy - dy]
              : action.direction === 'down'
                ? [cx, cy - dy, cx, cy + dy]
                : action.direction === 'left'
                  ? [cx + dx, cy, cx - dx, cy]
                  : [cx - dx, cy, cx + dx, cy];
          // With timestamps set by us (QaTouch): a swipe's reach and whether it lands as a fling, a drag or a tap do not
          // depend on the load (claude/gesture-root-cause-2026-11-02.md); `input swipe` only when the helper fails.
          const ms = action.ms ?? Number(process.env.QA_ADB_SWIPE_MS ?? 400); // (the mapper swipes slower: a 400 ms swipe flings past rows)
          try {
            await touch.fling(
              this.deviceId,
              { x: sx, y: sy },
              { x: ex, y: ey },
              ms,
              Math.max(8, Math.round(ms / 16)),
            );
          } catch {
            await this.shell([
              'input',
              'swipe',
              ...[sx, sy, ex, ey].map((v) => String(Math.round(v))),
              String(ms),
            ]);
          }
          break;
        }
        case 'back':
          await this.shell(['input', 'keyevent', String(KEY.back)]);
          break;
        case 'home':
          await this.shell(['input', 'keyevent', String(KEY.home)]);
          break;
        case 'device':
          if (action.ref) {
            const t = await this.act({ kind: 'tap', ref: action.ref });
            if (!t.applied) throw new Error(t.error ?? 'tap not applied');
          }
          fact = (await recipeOr(this, action, () => this.hw.act(action))) || undefined;
          break;
        case 'launch': {
          if (action.reset) await android.clearData(this.deviceId, action.appId);
          for (const [perm, v] of Object.entries(action.permissions ?? {}))
            if (v === 'allow')
              await android.grant(this.deviceId, action.appId, androidPermission(perm));
          await android.launch(this.deviceId, action.appId, {
            activity: action.activity,
            extras: action.extras,
          });
          break;
        }
        case 'terminate':
          await android.forceStop(this.deviceId, action.appId);
          break;
        case 'openUrl':
          await android.openUrl(this.deviceId, action.url);
          break;
        case 'permission':
          if (action.grant)
            await android.grant(this.deviceId, this.opts.appId, androidPermission(action.name));
          else
            await android.adb(this.deviceId, [
              'shell',
              'pm',
              'revoke',
              this.opts.appId,
              androidPermission(action.name),
            ]);
          break;
        case 'wait':
          await new Promise((r) => setTimeout(r, action.ms));
          break;
      }
      applied = true;
    } catch (e) {
      error = (e as Error).message;
    }
    this.timings.push({ op: `act:${action.kind}`, ms: Date.now() - t });
    return {
      action,
      startedAt,
      endedAt: new Date().toISOString(),
      applied,
      error,
      ...(fact ? { fact } : {}),
    };
  }

  private async tapPoint(
    p: { x: number; y: number },
    o: { long?: boolean; double?: boolean; taps?: number; fingers?: number },
  ) {
    const x = String(Math.round(p.x)),
      y = String(Math.round(p.y)),
      tv = tapVariant(o);
    if (tv)
      await touch.play(
        this.deviceId,
        touch.tapFrames(fingerPoints(p, this.vp, tv.fingers), tv.taps),
      );
    else if (o.double || o.taps === 2)
      await androidDoubleTap(this.deviceId, this.vp, p, (a) => this.shell(a));
    else await this.shell(o.long ? ['input', 'swipe', x, y, x, y, '800'] : ['input', 'tap', x, y]);
  }

  async screenshot(): Promise<Screenshot> {
    const t = Date.now();
    const bytes = await android.screenshotPng(this.deviceId);
    this.timings.push({ op: 'screenshot', ms: Date.now() - t });
    return { bytes, mime: 'image/png', capturedAt: new Date().toISOString() };
  }
  async evidence(opts?: { expectExit?: boolean }): Promise<EvidenceCapture> {
    const p = await android.appState(this.deviceId, this.opts.appId);
    const logs = this.log?.drain();
    return {
      logs,
      appErrors: await this.errors?.scan(logs ?? [], p, opts?.expectExit).catch(() => []),
      process: Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) as Record<
        string,
        string | number | boolean
      >,
    };
  }
  async startVideo(path: string): Promise<void> {
    this.video = new android.AdbVideo(this.deviceId, 180, () => this.hw.landscape);
    await this.video.start(path);
  }
  async stopVideo(): Promise<void> {
    await this.video?.stop();
    this.video = null;
  }
  async close(): Promise<void> {
    await this.stopVideo();
    await this.log?.stop();
    await this.hw.restore();
  }
}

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
