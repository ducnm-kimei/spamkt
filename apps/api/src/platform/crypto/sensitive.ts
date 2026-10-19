// Sensitive<T>: a box for plaintext secrets and personal data (CLAUDE.md invariant 7). The value
// lives in a runtime-private field, so JSON.stringify, spreads, Object.keys, structuredClone and
// util.inspect (also with showHidden or customInspect: false) never see it; every string form is
// the fixed text "[Sensitive]". The only way out is reveal(), which is meant to stand out in review.
import { inspect } from 'node:util';

const REDACTED = '[Sensitive]';

export class Sensitive<T> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
    // Subclass fields are defined after super() returns, so only a plain Sensitive is frozen here.
    if (new.target === Sensitive) Object.freeze(this);
  }

  /** True only for a real Sensitive (private-field brand check, not a spoofable prototype). */
  static is(value: unknown): value is Sensitive<unknown> {
    return typeof value === 'object' && value !== null && #value in value;
  }

  /** The plaintext. Call it at the last moment and never pass the result to a logger. */
  reveal(): T {
    return this.#value;
  }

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
