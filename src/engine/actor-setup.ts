/** Runs with several actors: who they are, as the request declares them or the plan implies. */
import { ACTORS_PROMPT, actorsPlanSchema } from '../protocol/decision.js';
import { zodToJsonSchema as v12ToJsonSchema } from 'zod-to-json-schema';
import {
  type ActorState,
  type RunBasics,
  type ModelCalls,
  type Evidence,
  type Verdicts,
  type Actors,
  type SurfaceAccess,
} from './context.js';
import { fatal } from './warm-visual.js';
import { openAIRedact } from '../common/redact.js';

export const setUpActors = async (
  run: RunBasics & ModelCalls & Evidence & Verdicts & Actors & SurfaceAccess,
) => {
  const declared = run.request.actors;
  const multi =
    !run.warm &&
    (declared.length > 1 ||
      run.requestUrls.length > 1 ||
      /\b(dashboard|admin (site|panel|area|console|page)|public site|the website|second site|storefront|another (site|tab|browser)|two (sites|users|browsers|accounts)|other user)\b/i.test(
        run.request.scenario,
      ));
  if (multi) {
    try {
      let issue: string | null = null;
      for (let attempt = 0; attempt < 2 && !run.actors.length; attempt++) {
        const raw = await run.ask(
          ACTORS_PROMPT,
          {
            originalRequest: run.request.scenario,
            checklist: run.contract.obligations.map((o) => ({
              id: o.id,
              kind: o.kind,
              requirement: o.requirement,
              dependsOn: o.dependsOn,
            })),
            requestUrls: run.requestUrls,
            ...(declared.length ? { declaredActors: declared } : {}),
            ...(issue ? { previousAttemptRejected: issue } : {}),
            responseSchema: v12ToJsonSchema(actorsPlanSchema),
          },
          'plan-actors',
        );
        const parsed = actorsPlanSchema.safeParse(raw);
        if (!parsed.success) {
          issue = parsed.error.issues
            .slice(0, 3)
            .map((i) => i.path.join('.') + ': ' + i.message)
            .join('; ');
          run.recoveries.push({
            at: new Date().toISOString(),
            reason: 'actor-plan-rejected',
            attempt,
            detail: issue,
          });
          continue;
        }
        if (parsed.data.actors.length < 2) {
          run.recoveries.push({
            at: new Date().toISOString(),
            reason: 'actor-plan-single',
            attempt,
          });
          break;
        }
        const names = new Set(parsed.data.actors.map((a) => a.name));
        const built: ActorState[] = parsed.data.actors.map((a) => ({
          name: a.name,
          role: a.role,
          startUrl: a.startUrl && /^https?:/.test(a.startUrl) ? a.startUrl : null,
          isolation: a.isolation,
          page: null,
          context: null,
          journal: [],
          obligations: [],
        }));
        // Assignments by id; a model that wrote the item's text instead is matched on the text (seen live).
        const norm = (t: string) => t.toLowerCase().replace(/\s+/g, ' ').trim();
        for (const o of run.contract.obligations) {
          const to =
            parsed.data.assignments.find(
              (x) =>
                names.has(x.actor) &&
                (x.obligation === o.id ||
                  norm(x.obligation) === norm(o.requirement) ||
                  norm(o.requirement).startsWith(norm(x.obligation).slice(0, 60))),
            )?.actor ?? built[0].name;
          built.find((a) => a.name === to)!.obligations.push(o.id);
        }
        // An actor with nothing to do is a planning error (the first live run gave the visitor no items and the editor did its checks):
        // one retry with the issue named, then single-actor.
        const idle = built.filter(
          (a) =>
            !a.obligations.some(
              (id) => run.contract.obligations.find((o) => o.id === id)?.kind !== 'constraint',
            ),
        );
        if (idle.length) {
          issue =
            'actor(s) ' +
            idle.map((a) => a.name).join(', ') +
            " carry no checklist item: every actor must own at least one action/observation/comparison item, and items about an actor's own site belong to that actor";
          run.recoveries.push({
            at: new Date().toISOString(),
            reason: 'actor-plan-idle-actor',
            attempt,
            detail: issue,
          });
          continue;
        }
        for (const a of built)
          if (a.startUrl && !run.surface.canOpen(a.startUrl)) a.startUrl = null;
        run.actors = built;
      }
    } catch (e) {
      if (fatal(e)) throw e;
      run.recoveries.push({
        at: new Date().toISOString(),
        reason: 'actor-plan-failed',
        detail: openAIRedact(String(e)).slice(0, 300),
      });
    }
  }
};
