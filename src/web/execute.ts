/** One decided action from start to finish: checks before it, the action, what it changed, and its place in the trace. */
import {
  type RunBasics,
  type ModelCalls,
  type RunEnvironment,
  type RunFiles,
  type Observation,
  type Evidence,
  type Verdicts,
  type Actors,
  type LoopState,
} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';
import { type View } from '../evidence/evidence.js';
import { type BrowserAction, dependencyIds } from '../protocol/controller.js';
import { openAIRedact } from '../common/redact.js';
import { dispatchAction, recordEffect } from './execute-dispatch.js';
import { resolveTarget, presentTarget, keepTargetLive, type ActionJob } from './execute-target.js';

// How the input reached the page: finger (touch device), mouse, or keyboard. Recorded so a requirement such as
// "using touch only" can be checked from the trace.
export const modalityOf = (run: RunEnvironment, t: string) =>
  ['fill', 'fill_credential', 'press', 'type_text', 'select'].includes(t)
    ? 'keyboard'
    : [
          'back',
          'wait',
          'switch_tab',
          'revisit',
          'open',
          'upload',
          'scroll',
          'open_file',
          'rotate',
        ].includes(t)
      ? 'browser'
      : run.device.touch
        ? 'touch (finger, ' + run.device.name + ' emulation)'
        : 'mouse';

/** How long after an act a dialog it raised is still answered as the act said (a confirm opened on a timer). */
export const DIALOG_GRACE_MS = 10_000;
const DETACHED =
  /not attached to the DOM|Element is detached|Stale or unknown ref|has been detached/i;

export const executeAction = async (
  run: RunBasics &
    ModelCalls &
    RunEnvironment &
    RunFiles &
    Observation &
    Evidence &
    Verdicts &
    Actors &
    LoopState &
    BrowserSession,
  op: any,
  view: View,
) => {
  const job = {} as ActionJob;
  if (run.actions >= run.request.maxActions) throw Error('Action limit reached');
  run.actions++;
  const action = op.browser as BrowserAction,
    id = 'a' + run.trace.length;
  dependencyIds(run.contract, op.requirements);
  const step: any = {
    id,
    op: 'act',
    ...(run.actors.length > 1 ? { actor: run.actors[run.active].name } : {}),
    action,
    intent: op.fact,
    caption:
      (run.actors.length > 1 ? '[' + run.actors[run.active].name + '] ' : '') +
      (op.fact?.description ?? ''),
    requirements: op.requirements,
    before: view.id,
    url: run.page!.url(),
    tab: run.pages.indexOf(run.page!),
    at: new Date().toISOString(),
    status: 'passed',
    verification: { checkpoint: !!op.checkpoint },
    actual: { driver: 'playwright', dispatched: false, modality: modalityOf(run, action.type) },
    motion: { startMs: Date.now() - run.started, sourceTargetId: view.tabKey },
    metadata:
      action.type === 'click_at' ||
      action.type === 'wheel' ||
      action.type === 'hover_at' ||
      action.type === 'pinch'
        ? { click_x: action.x, click_y: action.y }
        : action.type === 'drag'
          ? { click_x: action.from.x, click_y: action.from.y }
          : {},
    ...(op.sourceCaptureIds?.length ? { selection: { captureIds: op.sourceCaptureIds } } : {}),
  };
  run.trace.push(step);
  const urlBefore = run.page!.url(),
    tabsBefore = run.pages.length,
    eventsBefore = run.events.length;
  job.el = null as ActionJob['el'];
  const settler = run.readiness.get(run.page!)!;
  // how this act answers a browser dialog or permission request it raises (also kept on a replayed warm step's action).
  const pageAtStart = run.page!,
    answer = op.dialog ?? (action as any).dialog ?? null,
    perms: { name: string; allow: boolean }[] | null =
      op.permissions ?? (action as any).permissions ?? null;
  try {
    // A page that rebuilds the target while it is being brought into view or pressed (it re-renders every second, or
    // re-mounts on a state change) detaches it before the action lands: the target is found again by what the
    // controller saw (see liveElement) and the action is tried again, at most twice, as long as nothing was dispatched.
    for (let attempt = 0; ; attempt++) {
      try {
        await resolveTarget(run, op, job, action, step);
        // Look before acting: bring the target into view with a visible smooth scroll and make sure nothing covers it
        // (sticky bars are scrolled away from; dialogs/banners are closed through their own close/reject control or
        // Escape). A target that stays covered is never clicked through: the step fails and says what covers it.
        await presentTarget(run, op, view, job, action, step, id);
        await keepTargetLive(run, job, action, step);
        // Executor retry ladder: a click/check that demonstrably changed nothing (or was refused because the
        // control's own label/box covers it) is retried through the same control's other entry points, without a
        // controller turn. Effect = URL/tab/dialog change, any DOM mutation, a control-state change, or a busy page.
        // Text-entry controls and native selects legitimately show no DOM change when clicked (focus only): no ladder.
        await dispatchAction(
          run,
          view,
          job,
          action,
          urlBefore,
          tabsBefore,
          eventsBefore,
          perms,
          step,
          answer,
          settler,
        );
        break;
      } catch (e) {
        if (attempt >= 2 || step.actual.dispatched || !job.signature || !DETACHED.test(String(e)))
          throw e;
        await job.el?.dispose().catch(() => {});
        job.el = null;
      }
    }
    await recordEffect(run, job, step, tabsBefore, urlBefore, action, pageAtStart, eventsBefore);
  } catch (e) {
    step.status = 'failed';
    step.error = openAIRedact(String(e)).slice(0, 600);
    step.receipt = {
      dispatched: step.actual.dispatched,
      error: step.error,
      urlBefore,
      urlAfter: run.page!.url(),
      ...(step.retry ? { retry: step.retry } : {}),
      hint: /intercepts pointer events/i.test(step.error)
        ? 'Another element covers the target. Handle that element through its own control or use another visible route; do not force.'
        : /not visible|hidden|outside of the viewport/i.test(step.error)
          ? 'Target is not visible/actionable now. Reveal it through normal UI first.'
          : /Stale or unknown ref/i.test(step.error)
            ? 'The element left the document. Observe again and use a current ref.'
            : /disabled/i.test(step.error)
              ? 'Target is disabled; a prerequisite is probably missing.'
              : undefined,
    };
  } finally {
    // A dialog the page opens moments after this act is still answered as the act said (browser-state.ts).
    if (run.dialogAnswer?.used) run.dialogAnswer = null;
    else if (run.dialogAnswer && run.dialogAnswer.until === undefined)
      run.dialogAnswer.until = Date.now() + DIALOG_GRACE_MS;
    await job.el?.dispose().catch(() => {});
  }
  if (answer || perms?.length)
    step.action = {
      ...step.action,
      ...(answer ? { dialog: answer } : {}),
      ...(perms?.length ? { permissions: perms } : {}),
    }; // replayed by a warm run
  step.actionCompletedAtMs = Date.now() - run.started;
  step.motion.endMs = step.actionCompletedAtMs;
  step.motion.targetId = run.clock?.key(run.page!) ?? 'tab-' + run.pages.indexOf(run.page!);
  run.live?.step({
    id: step.id,
    n: run.trace.filter((t) => t.op === 'act' || t.op === 'navigate').length,
    label: openAIRedact(String(step.caption ?? action.type)).slice(0, 200),
    kind: action.type,
    status: step.status,
    url: run.page!.url(),
    navigated: step.receipt?.navigated ?? null,
    tab: run.pages.indexOf(run.page!),
    at: step.at,
    detail: op.fact?.expectedEffect
      ? openAIRedact(String(op.fact.expectedEffect)).slice(0, 200)
      : null,
  });
  run.revision++;
  return step;
};
