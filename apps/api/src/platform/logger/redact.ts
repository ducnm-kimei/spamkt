// Log redaction (CLAUDE.md invariant 7), applied once to each final JSON line (redactLine, pino's
// streamWrite hook), so a `msg` from err.message or %j/%o is covered too. Values under a sensitive
// KEY become "[Redacted]" (booleans kept); Vietnamese phone numbers in any string or key keep their
// last 3 digits. No generic token-like pattern: secrets are caught by key, ids stay intact.
//
// ACCEPTED EXCEPTION (chủ dự án, 19/10/2026, PR #34): the `message` and `stack` of a serialized
// Error are phone-masked only, not key-redacted. A token, cookie or password that a driver or SDK
// writes into an error message reaches the log. Code must not put secrets in error messages; pg
// `detail` and SDK payloads never reach the log (serializeError's allowlist).
import { serializeError } from './http-logging.js';

export const REDACTED = '[Redacted]';
const MAX_DEPTH = 8;
const MAX_KEY = 100;

/** Matched anywhere in a key (lowercased, without `-`/`_`): lastMessage, treatmentNote, authCode. */
const SENSITIVE_PART = new RegExp(
  'pass|pwd|secret|token|cookie|credential|signature|bearer|auth|phone|mobile|msisdn|email|' +
    'privatekey|apikey|session|imei|zpw|content|text|body|message|note|photo|image|skin|allerg|' +
    'contraindic|health|medical|treatment|diagnos|symptom|prescri',
);
/** Short words, matched as the start of a word of the key (otpCode, pin_code, x-sid, apiKey). */
const SENSITIVE_WORD = /^(otp|pin|sid|tel|key|sdt|jwt|pem)/;
/**
 * Keys that look sensitive but are not; their values are still phone-masked. requestId has no other
 * exemption: at any depth a phone-shaped id is masked, while accepted ids (UUID, ULID, W3C trace id)
 * never match the phone pattern and stay intact.
 */
const SAFE_KEYS = new Set(
  (
    'msg requestId statusCode route name healthy level time pid hostname context responseTime ' +
    'durationMs pinned messageId externalMessageId contentType contentLength'
  )
    .toLowerCase()
    .split(' '),
);

/**
 * Vietnamese numbers: 0 or (+)84, then 9–10 digits in groups (2–3, 3–4, 3–4) optionally split by
 * space, dot or dash. Not after a digit, a hex letter or `<digit>.`; not followed by a digit, `-`
 * or a hex run: UUIDs, hex ids, dd-mm-yyyy dates and floats stay intact (`0901234567Lan` is masked).
 * Bounded quantifiers only: linear in the length of the text.
 */
const PHONE = new RegExp(
  '(?<![0-9a-f])(?<![0-9][.,:])(?:\\+?84[ .-]?|0)(?=(?:[ .-]?[0-9]){9,10}(?![0-9]))' +
    '[0-9]{2,3}(?:[ .-]?[0-9]{3,4}){2}(?![0-9-])(?![a-f][0-9a-f])',
  'gi',
);

/** Masks phone numbers in free text, keeping the last 3 digits (the match always ends in them). */
export const scrub = (text: string): string =>
  text.replace(PHONE, (m: string, at: number) =>
    // A UUID's last segment (`-01234567890a`) is not a phone.
    text[at - 1] === '-' && /[a-f]/i.test(text[at + m.length] ?? '') ? m : `xxx${m.slice(-3)}`,
  );

const verdicts = new Map<string, boolean>(); // keys repeat (level, time, req...): memoized
function isSensitiveKey(key: string): boolean {
  if (key.length > MAX_KEY) return true; // fail closed: an unbounded key is never trusted
  let verdict = verdicts.get(key);
  if (verdict === undefined) {
    const flat = key.toLowerCase().replace(/[-_]/g, '');
    const words = key.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).map((w) => w.toLowerCase());
    verdict =
      !SAFE_KEYS.has(flat) &&
      (SENSITIVE_PART.test(flat) || words.some((word) => SENSITIVE_WORD.test(word)));
    if (verdicts.size >= 1000) verdicts.clear();
    verdicts.set(key, verdict);
  }
  return verdict;
}

/** A serialized Error (serializeError's shape with a real stack): message/stack are only masked. */
const isSerializedError = (value: object) => {
  const { type, stack } = value as { type?: unknown; stack?: unknown };
  return typeof type === 'string' && typeof stack === 'string' && /\n\s+at /.test(stack);
};

/** A log-safe copy of a value: own enumerable keys; Errors, Maps and Sets converted; never throws. */
export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrub(value);
  if (typeof value === 'number') {
    const masked = scrub(String(value));
    return masked === String(value) ? value : masked;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[Truncated]';
  try {
    let plain: object = value;
    if (value instanceof Error) plain = serializeError(value);
    else if (value instanceof Map) plain = Object.fromEntries(value);
    else if (value instanceof Set) plain = [...value];
    else if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
      return redact((value as { toJSON: () => unknown }).toJSON(), depth + 1);
    }
    if (Array.isArray(plain)) return plain.map((item: unknown) => redact(item, depth + 1));
    const error = isSerializedError(plain);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(plain)) {
      if (error && (key === 'message' || key === 'stack')) out[key] = redact(item, depth + 1);
      else if (isSensitiveKey(key) && typeof item !== 'boolean') out[scrub(key)] = REDACTED;
      else out[scrub(key)] = redact(item, depth + 1);
    }
    return out;
  } catch {
    return '[Unserializable]'; // a throwing getter or toJSON never breaks the log call
  }
}

/** The redacted form of one serialized pino line (falls back to phone masking if not JSON). */
export function redactLine(line: string): string {
  try {
    return `${JSON.stringify(redact(JSON.parse(line)))}\n`;
  } catch {
    return scrub(line);
  }
}
