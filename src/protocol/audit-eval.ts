/** Deciding each check of a contract from the facts the run recorded, and keeping a mismatch's scope when an audit is repaired. */
import {
  type Contract,
  type Evidence,
  auditSchema,
  type FactRef,
  type Audit,
} from './contract-schema.js';
import { resolveFactRef } from '../evidence/facts.js';

export const canonicalPointer = (pointer: string) => pointer.replace(/^\/data(?=\/)/, '');

export function fact(ref: FactRef, events: Evidence[]) {
  ref = resolveFactRef(ref, events);
  const e = events.find((e) => e.id === ref.event);
  if (!e?.data) throw Error('Missing captured evidence');
  if (!ref.pointer.startsWith('/')) throw Error('Expected a JSON pointer into captured data');
  let value: any = e.data;
  if (ref.pointer.startsWith('/target/')) value = { target: (e as any).target };
  // Execution-result citations are allowed as corroboration for action/constraint checks.
  // Comparisons below remain limited to independently captured DOM/artifact values.
  if (ref.pointer.startsWith('/action/')) {
    const action = Object.keys((e.label as any)?.after ?? {})[0];
    if (
      !ref.pointer.startsWith('/action/after/') ||
      ![
        'click',
        'input',
        'navigate',
        'go_back',
        'select_dropdown',
        'upload_file',
        'scroll',
        'switch',
        'close',
        'send_keys',
      ].includes(action) ||
      !e.result ||
      e.result.error
    )
      throw Error('Action citation requires a completed recorded native action');
    value = { action: e.label };
  }
  if (ref.pointer.startsWith('/result/')) {
    const action = Object.keys((e.label as any)?.after ?? {})[0];
    if (
      ![
        'click',
        'input',
        'navigate',
        'go_back',
        'select_dropdown',
        'upload_file',
        'scroll',
        'switch',
        'close',
        'send_keys',
      ].includes(action)
    )
      throw Error('Not a recorded native action result');
    value = { result: e.result };
  }
  for (const encoded of ref.pointer.slice(1).split('/')) {
    const key = encoded.replace(/~1/g, '/').replace(/~0/g, '~');
    if (
      ['__proto__', 'constructor', 'prototype'].includes(key) ||
      value === null ||
      typeof value !== 'object' ||
      !Object.hasOwn(value, key)
    )
      throw Error('Invalid evidence pointer');
    value = value[key];
  }
  if (!['string', 'number', 'boolean'].includes(typeof value))
    throw Error('Evidence reference is not a scalar');
  if (ref.quote !== null) {
    if (typeof value !== 'string' || !ref.quote.trim())
      throw Error('Quote is absent from captured evidence');
    const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
    if (!value.includes(ref.quote) && !clean(value).includes(clean(ref.quote)))
      throw Error('Quote is absent from captured field: ' + JSON.stringify(value).slice(0, 180));
    value = clean(ref.quote);
  }
  return { value, event: e };
}

export const number = (v: unknown) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const s = String(v).trim();
  const candidates = s.match(/[-+]?(?:\d(?:[\d.,]*\d)?|\.\d+)/g);
  if (candidates?.length !== 1) throw Error('Expected one numeric value');
  const token = candidates[0];
  if (token.includes(',') && !/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(token))
    throw Error(
      'Ambiguous numeric punctuation; use a captured unambiguous numeric field rather than guessing locale',
    );
  const normalized = token.replace(/,/g, '').replace(/^([-+]?)\./, (_m, sign) => sign + '0.');
  if (!/^[-+]?\d+(\.\d+)?$/.test(normalized)) throw Error('Invalid numeric value');
  const n = Number(normalized);
  if (!Number.isFinite(n)) throw Error('Invalid number');
  return n;
};

export function evaluateAudit(contract: Contract, proposal: unknown, events: Evidence[]) {
  const audit = auditSchema.parse(proposal);
  const ids = contract.obligations.map((o) => o.id);
  const structural =
    audit.checks.length === ids.length &&
    new Set(audit.checks.map((c) => c.id)).size === ids.length &&
    audit.checks.every((c) => ids.includes(c.id));
  const checks = contract.obligations.map((o) => {
    const supplied = audit.checks.find((c) => c.id === o.id);
    // Normalize a redundant wrapper omission only when one actual fact and a frozen literal leave no choice.
    const inferred =
      !!supplied &&
      supplied.status === 'verified' &&
      o.kind === 'comparison' &&
      o.field !== 'predicate' &&
      o.expected !== null &&
      !supplied.comparison &&
      supplied.evidence.length === 1;
    const c = inferred
      ? { ...supplied!, comparison: { left: supplied!.evidence[0], right: null } }
      : supplied;
    let status = c?.status ?? 'missing',
      reason = c?.reason ?? 'Required check omitted',
      actual: unknown,
      expected: unknown;
    try {
      if (!c) throw Error(reason);
      if (c.status === 'verified' && !c.evidence.length && !c.comparison && o.kind !== 'constraint')
        throw Error('No cited fresh evidence');
      for (const r of c.evidence) fact(r, events);
      if (o.kind !== 'constraint' && o.field === 'predicate' && c.status !== 'missing') {
        if (c.comparison)
          throw Error(
            'Semantic predicates require contextual interpretation, not a fabricated scalar',
          );
        if (!c.evidence.length)
          throw Error('Semantic predicate needs captured supporting or contradicting evidence');
        if (o.crossPage && new Set(c.evidence.map((r) => resolveFactRef(r, events).event)).size < 2)
          throw Error(
            'Cross-context predicate needs both fresh source and destination observations',
          );
        for (const ref of c.evidence) {
          const r = resolveFactRef(ref, events);
          if (/^\/(action|result|checkpoint)\//.test(r.pointer))
            throw Error('A semantic predicate requires captured state, not an agent claim');
        }
      }
      if (o.kind === 'comparison' && o.field !== 'predicate' && c.status !== 'missing') {
        if (!c.comparison) throw Error('Required deterministic comparison omitted');
        if (
          [c.comparison.left, c.comparison.right].some(
            (r) => r && /^\/(result|action)\//.test(canonicalPointer(r.pointer)),
          )
        )
          throw Error('Model/tool prose is not comparison evidence');
        const leftRef = resolveFactRef(c.comparison.left, events);
        const rightRef = c.comparison.right ? resolveFactRef(c.comparison.right, events) : null;
        if (
          [leftRef, ...(rightRef ? [rightRef] : [])].some((r) =>
            /^\/(result|action)\//.test(r.pointer),
          )
        )
          throw Error(
            'Native result prose can corroborate actions but cannot supply comparison values',
          );
        if (
          [leftRef, ...(rightRef ? [rightRef] : [])].some((r) =>
            /^\/probe\/(?!value$)|^\/checkpoint\//.test(r.pointer),
          )
        )
          throw Error(
            'Requested states and checkpoint annotations are not observed comparison values',
          );
        const left = fact(leftRef, events);
        actual = left.value;
        const right =
          o.expected === null && c.comparison.right ? fact(c.comparison.right, events) : null;
        if (o.expected === null && !right) throw Error('Missing source observation');
        if (right && right.event.id >= left.event.id)
          throw Error('Expected source must precede actual observation');
        if (o.field === 'identity') {
          for (const r of [leftRef, ...(o.expected === null && rightRef ? [rightRef] : [])])
            if (
              r.quote !== null ||
              !(
                /^\/(?:url|canonical|links\/\d+\/href|signals\/options\/\d+\/href|target\/\d+\/attributes\/href)$/.test(
                  canonicalPointer(r.pointer),
                ) ||
                (canonicalPointer(r.pointer) === '/probe/value' &&
                  fact(r, events).event.data.probe?.attribute === 'href')
              )
            )
              throw Error('Identity needs complete captured URLs, not labels/substrings');
        }
        if (o.field === 'state' && /\/(url|href|canonical)$/.test(leftRef.pointer))
          throw Error(
            'A semantic UI choice needs its observed control/text value, not a URL or URL substring; retrieve the actual field.',
          );
        if (o.field === 'identity') actual = new URL(String(actual), left.event.data.url).href;
        expected = o.expected ?? right!.value;
        const isUrl = (v: unknown) =>
          typeof v === 'string' && /^(?:[a-z][a-z0-9+.-]*:\/\/|blob:|data:)/i.test(v);
        if (
          ((o.field === 'text' && o.expected === null) || o.field === 'state') &&
          isUrl(actual) !== isUrl(expected)
        )
          throw Error(
            'Incompatible field representations: a complete URL is not a displayed name. Retrieve the requested field or its explicitly requested component.',
          );
        if (o.field === 'identity')
          expected = new URL(String(expected), right?.event.data.url ?? left.event.data.url).href;
        let a: any = actual,
          b: any = expected;
        if (o.field === 'boolean') {
          const parse = (v: unknown) => {
            if (v === true || v === 'true') return true;
            if (v === false || v === 'false') return false;
            throw Error('Expected an actual boolean field, not a validity/status label');
          };
          a = parse(a);
          b = parse(b);
        } else if (o.field === 'number') {
          a = number(a);
          b = number(b) * o.multiplier;
        } else {
          a = String(a).replace(/\s+/g, ' ').trim();
          b = String(b).replace(/\s+/g, ' ').trim();
          if (o.field === 'state') {
            a = a.toLowerCase();
            b = b.toLowerCase();
          }
        }
        if (['gt', 'gte', 'lt', 'lte'].includes(o.operator) && o.field !== 'number')
          throw Error('Numeric operator requires numeric field');
        const passed =
          o.operator === 'equals'
            ? a === b
            : o.operator === 'not_equals'
              ? a !== b
              : o.operator === 'contains'
                ? a.includes(b)
                : o.operator === 'not_contains'
                  ? !a.includes(b)
                  : o.operator === 'gt'
                    ? a > b
                    : o.operator === 'gte'
                      ? a >= b
                      : o.operator === 'lt'
                        ? a < b
                        : a <= b;
        status = passed ? 'verified' : 'mismatch';
        reason = passed
          ? 'Fresh captured values match the frozen comparison'
          : `Expected ${String(b)}, observed ${String(a)}`;
      }
    } catch (e) {
      status = 'missing';
      reason = String(e);
    }
    return {
      id: o.id,
      requirement: o.requirement,
      kind: o.kind,
      status,
      reason,
      actual,
      expected,
      inferredComparison: inferred,
      evidence: [
        ...(c?.evidence ?? []),
        ...(c?.comparison
          ? [
              c.comparison.left,
              ...(o.expected === null && c.comparison.right ? [c.comparison.right] : []),
            ]
          : []),
      ].map((r) => {
        try {
          return resolveFactRef(r, events);
        } catch {
          return r;
        }
      }),
    };
  });
  const passed =
    structural &&
    audit.coverageComplete &&
    audit.omissions.length === 0 &&
    checks.every((c) => c.status === 'verified');
  // A semantic auditor mismatch alone is not automatically a proven application defect.
  const deterministicMismatch = checks.some(
    (c) =>
      c.status === 'mismatch' &&
      c.kind === 'comparison' &&
      contract.obligations.find((o) => o.id === c.id)?.field !== 'predicate',
  );
  return {
    passed,
    category: passed
      ? 'verified'
      : deterministicMismatch
        ? 'assertion_mismatch'
        : 'execution_failure',
    checks,
    coverageComplete: structural && audit.coverageComplete,
    omissions: [
      ...audit.omissions,
      ...(!structural ? ['Missing, extra or duplicate obligation results'] : []),
    ],
  };
}

/** Permit semantic text-field refinement only inside the originally quoted field. */
export function preserveMismatchScopes(
  contract: Contract,
  original: Audit,
  repaired: Audit,
  events: Evidence[],
  allowFormattingCaseDifference = false,
): Audit {
  const before = evaluateAudit(contract, original, events);
  const comparisons = new Map(contract.obligations.map((o) => [o.id, o]));
  const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
  return {
    ...repaired,
    checks: repaired.checks.map((next) => {
      const prior = original.checks.find((c) => c.id === next.id),
        obligation = comparisons.get(next.id);
      if (before.checks.find((c) => c.id === next.id)?.status !== 'mismatch') return next;
      if (
        !prior?.comparison ||
        !next.comparison ||
        obligation?.field !== 'text' ||
        obligation.expected !== null
      )
        return prior ?? next;
      if (/\b(exact(?:ly)?|verbatim|full|entire)\b/i.test(obligation.requirement)) return prior;
      const oldValues: string[] = [],
        newValues: string[] = [];
      for (const side of ['left', 'right'] as const) {
        const a = prior.comparison[side],
          b = next.comparison[side];
        if (!a || !b) return prior;
        let oldRef: FactRef, newRef: FactRef;
        try {
          oldRef = resolveFactRef(a, events);
          newRef = resolveFactRef(b, events);
        } catch {
          return prior;
        }
        const targetLabel = (p: string) =>
          p.match(/^\/target\/(\d+)\/(?:text|attributes\/(?:aria-label|title))$/)?.[1];
        const sameTarget =
          targetLabel(oldRef.pointer) !== undefined &&
          targetLabel(oldRef.pointer) === targetLabel(newRef.pointer);
        if (oldRef.event !== newRef.event || (oldRef.pointer !== newRef.pointer && !sameTarget))
          return prior;
        let oldValue: string, newValue: string;
        try {
          oldValue = clean(String(fact(a, events).value));
          newValue = clean(String(fact(b, events).value));
        } catch {
          return prior;
        }
        if (!newValue || !oldValue.includes(newValue)) return prior;
        oldValues.push(oldValue);
        newValues.push(newValue);
      }
      // Both sides cannot be reduced to an arbitrary shared word. Permit layout-only
      // token differences or refinement to a complete value already present on one side.
      // Case-fold only the layout eligibility guard, never the extracted comparison.
      const tokens = (s: string) => {
        const value = (s.match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');
        return allowFormattingCaseDifference ? value.toLowerCase() : value;
      };
      if (
        tokens(oldValues[0]) !== tokens(oldValues[1]) &&
        !oldValues.some((v, i) => v === newValues[i])
      )
        return prior;
      return next;
    }),
  };
}
