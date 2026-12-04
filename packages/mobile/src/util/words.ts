// Whole-word containment, shared by scrollTo and text recognition: "item 3" is in "item 3, row 3 of 100", not in
// "item 37" (gate-1029a expo-android-lists: scrollTo "Item 3" stopped at Item 37, and text recognition took "Item 39").
const ALNUM = /[\p{L}\p{N}]/u;
/** `needle` inside `hay` as whole words; both already normalised the same way. */
export function wordsIn(hay: string, needle: string): boolean {
  if (!needle) return false;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    const before = hay[i - 1],
      after = hay[i + needle.length];
    if (
      !(before && ALNUM.test(before) && ALNUM.test(needle[0]!)) &&
      !(after && ALNUM.test(after) && ALNUM.test(needle[needle.length - 1]!))
    )
      return true;
  }
  return false;
}
