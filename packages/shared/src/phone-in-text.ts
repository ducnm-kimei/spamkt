/** Shared phone-like rule used for inbox masking and validation of booking templates. */
export const PHONE_IN_TEXT = /(?<![0-9])[+(]*[0-9](?:[ .()+-]{0,2}[0-9]){8,}/g;
const decimal = /\p{Nd}/u;

// Invisible characters (some count as letters, e.g. U+3164) are dropped before splitting.
const invisible = /\p{Default_Ignorable_Code_Point}/gu;
// A word (2+ letters) ends a number: prices, hours and addresses must not add up to a phone.
const word = /(?:\p{L}\p{M}*){2,}/u;

/** Punctuation, spaces, line breaks, invisible characters and single letters cannot disguise a
 * number; only a whole word separates two numbers.
 * Unicode Nd blocks contain ordered groups of ten digits (some blocks contain several groups).
 * NFKC handles compatibility digits; the block offset handles the remaining decimal scripts.
 */
export function containsPhoneInText(text: string): boolean {
  return text.normalize('NFKC').replace(invisible, '').split(word).some(isPhoneLike);
}

function isPhoneLike(segment: string): boolean {
  let digits = '';
  for (const char of segment) {
    if (!decimal.test(char)) continue;
    const point = char.codePointAt(0)!;
    let start = point;
    while (start > 0 && decimal.test(String.fromCodePoint(start - 1))) start -= 1;
    digits += String((point - start) % 10);
  }
  // Use a fresh matcher: the exported masking regex is global and may carry lastIndex.
  return (
    new RegExp(PHONE_IN_TEXT.source).test(digits) || (segment.includes('+') && digits.length >= 8)
  );
}
