/**
 * Reporters: `list` (default: a line per test, failures in full), `dot`, `json` (stdout), `junit` (junit.xml for CI),
 * `markdown` (report.md, for a pull-request comment). results.json is always written to the output folder.
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { TestResult } from './runner.js';

export const REPORTERS = ['list', 'dot', 'json', 'junit', 'markdown'] as const;
export type ReporterName = (typeof REPORTERS)[number];

const icon = (r: TestResult) =>
  r.status === 'passed' ? (r.flaky ? '~' : '✓') : r.status === 'skipped' ? '-' : '✗';
const secs = (ms: number) => (ms / 1000).toFixed(1) + 's';
const cost = (rs: TestResult[]) => rs.reduce((s, r) => s + (r.usage.costUsd ?? 0), 0);
const calls = (rs: TestResult[]) => rs.reduce((s, r) => s + r.usage.calls, 0);

export function summaryLine(rs: TestResult[], ms: number) {
  const n = (s: string) => rs.filter((r) => r.status === s).length;
  const failed = rs.filter((r) => r.status === 'failed' || r.status === 'timedOut').length;
  const parts = [
    `${n('passed')} passed`,
    failed && `${failed} failed`,
    n('skipped') && `${n('skipped')} skipped`,
    rs.filter((r) => r.flaky).length && `${rs.filter((r) => r.flaky).length} flaky`,
  ].filter(Boolean);
  return `${rs.length} test${rs.length === 1 ? '' : 's'}: ${parts.join(', ')} · ${calls(rs)} model calls${cost(rs) ? ` · $${cost(rs).toFixed(4)}` : ''} · ${secs(ms)}`;
}

/** Live output while tests run. */
export function liveReporter(
  name: ReporterName,
  root: string,
  write: (s: string) => unknown = (s) => process.stdout.write(s),
) {
  return (r: TestResult) => {
    if (name === 'dot')
      return write(r.status === 'passed' ? '.' : r.status === 'skipped' ? '-' : 'F');
    if (name !== 'list') return;
    const how = r.steps
      .filter((s) => s.kind === 'act')
      .map((s) => s.how)
      .filter(Boolean);
    const meta = [
      secs(r.ms),
      r.usage.calls ? `${r.usage.calls} calls` : 'no model calls',
      how.length ? how.join('/') : '',
    ]
      .filter(Boolean)
      .join(', ');
    write(`  ${icon(r)} ${r.title}  (${meta})\n`);
    if (r.status === 'failed' || r.status === 'timedOut') {
      write(`      ${r.code ?? 'FAILED'}: ${(r.error ?? '').split('\n')[0].slice(0, 300)}\n`);
      write(`      trace: ${relative(root, join(r.out, 'trace.md'))}\n`);
    }
  };
}

const esc = (s: string) =>
  s.replace(
    /[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!,
  );
export function junit(rs: TestResult[], ms: number): string {
  const byFile = new Map<string, TestResult[]>();
  for (const r of rs) byFile.set(r.file, [...(byFile.get(r.file) ?? []), r]);
  const fails = (l: TestResult[]) =>
    l.filter((r) => r.status === 'failed' || r.status === 'timedOut').length;
  const out = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites name="testsy" tests="${rs.length}" failures="${fails(rs)}" time="${(ms / 1000).toFixed(3)}">`,
  ];
  for (const [file, l] of byFile) {
    out.push(
      `  <testsuite name="${esc(file)}" tests="${l.length}" failures="${fails(l)}" skipped="${l.filter((r) => r.status === 'skipped').length}">`,
    );
    for (const r of l) {
      out.push(
        `    <testcase classname="${esc(file)}" name="${esc(r.title)}" time="${(r.ms / 1000).toFixed(3)}">`,
      );
      if (r.status === 'skipped') out.push('      <skipped/>');
      else if (r.status !== 'passed')
        out.push(
          `      <failure message="${esc((r.error ?? r.status).split('\n')[0].slice(0, 500))}" type="${esc(r.code ?? r.status)}">${esc(r.error ?? '')}</failure>`,
        );
      out.push('    </testcase>');
    }
    out.push('  </testsuite>');
  }
  out.push('</testsuites>');
  return out.join('\n') + '\n';
}

export function markdown(rs: TestResult[], ms: number, root: string): string {
  const lines = [
    '## Testsy',
    '',
    summaryLine(rs, ms),
    '',
    '| | Test | Time | Model calls |',
    '|---|---|---|---|',
  ];
  for (const r of rs)
    lines.push(
      `| ${icon(r)} | ${r.title.replace(/\|/g, '\\|')} | ${secs(r.ms)} | ${r.usage.calls} |`,
    );
  const failed = rs.filter((r) => r.status === 'failed' || r.status === 'timedOut');
  if (failed.length) {
    lines.push('', '### Failures');
    for (const r of failed) {
      lines.push(
        '',
        `**${r.title}** — ${r.code ?? r.status}`,
        '',
        '```',
        (r.error ?? '').slice(0, 1500),
        '```',
      );
      const proof = r.steps
        .filter((s) => s.status === 'failed' && s.proof)
        .map((s) => relative(root, s.proof!));
      lines.push(
        `Trace: \`${relative(root, join(r.out, 'trace.md'))}\`${proof.length ? ` · proof: ${proof.map((p) => '`' + p + '`').join(', ')}` : ''}`,
      );
    }
  }
  return lines.join('\n') + '\n';
}

/** Files and stdout at the end of a run. */
export async function finishReports(
  names: ReporterName[],
  rs: TestResult[],
  ms: number,
  outputDir: string,
  root: string,
  write: (s: string) => unknown = (s) => process.stdout.write(s),
) {
  await mkdir(outputDir, { recursive: true });
  await writeFile(
    join(outputDir, 'results.json'),
    JSON.stringify({ version: 1, ms, results: rs }, null, 2),
  );
  const files: string[] = [];
  if (names.includes('junit')) {
    await writeFile(join(outputDir, 'junit.xml'), junit(rs, ms));
    files.push(join(outputDir, 'junit.xml'));
  }
  if (names.includes('markdown')) {
    await writeFile(join(outputDir, 'report.md'), markdown(rs, ms, root));
    files.push(join(outputDir, 'report.md'));
  }
  if (names.includes('json'))
    write(JSON.stringify({ version: 1, ms, results: rs }, null, 2) + '\n');
  if (names.includes('dot')) write('\n');
  if (names.includes('list') || names.includes('dot')) {
    write('\n' + summaryLine(rs, ms) + '\n');
    for (const f of files) write(`  ${relative(root, f)}\n`);
  }
}
