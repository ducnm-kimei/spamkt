// Sensitive<T>: a box for plaintext secrets and personal data (CLAUDE.md invariant 7). The value
// lives in a runtime-private field, so spreads, Object.keys and util.inspect (also with showHidden
// or customInspect: false) never see it; util.inspect (logs, console, debugging) shows "[Sensitive]".
// JSON.stringify throws CryptoError CRYPTO_SENSITIVE_SERIALIZED (owner decision 3a, PR #41): a
// Sensitive put into a queue payload, a JSONB column or a response body fails loudly instead of
// silently storing "[Sensitive]". String coercion (String(s), template literals, `'x' + s`) throws
// CRYPTO_SENSITIVE_COERCED (owner decision 4a), so "[Sensitive]" never ends up in a Zalo message or
// a text column. toJSON and Symbol.toPrimitive are enumerable, so a spread or Object.assign copy
// carries them and still throws when JSON-serialized or coerced. The enumerable, string-keyed toJSON
// function also makes structured clone fail loudly (structuredClone, v8.serialize and worker
// postMessage throw DataCloneError "... could not be cloned", verified on Node 24) instead of turning
// a Sensitive into `{}`. Logs stay safe: the allowlist logger (@spamkt/logger) never serializes an
// undeclared field and logs an object as `err` by its type only. The only way out is reveal(), which
// is meant to stand out in review.
//
// Equality: every instance carries its own enumerable `sensitiveId` (a process-local counter, never
// derived from the value), so deep equality (`toEqual`, `toStrictEqual`, `assert.deepStrictEqual`)
// between two different instances always fails, whatever their values. Compare `reveal()` output.
//
// A Buffer or Uint8Array value is owned by the box: the constructor stores a copy and reveal()
// returns a fresh copy each time, so mutating or wiping the original or a revealed copy never changes
// the boxed bytes. The caller wipes its own copies (`buf.fill(0)`) when it is done with them. Other
// ArrayBuffer views (Uint16Array, DataView, ...) and a bare ArrayBuffer or SharedArrayBuffer are
// rejected with CRYPTO_INPUT_INVALID. The Uint8Array check reads the internal slot
// (util.types.isUint8Array), so a view whose prototype was swapped to Uint8Array.prototype is
// still rejected.
//
// The guards are subclass-safe: toJSON, toString, Symbol.toPrimitive and util.inspect.custom are
// non-writable, non-configurable own properties of every instance, set in the base constructor, so
// neither a subclass class field nor an assignment on the instance can replace them.
import { inspect, types } from 'node:util';
import { CryptoError } from './envelope.js';

const REDACTED = '[Sensitive]';
const redacted = (): string => REDACTED;
const refuseJson = (): never => {
  throw new CryptoError('CRYPTO_SENSITIVE_SERIALIZED');
};
const refuseCoercion = (): never => {
  throw new CryptoError('CRYPTO_SENSITIVE_COERCED');
};
let nextId = 0;
// [key, method, enumerable]: an enumerable one is copied by a spread or Object.assign.
const LOCKED = [
  ['toJSON', refuseJson, true],
  ['toString', refuseCoercion, false],
  [Symbol.toPrimitive, refuseCoercion, true],
  [inspect.custom, redacted, false],
] as const;

// Only Buffer and Uint8Array are boxed, rebuilt with the intrinsic constructors (never the value's
// own `constructor`, which the caller controls). `new Uint8Array(view)` reads the internal slots and
// copies into a fresh ArrayBuffer of its own; Buffer.from(arrayBuffer) wraps it without copying.
// Never Buffer.from(bytes): a small copy is a slice of Node's shared 8 KiB pool, so its `.buffer`
// would expose unrelated bytes next to the secret.
const copyOf = <T>(value: T): T => {
  if (types.isAnyArrayBuffer(value)) throw new CryptoError('CRYPTO_INPUT_INVALID');
  if (!ArrayBuffer.isView(value)) return value;
  if (!types.isUint8Array(value)) throw new CryptoError('CRYPTO_INPUT_INVALID');
  const bytes = new Uint8Array(value);
  return (Buffer.isBuffer(value) ? Buffer.from(bytes.buffer) : bytes) as T;
};

export class Sensitive<T> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = copyOf(value);
    Object.defineProperty(this, 'sensitiveId', {
      value: ++nextId,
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
   * The plaintext (a fresh copy for a Buffer or Uint8Array). Call it at the last moment and never
   * pass the result to a logger. Tests compare this, never the Sensitive itself (see Equality).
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
