/**
 * `testsy init` (a config, an example test, the agent skill and a pointer in AGENTS.md; existing files are kept) and
 * `testsy doctor` (Node, the browser, ffmpeg, the model, the config and the tests, without starting anything).
 */
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { chooseModel } from '../model/select.js';
import { loadConfig } from './config.js';
import { collectTests, findTestFiles } from './load.js';

export const packageRoot = () => {
  let d = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++, d = dirname(d))
    if (existsSync(join(d, 'package.json')) && existsSync(join(d, 'skills'))) return d;
  return null;
};

const CONFIG = (url: string) => `import { defineConfig } from '@testsy-ai/testsy';

export default defineConfig({
  // Where relative URLs in tests point.
  baseURL: ${JSON.stringify(url)},
  // Dollar cap for the model calls of one test.
  maxCostUsd: 0.5,
});
`;
const EXAMPLE = `import { test } from '@testsy-ai/testsy';

// Exact steps (page, expect) cost nothing; agent steps call the model, and agent.act is replayed from
// .testsy/cache after its first passing run. Write a new test from plain words with:
//   npx testsy explore / "what to test"
test('home page loads', async ({ page, agent, expect }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/./);
  await agent.assert('the page shows its main content, not an error page');
});
`;

export async function init(root: string, o: { url?: string; log?: (s: string) => void } = {}) {
  const log = o.log ?? ((s: string) => process.stdout.write(s + '\n'));
  const wrote: string[] = [],
    kept: string[] = [];
  const put = async (rel: string, text: string) => {
    const f = join(root, rel);
    if (existsSync(f)) return kept.push(rel);
    await mkdir(dirname(f), { recursive: true });
    await writeFile(f, text);
    wrote.push(rel);
  };
  await put('testsy.config.ts', CONFIG(o.url ?? 'http://localhost:3000'));
  await put('tests/example.testsy.ts', EXAMPLE);
  const pkg = packageRoot();
  if (pkg)
    await put(
      '.claude/skills/testsy/SKILL.md',
      readFileSync(join(pkg, 'skills/testsy/SKILL.md'), 'utf8'),
    );
  const line =
    'Testing: end-to-end tests are `tests/*.testsy.ts`, run with `npx testsy run`; read `npx testsy guide` first.';
  for (const f of ['AGENTS.md', 'CLAUDE.md']) {
    const p = join(root, f);
    if (f === 'CLAUDE.md' && !existsSync(p)) continue;
    const text = existsSync(p) ? readFileSync(p, 'utf8') : '';
    if (text.includes('npx testsy')) continue;
    await appendFile(
      p,
      (text && !text.endsWith('\n') ? '\n' : '') + (text ? '\n' : '') + line + '\n',
    );
    wrote.push(f + (text ? ' (one line added)' : ''));
  }
  const gi = join(root, '.gitignore');
  const gtext = existsSync(gi) ? readFileSync(gi, 'utf8') : '';
  if (!gtext.includes('.testsy/results')) {
    await appendFile(gi, (gtext && !gtext.endsWith('\n') ? '\n' : '') + '.testsy/results/\n');
    wrote.push('.gitignore (.testsy/results/)');
  }
  for (const w of wrote) log(`  wrote ${w}`);
  for (const k of kept) log(`  kept  ${k} (already there)`);
  log(
    `\nNext: set OPENAI_API_KEY (or see \`npx testsy guide models\`), check with \`npx testsy doctor\`, then \`npx testsy run\`.`,
  );
  return { wrote, kept };
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}
export async function doctor(root: string, env = process.env): Promise<Check[]> {
  const checks: Check[] = [];
  const [maj, min] = process.versions.node.split('.').map(Number);
  checks.push({
    name: 'Node.js',
    ok: maj > 22 || (maj === 22 && min >= 14),
    detail: process.versions.node,
    fix: 'Install Node.js 22.14 or later',
  });
  const exe = chromium.executablePath();
  checks.push({
    name: 'Chromium',
    ok: existsSync(exe),
    detail: existsSync(exe) ? 'installed' : 'not installed',
    fix: 'npx playwright install chromium',
  });
  const ff = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  checks.push({
    name: 'ffmpeg (explore videos)',
    ok: ff.status === 0,
    detail: ff.status === 0 ? ff.stdout.split('\n')[0] : 'not found',
    fix: 'Install ffmpeg, or explore with --no-video',
  });
  const cfg = await loadConfig(root).catch(() => null);
  try {
    const m = chooseModel({ config: cfg?.model, baseURL: cfg?.modelBaseURL }, env);
    const key = m.keyVar ? !!env[m.keyVar]?.trim() : true;
    const keyNeeded = m.keyVar && m.provider !== 'compatible';
    checks.push({
      name: 'Model',
      ok: key || !keyNeeded,
      detail: [
        `${m.name} (${m.source === 'default' ? 'default' : 'from ' + m.source})`,
        m.keyVar ? `${m.keyVar} ${key ? 'set' : 'not set'}` : 'no key needed',
        m.client === 'built-in'
          ? `${env.QA_SERVICE_TIER === 'fast' ? 'fast' : 'standard'} tier`
          : m.baseUrl!,
        m.caching === 'provider-dependent' ? 'caching: provider' : 'prompt caching on',
        m.priced ? 'dollar cap applies' : 'dollar cap not applied (call cap only)',
      ].join(' · '),
      fix: `Set ${m.keyVar ?? 'the key'} (tests with only exact steps need no model)`,
    });
  } catch (e) {
    checks.push({
      name: 'Model',
      ok: false,
      detail: (e as Error).message,
      fix: 'See npx testsy guide models',
    });
  }
  try {
    const c = await loadConfig(root);
    checks.push({
      name: 'Config',
      ok: true,
      detail: c.file
        ? relative(root, c.file) +
          (c.baseURL ? ` · baseURL ${c.baseURL}` : '') +
          ` · cache ${c.cache}`
        : 'none (defaults)',
    });
    const files = findTestFiles(c.testDir);
    const tests = await collectTests(files, root);
    checks.push({
      name: 'Tests',
      ok: files.length > 0,
      detail: `${tests.length} in ${files.length} file${files.length === 1 ? '' : 's'} under ${relative(root, c.testDir) || '.'}`,
      fix: 'npx testsy init, or npx testsy explore <url> "<what to test>"',
    });
    if (c.baseURL) {
      const r = await fetch(c.baseURL, { signal: AbortSignal.timeout(5000) }).then(
        (x) => `HTTP ${x.status}`,
        (e) => 'unreachable: ' + String(e.cause?.code ?? e.message),
      );
      checks.push({
        name: 'App',
        ok: r.startsWith('HTTP'),
        detail: `${c.baseURL} ${r}`,
        fix: 'Start the app, or fix baseURL in the config',
      });
    }
  } catch (e) {
    checks.push({
      name: 'Config / tests',
      ok: false,
      detail: String(e).split('\n')[0],
      fix: 'Fix the file named above',
    });
  }
  if (env.QA_CREDENTIALS_FILE)
    checks.push({
      name: 'Credentials',
      ok: existsSync(env.QA_CREDENTIALS_FILE),
      detail: env.QA_CREDENTIALS_FILE,
    });
  return checks;
}
