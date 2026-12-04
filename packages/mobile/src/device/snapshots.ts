// Android warm pool: snapshot restore instead of boot / uninstall+install. Measured on an M4 Mac mini (2026-10-13,
// docs/mobile-warm-pool-2026-10-13.md): cold boot ≈ 27 s, snapshot save ≈ 3 s, restore into a running emulator ≈ 1 s,
// emulator start from a snapshot ≈ 2 s.
//
// - A dedicated pool AVD (QA_POOL_AVD, default qa_pool_1) on its own console port (QA_POOL_PORT, default 5580), so a
//   developer's emulator is never touched.
// - "qa-clean": taken once per AVD right after a fresh full boot + prepareForRun (awake, no keyguard, animations off,
//   show taps). Every run starts from it, so nothing from an earlier run (other apps, settings, files, accounts) survives.
// - "qa-build-<sha12>": qa-clean + the build installed (with -g), never launched. A repeat run of the same build restores
//   it and skips the install. At most MAX_BUILD_SNAPSHOTS are kept (oldest deleted).
// - Snapshots carry the guest's boot properties (net.qa.relay), so a pool emulator started behind the egress relay uses
//   "-r" tags and one started without it uses plain tags (read from its command line): a restore never mixes the two.
// Enabled by QA_DEVICE_POOL=1 (runner services) or request.device.pool = true.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as android from './android.js';
import { run } from '../util/exec.js';
import { heavy } from './emu-lock.js';

/** The slot's own phone: its default AVD (QA_POOL_AVD). A job that asks for another Android version runs on the slot's
 * phone of that version on the same console port (usePoolAvd; the runner switches back after the job). */
export const DEFAULT_POOL_AVD = process.env.QA_POOL_AVD ?? 'qa_pool_1';
export let POOL_AVD = DEFAULT_POOL_AVD;
export function usePoolAvd(avd: string): void {
  POOL_AVD = avd;
}
/** Shared devices (Linux profile lrt3, owner 2026-10-29): one device per version and form for the whole server
 * (qa_<api>_<form>), its base snapshot taken by the host self-check; every slot runs read-only copies of it (-read-only),
 * so nothing a job does is saved: no build snapshots, no retaken clean snapshot, the build installed every job. */
export const isShared = (avd: string = POOL_AVD) => /^qa_\d+_[a-z]+$/.test(avd);
export const POOL_PORT = Number(process.env.QA_POOL_PORT ?? 5580);
export const POOL_SERIAL = `emulator-${POOL_PORT}`;
/** Runner slots' pool emulators use console ports 5580–5599 (slot i: 5580 + 2(i-1); mobile-host.sh, mobile-host-linux.sh). */
export const isPoolSerial = (serial: string) => {
  const m = /^emulator-(\d+)$/.exec(serial);
  return !!m && Number(m[1]) >= 5580 && Number(m[1]) <= 5599;
};
const MAX_BUILD_SNAPSHOTS = Number(process.env.QA_POOL_MAX_BUILDS ?? 4);

export function poolEnabled(req: { device?: { pool?: boolean } }): boolean {
  return process.env.QA_DEVICE_POOL === '1' || req.device?.pool === true;
}

/** "-r" when the running pool emulator was started behind the egress relay (-http-proxy), read from its command line. */
export async function relayTag(): Promise<string> {
  // procps (Linux) and BSD ps (macOS) both list every process with -A; -e would mean "environment" on macOS.
  const r = await run('ps', ['-A', '-o', 'args='], { timeoutMs: 10_000 });
  const line = r.stdout
    .split('\n')
    .find(
      (l) =>
        /emulator|qemu-system/.test(l) &&
        l.includes(`-avd ${POOL_AVD}`) &&
        l.includes(`-port ${POOL_PORT}`),
    );
  return line && line.includes('-http-proxy') ? '-r' : '';
}
export const cleanTag = (suffix: string) => `qa-clean${suffix}`;
export const buildTag = (sha12: string, suffix: string) => `qa-build-${sha12}${suffix}`;

export function sha12(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 12);
}

type Snap = { tag: string; date: string };
/** `adb emu avd snapshot list` → tags with their dates (oldest first). */
/** Throws when the emulator console does not answer: an unanswered list is not "no snapshots" (that restarted a wedged
 * emulator fresh, on a port its old process still held). */
export async function list(serial: string): Promise<Snap[]> {
  const r = await android.adb(serial, ['emu', 'avd', 'snapshot', 'list'], 30_000);
  if (r.code !== 0 || /\bKO\b/.test(r.stdout))
    throw new Error(
      `snapshot list: ${serial} console does not answer (${(r.stderr || r.stdout).trim().slice(0, 120)})`,
    );
  return parseList(r.stdout);
}
export function parseList(text: string): Snap[] {
  const out: Snap[] = [];
  for (const line of text.split('\n')) {
    const m = /^--\s+(\S+)\s+\S+\s+(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/.exec(line.trim());
    if (m) out.push({ tag: m[1]!, date: m[2]! });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
async function emu(serial: string, args: string[], timeoutMs = 120_000): Promise<void> {
  const r = await android.adb(serial, ['emu', 'avd', 'snapshot', ...args], timeoutMs);
  const text = (r.stdout + r.stderr).trim();
  if (r.code !== 0 || /KO|error|fail/i.test(text))
    throw new Error(`snapshot ${args.join(' ')}: ${text.slice(0, 200)}`);
}
/** After a restore the adb transport and package manager come back within about a second; wait for both. Under heavy
 * CPU load (bench-mark, 4 cores, two emulators restoring at once, 2026-10-16) adb sometimes kept the restored emulator
 * "offline" until it was killed: an offline transport is kicked from the host side (`adb -s <serial> reconnect`) after 6 s
 * and again after 16 s. */
async function waitReady(serial: string, maxMs = 30_000): Promise<void> {
  const t0 = Date.now(),
    until = t0 + maxMs;
  let kicks = 0;
  while (Date.now() < until) {
    const r = await android
      .adb(serial, ['shell', 'pm', 'path', 'android'], 5_000)
      .catch(() => null);
    if (r && r.code === 0 && /package:/.test(r.stdout)) return;
    if (kicks < 2 && Date.now() - t0 > 6_000 + kicks * 10_000) {
      kicks++;
      const st = await android.adb(serial, ['get-state'], 5_000).catch(() => null);
      if (!st || st.code !== 0 || st.stdout.trim() !== 'device')
        await android.adb(serial, ['reconnect'], 10_000).catch(() => null);
    }
    await new Promise((res) => setTimeout(res, 300));
  }
  throw new Error(`device ${serial} not ready after snapshot restore`);
}
/** A restore takes 1–7 s (bench-mark, both slots busy): 30 s without an answer means a wedged emulator, not a slow one. */
/** A restore takes 1–7 s (bench-mark, both slots busy): 30 s without an answer means a wedged emulator, not a slow one. */
export async function load(serial: string, tag: string, log?: (m: string) => void): Promise<void> {
  await heavy(
    `restore ${tag}`,
    async () => {
      await emu(serial, ['load', tag], 30_000);
      await waitReady(serial);
    },
    log,
  );
}
export async function save(serial: string, tag: string, log?: (m: string) => void): Promise<void> {
  await heavy(`save ${tag}`, () => emu(serial, ['save', tag]), log);
}
export async function remove(serial: string, tag: string): Promise<void> {
  await emu(serial, ['delete', tag]).catch(() => undefined);
}

// ---- The golden image (qa-clean) ----
// Version stamped inside the guest (settings global qa_golden) when the clean snapshot is taken. A pool emulator started
// from a snapshot without the current version gets its clean snapshot retaken from a wiped, fresh boot (once per AVD).
//   2 (2026-10-17): slim — the consumer apps below stay installed but may not run in the background, and the first-boot
//     work is let finish before the snapshot. Measured on bench-mark before: the restored "clean" phone was 41–196% busy
//     (of 2 cores) for 90 s after every restore, Google Messages alone 66% of a core.
export const GOLDEN_VERSION = '2';
/** Installed for a real phone's sake, never what a test is about: kept (an app under test can still open them; they then
 * run normally in the foreground) but not allowed to run in the background. Not here on purpose: Play services, Play
 * Store, Chrome / WebView, keyboard, camera, contacts, dialer, files, settings, system UI. */
export const BACKGROUND_RESTRICTED = [
  'com.google.android.apps.messaging',
  'com.google.android.googlequicksearchbox',
  'com.google.android.apps.safetyhub',
  'com.google.android.youtube',
  'com.google.android.apps.youtube.music',
  'com.google.android.apps.maps',
  'com.google.android.apps.photos',
  'com.google.android.gm',
  'com.google.android.calendar',
  'com.google.android.apps.docs',
  'com.google.android.apps.wellbeing',
  'com.google.android.apps.restore',
  'com.google.android.projection.gearhead',
];
export async function goldenVersion(serial: string): Promise<string> {
  return (
    (
      await android
        .adb(serial, ['shell', 'settings', 'get', 'global', 'qa_golden'], 10_000)
        .catch(() => null)
    )?.stdout.trim() ?? ''
  );
}
/** Busy share of the guest's CPUs over 5 s (/proc/stat), or null when it cannot be read. */
export async function guestBusy(serial: string): Promise<number | null> {
  const read = async () => {
    const r = await android
      .adb(serial, ['shell', 'head', '-1', '/proc/stat'], 5_000)
      .catch(() => null);
    const n = r?.stdout.trim().split(/\s+/).slice(1).map(Number);
    return n && n.length >= 5 && n.every(Number.isFinite) ? n : null;
  };
  const a = await read();
  await new Promise((r) => setTimeout(r, 5_000));
  const b = await read();
  return a && b ? busyShare(a, b) : null;
}
/** Busy share between two /proc/stat "cpu" lines' counters (pure): 1 − (idle + iowait) / total. */
export function busyShare(a: number[], b: number[]): number | null {
  const d = b.map((v, i) => v - (a[i] ?? 0)),
    total = d.reduce((x, y) => x + y, 0);
  return total > 0 ? 1 - ((d[3] ?? 0) + (d[4] ?? 0)) / total : null;
}
async function slim(serial: string, log: (m: string) => void): Promise<void> {
  const installed = new Set(
    (await android.adb(serial, ['shell', 'pm', 'list', 'packages'], 30_000)).stdout
      .split('\n')
      .map((l) => l.replace('package:', '').trim()),
  );
  const pkgs = BACKGROUND_RESTRICTED.filter((p) => installed.has(p));
  for (const p of pkgs) {
    await android
      .adb(serial, ['shell', 'cmd', 'appops', 'set', p, 'RUN_ANY_IN_BACKGROUND', 'ignore'], 10_000)
      .catch(() => undefined);
    await android
      .adb(serial, ['shell', 'am', 'set-standby-bucket', p, 'restricted'], 10_000)
      .catch(() => undefined);
    await android.adb(serial, ['shell', 'am', 'force-stop', p], 10_000).catch(() => undefined);
  }
  log(`pool: ${pkgs.length} consumer apps kept but not allowed to run in the background`);
}
/** Let the first-boot work finish: pending app compilation, then until the guest is quiet (< 20% busy twice in a row). */
async function settle(serial: string, log: (m: string) => void): Promise<void> {
  const t = Date.now(),
    secs = () => ((Date.now() - t) / 1000).toFixed(0);
  await android
    .adb(serial, ['shell', 'cmd', 'package', 'bg-dexopt-job'], 600_000)
    .catch(() => undefined);
  let quiet = 0,
    last: number | null = null;
  while (Date.now() - t < 600_000 && quiet < 2) {
    last = await guestBusy(serial);
    quiet = last !== null && last < 0.2 ? quiet + 1 : 0;
  }
  log(
    `pool: first-boot work settled in ${secs()} s (guest ${last === null ? '?' : Math.round(last * 100)}% busy)`,
  );
}

/** Make sure this emulator has its clean snapshot (force: retake it). Only call on a freshly booted (wiped) pool emulator. */
/**
 * Wait until the device resolves host names before its clean snapshot is taken. 2026-10-30: the Android 15 phone's base
 * snapshot was saved while Wi-Fi was reconnecting (its network "CONNECTING", no address, no DNS server), and every copy
 * started from it could reach nothing ("unable to resolve host"), whatever the job did. Restarts Wi-Fi once; throws if the
 * device still has no DNS, so no snapshot is taken of it.
 */
async function waitForDns(serial: string, log: (m: string) => void): Promise<void> {
  const resolves = async () =>
    /^PING /m.test(
      (
        await android
          .adb(serial, ['shell', 'ping -c1 -W2 connectivitycheck.gstatic.com 2>&1'], 15_000)
          .catch(() => ({ stdout: '' }))
      ).stdout,
    );
  const t = Date.now();
  for (let i = 0; i < 40; i++) {
    if (await resolves()) {
      if (i)
        log(`pool: the device resolves host names after ${((Date.now() - t) / 1000).toFixed(0)} s`);
      return;
    }
    if (i === 15) {
      log('pool: the device has no DNS yet: restarting Wi-Fi');
      await android
        .adb(serial, ['shell', 'svc wifi disable; sleep 2; svc wifi enable'], 20_000)
        .catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(
    `${serial} cannot resolve host names after ${((Date.now() - t) / 1000).toFixed(0)} s (no network or DNS): not saving a clean snapshot of it`,
  );
}

export async function ensureClean(
  serial: string,
  log: (m: string) => void,
  force = false,
): Promise<string> {
  const suffix = await relayTag(),
    tag = cleanTag(suffix);
  if (!force && (await list(serial)).some((s) => s.tag === tag)) return tag;
  log(`pool: taking snapshot ${tag} (golden v${GOLDEN_VERSION}) of the freshly booted ${serial}`);
  await android.prepareForRun(serial);
  await slim(serial, log);
  await settle(serial, log);
  await android.prepareForRun(serial);
  await android.adb(
    serial,
    ['shell', 'settings', 'put', 'global', 'qa_golden', GOLDEN_VERSION],
    10_000,
  );
  for (const p of BACKGROUND_RESTRICTED)
    await android.adb(serial, ['shell', 'am', 'force-stop', p], 10_000).catch(() => undefined);
  await waitForDns(serial, log);
  const t = Date.now();
  await save(serial, tag, log);
  log(`pool: ${tag} saved in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  // Build snapshots of this mode came from an older clean image, and anything not named qa-* is not ours: delete both.
  const sameMode = (s: string) => (suffix ? s.endsWith('-r') : !s.endsWith('-r'));
  for (const s of await list(serial))
    if (
      !s.tag.startsWith('qa-') ||
      (s.tag.startsWith('qa-build-') && sameMode(s.tag)) ||
      (s.tag.startsWith('qa-clean') && sameMode(s.tag) && s.tag !== tag)
    )
      await remove(serial, s.tag);
  return tag;
}

/** Save "clean device + this build installed, never launched" as tag and keep the newest MAX_BUILD_SNAPSHOTS of this relay mode. */
export async function saveBuild(
  serial: string,
  tag: string,
  suffix: string,
  log?: (m: string) => void,
): Promise<void> {
  await save(serial, tag, log);
  const builds = (await list(serial)).filter(
    (s) =>
      s.tag.startsWith('qa-build-') && s.tag.endsWith(suffix) && (suffix || !s.tag.endsWith('-r')),
  );
  for (const old of builds.slice(0, Math.max(0, builds.length - MAX_BUILD_SNAPSHOTS)))
    await remove(serial, old.tag);
}

/**
 * Reset a running pool emulator in place to "clean device + this build installed, never launched" (fallback only:
 * jobs start a fresh emulator from the build snapshot, manager.poolToBuild).
 */
export async function resetToBuild(
  serial: string,
  build: string,
  log: (m: string) => void,
): Promise<string> {
  const suffix = await relayTag(),
    clean = cleanTag(suffix),
    tag = buildTag(sha12(build), suffix);
  const snaps = await list(serial);
  const t = Date.now(),
    secs = () => ((Date.now() - t) / 1000).toFixed(1);
  if (snaps.some((s) => s.tag === tag)) {
    await load(serial, tag, log);
    return `restored ${tag} in ${secs()} s`;
  }
  if (!snaps.some((s) => s.tag === clean)) throw new Error(`no ${clean} snapshot on ${serial}`);
  await load(serial, clean, log);
  await heavy(
    'install the build',
    async () => {
      await android.install(serial, build);
      await android.waitOnline(serial);
    },
    log,
  );
  const installed = secs();
  if (isShared())
    return `restored ${clean}, installed in ${installed} s (shared device: nothing saved)`;
  await saveBuild(serial, tag, suffix, log);
  return `restored ${clean}, installed in ${installed} s, saved ${tag} (${secs()} s total)`;
}

/** Whether the pool AVD has this snapshot on disk (so the emulator can start straight from it, ≈2 s). */
export function onDisk(avd: string, tag: string): boolean {
  const home = process.env.ANDROID_AVD_HOME ?? `${process.env.HOME}/.android/avd`;
  let dir = `${home}/${avd}.avd`;
  try {
    const m = /^path=(.*)$/m.exec(readFileSync(`${home}/${avd}.ini`, 'utf8'));
    if (m) dir = m[1]!.trim();
  } catch {
    /* default layout */
  }
  // ram.bin, not the folder: an emulator started with -snapshot <tag> when the tag is gone leaves a folder holding only an
  // 11-byte snapshot.pb, which then passed for the snapshot (android-staging-2, 2026-10-30).
  return existsSync(`${dir}/snapshots/${tag}/ram.bin`);
}
