/** Runs model calls for a run: the request each purpose sends, the ledger, retries and the record kept of every call. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DirectOpenAIModels, directLedger } from './openai-client.js';
import { withLedgerQueue } from './queue.js';
import { openAIRedact } from '../common/redact.js';
import type { Ask } from './ask.js';
import { Ledger } from './ledger.js';
import { assertV9BudgetReady } from './preflight.js';
import { v10OutputRequest, type V10ResponseFormat } from './structured-output.js';
/** per-role reasoning effort. Ref-based navigation decisions run low;
 * planning, verification and consistency keep medium like V10. */
export type ModelEffort = 'low' | 'medium';
// QA_DECIDE_EFFORT=medium raises the controller's own turns (decide, recover) to medium for an experiment;
// QA_RECOVER_EFFORT=medium raises only recovery turns (after repeated ineffective work). Default low. The old names
// V11_DECIDE_EFFORT / V11_RECOVER_EFFORT are still read.
export function modelEffort(purpose: string, env: NodeJS.ProcessEnv = process.env): ModelEffort {
  if (purpose === 'recover' && (env.QA_RECOVER_EFFORT ?? env.V11_RECOVER_EFFORT) === 'medium')
    return 'medium';
  if (
    /^(decide|recover)$/.test(purpose) &&
    (env.QA_DECIDE_EFFORT ?? env.V11_DECIDE_EFFORT) === 'medium'
  )
    return 'medium';
  return /^(decide|recover|find|pre-click|pre-click-context|ui-inspection)$/.test(purpose)
    ? 'low'
    : 'medium';
}
// Same per-response ceilings as V10. Planning needs room for both reasoning tokens and the complete requirement contract.
// This is a per-response ceiling, not a larger run/cumulative dollar allowance.
export const outputLimit = (purpose: string) =>
  ['plan', 'plan-validation-repair', 'plan-repair'].includes(purpose) ? 8192 : 4096;
/** Count the same schema sent to generation; the historical client is unchanged. */
export function reasoningTransport(
  transport: typeof fetch,
  effort: ModelEffort,
  responseFormat?: V10ResponseFormat,
): typeof fetch {
  return async (url, init) => {
    const generation = String(url) === 'https://api.openai.com/v1/responses';
    const preflight = String(url) === 'https://api.openai.com/v1/responses/input_tokens';
    if ((generation || preflight) && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      init = {
        ...init,
        body: JSON.stringify({
          ...body,
          ...(responseFormat ? { text: { ...body.text, format: responseFormat } } : {}),
          ...(generation ? { reasoning: { ...body.reasoning, effort } } : {}),
        }),
      };
    }
    return transport(url, init);
  };
}
/** OpenAI endpoint override. Production containers never hold the real key: they call the control plane's doorway
 * (OPENAI_BASE_URL=http://openai.internal/v1) with a per-job token, and the doorway adds the key outside the container.
 * The locked direct client keeps its fixed api.openai.com URLs; this transport rewrites them. Unset: unchanged. */
export const OPENAI_DEFAULT_BASE = 'https://api.openai.com/v1';
export function openAIBase(env: NodeJS.ProcessEnv = process.env) {
  const b = env.OPENAI_BASE_URL?.trim().replace(/\/+$/, '');
  return b && b !== OPENAI_DEFAULT_BASE ? b : null;
}
export function baseUrlTransport(transport: typeof fetch, base = openAIBase()): typeof fetch {
  if (!base) return transport;
  return (url, init) => {
    const s = String(url);
    return transport(
      s.startsWith(OPENAI_DEFAULT_BASE + '/') ? base + s.slice(OPENAI_DEFAULT_BASE.length) : url,
      init,
    );
  };
}
/** paid calls may overlap across parallel runs (owner OK 2026-10-06): same ledger file and cap as the
 * shared direct client, opt-in concurrency of up to MAX_IN_FLIGHT pending reservations. */
export const MAX_IN_FLIGHT = 8;
export function sharedLedger() {
  return new Ledger(directLedger.path, directLedger.capUsd, {
    maxInFlight: MAX_IN_FLIGHT,
    lockWaitMs: 30000,
  });
}
/** Accounting mode. Local development and debugging use the shared budget ledger (.qa/spend.json): cumulative
 * dollar cap, in-flight limit across processes, preflight before a run. Production (QA_ENV=production, one QA test
 * per container) has no shared ledger: each run keeps its own usage ledger in its output directory, so per-call
 * reservations, token-accounted cost, the run's own dollar and call caps, the usage in result.json and the report
 * work exactly as in development. QA_LEDGER=run-only (old name V11_LEDGER) selects the production mode locally. */
export type AccountingMode = 'shared-ledger' | 'run-only';
export function accountingMode(env: NodeJS.ProcessEnv = process.env): AccountingMode {
  return (env.QA_LEDGER ?? env.V11_LEDGER) === 'shared' ? 'shared-ledger' : 'run-only';
}
/** No cumulative cap in production: the run's maxCostUsd and maxModelCalls still bound every reservation. */
export const RUN_ONLY_TOTAL_CAP_USD = 1_000_000;
export function runLedger(out: string) {
  return new Ledger(join(out, 'usage-ledger.json'), RUN_ONLY_TOTAL_CAP_USD, {
    maxInFlight: MAX_IN_FLIGHT,
    lockWaitMs: 30000,
  });
}
export function ledgerFor(out: string) {
  return accountingMode() === 'run-only' ? runLedger(out) : sharedLedger();
}
/** Before a paid run: development checks the shared ledger (pending/unresolved charges, cumulative cap); production
 * has nothing shared to check. */
export function budgetPreflight() {
  if (accountingMode() === 'run-only')
    return {
      accounting: 'run-only' as const,
      note: 'production: per-run usage ledger in the run output; no shared budget ledger',
    };
  return { accounting: 'shared-ledger' as const, ...assertV9BudgetReady(sharedLedger()) };
}
/**
 * The messages of one model call after the system prompt: for the controller, the task header, the journal and the
 * earlier turns ahead of the current turn (the same order every turn, so a provider's prefix cache holds); then the
 * current input with its images. Every way of calling a model builds its request from this, so they all send the
 * model the same thing.
 */
/** A controller turn's input, split into the task header (the same every turn) and the turn itself. */
export function splitTurn(input: Record<string, unknown>) {
  const { originalRequest, checklist, suppliedFiles, requestUrls, credentials, ...turn } = input;
  return {
    header: {
      originalRequest,
      checklist,
      suppliedFiles,
      ...(requestUrls ? { requestUrls } : {}),
      ...(credentials ? { credentials } : {}),
    },
    turn,
  };
}

/** The text of a turn as the model is sent it: kept verbatim in agent.act's transcript. */
export const turnText = (turn: unknown) => JSON.stringify(turn);

export async function modelMessages(input: unknown, images: { id: string; path: string }[] = []) {
  // Conversation memory (controller only): stable header first, then earlier turns as user/assistant
  // pairs, then the current turn. Same system prompt every turn so the provider's prefix cache holds.
  const { conversation, ...rest } = (input && typeof input === 'object' ? input : {}) as any;
  const prior: any[] = [];
  let current: any = input;
  if (conversation?.transcript) {
    // agent.act's growing transcript (src/engine/act-transcript.ts): header, then every earlier turn exactly as sent.
    const { header, turn } = splitTurn(rest);
    current = turn;
    prior.push({ role: 'user', content: JSON.stringify({ ...header, note: conversation.note }) });
    for (const p of conversation.transcript as { user: string; assistant: string }[])
      prior.push({ role: 'user', content: p.user }, { role: 'assistant', content: p.assistant });
  } else if (conversation) {
    const { originalRequest, checklist, suppliedFiles, requestUrls, credentials, ...turn } = rest;
    current = turn;
    prior.push({
      role: 'user',
      content: JSON.stringify({
        originalRequest,
        checklist,
        suppliedFiles,
        ...(requestUrls ? { requestUrls } : {}),
        ...(credentials ? { credentials } : {}),
        note: 'Task header. Each turn is a short record (turn, observation id/url/title, engine feedback on your previous decision) followed, for the CURRENT turn only, by the full observation. Earlier full observations are not repeated; their refs are stale.',
      }),
    });
    if (conversation.journal?.length)
      prior.push({
        role: 'user',
        content:
          'Journal of earlier turns (observation url | decision | effect):\n' +
          conversation.journal.join('\n'),
      });
    for (const t of conversation.turns)
      prior.push(
        { role: 'user', content: JSON.stringify(t.user) },
        { role: 'assistant', content: JSON.stringify(t.assistant) },
      );
    if (conversation.currentRecord)
      prior.push({ role: 'user', content: JSON.stringify(conversation.currentRecord) });
  }
  const content: any[] = [{ type: 'text', text: turnText(current) }];
  for (const image of images)
    content.push(
      { type: 'text', text: 'Source image ' + image.id },
      {
        type: 'image_url',
        image_url: {
          url: 'data:image/png;base64,' + (await readFile(image.path)).toString('base64'),
        },
      },
    );
  return { prior, content };
}

export function runModel(
  out: string,
  runId: string,
  cap: number,
  calls: number,
  signal: AbortSignal,
  options: { ledger?: Ledger; transport?: typeof fetch } = {},
) {
  const accounting = options.ledger ? 'injected' : accountingMode();
  const ledger = options.ledger ?? ledgerFor(out),
    transport = options.transport ?? baseUrlTransport(fetch);
  let receiptSerial = 0;
  const receipted: typeof fetch = async (url, init) => {
    const response = await transport(url, init);
    await mkdir(out + '/provider-receipts', { recursive: true });
    await writeFile(
      `${out}/provider-receipts/${receiptSerial++}.json`,
      openAIRedact(
        JSON.stringify(
          { endpoint: String(url), status: response.status, body: await response.clone().json() },
          null,
          2,
        ),
      ),
      { mode: 0o600 },
    );
    return response;
  };
  let serial = 0;
  const ask: Ask = async (prompt, input, purpose, images = []) => {
    const prepared = v10OutputRequest(input, purpose),
      effort = modelEffort(purpose);
    const systemPrompt =
      prompt + '\nThe supplied response format is responseSchema. Return compact JSON matching it.';
    const { prior, content } = await modelMessages(prepared.input, images);
    // Each ask owns an immutable format-specific transport: simultaneous asks
    // cannot count one role's schema and generate against another role's schema.
    const model = new DirectOpenAIModels(
      runId,
      cap,
      calls,
      signal,
      ledger,
      reasoningTransport(receipted, effort, prepared.format),
    );
    let maxTokens = outputLimit(purpose),
      retryOf: number | undefined;
    for (;;) {
      signal.throwIfAborted();
      const id = serial++;
      await mkdir(out + '/model', { recursive: true });
      const save = (suffix: string, value: any) =>
        writeFile(
          `${out}/model/${id}-${suffix}.json`,
          openAIRedact(JSON.stringify(value, null, 2)),
          { mode: 0o600 },
        );
      // Every provider attempt retains its own original input, raw output and charge.
      // Retrying a truncated model response never repeats a browser operation.
      await save('input', {
        prompt,
        systemPrompt,
        input: prepared.input,
        images,
        reasoningEffort: effort,
        maxOutputTokens: maxTokens,
        ...(retryOf === undefined ? {} : { retryOf, retryReason: 'max_output_tokens' }),
        responseFormat: prepared.format,
        originalResponseSchema: input?.responseSchema,
        localOnlyConstraints: prepared.localOnlyConstraints,
      });
      const response = await withLedgerQueue(
        () =>
          model.completion(
            'planner',
            [{ role: 'system', content: systemPrompt }, ...prior, { role: 'user', content }],
            'v11-' + purpose,
            { maxTokens, responseFormat: prepared.format },
          ),
        // Background UI looks are low priority: they leave two in-flight slots free for the tests' own calls.
        () =>
          ledger.read().entries.filter((e) => e.state === 'pending').length >=
          (purpose === 'ui-inspection' ? Math.max(1, ledger.maxInFlight - 2) : ledger.maxInFlight),
        {
          signal,
          timeoutMs: 600000,
          reservationCount: () => ledger.read().entries.filter((e) => e.runId === runId).length,
        },
      );
      await save('response', response);
      if (
        response.output?.some(
          (o: any) =>
            o.type === 'message' &&
            o.role === 'assistant' &&
            o.content?.some((c: any) => c.type === 'refusal'),
        )
      )
        throw Error('Model refused structured output; nothing executed');
      if (
        response.status === 'incomplete' &&
        response.incomplete_details?.reason === 'max_output_tokens' &&
        maxTokens < 8192
      ) {
        // The client returned only after settling validated usage. Unknown charges,
        // refusals and transport errors throw before here and are never retried.
        // The next request still passes the ordinary dollar/call/deadline guards.
        await save('recovery', {
          reason: 'max_output_tokens',
          nextMaxOutputTokens: 8192,
          partialOutputDiscarded: true,
        });
        retryOf = id;
        maxTokens = 8192;
        continue;
      }
      if (response.status === 'incomplete' || response.incomplete_details)
        throw Error('Model output incomplete; nothing executed');
      if (response.status && response.status !== 'completed')
        throw Error('Model output not completed; nothing executed');
      const decoded = prepared.decode(JSON.parse(response.choices[0].message.content));
      await save('decoded', decoded);
      return decoded;
    }
  };
  return {
    ask,
    usage: () => {
      const { entries, ...usage } = ledger.summary(runId);
      return {
        ...usage,
        maxReservationUsd: Math.max(0, ...entries.map((e) => e.reservedUsd)),
        basis: 'provider-token-accounting-not-invoice',
        accounting,
      };
    },
  };
}
