/**
 * The project commands of `testsy`: run, list, explore, init, doctor, guide, cache. Exit codes follow e2e: 0 passed,
 * 1 a test failed, 2 config, credential or policy error, 3 infrastructure (the app or the model provider),
 * 4 internal error, 130 interrupted; a run with several takes the highest by 130 > 4 > 3 > 2 > 1 > 0.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { parseArgs, one, many } from './args.js';
import { loadConfig, ConfigError } from './config.js';
import { collectTests, filterTests, findTestFiles } from './load.js';
import { runTests, type ExitClass, type TestResult } from './runner.js';
import { REPORTERS, finishReports, liveReporter, type ReporterName } from './reporters.js';
import { explore, exportFrom } from './explore.js';
import { doctor, init, packageRoot } from './setup.js';
import type { CacheMode } from './cache.js';

export const PROJECT_USAGE = `Project commands:
  init     [--url <baseURL>]                       config, example test, agent skill, AGENTS.md pointer
  run      [files...] [--grep <re>] [--tag <t>] [--headed] [--retries <n>] [--workers <n>] [--reporter list,junit,markdown,json,dot]
           [--no-cache] [--strict-cache] [--no-heal] [--last-failed] [--model <provider/model>]
  list     [files...] [--grep <re>] [--tag <t>]    the tests run would run
  explore  <url> "<what to test>" [--name <n>] [--file <path>] [--format testsy|playwright|e2e] [--headed] [--force]
           [--no-export] [--no-verify] [--model <provider/model>] | --from <run dir>         run it from plain words, export the passed run as a test file
  doctor                                           check Node, browser, ffmpeg, model, config, tests, app
  guide    [topic]                                 the agent skill and its references (setup, writing-tests, explore,
                                                   running, ci, debugging, models)
  cache    list|clear [test id prefix]             recorded agent steps`;

const ORDER: ExitClass[] = [0, 1, 2, 3, 4, 130];
export const worst = (codes: ExitClass[]) =>
  codes.reduce<ExitClass>((a, b) => (ORDER.indexOf(b) > ORDER.indexOf(a) ? b : a), 0);

async function select(args: string[]) {
  const p = parseArgs(args, [
    'grep',
    'grep-invert',
    'tag',
    'reporter',
    'retries',
    'workers',
    'model',
  ]);
  // --model wins over TESTSY_MODEL and the config's model (src/model/select.ts reads TESTSY_MODEL first).
  if (one(p, 'model')) process.env.TESTSY_MODEL = one(p, 'model');
  const config = await loadConfig();
  let only: string[] | undefined;
  if (p.flags.has('last-failed')) {
    const prev = join(config.outputDir, 'results.json');
    if (existsSync(prev))
      only = (JSON.parse(readFileSync(prev, 'utf8')).results as TestResult[])
        .filter((r) => r.status === 'failed' || r.status === 'timedOut')
        .map((r) => r.id);
  }
  const files = findTestFiles(config.testDir, p.positional);
  const tests = filterTests(await collectTests(files, config.root), {
    ...(one(p, 'grep') ? { grep: one(p, 'grep') } : {}),
    ...(one(p, 'grep-invert') ? { grepInvert: one(p, 'grep-invert') } : {}),
    tag: many(p, 'tag'),
    ...(only ? { only } : {}),
  });
  return { p, config, files, tests };
}

export async function cmdRun(args: string[], signal?: AbortSignal): Promise<number> {
  const { p, config, files, tests } = await select(args);
  const reporters = (many(p, 'reporter').length ? many(p, 'reporter') : ['list']) as ReporterName[];
  for (const r of reporters)
    if (!REPORTERS.includes(r))
      throw new ConfigError(`Unknown reporter "${r}" (use ${REPORTERS.join(', ')})`);
  if (!files.length)
    throw new ConfigError(
      `No test files (*.testsy.ts) under ${relative(config.root, config.testDir) || '.'}: run \`npx testsy init\` or \`npx testsy explore\``,
    );
  if (!tests.length) throw new ConfigError('No test matches the filters');
  const cache: CacheMode = p.flags.has('no-cache') ? 'off' : config.cache;
  const live = reporters.find((r) => r === 'list' || r === 'dot');
  if (live === 'list')
    process.stdout.write(
      `Running ${tests.length} test${tests.length === 1 ? '' : 's'} · cache ${cache}${p.flags.has('strict-cache') ? ' (strict)' : ''}\n`,
    );
  const t0 = Date.now();
  const results = await runTests(tests, config, {
    headed: p.flags.has('headed'),
    ...(one(p, 'retries') !== undefined ? { retries: Number(one(p, 'retries')) } : {}),
    ...(one(p, 'workers') !== undefined ? { workers: Number(one(p, 'workers')) } : {}),
    cache,
    strictCache: p.flags.has('strict-cache'),
    ...(p.flags.has('no-heal') ? { heal: false } : {}),
    ...(signal ? { signal } : {}),
    ...(live ? { onResult: liveReporter(live, config.root) } : {}),
  });
  await finishReports(reporters, results, Date.now() - t0, config.outputDir, config.root);
  const written = results.flatMap((r) => r.cacheWritten);
  if (written.length && live === 'list')
    process.stdout.write(
      `  recorded ${written.length} agent step${written.length === 1 ? '' : 's'} in ${relative(config.root, config.cacheDir)} (commit it for CI)\n`,
    );
  return worst(results.map((r) => r.exit));
}

export async function cmdList(args: string[]): Promise<number> {
  const { tests, config } = await select(args);
  for (const t of tests)
    process.stdout.write(
      `${t.skip ? '- ' : '  '}${t.file} › ${t.titles.join(' › ')}${t.tags.length ? '  ' + t.tags.join(' ') : ''}\n`,
    );
  process.stdout.write(
    `${tests.length} test${tests.length === 1 ? '' : 's'} in ${relative(process.cwd(), config.testDir) || '.'}\n`,
  );
  return 0;
}

export async function cmdExplore(args: string[], signal?: AbortSignal): Promise<number> {
  const p = parseArgs(args, ['name', 'file', 'format', 'from', 'model']);
  if (one(p, 'model')) process.env.TESTSY_MODEL = one(p, 'model');
  const config = await loadConfig();
  const format = (one(p, 'format') ?? 'testsy') as 'testsy' | 'playwright' | 'e2e';
  if (!['testsy', 'playwright', 'e2e'].includes(format))
    throw new ConfigError('--format must be testsy, playwright or e2e');
  if (one(p, 'from')) {
    const r = await exportFrom(one(p, 'from')!, config, {
      format,
      ...(one(p, 'name') ? { name: one(p, 'name') } : {}),
      ...(one(p, 'file') ? { file: one(p, 'file') } : {}),
    });
    process.stdout.write(`Exported ${relative(config.root, r.file)}\n`);
    return 0;
  }
  const [url, ...words] = p.positional;
  if (!url || !words.length)
    throw new ConfigError('usage: testsy explore <url> "<what to test, in plain words>"');
  const r = await explore(url, words.join(' '), config, {
    format,
    headed: p.flags.has('headed'),
    force: p.flags.has('force'),
    ...(p.flags.has('no-export') ? { export: false } : {}),
    ...(p.flags.has('no-verify') ? { verify: false } : {}),
    ...(one(p, 'name') ? { name: one(p, 'name') } : {}),
    ...(one(p, 'file') ? { file: one(p, 'file') } : {}),
    ...(signal ? { signal } : {}),
  });
  if (r.status === 'passed') return 0;
  return r.category === 'engine_failure' ? 3 : 1;
}

export async function cmdInit(args: string[]): Promise<number> {
  const p = parseArgs(args, ['url']);
  await init(process.cwd(), one(p, 'url') ? { url: one(p, 'url')! } : {});
  return 0;
}

export async function cmdDoctor(): Promise<number> {
  const checks = await doctor(process.cwd());
  for (const c of checks)
    process.stdout.write(
      `  ${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}${!c.ok && c.fix ? `\n      fix: ${c.fix}` : ''}\n`,
    );
  return checks.every((c) => c.ok || c.name.startsWith('ffmpeg')) ? 0 : 2;
}

export async function cmdGuide(args: string[]): Promise<number> {
  const root = packageRoot();
  if (!root)
    throw Error('The guide ships with the testsy package; it was not found next to this command');
  const topic = args[0];
  const file = topic
    ? join(root, 'skills/testsy/references', topic + '.md')
    : join(root, 'skills/testsy/SKILL.md');
  if (!existsSync(file)) {
    const topics = readdirSync(join(root, 'skills/testsy/references')).map((f) =>
      f.replace(/\.md$/, ''),
    );
    throw new ConfigError(`No guide topic "${topic}"; topics: ${topics.join(', ')}`);
  }
  process.stdout.write(await readFile(file, 'utf8'));
  return 0;
}

export async function cmdCache(args: string[]): Promise<number> {
  const config = await loadConfig();
  const [what = 'list', prefix = ''] = args;
  const dir = config.cacheDir;
  const entries = existsSync(dir)
    ? (readdirSync(dir, { recursive: true }) as string[])
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.split('\\').join('/'))
        .filter((f) => f.startsWith(prefix))
    : [];
  if (what === 'list') {
    for (const e of entries) {
      const j = JSON.parse(readFileSync(join(dir, e), 'utf8'));
      const what = e.endsWith('/warm-lock.json')
        ? `warm recording of a plain-words test (${(j.steps ?? []).length} steps)`
        : e.endsWith('/policy.json')
          ? `replay mode: ${j.mode}${j.reason ? ' (' + j.reason + ')' : ''}`
          : `agent.act: ${j.goal}`;
      process.stdout.write(`  ${e}  ${what}\n`);
    }
    process.stdout.write(
      `${entries.length} recorded step${entries.length === 1 ? '' : 's'} in ${relative(config.root, dir)}\n`,
    );
    return 0;
  }
  if (what === 'clear') {
    for (const e of entries) await rm(join(dir, e));
    process.stdout.write(
      `removed ${entries.length} recorded step${entries.length === 1 ? '' : 's'}\n`,
    );
    return 0;
  }
  throw new ConfigError('usage: testsy cache list|clear [test id prefix]');
}

export const PROJECT_COMMANDS: Record<
  string,
  (args: string[], signal?: AbortSignal) => Promise<number>
> = {
  init: cmdInit,
  list: cmdList,
  explore: cmdExplore,
  doctor: cmdDoctor,
  guide: cmdGuide,
  cache: cmdCache,
};
/** `run` with a request file is the engine's request mode; with test files (or nothing) it runs the project. */
export const isRequestRun = (args: string[]) =>
  /\.json$/i.test(args[0] ?? '') && !!args[1] && !args[1].startsWith('--');
