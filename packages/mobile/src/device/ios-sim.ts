// iOS Simulator lifecycle and evidence via `xcrun simctl`. Used by every iOS adapter.
import { type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run, start, stopGracefully } from '../util/exec.js';
import { axedCall } from './axed.js';
import { TurnWatch, composeUpright, simPieces, videoSize } from './orient-video.js';

export type SimDevice = {
  udid: string;
  name: string;
  state: string;
  runtime: string;
  isAvailable: boolean;
  deviceTypeIdentifier?: string;
};

export async function listSimulators(): Promise<SimDevice[]> {
  const r = await run('xcrun', ['simctl', 'list', 'devices', '--json'], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`simctl list failed: ${r.stderr.trim()}`);
  const json = JSON.parse(r.stdout) as {
    devices: Record<
      string,
      Array<{
        udid: string;
        name: string;
        state: string;
        isAvailable: boolean;
        deviceTypeIdentifier?: string;
      }>
    >;
  };
  const out: SimDevice[] = [];
  for (const [runtime, devices] of Object.entries(json.devices))
    for (const d of devices)
      out.push({
        udid: d.udid,
        name: d.name,
        state: d.state,
        runtime,
        isAvailable: d.isAvailable,
        deviceTypeIdentifier: d.deviceTypeIdentifier,
      });
  return out;
}

/** A simulator's iOS major version from its runtime ("…SimRuntime.iOS-18-6" → 18), cached; null when unknown. */
const majorCache = new Map<string, number | null>();
export async function iosMajorOf(udid: string): Promise<number | null> {
  if (!majorCache.has(udid)) {
    const d = (await listSimulators().catch(() => [])).find((x) => x.udid === udid);
    const m = d ? /iOS-(\d+)/.exec(d.runtime) : null;
    majorCache.set(udid, m ? Number(m[1]) : null);
  }
  return majorCache.get(udid) ?? null;
}

/** A simulator's own screen in points ("820x1180@2"), from its device type's capabilities (main-screen width, height and
 *  scale): the default viewport (402x874@3) is the iPhone 17's, which an iPad or an older iPhone (393x852 on the iPhone
 *  16) is not (2026-10-30). Null when the device type is unknown. */
const vpCache = new Map<string, string | null>();
export async function viewportOf(deviceType: string | undefined): Promise<string | null> {
  if (!deviceType) return null;
  if (vpCache.has(deviceType)) return vpCache.get(deviceType)!;
  let v: string | null = null;
  try {
    const r = await run('xcrun', ['simctl', 'list', 'devicetypes', '-j'], { timeoutMs: 30_000 });
    const t = (
      JSON.parse(r.stdout).devicetypes as Array<{ identifier: string; bundlePath?: string }>
    ).find((x) => x.identifier === deviceType);
    if (t?.bundlePath) {
      const j = await run(
        'plutil',
        [
          '-convert',
          'json',
          '-o',
          '-',
          path.join(t.bundlePath, 'Contents', 'Resources', 'capabilities.plist'),
        ],
        { timeoutMs: 15_000 },
      );
      const c = JSON.parse(j.stdout)?.capabilities?.ScreenDimensionsCapability ?? {};
      const w = Number(c['main-screen-width']),
        h = Number(c['main-screen-height']),
        sc = Number(c['main-screen-scale']);
      if (w > 0 && h > 0 && sc > 0) v = `${Math.round(w / sc)}x${Math.round(h / sc)}@${sc}`;
    }
  } catch {
    /* unknown: the default viewport */
  }
  vpCache.set(deviceType, v);
  return v;
}

export async function boot(udid: string): Promise<void> {
  const r = await run('xcrun', ['simctl', 'boot', udid], { timeoutMs: 120_000 });
  if (r.code !== 0 && !/current state: Booted/.test(r.stderr))
    throw new Error(`simctl boot failed: ${r.stderr.trim()}`);
  const w = await run('xcrun', ['simctl', 'bootstatus', udid, '-b'], { timeoutMs: 180_000 });
  if (w.code !== 0) throw new Error(`simctl bootstatus failed: ${w.stderr.trim()}`);
}

/** iOS's own one-time keyboard introduction ("Speed up your typing by sliding your finger across the letters…") covers
 * the keyboard the first time a fresh phone shows it (gate-1028b: 3 of 50 runs lost calls to it and typed a stray letter
 * under it). Marked as seen, as on any phone past its first day (ios-kb-intro-probe2.sh: shown on a new simulator,
 * not shown with this set first). Idempotent; a failure only leaves the introduction possible. */
export async function skipKeyboardIntro(udid: string): Promise<void> {
  await run(
    'xcrun',
    [
      'simctl',
      'spawn',
      udid,
      'defaults',
      'write',
      'com.apple.keyboard.preferences',
      'DidShowContinuousPathIntroduction',
      '-bool',
      'true',
    ],
    { timeoutMs: 15_000 },
  ).catch(() => undefined);
}

/** iPadOS 26 and later: apps in full screen. A fresh iPad starts in Windowed Apps, where an app is a window that a swipe can
 *  drag away while the accessibility tree still shows it in front (qf1101, iPad 26: Swipes dragged QA Lab off the screen,
 *  device activate did nothing, the run spent its calls). Settings › Multitasking & Gestures › Full-Screen Apps writes
 *  these two SpringBoard keys (multitask-probe 2026-11-01); the simulator is rebooted to take them up (below) —
 *  only when they are not set already. Returns whether it changed anything. */
export async function fullScreenApps(udid: string): Promise<boolean> {
  const sb = ['simctl', 'spawn', udid, 'defaults'] as const;
  const cur = await run(
    'xcrun',
    [...sb, 'read', 'com.apple.springboard', 'SBMedusaMultitaskingEnabled'],
    { timeoutMs: 15_000 },
  ).catch(() => null);
  if (cur?.code === 0 && cur.stdout.trim() === '0') return false;
  for (const k of ['SBMedusaMultitaskingEnabled', 'SBChamoisWindowingEnabled'])
    await run('xcrun', [...sb, 'write', 'com.apple.springboard', k, '-bool', 'false'], {
      timeoutMs: 15_000,
    });
  // Taken up by a reboot, not a SpringBoard restart: after the restart the iPad no longer turned at all (WebDriverAgent
  // "Unable To Rotate Device"; qg1102 iPad 26 device-display, both rounds). After a reboot it turned (window 1180×820) —
  // ipad-rotate-probe, iPad 26, 2026-11-02.
  await run('xcrun', ['simctl', 'shutdown', udid], { timeoutMs: 60_000 }).catch(() => undefined);
  await boot(udid);
  return true;
}

export async function shutdown(udid: string): Promise<void> {
  await run('xcrun', ['simctl', 'shutdown', udid], { timeoutMs: 60_000 });
}

export async function install(udid: string, appPath: string): Promise<void> {
  const r = await run('xcrun', ['simctl', 'install', udid, appPath], { timeoutMs: 180_000 });
  if (r.code !== 0) throw new Error(`simctl install failed: ${r.stderr.trim()}`);
}
export async function uninstall(udid: string, bundleId: string): Promise<void> {
  await run('xcrun', ['simctl', 'uninstall', udid, bundleId], { timeoutMs: 60_000 });
}

export async function launch(
  udid: string,
  bundleId: string,
  opts: { args?: string[]; env?: Record<string, string> } = {},
): Promise<number | null> {
  // simctl passes SIMCTL_CHILD_* variables into the app's environment; extra argv follow the bundle id.
  const env = Object.fromEntries(
    Object.entries(opts.env ?? {}).map(([k, v]) => [`SIMCTL_CHILD_${k}`, v]),
  );
  const r = await runWithEnv(
    'xcrun',
    ['simctl', 'launch', udid, bundleId, ...(opts.args ?? [])],
    env,
    60_000,
  );
  if (r.code !== 0) throw new Error(`simctl launch failed: ${r.stderr.trim()}`);
  const m = /:\s*(\d+)\s*$/.exec(r.stdout.trim());
  return m ? Number(m[1]) : null;
}
function runWithEnv(cmd: string, args: string[], env: Record<string, string>, timeoutMs: number) {
  return new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
    const child = start(cmd, args, { env });
    let out = '';
    let err = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      out += d;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d: string) => {
      err += d;
    });
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(t);
      resolve({ stdout: out, stderr: err, code: code ?? 1 });
    });
  });
}

export async function terminate(udid: string, bundleId: string): Promise<void> {
  await run('xcrun', ['simctl', 'terminate', udid, bundleId], { timeoutMs: 30_000 });
}
export async function openUrl(udid: string, url: string): Promise<void> {
  const r = await run('xcrun', ['simctl', 'openurl', udid, url], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`simctl openurl failed: ${r.stderr.trim()}`);
}
export async function privacy(
  udid: string,
  action: 'grant' | 'revoke' | 'reset',
  service: string,
  bundleId: string,
): Promise<void> {
  const r = await run('xcrun', ['simctl', 'privacy', udid, action, service, bundleId], {
    timeoutMs: 30_000,
  });
  if (r.code !== 0) throw new Error(`simctl privacy failed: ${r.stderr.trim()}`);
}

export async function screenshotPng(udid: string): Promise<Buffer> {
  const file = path.join(os.tmpdir(), `qa-shot-${udid}-${Date.now()}.png`);
  // Through the kept-open AXe daemon (~35 ms) when it is there; simctl (~0.5 s) otherwise.
  const d = await axedCall(udid, ['screenshot', '--output', file], 30_000);
  if (d?.code === 0) {
    const bytes = await fs.readFile(file).catch(() => null);
    await fs.unlink(file).catch(() => undefined);
    if (bytes?.length) return bytes;
  }
  const r = await run('xcrun', ['simctl', 'io', udid, 'screenshot', '--type=png', file], {
    timeoutMs: 30_000,
  });
  if (r.code !== 0) throw new Error(`simctl screenshot failed: ${r.stderr.trim()}`);
  const bytes = await fs.readFile(file);
  await fs.unlink(file).catch(() => undefined);
  return bytes;
}

/** Foreground app + pid, from `simctl spawn launchctl` is unreliable; use `simctl listapps`-independent probe via `appinfo`. */
export async function appState(
  udid: string,
  bundleId: string,
): Promise<{ installed: boolean; running: boolean; pid?: number }> {
  const r = await run('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'list'], {
    timeoutMs: 30_000,
  });
  const line = r.stdout.split('\n').find((l) => l.includes(`UIKitApplication:${bundleId}`));
  const pid = line ? Number(line.trim().split(/\s+/)[0]) : NaN;
  const apps = await run('xcrun', ['simctl', 'listapps', udid], { timeoutMs: 30_000 });
  return {
    installed: apps.stdout.includes(`"${bundleId}"`),
    running: Number.isFinite(pid) && pid > 0,
    pid: Number.isFinite(pid) && pid > 0 ? pid : undefined,
  };
}

/** The installed apps with the names the Home Screen shows (system apps included). */
export async function installedApps(
  udid: string,
): Promise<Array<{ id: string; name: string; alt?: string }>> {
  const r = await run('xcrun', ['simctl', 'listapps', udid], { timeoutMs: 30_000 });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-apps-')),
    f = path.join(dir, 'apps.plist');
  try {
    await fs.writeFile(f, r.stdout);
    const j = await run('plutil', ['-convert', 'json', '-o', '-', f], { timeoutMs: 15_000 });
    const apps = JSON.parse(j.stdout) as Record<
      string,
      { CFBundleDisplayName?: string; CFBundleName?: string }
    >;
    return Object.entries(apps).map(([id, a]) => ({
      id,
      name: a.CFBundleDisplayName ?? a.CFBundleName ?? id,
      ...(a.CFBundleName && a.CFBundleName !== a.CFBundleDisplayName
        ? { alt: a.CFBundleName }
        : {}),
    }));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** CFBundleExecutable of an installed app (its process name in the unified log). */
export async function bundleExecutable(
  udid: string,
  bundleId: string,
): Promise<string | undefined> {
  const r = await run('xcrun', ['simctl', 'listapps', udid], { timeoutMs: 30_000 });
  const i = r.stdout.indexOf(`"${bundleId}" =`);
  if (i < 0) return undefined;
  const block = r.stdout.slice(i, r.stdout.indexOf('\n    };', i) + 1);
  return /CFBundleExecutable = "?([^";\n]+)"?;/.exec(block)?.[1];
}

/** The names iOS shows for an installed app (CFBundleDisplayName, CFBundleName): the accessibility tree's Application root carries one of them. */
export async function bundleNames(udid: string, bundleId: string): Promise<string[]> {
  const r = await run('xcrun', ['simctl', 'appinfo', udid, bundleId], { timeoutMs: 30_000 });
  const names = [/CFBundleDisplayName = "?([^";\n]+)"?;/, /CFBundleName = "?([^";\n]+)"?;/]
    .map((re) => re.exec(r.stdout)?.[1]?.trim())
    .filter((n): n is string => !!n);
  return [...new Set(names)];
}

export class SimVideo {
  private child: ChildProcess | null = null;
  private file = '';
  private watch: TurnWatch | null = null;
  /** `turned`: the device is in landscape (the hardware's flag). The simulator records the portrait screen, a turned
   *  screen lying on its side in it; stop() sets those stretches upright (orient-video). */
  constructor(
    private readonly udid: string,
    private readonly turned?: () => boolean,
  ) {}
  /** Resolves once simctl reports "Recording started" (so the caller's clock matches the video's time 0); after 4 s at most. */
  async start(path: string): Promise<void> {
    this.file = path;
    // The run's starting orientation is set through WebDriverAgent before the recording starts, before the hardware
    // flag knows it: ask WebDriverAgent (when it runs).
    let initial: boolean | undefined;
    if (this.turned) {
      const { wdaFor } = await import('./wda.js');
      const w = wdaFor(this.udid);
      if (await w.isRunning().catch(() => false))
        initial = /LANDSCAPE/i.test(await w.orientationNow().catch(() => ''));
    }
    const c = (this.child = start('xcrun', [
      'simctl',
      'io',
      this.udid,
      'recordVideo',
      '--codec=h264',
      '--force',
      path,
    ]));
    return new Promise<void>((r) => {
      const go = () => {
        if (this.turned && !this.watch) {
          this.watch = new TurnWatch(this.turned);
          this.watch.start(Date.now(), initial);
        }
        r();
      };
      const t = setTimeout(go, 4000),
        on = (d: Buffer) => {
          if (/Recording started/i.test(String(d))) {
            clearTimeout(t);
            go();
          }
        };
      c.stdout?.on('data', on);
      c.stderr?.on('data', on);
      c.once('exit', () => {
        clearTimeout(t);
        r();
      });
    });
  }
  async stop(): Promise<void> {
    this.watch?.stop();
    if (this.child) {
      await stopGracefully(this.child, 10_000);
      this.child = null;
    }
    if (this.watch?.everTurned && this.file) {
      const size = await videoSize(this.file);
      if (size) await composeUpright(simPieces(this.file, size, this.watch.marks), this.file);
    }
    this.watch = null;
  }
}

/** `log stream` for the app's process; returns the child, lines accumulate on `lines`. */
export class SimLog {
  private child: ChildProcess | null = null;
  readonly lines: string[] = [];
  private predicate: string;
  /** Lifecycle lines about the app (launch / terminate / exit / crash, errors, faults) plus the app process's own log. "Df" in compact style is Default level, so levels don't filter the RunningBoard chatter — the predicate does. */
  constructor(
    private readonly udid: string,
    private readonly appId?: string,
    predicate?: string,
  ) {
    this.predicate =
      predicate ??
      (appId
        ? `(eventMessage CONTAINS "${appId}" AND (eventMessage CONTAINS[c] "launch" OR eventMessage CONTAINS[c] "terminat" OR eventMessage CONTAINS[c] "exit" OR eventMessage CONTAINS[c] "crash" OR eventMessage CONTAINS[c] "install" OR messageType == error OR messageType == fault))`
        : 'subsystem == "com.apple.runningboard"');
  }
  async withAppProcess(): Promise<this> {
    if (!this.appId) return this;
    const exe = await bundleExecutable(this.udid, this.appId);
    if (exe) this.predicate = `(${this.predicate}) OR process == "${exe}"`;
    return this;
  }
  start(): void {
    // --level default drops Info/Debug chatter (RunningBoard assertions etc.); lifecycle, errors and faults remain.
    this.child = start('xcrun', [
      'simctl',
      'spawn',
      this.udid,
      'log',
      'stream',
      '--style',
      'compact',
      '--level',
      'default',
      '--predicate',
      this.predicate,
    ]);
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (c: string) => {
      for (const l of c.split('\n')) if (l.trim()) this.lines.push(l);
    });
  }
  drain(): string[] {
    return this.lines.splice(0, this.lines.length);
  }
  async stop(): Promise<void> {
    if (this.child) {
      await stopGracefully(this.child);
      this.child = null;
    }
  }
}

/** Calendar events in the simulator's calendar database (read on the Mac; the simulator's data is a folder there). */
export async function calendarEvents(
  udid: string,
): Promise<import('./android.js').CalendarEvent[]> {
  const db = path.join(
    os.homedir(),
    'Library/Developer/CoreSimulator/Devices',
    udid,
    'data/Library/Calendar/Calendar.sqlitedb',
  );
  // Read-only queries; retried, as the simulator's calendar daemon may be writing (WAL) at that moment.
  let r = { code: 1, stdout: '', stderr: '' };
  for (let i = 0; i < 4 && r.code !== 0; i++) {
    if (i) await new Promise((res) => setTimeout(res, 700));
    r = await run(
      'sqlite3',
      [
        '-separator',
        '\t',
        db,
        "select ci.summary, ci.start_date, ci.end_date, ifnull(ci.start_tz,''), ifnull(c.title,'') from CalendarItem ci left join Calendar c on c.ROWID = ci.calendar_id order by ci.start_date",
      ],
      { timeoutMs: 15_000 },
    );
  }
  if (r.code !== 0) throw new Error(`calendar database: ${r.stderr.trim().slice(0, 200)}`);
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [title, s, e, tz, cal] = l.split('\t');
      return {
        title: title ?? '',
        start: (Number(s) + 978307200) * 1000,
        end: (Number(e) + 978307200) * 1000,
        tz: !tz || tz.startsWith('_') ? 'UTC' : tz,
        calendar: cal ?? '',
      };
    });
}

/** The simulator's contacts, read from its address book database (proof a contact was saved; seeding is simctl addmedia). */
export async function contacts(udid: string): Promise<import('./seed.js').Contact[]> {
  const db = path.join(
    os.homedir(),
    'Library/Developer/CoreSimulator/Devices',
    udid,
    'data/Library/AddressBook/AddressBook.sqlitedb',
  );
  let r = { code: 1, stdout: '', stderr: '' };
  for (let i = 0; i < 4 && r.code !== 0; i++) {
    if (i) await new Promise((res) => setTimeout(res, 700));
    r = await run(
      'sqlite3',
      [
        '-separator',
        '\t',
        db,
        "select trim(coalesce(p.First,'')||' '||coalesce(p.Last,'')), (select value from ABMultiValue m where m.record_id=p.ROWID and m.property=3 limit 1), (select value from ABMultiValue m where m.record_id=p.ROWID and m.property=4 limit 1) from ABPerson p order by p.ROWID",
      ],
      { timeoutMs: 10_000 },
    );
  }
  if (r.code !== 0) throw new Error(`contacts database: ${r.stderr.trim().slice(0, 200)}`);
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [name, phone, email] = l.split('\t');
      return { name: name ?? '', ...(phone ? { phone } : {}), ...(email ? { email } : {}) };
    });
}
