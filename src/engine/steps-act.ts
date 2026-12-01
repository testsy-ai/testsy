/** The controller's next step, when it changes something: one action, a batch of actions, a service call. */
import { persist } from './audit.js';
import {
  type TurnContext,
  type Flow,
  type RunBasics,
  type ModelCalls,
  type Services,
  type Observation,
  type Evidence,
  type Verdicts,
  type LoopState,
  type WarmReplay,
  type SurfaceAccess,
} from './context.js';
import { pageChanges } from '../evidence/changes.js';
import { reverify } from './warm-outcome.js';
import { openAIRedact } from '../common/redact.js';
import { READ_ONLY_OPS } from '../protocol/controller.js';
import { fatal } from './warm-visual.js';

export const stepService = async (
  run: RunBasics & ModelCalls & Services & Observation & Evidence & Verdicts & LoopState,
  turn: TurnContext,
): Promise<Flow> => {
  const { trace, events, save } = run;
  const { next } = turn;
  if (next.type === 'service') {
    // V12
    if (!run.services.catalog.length) {
      run.consecutiveInvalid++;
      run.feedback = {
        invalidDecision: ['This run has no services'],
        instruction: 'Return a browser operation.',
      };
      await persist(run);
      return 'continue';
    }
    // Await re-call guard (owner note 2026-10-18): the same service.action asked again right after a successful answer, with
    // no browser action in between, is refused once — the controller already has what it asked for.
    {
      const key = next.service + '.' + next.action,
        acts = trace.filter((t) => t.op === 'act').length;
      if (
        run.lastService &&
        run.lastService.key === key &&
        run.lastService.acts === acts &&
        !run.lastService.refused
      ) {
        run.lastService.refused = true;
        run.feedback = {
          operation: 'service-refused',
          service: next.service,
          action: next.action,
          instruction:
            'You already asked ' +
            key +
            ' and it answered (see services): use that answer on the site — fill the code, open the link — instead of asking again. Ask again only if another message is expected; if so, repeat the call and say why in prompt.',
        };
        await persist(run);
        return 'continue';
      }
    }
    const x = await run.services.call(
      {
        service: next.service,
        action: next.action,
        prompt: next.prompt,
        params: Object.fromEntries(
          (next.params ?? []).map((p: { name: string; value: string }) => [p.name, p.value]),
        ),
        timeoutMs: next.timeoutMs,
      },
      run.view.id,
    );
    events.push({
      at: x.startedAt,
      kind: 'service',
      id: x.id,
      service: x.service,
      action: x.action,
      ok: x.response.ok,
      elapsedMs: x.elapsedMs,
      requirements: next.requirements,
      purpose: next.purpose,
    });
    await save('service-exchanges.json', run.services.evidence());
    if (x.response.ok) {
      run.serviceFailures = 0;
      run.lastService = {
        key: x.service + '.' + x.action,
        acts: trace.filter((t) => t.op === 'act').length,
        refused: false,
      };
      run.feedback = {
        operation: 'service',
        exchange: x.id,
        service: x.service,
        action: x.action,
        ok: true,
        answer: x.response.answer,
        extracted: x.response.extracted,
        ...(x.response.evidence ? { evidence: x.response.evidence } : {}),
        instruction:
          'The service-agent answered. Use extracted.links / extracted.codes for exact values; act on them in the browser now (open a link, fill a code). Cite evidence ' +
          x.id +
          ' when a requirement is about this message.',
      };
    } else {
      run.serviceFailures++;
      run.feedback = {
        operation: 'service-failed',
        exchange: x.id,
        service: x.service,
        action: x.action,
        ok: false,
        error: x.response.error,
        instruction:
          run.serviceFailures >= 2
            ? 'This service failed twice in a row. Do not call it again: check the site for an error or a resend control once, otherwise stop with the blocker.'
            : 'The service could not answer. Check the site did what sends the message (a confirmation, no validation error), then retry once; if it fails again, stop with the blocker.',
      };
      if (run.serviceFailures >= 3) {
        run.category = 'evidence_failure';
        run.error =
          'Service ' +
          x.service +
          '.' +
          x.action +
          ' failed three times in a row: ' +
          String(x.response.error).slice(0, 200);
        await persist(run);
        return 'break';
      }
    }
    await persist(run);
    return 'continue';
  }
};

export const stepAct = async (
  run: RunBasics &
    ModelCalls &
    Observation &
    Evidence &
    Verdicts &
    LoopState &
    WarmReplay &
    SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  const { next } = turn;
  if (next.type === 'act') {
    run.idleTurns = 0;
    const beforeIndex = run.fullIndex,
      urlBefore = run.surface.url(),
      actedOn =
        'ref' in next.browser && next.browser.ref
          ? beforeIndex.find((e) => e.ref === (next.browser as any).ref)
          : undefined;
    const step = await run.surface.act(next, run.view);
    ({ view: run.view, observation: run.observation } = await run.surface.observe());
    const changes = pageChanges(
      beforeIndex,
      run.fullIndex,
      urlBefore,
      run.view.url,
      actedOn ??
        (step.resolvedRef ? beforeIndex.find((e) => e.ref === step.resolvedRef) : undefined),
    );
    step.changes = changes;
    if (await reverify(run)) {
      await persist(run);
      return 'continue';
    }
    run.feedback = {
      operation: 'action',
      action: step.id,
      receipt: step.receipt,
      changes,
      instruction:
        "Dispatch is not QA success. changes lists what the engine saw change (URL parameters, the acted-on control's state, elements that appeared/disappeared/changed state). If nothing relevant changed, the action may not have taken effect yet or may have been undone.",
    };
    await persist(run);
    return 'continue';
  }
};

export const stepBatch = async (
  run: RunBasics &
    ModelCalls &
    Observation &
    Evidence &
    Verdicts &
    LoopState &
    WarmReplay &
    SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  const { batches, guard, finds, events } = run;
  const { next } = turn;
  if (next.type === 'batch') {
    run.idleTurns = 0;
    const batch: any = { id: 'b' + batches.length, observation: run.view.id, operations: [] };
    batches.push(batch);
    let stop: string | undefined,
      index = 0;
    const batchBeforeIndex = run.fullIndex,
      batchUrlBefore = run.surface.url();
    try {
      for (; index < next.operations.length; index++) {
        guard();
        const op = next.operations[index];
        if (op.type === 'capture') {
          const { saved, view: v } = await run.surface.capture(op.captures, run.view);
          run.view = v;
          batch.operations.push({
            index,
            type: 'capture',
            status: 'saved',
            captures: saved.map((c) => ({ id: c.id, value: c.value.slice(0, 200) })),
          });
          continue;
        }
        if (op.type === 'capture_visual') {
          if (!run.visionActive)
            throw Error(
              'capture_visual is accepted only while visionActive=true; use capture with refs',
            );
          const r = await run.surface.captureVisual(op.captures, run.view);
          run.view = r.view;
          batch.operations.push({
            index,
            type: 'capture_visual',
            status: 'saved',
            captures: r.saved.map((c) => ({ id: c.id, value: c.value.slice(0, 200) })),
            ...(r.converted.length ? { readFromPage: r.converted } : {}),
          });
          continue;
        }
        if (op.type === 'probe') {
          try {
            const entry = await run.surface.probe(op, run.view);
            batch.operations.push({
              index,
              type: 'probe',
              status: 'read',
              probe: entry.id,
              readings: entry.actual.readings,
            });
          } catch (e) {
            if (fatal(e)) throw e;
            batch.operations.push({
              index,
              type: 'probe',
              status: 'failed',
              error: openAIRedact(String(e)).slice(0, 200),
            });
          }
          continue;
        }
        if (op.type === 'extract') {
          try {
            const r = await run.surface.extract(op);
            batch.operations.push({ index, type: 'extract', status: 'read', ...r });
          } catch (e) {
            if (fatal(e)) throw e;
            batch.operations.push({
              index,
              type: 'extract',
              status: 'failed',
              error: openAIRedact(String(e)).slice(0, 200),
            });
          }
          continue;
        }
        if (op.type === 'find') {
          const r = await run.surface.find(op.query);
          finds.push({ observation: run.view.id, ...r });
          batch.operations.push({ index, type: 'find', status: 'read', ...r });
          continue;
        }
        const tabsBefore = run.surface.tabCount(),
          urlBefore = run.surface.url();
        const step = await run.surface.act(op, run.view);
        batch.operations.push({
          index,
          type: 'act',
          status: step.status === 'failed' ? 'failed' : 'dispatched',
          action: step.id,
          receipt: step.receipt,
        });
        if (step.status === 'failed') {
          stop = step.error;
          index++;
          break;
        }
        // Read-only operations that follow an action read the live page, so a navigation or checkpoint only ends
        // the batch when a further action or capture would run on a page the controller has not seen.
        const restReadOnly = next.operations
          .slice(index + 1)
          .every((o: any) => READ_ONLY_OPS.has(o.type));
        if (run.surface.tabCount() > tabsBefore) {
          stop = 'A new tab opened; observe before continuing';
          index++;
          break;
        }
        if (step.receipt?.tabClosed) {
          stop = 'The tab closed itself; observe before continuing';
          index++;
          break;
        } // V12
        if ((step.receipt?.navigated || run.surface.url() !== urlBefore) && !restReadOnly) {
          stop = 'Navigation changed the page; observe before continuing';
          index++;
          break;
        }
        if (
          (op.checkpoint ||
            ['back', 'switch_tab', 'wait', 'open', 'revisit'].includes(op.browser.type)) &&
          !restReadOnly
        ) {
          stop = 'Checkpoint or page-level action requires fresh observation';
          index++;
          break;
        }
        if (events.length && events.at(-1).at > step.at) {
          stop = 'A dialog appeared';
          index++;
          break;
        }
        // Later refs must still exist; otherwise stop rather than act on a changed page.
        if (index < next.operations.length - 1) {
          const rest = next.operations.slice(index + 1);
          const refs = rest.flatMap((o: any) =>
            o.type === 'act'
              ? 'ref' in o.browser && o.browser.ref
                ? [o.browser.ref]
                : []
              : o.type === 'capture'
                ? o.captures.flatMap((c: any) => c.refs)
                : [],
          );
          for (const r of refs) {
            const d = await run.surface.describe(r);
            if ((d as any).stale) {
              stop = 'Ref ' + r + ' is no longer in the document after ' + step.id;
              break;
            }
          }
          if (stop) {
            index++;
            break;
          }
        }
      }
    } catch (e) {
      stop = openAIRedact(String(e));
      if (fatal(e)) throw e;
    }
    for (; index < next.operations.length; index++)
      if (!batch.operations.some((o: any) => o.index === index))
        batch.operations.push({
          index,
          type: next.operations[index].type,
          status: 'skipped',
          reason: stop ?? 'Batch interrupted',
        });
    batch.status = stop ? 'interrupted' : 'completed';
    if (stop) batch.reason = stop;
    ({ view: run.view, observation: run.observation } = await run.surface.observe());
    const changes = pageChanges(batchBeforeIndex, run.fullIndex, batchUrlBefore, run.view.url);
    batch.changes = changes;
    if (await reverify(run)) {
      await persist(run);
      return 'continue';
    }
    run.feedback = {
      operation: 'batch',
      ...batch,
      instruction:
        'Only saved/dispatched operations ran; skipped operations were not executed. Dispatch is not QA success. changes lists what the engine saw change across the batch.',
    };
    await persist(run);
    return 'continue';
  }
};
