// qa-axed: AXe kept connected to a simulator (ios-axed/Serve.swift, built by axed-build.sh into
// ~/.qa-axed/current). The AXe CLI starts a process, loads the simulator frameworks, finds the simulator and reconnects
// accessibility automation on every call (1–3 s); the daemon does that once per simulator and runs AXe's own commands
// in-process, so its output is the CLI's. AxeSurface sends every AXe call here first and falls back to the CLI when the
// daemon is not installed, cannot start or dies (QA_AXED=off turns it off).
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExecResult } from '../util/exec.js';

export const AXED_BIN =
  process.env.QA_AXED_BIN ?? path.join(os.homedir(), '.qa-axed', 'current', 'qa-axed');
/** Arguments for the AXe CLI (the daemon's fallback). The CLI's default tap (FBSimulator tapAt, an instant down/up)
 *  opened nothing — 0 of 5 on a Settings row and on a QA Lab RN row, where the daemon's same tap and the CLI's physical
 *  touch opened 5 of 5 — so a CLI tap is a physical touch. */
export const cliAxeArgs = (args: string[]) =>
  args[0] === 'tap' && !args.includes('--tap-style') ? [...args, '--tap-style', 'physical'] : args;
export const axedOn = () => process.env.QA_AXED !== 'off' && existsSync(AXED_BIN);
/** Long-running or streaming commands stay on the CLI. */
const CLI_ONLY = new Set(['record-video', 'stream-video', 'init', 'list-simulators', '--version']);

type Pending = { resolve: (r: ExecResult) => void; timer: NodeJS.Timeout; started: number };

class Axed {
  private child: ChildProcess;
  private buf = '';
  private nextId = 1;
  private pending = new Map<number, Pending>();
  dead = false;
  readonly ready: Promise<boolean>;
  constructor(readonly udid: string) {
    // The daemon keeps its touch mapping for its default 15 s. In portrait that mapping is a straight pass-through, so
    // a stale copy can't misplace taps; an A/B on iOS Settings (15 s, 15 s + 0.9 s wait, 3 s) gave the same result
    // (0 repeat taps, the same one row opening nothing), while 3 s made every tap ~0.85 s instead of ~0.25 s.
    // QA_AXED_MAPPING_TTL_MS still passes through for experiments.
    this.child = spawn(AXED_BIN, ['serve', '--udid', udid], { stdio: ['pipe', 'pipe', 'pipe'] });
    let markReady: (ok: boolean) => void = () => undefined;
    this.ready = new Promise((res) => {
      markReady = res;
    });
    const startTimer = setTimeout(() => {
      markReady(false);
      this.kill('did not start in 30 s');
    }, 30_000); // keeps the engine waiting while it starts
    this.child.stdout!.setEncoding('utf8');
    this.child.stdout!.on('data', (d: string) => {
      this.buf += d;
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg: { ready?: boolean; id?: number; code?: number; stdout?: string; stderr?: string };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.ready) {
          clearTimeout(startTimer);
          markReady(true);
          continue;
        }
        const p = msg.id === undefined ? undefined : this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id!);
        clearTimeout(p.timer);
        p.resolve({
          code: msg.code ?? 1,
          stdout: msg.stdout ?? '',
          stderr: msg.stderr ?? '',
          ms: Date.now() - p.started,
        });
      }
    });
    this.child.stderr!.on('data', () => undefined); // the daemon's own logging (each command's stderr comes in its reply)
    this.child.on('exit', () => {
      clearTimeout(startTimer);
      markReady(false);
      this.fail('qa-axed exited');
    });
    this.child.on('error', () => {
      clearTimeout(startTimer);
      markReady(false);
      this.fail('qa-axed could not start');
    });
    // Never keep the engine alive for the daemon: it exits on its own when our end of its stdin closes.
    this.child.unref();
    (this.child.stdout as unknown as { unref?: () => void }).unref?.();
    (this.child.stderr as unknown as { unref?: () => void }).unref?.();
    (this.child.stdin as unknown as { unref?: () => void }).unref?.();
  }
  private fail(why: string) {
    this.dead = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ code: 125, stdout: '', stderr: why, ms: Date.now() - p.started });
      this.pending.delete(id);
    }
  }
  kill(why: string) {
    this.fail(why);
    try {
      this.child.kill('SIGKILL');
    } catch {
      /* gone */
    }
  }
  call(args: string[], timeoutMs: number): Promise<ExecResult> {
    const id = this.nextId++,
      started = Date.now();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({
          code: 124,
          stdout: '',
          stderr: `qa-axed: ${args[0]} timed out after ${timeoutMs} ms`,
          ms: Date.now() - started,
        });
        this.kill('timed out');
      }, timeoutMs);
      this.pending.set(id, { resolve, timer, started });
      this.child.stdin!.write(JSON.stringify({ id, args }) + '\n');
    });
  }
}

const daemons = new Map<string, Axed>();
const offUntil = new Map<string, number>();

/** Run one AXe command through the simulator's daemon; null = use the CLI (no daemon, or it failed before running it). */
export async function axedCall(
  udid: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<ExecResult | null> {
  if (!axedOn() || CLI_ONLY.has(args[0] ?? '') || (offUntil.get(udid) ?? 0) > Date.now())
    return null;
  let d = daemons.get(udid);
  if (!d || d.dead) {
    d = new Axed(udid);
    daemons.set(udid, d);
  }
  if (!(await d.ready)) {
    offUntil.set(udid, Date.now() + 60_000);
    return null;
  }
  const r = await d.call(
    args.filter((a, i) => !(a === '--udid' || args[i - 1] === '--udid')),
    timeoutMs,
  );
  return r.code === 125 ? null : r; // the daemon died under this command: the CLI runs it
}

export function closeAxed(udid: string) {
  const d = daemons.get(udid);
  if (d) {
    d.kill('closed');
    daemons.delete(udid);
  }
}
