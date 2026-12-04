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
} from '../../surface.js';
import * as touch from '../../device/touch-android.js';
import * as android from '../../device/android.js';
import { mapUiautomator } from './tree.js';
import { AndroidHardware } from '../../device/hardware.js';
import { recipeOr } from '../../device/recipes.js';
import { AppErrorWatch } from '../../device/app-errors.js';
import {
  clearOfKeyboard,
  closeKeyboard,
  focusedField,
  keyboardTop,
  retapIfKeyboardAte,
  wordsOf,
} from './keyboard.js';
import { dumpScreen } from './dump.js';
import {
  adbText,
  androidDoubleTap,
  androidDrag,
  androidPermission,
  androidPick,
  androidSlide,
} from './gestures.js';
export {
  adbText,
  androidDoubleTap,
  androidDrag,
  androidPermission,
  androidPick,
  androidSlide,
} from './gestures.js';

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
  private treeState = { misses: 0, off: false };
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

  /** The screen's tree XML (dump.ts): QaTree, else uiautomator. */
  private dump(): Promise<string> {
    return dumpScreen(this.deviceId, this.treeState);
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
    // With a field focused, where the keyboard's top edge is: the tree lists what the keyboard covers as if it were not
    // there (the window is not resized), and a tap there lands on a key (act: clearOfKeyboard).
    // (also while a field was typed into or tapped and no read since showed the keyboard down: the focused field can be
    // the one the keyboard covers, and then the tree does not list it)
    this.kbTop =
      mapped.keyboardVisible || focusedField(mapped.root) || this.fieldTouched
        ? await keyboardTop(this.deviceId)
        : null;
    if (this.kbTop === null) this.fieldTouched = false;
    const obs: Observation = {
      screenKey: `${this.opts.appId}/${screen ?? ''}#${mapped.treeHash}`,
      app: {
        id: this.opts.appId,
        foreground: (screen ?? mapped.pkg ?? '').startsWith(this.opts.appId),
        screen,
      },
      viewport: this.vp,
      keyboardVisible: mapped.keyboardVisible || this.kbTop !== null,
      tree: mapped.root,
      capturedAt: new Date().toISOString(),
    };
    const outside = androidOutside(mapped.root, obs.app.foreground, screen);
    if (outside) obs.outside = outside;
    this.timings.push({ op: 'observe', ms: Date.now() - t });
    return obs;
  }

  /** The keyboard's top edge at the last observation (null: no keyboard). */
  private kbTop: number | null = null;
  /** A field was typed into or tapped since the keyboard was last seen down. */
  private fieldTouched = false;
  /** A target under the keyboard: closed first, the screen read again, the same element found there (keyboard.ts). */
  private clearOfKeyboard(n: UiNode): Promise<UiNode> {
    return clearOfKeyboard(n, {
      deviceId: this.deviceId,
      kbTop: this.kbTop,
      centre: (x) => this.centre(x),
      shell: (a) => this.shell(a),
      observe: () => this.observe(),
    });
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
      // A swipe, scroll or drag with the keyboard up would start or end on its keys: the keyboard is closed first.
      if (
        (action.kind === 'swipe' || action.kind === 'scrollTo' || action.kind === 'drag') &&
        (this.kbTop !== null || this.fieldTouched) &&
        (await keyboardTop(this.deviceId)) !== null
      ) {
        await closeKeyboard(this.deviceId, (a) => this.shell(a));
        this.kbTop = null;
        this.fieldTouched = false;
      }
      if (
        action.kind === 'type' ||
        action.kind === 'typeFocused' ||
        action.kind === 'clear' ||
        (action.kind === 'tap' && /field/.test(this.nodes.get(action.ref)?.role ?? ''))
      )
        this.fieldTouched = true;
      switch (action.kind) {
        case 'tapAt': {
          const p = pointOf({ x: action.x, y: action.y }, this.vp, (r) => this.node(r));
          await this.tapPoint(p, action);
          break;
        }
        case 'tap': {
          const n = await this.clearOfKeyboard(this.node(action.ref)),
            kb = this.kbTop !== null && !/field/.test(n.role),
            before = kb ? wordsOf(this.nodes.values()) : '';
          await this.tapPoint(this.centre(n), action);
          if (kb && !action.long && !action.double && !action.fingers && !action.taps)
            fact = await retapIfKeyboardAte(n, before, {
              deviceId: this.deviceId,
              observe: () => this.observe(),
              tap: (x) => this.tapPoint(this.centre(x), action),
            });
          break;
        }
        case 'typeFocused': {
          await this.shell(['input', 'text', adbText(action.text)]);
          if (action.submit) await this.shell(['input', 'keyevent', String(KEY.enter)]);
          break;
        }
        case 'type': {
          const c = this.centre(await this.clearOfKeyboard(this.node(action.ref)));
          await this.shell(['input', 'tap', String(c.x), String(c.y)]);
          await this.shell(['input', 'keyevent', String(KEY.moveEnd)]);
          await this.shell(['input', 'text', adbText(action.text)]);
          if (action.submit) await this.shell(['input', 'keyevent', String(KEY.enter)]);
          break;
        }
        case 'clear': {
          const n = await this.clearOfKeyboard(this.node(action.ref));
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
