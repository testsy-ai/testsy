import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { runV12, mutationCount, controlState, retryLadder } from '../src/run.js';
import { observePage, extractItems, resolveRef } from '../src/web/browser/observe.js';
import { decisionSchema } from '../src/protocol/controller.js';
import { shop, scenario, scriptedAsk, withFinish } from './helpers/v12-shop.js';
import type { Ask } from '../src/model/ask.js';

// Generic fixture: controls whose click does nothing but another entry point of the SAME control works.
const FIXTURE = `<!doctype html><html><body>
<div role="button" tabindex="0" id="kbd" onkeydown="if(event.key==='Enter')this.textContent='Opened'">Open panel</div>
<button id="noop">Does nothing</button>
<button id="ok" onclick="this.textContent='Clicked'">Works</button>
<input id="q" aria-label="Search" />
<label id="lab" style="position:relative;display:inline-block;padding:4px"><input type="checkbox" id="hid" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);margin:-1px"><span style="display:inline-block;width:14px;height:14px;border:1px solid #333"></span> Free cancellation</label>
<div id="list"><div class="card"><h3>Alpha Hotel</h3><span>Scored 8.4</span><a href="/h/alpha?x=1">Open</a></div><div class="card"><h3>Beta Inn</h3><span>Scored 9.1</span><a href="/h/beta">Open</a></div><div class="card"><h3>Gamma Lodge</h3><span>Scored 7.2</span><a href="/h/gamma">Open</a></div></div>
<table><thead><tr><th>Room</th><th>Price</th><th>Conditions</th></tr></thead><tbody><tr><td>Studio</td><td>AUD 960</td><td>Free cancellation before 23 Nov</td></tr><tr><td>Two-bedroom</td><td>AUD 1,445</td><td>Non-refundable</td></tr></tbody></table>
</body></html>`;

async function withPage(
  fn: (
    page: import('playwright').Page,
    refOf: (pred: (e: any) => boolean) => string,
  ) => Promise<void>,
) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  try {
    await page.setContent(FIXTURE);
    const { index } = await observePage(page);
    await fn(page, (pred) => {
      const e = index.find(pred);
      assert.ok(e, 'fixture element observed');
      return e!.ref;
    });
  } finally {
    await browser.close();
  }
}
const effectOf = (page: any, el: any) => async () => {
  const m0 = await mutationCount(page),
    s0 = await controlState(el);
  return async () => (await mutationCount(page)) !== m0 || (await controlState(el)) !== s0;
};

test('retry ladder: a click with no effect is retried through keyboard activation of the same control', async () => {
  await withPage(async (page, refOf) => {
    const el = await resolveRef(
      page,
      refOf((e) => e.text === 'Open panel'),
    );
    const achievedFactory = await effectOf(page, el)();
    await el.click();
    assert.equal(await achievedFactory(), false, 'plain click changed nothing');
    const r = await retryLadder(page, el, achievedFactory, async () => {});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.attempts.at(-1).via, 'keyboard');
    assert.equal(await page.textContent('#kbd'), 'Opened');
  });
});

test('retry ladder: a truly inert control reports no effect after trying every entry point once', async () => {
  await withPage(async (page, refOf) => {
    const el = await resolveRef(
      page,
      refOf((e) => e.text === 'Does nothing'),
    );
    const achieved = await effectOf(page, el)();
    const r = await retryLadder(page, el, achieved, async () => {});
    assert.equal(r.ok, false);
    assert.ok(r.attempts.length >= 1 && r.attempts.length <= 3, 'bounded attempts');
  });
});

test('retry ladder: a visually hidden checkbox is toggled through its own label', async () => {
  await withPage(async (page, refOf) => {
    const handle = await page.$('#hid');
    assert.ok(handle);
    const achieved = async () => (await handle!.evaluate((e: any) => e.checked)) === true;
    const r = await retryLadder(page, handle!, achieved, async () => {});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.attempts[0].via, 'label');
    assert.equal(await handle!.evaluate((e: any) => e.checked), true);
  });
});

test('extract: repeated cards and table rows come back as compact records with current refs', async () => {
  await withPage(async (page, refOf) => {
    const cards = await extractItems(
      page,
      refOf((e) => e.text === 'Beta Inn'),
      8,
    );
    assert.equal(cards.itemCount, 3);
    assert.deepEqual(
      cards.items.map((i: any) => i.lines[0]),
      ['Alpha Hotel', 'Beta Inn', 'Gamma Lodge'],
    );
    assert.equal(cards.items[1].containsGivenRef, true);
    assert.deepEqual(cards.items[0].links, ['/h/alpha']);
    assert.ok(
      cards.items[2].refs.some((r: string) => /"Gamma Lodge"/.test(r)),
      'refs inside each item are listed',
    );
    const rows = await extractItems(
      page,
      refOf((e) => e.text === 'AUD 960'),
      8,
    );
    assert.equal(rows.itemCount, 2);
    assert.deepEqual(rows.headers, ['Room', 'Price', 'Conditions']);
    assert.deepEqual(rows.items[1].lines, [
      'Room: Two-bedroom',
      'Price: AUD 1,445',
      'Conditions: Non-refundable',
    ]);
    const none = await extractItems(
      page,
      refOf((e) => e.name === 'Search'),
      8,
    );
    assert.equal(none.itemCount, 0);
  });
});

test('protocol: probe/extract/find may follow actions in a batch; captures still may not', () => {
  const base = {
    state: {
      page: 'p',
      subject: 's',
      phase: 'p',
      previousActionEffect: 'confirmed',
      effectEvidence: 'e',
    },
    goal: { requirementIds: ['a'], goal: 'g', progress: 'advanced', evidence: 'e' },
  };
  const act = {
    type: 'act',
    browser: { type: 'click', ref: 'e1' },
    requirements: ['a'],
    fact: { description: 'd', target: 't', value: null, expectedEffect: 'x' },
  };
  assert.ok(
    decisionSchema.safeParse({
      ...base,
      next: {
        type: 'batch',
        operations: [
          act,
          {
            type: 'probe',
            purpose: 'confirm',
            probes: [
              { kind: 'url', param: 'q', expect: { equals: 'desk' } },
              { kind: 'element', ref: 'e1', property: 'checked' },
            ],
          },
          { type: 'find', query: 'Done', purpose: 'p' },
          { type: 'extract', ref: 'e2', purpose: 'list' },
        ],
      },
    }).success,
  );
  assert.equal(
    decisionSchema.safeParse({
      ...base,
      next: {
        type: 'batch',
        operations: [
          act,
          {
            type: 'capture',
            caption: 'c',
            captures: [
              { refs: ['e3'], name: 'n', requirements: ['a'], subject: 's', property: 'p' },
            ],
          },
        ],
      },
    }).success,
    false,
  );
  assert.ok(
    decisionSchema.safeParse({
      ...base,
      next: { type: 'probe', purpose: 'p', probes: [{ kind: 'url', param: null }] },
    }).success,
  );
});

test('engine: act-then-probe in one batch survives navigation, probes are trace facts, extract feeds the controller', async () => {
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-probe-')), 'run');
  const inner = withFinish(scriptedAsk([]));
  const seen: any[] = [];
  let extracted = false;
  const ask: Ask = async (p, i, purpose, images) => {
    if (purpose === 'decide' && i.feedback) seen.push(i.feedback);
    if (purpose === 'decide' && i.observation?.title === 'Results' && !extracted) {
      extracted = true;
      const link = i.observation.elements.find((e: any) => e.text === 'LAGKAPTEN / ADILS');
      return {
        state: {
          page: 'Results',
          subject: 'results',
          phase: 'compare',
          previousActionEffect: 'confirmed',
          effectEvidence: 'results',
        },
        goal: {
          requirementIds: ['result'],
          goal: 'read results',
          progress: 'advanced',
          evidence: 'list',
        },
        next: { type: 'extract', ref: link.ref, purpose: 'read all result cards' },
      };
    }
    const d: any = await inner(p, i, purpose, images);
    if (purpose === 'decide' && i.observation?.title === 'Home' && d?.next?.type === 'batch')
      d.next.operations.push({
        type: 'probe',
        purpose: 'search submitted with the typed term',
        requirements: ['search'],
        probes: [{ kind: 'url', param: 'q', expect: { equals: 'desk' } }],
      });
    return d;
  };
  try {
    const { result } = await runV12(
      {
        url: `http://127.0.0.1:${port}/`,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    const batch = seen.find(
      (f) => f.operation === 'batch' && f.operations.some((o: any) => o.type === 'probe'),
    );
    assert.ok(batch, 'probe ran inside the batch after the navigating press');
    const pr = batch.operations.find((o: any) => o.type === 'probe');
    assert.equal(pr.readings[0].value, 'desk');
    assert.equal(pr.readings[0].pass, true);
    const ex = seen.find((f) => f.operation === 'extract');
    assert.ok(ex && ex.itemCount === 2, 'extract returned both result cards');
    assert.ok(ex.items.some((it: any) => it.lines.includes('$99')));
    const trace = JSON.parse(
      await (await import('node:fs/promises')).readFile(join(out, 'trace.json'), 'utf8'),
    );
    const probe = trace.find((t: any) => t.op === 'probe');
    assert.ok(
      probe && probe.actual.driver === 'engine-probe' && probe.requirements.includes('search'),
    );
    assert.ok(
      trace.filter((t: any) => t.op === 'act').every((t: any) => /^a[0-9]+$/.test(t.id)),
      'action ids unaffected',
    );
  } finally {
    server.close();
  }
});
