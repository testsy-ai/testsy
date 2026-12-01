import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { chromium } from 'playwright';
import { runV12 } from '../src/run.js';
import { observePage, needsVision } from '../src/web/browser/observe.js';
import type { Ask } from '../src/model/ask.js';

/** Canvas counter: the only readable value lives in canvas pixels; a click on the canvas increments it.
 * Also a hidden file input + a download of a real PNG for upload/download receipts. */
const canvasPage = `<!doctype html><html><head><title>Canvas app</title></head><body style="margin:0">
<canvas id="c" width="1200" height="700" style="display:block"></canvas>
<input type="file" id="file" style="display:none"><button id="pick" onclick="document.getElementById('file').click()">Choose image</button><span id="picked"></span>
<a id="dl" href="/out.png" download="out.png">Download output</a>
<script>
let n=0;const c=document.getElementById('c'),ctx=c.getContext('2d');
function draw(){ctx.fillStyle='#fff';ctx.fillRect(0,0,c.width,c.height);ctx.fillStyle='#000';ctx.font='48px sans-serif';ctx.fillText('Count: '+n,40,80);ctx.fillStyle='#09f';ctx.fillRect(500,300,200,120);ctx.fillStyle='#fff';ctx.font='28px sans-serif';ctx.fillText('+1',580,370);}
c.addEventListener('click',e=>{if(e.offsetX>=500&&e.offsetX<=700&&e.offsetY>=300&&e.offsetY<=420){n++;draw();}});draw();
document.getElementById('file').addEventListener('change',e=>{document.getElementById('picked').textContent='Selected: '+e.target.files[0].name;});
</script></body></html>`;
const scenario =
  'Click the +1 button drawn on the canvas once and verify the drawn count becomes 1. Then choose the supplied image through the normal UI and verify its name is shown. Download the output and verify the downloaded file is a valid 20 by 10 pixel PNG.';
const plan = {
  obligations: [
    {
      id: 'increment',
      kind: 'action',
      requirement: 'Click the drawn +1 button once',
      sourceQuote: 'Click the +1 button drawn on the canvas once',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'count',
      kind: 'observation',
      requirement: 'The drawn count shows 1 after the click',
      sourceQuote: 'verify the drawn count becomes 1',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'choose',
      kind: 'action',
      requirement: 'Choose the supplied image and verify its name is shown',
      sourceQuote: 'choose the supplied image through the normal UI and verify its name is shown',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'download',
      kind: 'action',
      requirement: 'Download the output and verify it is a valid 20 by 10 PNG',
      sourceQuote: 'verify the downloaded file is a valid 20 by 10 pixel PNG',
      phase: 'final',
      dependsOn: [],
    },
  ],
};
function ask(log: string[]): Ask {
  let turn = 0;
  return async (prompt, input, purpose) => {
    log.push(purpose);
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'test', findings: [] };
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence')
      return { screenshotIds: [input.catalog.at(-1).id], reason: 'latest' };
    if (purpose === 'pre-click') {
      assert.ok(input.click.imagePixels.x > 0 && input.click.imagePixels.y > 0);
      return {
        status: 'confirmed',
        observedTarget: 'drawn +1 button',
        reason: 'point inside the button',
      };
    }
    if (purpose === 'verify') {
      if (input.previousConclusion)
        return { checks: [{ ...input.previousConclusion }], corrections: [] };
      const caps = input.captures as any[],
        files = input.files as any[],
        shot = input.currentScreenshot ?? input.sourceScreenshots[0]?.id;
      return {
        checks: input.assigned.map((o: any) => {
          if (o.id === 'count') {
            const c = caps.find((c) => c.name === 'drawnCount');
            return c
              ? {
                  id: o.id,
                  status: c.value === 'Count: 1' ? 'verified' : 'mismatch',
                  reason: 'drawn count read as ' + c.value,
                  sources: [c.id],
                }
              : { id: o.id, status: 'missing', reason: 'no count capture', sources: [] };
          }
          if (o.id === 'choose') {
            const c = caps.find((c) => c.name === 'pickedName');
            return c
              ? {
                  id: o.id,
                  status: c.value.includes('qa-pattern.png') ? 'verified' : 'mismatch',
                  reason: c.value,
                  sources: [c.id],
                }
              : { id: o.id, status: 'missing', reason: 'no capture', sources: [] };
          }
          if (o.id === 'download') {
            const d = files.find((f) => f.kind === 'download' && f.status === 'saved');
            return d
              ? {
                  id: o.id,
                  status:
                    d.decoded && d.format === 'png' && d.width === 20 && d.height === 10
                      ? 'verified'
                      : 'mismatch',
                  reason: JSON.stringify({ format: d.format, width: d.width, height: d.height }),
                  sources: [d.id],
                }
              : { id: o.id, status: 'missing', reason: 'no saved download', sources: [] };
          }
          return { id: o.id, status: 'verified', reason: 'action recorded', sources: [shot] };
        }),
      };
    }
    const obs = input.observation;
    turn++;
    const state = {
        page: obs.title,
        subject: 'canvas',
        phase: 't' + turn,
        previousActionEffect: turn === 1 ? 'not-applicable' : 'confirmed',
        effectEvidence: 'scripted',
      },
      goal = { requirementIds: ['increment'], goal: 'g', progress: 'advanced', evidence: 'e' };
    assert.equal(input.visionActive, true, 'canvas page activates vision mode');
    assert.equal(input.screenshotIncluded, obs.elements ? input.screenshotIncluded : null);
    const fb = input.feedback;
    if (turn === 1)
      return {
        state,
        goal,
        next: {
          type: 'act',
          browser: { type: 'click_at', x: 600, y: 360 },
          requirements: ['increment'],
          fact: {
            description: 'Click drawn +1',
            target: 'canvas button',
            value: null,
            expectedEffect: 'count becomes 1',
          },
          checkpoint: true,
        },
      };
    if (turn === 2)
      return {
        state,
        goal,
        next: {
          type: 'capture_visual',
          caption: 'Count after click',
          captures: [
            {
              bbox: { x: 40, y: 40, width: 260, height: 60 },
              name: 'drawnCount',
              requirements: ['count'],
              subject: 'canvas counter',
              property: 'drawn count text',
              value: 'Count: 1',
              context: 'top-left of canvas',
            },
          ],
        },
      };
    if (turn === 3) {
      const file = obs.elements.find((e: any) => e.role === 'file-input');
      assert.ok(file, 'hidden file input is listed');
      return {
        state,
        goal,
        next: {
          type: 'act',
          browser: { type: 'upload', ref: file.ref, file: 0 },
          requirements: ['choose'],
          fact: {
            description: 'Choose supplied image',
            target: 'file input',
            value: 'qa-pattern.png',
            expectedEffect: 'name shown',
          },
        },
      };
    }
    if (turn === 4) {
      const picked = obs.elements.find((e: any) => e.text.startsWith('Selected:'));
      return {
        state,
        goal,
        next: {
          type: 'capture',
          caption: 'Picked name',
          captures: [
            {
              refs: [picked.ref],
              name: 'pickedName',
              requirements: ['choose'],
              subject: 'picker',
              property: 'selected file name',
              context: '',
            },
          ],
        },
      };
    }
    if (turn === 5) {
      const dl = obs.elements.find((e: any) => e.text === 'Download output');
      return {
        state,
        goal,
        next: {
          type: 'act',
          browser: { type: 'click', ref: dl.ref },
          requirements: ['download'],
          fact: {
            description: 'Download output',
            target: 'download link',
            value: null,
            expectedEffect: 'file saved',
          },
          checkpoint: true,
        },
      };
    }
    if (turn === 6) {
      assert.ok(fb?.receipt?.dispatched);
      return {
        state,
        goal,
        next: {
          type: 'act',
          browser: { type: 'wait', seconds: 1 },
          requirements: ['download'],
          fact: {
            description: 'wait for download',
            target: '-',
            value: null,
            expectedEffect: 'saved',
          },
        },
      };
    }
    return { state, goal, next: { type: 'finish' } };
  };
}

test('vision mode on a canvas app: coordinate click, visual capture, hidden file input upload, download inspection; and needsVision routing', async () => {
  const png = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#f00' } })
    .png()
    .toBuffer();
  const server = createServer((req, res) => {
    if (req.url === '/out.png') {
      res.setHeader('content-type', 'image/png');
      return res.end(png);
    }
    res.setHeader('content-type', 'text/html');
    res.end(canvasPage);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/`;
  const dir = await mkdtemp(join(tmpdir(), 'v12-vision-'));
  try {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(url);
    const obs = await observePage(page);
    assert.equal(needsVision(obs), true);
    assert.ok(obs.canvasCoverage > 0.5);
    await page.setContent(
      '<h1>Shop</h1><a href="/a">A</a><a href="/b">B</a><button>Go</button><input>',
    );
    assert.equal(needsVision(await observePage(page)), false);
    await browser.close();
    const log: string[] = [];
    const { result } = await runV12(
      {
        url,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
        uploads: [join(process.cwd(), 'assets', 'qa-pattern.png')],
      },
      { out: join(dir, 'run'), ask: ask(log), usage: () => ({ calls: log.length }) },
    );
    assert.equal(
      result.status,
      'passed',
      JSON.stringify({ c: result.category, e: result.error, checks: result.audit.checks }, null, 1),
    );
    assert.ok(result.observationSummary.visionTurns >= 6);
    assert.equal(
      result.observationSummary.screenshotsToModel,
      result.observationSummary.visionTurns,
    );
    const caps = JSON.parse(await readFile(join(dir, 'run', 'captures.json'), 'utf8'));
    assert.equal(caps.find((c: any) => c.name === 'drawnCount').source, 'screenshot');
    assert.equal(caps.find((c: any) => c.name === 'pickedName').source, 'browser');
    assert.match(caps.find((c: any) => c.name === 'pickedName').value, /qa-pattern\.png/);
    const trace = JSON.parse(await readFile(join(dir, 'run', 'trace.json'), 'utf8'));
    assert.equal(
      trace.find((t: any) => t.action?.type === 'click_at').receipt.target.canvas,
      true,
      'coordinate receipt names the canvas under the point',
    );
    assert.equal(
      trace.find((t: any) => t.action?.type === 'click_at').preClick.status,
      'confirmed',
      'canvas click was target-checked before dispatch',
    );
    assert.equal(result.downloads[0].status, 'saved');
    assert.equal(result.downloads[0].width, 20);
    // Outside vision mode, coordinate actions are refused at the engine boundary.
    const dom = await runV12(
      {
        url,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 60000,
        vision: 'never',
        maxModelCalls: 12,
      },
      {
        out: join(dir, 'dom'),
        ask: async (p, input, purpose) => {
          if (purpose === 'ui-inspection')
            return { status: 'no-visible-defect', reason: 'test', findings: [] };
          if (purpose === 'plan') return plan;
          if (purpose === 'plan-coverage') return { gaps: [] };
          if (purpose === 'verify')
            return {
              checks: input.assigned.map((o: any) => ({
                id: o.id,
                status: 'missing',
                reason: 'nothing recorded',
                sources: [],
              })),
            };
          if (
            input.feedback?.operation === 'action' ||
            input.feedback?.operation === 'stop-converted-to-review'
          )
            return {
              state: {
                page: 'x',
                subject: 'x',
                phase: 'x',
                previousActionEffect: 'confirmed',
                effectEvidence: 'x',
              },
              goal: { requirementIds: ['increment'], goal: 'g', progress: 'none', evidence: 'e' },
              next: {
                type: 'stop',
                reason: String(input.feedback.receipt?.error ?? input.feedback.yourStopReason),
              },
            };
          return {
            state: {
              page: 'x',
              subject: 'x',
              phase: 'x',
              previousActionEffect: 'not-applicable',
              effectEvidence: 'x',
            },
            goal: { requirementIds: ['increment'], goal: 'g', progress: 'none', evidence: 'e' },
            next: {
              type: 'act',
              browser: { type: 'click_at', x: 600, y: 360 },
              requirements: ['increment'],
              fact: { description: 'd', target: 't', value: null, expectedEffect: 'e' },
            },
          };
        },
        usage: () => ({ calls: 0 }),
      },
    );
    assert.equal(dom.result.category, 'evidence_failure');
    assert.match(dom.result.error ?? '', /visionActive=true/);
  } finally {
    server.close();
  }
});

test('hybrid: a stalled DOM search switches vision on for the next turn, and a coordinate click resolves back to a DOM ref', async () => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><html><head><title>Icon app</title></head><body>
 <nav><a href="/">Home</a> <a href="/help">Help</a> <a href="/contact">Contact</a> <button>Menu</button></nav><h1>Account</h1><p>Balance is hidden until you press the icon.</p>
 <button id="eye" style="position:absolute;left:400px;top:300px;width:40px;height:40px;border-radius:20px"></button>
 <div id="bal" style="display:none;position:absolute;left:460px;top:308px">Balance: $42.10</div>
 <script>document.getElementById('eye').onclick=()=>{document.getElementById('bal').style.display='block';};</script></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/`,
    dir = await mkdtemp(join(tmpdir(), 'v12-hybrid-'));
  const scenario2 = 'Reveal the balance and verify it is shown.';
  const plan2 = {
    obligations: [
      {
        id: 'reveal',
        kind: 'action',
        requirement: 'Reveal the balance',
        sourceQuote: 'Reveal the balance',
        phase: 'checkpoint',
        dependsOn: [],
      },
      {
        id: 'shown',
        kind: 'observation',
        requirement: 'Balance is shown',
        sourceQuote: 'verify it is shown',
        phase: 'final',
        dependsOn: [],
      },
    ],
  };
  const seen: any[] = [];
  let turn = 0;
  const ask: Ask = async (prompt, input, purpose) => {
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'test', findings: [] };
    if (purpose === 'plan') return plan2;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify') {
      if (input.previousConclusion)
        return { checks: [{ ...input.previousConclusion }], corrections: [] };
      const c = (input.captures as any[]).find((c) => c.name === 'balance');
      return {
        checks: input.assigned.map((o: any) =>
          o.id === 'shown'
            ? c
              ? {
                  id: o.id,
                  status: /\$42\.10/.test(c.value) ? 'verified' : 'mismatch',
                  reason: c.value,
                  sources: [c.id],
                }
              : { id: o.id, status: 'missing', reason: 'no capture', sources: [] }
            : {
                id: o.id,
                status: 'verified',
                reason: 'clicked',
                sources: [
                  input.trace.find((t: any) => t.op === 'act')?.id ?? input.sourceScreenshots[0].id,
                ],
              },
        ),
      };
    }
    turn++;
    seen.push({
      turn,
      visionActive: input.visionActive,
      visionReason: input.visionReason,
      screenshot: input.screenshotIncluded,
    });
    const state = {
        page: 'Icon app',
        subject: 'x',
        phase: 't' + turn,
        previousActionEffect: turn === 1 ? 'not-applicable' : 'confirmed',
        effectEvidence: 's',
      },
      goal = { requirementIds: ['reveal'], goal: 'g', progress: 'advanced', evidence: 'e' };
    if (turn === 1) {
      assert.equal(input.visionActive, false, 'healthy DOM turn is text-only');
      return {
        state,
        goal,
        next: { type: 'find', query: 'Reveal balance', purpose: 'locate the reveal control' },
      };
    }
    if (turn === 2) {
      assert.equal(input.visionActive, true, 'a failed search brings vision in');
      assert.match(input.visionReason, /stalled/);
      assert.ok(input.screenshotIncluded, 'screenshot attached on the stalled turn');
      return {
        state,
        goal,
        next: {
          type: 'act',
          browser: { type: 'click_at', x: 420, y: 320 },
          requirements: ['reveal'],
          fact: {
            description: 'Press the eye icon',
            target: 'round icon button',
            value: null,
            expectedEffect: 'balance appears',
          },
          checkpoint: true,
        },
      };
    }
    if (turn === 3) {
      assert.ok(input.feedback.receipt.resolvedRef, 'coordinate click resolved to a DOM ref');
      const bal = input.observation.elements.find((e: any) => e.text.startsWith('Balance:'));
      return {
        state,
        goal,
        next: {
          type: 'capture',
          caption: 'balance',
          captures: [
            {
              refs: [bal.ref],
              name: 'balance',
              requirements: ['shown'],
              subject: 'account',
              property: 'balance',
              context: '',
            },
          ],
        },
      };
    }
    return { state, goal, next: { type: 'finish' } };
  };
  try {
    const { result } = await runV12(
      {
        url,
        scenario: scenario2,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 60000,
      },
      { out: join(dir, 'run'), ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(
      result.status,
      'passed',
      JSON.stringify({ c: result.category, e: result.error, seen }, null, 1),
    );
    const trace = JSON.parse(await readFile(join(dir, 'run', 'trace.json'), 'utf8'));
    const click = trace.find((t: any) => t.op === 'act');
    assert.equal(click.action.type, 'click');
    assert.match(click.action.ref, /^e\d+$/);
    assert.deepEqual(click.action.viaCoordinates, { x: 420, y: 320 });
    assert.ok(
      click.target?.structureKey,
      'coordinate click carries a replayable element signature',
    );
    assert.equal(
      result.observationSummary.visionTurns,
      1,
      'vision was used only for the stalled turn',
    );
  } finally {
    server.close();
  }
});
