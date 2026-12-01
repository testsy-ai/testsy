/** Secret redaction for everything V11 writes (provider receipts, model inputs/outputs, warm locks, logs). Same rule
 * as openai-model.ts's openAIRedact, owned by V11 so the engine does not load the OpenRouter-era model stack
 * (openai-model → v5-budget-policy → model → config, which read repository config files at import). */
/** Test credentials loaded for this run (src/services/credentials.ts): every value is scrubbed from everything written or sent. */
const extraSecrets = new Set<string>();
// Also the JSON-escaped spelling: most output is redacted after JSON.stringify, where " \ and control characters in a
// password are escaped and the raw value would no longer match.
export function registerSecret(s: string | null | undefined) {
  if (typeof s !== 'string' || s.length < 4) return;
  extraSecrets.add(s);
  const j = JSON.stringify(s).slice(1, -1);
  if (j !== s) extraSecrets.add(j);
}
export const hasRegisteredSecrets = () => extraSecrets.size > 0;
export function openAIRedact(text: string) {
  for (const key of [process.env.OPENAI_API_KEY, process.env.OPEN_ROUTER_API_KEY])
    if (key) text = text.split(key).join('[REDACTED]');
  for (const s of extraSecrets) text = text.split(s).join('[SECRET]');
  return text.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
}
