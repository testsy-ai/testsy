// Device-level actions a person does with the phone rather than the app: send the app to the background and back, let
// the OS kill it there (process death), the app switcher, lock / unlock, volume keys, rotation, shake, dark mode, text
// size and location. One implementation per platform, shared by every adapter.
//
// Settings a run changes (appearance, text size, rotation, location) are put back by `restore()` when the surface
// closes: pooled devices are reused by the next run.
import { run, runBinary } from '../util/exec.js';
import * as ios from './ios-sim.js';
import * as android from './android.js';
import { readTree, treeHelperOn } from './tree-android.js';
import { wdaFor, type AuditIssue } from './wda.js';
import { axPress, memoryWarning, volumeButton } from './simkit.js';
import type { AxeElement } from '../adapters/axe/tree.js';
import { getClipboard, play as touchPlay, setClipboard } from './touch-android.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import {
  ANDROID_PERMISSIONS,
  IOS_PRIVACY,
  bundledMedia,
  contactFact,
  isVideo,
  parseContact,
  parseEvent,
  parsePermission,
  parseRoute,
  routeFact,
  samplePng,
  vcard,
} from './seed.js';

import type { DeviceOp } from '../surface.js';
import { textContrast } from './contrast.js';
/** Text with control characters other than tab and line breaks is a binary file's (NUL, backspace, escape...). */
const looksBinary = (t: string) => {
  for (let i = 0; i < t.length; i++) {
    const n = t.charCodeAt(i);
    if (n <= 8 || (n >= 14 && n <= 31)) return true;
  }
  return false;
};
export { DEVICE_OPS, type DeviceOp } from '../surface.js';
export type DeviceAction = { op: DeviceOp; value?: string; ms?: number };

/** What a non-matching biometric answer leaves behind on both platforms: the system keeps the same authentication open
 *  (iOS "Try Face ID Again"/Cancel, Android "Not recognised" in the prompt), so a match answered next completes that same
 *  attempt rather than a new one. */
const NO_MATCH_STAYS_OPEN =
  'Not a match. The phone keeps this same authentication open for another try (iOS: Try Face ID Again / Cancel; Android: the prompt stays up), so a match answered now completes this attempt; to start a new attempt, cancel it first.';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Files under `root` (the app's own storage, on the Mac for a Simulator): a listing, and with `want` the text of the
 *  first file whose name contains it (text files; the size of anything else). */
async function filesReport(root: string, want: string | undefined, label: string): Promise<string> {
  const fs = await import('node:fs');
  const out: Array<{ rel: string; size: number }> = [];
  const walkDir = (d: string, depth: number) => {
    if (depth > 6 || out.length > 400) return;
    let es: import('node:fs').Dirent[] = [];
    try {
      es = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of es) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walkDir(f, depth + 1);
      else if (e.isFile()) {
        try {
          out.push({ rel: path.relative(root, f), size: fs.statSync(f).size });
        } catch {
          /* gone */
        }
      }
    }
  };
  walkDir(root, 0);
  const own = out.filter(
    (f) =>
      !path.basename(f.rel).startsWith('.') &&
      !/^(Library\/(Caches|Saved Application State|SplashBoard|Preferences\/com\.apple\.)|SystemData\/)/.test(
        f.rel,
      ),
  );
  if (want) {
    const hit =
      own.find((f) => path.basename(f.rel).toLowerCase().includes(want.toLowerCase())) ??
      own.find((f) => f.rel.toLowerCase().includes(want.toLowerCase()));
    if (!hit) return `No file matching "${want}" in ${label} (${own.length} files)`;
    const buf = fs.readFileSync(path.join(root, hit.rel)),
      text = buf.subarray(0, 4000).toString('utf8');
    return looksBinary(text.slice(0, 1000))
      ? `${hit.rel}: ${hit.size} bytes (not text)`
      : `${hit.rel} (${hit.size} bytes):\n${text}${buf.length > 4000 ? '\n…' : ''}`;
  }
  return own.length
    ? `${own.length} files in ${label}:\n${own
        .slice(0, 80)
        .map((f) => `${f.rel} (${f.size} B)`)
        .join('\n')}`
    : `No files in ${label}`;
}
const need = (ok: boolean, msg: string) => {
  if (!ok) throw new Error(msg);
};
const isRead = (v: string | undefined) => /^(status|get|read|\?)$/i.test((v ?? '').trim());
const TEXT_IOS: Record<string, string> = {
  small: 'small',
  default: 'large',
  large: 'extra-extra-large',
  largest: 'accessibility-extra-extra-extra-large',
};
const TEXT_ANDROID: Record<string, string> = {
  small: '0.85',
  default: '1.0',
  large: '1.3',
  largest: '2.0',
};
/** A BCP-47 language tag ("fr-FR", "ja", "pt-BR"). */
export function parseLocale(v: string | undefined): { lang: string; region?: string; tag: string } {
  const m = /^([a-z]{2,3})(?:[-_]([A-Z]{2}|\d{3}))?$/.exec((v ?? '').trim());
  need(!!m, `locale needs a language tag such as "fr-FR" or "ja", got "${v ?? ''}"`);
  return { lang: m![1]!, region: m![2], tag: m![2] ? `${m![1]}-${m![2]}` : m![1]! };
}
const sh1 = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** "lat,lon" (decimal degrees). */
export function parseLatLon(v: string | undefined): { lat: number; lon: number } {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(v ?? '');
  const lat = Number(m?.[1]),
    lon = Number(m?.[2]);
  need(
    !!m && Math.abs(lat) <= 90 && Math.abs(lon) <= 180,
    `location needs value "lat,lon" (e.g. "-33.8688,151.2093"), got "${v ?? ''}"`,
  );
  return { lat, lon };
}

/** The phone's events by title + start + end, counted: what was there when the run began. */
export const countEvents = (all: android.CalendarEvent[]) => {
  const m = new Map<string, number>();
  for (const e of all) {
    const k = `${e.title}|${e.start}|${e.end}`;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
};
export const calendarFact = (
  all: android.CalendarEvent[],
  want: string | undefined,
  before?: Map<string, number>,
) => {
  const hits = want ? all.filter((e) => e.title.toLowerCase().includes(want.toLowerCase())) : all;
  // Events already on the phone when the run began are marked: an earlier run's "QA Lab review" read as a duplicate the
  // app had just made (bench qalab-1026r). Same title and times count off one by one.
  const left = new Map(before ?? []);
  const old = (e: android.CalendarEvent) => {
    const k = `${e.title}|${e.start}|${e.end}`,
      n = left.get(k) ?? 0;
    if (n > 0) left.set(k, n - 1);
    return n > 0;
  };
  const marks = hits.map(old);
  // (not .map(android.describeEvent): map passes the index as describeEvent's `now`, which made every event "in ~20,000 days")
  const shown = hits
    .map(
      (e, i) =>
        android.describeEvent(e) + (marks[i] ? ' [already on the phone before this run]' : ''),
    )
    .slice(-12);
  const today = new Intl.DateTimeFormat('en-AU', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(Date.now());
  return (
    (hits.length
      ? `Calendar events${want ? ` matching "${want}"` : ''} (${hits.length}): ${shown.join(' | ')}`
      : `No calendar event${want ? ` matches "${want}"` : ''} on the phone (${all.length} event(s) in total)`) +
    ` [read ${today}]`
  );
};
/** Content for a sample file by its extension (a real minimal PDF, text otherwise). */
function sampleFile(name: string): string | Buffer {
  if (/\.pdf$/i.test(name))
    return Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj 4 0 obj<</Length 44>>stream\nBT /F1 24 Tf 72 700 Td (QA sample file) Tj ET\nendstream endobj 5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
    );
  if (/\.json$/i.test(name)) return JSON.stringify({ qa: 'sample file', name }, null, 1);
  if (/\.csv$/i.test(name)) return 'name,qty\nAlpha,1\nBravo,2\n';
  return `QA sample file: ${name}\n`;
}
/** The HID keyboard usage of a key name (iOS: AXe key / key-combo). */
export function hidKey(name: string): number | null {
  const n = name.trim().toLowerCase();
  const named: Record<string, number> = {
    enter: 40,
    return: 40,
    escape: 41,
    esc: 41,
    delete: 42,
    backspace: 42,
    tab: 43,
    space: 44,
    right: 79,
    left: 80,
    down: 81,
    up: 82,
    cmd: 227,
    command: 227,
    shift: 225,
    alt: 226,
    option: 226,
    ctrl: 224,
    control: 224,
    '-': 45,
    '=': 46,
    ',': 54,
    '.': 55,
    '/': 56,
  };
  if (n in named) return named[n]!;
  if (/^[a-z]$/.test(n)) return 4 + n.charCodeAt(0) - 97;
  if (/^[1-9]$/.test(n)) return 29 + Number(n);
  if (n === '0') return 39;
  const f = /^f([1-9]|10)$/.exec(n);
  if (f) return 57 + Number(f[1]);
  return null;
}
/** The Allow button of iOS's "… Would Like to Send You Notifications" prompt, when it is on the screen: where to tap. */
export function notificationsPromptAllow(els: AxeElement[]): { x: number; y: number } | null {
  if (!els.some((e) => /would like to send you notifications/i.test(String(e.AXLabel ?? ''))))
    return null;
  const b = els.find(
    (e) => e.type === 'Button' && /^allow$/i.test(String(e.AXLabel ?? '').trim()) && e.frame,
  );
  return b ? { x: b.frame!.x + b.frame!.width / 2, y: b.frame!.y + b.frame!.height / 2 } : null;
}
/** A frame w×h against the device's own screen: false when it is that screen, true when it is that screen turned, undefined
 *  when it is neither (within 8 %: a navigation bar or a cutout trims the window; a square-ish screen can't tell). */
export function turnedOf(
  w: number,
  h: number,
  screen: { w: number; h: number },
): boolean | undefined {
  if (
    !(w > 0 && h > 0 && screen.w > 0 && screen.h > 0) ||
    Math.abs(screen.w - screen.h) < Math.min(screen.w, screen.h) * 0.1
  )
    return undefined;
  const near = (a: number, b: number) => Math.abs(a - b) <= b * 0.08;
  if (near(w, screen.w) && near(h, screen.h)) return false;
  if (near(w, screen.h) && near(h, screen.w)) return true;
  return undefined;
}
/** The calendar's events before a run, counted in the background (a second on a phone; read only by the calendar op). */
const countLater = (
  p: Promise<Parameters<typeof countEvents>[0]>,
  set: (m: Map<string, number>) => unknown,
) => void p.then(countEvents).then(set, () => undefined);

export class IosHardware {
  private undo = new Map<string, () => Promise<unknown>>();
  /** Landscape after a rotate: adapters swap their viewport while it is set. */
  landscape = false;
  constructor(
    private readonly udid: string,
    private readonly appId: string,
    private readonly axe: (
      args: string[],
    ) => Promise<{ code: number; stdout: string; stderr: string }>,
    private readonly viewport: { w: number; h: number },
  ) {}
  /** The location route in progress. The engine moves the phone itself, one point a second (simctl location set): the
   *  simulator's own route (simctl location start) stops whenever an XCTest session is open on the phone — WebDriverAgent
   *  for an audit, a pinch or a web page — after 20–60 m of a 156 m route (measured 2026-10-27). */
  private route?: ReturnType<typeof setInterval>;
  private stopRoute() {
    if (this.route) clearInterval(this.route);
    this.route = undefined;
  }
  private driveRoute(points: { lat: number; lon: number }[], speed: number) {
    this.stopRoute();
    const rad = (d: number) => (d * Math.PI) / 180,
      dist = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => {
        const h =
          Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
          Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
        return 2 * 6371000 * Math.asin(Math.sqrt(h));
      };
    const at = (m: number) => {
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1]!,
          b = points[i]!,
          d = dist(a, b);
        if (m <= d) {
          const f = d ? m / d : 1;
          return {
            p: { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f },
            done: false,
          };
        }
        m -= d;
      }
      return { p: points[points.length - 1]!, done: true };
    };
    const t0 = Date.now();
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const { p, done } = at(((Date.now() - t0) / 1000) * speed);
        await this.sim([
          'location',
          this.udid,
          'set',
          `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`,
        ]).catch(() => undefined);
        this.lastLocation = `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
        if (done) this.stopRoute();
      } finally {
        busy = false;
      }
    };
    void tick();
    this.route = setInterval(() => void tick(), 1000);
    this.route.unref?.();
  }
  /** The app's build (.app), when the run installed one: uninstallApp puts it back from here. */
  buildPath?: string;
  private lastLocation?: string;
  /** Xcode's devicectl on this simulator (Xcode 27 lists simulators as CoreDevice devices). */
  private async dctl(args: string[]) {
    const r = await run('xcrun', ['devicectl', 'device', ...args, '-d', this.udid], {
      timeoutMs: 60_000,
    });
    need(
      r.code === 0,
      `devicectl ${args.slice(0, 2).join(' ')}: ${(r.stderr || r.stdout).trim().split('\n').pop()!.slice(0, 200)}`,
    );
    return `${r.stdout}\n${r.stderr}`.trim();
  }
  private async sim(args: string[]) {
    const r = await run('xcrun', ['simctl', ...args], { timeoutMs: 30_000 });
    need(r.code === 0, `simctl ${args[0]}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    return r.stdout.trim();
  }
  private async ax(args: string[]) {
    const r = await this.axe(args);
    need(r.code === 0, `axe ${args[0]}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  }
  /** AXe's own CLI, with the kept-open daemon closed first: while the daemon held the simulator's HID connection,
   *  hardware-keyboard chords (⌘⇧3) took no screenshot, sent either way; the daemon starts again on its next call. */
  private async axCli(args: string[]) {
    (await import('./axed.js')).closeAxed(this.udid); // (its HID connection held, the CLI's chords did not land either)
    const r = await run('axe', [...args, '--udid', this.udid], { timeoutMs: 30_000 });
    need(r.code === 0, `axe ${args[0]}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  }
  // Lock and unlock, measured 2026-10-28 on iOS 27:
  // the 1st lock press locks and turns the display off (the screenshot keeps the last frame, dimmed; the tree lists
  // the lock glyph, id proud-lock); the 2nd wakes it to the Lock Screen; a WebDriverAgent swipe up from the home
  // indicator unlocks. A swipe while the display is off unlocks the tree but leaves the display dark — the screen
  // then never changes again — so wake first. (The AXe CLI ignores an instant press; the daemon's is taken: held 0.2 s.)
  private async lockPress() {
    await this.ax(['button', 'lock', '--duration', '0.2']);
  }
  private async lockScreen() {
    await this.lockPress();
    let els: AxeElement[] = [];
    for (let i = 0; i < 6; i++) {
      await sleep(500);
      els = await this.springboard();
      if (els.some((e) => e.AXUniqueId === 'proud-lock')) return;
    }
    throw new Error(
      `the lock button press did not lock the phone (screen: ${els
        .map((e) => String(e.AXLabel ?? '').trim())
        .filter(Boolean)
        .slice(0, 6)
        .join(' · ')})`,
    );
  }
  private async wakeScreen() {
    await this.lockPress();
    await sleep(1500);
  }
  /** Swipe up from the Lock Screen. It must be gone afterwards; with appFront (the app was in front when the phone was
   *  locked: the lock op) the app must be back in front too. Not otherwise: locked from the Home Screen, the phone comes
   *  back to the Home Screen (gate-1028b swiftui-ios-delivery-widget: liveActivities from the Home Screen failed "did
   *  not come back to the app" and the Live Activities question was never answered). */
  private async unlockScreen(appFront = false) {
    const { w, h } = this.viewport;
    await wdaFor(this.udid).perform([
      {
        start: { x: w / 2, y: h - 5 },
        moves: [
          { x: w / 2, y: h - 24, ms: 200 },
          { x: w / 2, y: h / 2, ms: 400 },
        ],
        holdMs: 30,
      },
    ]);
    await sleep(1200);
    const els = await this.springboard();
    need(
      !els.some((e) => e.AXUniqueId === 'proud-lock'),
      'the swipe up did not leave the Lock Screen (a passcode set?)',
    );
    if (!appFront) return;
    const st = await ios.appState(this.udid, this.appId),
      front = els[0] as (AxeElement & { pid?: number }) | undefined;
    need(
      !st.running || front?.pid === st.pid,
      'the phone did not come back to the app after the swipe up (still on the Lock Screen? a passcode set?)',
    );
  }
  /** Every element AXe reports for the screen (Notification Center and alerts are SpringBoard's). */
  private async springboard(): Promise<AxeElement[]> {
    const r = await this.axe(['describe-ui']);
    const all: AxeElement[] = [];
    const walk = (e: AxeElement) => {
      all.push(e);
      e.children?.forEach(walk);
    };
    try {
      const j = JSON.parse(r.stdout) as AxeElement | AxeElement[];
      (Array.isArray(j) ? j : [j]).forEach(walk);
    } catch {
      /* not JSON: nothing */
    }
    return all;
  }
  private async notificationCenter(close: boolean): Promise<void> {
    const { w, h } = this.viewport,
      wda = wdaFor(this.udid),
      uid = (e: AxeElement) => e.AXUniqueId ?? e.AXIdentifier ?? '';
    if (close) {
      await wda.perform([
        {
          start: { x: w / 2, y: h - 4 },
          moves: [
            { x: w / 2, y: h * 0.75, ms: 120 },
            { x: w / 2, y: h * 0.25, ms: 260 },
          ],
          holdMs: 30,
        },
      ]);
      await sleep(1000);
      return;
    }
    let els: AxeElement[] = [];
    const open = () => els.some((e) => uid(e) === 'SBCoverSheetWindow');
    // Already open (a previous op left it, or the tester pulled it down): no swipe. Otherwise the swipe, then the cover
    // sheet is polled for up to 3 s: one read 1.2 s after the swipe missed it (g1103 UIKit iPhone 18 permissions-notify:
    // "Notification Center did not open" while it was open, and the tester spent 30 actions tapping its cards with
    // touches the Center drops).
    els = await this.springboard();
    // With the app in front, `axe describe-ui` describes the app's window, not SpringBoard: the pulled-down Center is
    // there but invisible to this check ("did not open" on every iPhone 17 rerun, g1103; the 2026-10-27 probe had
    // pressed Home first). So Home first when SpringBoard is not what is described; the press on the card brings the
    // app back with its state, as activate does.
    if (!open() && !els.some((e) => /^SB/.test(uid(e)))) {
      await this.ax(['button', 'home']);
      await sleep(1500);
      els = await this.springboard();
    }
    for (let i = 0; i < 3 && !open(); i++) {
      // (While a banner is up WebDriverAgent can also refuse the gesture: "point.x != INFINITY".)
      const sent = await wda
        .perform([
          {
            start: { x: w * 0.25, y: 3 },
            moves: [
              { x: w * 0.25, y: h * 0.15, ms: 400 },
              { x: w * 0.25, y: h * 0.65, ms: 1300 },
            ],
            holdMs: 60,
          },
        ])
        .then(
          () => true,
          () => false,
        );
      const until = Date.now() + (sent ? 3000 : 1000);
      while (Date.now() < until && !open()) {
        await sleep(600);
        els = await this.springboard();
      }
      if (!open() && !sent) await sleep(2000);
    }
    need(open(), 'Notification Center did not open');
    const cards = els.filter((e) => uid(e) === 'NotificationShortLookView' && e.frame);
    if (cards.length && !cards.some((e) => e.frame!.y + e.frame!.height <= h - 20)) {
      await wda.perform([
        { start: { x: w / 2, y: h * 0.7 }, moves: [{ x: w / 2, y: h * 0.3, ms: 700 }], holdMs: 60 },
      ]);
      await sleep(1000);
    }
  }
  /** Opens the notification whose text contains `want` from Notification Center (an accessibility press on its card);
   *  a fact when it opened the app, null (Notification Center closed again) when no card has that text. A press on a
   *  stack of the app's notifications expands it: the card is then pressed again. */
  private async openFromCentre(want: string): Promise<string | null> {
    await this.notificationCenter(false);
    const find = async () =>
      (await this.springboard())
        .filter(
          (e) =>
            e.frame &&
            e.frame.height > 0 &&
            e.frame.y >= 0 &&
            e.frame.y + e.frame.height <= this.viewport.h &&
            String(e.AXLabel ?? '')
              .toLowerCase()
              .includes(want),
        )
        .sort((x, y) => y.frame!.width * y.frame!.height - x.frame!.width * x.frame!.height)[0];
    let card = await find();
    if (!card) {
      await this.notificationCenter(true).catch(() => undefined);
      return null;
    }
    for (let i = 0; i < 2 && card; i++) {
      const f = card.frame!,
        r = await axPress(this.udid, { x: f.x + f.width / 2, y: f.y + Math.min(f.height / 2, 30) });
      need(
        r.ok,
        `the "${want}" notification is in Notification Center but the accessibility press on it failed: ${r.error ?? 'not pressed'}`,
      );
      await sleep(2000);
      const still = (await this.springboard()).some(
        (e) => (e.AXUniqueId ?? '') === 'SBCoverSheetWindow',
      );
      if (!still)
        return `Opened the notification from Notification Center: ${String(
          card.AXLabel ?? r.label ?? want,
        )
          .replace(/\s+/g, ' ')
          .slice(0, 160)}`;
      card = await find(); // a stack expanded: the card itself now
    }
    await this.notificationCenter(true).catch(() => undefined);
    throw new Error(
      `the "${want}" notification was pressed in Notification Center but the app did not open`,
    );
  }
  /** The notification banner showing over the screen, if any: AXe's tree is the app's, the banner is SpringBoard's and
   *  is read at points (its title line first; only when that is a notification, its text line and frame). Its title
   *  and text, and where to tap it. */
  async banner(): Promise<{
    text: string;
    frame: { x: number; y: number; w: number; h: number };
  } | null> {
    const at = async (y: number) => {
      const r = await this.axe([
        'describe-ui',
        '--point',
        `${Math.round(this.viewport.w / 2)},${y}`,
      ]);
      if (r.code !== 0) return null;
      try {
        const j = JSON.parse(r.stdout) as AxeElement | AxeElement[];
        const e = Array.isArray(j) ? j[0] : j;
        return e?.frame ? e : null;
      } catch {
        return null;
      }
    };
    const isNote = (e: AxeElement | null) =>
      !!e &&
      (/ShortLook|Notification/i.test(e.AXUniqueId ?? '') ||
        ((e as { custom_actions?: string[] }).custom_actions ?? []).includes('Dismiss'));
    const first = await at(74);
    if (!isNote(first)) return null;
    const els = [first!, ...([await at(96), await at(62)].filter(isNote) as AxeElement[])];
    const parts: string[] = [];
    const walk = (x: AxeElement) => {
      for (const v of [x.AXLabel, x.title, x.AXValue]) {
        const t = v == null ? '' : String(v).trim();
        if (t && !parts.some((p) => p.includes(t))) parts.push(t);
      }
      x.children?.forEach(walk);
    };
    els.forEach(walk);
    if (!parts.length) return null;
    const x1 = Math.min(...els.map((e) => e.frame!.x)),
      y1 = Math.min(...els.map((e) => e.frame!.y)),
      x2 = Math.max(...els.map((e) => e.frame!.x + e.frame!.width)),
      y2 = Math.max(...els.map((e) => e.frame!.y + e.frame!.height));
    return { text: parts.join(', '), frame: { x: x1, y: y1, w: x2 - x1, h: y2 - y1 } };
  }
  /** Returns a device fact when the op reads one (the notifications listed or opened). */
  async act(a: DeviceAction): Promise<string | void> {
    // Text "status" reads a setting instead of changing it (what the app should now be showing).
    if (isRead(a.value))
      switch (a.op) {
        case 'appearance':
          return `Appearance: ${await this.sim(['ui', this.udid, 'appearance'])}`;
        case 'contrast':
          return `Increase Contrast: ${await this.sim(['ui', this.udid, 'increase_contrast'])}`;
        case 'textSize':
          return `Text size: ${await this.sim(['ui', this.udid, 'content_size'])}`;
        case 'screenReader':
          return `VoiceOver: ${/currently enabled/i.test(await this.dctl(['info', 'voiceover'])) ? 'on' : 'off'}`;
        case 'location':
          return `Simulated location: ${this.lastLocation ?? 'none set in this run (the Simulator reports none, or the last one set before)'}`;
        case 'biometric': {
          const r = await run(
            'xcrun',
            [
              'simctl',
              'spawn',
              this.udid,
              'notifyutil',
              '-g',
              'com.apple.BiometricKit.enrollmentChanged',
            ],
            { timeoutMs: 15_000 },
          );
          return `Face ID: ${/\s1\s*$/.test(r.stdout) ? 'enrolled' : 'not enrolled'}`;
        }
        default:
          break;
      }
    switch (a.op) {
      case 'background':
        await this.ax(['button', 'home']);
        await sleep(a.ms ?? 3000);
        await ios.launch(this.udid, this.appId, { args: this.launchArgs, env: this.launchEnv });
        return;
      case 'killInBackground':
        await this.ax(['button', 'home']);
        await sleep(1000);
        await ios.terminate(this.udid, this.appId);
        await sleep(a.ms ?? 1000);
        await ios.launch(this.udid, this.appId, { args: this.launchArgs, env: this.launchEnv });
        return;
      // A double press of the home button (the simulator keeps it even on Face ID models).
      case 'appSwitcher':
        await this.ax(['batch', '--step', 'button home', '--step', 'button home']);
        await sleep(800);
        return;
      // Swipe along the bottom edge: back to the app used before (and again: the one before that). A finger that first
      // rests on the home indicator — a short nudge up (200 ms), then across (600 ms) — is taken; a straight quick swipe
      // along the edge is not (WebDriverAgent or AXe: QA Lab stayed in front; probe 2026-10-27, the slow start brought
      // Settings back — the earlier "ignored" was the quick swipe).
      case 'switchApp': {
        const { w, h } = this.viewport,
          front = async () =>
            ((await this.springboard())[0] as (AxeElement & { pid?: number }) | undefined)?.pid;
        const was = await front();
        await wdaFor(this.udid).perform([
          {
            start: { x: w * 0.3, y: h - 4 },
            moves: [
              { x: w * 0.31, y: h - 14, ms: 200 },
              { x: w * 0.82, y: h - 12, ms: 600 },
            ],
            holdMs: 30,
          },
        ]);
        await sleep(1500);
        // (it was reported done when nothing changed: gate-1028b swiftui-ios-ios-photos-edit asked it for Photos, never opened)
        need(
          (await front()) !== was,
          'no other app came to the front: switchApp goes back to the app used before this one; openApp opens an app by its name',
        );
        return;
      }
      // Another app by the name the Home Screen shows (Photos, Files, Safari …), as a person opens it from its icon.
      case 'openApp': {
        const want = (a.value ?? '').trim();
        need(!!want, 'openApp needs the app\'s name, e.g. "Photos"');
        const apps = await ios.installedApps(this.udid),
          low = want.toLowerCase();
        const hit =
          apps.find(
            (x) =>
              x.name.toLowerCase() === low ||
              x.alt?.toLowerCase() === low ||
              x.id.toLowerCase() === low,
          ) ?? apps.find((x) => x.name.toLowerCase().startsWith(low));
        need(
          !!hit,
          `no app named "${want}" on this phone (${apps
            .map((x) => x.name)
            .filter((n) => !/^com\./.test(n))
            .sort()
            .slice(0, 40)
            .join(', ')})`,
        );
        // (a cold launch takes seconds: until its screen is up the tree still describes the app that was in front)
        const pid = await ios.launch(this.udid, hit!.id);
        let up = false;
        for (let i = 0; i < 20 && !up; i++) {
          await sleep(500);
          up =
            pid == null ||
            ((await this.springboard())[0] as (AxeElement & { pid?: number }) | undefined)?.pid ===
              pid;
        }
        need(up, `${hit!.name} was launched but its screen did not come up within 10 s`);
        await sleep(500);
        return `${hit!.name} is open (${hit!.id})${hit!.id === this.appId ? ': the app under test' : ''}`;
      }
      // Back to the app under test from Notification Center, Settings or another app with its state kept: simctl launch
      // (without --terminate-running-process) of a running app brings the same process to the front — measured
      // 2026-10-28: same pid, the screen and typed state kept (the old "simctl launch restarts it" was wrong).
      case 'activate': {
        const st = await ios.appState(this.udid, this.appId);
        const pid = await ios.launch(this.udid, this.appId, {
          args: this.launchArgs,
          env: this.launchEnv,
        });
        await sleep(1500);
        return st.running
          ? pid === st.pid
            ? `${this.appId} brought to the front (still running, pid ${pid})`
            : `${this.appId} was restarted (pid ${st.pid} → ${pid ?? '?'})`
          : `${this.appId} was not running: launched`;
      }
      case 'lock': {
        const st = await ios.appState(this.udid, this.appId),
          front = ((await this.springboard())[0] as (AxeElement & { pid?: number }) | undefined)
            ?.pid;
        await this.lockScreen();
        await sleep(a.ms ?? 2000);
        await this.wakeScreen();
        await this.unlockScreen(st.running && front === st.pid);
        return;
      }
      case 'appearance': {
        need(a.value === 'dark' || a.value === 'light', 'appearance needs value dark or light');
        if (!this.undo.has('appearance')) {
          const was = await this.sim(['ui', this.udid, 'appearance']);
          if (was === 'light' || was === 'dark')
            this.undo.set('appearance', () => this.sim(['ui', this.udid, 'appearance', was]));
        }
        await this.sim(['ui', this.udid, 'appearance', a.value!]);
        return;
      }
      case 'textSize': {
        const v = TEXT_IOS[a.value ?? ''];
        need(!!v, 'textSize needs value small, default, large or largest');
        if (!this.undo.has('textSize')) {
          const was = await this.sim(['ui', this.udid, 'content_size']);
          if (!/unknown|unsupported/.test(was))
            this.undo.set('textSize', () => this.sim(['ui', this.udid, 'content_size', was]));
        }
        await this.sim(['ui', this.udid, 'content_size', v!]);
        return;
      }
      case 'location': {
        this.stopRoute();
        if (/^(clear|reset|none)$/i.test(a.value ?? '')) {
          await this.sim(['location', this.udid, 'clear']);
          this.lastLocation = undefined;
          return 'Simulated location cleared';
        }
        const p = parseLatLon(a.value);
        this.undo.set('location', () => this.sim(['location', this.udid, 'clear']));
        await this.sim(['location', this.udid, 'set', `${p.lat},${p.lon}`]);
        this.lastLocation = `${p.lat},${p.lon}`;
        return;
      }
      case 'shake':
        await this.sim(['spawn', this.udid, 'notifyutil', '-p', 'com.apple.UIKit.SimulatorShake']);
        return;
      // The hardware volume buttons: an HID consumer-page press through SimulatorKit (XCTest presses them on a real device only).
      case 'volumeUp':
      case 'volumeDown': {
        const r = await volumeButton(this.udid, a.op === 'volumeUp' ? 'volume-up' : 'volume-down');
        need(r.ok, `volume button press failed: ${r.error ?? '?'}`);
        await sleep(600);
        return;
      }
      // Face ID / Touch ID: enrol (once), then a matching or a non-matching face/finger for the prompt on screen.
      case 'biometric': {
        if (a.value === 'enroll' || a.value === 'unenroll') {
          const on = a.value === 'enroll' ? '1' : '0';
          await this.sim([
            'spawn',
            this.udid,
            'notifyutil',
            '-s',
            'com.apple.BiometricKit.enrollmentChanged',
            on,
          ]);
          await this.sim([
            'spawn',
            this.udid,
            'notifyutil',
            '-p',
            'com.apple.BiometricKit.enrollmentChanged',
          ]);
          return `Face ID ${a.value === 'enroll' ? 'enrolled' : 'not enrolled'} (Features › Face ID › Enrolled)`;
        }
        need(
          a.value === 'match' || a.value === 'fail',
          'biometric needs value match, fail, enroll, unenroll or status',
        );
        await this.sim([
          'spawn',
          this.udid,
          'notifyutil',
          '-s',
          'com.apple.BiometricKit.enrollmentChanged',
          '1',
        ]);
        await this.sim([
          'spawn',
          this.udid,
          'notifyutil',
          '-p',
          'com.apple.BiometricKit.enrollmentChanged',
        ]);
        const what = a.value === 'match' ? 'match' : 'nomatch';
        for (const kind of ['pearl', 'fingerTouch'])
          await this.sim([
            'spawn',
            this.udid,
            'notifyutil',
            '-p',
            `com.apple.BiometricKit_Sim.${kind}.${what}`,
          ]);
        return a.value === 'fail' ? NO_MATCH_STAYS_OPEN : undefined;
      }
      case 'call':
      case 'sms':
        throw new Error(
          `the iOS Simulator has no phone: an incoming ${a.op === 'call' ? 'call' : 'text message'} is checked on Android`,
        );
      case 'network':
        throw new Error(
          "the iOS Simulator shares the Mac's network and cannot go offline by itself: offline behaviour is checked on Android",
        );
      // A push notification to the app under test, as its server would send it (the app must have allowed notifications).
      case 'notification': {
        need(!!a.value, 'notification needs the text in value');
        const dir = mkdtempSync(path.join(tmpdir(), 'qa-push-')),
          f = path.join(dir, 'push.json');
        try {
          writeFileSync(
            f,
            JSON.stringify({ aps: { alert: { title: 'QA', body: a.value }, sound: 'default' } }),
          );
          await this.sim(['push', this.udid, this.appId, f]).catch((e) => {
            throw new Error(
              `push notification not delivered (the app has probably not allowed notifications: allow them in the app first): ${(e as Error).message.slice(0, 120)}`,
            );
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        return;
      }
      // Notification Center: one finger from the top edge (left of the Dynamic Island) down, through WebDriverAgent —
      // AXe's synthesized swipes reach the app, not SpringBoard. A banner still showing over the status bar takes the
      // swipe, so the swipe is repeated after it has gone. Notifications that already showed as a banner sit below the
      // fold; they are brought up. close: swipe it back up from the bottom.
      case 'notifications': {
        await this.notificationCenter(a.value === 'close');
        if (a.value === 'close') return;
        const notes = (await this.springboard())
          .filter((e) => (e.AXUniqueId ?? '') === 'NotificationShortLookView')
          .map((e) => String(e.AXLabel ?? '').trim())
          .filter(Boolean);
        return notes.length
          ? `Notification Center lists: ${[...new Set(notes)].join(' | ')}`
          : 'Notification Center lists no notifications';
      }
      // The phone's calendar, read from the simulator's calendar database: proof an event was saved.
      case 'calendar':
        return calendarFact(await ios.calendarEvents(this.udid), a.value, this.calendarBefore);
      // Open a notification: its banner when it is showing (a touch is taken there), else its card in Notification Center
      // by an accessibility press — a synthesized touch on a card is dropped there (Notification Center is UI-locked once
      // pulled down) while the press opens the app, as a person's tap does (device/simkit.ts, probe 2026-10-27).
      case 'tapNotification': {
        need(!!a.value, 'tapNotification needs part of the notification text in value');
        const want = a.value!.toLowerCase(),
          wait = a.ms ?? 20_000,
          until = Date.now() + wait;
        // Opened from Notification Center, always (owner, 2026-11-03): the accessibility press on a card is the action a
        // person's tap performs and its effect is checked (the cover sheet goes away), while a tap on the banner races
        // its own timer — a Temporary banner (iOS's default style) goes after a few seconds, and one that had been up
        // during the tester's previous step was tapped on its way out and reported "opened" (g1103 iPhone 27). The app
        // gets the same default action either way (userNotificationCenter(_:didReceive:)). The banner is still watched:
        // seeing it is the proof the notification arrived, and the fact says so; the open is then made from the Center,
        // once the banner has gone (pulling the Center down over a banner is refused by WebDriverAgent).
        // The tap that sends the first notification often brings the notifications permission prompt first: nothing is
        // sent until it is answered, and answering it is the tester's decision — so the wait ends there and says so.
        let promptCheck = Date.now() + 1000,
          centreAt = Date.now() + 6000,
          seen: string | null = null,
          gone = 0;
        while (Date.now() < until) {
          const b = await this.banner();
          if (b && b.text.toLowerCase().includes(want)) {
            if (!seen) seen = b.text;
            gone = 0;
          } else if (seen && !gone) gone = Date.now();
          if (!b && !seen && Date.now() >= promptCheck) {
            promptCheck = Date.now() + 1500;
            if (notificationsPromptAllow(await this.springboard()))
              return `The notifications permission prompt is showing: nothing is sent until it is answered. To allow notifications answer the prompt, then tapNotification again.`;
          }
          // The banner was seen and has gone (or has had its few seconds): open from the Center. Never seen for a while:
          // it may have come and gone before this op — the Center is looked at once, then again at the end.
          if (
            (seen && gone && Date.now() - gone >= 500) ||
            (seen && Date.now() - centreAt >= 0) ||
            (!seen && Date.now() >= centreAt)
          ) {
            centreAt = Infinity;
            const opened = await this.openFromCentre(want);
            if (opened)
              return seen
                ? `The notification showed as a banner (${seen}); ${opened.replace(/^Opened/, 'opened')}`
                : opened;
            if (seen)
              throw new Error(
                `the "${a.value}" notification showed as a banner (${seen}) but is not in Notification Center to open: the app or its settings may clear it`,
              );
          }
          await sleep(250);
        }
        const opened = await this.openFromCentre(want).catch(async (e: Error) => {
          await this.notificationCenter(true).catch(() => undefined);
          throw e;
        });
        if (opened)
          return seen
            ? `The notification showed as a banner (${seen}); ${opened.replace(/^Opened/, 'opened')}`
            : opened;
        throw new Error(
          `no notification containing "${a.value}" arrived within ${Math.round(wait / 1000)} s (not on screen as a banner, not in Notification Center)`,
        );
      }
      // ---- device knowledge pack, step 1 (device-packs/catalog.json, ios-27-0) ----
      case 'permission': {
        const p = parsePermission(a.value),
          svc = IOS_PRIVACY[p.service];
        need(
          !!svc,
          `the iOS Simulator cannot ${p.action} "${p.service}" directly (no simctl privacy service): answer the app's prompt instead`,
        );
        this.undo.set('permission', () =>
          this.sim(['privacy', this.udid, 'reset', 'all', this.appId]),
        );
        await this.sim(['privacy', this.udid, p.action, svc!, this.appId]);
        await sleep(500);
        return `Permission ${p.service}: ${p.action === 'grant' ? 'granted' : p.action === 'revoke' ? 'revoked (denied)' : 'reset (the app asks again)'} for ${this.appId}`;
      }
      case 'addPhoto': {
        const set = a.value && !existsSync(a.value) ? bundledMedia(a.value) : null;
        // (a bundled set: video, Live Photo — photo and clip in one addmedia call so Photos pairs them —, receipt, trip photos…)
        if (set?.length) {
          await this.sim(['addmedia', this.udid, ...set]);
          await sleep(1500);
          return `Added ${set.map((f) => path.basename(f)).join(' + ')} to the Photos library${set.length === 2 && /live/i.test(a.value!) ? ' (as one Live Photo)' : ''} — the newest item: last in Photos' library grid and Recents, first in an app's photo picker (the phone also has Apple's sample photos)`;
        }
        const dir = mkdtempSync(path.join(tmpdir(), 'qa-media-'));
        try {
          const f =
            a.value && existsSync(a.value)
              ? a.value
              : samplePng(
                  path.join(
                    dir,
                    `${(a.value || 'qa-photo').replace(/[^\w.-]/g, '-').replace(/\.png$/i, '')}.png`,
                  ),
                  a.value || 'qa',
                );
          await this.sim(['addmedia', this.udid, f]);
          return `Added ${path.basename(f)} to the Photos library — the newest item: last in Photos' library grid and Recents, first in an app's photo picker (the phone also has Apple's sample photos)`;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      case 'addContact': {
        const c = parseContact(a.value),
          dir = mkdtempSync(path.join(tmpdir(), 'qa-vcf-')),
          f = path.join(dir, 'contact.vcf');
        try {
          writeFileSync(f, vcard(c));
          await this.sim(['addmedia', this.udid, f]);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        await sleep(800);
        return contactFact(await ios.contacts(this.udid), c.name);
      }
      case 'contacts':
        return contactFact(await ios.contacts(this.udid), a.value);
      case 'addEvent':
        throw new Error(
          'the iOS Simulator has no command to add a calendar event: the app under test creates it, or the Calendar app does (outside the app)',
        );
      case 'openSettings':
        await this.sim(['launch', this.udid, 'com.apple.Preferences']);
        await sleep(1500);
        return 'Settings is open (iOS has no direct link to a Settings page: navigate from here)';
      case 'airplane':
        throw new Error('the iOS Simulator has no radios: airplane mode is checked on Android');
      case 'battery': {
        const lvl = Math.max(0, Math.min(100, Number(/\d+/.exec(a.value ?? '')?.[0] ?? 'NaN')));
        need(
          !Number.isNaN(lvl),
          'battery needs text "15" (percent), optionally "unplugged" or "charging"',
        );
        this.undo.set('battery', () => this.sim(['status_bar', this.udid, 'clear']));
        await this.sim([
          'status_bar',
          this.udid,
          'override',
          '--batteryLevel',
          String(lvl),
          '--batteryState',
          /charg/i.test(a.value ?? '') ? 'charging' : 'discharging',
        ]);
        return `Status bar shows ${lvl}% (the iOS Simulator only displays a battery level; apps reading the battery see the Mac's)`;
      }
      case 'cameraImage':
        throw new Error('the iOS Simulator has no camera: camera input is checked on Android');
      case 'contrast': {
        need(a.value === 'on' || a.value === 'off', 'contrast needs text on or off');
        this.undo.set('contrast', () =>
          this.sim(['ui', this.udid, 'increase_contrast', 'disabled']),
        );
        await this.sim([
          'ui',
          this.udid,
          'increase_contrast',
          a.value === 'on' ? 'enabled' : 'disabled',
        ]);
        await sleep(800);
        return;
      }
      // Reduce Motion through Xcode's devicectl (`device settings appearance --reduce-motion`, Xcode 27: it drives
      // simulators too; it writes the same Accessibility preference a running app reads at once).
      case 'reduceMotion': {
        need(a.value === 'on' || a.value === 'off', 'reduceMotion needs text on or off');
        const read = async () =>
          /Current Reduce Motion:\s*true/i.test(await this.dctl(['info', 'appearance']))
            ? 'on'
            : 'off';
        if (!this.undo.has('reduceMotion')) {
          const was = await read();
          this.undo.set('reduceMotion', () =>
            this.dctl(['settings', 'appearance', '--reduce-motion', was]),
          );
        }
        await this.dctl(['settings', 'appearance', '--reduce-motion', a.value!]);
        await sleep(800);
        return `Reduce Motion: ${await read()}`;
      }
      case 'locationRoute': {
        const r = parseRoute(a.value);
        this.undo.set('location', async () => {
          this.stopRoute();
          await this.sim(['location', this.udid, 'clear']);
        });
        this.driveRoute(r.points, r.speed);
        await sleep(300);
        return routeFact(r);
      }
      // The app's Live Activities as the user sees them: the Lock Screen (words read off the screen) and the Dynamic
      // Island (touch and hold opens the expanded view, which the accessibility tree reads). The app comes back after.
      // (Updates by push need Apple's push service: simctl push only sends app notifications.)
      case 'liveActivities': {
        await this.lockScreen();
        await this.wakeScreen();
        await sleep(500);
        const dir = mkdtempSync(path.join(tmpdir(), 'qa-live-')),
          f = path.join(dir, 'lock.png');
        let lock: string[] = [];
        let asked = false,
          answer = 'Allow';
        try {
          await this.sim(['io', this.udid, 'screenshot', f]);
          const { ocr } = await import('./ocr.js');
          const lines = await ocr(f);
          lock = lines
            .filter((l) => l.y > 0.3) /* below the clock and date */
            .map((l) => l.text.trim())
            .filter((t) => t && !/^\d{1,2}:\d{2}$|^(mon|tue|wed|thu|fri|sat|sun)\b/i.test(t));
          // iOS asks on the Lock Screen whether to keep allowing the app's Live Activities: text "allow" answers it — "Always
          // Allow" on older iOS, "Allow" beside "Don't Allow" on iOS 27 (fix-1029a swiftui-ios-delivery-widget: the prompt
          // was never answered and allow_notifications was judged undone).
          const allow = lines.find((l) => /^(always )?allow$/i.test(l.text.trim()));
          asked = !!allow;
          answer = allow?.text.trim() ?? answer;
          if (allow && a.value === 'allow') {
            await this.ax([
              'tap',
              '-x',
              String(Math.round((allow.x + allow.w / 2) * this.viewport.w)),
              '-y',
              String(Math.round((allow.y + allow.h / 2) * this.viewport.h)),
            ]);
            await sleep(1200);
          }
        } catch {
          /* text recognition unavailable */
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        await this.unlockScreen();
        await this.ax(['button', 'home']);
        await sleep(1500);
        await this.ax([
          'touch',
          '-x',
          String(Math.round(this.viewport.w / 2)),
          '-y',
          '30',
          '--down',
          '--up',
          '--delay',
          '1.2',
        ]);
        await sleep(1500);
        const island = (await this.springboard())
          .filter(
            (e) =>
              e.AXFrame &&
              /\{\{[\d.]+, ([\d.]+)\}/.exec(String(e.AXFrame)) &&
              Number(/\{\{[\d.]+, ([\d.]+)\}/.exec(String(e.AXFrame))![1]) < 260,
          )
          .filter((e) => e.type !== 'Slider' /* scroll bars, labelled in the app's language */)
          .map((e) => String(e.AXLabel ?? '').trim())
          .filter((t) => t.includes(',') && !/battery|signal|wi-?fi|scroll bar/i.test(t));
        await this.ax(['button', 'home']);
        await sleep(800);
        await ios.launch(this.udid, this.appId, { args: this.launchArgs, env: this.launchEnv });
        await sleep(1200);
        const parts = [
          lock.length ? `Lock Screen: ${lock.join(' · ')}` : 'Lock Screen shows no Live Activity',
          ...(asked
            ? [
                a.value === 'allow'
                  ? `iOS asked whether to allow them: answered ${answer}`
                  : `iOS is asking on the Lock Screen whether to allow them (text allow answers ${answer})`,
              ]
            : []),
          island.length
            ? `Dynamic Island: ${[...new Set(island)].join(' | ')}`
            : 'Dynamic Island: nothing',
        ];
        return parts.join('\n');
      }
      // The app's state as the system sees it: installed, running, in front.
      case 'appState': {
        const inst = await run('xcrun', ['simctl', 'get_app_container', this.udid, this.appId], {
          timeoutMs: 15_000,
        });
        if (inst.code !== 0) return `${this.appId} is not installed`;
        const lc = await this.sim(['spawn', this.udid, 'launchctl', 'list']).catch(() => ''),
          running = lc.includes(`UIKitApplication:${this.appId}[`);
        return `${this.appId}: installed, ${running ? 'running' : 'not running'}`;
      }
      // A file in the Files app (On My iPhone), for document pickers and imports: text "name.ext" (sample content) or a path.
      case 'addFile': {
        need(!!a.value, 'addFile needs a file name (e.g. "invoice.pdf") or a path');
        const groups = await this.sim([
          'get_app_container',
          this.udid,
          'com.apple.DocumentsApp',
          'groups',
        ]);
        const g = /group\.com\.apple\.FileProvider\.LocalStorage\s+(\S.*)$/m
          .exec(groups)?.[1]
          ?.trim();
        need(!!g, 'the Files app storage was not found on this Simulator');
        const dir = path.join(g!, 'File Provider Storage'),
          src = existsSync(a.value!) ? a.value! : (bundledMedia(a.value, true)?.[0] ?? null),
          name = path.basename(src ?? a.value!);
        (await import('node:fs')).mkdirSync(dir, { recursive: true });
        if (src) (await import('node:fs')).copyFileSync(src, path.join(dir, name));
        else writeFileSync(path.join(dir, name), sampleFile(name));
        // (Files caches what its provider listed: the provider is restarted so the new file shows)
        await run(
          'xcrun',
          [
            'simctl',
            'spawn',
            this.udid,
            'launchctl',
            'kickstart',
            '-k',
            'system/com.apple.FileProvider',
          ],
          { timeoutMs: 15_000 },
        ).catch(() => undefined);
        return `Added ${name} to Files › On My iPhone`;
      }
      // The app's recent log lines (what it printed, its errors), newest last.
      case 'deviceLogs': {
        const app = await this.sim(['get_app_container', this.udid, this.appId]);
        const exe =
          (
            await run(
              'plutil',
              ['-extract', 'CFBundleExecutable', 'raw', path.join(app, 'Info.plist')],
              { timeoutMs: 10_000 },
            )
          ).stdout.trim() || this.appId.split('.').pop()!;
        const r = await run(
          'xcrun',
          [
            'simctl',
            'spawn',
            this.udid,
            'log',
            'show',
            '--last',
            `${Math.max(1, Math.round((a.ms ?? 120_000) / 60_000))}m`,
            '--style',
            'compact',
            '--predicate',
            `process == "${exe}"`,
          ],
          { timeoutMs: 60_000 },
        );
        const lines = r.stdout
          .split('\n')
          .filter(
            (l) =>
              l &&
              !l.startsWith('Timestamp') &&
              (!a.value || l.toLowerCase().includes(a.value.toLowerCase())),
          )
          .slice(-60);
        return lines.length
          ? `Last ${lines.length} log lines of ${exe}:\n${lines.map((l) => l.slice(0, 300)).join('\n')}`
          : `No log lines from ${exe}${a.value ? ` matching "${a.value}"` : ''}`;
      }
      // The files the app wrote in its own storage (Documents, Library, tmp): a listing; text "name" reads that file.
      case 'appFiles': {
        const data = await this.sim(['get_app_container', this.udid, this.appId, 'data']);
        const del = /^delete\s+(.+)$/i.exec(a.value?.trim() ?? '');
        if (del) {
          const fs = await import('node:fs');
          const want = del[1]!.toLowerCase();
          const found: string[] = [];
          const walkDir = (d: string, depth: number) => {
            if (depth > 6) return;
            let es: import('node:fs').Dirent[] = [];
            try {
              es = fs.readdirSync(d, { withFileTypes: true });
            } catch {
              return;
            }
            for (const e of es) {
              const f = path.join(d, e.name);
              if (e.name.toLowerCase().includes(want) && !e.name.startsWith('.')) found.push(f);
              else if (e.isDirectory()) walkDir(f, depth + 1);
            }
          };
          walkDir(data, 0);
          need(
            found.length > 0,
            `no file or folder matching "${del[1]}" in ${this.appId}'s storage`,
          );
          const f = found[0]!;
          need(f.startsWith(data + path.sep), 'outside the app');
          fs.rmSync(f, { recursive: true, force: true });
          return `Deleted ${path.relative(data, f)} from ${this.appId}'s storage`;
        }
        return filesReport(data, a.value?.trim() || undefined, `${this.appId}'s storage`);
      }
      // What the app has been granted (camera, microphone, photos, contacts…), from the Simulator's privacy store.
      case 'permissions': {
        const db = path.join(
          (await import('node:os')).homedir(),
          'Library/Developer/CoreSimulator/Devices',
          this.udid,
          'data/Library/TCC/TCC.db',
        );
        const r = await run(
          'sqlite3',
          [
            db,
            `select service, auth_value from access where client = '${this.appId.replace(/'/g, '')}'`,
          ],
          { timeoutMs: 10_000 },
        );
        need(r.code === 0, `the privacy store could not be read: ${r.stderr.trim().slice(0, 160)}`);
        const rows = r.stdout
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const [svc, v] = l.split('|');
            return `${(svc ?? '').replace(/^kTCCService/, '')}: ${({ '0': 'denied', '2': 'allowed', '3': 'limited' } as Record<string, string>)[v ?? ''] ?? `value ${v}`}`;
          });
        return rows.length
          ? `${this.appId} permissions: ${rows.join(', ')} (location is not in this store)`
          : `${this.appId} has not been asked for or given any privacy permission yet (location is not in this store)`;
      }
      // How heavy the app is now: memory and CPU of its process (a Simulator app is a process on the Mac).
      case 'perf': {
        const lc = await this.sim(['spawn', this.udid, 'launchctl', 'list']).catch(() => '');
        const pid = new RegExp(
          `^(\\d+)\\s+\\S+\\s+UIKitApplication:${this.appId.replace(/\./g, '\\.')}\\[`,
          'm',
        ).exec(lc)?.[1];
        if (!pid) return `${this.appId} is not running`;
        // "trace <s>": an Instruments Time Profiler recording of the app for that long (xctrace), kept on the runner.
        // "monitor <s>": the app's CPU and memory over that long (Instruments' Activity Monitor), kept on the runner.
        const tr = /^(trace|monitor)(?:\s+(\d+))?/i.exec(a.value?.trim() ?? '');
        if (tr) {
          const secs = Math.min(60, Math.max(3, Number(tr[2] ?? 10))),
            template = tr[1]!.toLowerCase() === 'monitor' ? 'Activity Monitor' : 'Time Profiler';
          const dir = mkdtempSync(path.join(tmpdir(), 'qa-trace-')),
            out = path.join(dir, `${this.appId}.trace`);
          const r = await run(
            'xcrun',
            [
              'xctrace',
              'record',
              '--template',
              template,
              '--device',
              this.udid,
              '--attach',
              pid,
              '--time-limit',
              `${secs}s`,
              '--output',
              out,
              '--no-prompt',
            ],
            { timeoutMs: (secs + 90) * 1000 },
          );
          need(existsSync(out), `xctrace: ${(r.stderr || r.stdout).trim().slice(-300)}`);
          const toc = await run('xcrun', ['xctrace', 'export', '--input', out, '--toc'], {
            timeoutMs: 60_000,
          });
          const rows = (toc.stdout.match(/<table /g) ?? []).length;
          return `Instruments ${template} trace of ${this.appId} (pid ${pid}, ${secs} s, ${rows} data tables) saved: ${out}`;
        }
        const r = await run('ps', ['-o', 'rss=,%cpu=', '-p', pid], { timeoutMs: 10_000 });
        const [rss, cpu] = r.stdout.trim().split(/\s+/);
        return `${this.appId} (pid ${pid}): memory ${Math.round(Number(rss) / 1024)} MB resident, CPU ${cpu}%`;
      }
      case 'locationServices':
        throw new Error(
          'the iOS Simulator has no command to turn Location Services off: Settings → Privacy & Security → Location Services (outside the app), or deny the app with permission',
        );
      case 'signal':
        throw new Error('the iOS Simulator has no radio signal to change: checked on Android');
      case 'displayCutout':
        throw new Error(
          'the iOS Simulator draws its device’s own Dynamic Island: pick another device type for another shape',
        );
      case 'sensor':
        throw new Error(
          'the iOS Simulator has no sensor values to set (shake is its only motion): checked on Android',
        );
      case 'powerDoublePress':
        throw new Error('the iOS Simulator has no Camera Control / side-button camera shortcut');
      case 'intent':
        throw new Error(
          'intents are Android: on iOS open a link (universal link / URL scheme) instead',
        );
      // A hardware key (HID keyboard usage) or chord, as a Bluetooth keyboard sends it ("enter", "cmd+shift+3" = the
      // system screenshot, "cmd+shift+4" = screenshot into Markup, "cmd+h" = Home), or a side button: home, lock, side,
      // siri, applePay, "side x3" (triple-click: the Accessibility Shortcut / Guided Access).
      case 'pressKey': {
        const v = (a.value ?? '').trim().toLowerCase();
        need(
          !!v,
          'pressKey needs a key, a chord (cmd+shift+3) or a button (home, lock, side, siri, applePay, "side x3")',
        );
        const btn: Record<string, string> = {
          home: 'home',
          lock: 'lock',
          power: 'lock',
          side: 'side-button',
          'side button': 'side-button',
          siri: 'siri',
          applepay: 'apple-pay',
          'apple pay': 'apple-pay',
        };
        const triple =
          /^(side|side button|lock|power)\s*(x|×)\s*3$|^triple[- ]?click$|^accessibility shortcut$/.exec(
            v,
          );
        if (triple) {
          await this.axCli([
            'batch',
            '--step',
            'button side-button --duration 0.1',
            '--step',
            'button side-button --duration 0.1',
            '--step',
            'button side-button --duration 0.1',
          ]);
          await sleep(1200);
          return 'Side button pressed three times (triple-click)';
        }
        if (btn[v]) {
          await this.axCli(['button', btn[v]!, '--duration', String((a.ms ?? 150) / 1000)]);
          await sleep(600);
          return `${v} button pressed`;
        } // (AXe's instant press is ignored: see lockScreen)
        const parts = v
            .split('+')
            .map((x) => x.trim())
            .filter(Boolean),
          codes = parts.map(hidKey);
        need(
          codes.every((c) => c != null),
          `pressKey: unknown key in "${a.value}" (letters, digits, enter, escape, delete, tab, space, up/down/left/right, f1–f10, with cmd/shift/alt/ctrl)`,
        );
        const mods = codes.slice(0, -1) as number[],
          key = codes.at(-1)!;
        need(
          mods.every((m) => m >= 224 && m <= 231),
          `pressKey: in "${a.value}" only the last part is a key, the others are cmd / shift / alt / ctrl`,
        );
        if (mods.length)
          await this.axCli(['key-combo', '--modifiers', mods.join(','), '--key', String(key)]);
        else
          await this.axCli([
            'key',
            String(key),
            ...(a.ms ? ['--duration', String(a.ms / 1000)] : []),
          ]);
        await sleep(600);
        return `Key ${parts.join('+')} pressed`;
      }
      // The keyboard's own way down: its Done / Hide keyboard key, else a downward drag from just above it (a scroll view
      // with interactive dismissal). Says whether it went (a field without either keeps it up: tap outside the field).
      case 'hideKeyboard': {
        const up = (els: AxeElement[]) =>
          els.some((e) =>
            /^(space|return|shift|Next keyboard|Dictate)$/i.test(String(e.AXLabel ?? '').trim()),
          );
        let els = await this.springboard();
        if (!up(els)) return 'No keyboard was showing';
        const done = els.find(
          (e) =>
            /^(Done|Hide keyboard|Dismiss keyboard|Close)$/i.test(String(e.AXLabel ?? '').trim()) &&
            e.frame,
        );
        if (done?.frame)
          await this.ax([
            'tap',
            '-x',
            String(Math.round(done.frame.x + done.frame.width / 2)),
            '-y',
            String(Math.round(done.frame.y + done.frame.height / 2)),
          ]);
        else {
          const keys = els.filter(
              (e) => e.frame && /^(q|space)$/i.test(String(e.AXLabel ?? '').trim()),
            ),
            top = keys.length
              ? Math.min(...keys.map((e) => e.frame!.y)) - 60
              : this.viewport.h * 0.55;
          await wdaFor(this.udid).perform([
            {
              start: { x: this.viewport.w / 2, y: Math.max(120, top - 40) },
              moves: [{ x: this.viewport.w / 2, y: this.viewport.h - 10, ms: 350 }],
              holdMs: 30,
            },
          ]);
        }
        await sleep(700);
        els = await this.springboard();
        return up(els)
          ? 'The keyboard is still up (no Done key and the field does not dismiss it by dragging): tap outside the field'
          : 'Keyboard hidden';
      }
      // Turn the phone off and on again; the app is opened again after (its state is whatever it saved).
      case 'reboot': {
        await run('xcrun', ['simctl', 'shutdown', this.udid], { timeoutMs: 120_000 });
        await run('xcrun', ['simctl', 'boot', this.udid], { timeoutMs: 120_000 });
        await run('xcrun', ['simctl', 'bootstatus', this.udid, '-b'], { timeoutMs: 300_000 });
        await sleep(4000);
        await ios.launch(this.udid, this.appId, { args: this.launchArgs, env: this.launchEnv });
        await sleep(2000);
        return 'The phone restarted; the app is open again';
      }
      case 'stylus':
        throw new Error('iPhone has no stylus (Apple Pencil is iPad only)');
      case 'brightness':
        throw new Error('the iOS Simulator has no screen brightness to set: checked on Android');
      // The status bar's contents (simctl status_bar): "time 9:41", "wifi 2", "cellular 1", "carrier Telstra",
      // "clear" (back to live values).
      case 'statusBar': {
        const v = (a.value ?? '').trim();
        if (/^clear$/i.test(v)) {
          await this.sim(['status_bar', this.udid, 'clear']);
          return 'Status bar back to live values';
        }
        const m = /^(time|wifi|cellular|carrier|data)\s+(.+)$/i.exec(v);
        need(
          !!m,
          'statusBar needs "time 9:41", "wifi 0-3", "cellular 0-4", "carrier <name>", "data wifi|lte|5g…" or clear',
        );
        const k = m![1]!.toLowerCase(),
          val = m![2]!.trim(),
          flag: Record<string, string[]> = {
            time: ['--time', val],
            wifi: ['--wifiBars', val, '--wifiMode', 'active'],
            cellular: ['--cellularBars', val, '--cellularMode', 'active'],
            carrier: ['--operatorName', val],
            data: ['--dataNetwork', val],
          };
        this.undo.set('statusBar', () => this.sim(['status_bar', this.udid, 'clear']));
        await this.sim(['status_bar', this.udid, 'override', ...flag[k]!]);
        return `Status bar: ${k} ${val}`;
      }
      // Erase All Content and Settings (simctl erase): a factory-new phone, then the app under test installed again from
      // its build and opened. Everything else on the simulator (photos, contacts, settings, other apps) is gone.
      case 'erase': {
        need(!!this.buildPath, "erase needs the run's app build to put the app back afterwards");
        await run('xcrun', ['simctl', 'shutdown', this.udid], { timeoutMs: 120_000 });
        const r = await run('xcrun', ['simctl', 'erase', this.udid], { timeoutMs: 180_000 });
        need(r.code === 0, `simctl erase: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
        await run('xcrun', ['simctl', 'boot', this.udid], { timeoutMs: 120_000 });
        await run('xcrun', ['simctl', 'bootstatus', this.udid, '-b'], { timeoutMs: 300_000 });
        await sleep(4000);
        await ios.skipKeyboardIntro(this.udid); // the erase brought back iOS's own first-keyboard introduction
        // (Photos opened once: a fresh library is set up, so added photos land; then the app under test)
        await run('xcrun', ['simctl', 'launch', this.udid, 'com.apple.mobileslideshow'], {
          timeoutMs: 30_000,
        });
        await sleep(5000);
        await ios.terminate(this.udid, 'com.apple.mobileslideshow').catch(() => undefined);
        await this.sim(['install', this.udid, this.buildPath!]);
        await ios.launch(this.udid, this.appId, { args: this.launchArgs, env: this.launchEnv });
        await sleep(2500);
        this.undo.clear();
        this.lastLocation = undefined;
        this.landscape = false;
        return 'The phone was erased (all content and settings) and the app installed again and opened: first-run state';
      }
      // Xcode's accessibility audit of the screen on view (XCUIApplication.performAccessibilityAudit, through
      // WebDriverAgent): contrast, element detection, hit region, clipped text, Dynamic Type, traits, labels. value: the
      // audit types to run (e.g. "contrast, dynamicType"), all by default.
      case 'accessibilityAudit': {
        const names: Record<string, string> = {
          contrast: 'Contrast',
          elementdetection: 'ElementDetection',
          hitregion: 'HitRegion',
          sufficientelementdescription: 'SufficientElementDescription',
          labels: 'SufficientElementDescription',
          dynamictype: 'DynamicType',
          textclipped: 'TextClipped',
          trait: 'Trait',
          traits: 'Trait',
        };
        const want = (a.value ?? '')
          .split(/[\s,]+/)
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean);
        const types = want.map((w) => {
          const n = names[w];
          need(
            !!n,
            `accessibilityAudit: unknown audit type "${w}" (contrast, elementDetection, hitRegion, labels, dynamicType, textClipped, traits)`,
          );
          return `XCUIAccessibilityAuditType${n}`;
        });
        const issues = await wdaFor(this.udid).accessibilityAudit(types);
        // Xcode's audit passes over much of React Native / Flutter UI (an unlabelled icon button, a 20 pt target): the same
        // tree and pixel checks as on Android run too when all checks are asked (labels, 44 pt targets, text contrast).
        const own = want.length ? [] : await this.treeAudit().catch(() => [] as string[]);
        if (!issues.length && !own.length)
          return `Accessibility audit (${want.length ? want.join(', ') : 'all checks'}): no issues on this screen`;
        const line = (i: AuditIssue) => {
          const at = i.elementAttributes ?? {};
          const who = String(at.label || at.name || at.identifier || at.type || '').slice(0, 60);
          const r = (at.rect ?? at.frame) as
            { x?: number; y?: number; width?: number; height?: number } | undefined;
          const where =
            r && Number.isFinite(r.x)
              ? ` at (${Math.round(r.x!)},${Math.round(r.y!)}) ${Math.round(r.width ?? 0)}×${Math.round(r.height ?? 0)} pt`
              : ''; // where it is, so the screen shows which element
          return `${i.auditType.replace(/^XCUIAccessibilityAuditType/, '')}: ${i.compactDescription || i.detailedDescription}${who ? ` — ${who}` : ''}${where}`;
        };
        const all = [...issues.map(line), ...own];
        return `Accessibility audit: ${all.length} issue(s): ${all.slice(0, 15).join(' | ')}${all.length > 15 ? ` | … ${all.length - 15} more` : ''}`;
      }
      // Safari's own settings (what Appium's updateSafariPreferences sets): "javascript on|off", "popups allow|block",
      // "fraud warning on|off". Safari is quit so it reads them on its next launch.
      case 'safariPrefs': {
        const m = /^(javascript|popups|fraud warning)\s+(on|off|allow|block)$/i.exec(
          a.value?.trim() ?? '',
        );
        need(
          !!m,
          'safariPrefs needs "javascript on|off", "popups allow|block" or "fraud warning on|off"',
        );
        const on = /^(on|allow)$/i.test(m![2]!),
          keys: Record<string, string[]> = {
            javascript: ['WebKitJavaScriptEnabled', 'JavaScriptEnabled'],
            popups: [
              'WebKitJavaScriptCanOpenWindowsAutomatically',
              'JavaScriptCanOpenWindowsAutomatically',
            ],
            'fraud warning': ['WarnAboutFraudulentWebsites'],
          };
        await ios.terminate(this.udid, 'com.apple.mobilesafari').catch(() => undefined);
        for (const k of keys[m![1]!.toLowerCase()]!)
          await this.sim([
            'spawn',
            this.udid,
            'defaults',
            'write',
            'com.apple.mobilesafari',
            k,
            '-bool',
            on ? 'YES' : 'NO',
          ]);
        return `Safari: ${m![1]} ${on ? 'on' : 'off'} (read when Safari next opens)`;
      }
      // Take an app off the phone (default: the app under test) and put it back: data is gone, permissions asked again.
      case 'uninstallApp': {
        const id = a.value?.trim() || this.appId;
        await ios.terminate(this.udid, id).catch(() => undefined);
        await ios.uninstall(this.udid, id);
        if (id === this.appId && this.buildPath)
          this.undo.set('app', async () => {
            await ios.install(this.udid, this.buildPath!);
          });
        return `Uninstalled ${id}${id === this.appId ? (this.buildPath ? ' (installApp puts it back)' : ' (no build to put it back from: installApp needs a path)') : ''}`;
      }
      case 'installApp': {
        const p = a.value?.trim() || this.buildPath;
        need(
          !!p,
          'installApp needs the path of an .app (the app under test comes back from its build when the run has one)',
        );
        await ios.install(this.udid, p!);
        this.undo.delete('app');
        if (!a.value) {
          await ios.launch(this.udid, this.appId, { args: this.launchArgs, env: this.launchEnv });
          await sleep(1500);
        }
        return `Installed ${path.basename(p!)}${a.value ? '' : ' and opened it'}`;
      }
      case 'bluetooth':
        throw new Error('the iOS Simulator has no Bluetooth radio');
      case 'splitScreen':
        throw new Error('iPhone has no split screen (iPad only)');
      case 'backPeek':
        throw new Error(
          "backPeek is Android's predictive back: on iOS swipe from the left edge (edgeSwipe left)",
        );
      case 'screenLock':
        throw new Error(
          'the iOS Simulator has no passcode: its Settings › Passcode page is empty (iOS 27, checked 2026-10-28) — Face ID prompts are covered by biometric enroll / match; a passcode lock is checked on Android',
        );
      // Remove every saved password / token in the Simulator's keychain (a fresh sign-in state).
      case 'clearKeychain':
        await this.sim(['keychain', this.udid, 'reset']);
        return 'Keychain cleared';
      case 'navMode':
      case 'quickSettings':
      case 'listSms':
        throw new Error(`${a.op} is Android only`);
      // The system memory warning (Simulator ▸ Debug ▸ Simulate Memory Warning) — iOS has one level; text is ignored.
      case 'memoryPressure': {
        const r = await memoryWarning(this.udid);
        need(r.ok, `memory warning failed: ${r.error ?? '?'}`);
        await sleep(800);
        return 'Memory warning sent to the apps (iOS has a single level: the app gets didReceiveMemoryWarning)';
      }
      case 'doze':
      case 'standby':
        throw new Error('iOS has no Doze or App Standby buckets: checked on Android');
      // VoiceOver through Xcode's devicectl (Xcode 27 drives it on simulators; Apple's WWDC26 accessibility lab confirmed
      // VoiceOver automation in the Simulator). Measured 2026-10-28: with it on, a single tap (AXe or WebDriverAgent) only
      // moves the VoiceOver focus and a WebDriverAgent double tap activates — as on a phone. Its first start shows the
      // "VoiceOver Gestures" guide over the app.
      case 'screenReader': {
        need(a.value === 'on' || a.value === 'off', 'screenReader needs text on or off');
        const read = async () =>
          /currently enabled/i.test(await this.dctl(['info', 'voiceover'])) ? 'on' : 'off';
        if (!this.undo.has('screenReader')) {
          const was = await read();
          this.undo.set('screenReader', () =>
            this.dctl(['settings', 'voiceover', was === 'on' ? '--enable' : '--disable']),
          );
        }
        await this.dctl(['settings', 'voiceover', a.value === 'on' ? '--enable' : '--disable']);
        await sleep(2000);
        const now = await read();
        return now === 'on'
          ? 'VoiceOver: on — a single tap now only moves the VoiceOver focus (it reads that element); a double tap activates it, as on a phone'
          : 'VoiceOver: off';
      }
      case 'clipboardRead': {
        const t = await this.sim(['pbpaste', this.udid]);
        return t ? `The clipboard holds: "${t.slice(0, 500)}"` : 'The clipboard is empty';
      }
      case 'clipboard': {
        need(a.value !== undefined, 'clipboard needs the text in value');
        const r = await run('xcrun', ['simctl', 'pbcopy', this.udid], {
          input: a.value,
          timeoutMs: 15_000,
        });
        need(r.code === 0, `pbcopy: ${r.stderr.slice(0, 200)}`);
        return;
      }
      // The app's language: relaunched with the language and locale arguments (the system language stays).
      case 'locale': {
        const l = parseLocale(a.value);
        await ios.terminate(this.udid, this.appId);
        await ios.launch(this.udid, this.appId, {
          args: [
            ...(this.launchArgs ?? []),
            '-AppleLanguages',
            `(${l.tag})`,
            '-AppleLocale',
            l.region ? `${l.lang}_${l.region}` : l.lang,
          ],
          env: this.launchEnv,
        });
        await sleep(1500);
        // Said plainly: the verifier judged "the phone locale, not the app's language" from the tester's own label
        // (gate-1029a uikit-ios-device-lifecycle) when this op sets exactly the app's language.
        return `${this.appId} relaunched with its own language and region set to ${l.tag} (the app's language; the phone's language is unchanged)`;
      }
      case 'rotate': {
        need(
          a.value === 'landscape' || a.value === 'portrait',
          'rotate needs value landscape or portrait',
        );
        const w = wdaFor(this.udid);
        this.undo.set('rotate', () => w.orientation('PORTRAIT'));
        await w.orientation(a.value === 'landscape' ? 'LANDSCAPE' : 'PORTRAIT');
        this.landscape = a.value === 'landscape';
        await sleep(1200);
        return;
      }
    }
  }
  async restore() {
    for (const f of this.undo.values()) await f().catch(() => undefined);
    this.undo.clear();
    this.landscape = false;
  }
  /** Enrol Face ID / Touch ID on the simulator, so an app finds biometrics available (a run then answers its prompt with
   *  device biometric match|fail). Harmless for apps that never ask. */
  /** The launch arguments and environment the run started the app with: a relaunch (kill in background, reinstall,
   *  reboot, a language change) passes them again — an app told how to start (QA Lab's -toolkit uikit) came back as its
   *  default otherwise. Set by the adapter at each launch. */
  launchArgs?: string[];
  launchEnv?: Record<string, string>;
  /** The phone's calendar when the run began (see calendarFact). */
  calendarBefore?: Map<string, number>;
  /** Tree and pixel accessibility checks of the screen (as Android's): a control with no label or only a symbol, a touch
   *  target under 44 × 44 pt, text whose contrast with its background is under 4.5:1. */
  private async treeAudit(): Promise<string[]> {
    const r = await this.axe(['describe-ui']);
    const roots = JSON.parse(r.stdout || '[]') as AxeElement[];
    const all: AxeElement[] = [];
    const walk = (e: AxeElement) => {
      if (e.type === 'Keyboard') return;
      all.push(e);
      e.children?.forEach(walk);
    };
    (Array.isArray(roots) ? roots : [roots]).forEach(walk); // (the keyboard is the system's)
    const app = all.find((e) => e.type === 'Application')?.frame ?? {
      x: 0,
      y: 0,
      width: this.viewport.w,
      height: this.viewport.h,
    };
    const issues: string[] = [];
    const box = (f: NonNullable<AxeElement['frame']>) =>
      `[${Math.round(f.x)},${Math.round(f.y)} ${Math.round(f.width)}×${Math.round(f.height)} pt]`;
    for (const e of all) {
      const f = e.frame;
      if (!f || f.width <= 0 || f.height <= 0 || f.y < 54) continue; // (the status bar is the system's)
      const control =
        /^(Button|Link|Switch|Toggle|CheckBox|RadioButton|TabBarButton|MenuItem|PopUpButton)$/.test(
          e.type ?? '',
        ) || (e.traits ?? []).includes('Button');
      if (!control) continue;
      const label = String(e.AXLabel ?? e.title ?? '').trim();
      if (!label) issues.push(`no label: ${e.type ?? 'control'} at ${box(f)}`);
      else if (!/[\p{L}\p{N}]/u.test(label))
        issues.push(
          `label is only a symbol "${label.slice(0, 12)}": ${e.type ?? 'control'} at ${box(f)}`,
        );
      if (f.width < 44 || f.height < 44)
        issues.push(
          `touch target ${Math.round(f.width)}×${Math.round(f.height)} pt (< 44 pt): ${label ? `"${label.slice(0, 30)}"` : e.type} at ${box(f)}`,
        );
    }
    const texts = all
      .filter(
        (e) =>
          e.type === 'StaticText' &&
          String(e.AXLabel ?? e.AXValue ?? '').trim() &&
          e.frame &&
          e.frame.y >= 54,
      )
      .slice(0, 40);
    if (texts.length) {
      const dir = mkdtempSync(path.join(tmpdir(), 'qa-audit-'));
      try {
        const png = await ios.screenshotPng(this.udid);
        const w = png.readUInt32BE(16),
          scale = w / (app.width || this.viewport.w);
        writeFileSync(path.join(dir, 's.png'), png);
        const raw = await runBinary(
          'ffmpeg',
          [
            '-v',
            'error',
            '-i',
            path.join(dir, 's.png'),
            '-f',
            'rawvideo',
            '-pix_fmt',
            'rgb24',
            '-',
          ],
          { timeoutMs: 20_000 },
        );
        if (raw.code === 0)
          for (const e of texts) {
            const f = e.frame!;
            const c = textContrast(
              raw.bytes,
              w,
              [f.x * scale, f.y * scale, (f.x + f.width) * scale, (f.y + f.height) * scale].map(
                Math.round,
              ) as [number, number, number, number],
            );
            if (c && c.ratio < 4.5)
              issues.push(
                `low contrast ${c.ratio}:1 (< 4.5:1) text "${String(e.AXLabel ?? e.AXValue).slice(0, 40)}" at ${box(f)}`,
              );
          }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    return issues;
  }
  /** The orientation read off the screen (the accessibility root's frame, in points): an iPhone and an iPad are portrait
   *  devices, so landscape is a turn. Set by whatever turned the device — this engine's rotate, the run's starting
   *  orientation, the app itself — not only by the engine's own rotate (2026-11-02). Ignored when the frame is neither the
   *  screen nor the screen turned (a sheet, a window). */
  syncShape(w: number, h: number, screen: { w: number; h: number }) {
    const t = turnedOf(w, h, screen);
    if (t !== undefined) this.landscape = t;
  }
  async noteCalendar() {
    countLater(ios.calendarEvents(this.udid), (m) => (this.calendarBefore = m));
  }
  async prepare() {
    await this.sim([
      'spawn',
      this.udid,
      'notifyutil',
      '-s',
      'com.apple.BiometricKit.enrollmentChanged',
      '1',
    ]).catch(() => undefined);
    await this.sim([
      'spawn',
      this.udid,
      'notifyutil',
      '-p',
      'com.apple.BiometricKit.enrollmentChanged',
    ]).catch(() => undefined);
  }
}

export class AndroidHardware {
  private undo = new Map<string, () => Promise<unknown>>();
  /** Turned a quarter from the device's own orientation by a rotate (a phone in landscape, a tablet in portrait): adapters
   *  swap their viewport while it is set. */
  landscape = false;
  /** The device's own orientation is landscape (its physical screen wider than tall: a tablet). */
  private natural?: boolean;
  private async naturalLandscape(): Promise<boolean> {
    if (this.natural === undefined) {
      const m = /Physical size: (\d+)x(\d+)/.exec(await this.sh('wm size').catch(() => ''));
      this.natural = !!m && Number(m[1]) > Number(m[2]);
    }
    return this.natural;
  }
  /** The display's rotation as the screen reads it (uiautomator's hierarchy rotation, 0–3 from the device's own
   *  orientation): a quarter turn either way is "turned" — set by whatever turned it (this engine's rotate, the run's
   *  starting orientation, the app itself), 2026-11-02. */
  syncRotation(r: number) {
    if (r >= 0 && r <= 3) this.landscape = r % 2 === 1;
  }
  /** The same from the screen's shape (the widest and tallest element: the app's window), against the device's own
   *  screen: for a reader that gives no rotation (Maestro's hierarchy). */
  syncShape(w: number, h: number, screen: { w: number; h: number }) {
    const t = turnedOf(w, h, screen);
    if (t !== undefined) this.landscape = t;
  }
  /** Turn the device before the app starts: the screen's shape `want` (portrait / landscape), from its own orientation. */
  async orient(want: 'portrait' | 'landscape') {
    const turned = (want === 'landscape') !== (await this.naturalLandscape());
    await android.lockRotation(this.serial, turned ? 1 : 0);
    this.landscape = turned;
    await sleep(1500);
  }
  /** tapText: the adapter's own find-and-tap for a text on screen (the shade is read through its tree). */
  constructor(
    private readonly serial: string,
    private readonly appId: string,
    private readonly tapText?: (text: string) => Promise<boolean>,
  ) {}
  /** The screen as the adapter reads it (text or description, resource id, class, bounds), when the adapter holds the
   *  device's UiAutomation (Maestro); else uiautomator dump. */
  screenNodes?: () => Promise<
    Array<{ t: string; id: string; cls: string; x: number; y: number; w: number; h: number }>
  >;
  /** The screen as uiautomator dump XML, read by the adapter that holds the device's UiAutomation (Maestro). */
  screenXml?: () => Promise<string | null>;
  /** The phone's calendar when the run began (see calendarFact). */
  calendarBefore?: Map<string, number>;
  async noteCalendar() {
    countLater(android.calendarEvents(this.serial), (m) => (this.calendarBefore = m));
  }
  /** A phone someone uses has Chrome set up already: skip Chrome's first-run screens (welcome, sign-in, notifications) a
   *  factory-fresh emulator shows the first time an app opens a link or a Custom Tab. Chrome reads these flags at start
   *  because it is the debug app (emulator images allow it). Harmless for apps that never open the browser. */
  async prepare() {
    await this.sh(
      'echo "_ --disable-fre --no-default-browser-check --no-first-run" > /data/local/tmp/chrome-command-line',
    ).catch(() => undefined);
    await this.sh('am set-debug-app --persistent com.android.chrome').catch(() => undefined);
  }
  /** The app's build (.apk), when the run installed one: uninstallApp puts it back from here. */
  buildPath?: string;
  private lastLocation?: string;
  /** The test screen-lock PIN this run set (screenLock), cleared again by restore(). */
  private pin?: string;
  /** What is on the screen (uiautomator): text or description, resource id, class and bounds of each node. */
  private async nodes(): Promise<
    Array<{
      t: string;
      d?: string;
      id: string;
      cls: string;
      x: number;
      y: number;
      w: number;
      h: number;
    }>
  > {
    // Through the adapter when it reads the screen itself: only one UiAutomation client may run, and Maestro's driver
    // holds it — uiautomator dump came back empty and Settings flows (fingerprint enrolment) never saw a screen.
    if (this.screenNodes) return this.screenNodes();
    // Every window (the QaTree helper): uiautomator dump reads only the active one, and on Android 12-13 that stays the
    // app under Recents, Settings' enrolment or the shade (Recents showed on screen, the dump still read the app; 2026-10-28).
    // Both reads: the active window (uiautomator, what Android 14-16 show Recents in) and every window (QaTree), which
    // Android 12-13 need; the finders take the first match.
    const dump =
      (
        await android
          .adb(this.serial, ['exec-out', 'uiautomator', 'dump', '/dev/tty'], 30_000)
          .catch(() => null)
      )?.stdout ?? '';
    const all = treeHelperOn()
      ? await readTree(this.serial, { windows: true }).catch(() => null)
      : null;
    const r = { stdout: dump + '\n' + (all ?? '') };
    const out: Array<{
      t: string;
      d?: string;
      id: string;
      cls: string;
      x: number;
      y: number;
      w: number;
      h: number;
    }> = [];
    for (const m of r.stdout.matchAll(/<node ([^>]*?)\/?>/g)) {
      const at = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(m[1]!)?.[1] ?? '';
      const b = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(at('bounds'));
      if (!b) continue;
      const [x1, y1, x2, y2] = b.slice(1).map(Number) as [number, number, number, number];
      out.push({
        t: (at('text') || at('content-desc'))
          .replace(/&amp;/g, '&')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'"),
        d: at('content-desc'),
        id: at('resource-id'),
        cls: at('class'),
        x: x1,
        y: y1,
        w: x2 - x1,
        h: y2 - y1,
      });
    }
    return out;
  }
  private tapNode = (n: { x: number; y: number; w: number; h: number }) =>
    this.sh(`input tap ${Math.round(n.x + n.w / 2)} ${Math.round(n.y + n.h / 2)}`);
  /** The on-screen keyboard is up: an input method window in the every-window tree, else the input method dump says so. */
  private async keyboardShown(): Promise<boolean> {
    const all = treeHelperOn()
      ? await readTree(this.serial, { windows: true }).catch(() => null)
      : null;
    if (all) return /package="[^"]*inputmethod[^"]*"/.test(all);
    return /mInputShown=true|mIsInputViewShown=true/.test(
      await this.sh('dumpsys input_method').catch(() => ''),
    );
  }
  /** The app back to full screen out of a split: Android 12L+ through the shell's split-screen command (exitSplitScreen, the
   *  app's task left on top) — "am start --windowingMode 1" only brought the split pair to the front and left the app in
   *  it (2026-10-30, Android 16 tablet: a cancelled back then moved the focus to the other half); older Androids that way. */
  private async exitSplit(comp: string): Promise<void> {
    // (the task's affinity can carry a suffix: Settings is "A=1000:com.android.settings.root")
    const pkg = comp.split('/')[0]!,
      p = pkg.replace(/\./g, '\\.'),
      acts = await this.sh('dumpsys activity activities').catch(() => '');
    const task = new RegExp(
      `Task\\{\\w+ #(\\d+) [^\\n]*A=\\d+:${p}(?:\\.\\S*)? [^\\n]*mode=multi-window`,
    ).exec(acts)?.[1];
    const inSplit = async () =>
      new RegExp(`A=\\d+:${p}(?:\\.\\S*)? [^\\n]*mode=multi-window`).test(
        await this.sh('dumpsys activity activities').catch(() => ''),
      );
    const wm = (cmd: string) =>
      this.sh(`dumpsys activity service SystemUIService WMShell splitscreen ${cmd}`).catch(
        () => '',
      );
    // exitSplitScreen ends the split on Android 14+; Android 13 ignores it and ends it when the task leaves the side stage
    // (removeFromSideStage: both apps back to full screen, android-33-tablet 2026-10-30).
    if (task) {
      await wm(`exitSplitScreen ${task}`);
      await sleep(1500);
    }
    // (the side-stage task: the app's own, or the app put beside it — each standard multi-window task is tried)
    const others = [
      ...acts.matchAll(/Task\{\w+ #(\d+) type=standard [^\n]*mode=multi-window/g),
    ].map((m) => m[1]!);
    for (const t of task ? [task, ...others.filter((x) => x !== task)] : []) {
      if (!(await inSplit())) break;
      await wm(`removeFromSideStage ${t}`);
      await sleep(1500);
    }
    if (!task || (await inSplit())) {
      await this.sh(`am start --windowingMode 1 -n ${comp}`);
      await sleep(1500);
    }
    need(!(await inSplit()), `${pkg} is still in split screen`);
  }

  /** The app's launcher activity (package/activity). */
  private async component(pkg = this.appId) {
    return (
      (
        await this.sh(
          `cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${pkg}`,
        )
      )
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.includes('/'))
        .pop() ?? ''
    );
  }
  /** Fingerprint enrolment through Settings (needs a screen lock: one is set with the test PIN when there is none): its
   *  screens are answered as a person does — the PIN, the consent buttons, the sensor touched until it is added. */
  private async enrollFingerprint(known?: string): Promise<string> {
    // (a lock already on the phone: its PIN comes with the op, "enroll 1234"; none: the test PIN is set first)
    if (!known && !this.pin) await this.act({ op: 'screenLock', value: 'pin 1234' });
    const pin = known ?? this.pin!;
    // (its own task: with Settings already open — App info, a page the test visited — a plain start only brought that task
    // back to the front, and enrolment never showed; Android 13 and 16, 2026-10-28)
    const start = async () => {
      await this.sh('am start -W -f 0x10008000 -a android.settings.FINGERPRINT_ENROLL');
      await sleep(2500);
    };
    // TalkBack on (a screen-reader test before it): a tap only moves its focus, its permission prompts come up over
    // Settings, and enrolment never started (Android 16 conformance, 2026-10-28). It is off while the system enrols the
    // finger and on again after, as the person running the test would do.
    const a11y = (
      await this.sh('settings get secure enabled_accessibility_services').catch(() => '')
    ).trim();
    const talkback = /TalkBackService/.test(a11y),
      others = a11y.split(':').filter((x) => x && x !== 'null' && !/TalkBackService/.test(x));
    if (talkback) {
      await this.sh(
        others.length
          ? `settings put secure enabled_accessibility_services '${others.join(':')}'`
          : 'settings delete secure enabled_accessibility_services',
      );
      await sleep(2000);
    }
    try {
      return await this.enrollSteps(pin, start);
    } finally {
      if (talkback)
        await this.sh(
          `settings put secure enabled_accessibility_services '${a11y}'; settings put secure accessibility_enabled 1`,
        ).catch(() => undefined);
    }
  }
  private async enrollSteps(pin: string, start: () => Promise<void>): Promise<string> {
    await start();
    const front = () =>
      this.sh(
        '(dumpsys activity activities | grep -m1 topResumedActivity) || (dumpsys activity activities | grep -m1 mResumedActivity)',
      ).catch(() => '');
    let typed = 0,
      starts = 1,
      seen = false;
    for (let i = 0; i < 40; i++) {
      // (enrolment that closed by itself right after the PIN check, back to the app: Android 16 in the conformance,
      // 2026-10-28, not reproduced alone) is started again, twice at most.
      const was = await front();
      if (/FingerprintEnroll/.test(was)) seen = true;
      if (
        seen &&
        starts < 3 &&
        !/com\.android\.settings/.test(was) &&
        !/PIN|password/i.test((await this.nodes().catch(() => [])).map((n) => n.t).join(' '))
      ) {
        starts++;
        typed = 0;
        seen = false;
        await start();
        continue;
      }
      // The PIN check is a secure window some versions do not show in the tree (Android 12-13 read the app behind it):
      // known by its activity, the PIN is typed blind — once (twice at most), then the check is waited out: typed again
      // while the activity record still showed it, the PIN and Enter went to the enrolment's first screen and closed it
      // (Android 12 and 16 in the conformance, 2026-10-28).
      const top = await front();
      if (/ConfirmLock(Password|Pin)/.test(top)) {
        if (typed < 2) {
          await this.sh(`input text ${pin}`);
          await this.key(66);
          typed++;
        }
        for (let k = 0; k < 12 && /ConfirmLock(Password|Pin)/.test(await front()); k++)
          await sleep(700);
        await sleep(800);
        continue;
      }
      const ns = await this.nodes(),
        txt = ns.map((n) => n.t).join(' | ');
      if (
        /fingerprint added|added fingerprint|Fingerprint & Face Unlock|Pixel Imprint added/i.test(
          txt,
        ) &&
        ns.some((n) => /^done$/i.test(n.t))
      ) {
        await this.tapNode(ns.find((n) => /^done$/i.test(n.t))!).catch(() => undefined);
        /* added already: a failed Done tap is no failure */ await sleep(800);
        return 'Fingerprint enrolled (finger 1; biometric match touches it)';
      }
      const field = ns.find((n) => /EditText/.test(n.cls));
      if (field && /PIN|password/i.test(txt)) {
        await this.tapNode(field);
        await this.sh(`input text ${pin}`);
        await this.key(66);
        await sleep(2000);
        continue;
      }
      if (
        /touch the sensor|lift, then touch|put your finger|keep lifting|touch & hold|lift.*touch again|move your finger/i.test(
          txt,
        ) &&
        !ns.some((n) => /^(I agree|More|Agree|Next|Start)$/i.test(n.t))
      ) {
        await android.adb(this.serial, ['emu', 'finger', 'touch', '1'], 10_000);
        await sleep(700);
        await android.adb(this.serial, ['emu', 'finger', 'remove'], 10_000).catch(() => undefined);
        await sleep(900);
        continue;
      }
      // (another app's permission dialog over Settings is answered no, so enrolment can go on)
      const deny = ns.find((n) => /^Don.t allow$/i.test(n.t) && n.w > 0);
      if (deny && /send you notifications|allow .* to/i.test(txt)) {
        await this.tapNode(deny);
        await sleep(1000);
        continue;
      }
      const btn = ns.find(
        (n) => /^(I agree|Agree|More|Next|Start|Continue|Got it|OK)$/i.test(n.t) && n.w > 0,
      );
      if (btn) {
        await this.tapNode(btn);
        await sleep(1600);
        continue;
      }
      if (/no fingerprint hardware|not available/i.test(txt))
        throw new Error('this emulator image has no fingerprint sensor');
      await sleep(1200);
    }
    throw new Error(
      'fingerprint enrolment did not finish (Settings showed: ' +
        (await this.nodes())
          .map((n) => n.t)
          .filter(Boolean)
          .slice(0, 12)
          .join(' · ') +
        ')',
    );
  }
  /** The app's posted notifications ("title, text"), from the notification service. */
  async postedNotifications(): Promise<string[]> {
    const out = await this.sh('dumpsys notification --noredact');
    return out
      .split(/NotificationRecord\(/)
      .slice(1)
      .filter((b) => b.includes(`pkg=${this.appId}`))
      .map((b) =>
        [/android\.title=\w+ \((.*)\)/.exec(b)?.[1], /android\.text=\w+ \((.*)\)/.exec(b)?.[1]]
          .filter(Boolean)
          .join(', '),
      )
      .filter(Boolean);
  }
  private sdkLevel?: number;
  /** The phone's API level (Android 10 = 29 … 16 = 36), read once. */
  /** adb push, then the file read back on the phone (its size): right after boot a push can report success while the file
   *  never lands in shared storage (Android 15-16 mapping phones, 2026-10-28: "copied but the gallery did not index it"
   *  with no file there), and a good push can end with a non-zero code. Tried up to 5 times. */
  private async pushChecked(f: string, dest: string, ms: number): Promise<void> {
    const size = statSync(f).size;
    let last = '';
    for (let i = 0; i < 5; i++) {
      const r = await android.adb(this.serial, ['push', f, dest], ms);
      last = (r.stderr || r.stdout).trim().slice(0, 200);
      const got = Number((await this.sh(`stat -c %s ${sh1(dest)}`).catch(() => '')).trim());
      if (got === size) return;
      await sleep(3000);
    }
    throw new Error(`push: ${path.basename(f)} did not land in ${dest} (${last || 'no output'})`);
  }
  /** The name Recents shows on an app's card, for the apps a split is made with (adb has no app label to ask for). */
  private async appLabel(pkg: string): Promise<string> {
    return (
      (
        {
          'com.google.android.documentsui': 'Files',
          'com.android.settings': 'Settings',
          'com.android.chrome': 'Chrome',
          'com.google.android.apps.messaging': 'Messages',
          'com.google.android.calendar': 'Calendar',
          'com.google.android.deskclock': 'Clock',
          'com.google.android.contacts': 'Contacts',
          'com.google.android.gm': 'Gmail',
          'com.google.android.apps.photos': 'Photos',
          'com.google.android.apps.maps': 'Maps',
          'com.google.android.youtube': 'YouTube',
          'com.example.gesturelab': 'Gesture Lab',
        } as Record<string, string>
      )[pkg] ?? ''
    );
  }
  private async sdk(): Promise<number> {
    return (this.sdkLevel ??=
      Number((await this.sh('getprop ro.build.version.sdk').catch(() => '0')).trim()) || 0);
  }
  private async sh(cmd: string) {
    const r = await android.adb(this.serial, ['shell', cmd], 30_000);
    need(
      r.code === 0,
      `adb shell ${cmd.split(' ')[0]}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`,
    );
    return r.stdout.trim();
  }
  private key = (code: number) => this.sh(`input keyevent ${code}`);
  /** Back to the app's existing task (as from the launcher icon or recents): state kept, not a fresh start. */
  private resume = () => android.launcherStart(this.serial, this.appId);
  /** Returns a device fact when the op reads one (the notifications listed or opened). */
  async act(a: DeviceAction): Promise<string | void> {
    // Text "status" reads a setting instead of changing it (what the app should now be showing).
    if (isRead(a.value))
      switch (a.op) {
        case 'appearance':
          return `Appearance: ${/yes/i.test(await this.sh('cmd uimode night')) ? 'dark' : 'light'}`;
        case 'contrast':
          return `High contrast text: ${(await this.sh('settings get secure high_text_contrast_enabled')) === '1' ? 'on' : 'off'}`;
        case 'textSize': {
          const f = await this.sh('settings get system font_scale');
          return `Font scale: ${f === 'null' ? '1.0' : f}`;
        }
        case 'screenReader':
          return `TalkBack: ${/TalkBackService/.test(await this.sh('settings get secure enabled_accessibility_services')) ? 'on' : 'off'}`;
        case 'location':
          return `Emulator location: ${this.lastLocation ?? "none set in this run (the emulator's default is Mountain View)"}`;
        case 'bluetooth':
          if (!/: found/.test(await this.sh('service check bluetooth_manager').catch(() => '')))
            return 'Bluetooth: none (this emulator image has no Bluetooth)';
          return `Bluetooth: ${(await this.sh('settings get global bluetooth_on')) === '1' ? 'on' : 'off'}`;
        case 'screenLock':
          return `Screen lock: ${/true/.test(await this.sh('locksettings get-disabled').catch(() => '')) ? 'none (lock screen disabled)' : this.pin ? `PIN (set by this run)` : 'swipe or a lock this run did not set'}`;
        case 'biometric': {
          const d = await this.sh('dumpsys fingerprint').catch(() => '');
          const c = /"count":(\d+)/.exec(d)?.[1];
          return `Fingerprints enrolled: ${c ?? /enrolled: (\d+)/.exec(d)?.[1] ?? 'unknown'}`;
        }
        case 'battery': {
          const b = await this.sh('dumpsys battery');
          const g = (k: string) => new RegExp(`${k}: (\\S+)`).exec(b)?.[1];
          return `Battery ${g('level')}%, ${g('AC powered') === 'true' ? 'charging (AC)' : g('USB powered') === 'true' ? 'charging (USB)' : 'on battery'}, status ${({ '2': 'charging', '3': 'discharging', '4': 'not charging', '5': 'full' } as Record<string, string>)[g('status') ?? ''] ?? g('status')}`;
        }
        default:
          break;
      }
    switch (a.op) {
      case 'background': {
        const before = (await android.appState(this.serial, this.appId).catch(() => null))?.pid;
        await this.key(3);
        await sleep(a.ms ?? 3000);
        await this.resume();
        const after = (await android.appState(this.serial, this.appId).catch(() => null))?.pid; // the phone may reclaim a backgrounded app's memory
        return before && after && before !== after
          ? `The app went to the background and came back, but its process was ended meanwhile (pid ${before} → ${after}): it started fresh, so state it kept in memory is gone`
          : undefined;
      }
      // Process death: the OS reclaims a backgrounded app; coming back must restore the screen and what was typed.
      // Android kills only a process it counts as background: one second after Home the app is at times not yet one, and
      // `am kill` then does nothing and says nothing (gate-1028b-again flutter-android-phone-state: the same pid before and
      // after, so "Draft restored: no" was judged the app's fault). Asked again until the process is gone, and checked.
      case 'killInBackground': {
        const pidOf = async () => (await this.sh(`pidof ${this.appId}`).catch(() => '')).trim();
        const before = await pidOf();
        await this.key(3);
        let now = before;
        for (let i = 0; i < 8 && now && now === before; i++) {
          await sleep(1000);
          await this.sh(`am kill ${this.appId}`).catch(() => undefined);
          await sleep(300);
          now = await pidOf();
        }
        need(
          !now || now !== before,
          `the app's process (${before}) was still running after Home and 8 background kills: Android did not count it as a background process`,
        );
        await sleep(a.ms ?? 1000);
        await this.resume();
        return;
      }
      case 'appSwitcher':
        await this.key(187);
        return;
      // Swipe along the gesture bar (3-button navigation: the recents key twice): back to the app used before.
      case 'activate': {
        await this.sh('cmd statusbar collapse').catch(() => undefined); // the shade / Quick Settings stay over a resumed app otherwise (bench prompts-1024)
        // Another app's screen inside the app's own task (a Custom Tab, a share target): the way back is Back, as a person
        // does; the launcher intent would leave it on top or, for a singleTask activity, clear the app's screen state.
        for (let i = 0; i < 3; i++) {
          const top = await android
            .resumedTask(this.serial)
            .catch(() => ({}) as { pkg?: string; affinity?: string });
          if (!top.pkg || top.pkg === this.appId || top.affinity !== this.appId) break;
          await this.key(4);
          await sleep(1000);
          if (
            (await android.resumedTask(this.serial).catch(() => ({}) as { pkg?: string })).pkg ===
            this.appId
          )
            return `${this.appId} back in front (Back closed ${top.pkg}, which was open inside the app)`;
        }
        await android.launcherStart(this.serial, this.appId).catch(() => undefined);
        await sleep(1200);
        return `${this.appId} brought to the front (its task resumed; a fresh process only if it was not running)`;
      }
      case 'switchApp': {
        const nav = await this.sh('settings get secure navigation_mode').catch(() => '2');
        // 3-button: the recents key twice, a beat apart; gestures: a swipe along the bottom edge (quick switch). The front app is
        // checked, and the other way is tried when it did not change (the else branch was commented out until 2026-10-28,
        // so gesture navigation never switched).
        const front = async () =>
          (
            await this.sh(
              '(dumpsys activity activities | grep -m1 topResumedActivity) || (dumpsys activity activities | grep -m1 mResumedActivity)',
            ).catch(() => '')
          )
            .replace(/^.*\{\S+ \S+ /, '')
            .split('/')[0] ?? '';
        const was = await front(),
          sz = /(\d+)x(\d+)/.exec(await this.sh('wm size')),
          w = Number(sz?.[1] ?? 1080),
          h = Number(sz?.[2] ?? 2400);
        const keys = async () => {
            await this.key(187);
            await sleep(400);
            await this.key(187);
          },
          swipe = () => this.sh(`input swipe 60 ${h - 15} ${w - 60} ${h - 15} 250`);
        if (nav.trim() === '0') await keys();
        else await swipe();
        await sleep(1500);
        if ((await front()) === was) {
          if (nav.trim() === '0') await swipe();
          else await keys();
          await sleep(1500);
        }
        const now = await front();
        need(now !== was, `the previous app did not come to the front (still ${was || 'unknown'})`);
        return `Switched to the previous app: ${now}`;
      }
      case 'lock':
        await this.key(26);
        await sleep(a.ms ?? 2000);
        await this.key(224);
        await sleep(500);
        await this.sh('wm dismiss-keyguard');
        await sleep(800);
        return;
      case 'volumeUp':
        await this.key(24);
        return;
      case 'volumeDown':
        await this.key(25);
        return;
      case 'rotate': {
        need(
          a.value === 'landscape' || a.value === 'portrait',
          'rotate needs value landscape or portrait',
        );
        if (!this.undo.has('rotate')) {
          const rot = await this.sh('settings get system user_rotation');
          this.undo.set('rotate', async () => {
            await android.lockRotation(
              this.serial,
              /^\d$/.test(rot.trim()) ? Number(rot.trim()) : 0,
            );
          });
        }
        // A tablet's own orientation is landscape (Medium Tablet: 2560x1600 at rotation 0): user_rotation 1 turns it to
        // portrait. The rotation is from the device's own orientation, and so is the flag the surfaces swap the viewport by
        // (a1101: "rotate landscape" left every tablet in portrait).
        const turned = (a.value === 'landscape') !== (await this.naturalLandscape());
        await android.lockRotation(this.serial, turned ? 1 : 0);
        this.landscape = turned;
        await sleep(1200);
        return;
      }
      // A shake as a hand makes one: ten quick reversals within about a second (shake detectors such as react-native-shake
      // count several direction changes; one strong reading satisfied only the simplest ones), then the phone at rest.
      case 'shake': {
        for (let i = 0; i < 10; i++) {
          await android.adb(
            this.serial,
            ['emu', 'sensor', 'set', 'acceleration', i % 2 ? '0:-25:9.8' : '0:25:9.8'],
            10_000,
          );
          await sleep(70);
        }
        await android.adb(this.serial, ['emu', 'sensor', 'set', 'acceleration', '0:9.8:0'], 10_000);
        return;
      }
      case 'appearance': {
        need(a.value === 'dark' || a.value === 'light', 'appearance needs value dark or light');
        if (!this.undo.has('appearance')) {
          const was = /yes/.test(await this.sh('cmd uimode night')) ? 'yes' : 'no';
          this.undo.set('appearance', () => this.sh(`cmd uimode night ${was}`));
        }
        await this.sh(`cmd uimode night ${a.value === 'dark' ? 'yes' : 'no'}`);
        await sleep(800);
        return;
      }
      case 'textSize': {
        const v = TEXT_ANDROID[a.value ?? ''];
        need(!!v, 'textSize needs value small, default, large or largest');
        if (!this.undo.has('textSize')) {
          const was = await this.sh('settings get system font_scale');
          this.undo.set('textSize', () =>
            this.sh(`settings put system font_scale ${/^\d/.test(was) ? was : '1.0'}`),
          );
        }
        await this.sh(`settings put system font_scale ${v}`);
        await sleep(800);
        return;
      }
      case 'location': {
        if (/^(clear|reset|none)$/i.test(a.value ?? '')) {
          await android.adb(this.serial, ['emu', 'geo', 'fix', '-122.084', '37.422'], 10_000);
          this.lastLocation = undefined;
          return "Location back to the emulator's default (Mountain View)";
        }
        const p = parseLatLon(a.value);
        const r = await android.adb(
          this.serial,
          ['emu', 'geo', 'fix', String(p.lon), String(p.lat)],
          10_000,
        );
        need(
          r.code === 0 && !/KO/.test(r.stdout),
          `geo fix: ${(r.stderr || r.stdout).trim().slice(0, 200)}`,
        );
        this.lastLocation = `${p.lat},${p.lon}`;
        return;
      }
      // A fingerprint on the emulator's sensor: finger 1 is the enrolled one (enrolled once in the device's snapshot).
      case 'biometric': {
        if (/^enroll\b/.test(a.value ?? ''))
          return this.enrollFingerprint(/\b(\d{4,8})\b/.exec(a.value!)?.[1]);
        need(
          a.value === 'match' || a.value === 'fail',
          'biometric needs value match, fail, enroll or status',
        );
        const enrolled =
          /enrollments|fingerprint/i.test(await this.sh('dumpsys fingerprint').catch(() => '')) &&
          !/"count":0|enrolled: 0/i.test(await this.sh('dumpsys fingerprint').catch(() => ''));
        const r = await android.adb(
          this.serial,
          ['emu', 'finger', 'touch', a.value === 'match' ? '1' : '9'],
          10_000,
        );
        need(
          r.code === 0 && !/KO/.test(r.stdout),
          `finger touch: ${(r.stderr || r.stdout).trim().slice(0, 200)}`,
        );
        if (!enrolled && a.value === 'match')
          throw new Error(
            'no fingerprint is enrolled on this emulator: the touch was sent but cannot match',
          );
        return a.value === 'fail' ? NO_MATCH_STAYS_OPEN : undefined;
      }
      case 'network': {
        need(
          ['offline', 'online', 'slow'].includes(a.value ?? ''),
          'network needs value offline, online or slow',
        );
        const emu = (...x: string[]) => android.adb(this.serial, ['emu', 'network', ...x], 10_000);
        // slow: the emulator's modem at EDGE speed with GPRS latency (a weak mobile signal); online puts it back.
        if (a.value === 'slow') {
          this.undo.set('networkSpeed', async () => {
            await emu('speed', 'full');
            await emu('delay', 'none');
          });
          await emu('speed', 'edge');
          await emu('delay', 'gprs');
          return 'Network is slow now (EDGE speed, GPRS latency)';
        }
        if (a.value === 'online' && this.undo.has('networkSpeed')) {
          await emu('speed', 'full');
          await emu('delay', 'none');
        }
        this.undo.set('network', () => this.sh('svc wifi enable; svc data enable'));
        await this.sh(
          a.value === 'offline'
            ? 'svc wifi disable; svc data disable'
            : 'svc wifi enable; svc data enable',
        );
        await sleep(1500);
        return;
      }
      // An incoming phone call (rings for ms, then the caller hangs up) or text message on the emulator's modem.
      case 'call': {
        const num = (a.value ?? '5551234').replace(/[^0-9+]/g, '') || '5551234';
        await android.adb(this.serial, ['emu', 'gsm', 'call', num], 10_000);
        await sleep(a.ms ?? 4000);
        await android.adb(this.serial, ['emu', 'gsm', 'cancel', num], 10_000);
        await sleep(800);
        return;
      }
      case 'sms': {
        const m = /^\s*([0-9+]{3,})\s*[:,]\s*(.+)$/.exec(a.value ?? '');
        const num = m?.[1] ?? '5551234',
          text = m?.[2] ?? (a.value || 'QA message');
        const r = await android.adb(this.serial, ['emu', 'sms', 'send', num, text], 10_000);
        need(
          r.code === 0 && !/KO/.test(r.stdout),
          `sms: ${(r.stderr || r.stdout).trim().slice(0, 200)}`,
        );
        return;
      }
      // A notification from the system shell (the app's own push needs its server): tests how the app handles the interruption.
      case 'notification': {
        need(!!a.value, 'notification needs the text in value');
        await this.sh(`cmd notification post -S bigtext -t QA qa_probe ${sh1(a.value!)}`);
        return;
      }
      // The notification shade, opened by the system UI service (an edge swipe can land on the status bar instead).
      case 'notifications': {
        await this.sh(
          a.value === 'close' ? 'cmd statusbar collapse' : 'cmd statusbar expand-notifications',
        );
        await sleep(1000);
        if (a.value === 'close') return;
        const notes = await this.postedNotifications().catch(() => [] as string[]);
        return notes.length
          ? `The app's notifications: ${notes.join(' | ')}`
          : 'The app has no notifications showing';
      }
      // The phone's calendar, read from the calendar provider: proof an event was saved.
      case 'calendar':
        return calendarFact(
          await android.calendarEvents(this.serial),
          a.value,
          this.calendarBefore,
        );
      // Open a notification: wait until the app has posted it (notification service), open the shade, tap it there.
      case 'tapNotification': {
        need(!!a.value, 'tapNotification needs part of the notification text in value');
        const want = a.value!.toLowerCase(),
          wait = a.ms ?? 20_000,
          until = Date.now() + wait;
        let seen: string[] = [];
        while (Date.now() < until) {
          seen = await this.postedNotifications();
          if (seen.some((x) => x.toLowerCase().includes(want))) break;
          await sleep(500);
        }
        need(
          seen.some((x) => x.toLowerCase().includes(want)),
          `no notification containing "${a.value}" from the app within ${Math.round(wait / 1000)} s${seen.length ? ` (it has posted: ${seen.join(' | ')})` : ''}`,
        );
        need(!!this.tapText, 'tapNotification: this adapter cannot tap in the shade');
        // (a heads-up still showing slides into the shade as it opens: the tap waits for it to settle, and is tried again
        // when it missed — 2026-10-21. "Missed" = the shade is still open: an ongoing / not-auto-cancel notification stays
        // posted after it opened the app, and a second tap opened it twice. The shade's own elements (SystemUI ids) are
        // listed while it is open and gone once a tap has opened the app — measured on Android 15, 2026-10-28.)
        const shadeOpen = async () =>
          (await this.nodes().catch(() => [])).some((n) =>
            /^com\.android\.systemui:id\/(notification_stack_scroller|expanded_qs_scroll_view|qs_frame|quick_settings_panel|btn_clear_all|header_label)$/.test(
              n.id,
            ),
          );
        for (let attempt = 0; attempt < 2; attempt++) {
          await this.sh('cmd statusbar expand-notifications');
          await sleep(attempt ? 2500 : 1800);
          need(
            await this.tapText!(a.value!),
            `"${a.value}" is posted but was not found in the open shade`,
          );
          await sleep(1500);
          if (
            !(await shadeOpen()) ||
            !(await this.postedNotifications()).some((x) => x.toLowerCase().includes(want))
          )
            break;
        }
        return `Opened the notification: ${seen.find((x) => x.toLowerCase().includes(want))}`;
      }
      // ---- device knowledge pack, step 1 (device-packs/catalog.json, android-35) ----
      case 'permission': {
        const p = parsePermission(a.value),
          perms =
            p.service === 'all'
              ? Object.values(ANDROID_PERMISSIONS).flat()
              : (ANDROID_PERMISSIONS[p.service] ?? []);
        need(perms.length > 0, `Android has no runtime permission for "${p.service}"`);
        const done: string[] = [];
        for (const perm of perms) {
          const cmd =
            p.action === 'grant'
              ? `pm grant ${this.appId} ${perm}`
              : p.action === 'revoke'
                ? `pm revoke ${this.appId} ${perm}`
                : `pm revoke ${this.appId} ${perm}; pm clear-permission-flags ${this.appId} ${perm} user-set user-fixed`;
          const r = await android.adb(this.serial, ['shell', cmd], 15_000);
          if (
            r.code === 0 &&
            !/Exception|not a changeable|has not requested/i.test(r.stdout + r.stderr)
          )
            done.push(perm.replace('android.permission.', ''));
        }
        need(
          done.length > 0,
          `${this.appId} does not request any ${p.service} permission (${perms.map((x) => x.replace('android.permission.', '')).join(', ')})`,
        );
        return `Permission ${p.service}: ${p.action === 'grant' ? 'granted' : p.action === 'revoke' ? 'revoked (denied)' : 'reset (the app asks again)'} — ${done.join(', ')}`;
      }
      case 'addPhoto': {
        const set = a.value && !existsSync(a.value) ? bundledMedia(a.value) : null;
        // (a bundled set; Android has no Live Photo: its photo goes in alone. Videos go to Movies and are checked in the video index.)
        if (set?.length) {
          const files = /live/i.test(a.value!) ? set.filter((f) => !isVideo(f)) : set,
            added: string[] = [];
          for (const f of files) {
            const name = path.basename(f),
              v = isVideo(f),
              dest = `/sdcard/${v ? 'Movies' : 'Pictures'}/${name}`;
            await this.pushChecked(f, dest, 60_000);
            // (Android 10 has no scan_file call: the media scanner broadcast does it there)
            let q = '';
            for (let i = 0; i < 16 && !q.includes(name); i++) {
              await this.sh(
                (await this.sdk()) < 30
                  ? `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d ${sh1(`file://${dest}`)}`
                  : `content call --uri content://media --method scan_file --arg ${sh1(dest)}`,
              ).catch(() => '');
              await sleep(800 + i * 500);
              q = await this.sh(
                `content query --uri content://media/external/${v ? 'video' : 'images'}/media --projection _display_name --where "_display_name='${name}'"`,
              ).catch(() => '');
            }
            need(q.includes(name), `${name} was copied but the gallery did not index it`);
            added.push(name);
          }
          return `Added ${added.join(', ')} to the gallery${/live/i.test(a.value!) ? ' (Android has no Live Photos: the still only)' : ''}`;
        }
        const dir = mkdtempSync(path.join(tmpdir(), 'qa-media-'));
        try {
          const f =
              a.value && existsSync(a.value)
                ? a.value
                : samplePng(
                    path.join(
                      dir,
                      `${(a.value || 'qa-photo').replace(/[^\w.-]/g, '-').replace(/\.png$/i, '')}.png`,
                    ),
                    a.value || 'qa',
                  ),
            name = path.basename(f),
            dest = `/sdcard/Pictures/${name}`;
          await this.pushChecked(f, dest, 30_000);
          // (just after boot the media store is still busy: the scan is asked again for up to ~75 s; 30 s was not enough on
          // Android 15-16 right after a training chunk booted the phone, 2026-10-28)
          let q = '';
          for (let i = 0; i < 16 && !q.includes(name); i++) {
            await this.sh(
              (await this.sdk()) < 30
                ? `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d ${sh1(`file://${dest}`)}`
                : `content call --uri content://media --method scan_file --arg ${sh1(dest)}`,
            ).catch(() => '');
            await sleep(800 + i * 500);
            q = await this.sh(
              `content query --uri content://media/external/images/media --projection _display_name --where "_display_name='${name.replace(/'/g, '')}'"`,
            ).catch(() => '');
          }
          need(q.includes(name), `${name} was copied but the gallery did not index it`);
          return `Added ${name} to the gallery (Pictures)`;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      case 'addContact': {
        const c = parseContact(a.value);
        await this.sh(
          'content insert --uri content://com.android.contacts/raw_contacts --bind aggregation_mode:i:0',
        );
        const id = /_id=(\d+)/.exec(
          await this.sh(
            "content query --uri content://com.android.contacts/raw_contacts --projection _id --sort '_id DESC'",
          ),
        )?.[1];
        need(!!id, 'contact: no raw contact id');
        const ins = (mt: string, d: string, extra = '') =>
          this.sh(
            `content insert --uri content://com.android.contacts/data --bind raw_contact_id:i:${id} --bind mimetype:s:vnd.android.cursor.item/${mt} --bind data1:s:${sh1(d)}${extra}`,
          );
        await ins('name', c.name);
        if (c.phone) await ins('phone_v2', c.phone, ' --bind data2:i:2');
        if (c.email) await ins('email_v2', c.email, ' --bind data2:i:1');
        return contactFact(await android.contacts(this.serial), c.name);
      }
      case 'contacts':
        return contactFact(await android.contacts(this.serial), a.value);
      case 'addEvent': {
        const e = parseEvent(a.value);
        const calId = async () =>
          /_id=(\d+)/.exec(
            await this.sh(
              'content query --uri content://com.android.calendar/calendars --projection _id',
            ),
          )?.[1];
        // A phone with no account has no calendar until its Calendar app makes one: a local one ("QA", on the phone only) is
        // made for it (as a sync adapter may), else the event had nowhere to go (every training phone, 2026-10-28).
        if (!(await calId()))
          await this.sh(
            `content insert --uri "content://com.android.calendar/calendars?caller_is_syncadapter=true&account_name=qa&account_type=LOCAL" --bind name:s:qa --bind account_name:s:qa --bind account_type:s:LOCAL --bind calendar_displayName:s:QA --bind calendar_access_level:i:700 --bind ownerAccount:s:qa --bind visible:i:1 --bind sync_events:i:1`,
          ).catch(() => '');
        const cal = (await calId()) ?? '1';
        await this.sh(
          `content insert --uri content://com.android.calendar/events --bind calendar_id:i:${cal} --bind title:s:${sh1(e.title)} --bind dtstart:l:${e.start} --bind dtend:l:${e.start + e.minutes * 60_000} --bind eventTimezone:s:${sh1(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')}`,
        );
        return calendarFact(
          await android.calendarEvents(this.serial),
          e.title,
          this.calendarBefore,
        );
      }
      case 'openSettings': {
        const v = (a.value ?? '').trim(),
          alias: Record<string, string> = {
            app: 'APPLICATION_DETAILS_SETTINGS',
            notifications: 'APP_NOTIFICATION_SETTINGS',
            location: 'LOCATION_SOURCE_SETTINGS',
            wifi: 'WIFI_SETTINGS',
            bluetooth: 'BLUETOOTH_SETTINGS',
            display: 'DISPLAY_SETTINGS',
            language: 'LOCALE_SETTINGS',
            date: 'DATE_SETTINGS',
            battery: 'BATTERY_SAVER_SETTINGS',
            accessibility: 'ACCESSIBILITY_SETTINGS',
            captions: 'CAPTIONING_SETTINGS',
            'color correction': 'com.android.settings.ACCESSIBILITY_COLOR_SPACE_SETTINGS',
            'colour correction': 'com.android.settings.ACCESSIBILITY_COLOR_SPACE_SETTINGS',
            'color and motion': 'ACCESSIBILITY_COLOR_MOTION_SETTINGS',
            'colour and motion': 'ACCESSIBILITY_COLOR_MOTION_SETTINGS',
            'color contrast': 'ACCESSIBILITY_COLOR_CONTRAST_SETTINGS',
            'colour contrast': 'ACCESSIBILITY_COLOR_CONTRAST_SETTINGS',
            airplane: 'AIRPLANE_MODE_SETTINGS',
            security: 'SECURITY_SETTINGS',
            storage: 'INTERNAL_STORAGE_SETTINGS',
            '': 'SETTINGS',
          };
        // (an alias may name Settings' own action: com.android.settings.…)
        const al = alias[v.toLowerCase()];
        const act = /^(android|com\.android)\.settings\./.test(v)
          ? v
          : al?.includes('.')
            ? al
            : `android.settings.${al ?? v.toUpperCase().replace(/[^A-Z_]/g, '_')}`;
        const extra = /APPLICATION_DETAILS/.test(act)
          ? ` -d package:${this.appId}`
          : /APP_NOTIFICATION_SETTINGS/.test(act)
            ? ` --es android.provider.extra.APP_PACKAGE ${this.appId}`
            : '';
        const r = await this.sh(`am start -W -a ${act}${extra}`);
        need(!/Error|unable to resolve/i.test(r), `no Settings screen for ${act}`);
        await sleep(1000);
        return `Opened ${act.replace(/^(com\.)?android\.settings\./, '')}`;
      }
      case 'airplane': {
        need(a.value === 'on' || a.value === 'off', 'airplane needs text on or off');
        this.undo.set('airplane', () => this.sh('cmd connectivity airplane-mode disable'));
        await this.sh(`cmd connectivity airplane-mode ${a.value === 'on' ? 'enable' : 'disable'}`);
        await sleep(1500);
        return;
      }
      case 'battery': {
        const lvl = Number(/\d+/.exec(a.value ?? '')?.[0] ?? 'NaN');
        const plug = /unplug|discharg/i.test(a.value ?? '')
          ? 'off'
          : /charg|plug/i.test(a.value ?? '')
            ? 'on'
            : null;
        need(
          !Number.isNaN(lvl) || !!plug,
          'battery needs text "15" (percent), optionally "unplugged" or "charging"',
        );
        this.undo.set('battery', async () => {
          for (const x of [
            ['capacity', '100'],
            ['ac', 'on'],
            ['status', 'charging'],
          ])
            await android.adb(this.serial, ['emu', 'power', ...x], 10_000);
        });
        if (!Number.isNaN(lvl))
          await android.adb(
            this.serial,
            ['emu', 'power', 'capacity', String(Math.max(0, Math.min(100, lvl)))],
            10_000,
          );
        // the charger and the battery's status are separate on the emulator: unplugging alone leaves status "charging"
        if (plug) {
          await android.adb(this.serial, ['emu', 'power', 'ac', plug], 10_000);
          await android.adb(
            this.serial,
            ['emu', 'power', 'status', plug === 'off' ? 'discharging' : 'charging'],
            10_000,
          );
        }
        await sleep(800);
        let b = await this.sh('dumpsys battery').catch(() => '');
        let g = (k: string) => new RegExp(`${k}: (\\S+)`).exec(b)?.[1];
        // (Android 10's emulator keeps reporting the charger after "power ac off": the battery service's own test override then)
        if (
          (plug && g('AC powered') !== (plug === 'on' ? 'true' : 'false')) ||
          (!Number.isNaN(lvl) && g('level') !== String(Math.max(0, Math.min(100, lvl))))
        ) {
          const was = this.undo.get('battery');
          this.undo.set('battery', async () => {
            await this.sh('dumpsys battery reset').catch(() => '');
            await was?.();
          });
          if (plug)
            await this.sh(
              plug === 'off'
                ? 'dumpsys battery unplug; dumpsys battery set status 3'
                : 'dumpsys battery set ac 1; dumpsys battery set status 2',
            );
          if (!Number.isNaN(lvl))
            await this.sh(`dumpsys battery set level ${Math.max(0, Math.min(100, lvl))}`);
          await sleep(500);
          b = await this.sh('dumpsys battery').catch(() => '');
          g = (k: string) => new RegExp(`${k}: (\\S+)`).exec(b)?.[1];
        }
        return `Battery now: ${g('level') ?? '?'}%, AC powered ${g('AC powered') ?? '?'}, status ${({ '2': 'charging', '3': 'discharging', '4': 'not charging', '5': 'full' } as Record<string, string>)[g('status') ?? ''] ?? g('status') ?? '?'}`;
      }
      case 'cameraImage': {
        const dir = mkdtempSync(path.join(tmpdir(), 'qa-cam-'));
        const f =
          a.value && existsSync(a.value)
            ? a.value
            : samplePng(path.join(dir, 'camera.png'), a.value || 'camera');
        this.undo.set('cameraImage', () =>
          android.adb(this.serial, ['emu', 'virtualscene-image', 'table'], 10_000),
        );
        const r = await android.adb(this.serial, ['emu', 'virtualscene-image', 'table', f], 10_000);
        need(
          r.code === 0 && !/KO/.test(r.stdout),
          `virtualscene-image: ${(r.stderr || r.stdout).trim().slice(0, 200)}`,
        );
        return "The camera now sees the image (virtual scene, table): point the app's camera at it";
      }
      case 'contrast': {
        need(a.value === 'on' || a.value === 'off', 'contrast needs text on or off');
        this.undo.set('contrast', () =>
          this.sh('settings put secure high_text_contrast_enabled 0'),
        );
        await this.sh(`settings put secure high_text_contrast_enabled ${a.value === 'on' ? 1 : 0}`);
        await sleep(800);
        return;
      }
      case 'reduceMotion': {
        need(a.value === 'on' || a.value === 'off', 'reduceMotion needs text on or off');
        const k = [
          'animator_duration_scale',
          'transition_animation_scale',
          'window_animation_scale',
        ];
        this.undo.set('reduceMotion', async () => {
          for (const x of k) await this.sh(`settings put global ${x} 1`);
        });
        for (const x of k) await this.sh(`settings put global ${x} ${a.value === 'on' ? 0 : 1}`);
        return;
      }
      case 'locationRoute': {
        const r = parseRoute(a.value);
        let stop = false;
        this.undo.set('locationRoute', async () => {
          stop = true;
        });
        // The emulator has no route command: the engine moves the fix along the path in the background (1 update / s).
        void (async () => {
          for (let i = 0; i < r.points.length - 1 && !stop; i++) {
            const p = r.points[i]!,
              q = r.points[i + 1]!;
            const metres = Math.hypot(
                (q.lat - p.lat) * 111_320,
                (q.lon - p.lon) * 111_320 * Math.cos((p.lat * Math.PI) / 180),
              ),
              steps = Math.max(1, Math.round(metres / r.speed));
            for (let k = 0; k <= steps && !stop; k++) {
              const lat = p.lat + ((q.lat - p.lat) * k) / steps,
                lon = p.lon + ((q.lon - p.lon) * k) / steps;
              await android
                .adb(this.serial, ['emu', 'geo', 'fix', String(lon), String(lat)], 10_000)
                .catch(() => undefined);
              await sleep(1000);
            }
          }
        })();
        return routeFact(r);
      }
      // Android 15 has no Live Activities: the nearest is the app's ongoing (progress) notification, listed here.
      case 'liveActivities': {
        const notes = await this.postedNotifications().catch(() => [] as string[]);
        return notes.length
          ? `Android 15 has no Live Activities; the app's notifications (ongoing ones included): ${notes.join(' | ')}`
          : 'Android 15 has no Live Activities, and the app has no notifications showing';
      }
      case 'appState': {
        const inst = (await this.sh(`pm path ${this.appId}`).catch(() => '')).includes('package:');
        if (!inst) return `${this.appId} is not installed`;
        const pid = (await this.sh(`pidof ${this.appId}`).catch(() => '')).trim(),
          top = await this.sh(
            '(dumpsys activity activities | grep -m1 topResumedActivity) || (dumpsys activity activities | grep -m1 mResumedActivity)',
          ).catch(() => '');
        return `${this.appId}: installed, ${pid ? `running (pid ${pid})` : 'not running'}${top.includes(this.appId) ? ', in front' : ''}`;
      }
      // A file in Downloads (Files app, document picker): text "name.ext" (sample content) or a path.
      case 'addFile': {
        need(!!a.value, 'addFile needs a file name (e.g. "invoice.pdf") or a path');
        const dir = mkdtempSync(path.join(tmpdir(), 'qa-file-'));
        try {
          const b = existsSync(a.value!) ? null : bundledMedia(a.value, true)?.[0];
          const src = existsSync(a.value!)
            ? a.value!
            : (b ?? path.join(dir, path.basename(a.value!)));
          if (src !== a.value && !b) writeFileSync(src, sampleFile(path.basename(src)));
          const dest = `/sdcard/Download/${path.basename(src)}`;
          await this.pushChecked(src, dest, 30_000); // (a just-booted emulator can end a good push with a non-zero code)
          await this.sh(
            (await this.sdk()) < 30
              ? `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d ${sh1(`file://${dest}`)}`
              : `content call --uri content://media --method scan_file --arg ${sh1(dest)}`,
          ).catch(() => '');
          return `Added ${path.basename(src)} to Downloads`;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      case 'deviceLogs': {
        const pid = (await this.sh(`pidof ${this.appId}`).catch(() => '')).trim().split(/\s+/)[0];
        const out = await this.sh(pid ? `logcat -d -t 400 --pid=${pid}` : 'logcat -d -t 400');
        const lines = out
          .split('\n')
          .filter((l) => l && (!a.value || l.toLowerCase().includes(a.value.toLowerCase())))
          .slice(-60);
        return lines.length
          ? `Last ${lines.length} log lines${pid ? '' : ' (app not running: all processes)'}:\n${lines.map((l) => l.slice(0, 300)).join('\n')}`
          : 'No matching log lines';
      }
      // A key the keyboard or system handles: a name (enter, search, tab, escape, back, menu, delete) or a KEYCODE number.
      case 'pressKey': {
        const k: Record<string, number> = {
          screenshot: 120,
          sysrq: 120,
          enter: 66,
          search: 84,
          tab: 61,
          escape: 111,
          back: 4,
          menu: 82,
          delete: 67,
          del: 67,
          space: 62,
          up: 19,
          down: 20,
          left: 21,
          right: 22,
          home: 3,
          appswitch: 187,
          camera: 27,
        };
        const v = (a.value ?? '').trim().toLowerCase();
        // Keys pressed together ("power+volume up": silence the ringer, "power+volume down": screenshot).
        if (v.includes('+')) {
          const names: Record<string, string> = {
            power: 'KEYCODE_POWER',
            'volume up': 'KEYCODE_VOLUME_UP',
            'volume down': 'KEYCODE_VOLUME_DOWN',
            ctrl: 'KEYCODE_CTRL_LEFT',
            alt: 'KEYCODE_ALT_LEFT',
            shift: 'KEYCODE_SHIFT_LEFT',
            meta: 'KEYCODE_META_LEFT',
            tab: 'KEYCODE_TAB',
            space: 'KEYCODE_SPACE',
          };
          const ks = v
            .split('+')
            .map(
              (x) =>
                names[x.trim()] ??
                (/^[a-z0-9]$/.test(x.trim()) ? `KEYCODE_${x.trim().toUpperCase()}` : ''),
            );
          need(
            ks.every(Boolean),
            'pressKey chord: keys joined by + (power, volume up, volume down, ctrl, alt, shift, meta, tab, space, a letter or digit)',
          );
          await this.sh(`input keycombination ${ks.join(' ')}`);
          await sleep(600);
          return `Pressed ${v} together`;
        }
        const code = k[v] ?? (/^\d+$/.test(v) ? Number(v) : NaN);
        need(
          !Number.isNaN(code),
          'pressKey needs a key name (enter, search, tab, escape, back, delete…), keys joined by + (power+volume up) or a keycode number',
        );
        await this.key(code);
        return;
      }
      // Whether the keyboard shows: a window of an input method package on screen (QaTree reads every window; the
      // input method service's dump otherwise, whose field names change between versions). Escape closes it; Back if it
      // stays (Back with the keyboard up closes only the keyboard). Found on an Android 15 CI emulator, where the keyboard
      // stayed up and covered the next button.
      case 'hideKeyboard': {
        const shown = () => this.keyboardShown();
        if (!(await shown())) {
          await sleep(150);
          return 'No keyboard was showing';
        }
        await this.key(111);
        await sleep(400);
        if (await shown()) {
          await this.key(4);
          await sleep(400);
        }
        return (await shown()) ? 'The keyboard did not close' : 'Keyboard hidden';
      }
      // Turn the phone off and on again: back when it has booted and its storage is ready; the app is opened again.
      case 'reboot': {
        await android.adb(this.serial, ['reboot'], 30_000).catch(() => undefined);
        await sleep(5000);
        await android.adb(this.serial, ['wait-for-device'], 180_000);
        for (let i = 0; i < 90; i++) {
          if ((await this.sh('getprop sys.boot_completed').catch(() => '')) === '1') break;
          await sleep(2000);
        }
        for (let i = 0; i < 45; i++) {
          if (
            await this.sh('touch /sdcard/Download/.qa-ready && rm /sdcard/Download/.qa-ready').then(
              () => true,
              () => false,
            )
          )
            break;
          await sleep(2000);
        }
        await sleep(5000);
        await this.resume();
        await sleep(2500);
        return 'The phone restarted; the app is open again';
      }
      case 'uninstallApp': {
        const id = a.value?.trim() || this.appId;
        await android.uninstall(this.serial, id);
        need(
          !(await this.sh(`pm path ${id}`).catch(() => '')).includes('package:'),
          `${id} is still installed`,
        );
        if (id === this.appId && this.buildPath)
          this.undo.set('app', async () => {
            await android.install(this.serial, this.buildPath!);
          });
        return `Uninstalled ${id}${id === this.appId ? (this.buildPath ? ' (installApp puts it back)' : ' (no build to put it back from: installApp needs a path)') : ''}`;
      }
      case 'installApp': {
        const p = a.value?.trim() || this.buildPath;
        need(
          !!p,
          'installApp needs the path of an .apk (the app under test comes back from its build when the run has one)',
        );
        await android.install(this.serial, p!);
        await android.waitOnline(this.serial);
        this.undo.delete('app');
        if (!a.value) {
          await this.resume();
          await sleep(1500);
        }
        return `Installed ${path.basename(p!)}${a.value ? '' : ' and opened it'}`;
      }
      case 'bluetooth': {
        need(a.value === 'on' || a.value === 'off', 'bluetooth needs value on, off or status');
        if (!this.undo.has('bluetooth')) {
          const was = await this.sh('settings get global bluetooth_on');
          this.undo.set('bluetooth', () =>
            this.sh(`cmd bluetooth_manager ${was === '1' ? 'enable' : 'disable'}`),
          );
        }
        // (cmd bluetooth_manager from Android 13; svc bluetooth before; an image with no Bluetooth service has no radio at all)
        need(
          /: found/.test(await this.sh('service check bluetooth_manager').catch(() => '')),
          'this emulator image has no Bluetooth',
        );
        const want = a.value === 'on' ? '1' : '0';
        await this.sh(
          `cmd bluetooth_manager ${a.value === 'on' ? 'enable' : 'disable'} 2>/dev/null`,
        ).catch(() => '');
        for (let i = 0; i < 6 && (await this.sh('settings get global bluetooth_on')) !== want; i++)
          await sleep(500);
        if ((await this.sh('settings get global bluetooth_on')) !== want) {
          await this.sh(`svc bluetooth ${a.value === 'on' ? 'enable' : 'disable'}`).catch(() => '');
          for (
            let i = 0;
            i < 10 && (await this.sh('settings get global bluetooth_on')) !== want;
            i++
          )
            await sleep(500);
        }
        // (Android 11-12 emulator images ignore svc bluetooth: the radio stays on, probe 2026-10-28)
        need(
          (await this.sh('settings get global bluetooth_on')) === want,
          `this emulator image has no way to turn Bluetooth ${a.value} from the shell (Android ${await this.sh('getprop ro.build.version.release').catch(() => '?')}: the system ignored the command)`,
        );
        return `Bluetooth ${a.value}`;
      }
      // Two apps side by side: the app under test on top, the other (a package, opened first so it is in Recents) below —
      // Recents › the app's icon › Split screen › the other app's card. "off" puts the app back full screen.
      case 'splitScreen': {
        const comp = await this.component();
        if (/^(off|exit|none|full ?screen)$/i.test(a.value ?? '')) {
          await this.exitSplit(comp);
          return 'The app is full screen again';
        }
        const other = (a.value ?? '').trim() || 'com.android.settings';
        need(
          /^[\w.]+$/.test(other),
          "splitScreen needs the other app's package (e.g. com.android.chrome) or off",
        );
        await android.launcherStart(this.serial, other);
        await sleep(2000);
        await this.resume();
        await sleep(1800);
        this.undo.set('split', () => this.exitSplit(comp));
        await this.key(187);
        await sleep(1800);
        // The app's card is the one in the middle of Recents (the previous app's card peeks in at the edge, and a tap on its
        // icon only scrolls to it); read again while Recents is still animating in (Android 10-16, 2026-10-28).
        const W = Number(/(\d+)x\d+/.exec(await this.sh('wm size'))?.[1] ?? 1080),
          mid = (n: { x: number; w: number }) => Math.abs(n.x + n.w / 2 - W / 2);
        // Tablets (Android 13+ large screens): Recents has its own Split button under the app's card (the app in front is the
        // first half), then "Tap another app" (android-34/35/36-tablet, 2026-10-29: the cards' icons were not readable there).
        let split: { x: number; y: number; w: number; h: number } | undefined;
        // (a phone's Recents lists its cards' icons and has no Split button: the menu below; a busy tablet's Recents can take
        // several seconds to be readable, android-33/36-tablet 2026-10-29)
        for (let i = 0; i < 8 && !split; i++) {
          const ns = await this.nodes();
          split = ns.find((n) => /launcher:id\/action_split$/.test(n.id) && n.w > 0);
          if (
            !split &&
            ns.some((n) => /launcher:id\/icon$/.test(n.id) && n.w > 0) &&
            (W < 1800 || i >= 3)
          )
            break;
          if (!split) await sleep(1000);
        }
        if (!split) {
          let icon: { x: number; y: number; w: number; h: number } | undefined;
          for (let i = 0; i < 4 && !icon; i++) {
            icon = (await this.nodes())
              .filter((n) => /launcher:id\/icon$/.test(n.id) && n.w > 0)
              .sort((p, q) => mid(p) - mid(q))[0];
            if (!icon) await sleep(1000);
          }
          need(!!icon, 'Recents shows no app icon to open its menu');
          for (let i = 0; i < 2 && !split; i++) {
            await this.tapNode(icon!);
            for (let k = 0; k < 4 && !split; k++) {
              await sleep(900);
              split = (await this.nodes()).find((n) => /^Split (screen|left|top)$/i.test(n.t));
            }
          }
          need(
            !!split,
            "the app's Recents menu has no Split screen (the app may not support multi-window)",
          );
        }
        // (tablets, Android 14+: the menu offers "Split left" / "Split right" (landscape) or "Split top" / "Split bottom"
        // instead of "Split screen": the app goes left / on top, android-34/35-tablet 2026-10-29)
        // (Recents animates into its picker: read again until the other apps' cards show; "task" up to Android 13, "task_view_single" after)
        await this.tapNode(split!);
        let card: { x: number; y: number; w: number; h: number } | undefined;
        // (a tablet's picker is a grid of equal cards, each named after its app: the other app's card by its name, else the
        // widest, ties to the most recent — right column first, then top; it took Settings' card beside the app instead of
        // Files', android-35-tablet 2026-10-31)
        const label = await this.appLabel(other).catch(() => '');
        for (let i = 0; i < 6 && !card; i++) {
          await sleep(1000);
          const cs = (await this.nodes()).filter(
            (n) => /launcher:id\/(task|task_view\w*|snapshot)$/.test(n.id) && n.w > 0,
          );
          card =
            (label
              ? cs.find(
                  (n) =>
                    /launcher:id\/(task|task_view\w*)$/.test(n.id) && (n.d || n.t).trim() === label,
                )
              : undefined) ?? cs.sort((p, q) => q.w - p.w || q.x - p.x || p.y - q.y)[0];
        }
        // (Android 10-11: the app goes to the top half and the bottom shows the Home screen, not Recents: the other app is
        // simply opened there)
        if (!card && (await this.sdk()) <= 30) {
          await android.launcherStart(this.serial, other);
          await sleep(2500);
          const st = await this.sh(
            'dumpsys activity activities | grep -E "Stack #|mode=split" | head -6',
          ).catch(() => '');
          need(
            /split-screen/.test(st),
            `the split did not hold: ${st.replace(/\s+/g, ' ').slice(0, 160)}`,
          );
          return `Split screen: the app with ${other}`;
        }
        if (!card) {
          const ns = await this.nodes();
          throw new Error(
            `no other app in Recents to put beside it (screen: ${ns
              .filter((n) => n.t || /launcher/.test(n.id))
              .slice(0, 14)
              .map((n) => n.t || n.id.split('/').pop())
              .join(' · ')})`,
          );
        }
        await this.tapNode(card!);
        await sleep(2000);
        const w = await this.sh(
          'dumpsys activity activities | grep -E "mode=multi-window|windowingMode=6|split" | head -3',
        ).catch(() => '');
        return `Split screen: the app with ${other}${w ? '' : ' (the split was not confirmed in the window list)'}`;
      }
      // Predictive back: a finger from the left edge that stops a third of the way (the system shows where back leads) and
      // goes back to the edge (cancelled: the app must stay where it was), or on to the middle (commit: back happens).
      case 'backPeek': {
        const v = (a.value ?? 'cancel').toLowerCase();
        need(v === 'cancel' || v === 'commit', 'backPeek needs value cancel (default) or commit');
        need(
          (await this.sdk()) >= 33,
          'the back preview (predictive back) came with Android 13: on this Android a back gesture cannot be held and cancelled',
        );
        const sz = /(\d+)x(\d+)/.exec(await this.sh('wm size'));
        const W = Number(sz?.[1] ?? 1080),
          Hh = Number(sz?.[2] ?? 2400),
          y = Hh * 0.55;
        const pts = [0.005, 0.05, 0.12, 0.2, 0.28, 0.32].map((f) => ({ x: W * f, y })),
          hold = [{ fingers: [pts[pts.length - 1]!], waitMs: 900 }];
        const tail =
          v === 'cancel'
            ? [0.2, 0.1, 0.03, 0.005].map((f) => ({ fingers: [{ x: W * f, y }], waitMs: 25 }))
            : [0.4, 0.5, 0.6].map((f) => ({ fingers: [{ x: W * f, y }], waitMs: 25 }));
        await touchPlay(this.serial, [
          ...pts.map((p) => ({ fingers: [p], waitMs: 30 })),
          ...hold,
          ...tail,
          { fingers: [null] },
        ]);
        await sleep(800);
        return v === 'cancel'
          ? 'Back gesture started, held a third of the way, and cancelled'
          : 'Back gesture held, then completed';
      }
      // A test screen lock (PIN), for flows that need one: fingerprint enrolment, private space, apps that check for a
      // secure lock. Cleared again when the run ends. Value "pin 1234" (default PIN 1234), "none", or status.
      // A stylus instead of a finger (input source "stylus"): "tap 50,40", "draw 20,40 50,45 80,40" (percent of the
      // screen; a line through the points, e.g. handwriting into a field), "handwriting on|off" (stylus handwriting in
      // text fields, the setting Appium's setStylusHandwriting changes).
      // Screen brightness (manual mode): "max", "min", a percentage ("40"), or "status"; put back after the run.
      case 'brightness': {
        const v = (a.value ?? '').trim().toLowerCase();
        const cur = async () => ({
          level: Number((await this.sh('settings get system screen_brightness')).trim()),
          mode: (await this.sh('settings get system screen_brightness_mode')).trim(),
        });
        if (v === 'status' || v === '') {
          const c = await cur();
          return `Brightness: ${c.level}/255 (${Math.round((c.level / 255) * 100)}%), ${c.mode === '1' ? 'automatic' : 'manual'}`;
        }
        const level =
          v === 'max'
            ? 255
            : v === 'min'
              ? 1
              : Math.round(
                  (Math.max(0, Math.min(100, Number(/\d+/.exec(v)?.[0] ?? NaN))) / 100) * 255,
                );
        need(Number.isFinite(level), 'brightness needs max, min, a percentage or status');
        if (!this.undo.has('brightness')) {
          const was = await cur();
          this.undo.set('brightness', () =>
            this.sh(
              `settings put system screen_brightness_mode ${was.mode === '1' ? 1 : 0}; settings put system screen_brightness ${Number.isFinite(was.level) ? was.level : 128}`,
            ),
          );
        }
        await this.sh(
          `settings put system screen_brightness_mode 0; settings put system screen_brightness ${Math.max(1, level)}`,
        );
        await sleep(600);
        return `Brightness set to ${Math.max(1, level)}/255 (manual)`;
      }
      case 'stylus': {
        const v = (a.value ?? '').trim();
        const hw = /^handwriting\s+(on|off)$/i.exec(v);
        if (hw) {
          this.undo.set('stylusHandwriting', () =>
            this.sh('settings delete secure stylus_handwriting_enabled'),
          );
          await this.sh(
            `settings put secure stylus_handwriting_enabled ${hw[1]!.toLowerCase() === 'on' ? 1 : 0}`,
          );
          return `Stylus handwriting ${hw[1]!.toLowerCase()}`;
        }
        const m = /^(tap|draw)\s+(.+)$/i.exec(v);
        need(!!m, 'stylus needs "tap x,y", "draw x1,y1 x2,y2 …" (percent) or "handwriting on|off"');
        const size = /(\d+)x(\d+)/
          .exec(await this.sh('wm size'))
          ?.slice(1)
          .map(Number) ?? [1080, 2400];
        const pts = m![2]!
          .trim()
          .split(/\s+/)
          .map((p) => {
            const [x, y] = p.split(',').map(Number);
            need(Number.isFinite(x) && Number.isFinite(y), `stylus: "${p}" is not x,y in percent`);
            return [Math.round((x! / 100) * size[0]!), Math.round((y! / 100) * size[1]!)] as [
              number,
              number,
            ];
          });
        if (m![1]!.toLowerCase() === 'tap') {
          await this.sh(`input stylus tap ${pts[0]![0]} ${pts[0]![1]}`);
          return `Stylus tap at ${pts[0]!.join(',')}`;
        }
        need(pts.length >= 2, 'stylus draw needs at least two points');
        const cmds = [`input stylus motionevent DOWN ${pts[0]![0]} ${pts[0]![1]}`];
        for (let i = 1; i < pts.length; i++) {
          const [x0, y0] = pts[i - 1]!,
            [x1, y1] = pts[i]!;
          for (let k = 1; k <= 6; k++)
            cmds.push(
              `input stylus motionevent MOVE ${Math.round(x0 + ((x1 - x0) * k) / 6)} ${Math.round(y0 + ((y1 - y0) * k) / 6)}`,
            );
        }
        cmds.push(`input stylus motionevent UP ${pts.at(-1)![0]} ${pts.at(-1)![1]}`);
        await this.sh(cmds.join('; '));
        return `Stylus stroke through ${pts.length} points`;
      }
      // The status bar's own commands (cmd statusbar): "expand-notifications", "expand-settings", "collapse",
      // "click-tile <package/TileService>", "add-tile …", "remove-tile …", "icons" (the status icons shown).
      case 'statusBar': {
        const v = (a.value ?? '').trim();
        const m =
          /^(expand-notifications|expand-settings|collapse|click-tile|add-tile|remove-tile|icons)\b\s*(\S*)$/i.exec(
            v,
          );
        need(
          !!m,
          'statusBar needs expand-notifications, expand-settings, collapse, click-tile <component>, add-tile <component>, remove-tile <component> or icons',
        );
        const sub = m![1]!.toLowerCase();
        if (/tile$/.test(sub))
          need(!!m![2], `statusBar ${sub} needs the tile's component (package/.TileService)`);
        const out = await this.sh(
          sub === 'icons'
            ? 'cmd statusbar get-status-icons'
            : `cmd statusbar ${sub}${m![2] ? ' ' + m![2] : ''}`,
        );
        await sleep(800);
        return sub === 'icons'
          ? `Status bar icons: ${out.replace(/\s+/g, ' ').slice(0, 400)}`
          : `Status bar: ${sub}${m![2] ? ' ' + m![2] : ''}${out.trim() ? ` (${out.trim().slice(0, 120)})` : ''}`;
      }
      case 'erase':
        throw new Error(
          'erasing an Android emulator needs a cold boot with its data wiped (not done mid-run): uninstallApp + installApp give the app a first run',
        );
      case 'safariPrefs':
        throw new Error("Safari is iOS: Chrome's settings are changed in Chrome");
      case 'openApp':
        throw new Error(
          'openApp is iOS only: on Android, intent "start <package/activity>" opens another app',
        );
      // The checks Android's Accessibility Scanner makes, in the app under test: a control with no label (no text, no
      // content description, none in its children) or only a symbol for one ("♥": a screen reader reads the character's
      // name, not the purpose), a touch target smaller than 48 × 48 dp, and text whose contrast with its background
      // (from the screen's pixels, device/contrast.ts) is under 4.5:1.
      // The screen read the way the run reads it (QaTree): `uiautomator dump` returns nothing while another UiAutomation
      // client holds the device (Maestro's server) — the audit then said "no issues" on a screen with three (subset-1029).
      // (Under Maestro, whose server holds the UiAutomation, neither QaTree nor uiautomator dump reads the screen: the
      // adapter's own reading, as dump XML, comes first.)
      case 'accessibilityAudit': {
        const xml =
          (this.screenXml ? await this.screenXml().catch(() => null) : null) ??
          (treeHelperOn() ? await readTree(this.serial).catch(() => null) : null) ??
          (await android.adb(this.serial, ['exec-out', 'uiautomator', 'dump', '/dev/tty'], 30_000))
            .stdout;
        need(
          xml.includes(`package="${this.appId}"`),
          `accessibilityAudit could not read the app's screen (the accessibility tree had no element of ${this.appId}): nothing was checked`,
        );
        const dens = Number(
            /(?:Override|Physical) density: (\d+)/.exec(
              await this.sh('wm density').catch(() => ''),
            )?.[1] ?? 420,
          ),
          dp = (px: number) => Math.round((px * 160) / dens);
        type N = { at: (k: string) => string; b: [number, number, number, number]; kids: N[] };
        const root: N = { at: () => '', b: [0, 0, 0, 0], kids: [] };
        const stack: N[] = [root];
        for (const m of xml.matchAll(/<node ([^>]*?)(\/?)>|<\/node>/g)) {
          if (!m[1] && m[0] === '</node>') {
            stack.pop();
            continue;
          }
          const attrs = m[1]!;
          const at = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(attrs)?.[1] ?? '';
          const bb = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(at('bounds'))?.slice(1).map(Number) ?? [
            0, 0, 0, 0,
          ];
          const n: N = { at, b: bb as [number, number, number, number], kids: [] };
          stack.at(-1)!.kids.push(n);
          if (m[2] !== '/') stack.push(n);
        }
        const label = (n: N): boolean =>
          !!(n.at('text').trim() || n.at('content-desc').trim()) || n.kids.some(label);
        const words = (n: N): string =>
          [n.at('content-desc'), n.at('text'), ...n.kids.map(words)]
            .map((x) => x.trim())
            .filter(Boolean)
            .join(' ');
        const issues: string[] = [];
        const walk = (n: N) => {
          if (
            n.at('package') === this.appId &&
            n.at('clickable') === 'true' &&
            n.at('enabled') !== 'false'
          ) {
            const w = dp(n.b[2] - n.b[0]),
              h = dp(n.b[3] - n.b[1]),
              who =
                (n.at('resource-id').split('/').pop() || n.at('class').split('.').pop() || '?') +
                (n.at('text') ? ` "${n.at('text').slice(0, 40)}"` : '');
            if (!label(n)) issues.push(`no label: ${who} at [${n.b.join(',')}]`);
            else if (!/[\p{L}\p{N}]/u.test(words(n)))
              issues.push(
                `label is only a symbol "${words(n).slice(0, 12)}": ${who} at [${n.b.join(',')}]`,
              );
            if (w > 0 && h > 0 && (w < 48 || h < 48))
              issues.push(`touch target ${w}×${h} dp (< 48 dp): ${who}`);
          }
          n.kids.forEach(walk);
        };
        walk(root);
        // text contrast: one screenshot, decoded to raw pixels once
        const texts: N[] = [];
        const collect = (n: N) => {
          if (
            n.at('package') === this.appId &&
            n.at('text').trim() &&
            n.b[2] > n.b[0] &&
            n.b[3] > n.b[1]
          )
            texts.push(n);
          n.kids.forEach(collect);
        };
        collect(root);
        if (texts.length) {
          const dir = mkdtempSync(path.join(tmpdir(), 'qa-audit-'));
          try {
            const png = await android.screenshotPng(this.serial);
            const w = png.readUInt32BE(16);
            writeFileSync(path.join(dir, 's.png'), png);
            const raw = await runBinary(
              'ffmpeg',
              [
                '-v',
                'error',
                '-i',
                path.join(dir, 's.png'),
                '-f',
                'rawvideo',
                '-pix_fmt',
                'rgb24',
                '-',
              ],
              { timeoutMs: 20_000 },
            );
            if (raw.code === 0)
              for (const n of texts.slice(0, 40)) {
                const c = textContrast(raw.bytes, w, n.b);
                if (c && c.ratio < 4.5)
                  issues.push(
                    `low contrast ${c.ratio}:1 (< 4.5:1) text "${n.at('text').slice(0, 40)}" at [${n.b.join(',')}]`,
                  );
              }
          } catch {
            /* contrast is best effort: the label and target checks stand */
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }
        return issues.length
          ? `Accessibility audit (labels, touch targets, contrast): ${issues.length} issue(s): ${issues.slice(0, 15).join(' | ')}${issues.length > 15 ? ` | … ${issues.length - 15} more` : ''}`
          : 'Accessibility audit (labels, touch targets, contrast): no issues on this screen';
      }
      case 'screenLock': {
        const v = (a.value ?? 'pin 1234').trim().toLowerCase();
        if (/^(none|off|clear)$/.test(v)) {
          if (this.pin) {
            await this.sh(`locksettings clear --old ${this.pin}`);
            this.pin = undefined;
            this.undo.delete('screenLock');
            return 'Screen lock removed';
          }
          return 'No screen lock set by this run (a lock set otherwise is left alone)';
        }
        const m = /^pin\s+(\d{4,8})$/.exec(v) ?? (/^pin$/.test(v) ? [v, '1234'] : null);
        need(!!m, 'screenLock needs "pin 1234" (4–8 digits), none or status');
        need(!this.pin, `a screen lock (PIN) is already set by this run`);
        const out = await this.sh(`locksettings set-pin ${m![1]}`).catch((e) =>
          String((e as Error).message),
        );
        // a busy phone can time the command out after it took effect: the PIN counts when the phone verifies it
        const took =
          !/fail|error|old/i.test(out) ||
          (await this.sh(`locksettings verify --old ${m![1]}`)
            .then((o) => /verified successfully/i.test(o))
            .catch(() => false));
        need(took, `locksettings: ${out.slice(0, 160)} (a lock not set by this run is left alone)`);
        this.pin = m![1];
        this.undo.set('screenLock', async () => {
          if (this.pin) {
            await this.sh(`locksettings clear --old ${this.pin}`);
            this.pin = undefined;
          }
        });
        return `Screen lock set: PIN ${m![1]} (a test PIN; removed when the run ends)`;
      }
      case 'clearKeychain':
        throw new Error(
          'Android has no shared keychain: clear the app (launch with reset) instead',
        );
      // A display cutout (notch) shape, as phone makers' screens have: none, tall, corner, double, hole, waterfall.
      case 'displayCutout': {
        const shapes: Record<string, string> = {
            tall: 'tall',
            corner: 'corner',
            double: 'double',
            hole: 'hole',
            waterfall: 'waterfall',
          },
          v = (a.value ?? '').trim().toLowerCase();
        need(
          v === 'none' || !!shapes[v],
          'displayCutout needs none, tall, corner, double, hole or waterfall',
        );
        const list = await this.sh('cmd overlay list android'),
          on = /\[x\] (com\.android\.internal\.display\.cutout\.emulation\.\w+)/.exec(list)?.[1];
        if (!this.undo.has('displayCutout'))
          this.undo.set('displayCutout', async () => {
            const now = /\[x\] (com\.android\.internal\.display\.cutout\.emulation\.\w+)/.exec(
              await this.sh('cmd overlay list android'),
            )?.[1];
            if (now) await this.sh(`cmd overlay disable ${now}`);
            if (on) await this.sh(`cmd overlay enable ${on}`);
          });
        if (on) await this.sh(`cmd overlay disable ${on}`);
        if (v !== 'none') {
          const pkg = `com.android.internal.display.cutout.emulation.${shapes[v]}`;
          need(list.includes(pkg), `this image has no ${v} cutout overlay`);
          // (Android 12's System UI crashes with an emulated cutout (ScreenDecorations / PrivacyDotViewController) and restarts in
          // a loop while the overlay is on: no screen read works after it, and the overlay stays on the phone's disk,
          // 2026-10-28. Its pid is compared; a restart takes the shape off again.)
          const ui = async () =>
              (await this.sh('pidof com.android.systemui').catch(() => '')).trim(),
            before = await ui();
          await this.sh(`cmd overlay enable ${pkg}`);
          await sleep(3000);
          const after = await ui();
          if (before && after !== before) {
            await this.sh(`cmd overlay disable ${pkg}`).catch(() => undefined);
            // (System UI settles first: the ops after it found Recents and Settings unusable for a while on Android 12)
            for (let k = 0, p = await ui(); k < 10; k++) {
              await sleep(2500);
              const q = await ui();
              if (q && q === p) break;
              p = q;
            }
            await this.sh('input keyevent 224; wm dismiss-keyguard; input keyevent 3').catch(
              () => undefined,
            );
            await sleep(1500);
            throw new Error(
              `this emulator image has no working cutout emulation: its System UI crashed when the ${v} cutout was put on (Android ${(await this.sdk()) === 31 || (await this.sdk()) === 32 ? '12' : `API ${await this.sdk()}`}), so the shape was taken off again`,
            );
          }
        } else await sleep(1500);
        return `Display cutout: ${v}`;
      }
      // A sensor value (the emulator's sensors): "<sensor> <value[:value:value]>", e.g. "light 5", "proximity 0", "acceleration 0:9.8:0".
      case 'sensor': {
        const m = /^\s*([a-z-]+)\s+(-?[\d.]+(?::-?[\d.]+)*)\s*$/i.exec(a.value ?? '');
        need(!!m, 'sensor needs "<sensor> <value>", e.g. "light 5" or "proximity 0"');
        const r = await android.adb(this.serial, ['emu', 'sensor', 'set', m![1]!, m![2]!], 10_000);
        need(
          r.code === 0 && !/KO/.test(r.stdout),
          `sensor: ${(r.stdout || r.stderr).trim().slice(0, 160)}`,
        );
        return `Sensor ${m![1]} = ${m![2]}`;
      }
      // The power key twice quickly: the camera shortcut.
      case 'powerDoublePress': {
        // (input's own double tap from Android 12: "26 26" was often two separate presses on 14-16, screen off and nothing more)
        await this.sh(
          (await this.sdk()) >= 31 ? 'input keyevent --doubletap 26' : 'input keyevent 26 26',
        );
        await sleep(2000);
        // (Android 12-13 took the two presses as a long one: the power menu stayed open, and a later tap on its Power off
        // turned the emulator off; it is closed when it shows)
        if (
          (await this.nodes().catch(() => [])).some((n) =>
            /^(Power off|Restart|Lockdown)$/i.test(n.t),
          )
        ) {
          await this.key(4);
          await sleep(800);
        }
        // (Android 14-16 emulators sometimes take the two presses as screen off, then nothing: the phone stayed asleep and
        // every later op saw no app in front, 2026-10-28. It is woken again, as a person would press power once more.)
        const top = await this.sh(
          '(dumpsys activity activities | grep -m1 topResumedActivity) || (dumpsys activity activities | grep -m1 mResumedActivity)',
        ).catch(() => '');
        if (/camera/i.test(top)) return 'Power pressed twice: the camera opened';
        const asleep = /mWakefulness=(Asleep|Dozing)/.test(
          await this.sh('dumpsys power | grep -m1 mWakefulness=').catch(() => ''),
        );
        if (asleep || !top.trim()) {
          await this.key(224);
          await sleep(600);
          await this.sh('wm dismiss-keyguard').catch(() => undefined);
          await sleep(800);
        }
        return asleep || !top.trim()
          ? 'Power pressed twice: the screen went off and no camera opened (this phone has no double-press camera shortcut, or it did not catch the presses); woken again'
          : `Power pressed twice: in front now ${top.trim().replace(/^.*\{/, '').slice(0, 120)}`;
      }
      // An intent: "start <package/activity | action> [data uri]" or "broadcast <action> [package]".
      case 'intent': {
        const m = /^\s*(start|broadcast)\s+(\S+)(?:\s+(\S+))?\s*$/i.exec(a.value ?? '');
        need(
          !!m,
          'intent needs "start <component|action> [uri]" or "broadcast <action> [package]"',
        );
        const [, kind, what, extra] = m!;
        let cmd: string;
        if (/^start$/i.test(kind!))
          cmd = what!.includes('/')
            ? `am start -W -n ${sh1(what!)}${extra ? ` -d ${sh1(extra)}` : ''}`
            : `am start -W -a ${sh1(what!)}${extra ? ` -d ${sh1(extra)}` : ''}`;
        else cmd = `am broadcast -a ${sh1(what!)}${extra ? ` -p ${sh1(extra)}` : ''}`;
        const out = await this.sh(cmd);
        need(!/Error|unable to resolve/i.test(out), out.trim().slice(0, 200));
        return `${kind} ${what}: ${out.trim().split('\n').slice(-1)[0]?.slice(0, 160)}`;
      }
      // The files the app wrote: its private files (debuggable builds: run-as), its external files, and Downloads.
      case 'appFiles': {
        const del = /^delete\s+(.+)$/i.exec(a.value?.trim() ?? '');
        const want = del ? del[1]! : a.value?.trim();
        const parts: string[] = [];
        // (the whole data folder: Flutter keeps its documents in app_flutter, others in files)
        const priv = await this.sh(
          `run-as ${this.appId} find . -type f -not -path './code_cache/*' -not -path './lib/*' 2>/dev/null | head -200`,
        ).catch(() => '');
        const ext = await this.sh(
          `find /sdcard/Android/data/${this.appId}/files /sdcard/Download -type f 2>/dev/null | head -200`,
        ).catch(() => '');
        const all = [
          ...priv
            .split('\n')
            .filter((l) => l && !/^run-as:/.test(l))
            .map((f) => ({ f, priv: true })),
          ...ext
            .split('\n')
            .filter(Boolean)
            .map((f) => ({ f, priv: false })),
        ];
        if (want) {
          const hit = all.find((x) =>
            path.basename(x.f).toLowerCase().includes(want.toLowerCase()),
          );
          if (!hit) {
            need(!del, `no file matching "${want}"`);
            return `No file matching "${want}" (${all.length} files)`;
          }
          if (del) {
            await this.sh(
              hit.priv ? `run-as ${this.appId} rm -f ${sh1(hit.f)}` : `rm -f ${sh1(hit.f)}`,
            );
            return `Deleted ${hit.f}`;
          }
          const body = await this.sh(
            hit.priv
              ? `run-as ${this.appId} head -c 4000 ${sh1(hit.f)}`
              : `head -c 4000 ${sh1(hit.f)}`,
          );
          return looksBinary(body.slice(0, 1000)) ? `${hit.f}: not text` : `${hit.f}:\n${body}`;
        }
        if (!priv || /run-as:/.test(priv)) parts.push('(private files need a debuggable build)');
        return all.length
          ? `${all.length} files:\n${all
              .slice(0, 80)
              .map((x) => x.f)
              .join('\n')}${parts.length ? `\n${parts.join(' ')}` : ''}`
          : `No files found ${parts.join(' ')}`.trim();
      }
      // What the app has been granted (its runtime permissions).
      case 'permissions': {
        const d = await this.sh(`dumpsys package ${this.appId}`);
        const rt = d.split('runtime permissions:')[1] ?? '';
        const rows = [...rt.matchAll(/android\.permission\.([A-Z_]+): granted=(true|false)/g)].map(
          (m) => `${m[1]}: ${m[2] === 'true' ? 'allowed' : 'denied'}`,
        );
        return rows.length
          ? `${this.appId} permissions: ${[...new Set(rows)].join(', ')}`
          : `${this.appId} asks for no runtime permission`;
      }
      // How heavy the app is now: memory (PSS), CPU, and how many frames were janky since it started.
      case 'perf': {
        const pid = (await this.sh(`pidof ${this.appId}`).catch(() => '')).trim().split(/\s+/)[0];
        if (!pid) return `${this.appId} is not running`;
        const mem =
          /TOTAL PSS:\s+(\d+)/.exec(
            await this.sh(`dumpsys meminfo ${this.appId}`).catch(() => ''),
          )?.[1] ??
          /TOTAL\s+(\d+)/.exec(await this.sh(`dumpsys meminfo ${this.appId}`).catch(() => ''))?.[1];
        const cpu = (await this.sh(`top -b -n 1 -p ${pid} -o %CPU`).catch(() => ''))
          .trim()
          .split('\n')
          .pop()
          ?.trim();
        const gfx = await this.sh(`dumpsys gfxinfo ${this.appId}`).catch(() => ''),
          total = /Total frames rendered: (\d+)/.exec(gfx)?.[1],
          jank = /Janky frames: (\d+) \(([\d.]+)%\)/.exec(gfx);
        return `${this.appId} (pid ${pid}): memory ${mem ? `${Math.round(Number(mem) / 1024)} MB PSS` : 'unknown'}, CPU ${cpu || '?'}%${total ? `, ${total} frames rendered, ${jank ? `${jank[1]} janky (${jank[2]}%)` : 'jank unknown'}` : ''}`;
      }
      // Location Services for the whole phone: off / on (the app sees location turned off, not denied).
      case 'locationServices': {
        need(a.value === 'on' || a.value === 'off', 'locationServices needs text on or off');
        this.undo.set('locationServices', () =>
          this.sh('cmd location set-location-enabled true').then(() => undefined),
        );
        // (Android 10 has no "cmd location": the secure setting location_mode, 3 = on, 0 = off)
        if ((await this.sdk()) < 30) {
          this.undo.set('locationServices', () =>
            this.sh('settings put secure location_mode 3').then(() => undefined),
          );
          await this.sh(`settings put secure location_mode ${a.value === 'on' ? 3 : 0}`);
        } else await this.sh(`cmd location set-location-enabled ${a.value === 'on'}`);
        return `Location Services ${a.value}`;
      }
      // Mobile signal strength: none, poor, moderate, good or great (the emulator's signal profile).
      case 'signal': {
        const lv: Record<string, number> = { none: 0, poor: 1, moderate: 2, good: 3, great: 4 },
          val = (a.value ?? '').trim().toLowerCase(),
          v = lv[val];
        // Service state (calls and data): no service, searching, roaming, back to home.
        const svc: Record<string, string> = {
          'no service': 'unregistered',
          searching: 'searching',
          roaming: 'roaming',
          home: 'home',
          'emergency only': 'denied',
        };
        if (svc[val]) {
          this.undo.set('signalService', async () => {
            for (const k of ['voice', 'data'])
              await android.adb(this.serial, ['emu', 'gsm', k, 'home'], 10_000);
          });
          for (const k of ['voice', 'data']) {
            const r = await android.adb(this.serial, ['emu', 'gsm', k, svc[val]!], 10_000);
            need(
              r.code === 0 && !/KO/.test(r.stdout),
              `gsm ${k}: ${(r.stderr || r.stdout).trim().slice(0, 160)}`,
            );
          }
          return `Mobile service: ${val}`;
        }
        need(
          v !== undefined,
          'signal needs none, poor, moderate, good or great (strength), or no service, searching, roaming, home',
        );
        this.undo.set('signal', () =>
          android
            .adb(this.serial, ['emu', 'gsm', 'signal-profile', '4'], 10_000)
            .then(() => undefined),
        );
        const r = await android.adb(
          this.serial,
          ['emu', 'gsm', 'signal-profile', String(v)],
          10_000,
        );
        need(
          r.code === 0 && !/KO/.test(r.stdout),
          `signal: ${(r.stderr || r.stdout).trim().slice(0, 160)}`,
        );
        return `Signal ${a.value}`;
      }
      // System navigation: gesture (default) or 3-button; the original comes back after.
      case 'navMode': {
        const v = (a.value ?? '').toLowerCase();
        need(
          ['gesture', '3button', 'buttons', 'threebutton'].includes(v),
          'navMode needs text gesture or 3button',
        );
        const pkg = (x: string) => `com.android.internal.systemui.navbar.${x}`;
        this.undo.set('navMode', () =>
          this.sh(`cmd overlay enable-exclusive --category ${pkg('gestural')}`),
        );
        await this.sh(
          `cmd overlay enable-exclusive --category ${pkg(v === 'gesture' ? 'gestural' : 'threebutton')}`,
        );
        await sleep(2500);
        return `Navigation: ${v === 'gesture' ? 'gestures' : '3 buttons'}`;
      }
      // Quick Settings; text a tile's name: opened on the page that shows that tile (the tiles are paged; Android 11's
      // Airplane mode tile is on page 2, and a model swiping the whole panel never turned the page, 2026-10-28).
      case 'quickSettings': {
        const raw = (a.value ?? '').trim(),
          tapIt = /^tap\s+/i.test(raw),
          v = raw.replace(/^tap\s+/i, '');
        // (twice: on a tablet the first only opens the shade with its first row of tiles — Android 12 tablet, 2026-10-30)
        await this.sh(
          v === 'close'
            ? 'cmd statusbar collapse'
            : 'cmd statusbar expand-settings; sleep 0.7; cmd statusbar expand-settings',
        );
        await sleep(900);
        if (!v || v === 'close' || v === 'open') return;
        const sz = /(\d+)x(\d+)/.exec(await this.sh('wm size')),
          W = Number(sz?.[1] ?? 1080),
          H = Number(sz?.[2] ?? 2400);
        type N = { t: string; d?: string; x: number; y: number; w: number; h: number };
        const want = v.toLowerCase(),
          lab = (n: { t: string; d?: string }) =>
            [n.t, n.d ?? ''].some((t) => {
              const l = t.toLowerCase().trim();
              return l === want || l.split(',')[0]!.trim() === want || l.startsWith(`${want}.`);
            });
        // The tile a matching label belongs to: the node itself when tile-sized, else the smallest tile-sized node around it
        // (Android 11 tablet: the engine's tree names the tile "Off" and only its 156 x 33 label "Airplane mode", 2026-10-30).
        // Never in the status bar: with Airplane mode on, its icon "Airplane mode." matched and was tapped instead of the tile
        // on another page (Android 12 tablet canary, 2026-10-30).
        const tileSized = (n: N) => n.w >= 80 && n.h >= 60 && n.w <= W * 0.5 && n.h <= H * 0.34;
        const tileOf = (list: N[], n: N): N | undefined =>
          n.y < H * 0.03
            ? undefined
            : tileSized(n)
              ? n
              : list
                  .filter(
                    (c) =>
                      tileSized(c) &&
                      c.x <= n.x &&
                      c.y <= n.y &&
                      c.x + c.w >= n.x + n.w &&
                      c.y + c.h >= n.y + n.h,
                  )
                  .sort((p, q) => p.w * p.h - q.w * q.h)[0];
        const tileIn = (list: N[]) =>
          list
            .filter(lab)
            .map((n) => tileOf(list, n))
            .filter((c): c is N => !!c)
            .sort((p, q) => q.w * q.h - p.w * p.h)[0];
        const has = (list: N[]) => !!tileIn(list);
        let ns = await this.nodes(),
          pages = 1;
        for (let k = 0; k < 7 && !ns.some((n) => /systemui:id\/\w*(qs|tile)/i.test(n.id)); k++) {
          await sleep(700);
          ns = await this.nodes();
        } // (still opening: the first time after a boot takes seconds)
        // (each page once: towards the last page, then back from it — expand-settings reopens on the page left open)
        let left = true;
        const seen = new Set<number>();
        for (let i = 0; i < 8 && !has(ns); i++) {
          const ind = ns.find((n) => /^Page \d+ of (\d+)/i.test(n.t));
          pages = Number(/of (\d+)/i.exec(ind?.t ?? '')?.[1] ?? pages);
          const cur = Number(/^Page (\d+)/i.exec(ind?.t ?? '')?.[1] ?? 0);
          if (cur) seen.add(cur);
          if (ind && seen.size >= pages) break;
          if (cur && cur >= pages) left = false;
          if (cur === 1) left = true;
          const y = Math.round(ind ? ind.y * 0.55 : H * 0.35),
            [x1, x2] = left ? [W * 0.85, W * 0.15] : [W * 0.3, W * 0.95]; // (a right swipe from 15 % never turned the page on Android 11)
          await this.sh(`input swipe ${Math.round(x1)} ${y} ${Math.round(x2)} ${y} 300`);
          await sleep(1200);
          ns = await this.nodes();
        }
        need(
          has(ns),
          `no "${v}" tile in Quick Settings${pages > 1 ? ` (${pages} pages looked through)` : ''}`,
        );
        const ind = ns.find((n) => /^Page \d+ of \d+/i.test(n.t)),
          where = `Quick Settings open${ind ? ` on ${ind.t.split(',')[0]!.toLowerCase()}` : ''}`;
        // "tap <tile>": the tile tapped once too (a warm replay's controller opened the page and stopped, so the tile was
        // never toggled, 2026-10-28)
        if (tapIt) {
          const tile = tileIn(ns)!;
          // (its state before and after in the result: an Android 14 canary did not trust "tapped once", tapped the tile
          // twice more by hand and was inconclusive for the extra toggles, 2026-10-29)
          const stateOf = (list: N[]) => {
            const n = tileIn(list);
            const words = n
              ? list
                  .filter(
                    (m) =>
                      m.x >= n.x && m.y >= n.y && m.x + m.w <= n.x + n.w && m.y + m.h <= n.y + n.h,
                  )
                  .map((m) => `${m.t} ${m.d ?? ''}`)
                  .join(' ')
              : '';
            return /\bOn\b/.test(words) ? 'On' : /\bOff\b/.test(words) ? 'Off' : '';
          };
          const was = stateOf(ns);
          await this.tapNode(tile);
          await sleep(2000);
          const now = stateOf(await this.nodes());
          return `${where}: the "${v}" tile tapped once${was || now ? ` (${was || '?'} → ${now || '?'})` : ''} — do not tap it again unless the state shown is not the one wanted`;
        }
        return `${where}: the "${v}" tile is on screen (not tapped: tap it, or use text "tap ${v}")`;
      }
      // Text messages on the phone (the emulator's modem delivers them with the sms op).
      case 'listSms': {
        const out = await this.sh(
          'content query --uri content://sms/inbox --projection address:body:date',
        ).catch(() => '');
        const rows = out
          .split('\n')
          .filter((l) => l.startsWith('Row:'))
          .map(
            (l) =>
              `${/address=([^,]*)/.exec(l)?.[1] ?? '?'}: ${/body=(.*?), date=/.exec(l)?.[1] ?? ''}`,
          )
          .slice(0, 20);
        return rows.length ? `Messages (newest first): ${rows.join(' | ')}` : 'No text messages';
      }
      // The system asking the app to free memory (what it does before killing it): onTrimMemory at the given level.
      case 'memoryPressure': {
        const v = (a.value ?? '').toLowerCase(),
          lvl = /moderate/.test(v)
            ? 'RUNNING_MODERATE'
            : /low/.test(v)
              ? 'RUNNING_LOW'
              : /background|hidden|ui/.test(v)
                ? 'HIDDEN'
                : /complete/.test(v)
                  ? 'COMPLETE'
                  : 'RUNNING_CRITICAL';
        need(
          !!(await this.sh(`pidof ${this.appId}`).catch(() => '')).trim(),
          `${this.appId} is not running: a memory warning goes to a running app (launch it first)`,
        );
        const r = await this.sh(`am send-trim-memory ${this.appId} ${lvl} 2>&1`);
        need(!/error|unknown|exception/i.test(r), `send-trim-memory: ${r.trim().slice(0, 160)}`);
        await sleep(500);
        return `Sent onTrimMemory(${lvl}) to ${this.appId}`;
      }
      // Doze: the phone unplugged and idle (alarms, jobs and network deferred); off brings it back.
      case 'doze': {
        need(a.value === 'on' || a.value === 'off', 'doze needs text on or off');
        this.undo.set('doze', () => this.sh('dumpsys deviceidle unforce; dumpsys battery reset'));
        await this.sh(
          a.value === 'on'
            ? 'dumpsys battery unplug; dumpsys deviceidle force-idle'
            : 'dumpsys deviceidle unforce; dumpsys battery reset',
        );
        await sleep(800);
        return;
      }
      // App Standby bucket of the app under test (how often it may run jobs / alarms / use the network in the background).
      case 'standby': {
        const b = (a.value ?? 'rare').toLowerCase();
        need(
          ['active', 'working_set', 'frequent', 'rare', 'restricted'].includes(b),
          'standby needs text active, working_set, frequent, rare or restricted',
        );
        this.undo.set('standby', () => this.sh(`am set-standby-bucket ${this.appId} active`));
        // (read back: the system can move a just-used app up again a moment later — Android 13 and 16 showed 20 and 30 for rare)
        const code: Record<string, string> = {
          active: '10',
          working_set: '20',
          frequent: '30',
          rare: '40',
          restricted: '45',
        };
        let got = '';
        for (let i = 0; i < 3 && got !== code[b]; i++) {
          await this.sh(`am set-standby-bucket ${this.appId} ${b}`);
          await sleep(500 + i * 1000);
          got = (await this.sh(`am get-standby-bucket ${this.appId}`).catch(() => '')).trim();
        }
        // (Android 12-13 keep an app that may schedule exact alarms in working_set at least: Gesture Lab declares
        // SCHEDULE_EXACT_ALARM, and the bucket stayed 20 until its exact-alarm access was denied; 2026-10-28)
        const exact =
          got !== code[b] &&
          /SCHEDULE_EXACT_ALARM/.test(
            await this.sh(`dumpsys package ${this.appId} | grep -m1 SCHEDULE_EXACT_ALARM`).catch(
              () => '',
            ),
          ) &&
          !/deny|ignore/.test(
            await this.sh(`appops get ${this.appId} SCHEDULE_EXACT_ALARM`).catch(() => ''),
          );
        need(
          got === code[b],
          `${this.appId} stays in standby bucket ${got || '?'} (asked ${b} = ${code[b]})${exact ? ': Android keeps an app that may schedule exact alarms in the working_set bucket at least (its exact-alarm access is allowed)' : ': the system keeps moving it back'}`,
        );
        return `${this.appId} is in the ${b} standby bucket`;
      }
      // TalkBack on / off (the Google image's Android Accessibility Suite); the services that were on before come back after.
      case 'screenReader': {
        need(a.value === 'on' || a.value === 'off', 'screenReader needs text on or off');
        const tb =
          'com.google.android.marvin.talkback/com.google.android.marvin.talkback.TalkBackService';
        need(
          /talkback/.test(await this.sh('pm list packages com.google.android.marvin.talkback')),
          'TalkBack is not installed on this image',
        );
        const before = (await this.sh('settings get secure enabled_accessibility_services')).trim(),
          keep = before === 'null' ? '' : before;
        if (!this.undo.has('screenReader'))
          this.undo.set('screenReader', () =>
            this.sh(
              keep
                ? `settings put secure enabled_accessibility_services '${keep}'`
                : 'settings delete secure enabled_accessibility_services',
            ),
          );
        const rest = keep.split(':').filter((x) => x && !/TalkBackService/.test(x)),
          next = a.value === 'on' ? [...rest, tb] : rest;
        // (Android 13+: the Accessibility Suite asks to send notifications when TalkBack starts, and its prompt stayed over
        // the screen for the next ops — split screen, back, the audit failed under it on 15/16 tablets, 2026-10-30)
        if (a.value === 'on' && (await this.sdk()) >= 33)
          await this.sh(
            'pm grant com.google.android.marvin.talkback android.permission.POST_NOTIFICATIONS',
          ).catch(() => undefined);
        await this.sh(
          next.length
            ? `settings put secure enabled_accessibility_services '${next.join(':')}'; settings put secure accessibility_enabled 1`
            : 'settings delete secure enabled_accessibility_services',
        );
        await sleep(2000);
        return;
      }
      case 'clipboardRead': {
        const t = await getClipboard(this.serial);
        return t ? `The clipboard holds: "${t.slice(0, 500)}"` : 'The clipboard is empty';
      }
      case 'clipboard': {
        need(a.value !== undefined, 'clipboard needs the text in value');
        await setClipboard(this.serial, a.value!);
        return;
      }
      // The app's own language (Android 13+ per-app locales); reset when the surface closes.
      case 'locale': {
        const l = parseLocale(a.value);
        this.undo.set('locale', () =>
          this.sh(`cmd locale set-app-locales ${this.appId} --locales ''`),
        );
        await this.sh(`cmd locale set-app-locales ${this.appId} --locales ${l.tag}`);
        await sleep(1500);
        return `${this.appId}'s own language set to ${l.tag} (Android per-app language; the phone's language is unchanged)`;
      }
    }
  }
  async restore() {
    for (const f of this.undo.values()) await f().catch(() => undefined);
    this.undo.clear();
  }
}
