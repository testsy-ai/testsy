/** Carrying out one decided action, second half: dispatch it, retry it another way if the page did not change, and record what it changed. */
import {
  type RunBasics,
  type RunEnvironment,
  type RunFiles,
  type Evidence,
  type LoopState,
} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';
import { type View } from '../evidence/evidence.js';
import { type BrowserAction } from '../protocol/controller.js';
import { mutationCount, controlState, RETRYABLE_DISPATCH, retryLadder } from './retry.js';
import {
  showSelect,
  showPointer,
  showFocus,
  showWheel,
  showPinch,
  showDrag,
} from './browser/present.js';
import { answerPermissions, followClosedTab } from './session.js';
import { perform } from './perform.js';
import { openAIRedact } from '../common/redact.js';
import { type ActionJob } from './execute-target.js';
import { describeRef } from './browser/observe.js';
import { settleCanvasHost } from './canvas-settle.js';

// Executor retry ladder: a click/check that demonstrably changed nothing (or was refused because the
// control's own label/box covers it) is retried through the same control's other entry points, without a
// controller turn. Effect = URL/tab/dialog change, any DOM mutation, a control-state change, or a busy page.
// Text-entry controls and native selects legitimately show no DOM change when clicked (focus only): no ladder.
export const dispatchAction = async (
  run: RunBasics & RunEnvironment & RunFiles & Evidence & LoopState & BrowserSession,
  view: View,
  job: ActionJob,
  action: BrowserAction,
  urlBefore: string,
  tabsBefore: number,
  eventsBefore: number,
  perms: { name: string; allow: boolean }[] | null,
  step: any,
  answer: any,
  settler: NonNullable<ReturnType<BrowserSession['readiness']['get']>>,
) => {
  const textEntry =
    job.el && action.type === 'click'
      ? await job.el
          .evaluate((e: any) => {
            const t = (e.type || '').toLowerCase();
            return (
              e.tagName === 'TEXTAREA' ||
              e.tagName === 'SELECT' ||
              e.isContentEditable ||
              ['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'].includes(
                e.getAttribute('role'),
              ) ||
              (e.tagName === 'INPUT' &&
                ![
                  'checkbox',
                  'radio',
                  'button',
                  'submit',
                  'reset',
                  'image',
                  'file',
                  'color',
                ].includes(t))
            );
          })
          .catch(() => true)
      : false;
  const plainClick =
    action.type === 'click' &&
    (action.count ?? 1) === 1 &&
    (action.button ?? 'left') === 'left' &&
    !action.modifiers?.length;
  const ladder = !!(job.ref && job.el && !textEntry && (plainClick || action.type === 'check'));
  const m0 = ladder ? await mutationCount(run.page!) : -1,
    st0 = ladder ? await controlState(job.el!) : null;
  const unchanged = async () => {
    if (
      run.page!.url() !== urlBefore ||
      run.pages.length > tabsBefore ||
      run.events.length > eventsBefore
    )
      return false;
    const m = await mutationCount(run.page!);
    if (m < 0 || m0 < 0 || m !== m0) return false;
    if (job.el && (await controlState(job.el)) !== st0) return false;
    return true;
  };
  const achieved =
    action.type === 'check'
      ? async () => {
          const v = await job
            .el!.evaluate((e: any) => {
              const c = e.tagName === 'LABEL' && e.control ? e.control : e;
              return c.checked === true || c.getAttribute('aria-checked') === 'true';
            })
            .catch(() => null);
          return v === (action as any).checked;
        }
      : async () => !(await unchanged());
  // Review video: a visible pointer moves to the target and ripples on click; a native select's list is drawn
  // on the page for a moment (the OS list is not recorded). Recording only; excluded from evidence and observation.
  if (run.request.recordVideo) {
    if (job.el && action.type === 'select')
      await showSelect(run.page!, job.el, (action as any).option);
    else if (job.el && job.presented?.point) {
      const { x, y } = job.presented.point;
      await showPointer(run.page!, x, y, false);
      await run.page!.waitForTimeout(330);
      await showFocus(run.page!, x, y);
      await run.page!.waitForTimeout(420);
      if (action.type === 'wheel_ref')
        await showWheel(run.page!, x, y, action.dy ?? action.dx ?? 0);
      else if (action.type === 'pinch_ref') await showPinch(run.page!, x, y, action.scale);
      else if (!['hover', 'drag_ref', 'select_text', 'swipe', 'multi_touch'].includes(action.type))
        await showPointer(run.page!, x, y, true);
    } else if (job.point) {
      const { x, y } = job.point;
      await showPointer(run.page!, x, y, false);
      await run.page!.waitForTimeout(330);
      await showFocus(run.page!, x, y);
      await run.page!.waitForTimeout(420);
      if (action.type === 'drag')
        await showDrag(run.page!, [action.from, ...(action.via ?? []), action.to], 0);
      else if (action.type === 'pinch') await showPinch(run.page!, x, y, action.scale);
      else if (action.type === 'wheel') await showWheel(run.page!, x, y, action.dy);
      else if (action.type !== 'hover_at') await showPointer(run.page!, x, y, true);
    }
  }
  // The review video keeps the visible scroll, pointer and opened list that lead up to the action.
  if (perms?.length) step.permissions = await answerPermissions(run, perms); // V12
  // Armed during this act and, if no dialog used it, for a moment after; a later act with no answer of its own clears an
  // answer still armed from before, unless it only waits for the dialog (browser-state.ts).
  if (answer) run.dialogAnswer = { ...answer };
  else if (action.type !== 'wait') run.dialogAnswer = null;
  await settler.before();
  step.motion.startMs = job.presentStartMs;
  try {
    const info = await perform(run, action, job.el);
    if (info && typeof info === 'object') step.input = info;
  } catch (e) {
    if (!ladder || !RETRYABLE_DISPATCH.test(String(e))) throw e;
    job.retry = {
      trigger: 'dispatch-error',
      originalError: openAIRedact(String(e))
        .replace(/\n[\s\S]*/, '')
        .slice(0, 200),
    };
  }
  job.settled = await settler.settle().catch((e) => ({ error: String(e) }));
  if (ladder && !job.retry && job.settled?.quiet === true && !(await achieved())) {
    await run.page!.waitForTimeout(400);
    if (!(await achieved())) job.retry = { trigger: 'no-effect' };
  }
  if (job.retry) {
    const r = await retryLadder(run.page!, job.el!, achieved, () =>
      settler.settle().catch(() => undefined),
    );
    Object.assign(job.retry, r);
    step.retry = job.retry;
    if (!r.ok && job.retry.trigger === 'dispatch-error') throw Error(job.retry.originalError);
    if (!r.ok) job.retry.effect = 'none-observed';
    job.settled = await settler.settle().catch((e) => ({ error: String(e) }));
  }
  // Canvas content (map zoom, chart transition, drawing) animates without DOM signals: wait until the host region
  // stops changing, so the next look shows the result rather than a frame mid-animation (which invites a repeat).
  await settleCanvasHost(job, run, step, view);
};

export const recordEffect = async (
  run: Evidence & BrowserSession,
  job: ActionJob,
  step: any,
  tabsBefore: number,
  urlBefore: string,
  action: BrowserAction,
  pageAtStart: any,
  eventsBefore: number,
) => {
  step.actual.dispatched = true;
  // A submit/link may open its result in a new tab slightly after settle; wait briefly only when requests are still in flight.
  if (
    run.pages.length === tabsBefore &&
    run.page!.url() === urlBefore &&
    ((job.target as any)?.opensNewTab ||
      ((job.settled as any)?.pendingRequests > 0 &&
        ['button', 'a', 'input'].includes((job.target as any)?.tag)))
  )
    await run
      .context!.waitForEvent('page', { timeout: (job.target as any)?.opensNewTab ? 2500 : 1500 })
      .catch(() => {});
  // A link may open a new tab; follow it like a user would and say so.
  if (run.pages.length > tabsBefore) {
    const fresh = run.pages[run.pages.length - 1];
    await fresh.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    run.page = fresh;
    run.clock?.activate(run.page);
  }
  if (action.type === 'switch_tab') {
    run.clock?.activate(run.page!);
    run.live?.activate(run.page!);
  }
  if (pageAtStart.isClosed()) followClosedTab(run);
  const tabClosed = pageAtStart.isClosed(); // the page closed itself (window.close)
  step.receipt = {
    dispatched: true,
    target: job.target,
    urlBefore,
    urlAfter: run.page!.url(),
    navigated: !tabClosed && run.page!.url() !== urlBefore,
    newTab: run.pages.length > tabsBefore,
    ...(tabClosed ? { tabClosed: true } : {}),
    ...(step.permissions ? { permissions: step.permissions } : {}),
    activeTab: run.pages.indexOf(run.page!),
    dialogs: run.events.slice(eventsBefore),
    elementAfter:
      (job.ref ?? step.resolvedRef) && run.pages.length === tabsBefore && !tabClosed
        ? await describeRef(run.page!, job.ref ?? step.resolvedRef)
        : undefined,
    resolvedRef: step.resolvedRef ?? undefined,
    modality: step.actual.modality,
    readiness: job.settled,
    ...(step.visualSettle && typeof step.visualSettle.changed === 'boolean'
      ? {
          canvas: step.visualSettle.changed
            ? 'the canvas/map region visibly changed after the action (' +
              (step.visualSettle.diff * 100).toFixed(2) +
              '% of its pixels; a small zoom or a changed label can look similar at a glance, compare closely)'
            : 'the canvas/map region looks the same as before the action',
        }
      : {}),
    ...(job.retry ? { retry: job.retry } : {}),
    ...(step.input ? { input: step.input } : {}),
  };
};
