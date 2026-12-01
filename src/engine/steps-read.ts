/** The controller's next step, when it reads the page: find, probe, extract, capture. */
import { persist } from './audit.js';
import {
  type TurnContext,
  type Flow,
  type RunBasics,
  type ModelCalls,
  type RunEnvironment,
  type Observation,
  type Evidence,
  type Verdicts,
  type LoopState,
  type RunReport,
  type SurfaceAccess,
} from './context.js';
import { openAIRedact } from '../common/redact.js';
import { fatal } from './warm-visual.js';

export const stepFind = async (
  run: RunBasics &
    ModelCalls &
    RunEnvironment &
    Observation &
    Evidence &
    Verdicts &
    LoopState &
    SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  const { findHistory, recoveries, visited, finds } = run;
  const { next } = turn;
  if (next.type === 'find') {
    const key = run.view.url + '|' + next.query.toLowerCase().trim();
    const repeats = findHistory.filter((k) => k === key).length;
    findHistory.push(key);
    run.idleTurns++;
    // Searching is free for the browser but not for the model: bounded, then the run must act or stop.
    if (run.idleTurns >= 10) {
      run.category = 'evidence_failure';
      run.error =
        'Controller made no browser progress for ten consecutive turns (repeated searches); stopping instead of spending the call budget';
      recoveries.push({
        at: new Date().toISOString(),
        observation: run.view.id,
        reason: run.error,
        lastFinds: findHistory.slice(-10),
      });
      await persist(run);
      return 'break';
    }
    if (run.idleTurns >= 4) {
      run.feedback = {
        operation: 'find-refused',
        query: next.query,
        instruction:
          'find is suspended after ' +
          run.idleTurns +
          ' consecutive turns without a browser action: the whole-page index has already been searched and the control is not rendered on this page right now. Searching again cannot reveal it; interaction can. Use the attached screenshot and act: submit or re-submit the relevant form (a submit that only opened an input panel is a prerequisite prompt — complete it and submit again), open the menu/section that would contain the control, click a listed or returned ref, revisit an earlier visited URL, or go back. stop is only for functionality the site genuinely lacks or blocks, not for a search that found nothing.',
        visitedUrls: [...visited].slice(-12),
      };
      await persist(run);
      return 'continue';
    }
    const result = await run.surface.find(next.query);
    finds.push({ observation: run.view.id, ...result });
    run.feedback = {
      operation: 'find',
      ...result,
      instruction: repeats
        ? 'This exact search was already run on this page (' +
          repeats +
          'x) with the same page content. Repeating it will not reveal new elements: act on a returned ref, navigate elsewhere, or report the blocker.'
        : 'Refs returned are current. Act or capture on them directly.',
    };
    if (run.idleTurns >= 5) {
      run.recoveryMode = true;
      recoveries.push({
        at: new Date().toISOString(),
        observation: run.view.id,
        reason: 'Five consecutive turns without a browser action or capture',
        lastFinds: findHistory.slice(-5),
      });
      run.feedback.loopDetected = 'no-progress: repeated searches without action';
    }
    await persist(run);
    return 'continue';
  }
};

export const stepProbe = async (
  run: RunBasics & ModelCalls & Observation & Evidence & Verdicts & LoopState & SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  const { next } = turn;
  if (next.type === 'probe' || next.type === 'extract') {
    run.idleTurns++;
    if (run.idleTurns >= 10) {
      run.category = 'evidence_failure';
      run.error =
        'Controller made no browser progress for ten consecutive turns (read-only operations); stopping instead of spending the call budget';
      await persist(run);
      return 'break';
    }
    try {
      if (next.type === 'probe') {
        const entry = await run.surface.probe(next, run.view);
        run.feedback = {
          operation: 'probe',
          probe: entry.id,
          purpose: next.purpose,
          readings: entry.actual.readings,
          instruction:
            'Engine readings of the live page now. A failed expect means the state is not what you intended: fix it through the UI, do not re-probe unchanged state.',
        };
      } else {
        const r = await run.surface.extract(next);
        run.feedback = { operation: 'extract', purpose: next.purpose, ...r };
      }
    } catch (e) {
      if (fatal(e)) throw e;
      run.feedback = {
        operation: next.type + '-failed',
        error: openAIRedact(String(e)).slice(0, 300),
      };
    }
    if (run.idleTurns >= 5) {
      run.recoveryMode = true;
      run.feedback.loopDetected = 'no-progress: repeated read-only operations without action';
    }
    await persist(run);
    return 'continue';
  }
};

export const stepCaptureVisual = async (
  run: RunBasics & ModelCalls & Observation & Evidence & Verdicts & LoopState & SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  const { next } = turn;
  if (next.type === 'capture_visual') {
    try {
      if (!run.visionActive)
        throw Error(
          'capture_visual is accepted only while visionActive=true; use capture with refs',
        );
      const r = await run.surface.captureVisual(next.captures, run.view);
      run.view = r.view;
      run.feedback = {
        operation: 'capture-saved',
        caption: next.caption,
        saved: r.saved.map((c) => ({ id: c.id, name: c.name, value: c.value.slice(0, 300) })),
        ...(r.converted.length
          ? {
              readFromPage: r.converted,
              note: 'These boxes cover ordinary page text, so the engine read the exact DOM text instead of your transcription.',
            }
          : {}),
      };
    } catch (e) {
      if (fatal(e)) throw e;
      run.feedback = { captureRejected: openAIRedact(String(e)) };
    }
    await persist(run);
    return 'continue';
  }
};

export const stepCapture = async (
  run: RunBasics & ModelCalls & Observation & Evidence & Verdicts & LoopState & SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  const { next } = turn;
  if (next.type === 'capture') {
    run.idleTurns = 0;
    try {
      const { saved, view: v } = await run.surface.capture(next.captures, run.view);
      run.view = v;
      run.feedback = {
        operation: 'capture-saved',
        caption: next.caption,
        saved: saved.map((c) => ({ id: c.id, name: c.name, value: c.value.slice(0, 300) })),
      };
    } catch (e) {
      if (fatal(e)) throw e;
      run.feedback = { captureRejected: openAIRedact(String(e)) };
    }
    ({ view: run.view, observation: run.observation } = await run.surface.observe());
    await persist(run);
    return 'continue';
  }
};

/** A screenshot the controller asked for: observe again, with the image. */
export const stepScreenshot = async (
  run: RunBasics &
    ModelCalls &
    Observation &
    Evidence &
    Verdicts &
    LoopState &
    RunReport &
    SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  if (!(turn.next.type === 'screenshot')) return;
  run.screenshotRequested = true;
  run.feedback = { operation: 'screenshot-attached', reason: turn.next.reason };
  ({ view: run.view, observation: run.observation } = await run.surface.observe());
  await persist(run);
  return 'continue';
};
