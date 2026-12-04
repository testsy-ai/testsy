/**
 * `testsy-mobile doctor`: what this computer has for mobile tests. Android (any OS: Windows, macOS, Linux) needs adb
 * and a device or emulator; iOS needs a Mac with Xcode. Reports; never installs. Exit code 1 when neither is ready.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { run, which } from './util/exec.js';
import { androidHome } from './util/platform.js';

type Row = { tool: string; status: 'ok' | 'missing' | 'error'; detail: string; need: string };
const rows: Row[] = [];
const exe = (p: string) => (process.platform === 'win32' ? p + '.exe' : p);
const first = (o: string) => o.trim().split('\n')[0] ?? '';

async function probe(
  tool: string,
  need: string,
  cmd: string,
  args: string[],
  pick: (out: string) => string = first,
) {
  const found = path.isAbsolute(cmd) ? (existsSync(cmd) ? cmd : null) : await which(cmd);
  if (!found) {
    rows.push({ tool, need, status: 'missing', detail: `${path.basename(cmd)} not found` });
    return;
  }
  const r = await run(found, args, { timeoutMs: 60_000 });
  rows.push({
    tool,
    need,
    status: r.code === 0 ? 'ok' : 'error',
    detail: r.code === 0 ? pick(r.stdout + r.stderr) : first(r.stderr || r.stdout),
  });
}

const sdk = androidHome();
await probe('node', 'required', 'node', ['-v']);
await probe('adb', 'Android', 'adb', ['version']);
await probe('adb devices', 'Android', 'adb', ['devices'], (o) => {
  const d = o
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean);
  return d.length ? d.join('; ') : 'no device or emulator running';
});
await probe(
  'emulator',
  'Android',
  exe(path.join(sdk, 'emulator', 'emulator')),
  ['-list-avds'],
  (o) => {
    const a = o.trim().split('\n').filter(Boolean);
    return a.length
      ? `AVDs: ${a.join(', ')}`
      : 'no AVD: create one in Android Studio (Device Manager)';
  },
);
await probe('maestro', 'Android, optional', 'maestro', ['--version']);
await probe(
  'java',
  'Android, optional (Maestro)',
  'java',
  ['-version'],
  (o) =>
    o
      .split('\n')
      .find((l) => /version/.test(l))
      ?.trim() ?? '',
);
await probe('ffmpeg', 'recommended', 'ffmpeg', ['-version']);
if (process.platform === 'darwin') {
  await probe('xcode', 'iOS', 'xcodebuild', ['-version'], (o) => o.trim().replace(/\n/g, ' '));
  await probe('simctl', 'iOS', 'xcrun', ['simctl', 'list', 'devices', 'booted'], (o) => {
    const booted = o
      .split('\n')
      .filter((l) => /\(Booted\)/.test(l))
      .map((l) => l.trim());
    return booted.length ? `booted: ${booted.join('; ')}` : 'no simulator booted';
  });
  await probe('axe', 'iOS', 'axe', ['--version']);
}

const w = Math.max(...rows.map((r) => r.tool.length));
for (const r of rows)
  console.log(
    `${r.status === 'ok' ? '✓' : r.status === 'missing' ? '✗' : '!'} ${r.tool.padEnd(w)}  ${r.detail}  (${r.need})`,
  );
const ok = (t: string) => rows.find((r) => r.tool === t)?.status === 'ok';
const devices = rows.find((r) => r.tool === 'adb devices');
const avds = rows.find((r) => r.tool === 'emulator');
const android =
  ok('adb') &&
  ((!!devices && ok('adb devices') && !/no device/.test(devices.detail)) ||
    (!!avds && ok('emulator') && /^AVDs:/.test(avds.detail)));
const ios = process.platform === 'darwin' && ok('xcode') && ok('simctl') && ok('axe');
console.log(
  `\nAndroid: ${android ? 'ready' : 'not ready (adb, plus an emulator or a device)'}` +
    (android && !ok('maestro') ? ' — without Maestro, run with --adapter adb' : ''),
);
console.log(
  `iOS: ${process.platform !== 'darwin' ? 'needs a Mac' : ios ? 'ready' : 'not ready (Xcode, a simulator, AXe)'}`,
);
if (!android && !ios) process.exitCode = 1;
