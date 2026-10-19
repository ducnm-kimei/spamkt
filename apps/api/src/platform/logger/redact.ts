// Log redaction (CLAUDE.md invariant 7), applied BEFORE pino serializes anything: createLogger's
// logMethod hook passes every call through redactArgs(), so pino only ever receives a redacted
// merging object and a finished `msg` (no line is re-parsed). Values under a sensitive KEY become
// "[Redacted]" (booleans kept); Vietnamese phone numbers in any string or key keep their last 3
// digits; numbers stay numbers. No generic token-like pattern: secrets are caught by key.
//
// ACCEPTED EXCEPTION (chủ dự án, 19/10/2026, PR #34): the `message` and `stack` of a real Error
// (instanceof Error when logged) are phone-masked only, not key-redacted. A token, cookie, password
// or email that a driver or SDK writes into an error message reaches the log. Code must not put
// secrets in error messages; pg `detail`, Drizzle `params` and SDK payloads never reach the log.
//
// Not covered: bindings of logger.child() (only requestId, whose phone-shaped values are refused).
import { format } from 'node:util';

export const REDACTED = '[Redacted]';
const MAX_DEPTH = 8;
const MAX_KEY = 100;
const PARAMS = '\nparams:';

/** Matched anywhere in a key (lowercased, without `-`/`_`): lastMessage, treatmentNote, zpsid. */
const SENSITIVE_PART = new RegExp(
  'pass|pwd|secret|token|cookie|credential|signature|bearer|auth|phone|mobile|msisdn|email|' +
    'privatekey|apikey|session|imei|zpw|zps|content|text|body|message|note|photo|image|skin|' +
    'allerg|contraindic|health|medical|treatment|diagnos|symptom|prescri',
);
/** Short words, matched as the start of a word of the key (otpCode, pin_code, x-sid, apiKey). */
const SENSITIVE_WORD = /^(otp|pin|sid|tel|key|sdt|jwt|pem)/;
/** Keys that look sensitive but are not; their values are still phone-masked. */
const SAFE_KEYS = new Set(
  (
    'msg requestId statusCode route name healthy level time pid hostname context responseTime ' +
    'durationMs pinned messageId externalMessageId contentType contentLength'
  )
    .toLowerCase()
    .split(' '),
);

/**
 * Vietnamese numbers: 0 or (+)84, two digits, then 7–8 more, each optionally after one space, dot
 * or dash (0901 234 567, 090.123.4567, 0901 23 45 67, +84 28 3812 3456). Not after a digit, a hex
 * letter or `<digit>.`; not followed by a digit, `-`, `.<digit>`, a hex run or a currency (₫, đ,
 * VND): UUIDs, hex ids, dates, floats and amounts (84.500.000.000đ) stay intact, while every number
 * of a list (`a,b;c`) is masked. No ambiguous quantifier: linear in the length of the text.
 */
const PHONE = new RegExp(
  '(?<![0-9a-f]|[0-9]\\.)(?:\\+?84[ .-]?|0)[0-9]{2}(?:[ .-]?[0-9]){7,8}' +
    '(?![0-9-]|\\.[0-9]|[a-f][0-9a-f]|\\s?(?:₫|đ(?!\\p{L})|đồng|vn[dđ](?!\\p{L})))',
  'giu',
);

/** Masks phone numbers in free text, keeping the last 3 digits. */
export const scrub = (text: string): string =>
  text.replace(
    PHONE,
    (m: string, at: number) =>
      // A UUID's last segment (`-01234567890a`) is not a phone.
      text[at - 1] === '-' && /[a-f]/i.test(text[at + m.length] ?? '')
        ? m
        : `xxx${m.slice(-5).replace(/\D/g, '').slice(-3)}`, // ≤ 2 separators among 3 digits
  );

// Verdicts of hot keys (level, req, msg...), bounded: only keys without digits (never a phone or
// an id), and once full, new keys are computed each time instead of evicting the hot ones.
const verdicts = new Map<string, boolean>();
const CACHEABLE = /^[A-Za-z_$-]{1,40}$/;

function isSensitiveKey(key: string): boolean {
  if (key.length > MAX_KEY) return true; // fail closed: an unbounded key is never trusted
  const cached = verdicts.get(key);
  if (cached !== undefined) return cached;
  const flat = key.toLowerCase().replace(/[-_]/g, '');
  const words = key.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).map((w) => w.toLowerCase());
  const verdict =
    !SAFE_KEYS.has(flat) &&
    (SENSITIVE_PART.test(flat) || words.some((word) => SENSITIVE_WORD.test(word)));
  if (verdicts.size < 1000 && CACHEABLE.test(key)) verdicts.set(key, verdict);
  return verdict;
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const serialized = new WeakSet<object>(); // serializeError's results, never serialized twice
/** `instanceof Error`, false for a value whose prototype cannot be read (revoked Proxy). */
export const isError = (value: unknown): value is Error => {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
};

/**
 * Allowlist for any thrown value: type, message, stack, string code, causes (≤ 10 AggregateError
 * errors, depth 4); pg `detail`, SDK `config` and Drizzle's `params` (cut out of its message and
 * stack too) are dropped. A real Error keeps message and stack, phone-masked (the accepted
 * exception); any other value's `message` is redacted, as under its key. Never throws.
 */
export function serializeError(value: unknown, depth = 0): Record<string, unknown> {
  const text = str(value);
  if (Object(value) !== value) return { type: typeof value, message: text && scrub(text) };
  if (serialized.has(value as object)) return value as Record<string, unknown>;
  try {
    const error = value instanceof Error;
    const type = scrub(error ? value.name : String(Object(value).constructor?.name ?? 'Object'));
    if (depth >= 4) return { type };
    const { message, stack, code, cause } = value as Record<string, unknown>;
    const nested = (e: unknown) => serializeError(e, depth + 1);
    const full = str(message) ?? '';
    const short = full.split(PARAMS)[0] ?? ''; // Drizzle: `Failed query: <sql>\nparams: <values>`
    const trace = str(stack)?.replace(full.slice(short.length), '').split(PARAMS)[0]; // and stack
    const out = {
      type,
      message: str(message) && (error ? scrub(short) : REDACTED),
      ...{ stack: trace && scrub(trace), code: typeof code === 'string' ? scrub(code) : undefined },
      cause: cause === undefined ? undefined : nested(cause),
      errors: value instanceof AggregateError ? value.errors.slice(0, 10).map(nested) : undefined,
    };
    serialized.add(out);
    return out;
  } catch {
    return { type: 'Unserializable' };
  }
}

/**
 * A log-safe copy of a value: strings phone-masked, numbers kept, sensitive keys redacted (and the
 * `value` of a cookie entry), any Error (and anything under pino's `err` key) through
 * serializeError, Maps/Sets/toJSON converted, depth bounded. Never throws.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrub(value);
  if (typeof value !== 'object' || value === null) return value; // an amount, a 2^53+ id: as is
  if (depth >= MAX_DEPTH) return '[Truncated]';
  if (serialized.has(value)) return value; // already allowlisted and masked
  try {
    if (value instanceof Error) return serializeError(value);
    let plain: object = value;
    if (value instanceof Map) plain = Object.fromEntries(value);
    else if (value instanceof Set) plain = [...value];
    else if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
      return redact((value as { toJSON: () => unknown }).toJSON(), depth + 1);
    }
    if (Array.isArray(plain)) return plain.map((item: unknown) => redact(item, depth + 1));
    // A cookie entry ({ key: 'zpsid', value } or tough-cookie's { key, value, domain }).
    const { key, name, domain } = plain as Record<string, unknown>;
    const entry = (k: unknown) =>
      typeof k === 'string' && (domain !== undefined || isSensitiveKey(k));
    const cookie = entry(key) || entry(name);
    const out: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(plain)) {
      const secret = typeof item !== 'boolean' && (isSensitiveKey(k) || (k === 'value' && cookie));
      if (k === 'err' && item !== undefined) out.err = serializeError(item);
      else out[scrub(k)] = secret ? REDACTED : redact(item, depth + 1);
    }
    return out;
  } catch {
    return '[Unserializable]'; // a throwing getter or toJSON never breaks the log call
  }
}

/** An argument of util.format: an Error as `Type: message` (so `%s` prints it), objects redacted. */
function formatArg(arg: unknown): unknown {
  if (!isError(arg)) return typeof arg === 'object' && arg !== null ? redact(arg) : arg;
  const { type, message } = serializeError(arg);
  return message === undefined ? type : `${String(type)}: ${String(message)}`;
}

/**
 * The arguments of one log call, redacted: pino's logMethod hook passes only these on, so pino never
 * interpolates (%s/%j/%o) or copies (`err.message` into msg) a raw value. The merging object (an
 * Error becomes `err`) goes through redact(); `msg` is util.format of the redacted arguments, then
 * phone-masked, or, with no text, the serialized error's message.
 */
export function redactArgs(args: readonly unknown[]): [Record<string, unknown>, string?] {
  const [first, ...rest] = args;
  const merging = typeof first === 'object' && first !== null;
  const text = merging || first === undefined || first === null ? rest : args;
  let fields: Record<string, unknown> = {};
  if (merging) {
    const safe = redact(isError(first) ? { err: first } : first);
    fields =
      typeof safe === 'object' && safe !== null && !Array.isArray(safe)
        ? (safe as Record<string, unknown>)
        : { data: safe };
  }
  if (text[0] !== undefined) return [fields, scrub(format(...text.map(formatArg)))];
  const message = (fields.err as { message?: unknown } | undefined)?.message;
  return typeof message === 'string' ? [fields, message] : [fields];
}
