// S11-08b: whole-chain secret scan helper (CLAUDE.md invariant 7). A surface is any text a secret
// must never reach: a log sink, an HTTP reply, a database row, a Redis value. The failure message
// lists surface labels and secret labels only, never a secret value.

const SEPARATORS = /[ .-]/g;
const MIN_LENGTH = 4;

/** `+84938000123` → itself, `84938000123` and `0938000123`; a non-E.164 input is returned as is. */
export function phoneVariants(e164: string): string[] {
  const digits = e164.replace(/^\+/, '');
  const variants = new Set([e164, digits]);
  if (digits.startsWith('84')) variants.add(`0${digits.slice(2)}`);
  return [...variants];
}

/**
 * Throws ONE Error naming every `surface × secret` pair where the secret appears, either verbatim
 * or after removing spaces, dots and dashes from both sides (`0938 000 123`). `undefined` secrets
 * are ignored; an empty or shorter-than-4 secret is a TypeError (it would match everything).
 */
export function assertNoSecrets(
  surfaces: Record<string, string>,
  secrets: Record<string, string | undefined>,
): void {
  const needles: [string, string][] = [];
  for (const [label, value] of Object.entries(secrets)) {
    if (value === undefined) continue;
    if (value.trim().length < MIN_LENGTH) throw new TypeError(`secret too short: ${label}`);
    needles.push([label, value]);
  }
  const hits: string[] = [];
  for (const [surface, text] of Object.entries(surfaces)) {
    const stripped = text.replace(SEPARATORS, '');
    for (const [label, value] of needles) {
      const bare = value.replace(SEPARATORS, '');
      if (text.includes(value) || (bare.length >= MIN_LENGTH && stripped.includes(bare)))
        hits.push(`${surface} × ${label}`);
    }
  }
  if (hits.length > 0) throw new Error(`secret leaked: ${hits.join('; ')}`);
}
