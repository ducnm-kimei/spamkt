// Sensitive<T>: a box for plaintext secrets and personal data (CLAUDE.md invariant 7). The value
// lives in a runtime-private field, so spreads, Object.keys and util.inspect (also with showHidden
// or customInspect: false) never see it; util.inspect (logs, console, debugging) shows "[Sensitive]".
// JSON.stringify throws CryptoError CRYPTO_SENSITIVE_SERIALIZED (owner decision 3a, PR #41): a
// Sensitive put into a queue payload, a JSONB column or a response body fails loudly instead of
// silently storing "[Sensitive]". String coercion (String(s), template literals, `'x' + s`) throws
// CRYPTO_SENSITIVE_COERCED (owner decision 4a), so "[Sensitive]" never ends up in a Zalo message or
// a text column. toJSON and Symbol.toPrimitive are enumerable, so a spread or Object.assign copy
// carries them and still throws when JSON-serialized or coerced. Structured clone fails loudly too: structuredClone, v8.serialize
// and worker postMessage would otherwise turn a Sensitive into `{}` (the private field and the
// non-enumerable or symbol-keyed locked methods are not cloned), so every instance carries the enumerable,
// non-writable own property `notCloneable` holding a Symbol, which the serializer refuses with
// DataCloneError ("Symbol(...) could not be cloned"). Logs stay safe: the allowlist logger (@spamkt/logger)
// never serializes an undeclared field and logs an object as `err` by its type only. The only way
// out is reveal(), which is meant to stand out in review.
//
// A Buffer, typed array or DataView value is owned by the box: the constructor stores a copy and
// reveal() returns a fresh copy each time, so mutating or wiping the original or a revealed copy
// never changes the boxed bytes. The caller wipes its own copies (`buf.fill(0)`) when it is done with them.
//
// The guards are subclass-safe: toJSON, toString, Symbol.toPrimitive and util.inspect.custom are
// non-writable, non-configurable own properties of every instance, set in the base constructor, so
// neither a subclass class field nor an assignment on the instance can replace them.
import { inspect } from 'node:util';
import { CryptoError } from './envelope.js';

const REDACTED = '[Sensitive]';
const redacted = (): string => REDACTED;
const refuseJson = (): never => {
  throw new CryptoError('CRYPTO_SENSITIVE_SERIALIZED');
};
const refuseCoercion = (): never => {
  throw new CryptoError('CRYPTO_SENSITIVE_COERCED');
};
// Only an enumerable string-keyed own property is visited by structured clone (verified in Node 24:
// a non-enumerable or symbol-keyed function is skipped silently), and a Symbol value cannot be cloned.
const NOT_CLONEABLE = Symbol('Sensitive cannot be cloned; reveal() it explicitly');
// [key, method, enumerable]: an enumerable one is copied by a spread or Object.assign.
const LOCKED = [
  ['toJSON', refuseJson, true],
  ['toString', refuseCoercion, false],
  [Symbol.toPrimitive, refuseCoercion, true],
  [inspect.custom, redacted, false],
] as const;

// Any ArrayBuffer view (Buffer, Uint8Array and other typed arrays, DataView) is copied into a fresh
// ArrayBuffer of its own, never Buffer.from(bytes): a small Buffer.from copy is a slice of Node's
// shared 8 KiB pool, so its `.buffer` would expose unrelated bytes next to the secret.
type ViewConstructor = new (buffer: ArrayBuffer) => ArrayBufferView;
const copyOf = <T>(value: T): T => {
  if (!ArrayBuffer.isView(value)) return value;
  const copy = new ArrayBuffer(value.byteLength);
  new Uint8Array(copy).set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  if (Buffer.isBuffer(value)) return Buffer.from(copy) as T;
  if (value instanceof DataView) return new DataView(copy) as T;
  return new (value.constructor as ViewConstructor)(copy) as T;
};

export class Sensitive<T> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = copyOf(value);
    Object.defineProperty(this, 'notCloneable', {
      value: NOT_CLONEABLE,
      writable: false,
      configurable: false,
      enumerable: true,
    });
    for (const [key, method, enumerable] of LOCKED) {
      Object.defineProperty(this, key, {
        value: method,
        writable: false,
        configurable: false,
        enumerable,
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
   * The plaintext (a fresh copy for a Buffer, typed array or DataView). Call it at the last moment and never pass the
   * result to a logger.
   */
  reveal(): T {
    return copyOf(this.#value);
  }

  // Prototype versions for typing; every instance shadows them with the locked own properties.
  toJSON(): never {
    return refuseJson();
  }

  toString(): never {
    return refuseCoercion();
  }

  [Symbol.toPrimitive](): never {
    return refuseCoercion();
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}
