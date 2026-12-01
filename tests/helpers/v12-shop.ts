import { createServer } from 'node:http';
import type { Ask } from '../../src/model/ask.js';
/** Tiny multi-page shop. The product page price can be seeded wrong to prove
 * that a DOM-read mismatch still fails the test through the shared verifier. */
export type ShopConfig = {
  price: string;
  searchLabel?: string;
  searchName?: string;
  collapsedHelp?: boolean;
};
export function shop(productPrice: string | (() => ShopConfig)) {
  const cfg = () => (typeof productPrice === 'string' ? { price: productPrice } : productPrice());
  const page = (title: string, body: string) => {
    const c = cfg(),
      label = c.searchLabel ?? 'Search products',
      qname = c.searchName ?? 'q';
    return `<!doctype html><html><head><title>${title}</title><style>.hidden{display:none}.card{border:1px solid #ccc;padding:8px;margin:8px;width:300px}</style></head><body>
<header><h1>Green Desk Shop</h1><form action="/search" method="get"><input name="${qname}" placeholder="${label}" aria-label="${label}"><button type="submit">Search</button></form><a class="hidden" href="/returns">hidden returns</a></header>
<main>${body}</main>
<div style="height:2500px"></div>
<footer><h2>Help</h2>${c.collapsedHelp ? "<button onclick=\"document.getElementById('help').style.display='block'\">Show help links</button>" : ''}<ul id="help" style="display:${c.collapsedHelp ? 'none' : 'block'}"><li><a href="/about">About us</a></li><li><a href="/returns">Returns and claims</a></li></ul></footer></body></html>`;
  };
  return createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    res.setHeader('content-type', 'text/html');
    if (url.pathname === '/') return res.end(page('Home', '<p>Welcome. Use the search above.</p>'));
    if (url.pathname === '/search')
      return res.end(
        page(
          'Results',
          '<h2>Results for ' +
            (url.searchParams.get('q') ?? '') +
            '</h2><div class="card"><a href="/p/1">LAGKAPTEN / ALEX</a><p>Desk, white, 140x60 cm</p><span class="price">$317</span></div><div class="card"><a href="/p/2">LAGKAPTEN / ADILS</a><p>Desk, white, 120x60 cm</p><span class="price">$99</span></div>',
        ),
      );
    if (url.pathname === '/p/1')
      return res.end(
        page(
          'Product',
          '<h1 id="name">LAGKAPTEN / ALEX</h1><p>Desk, white, 140x60 cm</p><div class="price" id="price">' +
            cfg().price +
            '</div><button>Add to cart</button><section><h3>Measurements</h3><p id="dims">Length 140 cm; Width 60 cm; Height 73 cm</p></section>',
        ),
      );
    if (url.pathname === '/returns')
      return res.end(
        page(
          'Returns',
          '<h1>Returns and claims</h1><p id="policy">You can return any unused product within 365 days with proof of purchase for a full refund.</p>',
        ),
      );
    res.statusCode = 404;
    res.end(page('Missing', '<p>Not found</p>'));
  });
}
export const scenario =
  'Starting from the homepage, search for a desk. Open the first product from the results and verify that its name and price match the selected result. Find the returns policy through the website footer. Do not add anything to the cart.';
export const plan = {
  obligations: [
    {
      id: 'search',
      kind: 'action',
      requirement: 'Search for a desk from the homepage',
      sourceQuote: 'search for a desk',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'result',
      kind: 'observation',
      requirement: 'Record the first result name and price',
      sourceQuote: 'Open the first product from the results',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'open',
      kind: 'action',
      requirement: 'Open the first product',
      sourceQuote: 'Open the first product from the results',
      phase: 'checkpoint',
      dependsOn: [],
      preconditions: ['search'],
    },
    {
      id: 'product_match',
      kind: 'comparison',
      requirement: 'Product page name and price match the selected result',
      sourceQuote: 'verify that its name and price match the selected result',
      phase: 'checkpoint',
      dependsOn: ['result'],
    },
    {
      id: 'returns',
      kind: 'action',
      requirement: 'Find the returns policy through the footer and read its content',
      sourceQuote: 'Find the returns policy through the website footer',
      phase: 'final',
      dependsOn: [],
    },
    {
      id: 'no_cart',
      kind: 'constraint',
      requirement: 'Nothing is added to the cart',
      sourceQuote: 'Do not add anything to the cart',
      phase: 'throughout',
      dependsOn: [],
    },
  ],
};
/** Scripted controller: looks up refs in the observation by text, like the model would. */
export function scriptedAsk(log: string[]): Ask {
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
      return {
        screenshotIds: ids.length ? ids : [input.catalog[0].id],
        reason: 'scripted: frames with captures',
      };
    }
    if (purpose === 'verify') {
      if (input.previousConclusion)
        return {
          checks: [
            {
              ...input.previousConclusion,
              reason: input.previousConclusion.reason ?? 'reconsidered from source',
            },
          ],
          corrections: [],
        };
      // Mismatch confirmation (source-only, no values supplied): a re-read of the pixels still shows the same contradiction.
      const confirming = (input.consistencyIssues ?? []).filter((q: any) =>
        /Reproduction check/.test(q.reviewQuestion ?? q.reason ?? ''),
      );
      if (confirming.length)
        return {
          checks: input.assigned.map((o: any) => ({
            id: o.id,
            status: confirming.some((q: any) => q.requirementId === o.id) ? 'mismatch' : 'verified',
            reason: 'reproduced: the product page still shows a different price',
            sources: [input.currentScreenshot ?? input.sourceScreenshots[0]?.id].filter(Boolean),
          })),
        };
      // Real comparison of engine-read values: name and price must agree between the result card and product page.
      const caps = input.captures as any[];
      const shot = input.currentScreenshot ?? input.sourceScreenshots[0]?.id;
      // A verifier may still emit a 'correction' for an engine-read capture; the engine must drop it, not fail the verdict.
      const stray = caps.some((c) => c.id === 'c0' && c.source === 'browser')
        ? {
            corrections: [
              {
                captureId: 'c0',
                sourceId: shot,
                value: 'stray',
                reason: 'should be ignored for DOM captures',
              },
            ],
          }
        : {};
      return {
        ...stray,
        checks: input.assigned.map((o: any) => {
          const mine = caps.filter((c) => c.requirements.includes(o.id)).map((c) => c.id);
          if (o.id === 'product_match') {
            const a = caps.find((c) => c.name === 'resultCard'),
              b = caps.find((c) => c.name === 'productName'),
              p = caps.find((c) => c.name === 'productPrice');
            if (!a || !b || !p)
              return {
                id: o.id,
                status: 'missing',
                reason: 'Need both result card and product captures',
                sources: [],
              };
            const ok = a.value.includes(b.value) && a.value.includes(p.value);
            return {
              id: o.id,
              status: ok ? 'verified' : 'mismatch',
              reason:
                (ok ? 'Result card ' : 'Result card does NOT contain product values: ') +
                JSON.stringify(a.value) +
                ' vs ' +
                b.value +
                ' / ' +
                p.value,
              sources: [a.id, b.id, p.id],
            };
          }
          if (o.id === 'no_cart')
            return {
              id: o.id,
              status: 'verified',
              reason: 'No click on an add-to-cart control in the trace',
              sources: input.trace.slice(0, 1).map((t: any) => t.id),
            };
          return {
            id: o.id,
            status: 'verified',
            reason: 'Evidence present: ' + mine.join(','),
            sources: mine.length ? mine : [shot],
          };
        }),
      };
    }
    const obs = input.observation;
    step++;
    const state = {
      page: obs.title,
      subject: 'test',
      phase: 'step ' + step,
      previousActionEffect: step === 1 ? 'not-applicable' : 'confirmed',
      effectEvidence: 'scripted',
    };
    const goal = {
      requirementIds: ['search'],
      goal: 'scripted',
      progress: 'advanced',
      evidence: 'scripted',
    };
    if (obs.title === 'Home')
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
                ref: byText(obs, (e) => e.name === 'Search products'),
                text: 'desk',
              },
              requirements: ['search'],
              fact: {
                description: 'Type desk',
                target: 'search box',
                value: 'desk',
                expectedEffect: 'text entered',
              },
            },
            {
              type: 'act',
              browser: {
                type: 'press',
                ref: byText(obs, (e) => e.name === 'Search products'),
                key: 'Enter',
              },
              requirements: ['search'],
              fact: {
                description: 'Submit search',
                target: 'search box',
                value: null,
                expectedEffect: 'results page',
              },
              checkpoint: true,
            },
          ],
        },
      };
    if (obs.title === 'Results') {
      if (input.observation.truncation.omitted) throw Error('fixture should not truncate');
      return {
        state,
        goal,
        next: {
          type: 'batch',
          operations: [
            {
              type: 'capture',
              caption: 'First result',
              captures: [
                {
                  refs: [
                    byText(obs, (e) => e.text === 'LAGKAPTEN / ALEX' && e.interactive),
                    byText(obs, (e) => e.text === 'Desk, white, 140x60 cm'),
                    byText(obs, (e) => e.text === '$317'),
                  ],
                  name: 'resultCard',
                  requirements: ['result'],
                  subject: 'first result card',
                  property: 'name, description and price',
                  context: 'results list',
                },
              ],
            },
            {
              type: 'act',
              browser: {
                type: 'click',
                ref: byText(obs, (e) => e.text === 'LAGKAPTEN / ALEX' && e.interactive),
              },
              requirements: ['open'],
              fact: {
                description: 'Open first result',
                target: 'first product link',
                value: null,
                expectedEffect: 'product page',
              },
              checkpoint: true,
              sourceCaptureIds: ['c0'],
            },
          ],
        },
      };
    }
    if (obs.title === 'Product') {
      if (!input.feedback || input.feedback.operation !== 'find')
        return {
          state,
          goal,
          next: {
            type: 'batch',
            operations: [
              {
                type: 'capture',
                caption: 'Product identity',
                captures: [
                  {
                    refs: [
                      byText(obs, (e) => e.role === 'heading' && e.text.startsWith('LAGKAPTEN')),
                    ],
                    name: 'productName',
                    requirements: ['product_match'],
                    subject: 'product page',
                    property: 'name',
                    context: '',
                  },
                  {
                    refs: [byText(obs, (e) => e.tag === 'div' && /^\$/.test(e.text))],
                    name: 'productPrice',
                    requirements: ['product_match'],
                    subject: 'product page',
                    property: 'price',
                    context: '',
                  },
                ],
              },
            ],
          },
        };
      if (input.feedback.operation === 'find')
        return {
          state,
          goal,
          next: {
            type: 'act',
            browser: {
              type: 'click',
              ref: input.feedback.matches.find((m: any) => m.text === 'Returns and claims').ref,
            },
            requirements: ['returns'],
            fact: {
              description: 'Open returns from footer',
              target: 'footer returns link',
              value: null,
              expectedEffect: 'returns page',
            },
            checkpoint: true,
          },
        };
    }
    if (obs.title === 'Product' && !input.feedback) throw Error('unreachable');
    if (obs.title === 'Returns')
      return {
        state,
        goal,
        next: {
          type: 'batch',
          operations: [
            {
              type: 'capture',
              caption: 'Policy',
              captures: [
                {
                  refs: [byText(obs, (e) => e.tag === 'p' && e.text.includes('365 days'))],
                  name: 'policy',
                  requirements: ['returns'],
                  subject: 'returns page',
                  property: 'policy text',
                  context: '',
                },
              ],
            },
          ],
        },
      };
    throw Error('unexpected page ' + obs.title);
  };
}
// After capturing product values the controller asks find, then clicks; after policy capture it finishes.
export function withFinish(inner: Ask): Ask {
  let productCaptured = false,
    policyCaptured = false;
  return async (prompt, input, purpose, images) => {
    if (purpose === 'decide') {
      const fb = input.feedback;
      // Asked to reproduce a mismatch: the scripted tester re-runs the final review (the page state is unchanged).
      if (fb?.operation === 'reproduce-mismatch')
        return {
          state: {
            page: input.observation.title,
            subject: 't',
            phase: 'reproduce',
            previousActionEffect: 'confirmed',
            effectEvidence: 's',
          },
          goal: {
            requirementIds: [fb.requirements[0].id],
            goal: 'reproduce',
            progress: 'advanced',
            evidence: 'e',
          },
          next: { type: 'finish' },
        };
      if (fb?.operation === 'capture-saved' || fb?.operation === 'batch') {
        if (
          fb.saved?.some((s: any) => s.name === 'policy') ||
          fb.operations?.some((o: any) => o.captures?.some((c: any) => c.id === 'c3'))
        )
          policyCaptured = true;
        if (
          fb.saved?.some((s: any) => s.name === 'productPrice') ||
          fb.operations?.some((o: any) => o.captures?.some((c: any) => c.id === 'c2'))
        )
          productCaptured = true;
      }
      const state = {
          page: input.observation.title,
          subject: 't',
          phase: 't',
          previousActionEffect: 'confirmed',
          effectEvidence: 's',
        },
        goal = { requirementIds: ['search'], goal: 'g', progress: 'advanced', evidence: 'e' };
      if (policyCaptured && input.observation.title === 'Returns')
        return { state, goal, next: { type: 'finish' } };
      if (productCaptured && input.observation.title === 'Product' && fb?.operation !== 'find')
        return {
          state,
          goal,
          next: { type: 'find', query: 'Returns', purpose: 'locate footer returns link' },
        };
    }
    return inner(prompt, input, purpose, images);
  };
}
