/** The run report: report.json and report.html, and on a multi-actor run the actors. */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { View, VisualCapture } from '../evidence/evidence.js';
import type { RunReview } from './review.js';
import { buildQaReport, type QaReport } from './model.js';
import { renderQaReportHtml } from './html.js';

/** run report: the V11 report (report.json, schema qa-report/1; report.html) plus, on a multi-actor run, the actors —
 * who did which step, in lanes. Additive: `actors` on the report object, `actor` on each step; a single-actor run's report
 * is byte-for-byte the V11 one. The lanes section sits above the steps: one row per actor (name, role, isolation), one
 * cell per step in run order, each a link to the step card coloured by its status; hand-overs are marked between the
 * cells they fall at. Step cards get a left border in their actor's colour. Zero model calls. */
export type ReportActor = {
  name: string;
  role: string;
  isolation: string;
  turns: number;
  steps: string[];
};
export type ReportActors = {
  list: ReportActor[];
  switches: { at: string; from: string; to: string; why: string; step: number }[];
};
export type V12Report = Omit<QaReport, 'steps'> & {
  actors?: ReportActors;
  steps: (QaReport['steps'][number] & { actor?: string })[];
};

export async function writeV12Report(
  out: string,
  result: any,
  trace: any[],
  views: View[],
  captures: VisualCapture[],
  observations: any[],
  review?: RunReview,
  heals: any[] = [],
  actors?: { list: any[]; switches: any[] },
) {
  const report = buildQaReport({
    result,
    trace,
    views,
    captures,
    observations,
    review,
    heals,
  }) as unknown as V12Report;
  // A tester limitation is the tester's (no mailbox, no such capability), not the site's: the V11 model words both the same.
  if (result?.category === 'tester_limitation' && /^Blocked by the site/.test(report.headline))
    report.headline = report.headline.replace(
      /^Blocked by the site/,
      'Blocked: the tester could not do this',
    );
  // Page errors of the site's own code (src/evidence/page-errors.ts; the mobile engine writes the same records): the run page's error card.
  if (Array.isArray(result?.appErrors) && result.appErrors.length)
    (report as any).appErrors = result.appErrors.slice(0, 20);
  const multi = actors && actors.list.length > 1;
  if (multi) {
    const byId = new Map(trace.map((t) => [t.id, t.actor as string | undefined]));
    for (const s of report.steps) {
      const a = byId.get(s.id);
      if (a) s.actor = a;
    }
    report.actors = {
      list: actors.list.map((a) => ({
        name: String(a.name),
        role: String(a.role ?? 'tester'),
        isolation: String(a.isolation ?? 'tab'),
        turns: Number(a.turns ?? 0),
        steps: report.steps.filter((s) => s.actor === a.name).map((s) => s.id),
      })),
      switches: actors.switches.map((x) => ({
        at: String(x.at ?? ''),
        from: String(x.from),
        to: String(x.to),
        why: String(x.why ?? ''),
        step: Number(x.step ?? 0),
      })),
    };
  }
  await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 1), { mode: 0o600 });
  await writeFile(
    join(out, 'report.html'),
    multi
      ? withActorLanes(renderQaReportHtml(report as QaReport), report)
      : renderQaReportHtml(report as QaReport),
    { mode: 0o600 },
  );
  return report;
}

const esc = (s: unknown) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
const LANE_COLOURS = ['#3056d3', '#b7791f', '#1f8a70', '#a23b72', '#5b5f97', '#c0392b'];
const laneClass = (i: number) => `lane-${i % LANE_COLOURS.length}`;

/** Inject the lanes section (and its TOC link) before the steps section, and tint each step card by its actor. */
export function withActorLanes(html: string, r: V12Report) {
  const actors = r.actors;
  if (!actors || actors.list.length < 2) return html;
  const idx = new Map(actors.list.map((a, i) => [a.name, i]));
  const css = `\n.lanes{overflow-x:auto;-webkit-overflow-scrolling:touch}.lanes table{border-collapse:separate;border-spacing:0 6px;min-width:100%}.lanes th{text-align:left;padding:0 12px 0 0;white-space:nowrap;font-weight:600}
.lanes th .small{font-weight:400}.lanes td{padding:0 2px;height:22px}.lanes a.cell{display:block;width:16px;height:16px;border-radius:4px;background:var(--open-bg);border:2px solid transparent}
.lanes a.cell.passed{background:var(--pass-bg);border-color:var(--pass)}.lanes a.cell.failed{background:var(--fail-bg);border-color:var(--fail)}.lanes a.cell.skipped,.lanes a.cell.open{border-color:var(--open)}
.lanes td.switch{width:8px}.lanes td.switch span{display:block;width:2px;height:22px;background:var(--warn);margin:0 auto}.lanes .legend{display:flex;gap:14px;flex-wrap:wrap;margin-top:8px}
${LANE_COLOURS.map((c, i) => `.lane-${i} .mark,.lane-${i}.mark{background:${c}}article.step.lane-${i}{border-left:4px solid ${c}}`).join('')}
.mark{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:-1px}\n`;
  const switchAt = new Map<number, typeof actors.switches>();
  for (const s of actors.switches) {
    const list = switchAt.get(s.step) ?? [];
    list.push(s);
    switchAt.set(s.step, list);
  }
  const cellsFor = (name: string) =>
    r.steps
      .map((s, i) => {
        const sw = switchAt.get(i)?.length
          ? `<td class="switch" title="${esc(
              switchAt
                .get(i)!
                .map((x) => `${x.from} → ${x.to}: ${x.why}`)
                .join('\n'),
            )}"><span></span></td>`
          : '';
        return (
          sw +
          (s.actor === name
            ? `<td><a class="cell ${esc(s.status)}" href="#step-${esc(s.id)}" title="${esc(`${i + 1}. ${s.label} (${s.status})`)}"></a></td>`
            : '<td></td>')
        );
      })
      .join('');
  const rows = actors.list
    .map(
      (a) =>
        `<tr class="${laneClass(idx.get(a.name)!)}"><th><span class="mark"></span>${esc(a.name)} <span class="small muted">${esc(a.role)} · ${esc(a.isolation)} · ${a.steps.length} step${a.steps.length === 1 ? '' : 's'}</span></th>${cellsFor(a.name)}</tr>`,
    )
    .join('');
  const section = `<section id="actors"><h2>Actors (${actors.list.length})</h2><div class="card lanes"><table><tbody>${rows}</tbody></table>
<div class="legend small muted"><span>Each cell is a step in run order; click it to jump to the step.</span>${actors.switches.length ? `<span>Hand-overs: ${actors.switches.map((x) => `${esc(x.from)} → ${esc(x.to)}`).join(', ')}</span>` : ''}</div></div></section>\n`;
  let outHtml = html
    .replace('</style>', css + '</style>')
    .replace('<section id="steps">', section + '<section id="steps">')
    .replace('<a href="#steps">', `<a href="#actors">Actors</a><a href="#steps">`);
  for (const s of r.steps) {
    if (s.actor && idx.has(s.actor))
      outHtml = outHtml.replace(
        `<article class="card step ${esc(s.status)}" id="step-${esc(s.id)}">`,
        `<article class="card step ${esc(s.status)} ${laneClass(idx.get(s.actor)!)}" id="step-${esc(s.id)}" data-actor="${esc(s.actor)}">`,
      );
  }
  return outHtml;
}
