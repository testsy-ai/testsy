// A phone of its own for an actor that needs one (isolation "instance": two people on two phones): the phone the
// allocator lent this job (a sibling slot's emulator reset to this build, or its simulator), the app launched on it.
import type { MobileRequest } from '../run/request.js';
import type { Surface } from '../surface.js';
import { createSurface, type ReadyDevice } from '../device/manager.js';
import * as ios from '../device/ios-sim.js';
import * as iosPool from '../device/ios-pool.js';
import * as android from '../device/android.js';
import * as androidPool from '../device/snapshots.js';
import type { ActorState } from './actors.js';

/** The device setup failed (not the app under test): the run ends as an infrastructure error. */
export class Infra extends Error {}

export async function actorPhone(
  a: ActorState,
  x: {
    req: MobileRequest;
    allocated: Array<{ runner: string; poolDevice: string | null }>;
    lentOut: Set<string>;
    log: (m: string) => void;
    adapter: ReadyDevice['adapter'];
    viewport: ReadyDevice['viewport'];
  },
): Promise<{ device: ReadyDevice; surface: Surface }> {
  const lent = x.allocated.find((d) => d.poolDevice && !x.lentOut.has(d.poolDevice));
  if (lent?.poolDevice) x.lentOut.add(lent.poolDevice);
  let udid: string;
  if (x.req.platform === 'android') {
    // Android: the sibling slot's pool emulator (allocated by the control plane; its serial is the slot's poolDevice)
    // is reset in place to "clean + this build" (snapshots.resetToBuild) and used as the actor's phone. The slot starts
    // a fresh emulator for its own next job, so nothing is left to restore. No ad-hoc second emulator: a fleet job
    // declares "devices: 2" instead.
    if (!lent?.poolDevice)
      throw new Infra(
        `actor ${a.name} needs its own phone but this job was allocated ${1 + x.allocated.length}: set the test's "devices" to 2 so the allocator lends a sibling slot's emulator`,
      );
    const serial = lent.poolDevice;
    if (!(await android.listDevices()).some((x) => x.serial === serial && x.state === 'device'))
      throw new Infra(
        `actor ${a.name}: the allocated emulator ${serial} (slot ${lent.runner}) is not running on this host`,
      );
    x.log(`actor ${a.name}: allocated emulator ${serial} (slot ${lent.runner})`);
    if (x.req.build) {
      try {
        x.log(`actor ${a.name}: ${await androidPool.resetToBuild(serial, x.req.build, x.log)}`);
      } catch (e) {
        x.log(
          `actor ${a.name}: snapshot reset failed (${(e as Error).message}); installing ${x.req.build} in place`,
        );
        await android.install(serial, x.req.build);
        await android.waitOnline(serial);
      }
    }
    await android.prepareForRun(serial);
    const model = (
        await android.adb(serial, ['shell', 'getprop', 'ro.product.model'], 10_000)
      ).stdout.trim(),
      sdk = (
        await android.adb(serial, ['shell', 'getprop', 'ro.build.version.sdk'], 10_000)
      ).stdout.trim();
    const d: ReadyDevice = {
      platform: 'android',
      deviceId: serial,
      name: `${model} · API ${sdk}`,
      adapter: x.adapter,
      viewport: x.viewport,
    };
    const sf = createSurface(x.req, d);
    await sf.ready();
    const l = await sf.act({
      kind: 'launch',
      appId: x.req.appId,
      reset: false,
      permissions: x.req.launch.permissions,
      args: x.req.launch.args,
      env: x.req.launch.env,
      extras: x.req.launch.extras,
      activity: x.req.launch.activity,
    });
    if (!l.applied) throw new Infra(`actor ${a.name}: launch on its emulator failed: ${l.error}`);
    await new Promise((r) => setTimeout(r, 1500));
    return { device: d, surface: sf };
  }
  if (lent?.poolDevice) {
    const sim = (await ios.listSimulators()).find(
      (x) => x.name === lent.poolDevice && x.isAvailable,
    );
    if (!sim)
      throw new Infra(
        `actor ${a.name}: the allocated phone ${lent.poolDevice} (slot ${lent.runner}) is not on this host`,
      );
    udid = sim.udid;
    x.log(`actor ${a.name}: allocated phone ${lent.poolDevice} (slot ${lent.runner})`);
    iosPool.markUsed(udid); // that slot replaces its phone before its next job
  } else if (process.env.QA_ALLOW_ADHOC_INSTANCE === '1') {
    const name = `qa-actor-${a.name}`;
    x.log(`actor ${a.name}: fresh simulator ${name} (ad-hoc instance; development only)`);
    udid = await iosPool.freshPhone(name, x.log, { scenario: x.req.scenario, build: x.req.build });
  } else
    throw new Infra(
      `actor ${a.name} needs its own phone but this job was allocated ${1 + x.allocated.length}: set the test's "devices" to 2 so the allocator holds a second slot`,
    );
  const sim = (await ios.listSimulators()).find((x) => x.udid === udid);
  if (!sim) throw new Infra(`simulator ${udid} for actor ${a.name} is not listed`);
  if (sim.state !== 'Booted') await ios.boot(udid);
  const d: ReadyDevice = {
    platform: 'ios',
    deviceId: udid,
    name: `${sim.name} · ${sim.runtime.split('.').pop()}`,
    adapter: x.adapter,
    viewport: x.viewport,
  };
  if (x.req.build) {
    x.log(`actor ${a.name}: installing ${x.req.build}`);
    await ios.install(udid, x.req.build);
  }
  const sf = createSurface(x.req, d);
  await sf.ready();
  const l = await sf.act({
    kind: 'launch',
    appId: x.req.appId,
    reset: false,
    permissions: x.req.launch.permissions,
    args: x.req.launch.args,
    env: x.req.launch.env,
    extras: x.req.launch.extras,
    activity: x.req.launch.activity,
  });
  if (!l.applied) throw new Infra(`actor ${a.name}: launch on its simulator failed: ${l.error}`);
  await new Promise((r) => setTimeout(r, 1500));
  return { device: d, surface: sf };
}
