/** The OpenAI client the engine calls by default (Responses API): each call reserved against the run's budget before it is sent, its cost counted from the tokens the provider reports. */
import { tokenCost, requestedTier, billedTier, FAST_MULTIPLIER } from './token-cost.js';
import { decisionText } from './response-text.js';
import dotenv from 'dotenv';
import { resolve } from 'node:path';
import { Ledger } from './ledger.js';
dotenv.config({ path: '.env.local' });
dotenv.config();
export const directLedger = new Ledger(resolve('.qa/spend.json'), 100);
// Official Standard pricing checked 2026-09-30. Reserve provider-counted input
// plus protocol margin at highest long-context rates and maximum output.
// https://developers.openai.com/api/docs/models/gpt-6-luna
/** Upper estimate of the input tokens the provider will count, from the request itself: ASCII text at 3 bytes a token
 * (Luna averages about 4 for English and JSON), every other character as one token (CJK and most symbols tokenize near
 * one per character), 3000 per image (our screenshots count 1,100–1,700). Used for the reservation while the provider's
 * count runs alongside the generation; an overestimate only reserves a little more for the seconds the call is in flight. */
export function estimateInputTokens(input: any[]): number {
  let tokens = 0;
  const text = (t: string) => {
    let ascii = 0,
      other = 0;
    for (const ch of t) {
      if (ch.charCodeAt(0) < 128) ascii++;
      else other++;
    }
    tokens += Math.ceil(ascii / 3) + other;
  };
  for (const m of input) {
    tokens += 8; // role and message framing
    if (typeof m.content === 'string') {
      text(m.content);
      continue;
    }
    for (const c of m.content ?? []) {
      if (c.type === 'input_text') text(String(c.text ?? ''));
      else if (c.type === 'input_image') tokens += 3000;
      else tokens += 256;
    }
  }
  return tokens;
}
export class DirectOpenAIModels {
  constructor(
    readonly runId: string,
    readonly cap = 1,
    readonly maxCalls = 80,
    readonly signal?: AbortSignal,
    readonly ledger = directLedger,
    readonly transport: typeof fetch = fetch,
  ) {}
  async completion(
    role: string,
    messages: any[],
    purpose: string,
    options: { maxTokens?: number; responseFormat?: unknown } = {},
  ) {
    if (role !== 'planner') throw Error('Isolated direct client permits Luna only');
    const key = process.env.OPENAI_API_KEY;
    if (!key?.trim()) throw Error('OPENAI_API_KEY missing');
    if (this.signal?.aborted) throw Error('Run timeout reached');
    const maxTokens = options.maxTokens ?? 1600;
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 8192)
      throw Error('Invalid output cap');
    const input = messages.map((m) => ({
      role: m.role,
      content:
        typeof m.content === 'string'
          ? m.content
          : m.content.map((c: any) =>
              c.type === 'text'
                ? { type: 'input_text', text: c.text }
                : c.type === 'image_url'
                  ? {
                      type: 'input_image',
                      image_url: c.image_url.url,
                      detail: c.image_url.detail ?? 'auto',
                    }
                  : (() => {
                      throw Error('Unsupported input type');
                    })(),
            ),
    }));
    const countBody = { model: 'gpt-6-luna', input };
    // The provider's token count (POST /responses/input_tokens) took ~0.6 s per call in series before every generation
    // (2026-11-04, ~13 s of a 21-call web run, no content). Now the reservation is made from a local upper estimate and
    // the count runs alongside the generation, still recorded on the response and used for the usage bound when it has
    // arrived (it is ready long before a 3–15 s generation). QA_COUNT_PREFLIGHT=serial restores the old order.
    const countRequest = () =>
      this.transport('https://api.openai.com/v1/responses/input_tokens', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify(countBody),
      }).then(async (r) => {
        const c = (await r.json()) as any;
        if (!r.ok || !Number.isInteger(c.input_tokens) || c.input_tokens < 0)
          throw Error('Provider token preflight failed');
        return c.input_tokens as number;
      });
    const serialCount = process.env.QA_COUNT_PREFLIGHT === 'serial';
    let counted: number | undefined, countError: string | undefined;
    const countPromise = serialCount
      ? undefined
      : countRequest().then(
          (n) => {
            counted = n;
            return n;
          },
          (e) => {
            countError = String(e);
            return undefined;
          },
        );
    if (serialCount) {
      try {
        counted = await countRequest();
      } catch {
        throw Error('Provider token preflight failed; no generation sent');
      }
    }
    const localEstimate = estimateInputTokens(input);
    const inputBound = (counted ?? localEstimate) + 1024; // protocol margin; no tools or additional context
    const tier = requestedTier(); // QA_SERVICE_TIER=fast: Fast mode, 2x the rates, so 2x the reservation
    const reserved =
      ((inputBound * 0.25) / 1e6 + (maxTokens * 0.75) / 1e6) *
        1.1 *
        (tier === 'fast' ? FAST_MULTIPLIER : 1) +
      0.001;
    const carry = this.ledger
      .read()
      .entries.filter((e) => e.state === 'unknown')
      .map((e) => e.id);
    const id = this.ledger.reserve(
      this.runId,
      'openai-direct/gpt-6-luna',
      purpose,
      reserved,
      this.cap,
      this.maxCalls,
      carry,
    );
    const began = Date.now();
    try {
      const response = await this.transport('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        signal: this.signal
          ? AbortSignal.any([this.signal, AbortSignal.timeout(60000)])
          : AbortSignal.timeout(60000),
        body: JSON.stringify({
          ...countBody,
          max_output_tokens: maxTokens,
          reasoning: { effort: 'low' },
          service_tier: tier,
          store: false,
          text: { format: options.responseFormat ?? { type: 'json_object' } },
        }),
      });
      const data = (await response.json()) as any;
      if (!response.ok) {
        this.ledger.update(id, {
          state: 'unknown',
          generationId: data.id,
          durationMs: Date.now() - began,
          note: `Direct OpenAI HTTP ${response.status}; no inferred zero charge`,
        });
        throw Error(`Direct OpenAI HTTP ${response.status}, code ${data.error?.code ?? 'unknown'}`);
      }
      const u = data.usage;
      if (u) {
        u.prompt_tokens = u.input_tokens;
        u.completion_tokens = u.output_tokens;
      }
      // The provider count, when it has arrived, is the bound the usage is checked against (as before); otherwise the
      // local estimate stands. Neither changes the reservation already made.
      if (countPromise && counted === undefined && countError === undefined)
        await Promise.race([countPromise, new Promise((r) => setTimeout(r, 1500))]);
      const usageBound = counted !== undefined ? counted + 1024 : inputBound;
      data.benchmarkPreflight = {
        inputTokens: counted ?? null,
        localEstimate,
        inputBound,
        usageBound,
        reservedUsd: reserved,
        count: serialCount
          ? 'serial'
          : counted !== undefined
            ? 'parallel'
            : 'unavailable' + (countError ? ': ' + countError.slice(0, 80) : ''),
      };
      data.choices = [{ message: { content: decisionText(data.output ?? []) } }];
      const reported = u?.cost;
      if (u?.input_tokens > usageBound || u?.output_tokens > maxTokens) {
        this.ledger.update(id, {
          state: 'unknown',
          generationId: data.id,
          note: 'Provider usage exceeded reserved token bound; inspect before continuing',
        });
        throw Error('Provider usage exceeded reserved token bound');
      }
      if (
        typeof reported === 'number' &&
        Number.isFinite(reported) &&
        reported >= 0 &&
        reported <= reserved
      ) {
        this.ledger.update(id, {
          state: 'settled',
          costUsd: reported,
          generationId: data.id,
          promptTokens: u.prompt_tokens,
          completionTokens: u.completion_tokens,
          durationMs: Date.now() - began,
          note: 'Direct OpenAI provider-reported cost',
        });
      } else if (reported === undefined) {
        let calculated;
        try {
          calculated = tokenCost(u, billedTier(data.service_tier, tier));
        } catch {}
        if (calculated && calculated.costUsd <= reserved) {
          data.benchmarkAccounting = calculated;
          this.ledger.update(id, {
            state: 'settled',
            costUsd: calculated.costUsd,
            generationId: data.id,
            promptTokens: calculated.input,
            completionTokens: calculated.output,
            durationMs: Date.now() - began,
            note: 'User-authorized token accounting 2026-10-01; ' + JSON.stringify(calculated),
          });
        } else {
          this.ledger.update(id, {
            state: 'unknown',
            generationId: data.id,
            note: 'Missing/invalid usage or calculated cost exceeded reservation; full reservation retained',
          });
          throw Error('Usage accounting unavailable or exceeded reservation');
        }
      } else {
        this.ledger.update(id, {
          state: 'unknown',
          ...(typeof reported === 'number' && Number.isFinite(reported) && reported >= 0
            ? { costUsd: reported }
            : {}),
          generationId: data.id,
          note: 'Invalid provider cost or charge exceeded reservation',
        });
        throw Error('Invalid provider cost or charge exceeded reservation');
      }
      return data;
    } catch (e) {
      if (this.ledger.read().entries.find((e) => e.id === id)?.state === 'pending')
        this.ledger.update(id, {
          state: 'unknown',
          durationMs: Date.now() - began,
          note: 'Direct OpenAI transport/parse failure; full reservation retained',
        });
      throw e;
    }
  }
}
