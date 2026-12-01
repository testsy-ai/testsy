// The desk page and its scripted model, shared by the tests that drive the whole engine with no real model behind it
// (tests/v12-replay.test.ts, tests/v12-tools-run.test.ts).
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { runV12 } from '../../src/run.js';
import type { Ask } from '../../src/model/ask.js';
import { outcomeOf, type Scrub } from './replay-ask.js';

const state = {
  page: 'p',
  subject: 's',
  phase: 'p',
  previousActionEffect: 'confirmed',
  effectEvidence: 'e',
};
const goal = (id: string) => ({
  requirementIds: [id],
  goal: 'g',
  progress: 'advanced',
  evidence: 'e',
});
const plan = {
  obligations: ['price', 'count'].map((id) => ({
    id,
    kind: 'observation',
    requirement: `Record the ${id}`,
    sourceQuote: `record the ${id}`,
    phase: 'checkpoint',
    dependsOn: [],
  })),
};
const capture = (name: string, bbox: object, subject: string, value: string) => ({
  bbox,
  name,
  requirements: [name],
  kind: 'value',
  subject,
  property: name,
  value,
  context: '',
  uncertainty: '',
  originActionId: null,
});

/** A scripted model: plans two readings, records both from the first screen, then finishes. */
export function scripted(): Ask {
  let n = 0;
  return async (_prompt, i, purpose) => {
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'test', findings: [] };
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence')
      return { screenshotIds: [i.catalog.at(-1).id], reason: 'scripted' };
    if (purpose === 'verify')
      return {
        checks: i.assigned.map((o: any) => ({
          id: o.id,
          status: 'verified',
          reason: 'scripted',
          sources: (i.captures as any[])
            .filter((c) => c.requirements.includes(o.id))
            .map((c) => c.id)
            .concat(i.currentScreenshot ? [i.currentScreenshot] : [])
            .slice(0, 3),
        })),
      };
    if (n++ === 0)
      return {
        state,
        goal: goal('price'),
        next: {
          type: 'capture_visual',
          caption: 'price and count',
          captures: [
            capture('price', { x: 16, y: 76, width: 70, height: 30 }, 'desk', '$317'),
            capture('count', { x: 20, y: 160, width: 200, height: 60 }, 'canvas', 'Count: 5'),
          ],
        },
      };
    return { state, goal: goal('count'), next: { type: 'finish' } };
  };
}

const page = (price: string) =>
  `<!doctype html><title>Desk</title><body style="margin:0;font:20px sans-serif"><h1 style="margin:10px">LAGKAPTEN desk</h1><p id="price" style="position:absolute;left:20px;top:80px;margin:0">${price}</p>
<canvas id="c" width="200" height="60" style="position:absolute;left:20px;top:160px"></canvas><script>const x=document.getElementById('c').getContext('2d');x.font='20px sans-serif';x.fillText('Count: 5',10,35);</script>`;

/** One run of the desk page. `makeAsk` gets the scrub list for this run's server address and folder. */
export async function run(price: string, makeAsk: (scrub: Scrub[]) => Ask) {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(page(price));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const origin = `http://127.0.0.1:${(srv.address() as any).port}`;
  const out = join(await mkdtemp(join(tmpdir(), 'v12-replay-')), 'run');
  const scrub = [
    { from: origin, to: '{{ORIGIN}}' },
    { from: out, to: '{{OUT}}' },
  ];
  try {
    const { result } = await runV12(
      {
        url: origin + '/',
        scenario: 'Please record the price and record the drawn count.',
        vision: 'always',
        uiInspection: 'off',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      } as any,
      { out, ask: makeAsk(scrub), usage: () => ({ calls: 0 }) },
    );
    return { result, outcome: await outcomeOf(result, out) };
  } finally {
    srv.close();
  }
}
