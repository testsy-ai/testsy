// Running the tools the engine drives (adb, xcrun, maestro, ffmpeg): to completion, as a stream, or found on PATH. No shell.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import path from 'node:path';

export type ExecResult = { stdout: string; stderr: string; code: number; ms: number };

/** Run a command to completion. Never throws on a non-zero exit; the caller decides. */
export function run(
  cmd: string,
  args: string[],
  opts: {
    timeoutMs?: number;
    input?: string;
    maxBuffer?: number;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      {
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
        encoding: 'utf8',
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
            ? Number((error as { code?: unknown }).code)
            : error
              ? 1
              : 0;
        resolve({
          stdout: String(stdout),
          stderr: String(stderr) + (error && code === 1 && !stderr ? `\n${error.message}` : ''),
          code,
          ms: Date.now() - started,
        });
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

/** Run a command and return a buffer (binary stdout, e.g. screenshots). */
export function runBinary(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<{ bytes: Buffer; code: number; stderr: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 60_000);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        bytes: Buffer.concat(out),
        code: code ?? 1,
        stderr: Buffer.concat(err).toString('utf8'),
        ms: Date.now() - started,
      });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ bytes: Buffer.alloc(0), code: 127, stderr: e.message, ms: Date.now() - started });
    });
  });
}

/** Start a long-running process (video recording, log stream). */
export function start(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): ChildProcess {
  return spawn(cmd, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
  });
}

export function stopGracefully(child: ChildProcess, graceMs = 3000): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const t = setTimeout(() => child.kill('SIGKILL'), graceMs);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
    child.kill('SIGINT');
  });
}

/**
 * Where a command is on PATH, or null. A search in Node rather than `sh -c command -v`, so it works where there is no
 * POSIX shell (Windows: each PATHEXT extension is tried, `adb` finds `adb.exe`).
 */
export async function which(
  cmd: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): Promise<string | null> {
  const win = platform === 'win32';
  const sep = win ? ';' : ':';
  const exts = win
    ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : [''];
  for (const dir of (env.PATH ?? env.Path ?? '').split(sep).filter(Boolean))
    for (const ext of exts) {
      const file = (win ? path.win32 : path.posix).join(dir, cmd + ext);
      try {
        const st = statSync(file);
        if (!st.isFile()) continue;
        if (!win) accessSync(file, fsConstants.X_OK);
        return file;
      } catch {
        /* not here */
      }
    }
  return null;
}

/** Input options for every ffmpeg read of a screen recording (before its `-i`): take each frame's own time and ignore the
 *  decode times. A simulator recording is H.264 with frame reordering; when the screen is still for seconds right after
 *  the first frame, its decode times start that many seconds below zero, and ffmpeg then times every frame by them: the
 *  whole picture comes out that much early (2026-11-11 j_mwbmcq4o361a72f5fb: 7.4 s — every touch ring drawn 7 s after
 *  its action, the review cut and the captions off by the same). Harmless on recordings without it (Android, re-encodes). */
export const REC_IN = ['-fflags', '+igndts'] as const;
