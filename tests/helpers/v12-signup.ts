import { createServer, type Server } from 'node:http';
import type { Ask } from '../../src/model/ask.js';
/** Tiny sign-up site plus a fake service platform (catalog + email.await) for the V12 services tests.
 * The site "sends" an activation email by recording a token per address; the fake email service-agent answers the
 * controller's prompt with that token's link. Both are plain HTTP servers on 127.0.0.1. */
export type Mailbox = {
  address: string;
  tokens: Map<string, string>;
  delivered: boolean;
  calls: { service: string; action: string; prompt: string; auth: string | null; body: any }[];
};
export function mailbox(address = 'run-42+signup@inbox.test'): Mailbox {
  return { address, tokens: new Map(), delivered: true, calls: [] };
}
const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body><header><h1>Acme Sign-up</h1></header><main>${body}</main></body></html>`;
export function site(mb: Mailbox): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const html = (t: string, b: string) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page(t, b));
    };
    if (url.pathname === '/')
      return html(
        'Sign up',
        '<form action="/sent" method="get"><label>Email address <input name="email" type="email" aria-label="Email address"></label><button type="submit">Create account</button></form>',
      );
    if (url.pathname === '/sent') {
      const email = url.searchParams.get('email') ?? '';
      if (!email.includes('@'))
        return html('Sign up', '<p class="error">Enter a valid email address.</p>');
      const token = 'tok-' + Buffer.from(email).toString('hex').slice(0, 12);
      mb.tokens.set(email, token);
      return html(
        'Check your email',
        `<p>We sent an activation link to <strong>${email}</strong>. Open it to activate your account.</p>`,
      );
    }
    if (url.pathname === '/activate') {
      const token = url.searchParams.get('token') ?? '';
      const email = [...mb.tokens].find(([, t]) => t === token)?.[0];
      return email
        ? html('Activated', `<p>Account for <strong>${email}</strong> is active.</p>`)
        : html('Invalid link', '<p class="error">This activation link is not valid.</p>');
    }
    res.writeHead(404);
    res.end('not found');
  });
}
export function platform(mb: Mailbox, siteOrigin: () => string): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x'),
      auth = req.headers.authorization ?? null;
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    // The job-scoped URL the platform gives an engine (QA_SERVICES_URL): /jobs/<id>/services[/<service>/<action>]
    const m = /^\/jobs\/([^/]+)\/services(?:\/([^/]+)\/([^/]+))?$/.exec(url.pathname);
    if (!m) return json(404, { error: 'not found' });
    if (req.method === 'GET' && !m[2])
      return json(200, {
        services: [
          {
            service: 'email',
            actions: [
              {
                name: 'await',
                description:
                  "Wait for an email to this run's mailbox and answer a question about it (links and codes are extracted exactly)",
              },
              { name: 'send', description: "Send an email from this run's mailbox" },
            ],
            identity: { address: mb.address },
          },
        ],
      });
    if (req.method === 'POST' && m[2]) {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        mb.calls.push({ service: m[2]!, action: m[3]!, prompt: body.prompt, auth, body });
        if (m[2] !== 'email' || m[3] !== 'await') return json(404, { error: 'unknown action' });
        if (!mb.delivered)
          return json(200, {
            ok: false,
            answer: '',
            extracted: {},
            error: 'No email arrived at ' + mb.address + ' within ' + body.timeoutMs + ' ms',
          });
        const entry = [...mb.tokens].find(([e]) => e === mb.address);
        if (!entry)
          return json(200, {
            ok: false,
            answer: '',
            extracted: {},
            error: 'No email for ' + mb.address + ' yet',
          });
        const link = siteOrigin() + '/activate?token=' + entry[1];
        return json(200, {
          ok: true,
          answer:
            'An email "Activate your Acme account" arrived for ' +
            mb.address +
            '. It contains one activation link.',
          extracted: { links: [link] },
          evidence: {
            id: 'mail-1',
            kind: 'email',
            summary: 'From no-reply@acme.test, subject "Activate your Acme account", one link',
          },
        });
      });
      return;
    }
    json(405, { error: 'method' });
  });
}
export const scenario =
  'Register a new account with the email address this test owns, confirm the site says an activation email was sent, wait for the activation email, open its activation link and verify the account is reported active for that address.';
export const plan = {
  obligations: [
    {
      id: 'register',
      kind: 'action',
      requirement: "Submit the sign-up form with the run's own email address",
      sourceQuote: 'Register a new account with the email address this test owns',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'sent',
      kind: 'observation',
      requirement: 'The site confirms an activation email was sent to that address',
      sourceQuote: 'confirm the site says an activation email was sent',
      phase: 'checkpoint',
      dependsOn: ['register'],
    },
    {
      id: 'email',
      kind: 'observation',
      requirement: "The activation email arrives in the run's mailbox with an activation link",
      sourceQuote: 'wait for the activation email',
      phase: 'checkpoint',
      dependsOn: ['register'],
    },
    {
      id: 'activate',
      kind: 'action',
      requirement: 'Open the activation link from the email',
      sourceQuote: 'open its activation link',
      phase: 'checkpoint',
      dependsOn: ['email'],
    },
    {
      id: 'active',
      kind: 'observation',
      requirement: 'The site reports the account active for that address',
      sourceQuote: 'verify the account is reported active for that address',
      phase: 'final',
      dependsOn: ['activate'],
    },
  ],
};
/** Scripted controller for the sign-up journey; `onFailure` decides what to do when the service says no email came. */
export function scriptedAsk(log: string[], onFailure: 'stop' | 'retry' = 'stop'): Ask {
  const byText = (obs: any, pred: (e: any) => boolean) => {
    const e = obs.elements.find(pred);
    if (!e) throw Error('fixture element not observed: ' + pred.toString());
    return e.ref;
  };
  let step = 0;
  return async (prompt, input, purpose) => {
    log.push(purpose);
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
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
        files = (input.files ?? []) as any[],
        shot = input.currentScreenshot ?? input.sourceScreenshots[0]?.id;
      return {
        checks: input.assigned.map((o: any) => {
          const mine = caps.filter((c) => c.requirements.includes(o.id)).map((c) => c.id);
          if (o.id === 'email') {
            const mail = files.find((f) => f.kind === 'service' && f.service === 'email' && f.ok);
            return mail
              ? {
                  id: o.id,
                  status: 'verified',
                  reason: 'Service evidence ' + mail.id + ': ' + mail.answer.slice(0, 80),
                  sources: [mail.id],
                }
              : {
                  id: o.id,
                  status: 'missing',
                  reason: 'No successful email service exchange in evidence',
                  sources: [],
                };
          }
          if (o.id === 'active') {
            const c = caps.find((c) => c.name === 'activeNotice');
            if (!c) return { id: o.id, status: 'missing', reason: 'no capture', sources: [] };
            const ok = /is active/.test(c.value);
            return {
              id: o.id,
              status: ok ? 'verified' : 'mismatch',
              reason: c.value,
              sources: [c.id],
            };
          }
          return {
            id: o.id,
            status: 'verified',
            reason: 'Evidence present: ' + (mine.join(',') || 'trace'),
            sources: mine.length ? mine : [shot],
          };
        }),
      };
    }
    const obs = input.observation;
    step++;
    const state = {
      page: obs.title,
      subject: 'sign-up',
      phase: 'step ' + step,
      previousActionEffect: step === 1 ? 'not-applicable' : 'confirmed',
      effectEvidence: 'scripted',
    };
    const goal = {
      requirementIds: ['register'],
      goal: 'scripted',
      progress: 'advanced',
      evidence: 'scripted',
    };
    const fb = input.feedback;
    if (fb?.operation === 'service') {
      return {
        state,
        goal,
        next: {
          type: 'act',
          browser: { type: 'open', url: fb.extracted.links[0] },
          requirements: ['activate'],
          fact: {
            description: 'Open the activation link from the email',
            target: 'activation link',
            value: fb.extracted.links[0],
            expectedEffect: 'account activated page',
          },
          checkpoint: true,
        },
      };
    }
    if (fb?.operation === 'service-failed') {
      if (onFailure === 'retry')
        return {
          state,
          goal,
          next: {
            type: 'service',
            service: 'email',
            action: 'await',
            prompt: 'retry: activation email for ' + input.serviceIdentities.email.address,
            requirements: ['email'],
          },
        };
      return {
        state,
        goal,
        next: {
          type: 'stop',
          reason: 'The activation email never arrived: ' + fb.error,
          blocker: 'tester-limitation',
        },
      };
    }
    if (obs.title === 'Sign up') {
      const address = input.serviceIdentities?.email?.address;
      if (!address) throw Error('scripted controller expected serviceIdentities.email.address');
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
                ref: byText(
                  obs,
                  (e) => e.tag === 'input' && /Email address/.test(e.name ?? e.text ?? ''),
                ),
                text: address,
              },
              requirements: ['register'],
              fact: {
                description: 'Type the run mailbox address',
                target: 'email field',
                value: address,
                expectedEffect: 'address entered',
              },
            },
            {
              type: 'act',
              browser: { type: 'click', ref: byText(obs, (e) => e.text === 'Create account') },
              requirements: ['register'],
              fact: {
                description: 'Submit the sign-up form',
                target: 'Create account button',
                value: null,
                expectedEffect: 'confirmation page',
              },
              checkpoint: true,
            },
          ],
        },
      };
    }
    if (obs.title === 'Check your email') {
      if (!input.saved.captures.some((c: string) => c.includes('sentNotice')))
        return {
          state,
          goal,
          next: {
            type: 'capture',
            caption: 'Sent notice',
            captures: [
              {
                refs: [byText(obs, (e) => e.tag === 'p' && e.text.includes('We sent'))],
                name: 'sentNotice',
                requirements: ['sent'],
                subject: 'confirmation page',
                property: 'notice text',
                context: '',
              },
            ],
          },
        };
      return {
        state,
        goal,
        next: {
          type: 'service',
          service: 'email',
          action: 'await',
          prompt:
            'Activation email sent to ' +
            input.serviceIdentities.email.address +
            ' by Acme just now: give me the activation link',
          params: [{ name: 'subjectContains', value: 'activate' }],
          requirements: ['email'],
          purpose: 'get the activation link',
        },
      };
    }
    if (obs.title === 'Activated') {
      if (!input.saved.captures.some((c: string) => c.includes('activeNotice')))
        return {
          state,
          goal,
          next: {
            type: 'capture',
            caption: 'Active notice',
            captures: [
              {
                refs: [byText(obs, (e) => e.tag === 'p' && e.text.includes('is active'))],
                name: 'activeNotice',
                requirements: ['active'],
                subject: 'activation page',
                property: 'notice text',
                context: '',
              },
            ],
          },
        };
      return { state, goal, next: { type: 'finish' } };
    }
    throw Error('unexpected page ' + obs.title + ' feedback ' + JSON.stringify(fb).slice(0, 200));
  };
}
