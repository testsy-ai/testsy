/**
 * agent.act on the engine's actor (src/project/engine-act.ts), with a scripted model: the step runs on the test's own
 * page in the engine's act mode (no plan call, no verifier), is compiled into a warm lock in the cache, replays with
 * no model call, fails a strict run without a recording, and reports a goal the actor cannot reach as ACT_FAILED.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { Ask } from '../src/model/ask.js';
import { resolveConfig } from '../src/project/config.js';
import { collectTests, findTestFiles } from '../src/project/load.js';
import { runTests } from '../src/project/runner.js';
import { instantiateLock } from '../src/project/engine-act.js';
import { project, serveTodo, elementsNow } from './helpers/project-app.js';

const ADD = `import { test } from 'TESTSY_API';
test('adds a todo', { url: '/' }, async ({ page, agent, expect }) => {
  await agent.act('add a todo called Buy milk');
  await expect(page.getByTestId('count')).toHaveText('1 item left');
});
`;

const fact = { description: 'add the todo', expectedEffect: 'a new row' };
/** act mode's lean decision (src/engine/act-decision.ts): a note and the next operation. */
const act = (browser: any) => ({
  note: fact.description,
  next: { type: 'act', browser, expect: fact.expectedEffect },
});
const finish = { note: 'Buy milk is in the list', next: { type: 'finish' } };

/** The engine's purposes, answered for the todo page: fill the box, press Enter, finish (or stop). */
function engineModel(opts: { stop?: boolean; quotes?: { part: string; shown: string }[] } = {}) {
  const calls: Record<string, number> = {};
  const seen: { prompt?: string; input?: any; decides: any[]; prompts: string[]; check?: any } = {
    decides: [],
    prompts: [],
  };
  const ask: Ask = async (p, i: any, purpose) => {
    calls[purpose] = (calls[purpose] ?? 0) + 1;
    if (purpose === 'decide' && !seen.input) Object.assign(seen, { prompt: p, input: i });
    if (purpose === 'decide') {
      seen.decides.push(JSON.parse(JSON.stringify(i))); // as sent: the transcript grows after the call
      seen.prompts.push(p);
    }
    if (purpose === 'act-check') {
      seen.check = i;
      return {
        parts: [{ part: 'the goal', done: true }],
        reached: true,
        reason: 'Buy milk is in the list',
      };
    }
    if (purpose === 'warm-compile')
      return {
        steps: i.steps.map((s: any) => ({
          id: s.id,
          selection: 'identity',
          optional: false,
          reason: 'the one input',
        })),
      };
    if (purpose === 'decide' || purpose === 'recover') {
      if (opts.stop)
        return {
          note: 'no control adds a todo',
          next: {
            type: 'stop',
            reason: 'There is no way to add a todo here',
            blocker: 'tester-limitation',
          },
        };
      const box = elementsNow(i).find((e: any) => /New todo/.test(e.name ?? e.text ?? ''));
      const typed = elementsNow(i).some((e: any) => /Buy milk/.test(e.text ?? ''));
      if (typed)
        return opts.quotes ? { ...finish, next: { type: 'finish', parts: opts.quotes } } : finish;
      const filled = (elementsNow(i) as any[]).some((e) => e.value === 'Buy milk');
      return filled
        ? act({ type: 'press', ref: box.ref, key: 'Enter' })
        : act({ type: 'fill', ref: box.ref, text: 'Buy milk' });
    }
    throw Error('unexpected purpose ' + purpose);
  };
  return { ask, calls, seen };
}

test('agent.act on the engine: live on the test page, recorded as a warm lock, replayed with no model call', async () => {
  const app = await serveTodo();
  try {
    const root = await project({ 'tests/todo.testsy.ts': ADD });
    const config = resolveConfig({ baseURL: app.url, expectTimeout: 2000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);

    const m1 = engineModel();
    const [r1] = await runTests(tests, config, { ask: m1.ask });
    assert.equal(r1.status, 'passed', r1.error);
    const step = r1.steps.find((s) => s.kind === 'act')!;
    assert.equal(step.how, 'agent');
    assert.equal(m1.calls['plan'] ?? 0, 0, 'the goal is the checklist: no planning call');
    assert.ok(m1.calls['decide'] >= 2);
    // The lean act decision: a note and the next operation; no checklist, captures or compare in the turn.
    assert.deepEqual(Object.keys(m1.seen.input.responseSchema.properties).sort(), ['next', 'note']);
    assert.ok(!('checklist' in m1.seen.input) && !('saved' in m1.seen.input));
    assert.ok(!/^capture:|^compare:/m.test(m1.seen.prompt!) && /act mode:/.test(m1.seen.prompt!));
    // Cache-friendly memory: one system prompt for the whole step, and each turn's prefix is every earlier turn exactly
    // as it was sent, so a turn's new input is only its own message.
    assert.equal(new Set(m1.seen.prompts).size, 1);
    const [t1, t2] = m1.seen.decides;
    assert.equal(t1.conversation.transcript.length, 0);
    assert.equal(t2.conversation.transcript.length, 1);
    const {
      conversation: _c,
      responseSchema: _r,
      originalRequest: _o,
      checklist: _k,
      suppliedFiles: _f,
      requestUrls: _u,
      credentials: _cr,
      ...firstTurn
    } = t1;
    assert.equal(t2.conversation.transcript[0].user, JSON.stringify(firstTurn));
    assert.equal(
      m1.calls['warm-compile'] ?? 0,
      0,
      'recorded once the step passed, as the steps it took: no model call',
    );
    assert.equal(
      m1.calls['act-check'],
      1,
      'one look at the page before the step reports its goal reached',
    );
    // The check reads the steps taken as well as the page: an action the goal asks for is judged by its receipt.
    assert.deepEqual(
      m1.seen.check.steps.map((x: any) => [x.action, x.done]),
      [
        ['fill', true],
        ['press', true],
      ],
    );
    assert.ok(
      !Object.keys(m1.calls).some((k) => /verify|audit|consistency/.test(k)),
      'no verifier pass',
    );
    assert.equal(r1.cacheWritten.length, 1);
    const entry = JSON.parse(readFileSync(r1.cacheWritten[0], 'utf8'));
    assert.equal(entry.version, 2);
    assert.ok(entry.lock.steps.length >= 2);
    assert.equal(entry.lock.coldOut, '(recorded)');

    // The engine ran attached: no browser of its own, no navigation, its run kept under the test's results.
    const runDir = join(r1.out, 'act-1', 'run');
    assert.ok(existsSync(join(runDir, 'trace.json')));
    const trace = JSON.parse(readFileSync(join(runDir, 'trace.json'), 'utf8'));
    assert.equal(trace.filter((t: any) => t.op === 'act').length, 2);
    assert.ok(!readdirSync(runDir).includes('video'));

    // Replay: the lock runs on the page, no model call.
    const m2 = engineModel();
    const [r2] = await runTests(tests, config, { ask: m2.ask });
    assert.equal(r2.status, 'passed', r2.error);
    assert.equal(r2.steps.find((s) => s.kind === 'act')!.how, 'replay');
    assert.deepEqual(m2.calls, {});

    // Strict CI with no recording fails without calling the model.
    const other = resolveConfig(
      { baseURL: app.url, cacheDir: join(root, 'empty-cache') },
      root,
      null,
      {},
    );
    const m3 = engineModel();
    const [r3] = await runTests(tests, other, { ask: m3.ask, strictCache: true });
    assert.equal(r3.status, 'failed');
    assert.equal(r3.code, 'REPLAY_STALE');
    assert.deepEqual(m3.calls, {});

    // A goal the actor cannot reach is the step's failure, with its reason.
    const m4 = engineModel({ stop: true });
    const [r4] = await runTests(
      tests,
      { ...config, cacheDir: join(root, 'cache-4') },
      { ask: m4.ask },
    );
    assert.equal(r4.status, 'failed');
    assert.equal(r4.code, 'ACT_FAILED');
    assert.match(r4.error!, /no way to add a todo/);
  } finally {
    await app.close();
  }
});

/** A form whose Add button is rebuilt every second, the way a framework re-renders: a ref seen in one observation
 * names an element that is gone by the time the step acts. */
const REBUILT_HTML = `<!doctype html><title>Todos</title>
<input aria-label="New todo"><button>Add</button><ul id="list"></ul>
<script>
const input = document.querySelector('input'), list = document.getElementById('list');
const add = () => { if (!input.value) return; const li = document.createElement('li'); li.textContent = input.value; list.append(li); input.value = ''; };
let button = document.querySelector('button'); button.onclick = add;
setInterval(() => { const b = button.cloneNode(true); b.onclick = add; button.replaceWith(b); button = b; }, 1000);
</script>`;

const ADD_REBUILT = `import { test } from 'TESTSY_API';
test('adds a todo', { url: '/' }, async ({ page, agent, expect }) => {
  await agent.act('add a todo called Buy milk');
  await expect(page.locator('li')).toHaveText('Buy milk');
});
`;

test('agent.act on the engine: a rebuilt element is found again when the step acts; a goal not shown yet goes back to the actor', async () => {
  const server = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(REBUILT_HTML);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const root = await project({ 'tests/todo.testsy.ts': ADD_REBUILT });
    const config = resolveConfig({ baseURL: url, expectTimeout: 2000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);
    const calls: Record<string, number> = {};
    const ask: Ask = async (_p, i: any, purpose) => {
      calls[purpose] = (calls[purpose] ?? 0) + 1;
      if (purpose === 'act-check')
        return calls[purpose] === 1
          ? {
              parts: [{ part: 'the goal', done: false }],
              reached: false,
              reason: 'the list does not show Buy milk yet',
            }
          : {
              parts: [{ part: 'the goal', done: true }],
              reached: true,
              reason: 'Buy milk is in the list',
            };
      if (purpose === 'warm-compile')
        return {
          steps: i.steps.map((s: any) => ({
            id: s.id,
            selection: 'identity',
            optional: false,
            reason: 'the one control',
          })),
        };
      if (purpose === 'decide' || purpose === 'recover') {
        const els = elementsNow(i) as any[];
        const said = (e: any) => `${e.name ?? ''} ${e.text ?? ''}`;
        if (els.some((e) => /Buy milk/.test(said(e)) && e.role !== 'textbox')) return finish;
        const box = els.find((e) => /New todo/.test(said(e)));
        if (box.value !== 'Buy milk') return act({ type: 'fill', ref: box.ref, text: 'Buy milk' });
        const button = els.find((e) => /^\s*Add\s*$/.test(said(e)));
        if (!button)
          throw Error('no Add button in ' + JSON.stringify(els.map((e) => [e.role, said(e)])));
        await new Promise((r) => setTimeout(r, 1100)); // the button is rebuilt meanwhile
        return act({ type: 'click', ref: button.ref });
      }
      throw Error('unexpected purpose ' + purpose);
    };
    const [r] = await runTests(tests, config, { ask });
    assert.equal(r.status, 'passed', r.error);
    assert.equal(calls['act-check'], 2, 'the first "done" went back to the actor');
    const trace = readFileSync(join(r.out, 'act-1', 'run', 'trace.json'), 'utf8');
    assert.match(trace, /reFound/, 'the click found the rebuilt button by its identity');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

const LOGIN_HTML = `<!doctype html><title>Sign in</title>
<input aria-label="Email" type="email"><input aria-label="Password" type="password"><button>Sign in</button><p id="done"></p>
<script>
document.querySelector('button').onclick = () => {
  const [email, password] = [...document.querySelectorAll('input')].map((i) => i.value);
  document.getElementById('done').textContent = email === 'tester@example.dev' && password === 'pw-not-for-models-42' ? 'Signed in' : 'Wrong';
};
</script>`;

const SIGN_IN = `import { test } from 'TESTSY_API';
test('signs in', { url: '/' }, async ({ page, agent, expect, credential }) => {
  const account = credential('bench');
  await agent.act('log in with the given credentials', {
    params: { email: account.username, password: account.password },
  });
  await expect(page.locator('#done')).toHaveText('Signed in');
});
`;

test("agent.act on the engine: a credential's password passed as a param is typed unseen; other params reach the actor", async () => {
  const server = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(LOGIN_HTML);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const before = process.env.QA_CREDENTIALS_FILE;
  try {
    const root = await project({ 'tests/login.testsy.ts': SIGN_IN });
    const file = join(root, 'accounts.json');
    writeFileSync(
      file,
      JSON.stringify([
        { name: 'bench', username: 'tester@example.dev', password: 'pw-not-for-models-42' },
      ]),
    );
    process.env.QA_CREDENTIALS_FILE = file;
    const config = resolveConfig({ baseURL: url, expectTimeout: 2000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);
    const inputs: string[] = [];
    const ask: Ask = async (_p, i: any, purpose) => {
      inputs.push(JSON.stringify(i));
      if (purpose === 'act-check')
        return {
          parts: [{ part: 'the goal', done: true }],
          reached: true,
          reason: 'Signed in is shown',
        };
      if (purpose === 'warm-compile')
        return {
          steps: i.steps.map((s: any) => ({
            id: s.id,
            selection: 'identity',
            optional: false,
            reason: 'the one control',
          })),
        };
      if (purpose === 'decide') {
        const els = elementsNow(i) as any[];
        const said = (e: any) => `${e.name ?? ''} ${e.text ?? ''}`;
        if (els.some((e) => /Signed in/.test(said(e)))) return finish;
        assert.deepEqual(i.credentials, [{ name: 'bench', username: 'tester@example.dev' }]);
        assert.match(i.originalRequest, /email = "tester@example\.dev"/);
        const ref = (re: RegExp) => els.find((e) => re.test(said(e))).ref;
        return {
          note: 'sign in with the stored account',
          next: {
            type: 'batch',
            operations: [
              {
                type: 'act',
                browser: {
                  type: 'fill_credential',
                  ref: ref(/Email/),
                  credential: 'bench',
                  field: 'username',
                },
                expect: 'email typed',
              },
              {
                type: 'act',
                browser: {
                  type: 'fill_credential',
                  ref: ref(/Password/),
                  credential: 'bench',
                  field: 'password',
                },
                expect: 'password typed',
              },
              {
                type: 'act',
                browser: { type: 'click', ref: ref(/^\s*Sign in\s*$/) },
                expect: 'Signed in',
              },
            ],
          },
        };
      }
      throw Error('unexpected purpose ' + purpose);
    };
    const [r] = await runTests(tests, config, { ask });
    assert.equal(r.status, 'passed', r.error);
    assert.ok(
      !inputs.some((x) => x.includes('pw-not-for-models-42')),
      'the password never reaches the model',
    );
    const written = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
        d.isDirectory()
          ? written(join(dir, d.name))
          : /\.(json|md|html|txt)$/.test(d.name)
            ? [readFileSync(join(dir, d.name), 'utf8')]
            : [],
      );
    assert.ok(
      !written(r.out).some((x) => x.includes('pw-not-for-models-42')),
      'nor any file the run writes',
    );
  } finally {
    if (before === undefined) delete process.env.QA_CREDENTIALS_FILE;
    else process.env.QA_CREDENTIALS_FILE = before;
    await new Promise<void>((r) => server.close(() => r()));
  }
});

const NO_WAY_HTML = `<!doctype html><title>Todos</title>
<h1>Todos</h1><p>Your list is read-only today.</p><p>Come back tomorrow to add items.</p><a href="#help">Help</a>
<ul><li>Buy bread</li><li>Call mum</li></ul>`;

test('agent.act on the engine: a step that gives up before it has seen the page gets one look first', async () => {
  const server = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(NO_WAY_HTML);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const root = await project({ 'tests/todo.testsy.ts': ADD });
    const config = resolveConfig({ baseURL: url, expectTimeout: 2000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);
    const m = engineModel({ stop: true });
    const [r] = await runTests(tests, config, { ask: m.ask });
    assert.equal(r.code, 'ACT_FAILED');
    assert.match(r.error!, /no way to add a todo/);
    assert.equal(m.calls['decide'], 2);
    assert.equal(m.seen.decides[0].visionActive, false);
    assert.equal(m.seen.decides[1].visionActive, true, 'the second turn sees the page');
    assert.equal(m.seen.decides[1].feedback.operation, 'stop-deferred');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

/** A confirm the page opens on a timer, moments after the click (e2e's deferred-dialog scenario). */
const DEFERRED_HTML = `<!doctype html><title>Report</title>
<h1>Report</h1><p id="status">Submit the report; a confirmation appears shortly after the click.</p><button>Submit report</button>
<script>
document.querySelector('button').onclick = () => {
  document.getElementById('status').textContent = 'Preparing confirmation…';
  setTimeout(() => {
    document.getElementById('status').textContent = confirm('Really submit the report?') ? 'Report submitted' : 'Submission was cancelled';
  }, 900);
};
</script>`;

test('agent.act on the engine: a dialog the page opens moments after the act is answered as the act said', async () => {
  const server = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(DEFERRED_HTML);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const root = await project({
      'tests/report.testsy.ts': `import { test } from 'TESTSY_API';
test('submits', { url: '/' }, async ({ page, agent, expect }) => {
  await agent.act('submit the report and accept the confirmation');
  await expect(page.locator('#status')).toHaveText('Report submitted');
});
`,
    });
    const config = resolveConfig({ baseURL: url, expectTimeout: 2000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);
    let clicked = false;
    const ask: Ask = async (_p, i: any, purpose) => {
      if (purpose === 'act-check')
        return {
          parts: [{ part: 'the goal', done: true }],
          reached: true,
          reason: 'Report submitted',
        };
      if (purpose === 'warm-compile')
        return {
          steps: i.steps.map((s: any) => ({
            id: s.id,
            selection: 'identity',
            optional: false,
            reason: 'the button',
          })),
        };
      if (purpose === 'decide') {
        const els = elementsNow(i) as any[];
        const said = (e: any) => `${e.name ?? ''} ${e.text ?? ''}`;
        if (els.some((e) => /Report submitted/.test(said(e)))) return finish;
        if (!clicked) {
          clicked = true;
          const button = els.find((e) => /Submit report/.test(said(e)));
          return {
            note: 'submit; the confirm comes after the click',
            next: {
              type: 'act',
              browser: { type: 'click', ref: button.ref },
              dialog: { accept: true },
              expect: 'a confirmation, then Report submitted',
            },
          };
        }
        return {
          note: 'waiting for the confirmation',
          next: { type: 'act', browser: { type: 'wait', seconds: 2 }, expect: 'Report submitted' },
        };
      }
      throw Error('unexpected purpose ' + purpose);
    };
    const [r] = await runTests(tests, config, { ask });
    assert.equal(r.status, 'passed', r.error);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

const ROUND_TRIP_HTML = `<!doctype html><title>Voucher</title>
<h1>Voucher</h1><a href="/voucher.txt">Download voucher</a>
<label>Upload it back <input type="file" id="up"></label><p id="status">Waiting for the voucher</p>
<script>
document.getElementById('up').onchange = async (e) => {
  const f = e.target.files[0];
  document.getElementById('status').textContent =
    f && f.name === 'voucher.txt' && (await f.text()) === 'VOUCHER-7731' ? 'Voucher verified' : 'Not the voucher';
};
</script>`;

test('agent.act on the engine: a file the step downloaded can be uploaded back, under its own name', async () => {
  const server = createServer((q, res) => {
    if (q.url === '/voucher.txt') {
      res.setHeader('content-type', 'text/plain');
      res.setHeader('content-disposition', 'attachment; filename="voucher.txt"');
      return res.end('VOUCHER-7731');
    }
    res.setHeader('content-type', 'text/html');
    res.end(ROUND_TRIP_HTML);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const root = await project({
      'tests/voucher.testsy.ts': `import { test } from 'TESTSY_API';
test('round trip', { url: '/' }, async ({ page, agent, expect }) => {
  await agent.act('download the voucher, then upload that same file');
  await expect(page.locator('#status')).toHaveText('Voucher verified');
});
`,
    });
    const config = resolveConfig({ baseURL: url, expectTimeout: 2000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);
    const ask: Ask = async (_p, i: any, purpose) => {
      if (purpose === 'act-check')
        return {
          parts: [{ part: 'the goal', done: true }],
          reached: true,
          reason: 'Voucher verified',
        };
      if (purpose === 'warm-compile')
        return {
          steps: i.steps.map((s: any) => ({
            id: s.id,
            selection: 'identity',
            optional: false,
            reason: 'the control',
          })),
        };
      if (purpose === 'decide') {
        const els = elementsNow(i) as any[];
        const said = (e: any) => `${e.name ?? ''} ${e.text ?? ''}`;
        if (els.some((e) => /Voucher verified/.test(said(e)))) return finish;
        if (!i.files?.length) {
          const link = els.find((e) => /Download voucher/.test(said(e)));
          return {
            note: 'download first',
            next: { type: 'act', browser: { type: 'click', ref: link.ref }, expect: 'a download' },
          };
        }
        const input = els.find((e) => /Upload it back/.test(said(e)));
        return {
          note: 'upload the downloaded voucher (d0)',
          next: {
            type: 'act',
            browser: { type: 'upload', ref: input.ref, file: i.files[0].id },
            expect: 'Voucher verified',
          },
        };
      }
      throw Error('unexpected purpose ' + purpose);
    };
    const [r] = await runTests(tests, config, { ask });
    assert.equal(r.status, 'passed', r.error);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

/** A windowed table (e2e's virtualized-table scenario): 5,000 rows, only the visible ones in the DOM. */
const WINDOWED_HTML = `<!doctype html><title>Rows</title>
<h1>Rows</h1><p id="status">Claim the Golden Row (row 4322).</p>
<div id="box" style="height:480px;overflow-y:auto;position:relative"><div id="inner" style="height:180000px;position:relative"></div></div>
<script>
const box = document.getElementById('box'), inner = document.getElementById('inner');
const draw = () => {
  const start = Math.max(0, Math.floor(box.scrollTop / 36) - 5), end = Math.min(5000, Math.ceil((box.scrollTop + 480) / 36) + 5);
  inner.innerHTML = '';
  for (let i = start; i < end; i++) {
    const row = document.createElement('div');
    row.style.cssText = 'position:absolute;height:36px;top:' + i * 36 + 'px';
    row.textContent = i === 4321 ? 'Row 4322 Golden Row ' : 'Row ' + (i + 1);
    if (i === 4321) { const b = document.createElement('button'); b.textContent = 'Claim'; b.onclick = () => { document.getElementById('status').textContent = 'Golden Row claimed'; }; row.append(b); }
    inner.append(row);
  }
};
box.onscroll = draw; draw();
</script>`;

test('agent.act on the engine: a scroll jumps to a fraction of a long list and says where it landed', async () => {
  const server = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(WINDOWED_HTML);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const root = await project({
      'tests/rows.testsy.ts': `import { test } from 'TESTSY_API';
test('claims', { url: '/' }, async ({ page, agent, expect }) => {
  await agent.act('claim the Golden Row');
  await expect(page.locator('#status')).toHaveText('Golden Row claimed');
});
`,
    });
    const config = resolveConfig({ baseURL: url, expectTimeout: 2000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);
    const landed: any[] = [];
    const ask: Ask = async (_p, i: any, purpose) => {
      if (purpose === 'act-check')
        return { parts: [{ part: 'the goal', done: true }], reached: true, reason: 'claimed' };
      if (purpose === 'warm-compile')
        return {
          steps: i.steps.map((s: any) => ({
            id: s.id,
            selection: 'identity',
            optional: false,
            reason: 'the control',
          })),
        };
      if (purpose === 'decide') {
        const scroll = i.feedback?.receipt?.scroll ?? i.feedback?.receipt?.input?.scroll;
        if (scroll) landed.push(scroll);
        const els = elementsNow(i) as any[];
        const said = (e: any) => `${e.name ?? ''} ${e.text ?? ''}`;
        if (els.some((e) => /Golden Row claimed/.test(said(e)))) return finish;
        const claim = els.find((e) => /^\s*Claim\s*$/.test(said(e)));
        if (claim)
          return {
            note: 'claim it',
            next: { type: 'act', browser: { type: 'click', ref: claim.ref }, expect: 'claimed' },
          };
        const row = els.find((e) => /^\s*Row \d+\s*$/.test(said(e)));
        // First jump to the end to learn the list's length, then to the row's fraction of it.
        const last = Math.max(...els.map((e) => Number(/Row (\d+)/.exec(said(e))?.[1] ?? 0)));
        const to = last < 5000 ? 1 : 4321 / 5000;
        return {
          note: `the list shows up to row ${last}`,
          next: {
            type: 'act',
            browser: { type: 'scroll', ref: row.ref, direction: 'down', to },
            expect: 'rows near 4322',
          },
        };
      }
      throw Error('unexpected purpose ' + purpose);
    };
    const [r] = await runTests(tests, config, { ask });
    assert.equal(r.status, 'passed', r.error);
    assert.equal(landed[0].at, 1);
    assert.equal(landed[0].range, 180000 - 480);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('agent.act recording: {{…}} text the page itself shows is not a param', () => {
  const lock = {
    steps: [
      { intent: { target: '{{recipient_email_label}} Recipient email', value: 'Buy {{item}}' } },
    ],
  };
  assert.deepEqual(instantiateLock(lock, { item: 'milk' }, ['item']), {
    steps: [{ intent: { target: '{{recipient_email_label}} Recipient email', value: 'Buy milk' } }],
  });
  // A recording made before the lock named its params treats every {{name}} as one.
  assert.throws(() => instantiateLock(lock, { item: 'milk' }), /param-missing/);
});

test('agent.assert: a loading page is looked at again until it settles; content that never arrives fails', async () => {
  const app = await serveTodo();
  try {
    const root = await project({
      'tests/ready.testsy.ts': `import { test } from 'TESTSY_API';
test('ready', { url: '/' }, async ({ agent }) => {
  await agent.assert('the todo list is shown');
});
`,
    });
    const config = resolveConfig({ baseURL: app.url, expectTimeout: 10000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);
    const judge = (readyAt: number) => {
      let looks = 0;
      const ask: Ask = async (_p, _i, purpose) => {
        if (purpose !== 'agent-assert') throw Error('unexpected purpose ' + purpose);
        looks++;
        const ready = looks >= readyAt;
        return {
          conditions: [
            {
              condition: 'the list is shown',
              observed: ready ? 'the list' : 'a spinner',
              holds: ready,
            },
          ],
          verdict: ready ? 'passed' : 'failed',
          loading: !ready,
          reason: ready ? 'shown' : 'Loading your todos...',
          evidence: ready ? 'the list' : 'a spinner',
        };
      };
      return { ask, looks: () => looks };
    };
    const settles = judge(3);
    const [r1] = await runTests(tests, config, { ask: settles.ask });
    assert.equal(r1.status, 'passed', r1.error);
    assert.equal(settles.looks(), 3);
    const never = judge(99);
    const [r2] = await runTests(tests, config, { ask: never.ask });
    assert.equal(r2.code, 'ASSERT_FAILED');
    assert.match(r2.error!, /still loading after \d+ s/);
    assert.equal(never.looks(), 5, 'the first look and four more');
  } finally {
    await app.close();
  }
});

test('engine: the turn that shows the screenshot the controller asked for accepts vision actions', async () => {
  const server = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(NO_WAY_HTML);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const root = await project({ 'tests/todo.testsy.ts': ADD });
    const config = resolveConfig({ baseURL: url, expectTimeout: 2000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);
    const decides: any[] = [];
    const ask: Ask = async (_p, i: any, purpose) => {
      if (purpose !== 'decide') throw Error('unexpected purpose ' + purpose);
      decides.push(i);
      return decides.length === 1
        ? {
            note: 'the controls may be drawn',
            next: { type: 'screenshot', reason: 'see the page' },
          }
        : {
            note: 'nothing adds a todo',
            next: {
              type: 'stop',
              reason: 'There is no way to add a todo here',
              blocker: 'tester-limitation',
            },
          };
    };
    const [r] = await runTests(tests, config, { ask });
    assert.equal(r.code, 'ACT_FAILED');
    assert.equal(decides[0].visionActive, false);
    assert.equal(decides[1].visionActive, true);
    assert.ok(decides[1].screenshotIncluded);
    assert.equal(decides.length, 2, 'the step had seen the page, so its stop ends it');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('agent.act on the engine: a finish that quotes the result it brought about needs no further look; one quoting what was there before does', async () => {
  const app = await serveTodo();
  try {
    const root = await project({ 'tests/todo.testsy.ts': ADD });
    const config = resolveConfig({ baseURL: app.url, expectTimeout: 2000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);
    const proven = engineModel({
      quotes: [
        { part: 'add a todo called Buy milk', shown: 'Buy milk' },
        { part: 'the count shows it', shown: '1 item left' },
      ],
    });
    const [r1] = await runTests(
      tests,
      { ...config, cacheDir: join(root, 'c1') },
      { ask: proven.ask },
    );
    assert.equal(r1.status, 'passed', r1.error);
    assert.equal(proven.calls['act-check'] ?? 0, 0, 'the quotes were on the page and new');
    const stale = engineModel({ quotes: [{ part: 'the list is there', shown: '0 items left' }] });
    const [r2] = await runTests(
      tests,
      { ...config, cacheDir: join(root, 'c2') },
      { ask: stale.ask },
    );
    assert.equal(r2.status, 'passed', r2.error);
    assert.equal(stale.calls['act-check'], 1, 'a quote not on the page now goes to the look');
  } finally {
    await app.close();
  }
});
