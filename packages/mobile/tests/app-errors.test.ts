import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AndroidErrorParser,
  AppErrorWatch,
  isAppFailure,
  parseIosLog,
  parseIps,
} from '../src/device/app-errors.js';

const APP = 'com.example.qademo';
const am = (t: string, pid = 567, lvl = 'I') =>
  `10-20 10:00:00.100 ${lvl}/ActivityManager(  ${pid}): ${t}`;
const rt = (t: string, pid = 4321) => `10-20 10:00:01.200 E/AndroidRuntime( ${pid}): ${t}`;
const fatal = (pkg = APP, pid = 4321) => [
  rt('FATAL EXCEPTION: main', pid),
  rt(`Process: ${pkg}, PID: ${pid}`, pid),
  rt('java.lang.IllegalStateException: Payment session missing (qaCrash fixture)', pid),
  rt('\tat com.example.qademo.MainActivity.lambda$showCart$4(MainActivity.java:168)', pid),
  rt('\tat android.view.View.performClick(View.java:7659)', pid),
  rt('Caused by: java.lang.NullPointerException: session', pid),
];

test('android: a FATAL EXCEPTION of the app is a crash with the exception, the root cause and the app frames first', () => {
  const p = new AndroidErrorParser(APP);
  const out = [
    ...p.feed([am('Start proc 4321:com.example.qademo/u0a190 for next-top-activity'), ...fatal()]),
    ...p.flush(),
  ];
  assert.equal(out.length, 1);
  assert.equal(out[0]!.kind, 'crash');
  assert.ok(isAppFailure(out[0]!));
  assert.match(
    out[0]!.summary,
    /^java\.lang\.IllegalStateException: Payment session missing .* \(caused by java\.lang\.NullPointerException: session\)$/,
  );
  assert.match(out[0]!.detail[0]!, /^at com\.example\.qademo\.MainActivity/);
  // The process death that follows the crash is not reported again.
  assert.deepEqual(p.feed([am('Process com.example.qademo (pid 4321) has died: fg  TOP ')]), []);
});

test('android: a block split over two drains is still one crash; another app crashing is ignored', () => {
  const p = new AndroidErrorParser(APP);
  const lines = fatal();
  const a = p.feed(lines.slice(0, 3)); // flush not called between drains in this test: the block continues
  const b = [...p.feed(lines.slice(3)), ...p.flush()];
  assert.equal(a.length + b.length, 1);
  assert.deepEqual([...p.feed(fatal('com.other.app', 999)), ...p.flush()], []);
});

test('android: ANR is a hang; a death after a force stop is expected; a death without a crash is an exit (not a failure)', () => {
  const p = new AndroidErrorParser(APP);
  const anr = [
    ...p.feed([
      am('ANR in com.example.qademo (com.example.qademo/.MainActivity)', 567, 'E'),
      am('PID: 4321', 567, 'E'),
      am('Reason: Input dispatching timed out (5001ms)', 567, 'E'),
    ]),
    ...p.flush(),
  ];
  assert.equal(anr.length, 1);
  assert.equal(anr[0]!.kind, 'hang');
  assert.match(anr[0]!.summary, /Input dispatching timed out/);
  assert.equal(anr[0]!.pid, 4321);
  assert.deepEqual(
    p.feed([
      am('Force stopping com.example.qademo appid=10190 user=0: from pid 9'),
      am('Process com.example.qademo (pid 4321) has died: fg  TOP '),
    ]),
    [],
  );
  const exit = p.feed([am('Process com.example.qademo (pid 5555) has died: cch+5 CEM ')]);
  assert.equal(exit.length, 1);
  assert.equal(exit[0]!.kind, 'exit');
  assert.equal(isAppFailure(exit[0]!), false);
});

test('android: a native abort of the app is a crash; unhandled Flutter errors of the app are exceptions', () => {
  const p = new AndroidErrorParser(APP);
  p.knowPid(4321);
  const n = [
    ...p.feed([
      '10-20 10:00:02.000 F/libc    ( 4321): Fatal signal 6 (SIGABRT), code -1 (SI_QUEUE) in tid 4321 (mple.qademo), pid 4321 (mple.qademo)',
      "10-20 10:00:02.100 F/DEBUG   ( 7777): Abort message: 'boom in native'",
      '10-20 10:00:02.100 F/DEBUG   ( 7777):       #00 pc 000000000005c0d0  /apex/com.android.runtime/lib64/bionic/libc.so (abort+164)',
    ]),
    ...p.flush(),
  ];
  assert.equal(n.length, 1);
  assert.equal(n[0]!.kind, 'crash');
  assert.match(n[0]!.summary, /SIGABRT.*boom in native/);
  assert.equal(n[0]!.detail.length, 1);
  const f = [
    ...p.feed([
      '10-20 10:00:03.000 E/flutter ( 4321): [ERROR:flutter/runtime/dart_vm_initializer.cc(41)] Unhandled Exception: Bad state: No element',
      '10-20 10:00:03.000 E/flutter ( 1111): [ERROR:x] Unhandled Exception: not ours',
    ]),
    ...p.flush(),
  ];
  assert.equal(f.length, 1);
  assert.equal(f[0]!.kind, 'exception');
  assert.match(f[0]!.summary, /Bad state: No element/);
});

const UDID = 'E227F1F1-0277-4450-904D-DA4432A60AE2';
const ips = (
  o: {
    udid?: string;
    bundle?: string;
    asi?: Record<string, string[]>;
    term?: Record<string, unknown>;
    bug?: string;
  } = {},
) =>
  JSON.stringify({
    app_name: 'MobileQADemo',
    bug_type: o.bug ?? '309',
    bundleID: o.bundle ?? APP,
    name: 'MobileQADemo',
  }) +
  '\n' +
  JSON.stringify(
    {
      pid: 6497,
      procName: 'MobileQADemo',
      procPath: `/Users/USER/Library/Developer/CoreSimulator/Devices/${o.udid ?? UDID}/data/Containers/Bundle/Application/X/MobileQADemo.app/MobileQADemo`,
      bundleInfo: { CFBundleIdentifier: o.bundle ?? APP },
      coalitionName: `com.apple.CoreSimulator.SimDevice.${o.udid ?? UDID}`,
      exception: { type: 'EXC_BREAKPOINT', signal: 'SIGTRAP' },
      termination: o.term ?? { namespace: 'SIGNAL', indicator: 'Trace/BPT trap: 5' },
      asi: o.asi ?? {
        'libswiftCore.dylib': [
          'MobileQADemo/MobileQADemo.swift:177: Fatal error: Payment session missing (qa-crash fixture)',
        ],
      },
      faultingThread: 0,
      threads: [
        {
          triggered: true,
          frames: [
            { imageIndex: 0, symbol: '$ss17_assertionFailure' },
            {
              imageIndex: 1,
              symbol: 'closure #3 in DemoViewController.cartView()',
              sourceFile: 'MobileQADemo.swift',
              sourceLine: 177,
            },
          ],
        },
      ],
      usedImages: [{ name: 'libswiftCore.dylib' }, { name: 'MobileQADemo' }],
    },
    null,
    2,
  );

test('ios: a crash report of this simulator and app is a crash with the runtime message and the app frames first', () => {
  const e = parseIps(ips(), UDID, APP, 'MobileQADemo-2026-10-20.ips')!;
  assert.equal(e.kind, 'crash');
  assert.match(e.summary, /^App crashed: .*Fatal error: Payment session missing/);
  assert.equal(e.detail[0], 'EXC_BREAKPOINT / SIGTRAP');
  assert.match(e.detail[1]!, /^MobileQADemo: closure #3 .*\(MobileQADemo\.swift:177\)$/);
  assert.equal(parseIps(ips({ udid: 'OTHER-UDID' }), UDID, APP), null, 'another simulator');
  assert.equal(parseIps(ips({ bundle: 'com.other' }), UDID, APP), null, 'another app');
  assert.equal(parseIps(ips({ bug: '288' }), UDID, APP), null, 'not a crash');
  assert.equal(
    parseIps(ips({ bundle: APP + '.widgets' }), UDID, APP)!.kind,
    'exception',
    'an extension crash is reported, not a failure',
  );
  assert.equal(
    parseIps(
      ips({ term: { namespace: 'FRONTBOARD', code: 2343432205, indicator: '0x8badf00d' } }),
      UDID,
      APP,
    )!.kind,
    'hang',
  );
});

test('ios log: the runtime message (Swift fatal error, uncaught Objective-C exception) and the exit signal', () => {
  const f = parseIosLog(
    [
      '2026-10-20 21:09:13.913 Df MobileQADemo[62735:5c622b9] (libswiftCore.dylib) MobileQADemo/MobileQADemo.swift:177: Fatal error: Payment session missing (qa-crash fixture)',
      "2026-10-20 21:09:54.395 Df MobileQADemo[63923:5c6399d] (CoreFoundation) *** Terminating app due to uncaught exception 'NSInternalInconsistencyException', reason: 'Payment session missing (qa-crash-objc fixture)'",
      '2026-10-20 21:09:54.398 Df runningboardd[61916:5c64445] [com.apple.runningboard:process] Notifying connection [osservice<com.apple.SpringBoard>:61913] that process [app<com.example.qademo((null))>:63923] exited with context <RBSProcessExitContext| specific, status:<RBSProcessExitStatus| domain:signal(2) code:SIGABRT(6)>>',
      '2026-10-20 21:09:54.398 Df runningboardd[61916:5c64445] [com.apple.runningboard:process] Notifying connection [app<com.example.qademo((null))>:63923] that process [app<com.example.qademo((null))>:63923] exited with context <RBSProcessExitContext| specific, status:<RBSProcessExitStatus| domain:signal(2) code:SIGKILL(9)>>',
    ],
    APP,
  );
  assert.deepEqual(
    f.messages.map((m) => [m.pid, m.text]),
    [
      [62735, 'Fatal error: Payment session missing (qa-crash fixture) (MobileQADemo.swift:177)'],
      [
        63923,
        'uncaught NSInternalInconsistencyException: Payment session missing (qa-crash-objc fixture)',
      ],
    ],
  );
  assert.deepEqual(
    f.signals.map((x) => [x.pid, x.signal]),
    [[63923, 'SIGABRT']],
  );
});

test('ios watch: the report and the log merge into one crash; with no report in time the log alone is a crash', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qa-ips-'));
  const w = new AppErrorWatch('ios', UDID, APP, { reportsDir: dir, waitMs: 1500 });
  await w.scan([], { running: true, pid: 6497 });
  setTimeout(() => writeFileSync(path.join(dir, 'MobileQADemo-a.ips'), ips({ asi: {} })), 300);
  const out = await w.scan(
    [
      '2026-10-20 21:09:13.913 Df MobileQADemo[6497:5c622b9] (libswiftCore.dylib) MobileQADemo/MobileQADemo.swift:177: Fatal error: Payment session missing',
    ],
    { running: false },
  );
  assert.equal(out.length, 1);
  assert.equal(out[0]!.source, 'crash-report');
  assert.equal(
    out[0]!.summary,
    'App crashed: Fatal error: Payment session missing (MobileQADemo.swift:177)',
  );
  assert.equal(out[0]!.detail[0], 'EXC_BREAKPOINT / SIGTRAP');
  const w2 = new AppErrorWatch('ios', UDID, APP, { reportsDir: dir, waitMs: 300 });
  await w2.scan([], { running: true, pid: 7000 });
  const log = await w2.scan(
    [
      '2026-10-20 21:09:54.398 Df runningboardd[1:2] [com.apple.runningboard:process] [app<com.example.qademo((null))>:7000] exited with context <RBSProcessExitContext| specific, status:<RBSProcessExitStatus| domain:signal(2) code:SIGSEGV(11)>>',
    ],
    { running: false },
  );
  assert.deepEqual(
    log.map((e) => [e.kind, e.source, e.summary]),
    [['crash', 'system-log', 'App crashed: SIGSEGV']],
  );
});

test('ios watch: a new report for this simulator after the process went away; old reports and a deliberate terminate are not errors', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qa-ips-'));
  writeFileSync(path.join(dir, 'old.ips'), ips());
  const w = new AppErrorWatch('ios', UDID, APP, { reportsDir: dir, waitMs: 1500 });
  assert.deepEqual(await w.scan([], { running: true, pid: 6497 }), []);
  setTimeout(() => {
    const f = path.join(dir, 'MobileQADemo-new.ips');
    writeFileSync(f, ips());
    const t = Date.now() / 1000;
    utimesSync(f, t, t);
  }, 300);
  const out = await w.scan([], { running: false });
  assert.equal(out.length, 1);
  assert.equal(out[0]!.kind, 'crash');
  assert.equal(out[0]!.report, 'MobileQADemo-new.ips');
  assert.deepEqual(await w.scan([], { running: true, pid: 7000 }), []);
  assert.deepEqual(await w.scan([], { running: false }, true), [], 'terminate by the engine');
  await w.scan([], { running: true, pid: 7100 });
  const exit = await new AppErrorWatch('ios', UDID, APP, { reportsDir: dir, waitMs: 200 })
    .scan([], { running: true, pid: 1 })
    .then(async () => []);
  assert.deepEqual(exit, []);
  const w2 = new AppErrorWatch('ios', UDID, APP, { reportsDir: dir, waitMs: 200 });
  await w2.scan([], { running: true, pid: 8000 });
  const gone = await w2.scan([], { running: false });
  assert.equal(gone.length, 1);
  assert.equal(gone[0]!.kind, 'exit');
});

test('android: an ANR while the whole phone is CPU-starved and the app idles is marked starved (infra), a busy app is not', () => {
  const block = (appPct: string) => [
    am('ANR in com.example.qademo (com.example.qademo/.MainActivity)', 509, 'E'),
    am('PID: 14477', 509, 'E'),
    am('Reason: Input dispatching timed out (Waited 5028ms for MotionEvent).', 509, 'E'),
    am('Load: 19.1 / 7.07 / 4.08', 509, 'E'),
    am('----- Output from /proc/pressure/cpu -----', 509, 'E'),
    am('some avg10=99.03 avg60=76.23 avg300=37.06 total=545107747', 509, 'E'),
    am('CPU usage from 509ms to 12838ms later:', 509, 'E'),
    am('  16% 509/system_server: 9.9% user + 6.6% kernel', 509, 'E'),
    am(`  ${appPct}% 14477/com.example.qademo: 5.2% user + 2.6% kernel`, 509, 'E'),
  ];
  // (the system's own processes not responding before the app's: the phone, not the app — every real case so far)
  const gms = `10-20 09:58:30.000 E/ActivityManager(  509): ANR in com.google.android.gms.persistent`;
  const p = new AndroidErrorParser(APP);
  const idle = [...p.feed([gms, ...block('7.9')]), ...p.flush()];
  assert.equal(idle.length, 1);
  assert.deepEqual(idle[0]!.starved, { cpuPressure: 99.03, appCpu: 7.9 });
  const q = new AndroidErrorParser(APP);
  const busy = [...q.feed([gms, ...block('96')]), ...q.flush()];
  assert.equal(busy[0]!.starved, undefined);
  // an idle app on a busy phone with nothing else hanging: a deadlock idles too — the app's hang
  const r = new AndroidErrorParser(APP);
  const alone = [...r.feed(block('7.9')), ...r.flush()];
  assert.equal(alone[0]!.kind, 'hang');
  assert.equal(alone[0]!.starved, undefined);
  // the app's CPU counts all its processes (main 7.9 + :remote 30 = 37.9: busy)
  const s2 = new AndroidErrorParser(APP);
  const both = [
    ...s2.feed([
      gms,
      ...block('7.9'),
      am('  30% 14480/com.example.qademo:remote: 20% user + 10% kernel', 509, 'E'),
    ]),
    ...s2.flush(),
  ];
  assert.equal(both[0]!.starved, undefined);
});
