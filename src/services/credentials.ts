/** Test credentials (sign-in accounts a customer stores per project). The run request names them ({name, username, site});
 * the passwords reach the engine only here, from the job's doorway (container runs: QA_CREDENTIALS_URL with the job token)
 * or a local file (QA_CREDENTIALS_FILE, local runs). The controller sees names and usernames only and types a credential
 * with the fill_credential action; every password is registered for redaction, so it is scrubbed from model inputs,
 * stored files, receipts and logs even if a page echoes it back. */
import { readFile } from 'node:fs/promises';
import { registerSecret } from '../common/redact.js';

export type CredentialRef = { name: string; username: string; site?: string | null };
export type CredentialSecret = { name: string; username: string; password: string };

export async function loadCredentials(
  refs: CredentialRef[],
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, CredentialSecret>> {
  const out = new Map<string, CredentialSecret>();
  if (!refs.length) return out;
  let list: CredentialSecret[];
  if (env.QA_CREDENTIALS_FILE) list = JSON.parse(await readFile(env.QA_CREDENTIALS_FILE, 'utf8'));
  else if (env.QA_CREDENTIALS_URL) {
    const res = await fetchImpl(env.QA_CREDENTIALS_URL, {
      headers: { Authorization: `Bearer ${env.QA_LIVE_TOKEN ?? env.OPENAI_API_KEY ?? ''}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw Error(`Test credentials could not be loaded (HTTP ${res.status})`);
    list = ((await res.json()) as { credentials?: CredentialSecret[] }).credentials ?? [];
  } else throw Error('The test uses sign-in credentials but this runner has no credential source');
  for (const r of refs) {
    const s = list.find((c) => c.name === r.name);
    if (!s || typeof s.password !== 'string')
      throw Error(`Credential "${r.name}" is not available to this run (deleted or renamed?)`);
    registerSecret(s.password);
    out.set(r.name, { name: s.name, username: s.username, password: s.password });
  }
  return out;
}
