/** Token prices of the default model, and which processing tier (Standard or Fast) a call is made and billed at. */
export const pricingSource = 'https://developers.openai.com/api/docs/models/gpt-6-luna';
/** The processing tier a call asks for. Fast mode (service_tier "fast", called "priority" before 2026-07-30) is the same
 * model served faster at 2x the Standard rates on gpt-6-luna: $0.20 input / $0.02 cached / $1.00 output per 1M, long
 * context $0.40 / $0.04 / $1.50 (https://openai.com/api-priority-processing/, checked 2026-11-11). The cache-write rate
 * at Fast is not published separately: 2x the Standard write rate is assumed.
 * Fast is the tier every Luna call uses (owner, 2026-11-11, after the benchmark in docs/luna-fast-mode-2026-11-11.md:
 * cold runs 16-28% shorter, same verdicts, a run still under 20% of what it brings in). QA_SERVICE_TIER=standard puts
 * a process back on Standard; unset or anything else is Fast. */
export type ServiceTier = 'default' | 'fast';
export const FAST_MULTIPLIER = 2;
/** A build can bake a default tier in (esbuild --define __QA_BUILD_SERVICE_TIER__) for runs where the environment
 * cannot be set. QA_SERVICE_TIER still wins. */
declare const __QA_BUILD_SERVICE_TIER__: string | undefined;
export const builtTier: string | undefined =
  typeof __QA_BUILD_SERVICE_TIER__ === 'string' ? __QA_BUILD_SERVICE_TIER__ : undefined;
export function requestedTier(env: NodeJS.ProcessEnv = process.env): ServiceTier {
  const t = (env.QA_SERVICE_TIER?.trim() || builtTier || '').toLowerCase();
  return t === 'fast' || t === 'priority' ? 'fast' : 'default';
}
/** The tier a call is billed at: the one the response reports (a Fast request the provider served at Standard is billed
 * Standard), else the one requested. */
export function billedTier(reported: unknown, requested: ServiceTier): ServiceTier {
  if (reported === 'fast' || reported === 'priority') return 'fast';
  if (reported === 'default') return 'default';
  return requested;
}
/** User-authorized usage accounting, global endpoint, no tools; Standard rates, times FAST_MULTIPLIER for a Fast call. */
export function tokenCost(u: any, tier: ServiceTier = 'default') {
  const input = u?.input_tokens ?? u?.prompt_tokens,
    output = u?.output_tokens ?? u?.completion_tokens;
  const detail = u?.input_tokens_details ?? u?.prompt_tokens_details ?? {};
  const cached = detail.cached_tokens ?? 0,
    write = detail.cache_write_tokens ?? (Number.isInteger(input) ? input - cached : undefined);
  if (
    ![input, output, cached, write].every((n) => Number.isInteger(n) && n >= 0) ||
    cached + write > input
  )
    throw Error('Invalid or missing token usage');
  const ordinary = input - cached - write,
    long = input > 272000;
  const costUsd =
    (((ordinary * 0.1 + cached * 0.01 + write * 0.125) * (long ? 2 : 1) +
      output * 0.5 * (long ? 1.5 : 1)) /
      1e6) *
    (tier === 'fast' ? FAST_MULTIPLIER : 1);
  return {
    costUsd,
    input,
    output,
    cached,
    write,
    ordinary,
    basis: 'provider-token-usage-times-published-prices',
    cacheWriteAssumed: detail.cache_write_tokens === undefined,
    pricingSource,
    pricingDate: '2026-10-01',
    ...(tier === 'fast' ? { serviceTier: 'fast', tierMultiplier: FAST_MULTIPLIER } : {}),
  };
}
