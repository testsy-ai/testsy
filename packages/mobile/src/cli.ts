// Mobile engine CLI. `run` executes one request; `conformance` runs the same request through several adapters and
// compares verdicts (the adapter boundary must not change the outcome). Exit codes: 0 passed, 1 failed, 2 inconclusive, 3 error.
import { readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { MobileRequest } from './run/request.js';
import { runScripted } from './run/scripted.js';
import { runBrain } from './brain/engine.js';
import { compileMobileLock } from './brain/warm.js';
import { buildMobileReport, renderHtml } from './report/qa-report.js';
import { renderRun } from './report/render.js';
import { writeSafe } from './util/redact.js';
import { existsSync } from 'node:fs';

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (k: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const exitCode = (v: string) => (v === 'passed' ? 0 : v === 'failed' ? 1 : v === 'error' ? 3 : 2);
const load = (p: string) => {
  const req = MobileRequest.parse(JSON.parse(readFileSync(p, 'utf8')));
  if (req.build) req.build = path.resolve(path.dirname(p), req.build);
  return req;
};
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

if (cmd === 'run') {
  const reqPath = opt('request');
  if (!reqPath) {
    console.error(
      'usage: run --request <file> [--out <dir>] [--adapter axe|maestro|adb] [--lock <warm.json>]',
    );
    process.exit(3);
  }
  const req = load(reqPath);
  const out =
    opt('out') ?? path.join('artifacts', 'runs', `${stamp()}-${path.basename(reqPath, '.json')}`);
  // SIGINT/SIGTERM (a Stop from the admin via the runner): end after the current step and still write result + report.
  const stop = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const)
    process.once(sig, () => {
      console.log(`${sig}: stopping`);
      stop.abort();
      setTimeout(() => process.exit(2), 120_000).unref();
    });
  // --render-later: stop at the verdict; overlay, review video and captions are left for `render --run <out>`.
  const runOpts = {
    out,
    log: (m: string) => console.log(m),
    adapterOverride: opt('adapter') as 'axe' | 'maestro' | 'adb' | undefined,
    lock: opt('lock'),
    signal: stop.signal,
    renderLater: argv.includes('--render-later'),
  };
  // A refusal before the run starts (e.g. a warm lock compiled for a different requirement) is an error (exit 3), never
  // a verdict: exit 1 would read as FAILED.
  let result: import('./run/result.js').RunResult;
  try {
    result = req.script ? await runScripted(req, runOpts) : await runBrain(req, runOpts);
  } catch (e) {
    console.error(`ERROR: ${(e as Error).message}`);
    process.exit(3);
  }
  // Slim guard (device/ios-slim.ts): a non-pass on a slim phone whose app looked up a daemon slimming had turned off may be
  // slimming's fault, never the app's — run it again on a stock phone and report that one. The first attempt is kept
  // beside it (<out>-slim-tainted). QA_SLIM_RERUN=off disables the rerun (benchmarks that want the raw slim verdict).
  // Never after a stop: the run was asked to end (a stopped warm run started over on a fresh phone and ran until the
  // two-minute forced exit: j_mwii5mxnd398f160c3, 2026-11-16).
  if (
    result.slim?.tainted &&
    result.verdict !== 'passed' &&
    process.env.QA_SLIM_RERUN !== 'off' &&
    !stop.signal.aborted
  ) {
    const first = `${out.replace(/\/+$/, '')}-slim-tainted`,
      looked = result.slim.lookups.filter(
        (l) =>
          !l.benign &&
          result.slim!.categories !== 'stock' &&
          result.slim!.categories &&
          !result.slim!.categories.includes(l.category),
      );
    console.log(
      `\nslim: ${result.verdict} on a slim phone, but ${looked.length ? `the app looked up ${looked.map((l) => `${l.service} (${l.category})`).join(', ')}` : 'the run was marked tainted'} — rerunning on a stock phone; first attempt kept at ${first}`,
    );
    try {
      renameSync(out, first);
    } catch (e) {
      console.log(
        `slim: could not set the first attempt aside (${(e as Error).message}); rerun skipped`,
      );
    }
    if (existsSync(first) && !existsSync(out)) {
      process.env.QA_SLIM_IOS = 'off';
      try {
        result = req.script ? await runScripted(req, runOpts) : await runBrain(req, runOpts);
      } catch (e) {
        console.error(`ERROR: ${(e as Error).message}`);
        process.exit(3);
      }
      const note = `Rerun on a stock phone: the first attempt (${path.basename(first)}, ${looked.length ? 'slim phone' : 'slim'}) was ${looked.length ? `tainted — the app looked up ${looked.map((l) => `${l.service} (${l.category}, off)`).join(', ')}` : 'tainted'}.`;
      result.limitations = [...result.limitations, note];
      result.incidents = [
        ...(result.incidents ?? []),
        {
          type: 'slim_rerun',
          at: new Date().toISOString(),
          data: { first: path.basename(first), lookups: looked },
        },
      ];
      writeSafe(path.join(out, 'result.json'), result);
    }
  }
  console.log(`\n${result.verdict.toUpperCase()} (${result.category}) — ${out}`);
  process.exit(exitCode(result.verdict));
} else if (cmd === 'slim-profile') {
  // What slimming would do for this app: its declared signals, the categories kept/off, or why it gets a stock phone.
  const build = opt('build');
  if (!build) {
    console.error('usage: slim-profile --build <.app> [--scenario <text>] [--mode safe|app]');
    process.exit(3);
  }
  const slim = await import('./device/ios-slim.js');
  const d = await slim.readAppDeclares(build);
  console.log(
    JSON.stringify(
      {
        plist: [...d.plist].sort(),
        entitlements: [...d.entitlements].sort(),
        frameworks: [...d.frameworks].sort(),
        extensions: [...d.extensions].sort(),
      },
      null,
      1,
    ),
  );
  const p = slim.profileForApp(
    d,
    opt('scenario'),
    (opt('mode') as 'safe' | 'app' | undefined) ?? 'app',
  );
  console.log(JSON.stringify(p, null, 1));
} else if (cmd === 'compile-lock') {
  const cold = opt('cold');
  if (!cold) {
    console.error('usage: compile-lock --cold <passed run dir> [--out <file>]');
    process.exit(3);
  }
  const lock = compileMobileLock(cold);
  const file = opt('out') ?? path.join(cold, 'warm.json');
  writeSafe(file, lock);
  console.log(
    `${lock.id} from ${lock.coldRunId}: ${lock.steps.length} steps (${lock.steps.filter((s) => s.kind === 'act').length} act, ${lock.steps.filter((s) => s.kind === 'capture').length} capture, ${lock.steps.filter((s) => s.kind === 'verify').length} verify), ${lock.compile.skipped.length} skipped → ${file}`,
  );
} else if (cmd === 'render') {
  // Render a run whose result.json says render pending (a runner left it for a container): touch moments, overlay,
  // review video, captions, report. No device, no model. Exit 0 rendered, 1 failed.
  const dir = opt('run');
  if (!dir) {
    console.error('usage: render --run <run dir>');
    process.exit(3);
  }
  const r = await renderRun(dir, { log: (m) => console.log(m) });
  process.exit(r.render?.status === 'done' ? 0 : 1);
} else if (cmd === 'report') {
  // Rebuild report.json + report.html (qa-report/1) from a finished run's records (result.json, captures.json): no device, no model.
  const dir = opt('run');
  if (!dir) {
    console.error('usage: report --run <run dir>');
    process.exit(3);
  }
  const result = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
  const captures = existsSync(path.join(dir, 'captures.json'))
    ? JSON.parse(readFileSync(path.join(dir, 'captures.json'), 'utf8'))
    : [];
  const report = buildMobileReport(result, { out: dir, captures });
  writeSafe(path.join(dir, 'report.json'), report);
  writeSafe(path.join(dir, 'report.html'), await renderHtml(report));
  console.log(
    `${report.verdict} · ${report.requirements.length} requirements · ${report.captures.length} captures · ${report.steps.length} steps — ${dir}/report.html`,
  );
} else if (cmd === 'conformance') {
  const reqPath = opt('request');
  const adapters = (opt('adapters') ?? '').split(',').filter(Boolean);
  if (!reqPath || adapters.length < 2) {
    console.error('usage: conformance --request <file> --adapters a,b [--out <dir>]');
    process.exit(3);
  }
  const req = load(reqPath);
  const out =
    opt('out') ??
    path.join('artifacts', 'conformance', `${stamp()}-${path.basename(reqPath, '.json')}`);
  mkdirSync(out, { recursive: true });
  const rows: Array<{
    adapter: string;
    verdict: string;
    category: string;
    durationMs: number;
    actions: number;
    failedRequirements: string[];
  }> = [];
  for (const adapter of adapters) {
    const r = await runScripted(req, {
      out: path.join(out, adapter),
      log: (m) => console.log(`[${adapter}] ${m}`),
      adapterOverride: adapter as 'axe' | 'maestro' | 'adb',
    });
    rows.push({
      adapter,
      verdict: r.verdict,
      category: r.category,
      durationMs: r.durationMs,
      actions: r.actions,
      failedRequirements: r.requirements.filter((x) => x.status === 'failed').map((x) => x.id),
    });
  }
  const agree = rows.every(
    (r) =>
      r.verdict === rows[0]!.verdict &&
      JSON.stringify(r.failedRequirements) === JSON.stringify(rows[0]!.failedRequirements),
  );
  const md = [
    `# Conformance: ${path.basename(reqPath)} — ${agree ? 'adapters agree' : 'ADAPTERS DISAGREE'}`,
    '',
    '| adapter | verdict | category | duration ms | actions | failed requirements |',
    '|---|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| ${r.adapter} | ${r.verdict} | ${r.category} | ${r.durationMs} | ${r.actions} | ${r.failedRequirements.join(', ') || '—'} |`,
    ),
  ].join('\n');
  writeFileSync(path.join(out, 'conformance.md'), md + '\n');
  writeFileSync(path.join(out, 'conformance.json'), JSON.stringify({ agree, rows }, null, 1));
  console.log('\n' + md);
  process.exit(agree ? 0 : 1);
} else {
  console.error('commands: run, render, report, compile-lock, conformance');
  process.exit(3);
}
