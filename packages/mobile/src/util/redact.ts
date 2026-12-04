// Secret redaction for everything the mobile engine writes or sends, shared with V11 web (src/common/redact.ts): the OpenAI
// key, bearer tokens and every test-credential value registered for this run are scrubbed. Same module instance as the
// V11 model client loads, so a secret registered here is also scrubbed from model receipts.
import { appendFileSync, writeFileSync } from 'node:fs';
import { hasRegisteredSecrets, openAIRedact, registerSecret } from '../kit.js';

export { hasRegisteredSecrets, openAIRedact as redact, registerSecret };
/** JSON (or text) written to a run file, redacted, owner-only. */
export function writeSafe(file: string, value: unknown, pretty = true): void {
  const text =
    typeof value === 'string' ? value : JSON.stringify(value, null, pretty ? 1 : undefined);
  writeFileSync(file, openAIRedact(text), { mode: 0o600 });
}
export function appendSafe(file: string, text: string): void {
  appendFileSync(file, openAIRedact(text), { mode: 0o600 });
}
/** A value as the model may see it: secrets replaced (structure kept). */
export function redactDeep<T>(value: T): T {
  return hasRegisteredSecrets() ? (JSON.parse(openAIRedact(JSON.stringify(value))) as T) : value;
}

/** What the model is told when its input holds a hidden password: without it "[SECRET]" is an unknown word, and a check
 * that a field shows the stored password cannot be judged (j_mwcqc0j4ff1e3e88e0: "the evidence does not independently
 * state the password", although the field read exactly the stored value). */
export function secretNote(accounts: string[]): string {
  const whose =
    accounts.length === 1
      ? `the sign-in account "${accounts[0]}"`
      : `one of this run's sign-in accounts (${accounts.map((a) => `"${a}"`).join(', ')})`;
  return `Text reading [SECRET] is the stored password of ${whose}: the engine replaces exactly those characters, wherever they appear, so the password is never shown to you. A field whose whole text is [SECRET] therefore holds that stored password, character for character, with nothing added or missing: this is first-hand evidence that the field matches the stored password, and its value is captured as [SECRET]. Text around the mark ("[SECRET]1", "x[SECRET]") is extra characters in the field. Screenshots are not marked: where a screenshot shows that field's characters in the clear, they are the same characters this text shows as [SECRET] - the readable text and the mark are one value, never two to compare - and they are never written into an answer.`;
}
/** A model input, redacted; when a password was hidden in it, with the note that says what the mark means. */
export function forModel<T>(input: T, accounts: string[]): T {
  if (!hasRegisteredSecrets()) return input;
  const text = openAIRedact(JSON.stringify(input)),
    out = JSON.parse(text) as T;
  if (
    !accounts.length ||
    !text.includes('[SECRET]') ||
    out === null ||
    typeof out !== 'object' ||
    Array.isArray(out)
  )
    return out;
  return { ...out, hiddenPassword: secretNote(accounts) };
}
