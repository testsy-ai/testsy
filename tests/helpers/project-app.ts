/** A tiny todo app served locally, and a scripted model for agent steps, for the project tests (no key, no network). */
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Ask } from '../../src/model/ask.js';

export const TODO_HTML = `<!doctype html><title>Todos</title>
<h1>Todos</h1>
<input id="new" aria-label="New todo" placeholder="What needs to be done?">
<ul id="list"></ul><span data-testid="count">0 items left</span>
<script>
const input = document.getElementById('new'), list = document.getElementById('list'), count = document.querySelector('[data-testid=count]');
input.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !input.value) return;
  const li = document.createElement('li'); li.dataset.testid = 'todo-item'; li.textContent = input.value; list.append(li);
  input.value = ''; const n = list.children.length; count.textContent = n + ' item' + (n === 1 ? '' : 's') + ' left';
});
</script>`;

export async function serveTodo(): Promise<{
  url: string;
  close: () => Promise<void>;
  server: Server;
}> {
  const server = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(TODO_HTML);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  return { url, server, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** A project folder with the given test files; tests import the API from this repository's source. */
export async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'testsy-project-'));
  const api = pathToFileURL(resolve('src/project/index.ts')).href;
  for (const [name, text] of Object.entries(files)) {
    const f = join(root, name);
    await mkdir(join(f, '..'), { recursive: true });
    await writeFile(f, text.replaceAll('TESTSY_API', api));
  }
  return root;
}

export const refOf = (snapshot: string, role: string, name: string) =>
  new RegExp(`${role} "${name}"[^\\n]*\\[ref=(e\\d+)\\]`).exec(snapshot)?.[1] ?? null;

/** Adds a todo when asked to act; passes every assert; counts calls per purpose. */
export function todoModel(opts: { assert?: 'passed' | 'failed' } = {}) {
  const calls: Record<string, number> = {};
  const ask: Ask = async (_prompt, input, purpose) => {
    calls[purpose] = (calls[purpose] ?? 0) + 1;
    if (purpose === 'agent-act') {
      const ref = refOf(input.snapshot, 'textbox', 'New todo');
      const done = input.history.filter((h: string) => h.startsWith('done:')).length;
      const action =
        done === 0
          ? { type: 'fill', ref, text: input.params?.name ?? 'Buy milk', key: null, url: null }
          : done === 1
            ? { type: 'press', ref, text: null, key: 'Enter', url: null }
            : { type: 'done', ref: null, text: null, key: null, url: null };
      return { reasoning: 'scripted', action };
    }
    if (purpose === 'agent-assert')
      return {
        conditions: [
          {
            condition: 'the claim',
            observed: 'Buy milk',
            holds: (opts.assert ?? 'passed') === 'passed',
          },
        ],
        verdict: opts.assert ?? 'passed',
        loading: false,
        reason: 'scripted',
        evidence: 'Buy milk',
      };
    if (purpose === 'agent-extract')
      return { found: true, value: '1 item left', reason: 'scripted' };
    throw Error('unexpected purpose ' + purpose);
  };
  return { ask, calls };
}

/**
 * The page's elements as an act-mode turn describes them: the observation is complete on a new page and otherwise
 * only what changed since the turn before (src/engine/act-transcript.ts), so a scripted model rebuilds the page from
 * the transcript the way a real one reads it.
 */
export function elementsNow(input: any): any[] {
  const observations = [
    ...((input.conversation?.transcript ?? []) as { user: string }[]).map(
      (p) => JSON.parse(p.user).observation,
    ),
    input.observation,
  ];
  let page = new Map<string, any>();
  for (const o of observations) {
    if (!o) continue;
    if (!o.changesSincePreviousTurn) page = new Map(o.elements.map((e: any) => [e.ref, e]));
    else {
      for (const ref of o.removed) page.delete(ref);
      for (const e of o.changed) page.set(e.ref, e);
    }
  }
  return [...page.values()];
}
