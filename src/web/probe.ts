/** Reading the page without acting on it: probes and extraction. */
import { type View } from '../evidence/evidence.js';
import { dependencyIds } from '../protocol/controller.js';
import { mediaReading } from './media.js';
import { resolveRef, extractItems } from './browser/observe.js';
import { openAIRedact } from '../common/redact.js';
import { type Observation, type Evidence, type Verdicts, type Actors } from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';

export const runProbe = async (
  run: Observation & Evidence & Verdicts & Actors & BrowserSession,
  op: any,
  view: View,
) => {
  dependencyIds(run.contract, op.requirements ?? []);
  const readings: any[] = [];
  for (const p of op.probes) {
    let value: string | null = null,
      error: string | undefined;
    try {
      if (p.kind === 'media') value = await mediaReading(run, p.ref);
      else if (p.kind === 'url') {
        const u = new URL(run.page!.url());
        value =
          p.param === null
            ? (u.pathname + u.search).slice(0, 400)
            : u.searchParams.has(p.param)
              ? u.searchParams.getAll(p.param).join(',')
              : null;
      } else {
        const el = await resolveRef(run.page!, p.ref);
        try {
          value = await el.evaluate((e: any, prop: string) => {
            const ctl = e.tagName === 'LABEL' && e.control ? e.control : e;
            const cs = getComputedStyle(e),
              r = e.getBoundingClientRect();
            switch (prop) {
              case 'text':
                return (e.innerText ?? e.textContent ?? '')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 400);
              case 'value':
                return ctl.type === 'password'
                  ? '[PRIVATE]'
                  : ctl.tagName === 'SELECT'
                    ? (ctl.selectedOptions[0]?.label ?? '')
                    : String(ctl.value ?? '');
              case 'checked':
                return String(
                  ctl.checked === true ||
                    ctl.getAttribute('aria-checked') === 'true' ||
                    ctl.getAttribute('aria-pressed') === 'true',
                );
              case 'selected':
                return String(
                  ctl.selected === true ||
                    ctl.getAttribute('aria-selected') === 'true' ||
                    ctl.getAttribute('aria-current') === 'true' ||
                    ctl.getAttribute('aria-current') === 'page',
                );
              case 'expanded':
                return String(
                  ctl.getAttribute('aria-expanded') === 'true' ||
                    (ctl.tagName === 'DETAILS' && ctl.open),
                );
              case 'disabled':
                return String(!!ctl.disabled || ctl.getAttribute('aria-disabled') === 'true');
              case 'visible':
                return String(
                  r.width > 0 &&
                    r.height > 0 &&
                    cs.display !== 'none' &&
                    cs.visibility !== 'hidden',
                );
            }
            return null;
          }, p.property);
        } finally {
          await el.dispose().catch(() => {});
        }
      }
    } catch (e) {
      error = openAIRedact(String(e)).slice(0, 200);
    }
    const exp = p.expect;
    let pass: boolean | undefined;
    if (exp && !error) {
      pass = true;
      if (exp.equals !== undefined)
        pass = pass && value !== null && run.normText(value) === run.normText(exp.equals);
      if (exp.contains !== undefined)
        pass = pass && value !== null && run.normText(value).includes(run.normText(exp.contains));
    }
    readings.push({
      probe:
        p.kind === 'url'
          ? { url: p.param ?? '(path+query)' }
          : {
              ref: p.ref,
              property: p.property,
              target: (() => {
                const e = run.fullIndex.find((x) => x.ref === p.ref);
                return e ? (e.name || e.text).slice(0, 80) : undefined;
              })(),
            },
      value,
      ...(exp ? { expect: exp, pass } : {}),
      ...(error ? { error } : {}),
    });
  }
  const entry = {
    id: 'p' + run.probeCount++,
    op: 'probe',
    ...(run.actors.length > 1 ? { actor: run.actors[run.active].name } : {}),
    action: { type: 'probe' },
    caption: (run.actors.length > 1 ? '[' + run.actors[run.active].name + '] ' : '') + op.purpose,
    requirements: op.requirements ?? [],
    before: view.id,
    after: view.id,
    url: run.page!.url(),
    tab: run.pages.indexOf(run.page!),
    at: new Date().toISOString(),
    status: 'observed',
    actual: { driver: 'engine-probe', readings },
  };
  run.trace.push(entry);
  return entry;
};

export const runExtract = async (run: Evidence & BrowserSession, op: any) => {
  const r = await extractItems(run.page!, op.ref, op.limit ?? 8);
  run.finds.push({ kind: 'extract', purpose: op.purpose, ...r });
  return r;
};
