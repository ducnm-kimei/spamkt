// The fixed text of the customer-portal verification code message (S11-04, ADR 0002 §3) and the
// redactor the Zalo gateway runs on every listener input before it reaches the raw stream: the echo
// of our own message, a quote of it, history and dead letters never keep the 6-digit code. No imports.

/** The sentence every portal code message starts with; a text without it is never touched. */
export const PORTAL_CODE_ANCHOR = 'Mã xác minh tài khoản khách hàng của bạn là'.normalize('NFC');
export const PORTAL_CODE_MASK = '******';

const CODE_PATTERN = /^\d{6}$/;
const DIGIT_RUN = /(?<!\d)\d{6}(?!\d)/g;
const MAX_DEPTH = 32;

/** The only text the portal sends for a code. Throws (without echoing the input) unless 6 digits. */
export function renderPortalCodeMessage(code: string): string {
  if (typeof code !== 'string' || !CODE_PATTERN.test(code))
    throw new TypeError('invalid portal code');
  return `${PORTAL_CODE_ANCHOR} ${code}. Mã hết hạn sau 5 phút. Không chia sẻ mã này với bất kỳ ai.`;
}

function redactString(text: string): string {
  // The anchor is matched in NFC; the replacement runs on the original, so NFD text stays NFD.
  return text.normalize('NFC').includes(PORTAL_CODE_ANCHOR)
    ? text.replace(DIGIT_RUN, PORTAL_CODE_MASK)
    : text;
}

function walk(value: unknown, depth: number, seen: Map<object, unknown>): unknown {
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object' || value === null) return value;
  const known = seen.get(value);
  if (known !== undefined) return known;
  if (depth > MAX_DEPTH) return '[too deep]';
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (let i = 0; i < value.length; i++) copy.push(walk(value[i], depth + 1, seen));
    return copy;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value; // Date, Map, class instance: as is
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
    // defineProperty: an own `__proto__` key stays data and never changes the prototype
    Object.defineProperty(copy, key, {
      value: walk(item, depth + 1, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/** A NEW structure with every 6-digit run of an anchored text masked; the input is never mutated. */
export function redactPortalCodes<T>(value: T): T {
  return walk(value, 0, new Map()) as T;
}
