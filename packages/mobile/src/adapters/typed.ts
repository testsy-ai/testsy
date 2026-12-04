// Did typed text land in the field? Apps drop keys typed faster than they handle them (a React Native field kept
// "tempb" of "tempbuyy" on an iPad, twice: j_mwehwf1p520fe890c2 signed in with it and was told the credentials were
// wrong; j_mwei23s5017d33fa2a noticed and retyped twice). The adapter reads the field back and, when the text is not
// there, clears it and types again one key at a time.
const MASK = /^[\u2022\u25cf\u2219\u00b7*]+$/;
const norm = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
/** True when the field's value shows the typed text: as typed, or in the app's own format (spaces, dashes, case), or -
 *  a password field - as a mask at least as long as what was typed. */
export function typedLanded(text: string, value: string): boolean {
  if (value.includes(text)) return true;
  if (norm(text).length > 0 && norm(value).includes(norm(text))) return true;
  return MASK.test(value) && value.length >= text.length;
}

/** The field that was typed into, found again after the screen moved (a form slides up when the keyboard or its
 *  shortcut bar comes in: an iPad login form moved 363 pt on the first tap, so the read at the field's old place found
 *  no field and the dropped keys went unseen - j_mwerh1kc540c7c83b3, 2026-11-13). Fields keep their order down the
 *  screen when a form slides: the one typed into is the field of the same rank (top to bottom, then left to right),
 *  as long as the screen still has as many fields. Null when it does not, or the field was not among them. */
export function sameField<T extends { x: number; y: number }>(
  before: { x: number; y: number }[],
  typed: { x: number; y: number },
  after: T[],
): T | null {
  if (!before.length || before.length !== after.length) return null;
  const order = <P extends { x: number; y: number }>(l: P[]) =>
    [...l].sort((a, b) => a.y - b.y || a.x - b.x);
  const k = order(before).findIndex((f) => f.x === typed.x && f.y === typed.y);
  return k < 0 ? null : (order(after)[k] ?? null);
}
