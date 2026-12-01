import { createServer, type Server } from 'node:http';
import type { Ask } from '../../src/model/ask.js';
/** Two-actor fixture: a dashboard (create + publish an article) and a public site (lists published articles). Both
 * read the same in-memory state; the public site shows an article only once it is published. */
export type Articles = {
  items: { title: string; published: boolean }[];
  publishWorks: boolean;
  siteShows: boolean;
};
export const state = (): Articles => ({ items: [], publishWorks: true, siteShows: true });
const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body><main>${body}</main></body></html>`;
export function dashboard(st: Articles): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const html = (t: string, b: string) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page(t, b));
    };
    if (url.pathname === '/')
      return html(
        'Dashboard',
        `<h1>Editor dashboard</h1><form action="/create" method="get"><label>Article title <input name="title" aria-label="Article title"></label><button type="submit">Create draft</button></form><h2>Articles</h2><ul>${st.items.map((a, i) => `<li><span>${a.title}</span> — ${a.published ? 'published' : '<a href="/publish?i=' + i + '">Publish</a>'}</li>`).join('') || '<li>No articles yet</li>'}</ul>`,
      );
    if (url.pathname === '/create') {
      const title = url.searchParams.get('title') ?? '';
      if (title) st.items.push({ title, published: false });
      res.writeHead(302, { location: '/', 'set-cookie': 'editor=1; Path=/' });
      return res.end();
    }
    if (url.pathname === '/publish') {
      const i = Number(url.searchParams.get('i'));
      if (st.publishWorks && st.items[i]) st.items[i].published = true;
      res.writeHead(302, { location: '/' });
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
}
export function website(st: Articles): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const html = (t: string, b: string) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page(t, b));
    };
    if (url.pathname === '/') {
      const editor = /(^|;\s*)editor=1/.test(req.headers.cookie ?? '');
      return html(
        'Public site',
        `<p id="session">session: ${editor ? 'editor' : 'visitor'}</p><h1>Latest articles</h1><ul id="articles">${
          st.items
            .filter((a) => a.published && st.siteShows)
            .map((a) => `<li><h2>${a.title}</h2></li>`)
            .join('') || '<li>Nothing published yet</li>'
        }</ul>`,
      );
    }
    res.writeHead(404);
    res.end();
  });
}
export const scenarioFor = (siteUrl: string) =>
  `In the editor dashboard, create a new article titled "Green desks for everyone" and publish it. Then open the public site at ${siteUrl} and verify that the article with exactly that title is shown there.`;
export const plan = {
  obligations: [
    {
      id: 'create',
      kind: 'action',
      requirement: 'Create a new article titled "Green desks for everyone" in the dashboard',
      sourceQuote: 'create a new article titled "Green desks for everyone"',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'publish',
      kind: 'action',
      requirement: 'Publish that article from the dashboard',
      sourceQuote: 'publish it',
      phase: 'checkpoint',
      dependsOn: ['create'],
    },
    {
      id: 'title',
      kind: 'observation',
      requirement: 'Record the article title shown in the dashboard after publishing',
      sourceQuote: 'create a new article titled "Green desks for everyone"',
      phase: 'checkpoint',
      dependsOn: ['publish'],
    },
    {
      id: 'shown',
      kind: 'comparison',
      requirement: 'The public site shows an article with exactly that title',
      sourceQuote: 'verify that the article with exactly that title is shown there',
      phase: 'final',
      dependsOn: ['title'],
    },
  ],
};
export const actorsPlan = (siteUrl: string, isolation: 'tab' | 'context' = 'tab') => ({
  actors: [
    {
      name: 'dashboard',
      role: 'editor working in the dashboard',
      startUrl: null,
      isolation: 'tab',
    },
    { name: 'website', role: 'visitor of the public site', startUrl: siteUrl, isolation },
  ],
  assignments: [
    { obligation: 'create', actor: 'dashboard' },
    { obligation: 'publish', actor: 'dashboard' },
    { obligation: 'title', actor: 'dashboard' },
    { obligation: 'shown', actor: 'website' },
  ],
});

/** Scripted two-actor controller: creates and publishes as the dashboard actor, finishes; verifies as the website actor. */
export function scriptedAsk(
  log: string[],
  siteUrl: string,
  seen: { actors: any[]; handoffUsed: boolean },
  isolation: 'tab' | 'context' = 'tab',
) {
  const byText = (obs: any, pred: (e: any) => boolean) => {
    const e = obs.elements.find(pred);
    if (!e) throw Error('fixture element not observed: ' + pred.toString());
    return e.ref;
  };
  const ask: Ask = async (prompt, input, purpose) => {
    log.push(purpose);
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'plan-actors') return actorsPlan(siteUrl, isolation);
    if (purpose === 'warm-compile')
      return {
        steps: input.steps.map((s: any) => ({
          id: s.id,
          selection: 'identity',
          optional: false,
          reason: 'scripted',
        })),
      };
    if (purpose === 'warm-heal')
      return { match: 0, confidence: 'high', reason: 'scripted decline' };
    if (purpose === 'warm-locate')
      return { mark: 0, confidence: 'high', reason: 'scripted decline' };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence') {
      const ids = [
        ...new Set([
          ...(input.requiredScreenshotIds ?? []),
          ...input.catalog.filter((c: any) => c.captures.length).map((c: any) => c.id),
        ]),
      ].slice(0, 8);
      return { screenshotIds: ids.length ? ids : [input.catalog[0].id], reason: 'scripted' };
    }
    if (purpose === 'verify') {
      if (input.previousConclusion)
        return {
          checks: [
            {
              ...input.previousConclusion,
              reason: input.previousConclusion.reason ?? 'reconsidered',
            },
          ],
          corrections: [],
        };
      const caps = input.captures as any[],
        shot = input.currentScreenshot ?? input.sourceScreenshots[0]?.id;
      return {
        checks: input.assigned.map((o: any) => {
          const mine = caps.filter((c) => c.requirements.includes(o.id)).map((c) => c.id);
          if (o.id === 'shown') {
            const a = caps.find((c) => c.name === 'dashboardTitle'),
              b = caps.find((c) => c.name === 'siteTitle');
            if (!a || !b)
              return { id: o.id, status: 'missing', reason: 'need both titles', sources: [] };
            const ok = a.value.trim() === b.value.trim();
            return {
              id: o.id,
              status: ok ? 'verified' : 'mismatch',
              reason: (ok ? 'Same title: ' : 'Titles differ: ') + a.value + ' / ' + b.value,
              sources: [a.id, b.id],
            };
          }
          return {
            id: o.id,
            status: 'verified',
            reason: 'Evidence: ' + (mine.join(',') || 'trace'),
            sources: mine.length ? mine : [shot],
          };
        }),
      };
    }
    const obs = input.observation;
    if (input.actor) seen.actors.push(input.actor.name);
    const state = {
        page: obs.title,
        subject: 't',
        phase: 't',
        previousActionEffect: 'confirmed',
        effectEvidence: 's',
      },
      goal = { requirementIds: ['create'], goal: 'g', progress: 'advanced', evidence: 'e' };
    const saved = (n: string) => input.saved.captures.some((c: string) => c.includes(n));
    if (obs.title === 'Dashboard') {
      if (input.actor?.name !== 'dashboard')
        throw Error('dashboard page observed by actor ' + input.actor?.name);
      const hasDraft = obs.elements.some((e: any) => e.text === 'Publish'),
        published = obs.elements.some((e: any) => /published/.test(e.text ?? ''));
      if (!hasDraft && !published)
        return {
          state,
          goal,
          next: {
            type: 'batch',
            operations: [
              {
                type: 'act',
                browser: {
                  type: 'fill',
                  ref: byText(obs, (e) => e.tag === 'input'),
                  text: 'Green desks for everyone',
                },
                requirements: ['create'],
                fact: {
                  description: 'Type the title',
                  target: 'title field',
                  value: 'Green desks for everyone',
                  expectedEffect: 'title entered',
                },
              },
              {
                type: 'act',
                browser: { type: 'click', ref: byText(obs, (e) => e.text === 'Create draft') },
                requirements: ['create'],
                fact: {
                  description: 'Create the draft',
                  target: 'Create draft',
                  value: null,
                  expectedEffect: 'draft listed',
                },
                checkpoint: true,
              },
            ],
          },
        };
      if (hasDraft)
        return {
          state,
          goal,
          next: {
            type: 'act',
            browser: { type: 'click', ref: byText(obs, (e) => e.text === 'Publish') },
            requirements: ['publish'],
            fact: {
              description: 'Publish the draft',
              target: 'Publish link',
              value: null,
              expectedEffect: 'article published',
            },
            checkpoint: true,
          },
        };
      if (!saved('dashboardTitle'))
        return {
          state,
          goal,
          next: {
            type: 'capture',
            caption: 'Published title',
            captures: [
              {
                refs: [byText(obs, (e) => e.tag === 'span' && /Green desks/.test(e.text))],
                name: 'dashboardTitle',
                requirements: ['title'],
                subject: 'dashboard list',
                property: 'article title',
                context: 'published',
              },
            ],
          },
        };
      return { state, goal, next: { type: 'finish' } };
    }
    if (obs.title === 'Public site') {
      if (input.actor?.name !== 'website')
        throw Error('public site observed by actor ' + input.actor?.name);
      if (input.feedback?.operation === 'handoff-refused')
        return { state, goal, next: { type: 'finish' } };
      if (!/Green desks/.test(JSON.stringify(obs.elements))) {
        seen.handoffUsed = true;
        return {
          state,
          goal,
          next: {
            type: 'handoff',
            to: 'dashboard',
            note: 'nothing published yet',
            requirements: ['shown'],
          },
        };
      }
      if (!saved('siteTitle'))
        return {
          state,
          goal,
          next: {
            type: 'capture',
            caption: 'Site title',
            captures: [
              {
                refs: [byText(obs, (e) => e.role === 'heading' && /Green desks/.test(e.text))],
                name: 'siteTitle',
                requirements: ['shown'],
                subject: 'public site',
                property: 'article heading',
                context: '',
                sourceCaptureIds: ['c0'],
              },
              {
                refs: [byText(obs, (e) => e.tag === 'p' && /session:/.test(e.text))],
                name: 'siteSession',
                requirements: ['shown'],
                subject: 'public site',
                property: 'session marker',
                context: '',
              },
            ],
          },
        };
      return { state, goal, next: { type: 'finish' } };
    }
    throw Error('unexpected page ' + obs.title);
  };
  return ask;
}
