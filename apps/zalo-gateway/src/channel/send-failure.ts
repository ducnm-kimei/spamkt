// What a failed send means, from Zalo's numeric code.
type Refusal = 'blocked' | 'invalid_recipient';

/**
 * Codes by which Zalo surely refused a message. Add a code only with evidence from
 * a TEST Zalo account that nothing reached the recipient. A GIF with a caption posts the text first,
 * so `failed` there would not prove that the text never left.
 */
export const VERIFIED_REFUSALS: ReadonlyMap<number, Refusal> = new Map([
  // CHATTABLE_RESULT_DEACTIVATE_USER in Zalo Web. Evidence from production, not a test account:
  // docs/plan/decisions/2027-01-01-zalo-deactivated-recipient.md.
  [126, 'invalid_recipient'],
  // CHATTABLE_RESULT_BLOCK and CHATTABLE_RESULT_NOT_ALLOW_STRANGER. Same kind of evidence:
  // docs/plan/decisions/2027-01-01-zalo-refusals-in-chat.md.
  [119, 'blocked'],
  [122, 'blocked'],
]);

/** `unknown` (never retried) unless the code is a verified refusal. */
export function classifySendFailure(
  sdkCode: number | undefined,
  table: ReadonlyMap<number, Refusal> = VERIFIED_REFUSALS,
): Refusal | 'unknown' {
  return (sdkCode === undefined ? undefined : table.get(sdkCode)) ?? 'unknown';
}
