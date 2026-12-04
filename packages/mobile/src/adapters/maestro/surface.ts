// MaestroSurface: Surface implemented on `maestro mcp` (tree + actions) and simctl/adb (evidence, video, logs).
import { scrollTo } from '../../device/scroll-to.js';
import { McpStdioClient, textOf as rawTextOf, type McpToolResult } from '../../mcp/client.js';

/** Maestro's MCP prefixes replies with a viewer notice ("Important: Maestro Viewer is available at …"): never part of the
 *  hierarchy or the error, and text the brain must not see (it once followed the link). Stripped from every reply. */
const textOf = (r: McpToolResult): string =>
  rawTextOf(r)
    .replace(/^\s*Important: Maestro Viewer[^\n]*\n?/gm, '')
    .trim();
import type {
  Action,
  ActionReceipt,
  EvidenceCapture,
  Observation,
  Platform,
  Screenshot,
  Surface,
} from '../../surface.js';
import {
  dragStart,
  vSpan,
  androidOutside,
  edgeSwipePoints,
  fingerPoints,
  shadeTarget,
  pointOf,
  dragEnd,
  sliderFraction,
  slidePoint,
  tapVariant,
  twoFingerPaths,
  SLIDE_MS,
  type UiNode,
} from '../../surface.js';
import {
  adbText,
  androidDoubleTap,
  androidDrag,
  androidPick,
  androidSlide,
} from '../adb/surface.js';
import { androidInput } from '../../util/flags.js';
import * as touch from '../../device/touch-android.js';
import { AndroidHardware, IosHardware } from '../../device/hardware.js';
import { fingersFromPaths, wdaFor } from '../../device/wda.js';
import { run } from '../../util/exec.js';
import * as ios from '../../device/ios-sim.js';
import * as android from '../../device/android.js';
import {
  inspectXml,
  mapInspect,
  parseBounds,
  selectorYaml,
  yamlStr,
  type MaestroElement,
  type MaestroInspect,
  type MaestroSelector,
} from './tree.js';
import { recipeOr } from '../../device/recipes.js';
import { AppErrorWatch } from '../../device/app-errors.js';

export type MaestroSurfaceOptions = {
  platform: Platform;
  deviceId: string; // simulator UDID or adb serial, as `maestro mcp` list_devices reports it
  appId: string; // bundle id / package, for app state evidence
  /** the app's build (.app / .apk), for uninstallApp / installApp */
  buildPath?: string;
  viewport: { w: number; h: number; scale: number };
  tapMode?: 'selector' | 'point';
  /** Android: read debuggable WebViews through Chrome DevTools (opt-in). */
  webViewHierarchy?: boolean;
  maestroBin?: string;
  env?: NodeJS.ProcessEnv;
  callTimeoutMs?: number;
};

export class MaestroSurface implements Surface {
  readonly platform: Platform;
  readonly adapter = 'maestro-mcp';
  readonly deviceId: string;
  private mcp: McpStdioClient;
  private selectors = new Map<string, MaestroSelector>();
  private video: ios.SimVideo | android.AdbVideo | null = null;
  private log: ios.SimLog | android.Logcat | null = null;
  private errors: AppErrorWatch | null = null;
  readonly timings: Array<{ op: string; ms: number }> = [];
  /** Every flow sent and the server's reply, for the bake-off's diagnostics. */
  readonly flowLog: Array<{
    at: string;
    yaml: string;
    reply: string;
    isError: boolean;
    note?: string;
  }> = [];
  /** Driver crashes ("Device became unreachable") recovered by restarting `maestro mcp`; counted here for the bake-off. */
  reconnects = 0;

  private readonly hw: AndroidHardware | IosHardware;
  constructor(private readonly opts: MaestroSurfaceOptions) {
    this.platform = opts.platform;
    this.deviceId = opts.deviceId;
    this.hw =
      opts.platform === 'android'
        ? new AndroidHardware(opts.deviceId, opts.appId, async (text) => {
            const n = shadeTarget((await this.observe()).tree, text);
            if (!n) return false;
            return (await this.act({ kind: 'tap', ref: n.ref })).applied;
          })
        : new IosHardware(
            opts.deviceId,
            opts.appId,
            (a) => run('axe', [...a, '--udid', opts.deviceId], { timeoutMs: 60_000 }),
            opts.viewport,
          );
    // Settings flows (fingerprint enrolment) read the screen through Maestro, which holds the device's UiAutomation.
    if (this.hw instanceof AndroidHardware)
      this.hw.screenNodes = async () => {
        const all: UiNode[] = [];
        const walk = (n: UiNode) => {
          all.push(n);
          n.children?.forEach(walk);
        };
        walk((await this.observe()).tree);
        return all.map((n) => ({
          t: n.name ?? n.value ?? '',
          id: n.id ?? '',
          cls: String(n.attrs?.cls ?? ''),
          x: n.bounds.x,
          y: n.bounds.y,
          w: n.bounds.w,
          h: n.bounds.h,
        }));
      };
    if (this.hw instanceof AndroidHardware)
      this.hw.screenXml = async () => {
        const r = await this.call('inspect_screen', { device_id: this.deviceId });
        if (r.isError) return null;
        try {
          return inspectXml(JSON.parse(textOf(r)) as MaestroInspect, this.opts.appId);
        } catch {
          return null;
        }
      };
    this.hw.buildPath = opts.buildPath;
    this.mcp = new McpStdioClient(opts.maestroBin ?? 'maestro', ['mcp'], {
      env: opts.env,
      callTimeoutMs: opts.callTimeoutMs ?? 120_000,
    });
  }

  /** The screen in its current orientation (width and height swap after a rotate to landscape on Android). */
  private get vp() {
    const v = this.opts.viewport;
    return this.hw instanceof AndroidHardware && this.hw.landscape ? { ...v, w: v.h, h: v.w } : v;
  }

  /** Flow config header. On Android the WebView hierarchy comes from Chrome DevTools (debuggable WebViews only; others
   *  keep the native tree): Maestro sets the flag per flow and keeps it on the cached device session, so every flow
   *  carries it and inspect_screen in between sees web content too. */
  private header(): string {
    return `appId: ${yamlStr(this.opts.appId)}\n${this.platform === 'android' && this.opts.webViewHierarchy === true ? 'androidWebViewHierarchy: devtools\n' : ''}`;
  }

  async ready(): Promise<void> {
    const t = Date.now();
    // First inspect pays the driver install/connect cost; measured separately as "connect". A phone just restored from a
    // snapshot can make Maestro exit while it connects ("maestro exited (1)", 3 of 60 runs on clean phones): once more.
    for (let attempt = 0; ; attempt++) {
      try {
        await this.mcp.open();
        await this.mcp.callTool('inspect_screen', { device_id: this.deviceId }, 300_000);
        break;
      } catch (e) {
        // (Android: twice more, after this phone answers adb — a phone restarted by the app-only reset made Maestro exit
        // twice in a row on a busy staging host, 2026-10-28)
        if (
          attempt >= (this.platform === 'android' ? 2 : 1) ||
          !/exited|died|closed|ECONNRESET/i.test((e as Error).message)
        )
          throw e;
        await this.mcp.close().catch(() => undefined);
        await new Promise((res) => setTimeout(res, 8000));
        for (let k = 0; k < 20 && this.platform === 'android' && !(await this.deviceAnswers()); k++)
          await new Promise((res) => setTimeout(res, 3000));
        this.mcp = new McpStdioClient(this.opts.maestroBin ?? 'maestro', ['mcp'], {
          env: this.opts.env,
          callTimeoutMs: this.opts.callTimeoutMs ?? 120_000,
        });
      }
    }
    // A no-op flow switches the session's WebView mode on before the first observation.
    if (this.platform === 'android' && this.opts.webViewHierarchy === true)
      await this.mcp
        .callTool(
          'run',
          {
            device_id: this.deviceId,
            yaml: `${this.header()}---\n- waitForAnimationToEnd: { timeout: 100 }\n`,
          },
          60_000,
        )
        .catch(() => undefined);
    this.timings.push({ op: 'connect', ms: Date.now() - t });
    this.errors = new AppErrorWatch(this.platform, this.deviceId, this.opts.appId);
    if (this.platform === 'android') {
      this.log = new android.Logcat(this.deviceId);
      await this.log.start();
      if (this.hw instanceof AndroidHardware) await this.hw.prepare();
    } else {
      this.log = await new ios.SimLog(this.deviceId, this.opts.appId).withAppProcess();
      this.log.start();
      if (this.hw instanceof IosHardware) await this.hw.prepare();
    }
    await this.hw.noteCalendar();
  }

  /** Call a tool; on a driver crash restart the MCP server (new driver session) and retry once. "Device … is not
   * connected" while adb still answers for this device means another emulator on the host is wedged and Maestro's device
   * listing fails with it (bench-mark, 2026-10-17: a frozen neighbour made 4 runs inconclusive in 3 minutes): keep
   * restarting and retrying for up to 90 s while the neighbour's runner recovers it. */
  private async call(name: string, args: Record<string, unknown>, timeoutMs?: number) {
    let r = await this.mcp.callTool(name, args, timeoutMs).catch((e: Error) => ({
      content: [{ type: 'text' as const, text: e.message }],
      isError: true,
    }));
    // (Android: up to 5 min — a neighbour slot's phone that cold-boots, e.g. the first job on another Android version or
    // idle preparation of one, stays "offline" for adb for a minute or more, and Maestro's device listing fails with it)
    const until = Date.now() + (this.platform === 'android' ? 300_000 : 90_000);
    // (2026-10-28, staging with 6 slots switching Android versions: "host:transport:emulator-<another slot>: device
    // offline" — Maestro's device listing failed on a neighbour that was restarting — and "Device with id <this slot's>
    // is not connected" while this phone itself was coming back: both are waited out the same way, this phone first.)
    for (
      let n = 0;
      r.isError && /unreachable|not connected|device offline|exited|timed out/i.test(textOf(r));
      n++
    ) {
      if (n > 0) {
        // (and once more for a driver that exited again: right after the app-only reset restarted this phone, Maestro
        // reinstalls its driver on it, which a busy host can cut off twice, 2026-10-28)
        const again =
          /not connected|device offline/i.test(textOf(r)) ||
          (n === 1 && /exited/i.test(textOf(r)) && name !== 'run');
        if (!(this.platform === 'android' && again && Date.now() < until)) break;
        while (Date.now() < until && !(await this.deviceAnswers()))
          await new Promise((res) => setTimeout(res, 3000));
        if (!(await this.deviceAnswers())) break;
      }
      if (n > 0) await new Promise((res) => setTimeout(res, 10_000));
      // A flow that timed out or whose driver exited may have run in part: it is not sent again on a screen that may have
      // changed (gate-1027 phone-battery: a point tap re-sent after a 220 s reconnect opened the row next to the one
      // meant). The driver is restarted and the action reported as unknown; the next observation shows what happened.
      // "Not connected" / "unreachable" fail before the flow starts: those are sent again.
      const partial = name === 'run' && /exited|timed out/i.test(textOf(r));
      const t = Date.now();
      await this.mcp.close();
      await this.mcp.open();
      this.reconnects++;
      this.timings.push({ op: 'reconnect', ms: Date.now() - t });
      if (partial)
        return {
          content: [
            {
              type: 'text' as const,
              text: `the Maestro driver stopped during this action (${textOf(r).slice(0, 120)}) and was restarted: the action may have run in part — observe the screen before acting again`,
            },
          ],
          isError: true,
        };
      r = await this.mcp.callTool(name, args, timeoutMs ?? 300_000).catch((e: Error) => ({
        content: [{ type: 'text' as const, text: e.message }],
        isError: true,
      }));
    }
    return r;
  }
  /** Android: a flick through QaTouch (InputManager injection, which Maestro's driver does not block — only a second
   *  UiAutomation is refused); iOS: none (false). */
  fling(x0: number, y0: number, x1: number, y1: number, ms: number) {
    if (this.platform !== 'android') return Promise.resolve(false);
    return touch.fling(this.deviceId, { x: x0, y: y0 }, { x: x1, y: y1 }, ms).then(
      () => true,
      () => false,
    );
  }
  /** Android: a drag with set times that stops where the finger stops (QaTouch, held still 100 ms before the lift). */
  dragTo(x0: number, y0: number, x1: number, y1: number, ms: number) {
    if (this.platform !== 'android') return Promise.resolve(false);
    return touch.fling(this.deviceId, { x: x0, y: y0 }, { x: x1, y: y1 }, ms, 12, 100).then(
      () => true,
      () => false,
    );
  }
  /** This Android device answers adb (its shell runs), whatever Maestro says. */
  private async deviceAnswers(): Promise<boolean> {
    if (this.platform !== 'android') return false;
    const r = await android.adb(this.deviceId, ['shell', 'echo', 'qa-ok'], 5_000).catch(() => null);
    return !!r && r.code === 0 && r.stdout.includes('qa-ok');
  }

  async observe(): Promise<Observation> {
    const t = Date.now();
    let r = await this.call('inspect_screen', { device_id: this.deviceId });
    if (r.isError) throw new Error(`inspect_screen: ${textOf(r)}`);
    let inspect: MaestroInspect;
    try {
      inspect = JSON.parse(textOf(r)) as MaestroInspect;
    } catch {
      // Maestro sometimes answers with a notice ("Important: …") instead of the hierarchy (seen on iOS with a web view
      // in front): record it, give the screen a moment, and ask once more.
      const notice = textOf(r).slice(0, 300).replace(/\s+/g, ' ');
      await new Promise((res) => setTimeout(res, 1500));
      r = await this.call('inspect_screen', { device_id: this.deviceId });
      try {
        inspect = JSON.parse(textOf(r)) as MaestroInspect;
      } catch {
        throw new Error(`inspect_screen did not return a hierarchy: ${notice}`);
      }
    }
    // Android: the orientation off the screen itself (the widest and tallest element, the app's window), before the tree is
    // mapped against it — Maestro's hierarchy carries no rotation.
    if (this.platform === 'android' && this.hw instanceof AndroidHardware) {
      let w = 0,
        h = 0;
      const walk = (e: MaestroElement) => {
        const b = parseBounds(e.b);
        w = Math.max(w, b.x + b.w);
        h = Math.max(h, b.y + b.h);
        e.c?.forEach(walk);
      };
      inspect.elements.forEach(walk);
      this.hw.syncShape(w, h, this.opts.viewport);
    }
    const mapped = mapInspect(inspect, this.platform, this.vp);
    this.selectors = mapped.selectors;
    const screen =
      this.platform === 'android' ? await android.foregroundActivity(this.deviceId) : undefined;
    const keyboard = findRole(mapped.root, 'keyboard') || hasKeyboardSignature(mapped.root);
    const obs: Observation = {
      screenKey: `${this.opts.appId}/${screen ?? ''}#${mapped.treeHash}`,
      app: {
        id: this.opts.appId,
        foreground: screen ? screen.startsWith(this.opts.appId + '/') : true,
        screen,
      },
      viewport: this.vp,
      keyboardVisible: keyboard,
      tree: mapped.root,
      capturedAt: new Date().toISOString(),
    };
    if (this.platform === 'android') {
      const outside = androidOutside(mapped.root, obs.app.foreground, screen);
      if (outside) obs.outside = outside;
    }
    this.timings.push({ op: 'observe', ms: Date.now() - t });
    return obs;
  }

  async act(action: Action): Promise<ActionReceipt> {
    const startedAt = new Date().toISOString();
    const t = Date.now();
    const flowMark = this.flowLog.length;
    let applied = false;
    let error: string | undefined;
    let fact: string | undefined;
    try {
      if (action.kind === 'wait') {
        await new Promise((r) => setTimeout(r, action.ms));
        applied = true;
      } else if (action.kind === 'scrollTo') {
        fact = await scrollTo(this, action);
        applied = true;
      } else if (action.kind === 'device') {
        if (action.ref) {
          const t = await this.act({ kind: 'tap', ref: action.ref });
          if (!t.applied) throw new Error(t.error ?? 'tap not applied');
        }
        fact = (await recipeOr(this, action, () => this.hw.act(action))) || undefined;
        applied = true;
      } else if (action.kind === 'permission') {
        error =
          'maestro: permissions are set at launch (launch.permissions); mid-run prompts are tapped via the tree';
      }
      // Android launch without permissions asked for in the request: started from its launcher entry, permissions untouched
      // (as on iOS). Maestro's launchApp grants every permission unless told otherwise: the app's own permission prompts
      // never showed, and a relaunch undid the test's change in Settings ("not allowed" came back "allowed", 2026-10-21).
      // A request that wants permissions set says so (launch.permissions) and still goes through launchApp.
      else if (
        action.kind === 'launch' &&
        this.platform === 'android' &&
        !action.reset &&
        !action.permissions &&
        !action.args?.length &&
        !Object.keys(action.extras ?? {}).length
      ) {
        const l = await android.launcherStart(this.deviceId, action.appId),
          r = { stdout: l.out, stderr: '' };
        if (l.code !== 0) {
          // Say so when the app is simply not there (a run with no build of an app the device lacks: Joplin, 2026-10-30).
          const installed = /^package:/m.test(
            (await android.adb(this.deviceId, ['shell', `pm path ${action.appId}`], 15_000)).stdout,
          );
          throw new Error(
            installed
              ? `could not bring ${action.appId} to the front: ${(r.stdout + r.stderr)
                  .replace(/^\s*bash arg:.*$/gm, '')
                  .trim()
                  .slice(0, 160)}`
              : `${action.appId} is not installed on the device (the run has no build of it)`,
          );
        }
        await new Promise((res) => setTimeout(res, 1500));
        applied = true;
      }
      // With intent extras (an app told which variant to show) the same: its launcher activity started with the extras by
      // am start, permissions untouched — launchApp granted them all (QA Lab Views: "Location: granted" before it was asked).
      else if (
        action.kind === 'launch' &&
        this.platform === 'android' &&
        !action.reset &&
        !action.permissions &&
        !action.args?.length
      ) {
        await android.launch(this.deviceId, action.appId, {
          activity: action.activity,
          extras: action.extras,
        });
        await new Promise((res) => setTimeout(res, 1500));
        applied = true;
      }
      // Gestures Maestro's flow language lacks (hold-then-drag, two fingers) or times loosely (double tap) go straight to
      // the Android device, like the adb adapter; on iOS they are flows below.
      // iOS: two fingers and long-press-then-drag through WebDriverAgent (Maestro's flows have neither).
      else if (
        this.platform === 'ios' &&
        (action.kind === 'pinch' ||
          action.kind === 'pick' ||
          (action.kind === 'drag' && (action.hold || action.via?.length)) ||
          ((action.kind === 'tap' || action.kind === 'tapAt') && tapVariant(action)))
      ) {
        const v = this.vp,
          node = (r: string) => this.box(r);
        if ((action.kind === 'tap' || action.kind === 'tapAt') && tapVariant(action)) {
          const tv = tapVariant(action)!,
            p = pointOf(
              action.kind === 'tap' ? { ref: action.ref } : { x: action.x, y: action.y },
              v,
              node,
            );
          await wdaFor(this.deviceId).perform(
            fingerPoints(p, v, tv.fingers).map((q) => ({
              start: q,
              moves: [],
              holdMs: 60,
              taps: tv.taps,
            })),
          );
        } else if (action.kind === 'pinch') {
          const c = action.at ? pointOf(action.at, v, node) : { x: v.w / 2, y: v.h / 2 },
            area = action.at && 'ref' in action.at ? node(action.at.ref).bounds : undefined;
          await wdaFor(this.deviceId).perform(
            fingersFromPaths(twoFingerPaths(c, v, action.zoom, action.degrees ?? 0, area)),
          );
        } else if (action.kind === 'pick')
          await wdaFor(this.deviceId).pickWheel(node(action.ref).bounds, action.value);
        else if (action.kind === 'drag' && action.via?.length) {
          const a = dragStart(action, v, node),
            pts = [a, ...action.via.map((p) => pointOf(p, v, node)), dragEnd(action, v, node)];
          await wdaFor(this.deviceId).perform([
            {
              start: a,
              moves: pts.slice(1).map((p, i) => ({
                ...p,
                ms: Math.max(60, Math.hypot(p.x - pts[i]!.x, p.y - pts[i]!.y) * 3),
              })),
              holdMs: action.hold ? 1000 : 60,
            },
          ]);
        } else if (action.kind === 'drag')
          await wdaFor(this.deviceId).pressDrag(
            dragStart(action, v, node),
            dragEnd(action, v, node),
            1.0,
          );
        applied = true;
      } else if (
        this.platform === 'android' &&
        (action.kind === 'slide' ||
          action.kind === 'pick' ||
          action.kind === 'drag' ||
          action.kind === 'swipe' ||
          action.kind === 'pinch' ||
          action.kind === 'edgeSwipe' ||
          ((action.kind === 'tap' || action.kind === 'tapAt') &&
            (action.double || action.taps || action.fingers)))
      ) {
        await this.androidGesture(action);
        applied = true;
      } else {
        // Maestro flows need the config section even inline (Maestro ≥ 2.x: "Config Section Required").
        const yaml = `${this.header()}---\n${this.yamlFor(action)}\n`;
        // Trial (util/flags.ts androidInput): a plain tap or typed text by adb, at the place the tree gave.
        const direct =
          this.platform === 'android' && androidInput() === 'adb' ? this.adbPlan(action) : null;
        let r = direct
          ? await this.adbRun(direct)
          : await this.call('run', { device_id: this.deviceId, yaml });
        let text = textOf(r);
        this.flowLog.push({
          at: new Date().toISOString(),
          yaml: direct ? `adb: ${direct.say}` : yaml,
          reply: text.slice(0, 300),
          isError: !!r.isError,
        });
        // Maestro's flow matcher and inspect_screen do not always agree (web content lists a label, its input and an
        // accessibility copy as the same text; a Flutter text field's value is not matchable as text): when a selector
        // is "not found", act on the observed element's own bounds instead — still the element the brain chose by ref,
        // never a guessed point.
        const ref = 'ref' in action ? (action as { ref?: string }).ref : undefined;
        const sel = ref ? this.selectors.get(ref) : undefined;
        if (
          r.isError &&
          /Element not found/i.test(text) &&
          sel &&
          (this.opts.tapMode ?? 'selector') === 'selector'
        ) {
          const fallback = `${this.header()}---\n${this.yamlFor(action, 'point')}\n`;
          r = await this.call('run', { device_id: this.deviceId, yaml: fallback });
          text = textOf(r);
          this.flowLog.push({
            at: new Date().toISOString(),
            yaml: fallback,
            reply: text.slice(0, 300),
            isError: !!r.isError,
            note: 'selector with index not found; acted on the observed bounds',
          });
        }
        if (r.isError) error = text.slice(0, 500);
        else {
          applied = true;
          try {
            applied = (JSON.parse(text) as { success?: boolean }).success !== false;
          } catch {
            /* keep applied */
          }
        }
        // Typed text is verified: some frameworks (Flutter) drop or reorder key events that arrive quickly, and the
        // brain only sees the field on its next observation. If the field does not now contain the text, erase what
        // arrived and type again one character at a time.
        if (applied && action.kind === 'type' && sel && action.text.length > 0) {
          const typed = await this.fieldText(sel);
          // A secure field reads back masked (•••): a credential is accepted when the mask has the value's length. Android
          // shows the last typed character for a moment ("••••••3": gate-1028b rn-android-forms read it so three times and
          // gave up on the password).
          const masked = (v: string) =>
            v.length > 0 && /^[•●*·\u2022\u25CF]+[^•●*·\u2022\u25CF\s]?$/.test(v);
          // A field that formats what is typed (a phone or card mask adds spaces / dashes, a code field upper-cases) holds
          // the text when its letters and digits match: that is the app's formatting, not a lost key — no retype.
          const norm = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
          // (a password field masks whatever is typed into it, a stored credential or a password written in the request:
          // a1108F Android 16 forms typed "secret12" with type, read "••••••••", retyped it and called it lost. Maestro's
          // tree does not mark a Compose password field, so a mask of exactly the typed length counts too.)
          const secure = !!action.secret || !!this.selectors.get(action.ref)?.secure;
          const landed = (v: string) =>
            v.includes(action.text) ||
            (norm(action.text).length > 0 && norm(v).includes(norm(action.text))) ||
            (secure && masked(v) && v.length >= action.text.length) ||
            (masked(v) && v.length === action.text.length);
          if (typed !== null && !landed(typed)) {
            const slow = [
              `- tapOn: { point: "${sel.pointEnd ?? sel.point}" }`,
              '- waitForAnimationToEnd: { timeout: 1500 }',
              `- eraseText: ${Math.min(200, typed.length + 5)}`,
              '- waitForAnimationToEnd: { timeout: 800 }',
              ...[...action.text].flatMap((ch) => [
                `- inputText: ${yamlStr(ch)}`,
                '- waitForAnimationToEnd: { timeout: 300 }',
              ]),
              ...(action.submit ? ['- pressKey: Enter'] : []),
            ].join('\n');
            const y2 = `${this.header()}---\n${slow}\n`;
            const r2 = await this.call('run', { device_id: this.deviceId, yaml: y2 });
            const t2 = textOf(r2);
            this.flowLog.push({
              at: new Date().toISOString(),
              yaml: y2,
              reply: t2.slice(0, 300),
              isError: !!r2.isError,
              note: `typed text not in field ("${typed.slice(0, 40)}"); retyped slowly`,
            });
            const after = await this.fieldText(sel);
            if (r2.isError || (after !== null && !landed(after))) {
              applied = false;
              error = action.secret
                ? 'typed credential did not take'
                : `typed text did not take: field reads "${(after ?? typed).slice(0, 60)}"`;
            }
            // (the first reading stays on the record: keys an app drops are a finding, not something to retype away)
            else if (!action.secret)
              fact = `the field first read "${typed.slice(0, 60)}" after typing "${action.text.slice(0, 60)}"; it was cleared and typed again one key at a time`;
          }
        }
      }
    } catch (e) {
      error = (e as Error).message;
    }
    // Never keep a credential in the flow log (a slow retype splits it into single characters redaction cannot match).
    if ((action.kind === 'type' || action.kind === 'typeFocused') && action.secret)
      for (let i = flowMark; i < this.flowLog.length; i++) {
        const f = this.flowLog[i] as { yaml?: string; reply?: string };
        if (f.yaml) f.yaml = f.yaml.replace(/inputText: .*/g, 'inputText: "[SECRET]"');
        if (f.reply) f.reply = '[reply withheld: credential]';
      }
    if ((action.kind === 'type' || action.kind === 'typeFocused') && action.secret && error)
      error = error.split(action.text).join('[SECRET]');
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

  async screenshot(): Promise<Screenshot> {
    const t = Date.now();
    const bytes =
      this.platform === 'ios'
        ? await ios.screenshotPng(this.deviceId)
        : await android.screenshotPng(this.deviceId);
    this.timings.push({ op: 'screenshot', ms: Date.now() - t });
    return { bytes, mime: 'image/png', capturedAt: new Date().toISOString() };
  }

  async evidence(opts?: { expectExit?: boolean }): Promise<EvidenceCapture> {
    const logs = this.log?.drain();
    const process =
      this.platform === 'ios'
        ? await ios.appState(this.deviceId, this.opts.appId)
        : await android.appState(this.deviceId, this.opts.appId);
    return {
      logs,
      appErrors: await this.errors?.scan(logs ?? [], process, opts?.expectExit).catch(() => []),
      process: Object.fromEntries(
        Object.entries(process).filter(([, v]) => v !== undefined),
      ) as Record<string, string | number | boolean>,
    };
  }

  async startVideo(path: string): Promise<void> {
    this.video =
      this.platform === 'ios'
        ? new ios.SimVideo(this.deviceId, () => this.hw.landscape)
        : new android.AdbVideo(this.deviceId, 180, () => this.hw.landscape);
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
    await this.mcp.close();
  }

  get stderr(): string[] {
    return this.mcp.stderrLines;
  }

  /** Current text of the element at the selector's point (fresh inspect), or null when it cannot be read. */
  /** The adb commands for a plain tap or typed text, or null when the action stays with Maestro (a long press, a
   *  selector without a place, text `input text` cannot carry: anything outside printable ASCII). */
  private adbPlan(action: Action): { steps: Array<string[] | number>; say: string } | null {
    const at = (p: string | undefined): [string, string] | null => {
      const m = /^(\d+),(\d+)$/.exec(p ?? '');
      return m ? [m[1]!, m[2]!] : null;
    };
    const ascii = (t: string) => t.length > 0 && t.length <= 500 && /^[\x20-\x7e]+$/.test(t);
    if (
      action.kind === 'tap' &&
      !action.long &&
      !action.double &&
      !action.taps &&
      !action.fingers
    ) {
      const p = at(this.selectors.get(action.ref)?.point);
      return p ? { steps: [['input', 'tap', ...p]], say: `input tap ${p.join(' ')}` } : null;
    }
    if (
      action.kind === 'tapAt' &&
      !action.long &&
      !action.double &&
      !action.taps &&
      !action.fingers
    ) {
      const q = pointOf({ x: action.x, y: action.y }, this.vp, (r) => this.box(r)),
        p = [String(Math.round(q.x)), String(Math.round(q.y))];
      return { steps: [['input', 'tap', ...p]], say: `input tap ${p.join(' ')}` };
    }
    if (action.kind === 'type' && ascii(action.text)) {
      const sel = this.selectors.get(action.ref),
        p = at(sel?.pointEnd) ?? at(sel?.point);
      if (!p) return null;
      // (700 ms: the field takes focus and the keyboard comes up; Maestro waited for the animation, up to 1.5 s)
      return {
        steps: [
          ['input', 'tap', ...p],
          700,
          ['input', 'text', adbText(action.text)],
          ...(action.submit ? [['input', 'keyevent', '66']] : []),
        ],
        say: `input tap ${p.join(' ')}; input text ${action.secret ? '[SECRET]' : JSON.stringify(action.text)}${action.submit ? '; enter' : ''}`,
      };
    }
    if (action.kind === 'typeFocused' && ascii(action.text))
      return {
        steps: [
          ['input', 'text', adbText(action.text)],
          ...(action.submit ? [['input', 'keyevent', '66']] : []),
        ],
        say: `input text ${action.secret ? '[SECRET]' : JSON.stringify(action.text)}${action.submit ? '; enter' : ''}`,
      };
    return null;
  }
  private async adbRun(plan: {
    steps: Array<string[] | number>;
  }): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    for (const st of plan.steps) {
      if (typeof st === 'number') {
        await new Promise((res) => setTimeout(res, st));
        continue;
      }
      const r = await android.adb(this.deviceId, ['shell', ...st], 20_000);
      if (r.code !== 0)
        return {
          content: [
            {
              type: 'text',
              text: `adb shell ${st[0]} ${st[1]}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`,
            },
          ],
          isError: true,
        };
    }
    return { content: [{ type: 'text', text: '{"success":true,"via":"adb"}' }], isError: false };
  }
  private async fieldText(sel: MaestroSelector): Promise<string | null> {
    try {
      const r = await this.call('inspect_screen', { device_id: this.deviceId });
      const inspect = JSON.parse(textOf(r)) as MaestroInspect;
      const [px, py] = sel.point.split(',').map(Number);
      const walk = (e: MaestroInspect['elements'][number]): string | null => {
        const b = parseBounds(e.b);
        let best: string | null = null;
        for (const c of e.c ?? []) {
          const v = walk(c);
          if (v !== null) best = v;
        }
        if (best !== null) return best;
        if (
          b.w > 0 &&
          px! >= b.x &&
          px! <= b.x + b.w &&
          py! >= b.y &&
          py! <= b.y + b.h &&
          (e.val !== undefined || e.txt !== undefined)
        )
          return e.val ?? e.txt ?? '';
        return null;
      };
      for (const e of inspect.elements ?? []) {
        const v = walk(e);
        if (v !== null) return v;
      }
      return null;
    } catch {
      return null;
    }
  }

  private endPoint(ref: string): string {
    const s = this.selectors.get(ref);
    if (!s) throw new Error(`unknown ref ${ref} (refs expire after every action; observe again)`);
    return `point: "${s.pointEnd ?? s.point}"`;
  }

  private sel(ref: string, mode?: 'selector' | 'point'): string {
    const s = this.selectors.get(ref);
    if (!s) throw new Error(`unknown ref ${ref} (refs expire after every action; observe again)`);
    return selectorYaml(s, mode ?? this.opts.tapMode ?? 'selector');
  }

  /** The observed element behind a ref, as far as a gesture needs it (bounds; a value is not kept in the selector). */
  private box(ref: string): UiNode {
    const b = this.selectors.get(ref)?.box;
    if (!b || !(b.w > 0 && b.h > 0))
      throw new Error(`no bounds for ${ref} (refs expire after every action; observe again)`);
    return { ref, role: 'other', state: { enabled: true }, bounds: b };
  }
  /** A swipe's start and end in pixels, by the rules of the Maestro flow below (inside an element's bounds and 30–70 % of
   *  the screen height; a whole-screen swipe inside 30–70 %, or around the middle by `distance`). */
  private swipePoints(
    action: Extract<Action, { kind: 'swipe' }>,
  ): [number, number, number, number] {
    const vw = this.vp.w,
      vh = this.vp.h;
    if (action.ref) {
      const b = this.selectors.get(action.ref)?.box;
      if (b && b.w > 0 && b.h > 0) {
        const cx = Math.round(b.x + b.w / 2),
          cy = Math.round(b.y + b.h / 2);
        let top = Math.max(b.y + b.h * 0.2, vh * 0.3),
          bottom = Math.min(b.y + b.h * 0.8, vh * 0.7);
        let left = Math.round(b.x + b.w * 0.2),
          right = Math.round(b.x + b.w * 0.8);
        if (action.distance) {
          const hy = (vSpan(this.vp) * action.distance) / 200,
            hx = (vw * action.distance) / 200;
          top = Math.max(cy - hy, vh * 0.12);
          bottom = Math.min(cy + hy, vh * 0.88);
          left = Math.round(cx - hx);
          right = Math.round(cx + hx);
        }
        const p = (
          {
            up: [cx, bottom, cx, top],
            down: [cx, top, cx, bottom],
            left: [right, cy, left, cy],
            right: [left, cy, right, cy],
          } as const
        )[action.direction];
        if (Math.abs(p[1] - p[3]) >= 40 || Math.abs(p[0] - p[2]) >= 40)
          return [...p] as [number, number, number, number];
        const dy = b.h * 0.35,
          dx = b.w * 0.35; // (a small element: around its centre, as Maestro's element-relative swipe)
        return (
          {
            up: [cx, cy + dy, cx, cy - dy],
            down: [cx, cy - dy, cx, cy + dy],
            left: [cx + dx, cy, cx - dx, cy],
            right: [cx - dx, cy, cx + dx, cy],
          } as const
        )[action.direction] as unknown as [number, number, number, number];
      }
    }
    const h = action.distance ? action.distance / 200 : 0,
      hv = (h * vSpan(this.vp)) / vh; // (vertical: of the longer side on a phone on its side)
    const f = h
      ? (
          {
            up: [0.5, Math.min(0.88, 0.5 + hv), 0.5, Math.max(0.12, 0.5 - hv)],
            down: [0.5, Math.max(0.12, 0.5 - hv), 0.5, Math.min(0.88, 0.5 + hv)],
            left: [0.5 + h, 0.5, 0.5 - h, 0.5],
            right: [0.5 - h, 0.5, 0.5 + h, 0.5],
          } as const
        )[action.direction]
      : (
          {
            up: [0.5, 0.7, 0.5, 0.3],
            down: [0.5, 0.3, 0.5, 0.7],
            left: [0.8, 0.5, 0.2, 0.5],
            right: [0.2, 0.5, 0.8, 0.5],
          } as const
        )[action.direction];
    return [f[0] * vw, f[1] * vh, f[2] * vw, f[3] * vh];
  }
  private async androidGesture(action: Action) {
    const v = this.vp,
      node = (r: string) => this.box(r),
      sh = async (args: string[]) => {
        const r = await android.adb(this.deviceId, ['shell', ...args]);
        if (r.code !== 0)
          throw new Error(`adb shell ${args[0]}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
      };
    switch (action.kind) {
      case 'tap':
      case 'tapAt': {
        const p = pointOf(
            action.kind === 'tap' ? { ref: action.ref } : { x: action.x, y: action.y },
            v,
            node,
          ),
          tv = tapVariant(action);
        return tv
          ? touch.play(this.deviceId, touch.tapFrames(fingerPoints(p, v, tv.fingers), tv.taps))
          : androidDoubleTap(this.deviceId, v, p, sh);
      }
      case 'slide':
        return androidSlide(this.deviceId, v, node(action.ref), action.to, sh);
      case 'drag':
        return androidDrag(
          this.deviceId,
          v,
          dragStart(action, v, node),
          dragEnd(action, v, node),
          !!action.hold,
          sh,
          action.via?.map((p) => pointOf(p, v, node)),
        );
      case 'pick':
        return androidPick(node(action.ref), action.value, sh);
      case 'swipe': {
        // The same points as the Maestro swipe below, sent with timestamps set by us (QaTouch): Maestro's swipe stamps its
        // events when sent, so its reach wandered with the load (claude/gesture-root-cause-2026-11-02.md).
        const [sx, sy, ex, ey] = this.swipePoints(action),
          ms = action.ms ?? 400;
        try {
          return await touch.fling(
            this.deviceId,
            { x: sx, y: sy },
            { x: ex, y: ey },
            ms,
            Math.max(8, Math.round(ms / 16)),
          );
        } catch {
          return sh([
            'input',
            'swipe',
            ...[sx, sy, ex, ey].map((x) => String(Math.round(x))),
            String(ms),
          ]);
        }
      }
      case 'pinch': {
        const c = action.at ? pointOf(action.at, v, node) : { x: v.w / 2, y: v.h / 2 },
          area = action.at && 'ref' in action.at ? node(action.at.ref).bounds : undefined;
        return touch.twoFinger(
          this.deviceId,
          twoFingerPaths(c, v, action.zoom, action.degrees ?? 0, area),
        );
      }
      case 'edgeSwipe': {
        // A second pull from the top while the shade is down expands it to Quick Settings — the status bar does that itself (a synthesized swipe on the shade did not).
        if (
          action.edge === 'top' &&
          (await android.shadeDown(
            async (c) => (await android.adb(this.deviceId, ['shell', ...c.split(' ')])).stdout,
          ))
        )
          return sh(['cmd', 'statusbar', 'expand-settings']);
        const p = edgeSwipePoints(action.edge, v);
        return sh([
          'input',
          'swipe',
          ...[p.x1, p.y1, p.x2, p.y2].map((x) => String(Math.round(x))),
          '300',
        ]);
      }
    }
  }

  /** One action → one inline Maestro flow. Kept here (not in warm locks): the flow language is an adapter detail. */
  yamlFor(action: Action, mode?: 'selector' | 'point'): string {
    switch (action.kind) {
      case 'tapText':
        throw new Error('tapText is resolved to a position by the engine');
      case 'scrollTo':
        throw new Error('scrollTo is run by the adapter (swipes until on view)');
      case 'tap':
        return `- ${action.double ? 'doubleTapOn' : action.long ? 'longPressOn' : 'tapOn'}: { ${this.sel(action.ref, mode)} }`;
      case 'tapAt':
        return `- ${action.double ? 'doubleTapOn' : action.long ? 'longPressOn' : 'tapOn'}: { point: "${Math.round(action.x)}%,${Math.round(action.y)}%" }`;
      // Flutter text fields drop key events that arrive while the field is still animating into focus, and swallow rapid
      // backspaces (LocalSend: "Clever Onion" → "ion", typing "QA Lantern" gave "ioQA Lanternn"). Wait for the animation
      // before typing; erase in short bursts with a settle between them.
      // Text actions tap near the field's right edge so the caret sits at the end of the existing text (a centre tap
      // lands mid-text: backspaces then erase only what is before the caret and typed text is inserted in the middle).
      case 'typeFocused':
        return [
          `- inputText: ${yamlStr(action.text)}`,
          ...(action.submit ? ['- pressKey: Enter'] : []),
        ].join('\n');
      case 'type':
        return [
          `- tapOn: { ${this.endPoint(action.ref)} }`,
          '- waitForAnimationToEnd: { timeout: 1500 }',
          `- inputText: ${yamlStr(action.text)}`,
          ...(action.submit ? ['- pressKey: Enter'] : []),
        ].join('\n');
      case 'clear': {
        const n = Math.min(Math.max((this.selectors.get(action.ref)?.valueLen ?? 0) + 5, 5), 200);
        const bursts: string[] = [];
        for (let left = n; left > 0; left -= 6)
          bursts.push(
            `- eraseText: ${Math.min(6, left)}`,
            '- waitForAnimationToEnd: { timeout: 800 }',
          );
        return [
          `- tapOn: { ${this.endPoint(action.ref)} }`,
          '- waitForAnimationToEnd: { timeout: 1500 }',
          ...bursts,
        ].join('\n');
      }
      // iOS flows (Android gestures go to the device directly, above).
      case 'slide': {
        const n = this.box(action.ref),
          a = slidePoint(n.bounds, sliderFraction(n) ?? 0.5),
          b = slidePoint(n.bounds, action.to);
        return `- swipe: { start: "${Math.round(a.x)},${Math.round(a.y)}", end: "${Math.round(b.x)},${Math.round(b.y)}", duration: ${SLIDE_MS} }`;
      }
      case 'drag': {
        const v = this.vp,
          a = dragStart(action, v, (r) => this.box(r)),
          b = dragEnd(action, v, (r) => this.box(r));
        return `- swipe: { start: "${Math.round(a.x)},${Math.round(a.y)}", end: "${Math.round(b.x)},${Math.round(b.y)}", duration: 900 }`;
      }
      case 'pinch':
        throw new Error('pinch is not a flow action');
      case 'edgeSwipe': {
        const p = edgeSwipePoints(action.edge, this.vp);
        return `- swipe: { start: "${Math.round(p.x1)},${Math.round(p.y1)}", end: "${Math.round(p.x2)},${Math.round(p.y2)}", duration: 300 }`;
      }
      case 'swipe': {
        if (action.ref) {
          // Maestro's element-relative swipe rejects some elements ("Invalid element-relative point"): swipe between two
          // absolute points inside the element's observed bounds instead, kept within 30–70 % of the screen height so a
          // tall scroll view never starts on the status bar or the gesture area.
          const b = this.selectors.get(action.ref)?.box;
          if (b && b.w > 0 && b.h > 0) {
            const vh = this.vp.h,
              cx = Math.round(b.x + b.w / 2),
              cy = Math.round(b.y + b.h / 2);
            let top = Math.max(b.y + b.h * 0.2, vh * 0.3),
              bottom = Math.min(b.y + b.h * 0.8, vh * 0.7);
            let left = Math.round(b.x + b.w * 0.2),
              right = Math.round(b.x + b.w * 0.8);
            if (action.distance) {
              const hy = (vh * action.distance) / 200,
                hx = (this.vp.w * action.distance) / 200;
              top = Math.max(cy - hy, vh * 0.12);
              bottom = Math.min(cy + hy, vh * 0.88);
              left = Math.round(cx - hx);
              right = Math.round(cx + hx);
            }
            const [sx, sy, ex, ey] = {
              up: [cx, bottom, cx, top],
              down: [cx, top, cx, bottom],
              left: [right, cy, left, cy],
              right: [left, cy, right, cy],
            }[action.direction];
            if (Math.abs(sy - ey) >= 40 || Math.abs(sx - ex) >= 40)
              return `- swipe: { start: "${Math.round(sx)},${Math.round(sy)}", end: "${Math.round(ex)},${Math.round(ey)}", duration: ${action.ms ?? 400} }`;
          }
          return `- swipe: { from: { ${this.sel(action.ref, mode)} }, direction: ${action.direction.toUpperCase()}, duration: ${action.ms ?? 400} }`;
        }
        // Whole-screen swipe with explicit points inside 30–70 %: Maestro's default DOWN starts at 20 % and opens the Android shade.
        const h = action.distance ? action.distance / 2 : 0,
          a = (v: number) => `${Math.round(v)}%`;
        const pts = h
          ? {
              up: [`50%,${a(50 + h)}`, `50%,${a(50 - h)}`],
              down: [`50%,${a(50 - h)}`, `50%,${a(50 + h)}`],
              left: [`${a(50 + h)},50%`, `${a(50 - h)},50%`],
              right: [`${a(50 - h)},50%`, `${a(50 + h)},50%`],
            }[action.direction]
          : {
              up: ['50%,70%', '50%,30%'],
              down: ['50%,30%', '50%,70%'],
              left: ['80%,50%', '20%,50%'],
              right: ['20%,50%', '80%,50%'],
            }[action.direction];
        return `- swipe: { start: "${pts[0]}", end: "${pts[1]}", duration: ${action.ms ?? 400} }`;
      }
      case 'back':
        return `- back`;
      case 'home':
        return `- pressKey: Home`;
      case 'launch': {
        // A fresh install with no permissions asked for starts as a person's first launch, nothing granted: launchApp would
        // otherwise grant them all and the app's own prompts never show (bench qalab-1026: Location "granted" before asked).
        const want = action.permissions ?? (action.reset ? { all: 'unset' } : undefined);
        const perms = want
          ? `, permissions: { ${Object.entries(want)
              .map(([k, v]) => `${k}: ${v}`)
              .join(', ')} }`
          : '';
        // Maestro's `arguments` become intent extras on Android (typed by value) and launch arguments on iOS.
        const argEntries = {
          ...(action.extras ?? {}),
          ...Object.fromEntries((action.args ?? []).map((a, i) => [`arg${i}`, a])),
        };
        const args = Object.keys(argEntries).length
          ? `, arguments: { ${Object.entries(argEntries)
              .map(([k, v]) => `${k}: ${typeof v === 'string' ? yamlStr(v) : String(v)}`)
              .join(', ')} }`
          : '';
        return `- launchApp: { appId: ${yamlStr(action.appId)}, clearState: ${action.reset ? 'true' : 'false'}${perms}${args} }`;
      }
      case 'terminate':
        return `- stopApp: ${yamlStr(action.appId)}`;
      case 'openUrl':
        return `- openLink: ${yamlStr(action.url)}`;
      case 'permission':
      case 'wait':
      case 'device':
      case 'pick':
        throw new Error('not a flow action');
    }
  }
}

/** iOS trees from Maestro carry no element type; the software keyboard shows up as key ids (space/Return/delete) + a 'shift' key. */
function hasKeyboardSignature(n: { id?: string; children?: unknown[] }): boolean {
  const ids = new Set<string>();
  const walk = (x: { id?: string; children?: unknown[] }) => {
    if (x.id) ids.add(x.id);
    for (const c of x.children ?? []) walk(c as { id?: string; children?: unknown[] });
  };
  walk(n);
  // Android input methods' own views (Gboard: com.google.android.inputmethod.latin:id/keyboard_holder) are in the tree too.
  return (
    (ids.has('space') && ids.has('delete')) ||
    ids.has('UIKeyboardLayoutStar Preview') ||
    ids.has('keyboard_area') ||
    [...ids].some((i) => /\.inputmethod\.[^:]*:id\/keyboard/.test(i))
  );
}

function findRole(
  n: { role: string; children?: Array<{ role: string; children?: unknown[] }> },
  role: string,
): boolean {
  if (n.role === role) return true;
  return (n.children ?? []).some((c) =>
    findRole(c as { role: string; children?: Array<{ role: string }> }, role),
  );
}
