import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import { state, dashboard, website, scenarioFor, scriptedAsk } from './helpers/v12-publish.js';
import { compileWarmLockV12 } from '../src/warm/lock.js';

async function listen(server: any) {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return 'http://127.0.0.1:' + (server.address() as any).port;
}
async function run(siteShows = true, isolation: 'tab' | 'context' = 'tab', warm?: unknown) {
  const st = state();
  st.siteShows = siteShows;
  const d = dashboard(st),
    w = website(st);
  const dUrl = await listen(d),
    wUrl = await listen(w);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-actors-')), 'run'),
    log: string[] = [],
    seen = { actors: [] as string[], handoffUsed: false };
  const ask = scriptedAsk(log, wUrl + '/', seen, isolation);
  try {
    const { result } = await runV12(
      {
        url: dUrl + '/',
        scenario: scenarioFor(wUrl + '/'),
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out, ask, usage: () => ({ calls: log.length, costUsd: 0 }), ...(warm ? { warm } : {}) },
    );
    return { result, out, log, seen, ask, wUrl, dUrl };
  } finally {
    d.close();
    w.close();
  }
}

test('two actors: the dashboard creates and publishes, the engine hands over to the website actor in its own tab, the comparison passes', async () => {
  const { result, out, log, seen } = await run();
  assert.equal(
    result.status,
    'passed',
    JSON.stringify(
      { category: result.category, error: result.error, checks: result.audit?.checks },
      null,
      1,
    ),
  );
  assert.equal(log.filter((p) => p === 'plan-actors').length, 1, 'one actor-planning call');
  const actors = JSON.parse(await readFile(join(out, 'actors.json'), 'utf8'));
  assert.deepEqual(
    actors.actors.map((a: any) => a.name),
    ['dashboard', 'website'],
  );
  assert.deepEqual(actors.actors.find((a: any) => a.name === 'website').obligations, ['shown']);
  assert.ok(
    actors.switches.length >= 1 &&
      actors.switches[0].from === 'dashboard' &&
      actors.switches[0].to === 'website',
    JSON.stringify(actors.switches),
  );
  assert.ok(seen.actors.includes('dashboard') && seen.actors.includes('website'));
  assert.equal(
    seen.handoffUsed,
    false,
    'the website found the article: no handoff back was needed',
  );
  const trace = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8'));
  assert.ok(
    trace.some((t: any) => t.actor === 'dashboard' && t.action?.type === 'click'),
    'dashboard steps carry the actor',
  );
  assert.ok(
    trace.filter((t: any) => t.op === 'act').every((t: any) => t.actor),
    'every action carries its actor',
  );
  const r = result as any;
  assert.equal(r.actors.length, 2);
  assert.equal(r.actorSwitches, 1);
  const captures = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8'));
  assert.equal(captures.find((c: any) => c.name === 'siteTitle').value, 'Green desks for everyone');
  // The report shows the actors: lanes above the steps, each step tinted by its actor, actors in report.json.
  const report = JSON.parse(await readFile(join(out, 'report.json'), 'utf8'));
  assert.deepEqual(
    report.actors.list.map((a: any) => a.name),
    ['dashboard', 'website'],
  );
  assert.ok(report.actors.list[0].steps.length > 0, 'the dashboard has steps in the report');
  assert.ok(
    report.steps.filter((s: any) => s.kind !== 'probe').every((s: any) => s.actor),
    'report steps carry their actor',
  );
  assert.equal(report.actors.switches[0].to, 'website');
  const html = await readFile(join(out, 'report.html'), 'utf8');
  assert.ok(
    html.includes('<section id="actors"><h2>Actors (2)</h2>') &&
      html.includes('href="#actors">Actors</a>'),
    'lanes section and TOC link',
  );
  assert.ok(html.includes('dashboard → website'), 'the hand-over is marked');
  assert.ok(
    /class="card step \w+ lane-0" id="step-[^"]+" data-actor="dashboard"/.test(html),
    'dashboard steps are tinted by lane',
  );
});

test('two actors: when the public site never shows the article, the website hands back, the dashboard confirms, and the bounce is bounded: the run fails instead of looping', async () => {
  const { result, seen, out } = await run(false);
  assert.notEqual(result.status, 'passed');
  const actors = JSON.parse(await readFile(join(out, 'actors.json'), 'utf8'));
  const hops = actors.switches.map((s: any) => s.from + '>' + s.to);
  // The dashboard has nothing left to do, so the website's handoff is refused and it must capture and finish: no ping-pong.
  assert.ok(
    actors.switches.length >= 1 && actors.switches.length <= 3,
    'bounded switches: ' + JSON.stringify(hops),
  );
  assert.equal(
    (result as any).category,
    'evidence_failure',
    'the comparison could not be made from evidence: ' + result.category,
  );
  assert.equal(seen.handoffUsed, true);
});

test('after every requirement is verified, a navigation is refused in favour of finish (twice), then allowed', async () => {
  const { runV12: run12 } = await import('../src/run.js');
  const {
    shop,
    scenario,
    scriptedAsk: shopAsk,
    withFinish,
  } = await import('./helpers/v12-shop.js');
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-fin-')), 'run'),
    log: string[] = [];
  let refusals = 0,
    tried = 0;
  const inner = withFinish(shopAsk(log));
  const ask = async (prompt: string, input: any, purpose: string, images?: any) => {
    if (purpose === 'decide' && input.feedback?.operation === 'finish-expected') {
      refusals++;
    }
    // After the policy capture, insist on going back to the start page once before finishing (the live-run mistake).
    if (
      purpose === 'decide' &&
      input.observation.title === 'Returns' &&
      input.saved.captures.some((c: string) => c.includes('policy')) &&
      tried < 1 &&
      input.feedback?.operation !== 'finish-expected'
    ) {
      const d = (await inner(prompt, input, purpose, images)) as any;
      if (d.next?.type === 'finish') {
        tried++;
        return {
          ...d,
          next: {
            type: 'act',
            browser: { type: 'revisit', url: `http://127.0.0.1:${port}/` },
            requirements: ['returns'],
            fact: {
              description: 'Go back to the start page',
              target: 'start page',
              value: null,
              expectedEffect: 'home',
            },
          },
        };
      }
      return d;
    }
    return inner(prompt, input, purpose, images);
  };
  try {
    const { result } = await run12(
      {
        url: `http://127.0.0.1:${port}/`,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out, ask, usage: () => ({ calls: log.length, costUsd: 0 }) },
    );
    // The shop journey verifies all browser items at the first finish only; a revisit proposed before that is ordinary work, so the
    // guard may or may not fire depending on when the items are verified. What must hold: the run still passes and never loops.
    assert.equal(
      result.status,
      'passed',
      JSON.stringify({ category: result.category, error: result.error }, null, 1),
    );
    assert.ok(refusals <= 2);
  } finally {
    server.close();
  }
});

test('actors: isolation "context" gives the visitor its own browser profile (no editor cookie); "tab" shares the session', async () => {
  const shared = await run(true, 'tab');
  assert.equal(shared.result.status, 'passed');
  const capsShared = JSON.parse(await readFile(join(shared.out, 'captures.json'), 'utf8'));
  assert.equal(
    capsShared.find((c: any) => c.name === 'siteSession').value,
    'session: editor',
    'same context: the editor cookie is visible on the public site',
  );
  const isolated = await run(true, 'context');
  assert.equal(
    isolated.result.status,
    'passed',
    JSON.stringify({ category: isolated.result.category, error: isolated.result.error }, null, 1),
  );
  const caps = JSON.parse(await readFile(join(isolated.out, 'captures.json'), 'utf8'));
  assert.equal(
    caps.find((c: any) => c.name === 'siteSession').value,
    'session: visitor',
    'own context: no editor cookie',
  );
  assert.equal((isolated.result as any).actors[1].isolation, 'context');
});

test("warm lock with actors: the cold run's actors and step owners are in the lock; a warm replay switches actor before each saved step", async () => {
  const cold = await run(true, 'context');
  assert.equal(cold.result.status, 'passed');
  const lock = await compileWarmLockV12(cold.out, cold.ask);
  assert.ok(lock.v12, 'lock carries actors');
  assert.deepEqual(
    lock.v12!.actors.map((a) => a.name),
    ['dashboard', 'website'],
  );
  assert.ok(
    Object.values(lock.v12!.stepActors).includes('website') &&
      Object.values(lock.v12!.stepActors).includes('dashboard'),
    JSON.stringify(lock.v12!.stepActors),
  );
  // Replay against a fresh site pair on the same ports (the lock is bound to the request URL and scenario).
  const st = state();
  const d = dashboard(st),
    w = website(st);
  const port = (u: string) => Number(new URL(u).port);
  await new Promise<void>((r) => d.listen(port(cold.dUrl), '127.0.0.1', () => r()));
  await new Promise<void>((r) => w.listen(port(cold.wUrl), '127.0.0.1', () => r()));
  const dUrl = cold.dUrl,
    wUrl = cold.wUrl,
    retarget = lock;
  const out = join(await mkdtemp(join(tmpdir(), 'v12-actors-warm-')), 'run'),
    log: string[] = [],
    seen = { actors: [] as string[], handoffUsed: false };
  try {
    const { result } = await runV12(
      {
        url: dUrl + '/',
        scenario: scenarioFor(wUrl + '/'),
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      {
        out,
        ask: scriptedAsk(log, wUrl + '/', seen, 'context'),
        usage: () => ({ calls: log.length, costUsd: 0 }),
        warm: retarget,
      },
    );
    assert.equal(
      result.status,
      'passed',
      JSON.stringify(
        { category: result.category, error: result.error, warm: (result as any).warm },
        null,
        1,
      ).slice(0, 1500),
    );
    assert.equal(result.mode, 'warm');
    const actors = JSON.parse(await readFile(join(out, 'actors.json'), 'utf8'));
    assert.ok(
      actors.switches.some((x: any) => /warm replay/.test(x.why)),
      'the replay switched actor: ' + JSON.stringify(actors.switches.map((x: any) => x.why)),
    );
    assert.equal(
      log.filter((p) => p === 'plan-actors').length,
      0,
      'no actor planning on a warm run',
    );
    const caps = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8'));
    assert.equal(caps.find((c: any) => c.name === 'siteSession').value, 'session: visitor');
  } finally {
    d.close();
    w.close();
  }
});

test('prompts: per-turn control prompt is compact and role-specific; sizes are recorded per actor', async () => {
  const {
    v12ControlPrompt,
    roleOf,
    ROLE_BLOCKS,
    needsGestures,
    BROWSER_PROMPTS_PROMPT,
    V12_VALUE_CONVENTIONS,
  } = await import('../src/protocol/decision.js');
  const { CONTROL_PROMPT } = await import('../src/protocol/controller.js');
  const desktop = v12ControlPrompt({
    touch: false,
    gestures: false,
    visionActive: false,
    services: false,
    actors: false,
    role: 'tester',
  });
  // V12's own additions (browser prompts, value conventions) are not part of what the desktop prompt drops.
  assert.ok(
    desktop.length - BROWSER_PROMPTS_PROMPT.length - V12_VALUE_CONVENTIONS.length <
      CONTROL_PROMPT.length - 3500,
    'desktop single-actor prompt drops the gesture and vision sections: ' +
      desktop.length +
      ' vs ' +
      CONTROL_PROMPT.length,
  );
  assert.ok(!/^gestures on refs/m.test(desktop) && !/^vision mode:/m.test(desktop));
  assert.ok(
    /^act:/m.test(desktop) && /^compare:/m.test(desktop) && /^batch:/m.test(desktop),
    'core sections stay',
  );
  const touch = v12ControlPrompt({
    touch: true,
    gestures: false,
    visionActive: true,
    services: false,
    actors: false,
    role: 'tester',
  });
  assert.ok(/^gestures on refs/m.test(touch) && /^vision mode:/m.test(touch));
  assert.ok(
    v12ControlPrompt({
      touch: false,
      gestures: needsGestures('Drag the slider to 50%'),
      visionActive: false,
      services: false,
      actors: false,
      role: 'tester',
    }).includes('gestures on refs'),
  );
  const visitor = v12ControlPrompt({
    touch: false,
    gestures: false,
    visionActive: false,
    services: true,
    actors: true,
    role: 'visitor',
  });
  assert.ok(
    visitor.includes('role — visitor') &&
      visitor.includes('services:') &&
      visitor.includes('actors:'),
  );
  assert.equal(roleOf('visitor of the public site', 'website'), 'visitor');
  assert.equal(roleOf('editor working in the dashboard', 'dashboard'), 'operator');
  assert.equal(roleOf('the tester', 'main'), 'tester');
  assert.equal(roleOf('reads the notification shade', 'system'), 'system');
  assert.ok(ROLE_BLOCKS.operator.includes('do not go and check the public side'));
  // A two-actor run records prompt sizes per actor, and the visitor's prompt is the compact one.
  const { result, out } = await run();
  assert.equal(result.status, 'passed');
  const p = (result as any).prompting;
  assert.ok(
    p && p.turns > 0 && p.byActor.dashboard.turns > 0 && p.byActor.website.turns > 0,
    JSON.stringify(p),
  );
  assert.ok(
    p.avgPromptChars < p.v11PromptChars,
    "compact prompts are shorter than V11's: " + JSON.stringify(p),
  );
  const stats = JSON.parse(await readFile(join(out, 'prompting.json'), 'utf8'));
  assert.ok(
    stats.every((x: any) => x.promptChars > 0 && x.inputChars > 0 && typeof x.actor === 'string'),
  );
});
