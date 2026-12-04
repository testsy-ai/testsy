/**
 * The project config, `testsy.config.ts` at the project root: where tests and results live, the app's base URL, the
 * cache mode, timeouts, and the engine settings every test starts from. `defineConfig` only types it. Every key is
 * optional; `resolveConfig` fills the defaults and rejects unknown keys with the nearest valid name.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CacheMode } from './cache.js';
import type { RequestOptions } from './request-options.js';
import { loadModule } from './load.js';
import { chooseModel } from '../model/select.js';

export interface TestsyConfig extends RequestOptions {
  /** Where relative URLs in tests (`page.goto('/cart')`) point, such as http://localhost:3000. */
  baseURL?: string;
  /** Folder searched for `*.testsy.ts` files (default `tests`). */
  testDir?: string;
  /** Results: reports, screenshots, model calls (default `.testsy/results`; keep it out of git). */
  outputDir?: string;
  /** Recorded agent steps (default `.testsy/cache`; commit it). */
  cacheDir?: string;
  /** read-write (default), read-only (default when CI is set), off. */
  cache?: CacheMode;
  /** Milliseconds per test (default 120000). */
  timeout?: number;
  /** Milliseconds an `expect` waits (default 5000). */
  expectTimeout?: number;
  /**
   * Milliseconds a Playwright action waits for its element (default 10000); written steps that time out heal sooner.
   * Page loads wait at least 30 s.
   */
  actionTimeout?: number;
  /** Retries for a failed test (default 0; 1 when CI is set). */
  retries?: number;
  /** Tests run side by side, each in its own browser context (default 1). */
  workers?: number;
  /** false shows the browser (same as --headed). */
  headless?: boolean;
  /** false: a failing written or recorded step fails the test instead of the agent taking over (default true). */
  heal?: boolean;
  /** Record a video of each test: off (default), on, or only for failed tests. */
  video?: 'off' | 'on' | 'retain-on-failure';
  /**
   * The model for agent steps and plain-words tests, as `provider/model` (default `openai/gpt-6-luna`), for example
   * `anthropic/claude-haiku-5-5`. `--model` and TESTSY_MODEL override it. See docs/models.md.
   */
  model?: string;
  /** The API root for a `compatible/` model (or an Ollama server that is not on localhost). */
  modelBaseURL?: string;
  /** The mobile app that device tests (`test` from @testsy-ai/mobile) run against. */
  app?: MobileApp;
}

/** A mobile app and the device it runs on, for device tests. */
export interface MobileApp {
  platform: 'android' | 'ios';
  /** The bundle id (iOS) or package name (Android). */
  id: string;
  /** A build installed once before the first test: an .apk, or a simulator .app. Relative to the project. */
  build?: string;
  /**
   * The device: an emulator serial (emulator-5554) or simulator UDID, or an AVD / simulator name (started or booted
   * when it is not running). Default: the one running.
   */
  device?: string;
  /** How the screen is read and driven: adb (Android, the SDK only), maestro (Android, needs Java), axe (iOS). */
  adapter?: 'adb' | 'maestro' | 'axe';
  /** Set on every launch: permissions granted or denied up front, so no system prompt appears. */
  permissions?: Record<string, 'allow' | 'deny' | 'unset'>;
}

export type ResolvedConfig = Required<
  Pick<
    TestsyConfig,
    | 'testDir'
    | 'outputDir'
    | 'cacheDir'
    | 'cache'
    | 'timeout'
    | 'expectTimeout'
    | 'actionTimeout'
    | 'retries'
    | 'headless'
    | 'heal'
    | 'video'
  >
> &
  TestsyConfig & { root: string; file: string | null };

/** Types a config file. */
export const defineConfig = (c: TestsyConfig): TestsyConfig => c;

const KEYS = [
  'baseURL',
  'testDir',
  'outputDir',
  'cacheDir',
  'cache',
  'timeout',
  'expectTimeout',
  'actionTimeout',
  'retries',
  'workers',
  'headless',
  'heal',
  'video',
  'device',
  'maxCostUsd',
  'maxModelCalls',
  'credentials',
  'uploads',
  'vision',
  'model',
  'modelBaseURL',
  'app',
];
export const CONFIG_FILES = [
  'testsy.config.ts',
  'testsy.config.mts',
  'testsy.config.js',
  'testsy.config.mjs',
];

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function nearest(word: string, options: string[]) {
  const d = (a: string, b: string) => {
    const m = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) m[0][j] = j;
    for (let i = 1; i <= a.length; i++)
      for (let j = 1; j <= b.length; j++)
        m[i][j] = Math.min(
          m[i - 1][j] + 1,
          m[i][j - 1] + 1,
          m[i - 1][j - 1] + (a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1),
        );
    return m[a.length][b.length];
  };
  return options.reduce((best, o) => (d(word, o) < d(word, best) ? o : best), options[0]);
}

export function resolveConfig(
  raw: TestsyConfig,
  root: string,
  file: string | null,
  env = process.env,
): ResolvedConfig {
  for (const k of Object.keys(raw))
    if (!KEYS.includes(k))
      throw new ConfigError(
        `${file ?? 'config'}: unknown key "${k}"; did you mean "${nearest(k, KEYS)}"?`,
      );
  if (raw.cache && !['read-write', 'read-only', 'off'].includes(raw.cache))
    throw new ConfigError(`cache must be read-write, read-only or off, not "${raw.cache}"`);
  if (raw.app !== undefined) {
    const a = raw.app as Partial<MobileApp>;
    if (a.platform !== 'android' && a.platform !== 'ios')
      throw new ConfigError(`app.platform must be android or ios, not "${String(a.platform)}"`);
    if (typeof a.id !== 'string' || !a.id)
      throw new ConfigError('app.id is needed: the bundle id (iOS) or package name (Android)');
  }
  if (raw.baseURL) {
    if (!/^https?:\/\/[^/]/.test(raw.baseURL))
      throw new ConfigError(`baseURL "${raw.baseURL}" is not a URL (include http:// or https://)`);
  }
  try {
    chooseModel({ config: raw.model, baseURL: raw.modelBaseURL }, env);
  } catch (e) {
    throw new ConfigError(
      `${file ?? 'config'}: ${(e as Error).message.replace(/^Model setting: /, '')}`,
    );
  }
  const ci = !!env.CI && env.CI !== 'false';
  return {
    ...raw,
    root,
    file,
    testDir: resolve(root, raw.testDir ?? 'tests'),
    outputDir: resolve(root, raw.outputDir ?? '.testsy/results'),
    cacheDir: resolve(root, raw.cacheDir ?? '.testsy/cache'),
    cache: raw.cache ?? (ci ? 'read-only' : 'read-write'),
    timeout: raw.timeout ?? 120000,
    expectTimeout: raw.expectTimeout ?? 5000,
    actionTimeout: raw.actionTimeout ?? 10000,
    retries: raw.retries ?? (ci ? 1 : 0),
    headless: raw.headless ?? true,
    heal: raw.heal ?? true,
    video: raw.video ?? 'off',
  };
}

/** The project's config, or the defaults when there is no config file. */
export async function loadConfig(root = process.cwd()): Promise<ResolvedConfig> {
  const file = CONFIG_FILES.map((f) => join(root, f)).find((f) => existsSync(f)) ?? null;
  if (!file) return resolveConfig({}, root, null);
  let mod: any;
  try {
    mod = await loadModule(file);
  } catch (e) {
    throw new ConfigError(`${file} could not be loaded: ${String(e).split('\n')[0]}`);
  }
  // A CommonJS project (no "type": "module") loads the file as CommonJS: the config is then one level further down.
  let raw = mod?.default ?? mod?.config;
  if (raw?.__esModule) raw = raw.default ?? raw.config;
  if (!raw || typeof raw !== 'object')
    throw new ConfigError(`${file} must export default defineConfig({ ... })`);
  return resolveConfig(raw, root, file);
}
