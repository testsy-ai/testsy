// The replay harness (tests/replay/replay-ask.ts; docs/open-source-plan-2026-11-30.md, step 0): a run replayed from
// its recorded model answers ends the way the recorded run did, and a change in what the engine does is caught.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REPLAY_FORMAT,
  callDigest,
  recordAsk,
  replayAsk,
  type Recording,
} from './replay/replay-ask.js';
import { run, scripted } from './replay/desk-run.js';

const background = (purpose: string) =>
  purpose === 'ui-inspection'
    ? { status: 'no-visible-defect', reason: 'replay', findings: [] }
    : undefined;

async function record() {
  let recorder!: ReturnType<typeof recordAsk>;
  const { result, outcome } = await run('$317', (scrub) => {
    recorder = recordAsk(scripted(), scrub);
    return recorder.ask;
  });
  assert.equal(result.status, 'passed', result.error ?? '');
  return { recording: recorder.recording(), outcome };
}

test('replay: a recorded run replays to the same outcome with no model behind it', async () => {
  const { recording, outcome } = await record();
  assert.equal(recording.format, REPLAY_FORMAT);
  assert.ok(recording.calls.length >= 4, 'plan, decisions and verification were recorded');
  // The recording is plain data: what a fixture file on disk would hold.
  const stored: Recording = JSON.parse(JSON.stringify(recording));
  let player!: ReturnType<typeof replayAsk>;
  const again = await run('$317', (scrub) => {
    player = replayAsk(stored, scrub, background);
    return player.ask;
  });
  assert.deepEqual(again.outcome, outcome);
  const report = player.report();
  assert.equal(report.served, stored.calls.length, 'every recorded answer was used');
  assert.deepEqual(report.unused, []);
  assert.deepEqual(report.drift, [], 'the engine asked exactly what it asked when recorded');
});

test('replay: a change in what the page shows is caught as drift and a different outcome', async () => {
  const { recording, outcome } = await record();
  let player!: ReturnType<typeof replayAsk>;
  const changed = await run('$318', (scrub) => {
    player = replayAsk(recording, scrub, background);
    return player.ask;
  });
  assert.notDeepEqual(changed.outcome, outcome, 'the recorded value differs');
  assert.ok(player.report().drift.length > 0, 'the engine sent a different observation');
});

test('replay: an engine that asks for more than was recorded does not pass silently', async () => {
  const { recording, outcome } = await record();
  const last = recording.calls.filter((c) => !/plan|verify|final/.test(c.purpose)).at(-1);
  assert.ok(last, 'a controller decision was recorded');
  const short: Recording = {
    ...recording,
    calls: recording.calls.filter((c) => c !== last),
  };
  let failed = false;
  try {
    const cut = await run('$317', (scrub) => replayAsk(short, scrub, background).ask);
    failed = cut.result.status !== 'passed';
    assert.notDeepEqual(cut.outcome, outcome);
  } catch {
    failed = true;
  }
  assert.ok(failed, 'the run fails when a recorded answer is missing');
});

test('replay: digests ignore the server address, and an unknown format is refused', () => {
  const a = callDigest(
    'p',
    { url: 'http://127.0.0.1:1111/x' },
    [],
    [{ from: 'http://127.0.0.1:1111', to: '{{ORIGIN}}' }],
  );
  const b = callDigest(
    'p',
    { url: 'http://127.0.0.1:2222/x' },
    [],
    [{ from: 'http://127.0.0.1:2222', to: '{{ORIGIN}}' }],
  );
  assert.equal(a, b);
  assert.notEqual(a, callDigest('p', { url: '{{ORIGIN}}/y' }));
  assert.throws(() => replayAsk({ format: 'other' as any, calls: [] }), /unknown recording format/);
});
