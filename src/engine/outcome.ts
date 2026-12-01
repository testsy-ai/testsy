/** What the site itself did to the outcome: its own error message where the answer should be, and page errors that broke a step. */
import {
  type RunBasics,
  type SiteLog,
  type Services,
  type Evidence,
  type Verdicts,
  type RunReport,
} from './context.js';
import { pageErrorVerdict } from '../evidence/page-errors.js';

/** A verifier reason saying the page showed the site's own failure message where the requested information belongs. */
export const SITE_ERROR_SHOWN =
  /(can['’]?t|cannot|could ?not|couldn['’]?t|unable to|failed to) (load|retrieve|display|fetch|get|find) (this|the|that|your|any)? ?(information|data|details|availability|results?|content|page)|something went wrong|(try|check) (again|back) later|temporarily unavailable|service (is )?unavailable|server error|\b50[0234]\b/i;

// The verifier found the page showing the site's own error message where the requested information should be (e.g.
// "Sorry, we can't load this information right now"): the site failed, so the run is blocked by the site, not inconclusive.
export const siteFailureOutcome = (run: Services & Verdicts) => {
  if (
    !run.passed &&
    (run.category === 'evidence_failure' || run.category === 'stalled') &&
    run.contract
  ) {
    const open = run.contract.obligations
      .map((o) => run.checks.get(o.id))
      .filter((c) => !c || c.status !== 'verified');
    if (
      open.length &&
      open.every((c) => c && c.status === 'missing' && SITE_ERROR_SHOWN.test(c.reason ?? ''))
    ) {
      const svc = run.serviceErrors.at(-1);
      run.category = 'blocked_by_site';
      run.error =
        '[site-error] The site showed an error instead of the requested information' +
        (run.serviceErrors.length
          ? ' (its own requests failed ' +
            run.serviceErrors.length +
            ' time(s); latest: ' +
            (svc!.status || svc!.error) +
            ' at ' +
            svc!.url +
            ')'
          : '') +
        '. ' +
        String(open[0]!.reason).slice(0, 300);
    }
  }
};

// page errors (src/evidence/page-errors.ts): an own-code error that broke a step the test needed fails the run (any one with jsErrors 'fail').
export const pageErrorOutcome = (
  run: RunBasics & SiteLog & Services & Evidence & Verdicts & RunReport,
) => {
  const label = (id: string) => {
    const t = run.trace.find((x) => x.id === id);
    return String(t?.intent?.description ?? t?.caption ?? id).slice(0, 120);
  };
  const v =
    run.category === 'lock_stale'
      ? null
      : pageErrorVerdict(
          run.pageErrors,
          run.trace,
          {
            passed: run.passed,
            category: run.category,
            error: run.error ?? null,
            serverErrors: run.siteErrors.length + run.serviceErrors.length,
          },
          run.request.jsErrors,
          label,
        );
  if (v) {
    run.passed = false;
    run.category = 'assertion_failure';
    run.error = v.error;
    run.failingPageError = v.fail;
  }
};
