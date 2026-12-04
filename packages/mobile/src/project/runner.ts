// The device runner: runs the tests a test file declares with `test` from @testsy-ai/mobile, handed over by `testsy run`.
// The device comes from the config's `app` (the emulator or simulator named, else the one running; started when it is
// an AVD or simulator name), the build is installed once, and each test gets its own connection to the device with
// app, device, screen, agent and expect. Results are the web runner's: result.json, trace.md, failure.png, the run log.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Surface } from '../surface.js';
import { createSurface, ensureDevice, type ReadyDevice } from '../device/manager.js';
import * as android from '../device/android.js';
import * as ios from '../device/ios-sim.js';
import { MobileRequest } from '../run/request.js';
import {
  StepCache,
  accountOf,
  classify,
  credentialFor,
  expect,
  runWithChecks,
  setExpectTimeout,
  traceMarkdown,
  type DeviceRunner,
  type ExitClass,
  type ResolvedConfig,
  type Status,
  type StepLog,
  type TestCase,
  type TestResult,
} from '../kit.js';
import { MobileAgent } from './agent.js';
import { MobileApp, MobileDevice, type DeviceSession } from './device.js';
import { MobileScreen } from './screen.js';
import type { MobileTestContext } from './test.js';

type Ready = { dev: ReadyDevice; req: MobileRequest; build?: string };
let ready: Promise<Ready> | null = null;
const token = randomBytes(3).toString('hex');

/** An emulator serial, a simulator UDID or a device at host:port is an id; anything else names an AVD or a simulator. */
export const isDeviceId = (s: string) =>
  /^emulator-\d+$/.test(s) ||
  /^[0-9A-F]{8}-[0-9A-F]{4}-/i.test(s) ||
  /^[\w.-]+:\d+$/.test(s) ||
  (/^[0-9a-z]{8,}$/i.test(s) && !/[_\s]/.test(s) && /\d/.test(s));

function prepare(c: ResolvedConfig, log: (m: string) => void): Promise<Ready> {
  return (ready ??= (async () => {
    const a = c.app;
    if (!a)
      throw new Error(
        'Device tests need `app` in testsy.config.ts: { platform: "android" | "ios", id: "<package or bundle id>", build?, device? }',
      );
    const build = a.build ? path.resolve(c.root, a.build) : undefined;
    // Device tests drive Android through adb (the SDK only) unless the config names Maestro; iOS through AXe.
    const req = MobileRequest.parse({
      platform: a.platform,
      appId: a.id,
      scenario: 'device tests',
      adapter: a.adapter ?? (a.platform === 'android' ? 'adb' : 'axe'),
      device: a.device ? (isDeviceId(a.device) ? { id: a.device } : { name: a.device }) : {},
      launch: { reset: false },
      ...(build ? { build } : {}),
      ...(a.permissions ? { launch: { reset: false, permissions: a.permissions } } : {}),
    });
    const dev = await ensureDevice(req, log);
    if (build) {
      log(`installing ${path.relative(c.root, build)} on ${dev.name}`);
      if (dev.platform === 'android') await android.install(dev.deviceId, build);
      else await ios.install(dev.deviceId, build);
    }
    return { dev, req, build };
  })());
}

async function runOne(
  t: TestCase,
  c: ResolvedConfig,
  o: Parameters<DeviceRunner['runOne']>[2],
  attempt: number,
): Promise<TestResult> {
  setExpectTimeout(c.expectTimeout);
  const out = path.join(c.outputDir, t.id) + (attempt > 1 ? `-retry${attempt - 1}` : '');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const t0 = Date.now(),
    lines: string[] = [],
    steps: StepLog[] = [];
  const log = (m: string) => {
    lines.push(`${new Date().toISOString()} ${m}`);
  };
  const controller = new AbortController();
  o.signal?.addEventListener('abort', () => controller.abort(), { once: true });
  const cache = new StepCache(c.cacheDir, o.cache ?? c.cache, !!o.strictCache);
  let surface: Surface | null = null,
    agent: MobileAgent | null = null,
    screen: MobileScreen | null = null,
    where = c.app?.id ?? '';
  let status: Status = 'passed',
    error: unknown,
    timer: NodeJS.Timeout | undefined;
  const timeout = t.options.timeout ?? c.timeout,
    deadline = t0 + timeout;
  let work: Promise<unknown> | undefined;
  try {
    const { dev, req, build } = await prepare(c, log);
    where = `${c.app!.id} on ${dev.name}`;
    surface = createSurface(req, dev);
    await surface.ready();
    log(`connected to ${dev.name} (${Date.now() - t0} ms)`);
    const session: DeviceSession = {
      surface: () => surface!,
      dev,
      appId: req.appId,
      ...(build ? { build } : {}),
      ...(c.app?.permissions ? { permissions: c.app.permissions } : {}),
      log,
    };
    agent = new MobileAgent({
      session,
      cache,
      testId: t.id,
      out,
      params: t.options.params ?? {},
      log: steps,
      signal: controller.signal,
      deadline,
      capUsd: t.options.maxCostUsd ?? c.maxCostUsd ?? 0.5,
      maxModelCalls: t.options.maxModelCalls ?? c.maxModelCalls ?? 60,
      assertWaitMs: c.expectTimeout,
    });
    screen = new MobileScreen({
      surface: () => surface!,
      actionTimeout: c.actionTimeout,
      log,
      isSecret: (s) => !!accountOf(s),
    });
    let uniq = 0;
    const ctx: MobileTestContext = {
      app: new MobileApp(session),
      device: new MobileDevice(session),
      screen,
      agent,
      expect,
      platform: dev.platform,
      params: t.options.params ?? {},
      credential: (name) => credentialFor(name),
      unique: (prefix = 'u') => `${prefix}-${token}${uniq++ ? '-' + uniq : ''}`,
      step: async (name, fn) => {
        const s0 = Date.now();
        try {
          const v = await fn();
          steps.push({ kind: 'step', text: name, status: 'passed', ms: Date.now() - s0 });
          return v;
        } catch (e) {
          steps.push({
            kind: 'step',
            text: name,
            status: 'failed',
            reason: String(e).split('\n')[0],
            ms: Date.now() - s0,
          });
          throw e;
        }
      },
    };
    const body = async () => {
      // A plain-words test: the engine opens the app fresh and works through the whole test, warm after its first pass.
      if (t.scenario !== undefined) return agent!.scenario(t.scenario);
      return (t.fn as unknown as (x: MobileTestContext) => Promise<void> | void)(ctx);
    };
    work = runWithChecks(() => cache.confirm(), body);
    await Promise.race([
      work,
      new Promise((_, no) => {
        timer = setTimeout(
          () => no(Object.assign(Error(`Test timed out after ${timeout} ms`), { timedOut: true })),
          timeout,
        );
      }),
      new Promise((_, no) =>
        controller.signal.addEventListener(
          'abort',
          () => no(Object.assign(Error('Interrupted'), { interrupted: true })),
          { once: true },
        ),
      ),
    ]);
  } catch (e) {
    error = e;
    status = (e as { interrupted?: boolean }).interrupted
      ? 'interrupted'
      : (e as { timedOut?: boolean }).timedOut
        ? 'timedOut'
        : 'failed';
  } finally {
    clearTimeout(timer);
  }
  // Timed out or interrupted: the step in flight is stopped (it ends after its current action) and waited for a little,
  // so it does not drive the device under the next test and its model calls are counted.
  if (work && (status === 'timedOut' || status === 'interrupted')) {
    controller.abort();
    await Promise.race([
      work.catch(() => undefined),
      new Promise((r) => setTimeout(r, 30_000).unref()),
    ]);
  }
  const cls: { code?: string; exit: ExitClass } =
    status === 'passed'
      ? { exit: 0 }
      : status === 'interrupted'
        ? { code: 'INTERRUPTED', exit: 130 }
        : status === 'timedOut'
          ? { code: 'TEST_TIMEOUT', exit: 1 }
          : /no device|did not come up|no simulator|emulator|adb: |offline|unauthorized|Device tests need/i.test(
                String(error),
              ) && !steps.length
            ? { code: 'DEVICE_UNAVAILABLE', exit: 3 }
            : classify(error);
  let atFailure = '';
  if (status !== 'passed' && surface) {
    await surface
      .screenshot()
      .then((s) => writeFileSync(path.join(out, 'failure.png'), Buffer.from(s.bytes)))
      .catch(() => undefined);
    atFailure = (await screen?.describe().catch(() => '')) ?? '';
  }
  const cacheWritten = await cache.settle(status === 'passed');
  await surface?.close().catch(() => undefined);
  const result: TestResult = {
    id: t.id,
    title: t.title,
    file: t.file,
    status,
    ...(cls.code ? { code: cls.code } : {}),
    ...(error ? { error: String((error as Error)?.message ?? error) } : {}),
    exit: cls.exit,
    attempts: attempt,
    ms: Date.now() - t0,
    steps,
    usage: agent?.usage() ?? { calls: 0, costUsd: 0 },
    out,
    cacheWritten,
  };
  writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
  writeFileSync(
    path.join(out, 'trace.md'),
    traceMarkdown(result, {
      url: where,
      snapshot: atFailure,
      ...((error as Error)?.stack ? { stack: (error as Error).stack } : {}),
    }),
  );
  writeFileSync(path.join(out, 'run.log'), lines.join('\n') + '\n');
  return result;
}

export const runner: DeviceRunner = {
  runOne,
  async close() {
    ready = null;
  },
};
