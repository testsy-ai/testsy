/** trace.md: one test's run in plain text, written for a person or an agent fixing it: error, steps, page at failure. */
import type { TestResult } from './outcome.js';

const mark = (s: string) => (s === 'passed' ? '✓' : '✗');
export function traceMarkdown(
  r: TestResult,
  at: { url: string; snapshot: string; stack?: string },
): string {
  const lines = [
    `# ${r.title}`,
    '',
    `- File: \`${r.file}\``,
    `- Status: **${r.status}**${r.code ? ` (${r.code})` : ''} after ${(r.ms / 1000).toFixed(1)} s, attempt ${r.attempts}`,
    `- Model calls: ${r.usage.calls}${r.usage.costUsd ? `, $${r.usage.costUsd.toFixed(4)}` : ''}`,
    `- Last URL: ${at.url}`,
  ];
  if (r.error) lines.push('', '## Error', '', '```', r.error, '```');
  lines.push('', '## Steps', '');
  if (!r.steps.length)
    lines.push('(no agent or named steps; plain Playwright calls are not listed)');
  r.steps.forEach((s, i) => {
    lines.push(
      `${i + 1}. ${mark(s.status)} ${s.kind}${s.how ? ` (${s.how})` : ''}: ${s.text} — ${(s.ms / 1000).toFixed(1)} s`,
    );
    if (s.reason) lines.push(`   - ${s.reason}`);
    for (const a of s.actions ?? []) lines.push(`   - ${a}`);
    if (s.proof) lines.push(`   - proof: ${s.proof}`);
  });
  if (r.status !== 'passed') {
    lines.push('', '## Screen at failure', '', '![failure](failure.png)');
    if (at.snapshot)
      lines.push('', '## Page at failure (aria snapshot)', '', '```yaml', at.snapshot, '```');
    if (at.stack)
      lines.push('', '## Stack', '', '```', at.stack.split('\n').slice(0, 12).join('\n'), '```');
  }
  return lines.join('\n') + '\n';
}
