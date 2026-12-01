/** Finding a locked element again on the live page from its saved signature. */
import { type ObservedElement, structureKey, anchorKey } from '../data/observation.js';
import { type StepSignature } from './schema.js';
import { norm } from './drift.js';

export const digitless = (s: string) => norm(s).replace(/\d[\d,.]*/g, '#');

export /** Run-generated identifiers (table_TItJ5ckvpuw-8dRe6-9Ag, item-3f9a1c2e77) differ on every visit: replace each token
 * of 10+ id characters that mixes letters with digits or with both cases by '*'. Text without such a token is unchanged. */
const GEN_TOKEN = /[A-Za-z0-9_-]{12,}/g;

export const randomPart = (t: string) => {
  const m = /^([a-z]{2,}[_-])(.+)$/.exec(t);
  const rest = m ? m[2] : t;
  return rest.length >= 12 && /\d/.test(rest) && /[a-z]/.test(rest) && /[A-Z]/.test(rest)
    ? { head: m ? m[1] : '' }
    : null;
};

export const genericIds = (s: string) =>
  String(s ?? '')
    .replace(GEN_TOKEN, (t) => {
      const r = randomPart(t);
      return r ? r.head + '*' : t;
    })
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

export type Resolution =
  | { status: 'unique'; element: ObservedElement; score: number; basis: string }
  | { status: 'ambiguous'; candidates: ObservedElement[]; basis: string }
  | { status: 'missing'; basis: string; near?: ObservedElement[] }
  | { status: 'blocked'; element: ObservedElement; basis: string };

/** Deterministic matching against the current full element index. identity:
 * same role plus name/text/href/testid/id agreement. position: same structure
 * and ordinal, text ignored. Never clicks an occluded or invisible element. */
export function resolveSignature(
  index: ObservedElement[],
  target: StepSignature,
  requested: 'identity' | 'position' | 'choice' | 'not-applicable',
): Resolution {
  // Regular warm replays a choice like a position pick; only the guided policy re-decides it.
  const selection = requested === 'choice' ? 'position' : requested;
  const roleOk = (e: ObservedElement) => e.tag === target.tag || (e.role && e.role === target.role);
  let twin: boolean | undefined;
  const twinInGroup = () =>
    (twin ??= index.some(
      (x) =>
        roleOk(x) &&
        x.group === (target.anchor?.key.split('|')[2] ?? '') &&
        ((!!target.text && norm(x.text) === norm(target.text)) ||
          (!!target.name && norm(x.name) === norm(target.name))),
    ));
  // An unlabelled control (hidden file input, icon-only button) that is the only element of its exact structure on the
  // page is that control: nothing else could be meant.
  const unlabelled = !target.name && !target.text && !target.href;
  const sameStructure =
    unlabelled && selection !== 'position'
      ? index.filter((x) => structureKey(x) === target.structureKey).length
      : 0;
  const scored = index.filter(roleOk).map((e) => {
    let score = 0;
    const why: string[] = [];
    if (sameStructure === 1 && structureKey(e) === target.structureKey) {
      score += 3;
      why.push('unique-structure');
    }
    const sig = e.sig ?? {};
    if (target.sig.testid && sig.testid === target.sig.testid) {
      score += 4;
      why.push('testid');
    }
    if (target.sig.id && sig.id === target.sig.id) {
      score += 4;
      why.push('id');
    }
    if (target.sig.attrName && sig.attrName === target.sig.attrName) {
      score += 2;
      why.push('name-attr');
    }
    const classOverlap = (target.sig.classes ?? []).filter((c) =>
      (sig.classes ?? []).includes(c),
    ).length;
    if (classOverlap) {
      score += Math.min(2, classOverlap);
      why.push('classes');
    }
    if (target.landmark && e.landmark === target.landmark) {
      score += 1;
      why.push('landmark');
    }
    if (e.tag === target.tag && e.role === target.role) {
      score += 1;
    }
    // Class-free anchor: same tag/role in the same labelled group/landmark, at the same position (generated class names
    // change between visits; a label-less stepper button is identified by "2nd button of the Children group").
    if (target.anchor && anchorKey(e) === target.anchor.key) {
      score += 2;
      why.push('anchor');
      if (e.anchorIndex === target.anchor.index) {
        score += 2;
        why.push('anchor-index');
      }
    }
    // A candidate inside a DIFFERENT labelled group is a different control even with identical text (the "+" of Rooms
    // is not the "+" of Children): penalise it so text alone cannot match; it can still be offered to the vision check.
    const tGroup = target.anchor?.key.split('|')[2] ?? '';
    // Only for exact-identity steps where the candidate carries the same label: group labels can contain live data
    // ("Results for desk"), so position picks are not penalised.
    // Applies to generic labels ("+", "Add", "OK") where the group is what identifies the control, or when the saved group
    // still holds a same-label twin. A specific label ("Free cancellation", "Search") in another section is usually the same
    // control listed twice or re-grouped; the replay checkpoint catches a wrong pick.
    const sameLabel = (x: ObservedElement) =>
      (!!target.text && norm(x.text) === norm(target.text)) ||
      (!!target.name && norm(x.name) === norm(target.name));
    const generic =
      digitless(target.text || target.name || '').replace(/[^\p{L}]/gu, '').length <= 4;
    let penalty = 0;
    if (
      selection === 'identity' &&
      tGroup &&
      e.group &&
      e.group !== tGroup &&
      sameLabel(e) &&
      (generic || twinInGroup())
    ) {
      penalty = 3;
      score -= 3;
      why.push('other-group');
    }
    if (selection !== 'position') {
      if (target.name && norm(e.name) === norm(target.name)) {
        score += 3;
        why.push('name');
      }
      if (target.text && norm(e.text) === norm(target.text)) {
        score += 3;
        why.push('text');
      }
      // Labels often embed live counts ("Very good: 8+ 938"): the same label with a different number is the same control.
      else if (
        target.text &&
        /\d/.test(target.text) &&
        digitless(e.text) === digitless(target.text) &&
        digitless(target.text).replace(/[#\s]/g, '').length >= 4
      ) {
        score += 3;
        why.push('text-digits');
      }
      // A run-generated name (a table or item the test itself created) is the same control when the rest of the label agrees.
      else if (
        target.generated &&
        target.text &&
        structureKey(e) === target.structureKey &&
        genericIds(e.text) === genericIds(target.text)
      ) {
        score += 3;
        why.push('text-generated');
      } else if (
        target.text &&
        target.text.length >= 6 &&
        (norm(e.text).includes(norm(target.text)) ||
          (norm(target.text).includes(norm(e.text)) && e.text.length >= 6))
      ) {
        score += 1;
        why.push('text-partial');
      }
      if (target.href && e.href) {
        try {
          if (new URL(e.href).pathname === new URL(target.href).pathname) {
            score += 3;
            why.push('href');
          }
        } catch {}
      }
    } else {
      if (structureKey(e) === target.structureKey) {
        score += 3;
        why.push('structure');
        if (e.ordinal === target.ordinal) {
          score += 3;
          why.push('ordinal');
        }
      }
    }
    return { e, score, why, raw: score + penalty };
  });
  const need = selection === 'position' ? 6 : 4,
    best0 = [...scored].sort((a, b) => b.score - a.score)[0];
  // Identity of a LABELLED element needs a content match (name/text/href/id/testid): position or anchor alone must never
  // stand in for a different named item. Unlabelled controls (icon buttons, steppers) may match on anchor.
  const labelled = !!(target.name || target.text || target.href);
  const contentHit = (why: string[]) =>
    why.some((w) =>
      [
        'name',
        'text',
        'text-digits',
        'text-generated',
        'text-partial',
        'href',
        'testid',
        'id',
      ].includes(w),
    );
  const scoredOk = scored
    .filter((c) => c.score >= need && !(selection === 'identity' && labelled && !contentHit(c.why)))
    .sort((a, b) => b.score - a.score);
  if (!scoredOk.length)
    return {
      status: 'missing',
      near: [...scored]
        .filter((c) => c.raw >= 2)
        .sort((a, b) => b.raw - a.raw)
        .slice(0, 3)
        .map((c) => c.e),
      basis: best0
        ? `No element scored ${need}+ (best: ${best0.e.tag} "${(best0.e.name || best0.e.text).slice(0, 60)}" scored ${best0.score}${best0.why.length ? ' via ' + best0.why.join(',') : ''})`
        : 'No rendered element with the saved tag or role',
    };
  const best = scoredOk[0],
    ties = scoredOk.filter((c) => c.score === best.score);
  if (ties.length > 1) {
    // Equal text/name is common (a sidebar link and a README link both saying "Documentation").
    // Break ties by the recorded landmark, then by structural ordinal; otherwise stay honest and report ambiguity.
    const byLandmark = target.landmark ? ties.filter((c) => c.e.landmark === target.landmark) : [];
    if (byLandmark.length === 1)
      return finish({ ...byLandmark[0], why: [...byLandmark[0].why, 'landmark-tiebreak'] });
    const pool = byLandmark.length > 1 ? byLandmark : ties;
    const byAnchor = target.anchor
      ? pool.filter(
          (c) => anchorKey(c.e) === target.anchor!.key && c.e.anchorIndex === target.anchor!.index,
        )
      : [];
    if (byAnchor.length === 1)
      return finish({ ...byAnchor[0], why: [...byAnchor[0].why, 'anchor-tiebreak'] });
    const byOrdinal = pool.filter(
      (c) => c.e.ordinal === target.ordinal && structureKey(c.e) === target.structureKey,
    );
    if (byOrdinal.length === 1)
      return finish({ ...byOrdinal[0], why: [...byOrdinal[0].why, 'ordinal-tiebreak'] });
    return {
      status: 'ambiguous',
      candidates: ties.slice(0, 6).map((c) => c.e),
      basis: 'Several elements match equally: ' + best.why.join(','),
    };
  }
  return finish(best);
  function finish(c: { e: ObservedElement; score: number; why: string[] }): Resolution {
    if (c.e.occluded)
      return {
        status: 'blocked',
        element: c.e,
        basis: 'Matched element is covered by another element (' + c.why.join(',') + ')',
      };
    return { status: 'unique', element: c.e, score: c.score, basis: c.why.join(',') };
  }
}
