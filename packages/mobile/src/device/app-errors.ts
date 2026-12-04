// App crashes, hangs and exceptions of the app under test, read from what the device itself reports (owner, 2026-10-20):
// Android logcat (FATAL EXCEPTION blocks, native "Fatal signal" aborts, "ANR in", unexpected process deaths, unhandled
// Flutter / React Native errors) and, on iOS, the crash reports macOS writes for simulator apps
// (~/Library/Logs/DiagnosticReports/*.ips, matched to this simulator by its UDID in the process path) plus uncaught
// Objective-C exceptions in the unified log. A crash or hang is a defect of the app: the engine tells the controller and
// fails the run. Parsing is pure (tests/app-errors.test.ts); only AppErrorWatch touches the disk.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** crash: the app's process died from an error (uncaught exception, fatal signal). hang: the system reported the app not
 * responding (Android ANR, iOS watchdog). exception: an error the app logged without dying (unhandled Flutter / React
 * Native error, a crash of one of its extensions). exit: the process ended with no crash evidence (killed for memory,
 * exit() called) — told to the controller, never a FAIL by itself. */
export type AppErrorKind = 'crash' | 'hang' | 'exception' | 'exit';
export type AppError = {
  kind: AppErrorKind;
  /** One line: the exception and its message, or the signal and reason. */
  summary: string;
  /** Stack frames / reason lines (≤ 20, the app's own frames first where they can be told apart). */
  detail: string[];
  source: 'logcat' | 'crash-report' | 'system-log' | 'process';
  /** Device log timestamp of the first line (as the device printed it), when there was one. */
  logTime?: string;
  pid?: number;
  /** iOS: the crash report's file name (DiagnosticReports on the runner Mac; an engine internal, not a report file). */
  report?: string;
  /** Set by the engine: the step whose action preceded the error, and when it was detected. */
  step?: string | null;
  at?: string;
  /** Android ANR: the whole phone was starved (CPU pressure over STARVED_CPU_PRESSURE while the app itself used little CPU),
   *  so input stopped reaching the app because of the device, not the app: an infrastructure error, not an app defect. */
  starved?: { cpuPressure: number; appCpu?: number };
};
const STARVED_CPU_PRESSURE = 90,
  STARVED_APP_CPU = 25;
export const isAppFailure = (e: AppError) =>
  e.kind === 'crash' || (e.kind === 'hang' && !e.starved); // a starved phone is infra, not the app
const clip = (s: string, n = 300) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const sameApp = (pkg: string, appId: string) => pkg === appId || pkg.startsWith(appId + ':'); // ":remote" processes

// ── Android ────────────────────────────────────────────────────────────────────────────────────────────────────────
/** logcat -v time: "10-20 10:00:00.123 E/AndroidRuntime( 1234): text". */
const LOGCAT = /^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+)\s+([VDIWEFA])\/([^(]+?)\(\s*(\d+)\):\s?(.*)$/;
type Line = { time: string; level: string; tag: string; pid: number; text: string };
/** A logcat time ("10-27 05:32:57.202") as ms within the year (comparing times of one run). */
const logMs = (t: string) => {
  const m = /(\d+)-(\d+) (\d+):(\d+):(\d+)(?:\.(\d+))?/.exec(t);
  return m ? Date.UTC(2000, +m[1]! - 1, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0)) : NaN;
};
const parseLine = (l: string): Line | null => {
  const m = LOGCAT.exec(l.replace(/\r$/, ''));
  return m
    ? { time: m[1]!, level: m[2]!, tag: m[3]!.trim(), pid: Number(m[4]), text: m[5] ?? '' }
    : null;
};

/** The tags the device log keeps for this (with the engine's lifecycle tags): Java crashes, native aborts, unhandled
 * Flutter and React Native errors. Everything else stays silent. */
export const ANDROID_LOG_FILTER = [
  'ActivityManager:I',
  'ActivityTaskManager:I',
  'AndroidRuntime:E',
  'libc:F',
  'DEBUG:F',
  'flutter:E',
  'ReactNativeJS:E',
  '*:S',
];

/** Reads Android device-log lines as they arrive (drain by drain); keeps the app's pids and multi-line blocks across
 * calls, so a FATAL EXCEPTION split over two drains is still one crash. */
export class AndroidErrorParser {
  private pids = new Set<number>();
  private crashedPids = new Set<number>();
  /** When other processes went not-responding (logcat time, ms): with high CPU pressure, the sign of a starved phone. */
  private otherAnrs: number[] = [];
  private stopping = 0; // force-stop/kill of the app by the engine or the system: the next death is expected
  private block: {
    kind: 'java' | 'native' | 'anr';
    pid: number;
    time: string;
    lines: string[];
    process?: string;
  } | null = null;
  constructor(private readonly appId: string) {}
  knowPid(pid: number | undefined) {
    if (pid && pid > 0) this.pids.add(pid);
  }

  feed(raw: string[], knownPid?: number): AppError[] {
    this.knowPid(knownPid);
    const out: AppError[] = [];
    for (const r of raw) {
      const l = parseLine(r);
      if (!l) continue;
      // Continuation of an open block: same pid and tag family.
      if (this.block && this.continues(l)) {
        this.block.lines.push(l.text);
        if (this.block.kind === 'java') {
          const p = /^Process: ([\w.:]+), PID: (\d+)/.exec(l.text);
          if (p) this.block.process = p[1];
        }
        continue;
      }
      if (this.block) {
        const e = this.close();
        if (e) out.push(e);
      }
      const t = l.text;
      if (l.tag === 'ActivityManager' || l.tag === 'ActivityTaskManager') {
        const start = /^Start proc (\d+):([\w.:]+)\//.exec(t);
        if (start && sameApp(start[2]!, this.appId)) {
          this.pids.add(Number(start[1]));
          this.stopping = 0;
          continue;
        } // earlier stops are spent
        if (
          new RegExp(
            `^(Force stopping ${esc(this.appId)}\\b|Killing \\d+:${esc(this.appId)}\\b)`,
          ).test(t)
        ) {
          this.stopping++;
          continue;
        }
        const anr = /^ANR in ([\w.:]+)/.exec(t);
        if (anr && sameApp(anr[1]!, this.appId)) {
          this.block = { kind: 'anr', pid: l.pid, time: l.time, lines: [t] };
          continue;
        }
        if (anr) {
          this.otherAnrs.push(logMs(l.time));
          continue;
        } // another process not responding (the system's own: gms, the launcher…)
        const died = /^Process ([\w.:]+) \(pid (\d+)\) has died/.exec(t);
        if (died && sameApp(died[1]!, this.appId)) {
          const pid = Number(died[2]);
          if (this.crashedPids.has(pid)) continue; // the crash was already reported
          if (this.stopping > 0) {
            this.stopping--;
            continue;
          }
          out.push({
            kind: 'exit',
            summary: `The app's process (${died[1]}, pid ${pid}) ended without a crash report`,
            detail: [clip(t)],
            source: 'logcat',
            logTime: l.time,
            pid,
          });
        }
        continue;
      }
      if (l.tag === 'AndroidRuntime' && /^FATAL EXCEPTION/.test(t)) {
        this.block = { kind: 'java', pid: l.pid, time: l.time, lines: [t] };
        continue;
      }
      if (l.tag === 'libc' && /^Fatal signal/.test(t) && this.isApp(l.pid, t)) {
        this.block = { kind: 'native', pid: l.pid, time: l.time, lines: [t] };
        continue;
      }
      if ((l.tag === 'flutter' || l.tag === 'ReactNativeJS') && this.pids.has(l.pid)) {
        const unhandled =
          l.tag === 'flutter'
            ? /Unhandled Exception: (.*)/.exec(t)
            : /^((?:\w+)?(?:Error|Exception)\b.*)/.exec(t);
        if (unhandled)
          out.push({
            kind: 'exception',
            summary: clip(
              `${l.tag === 'flutter' ? 'Unhandled Flutter exception' : 'React Native JS error'}: ${unhandled[1]}`,
            ),
            detail: [],
            source: 'logcat',
            logTime: l.time,
            pid: l.pid,
          });
      }
    }
    return out;
  }
  /** Flush a block still open at the end of the run. */
  end(): AppError[] {
    const e = this.block ? this.close() : null;
    return e ? [e] : [];
  }
  /** Call at the end of each drain: a block whose lines all arrived is complete once a drain ends on it (logcat writes a
   * crash in one burst); keeping it open one more drain costs nothing but delays the report, so close it. */
  flush(): AppError[] {
    return this.end();
  }

  private continues(l: Line) {
    const b = this.block!;
    if (b.kind === 'java') return l.tag === 'AndroidRuntime' && l.pid === b.pid;
    if (b.kind === 'native') return l.tag === 'DEBUG' || (l.tag === 'libc' && l.pid === b.pid);
    return (
      (l.tag === 'ActivityManager' || l.tag === 'ActivityTaskManager') &&
      l.pid === b.pid &&
      !/^(ANR in|Start proc|Process \S+ \(pid|Force stopping|Killing )/.test(l.text)
    );
  }
  private isApp(pid: number, text: string) {
    return (
      this.pids.has(pid) ||
      text.includes(this.appId) ||
      new RegExp(`\\(${esc(this.appId.slice(-15))}\\)`).test(text)
    );
  }
  private close(): AppError | null {
    const b = this.block!;
    this.block = null;
    if (b.kind === 'java') {
      if (b.process && !sameApp(b.process, this.appId)) return null; // another app crashed
      if (!b.process && !this.pids.has(b.pid)) return null;
      this.crashedPids.add(b.pid);
      const body = b.lines.filter((x) => !/^(FATAL EXCEPTION|Process: )/.test(x));
      const exc =
        body.find((x) => /^[\w$.]+(Exception|Error|Throwable)\b/.test(x)) ??
        body[0] ??
        'uncaught exception';
      const causes = body.filter((x) => /^Caused by: /.test(x));
      const frames = body.filter((x) => /^\s*at /.test(x)).map((x) => x.trim());
      const own = frames.filter((x) =>
        x.startsWith('at ' + this.appId.split('.').slice(0, 2).join('.')),
      );
      const root = causes.length ? causes[causes.length - 1]!.replace(/^Caused by: /, '') : null;
      return {
        kind: 'crash',
        summary: clip(`${exc}${root && !exc.includes(root) ? ` (caused by ${root})` : ''}`),
        detail: [...own, ...frames.filter((x) => !own.includes(x))]
          .slice(0, 20)
          .map((x) => clip(x, 200)),
        source: 'logcat',
        logTime: b.time,
        pid: b.pid,
      };
    }
    if (b.kind === 'native') {
      const sig = /^Fatal signal (\d+) \((\w+)\)(?:, code \S+ \((\w+)\))?/.exec(b.lines[0]!);
      const pidM = /pid (\d+)/.exec(b.lines[0]!);
      const pid = pidM ? Number(pidM[1]) : b.pid;
      this.crashedPids.add(pid);
      const abort = b.lines.map((x) => /^Abort message: '(.*)'/.exec(x)?.[1]).find(Boolean);
      const frames = b.lines.filter((x) => /^\s*#\d+ pc /.test(x)).map((x) => x.trim());
      return {
        kind: 'crash',
        summary: clip(
          `Native crash: ${sig ? `${sig[2]}${sig[3] ? ` (${sig[3]})` : ''}` : 'fatal signal'}${abort ? ` — ${abort}` : ''}`,
        ),
        detail: frames.slice(0, 20).map((x) => clip(x, 200)),
        source: 'logcat',
        logTime: b.time,
        pid,
      };
    }
    const all = b.lines.join('\n');
    const pid = Number(/^PID: (\d+)/m.exec(all)?.[1] ?? NaN);
    const reason = b.lines.map((x) => /^Reason: (.*)/.exec(x)?.[1]).find(Boolean);
    // "Output from /proc/pressure/cpu" then "some avg10=99.03 …"; the app's own line in "CPU usage …": "7.9% 14477/com.example…"
    const pressure = Number(
      /\/proc\/pressure\/cpu[^\n]*\n[^\n]*?some avg10=([\d.]+)/.exec(all)?.[1] ?? NaN,
    );
    // the app's CPU over all its processes (main and :remote …)
    const own = [
      ...all.matchAll(
        new RegExp(`(?:^|\\s)([\\d.]+)% \\d+/${esc(this.appId)}(?::[\\w.]+)?\\b`, 'gm'),
      ),
    ].map((m) => Number(m[1]));
    const appCpu = own.length ? own.reduce((a, c) => a + c, 0) : NaN;
    // Starved: the whole phone overloaded (CPU pressure), the app idle, AND other processes not responding too within
    // the 5 minutes before. A deadlocked app also idles at ~0 % CPU: on a busy host with nothing else hanging that is
    // the app's hang, not the phone (every [device-overloaded] run so far had gms / the launcher not responding
    // 1–3 minutes before the app: gate-1027 dialogs and phone-back-preview, snapcheck-1027 in-app-browser).
    const at = logMs(b.time),
      others = this.otherAnrs.some((t) => at - t >= 0 && at - t <= 300_000);
    const starved =
      pressure >= STARVED_CPU_PRESSURE && !(appCpu >= STARVED_APP_CPU) && others
        ? { cpuPressure: pressure, ...(Number.isFinite(appCpu) ? { appCpu } : {}) }
        : undefined;
    return {
      kind: 'hang',
      summary: clip(`App not responding (ANR)${reason ? `: ${reason}` : ''}`),
      detail: b.lines.slice(0, 12).map((x) => clip(x, 200)),
      source: 'logcat',
      logTime: b.time,
      ...(Number.isFinite(pid) ? { pid } : {}),
      ...(starved ? { starved } : {}),
    };
  }
}
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── iOS ────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** A macOS crash report (.ips: one JSON header line, then the JSON body) for a simulator app: null when it is not this
 * simulator's (UDID in the process path / coalition) or not this app or one of its extensions. */
export function parseIps(
  text: string,
  udid: string,
  appId: string,
  file?: string,
): AppError | null {
  const nl = text.indexOf('\n');
  if (nl < 0) return null;
  let head: Record<string, unknown>, body: Record<string, any>;
  try {
    head = JSON.parse(text.slice(0, nl));
    body = JSON.parse(text.slice(nl + 1));
  } catch {
    return null;
  }
  if (String(head.bug_type ?? body.bug_type ?? '') !== '309') return null; // 309 = crash (others: hangs on macOS, jetsam…)
  const where = `${body.procPath ?? ''} ${body.coalitionName ?? ''}`;
  if (!where.includes(udid)) return null;
  const bundle = String(body.bundleInfo?.CFBundleIdentifier ?? head.bundleID ?? '');
  if (bundle !== appId && !bundle.startsWith(appId + '.')) return null;
  const proc = String(body.procName ?? head.name ?? 'app');
  const term = body.termination ?? {};
  const exc = body.exception ?? {};
  // Messages the runtime left (Swift fatalError, uncaught NSException reason) — "Application Specific Information".
  const asi = Object.values(body.asi ?? {})
    .flat()
    .map(String)
    .filter((s) => s.trim());
  const watchdog =
    /8badf00d/i.test(JSON.stringify(term)) ||
    /watchdog|scene-(create|update)|exhausted real \(wall clock\) time/i.test(
      String(term.indicator ?? '') + asi.join(' '),
    );
  const images: Array<{ name?: string }> = Array.isArray(body.usedImages) ? body.usedImages : [];
  const frame = (f: any) =>
    `${images[f.imageIndex]?.name ?? '?'}: ${f.symbol ?? `0x${Number(f.imageOffset ?? 0).toString(16)}`}${f.sourceFile ? ` (${f.sourceFile}:${f.sourceLine ?? '?'})` : ''}`;
  const thread = Array.isArray(body.threads)
    ? (body.threads[body.faultingThread ?? 0] ?? body.threads.find((t: any) => t.triggered))
    : null;
  const frames: string[] = (
    Array.isArray(body.lastExceptionBacktrace) && body.lastExceptionBacktrace.length
      ? body.lastExceptionBacktrace
      : (thread?.frames ?? [])
  ).map(frame);
  // The app's own frames first, except its entry point (main, static AppDelegate.$main()), which every stack ends in.
  const own = frames.filter(
    (f) => f.startsWith(proc + ':') && !/: (main|static \S+\.\$?main\(\))$/.test(f),
  );
  const message =
    asi.find((s) => /Fatal error|Terminating app|reason:|Assertion failed|precondition/i.test(s)) ??
    asi[0];
  const signal = [exc.type, exc.signal].filter(Boolean).join(' / ');
  const extension = bundle !== appId;
  const kind: AppErrorKind = extension ? 'exception' : watchdog ? 'hang' : 'crash';
  const what =
    kind === 'hang'
      ? 'App killed for not responding (watchdog)'
      : extension
        ? `App extension ${proc} crashed`
        : 'App crashed';
  return {
    kind,
    summary: clip(
      `${what}: ${message ? message.replace(/\s+/g, ' ').trim() : signal || String(term.indicator ?? 'terminated')}`,
    ),
    detail: [
      ...(message && signal ? [signal] : []),
      ...own,
      ...frames.filter((f) => !own.includes(f)),
    ]
      .slice(0, 20)
      .map((x) => clip(x, 200)),
    source: 'crash-report',
    ...(typeof body.pid === 'number' ? { pid: body.pid } : {}),
    ...(file ? { report: file } : {}),
  };
}

/** What the iOS unified log (log stream --style compact) says about the app dying, before its crash report is written:
 * the runtime's last words from the app's process (Swift "Fatal error: …", an uncaught Objective-C exception) and
 * RunningBoard's exit record with the signal. "2026-10-20 21:09:13.913 Df App[62735:5c622b9] (libswiftCore.dylib) msg". */
export type IosLogFacts = {
  messages: Array<{ pid: number; text: string; time: string }>;
  signals: Array<{ pid: number; signal: string; time: string }>;
};
export function parseIosLog(lines: string[], appId: string): IosLogFacts {
  const out: IosLogFacts = { messages: [], signals: [] };
  for (const l of lines) {
    const m =
      /^(\S+ \d\d:\d\d:\d\d\.\d+)\s+\S+\s+([^\s[]+)\[(\d+)(?::\w+)?\]\s+(?:\([^)]*\)\s+|\[[^\]]*\]\s+)?(.*)$/.exec(
        l,
      );
    if (!m) continue;
    const time = m[1]!,
      pid = Number(m[3]),
      text = m[4]!;
    const exc =
      /\*\*\* Terminating app due to uncaught exception '([^']+)', reason: '(.*?)'\s*$/.exec(text);
    if (exc) {
      out.messages.push({ pid, time, text: `uncaught ${exc[1]}: ${exc[2]}` });
      continue;
    }
    const swift =
      /^(?:(.*?\.swift):(\d+): )?((?:Fatal error|Precondition failed|Assertion failed)\b.*)$/.exec(
        text,
      );
    if (swift) {
      out.messages.push({
        pid,
        time,
        text: `${swift[3]}${swift[1] ? ` (${swift[1].split('/').pop()}:${swift[2]})` : ''}`,
      });
      continue;
    }
    // RunningBoard: "[app<com.example.qademo((null))>:63923] exited with context <… domain:signal(2) code:SIGABRT(6)>>".
    const ex =
      /\[app<([\w.-]+)[^>]*>:(\d+)\] exited with context .*domain:signal\(\d+\) code:(SIG\w+)\(\d+\)/.exec(
        text,
      );
    if (
      ex &&
      ex[1] === appId &&
      !/^SIG(KILL|TERM)$/.test(ex[3]!) &&
      !out.signals.some((x) => x.pid === Number(ex[2]))
    )
      out.signals.push({ pid: Number(ex[2]), signal: ex[3]!, time });
  }
  return out;
}

export const DIAGNOSTIC_REPORTS = path.join(os.homedir(), 'Library/Logs/DiagnosticReports');

// ── Watch ──────────────────────────────────────────────────────────────────────────────────────────────────────────
/** One per surface: fed every log drain with the app's process facts; returns the errors seen since the last call. */
export class AppErrorWatch {
  private android: AndroidErrorParser | null;
  private seenReports = new Set<string>();
  private iosMessages = new Map<number, string>(); // pid → the runtime's last message
  private reported = new Set<string>(); // kind:pid already returned
  private lastPid: number | undefined;
  private readonly since: number;
  constructor(
    private readonly platform: 'ios' | 'android',
    private readonly deviceId: string,
    private readonly appId: string,
    private readonly opts: { reportsDir?: string; since?: number; waitMs?: number } = {},
  ) {
    this.android = platform === 'android' ? new AndroidErrorParser(appId) : null;
    this.since = opts.since ?? Date.now();
    // Reports already there belong to earlier runs.
    for (const f of this.reportFiles()) this.seenReports.add(f);
  }

  /** expectExit: the engine itself ended the app (terminate): its process going away is not an error. */
  async scan(
    lines: string[],
    proc?: { running?: unknown; pid?: unknown },
    expectExit = false,
  ): Promise<AppError[]> {
    const pid = typeof proc?.pid === 'number' ? proc.pid : undefined;
    const running = typeof proc?.running === 'boolean' ? proc.running : undefined;
    let found: AppError[] = [];
    if (this.android) {
      found = [...this.android.feed(lines, pid ?? this.lastPid), ...this.android.flush()];
    } else {
      const facts = parseIosLog(lines, this.appId);
      for (const x of facts.messages) this.iosMessages.set(x.pid, x.text);
      // The process is gone or the log announced its death: the crash report follows within a few seconds.
      const gone = running === false && this.lastPid !== undefined && !expectExit;
      const reports = await this.iosReports(
        gone || facts.messages.length || facts.signals.length ? (this.opts.waitMs ?? 8000) : 0,
      );
      for (const r of reports) {
        // The report has the stack; the log has the runtime's message (simulator reports carry none).
        const msg = r.pid !== undefined ? this.iosMessages.get(r.pid) : undefined;
        if (msg && r.kind === 'crash')
          found.push({
            ...r,
            summary: clip(`App crashed: ${msg}`),
            detail: [r.summary.replace(/^App crashed: /, ''), ...r.detail].slice(0, 20),
          });
        else found.push(r);
      }
      // No report in time: the log's own record of the death.
      for (const sg of facts.signals)
        if (!reports.some((r) => r.pid === sg.pid)) {
          const msg = this.iosMessages.get(sg.pid);
          found.push({
            kind: 'crash',
            summary: clip(`App crashed: ${msg ?? sg.signal}`),
            detail: msg ? [sg.signal] : [],
            source: 'system-log',
            logTime: sg.time,
            pid: sg.pid,
          });
        }
      if (gone && !found.some((e) => e.kind === 'crash' || e.kind === 'hang'))
        found.push({
          kind: 'exit',
          summary: `The app's process (pid ${this.lastPid}) ended without a crash report`,
          detail: [],
          source: 'process',
          pid: this.lastPid,
        });
    }
    if (running !== undefined) this.lastPid = running ? (pid ?? this.lastPid) : undefined;
    const fresh = found.filter((e) => {
      const k = `${e.kind}:${e.pid ?? e.report ?? e.summary}`;
      if (e.kind === 'exit' && this.reported.has(`crash:${e.pid}`)) return false;
      if (this.reported.has(k)) return false;
      this.reported.add(k);
      return true;
    });
    return fresh;
  }
  /** End of the run: whatever is still pending. */
  async end(): Promise<AppError[]> {
    return this.android ? this.android.end() : this.iosReports(0);
  }

  private reportFiles(): string[] {
    const dir = this.opts.reportsDir ?? DIAGNOSTIC_REPORTS;
    if (this.platform !== 'ios' || !existsSync(dir)) return [];
    try {
      return readdirSync(dir).filter((f) => f.endsWith('.ips'));
    } catch {
      return [];
    }
  }
  private async iosReports(waitMs: number): Promise<AppError[]> {
    const dir = this.opts.reportsDir ?? DIAGNOSTIC_REPORTS;
    const until = Date.now() + waitMs;
    const out: AppError[] = [];
    for (;;) {
      for (const f of this.reportFiles()) {
        if (this.seenReports.has(f)) continue;
        const p = path.join(dir, f);
        try {
          if (statSync(p).mtimeMs < this.since - 2000) {
            this.seenReports.add(f);
            continue;
          }
          const e = parseIps(readFileSync(p, 'utf8'), this.deviceId, this.appId, f);
          this.seenReports.add(f);
          if (e) out.push(e);
        } catch {
          /* being written: next pass */
        }
      }
      if (out.some((e) => e.kind !== 'exception') || Date.now() >= until) return out;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
