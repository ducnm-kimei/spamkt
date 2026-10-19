// Sensitive<T>: a box for plaintext secrets and personal data (CLAUDE.md invariant 7). The value
// lives in a runtime-private field, so JSON.stringify, spreads, Object.keys, structuredClone and
// util.inspect (also with showHidden or customInspect: false) never see it; every string form is
// the fixed text "[Sensitive]". The only way out is reveal(), which is meant to stand out in review.
//
// A Buffer value is owned by the box: the constructor stores a copy and reveal() returns a fresh
// copy each time, so mutating or wiping the original or a revealed Buffer never changes the boxed
// bytes. The caller wipes its own copies (`buf.fill(0)`) when it is done with them.
//
// Redaction is subclass-safe: toJSON, toString, Symbol.toPrimitive and util.inspect.custom are
// non-writable, non-configurable own properties of every instance, set in the base constructor, so
// neither a subclass class field nor an assignment on the instance can replace them.
import { inspect } from 'node:util';

const REDACTED = '[Sensitive]';
const redacted = (): string => REDACTED;
const REDACTION_KEYS = ['toJSON', 'toString', Symbol.toPrimitive, inspect.custom] as const;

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
    for (const key of REDACTION_KEYS) {
      Object.defineProperty(this, key, {
        value: redacted,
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
  toJSON(): string {
    return REDACTED;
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
