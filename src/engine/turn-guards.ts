/** Checks on a turn before its decision is carried out: a stalled run, invented requirement ids, a page still loading, a loop. */
import {
  type TurnContext,
  type Flow,
  type RunBasics,
  type ModelCalls,
  type SiteLog,
  type Services,
  type Observation,
  type Evidence,
  type Verdicts,
  type LoopState,
  type WarmReplay,
  type RunReport,
  type SurfaceAccess,
} from './context.js';
import { persist } from './audit.js';

export const STALL_DECISIONS = 40;

// Stall guard: progress = a new saved capture, a newly verified requirement or a replayed warm step. Passing runs
// went at most 27 decisions without one; a run with none in 40 is looping and is stopped, not left to burn calls.
export const stallGuard = (
  run: RunBasics & SiteLog & Services & Evidence & Verdicts & LoopState & WarmReplay,
): Flow => {
  const { captures, checks, warm, warmState, recentSiteError, siteErrors, siteErrorCount } = run;
  {
    const key =
      captures.length +
      '|' +
      [...checks.values()].filter((c) => c.status === 'verified').length +
      '|' +
      (warm ? warmState.cursor : 0) +
      '|' +
      run.services.exchanges.filter((x) => x.response.ok).length; // an answered service call is progressif(key!==lastProgressKey){lastProgressKey=key;progressDecision=decisionsCount;}
    if (run.decisionsCount - run.progressDecision >= STALL_DECISIONS) {
      run.category = recentSiteError(15) ? 'blocked_by_site' : 'stalled';
      run.error =
        (run.category === 'blocked_by_site' ? '[site-error] ' : '') +
        'No progress in ' +
        STALL_DECISIONS +
        ' controller decisions: no new evidence saved and no requirement newly verified' +
        (siteErrors.length
          ? ' (the site showed ' + siteErrorCount() + ' server error page(s))'
          : '');
      return 'break';
    }
  }
};

// Requirement ids must come from the checklist: an invented id (e.g. "dismiss-notice") is an invalid decision to redo,
// not an engine failure.
export const checkRequirementIds = async (
  run: RunBasics & ModelCalls & Observation & Evidence & Verdicts & LoopState,
  turn: TurnContext,
): Promise<Flow> => {
  const { contract, decisions } = run;
  const { parsed } = turn;
  {
    const known = new Set(contract.obligations.map((o) => o.id)),
      cited = new Set<string>();
    const walk = (x: any) => {
      if (!x || typeof x !== 'object') return;
      if (Array.isArray(x)) {
        x.forEach(walk);
        return;
      }
      if (Array.isArray(x.requirements)) x.requirements.forEach((r: any) => cited.add(String(r)));
      for (const v of Object.values(x)) if (v && typeof v === 'object') walk(v);
    };
    walk(parsed.data!.next);
    const unknown = [...cited].filter((r) => !known.has(r));
    if (unknown.length) {
      run.consecutiveInvalid++;
      run.feedback = {
        invalidDecision: ['Unknown requirement id(s): ' + unknown.join(', ')],
        instruction:
          'Cite only checklist ids (' +
          [...known].join(', ') +
          '). An incidental step (closing a notice, scrolling) cites the requirement it serves, or [] when it serves none.',
      };
      decisions.push({ observation: run.view.id, raw: turn.rawDecision, invalid: true });
      await persist(run);
      if (run.consecutiveInvalid >= 3)
        throw Error('Three consecutive invalid controller decisions');
      return 'continue';
    }
  }
};

export const loadingClaim = async (
  run: RunBasics & ModelCalls & Observation & Evidence & Verdicts & LoopState & SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  if (
    turn.decision.state.previousActionEffect === 'loading' &&
    turn.decision.next.type !== 'finish' &&
    turn.decision.next.type !== 'stop'
  ) {
    // The controller's "loading" is a claim; the engine's readiness probe is the evidence. A page that is
    // complete and quiet gets ONE courtesy wait, after which repeated "loading" reports no longer discard the
    // proposed operation (a benchmark run died here: six quiet observations each labelled loading).
    const settler = run.surface.readiness();
    await settler.before();
    const probe = await settler.settle().catch(() => undefined);
    const quiet =
      !!probe &&
      probe.quiet &&
      probe.readyState === 'complete' &&
      !probe.pendingRequests &&
      !probe.busyElements;
    if (!quiet || run.quietLoadingReports === 0) {
      if (!quiet) {
        run.loadingStreak++;
        if (run.loadingStreak > 6)
          throw Error('Page reported loading for more than six consecutive observations');
      }
      if (quiet) run.quietLoadingReports++;
      await run.surface.wait(1500);
      const settled = await settler.settle().catch(() => probe);
      run.feedback = {
        operation: 'loading-wait',
        waitedMs: 1500,
        readiness: settled,
        instruction: quiet
          ? 'The engine finds the page complete and quiet; this single wait was granted. If the next observation is unchanged, the page is NOT loading: act on it.'
          : 'The proposed operation was not executed. Reassess the fresh observation.',
      };
      ({ view: run.view, observation: run.observation } = await run.surface.observe());
      await persist(run);
      return 'continue';
    }
    run.quietLoadingReports++;
    run.loadingAssessment = {
      yourAssessment: 'loading',
      engineReadiness: probe,
      note: 'The page is complete and quiet, so your loading assessment was overridden and the proposed operation WAS executed. Judge the next observation on its content, not on a remembered loading state.',
    };
  } else {
    run.loadingStreak = 0;
    if (turn.decision.next.type !== 'find' && turn.decision.next.type !== 'screenshot')
      run.quietLoadingReports = 0;
  }
};

export const loopDetection = async (
  run: RunBasics & ModelCalls & Observation & Evidence & Verdicts & LoopState,
  turn: TurnContext,
): Promise<Flow> => {
  const { signatures, recoveries } = run;
  if (
    run.recoveryMode === false &&
    turn.decision.next.type === 'act' &&
    turn.decision.next.browser.type !== 'wait'
  ) {
    // Loop detection keys on WHAT is acted on, not on refs (refs are re-assigned every observation) or the
    // full URL (query strings carry state): same page path + same element identity + same action.
    // Exact repeats (3 of the last 4) or a cycle that keeps returning to the same element (4 of the last 12).
    const { ref: _ref, ...rest } = turn.decision.next.browser as any;
    const el = _ref ? run.fullIndex.find((e) => e.ref === _ref) : undefined;
    let path = run.view.url;
    try {
      const u = new URL(run.view.url);
      path = u.origin + u.pathname;
    } catch {}
    const sig =
      path +
      '|' +
      JSON.stringify(rest) +
      '|' +
      (el ? [el.tag, el.role ?? '', el.name, el.text.slice(0, 60)].join('|') : String(_ref ?? ''));
    signatures.push(sig);
    const exact = signatures.slice(-4).filter((x) => x === sig).length >= 3,
      cycle = signatures.slice(-12).filter((x) => x === sig).length >= 4;
    if (exact || cycle) {
      const recent = signatures.slice(-12);
      recoveries.push({
        at: new Date().toISOString(),
        observation: run.view.id,
        reason: exact
          ? 'Same action on the same element proposed three times'
          : 'Action cycle keeps returning to the same element',
        signature: sig,
        recent,
      });
      run.feedback = {
        loopDetected: sig,
        cycle:
          cycle && !exact
            ? recent.map((x) => x.split('|').slice(1).join('|').slice(0, 140))
            : undefined,
        instruction:
          'This action on this element was already attempted repeatedly without lasting progress' +
          (cycle && !exact ? ' (the recent actions form a cycle back to it)' : '') +
          '. Work out from your journal why the state does not stick, then choose a different route.',
      };
      run.recoveryMode = true;
      await persist(run);
      return 'continue';
    }
  }
};

// once every non-constraint item is verified, a further navigation is not QA work (a live run revisited the
// start page after the last checkpoint and tripped a "stop" constraint). Ask for finish twice, then let it through.
/** Every requirement that needs the browser is verified: refuse further navigation (twice) and ask for finish. */
export const refuseNavigationWhenDone = async (
  run: RunBasics & ModelCalls & Observation & Evidence & Verdicts & LoopState & RunReport,
  turn: TurnContext,
): Promise<Flow> => {
  if (!(
    turn.next.type === 'act' &&
    ['open', 'revisit', 'back', 'switch_tab'].includes((turn.next as any).browser?.type) &&
    run.finishExpected < 2 &&
    run.contract.obligations.filter((o) => o.kind !== 'constraint').length > 0 &&
    run.contract.obligations
      .filter((o) => o.kind !== 'constraint')
      .every((o) => run.isVerified(o.id))
  ))
    return;
  run.finishExpected++;
  run.feedback = {
    operation: 'finish-expected',
    refused: (turn.next as any).browser.type,
    instruction:
      'Every requirement that needs browser work is verified. Do not navigate further: return finish so the independent verifier can conclude the run (a further page change could violate a stop or no-side-effects constraint).',
  };
  await persist(run);
  return 'continue';
};
