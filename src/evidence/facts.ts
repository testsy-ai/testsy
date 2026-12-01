/** Facts derived from captured bytes (catalogue references and the like), never from model output. */
import { createHash } from 'node:crypto';
import type { Evidence, FactRef, Contract } from '../protocol/contract.js';

export interface CapturedFact {
  id: string;
  event: number;
  pointer: string;
  quote: string | null;
  value: string | number | boolean;
  context: string;
  url: string;
  requirementIds: string[];
}
const escape = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');
const legacyIdFor = (event: number, pointer: string, quote: string | null) =>
  '#' +
  event +
  '-' +
  createHash('sha256')
    .update(JSON.stringify([pointer, quote]))
    .digest('hex')
    .slice(0, 16);
const words = (s: string) =>
  new Set(
    s
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .match(/[\p{L}\p{N}_-]{2,}/gu)
      ?.filter(
        (w) =>
          ![
            'the',
            'and',
            'with',
            'from',
            'that',
            'then',
            'verify',
            'check',
            'same',
            'after',
            'before',
            'this',
            'into',
            'through',
            'should',
            'must',
            'page',
            'website',
            'recorded',
          ].includes(w),
      ) ?? [],
  );

/** Catalogue references are derived from captured bytes, never model-generated values. */
export function capturedFacts(events: Evidence[]): CapturedFact[] {
  const facts: CapturedFact[] = [];
  for (const e of events) {
    if (!e.data) continue;
    const requirementIds = Array.isArray(e.data.checkpoint?.requirementIds)
      ? e.data.checkpoint.requirementIds
      : [];
    let sequence = 0;
    const seenFields = new Set<string>();
    const add = (
      pointer: string,
      quote: string | null,
      value: string | number | boolean,
      context: string,
    ) => {
      const key = JSON.stringify([pointer, quote]);
      if (seenFields.has(key)) return;
      seenFields.add(key);
      facts.push({
        id: '#e' + e.id + 'f' + sequence++,
        event: e.id,
        pointer,
        quote,
        value,
        context: context.slice(0, 450),
        url: e.data.url ?? e.url ?? '',
        requirementIds,
      });
    };
    const visit = (value: any, pointer: string, context: string, depth: number) => {
      if (depth > 8 || value === null || value === undefined) return;
      if (['string', 'number', 'boolean'].includes(typeof value)) {
        if (typeof value === 'string' && value.length > 1800) {
          // Exact lines retain original field/substring provenance. No paraphrasing.
          for (const line of value
            .split('\n')
            .map((s: string) => s.trim())
            .filter((s: string) => s.length > 1 && s.length <= 1800))
            add(pointer, line, line, context);
        } else if (value !== '') add(pointer, null, value, context);
        return;
      }
      if (typeof value !== 'object') return;
      const isElement = /^\/(controls|links|probe|target)(\/|$)/.test(pointer);
      const label =
        !Array.isArray(value) && isElement
          ? [
              ...[
                'tag',
                'type',
                'label',
                'associatedLabel',
                'name',
                'id',
                'selector',
                'attribute',
                'text',
              ].map((k) => (typeof value[k] === 'string' ? value[k].slice(0, 180) : '')),
              context.slice(0, 100),
            ]
              .filter(Boolean)
              .join(' ')
          : context;
      for (const [k, v] of Object.entries(value)) {
        if (['checkpoint', 'metadata'].includes(k) || (pointer === '/probe' && k !== 'value'))
          continue;
        visit(v, pointer + '/' + escape(k), label, depth + 1);
      }
    };
    visit(e.data, '', JSON.stringify(e.label).slice(0, 400), 0);
    const after = Object.keys((e.label as any)?.after ?? {})[0];
    if (
      [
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
      ].includes(after) &&
      e.result?.extracted_content
    )
      visit(
        e.result.extracted_content,
        '/result/extracted_content',
        'Executed native action result; corroboration only, never comparison evidence',
        0,
      );
    if ((e as any).target)
      visit((e as any).target, '/target', 'Actual interacted element attributes', 0);
  }
  return [...new Map(facts.map((f) => [f.id, f])).values()];
}

export function resolveFactRef(ref: FactRef, events: Evidence[]): FactRef {
  if (!ref.pointer.startsWith('#'))
    return { ...ref, pointer: ref.pointer.replace(/^\/data(?=\/)/, '') };
  const encoded =
    ref.pointer.match(/^#e(\d+)f\d+$/)?.[1] ?? ref.pointer.match(/^#(\d+)-[a-f0-9]{16}$/)?.[1];
  const f =
    encoded === undefined
      ? undefined
      : capturedFacts(events.filter((e) => e.id === Number(encoded))).find(
          (f) => f.id === ref.pointer || legacyIdFor(f.event, f.pointer, f.quote) === ref.pointer,
        );
  if (!f) throw Error('Unknown captured fact ID for this event');
  if (f.quote !== null && ref.quote !== null && ref.quote !== f.quote)
    throw Error('Cannot alter a captured text-fragment fact');
  return { event: f.event, pointer: f.pointer, quote: f.quote ?? ref.quote };
}

/** Retrieval spans ALL events, including intermediate states omitted from compact snapshots. */
export function retrieveFacts(
  events: Evidence[],
  contract: Contract,
  feedback: any[] = [],
  limit = 12,
) {
  const all = capturedFacts(events).map((f) => ({
    f,
    terms: words(f.context + ' ' + f.pointer + ' ' + String(f.value)),
  }));
  const keyFor = (f: CapturedFact) =>
    JSON.stringify([
      f.url,
      f.pointer,
      f.value,
      /^\/(controls|links)\//.test(f.pointer) ? f.context : null,
    ]);
  const repeats = new Map<string, CapturedFact[]>();
  for (const { f } of all) {
    if (
      !['/title', '/text', '/url'].includes(f.pointer) &&
      !/^\/(controls|links)\//.test(f.pointer)
    )
      continue;
    const key = keyFor(f);
    const list = repeats.get(key) ?? [];
    list.push(f);
    repeats.set(key, list);
  }
  return contract.obligations.map((o) => {
    const issue = feedback.find((c) => c.id === o.id);
    const quotes = [...(issue?.evidence ?? []), issue?.comparison?.left, issue?.comparison?.right]
      .filter(Boolean)
      .map((r: any) => r.quote)
      .filter((q: any) => typeof q === 'string' && q.trim());
    const terms = words(
      o.requirement + ' ' + (o.expected ?? '') + ' ' + (issue ? JSON.stringify(issue) : ''),
    );
    const ranked = all
      .map(({ f, terms: fieldWords }) => {
        let score = 0;
        for (const w of terms) if (fieldWords.has(w)) score++;
        if (f.requirementIds.includes(o.id)) score += 8;
        for (const q of quotes) {
          if (String(f.value).includes(q)) score += 8;
          if (String(f.value) === q) score += 4;
        }
        if (/\/(value|selectedLabel|checked|pressed)$/.test(f.pointer)) score += 0.4;
        if (o.expected !== null && String(f.value).toLowerCase() === o.expected.toLowerCase())
          score += 3;
        // Precise field values are preferable to incidental body prose, without hiding negative evidence.
        if (!['/text', '/title'].includes(f.pointer)) score += 0.2;
        return { f, score };
      })
      .filter((r) => r.score > 0.2)
      .sort((a, b) => b.score - a.score || a.f.event - b.f.event);
    const seen = new Set<string>(),
      selected: CapturedFact[] = [];
    for (const { f } of ranked) {
      const key = keyFor(f);
      if (seen.has(key)) continue;
      seen.add(key);
      selected.push(f);
      if (selected.length === limit) break;
    }
    // State values can vary over time. Present matching choices, not a value chosen for passing.
    return {
      obligationId: o.id,
      requirement: o.requirement,
      facts: selected.map((f) => ({
        id: f.id,
        event: f.event,
        value: f.value,
        context: f.context,
        url: f.url,
        sourcePointer: f.pointer,
        alsoObservedAt: (repeats.get(keyFor(f)) ?? [])
          .filter((other) => other.id !== f.id)
          .slice(-3)
          .map((other) => ({ id: other.id, event: other.event })),
      })),
      notice:
        'Candidates, not proof of relevance. Compare scope, action order and observed entity. alsoObservedAt lists actual fresh captures of the identical field value (control/link context must also match); choose the event matching the required phase. Additional facts remain in full captured history.',
    };
  });
}

/** Repair is restricted to missing/invalid checks; successful checks and mismatches are immutable here. */
export function mergeEvidenceRepair(original: any, repaired: any, missingIds: Set<string>) {
  const repairs = new Map<string, any>();
  for (const c of repaired.checks) {
    if (repairs.has(c.id)) throw Error('Duplicate repair check');
    repairs.set(c.id, c);
  }
  return {
    ...original,
    coverageComplete: original.coverageComplete && repaired.coverageComplete,
    omissions: [...new Set([...original.omissions, ...repaired.omissions])],
    checks: [
      ...original.checks.map((c: any) => (missingIds.has(c.id) ? (repairs.get(c.id) ?? c) : c)),
      ...[...repairs.values()].filter(
        (c) => missingIds.has(c.id) && !original.checks.some((old: any) => old.id === c.id),
      ),
    ],
  };
}
