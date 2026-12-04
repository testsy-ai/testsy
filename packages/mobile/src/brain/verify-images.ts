/** The screenshots a verify call sends. Each assigned id gets its own evidence, newest first: the screenshots of the
 *  captures bound to it, then for each done action tagged with it the screen after and the screen before (a form's
 *  values show on the screen where it was submitted, not after). Images go one at a time to the id with the fewest of
 *  its own already chosen, so the earliest obligation of a ten-id final check is not crowded out by the latest ones
 *  (bench gate-1028b-again: the newest-first 12 left out the prefilled New Event sheet, and add_event was judged
 *  undone and re-added as a duplicate). The cap grows with the number of ids: two each and the current screen, between
 *  `base` and twice `base`. What is left of the cap goes to the remaining captures and tagged after-shots, newest first. */
export function pickVerifyImages(o: {
  ids: string[];
  current: string;
  base: number;
  captures: Array<{ observation: string; requirementIds: string[] }>;
  steps: Array<{ id: string; tree?: string; after: boolean; requirements: string[] }>;
}): string[] {
  const cap = Math.min(2 * o.base, Math.max(o.base, 2 * o.ids.length + 2));
  const own = new Map(
    o.ids.map((id) => [
      id,
      [
        ...o.captures
          .filter((c) => c.requirementIds.includes(id))
          .map((c) => c.observation)
          .reverse(),
        ...o.steps
          .filter((st) => st.requirements.includes(id))
          .reverse()
          .flatMap((st) => [
            ...(st.after ? [`${st.id}-after`] : []),
            ...(st.tree ? [st.tree] : []),
          ]),
      ],
    ]),
  );
  const out = [o.current];
  while (out.length < cap) {
    let best: { n: number; next: string } | undefined;
    for (const id of o.ids) {
      const list = own.get(id)!;
      const next = list.find((x) => !out.includes(x));
      if (!next) continue;
      const n = list.filter((x) => out.includes(x)).length;
      if (!best || n < best.n) best = { n, next };
    }
    if (!best) break;
    out.push(best.next);
  }
  const rest = [
    ...o.steps
      .filter((st) => st.after && st.requirements.some((r) => o.ids.includes(r)))
      .map((st) => `${st.id}-after`)
      .reverse(),
    ...o.captures.map((c) => c.observation).reverse(),
  ];
  for (const x of rest) {
    if (out.length >= cap) break;
    if (!out.includes(x)) out.push(x);
  }
  return out;
}
