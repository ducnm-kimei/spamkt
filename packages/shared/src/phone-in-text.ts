/** Shared phone-like rule used for inbox masking and validation of booking templates. */
export const PHONE_IN_TEXT = /(?<![0-9])[+(]*[0-9](?:[ .()+-]{0,2}[0-9]){8,}/g;
const decimal = /\p{Nd}/u;

/** Fail closed: punctuation, invisible characters and letters cannot disguise a number.
 * Unicode Nd blocks contain ordered groups of ten digits (some blocks contain several groups).
 * NFKC handles compatibility digits; the block offset handles the remaining decimal scripts.
 */
export function containsPhoneInText(text: string): boolean {
  const normalized = text.normalize('NFKC');
  let digits = '';
  for (const char of normalized) {
    if (!decimal.test(char)) continue;
    const point = char.codePointAt(0)!;
    let start = point;
    while (start > 0 && decimal.test(String.fromCodePoint(start - 1))) start -= 1;
    digits += String((point - start) % 10);
  }
  // Use a fresh matcher: the exported masking regex is global and may carry lastIndex.
  return (
    new RegExp(PHONE_IN_TEXT.source).test(digits) ||
    (normalized.includes('+') && digits.length >= 8)
  );
}
