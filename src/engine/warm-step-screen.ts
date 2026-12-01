/** Replaying a saved step that lives on the screen, not on a control: an action at a point, and a capture read from a screenshot. */
import {
  type Flow,
  type RunBasics,
  type ModelCalls,
  type Observation,
  type Evidence,
  type Verdicts,
  type WarmReplay,
  type SurfaceAccess,
} from './context.js';
import { type ActStep, type VisualCaptureStep } from '../warm/core.js';
import {
  type HostAnchor,
  absPoint,
  visualReadSchema,
  VISUAL_READ_PROMPT,
} from '../evidence/vision.js';
import { persist } from './audit.js';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { fatal } from './warm-visual.js';
import { openAIRedact } from '../common/redact.js';
import { type Ask } from '../model/ask.js';

// Coordinate/vision step: replay at the same spot of the same host. A canvas click still gets the pre-click
// target check inside executeAction, so a moved or different target is never clicked; anything that does not
// resolve or dispatch goes to the fallback controller with the saved intent.
export const replayPointStep = async (
  run: RunBasics & ModelCalls & Observation & Evidence & Verdicts & SurfaceAccess,
  step: ActStep,
  unresolved: (reason: string, detail: any) => void,
  inViewport: (p: { x: number; y: number }) => boolean,
  warmState: WarmReplay['warmState'],
): Promise<{ done: Flow } | undefined> => {
  let browser: any = { ...step.action };
  if (step.anchor) {
    const box = await run.surface.locateHost(step.anchor.host as HostAnchor);
    if (!box) {
      unresolved('vision-anchor-missing', {
        host: { tag: step.anchor.host.tag, id: step.anchor.host.id },
        hint: 'The canvas/map/frame that hosted this coordinate step was not found on the current page. Redo the step from the screenshot.',
      });
      return { done: 'continue' };
    }
    const from = absPoint(box, step.anchor.from),
      to = step.anchor.to ? absPoint(box, step.anchor.to) : undefined;
    if (!inViewport(from) || (to && !inViewport(to))) {
      unresolved('vision-anchor-offscreen', {
        hint: 'The saved point is outside the viewport on the current layout. Redo the step from the screenshot.',
      });
      return { done: 'continue' };
    }
    const via = (step.anchor as any).via?.map((r: any) => absPoint(box, r));
    browser =
      step.action.type === 'drag'
        ? { ...step.action, from, to, ...(via ? { via } : {}) }
        : { ...step.action, x: from.x, y: from.y };
  }
  const op = {
    type: 'act',
    browser,
    requirements: step.requirements,
    fact: step.intent,
    checkpoint: step.checkpoint,
    replay: true,
  };
  const executed = await run.surface.act(op, run.view);
  executed.warm = {
    step: step.id,
    selection: step.selection,
    basis: step.anchor ? 'vision-anchor ' + step.anchor.host.tag : 'keyboard',
  };
  ({ view: run.view, observation: run.observation } = await run.surface.observe());
  await persist(run);
  if (executed.status === 'failed') {
    unresolved('Replayed action failed to dispatch', {
      error: String(executed.error).slice(0, 300),
      ...(executed.preClick ? { targetCheck: executed.preClick } : {}),
    });
    return { done: 'continue' };
  }
  warmState.replayed.push({
    step: step.id,
    action: executed.id,
    basis: executed.warm.basis,
    navigated: executed.receipt?.navigated,
    expectedNavigated: step.expect.navigated,
  });
  warmState.cursor++;
  return { done: 'continue' };
};

// Screenshot reading: re-read the same region of the same host afresh (no historical value shown).
export const replayVisualCapture = async (
  run: RunBasics & ModelCalls & Observation & Evidence & Verdicts & SurfaceAccess,
  step: VisualCaptureStep,
  out: string,
  ask: Ask,
  warmState: WarmReplay['warmState'],
  unresolved: (reason: string, detail: any) => void,
): Promise<{ done: Flow } | undefined> => {
  let failure: string | undefined;
  try {
    const box = await run.surface.locateHost(step.anchor.host as HostAnchor);
    if (!box) failure = 'host not found';
    else {
      const r = step.anchor.rel,
        bbox = {
          x: Math.round(box.x + r.fx * box.width),
          y: Math.round(box.y + r.fy * box.height),
          width: Math.max(4, Math.round(r.fw * box.width)),
          height: Math.max(4, Math.round(r.fh * box.height)),
        };
      const vp = run.surface.viewport()!;
      const cb = {
        x: Math.max(0, bbox.x),
        y: Math.max(0, bbox.y),
        width: Math.min(vp.width, bbox.x + bbox.width) - Math.max(0, bbox.x),
        height: Math.min(vp.height, bbox.y + bbox.height) - Math.max(0, bbox.y),
      };
      if (cb.width < 4 || cb.height < 4) failure = 'saved region is off screen';
      else {
        ({ view: run.view, observation: run.observation } = await run.surface.observe());
        const pad = 40,
          clip = {
            x: Math.max(0, cb.x - pad),
            y: Math.max(0, cb.y - pad),
            width: 0,
            height: 0,
          };
        clip.width = Math.min(vp.width, cb.x + cb.width + pad) - clip.x;
        clip.height = Math.min(vp.height, cb.y + cb.height + pad) - clip.y;
        await mkdir(join(out, 'focus'), { recursive: true });
        const cropPath = join(out, 'focus', step.id + '-reread-' + run.view.id + '.png');
        await run.surface.screenshot({ path: cropPath, clip });
        const read = visualReadSchema.parse(
          await ask(
            VISUAL_READ_PROMPT,
            {
              subject: step.subject,
              property: step.property,
              context: step.context,
              region: {
                x: cb.x - clip.x,
                y: cb.y - clip.y,
                width: cb.width,
                height: cb.height,
              },
              note: "The region box is in the crop's pixels; the crop includes 40 px of context around it.",
              responseSchema: zodToJsonSchema(visualReadSchema),
            },
            'warm-read',
            [{ id: step.id + '-crop', path: cropPath }],
          ),
        );
        if (read.status !== 'read' || !read.value) failure = 'not visible on the current page';
        else {
          const { saved, view: v } = await run.surface.captureVisual(
            [
              {
                bbox: cb,
                name: step.name,
                requirements: step.requirements,
                kind: step.captureKind,
                subject: step.subject,
                property: step.property,
                value: read.value,
                context: step.context,
                uncertainty: read.uncertainty,
                originActionId: null,
                anchor: step.anchor,
              },
            ],
            run.view,
            true,
          );
          run.view = v;
          for (const c of saved) (c as any).warm = { step: step.id };
          warmState.replayed.push({
            step: step.id,
            captures: saved.map((c) => c.id),
            basis: 'vision-reread',
          });
          warmState.cursor++;
          await persist(run);
          return { done: 'continue' };
        }
      }
    }
  } catch (e) {
    if (fatal(e)) throw e;
    failure = 're-read failed: ' + openAIRedact(String(e)).slice(0, 200);
  }
  unresolved('capture-unresolved', {
    reason: failure,
    hint: 'Read this value again from the current screenshot with capture_visual.',
  });
};
