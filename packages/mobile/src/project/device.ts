// `app` and `device` of a device test. app: open the app under test fresh (its process restarted, its data kept),
// restart it, clear its data, close it. device: the phone itself, with no model call — back, home, the keyboard, a key,
// dark mode, a permission, a link, rotation, an install, a screenshot. Each call is a step in the test's trace.
import { writeFileSync } from 'node:fs';
import type { Action, Surface } from '../surface.js';
import * as android from '../device/android.js';
import * as ios from '../device/ios-sim.js';
import type { ReadyDevice } from '../device/manager.js';

export interface DeviceSession {
  surface: () => Surface;
  dev: ReadyDevice;
  appId: string;
  /** The config's build, installed before the first test. */
  build?: string;
  permissions?: Record<string, 'allow' | 'deny' | 'unset'>;
  log: (m: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function act(d: DeviceSession, a: Action, what: string): Promise<string | undefined> {
  const r = await d.surface().act(a);
  if (!r.applied) throw new Error(`${what}: ${r.error ?? 'not applied'}`);
  d.log(`${what}${r.fact ? ` — ${r.fact}` : ''}`);
  return r.fact;
}
/** Until the app is in front with something on its screen (a launch returns before the first frame). */
async function settled(d: DeviceSession, timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const o = await d
      .surface()
      .observe()
      .catch(() => null);
    if (o?.app.foreground && (o.tree.children?.length ?? 0) > 0) return;
    if (Date.now() >= end) return;
    await sleep(400);
  }
}

/** `app`: the app under test. */
export class MobileApp {
  constructor(private d: DeviceSession) {}
  get id() {
    return this.d.appId;
  }
  /** The app, freshly started: its process ended if it was running, then launched (its data stays). */
  async open(): Promise<void> {
    await act(this.d, { kind: 'terminate', appId: this.d.appId }, 'app.close()').catch(
      () => undefined,
    );
    await act(
      this.d,
      {
        kind: 'launch',
        appId: this.d.appId,
        reset: false,
        ...(this.d.permissions ? { permissions: this.d.permissions } : {}),
      },
      'app.open()',
    );
    await settled(this.d);
  }
  async restart(): Promise<void> {
    await this.open();
  }
  /** The app's data cleared (as a fresh install), then launched. */
  async clearState(): Promise<void> {
    await act(this.d, { kind: 'terminate', appId: this.d.appId }, 'app.close()').catch(
      () => undefined,
    );
    await act(
      this.d,
      {
        kind: 'launch',
        appId: this.d.appId,
        reset: true,
        ...(this.d.permissions ? { permissions: this.d.permissions } : {}),
      },
      'app.clearState()',
    );
    await settled(this.d);
  }
  async close(): Promise<void> {
    await act(this.d, { kind: 'terminate', appId: this.d.appId }, 'app.close()');
  }
}

/** `device`: the phone itself. */
export class MobileDevice {
  constructor(private d: DeviceSession) {}
  get platform() {
    return this.d.dev.platform;
  }
  get id() {
    return this.d.dev.deviceId;
  }
  get name() {
    return this.d.dev.name;
  }
  /** The system back (Android: the back key; iOS: the screen's own Back button or an edge swipe). */
  async back(): Promise<void> {
    await act(this.d, { kind: 'back' }, 'device.back()');
    await sleep(500);
  }
  async home(): Promise<void> {
    await act(this.d, { kind: 'home' }, 'device.home()');
  }
  async hideKeyboard(): Promise<void> {
    await act(this.d, { kind: 'device', op: 'hideKeyboard' }, 'device.hideKeyboard()');
  }
  /** A key: enter, tab, escape, back, delete, search, a hardware button (volume up), or keys joined by + (power+volume down). */
  async pressKey(key: string): Promise<void> {
    await act(
      this.d,
      { kind: 'device', op: 'pressKey', value: key },
      `device.pressKey(${JSON.stringify(key)})`,
    );
  }
  async setAppearance(mode: 'dark' | 'light'): Promise<void> {
    await act(
      this.d,
      { kind: 'device', op: 'appearance', value: mode },
      `device.setAppearance(${mode})`,
    );
  }
  async rotate(to: 'landscape' | 'portrait'): Promise<void> {
    await act(this.d, { kind: 'device', op: 'rotate', value: to }, `device.rotate(${to})`);
  }
  /** A permission of the app under test: camera, microphone, location, photos, contacts, notifications, … */
  async setPermission(name: string, to: 'grant' | 'allow' | 'deny' | 'reset'): Promise<void> {
    await act(
      this.d,
      { kind: 'permission', name, grant: to === 'grant' || to === 'allow' },
      `device.setPermission(${name}, ${to})`,
    );
  }
  /** A deep link or URL, opened as the system opens it (the app that handles it comes to the front). */
  async openLink(url: string): Promise<void> {
    await act(this.d, { kind: 'openUrl', url }, `device.openLink(${url})`);
    await settled(this.d, 8_000);
  }
  /** A build installed (default: the config's): an .apk, or a simulator .app. */
  async installApp(build = this.d.build): Promise<void> {
    if (!build)
      throw new Error('device.installApp(): no build given and the config has no app.build');
    if (this.d.dev.platform === 'android') await android.install(this.d.dev.deviceId, build);
    else await ios.install(this.d.dev.deviceId, build);
    this.d.log(`device.installApp(${build})`);
  }
  /** A screenshot of the device (PNG), saved to `path` when given. */
  async screenshot(o: { path?: string } = {}): Promise<Buffer> {
    const shot = await this.d.surface().screenshot();
    const png = Buffer.from(shot.bytes);
    if (o.path) writeFileSync(o.path, png);
    return png;
  }
}
