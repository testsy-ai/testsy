import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12, conversationFor, type ControllerTurn } from '../src/run.js';
import { runModel } from '../src/model/run-model.js';
import { Ledger } from '../src/model/ledger.js';
import type { Ask } from '../src/model/ask.js';
import { shop, scenario, scriptedAsk, withFinish } from './helpers/v12-shop.js';

test('journal memory: same journey passes; each turn carries the last three exchanges plus one-line journal, not re-sent snapshots', async () => {
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-journal-')), 'run'),
    log: string[] = [];
  const inner = withFinish(scriptedAsk(log));
  const seen: any[] = [];
  const ask: Ask = async (p, i, purpose, images) => {
    if (purpose === 'decide' || purpose === 'recover') {
      seen.push({ prompt: p, input: i });
    }
    return inner(p, i, purpose, images);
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
      { out, ask, usage: () => ({ calls: log.length }) },
    );
    assert.equal(result.status, 'passed', JSON.stringify({ c: result.category, e: result.error }));
    assert.ok(seen.length >= 3);
    assert.ok(
      seen.every((s) => s.prompt === seen[0].prompt),
      'one system prompt for every controller turn',
    );
    seen.forEach((s, n) => {
      assert.equal(
        s.input.conversation.turns.length,
        Math.min(n, 3),
        'last three exchanges in full',
      );
      assert.equal(
        s.input.conversation.journal.length,
        Math.max(0, n - 3),
        'older turns as journal lines',
      );
      assert.equal(s.input.turn, n + 1);
      assert.ok(
        !('visitedUrls' in s.input) && !('recentActions' in s.input),
        'history replaces re-sent snapshots',
      );
      assert.ok(Array.isArray(s.input.saved.captures));
    });
    const last = seen.at(-1).input.conversation.turns;
    assert.ok(
      last.every((t: any) => t.assistant?.next),
      'assistant turns are the actual decisions',
    );
    assert.ok(
      last.every((t: any) => !('elements' in t.user.observation)),
      'history keeps records, never full observations',
    );
  } finally {
    server.close();
  }
});

test('client renders conversation memory as system, header, user/assistant pairs, current turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'v12-client-'));
  const bodies: any[] = [];
  process.env.OPENAI_API_KEY = 'test-key-not-real';
  const transport: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init!.body));
    if (String(url).endsWith('/input_tokens'))
      return new Response(JSON.stringify({ input_tokens: 500 }), { status: 200 });
    bodies.push(body);
    return new Response(
      JSON.stringify({
        id: 'r1',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '{"ok":true}' }],
          },
        ],
        usage: {
          input_tokens: 500,
          output_tokens: 10,
          input_tokens_details: { cached_tokens: 400 },
        },
      }),
      { status: 200 },
    );
  };
  const ledger = new Ledger(join(dir, 'spend.json'), 1);
  const { ask } = runModel(dir, 'run-1', 1, 10, new AbortController().signal, {
    ledger,
    transport,
  });
  const turns = [
    { user: { turn: 1, observation: { id: 's0' } }, assistant: { next: { type: 'find' } } },
    { user: { turn: 2, observation: { id: 's1' } }, assistant: { next: { type: 'act' } } },
  ];
  await ask(
    'SYSTEM',
    {
      originalRequest: 'R',
      checklist: [{ id: 'a' }],
      suppliedFiles: [],
      turn: 3,
      observation: { id: 's2' },
      feedback: null,
      conversation: {
        journal: ['s-1 old'],
        turns,
        currentRecord: { turn: 3, observation: { id: 's2' } },
      },
    },
    'decide',
  );
  const msgs = bodies[0].input;
  assert.deepEqual(
    msgs.map((m: any) => m.role),
    ['system', 'user', 'user', 'user', 'assistant', 'user', 'assistant', 'user', 'user'],
  );
  assert.equal(JSON.parse(msgs[7].content).turn, 3, 'current record precedes the full observation');
  assert.match(msgs[0].content, /^SYSTEM/);
  assert.match(msgs[1].content, /"originalRequest":"R"/);
  assert.match(msgs[2].content, /Journal/);
  assert.equal(JSON.parse(msgs[4].content).next.type, 'find');
  const current = JSON.parse(msgs[8].content[0].text);
  assert.equal(current.turn, 3);
  assert.ok(
    !('originalRequest' in current) && !('conversation' in current),
    'current turn carries only the delta',
  );
});

test('clips over-long controller narrative instead of rejecting an otherwise valid decision', async () => {
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-clip-')), 'run'),
    log: string[] = [];
  const inner = withFinish(scriptedAsk(log));
  const ask: Ask = async (p, i, purpose, images) => {
    const v = await inner(p, i, purpose, images);
    if (purpose === 'decide' && v?.goal)
      return {
        ...v,
        goal: { ...v.goal, evidence: 'x'.repeat(900) },
        state: { ...v.state, effectEvidence: 'y'.repeat(900) },
      };
    return v;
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
      { out, ask, usage: () => ({ calls: log.length }) },
    );
    assert.equal(result.status, 'passed', JSON.stringify({ c: result.category, e: result.error }));
    const decisions = JSON.parse(
      await (await import('node:fs/promises')).readFile(join(out, 'decisions.json'), 'utf8'),
    );
    assert.ok(decisions.every((d: any) => !d.invalid));
    assert.ok(decisions.some((d: any) => d.clippedNarrative?.includes('goal.evidence')));
  } finally {
    server.close();
  }
});

test('journal memory keeps only the last three exchanges in full; everything earlier is one line each', () => {
  const turn = (i: number): ControllerTurn => ({
    observation: 's' + i,
    user: { turn: i + 1, observation: { url: 'http://x/' + i, title: 'T' + i } },
    assistant: {
      state: { previousActionEffect: 'confirmed', effectEvidence: 'e'.repeat(800) },
      next: { type: 'find', query: 'q' + i },
    },
  });
  const turns = Array.from({ length: 30 }, (_, i) => turn(i)),
    cur = { observation: 's30', user: { turn: 31, observation: { url: 'u', title: 't' } } };
  const c = conversationFor(turns, cur);
  assert.equal(c.turns.length, 3);
  assert.equal(c.journal.length, 27);
  assert.ok(c.journal.every((l) => l.length < 420));
  assert.match(c.journal[0], /^s0 http:\/\/x\/0 \| find "q0"/);
  assert.equal(conversationFor(turns.slice(0, 2), cur).journal.length, 0);
});

test('loop detection keys on element identity, so a cycle with fresh refs each turn is still caught', async () => {
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-cycle-')), 'run');
  let decides = 0,
    loopSeen: any = null;
  const state = {
      page: 'Home',
      subject: 's',
      phase: 'p',
      previousActionEffect: 'confirmed',
      effectEvidence: 'e',
    },
    goal = { requirementIds: ['search'], goal: 'g', progress: 'advanced', evidence: 'e' };
  const inner = withFinish(scriptedAsk([]));
  const ask: Ask = async (p, i, purpose, images) => {
    if (purpose === 'decide' || purpose === 'recover') {
      decides++;
      if (i.feedback?.loopDetected && !loopSeen) {
        loopSeen = { ...i.feedback, atDecide: decides };
      }
      if (loopSeen) return inner(p, i, 'decide', images);
      if (!loopSeen) {
        const box = i.observation.elements.find((e: any) => e.name === 'Search products');
        const about = i.observation.elements.find((e: any) => e.text === 'About us');
        // alternate between two harmless actions: a cycle the old exact-signature rule never caught
        return {
          state,
          goal,
          next: {
            type: 'act',
            browser:
              decides % 2
                ? { type: 'fill', ref: box.ref, text: 'desk' }
                : { type: 'hover', ref: about.ref },
            requirements: ['search'],
            fact: { description: 'cycle', target: 'x', value: null, expectedEffect: 'x' },
          },
        };
      }
    }
    return inner(p, i, purpose, images);
  };
  try {
    await runV12(
      {
        url: `http://127.0.0.1:${port}/`,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
        controllerMemory: 'journal',
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.ok(loopSeen, 'cycle detected');
    assert.ok(loopSeen.atDecide <= 9, 'caught within the window: ' + loopSeen.atDecide);
    assert.ok(Array.isArray(loopSeen.cycle), 'the cycle is shown to the controller');
  } finally {
    server.close();
  }
});
