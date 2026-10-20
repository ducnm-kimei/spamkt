// Sensitive<T>: a box for plaintext secrets and personal data (CLAUDE.md invariant 7). The value
// lives in a runtime-private field, so spreads, Object.keys, structuredClone and util.inspect (also
// with showHidden or customInspect: false) never see it; every string form is the fixed text
// "[Sensitive]". JSON.stringify throws CryptoError CRYPTO_SENSITIVE_SERIALIZED (owner decision 3a,
// PR #41): a Sensitive put into a queue payload, a JSONB column or a response body fails loudly
// instead of silently storing "[Sensitive]". Logs stay safe: the allowlist logger (@spamkt/logger)
// never serializes an undeclared field and logs an object as `err` by its type only. The only way
// out is reveal(), which is meant to stand out in review.
//
// A Buffer value is owned by the box: the constructor stores a copy and reveal() returns a fresh
// copy each time, so mutating or wiping the original or a revealed Buffer never changes the boxed
// bytes. The caller wipes its own copies (`buf.fill(0)`) when it is done with them.
//
// Redaction is subclass-safe: toJSON, toString, Symbol.toPrimitive and util.inspect.custom are
// non-writable, non-configurable own properties of every instance, set in the base constructor, so
// neither a subclass class field nor an assignment on the instance can replace them.
import { inspect } from 'node:util';
import { CryptoError } from './envelope.js';

const REDACTED = '[Sensitive]';
const redacted = (): string => REDACTED;
const refuseJson = (): never => {
  throw new CryptoError('CRYPTO_SENSITIVE_SERIALIZED');
};
const LOCKED = [
  ['toJSON', refuseJson],
  ['toString', redacted],
  [Symbol.toPrimitive, redacted],
  [inspect.custom, redacted],
] as const;

// Buffer.alloc, never Buffer.from: a small Buffer.from copy is a slice of Node's shared 8 KiB pool,
// so its `.buffer` would expose unrelated bytes next to the secret.
const copyOf = <T>(value: T): T => {
  if (!Buffer.isBuffer(value)) return value;
  const copy = Buffer.alloc(value.length);
  value.copy(copy);
  return copy as T;
};

export class Sensitive<T> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = copyOf(value);
    for (const [key, method] of LOCKED) {
      Object.defineProperty(this, key, {
        value: method,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    }
    // Subclass fields are defined after super() returns, so only a plain Sensitive is frozen here.
    if (new.target === Sensitive) Object.freeze(this);
  }

  /** True only for a real Sensitive (private-field brand check, not a spoofable prototype). */
  static is(value: unknown): value is Sensitive<unknown> {
    return typeof value === 'object' && value !== null && #value in value;
  }

  /**
   * The plaintext (a fresh copy for a Buffer). Call it at the last moment and never pass the
   * result to a logger.
   */
  reveal(): T {
    return copyOf(this.#value);
  }

  // Prototype versions for typing; every instance shadows them with the locked own properties.
  toJSON(): never {
    return refuseJson();
  }

  toString(): string {
    return REDACTED;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}
