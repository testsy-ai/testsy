/** warm locks: V11's lock plus the actors of a multi-actor cold run. The V11 compile and replay are reused;
 * adds `v12.actors` (name, role, startUrl, isolation) and `v12.stepActors` (step id → actor) so a warm replay switches
 * actor (tab or isolated context) before each saved step exactly as the cold run did. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { warmLockSchema, compileWarmLock, validateWarmLock, type WarmLock } from './core.js';
import type { Ask } from '../model/ask.js';

export const warmActorsSchema = z
  .object({
    actors: z
      .array(
        z
          .object({
            name: z.string(),
            role: z.string(),
            startUrl: z.string().nullable(),
            isolation: z.enum(['tab', 'context']),
          })
          .strict(),
      )
      .min(2)
      .max(6),
    stepActors: z.record(z.string(), z.string()),
  })
  .strict();
export const v12WarmLockSchema = warmLockSchema.extend({ v12: warmActorsSchema.optional() });
export type V12WarmLock = z.infer<typeof v12WarmLockSchema>;

/** Compile as V11, then attach the cold run's actors and the actor of every saved step (from trace.json). */
export async function compileWarmLockV12(coldOut: string, ask: Ask): Promise<V12WarmLock> {
  // The core compile reads the V12 artifact directly (it inherits V11's 'v11-dom-first' format). Until V11 was retired
  // (2026-10-26) a locked core forced a shadow directory here, whose deletion left the saved-look paths of vision
  // self-heal (step.visual.path) pointing at removed files.
  const lock: WarmLock = await compileWarmLock(coldOut, ask);
  let actors: any = null;
  try {
    actors = JSON.parse(await readFile(join(coldOut, 'actors.json'), 'utf8'));
  } catch {}
  if (!actors || !Array.isArray(actors.actors) || actors.actors.length < 2) return lock;
  const trace: any[] = JSON.parse(await readFile(join(coldOut, 'trace.json'), 'utf8'));
  const captures: any[] = JSON.parse(
    await readFile(join(coldOut, 'captures.json'), 'utf8').catch(() => '[]'),
  );
  const byId = new Map<string, string>();
  for (const t of trace) if (t.id && t.actor) byId.set(String(t.id), String(t.actor));
  for (const c of captures) if (c.id && c.actor) byId.set(String(c.id), String(c.actor));
  const stepActors: Record<string, string> = {};
  for (const s of lock.steps) {
    const a =
      byId.get(s.id) ??
      byId.get((s as any).originAction ?? '') ??
      ((s as any).captures ?? []).map((c: any) => byId.get(String(c?.id ?? c))).find(Boolean);
    if (a) stepActors[s.id] = a;
  }
  return {
    ...lock,
    v12: {
      actors: actors.actors.map((a: any) => ({
        name: String(a.name),
        role: String(a.role),
        startUrl: a.startUrl ?? null,
        isolation: a.isolation === 'context' ? 'context' : 'tab',
      })),
      stepActors,
    },
  };
}
/** V11's checks on the V11 part, V12's schema for the rest. */
export function validateWarmLockV12(
  raw: unknown,
  request: { url: string; scenario: string; device?: unknown },
): V12WarmLock {
  const parsed = v12WarmLockSchema.parse(raw);
  const { v12, ...base } = parsed;
  const checked = validateWarmLock(base, request) as WarmLock;
  return v12 ? { ...checked, v12 } : checked;
}
