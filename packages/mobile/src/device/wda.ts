// WebDriverAgent (an XCUITest runner) for the touch the AXe CLI cannot synthesize on the iOS Simulator: a real double
// tap, two-finger pinch and rotate, long-press-then-drag and device orientation (W3C pointer actions, one pointer per
// finger). Built once per Mac by wda-build.sh (~/.qa-runner/wda); started lazily per simulator on the first
// such gesture and left running (detached), so later runs on the same simulator reuse it.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { run } from '../util/exec.js';

export const WDA_ROOT = process.env.QA_WDA_ROOT ?? path.join(homedir(), '.qa-runner', 'wda');
type Pt = { x: number; y: number };
/** One finger: where it presses, then timed moves (ms since the previous point), then lifts. */
export type FingerPath = {
  start: Pt;
  moves: Array<Pt & { ms: number }>;
  holdMs?: number;
  startDelayMs?: number;
  /** quick taps in place (no moves) */ taps?: number;
  /** held still this long after the last move, before the lift */ endHoldMs?: number;
};

/** The W3C actions body for a set of fingers (pointer type touch). Pure, so it is unit-tested. */
export function w3cActions(fingers: FingerPath[]) {
  return {
    actions: fingers.map((f, i) => ({
      type: 'pointer',
      id: `finger${i + 1}`,
      parameters: { pointerType: 'touch' },
      actions: [
        ...(f.startDelayMs ? [{ type: 'pause', duration: f.startDelayMs }] : []),
        { type: 'pointerMove', duration: 0, x: Math.round(f.start.x), y: Math.round(f.start.y) },
        ...Array.from({ length: Math.max(1, f.taps ?? 1) - 1 }, () => [
          { type: 'pointerDown', button: 0 },
          { type: 'pause', duration: 40 },
          { type: 'pointerUp', button: 0 },
          { type: 'pause', duration: 70 },
        ]).flat(),
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: Math.max(0, Math.round(f.holdMs ?? 50)) },
        ...f.moves.map((m) => ({
          type: 'pointerMove',
          duration: Math.max(0, Math.round(m.ms)),
          x: Math.round(m.x),
          y: Math.round(m.y),
        })),
        ...(f.endHoldMs ? [{ type: 'pause', duration: Math.round(f.endHoldMs) }] : []),
        { type: 'pointerUp', button: 0 },
      ],
    })),
  };
}
/** A port per simulator, so two simulators on one Mac each get their own runner. A runner slot names its own
 * (QA_WDA_PORT, unique per iOS slot: mobile-runner-setup.sh) so two slots can never collide; otherwise a hash of the UDID. */
export function portFor(udid: string, env: NodeJS.ProcessEnv = process.env): number {
  const fixed = Number(env.QA_WDA_PORT);
  if (Number.isInteger(fixed) && fixed > 1024 && fixed < 65536) return fixed;
  let h = 0;
  for (const c of udid) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return 8200 + (h % 600);
}

const running = new Map<string, Wda>();
export function wdaFor(udid: string): Wda {
  let w = running.get(udid);
  if (!w) {
    w = new Wda(udid);
    running.set(udid, w);
  }
  return w;
}

export type WebElement = {
  type: string;
  label: string;
  value: string;
  enabled: boolean;
  rect: { x: number; y: number; w: number; h: number };
  webView: { x: number; y: number; w: number; h: number };
};
type SourceNode = {
  type?: string;
  label?: string | null;
  name?: string | null;
  value?: string | null;
  isEnabled?: boolean | string;
  rect?: { x: number; y: number; width: number; height: number };
  children?: SourceNode[];
};
export type SheetElement = {
  type: string;
  label: string;
  value: string;
  enabled: boolean;
  rect: { x: number; y: number; w: number; h: number };
};
/** Every meaningful on-screen element of a WDA JSON page source (controls, cells, text with words): XCTest also sees a
 *  system sheet another process draws over the app (the Files picker, share and contact sheets), which AXe's app tree
 *  leaves out. The caller keeps those it does not already know. */
export function sourceElements(root: unknown, screen: { w: number; h: number }): SheetElement[] {
  const out: SheetElement[] = [];
  const walk = (n: SourceNode) => {
    for (const c of n.children ?? []) {
      const t = (c.type ?? '').replace(/^XCUIElementType/, ''),
        label = String(c.label ?? c.name ?? '').trim(),
        value = String(c.value ?? '').trim();
      const r = {
        x: Math.round(c.rect?.x ?? 0),
        y: Math.round(c.rect?.y ?? 0),
        w: Math.round(c.rect?.width ?? 0),
        h: Math.round(c.rect?.height ?? 0),
      };
      const onScreen =
        r.w > 0 && r.h > 0 && r.x + r.w > 0 && r.x < screen.w && r.y + r.h > 0 && r.y < screen.h;
      const control =
        /^(Button|Link|TextField|SecureTextField|TextView|Switch|CheckBox|RadioButton|Slider|SearchField|Tab|Cell|MenuItem|SegmentedControl|DatePicker|PickerWheel)$/.test(
          t,
        );
      const words = t === 'StaticText' && /[\p{L}\p{N}]/u.test(label || value);
      // A labelled leaf of type Other is text a person reads: the share sheet's header ("example.com", the shared link's
      // site, drawn by LinkPresentation) comes only this way. ios-share-source-probe (iPhone 18): Other "example.com" at
      // 64,423 in the sheet; without it the tester read the header off the screenshot and took the page title "Share"
      // behind the sheet for it (qg1102 Flutter). Containers' identifiers ("ShareSheet.RemoteContainerView",
      // "titleStackView", "dismiss popup" over the whole screen) stay out: they have children, look like code, or cover
      // a quarter of the screen.
      const leafText =
        t === 'Other' &&
        !(c.children ?? []).length &&
        /[\p{L}\p{N}]/u.test(label) &&
        !/[a-z][A-Z]|View$|^[A-Za-z]+(\.[A-Za-z]+){2,}$/.test(label) &&
        r.w * r.h < screen.w * screen.h * 0.25;
      if (onScreen && (control || words || leafText) && (label || value))
        out.push({
          type: leafText ? 'StaticText' : t,
          label,
          value,
          enabled: c.isEnabled !== false && c.isEnabled !== 'false',
          rect: r,
        });
      if (out.length >= 300) return;
      if (!(control && t !== 'Cell')) walk(c); // a control's own text is its label (a cell's texts are listed too)
    }
  };
  if (root && typeof root === 'object') walk(root as SourceNode);
  return out;
}
/** The meaningful elements under each web view of a WDA JSON page source: controls, and text with words, inside the web
 *  view's frame (a scrolled-away element keeps its frame, off the visible part). */
export function webElements(root: unknown): WebElement[] {
  const out: WebElement[] = [];
  const box = (r?: SourceNode['rect']) => ({
    x: Math.round(r?.x ?? 0),
    y: Math.round(r?.y ?? 0),
    w: Math.round(r?.width ?? 0),
    h: Math.round(r?.height ?? 0),
  });
  const under = (n: SourceNode, wv: WebElement['webView']) => {
    for (const c of n.children ?? []) {
      const t = (c.type ?? '').replace(/^XCUIElementType/, ''),
        label = String(c.label ?? c.name ?? '').trim(),
        value = String(c.value ?? '').trim(),
        r = box(c.rect);
      const visible =
        r.w > 0 &&
        r.h > 0 &&
        r.x + r.w > wv.x &&
        r.x < wv.x + wv.w &&
        r.y + r.h > wv.y &&
        r.y < wv.y + wv.h;
      const control =
        /^(Button|Link|TextField|SecureTextField|TextView|Switch|CheckBox|RadioButton|Slider|PopUpButton|ComboBox|SearchField|Stepper|Tab|Image|DatePicker|Picker|PickerWheel|MenuItem|Cell)$/.test(
          t,
        );
      const words = t === 'StaticText' && /[\p{L}\p{N}]/u.test(label || value);
      if (visible && (control || words))
        out.push({
          type: t,
          label,
          value,
          enabled: c.isEnabled !== false && c.isEnabled !== 'false',
          rect: {
            x: Math.max(r.x, wv.x),
            y: Math.max(r.y, wv.y),
            w: Math.min(r.x + r.w, wv.x + wv.w) - Math.max(r.x, wv.x),
            h: Math.min(r.y + r.h, wv.y + wv.h) - Math.max(r.y, wv.y),
          },
          webView: wv,
        });
      if (out.length >= 200) return;
      if (!(control && t !== 'Cell' && t !== 'Image')) under(c, wv); // a control's own text is its label
    }
  };
  // (WDA's JSON source names types without the XCUIElementType prefix; XML and older servers with it)
  const find = (n: SourceNode) => {
    if ((n.type ?? '').replace(/^XCUIElementType/, '') === 'WebView') under(n, box(n.rect));
    else for (const c of n.children ?? []) find(c);
  };
  if (root && typeof root === 'object') find(root as SourceNode);
  // A web page's form controls open native input views outside the web view (a <select>'s picker wheel and the
  // Previous/Next/Done bar over it): listed too while a page is read, or the page looks gone when they cover it.
  if (out.length && root && typeof root === 'object') {
    const app = box((root as SourceNode).rect);
    const seen = new Set(out.map((e) => `${e.type}|${e.rect.x},${e.rect.y}`));
    const inputs = (n: SourceNode, inBar: boolean) => {
      for (const c of n.children ?? []) {
        const t = (c.type ?? '').replace(/^XCUIElementType/, '');
        if (t === 'WebView') continue;
        const r = box(c.rect),
          label = String(c.label ?? c.name ?? '').trim(),
          value = String(c.value ?? '').trim();
        if (
          (t === 'PickerWheel' || t === 'DatePicker' || (inBar && t === 'Button')) &&
          r.w > 0 &&
          r.h > 0 &&
          r.y < app.y + app.h &&
          !seen.has(`${t}|${r.x},${r.y}`)
        )
          out.push({
            type: t,
            label,
            value,
            enabled: c.isEnabled !== false && c.isEnabled !== 'false',
            rect: r,
            webView: out[0]!.webView,
          });
        inputs(c, inBar || t === 'Toolbar');
      }
    };
    inputs(root as SourceNode, false);
  }
  return out;
}
export type AuditIssue = {
  auditType: string;
  compactDescription?: string;
  detailedDescription?: string;
  element?: string;
  elementAttributes?: Record<string, unknown>;
};

export class Wda {
  readonly port: number;
  private session: string | null = null;
  constructor(readonly udid: string) {
    this.port = portFor(udid);
  }
  private url(p: string) {
    return `http://127.0.0.1:${this.port}${p}`;
  }
  private async http(
    method: 'GET' | 'POST' | 'DELETE',
    p: string,
    body?: unknown,
    timeoutMs = 60_000,
  ) {
    const r = await fetch(this.url(p), {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = (await r.json().catch(() => ({}))) as { value?: unknown; sessionId?: string };
    const v = j.value as { error?: string; message?: string } | undefined;
    if (!r.ok || (v && typeof v === 'object' && v.error))
      throw new Error(`WebDriverAgent ${p}: ${v?.message ?? r.status}`.slice(0, 300));
    return j;
  }
  private async alive() {
    try {
      await this.http('GET', '/status', undefined, 3000);
      return true;
    } catch {
      return false;
    }
  }
  /** The built runner, with this simulator's port in its environment. */
  private xctestrun(): { src: string; out: string } {
    const products = path.join(WDA_ROOT, 'derived', 'Build', 'Products');
    const src = existsSync(products)
      ? readdirSync(products).find((f) => f.endsWith('.xctestrun') && !f.startsWith('qa-'))
      : undefined;
    if (!src)
      throw new Error(
        'WebDriverAgent is not built on this Mac (run wda-build.sh, part of mobile-host setup): needed for double tap, pinch, rotate and orientation on iOS',
      );
    const out = path.join(products, `qa-${this.port}.xctestrun`);
    return { src: path.join(products, src), out };
  }
  async ensure(): Promise<void> {
    if (await this.alive()) {
      if (!this.session) await this.newSession();
      return;
    }
    const { src, out } = this.xctestrun();
    // Put USE_PORT into every test target's environment (plist → JSON → plist).
    const json = await run('plutil', ['-convert', 'json', '-o', '-', src], { timeoutMs: 15_000 });
    if (json.code !== 0) throw new Error(`xctestrun unreadable: ${json.stderr.slice(0, 200)}`);
    const plist = JSON.parse(json.stdout) as Record<string, any>;
    const targets: Array<Record<string, any>> = Array.isArray(plist.TestConfigurations)
      ? plist.TestConfigurations.flatMap((c: any) => c.TestTargets ?? [])
      : Object.entries(plist)
          .filter(([k]) => !k.startsWith('__'))
          .map(([, v]) => v as Record<string, any>);
    for (const t of targets) {
      t.EnvironmentVariables = { ...(t.EnvironmentVariables ?? {}), USE_PORT: String(this.port) };
      t.TestingEnvironmentVariables = {
        ...(t.TestingEnvironmentVariables ?? {}),
        USE_PORT: String(this.port),
      };
    }
    writeFileSync(out + '.json', JSON.stringify(plist));
    const conv = await run('plutil', ['-convert', 'xml1', '-o', out, out + '.json'], {
      timeoutMs: 15_000,
    });
    if (conv.code !== 0) throw new Error(`xctestrun write: ${conv.stderr.slice(0, 200)}`);
    const logDir = path.join(WDA_ROOT, 'logs');
    mkdirSync(logDir, { recursive: true });
    const log = openSync(path.join(logDir, `${this.udid}.log`), 'a');
    const child = spawn(
      'xcodebuild',
      ['test-without-building', '-xctestrun', out, '-destination', `id=${this.udid}`],
      { detached: true, stdio: ['ignore', log, log] },
    );
    child.unref();
    const started = Date.now();
    while (Date.now() - started < 120_000) {
      if (await this.alive()) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!(await this.alive()))
      throw new Error(
        `WebDriverAgent did not start on ${this.udid} within 120 s (log: ${path.join(logDir, `${this.udid}.log`)})`,
      );
    await this.newSession();
  }
  private async newSession() {
    const j = await this.http('POST', '/session', {
      capabilities: { alwaysMatch: { shouldWaitForQuiescence: false }, firstMatch: [{}] },
    });
    this.session =
      j.sessionId ?? (j.value as { sessionId?: string } | undefined)?.sessionId ?? null;
    if (!this.session) throw new Error('WebDriverAgent: no session id');
  }
  private async withSession<T>(f: (sid: string) => Promise<T>): Promise<T> {
    await this.ensure();
    try {
      return await f(this.session!);
    } catch (e) {
      if (!/invalid session|session.*(does not exist|not found)/i.test((e as Error).message))
        throw e;
      await this.newSession();
      return f(this.session!);
    }
  }
  /** Whether WebDriverAgent is running for this simulator (no start). */
  isRunning() {
    return this.alive();
  }
  /** A fresh session and an accessibility query: brings back a simulator whose accessibility tree went empty while a
   * WebDriverAgent session from an earlier run was left open (seen on the cloud Mac, iOS 26.5: AXe returned an empty
   * tree for a whole warm run until a WDA gesture). */
  async wake(): Promise<void> {
    if (!(await this.alive())) return;
    await this.newSession();
    await this.http('GET', `/session/${this.session}/window/size`, undefined, 15_000).catch(
      () => undefined,
    );
  }
  /** End this process's session (the server keeps running for the next run). */
  async endSession(): Promise<void> {
    const sid = this.session;
    this.session = null;
    if (sid) await this.http('DELETE', `/session/${sid}`, undefined, 5000).catch(() => undefined);
  }
  /** Xcode's accessibility audit of the app in front (XCUIApplication.performAccessibilityAudit; iOS 17+). types: full
   *  XCUIAccessibilityAuditType… names, all when empty. */
  async accessibilityAudit(types: string[] = []): Promise<AuditIssue[]> {
    const j = await this.withSession((sid) =>
      this.http(
        'POST',
        `/session/${sid}/wda/performAccessibilityAudit`,
        types.length ? { auditTypes: types } : {},
        180_000,
      ),
    );
    return Array.isArray(j.value) ? (j.value as AuditIssue[]) : [];
  }
  /** The elements inside the app's web views (WKWebView content, which AXe's tree leaves out: WebKit serves it to
   *  XCUITest only), from WebDriverAgent's page source. Empty when no web view is on screen. */
  async webContent(): Promise<WebElement[]> {
    return this.withSession(async (sid) => {
      const found = await this.http(
        'POST',
        `/session/${sid}/elements`,
        { using: 'class name', value: 'XCUIElementTypeWebView' },
        10_000,
      ).catch(() => null);
      if (!Array.isArray(found?.value) || !found.value.length) return [];
      const src = await this.http(
        'GET',
        `/session/${sid}/source?format=json&excluded_attributes=visible,accessible,index`,
        undefined,
        30_000,
      );
      return webElements(src.value);
    });
  }
  /** Every meaningful on-screen element XCTest sees (see sourceElements). */
  async screenElements(screen: { w: number; h: number }): Promise<SheetElement[]> {
    return this.withSession(async (sid) =>
      sourceElements(
        (
          await this.http(
            'GET',
            `/session/${sid}/source?format=json&excluded_attributes=visible,accessible,index`,
            undefined,
            30_000,
          )
        ).value,
        screen,
      ),
    );
  }
  /** XCUIElement.tap() on the element of this type and label (a Files picker cell picks its file this way; a touch at the
   *  cell's centre lands on its name, which does nothing — probe 2026-10-28). False when XCTest finds none. */
  async pressTyped(type: string, label: string): Promise<boolean> {
    const q = (v: string) => `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    return this.withSession(async (sid) => {
      const e = await this.http(
        'POST',
        `/session/${sid}/element`,
        {
          using: 'predicate string',
          value: `type == 'XCUIElementType${type}' AND label == ${q(label)}`,
        },
        15_000,
      ).catch(() => null);
      const v = e?.value as Record<string, string> | undefined;
      const el = v?.ELEMENT ?? v?.['element-6066-11e4-a52e-4f735466cecf'];
      if (!el) return false;
      await this.http('POST', `/session/${sid}/element/${el}/click`, {}, 30_000);
      return true;
    });
  }
  /** Any multi-finger gesture (points in screen points). */
  /** perform() that returns as soon as the touches are sent, for the engine's own scroll gestures and the agent's swipes
   *  and drags (the engine waits for the screen itself with settled reads): XCTest's wait for the app to go idle held a
   *  flick's call ~7.6 s while the list glided (0.6 s without it, same reach — ios-drag-probe). Only for these calls:
   *  the system-level steps (Notification Center, unlock) were written against the waiting perform, and a session-wide
   *  setting made "Notification Center did not open" (qg1102 iOS 18 permissions-notify: checked 1.2 s after the swipe,
   *  before the cover sheet was up). */
  async performQuick(fingers: FingerPath[]) {
    const set = (idle: number, cool: number) =>
      this.withSession((sid) =>
        this.http(
          'POST',
          `/session/${sid}/appium/settings`,
          { settings: { waitForIdleTimeout: idle, animationCoolOffTimeout: cool } },
          15_000,
        ),
      ).catch(() => undefined);
    await set(0, 0);
    try {
      return await this.perform(fingers);
    } finally {
      await set(10, 2);
    }
  }
  perform(fingers: FingerPath[]) {
    return this.withSession((sid) =>
      this.http('POST', `/session/${sid}/actions`, w3cActions(fingers), 60_000),
    );
  }
  doubleTap(p: Pt) {
    return this.withSession((sid) =>
      this.http('POST', `/session/${sid}/wda/doubleTap`, {
        x: Math.round(p.x),
        y: Math.round(p.y),
      }),
    );
  }
  /** Press at a for holdS, then drag to b (XCUICoordinate press(forDuration:thenDragTo:)). */
  /** XCUICoordinate press(forDuration:thenDragTo:withVelocity:thenHoldForDuration:): XCTest moves at `velocity` points/s
   *  and holds the finger still `holdS` before the lift (XCTest keeps the touch alive through the hold). */
  dragVelocity(a: Pt, b: Pt, velocity: number, holdS: number, pressS = 0.05) {
    return this.withSession((sid) =>
      this.http(
        'POST',
        `/session/${sid}/wda/pressAndDragWithVelocity`,
        {
          fromX: Math.round(a.x),
          fromY: Math.round(a.y),
          toX: Math.round(b.x),
          toY: Math.round(b.y),
          pressDuration: pressS,
          holdDuration: holdS,
          velocity,
        },
        60_000,
      ),
    );
  }
  pressDrag(a: Pt, b: Pt, holdS: number) {
    return this.withSession((sid) =>
      this.http('POST', `/session/${sid}/wda/dragfromtoforduration`, {
        fromX: Math.round(a.x),
        fromY: Math.round(a.y),
        toX: Math.round(b.x),
        toY: Math.round(b.y),
        duration: holdS,
      }),
    );
  }
  /** Press an element XCTest finds by label or identifier (XCUIElement.tap()): a second route to SpringBoard's remote
   *  views (the Home Screen's Edit menu) when AXe's accessibility lookup has lost them. False when XCTest has no such element. */
  /** Bring an app to the front without relaunching it (XCUIApplication.activate(): launched only when not running). */
  activateApp(bundleId: string): Promise<void> {
    return this.withSession(async (sid) => {
      await this.http('POST', `/session/${sid}/wda/apps/activate`, { bundleId }, 30_000);
    });
  }
  async pressElement(sel: { id?: string; label?: string }): Promise<boolean> {
    const q = (v: string) => `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    const pred = sel.id ? `identifier == ${q(sel.id)}` : `label == ${q(sel.label ?? '')}`;
    return this.withSession(async (sid) => {
      const e = await this.http(
        'POST',
        `/session/${sid}/element`,
        { using: 'predicate string', value: pred },
        15_000,
      ).catch(() => null);
      const v = e?.value as Record<string, string> | undefined;
      const el = v?.ELEMENT ?? v?.['element-6066-11e4-a52e-4f735466cecf'];
      if (!el) return false;
      await this.http('POST', `/session/${sid}/element/${el}/click`, {}, 30_000);
      return true;
    });
  }
  /** Set a slider (found by accessibility identifier or label) to a 0–1 position: XCUIElement adjust(toNormalizedSliderPosition:). */
  setSlider(sel: { id?: string; label?: string }, value: number): Promise<number | null> {
    const q = (v: string) => `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    const pred = `type == 'XCUIElementTypeSlider' AND ${sel.id ? `identifier == ${q(sel.id)}` : `label == ${q(sel.label ?? '')}`}`;
    return this.withSession(async (sid) => {
      const e = await this.http('POST', `/session/${sid}/element`, {
        using: 'predicate string',
        value: pred,
      });
      const v = e.value as Record<string, string>;
      const el = v?.ELEMENT ?? v?.['element-6066-11e4-a52e-4f735466cecf'];
      if (!el) throw new Error(`WebDriverAgent: slider ${sel.id ?? sel.label} not found`);
      const set = (x: number) =>
        this.http('POST', `/session/${sid}/element/${el}/value`, {
          value: [String(Math.min(1, Math.max(0, x)))],
          text: String(x),
        });
      const read = () =>
        this.http('GET', `/session/${sid}/element/${el}/attribute/value`)
          .then((r) => sliderReading(r.value))
          .catch(() => null);
      // adjust() lands within a few percent (further on a stepped slider): read the slider back ("94%", or a SwiftUI
      // slider's raw "0.44") and correct once by the error; the result says where it ended (null when the value can't be
      // read as a position) so the caller can fall back to an exact method.
      await set(value);
      let now = await read();
      if (now !== null && Math.abs(now - value) > 0.015) {
        await set(value + (value - now));
        now = await read();
      }
      return now;
    });
  }
  /** Two-finger zoom and turn on an element (found by accessibility identifier or label) through XCTest itself —
   *  XCUIElement pinch(withScale:velocity:) and rotate(_:withVelocity:). SwiftUI's MagnifyGesture and RotateGesture follow
   *  these; synthesized pointer fingers reached UIKit recognizers only (QA Lab SwiftUI: Rotation 0° and Scale 1.0 after
   *  every pinch). False when no such element is on the screen. */
  pinchElement(sel: { id?: string; label?: string }, zoom: number, degrees = 0): Promise<boolean> {
    const q = (v: string) => `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    const pred = sel.id ? `identifier == ${q(sel.id)}` : `label == ${q(sel.label ?? '')}`;
    return this.withSession(async (sid) => {
      const e = await this.http(
        'POST',
        `/session/${sid}/element`,
        { using: 'predicate string', value: pred },
        15_000,
      ).catch(() => null);
      const v = e?.value as Record<string, string> | undefined;
      const el = v?.ELEMENT ?? v?.['element-6066-11e4-a52e-4f735466cecf'];
      if (!el) return false;
      // XCTest's own pinch and rotate. The AXe surface uses it for the turn only: its pinch(withScale: 2) read ×3.8 on SwiftUI
      // (and turned the view 31°), ×1.9 and −16° on UIKit, while two fingers from a known spread read ×2.0 / ×1.9 with no
      // turn (probe 2026-10-27) — the zoom goes that way.
      if (Math.abs(zoom - 1) > 0.01)
        await this.http(
          'POST',
          `/session/${sid}/wda/element/${el}/pinch`,
          { scale: zoom, velocity: zoom > 1 ? 1 : -1 },
          30_000,
        );
      if (degrees) {
        const rad = (degrees * Math.PI) / 180;
        await this.http(
          'POST',
          `/session/${sid}/wda/element/${el}/rotate`,
          { rotation: rad, velocity: Math.sign(rad) * 1.5 },
          30_000,
        );
      }
      return true;
    });
  }
  /** Choose a value on the picker wheel at these bounds (XCUIElement adjust(toPickerWheelValue:)). */
  pickWheel(bounds: { x: number; y: number; w: number; h: number }, value: string) {
    return this.withSession(async (sid) => {
      const els = ((
        await this.http('POST', `/session/${sid}/elements`, {
          using: 'class name',
          value: 'XCUIElementTypePickerWheel',
        })
      ).value ?? []) as Array<Record<string, string>>;
      const ids = els
        .map((e) => e.ELEMENT ?? e['element-6066-11e4-a52e-4f735466cecf'])
        .filter(Boolean) as string[];
      let best: string | null = null,
        bestD = Infinity;
      for (const id of ids) {
        const r = (await this.http('GET', `/session/${sid}/element/${id}/rect`)).value as {
          x: number;
          y: number;
          width: number;
          height: number;
        };
        const d =
          Math.abs(r.x - bounds.x) +
          Math.abs(r.y - bounds.y) +
          Math.abs(r.width - bounds.w) +
          Math.abs(r.height - bounds.h);
        if (d < bestD) {
          bestD = d;
          best = id;
        }
      }
      if (!best) throw new Error('WebDriverAgent: no picker wheel on screen');
      await this.http('POST', `/session/${sid}/element/${best}/value`, {
        value: [value],
        text: value,
      });
    });
  }
  /** The orientation XCTest reports (GET /orientation). */
  orientationNow(): Promise<string> {
    return this.withSession(async (sid) =>
      String(
        (await this.http('GET', `/session/${sid}/orientation`, undefined, 15_000)).value ?? '',
      ),
    );
  }
  orientation(o: 'PORTRAIT' | 'LANDSCAPE') {
    return this.withSession((sid) =>
      this.http('POST', `/session/${sid}/orientation`, { orientation: o }),
    );
  }
}

/** Finger paths (positions per step) → W3C fingers, moving through every step over `ms`. */
export function fingersFromPaths(paths: Array<Array<Pt>>, ms = 600): FingerPath[] {
  return paths.map((p) => ({
    start: p[0]!,
    moves: p.slice(1).map((q) => ({ ...q, ms: ms / Math.max(1, p.length - 1) })),
    holdMs: 80,
  }));
}
export const wdaBuilt = () => {
  const p = path.join(WDA_ROOT, 'derived', 'Build', 'Products');
  return (
    existsSync(p) && readdirSync(p).some((f) => f.endsWith('.xctestrun') && !f.startsWith('qa-'))
  );
};

/** A slider's accessibility value as a position 0–1: "94%" → 0.94; a decimal within 0–1 ("0.4399999976158142", the
 * value SwiftUI reports for a stepped slider) → itself; anything else (a value in the slider's own units) → null. */
export function sliderReading(v: unknown): number | null {
  const s = String(v ?? '').trim();
  const pct = /^(-?\d+(?:\.\d+)?)\s*%$/.exec(s);
  if (pct) return Number(pct[1]) / 100;
  if (/^\d*\.\d+$/.test(s)) {
    const n = Number(s);
    if (n >= 0 && n <= 1) return n;
  } // a decimal point: a fraction, not a count like "1"
  return null;
}
