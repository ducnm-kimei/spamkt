// What a failed send means, from Zalo's numeric code.
type Refusal = 'blocked' | 'invalid_recipient';

/**
 * Codes by which Zalo surely refused a message. Empty on purpose: add a code only with evidence from
 * a TEST Zalo account that nothing reached the recipient. A GIF with a caption posts the text first,
 * so `failed` there would not prove that the text never left.
 */
export const VERIFIED_REFUSALS: ReadonlyMap<number, Refusal> = new Map();

/** `unknown` (never retried) unless the code is a verified refusal. */
export function classifySendFailure(
  sdkCode: number | undefined,
  table: ReadonlyMap<number, Refusal> = VERIFIED_REFUSALS,
): Refusal | 'unknown' {
  return (sdkCode === undefined ? undefined : table.get(sdkCode)) ?? 'unknown';
}
