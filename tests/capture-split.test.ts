import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import type { Ask } from '../src/model/ask.js';

/** Squoosh-like side panel: the codec select sits at the top of a scrolling panel and its Quality label far below. */
const page = `<!doctype html><title>Codec</title><body style="margin:0;font:16px sans-serif"><div style="display:flex">
<main style="flex:1;height:800px;background:#eee">preview</main>
<aside id="panel" style="width:320px;height:800px;overflow:auto;border-left:1px solid #999">
 <select aria-label="Codec"><option>PNG</option><option selected>WebP</option></select>
 <div style="height:1400px">Effort: 4</div><label id="q">Quality: 75.0</label><div style="height:400px"></div></aside></div>`;
const state = {
  page: 'p',
  subject: 's',
  phase: 'p',
  previousActionEffect: 'confirmed',
  effectEvidence: 'e',
};
const goal = { requirementIds: ['codec'], goal: 'g', progress: 'advanced', evidence: 'e' };

test('capture: a group that does not fit one viewport is split into parts, each captured on screen', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(page);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`;
  const out = join(await mkdtemp(join(tmpdir(), 'v12-split-')), 'run');
  const plan = {
    obligations: [
      {
        id: 'codec',
        kind: 'observation',
        requirement: 'Record the codec and quality',
        sourceQuote: 'record the codec and quality',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  let n = 0;
  const ask: Ask = async (_p, i, purpose) => {
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'test', findings: [] };
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence') return { screenshotIds: [i.catalog.at(-1).id], reason: 's' };
    if (purpose === 'verify')
      return {
        checks: i.assigned.map((o: any) => ({
          id: o.id,
          status: 'verified',
          reason: 's',
          sources: (i.captures as any[]).map((c) => c.id).slice(0, 3),
        })),
      };
    if (n++ === 0) {
      const els = i.observation.elements;
      const sel = els.find((e: any) => e.role === 'combobox'),
        q = els.find((e: any) => /^Quality/.test(e.text));
      assert.ok(sel && q, 'both observed');
      return {
        state,
        goal,
        next: {
          type: 'capture',
          caption: 'Codec and quality',
          captures: [
            {
              refs: [sel.ref, q.ref],
              name: 'Selected codec and quality',
              requirements: ['codec'],
              subject: 'codec panel',
              property: 'codec and quality',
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
        scenario: 'Open the page and record the codec and quality.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
        vision: 'never',
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    const caps = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8'));
    assert.equal(caps.length, 2, JSON.stringify(caps.map((c: any) => [c.name, c.value])));
    assert.deepEqual(
      caps.map((c: any) => c.value),
      ['WebP', 'Quality: 75.0'],
    );
    assert.match(caps[0].name, /part 1 of 2/);
    assert.match(caps[1].uncertainty, /split/);
    for (const c of caps) {
      assert.ok(
        c.bbox.y >= 0 && c.bbox.y + c.bbox.height <= 800,
        'on screen: ' + JSON.stringify(c.bbox),
      );
      assert.doesNotMatch(c.uncertainty, /beyond the viewport/);
    }
    assert.notEqual(caps[0].observation, caps[1].observation, 'each part has its own screenshot');
  } finally {
    srv.close();
  }
});
