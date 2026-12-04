// One slot at a time for an emulator's heaviest moments on a host: starting it, saving or restoring a snapshot,
// installing the build. On bench-mark (4 cores, 2 slots, 2026-10-16) every emulator that dropped off adb after a restore
// did so while the other slot was restoring or saving within ~10 s, with the CPU already saturated.
// The lock is a directory (mkdir is atomic) with the holder's pid; a holder that is gone, or older than 3 minutes, is
// taken over. A waiter goes ahead anyway after 2 minutes: the lock spreads the load, it never stops a run. Re-entrant
// within one process (a start that takes the clean snapshot saves it under the same hold).
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = process.env.QA_EMU_LOCK ?? path.join(os.homedir(), '.qa-runner', 'emu-heavy.lock');
const STALE_MS = 180_000,
  MAX_WAIT_MS = Number(process.env.QA_EMU_LOCK_WAIT_MS ?? 120_000);
let depth = 0;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};
type Owner = { pid: number; at: number; what: string };
function owner(): Owner | null {
  try {
    return JSON.parse(readFileSync(path.join(DIR, 'owner'), 'utf8')) as Owner;
  } catch {
    return null;
  }
}

/** Whether a lock held this way is abandoned (pure): its process is gone, or it was taken more than 3 minutes ago. */
export function lockAbandoned(
  o: Owner | null,
  dirAgeMs: number,
  now: number,
  isAlive: (pid: number) => boolean,
): boolean {
  if (!o) return dirAgeMs > 10_000; // the holder writes its owner file right after mkdir
  return !isAlive(o.pid) || now - o.at > STALE_MS;
}

function take(what: string): 'taken' | 'busy' | 'unavailable' {
  try {
    mkdirSync(path.dirname(DIR), { recursive: true });
    mkdirSync(DIR);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return 'unavailable';
    let age = 0;
    try {
      age = Date.now() - statSync(DIR).mtimeMs;
    } catch {
      return 'busy';
    }
    if (!lockAbandoned(owner(), age, Date.now(), alive)) return 'busy';
    rmSync(DIR, { recursive: true, force: true });
    try {
      mkdirSync(DIR);
    } catch {
      return 'busy';
    }
  }
  writeFileSync(
    path.join(DIR, 'owner'),
    JSON.stringify({ pid: process.pid, at: Date.now(), what }),
  );
  return 'taken';
}
function release(): void {
  if (owner()?.pid === process.pid) rmSync(DIR, { recursive: true, force: true });
}

/** Run fn while holding the host's emulator lock (waiting for the other slot's heavy work first, at most 2 minutes). */
export async function heavy<T>(
  what: string,
  fn: () => Promise<T>,
  log: (m: string) => void = () => undefined,
): Promise<T> {
  if (depth > 0) {
    depth++;
    try {
      return await fn();
    } finally {
      depth--;
    }
  }
  const t = Date.now();
  let state = take(what),
    other = '';
  while (state === 'busy' && Date.now() - t < MAX_WAIT_MS) {
    other = owner()?.what ?? other;
    await new Promise((r) => setTimeout(r, 250));
    state = take(what);
  }
  const waited = Date.now() - t;
  if (waited >= 1000)
    log(
      `pool: waited ${(waited / 1000).toFixed(1)} s for the other slot's emulator (${other || 'busy'})${state === 'taken' ? '' : '; going ahead'} before: ${what}`,
    );
  depth++;
  try {
    return await fn();
  } finally {
    depth--;
    if (state === 'taken') release();
  }
}
