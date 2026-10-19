// Log redaction (CLAUDE.md invariant 7), applied once to each final JSON line (redactLine, pino's
// streamWrite hook), so a `msg` from err.message or %j/%o is covered too. Values under a sensitive
// KEY become "[Redacted]" (booleans kept); Vietnamese phone numbers in any string keep their last 3
// digits. No generic token-like pattern: secrets are caught by key, ids stay intact (and requestId
// is never touched).
export const REDACTED = '[Redacted]';
const MAX_DEPTH = 8;

/** Keys lowercased without `-`/`_`: secrets, Zalo session, contact, content, skin/health data. */
const SENSITIVE_KEY = new RegExp(
  '^(.*(password|passwd|secret|token|cookie|credential|signature|jwt|bearer|phone|email).*|' +
    '.*key|pass|pin|otp|auth|authori[sz]ation|session.*|imei.*|zpw.*|sdt|msisdn|mobile|tel|' +
    'content|text|body|messages?|notes?|doctornote.*|(before|after)?photos?|images?|skin.*|' +
    'allerg.*|contraindication.*|health(?!y$).*)$',
);

/**
 * Vietnamese numbers: 0 or (+)84, then 9–10 digits, optionally grouped by space, dot or dash; not
 * inside a longer digit run or glued to a following letter (hex ids). Bounded quantifiers only, so
 * the scan is linear in the length of the text.
 */
const PHONE = /(?<!\d)(?:\+?84|0)[ .-]?\d(?:[ .-]?\d){8,9}(?![\dA-Za-z])/g;

/** Masks phone numbers in free text, keeping the last 3 digits. */
export const scrub = (text: string): string =>
  text.replace(PHONE, (m) => `xxx${m.replace(/\D/g, '').slice(-3)}`);

const isSensitiveKey = (key: string) =>
  key.length <= 100 && SENSITIVE_KEY.test(key.toLowerCase().replace(/[-_]/g, ''));

/** Keys whose object is a serialized error: its `message` and `stack` are scrubbed, not dropped. */
const ERROR_KEYS = new Set(['err', 'error', 'cause', 'errors']);

/** A log-safe copy of a JSON-like value (own enumerable keys; cycles end at MAX_DEPTH). */
export function redact(value: unknown, depth = 0, inError = false): unknown {
  if (typeof value === 'string') return scrub(value);
  if (typeof value === 'number') {
    const masked = scrub(String(value));
    return masked === String(value) ? value : masked;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[Truncated]';
  const { toJSON } = value as { toJSON?: unknown };
  if (typeof toJSON === 'function') return redact(toJSON.call(value), depth + 1, inError);
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1, inError));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'requestId' && typeof item === 'string') out[key] = item;
    else if (inError && (key === 'message' || key === 'stack')) out[key] = redact(item, depth + 1);
    else if (isSensitiveKey(key) && typeof item !== 'boolean') out[key] = REDACTED;
    else out[key] = redact(item, depth + 1, ERROR_KEYS.has(key));
  }
  return out;
}

/** The redacted form of one serialized pino line (falls back to phone masking if not JSON). */
export function redactLine(line: string): string {
  try {
    return `${JSON.stringify(redact(JSON.parse(line)))}\n`;
  } catch {
    return scrub(line);
  }
}
