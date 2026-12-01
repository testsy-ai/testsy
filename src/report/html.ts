/** report.html: the run's report rendered from report.json. */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { View, VisualCapture } from '../evidence/evidence.js';
import type { RunReview } from './review.js';
import {
  buildQaReport,
  type QaReport,
  type ReportStep,
  type PctBox,
  type Verdict,
} from './model.js';

/** Run report: builds the standard report object (report.json, schema qa-report/1) and renders report.html from it.
 * One responsive page for phone and desktop: verdict, metrics, review video, requirement verdicts with linked evidence,
 * captured values over their screenshot region, the step timeline with before/after screenshots, UI warnings, warm
 * replay and observations. Zero model calls. */
export async function writeRunReport(
  out: string,
  result: any,
  trace: any[],
  views: View[],
  captures: VisualCapture[],
  observations: any[],
  review?: RunReview,
  heals: any[] = [],
) {
  const report = buildQaReport({ result, trace, views, captures, observations, review, heals });
  await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 1), { mode: 0o600 });
  await writeFile(join(out, 'report.html'), renderQaReportHtml(report), { mode: 0o600 });
  return report;
}

const esc = (s: unknown) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
const VERDICT: Record<Verdict, string> = {
  passed: 'Passed',
  failed: 'Failed',
  blocked: 'Blocked by site',
  inconclusive: 'Inconclusive',
  error: 'Engine error',
};
/** Platform wording: one report model, worded for a web page or an app. Reports written before request.platform existed are web. */
const isApp = (r: QaReport) => r.request.platform === 'ios' || r.request.platform === 'android';
const words = (r: QaReport) =>
  isApp(r)
    ? {
        blocked: 'Blocked by app',
        actions: 'device actions',
        noActions: 'No device actions.',
        pointer: 'tap',
        observations: 'screen observations',
        where: 'Screen',
        video: 'Screen recording of the device',
        subject: r.request.platform === 'ios' ? 'iOS app' : 'Android app',
      }
    : {
        blocked: 'Blocked by site',
        actions: 'browser actions',
        noActions: 'No browser actions.',
        pointer: 'click',
        observations: 'page observations',
        where: 'URL',
        video: 'Edited browser motion with captions at actual speed',
        subject: 'Site',
      };
const verdictLabel = (r: QaReport) =>
  r.verdict === 'blocked' ? words(r).blocked : VERDICT[r.verdict];
const readByLabel: Record<string, string> = {
  'page-text': 'read from the page text',
  'ui-tree': "read from the app's accessibility tree",
  screenshot: 'read from the screenshot (content not in the page text or accessibility tree)',
};
const chip = (cls: string, text: string) => `<span class="chip ${cls}">${esc(text)}</span>`;
const outcomeChip = (o: 'pass' | 'fail' | 'open', status: string) =>
  chip(o, status.replace(/_/g, ' '));
const stepChip = (s: string) =>
  chip(s === 'passed' ? 'pass' : s === 'failed' ? 'fail' : 'open', s || '—');
const dur = (ms: number) =>
  ms < 60000
    ? `${(ms / 1000).toFixed(1)} s`
    : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`;
const money = (v: number | null) => (v == null ? '—' : `$${v.toFixed(v < 0.1 ? 4 : 2)}`);
const box = (b: PctBox | null, cls = 'box') =>
  b
    ? `<span class="${cls}" style="left:${b.left}%;top:${b.top}%;width:${b.width}%;height:${b.height}%"></span>`
    : '';
const figure = (path: string, alt: string, overlay = '', caption = '') =>
  `<figure><a class="shot" href="${esc(path)}" target="_blank" rel="noopener"><img src="${esc(path)}" alt="${esc(alt)}" loading="lazy">${overlay}</a>${caption ? `<figcaption>${caption}</figcaption>` : ''}</figure>`;

const CSS = `
:root{--bg:#f6f7f9;--panel:#fff;--text:#1b1f24;--muted:#667085;--line:#e4e7ec;--accent:#3056d3;--code:#f2f4f7;
--pass:#137a3f;--pass-bg:#e3f4ea;--fail:#b42318;--fail-bg:#fde8e7;--warn:#9a5b00;--warn-bg:#fdf1dc;--open:#475467;--open-bg:#eef0f3;--info:#1f5fb8;--info-bg:#e5effc}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--panel:#1a1e24;--text:#e7e9ec;--muted:#98a2b3;--line:#2b313a;--accent:#8fa8ff;--code:#14181d;
--pass:#6fd49a;--pass-bg:#163525;--fail:#ff8a80;--fail-bg:#3b1a19;--warn:#f5c26b;--warn-bg:#3a2c12;--open:#c0c6d0;--open-bg:#252b33;--info:#8fb8ff;--info-bg:#172a45}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;overflow-wrap:anywhere}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:1100px;margin:0 auto;padding:20px 16px 56px}
h1{font-size:24px;line-height:1.25;margin:6px 0}h2{font-size:18px;margin:0 0 12px}h3{font-size:15px;margin:18px 0 8px}
.muted{color:var(--muted)}.small{font-size:13px}
section{margin-top:28px;scroll-margin-top:64px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.hero{border-left:6px solid var(--open)}.hero.v-passed{border-left-color:var(--pass)}.hero.v-failed,.hero.v-error{border-left-color:var(--fail)}.hero.v-blocked,.hero.v-inconclusive{border-left-color:var(--warn)}
.verdict{display:inline-block;padding:3px 12px;border-radius:999px;font-weight:700;font-size:13px;letter-spacing:.02em;text-transform:uppercase}
.verdict.v-passed{background:var(--pass-bg);color:var(--pass)}.verdict.v-failed,.verdict.v-error{background:var(--fail-bg);color:var(--fail)}.verdict.v-blocked,.verdict.v-inconclusive{background:var(--warn-bg);color:var(--warn)}
.chip{display:inline-block;padding:1px 9px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
.chip.pass{background:var(--pass-bg);color:var(--pass)}.chip.fail{background:var(--fail-bg);color:var(--fail)}.chip.open{background:var(--open-bg);color:var(--open)}.chip.warn{background:var(--warn-bg);color:var(--warn)}.chip.info{background:var(--info-bg);color:var(--info)}
.ref{display:inline-block;padding:1px 8px;margin:2px 4px 2px 0;border:1px solid var(--line);border-radius:6px;font-size:12px;font-family:ui-monospace,Menlo,monospace}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-top:12px}
.metric{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px 12px}.metric b{display:block;font-size:18px}.metric span{font-size:12px;color:var(--muted)}
nav.toc{position:sticky;top:0;z-index:5;background:var(--bg);padding:10px 0;margin-top:16px;display:flex;gap:6px;overflow-x:auto;-webkit-overflow-scrolling:touch;border-bottom:1px solid var(--line)}
nav.toc a{white-space:nowrap;padding:5px 12px;border:1px solid var(--line);border-radius:999px;background:var(--panel);color:var(--text);font-size:13px}
details.scenario summary,details.more summary{cursor:pointer;color:var(--accent);margin-top:8px}
.scenario-text{white-space:pre-wrap;margin-top:8px;background:var(--code);border-radius:8px;padding:10px 12px}
.list{display:flex;flex-direction:column;gap:10px}
.item-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.item-head .id{font-family:ui-monospace,Menlo,monospace;font-size:12px;color:var(--muted)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px}
.value{white-space:pre-wrap;font-family:ui-monospace,Menlo,monospace;font-size:13px;background:var(--code);border-radius:8px;padding:8px 10px;margin:8px 0;max-height:220px;overflow:auto}
figure{margin:8px 0 0}figcaption{font-size:12px;color:var(--muted);margin-top:4px}
.shot{position:relative;display:block;line-height:0;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:#fff}
.shot img{width:100%;height:auto;display:block}
.box{position:absolute;border:2px solid #e11d48;box-shadow:0 0 0 1px #fff;pointer-events:none}
.click{position:absolute;width:16px;height:16px;margin:-8px 0 0 -8px;border:2px solid #e11d48;border-radius:50%;background:rgba(225,29,72,.25);box-shadow:0 0 0 2px #fff;pointer-events:none}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:10px}.focus{max-width:360px}
.step .num{width:24px;height:24px;border-radius:50%;background:var(--open-bg);color:var(--open);font-size:12px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;flex:none}
.step.failed .num{background:var(--fail-bg);color:var(--fail)}.step.passed .num{background:var(--pass-bg);color:var(--pass)}
.facts{margin:6px 0 0;padding:0;list-style:none;font-size:14px}.facts li{margin:2px 0}.facts b{font-weight:600}
pre{white-space:pre-wrap;margin:8px 0 0;font-size:12px;background:var(--code);border-radius:8px;padding:8px 10px;max-height:320px;overflow:auto}
.tbl{overflow-x:auto;-webkit-overflow-scrolling:touch;border:1px solid var(--line);border-radius:10px;background:var(--panel)}
table{border-collapse:collapse;width:100%;min-width:520px}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top;font-size:14px}th{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}tr:last-child td{border-bottom:0}
video{width:100%;max-height:72vh;border-radius:10px;border:1px solid var(--line);background:#000;display:block}
footer{margin-top:36px;font-size:12px;color:var(--muted)}footer p{margin:4px 0}
@media (max-width:640px){.wrap{padding:14px 12px 48px}h1{font-size:20px}.pair{grid-template-columns:1fr}.grid{grid-template-columns:1fr}.metric b{font-size:16px}}
@media print{nav.toc{display:none}.card,.metric{break-inside:avoid}}`;

const mmss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
function stepCard(s: ReportStep, pointer = 'click') {
  const facts: string[] = [];
  if (s.requirements.length)
    facts.push(
      `<li><b>Requirements:</b> ${s.requirements.map((r) => `<span class="ref">${esc(r)}</span>`).join('')}</li>`,
    );
  if (s.url) facts.push(`<li class="small muted">${esc(s.url)}</li>`);
  if (s.targetCheck)
    facts.push(
      `<li><b>Target check:</b> ${chip(s.targetCheck.status === 'confirmed' ? 'pass' : s.targetCheck.status === 'incorrect' ? 'fail' : 'open', s.targetCheck.status)} ${esc(s.targetCheck.observed)}${s.targetCheck.fullScreen ? ' <span class="muted">(judged on the full screenshot)</span>' : ''}</li>`,
    );
  if (s.effect)
    facts.push(`<li><b>Effect:</b> ${esc(s.effect.assessment)} — ${esc(s.effect.evidence)}</li>`);
  if (s.changes) {
    const c = s.changes,
      parts = [
        c.screen && `screen ${c.screen}`,
        c.appeared.length && `appeared: ${c.appeared.slice(0, 4).join(', ')}`,
        c.disappeared.length && `gone: ${c.disappeared.slice(0, 4).join(', ')}`,
        ...c.values.slice(0, 3).map((v) => `${v.element}: “${v.from}” → “${v.to}”`),
      ].filter(Boolean);
    if (parts.length)
      facts.push(`<li class="small"><b>Changed:</b> ${esc(parts.join(' · '))}</li>`);
  }
  if (s.receipt?.error) facts.push(`<li><b>Error:</b> ${esc(s.receipt.error)}</li>`);
  if (s.warmStep) facts.push(`<li class="small muted">Warm step ${esc(s.warmStep)}</li>`);
  const imgs = [
    s.before
      ? figure(
          s.before.path,
          `${s.id} before`,
          s.before.marker
            ? `<span class="click" style="left:${s.before.marker.left}%;top:${s.before.marker.top}%"></span>`
            : '',
          `Before · ${esc(s.before.viewId)}${s.before.marker ? ` · ${pointer} marked` : ''}`,
        )
      : '',
    s.after ? figure(s.after.path, `${s.id} after`, '', `After · ${esc(s.after.viewId)}`) : '',
  ].filter(Boolean);
  return `<article class="card step ${esc(s.status)}" id="step-${esc(s.id)}">
<div class="item-head"><span class="num">${s.index + 1}</span>${stepChip(s.status)}<span class="chip info">${esc(s.kind)}</span><span class="id">${esc(s.id)}</span>${s.videoAt != null ? `<a class="ref" href="#video" onclick="var v=document.querySelector('#video video');if(v){v.currentTime=${s.videoAt.toFixed(1)};v.play();}">▶ ${mmss(s.videoAt)}</a>` : ''}</div>
<div style="margin-top:6px;font-weight:600">${esc(s.label)}</div>${s.detail ? `<div class="small muted">${esc(s.detail)}</div>` : ''}
${facts.length ? `<ul class="facts">${facts.join('')}</ul>` : ''}
${imgs.length ? `<div class="pair" style="margin-top:8px">${imgs.join('')}</div>` : ''}
${s.focus ? `<div class="focus">${figure(s.focus.path, `${s.id} control`, s.focus.box ? box(s.focus.box) : '', 'Control acted on, outlined (saved before the action)')}</div>` : ''}
<details class="more"><summary>Technical details</summary><pre>${esc(JSON.stringify({ action: s.action, receipt: s.receipt, at: s.at }, null, 1))}</pre></details></article>`;
}

export function renderQaReportHtml(r: QaReport) {
  const m = r.metrics,
    v = r.verdict,
    w0 = words(r);
  const sections: [string, string, string][] = [];
  if (r.media.reviewVideo || r.media.reviewUnavailable)
    sections.push([
      'video',
      'Review video',
      r.media.reviewVideo
        ? `<video controls preload="metadata" playsinline src="${esc(r.media.reviewVideo.path)}">${r.media.captions ? `<track kind="captions" srclang="en" label="Steps" src="${esc(r.media.captions)}" default>` : ''}</video><p class="small muted">${esc(w0.video)}${r.media.reviewVideo.durationSec > 0 ? ` (${r.media.reviewVideo.durationSec.toFixed(1)} s)` : ''}. <a download href="${esc(r.media.reviewVideo.path)}">Download</a>${r.media.rawVideos.length ? ` · Raw recordings: ${r.media.rawVideos.map((p) => `<a href="${esc(p)}">${esc(p.split('/').pop())}</a>`).join(', ')}` : ''}</p>`
        : `<p class="muted">Review video unavailable: ${esc(r.media.reviewUnavailable)}</p>`,
    ]);
  sections.push([
    'requirements',
    `Requirements (${m.requirements.verified}/${m.requirements.total} verified)`,
    r.requirements.length
      ? `<div class="list">${r.requirements
          .map(
            (q) => `<article class="card" id="req-${esc(q.id)}">
<div class="item-head">${outcomeChip(q.outcome, q.status)}<span class="id">${esc(q.id)}</span><span class="chip open">${esc(q.kind)}</span></div>
<div style="margin-top:6px;font-weight:600">${esc(q.requirement)}</div>${q.reason ? `<p class="small" style="margin:6px 0 0">${esc(q.reason)}</p>` : ''}
${q.evidence.length ? `<div style="margin-top:6px">${q.evidence.map((e) => (e.anchor ? `<a class="ref" href="#${esc(e.anchor)}">${esc(e.label)}</a>` : e.path ? `<a class="ref" href="${esc(e.path)}" target="_blank" rel="noopener">${esc(e.label)}</a>` : `<span class="ref">${esc(e.label)}</span>`)).join('')}</div>` : ''}</article>`,
          )
          .join('')}</div>`
      : '<p class="muted">No checklist.</p>',
  ]);
  if (r.captures.length)
    sections.push([
      'captures',
      `Captured values (${r.captures.length})`,
      `<div class="grid">${r.captures
        .map(
          (c) => `<article class="card" id="cap-${esc(c.id)}">
<div class="item-head"><span class="id">${esc(c.id)}</span><b>${esc(c.name)}</b></div><div class="small muted">${esc(c.subject)}${c.property ? ` · ${esc(c.property)}` : ''}</div>
<div class="value">${esc(c.value)}</div>
<div class="small">${c.requirements.map((q) => `<a class="ref" href="#req-${esc(q)}">${esc(q)}</a>`).join('')}<span class="muted">${esc(readByLabel[c.readBy] ?? c.readBy)}</span></div>
${c.shot ? figure(c.shot.path, `${c.id} source`, box(c.region), `${esc(c.shot.viewId)}${c.region ? ' · region outlined' : ''}`) : ''}</article>`,
        )
        .join('')}</div>`,
    ]);
  sections.push([
    'steps',
    `Steps (${r.steps.length})`,
    r.steps.length
      ? `<div class="list">${r.steps.map((s) => stepCard(s, w0.pointer)).join('')}</div>`
      : `<p class="muted">${esc(w0.noActions)}</p>`,
  ]);
  const u = r.uiWarnings;
  if (u.enabled)
    sections.push([
      'ui',
      `UI warnings (${u.items.length})`,
      `<p class="small muted">Do not affect the test result · ${u.statesChecked} page state(s) checked · ${u.visionLooks} vision look(s)${u.notInspected ? ` · ${u.notInspected} not inspected before the run ended` : ''}</p>
${
  u.items.length
    ? `<div class="grid">${u.items
        .map(
          (
            w,
          ) => `<article class="card" id="ui-${esc(w.id)}"><div class="item-head">${chip(w.severity === 'major' || w.severity === 'critical' ? 'fail' : 'warn', w.severity || 'warning')}<b>${esc(w.kind)}</b><span class="id">${esc(w.id)}</span></div>
<p style="margin:6px 0">${esc(w.description)}</p><ul class="facts small"><li><b>Control:</b> ${esc(w.control)}</li><li><b>Evidence:</b> ${esc(w.evidence)}</li><li><b>Found by:</b> ${esc(w.source)}</li>
${w.atRisk ? `<li>${chip('fail', 'affects the request')} ${esc(w.requirementIds.join(', '))}</li>` : ''}${w.seenOn.length ? `<li><b>Seen on:</b> ${esc(w.seenOn.join(', '))}</li>` : ''}</ul>
${w.crop ? figure(w.crop, `${w.id} crop`) : ''}</article>`,
        )
        .join('')}</div>`
    : '<p>No visible UI defects found in the inspected page states (not a certification of the page).</p>'
}`,
    ]);
  if (r.warm) {
    const w = r.warm;
    sections.push([
      'warm',
      'Warm replay',
      `<div class="card"><ul class="facts"><li><b>Policy:</b> ${esc(w.policy)} · ${w.steps} saved steps · completed: ${esc(w.completed)}</li><li><b>Checkpoint misses:</b> ${w.checkpointMisses} · <b>vision checks accepted:</b> ${esc(w.visionCheckRate)} · <b>full-screen locates:</b> ${esc(w.locateRate)}</li></ul></div>
${w.replay.length ? `<h3>Replayed steps</h3><div class="tbl"><table><tr><th>Step</th><th>Intent</th><th>How the element was found</th><th>Checkpoint</th></tr>${w.replay.map((x) => `<tr><td>${esc(x.step)}</td><td>${esc(x.intent)}</td><td>${esc(x.basis)}</td><td>${esc(x.checkpoint)}</td></tr>`).join('')}</table></div>` : ''}
${w.handedToController.length ? `<h3>Handed to the AI controller</h3><div class="list">${w.handedToController.map((f) => `<div class="card"><div class="item-head"><span class="id">${esc(f.step)}</span><span class="small muted">${esc(f.observation)}</span></div><div>${esc(f.reason)}</div><details class="more"><summary>Detail</summary><pre>${esc(f.detail)}</pre></details></div>`).join('')}</div>` : ''}
${
  w.visionChecks.length
    ? `<h3>Vision checks</h3><div class="grid">${w.visionChecks
        .map(
          (
            h,
          ) => `<div class="card"><div class="item-head"><span class="id">${esc(h.step)}</span>${chip(h.accepted ? 'pass' : 'open', h.accepted ? 'accepted ' + h.accepted : 'not accepted')}<span class="small muted">${esc(h.kind)}</span></div>
${h.saved ? figure(h.saved, 'saved', '', 'Saved') : ''}${h.current ? figure(h.current, 'current', '', 'Current') : ''}${h.candidates.length ? `<div class="pair">${h.candidates.map((c) => figure(c, 'candidate')).join('')}</div>` : ''}<p class="small muted">${esc(h.note)}</p></div>`,
        )
        .join('')}</div>`
    : ''
}`,
    ]);
  }
  if (r.observations.length)
    sections.push([
      'observations',
      `Observations (${r.observations.length})`,
      `<details class="more"><summary>Show the ${r.observations.length} ${esc(w0.observations)}</summary><div class="tbl" style="margin-top:8px"><table><tr><th>View</th><th>${esc(w0.where)}</th><th>Elements listed / total</th><th>Canvas / iframe / shadow</th><th>Dialogs</th></tr>
${r.observations.map((o) => `<tr><td>${esc(o.id)}</td><td>${esc(o.url)}</td><td>${esc(o.listed)} / ${esc(o.total)}</td><td>${esc(o.canvases)} / ${esc(o.iframes)} / ${esc(o.shadowRoots)}</td><td>${esc(o.dialogs.join('; '))}</td></tr>`).join('')}</table></div></details>`,
    ]);
  const metric = (value: string, label: string) =>
    `<div class="metric"><b>${value}</b><span>${esc(label)}</span></div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(verdictLabel(r))} · QA report</title><style>${CSS}</style></head><body><div class="wrap">
<header class="card hero v-${v}"><div class="item-head"><span class="verdict v-${v}">${esc(verdictLabel(r))}</span><span class="small muted">${esc(r.engine.name.toUpperCase())} · ${esc(r.engine.mode)} run${r.category ? ` · ${esc(r.category)}` : ''}${r.request.device ? ` · ${esc(r.request.device.name)} ${r.request.device.width}×${r.request.device.height}${r.request.device.touch ? ' touch' : ''}` : ''}</span></div>
<h1>${esc(r.headline)}</h1><div class="small">${r.request.app ? `${esc(w0.subject)} <b>${esc(r.request.app.id)}</b>${r.request.app.build ? ` · build ${esc(r.request.app.build.slice(0, 12))}` : ''}` : /^https?:\/\//i.test(r.request.url) ? `<a href="${esc(r.request.url)}" target="_blank" rel="noopener">${esc(r.request.url)}</a>` : esc(r.request.url)}</div>${r.egress ? `<div class="small">Egress: ${esc(r.egress.mode === 'proxy' ? 'static proxy' + (r.egress.exit ? ' (' + r.egress.exit + ')' : '') : 'direct')} — ${esc(r.egress.reason)}</div>` : ''}
<details class="scenario"${r.request.scenario.length < 400 ? ' open' : ''}><summary>Requirement</summary><div class="scenario-text">${esc(r.request.scenario)}</div></details></header>
<div class="metrics">${metric(`${m.requirements.verified}/${m.requirements.total}`, 'requirements verified')}${metric(dur(m.durationMs), 'duration')}${metric(String(m.browserActions ?? '—'), w0.actions)}${metric(String(m.modelCalls ?? '—'), 'model calls')}${metric(money(m.costUsd), 'cost (token accounting)')}${metric(String(r.uiWarnings.items.length), 'UI warnings')}${r.siteErrors ? metric(String(r.siteErrors), 'site errors seen') : ''}</div>
<nav class="toc">${sections.map(([id, title]) => `<a href="#${id}">${esc(title.replace(/ \(.*\)$/, ''))}</a>`).join('')}</nav>
${sections.map(([id, title, body]) => `<section id="${id}"><h2>${esc(title)}</h2>${body}</section>`).join('\n')}
<footer>${r.notes.map((n) => `<p>${esc(n)}</p>`).join('')}<p>Report object: <a href="report.json">report.json</a> (${esc(r.schema)}) · generated ${esc(r.generatedAt)}</p></footer>
</div></body></html>`;
}
