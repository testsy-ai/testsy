// Android emulator lifecycle and evidence via `adb` / `emulator`. Used by every Android adapter.
import { type ChildProcess } from 'node:child_process';
import { existsSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { run, runBinary, start, stopGracefully } from '../util/exec.js';
import { ANDROID_LOG_FILTER } from './app-errors.js';
import { TurnWatch, composeUpright } from './orient-video.js';

export type AdbDevice = { serial: string; state: string };

export async function listDevices(): Promise<AdbDevice[]> {
  const r = await run('adb', ['devices'], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`adb devices failed: ${r.stderr.trim()}`);
  return r.stdout
    .split('\n')
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 2 && p[0])
    .map(([serial, state]) => ({ serial: serial!, state: state! }));
}

export async function adb(serial: string, args: string[], timeoutMs = 60_000) {
  return run('adb', ['-s', serial, ...args], { timeoutMs });
}
/** The device's own screen as a viewport string ("2560x1600@2"): its size (an override first) and density / 160, in its
 *  natural orientation. A tablet is not the default phone (1080x2400@2.625): with that, edge swipes, scrolls and tapAt
 *  points landed in the middle of a tablet's screen or off it (2026-10-30). Null when the device does not answer. */
export async function viewportOf(serial: string): Promise<string | null> {
  const s = (await adb(serial, ['shell', 'wm size'], 10_000).catch(() => null))?.stdout ?? '',
    d = (await adb(serial, ['shell', 'wm density'], 10_000).catch(() => null))?.stdout ?? '';
  const m = /Override size: (\d+)x(\d+)/.exec(s) ?? /Physical size: (\d+)x(\d+)/.exec(s),
    k = /Override density: (\d+)/.exec(d) ?? /Physical density: (\d+)/.exec(d);
  return m && k ? `${m[1]}x${m[2]}@${Math.round((Number(k[1]) / 160) * 1000) / 1000}` : null;
}

export async function waitForBoot(serial: string, timeoutMs = 180_000): Promise<void> {
  const started = Date.now();
  await adb(serial, ['wait-for-device'], timeoutMs);
  while (Date.now() - started < timeoutMs) {
    const r = await adb(serial, ['shell', 'getprop', 'sys.boot_completed'], 10_000);
    if (r.stdout.trim() === '1') return;
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error('android boot timed out');
}

// Installed as a person installs it: no runtime permission granted (-g granted them all, so an app's own permission
// prompts never showed after a reset and "Location: granted" came before it was asked — bench qalab-1026).
export async function install(serial: string, apkPath: string): Promise<void> {
  let r = await adb(serial, ['install', '-r', apkPath], 300_000);
  // A long-lived test emulator fills up (app caches, media): free the caches once and retry before failing the run.
  if (/INSUFFICIENT_STORAGE/.test(r.stderr + r.stdout)) {
    await adb(serial, ['shell', 'pm', 'trim-caches', '999G'], 60_000).catch(() => undefined);
    r = await adb(serial, ['install', '-r', apkPath], 300_000);
  }
  if (r.code !== 0 || /Failure/.test(r.stdout))
    throw new Error(`adb install failed: ${(r.stderr + r.stdout).trim()}`);
}
export async function uninstall(serial: string, pkg: string): Promise<void> {
  await adb(serial, ['uninstall', pkg]);
}
export async function clearData(serial: string, pkg: string): Promise<void> {
  await adb(serial, ['shell', 'pm', 'clear', pkg]);
  // `pm clear` leaves the app's shared-storage folders (apps keep collections, exports and media there); a fresh run
  // must not inherit them. Best effort: the shell may not reach every path on every API level.
  for (const d of [
    `/sdcard/Android/data/${pkg}`,
    `/sdcard/Android/media/${pkg}`,
    `/sdcard/Android/obb/${pkg}`,
  ])
    await adb(serial, ['shell', 'rm', '-rf', d]).catch(() => undefined);
}
export async function grant(serial: string, pkg: string, permission: string): Promise<void> {
  await adb(serial, ['shell', 'pm', 'grant', pkg, permission]);
}

export async function resolveMainActivity(
  serial: string,
  pkg: string,
): Promise<string | undefined> {
  const r = await adb(
    serial,
    ['shell', 'cmd', 'package', 'resolve-activity', '--brief', pkg],
    15_000,
  );
  const line = r.stdout
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith(pkg + '/'));
  return line?.slice(pkg.length + 1);
}

/** Lock the display's rotation (0–3, from the device's own orientation) so it holds: `cmd window user-rotation lock`
 *  applies at once; setting user_rotation through Settings changed nothing until something redrew the screen (Android
 *  16: the settings read lock 1 while the display stayed ROTATION_0 — rot9 probe on android-bench-1, 2026-11-02).
 *  Settings where the command is missing (older versions). */
export async function lockRotation(serial: string, r: number): Promise<void> {
  const x = await adb(serial, ['shell', `cmd window user-rotation lock ${r}`], 10_000).catch(
    () => null,
  );
  if (x && x.code === 0 && !/Unknown|Error|usage/i.test(x.stdout + x.stderr)) return;
  await adb(serial, ['shell', 'settings put system accelerometer_rotation 0'], 10_000);
  await adb(serial, ['shell', `settings put system user_rotation ${r}`], 10_000);
}
/** Bring an app to the front as the launcher does (its launcher activity, the existing task resumed) — not `monkey`: it
 *  thaws the display's rotation when it ends (rot9 probe: after a monkey launch accelerometer_rotation went back to 1 and
 *  the display to its own orientation), undoing any turn the run made. */
export async function launcherStart(
  serial: string,
  pkg: string,
): Promise<{ code: number; out: string }> {
  const comp = (
    await adb(
      serial,
      [
        'shell',
        `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${pkg}`,
      ],
      15_000,
    ).catch(() => null)
  )?.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith(pkg + '/'))
    .pop();
  const r = comp
    ? await adb(
        serial,
        [
          'shell',
          `am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -f 0x10200000 -n ${comp}`,
        ],
        20_000,
      )
    : await adb(
        serial,
        ['shell', `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`],
        20_000,
      );
  const out = r.stdout + r.stderr;
  return {
    code: r.code !== 0 || /Error|No activities found|monkey aborted/i.test(out) ? 1 : 0,
    out: comp ? out : out.replace('monkey', 'monkey'),
  };
}
/** Launch via an explicit intent so extras can be passed (`--ez`/`--es`/`--ei`); else as the launcher does (launcherStart). */
export async function launch(
  serial: string,
  pkg: string,
  opts: { activity?: string; extras?: Record<string, string | number | boolean> } = {},
): Promise<void> {
  const activity =
    opts.activity ??
    (opts.extras && Object.keys(opts.extras).length
      ? await resolveMainActivity(serial, pkg)
      : undefined);
  const extras = Object.entries(opts.extras ?? {}).flatMap(([k, v]) =>
    typeof v === 'boolean'
      ? ['--ez', k, String(v)]
      : typeof v === 'number'
        ? Number.isInteger(v)
          ? ['--ei', k, String(v)]
          : ['--ef', k, String(v)]
        : ['--es', k, v],
  );
  if (!activity) {
    const l = await launcherStart(serial, pkg);
    if (l.code !== 0) throw new Error(`launch failed: ${l.out.trim().slice(0, 300)}`);
    return;
  }
  const r = await adb(serial, [
    'shell',
    'am',
    'start',
    '-W',
    '-n',
    `${pkg}/${activity}`,
    ...extras,
  ]);
  if (r.code !== 0 || /Error/.test(r.stdout))
    throw new Error(`launch failed: ${(r.stderr + r.stdout).trim().slice(0, 300)}`);
}
export async function forceStop(serial: string, pkg: string): Promise<void> {
  await adb(serial, ['shell', 'am', 'force-stop', pkg]);
}
export async function openUrl(serial: string, url: string): Promise<void> {
  const r = await adb(serial, [
    'shell',
    'am',
    'start',
    '-W',
    '-a',
    'android.intent.action.VIEW',
    '-d',
    url,
  ]);
  if (r.code !== 0) throw new Error(`openUrl failed: ${(r.stderr + r.stdout).trim()}`);
}

/** Before a run: keep the screen on, drop the keyguard, wake. A lock screen mid-run looks like a frozen app to the tree. */
/** The emulator's adb transport flaps for a few seconds after an install or a driver reconnect ("device offline"): wait for it. */
export async function waitOnline(serial: string, maxMs = 45_000): Promise<void> {
  const until = Date.now() + maxMs;
  while (Date.now() < until) {
    const r = await adb(serial, ['get-state'], 5_000).catch(() => null);
    if (r && r.code === 0 && r.stdout.trim() === 'device') return;
    await new Promise((res) => setTimeout(res, 2000));
  }
  throw new Error(`device ${serial} is not online`);
}

export async function prepareForRun(serial: string): Promise<void> {
  await adb(serial, ['shell', 'svc', 'power', 'stayon', 'true'], 10_000);
  await adb(
    serial,
    ['shell', 'settings', 'put', 'system', 'screen_off_timeout', '2147483647'],
    10_000,
  );
  await adb(serial, ['shell', 'input', 'keyevent', '224'], 10_000); // KEYCODE_WAKEUP
  await adb(serial, ['shell', 'wm', 'dismiss-keyguard'], 10_000);
  await adb(serial, ['shell', 'cmd', 'statusbar', 'collapse'], 10_000); // a notification shade left open covers the app
  await adb(serial, ['shell', 'input', 'keyevent', '3'], 10_000); // home: leftover apps from earlier runs must not sit behind the app under test
  // Standard test-device setup: animations off. Continuous animations (a Flutter "radar", spinners) keep the
  // accessibility layer from ever going idle — uiautomator dump fails with "could not get idle state" and Maestro waits
  // 10–20 s per command for the screen to settle. Flutter honours the platform flag and disables its own animations.
  for (const k of [
    'window_animation_scale',
    'transition_animation_scale',
    'animator_duration_scale',
  ])
    await adb(serial, ['shell', 'settings', 'put', 'global', k, '0'], 10_000).catch(
      () => undefined,
    );
  // Taps are drawn by the engine on the recording (red ripple, as on iOS and web) and by the live viewer; the system's
  // own touch dots stay off so each tap is marked once (snapshots saved with them on are switched off here).
  await adb(serial, ['shell', 'settings', 'put', 'system', 'show_touches', '0'], 10_000).catch(
    () => undefined,
  );
  await ensureLocalCalendar(serial).catch(() => undefined);
}

/** A phone always has a calendar; a test emulator without a Google account has none, and an app's "add to calendar"
 *  would have nowhere to save. A local "Phone" calendar is created (as a sync adapter, which the shell may do) when
 *  the device has no calendar at all. */
export async function ensureLocalCalendar(serial: string): Promise<void> {
  const q = await adb(
    serial,
    [
      'shell',
      'content',
      'query',
      '--uri',
      'content://com.android.calendar/calendars',
      '--projection',
      '_id',
    ],
    10_000,
  );
  if (/Row: \d/.test(q.stdout)) return;
  await adb(
    serial,
    [
      'shell',
      `content insert --uri 'content://com.android.calendar/calendars?caller_is_syncadapter=true&account_name=Phone&account_type=LOCAL' --bind account_name:s:Phone --bind account_type:s:LOCAL --bind name:s:Phone --bind calendar_displayName:s:Phone --bind calendar_access_level:i:700 --bind ownerAccount:s:Phone --bind visible:i:1 --bind sync_events:i:1 --bind calendar_color:i:-16776961`,
    ],
    10_000,
  );
}

/** Calendar events on the device (title, start, end, time zone, calendar), from the calendar provider. */
export async function calendarEvents(serial: string): Promise<CalendarEvent[]> {
  const r = await adb(
    serial,
    [
      'shell',
      'content query --uri content://com.android.calendar/events --projection title:dtstart:dtend:eventTimezone:calendar_displayName --where deleted=0',
    ],
    15_000,
  );
  return r.stdout
    .split('\n')
    .filter((l) => l.startsWith('Row:'))
    .map((l) => {
      const f = (k: string) =>
        new RegExp(`(?:^|, )${k}=(.*?)(?=, [a-zA-Z_]+=|$)`).exec(l.replace(/^Row: \d+ /, ''))?.[1];
      const tz = f('eventTimezone') ?? 'UTC';
      return {
        title: f('title') ?? '',
        start: Number(f('dtstart')),
        end: Number(f('dtend')),
        tz: tz === 'NULL' ? 'UTC' : tz,
        calendar: f('calendar_displayName') ?? '',
      };
    });
}
export type CalendarEvent = {
  title: string;
  start: number;
  end: number;
  tz: string;
  calendar: string;
};
/** "Gesture Lab review — Sun 18 Oct 2026 10:00–11:00 (Australia/Sydney), calendar Phone". */
export function describeEvent(e: CalendarEvent, now = Date.now()): string {
  const tz = (() => {
    try {
      new Intl.DateTimeFormat('en-AU', { timeZone: e.tz });
      return e.tz;
    } catch {
      return 'UTC';
    }
  })();
  const day = new Intl.DateTimeFormat('en-AU', {
    timeZone: tz,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(e.start);
  const hm = (t: number) =>
    new Intl.DateTimeFormat('en-AU', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(t);
  const dayKey = (t: number) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(t);
  const diff = Math.round((Date.parse(dayKey(e.start)) - Date.parse(dayKey(now))) / 86_400_000);
  const rel =
    diff === 0
      ? 'today'
      : diff === 1
        ? 'tomorrow'
        : diff === -1
          ? 'yesterday'
          : diff > 0
            ? `in ${diff} days`
            : `${-diff} days ago`;
  return `${e.title || '(no title)'} — ${day} (${rel}) ${hm(e.start)}–${Number.isFinite(e.end) ? hm(e.end) : '?'} (${tz})${e.calendar ? `, calendar ${e.calendar}` : ''}`;
}

/** Only one UiAutomation client may exist per device: Maestro's driver app blocks `uiautomator dump` (it gets "Killed") and vice versa. */
export async function releaseUiAutomation(serial: string): Promise<void> {
  for (const pkg of [
    'dev.mobile.maestro',
    'io.appium.uiautomator2.server',
    'io.appium.uiautomator2.server.test',
    'com.github.uiautomator',
  ])
    await adb(serial, ['shell', 'am', 'force-stop', pkg], 10_000);
  await adb(serial, ['shell', 'pkill', '-f', 'uiautomator'], 10_000);
}

export async function screenshotPng(serial: string): Promise<Buffer> {
  // a busy phone now and then answers with nothing: one more try a moment later
  for (let i = 0; ; i++) {
    const r = await runBinary('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], {
      timeoutMs: 30_000,
    });
    if (r.code === 0 && r.bytes.length > 0) return r.bytes;
    if (i >= 1)
      throw new Error(`screencap failed: ${r.stderr.trim() || `exit ${r.code}, no image`}`);
    await new Promise((res) => setTimeout(res, 1500));
  }
}

export async function appState(
  serial: string,
  pkg: string,
): Promise<{ installed: boolean; running: boolean; pid?: number; foreground: boolean }> {
  const pidr = await adb(serial, ['shell', 'pidof', pkg], 10_000);
  const pid = Number(pidr.stdout.trim().split(/\s+/)[0]);
  const pkgs = await adb(serial, ['shell', 'pm', 'list', 'packages', pkg], 10_000);
  const top = await adb(serial, ['shell', 'dumpsys', 'activity', 'activities'], 20_000);
  const m =
    /topResumedActivity.*?\s([\w.]+)\/[\w.$]+/.exec(top.stdout) ??
    /mResumedActivity.*?\s([\w.]+)\/[\w.$]+/.exec(top.stdout);
  return {
    installed: pkgs.stdout.split('\n').some((l) => l.trim() === `package:${pkg}`),
    running: Number.isFinite(pid) && pid > 0,
    pid: Number.isFinite(pid) && pid > 0 ? pid : undefined,
    foreground: m?.[1] === pkg,
  };
}

/** The resumed activity's package and the affinity of the task it sits in. Another app's screen inside the app's own task
 *  (a Chrome Custom Tab, a share target started without NEW_TASK) has package ≠ app but affinity = app. */
export async function resumedTask(serial: string): Promise<{ pkg?: string; affinity?: string }> {
  return parseResumedTask(
    (await adb(serial, ['shell', 'dumpsys', 'activity', 'activities'], 20_000)).stdout,
  );
}

export function parseResumedTask(dump: string): { pkg?: string; affinity?: string } {
  const r = { stdout: dump };
  const m =
    /topResumedActivity=ActivityRecord\{\S+ \S+ ([\w.]+)\/[\w.$]+ t(\d+)/.exec(r.stdout) ??
    /mResumedActivity: ActivityRecord\{\S+ \S+ ([\w.]+)\/[\w.$]+ t(\d+)/.exec(r.stdout);
  if (!m) return {};
  const t = new RegExp(`Task\\{[0-9a-f]+ #${m[2]} [^\\n]*?A=(?:\\d+:)?([\\w.]+)`).exec(r.stdout);
  return { pkg: m[1], affinity: t?.[1] };
}

export async function foregroundActivity(serial: string): Promise<string | undefined> {
  const r = await adb(serial, ['shell', 'dumpsys', 'activity', 'activities'], 20_000);
  const m =
    /topResumedActivity.*?\s([\w.]+\/[\w.$]+)/.exec(r.stdout) ??
    /mResumedActivity.*?\s([\w.]+\/[\w.$]+)/.exec(r.stdout);
  return m?.[1];
}

/** `adb shell screenrecord` stops at 3 min by default; we chain segments and join them into `basePath` when stopped
 * (the report, the tap overlay and the duration all read that one file). */
export class AdbVideo {
  private child: ChildProcess | null = null;
  private segment = 0;
  private base = '';
  private readonly pulls: Promise<unknown>[] = [];
  readonly segments: string[] = [];
  /** Each segment's start on the video's clock (s) and whether the device was turned then. */
  private readonly starts: Array<{ file: string; t: number; turned: boolean }> = [];
  private stopped = true;
  private zero = 0;
  private physical: { w: number; h: number } | null = null;
  private watch: TurnWatch | null = null;
  /** `turned`: the device is a quarter turn from its own orientation (the hardware's flag). With it, each segment is
   *  recorded at the screen's current shape (--size; screenrecord otherwise keeps the physical frame and draws a turned
   *  screen as a strip across it), a turn ends the segment and starts one in the new shape, and stop() sets the
   *  segments on one frame (orient-video). */
  constructor(
    private readonly serial: string,
    private readonly segmentSec = 180,
    private readonly turned?: () => boolean,
  ) {}
  /** Resolves once screenrecord is really recording (its verbose output starts; ~1 s after the command), so the caller's
   *  clock and the video's time 0 agree (touch rings, captions). Gives up waiting after 5 s. */
  async start(basePath: string): Promise<void> {
    this.stopped = false;
    this.base = basePath;
    let initial: boolean | undefined;
    if (this.turned) {
      const sh = (c: string) =>
        run('adb', ['-s', this.serial, 'shell', c], { timeoutMs: 10_000 }).then(
          (r) => r.stdout,
          () => '',
        );
      const m = /Physical size: (\d+)x(\d+)/.exec(await sh('wm size'));
      if (m) this.physical = { w: Number(m[1]), h: Number(m[2]) };
      // The run's starting orientation is locked before the recording starts (manager.applyStartOrientation), before
      // the hardware flag knows it: read the locked rotation off the device.
      const free = (await sh('settings get system accelerometer_rotation')).trim() === '1',
        rot = Number((await sh('settings get system user_rotation')).trim());
      if (!free && Number.isFinite(rot)) initial = rot % 2 === 1;
    }
    let begun: () => void = () => undefined;
    const started = new Promise<void>((r) => {
      begun = r;
      setTimeout(r, 5000);
    });
    const next = () => {
      if (this.stopped) return;
      const remote = `/sdcard/qa-rec-${this.segment}.mp4`;
      const local = basePath.replace(/\.mp4$/, '') + `-${this.segment}.mp4`;
      this.segments.push(local);
      this.segment++;
      const turned = this.watch ? this.watch.current : (initial ?? this.turned?.() ?? false),
        p = this.physical;
      const size = p ? ['--size', turned ? `${p.h}x${p.w}` : `${p.w}x${p.h}`] : [];
      this.child = start('adb', [
        '-s',
        this.serial,
        'shell',
        'screenrecord',
        '--verbose',
        ...size,
        '--time-limit',
        String(this.segmentSec),
        remote,
      ]);
      this.child.stdout?.once('data', () => {
        if (!this.zero) {
          this.zero = Date.now();
          if (this.turned) {
            this.watch = new TurnWatch(this.turned, () => this.cut());
            this.watch.start(this.zero, turned);
          }
        }
        this.starts.push({ file: local, t: (Date.now() - this.zero) / 1000, turned });
        begun();
      });
      this.child.stdout?.resume();
      this.child.stderr?.resume();
      this.child.once('exit', () => {
        // The next segment starts at once (no gap in the video); this one is pulled meanwhile. stop() waits for all pulls.
        if (!this.stopped) next();
        this.pulls.push(
          (async () => {
            await run('adb', ['-s', this.serial, 'pull', remote, local], { timeoutMs: 120_000 });
            await run('adb', ['-s', this.serial, 'shell', 'rm', remote]);
          })(),
        );
      });
    };
    next();
    return started;
  }
  /** The device turned: end this segment (the next starts in the new shape). */
  private cut() {
    if (!this.stopped && this.child && this.physical)
      void run('adb', ['-s', this.serial, 'shell', 'pkill', '-INT', 'screenrecord'], {
        timeoutMs: 10_000,
      }).catch(() => undefined);
  }
  async stop(join = true): Promise<void> {
    this.stopped = true;
    this.watch?.stop();
    if (this.child) {
      const c = this.child;
      this.child = null;
      await new Promise((r) => setTimeout(r, 1500));
      // Stop screenrecord on the device, so it finishes writing the file before `adb shell` exits and the pull starts.
      // (Interrupting the local adb instead let the pull race the device's final write: the last segment was cut off.)
      const exited = new Promise<boolean>((r) => {
        if (c.exitCode !== null || c.signalCode !== null) return r(true);
        c.once('exit', () => r(true));
        setTimeout(() => r(false), 15_000);
      });
      await run('adb', ['-s', this.serial, 'shell', 'pkill', '-INT', 'screenrecord'], {
        timeoutMs: 10_000,
      });
      if (!(await exited)) await stopGracefully(c, 10_000);
    }
    await new Promise((r) => setTimeout(r, 200));
    await Promise.all(this.pulls);
    if (!this.base || !join) return;
    const parts = this.starts.filter((s) => existsSync(s.file) && statSync(s.file).size > 0);
    // Segments of more than one shape: set on one frame, each lasting until the next began (the run's clock).
    if (this.physical && new Set(parts.map((s) => s.turned)).size > 1) {
      const p = this.physical,
        pieces = parts.map((s, i) => ({
          file: s.file,
          ss: 0,
          ...(parts[i + 1] ? { dur: parts[i + 1]!.t - s.t } : {}),
          ...(s.turned ? { w: p.h, h: p.w } : { w: p.w, h: p.h }),
        }));
      if (await composeUpright(pieces, this.base)) {
        for (const s of this.segments) rmSync(s, { force: true });
        return;
      }
    }
    await joinSegments(
      this.segments.filter((f) => existsSync(f) && statSync(f).size > 0),
      this.base,
    );
  }
}

/** Join recording segments into one file: one segment is renamed; several are joined without re-encoding (ffmpeg concat).
 * If ffmpeg fails, the first segment becomes the file and the others stay beside it. */
export async function joinSegments(parts: string[], out: string): Promise<boolean> {
  if (!parts.length) return false;
  if (parts.length === 1) {
    renameSync(parts[0]!, out);
    return true;
  }
  const list = out.replace(/\.mp4$/, '') + '-parts.txt';
  writeFileSync(list, concatList(parts));
  const r = await run(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      list,
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      out,
    ],
    { timeoutMs: 300_000 },
  ).catch(() => null);
  rmSync(list, { force: true });
  if (r?.code === 0 && existsSync(out)) {
    for (const p of parts) rmSync(p, { force: true });
    return true;
  }
  rmSync(out, { force: true });
  renameSync(parts[0]!, out);
  return false;
}
/** ffmpeg concat-demuxer list (single quotes escaped as '\''). */
export const concatList = (parts: string[]) =>
  parts.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n';

export class Logcat {
  private child: ChildProcess | null = null;
  readonly lines: string[] = [];
  constructor(
    private readonly serial: string,
    private readonly filter = ANDROID_LOG_FILTER,
  ) {}
  async start(): Promise<void> {
    await adb(this.serial, ['logcat', '-c'], 10_000);
    this.child = start('adb', ['-s', this.serial, 'logcat', '-v', 'time', ...this.filter]);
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

/** The emulator's contacts (contacts provider): proof a contact was saved. */
export async function contacts(serial: string): Promise<import('./seed.js').Contact[]> {
  const r = await adb(
    serial,
    [
      'shell',
      'content query --uri content://com.android.contacts/data --projection raw_contact_id:display_name:mimetype:data1',
    ],
    15_000,
  );
  const by = new Map<string, import('./seed.js').Contact>();
  for (const l of r.stdout.split('\n').filter((x) => x.startsWith('Row:'))) {
    const f = (k: string) =>
      new RegExp(`(?:^|, )${k}=(.*?)(?=, [a-z_0-9]+=|$)`).exec(l.replace(/^Row: \d+ /, ''))?.[1];
    const id = f('raw_contact_id') ?? '',
      c = by.get(id) ?? { name: f('display_name') ?? '' };
    const mt = f('mimetype') ?? '',
      d = f('data1') ?? '';
    if (mt.endsWith('/phone_v2')) c.phone = d;
    else if (mt.endsWith('/email_v2')) c.email = d;
    by.set(id, c);
  }
  return [...by.values()].filter((c) => c.name && c.name !== 'NULL');
}

/** Android: is the notification shade / Quick Settings pulled down? (dumpsys statusbar reports the panel's state.) */
export async function shadeDown(sh: (cmd: string) => Promise<string>): Promise<boolean> {
  const out = await sh('dumpsys statusbar').catch(() => '');
  return (
    /mExpandedVisible=true|mPanelExpanded=true|panelExpanded=true|mState=SHADE|QS_EXPANDED|mShadeExpanded=true/i.test(
      out,
    ) &&
    !/mExpandedVisible=false/.test(out.split('\n').find((l) => /mExpandedVisible/.test(l)) ?? '')
  );
}
