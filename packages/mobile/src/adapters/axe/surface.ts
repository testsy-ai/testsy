// AxeSurface: iOS Simulator via the AXe CLI (accessibility tree + HID input) and simctl (lifecycle, evidence).
import { scrollTo } from '../../device/scroll-to.js';
import { run } from '../../util/exec.js';
import {
  vSpan,
  OUTSIDE_MODE,
  fingerPoints,
  tapVariant,
  type Action,
  type ActionReceipt,
  type EvidenceCapture,
  type Observation,
  type Screenshot,
  type Surface,
  type UiNode,
} from '../../surface.js';
import {
  dragStart,
  edgeSwipePoints,
  turnBases,
  twoFingerPaths,
  pointOf,
  dragEnd,
  sliderFraction,
  slidePoint,
  SLIDE_MS,
} from '../../surface.js';
import * as ios from '../../device/ios-sim.js';
import { mapAxe, scrollBarOf, type AxeElement } from './tree.js';
import { freeBand } from '../geometry.js';
import { sameField, typedLanded } from '../typed.js';
import { IosHardware } from '../../device/hardware.js';
import {
  fingersFromPaths,
  wdaBuilt,
  wdaFor,
  type SheetElement,
  type WebElement,
} from '../../device/wda.js';
import { createHash } from 'node:crypto';
import { axedCall, cliAxeArgs, closeAxed } from '../../device/axed.js';
import { recipeOr } from '../../device/recipes.js';
import { AppErrorWatch } from '../../device/app-errors.js';

/** The list swipe's timing: AXe's default spacing (a touch point every 50 pt, ~1.1 s for a long swipe); QA_AXE_SWIPE="0.25,120"
 *  (duration s, spacing pt) is the mapper's quicker swipe (~0.6 s). */
const swipeTiming = (delta: number) => {
  const [d, k] = (process.env.QA_AXE_SWIPE ?? '').split(',');
  return d
    ? ['--duration', d, '--delta', k || String(delta)]
    : ['--duration', '0.4', '--delta', String(delta)];
};
/** AXe's swipe sends a touch point every --delta (default 50): scrollTo's 87 pt flick back toward the start was one or two
 *  moves, which a Flutter list ignores (ios-flick-probe: 0/4 moved at 50, 4/4 at 8 or 4; gate-1027 + 1028b: 40 of 133
 *  Flutter iOS scrollTo failed, nearly all "then back" with the target above). At least ~12 points per swipe. */
const swipeDelta = (sx: number, sy: number, ex: number, ey: number) =>
  Math.max(4, Math.min(50, Math.round(Math.hypot(ex - sx, ey - sy) / 12)));
/** Processes that render part of the app's own screen from another pid: never a system sheet. */
export const APP_HELPER_PROCESS =
  /^(com\.apple\.WebKit\.(WebContent|Networking|GPU)|WebKit|.*\.appex)/i;
/** The command name of a simulator process (simulator processes are host processes), '' when unknown. */
const processName = async (pid: number) =>
  run('ps', ['-o', 'comm=', '-p', String(pid)], { timeoutMs: 5_000 })
    .then((r) => r.stdout.trim().split('/').pop() ?? '')
    .catch(() => '');

export type AxeSurfaceOptions = {
  udid: string;
  appId: string;
  viewport: { w: number; h: number; scale: number };
  axeBin?: string;
  tapMode?: 'selector' | 'point';
  /** Simulator .app path: lets `launch { reset: true }` reinstall (app-only reset; simctl has no data-only clear). */ buildPath?: string;
};

const HID = { enter: 40, backspace: 42 } as const;

export class AxeSurface implements Surface {
  readonly platform = 'ios' as const;
  readonly adapter = 'axe';
  readonly deviceId: string;
  get appId() {
    return this.opts.appId;
  }
  /** A flick through XCTest (WebDriverAgent, where built): AXe sends its touches too slowly for a fling's momentum. */
  fling(x0: number, y0: number, x1: number, y1: number, ms: number): Promise<boolean> {
    if (!wdaBuilt()) {
      this.timings.push({ op: 'fling: WebDriverAgent not built', ms: 0 });
      return Promise.resolve(false);
    }
    if (this.outsideNow) return Promise.resolve(false);
    const t0 = Date.now();
    return wdaFor(this.deviceId)
      .performQuick([{ start: { x: x0, y: y0 }, moves: [{ x: x1, y: y1, ms }], holdMs: 0 }])
      .then(
        () => true,
        (e: Error) => {
          this.timings.push({
            op: `fling through XCTest failed: ${e.message.slice(0, 160)}`,
            ms: Date.now() - t0,
          });
          return false;
        },
      );
  }
  /** A drag through XCTest (WebDriverAgent, where built). XCTest times the touches itself, so the same drag moves a list
   *  the same distance; AXe's do not (half-screen drags on iOS 18: AXe 9.4 5.7 8.3 5.7 6.1 8.0 rows; XCTest 900 ms 6.0
   *  5.8 6.0 6.0 8.0 6.0, in 1.4 s against AXe's ~2.2 s). XCTest keeps the lift speed of the last move whatever the hold
   *  before the lift (300 ms + 150 ms still: 11.5 rows; press-drag-hold 0.3 s at 1500 pt/s: 13.4, the same as no hold),
   *  so the drag is slow enough not to glide: at least 900 ms (ios-drag-probe, 2026-11-02). */
  dragTo(x0: number, y0: number, x1: number, y1: number, ms: number): Promise<boolean> {
    if (!wdaBuilt() || this.outsideNow) return Promise.resolve(false);
    const t0 = Date.now();
    return wdaFor(this.deviceId)
      .performQuick([
        { start: { x: x0, y: y0 }, moves: [{ x: x1, y: y1, ms: Math.max(ms, 900) }], holdMs: 0 },
      ])
      .then(
        () => true,
        (e: Error) => {
          this.timings.push({
            op: `drag through XCTest failed: ${e.message.slice(0, 160)}`,
            ms: Date.now() - t0,
          });
          return false;
        },
      );
  }
  /** Tap the status bar (scroll to top). An iPhone at its middle (the corners are cut by the screen's rounded edge: a tap
   *  at x 40, y 10 did nothing on iPhone 16, iOS 18); an iPad to the right of its middle, as its middle is the multitasking handle
   *  (iPad 17: 86 → 86 at the middle, 86 → 1 at x 40 or near the right end) — ios-back-probe, 2026-11-02. */
  tapStatusBar(): Promise<boolean> {
    if (this.outsideNow) return Promise.resolve(false);
    // iPad: three quarters across — the middle is the multitasking handle, and the top left is where iOS puts the way
    // back to the app that opened this one ("◀ Settings" after a Settings recipe): a tap at 40,10 opened Settings on
    // every scrollTo (qg1102 Flutter iPad 27 os-settings); at 246, 615 and 760 the list went to its top
    //. iPhone: the middle.
    const pad = Math.min(this.vp.w, this.vp.h) >= 700;
    return this.axe(
      ['tap', '-x', String(Math.round(this.vp.w * (pad ? 0.75 : 0.5))), '-y', pad ? '10' : '8'],
      15_000,
    ).then(
      (r) => r.code === 0,
      () => false,
    );
  }
  private nodes = new Map<string, UiNode>();
  /** The last tree was Notification Center (SpringBoard's cover sheet), where AXe taps open a notification's swipe actions. */
  private coverSheet = false;
  /** The last tree was SpringBoard's (a permission prompt, an alert): the app answers a tap there a moment later. */
  private systemScreen = false;
  /** The last screen was outside the app: swipes and drags go through WebDriverAgent (system-level touches). */
  private outsideNow = false;
  /** A web view's content was read through WebDriverAgent in an earlier observation (see webNodes). */
  private webSeen = false;
  private webMisses = 0;
  private webMissAt = 0;
  private webMissScreen = '';
  private video: ios.SimVideo | null = null;
  private log: ios.SimLog | null = null;
  private errors: AppErrorWatch | null = null;
  readonly timings: Array<{ op: string; ms: number }> = [];

  private readonly hw: IosHardware;
  /** The screen in its current orientation (width and height swap after a rotate to landscape). */
  private get vp() {
    const v = this.opts.viewport;
    return this.hw.landscape ? { ...v, w: v.h, h: v.w } : v;
  }
  constructor(private readonly opts: AxeSurfaceOptions) {
    this.deviceId = opts.udid;
    this.hw = new IosHardware(opts.udid, opts.appId, (a) => this.axe(a), opts.viewport);
    this.hw.buildPath = opts.buildPath;
  }

  /** One AXe command: through the simulator's kept-open daemon (device/axed.ts) when it is there, else the CLI. */
  private cliNoted = false;
  private async axe(args: string[], timeoutMs = 60_000) {
    if (!this.opts.axeBin) {
      const r = await axedCall(this.deviceId, args, timeoutMs);
      if (r) return r;
      if (!this.cliNoted) {
        this.cliNoted = true;
        this.timings.push({ op: 'AXe daemon unavailable: AXe CLI from here on', ms: 0 });
      }
    }
    return run(this.opts.axeBin ?? 'axe', [...cliAxeArgs(args), '--udid', this.deviceId], {
      timeoutMs,
    });
  }

  async ready(): Promise<void> {
    const t = Date.now();
    // A simulator that has just booted refuses the automation session for a few seconds ("Timed out creating the
    // simulator remote automation session"): retry before calling the device unavailable.
    let r = await this.axe(['describe-ui'], 120_000);
    for (
      let i = 0;
      r.code !== 0 && /remote automation session|not ready|booting/i.test(r.stderr) && i < 4;
      i++
    ) {
      await new Promise((res) => setTimeout(res, 5000));
      r = await this.axe(['describe-ui'], 120_000);
    }
    // A simulator can keep refusing the session for good (seen after Erase All Content and Settings, 2026-10-21): it is
    // restarted once — shut down, booted, waited for — and asked again.
    if (r.code !== 0 && /remote automation session/i.test(r.stderr)) {
      closeAxed(this.deviceId);
      await run('xcrun', ['simctl', 'shutdown', this.deviceId], { timeoutMs: 60_000 });
      await new Promise((res) => setTimeout(res, 3000));
      await run('xcrun', ['simctl', 'boot', this.deviceId], { timeoutMs: 120_000 });
      await run('xcrun', ['simctl', 'bootstatus', this.deviceId, '-b'], { timeoutMs: 240_000 });
      await new Promise((res) => setTimeout(res, 5000));
      this.timings.push({ op: 'restart (automation session refused)', ms: Date.now() - t });
      r = await this.axe(['describe-ui'], 120_000);
      for (
        let i = 0;
        r.code !== 0 && /remote automation session|not ready|booting/i.test(r.stderr) && i < 3;
        i++
      ) {
        await new Promise((res) => setTimeout(res, 5000));
        r = await this.axe(['describe-ui'], 120_000);
      }
    }
    if (r.code !== 0) throw new Error(`axe describe-ui failed: ${r.stderr.trim()}`);
    this.timings.push({ op: 'connect', ms: Date.now() - t });
    this.errors = new AppErrorWatch('ios', this.deviceId, this.opts.appId);
    this.log = await new ios.SimLog(this.deviceId, this.opts.appId).withAppProcess();
    this.log.start();
    await this.hw.prepare();
    await this.hw.noteCalendar();
  }

  /** Names the app's Application root can carry (loaded once; empty = unknown, every tree is taken as the app's). */
  private appNames?: string[];
  /** When the app was last launched: right after a launch the tree can still be the previous app's (SpringBoard animates for ~1 s). */
  private launchedAt = 0;
  private appPid?: number;
  private readonly otherPids = new Set<number>();
  private wokeAt = 0;

  private async describe() {
    let r = await this.axe(['describe-ui']);
    // The simulator drops the accessibility session now and then mid-run ("could not restore accessibility automation",
    // 5 runs in bench qalab-1026, most around a password field): it comes back within seconds. AXe's own recovery (a
    // testmanagerd restart it gives 3 s) reports "timed out while restoring accessibility automation" on a busy Mac —
    // the pattern missed "restoring", and the run ended there (gate-1028b-again flutter-ios-choices, engine_failure).
    for (
      let i = 0;
      r.code !== 0 &&
      /restor(e|ing) accessibility automation|remote automation session/i.test(r.stderr) &&
      i < 3;
      i++
    ) {
      await new Promise((res) => setTimeout(res, 3000));
      r = await this.axe(['describe-ui']);
    }
    if (r.code !== 0) throw new Error(`axe describe-ui failed: ${r.stderr.trim()}`);
    const raw = JSON.parse(r.stdout) as AxeElement | AxeElement[];
    this.lastRaw = raw;
    // The orientation off the screen itself (the Application root's frame), before the tree is mapped against it.
    {
      const f = (
        (Array.isArray(raw) ? raw[0] : raw) as
          { frame?: { width?: number; height?: number } } | undefined
      )?.frame;
      if (f?.width && f?.height) this.hw.syncShape(f.width, f.height, this.opts.viewport);
    }
    const mapped = mapAxe(raw, this.vp);
    // The Application root carries the name iOS shows, which is the LOCALIZED display name: Settings launched with
    // -AppleLanguages (fr) reads "Réglages" while simctl appinfo says "Settings" (probe 2026-10-28). A root whose name is
    // not a known one but whose process is the app's is the app: its name is learnt.
    const top = (Array.isArray(raw) ? raw[0] : raw) as { pid?: number; type?: string } | undefined,
      name = mapped.root.name;
    if (
      top?.type === 'Application' &&
      top.pid != null &&
      name &&
      this.appNames?.length &&
      !this.appNames.includes(name) &&
      !this.otherPids.has(top.pid)
    ) {
      if (this.appPid !== top.pid)
        this.appPid = (await ios.appState(this.deviceId, this.opts.appId).catch(() => null))?.pid;
      if (this.appPid === top.pid) {
        this.appNames.push(name);
        this.timings.push({ op: `app shows as "${name}" (its process): name learnt`, ms: 0 });
      } else this.otherPids.add(top.pid); // (SpringBoard, Settings…: not asked again)
    }
    return mapped;
  }
  private lastRaw: AxeElement | AxeElement[] | null = null;
  /** Where each value-less slider's thumb was left by the last slide (key: name or id @ y). */
  private slidTo = new Map<string, number>();

  /** The deepest element AXe finds at a point (any process), with its subtree. */
  /** Whether the element at a point belongs to another process than the app (a remote view over it), an app helper
   *  (WebKit, an app extension) counting as the app. */
  private async remoteAt(x: number, y: number): Promise<boolean> {
    const app = (Array.isArray(this.lastRaw) ? this.lastRaw[0] : this.lastRaw) as {
      pid?: number;
      type?: string;
    } | null;
    if (app?.type !== 'Application' || app.pid == null) return false;
    const at = await this.pointElement(x, y).catch(() => null);
    if (at?.pid == null || at.pid === app.pid) return false;
    return !APP_HELPER_PROCESS.test(await processName(at.pid));
  }
  private async pointElement(
    x: number,
    y: number,
  ): Promise<(AxeElement & { pid?: number }) | null> {
    const r = await this.axe(
      ['describe-ui', '--point', `${Math.round(x)},${Math.round(y)}`],
      15_000,
    ).catch(() => null);
    if (!r || r.code !== 0) return null;
    try {
      const j = JSON.parse(r.stdout) as AxeElement | AxeElement[];
      const e = Array.isArray(j) ? j[0] : j;
      return e?.frame ? e : null;
    } catch {
      return null;
    }
  }
  /** A remote sheet's elements, read at a grid of points (8 at a time): those of its process, each once. Tapped at their
   *  bounds (synthetic: AXe's selectors search the app's process only). */
  private async readSheet(pid: number): Promise<UiNode[]> {
    const pts: Array<[number, number]> = [];
    for (let y = 28; y < this.vp.h - 20; y += 42)
      for (const fx of [0.1, 0.5, 0.9]) pts.push([this.vp.w * fx, y]);
    const hits: Array<{ pt: [number, number]; e: AxeElement }> = [];
    for (let i = 0; i < pts.length; i += 8) {
      const batch = pts.slice(i, i + 8),
        got = await Promise.all(batch.map(([x, y]) => this.pointElement(x, y)));
      got.forEach((e, j) => {
        if (e && (e as { pid?: number }).pid === pid && e.frame) hits.push({ pt: batch[j]!, e });
      });
    }
    // The sheet reports frames in its own window (a sheet's window starts below the status bar): the offset is where
    // every probed point falls inside the element found there.
    const offset = (axis: 'x' | 'y') => {
      let lo = -Infinity,
        hi = Infinity;
      for (const { pt, e } of hits) {
        const p = axis === 'x' ? pt[0] : pt[1],
          a = axis === 'x' ? e.frame!.x : e.frame!.y,
          len = axis === 'x' ? e.frame!.width : e.frame!.height;
        lo = Math.max(lo, p - a - len);
        hi = Math.min(hi, p - a);
      }
      return Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi ? Math.round((lo + hi) / 2) : 0;
    };
    const dx = offset('x'),
      dy = offset('y');
    const shift = (n: UiNode): UiNode => ({
      ...n,
      bounds: { ...n.bounds, x: n.bounds.x + dx, y: n.bounds.y + dy },
      children: n.children?.map(shift),
    });
    const found = hits.map((h) => h.e);
    const seen = new Set<string>(),
      out: UiNode[] = [];
    let k = 0;
    const add = (n: UiNode) => {
      const key = [
        n.role,
        n.name ?? '',
        n.id ?? '',
        n.value ?? '',
        Math.round(n.bounds.x),
        Math.round(n.bounds.y),
        Math.round(n.bounds.w),
        Math.round(n.bounds.h),
      ].join('|');
      if (!seen.has(key) && (n.name || n.value || n.id || n.role !== 'other')) {
        seen.add(key);
        out.push({
          ...n,
          ref: `rs${k++}`,
          children: undefined,
          attrs: { ...(n.attrs ?? {}), synthetic: true },
        });
      }
      n.children?.forEach(add);
    };
    for (const e of found) add(shift(mapAxe(e, this.vp).root));
    return out.sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x);
  }

  /** A system prompt over the app (Face ID, a passcode sheet): AXe then describes SpringBoard — the app switcher with
   *  the app's card — although the app is still on screen behind the prompt. Told apart from a real app switcher by
   *  what is under a point beside the card's centre: SpringBoard's own process in a switcher, another process (the app
   *  or the prompt) when the app is behind a prompt. */
  private async promptOverApp(root: UiNode): Promise<boolean> {
    const all: UiNode[] = [];
    const walk = (n: UiNode) => {
      all.push(n);
      n.children?.forEach(walk);
    };
    walk(root);
    if (
      !all.some((n) => n.id?.startsWith('SBSwitcherWindow')) ||
      !all.some((n) => n.id?.startsWith(`card:${this.opts.appId}`))
    )
      return false;
    if (all.some((n) => n.role === 'dialog' || n.role === 'alert')) return false; // a readable alert (permission prompts) stays as it is
    const pidOf = (e: AxeElement | undefined) => (e as { pid?: number } | undefined)?.pid;
    let sb: number | undefined;
    const find = (e: AxeElement) => {
      if ((e.AXUniqueId ?? '').startsWith('SBSwitcherWindow')) sb = pidOf(e);
      e.children?.forEach(find);
    };
    (Array.isArray(this.lastRaw) ? this.lastRaw : this.lastRaw ? [this.lastRaw] : []).forEach(find);
    if (sb == null) return false;
    const r = await this.axe([
      'describe-ui',
      '--point',
      `${Math.round(this.vp.w * 0.08)},${Math.round(this.vp.h * 0.3)}`,
    ]);
    if (r.code !== 0) return false;
    try {
      const j = JSON.parse(r.stdout) as AxeElement | AxeElement[];
      const pid = pidOf(Array.isArray(j) ? j[0] : j);
      return pid != null && pid !== sb;
    } catch {
      return false;
    }
  }

  /** Whether a tree belongs to the app under test (a tree without an Application root, or an app without known names, counts as the app). */
  private isApp(root: UiNode): boolean {
    if (root.attrs?.type !== 'Application' || !root.name || !this.appNames?.length) return true;
    return this.appNames.includes(root.name);
  }

  async observe(): Promise<Observation> {
    const t = Date.now();
    if (!this.appNames)
      this.appNames = await ios.bundleNames(this.deviceId, this.opts.appId).catch(() => []);
    const bannerRead = this.hw.banner().catch(() => null); // alongside the tree (SpringBoard's banner, read at its point)
    const centreRead = this.pointElement(this.vp.w / 2, this.vp.h * 0.45); // a system sheet from another process (below)
    const lowRead = this.pointElement(this.vp.w / 2, this.vp.h * 0.935).catch(() => null); // a half-height sheet (below)
    let mapped = await this.describe();
    // An empty tree (the Application node alone) with WebDriverAgent running: an earlier run's WDA session can leave
    // the simulator's accessibility empty; a new session brings it back. Tried at most once a minute.
    if (mapped.count <= 1 && wdaBuilt() && Date.now() - this.wokeAt > 60_000) {
      this.wokeAt = Date.now();
      const w = wdaFor(this.deviceId);
      if (await w.isRunning()) {
        await w.wake().catch(() => undefined);
        mapped = await this.describe();
        console.log(
          `${new Date().toISOString()} accessibility tree empty: WebDriverAgent session renewed → ${mapped.count} elements`,
        );
      }
    }
    // Just after a launch, AXe may still describe the app that was in front (a previous run's app on a reused simulator):
    // wait for the app's own tree instead of handing the brain another app's screen.
    while (!this.isApp(mapped.root) && Date.now() - this.launchedAt < 12_000) {
      await new Promise((res) => setTimeout(res, 500));
      mapped = await this.describe();
    }
    // A notification banner over the screen is SpringBoard's, not in the app's tree: read at its point and listed as
    // its own element, so the controller can see it arrive and tap it while it shows.
    const banner = await bannerRead;
    // A system sheet hosted by another process over the app (EventKit's new-event sheet, share / mail / contact
    // pickers): AXe's tree is the app's, so the sheet is missing although it covers the screen. It is read point by
    // point and listed instead of the app elements it hides.
    const centre = await centreRead;
    const appPid = (Array.isArray(this.lastRaw) ? this.lastRaw[0] : this.lastRaw) as {
      pid?: number;
      type?: string;
    } | null;
    let outside: string | undefined;
    // A different process at the centre is a system sheet (EventKit's new-event sheet, share / mail / contact pickers) —
    // unless it is one of the app's own helpers. Web content inside the app (WKWebView: Wikipedia's article) is rendered
    // by WebKit's content process, which answers point reads on that area with its own pid; that read as a sheet from
    // 2026-10-18 on and put the controller on screenshot-only grid taps for the rest of the screen, where the 3–4 s
    // "Add to a reading list?" prompt was missed every time (41 of 88 observations in one run, verify v4). The process
    // name settles it: a WebKit / app-extension helper is the app; anything else over the app is a sheet.
    let foreign = !!(
      centre &&
      appPid?.type === 'Application' &&
      appPid.pid != null &&
      centre.pid != null &&
      centre.pid !== appPid.pid &&
      this.isApp(mapped.root)
    );
    let sheetPid = centre?.pid;
    if (foreign) {
      const who = await processName(centre!.pid!);
      const helper = APP_HELPER_PROCESS.test(who);
      foreign = !helper;
      this.timings.push({
        op: `sheet check: centre pid ${centre!.pid} (${who || '?'}) vs app ${appPid!.pid} → ${helper ? 'an app helper (the app)' : 'system sheet'}`,
        ms: 0,
      });
      // WebKit's content process also renders another process's web view: an in-app browser (SFSafariViewController,
      // expo-web-browser) is SafariViewService over the app, and its page answers the centre read as WebContent — the
      // app's own helper by name (gate-1028b expo-ios-calendar-browser: the browser's Done was never listed; ~15 calls
      // on grid taps). Its bars are the service's own: read just below the top and just above the bottom
      // (ios-safari-vc-probe: Address / Share answered by SafariViewService; the app's own web view answers its pid).
      if (helper && /WebKit/i.test(who)) {
        for (const y of [this.vp.h * 0.09, this.vp.h * 0.935]) {
          const e =
            y > this.vp.h / 2
              ? await lowRead
              : await this.pointElement(this.vp.w / 2, y).catch(() => null);
          if (e?.pid == null || e.pid === appPid!.pid) continue;
          const svc = await processName(e.pid);
          if (!/(Service|UIService|ViewService)$/i.test(svc)) continue;
          foreign = true;
          sheetPid = e.pid;
          this.timings.push({
            op: `sheet check: point ${Math.round(y)} pid ${e.pid} (${svc}) over web content → system sheet`,
            ms: 0,
          });
          break;
        }
      }
    }
    // A half-height system sheet (the share sheet: SharingUIService) starts below the centre, which still reads the app:
    // the point near the bottom tells (ios-bottom-point-probe: share sheet → SharingUIService at 0.75 h and 0.935 h; the
    // keyboard and the app's own tab bar answer the app's pid). Only a view service counts, as above.
    if (
      !foreign &&
      appPid?.type === 'Application' &&
      appPid.pid != null &&
      this.isApp(mapped.root)
    ) {
      const low = await lowRead;
      if (low?.pid != null && low.pid !== appPid.pid) {
        const svc = await processName(low.pid);
        if (/(Service|UIService|ViewService)$/i.test(svc)) {
          foreign = true;
          sheetPid = low.pid;
          this.timings.push({
            op: `sheet check: low point pid ${low.pid} (${svc}) vs app ${appPid.pid} → system sheet`,
            ms: 0,
          });
        }
      }
    }
    if (foreign && sheetPid != null) {
      outside =
        'a system sheet over the app (shown by iOS in another process, e.g. a new calendar event, share or mail sheet)';
      // Through XCTest only for a view service drawn over the app (com.apple.DocumentManager.Service, ContactsUI's
      // …ViewService): when another APP is in front (Settings opened over the app) AXe's tree may still be the app's — the
      // centre is then a whole app, and its screen must not be swapped for the app's (verify-1028f: Settings rows hidden,
      // recipes failed "not on Settings").
      const viewService = /(Service|UIService|ViewService)$/i.test(
        await processName(sheetPid).catch(() => ''),
      );
      const sheet =
        OUTSIDE_MODE === 'tree'
          ? await this.readSheet(sheetPid).catch(() => [] as UiNode[])
          : viewService && wdaBuilt()
            ? await this.xctestSheet(mapped.root).catch((e: Error) => {
                this.timings.push({
                  op: `sheet read through XCTest failed: ${e.message.slice(0, 100)}`,
                  ms: 0,
                });
                return [] as UiNode[];
              })
            : [];
      if (sheet.length) {
        // A view service's elements come in the sheet's own coordinates, through XCTest and AXe's point reads alike: the
        // half-height share sheet's Reminders cell at y 107 while the screen shows it at ~600 (ios-sheet-frames-probe;
        // gate-1028b-again: grid taps on the app's back button at y 84 were taken for Reminders, six times). Each point
        // read of the sheet bounds the shift (the point lies inside the element it hit); the frames move by it.
        const reads = await Promise.all([
          lowRead,
          ...[0.75, 0.6].map((f) =>
            this.pointElement(this.vp.w / 2, this.vp.h * f).catch(() => null),
          ),
        ]);
        const pts = [this.vp.h * 0.935, this.vp.h * 0.75, this.vp.h * 0.6];
        let lo = -Infinity,
          hi = Infinity;
        reads.forEach((e, i) => {
          if (e?.pid !== sheetPid || !e.frame) return;
          lo = Math.max(lo, pts[i]! - e.frame.y - e.frame.height);
          hi = Math.min(hi, pts[i]! - e.frame.y);
        });
        // The sheet's own origin is its top edge on the screen: found inside that range by point reads (sheet below it,
        // the app above), to 2 pt.
        let dy = 0;
        if (lo <= hi && Number.isFinite(lo) && !(lo <= 0 && hi >= 0)) {
          let a = Math.max(lo, 0),
            b = hi;
          while (b - a > 2) {
            const m = (a + b) / 2,
              e = await this.pointElement(this.vp.w / 2, m).catch(() => null);
            if (e?.pid === sheetPid) b = m;
            else a = m;
          }
          dy = Math.round(b);
        }
        if (dy) {
          const move = (n: UiNode): void => {
            n.bounds = { ...n.bounds, y: n.bounds.y + dy };
            n.children?.forEach(move);
          };
          sheet.forEach(move);
          this.timings.push({
            op: `sheet frames are the sheet's own: moved down ${dy} pt (point reads: ${Math.round(lo)}–${Math.round(hi)})`,
            ms: 0,
          });
        }
        const top = Math.min(...sheet.map((n) => n.bounds.y), ...(dy > 0 ? [dy] : [])); // (the sheet's own origin is its top edge)
        // The app's elements wholly above the sheet stay listed (a readout above a half-height share sheet); a container
        // reaching under the sheet gives way to its children above it.
        const keepAbove = (n: UiNode): UiNode[] =>
          n.bounds.y + n.bounds.h <= top ? [n] : (n.children ?? []).flatMap(keepAbove);
        const above = (mapped.root.children ?? []).flatMap(keepAbove);
        mapped = {
          ...mapped,
          root: {
            ...mapped.root,
            children: [
              ...above,
              {
                ref: 'rsheet',
                role: 'dialog',
                name: 'System sheet over the app (shown by iOS for the app, e.g. a new calendar event): its controls are listed below; the app behind it is hidden',
                id: 'qa-system-sheet',
                state: { enabled: true },
                bounds: { x: 0, y: top, w: this.vp.w, h: this.vp.h - top },
                attrs: { synthetic: true },
                children: sheet,
              },
            ],
          },
        };
      }
    }
    // The app behind a system prompt: list the prompt, not a switcher card the controller would tap (cancelling it).
    let prompt = false;
    if (await this.promptOverApp(mapped.root).catch(() => false)) {
      prompt = true;
      outside = 'a system prompt over the app (e.g. Face ID)';
      mapped = {
        ...mapped,
        root: {
          ref: 'root',
          role: 'other',
          state: { enabled: true },
          bounds: { x: 0, y: 0, w: this.vp.w, h: this.vp.h },
          children: [
            {
              ref: 'rprompt',
              role: 'alert',
              name: 'System prompt over the app (e.g. Face ID): the app is behind it. Answer it with the device action it asks for (biometric match or fail); the screenshot shows it. Its contents are not readable here.',
              id: 'qa-system-prompt',
              state: { enabled: true },
              bounds: { x: 0, y: 0, w: this.vp.w, h: this.vp.h },
              attrs: { synthetic: true },
            },
          ],
        },
      };
      // (7cba216a listed the prompt's controls through XCTest here, for the iOS 27 Contacts access sheet; on the iPad 18
      // that read returned the Home Screen's widgets, not the sheet, and the touches that followed on the sheet did
      // nothing 15 times where they had worked without it — v1103 permissions-notify. Reverted: the sheet is worked from
      // the screenshot, as before.)
    }
    if (!outside && !prompt) {
      const web = await this.webNodes(mapped.root, mapped.treeHash).catch((e: Error) => {
        this.timings.push({ op: `web view read failed: ${e.message.slice(0, 120)}`, ms: 0 });
        return null;
      });
      if (web)
        mapped = {
          ...mapped,
          treeHash: createHash('sha1')
            .update(
              mapped.treeHash +
                (web.children ?? [])
                  .map((n) => `${n.role}|${n.name ?? ''}|${n.value ?? ''}|${n.bounds.y}`)
                  .join('\n'),
            )
            .digest('hex')
            .slice(0, 12),
          root: { ...mapped.root, children: [...(mapped.root.children ?? []), web] },
        };
    }
    if (banner)
      (mapped.root.children ??= []).unshift({
        ref: 'rbanner',
        role: 'button',
        name: `Notification banner: ${banner.text}`,
        id: 'qa-notification-banner',
        state: { enabled: true },
        bounds: banner.frame,
        attrs: { synthetic: true },
      });
    this.nodes.clear();
    const index = (n: UiNode) => {
      this.nodes.set(n.ref, n);
      n.children?.forEach(index);
    };
    index(mapped.root);
    this.coverSheet = [...this.nodes.values()].some((n) => n.id === 'SBCoverSheetWindow');
    this.systemScreen = !prompt && !this.isApp(mapped.root);
    if (!outside && !this.isApp(mapped.root))
      outside = this.coverSheet
        ? 'Notification Center'
        : 'a system screen (SpringBoard: an alert, a permission prompt, the home screen or the app switcher) or another app';
    this.outsideNow = !!outside;
    const obs: Observation = {
      screenKey: `${this.opts.appId}/#${mapped.treeHash}`,
      app: { id: this.opts.appId, foreground: prompt || this.isApp(mapped.root) },
      viewport: this.vp,
      keyboardVisible: mapped.keyboardVisible,
      tree: mapped.root,
      capturedAt: new Date().toISOString(),
      ...(outside ? { outside } : {}),
    };
    this.timings.push({ op: 'observe', ms: Date.now() - t });
    return obs;
  }

  /** A system sheet's elements as XCTest sees them (WebDriverAgent's page source includes the remote view another process
   *  draws over the app; AXe's tree is the app's process only): those the app's own tree does not list. Measured on the
   *  Files picker 2026-10-28: its items are cells with labels ("qa-form, pdf,
   *  12:14 pm, 10 KB") and frames, and XCTest's tap on the cell picks the file — where grid guesses at the screenshot
   *  landed on the name or the date, which do nothing (verify-1028c/d). Tapped by type and label (see tap). */
  private async xctestSheet(app: UiNode): Promise<UiNode[]> {
    const t = Date.now();
    const els = await wdaFor(this.deviceId).screenElements(this.vp);
    const known: UiNode[] = [];
    const walk = (n: UiNode) => {
      known.push(n);
      n.children?.forEach(walk);
    };
    walk(app);
    const isKnown = (e: SheetElement) =>
      known.some(
        (n) =>
          (n.name ?? '') === e.label &&
          Math.abs(n.bounds.x - e.rect.x) <= 4 &&
          Math.abs(n.bounds.y - e.rect.y) <= 4,
      );
    const fresh = els.filter((e) => !isKnown(e));
    this.timings.push({
      op: `sheet read through XCTest: ${fresh.length} of ${els.length} element(s) not in the app's tree`,
      ms: Date.now() - t,
    });
    const role = (ty: string): UiNode['role'] =>
      (
        ({
          Button: 'button',
          MenuItem: 'button',
          Link: 'link',
          TextField: 'textfield',
          SearchField: 'textfield',
          TextView: 'textfield',
          SecureTextField: 'securefield',
          Switch: 'switch',
          CheckBox: 'checkbox',
          RadioButton: 'radio',
          Slider: 'slider',
          Tab: 'tab',
          SegmentedControl: 'tab',
          Cell: 'cell',
          DatePicker: 'picker',
          PickerWheel: 'picker',
          StaticText: 'text',
        }) as Record<string, UiNode['role']>
      )[ty] ?? 'other';
    return fresh.map((e, i) => ({
      ref: `rs${i + 1}`,
      role: role(e.type),
      ...(e.label ? { name: e.label } : {}),
      ...(e.value && e.value !== e.label ? { value: e.value } : {}),
      state: { enabled: e.enabled },
      bounds: e.rect,
      attrs: { synthetic: true, wdaType: e.type, ...(e.label ? { wdaLabel: e.label } : {}) },
    }));
  }
  /** WKWebView content (a page inside the app) is not in AXe's tree: only the web view's scroll bars show, over an area
   *  without elements. Then the page's elements are read through WebDriverAgent (XCUITest gets them from WebKit) and
   *  listed under one "web page" node, tapped where they are (synthetic). Null when there is no such area. */
  private async webNodes(root: UiNode, screen = ''): Promise<UiNode | null> {
    if (!wdaBuilt()) return null;
    const all: UiNode[] = [];
    const walk = (n: UiNode) => {
      all.push(n);
      n.children?.forEach(walk);
    };
    walk(root);
    const bars = all.filter((n) => scrollBarOf(n) === 'vertical');
    const empty = bars.some(
      (b) =>
        !all.some(
          (n) =>
            n !== root &&
            n.role !== 'slider' &&
            n.bounds.h < b.bounds.h * 0.9 &&
            n.bounds.y + n.bounds.h / 2 > b.bounds.y + 4 &&
            n.bounds.y + n.bounds.h / 2 < b.bounds.y + b.bounds.h - 4,
        ),
    );
    // A page WebDriverAgent cannot read either is not asked for again and again — but only on that screen and for a while:
    // a page still loading reads empty twice, and a run-long give-up hid the Web Lab page for the rest of the run
    // (verify-1028j expo-ios-calendar-browser: 2 reads of 0 just after "Open Web Lab", then none in 80 observations; the
    // tester grid-tapped and ran out of calls). Asked again when the app's screen changes or after 15 s.
    if (
      this.webMisses >= 2 &&
      (screen !== this.webMissScreen || Date.now() - this.webMissAt > 15_000)
    )
      this.webMisses = 0;
    if (!this.webSeen && (!empty || this.webMisses >= 2)) return null;
    const t = Date.now();
    const els = await wdaFor(this.deviceId).webContent();
    this.webSeen = els.length > 0;
    if (!els.length) {
      this.webMisses++;
      this.webMissAt = Date.now();
      this.webMissScreen = screen;
    }
    this.timings.push({
      op: `web view read through WebDriverAgent: ${els.length} element(s)`,
      ms: Date.now() - t,
    });
    if (!els.length) return null;
    const role = (e: WebElement): UiNode['role'] =>
      (
        ({
          Button: 'button',
          MenuItem: 'button',
          Link: 'link',
          TextField: 'textfield',
          SearchField: 'textfield',
          TextView: 'textfield',
          ComboBox: 'textfield',
          SecureTextField: 'securefield',
          Switch: 'switch',
          CheckBox: 'checkbox',
          RadioButton: 'radio',
          Slider: 'slider',
          Image: 'image',
          Tab: 'tab',
          Cell: 'cell',
          PopUpButton: 'picker',
          Picker: 'picker',
          PickerWheel: 'picker',
          DatePicker: 'picker',
          Stepper: 'other',
          StaticText: 'text',
        }) as Record<string, UiNode['role']>
      )[e.type] ?? 'other';
    const children: UiNode[] = els.map((e, i) => ({
      ref: `rw${i + 1}`,
      role: role(e),
      ...(e.label ? { name: e.label } : {}),
      ...(e.value && e.value !== e.label ? { value: e.value } : {}),
      state: { enabled: e.enabled },
      bounds: e.rect,
      attrs: { synthetic: true, web: true },
    }));
    return {
      ref: 'rweb',
      role: 'other',
      name: 'Web page inside the app (its elements read through WebKit)',
      state: { enabled: true },
      bounds: els[0]!.webView,
      attrs: { synthetic: true },
      children,
    };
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
  private tapArgs(n: UiNode): string[] {
    // A selector AXe resolves to the first match: only when it names this element alone (SpringBoard lists repeat ids such
    // as "ListCell"; a tap on the wrong one opened a notification's swipe actions instead of the notification).
    const fp = this.fieldPoint(n);
    if (fp) return ['tap', '-x', String(fp.x), '-y', String(fp.y)];
    if ((this.opts.tapMode ?? 'selector') === 'selector' && !n.attrs?.synthetic) {
      const count = (k: 'id' | 'name', v: string) => {
        let c = 0;
        for (const x of this.nodes.values()) if (x[k] === v) c++;
        return c;
      };
      if (n.id && count('id', n.id) === 1) return ['tap', '--id', n.id];
      if (n.name && count('name', n.name) === 1) return ['tap', '--label', n.name];
    }
    const c = this.centre(n);
    return ['tap', '-x', String(c.x), '-y', String(c.y)];
  }
  /** A field node that also holds other controls (Flutter merges a card's label, input and button into it): its centre
   *  may be the gap above the button, so it is tapped in its largest band free of them (see geometry.freeBand). */
  private fieldPoint(n: UiNode): { x: number; y: number } | null {
    if (n.role !== 'textfield' && n.role !== 'securefield') return null;
    const y = freeBand(n, [...this.nodes.values()]);
    return y == null ? null : { x: Math.round(n.bounds.x + n.bounds.w / 2), y };
  }

  async act(action: Action): Promise<ActionReceipt> {
    const startedAt = new Date().toISOString();
    const t = Date.now();
    let applied = false;
    let error: string | undefined;
    let fact: string | undefined;
    const ok = async (args: string[], timeoutMs?: number) => {
      const r = await this.axe(args, timeoutMs);
      if (r.code !== 0)
        throw new Error(`axe ${args[0]}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    };
    // AXe's --id/--label lookup misses some elements it listed itself (long labels with curly quotes, banners): the
    // element the brain chose by ref is then tapped at its own observed bounds — never a guessed point.
    const tap = async (n: UiNode) => {
      // A system sheet's element read through XCTest: XCTest's own tap on it (see xctestSheet) — for a text, on the
      // smallest sheet control holding it (a Files picker item's name does nothing; its cell picks).
      if (typeof n.attrs?.wdaType === 'string' && n.role === 'text') {
        const c0 = this.centre(n),
          box = [...this.nodes.values()]
            .filter(
              (k) =>
                typeof k.attrs?.wdaType === 'string' &&
                k.role !== 'text' &&
                c0.x >= k.bounds.x &&
                c0.x <= k.bounds.x + k.bounds.w &&
                c0.y >= k.bounds.y &&
                c0.y <= k.bounds.y + k.bounds.h,
            )
            .sort((p, q) => p.bounds.w * p.bounds.h - q.bounds.w * q.bounds.h)[0];
        if (box) n = box;
      }
      if (
        typeof n.attrs?.wdaType === 'string' &&
        typeof n.attrs.wdaLabel === 'string' &&
        n.role !== 'text' &&
        wdaBuilt()
      ) {
        if (
          await wdaFor(this.deviceId)
            .pressTyped(n.attrs.wdaType, n.attrs.wdaLabel)
            .catch(() => false)
        ) {
          await new Promise((r) => setTimeout(r, 1200));
          return;
        }
        this.timings.push({
          op: `XCTest found no ${n.attrs.wdaType} "${n.attrs.wdaLabel}": touch at its centre`,
          ms: 0,
        });
      }
      // The banner moves and leaves within seconds: tapped where it is now, or a clear error when it has gone.
      if (n.id === 'qa-notification-banner') {
        const b = await this.hw.banner();
        if (!b)
          throw new Error(
            'the notification banner had already gone (iOS shows it about 5 s); to open the notification, use device tapNotification with part of its text: it opens it from Notification Center',
          );
        await ok([
          'tap',
          '-x',
          String(Math.round(b.frame.x + b.frame.w / 2)),
          '-y',
          String(Math.round(b.frame.y + b.frame.h / 2)),
        ]);
        return;
      }
      // Answering a system prompt (permission, alert): the app reacts once it is gone — often by presenting a sheet —
      // so the next screen is read after it has had time to (a controller seeing the old screen taps again).
      // An element with a label or id of its own is pressed by it, so AXe finds it where it is at that moment: a touch at
      // its observed centre reached the Watch icon behind the Home Screen's Edit menu (canary 2026-10-22).
      if (this.systemScreen) {
        const sel = this.tapArgs(n);
        if (
          sel[1] !== '-x' &&
          /^(button|menuitem|link)$/.test(n.role ?? '') &&
          !(n.children ?? []).some((c) => c.role === 'switch')
        ) {
          // (a switch row keeps the held touch: see tapAt)
          // SpringBoard's menus are remote views: AXe at times cannot see them for a moment (the Home Screen's "Add Widget"
          // was missing at 3 of 4 presses, canary 2026-10-22) and a touch at the element's place then reaches the icon
          // behind it — so the press is tried again before it falls back to a touch.
          let r = await this.axe(sel),
            tries = 1;
          const t0 = Date.now();
          while (tries < 2 && /No accessibility element matched/i.test(r.stdout + r.stderr)) {
            await new Promise((res) => setTimeout(res, 500));
            r = await this.axe(sel);
            tries++;
          }
          const missed = /No accessibility element matched/i.test(r.stdout + r.stderr);
          // (diagnostic, 2026-10-22: does the tree AXe fetches now still list it? — the lookup and the listing may differ)
          const listed = missed
            ? await this.axe(['describe-ui'])
                .then((d) => {
                  if (d.code !== 0) return null;
                  const key = sel[1] === '--id' ? 'AXUniqueId' : 'AXLabel';
                  const hits: string[] = [];
                  const walk = (x: unknown) => {
                    if (Array.isArray(x)) x.forEach(walk);
                    else if (x && typeof x === 'object') {
                      const e = x as Record<string, unknown>;
                      if (e[key] === sel[2]) hits.push(`${e.type} ${JSON.stringify(e.frame)}`);
                      walk(e.children);
                    }
                  };
                  walk(JSON.parse(d.stdout));
                  return hits.length ? hits.join('; ') : false;
                })
                .catch(() => null)
            : null;
          this.timings.push({
            op: `system press ${sel.slice(1).join(' ')} (${tries}x): ${r.code} ${(r.stdout + r.stderr).replace(/\s+/g, ' ').trim().slice(0, 100)}${missed ? ` · listed now: ${listed}` : ''}`,
            ms: Date.now() - t0,
          });
          // XCTest's own lookup as the second route, before a touch that may reach what is behind the element.
          if (missed && wdaBuilt()) {
            const t1 = Date.now();
            const hit = await wdaFor(this.deviceId)
              .pressElement(sel[1] === '--id' ? { id: sel[2] } : { label: sel[2] })
              .catch((e: Error) => `error ${e.message.slice(0, 80)}`);
            this.timings.push({ op: `system press via XCTest: ${hit}`, ms: Date.now() - t1 });
            if (hit === true) {
              await new Promise((res) => setTimeout(res, 2000));
              return;
            }
          }
          // Listed a moment ago, gone from a fresh tree: the screen moved on (SpringBoard's edit mode and menus close by
          // themselves within a minute of opening — 15–60 s measured) — said so, rather than a touch at the old place that would land on
          // whatever is there now (the Watch icon behind the Edit menu's "Add Widget", canary 2026-10-22).
          if (missed && listed === false)
            throw new Error(
              `${n.role} ${JSON.stringify(n.name ?? '')} is no longer on the screen: it changed since the last observation (SpringBoard's edit mode and its menus end by themselves within a minute; a sheet may have closed) — observe again and redo the steps quickly, e.g. tapText "Edit > Add Widget" in one turn`,
            );
          if (r.code === 0 && !/No accessibility element matched/i.test(r.stdout + r.stderr)) {
            await new Promise((res) => setTimeout(res, 2000));
            return;
          }
        }
        const c = this.centre(n);
        this.timings.push({
          op: `system touch ${c.x},${c.y} (${n.role} ${JSON.stringify(n.name ?? '')})`,
          ms: 0,
        });
        await ok([
          'touch',
          '-x',
          String(c.x),
          '-y',
          String(c.y),
          '--down',
          '--up',
          '--delay',
          '0.12',
        ]);
        await new Promise((r) => setTimeout(r, 2000));
        return;
      }
      const args = this.tapArgs(n);
      if (args[1] === '-x') {
        await ok(args);
        return;
      }
      const r = await this.axe(args);
      if (r.code === 0 && !/No accessibility element matched/i.test(r.stdout + r.stderr)) return;
      const c = this.centre(n);
      if (this.outsideNow && wdaBuilt()) {
        await wdaFor(this.deviceId).perform([{ start: c, moves: [], holdMs: 80 }]);
        return;
      }
      await ok(['tap', '-x', String(c.x), '-y', String(c.y)]);
    };
    try {
      switch (action.kind) {
        case 'tapAt': {
          const p = pointOf({ x: action.x, y: action.y }, this.vp, (r) => this.node(r)),
            x = String(Math.round(p.x)),
            y = String(Math.round(p.y));
          // Outside the app a tap is held like a finger's (0.12 s): an instant synthesized tap does not flip a switch in
          // Settings (the app under test takes either).
          // Outside the app, WebDriverAgent's touch when it is there: SpringBoard's remote views (the widget gallery, the Home
          // Screen edit menu, Control Center's controls gallery, an App Intent result) ignore AXe's (mapper, 2026-10-21).
          // A labelled menu item or button under the point (the Home Screen's Edit menu, a context menu) is pressed through
          // accessibility like a tap by ref: a touch at its position went through the menu to the app icon behind it
          // (canary 2026-10-22: "Add Widget" opened Reminders).
          if (
            this.outsideNow &&
            this.systemScreen &&
            !action.long &&
            !tapVariant(action) &&
            !action.double &&
            action.taps !== 2
          ) {
            // What is on top at the point: the tree lists later layers last (the Edit menu's "Add Widget" after the Watch
            // icon under it; a sheet's search field after the Home Screen's icons). Only that topmost element is pressed
            // through accessibility, and only when it is a labelled control the tree has once; anything else gets the touch.
            const containing = [...this.nodes.values()].filter(
              (n) =>
                n.bounds.w > 0 &&
                n.bounds.w < this.vp.w * 0.9 &&
                n.bounds.h < this.vp.h * 0.3 &&
                p.x >= n.bounds.x &&
                p.x <= n.bounds.x + n.bounds.w &&
                p.y >= n.bounds.y &&
                p.y <= n.bounds.y + n.bounds.h,
            );
            const named = (l: string) =>
              [...this.nodes.values()].filter((x) => (x.name ?? '').trim() === l).length;
            const within = (a: UiNode, b: UiNode): boolean =>
              a === b || (a.children ?? []).some((c) => within(c, b));
            const pressable = (n: UiNode) =>
              /^(button|menuitem|link)$/.test(n.role ?? '') &&
              !(n.children ?? []).some((c) => c.role === 'switch') &&
              !!(n.name ?? '').trim() &&
              this.tapArgs(n)[1] !== '-x' &&
              named((n.name ?? '').trim()) === 1;
            // (the topmost pressable one whose only cover is its own children — a label inside the menu row)
            let top: UiNode | undefined;
            for (let i = containing.length - 1; i >= 0 && !top; i--) {
              const n = containing[i]!;
              if (pressable(n) && containing.slice(i + 1).every((m) => within(n, m))) top = n;
            }
            if (top) {
              await tap(top);
              break;
            }
          }
          // A point on a view another process draws over the app (the document picker's file grid, a share sheet) while the
          // screen reads as the app: AXe's touch does not reach it, WebDriverAgent's does — the Files picker took the
          // WebDriverAgent touch on a file at once and none of AXe's (probe 2026-10-27; the bench lost two tests to it).
          const remote = !this.outsideNow && wdaBuilt() && (await this.remoteAt(p.x, p.y));
          if (
            (this.outsideNow || remote) &&
            wdaBuilt() &&
            !tapVariant(action) &&
            !action.double &&
            action.taps !== 2
          ) {
            if (remote)
              this.timings.push({
                op: `tapAt ${x},${y}: another process draws there — WebDriverAgent touch`,
                ms: 0,
              });
            await wdaFor(this.deviceId).perform([
              { start: p, moves: [], holdMs: action.long ? 1000 : 80 },
            ]);
            if (this.systemScreen && !action.long) await new Promise((r) => setTimeout(r, 2000));
            break;
          }
          if (tapVariant(action)) await this.tapVariant(p, tapVariant(action)!);
          else if (action.double || action.taps === 2) await this.doubleTap(p);
          else
            await ok(
              action.long
                ? ['touch', '-x', x, '-y', y, '--down', '--up', '--delay', '0.8']
                : this.outsideNow
                  ? ['touch', '-x', x, '-y', y, '--down', '--up', '--delay', '0.12']
                  : ['tap', '-x', x, '-y', y],
            );
          if (this.systemScreen && !action.long) await new Promise((r) => setTimeout(r, 2000)); // answering a system prompt: see tap()
          break;
        }
        case 'tap': {
          const n = this.node(action.ref);
          const c = this.centre(n);
          // A switch (SwiftUI Toggle / UISwitch): AXe's synthesized tap flips it only ~3 times in 8, a touch with a short
          // hold 8 in 8 (probe 2026-10-23, GestureLab Controls). The accessibility element is often the whole Form row;
          // the switch sits at its trailing end, and a touch at the row's centre flips nothing (0 in 8).
          if (
            !this.outsideNow &&
            /^(switch|checkbox)$/.test(n.role ?? '') &&
            !tapVariant(action) &&
            !action.double &&
            action.taps !== 2 &&
            !action.long
          ) {
            // The switch itself when the row lists it (SwiftUI's Toggle row has the control as an unlabelled child: its own
            // frame, wherever the layout puts it — trailing is left in a right-to-left language); else the trailing end.
            const inner = (n.children ?? []).find(
              (k) =>
                (k.role === 'switch' || k.role === 'checkbox') &&
                k.bounds.w > 0 &&
                k.bounds.w < n.bounds.w * 0.5,
            );
            const p = inner
              ? this.centre(inner)
              : n.bounds.w > 80
                ? { x: Math.round(n.bounds.x + n.bounds.w - 26), y: c.y }
                : c;
            this.timings.push({
              op: `switch touch ${p.x},${p.y} (${n.role} ${JSON.stringify(n.name ?? '')})`,
              ms: 0,
            });
            await ok([
              'touch',
              '-x',
              String(p.x),
              '-y',
              String(p.y),
              '--down',
              '--up',
              '--delay',
              '0.12',
            ]);
            break;
          }
          // A system sheet's element read through XCTest is pressed by XCTest (a touch at a Files picker cell's centre lands
          // on its name, which does nothing; see xctestSheet).
          if (
            typeof n.attrs?.wdaType === 'string' &&
            !tapVariant(action) &&
            action.taps !== 2 &&
            !action.long
          ) {
            await tap(n);
            break;
          }
          // Outside the app: an element with a label or id is pressed through accessibility (menus take that, not always a
          // touch at their position); one without, or a hold, is touched with WebDriverAgent.
          // A system sheet over the app (the document picker, a share sheet: another process's view) is touched with
          // WebDriverAgent when its element was not read through XCTest; SpringBoard's own menus keep the accessibility press below.
          if (
            this.outsideNow &&
            wdaBuilt() &&
            !tapVariant(action) &&
            !action.double &&
            action.taps !== 2 &&
            (action.long || !this.systemScreen || this.tapArgs(n)[1] === '-x')
          ) {
            await wdaFor(this.deviceId).perform([
              { start: c, moves: [], holdMs: action.long ? 1000 : 80 },
            ]);
            if (this.systemScreen && !action.long) await new Promise((r) => setTimeout(r, 2000));
            break;
          }
          if (tapVariant(action)) await this.tapVariant(c, tapVariant(action)!);
          else if (action.double || action.taps === 2) await this.doubleTap(c);
          else if (action.long)
            await ok([
              'touch',
              '-x',
              String(c.x),
              '-y',
              String(c.y),
              '--down',
              '--up',
              '--delay',
              '0.8',
            ]);
          else await tap(n);
          break;
        }
        case 'typeFocused': {
          await ok(['type', action.text]);
          if (action.submit) await ok(['key', String(HID.enter)]);
          break;
        }
        case 'type': {
          const n = this.node(action.ref);
          await tap(n);
          await ok(['type', action.text]);
          // Read the field back (typed.ts): keys an app dropped are typed again, one at a time. The field is read where it
          // was tapped; when no field is there any more (the form slid when the keyboard came in) it is found again
          // among the screen's fields by its rank down the screen (sameField).
          const cx = n.bounds.x + n.bounds.w / 2,
            cy = n.bounds.y + n.bounds.h / 2;
          const isField = (t: string | undefined) => /TextField|SearchField|TextView/.test(t ?? '');
          const fieldsBefore = [...this.nodes.values()]
            .filter(
              (m) =>
                (m.role === 'textfield' || m.role === 'securefield') &&
                m.bounds.w > 0 &&
                m.bounds.h > 0,
            )
            .map((m) => ({ x: m.bounds.x, y: m.bounds.y }));
          let moved = false;
          const read = async (): Promise<string | null> => {
            await new Promise((r) => setTimeout(r, 350));
            const e = await this.pointElement(cx, cy).catch(() => null);
            if (e && isField(e.type)) return typeof e.AXValue === 'string' ? e.AXValue : null;
            const d = await this.axe(['describe-ui'], 15_000).catch(() => null);
            if (!d || d.code !== 0) return null;
            const found: Array<{ x: number; y: number; value: unknown }> = [];
            const walk = (x: unknown) => {
              if (Array.isArray(x)) x.forEach(walk);
              else if (x && typeof x === 'object') {
                const el = x as AxeElement;
                if (isField(el.type) && el.frame && el.frame.width > 0 && el.frame.height > 0)
                  found.push({ x: el.frame.x, y: el.frame.y, value: el.AXValue });
                walk(el.children);
              }
            };
            try {
              walk(JSON.parse(d.stdout));
            } catch {
              return null;
            }
            const f = sameField(fieldsBefore, { x: n.bounds.x, y: n.bounds.y }, found);
            if (!f) return null;
            moved = true;
            this.timings.push({
              op: `typed field found again ${Math.round(f.y - n.bounds.y)} pt ${f.y < n.bounds.y ? 'up' : 'down'} the screen`,
              ms: 0,
            });
            return typeof f.value === 'string' ? f.value : null;
          };
          const first = action.text ? await read() : null;
          if (first !== null && !typedLanded(action.text, first)) {
            // (a field that moved is still the focused one: tapping its old place would press whatever is there now)
            if (!moved) await tap(n);
            await ok([
              'key-sequence',
              '--keycodes',
              Array(Math.min(first.length + 5, 200))
                .fill(String(HID.backspace))
                .join(','),
              '--delay',
              '0.02',
            ]);
            for (const ch of [...action.text]) {
              await ok(['type', ch]);
              await new Promise((r) => setTimeout(r, 90));
            }
            const second = await read();
            const took = second === null || typedLanded(action.text, second);
            fact = action.secret
              ? took
                ? 'the field did not hold the typed credential the first time; it was cleared and typed again one key at a time'
                : 'the field still does not hold as many characters as were typed, after typing the credential twice'
              : took
                ? `the field first read "${first.slice(0, 60)}" after typing "${action.text.slice(0, 60)}"; it was cleared and typed again one key at a time`
                : `after typing "${action.text.slice(0, 60)}" twice (the second time one key at a time) the field reads "${(second ?? '').slice(0, 60)}"`;
          }
          if (action.submit) await ok(['key', String(HID.enter)]);
          break;
        }
        case 'clear': {
          const n = this.node(action.ref);
          await tap(n);
          const len = Math.min((n.value ?? '').length + 5, 200);
          await ok([
            'key-sequence',
            '--keycodes',
            Array(len).fill(String(HID.backspace)).join(','),
            '--delay',
            '0.02',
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
          // A vertical swipe on a short element (a list row) still travels like a person's swipe: at least a fifth of the
          // screen (35 % of a 50 pt row was a 35 pt nudge: pull-to-refresh never fired, gate-1028), inside the screen.
          // (two fifths since qf1101: a fifth did not pull a SwiftUI list far enough to refresh — 11 swipes on iPad 26, ~6 on
          //  iPhones — where a drag of 40 % did, every time)
          const vdy =
            !action.distance && (action.direction === 'up' || action.direction === 'down')
              ? Math.max(dy, this.vp.h * 0.2)
              : dy;
          const top = this.vp.h * 0.12,
            bottom = this.vp.h * 0.92,
            clampY = (y: number) => Math.min(bottom, Math.max(top, y));
          const [sx, sy, ex, ey] =
            action.direction === 'up'
              ? [cx, clampY(cy + vdy), cx, clampY(cy - vdy)]
              : action.direction === 'down'
                ? [cx, clampY(cy - vdy), cx, clampY(cy + vdy)]
                : action.direction === 'left'
                  ? [cx + dx, cy, cx - dx, cy]
                  : [cx - dx, cy, cx + dx, cy];
          // Outside the app (SpringBoard, Notification Center, a system sheet): system-level touches through WebDriverAgent —
          // AXe's synthesized swipes reach the app only.
          // Through XCTest (WebDriverAgent) wherever it is built: XCTest times the touches itself, so a swipe's reach and
          // whether it flings are the same every time; AXe stamps each touch when sent and ends every swipe with a still
          // touch "to avoid inertial scroll" (claude/gesture-root-cause-2026-11-02.md). Outside the app XCTest is the only
          // way (AXe's swipes reach the app only). AXe where WDA is not built or the XCTest swipe failed.
          if (wdaBuilt()) {
            const t0 = Date.now();
            const ok = await (
              this.outsideNow
                ? wdaFor(this.deviceId).perform.bind(wdaFor(this.deviceId))
                : wdaFor(this.deviceId).performQuick.bind(wdaFor(this.deviceId))
            )([
              {
                start: { x: sx, y: sy },
                moves: [{ x: ex, y: ey, ms: action.ms ?? (this.outsideNow ? 450 : 400) }],
                holdMs: 40,
              },
            ]).then(
              () => true,
              (e: Error) => {
                if (this.outsideNow) throw e;
                this.timings.push({
                  op: `swipe through XCTest failed: ${e.message.slice(0, 160)}`,
                  ms: Date.now() - t0,
                });
                return false;
              },
            );
            if (ok) break;
          }
          await ok([
            'swipe',
            '--start-x',
            String(Math.round(sx)),
            '--start-y',
            String(Math.round(sy)),
            '--end-x',
            String(Math.round(ex)),
            '--end-y',
            String(Math.round(ey)),
            ...(action.ms
              ? [
                  '--duration',
                  String(action.ms / 1000),
                  '--delta',
                  String(swipeDelta(sx, sy, ex, ey)),
                ]
              : swipeTiming(swipeDelta(sx, sy, ex, ey))),
          ]);
          break;
        }
        case 'slide': {
          // A SwiftUI / UIKit slider ignores taps on its track and often a synthesized drag too: set it through
          // accessibility (AXe's slider command) by its identifier or label; a drag from the thumb is the fallback.
          const n = this.node(action.ref),
            pct = String(Math.round(action.to * 100));
          // Where the slider is now, as the tree (what the brain sees) reports it: null when its value is not a position.
          const landed = async (): Promise<number | null> => {
            const m = await this.describe().catch(() => null);
            if (!m) return null;
            let hit: UiNode | undefined;
            const find = (x: UiNode) => {
              if (!hit && x.role === 'slider' && (n.id ? x.id === n.id : x.name === n.name))
                hit = x;
              x.children?.forEach(find);
            };
            find(m.root);
            return hit ? sliderFraction(hit) : null;
          };
          const close = (v: number | null | undefined) =>
            v != null && Math.abs(v - action.to) <= 0.015;
          // A scroll view's scroll bar ("Vertical scroll bar, 3 pages", WKWebView and UIScrollView indicators) is listed as
          // a slider but cannot be dragged: sliding it to 1 means "scroll to the end". The content is swiped instead until
          // the bar reads the asked position or stops moving (9 slides of a web page's bar moved nothing, bench gate-1027).
          const bar = scrollBarOf(n);
          if (bar) {
            const vertical = bar === 'vertical';
            let last = sliderFraction(n),
              still = 0;
            for (
              let i = 0;
              i < 14 && !(last != null && Math.abs(last - action.to) <= 0.04) && still < 2;
              i++
            ) {
              const fwd = last == null ? action.to >= 0.5 : action.to > last; // forward = towards the end of the content
              const b = n.bounds,
                cx = vertical ? Math.max(20, b.x - this.vp.w * 0.4) : b.x + b.w / 2,
                cy = vertical ? b.y + b.h / 2 : Math.max(20, b.y - this.vp.h * 0.2);
              const span = (vertical ? b.h : b.w) * 0.35;
              const from = vertical
                ? { x: cx, y: cy + (fwd ? span : -span) }
                : { x: cx + (fwd ? span : -span), y: cy };
              const to = vertical
                ? { x: cx, y: cy - (fwd ? span : -span) }
                : { x: cx - (fwd ? span : -span), y: cy };
              await this.dragPath(from, to, 0, 0.35);
              await new Promise((res) => setTimeout(res, 400));
              const m = await this.describe().catch(() => null);
              let hit: UiNode | undefined;
              const find = (x: UiNode) => {
                if (
                  !hit &&
                  x.role === 'slider' &&
                  x.name?.split(',')[0] === n.name?.split(',')[0] &&
                  Math.abs(x.bounds.x - n.bounds.x) < 4 &&
                  Math.abs(x.bounds.y - n.bounds.y) < 4
                )
                  hit = x;
                x.children?.forEach(find);
              };
              if (m) find(m.root);
              const now = hit ? sliderFraction(hit) : null;
              still = now != null && last != null && Math.abs(now - last) < 0.005 ? still + 1 : 0;
              last = now ?? last;
            }
            fact = `scrolled the content by swiping (a scroll bar is not dragged): the ${bar} scroll bar now reads ${last == null ? 'no position' : `${Math.round(last * 100)}%`}`;
            break;
          }
          // WebDriverAgent sets it in about a second (XCUITest's adjust), but lands off on stepped sliders (asked 0.2,
          // got 0.16 on Scrumdinger's 5–30 minutes); AXe's slider command (~20 s) is exact. Checked against the tree.
          if ((n.id || n.name) && wdaBuilt()) {
            const now = await wdaFor(this.deviceId)
              .setSlider(n.id ? { id: n.id } : { label: n.name }, action.to)
              .catch(() => undefined);
            const seen = now === undefined ? null : await landed();
            // (a slider whose element reports no position — React Native's — landed 3 points off, 77 for 80, and the
            // controller moved on: the fact says to read the value the app shows; subset-1029)
            if (seen != null ? close(seen) : now === null || close(now)) {
              if (seen == null)
                fact = `moved to ${pct}% of its track; the slider does not report its value, and XCTest's adjust can land a few points off — read the value the app shows now and slide again to correct it when it is not the one wanted`;
              break;
            }
          }
          const sel = n.id ? ['--id', n.id] : n.name ? ['--label', n.name] : null;
          const r = sel
            ? await this.axe(['slider', ...sel, '--element-type', 'Slider', '--value', pct])
            : null;
          if (
            r &&
            r.code === 0 &&
            !/No accessibility element matched|not found|error/i.test(r.stdout + r.stderr)
          ) {
            const seen = await landed();
            if (seen == null || Math.abs(seen - action.to) <= 0.03) break;
          }
          // A slider that shows no value (exposed as text) is grabbed where the last slide left its thumb: from the middle
          // the drag missed the thumb and nothing moved, 30 times over (bench qalab-1026, Expo iOS Volume).
          const key = `${n.id ?? n.name ?? ''}@${Math.round(n.bounds.y)}`;
          const from = slidePoint(n.bounds, sliderFraction(n) ?? this.slidTo.get(key) ?? 0.5),
            to = slidePoint(n.bounds, action.to);
          await this.dragPath(from, to, 0.15, SLIDE_MS / 1000);
          this.slidTo.set(key, action.to);
          break;
        }
        case 'drag': {
          const v = this.vp,
            node = (r: string) => this.node(r),
            a = dragStart(action, v, node),
            b = dragEnd(action, v, node);
          if (action.via?.length) {
            // a freehand stroke: one finger through every point (WebDriverAgent; AXe drags are straight)
            const pts = [a, ...action.via.map((p) => pointOf(p, v, node)), b],
              moves = pts.slice(1).map((p, i) => ({
                ...p,
                ms: Math.max(60, Math.hypot(p.x - pts[i]!.x, p.y - pts[i]!.y) * 3),
              }));
            await wdaFor(this.deviceId).perform([
              { start: a, moves, holdMs: action.hold ? 1000 : 60 },
            ]);
            break;
          }
          // Long-press-then-drag: XCUITest's press(forDuration:thenDragTo:) when WebDriverAgent is there; else AXe's drag
          // with its first move after 1 s (lifts SwiftUI / UIKit drag items, coarser motion).
          // A plain drag through XCTest wherever WebDriverAgent is built (touches timed by XCTest, not stamped when sent);
          // AXe's drag where it is not, or when the XCTest drag failed inside the app.
          if (!action.hold && wdaBuilt()) {
            const t0 = Date.now(),
              wd = wdaFor(this.deviceId);
            if (
              await (this.outsideNow ? wd.perform.bind(wd) : wd.performQuick.bind(wd))([
                { start: a, moves: [{ ...b, ms: 600 }], holdMs: 60 },
              ]).then(
                () => true,
                (e: Error) => {
                  if (this.outsideNow) throw e;
                  this.timings.push({
                    op: `drag through XCTest failed: ${e.message.slice(0, 160)}`,
                    ms: Date.now() - t0,
                  });
                  return false;
                },
              )
            )
              break;
          }
          if (action.hold && wdaBuilt()) await wdaFor(this.deviceId).pressDrag(a, b, 1.0);
          else await this.dragPath(a, b, action.hold ? 1.0 : 0.05, 0.6);
          break;
        }
        case 'pick':
          await wdaFor(this.deviceId).pickWheel(this.node(action.ref).bounds, action.value);
          break;
        case 'pinch': {
          const v = this.vp,
            c = action.at ? pointOf(action.at, v, (r) => this.node(r)) : { x: v.w / 2, y: v.h / 2 },
            area = action.at && 'ref' in action.at ? this.node(action.at.ref).bounds : undefined;
          // The zoom: two fingers from a known spread straight apart (or together) — SwiftUI's MagnifyGesture read exactly ×2.0
          // and ×0.5, UIKit's pinch ×1.9 and ×0.5, with no turn; XCTest's pinch(withScale: 2) read ×3.8 and turned the
          // photo 31° on SwiftUI, ×1.9 and −16° on UIKit (probe 2026-10-27, QA Lab Pinch & rotate).
          // The turn: two fingers that rest 250 ms, then turn on a 60 pt circle — SwiftUI 89°, UIKit 85° for 90°, closer than
          // XCTest's rotate (97° / 103°); without the rest SwiftUI's RotateGesture read 0°. XCTest's rotate is the fallback when the fingers cannot be sent.
          // The turn goes first: on QA Lab SwiftUI (magnify.simultaneously(with: rotate)) a pinch that does not turn leaves the
          // view taking no further gesture, so a turn after it never lands (reported as an app finding, 2026-10-28).
          const pn = action.at && 'ref' in action.at ? this.node(action.at.ref) : undefined,
            degrees = action.degrees ?? 0;
          if (degrees) {
            const r = Math.max(30, Math.min(60, (area ? Math.min(area.w, area.h) : v.w) / 3)),
              steps = 18;
            const pts = (base: number) =>
              Array.from({ length: steps + 1 }, (_, i) => {
                const a = ((base + (degrees * i) / steps) * Math.PI) / 180;
                return { x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) };
              });
            const finger = (p: Array<{ x: number; y: number }>) => ({
              start: p[0]!,
              moves: [{ ...p[0]!, ms: 250 }, ...p.slice(1).map((q) => ({ ...q, ms: 900 / steps }))],
              holdMs: 60,
            });
            const sent = await wdaFor(this.deviceId)
              .perform(turnBases(degrees, [180, 0]).map((b) => finger(pts(b))))
              .then(
                () => true,
                () => false,
              );
            if (!sent && pn && (pn.id || pn.name))
              await wdaFor(this.deviceId)
                .pinchElement(pn.id ? { id: pn.id } : { label: pn.name }, 1, degrees)
                .catch(() => false);
            if (Math.abs(action.zoom - 1) > 0.01) await new Promise((res) => setTimeout(res, 500));
          }
          if (Math.abs(action.zoom - 1) > 0.01) {
            // From the known spread (twoFingerPaths: on screen and inside the element), resting 250 ms, turning 5° and back
            // while they spread: a zoom whose fingers never turn left QA Lab's SwiftUI view (magnify.simultaneously(with:
            // rotate)) taking no later gesture at all; with the turn and back it read ×2.0, 0°, and a turn and a zoom-out
            // after it both worked —
            // as a hand's fingers do. UIKit then reads ×1.8 and −4° (×1.9, 0° before).
            // (the spread's radii from twoFingerPaths; the fingers on a diagonal — a pure zoom along it stuck the view too, and
            // with the turn a vertical pair still did, a diagonal one not)
            const [q] = twoFingerPaths(c, v, action.zoom, 0, area),
              rs0 = Math.hypot(q![0]!.x - c.x, q![0]!.y - c.y),
              rs1 = Math.hypot(q![q!.length - 1]!.x - c.x, q![q!.length - 1]!.y - c.y);
            const room =
              Math.min(
                area
                  ? Math.min(
                      c.x - area.x,
                      area.x + area.w - c.x,
                      c.y - area.y,
                      area.y + area.h - c.y,
                    )
                  : Infinity,
                c.x,
                v.w - c.x,
                c.y,
                v.h - c.y,
              ) /
                Math.SQRT1_2 -
              8;
            const fit = Math.min(1, room / Math.max(rs0, rs1)),
              r0 = rs0 * fit,
              r1 = rs1 * fit,
              T = (5 * Math.PI) / 180;
            const P = (ang: number, r: number) => ({
              x: c.x + r * Math.cos(ang),
              y: c.y + r * Math.sin(ang),
            });
            const finger = (a0: number) => ({
              start: P(a0, r0),
              holdMs: 60,
              moves: [
                { ...P(a0, r0), ms: 250 },
                ...[1, 2, 3, 4, 5, 6].map((i) => ({ ...P(a0 + (T * i) / 6, r0), ms: 50 })),
                ...Array.from({ length: 12 }, (_, i) => ({
                  ...P(a0 + T, r0 + ((r1 - r0) * (i + 1)) / 12),
                  ms: 50,
                })),
                ...[1, 2, 3, 4, 5, 6].map((i) => ({ ...P(a0 + T - (T * i) / 6, r1), ms: 50 })),
              ],
            });
            await wdaFor(this.deviceId).perform([
              finger((225 * Math.PI) / 180),
              finger((45 * Math.PI) / 180),
            ]);
          }
          break;
        }
        case 'edgeSwipe': {
          // Edges belong to the system (Notification Center from the top, home from the bottom): WebDriverAgent's touches
          // reach it; AXe's preset is the fallback without it (it reaches the app: back from the left edge).
          if (
            wdaBuilt() &&
            (this.outsideNow || action.edge === 'top' || action.edge === 'bottom')
          ) {
            const p = edgeSwipePoints(action.edge, this.vp),
              x1 = action.edge === 'top' ? this.vp.w * 0.25 : p.x1,
              y1 = action.edge === 'top' ? 3 : p.y1;
            await wdaFor(this.deviceId).perform([
              {
                start: { x: x1, y: y1 },
                moves: [
                  { x: x1 + (p.x2 - p.x1) * 0.2, y: y1 + (p.y2 - p.y1) * 0.2, ms: 400 },
                  { x: action.edge === 'top' ? x1 : p.x2, y: p.y2, ms: 1100 },
                ],
                holdMs: 60,
              },
            ]);
            break;
          }
          const preset = `swipe-from-${action.edge}-edge`;
          const r = await this.axe([
            'gesture',
            preset,
            '--screen-width',
            String(this.vp.w),
            '--screen-height',
            String(this.vp.h),
          ]);
          if (r.code !== 0) {
            const p = edgeSwipePoints(action.edge, this.vp);
            await ok([
              'swipe',
              '--start-x',
              String(Math.round(p.x1)),
              '--start-y',
              String(Math.round(p.y1)),
              '--end-x',
              String(Math.round(p.x2)),
              '--end-y',
              String(Math.round(p.y2)),
              '--duration',
              '0.3',
            ]);
          }
          break;
        }
        case 'back': {
          // A system sheet over the app (the share sheet, a new-event sheet) is what back means to a person: swipe it down.
          // The edge swipe below reaches the app under a half-height sheet and pops its screen as well (gate-1028b-again
          // rn-ios-share-video: "back" to close the share sheet left Media & files for QA Lab's home).
          const sheet = this.nodes.get('rsheet');
          if (sheet && wdaBuilt()) {
            const x = this.vp.w / 2,
              y = sheet.bounds.y + 12;
            await wdaFor(this.deviceId).perform([
              {
                start: { x, y },
                moves: [
                  { x, y: y + 40, ms: 120 },
                  { x, y: this.vp.h - 8, ms: 300 },
                ],
                holdMs: 30,
              },
            ]);
            await new Promise((r) => setTimeout(r, 1200));
            break;
          }
          // The page's own back button at the top left, when there is one, is what a person taps — before the edge swipe,
          // which the app under the finger can take as its own gesture (qs1101, iPad 18: back on QA Lab's Swipes screen
          // counted as a third swipe). iOS 26 and 27 name it BackButton; iOS 17 and 18 give it no id, and ignore the
          // edge swipe AXe sends anyway (back-probe 2026-10-30, Settings: 0 of 2 on iOS 18, the button 2 of 2). Never
          // Cancel / Close / Done / a menu. No such button (a root screen, a custom bar): the edge swipe, as before.
          const older = ((await ios.iosMajorOf(this.deviceId)) ?? 99) < 26;
          const backBtn = [...this.nodes.values()]
            .filter(
              (n) =>
                n.role === 'button' &&
                n.bounds.w > 0 &&
                n.bounds.y >= 20 &&
                n.bounds.y < 120 &&
                n.bounds.x < this.vp.w * (this.vp.w >= 700 ? 0.65 : 0.3) &&
                (n.id === 'BackButton' ||
                  (older &&
                    !/^(cancel|close|done|edit|menu|more|search|add|new|select|sort|filter|share|settings menu|sidebar|show sidebar)\b/i.test(
                      (n.name ?? '').trim(),
                    ) &&
                    !!n.name)),
            )
            .sort(
              (a, b) =>
                (a.id === 'BackButton' ? 0 : 1) - (b.id === 'BackButton' ? 0 : 1) ||
                a.bounds.x - b.bounds.x,
            )[0];
          const t0 = (await this.describe()).treeHash,
            edge = async () => {
              const h = this.vp.h / 2;
              await ok([
                'swipe',
                '--start-x',
                '2',
                '--start-y',
                String(Math.round(h)),
                '--end-x',
                String(Math.round(this.vp.w * 0.7)),
                '--end-y',
                String(Math.round(h)),
                '--duration',
                '0.3',
              ]);
            };
          if (backBtn) {
            await tap(backBtn);
            fact = `tapped the "${backBtn.name ?? backBtn.id}" back button`;
            await new Promise((r) => setTimeout(r, 700));
            if ((await this.describe()).treeHash === t0) {
              await edge();
              fact = `the "${backBtn.name ?? backBtn.id}" back button did nothing: swiped from the left edge`;
            }
          } else await edge();
          break;
        }
        case 'home':
          await ok(['button', 'home']);
          break;
        case 'device':
          if (action.ref) await tap(this.node(action.ref));
          fact = (await recipeOr(this, action, () => this.hw.act(action))) || undefined;
          if (['background', 'killInBackground', 'locale'].includes(action.op))
            this.launchedAt = Date.now();
          break;
        case 'launch': {
          await ios.terminate(this.deviceId, action.appId);
          if (action.reset) {
            if (this.opts.buildPath) {
              await ios.uninstall(this.deviceId, action.appId);
              await ios.install(this.deviceId, this.opts.buildPath);
            } else
              throw new Error('launch reset on iOS needs buildPath (app-only reset = reinstall)');
          }
          for (const [perm, v] of Object.entries(action.permissions ?? {}))
            if (v !== 'unset')
              await ios.privacy(
                this.deviceId,
                v === 'allow' ? 'grant' : 'revoke',
                perm,
                action.appId,
              );
          await ios.launch(this.deviceId, action.appId, { args: action.args, env: action.env });
          this.launchedAt = Date.now();
          this.hw.launchArgs = action.args;
          this.hw.launchEnv = action.env;
          break;
        }
        case 'terminate':
          await ios.terminate(this.deviceId, action.appId);
          break;
        case 'openUrl':
          await ios.openUrl(this.deviceId, action.url);
          break;
        case 'permission':
          await ios.privacy(
            this.deviceId,
            action.grant ? 'grant' : 'revoke',
            action.name,
            this.opts.appId,
          );
          break;
        case 'wait':
          await new Promise((r) => setTimeout(r, action.ms));
          break;
      }
      applied = true;
      // The phone may have rotated or another app come up: the daemon's remembered touch mapping is dropped.
      if (['device', 'launch', 'terminate', 'openUrl', 'home'].includes(action.kind))
        await axedCall(this.deviceId, ['forget'], 10_000).catch(() => null);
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

  /** Several HID steps in one AXe session (no process start between them): the timing a gesture needs. */
  private async batch(steps: string[]) {
    const r = await this.axe(['batch', ...steps.flatMap((x) => ['--step', x])], 60_000);
    if (r.code !== 0) throw new Error(`axe batch: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  }
  /** A double tap needs two taps < 0.3 s apart: AXe's are ~0.4 s apart even in one batch (two taps, not a double tap),
   *  so it goes through WebDriverAgent. */
  private async doubleTap(p: { x: number; y: number }) {
    await wdaFor(this.deviceId).doubleTap(p);
  }
  /** n quick taps / a two-finger tap: WebDriverAgent's touch actions (AXe has one finger and ~0.4 s between taps). */
  private async tapVariant(p: { x: number; y: number }, v: { taps: number; fingers: number }) {
    if (!wdaBuilt())
      throw new Error('multi-taps and two-finger taps need WebDriverAgent on this Mac');
    await wdaFor(this.deviceId).perform(
      fingerPoints(p, this.vp, v.fingers).map((q) => ({
        start: q,
        moves: [],
        holdMs: 60,
        taps: v.taps,
      })),
    );
  }
  /** Press at a, move to b, release, with AXe's drag (real touch-move events; a touch-down at a new point is not a move).
   *  hold: few, widely spaced moves, so the finger rests > 0.5 s before the first one (long-press-then-drag). */
  private async dragPath(
    a: { x: number; y: number },
    b: { x: number; y: number },
    holdS: number,
    moveS: number,
  ) {
    const hold = holdS >= 0.5,
      steps = hold
        ? 4
        : Math.max(6, Math.min(15, Math.round(Math.hypot(b.x - a.x, b.y - a.y) / 20)));
    const duration = hold ? holdS * steps : moveS;
    const r = await this.axe([
      'drag',
      '--start-x',
      String(Math.round(a.x)),
      '--start-y',
      String(Math.round(a.y)),
      '--end-x',
      String(Math.round(b.x)),
      '--end-y',
      String(Math.round(b.y)),
      '--duration',
      duration.toFixed(2),
      '--steps',
      String(steps),
    ]);
    if (r.code !== 0) throw new Error(`axe drag: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  }

  async screenshot(): Promise<Screenshot> {
    const t = Date.now();
    const bytes = await ios.screenshotPng(this.deviceId);
    this.timings.push({ op: 'screenshot', ms: Date.now() - t });
    return { bytes, mime: 'image/png', capturedAt: new Date().toISOString() };
  }
  async evidence(opts?: { expectExit?: boolean }): Promise<EvidenceCapture> {
    const p = await ios.appState(this.deviceId, this.opts.appId);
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
    this.video = new ios.SimVideo(this.deviceId, () => this.hw.landscape);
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
    if (wdaBuilt())
      await wdaFor(this.deviceId)
        .endSession()
        .catch(() => undefined);
    closeAxed(this.deviceId);
  }
}
