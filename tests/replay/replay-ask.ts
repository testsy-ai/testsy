/**
 * Record and replay of the engine's model calls (docs/open-source-plan-2026-11-30.md, step 0).
 *
 * The engine reaches its model through one function, `Ask`, which `runV12` accepts as an option. `recordAsk` wraps a
 * real or scripted `Ask` and keeps every answer; `replayAsk` serves those answers back with no model behind it. A run
 * replayed from a recording must end the way the recorded run did, so a refactor that changes what the engine does
 * shows up as a different outcome, a question the recording has no answer for, or answers left unused.
 *
 * Answers are matched within their purpose (plan, verify, the controller's decisions…): first by a digest of what
 * the engine sent, else in recorded order. A digest that no longer matches is reported as drift: the engine asked
 * something different from what it asked when the recording was made.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Ask } from '../../src/model/ask.js';

export const REPLAY_FORMAT = 'testsy-replay/1';

export interface RecordedCall {
  /** Position in the order the engine asked. */
  n: number;
  purpose: string;
  /** Digest of the prompt, the input and the image ids the engine sent. */
  digest: string;
  output: unknown;
}

export interface Recording {
  format: typeof REPLAY_FORMAT;
  calls: RecordedCall[];
}

/** Text that differs between two runs for reasons that are not behaviour: the test server's address, the run folder. */
export interface Scrub {
  from: string;
  to: string;
}

const swap = (text: string, scrub: readonly Scrub[], back = false) =>
  scrub.reduce((t, s) => t.split(back ? s.to : s.from).join(back ? s.from : s.to), text);

const through = (value: unknown, scrub: readonly Scrub[], back = false): unknown =>
  value === undefined ? undefined : JSON.parse(swap(JSON.stringify(value), scrub, back));

/**
 * Clock readings are not behaviour: the engine tells the model when a screen was read and how long it waited, and
 * those differ on every run. Values under keys such as `at`, `observedAt`, `elapsedMs` and ISO timestamps anywhere
 * are left out of the digest. A change to a duration the engine is configured with (`timeoutMs`) is therefore not
 * seen as drift here; the outcome comparison is what catches a behaviour change.
 */
const CLOCK_KEY = /^at$|At$|Ms$/;
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const timeless = (key: string, value: unknown) =>
  CLOCK_KEY.test(key) && (typeof value === 'number' || typeof value === 'string')
    ? '<clock>'
    : value;

export function callDigest(
  prompt: string,
  input: unknown,
  images: readonly { id: string }[] = [],
  scrub: readonly Scrub[] = [],
): string {
  const text = swap(
    JSON.stringify([prompt, input, images.map((i) => i.id)], timeless).replace(ISO_TIME, '<time>'),
    scrub,
  );
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 16);
  // To explain a drift: REPLAY_DUMP_DIR=<folder> keeps what was digested, one file per distinct call, to diff.
  const dump = process.env.REPLAY_DUMP_DIR;
  if (dump) {
    mkdirSync(dump, { recursive: true });
    writeFileSync(join(dump, `${digest}.json`), JSON.stringify(JSON.parse(text), null, 1));
  }
  return digest;
}

/** Wraps an `Ask` and keeps what it answered, in the order the engine asked. */
export function recordAsk(real: Ask, scrub: readonly Scrub[] = []) {
  const calls: RecordedCall[] = [];
  const ask: Ask = async (prompt, input, purpose, images = []) => {
    const call: RecordedCall = {
      n: calls.length,
      purpose,
      digest: callDigest(prompt, input, images, scrub),
      output: undefined,
    };
    calls.push(call); // the place is taken when the engine asks, not when the answer arrives
    const output = await real(prompt, input, purpose, images);
    call.output = through(output, scrub);
    return output;
  };
  return {
    ask,
    recording: (): Recording => ({ format: REPLAY_FORMAT, calls: structuredClone(calls) }),
  };
}

export interface ReplayReport {
  /** Answers served from the recording. */
  served: number;
  /** Calls answered in recorded order because the engine's question no longer matched its digest. */
  drift: { n: number; purpose: string }[];
  /** Recorded answers the engine never asked for. */
  unused: { n: number; purpose: string }[];
}

/**
 * An `Ask` that answers from a recording. `fallback` may answer a purpose the recording has run out of (background
 * calls whose number is not part of the behaviour); without one, running out is an error.
 */
export function replayAsk(
  recording: Recording,
  scrub: readonly Scrub[] = [],
  fallback?: (purpose: string) => unknown,
) {
  if (recording.format !== REPLAY_FORMAT)
    throw Error(`Replay: unknown recording format ${String(recording.format)}`);
  const queues = new Map<string, RecordedCall[]>();
  for (const call of recording.calls) {
    const queue = queues.get(call.purpose) ?? [];
    queue.push(call);
    queues.set(call.purpose, queue);
  }
  const drift: ReplayReport['drift'] = [];
  let served = 0;
  const ask: Ask = async (prompt, input, purpose, images = []) => {
    const queue = queues.get(purpose) ?? [];
    if (queue.length === 0) {
      const answer = fallback?.(purpose);
      if (answer !== undefined) return answer;
      throw Error(
        `Replay: the engine asked for a "${purpose}" answer the recording does not have (after ${served} served)`,
      );
    }
    const digest = callDigest(prompt, input, images, scrub);
    let at = queue.findIndex((c) => c.digest === digest);
    if (at < 0) {
      at = 0;
      drift.push({ n: queue[0].n, purpose });
    }
    const [call] = queue.splice(at, 1);
    served++;
    return through(call.output, scrub, true);
  };
  return {
    ask,
    report: (): ReplayReport => ({
      served,
      drift: [...drift],
      unused: [...queues.values()].flat().map(({ n, purpose }) => ({ n, purpose })),
    }),
  };
}

/** What a run came to, in the terms a refactor must not change: verdict, checks, steps taken and values recorded. */
export async function outcomeOf(result: any, out: string) {
  const captures = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8').catch(() => '[]'));
  return {
    status: result.status ?? null,
    checks: (result.checks ?? []).map((c: any) => ({ id: c.id, status: c.status })),
    steps: (result.steps ?? []).map((s: any) => ({
      kind: s.kind ?? null,
      action: s.action?.type ?? s.action?.kind ?? null,
      status: s.status ?? null,
    })),
    captures: captures.map((c: any) => ({ name: c.name, value: c.value, source: c.source })),
  };
}
