/** Warm replay by sight: finding a saved control again from its picture when the page structure no longer matches. */
import { z } from 'zod';
import sharp from 'sharp';
import { type ActStep } from '../warm/core.js';
import { type ObservedElement } from '../data/observation.js';
import { join } from 'node:path';
import { mkdir, copyFile } from 'node:fs/promises';
import {
  outlineTarget,
  viewportMarks,
  drawMarks,
  LOCATE_PROMPT,
  locateSchema,
} from '../evidence/marks.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { openAIRedact } from '../common/redact.js';
import {
  type RunBasics,
  type ModelCalls,
  type Observation,
  type Evidence,
  type SurfaceAccess,
} from './context.js';

export const healSchema = z
  .object({
    match: z.number().int().min(0).max(3),
    confidence: z.enum(['high', 'medium', 'low']),
    reason: z.string().max(300),
  })
  .strict();

export const HEAL_PROMPT = `Warm replay could not match a saved control by its page structure. Image "saved" shows the control the passed run acted on, outlined in blue inside a crop of its surrounding context. Images "candidate-N" show elements on the current page, each centred in its crop. Decide whether exactly one candidate is the SAME control: the same function in the same place of the interface (same label or icon, same relative position), not merely a similar-looking one. A different number or count inside an otherwise identical label is the same control; a different label, option, date, product or item is not. Group names are inferred from nearby text and may have changed; judge by the control itself. When the same option is listed in more than one place and every copy does the same thing (a filter shown under both a popular section and its own section), pick the copy whose surroundings best match. Return match = the candidate number, or 0 if none qualifies. confidence is high only when exactly one candidate clearly qualifies. Return responseSchema.`;

export const fatal = (e: unknown) =>
  /limit|budget|deadline|reservation|accounting|abort|refused/i.test(String(e));

export const crop = async (
  file: string,
  dest: string,
  b: { x: number; y: number; width: number; height: number },
  maxW?: number,
  maxH?: number,
) => {
  const meta = await sharp(file).metadata();
  const W = maxW ?? meta.width!,
    H = maxH ?? meta.height!,
    pad = 80;
  const x = Math.max(0, Math.floor(b.x - pad)),
    y = Math.max(0, Math.floor(b.y - pad)),
    w = Math.min(W, Math.ceil(b.x + b.width + pad)) - x,
    h = Math.min(H, Math.ceil(b.y + b.height + pad)) - y;
  if (w < 8 || h < 8) return false;
  await sharp(file).extract({ left: x, top: y, width: w, height: h }).toFile(dest);
  return true;
};

export const visualHeal = async (
  run: RunBasics & ModelCalls & Observation & Evidence & SurfaceAccess,
  step: ActStep,
  near: ObservedElement[],
) => {
  const record: any = { step: step.id, observation: run.view.id };
  run.heals.push(record);
  try {
    const dir = join(run.out, 'heal');
    await mkdir(dir, { recursive: true });
    const saved = join(dir, step.id + '-saved.png'),
      v = step.visual!;
    if (v.cropped) await copyFile(v.path, saved);
    else if (!(await crop(v.path, saved, v.box))) return null;
    if (v.cropped) await outlineTarget(saved, v.box, saved).catch(() => {});
    else {
      const b = v.box;
      await outlineTarget(
        saved,
        { x: Math.min(80, b.x), y: Math.min(80, b.y), width: b.width, height: b.height },
        saved,
      ).catch(() => {});
    }
    const cands: any[] = [];
    for (const e of near.slice(0, 3)) {
      const b = await run.surface.elementBox(e.ref);
      if (!b) continue;
      const vp = run.surface.viewport();
      if (!b || !vp || b.width <= 0 || b.height <= 0) continue;
      const pad = 80,
        x = Math.max(0, Math.floor(b.x - pad)),
        y = Math.max(0, Math.floor(b.y - pad)),
        w = Math.min(vp.width, Math.ceil(b.x + b.width + pad)) - x,
        hh = Math.min(vp.height, Math.ceil(b.y + b.height + pad)) - y;
      if (w < 8 || hh < 8) continue;
      const p = join(dir, step.id + '-candidate-' + (cands.length + 1) + '.png');
      await run.surface.screenshot({ path: p, clip: { x, y, width: w, height: hh } });
      cands.push({
        n: cands.length + 1,
        ref: e.ref,
        tag: e.tag,
        role: e.role,
        label: (e.name || e.text).slice(0, 80),
        group: e.group,
        path: p,
      });
    }
    record.saved = 'heal/' + step.id + '-saved.png';
    record.candidates = cands.map(({ path, ...c }) => ({
      ...c,
      image: 'heal/' + path.split('/heal/')[1],
    }));
    if (!cands.length) return null;
    const value = await run.ask(
      HEAL_PROMPT,
      {
        savedStep: {
          intent: step.intent,
          tag: step.target!.tag,
          role: step.target!.role,
          label: step.target!.name || step.target!.text,
          group: step.target!.anchor?.key.split('|')[2] || undefined,
        },
        candidates: cands.map(({ path, ref, ...c }) => c),
        responseSchema: zodToJsonSchema(healSchema),
      },
      'warm-heal',
      [
        { id: 'saved', path: saved },
        ...cands.map((c) => ({ id: 'candidate-' + c.n, path: c.path })),
      ],
    );
    const r = healSchema.parse(value);
    record.answer = r;
    if (r.match > 0 && r.confidence === 'high') {
      const c = cands.find((c) => c.n === r.match);
      const el = c && near.find((e) => e.ref === c.ref);
      if (el) {
        record.accepted = c.ref;
        return {
          status: 'unique' as const,
          element: el,
          score: -1,
          basis: 'vision-healed: ' + r.reason.slice(0, 160),
        };
      }
    }
    return null;
  } catch (e) {
    if (fatal(e)) throw e;
    record.error = openAIRedact(String(e)).slice(0, 200);
    return null;
  }
};

// Last vision fallback: the whole viewport with numbered marks on every interactive element, compared with the saved
// crop. The answer is a mark number mapped back to the element the engine drew; the replay checkpoint still verifies.
export const visualLocate = async (
  run: RunBasics & ModelCalls & Observation & Evidence & SurfaceAccess,
  step: ActStep,
) => {
  const record: any = { step: step.id, observation: run.view.id, kind: 'locate' };
  run.heals.push(record);
  try {
    const dir = join(run.out, 'heal');
    await mkdir(dir, { recursive: true });
    const saved = join(dir, step.id + '-saved.png'),
      v = step.visual!;
    if (v.cropped) await copyFile(v.path, saved);
    else if (!(await crop(v.path, saved, v.box))) return null;
    if (v.cropped) await outlineTarget(saved, v.box, saved).catch(() => {});
    else {
      const b = v.box;
      await outlineTarget(
        saved,
        { x: Math.min(80, b.x), y: Math.min(80, b.y), width: b.width, height: b.height },
        saved,
      ).catch(() => {});
    }
    const vp = run.surface.viewport();
    if (!vp) return null;
    const scroll = (await run.surface.scrollPosition()) as {
      x: number;
      y: number;
    };
    const at = v.cropped ? v.viewportBox : v.box;
    const marks = viewportMarks(
      run.fullIndex,
      scroll,
      vp,
      at ? { x: at.x + at.width / 2, y: at.y + at.height / 2 } : undefined,
    );
    if (!marks.length) return null;
    const raw = join(dir, step.id + '-screen-raw.png'),
      screen = join(dir, step.id + '-screen.png');
    await run.surface.screenshot({ path: raw });
    await drawMarks(raw, marks, screen);
    record.saved = 'heal/' + step.id + '-saved.png';
    record.screen = 'heal/' + step.id + '-screen.png';
    record.marks = marks.length;
    const value = await run.ask(
      LOCATE_PROMPT,
      {
        savedStep: {
          intent: step.intent,
          tag: step.target!.tag,
          role: step.target!.role,
          label: step.target!.name || step.target!.text,
          group: step.target!.anchor?.key.split('|')[2] || undefined,
        },
        marks: marks.map(({ box, ref, ...m }) => m),
        responseSchema: zodToJsonSchema(locateSchema),
      },
      'warm-locate',
      [
        { id: 'saved', path: saved },
        { id: 'screen', path: screen },
      ],
    );
    const r = locateSchema.parse(value);
    record.answer = r;
    if (r.mark > 0 && r.confidence === 'high') {
      const m = marks.find((m) => m.n === r.mark);
      const el = m && run.fullIndex.find((e) => e.ref === m.ref);
      if (el) {
        record.accepted = m!.ref;
        return {
          status: 'unique' as const,
          element: el,
          score: -1,
          basis: 'vision-located: ' + r.reason.slice(0, 160),
        };
      }
    }
    return null;
  } catch (e) {
    if (fatal(e)) throw e;
    record.error = openAIRedact(String(e)).slice(0, 200);
    return null;
  }
};
