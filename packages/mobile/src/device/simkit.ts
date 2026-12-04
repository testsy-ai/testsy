// qa-simkit (tools/ios-simkit/simkit.m): what a booted iOS Simulator can do that simctl, AXe and XCTest do not
// offer — an accessibility press (VoiceOver's "activate") on the element at a point, the system memory warning, and
// the hardware volume buttons. Built on first use with clang into ~/.qa-runner/simkit (rebuilt when the source is newer).
//
// press: once pulled down, Notification Center is UI-locked and SpringBoard drops a synthesized touch on a notification
// card (5 touch methods, iOS 18.3 and 27, Face ID and Touch ID); an accessibility press on the same card opens the app
// with the notification's default action — Device Hub's own click goes this way (probe 2026-10-27, SpringBoard log:
// UINotificationResponseAction sent; the app showed "Opened from notification").
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../util/exec.js';

const SRC = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'tools',
  'ios-simkit',
  'simkit.m',
);
const BIN = path.join(
  process.env.QA_SIMKIT_ROOT ?? path.join(homedir(), '.qa-runner', 'simkit'),
  'qa-simkit',
);
let built: Promise<string> | undefined;

async function ensure(): Promise<string> {
  built ??= (async () => {
    if (existsSync(BIN) && (!existsSync(SRC) || statSync(BIN).mtimeMs >= statSync(SRC).mtimeMs))
      return BIN;
    mkdirSync(path.dirname(BIN), { recursive: true });
    const r = await run(
      'clang',
      [
        '-fobjc-arc',
        '-O2',
        '-w',
        '-framework',
        'Foundation',
        '-framework',
        'CoreGraphics',
        SRC,
        '-o',
        BIN,
      ],
      { timeoutMs: 120_000 },
    );
    if (r.code !== 0)
      throw new Error(`qa-simkit build failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    return BIN;
  })();
  try {
    return await built;
  } catch (e) {
    built = undefined;
    throw e;
  }
}

export type SimkitAnswer = { ok: boolean; label?: string; actions?: string[]; error?: string };

/** Parses qa-simkit's one JSON line (the last line of its output). */
export function parseSimkit(stdout: string, stderr = ''): SimkitAnswer {
  const line = stdout.trim().split('\n').pop() ?? '';
  try {
    const j = JSON.parse(line) as SimkitAnswer;
    return { ...j, ok: j.ok === true };
  } catch {
    return { ok: false, error: (stderr || stdout).trim().slice(0, 200) || 'no answer' };
  }
}

async function simkit(args: string[]): Promise<SimkitAnswer> {
  const bin = await ensure();
  const r = await run(bin, args, { timeoutMs: 30_000 });
  return parseSimkit(r.stdout, r.stderr);
}

/** Presses the element at point p (points, as AXe's frames) through accessibility: the nearest ancestor that takes a press. */
export const axPress = (udid: string, p: { x: number; y: number }) =>
  simkit(['press', udid, String(p.x), String(p.y)]);
/** The system memory warning to the apps (Simulator ▸ Debug ▸ Simulate Memory Warning). */
export const memoryWarning = (udid: string) => simkit(['memory-warning', udid]);
/** A hardware volume button press. */
export const volumeButton = (udid: string, which: 'volume-up' | 'volume-down') =>
  simkit(['button', udid, which]);
