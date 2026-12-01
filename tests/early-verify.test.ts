import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import type { Ask } from '../src/model/ask.js';
import { shop, scenario, scriptedAsk, withFinish } from './helpers/v12-shop.js';

/** Early verification (2026-11-04): checkpoint requirements the actor has moved past are judged in the background while
 * the next decision is in flight; the finish audit reuses those verdicts. Same journey, same verdict, no verifier result
 * handed to the actor mid-run, and no more verify calls than the finish-only run plus one batch. */
async function journey(early: boolean) {
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-early-')), 'run'),
    log: string[] = [];
  const inner = withFinish(scriptedAsk(log));
  const feedbackOps: string[] = [];
  const ask: Ask = async (p, i, purpose, images) => {
    if (purpose === 'decide' && i?.feedback?.operation) feedbackOps.push(i.feedback.operation);
    return inner(p, i, purpose, images);
  };
  // The fixture journey is short (6 requirements): a batch may form from 2 candidates with nothing left uncited.
  const prev = process.env.QA_EARLY_VERIFY;
  process.env.QA_EARLY_VERIFY = early ? '1' : '0';
  process.env.QA_EARLY_VERIFY_MIN = '2';
  process.env.QA_EARLY_VERIFY_REMAINING = '0';
  try {
    const { result } = await runV12(
      {
        url: `http://127.0.0.1:${port}/`,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out, ask, usage: () => ({ calls: log.length }) },
    );
    const audits = JSON.parse(await readFile(join(out, 'audits.json'), 'utf8'));
    return { result, log, feedbackOps, audits };
  } finally {
    server.close();
    if (prev === undefined) delete process.env.QA_EARLY_VERIFY;
    else process.env.QA_EARLY_VERIFY = prev;
    delete process.env.QA_EARLY_VERIFY_MIN;
    delete process.env.QA_EARLY_VERIFY_REMAINING;
  }
}

test('early verification: checkpoints judged in the background are reused at finish; same verdict, nothing fed to the actor, no extra verify calls', async () => {
  const off = await journey(false),
    on = await journey(true);
  assert.equal(
    off.result.status,
    'passed',
    JSON.stringify({ c: off.result.category, e: off.result.error }),
  );
  assert.equal(
    on.result.status,
    'passed',
    JSON.stringify({ c: on.result.category, e: on.result.error }),
  );
  assert.equal((off.result as any).earlyVerification.batches, 0);
  const ev = (on.result as any).earlyVerification;
  assert.ok(ev.batches >= 1, 'a background batch ran');
  assert.ok(
    ev.verified.includes('result') && ev.verified.includes('open'),
    'the result capture and the open step were verified early: ' + JSON.stringify(ev),
  );
  const earlyRounds = on.audits.filter((a: any) => a.early),
    finishRounds = on.audits.filter((a: any) => !a.early);
  assert.ok(earlyRounds.length >= 1 && finishRounds.length >= 1);
  for (const r of finishRounds)
    for (const id of ['result', 'open'])
      assert.ok(
        !r.assigned.includes(id),
        'the finish audit did not judge ' + id + ' again: ' + JSON.stringify(r.assigned),
      );
  assert.ok(
    !on.feedbackOps.includes('verification-completed'),
    'no verifier result reached the actor before its finish: ' + on.feedbackOps.join(','),
  );
  const verifies = (l: string[]) => l.filter((p) => p === 'verify').length;
  assert.ok(
    verifies(on.log) <= verifies(off.log) + 1,
    `verify calls: early ${verifies(on.log)} vs finish-only ${verifies(off.log)}`,
  );
  assert.deepEqual(
    (on.result as any).audit.checks.map((c: any) => c.id + ':' + c.status).sort(),
    (off.result as any).audit.checks.map((c: any) => c.id + ':' + c.status).sort(),
    'same verdict per requirement',
  );
});
