/** The check before a paid run that the cumulative budget, when one is kept, has room. */
import { directLedger } from './openai-client.js';
import type { Ledger } from './ledger.js';
/** Mirror the shared accounting guard before launching a paid benchmark browser. */
export function assertV9BudgetReady(ledger: Ledger = directLedger) {
  const data = ledger.read();
  // A single-flight ledger (the default) is blocked by any pending call; an opt-in concurrent ledger only when full.
  const pending = data.entries.filter((e) => e.state === 'pending');
  const blocked = [
    ...(pending.length >= ledger.maxInFlight ? pending : []),
    ...data.entries.filter(
      (e) =>
        e.state === 'unknown' && ((e.costUsd ?? 0) > e.reservedUsd || e.note?.includes('exceeded')),
    ),
  ];
  if (blocked.length)
    throw Error(
      'Paid benchmark blocked by unresolved provider accounting: ' +
        blocked.map((e) => e.id).join(', ') +
        '. Preserve records and reconcile provider usage before retrying.',
    );
  const exposure = data.entries.reduce(
    (n, e) => n + (e.state === 'settled' ? e.costUsd! : Math.max(e.reservedUsd, e.costUsd ?? 0)),
    0,
  );
  if (exposure >= Math.min(data.capUsd, ledger.capUsd))
    throw Error('Total experiment budget would be exceeded');
  return { exposureUsd: exposure, capUsd: Math.min(data.capUsd, ledger.capUsd) };
}
