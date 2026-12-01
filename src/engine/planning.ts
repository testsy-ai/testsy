/** The plan of a run: taken from the warm lock, or made by the planner and checked for coverage. */
import { acceptRequestContract, planWithCoverage } from '../protocol/planning.js';
import { fatal } from './warm-visual.js';
import {
  type RunBasics,
  type ModelCalls,
  type Evidence,
  type Verdicts,
  type RunReport,
} from './context.js';

export const preparePlan = async (
  run: RunBasics & ModelCalls & Evidence & Verdicts & RunReport,
) => {
  if (run.warm) {
    await run.save('warm-lock.json', run.warm);
    await run.save('coverage.json', { reused: 'warm lock contract' });
    run.planning = { source: 'warm-lock', coverage: null };
  } else {
    // An approved contract (the customer confirmed the checklist in the composer) or one an earlier run derived is used
    // as it is when it validates against the text this run received: no planning call, no re-interpretation. Otherwise
    // the engine plans from the text through the shared gate, and the report says why the supplied one was not used.
    const accepted = acceptRequestContract(run.request.contract, run.request.scenario);
    if (accepted && 'plan' in accepted) {
      run.plan = accepted.plan;
      run.planning = { source: accepted.source, coverage: null };
      await run.save('coverage.json', { reused: accepted.source + ' contract' });
    } else {
      if (accepted)
        run.recoveries.push({
          at: new Date().toISOString(),
          reason: 'contract-rejected',
          contractSource: accepted.rejected.source,
          error: accepted.rejected.reason,
        });
      const r = await planWithCoverage(run.ask, run.request.scenario, {
        fatal,
        onRecovery: (x) => run.recoveries.push(x),
        onCoverage: (c) => run.save('coverage.json', c),
      });
      run.plan = r.plan;
      run.planning = {
        source: 'planned',
        coverage: r.coverage,
        ...(accepted ? { rejected: accepted.rejected } : {}),
      };
    }
  }
};
