/** Runs with several actors: which actor has work. */
import { type ActorState, type Verdicts } from './context.js';

export const readyWork = (run: Verdicts, a: ActorState) =>
  run.contract.obligations.filter(
    (o) =>
      a.obligations.includes(o.id) &&
      o.kind !== 'constraint' &&
      !run.isVerified(o.id) &&
      [...o.dependsOn, ...(o.preconditions ?? [])].every(run.isVerified),
  );
