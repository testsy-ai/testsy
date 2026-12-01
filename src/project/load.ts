/**
 * Loading test files and the config: TypeScript through tsx (no build step), JavaScript natively, and finding the
 * `*.testsy.ts` files under the test folder. Each test file is loaded once per run, with the registry pointed at it.
 */
import { readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registry, type TestCase } from './registry.js';

export const TEST_FILE = /\.testsy\.[mc]?[tj]s$/;
const SKIP = new Set(['node_modules', '.git', '.testsy', 'dist']);

export async function loadModule(file: string): Promise<any> {
  if (/\.[mc]?ts$/.test(file)) {
    // A computed specifier: tsx is loaded only when a TypeScript file is, and bundlers leave it alone.
    const api = 'tsx/esm/api';
    const { tsImport } = (await import(api)) as {
      tsImport: (f: string, parent: string) => Promise<any>;
    };
    return tsImport(pathToFileURL(file).href, import.meta.url);
  }
  return import(pathToFileURL(file).href);
}

/** The test files under `dir`, or the ones named (files or folders). */
export function findTestFiles(dir: string, named: string[] = [], cwd = process.cwd()): string[] {
  const walk = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? SKIP.has(e.name)
          ? []
          : walk(join(d, e.name))
        : TEST_FILE.test(e.name)
          ? [join(d, e.name)]
          : [],
    );
  if (!named.length) return existsSync(dir) ? walk(dir).sort() : [];
  return named
    .flatMap((n) => {
      const p = resolve(cwd, n.replace(/:\d+$/, ''));
      if (!existsSync(p)) throw Error(`No such test file or folder: ${n}`);
      return statSync(p).isDirectory() ? walk(p) : [p];
    })
    .sort();
}

/** A module runs once per process: the tests a file declared are kept, so a second collection returns them again. */
const declared = new Map<string, TestCase[]>();

/** Load test files and return their tests, ids relative to the project root. */
export async function collectTests(files: string[], root: string): Promise<TestCase[]> {
  const r = registry();
  const all: TestCase[] = [];
  for (const f of files) {
    const known = declared.get(f);
    if (known) {
      all.push(...known);
      continue;
    }
    r.tests = [];
    r.file = relative(root, f).split('\\').join('/');
    r.describe = [];
    try {
      await loadModule(f);
    } catch (e) {
      throw Error(`${r.file} could not be loaded: ${String(e).split('\n')[0]}`);
    } finally {
      r.file = null;
    }
    declared.set(f, r.tests);
    all.push(...r.tests);
    r.tests = [];
  }
  return all;
}

export interface Filter {
  grep?: string;
  grepInvert?: string;
  tag?: string[];
  only?: string[];
}
/** Narrow by --grep, --grep-invert, --tag and `test.only`; `test.skip` stays in the list as skipped. */
export function filterTests(tests: TestCase[], f: Filter): TestCase[] {
  let out = tests;
  if (out.some((t) => t.only)) out = out.filter((t) => t.only);
  if (f.grep) {
    const re = new RegExp(f.grep, 'i');
    out = out.filter((t) => re.test(t.title));
  }
  if (f.grepInvert) {
    const re = new RegExp(f.grepInvert, 'i');
    out = out.filter((t) => !re.test(t.title));
  }
  if (f.tag?.length)
    out = out.filter((t) => f.tag!.some((g) => t.tags.includes(g.startsWith('@') ? g : '@' + g)));
  if (f.only?.length) out = out.filter((t) => f.only!.includes(t.id));
  return out;
}
