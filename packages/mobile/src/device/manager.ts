// Device manager: make sure the requested simulator / emulator is up, the build is installed, the device is ready for
// a run, and hand back a Surface. With the warm pool on (snapshots.ts) Android uses the dedicated pool emulator and
// snapshot restores; otherwise it uses what exists.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../util/exec.js';
import * as ios from './ios-sim.js';
import * as android from './android.js';
import * as pool from './snapshots.js';
import { heavy } from './emu-lock.js';
import * as iosPool from './ios-pool.js';
import { androidHome, emulatorCommand } from '../util/platform.js';

const IOS_POOL_SIM = process.env.QA_POOL_SIM ?? 'qa-pool-ios-1';
import { AxeSurface } from '../adapters/axe/surface.js';
import { AdbSurface } from '../adapters/adb/surface.js';
import { MaestroSurface } from '../adapters/maestro/surface.js';
import type { Surface } from '../surface.js';
import {
  DEFAULT_ADAPTER,
  DEFAULT_VIEWPORT,
  parseViewport,
  type MobileRequest,
} from '../run/request.js';

export type ReadyDevice = {
  platform: 'ios' | 'android';
  deviceId: string;
  name: string;
  adapter: string;
  viewport: { w: number; h: number; scale: number };
};

export async function ensureDevice(
  req: MobileRequest,
  log: (m: string) => void,
): Promise<ReadyDevice> {
  const dev = await readyDevice(req, log);
  // (with an app-only reset still to come, after it: it can restart the device — resetApp)
  if (!req.launch.reset) await applyStartOrientation(req, dev, log);
  return dev;
}
async function readyDevice(req: MobileRequest, log: (m: string) => void): Promise<ReadyDevice> {
  const viewport = parseViewport(req.device.viewport ?? DEFAULT_VIEWPORT[req.platform]);
  const adapter = req.adapter ?? DEFAULT_ADAPTER[req.platform];
  if (req.platform === 'ios') {
    const sims = await ios.listSimulators();
    let sim = req.device.id ? sims.find((s) => s.udid === req.device.id) : undefined;
    if (!sim && req.device.name)
      sim = sims
        .filter((s) => s.isAvailable && s.name === req.device.name)
        .sort((a, b) => b.runtime.localeCompare(a.runtime))[0];
    if (!sim && !req.device.id && !req.device.name) {
      // Warm pool: the dedicated simulator (mobile-host.sh pool), booted once and kept booted (iOS has no snapshots).
      // Otherwise a booted iPhone, else the newest available iPhone: a fresh runner host has nothing booted.
      // With the pool on (runner hosts), only this slot's simulator: never another slot's or a developer's device.
      const iphones = sims.filter((s) => s.isAvailable && /iPhone/.test(s.name));
      if (pool.poolEnabled(req)) {
        // A brand-new phone per run (ios-pool.ts): the runner replaces it after each job; a phone a job already started
        // on (or none at all) is replaced here, and this job waits for it (≈30 s).
        sim = sims.find((s) => s.isAvailable && s.name === IOS_POOL_SIM);
        if (!sim || iosPool.isUsed(sim.udid)) {
          log(
            sim
              ? `ios pool: ${IOS_POOL_SIM} was used by an earlier job; replacing it with a fresh iPhone`
              : `ios pool: no ${IOS_POOL_SIM}; making a fresh iPhone`,
          );
          const udid = await iosPool.freshPhone(IOS_POOL_SIM, log, {
            scenario: req.scenario,
            build: req.build,
          });
          sim = (await ios.listSimulators()).find((s) => s.udid === udid);
          if (!sim) throw new Error(`fresh simulator ${IOS_POOL_SIM} (${udid}) is not listed`);
        }
        iosPool.markUsed(sim.udid);
        await iosPool.slimFor(sim.udid, req.scenario, log, req.build);
      }
      sim ??=
        iphones.find((s) => s.state === 'Booted') ??
        iphones.sort((a, b) => b.runtime.localeCompare(a.runtime, undefined, { numeric: true }))[0];
    }
    if (!sim) throw new Error(`no simulator matches ${JSON.stringify(req.device)}`);
    // A run that asks for an iOS version or an iPad never runs on another one (the runner points it at that device).
    if (req.device.ios && !new RegExp(`iOS-${req.device.ios}-`).test(sim.runtime))
      throw new Error(
        `the run asks for iOS ${req.device.ios}, but ${sim.name} runs ${sim.runtime.split('.').pop()}`,
      );
    const tablet = /iPad/i.test(sim.deviceTypeIdentifier ?? sim.name);
    if (req.device.form && (req.device.form === 'tablet') !== tablet)
      throw new Error(
        `the run asks for an ${req.device.form === 'tablet' ? 'iPad' : 'iPhone'}, but ${sim.name} is an ${tablet ? 'iPad' : 'iPhone'}`,
      );
    if (sim.state !== 'Booted') {
      log(`booting ${sim.name} (${sim.udid})`);
      await ios.boot(sim.udid);
    }
    await ios.skipKeyboardIntro(sim.udid);
    // (an iPad on iPadOS 26+: apps in full screen, not as windows a swipe can drag away — qf1101)
    if (
      tablet &&
      Number(/iOS-(\d+)-/.exec(sim.runtime)?.[1] ?? 0) >= 26 &&
      (await ios.fullScreenApps(sim.udid))
    ) {
      log('iPad: Full-Screen Apps set (rebooted)');
      (await import('./axed.js')).closeAxed(sim.udid);
    }
    if (req.build && !req.launch.reset) {
      log(`installing ${req.build}`);
      await ios.install(sim.udid, req.build);
    } // a reset installs it
    // The simulator's own screen (an iPad, an older iPhone), unless the request names one.
    const own = req.device.viewport ? null : await ios.viewportOf(sim.deviceTypeIdentifier),
      vp = own ? parseViewport(own) : viewport;
    return {
      platform: 'ios',
      deviceId: sim.udid,
      name: `${sim.name} · ${sim.runtime.split('.').pop()}${tablet ? ' · iPad' : ''}`,
      adapter,
      viewport: vp,
    };
  }
  // Warm pool (snapshots.ts): the dedicated pool emulator, started from its clean snapshot or booted fresh once.
  const usePool = pool.poolEnabled(req) && !req.device.id;
  const serial = usePool ? await ensurePoolEmulator(log) : await findOrStartEmulator(req, log);
  // The pool's reset restores a snapshot that was taken prepared (awake, no keyguard, animations off, show taps).
  if (!(usePool && req.launch.reset && req.build)) {
    await android.prepareForRun(serial);
    if (usePool) markPoolUsed();
  }
  if (req.build && !req.launch.reset) {
    log(`installing ${req.build}`);
    await android.install(serial, req.build);
    await android.waitOnline(serial);
  }
  const model = (
    await android.adb(serial, ['shell', 'getprop', 'ro.product.model'], 10_000)
  ).stdout.trim();
  const sdk = (
    await android.adb(serial, ['shell', 'getprop', 'ro.build.version.sdk'], 10_000)
  ).stdout.trim();
  // A run that asks for an Android version never runs on another one (the runner starts that version's phone).
  if (req.device.android && sdk !== String(req.device.android))
    throw new Error(
      `the run asks for Android API ${req.device.android}, but ${serial} runs API ${sdk || 'unknown'}`,
    );
  // The device's own screen (a tablet is not the default phone), unless the request names one.
  const own = req.device.viewport ? null : await android.viewportOf(serial),
    vp = own ? parseViewport(own) : viewport;
  // A run that asks for a tablet never runs on a phone, nor the reverse (smallest width 600 dp and up is a tablet).
  const tablet = Math.min(vp.w, vp.h) / vp.scale >= 600;
  if (req.device.form && (req.device.form === 'tablet') !== tablet)
    throw new Error(
      `the run asks for a ${req.device.form}, but ${serial} is a ${tablet ? 'tablet' : 'phone'} (${own ?? 'its screen unknown'})`,
    );
  return {
    platform: 'android',
    deviceId: serial,
    name: `${model} · API ${sdk}${tablet ? ' · tablet' : ''}`,
    adapter,
    viewport: vp,
  };
}

/** A developer-style device: the requested emulator, else any running one (not the pool's), else start the AVD. */
async function findOrStartEmulator(req: MobileRequest, log: (m: string) => void): Promise<string> {
  // The emulator drops to "offline" for a few seconds now and then (after an uninstall + install, or when the Maestro
  // driver reconnects): wait up to 45 s for the requested device before deciding it is gone.
  let devices = (await android.listDevices()).filter((d) => d.state === 'device');
  if (req.device.id && !devices.some((d) => d.serial === req.device.id)) {
    const all = await android.listDevices();
    if (all.some((d) => d.serial === req.device.id)) {
      log(
        `device ${req.device.id} is ${all.find((d) => d.serial === req.device.id)?.state}; waiting`,
      );
    }
    for (let i = 0; i < 15 && !devices.some((d) => d.serial === req.device.id); i++) {
      await new Promise((r) => setTimeout(r, 3000));
      devices = (await android.listDevices()).filter((d) => d.state === 'device');
    }
  }
  // Never a runner slot's pool emulator (console ports 5580–5599, mobile-host.sh pool): another engine may be using it.
  let serial = req.device.id ?? devices.find((d) => !pool.isPoolSerial(d.serial))?.serial;
  if (!serial || !devices.some((d) => d.serial === serial)) {
    const avd = req.device.name ?? 'Medium_Phone_API_35';
    log(`starting emulator ${avd}`);
    const home = androidHome();
    const { start } = await import('../util/exec.js');
    // Egress: every TCP connection of the emulator goes through the host's relay (src/runner/egress-relay.ts), which
    // routes each job direct or through its proxy without a reboot. Only when the relay is running on this host.
    const relay = await relayAddr();
    if (relay) log(`emulator traffic through the egress relay ${relay}`);
    start(`${home}/emulator/emulator`, [
      '-avd',
      avd,
      '-no-window',
      '-no-boot-anim',
      '-gpu',
      'swiftshader_indirect',
      '-no-snapshot-save',
      ...(relay ? ['-http-proxy', `http://${relay}`, '-prop', `net.qa.relay=${relay}`] : []),
    ]).unref();
    for (let i = 0; i < 60 && !serial; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      devices = (await android.listDevices()).filter((d) => d.state === 'device');
      serial = devices.find((d) => !pool.isPoolSerial(d.serial))?.serial;
    }
    if (!serial) throw new Error('emulator did not come up');
    await android.waitForBoot(serial);
  }
  return serial!;
}

/** The host's egress relay for the emulator (src/runner/egress-relay.ts), when it is running. */
async function relayAddr(): Promise<string | null> {
  const { RELAY_PORTS } = await import('./egress.js');
  if (!RELAY_PORTS.android) return null; // no relay port: a host without one (and no `nc` to ask, e.g. Windows)
  return (await run('nc', ['-z', '127.0.0.1', String(RELAY_PORTS.android)], { timeoutMs: 3000 }))
    .code === 0
    ? `127.0.0.1:${RELAY_PORTS.android}`
    : null;
}

/**
 * The pool emulator (QA_POOL_AVD on QA_POOL_PORT), running from its clean snapshot. With `from` (a snapshot on disk, e.g.
 * a build snapshot) it is always restarted fresh from that snapshot: each job runs on a new emulator process instead of
 * a snapshot restored into a running one — the usual CI practice, and every restore that wedged an emulator on bench-mark
 * (2026-10-16) was one into a running emulator. A start from a snapshot takes ≈5 s; the heavy part runs under the host's
 * emulator lock (emu-lock.ts) so two slots never start together. A clean snapshot without the current golden version
 * (snapshots.GOLDEN_VERSION) is retaken from a wiped fresh boot, once per AVD; no clean snapshot at all: the same.
 */
export async function ensurePoolEmulator(log: (m: string) => void, from?: string): Promise<string> {
  const serial = pool.POOL_SERIAL,
    t = Date.now();
  const online = async () =>
    (await android.listDevices()).some((d) => d.serial === serial && d.state === 'device');
  const relay = await relayAddr(),
    suffix = relay ? '-r' : '';
  const clean = pool.cleanTag(suffix);
  if (from && (await poolRunning())) await stopPoolEmulator(log);
  // Running but offline for adb: give it 15 s (one host-side reconnect), then stop it. Starting a second emulator on
  // the same console port never comes up.
  if (!(await online()) && (await poolRunning())) {
    for (let i = 0; i < 15 && !(await online()); i++) {
      if (i === 5) await android.adb(serial, ['reconnect'], 10_000).catch(() => null);
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!(await online())) {
      log(`pool: ${serial} is running but offline for adb; stopping it`);
      await stopPoolEmulator(log);
    }
  }
  // Another AVD on this slot's port (the slot's default phone started by something else while a versioned job switched
  // phones, 2026-10-28): it is stopped, never used for this one.
  if (await online()) {
    const name = (
      await android.adb(serial, ['emu', 'avd', 'name'], 10_000).catch(() => null)
    )?.stdout
      .trim()
      .split(/\r?\n/)[0]
      ?.trim();
    if (name && name !== 'OK' && name !== pool.POOL_AVD) {
      log(`pool: ${serial} runs ${name}, not ${pool.POOL_AVD}; stopping it`);
      await android.adb(serial, ['emu', 'kill'], 10_000).catch(() => null);
      for (let i = 0; i < 30 && (await online()); i++)
        await new Promise((r) => setTimeout(r, 1000));
      if (await online())
        throw new Error(`${serial} runs ${name}, not ${pool.POOL_AVD}, and would not stop`);
    }
  }
  if (await online()) {
    const runningMode = await pool.relayTag();
    let tags: string[] | null = null;
    try {
      tags = (await pool.list(serial)).map((s) => s.tag);
    } catch (e) {
      log(`pool: ${(e as Error).message.slice(0, 160)}; restarting it`);
    }
    if (tags && runningMode === suffix && tags.includes(clean)) return serial;
    if (tags)
      log(
        runningMode !== suffix
          ? `pool: ${serial} was started ${runningMode ? 'behind' : 'without'} the egress relay, which is now ${relay ? 'on' : 'off'}; restarting it`
          : `pool: ${serial} has no ${clean} snapshot; restarting it fresh`,
      );
    await stopPoolEmulator(log);
  }
  const avds = (
    await run(`${androidHome()}/emulator/emulator`, ['-list-avds'], { timeoutMs: 30_000 })
  ).stdout
    .split('\n')
    .map((l) => l.trim());
  if (!avds.includes(pool.POOL_AVD))
    throw new Error(`pool AVD ${pool.POOL_AVD} does not exist: run mobile-host.sh pool`);
  const tag = from && pool.onDisk(pool.POOL_AVD, from) ? from : clean;
  const fromSnapshot = pool.onDisk(pool.POOL_AVD, tag);
  // A shared device is never booted wiped nor its snapshot retaken here: the host self-check takes its base snapshot
  // (mobile-host-linux.sh prep_device) while no copy runs.
  if (pool.isShared() && !fromSnapshot)
    throw new Error(
      `shared device ${pool.POOL_AVD} has no ${clean} base snapshot yet (the host self-check takes it)`,
    );
  log(
    fromSnapshot
      ? `pool: starting ${pool.POOL_AVD} from ${tag}`
      : `pool: first boot of ${pool.POOL_AVD} (wiped, then snapshot ${clean})`,
  );
  await launch(fromSnapshot ? tag : null, relay, log);
  if (fromSnapshot && pool.isShared()) {
    const g = await pool.goldenVersion(serial);
    if (g !== pool.GOLDEN_VERSION)
      log(
        `pool: ${tag} of shared ${pool.POOL_AVD} is golden v${g || '?'}, not v${pool.GOLDEN_VERSION}: the next host self-check retakes it`,
      );
  } else if (fromSnapshot && (await pool.goldenVersion(serial)) !== pool.GOLDEN_VERSION) {
    log(
      `pool: ${tag} predates golden image v${pool.GOLDEN_VERSION}; retaking ${clean} from a wiped fresh boot (once per emulator, a few minutes)`,
    );
    for (const s of await pool.list(serial).catch(() => [])) await pool.remove(serial, s.tag);
    await stopPoolEmulator(log);
    await launch(null, relay, log);
    await pool.ensureClean(serial, log, true);
  } else if (!fromSnapshot) await pool.ensureClean(serial, log, true);
  log(`pool: ${serial} ready in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  return serial;
}

// What the running pool emulator was started from, and whether a job has used it since (one file per slot): the runner
// starts the next job's emulator in the idle time after a job, so a job whose build snapshot it was started from, and
// unused, begins at once instead of waiting 17–32 s for a fresh start on a busy host (bench-mark, 2026-10-17).
type PoolMark = { pids: string; tag: string; used: boolean };
const markFile = () => path.join(os.homedir(), '.qa-runner', `pool-${pool.POOL_PORT}.json`);
async function poolPids(): Promise<string> {
  return (
    await run('pgrep', ['-f', '--', `-avd ${pool.POOL_AVD} -port ${pool.POOL_PORT}`], {
      timeoutMs: 5_000,
    })
  ).stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .sort()
    .join(',');
}
export function readPoolMark(): PoolMark | null {
  try {
    return JSON.parse(readFileSync(markFile(), 'utf8')) as PoolMark;
  } catch {
    return null;
  }
}
function writePoolMark(m: PoolMark): void {
  try {
    mkdirSync(path.dirname(markFile()), { recursive: true });
    writeFileSync(markFile(), JSON.stringify(m));
  } catch {
    /* best effort */
  }
}
/** A job is using the pool emulator: the next one gets a fresh start. */
export function markPoolUsed(): void {
  const m = readPoolMark();
  if (m) writePoolMark({ ...m, used: true });
}

/** Start the pool emulator process (from a snapshot, or a wiped cold boot) and wait until it has booted. */
async function launch(
  tag: string | null,
  relay: string | null,
  log: (m: string) => void,
): Promise<void> {
  const serial = pool.POOL_SERIAL;
  const online = async () =>
    (await android.listDevices()).some((d) => d.serial === serial && d.state === 'device');
  const { start } = await import('../util/exec.js');
  await heavy(
    tag ? `start from ${tag}` : 'cold boot',
    async () => {
      start(
        ...emulatorCommand(`${androidHome()}/emulator/emulator`, [
          '-avd',
          pool.POOL_AVD,
          '-port',
          String(pool.POOL_PORT),
          '-no-window',
          '-no-boot-anim',
          '-no-audio',
          '-gpu',
          'swiftshader_indirect',
          '-no-snapshot-save',
          ...(pool.isShared() ? ['-read-only'] : []),
          ...(tag ? ['-snapshot', tag] : ['-no-snapshot-load', '-wipe-data']),
          ...(relay ? ['-http-proxy', `http://${relay}`, '-prop', `net.qa.relay=${relay}`] : []),
        ]),
      ).unref();
      for (let i = 0; i < 180 && !(await online()); i++)
        await new Promise((r) => setTimeout(r, 1000));
      if (!(await online())) throw new Error(`pool emulator ${serial} did not come up`);
      await android.waitForBoot(serial);
    },
    log,
  );
  writePoolMark({ pids: await poolPids(), tag: tag ?? '', used: false });
}

/**
 * "Clean device + this build installed, never launched" on a fresh emulator process: started from the build's snapshot
 * (≈5 s), or — first run of a build — started from the clean snapshot, installed and saved as the build's snapshot.
 */
export async function poolToBuild(build: string, log: (m: string) => void): Promise<string> {
  const serial = pool.POOL_SERIAL,
    t = Date.now(),
    secs = () => ((Date.now() - t) / 1000).toFixed(1);
  const suffix = (await relayAddr()) ? '-r' : '',
    tag = pool.buildTag(pool.sha12(build), suffix),
    clean = pool.cleanTag(suffix);
  const m = readPoolMark();
  // Shared device: a fresh read-only copy from the base snapshot (the one started after the previous job when it is unused),
  // then the build installed; nothing is saved (owner 2026-10-29: no per-app snapshots, a few seconds more per job).
  if (pool.isShared()) {
    const ready =
      !!m &&
      m.tag === clean &&
      !m.used &&
      !!m.pids &&
      m.pids === (await poolPids()) &&
      (await android.listDevices()).some((d) => d.serial === serial && d.state === 'device');
    if (!ready) await ensurePoolEmulator(log, clean);
    markPoolUsed();
    await heavy(
      'install the build',
      async () => {
        await android.install(serial, build);
        await android.waitOnline(serial);
      },
      log,
    );
    return `${ready ? 'read-only copy started after the previous job' : 'fresh read-only copy'} of ${pool.POOL_AVD} from ${clean}, build installed (${secs()} s total)`;
  }
  if (
    m &&
    m.tag === tag &&
    !m.used &&
    m.pids &&
    m.pids === (await poolPids()) &&
    (await android.listDevices()).some((d) => d.serial === serial && d.state === 'device')
  ) {
    markPoolUsed();
    return `emulator already started fresh from ${tag} after the previous job (ready in ${secs()} s)`;
  }
  if (pool.onDisk(pool.POOL_AVD, tag)) {
    await ensurePoolEmulator(log, tag);
    markPoolUsed();
    if (pool.onDisk(pool.POOL_AVD, tag)) return `fresh emulator from ${tag} in ${secs()} s`; // else the golden image was retaken
  }
  await ensurePoolEmulator(log, clean);
  await heavy(
    'install the build',
    async () => {
      await android.install(serial, build);
      await android.waitOnline(serial);
    },
    log,
  );
  const installed = secs();
  await pool.saveBuild(serial, tag, suffix, log);
  writePoolMark({ pids: await poolPids(), tag, used: true });
  return `fresh emulator from ${clean}, installed in ${installed} s, saved ${tag} (${secs()} s total)`;
}

/** Whether this slot's pool emulator process is running (it can be running while adb sees it offline). */
export async function poolRunning(): Promise<boolean> {
  const r = await run('ps', ['-A', '-o', 'args='], { timeoutMs: 10_000 });
  return r.stdout
    .split('\n')
    .some(
      (l) =>
        /emulator|qemu-system/.test(l) &&
        l.includes(`-avd ${pool.POOL_AVD}`) &&
        l.includes(`-port ${pool.POOL_PORT}`),
    );
}

/** Stop the pool emulator: through its console, then its process when the console no longer answers. */
export async function stopPoolEmulator(log: (m: string) => void): Promise<void> {
  const serial = pool.POOL_SERIAL,
    gone = async (s: number) => {
      for (let i = 0; i < s && (await poolRunning()); i++)
        await new Promise((r) => setTimeout(r, 1000));
      return !(await poolRunning());
    };
  const k = await android.adb(serial, ['emu', 'kill'], 10_000).catch(() => null);
  if (await gone(k && k.code === 0 ? 20 : 3)) return;
  log(`pool: ${serial} does not answer its console; stopping its process`);
  const pat = `-avd ${pool.POOL_AVD} -port ${pool.POOL_PORT}`;
  await run('pkill', ['-f', '--', pat], { timeoutMs: 10_000 });
  await run('pkill', ['-CONT', '-f', '--', pat], { timeoutMs: 10_000 }); // a stopped process only acts on SIGTERM once continued
  if (await gone(10)) return;
  await run('pkill', ['-9', '-f', '--', pat], { timeoutMs: 10_000 });
  if (!(await gone(10))) throw new Error(`pool emulator ${serial} would not stop`);
}

/** Stop the pool emulator and start it again from its clean snapshot (≈5–15 s): for an emulator that stopped answering. */
export async function restartPoolEmulator(
  log: (m: string) => void,
  why: string,
  from?: string,
): Promise<string> {
  log(`pool: restarting ${pool.POOL_SERIAL} from ${from ?? 'its clean snapshot'} (${why})`);
  await stopPoolEmulator(log);
  return ensurePoolEmulator(log, from);
}

export function createSurface(
  req: MobileRequest,
  dev: ReadyDevice,
): Surface & { timings: Array<{ op: string; ms: number }> } {
  if (dev.adapter === 'axe') {
    if (dev.platform !== 'ios') throw new Error('axe is iOS only');
    return new AxeSurface({
      udid: dev.deviceId,
      appId: req.appId,
      viewport: dev.viewport,
      buildPath: req.build,
    });
  }
  if (dev.adapter === 'adb') {
    if (dev.platform !== 'android') throw new Error('adb is Android only');
    return new AdbSurface({
      serial: dev.deviceId,
      appId: req.appId,
      viewport: dev.viewport,
      buildPath: req.build,
    });
  }
  return new MaestroSurface({
    platform: dev.platform,
    deviceId: dev.deviceId,
    appId: req.appId,
    viewport: dev.viewport,
    buildPath: req.build,
    webViewHierarchy: req.webViewHierarchy === true,
  });
}

/** App-only reset before a run: never wipes the device. */
export async function resetApp(
  req: MobileRequest,
  dev: ReadyDevice,
  log: (m: string) => void = () => undefined,
): Promise<void> {
  await resetAppOnly(req, dev, log);
  await applyStartOrientation(req, dev, log);
}
async function resetAppOnly(
  req: MobileRequest,
  dev: ReadyDevice,
  log: (m: string) => void,
): Promise<void> {
  if (dev.platform === 'ios') {
    await ios.terminate(dev.deviceId, req.appId);
    if (req.build) {
      await ios.uninstall(dev.deviceId, req.appId);
      await ios.install(dev.deviceId, req.build);
    }
  } else {
    // Pool emulator: a fresh emulator process from the snapshot "clean device + this build" (poolToBuild) instead of
    // uninstall + install. Nothing from an earlier run survives, shared-storage folders included. A start that fails is
    // tried once more (each attempt stops whatever is running first); reinstalling is the last resort.
    if (req.build && dev.deviceId === pool.POOL_SERIAL && pool.poolEnabled(req)) {
      try {
        log(`pool: ${await poolToBuild(req.build, log)}`);
        return;
      } catch (e) {
        log(`pool: fresh start failed (${(e as Error).message.slice(0, 160)}); trying once more`);
      }
      try {
        log(`pool: ${await poolToBuild(req.build, log)}`);
        return;
      } catch (e) {
        log(
          `pool: second start failed (${(e as Error).message.slice(0, 160)}); reinstalling instead`,
        );
      }
      await android.waitOnline(dev.deviceId).catch(() => undefined);
    }
    await android.forceStop(dev.deviceId, req.appId);
    // With a build at hand, uninstall + install is the only reset that also removes the app's shared-storage folders on
    // API 30+ (the shell cannot delete Android/data/<pkg>; AnkiDroid's collection survived pm clear). Without one, pm clear.
    if (req.build) {
      await android.uninstall(dev.deviceId, req.appId).catch(() => undefined);
      await android.install(dev.deviceId, req.build);
    } else await android.clearData(dev.deviceId, req.appId);
    for (const p of req.launch.wipePaths ?? [])
      await android.adb(dev.deviceId, ['shell', 'rm', '-rf', p]).catch(() => undefined);
    await android.waitOnline(dev.deviceId);
  }
}

export async function toolVersions(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, cmd, args] of [
    ['maestro', 'maestro', ['--version']],
    ['axe', 'axe', ['--version']],
    ['adb', 'adb', ['version']],
    ['xcode', 'xcodebuild', ['-version']],
  ] as const) {
    const r = await run(cmd, [...args], { timeoutMs: 20_000 });
    if (r.code === 0)
      out[k] =
        (r.stdout + r.stderr)
          .trim()
          .split('\n')
          .filter((l) => !/JAVA_TOOL|Welcome/.test(l))[0] ?? '';
  }
  return out;
}

/** The screen's shape the run starts in (request.device.orientation), applied after the device is ready and again after
 *  an app-only reset (which restarts a pool emulator from its snapshot: the turn set before it was lost — a1104, the
 *  first landscape phone run stayed portrait). Android: from the device's own orientation (wm size, which a rotation does
 *  not change: a tablet's own is landscape); iOS: XCTest (iPhones and iPads are portrait devices). Without one, a device
 *  kept between runs that was left turned goes back to its own. The adapters read the orientation back off the screen. */
/** `afterLaunch`: the app is in front. On an iPhone the home screen only stands upright, so WebDriverAgent cannot turn
 *  the device before the app is up ("Unable To Rotate Device": ol1102, iPhone on iOS 18, every run errored at the
 *  reset); the turn waits for the launch then. After the launch the same refusal means the app itself does not turn. */
export async function applyStartOrientation(
  req: MobileRequest,
  dev: { platform: string; deviceId: string; viewport: { w: number; h: number } },
  log: (m: string) => void,
  afterLaunch = false,
): Promise<void> {
  const want = req.device.orientation;
  if (dev.platform === 'android') {
    if (!want) {
      await android.lockRotation(dev.deviceId, 0).catch(() => undefined);
      return;
    }
    const own = await android.viewportOf(dev.deviceId).catch(() => null),
      v = own ? parseViewport(own) : dev.viewport;
    const turned = (want === 'landscape') !== v.w > v.h;
    await android.lockRotation(dev.deviceId, turned ? 1 : 0);
    log(`orientation ${want} (${turned ? "turned from the device's own" : "the device's own"})`);
    await new Promise((r) => setTimeout(r, 1500));
    return;
  }
  const { wdaFor, wdaBuilt } = await import('./wda.js');
  const w = wdaFor(dev.deviceId);
  if (!want) {
    if ((await w.isRunning()) && /LANDSCAPE/i.test(await w.orientationNow().catch(() => ''))) {
      await w.orientation('PORTRAIT').catch(() => undefined);
      log('orientation back to portrait (left turned)');
    }
    return;
  }
  if (!wdaBuilt())
    throw new Error(
      `the run starts in ${want}, which needs WebDriverAgent (not built on this Mac)`,
    );
  try {
    await w.orientation(want === 'landscape' ? 'LANDSCAPE' : 'PORTRAIT');
  } catch (e) {
    const msg = (e as Error).message;
    if (!/Unable To Rotate/i.test(msg)) throw e;
    if (!afterLaunch) {
      log(
        `orientation ${want}: the screen in front does not turn (an iPhone's home screen); set once the app is in front`,
      );
      return;
    }
    throw new Error(
      `the run starts in ${want}, but the app did not turn (WebDriverAgent: ${msg.slice(0, 120)}); the app may support one orientation only`,
    );
  }
  log(`orientation ${want}${afterLaunch ? ' (the app in front)' : ''}`);
  await new Promise((r) => setTimeout(r, 1500));
}
