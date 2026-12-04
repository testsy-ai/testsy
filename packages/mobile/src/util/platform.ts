// Host platform facts shared by the runner and the engine. A runner host is an Apple-silicon Mac (iOS and Android) or a
// Linux server with KVM (Android only: mobile-host-linux.sh). Android paths differ per OS.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const isLinux = (platform: string = process.platform) => platform === 'linux';

/** The Android SDK: $ANDROID_HOME / $ANDROID_SDK_ROOT, else the OS default (macOS: Android Studio's; Linux: ~/android-sdk,
 * where mobile-host-linux.sh installs it; Windows: Android Studio's, %LOCALAPPDATA%\Android\Sdk). */
export function androidHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  home: string = env.HOME ?? os.homedir(),
): string {
  if (env.ANDROID_HOME || env.ANDROID_SDK_ROOT) return (env.ANDROID_HOME || env.ANDROID_SDK_ROOT)!;
  if (platform === 'win32')
    return path.win32.join(
      env.LOCALAPPDATA ?? path.win32.join(env.USERPROFILE ?? home, 'AppData', 'Local'),
      'Android',
      'Sdk',
    );
  return isLinux(platform)
    ? path.join(home, 'android-sdk')
    : path.join(home, 'Library', 'Android', 'sdk');
}

/** The emulator system-image ABI that runs natively on this CPU (x86_64 under KVM on Intel/AMD, arm64-v8a on Apple silicon). */
export function hostAbi(arch: string = process.arch): 'x86_64' | 'arm64-v8a' {
  return arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
}

/** A runtime profile's image id with its {abi} placeholder filled for this host. */
export const imageFor = (image: string, arch: string = process.arch) =>
  image.replaceAll('{abi}', hostAbi(arch));

/** Linux: an emulator runs in its own systemd scope capped at its share of the server's memory ((RAM - 4 GB) / slots, at
 * least 10 GB), so an emulator whose memory runs away (emulator 37.2 leaks render threads each time a guest process that
 * drew is killed, 2026-10-27) is the one stopped by the kernel — with a clear end to its own job — not another slot's.
 * Elsewhere, or without a systemd user manager: the command as it is. */
export function emulatorCommand(cmd: string, args: string[]): [string, string[]] {
  if (!isLinux() || !scopeAvailable()) return [cmd, args];
  return [
    'systemd-run',
    ['--user', '--scope', '--quiet', '-p', `MemoryMax=${emulatorMemCapGb()}G`, '--', cmd, ...args],
  ];
}
let scopeOk: boolean | undefined;
function scopeAvailable(): boolean {
  if (scopeOk === undefined) {
    try {
      scopeOk =
        spawnSync('systemd-run', ['--user', '--scope', '--quiet', 'true'], {
          timeout: 10_000,
          stdio: 'ignore',
        }).status === 0;
    } catch {
      scopeOk = false;
    }
  }
  return scopeOk;
}
export function emulatorMemCapGb(
  totalBytes: number = os.totalmem(),
  slots: number = slotCount(),
): number {
  return Math.max(10, Math.floor((totalBytes / 1024 ** 3 - 4) / Math.max(1, slots)));
}
function slotCount(): number {
  try {
    return Number(readFileSync(path.join(os.homedir(), '.qa-runner', 'slots'), 'utf8').trim()) || 1;
  } catch {
    return 1;
  }
}
