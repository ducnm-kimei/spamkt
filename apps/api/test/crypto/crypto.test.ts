// Envelope codec and Sensitive<T> (S0-06c), without a database: format and bounds, authenticated
// binding of tenant/version/purpose/row binding, unambiguous AAD encoding, sanitized errors,
// Sensitive leak checks (JSON serialization throws; captured allowlist logger output).
import { Console } from 'node:console';
import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { format, inspect } from 'node:util';
import { serialize } from 'node:v8';
import { MessageChannel } from 'node:worker_threads';
import 'reflect-metadata';
import { createLogger, LOG } from '@spamkt/logger';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, describe, expect, it, vi } from 'vitest';

// createCipheriv/createDecipheriv delegate to node:crypto unless a test makes them throw
// (CRYPTO_OPERATION_FAILED).
const fault = vi.hoisted(() => ({
  cipher: false,
  decipher: false,
  detail: 'SENTINEL-operation-detail',
}));
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  return {
    ...real,
    createCipheriv: (...args: Parameters<typeof real.createCipheriv>) => {
      if (fault.cipher) throw new RangeError(`simulated failure ${fault.detail}`);
      return real.createCipheriv(...args);
    },
    createDecipheriv: (...args: Parameters<typeof real.createDecipheriv>) => {
      if (fault.decipher) throw new RangeError(`simulated failure ${fault.detail}`);
      return real.createDecipheriv(...args);
    },
  };
});
import {
  aad,
  CryptoError,
  KEY_BYTES,
  lengthPrefixed,
  MAX_PLAINTEXT_BYTES,
  MIN_ENVELOPE_BYTES,
  NONCE_BYTES,
  open,
  readKeyVersion,
  seal,
  TAG_BYTES,
  VERSION_BYTES,
} from '../../src/platform/crypto/envelope.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { NestLogger } from '../../src/platform/logger/http-logging.js';

const SENTINEL = 'SENTINEL-plaintext-0912345678-dị-ứng';
const KEY = randomBytes(KEY_BYTES);
const TENANT = uuidv7();
const ROW = uuidv7();
const BINDING = `customers.allergy_note:${ROW}`;
const openCtx = { purpose: 'data', tenantId: TENANT, binding: BINDING } as const;
const ctx = { ...openCtx, keyVersion: 7 } as const;

/** The error `run` throws; fails the test if it does not throw. */
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
}

/** Every text form an error could reach a log through. */
const errorTexts = (error: unknown) => [
  String(error),
  JSON.stringify(error),
  inspect(error, { showHidden: true, depth: 10 }),
  (error as Error).stack ?? '',
];

function expectCryptoError(run: () => unknown, code: string, secrets: string[] = [SENTINEL]) {
  const error = thrown(run);
  expect(error).toBeInstanceOf(CryptoError);
  expect(error).toMatchObject({ code });
  expect((error as Error).cause).toBeUndefined();
  for (const text of errorTexts(error)) {
    for (const secret of [...secrets, KEY.toString('hex'), KEY.toString('base64')]) {
      expect(text).not.toContain(secret);
    }
  }
}

describe('envelope format', () => {
  it.each([
    ['empty', Buffer.alloc(0)],
    ['unicode', Buffer.from('Chào chị Hương 🌸 — dị ứng retinol', 'utf8')],
    ['binary', randomBytes(4096)],
    ['all byte values', Buffer.from(Array.from({ length: 256 }, (_, i) => i))],
  ])('round-trips %s plaintext', (_name, plaintext) => {
    const envelope = seal(KEY, ctx, plaintext);
    expect(envelope).toHaveLength(MIN_ENVELOPE_BYTES + plaintext.length);
    expect(envelope.readUInt32BE(0)).toBe(7);
    expect(readKeyVersion(envelope)).toBe(7);
    expect(open(KEY, openCtx, envelope).equals(plaintext)).toBe(true);
  });

  it('lays out version || nonce(12) || ciphertext || tag(16) with no plaintext in clear', () => {
    const plaintext = Buffer.from(SENTINEL);
    const envelope = seal(KEY, ctx, plaintext);
    expect(VERSION_BYTES + NONCE_BYTES + plaintext.length + TAG_BYTES).toBe(envelope.length);
    expect(envelope.includes(plaintext)).toBe(false);
  });

  it('uses a fresh nonce for every encryption of the same plaintext', () => {
    const plaintext = Buffer.from(SENTINEL);
    const envelopes = Array.from({ length: 200 }, () => seal(KEY, ctx, plaintext));
    const nonces = new Set(envelopes.map((e) => e.subarray(4, 16).toString('hex')));
    const bodies = new Set(envelopes.map((e) => e.subarray(16).toString('hex')));
    expect(nonces.size).toBe(200);
    expect(bodies.size).toBe(200);
  });

  it('accepts tenant ids case-insensitively (canonical lower-case AAD)', () => {
    const envelope = seal(KEY, { ...ctx, tenantId: TENANT.toUpperCase() }, Buffer.from('x'));
    expect(open(KEY, openCtx, envelope).toString()).toBe('x');
  });

  it('opens the same row named by an upper- or lower-case UUID row id (canonical binding)', () => {
    const upper = `customers.allergy_note:${ROW.toUpperCase()}`;
    const sealedLower = seal(KEY, ctx, Buffer.from('lower'));
    expect(open(KEY, { ...openCtx, binding: upper }, sealedLower).toString()).toBe('lower');
    const sealedUpper = seal(KEY, { ...ctx, binding: upper }, Buffer.from('upper'));
    expect(open(KEY, openCtx, sealedUpper).toString()).toBe('upper');
    const other = uuidv7();
    const composite = `staff_shifts.note:${ROW.toUpperCase()}:${other.toUpperCase()}`;
    const sealedComposite = seal(KEY, { ...ctx, binding: composite }, Buffer.from('c'));
    const lowerComposite = { ...openCtx, binding: `staff_shifts.note:${ROW}:${other}` };
    expect(open(KEY, lowerComposite, sealedComposite).toString()).toBe('c');
  });

  it('keeps a non-UUID row id case-sensitive', () => {
    const sealed = seal(KEY, { ...ctx, binding: 'customers.note:AbC' }, Buffer.from('x'));
    const lower = { ...openCtx, binding: 'customers.note:abc' };
    expectCryptoError(() => open(KEY, lower, sealed), 'CRYPTO_AUTH_FAILED');
  });
});

describe('envelope authentication', () => {
  const envelope = seal(KEY, ctx, Buffer.from(SENTINEL));
  const openData = (key: Buffer, data: Buffer, tenantId = TENANT) =>
    open(key, { ...openCtx, tenantId }, data);
  const flip = (index: number) => {
    const copy = Buffer.from(envelope);
    copy[index] = copy[index]! ^ 0x01;
    return copy;
  };

  it('rejects a wrong key', () => {
    expectCryptoError(() => openData(randomBytes(KEY_BYTES), envelope), 'CRYPTO_AUTH_FAILED');
  });

  it('rejects an envelope of another tenant (tenant-swapped AAD)', () => {
    expectCryptoError(() => openData(KEY, envelope, uuidv7()), 'CRYPTO_AUTH_FAILED');
  });

  it('rejects an envelope of another purpose', () => {
    const wrapped = seal(KEY, { ...ctx, purpose: 'dek' }, randomBytes(32));
    expectCryptoError(() => openData(KEY, wrapped), 'CRYPTO_AUTH_FAILED');
  });

  it.each([
    ['another row', `customers.allergy_note:${uuidv7()}`],
    ['another column of the same row', `customers.skin_condition:${ROW}`],
    ['another table', `channel_accounts.allergy_note:${ROW}`],
    ['a prefix of the binding', BINDING.slice(0, -1)],
  ])('rejects an envelope opened with %s as binding (same tenant/purpose/version)', (_n, b) => {
    expectCryptoError(() => open(KEY, { ...openCtx, binding: b }, envelope), 'CRYPTO_AUTH_FAILED');
  });

  it('opens with exactly the sealed binding, also for a DEK binding', () => {
    expect(open(KEY, { ...openCtx }, envelope).toString()).toBe(SENTINEL);
    const dekCtx = {
      purpose: 'dek',
      tenantId: TENANT,
      binding: 'tenant_encryption_keys.wrapped_dek:7',
    } as const;
    const wrapped = seal(KEY, { ...dekCtx, keyVersion: 7 }, Buffer.from('dek'));
    expect(open(KEY, dekCtx, wrapped).toString()).toBe('dek');
    const other = { ...dekCtx, binding: 'tenant_encryption_keys.wrapped_dek:8' };
    expectCryptoError(() => open(KEY, other, wrapped), 'CRYPTO_AUTH_FAILED');
  });

  it.each([
    ['version', 3],
    ['nonce', VERSION_BYTES + 5],
    ['ciphertext', VERSION_BYTES + NONCE_BYTES + 2],
    ['tag', envelope.length - 1],
  ])('rejects a modified %s byte', (_name, index) => {
    expectCryptoError(() => openData(KEY, flip(index)), 'CRYPTO_AUTH_FAILED');
  });

  it('rejects a header version changed to another valid version', () => {
    const copy = Buffer.from(envelope);
    copy.writeUInt32BE(8, 0);
    expectCryptoError(() => openData(KEY, copy), 'CRYPTO_AUTH_FAILED');
  });

  it.each([0, 1, VERSION_BYTES, MIN_ENVELOPE_BYTES - 1])('rejects truncation to %i bytes', (n) => {
    expectCryptoError(() => openData(KEY, envelope.subarray(0, n)), 'CRYPTO_ENVELOPE_MALFORMED');
  });

  it('rejects a truncated tag or ciphertext', () => {
    expectCryptoError(() => openData(KEY, envelope.subarray(0, -1)), 'CRYPTO_AUTH_FAILED');
  });

  it.each([0, 0x80000000, 0xffffffff])('rejects unsupported version %i', (version) => {
    const copy = Buffer.from(envelope);
    copy.writeUInt32BE(version, 0);
    expectCryptoError(() => openData(KEY, copy), 'CRYPTO_ENVELOPE_MALFORMED');
  });

  it('rejects non-Buffer and oversized envelopes before decrypting', () => {
    expectCryptoError(
      () => readKeyVersion('abc' as unknown as Buffer),
      'CRYPTO_ENVELOPE_MALFORMED',
    );
    const huge = Buffer.alloc(MIN_ENVELOPE_BYTES + MAX_PLAINTEXT_BYTES + 1);
    huge.writeUInt32BE(1, 0);
    expectCryptoError(() => readKeyVersion(huge), 'CRYPTO_ENVELOPE_MALFORMED');
  });
});

describe('envelope input bounds', () => {
  it.each([
    ['short key', () => seal(randomBytes(16), ctx, Buffer.alloc(1))],
    ['long key', () => seal(randomBytes(33), ctx, Buffer.alloc(1))],
    ['version 0', () => seal(KEY, { ...ctx, keyVersion: 0 }, Buffer.alloc(1))],
    ['version 2^31', () => seal(KEY, { ...ctx, keyVersion: 2 ** 31 }, Buffer.alloc(1))],
    ['fractional version', () => seal(KEY, { ...ctx, keyVersion: 1.5 }, Buffer.alloc(1))],
    ['non-UUID tenant', () => seal(KEY, { ...ctx, tenantId: 'tenant-a' }, Buffer.alloc(1))],
    ['string plaintext', () => seal(KEY, ctx, SENTINEL as unknown as Buffer)],
    ['too large plaintext', () => seal(KEY, ctx, Buffer.alloc(MAX_PLAINTEXT_BYTES + 1))],
    ['short key on open', () => open(randomBytes(31), openCtx, Buffer.alloc(40))],
  ])('rejects %s', (_name, run) => {
    expectCryptoError(run, 'CRYPTO_INPUT_INVALID');
  });

  it('seals and opens with a plain Uint8Array key and plaintext (what Sensitive.reveal() returns)', () => {
    const key = new Uint8Array(KEY);
    const plaintext = new Uint8Array(Buffer.from(SENTINEL, 'utf8'));
    expect(Buffer.isBuffer(key) || Buffer.isBuffer(plaintext)).toBe(false);
    const envelope = seal(new Sensitive(key).reveal(), ctx, new Sensitive(plaintext).reveal());
    expect(open(key, openCtx, envelope).toString('utf8')).toBe(SENTINEL);
    expect(open(KEY, openCtx, seal(key, ctx, plaintext)).toString('utf8')).toBe(SENTINEL);
  });

  it('rejects a key or plaintext that is a non-Uint8Array view with a spoofed prototype', () => {
    const spoof = (length: number) =>
      Object.setPrototypeOf(new Uint16Array(length), Uint8Array.prototype) as Uint8Array;
    expectCryptoError(
      () => seal(spoof(KEY_BYTES / 2), ctx, Buffer.alloc(1)),
      'CRYPTO_INPUT_INVALID',
    );
    expectCryptoError(() => seal(KEY, ctx, spoof(2)), 'CRYPTO_INPUT_INVALID');
  });

  const badContexts: [string, unknown][] = [
    ['undefined', undefined],
    ['null', null],
    ['a string', 'data'],
    ['purpose Data', { ...ctx, purpose: 'Data' }],
    ['purpose with NUL', { ...ctx, purpose: 'dek\0' }],
    ['purpose with space', { ...ctx, purpose: 'data ' }],
    ['no purpose', { tenantId: TENANT, keyVersion: 7 }],
    ['no tenant', { purpose: 'data', keyVersion: 7 }],
    ['numeric tenant', { ...ctx, tenantId: 42 }],
    ['no binding', { purpose: 'data', tenantId: TENANT, keyVersion: 7 }],
    ['empty binding', { ...ctx, binding: '' }],
    ['numeric binding', { ...ctx, binding: 42 }],
    ['binding without row id', { ...ctx, binding: 'customers.allergy_note:' }],
    ['binding without column', { ...ctx, binding: `customers:${ROW}` }],
    ['binding with upper case', { ...ctx, binding: `Customers.note:${ROW}` }],
    ['binding with a space', { ...ctx, binding: `customers.note:${ROW} ` }],
    ['binding with NUL', { ...ctx, binding: `customers.note:${ROW}\0` }],
    ['binding with non-ASCII', { ...ctx, binding: 'customers.note:dị-ứng' }],
    ['binding with a newline', { ...ctx, binding: 'customers.note:1\nx' }],
    ['row id over 128 characters', { ...ctx, binding: `customers.note:${'a'.repeat(129)}` }],
    ['table over 63 characters', { ...ctx, binding: `${'a'.repeat(64)}.note:1` }],
    ['an upper-case scope', { ...ctx, binding: `CUSTOMERS.ALLERGY_NOTE:${ROW}` }],
    ['a table starting with a digit', { ...ctx, binding: `1customers.note:${ROW}` }],
    ['an empty table', { ...ctx, binding: `.note:${ROW}` }],
    ['an empty column', { ...ctx, binding: `customers.:${ROW}` }],
    ['an empty scope', { ...ctx, binding: `:${ROW}` }],
    ['two dots in the scope', { ...ctx, binding: `customers.note.x:${ROW}` }],
    ['an empty composite part', { ...ctx, binding: 'customers.note::' }],
    ['a trailing empty part', { ...ctx, binding: 'customers.note:a:' }],
    ['a leading empty part', { ...ctx, binding: `customers.note::${ROW}` }],
    ['a middle empty part', { ...ctx, binding: `customers.note:${ROW}::${ROW}` }],
    ...['undefined', 'null', 'NaN', 'UNDEFINED', 'Null', 'nan'].map((token): [string, unknown] => [
      `row id ${token}`,
      { ...ctx, binding: `customers.note:${token}` },
    ]),
    ['a placeholder composite part', { ...ctx, binding: `staff_shifts.note:${ROW}:undefined` }],
    ['a placeholder from a template', { ...ctx, binding: `customers.note:${String(undefined)}` }],
    ['[object Object]', { ...ctx, binding: `customers.note:${String({})}` }],
  ];

  it.each(badContexts)('seal rejects a context that is %s, before any crypto work', (_n, bad) => {
    expectCryptoError(() => seal(KEY, bad as typeof ctx, Buffer.alloc(1)), 'CRYPTO_INPUT_INVALID');
  });

  it.each(badContexts)('open rejects a context that is %s', (_n, bad) => {
    const envelope = seal(KEY, ctx, Buffer.from(SENTINEL));
    expectCryptoError(() => open(KEY, bad as typeof ctx, envelope), 'CRYPTO_INPUT_INVALID');
  });

  it.each([
    `_audit.note_2:${ROW}`,
    'customers.note:nullable',
    'customers.note:NaN1',
    `customers.note:${ROW}:undefined_x`,
    'customers.note:[object]',
  ])('accepts the binding %s (a placeholder only as a whole part)', (binding) => {
    const envelope = seal(KEY, { ...ctx, binding }, Buffer.from(SENTINEL));
    expect(open(KEY, { ...openCtx, binding }, envelope).toString()).toBe(SENTINEL);
  });

  it.each([undefined, '7', null])('seal rejects keyVersion %s', (keyVersion) => {
    const bad = { ...ctx, keyVersion } as unknown as typeof ctx;
    expectCryptoError(() => seal(KEY, bad, Buffer.alloc(1)), 'CRYPTO_INPUT_INVALID');
  });

  it('open checks the context before the envelope, whatever is wrong with both', () => {
    const bad = { ...openCtx, tenantId: 'bad' } as const;
    expectCryptoError(() => open(KEY, bad, Buffer.alloc(3)), 'CRYPTO_INPUT_INVALID');
  });
});

describe('AAD encoding', () => {
  it('length-prefixes every part (uint32 big-endian byte length || UTF-8)', () => {
    expect(lengthPrefixed(['ab', 'ứ']).toString('hex')).toBe('000000026162' + '00000003e1bba9');
  });

  it.each([
    [
      ['ab', 'c'],
      ['a', 'bc'],
    ],
    [['a\0b'], ['a', 'b']],
    [['a', ''], ['a']],
    [
      ['', 'a'],
      ['a', ''],
    ],
    [['customers.note:1', '2'], ['customers.note:12']],
    [['data', 'x'], ['data\0\0\0\x01x']],
  ])('encodes %j and %j differently (no concatenation collision)', (a, b) => {
    expect(lengthPrefixed(a).equals(lengthPrefixed(b))).toBe(false);
  });

  // BINDING starts with a letter or `_`, so no valid context can shift a byte into the version field
  // through open(); these tests pin aad() itself, and would fail if it regressed to concatenation.
  it('aad() is the length-prefixed list of domain tag, purpose, tenant, version and binding', () => {
    const parts = ['spamkt-envelope-v1', 'data', TENANT, '7', BINDING];
    const encoded = aad(openCtx, 7);
    expect(encoded.equals(lengthPrefixed(parts))).toBe(true);
    expect(encoded.equals(Buffer.from(parts.join(''), 'utf8'))).toBe(false);
    let offset = 0;
    for (const part of parts) {
      const length = encoded.readUInt32BE(offset);
      expect(encoded.subarray(offset + 4, offset + 4 + length).toString('utf8')).toBe(part);
      offset += 4 + length;
    }
    expect(offset).toBe(encoded.length);
  });

  it('aad() separates contexts whose plain concatenation is identical', () => {
    // aad() does not validate (seal/open do), so a crafted binding can shift a digit: version "7"
    // + binding "1x.y:z" and "71" + "x.y:z" concatenate alike; the lengths tell them apart.
    const a = aad({ ...openCtx, binding: '1x.y:z' }, 7);
    const b = aad({ ...openCtx, binding: 'x.y:z' }, 71);
    const concat = (version: string, binding: string) =>
      ['spamkt-envelope-v1', 'data', TENANT, version, binding].join('');
    expect(concat('7', '1x.y:z')).toBe(concat('71', 'x.y:z'));
    expect(a.equals(b)).toBe(false);
  });

  it('aad() canonicalizes tenant and UUID row ids, nothing else', () => {
    const upper = { ...openCtx, tenantId: TENANT.toUpperCase() };
    expect(aad({ ...upper, binding: `customers.allergy_note:${ROW.toUpperCase()}` }, 7)).toEqual(
      aad(openCtx, 7),
    );
    // The scope is never lower-cased: an upper-case scope gives another AAD (and seal/open reject it).
    const upperScope = { ...openCtx, binding: `CUSTOMERS.ALLERGY_NOTE:${ROW}` };
    expect(aad(upperScope, 7).equals(aad(openCtx, 7))).toBe(false);
    expectCryptoError(
      () => seal(KEY, { ...ctx, ...upperScope }, Buffer.alloc(1)),
      'CRYPTO_INPUT_INVALID',
    );
    const envelope = seal(KEY, ctx, Buffer.from(SENTINEL));
    expectCryptoError(() => open(KEY, upperScope, envelope), 'CRYPTO_INPUT_INVALID');
    const mixed = { ...openCtx, binding: 'customers.note:AbC' };
    expect(aad(mixed, 7).equals(aad({ ...mixed, binding: 'customers.note:abc' }, 7))).toBe(false);
  });
});

describe('envelope operational failures', () => {
  afterEach(() => {
    fault.decipher = false;
    fault.cipher = false;
  });

  it('maps a non-authentication failure to CRYPTO_OPERATION_FAILED, without detail', () => {
    const envelope = seal(KEY, ctx, Buffer.from(SENTINEL));
    fault.decipher = true;
    expectCryptoError(() => open(KEY, openCtx, envelope), 'CRYPTO_OPERATION_FAILED', [
      SENTINEL,
      fault.detail,
    ]);
  });

  it('maps a cipher failure in seal to CRYPTO_OPERATION_FAILED, without detail', () => {
    fault.cipher = true;
    expectCryptoError(() => seal(KEY, ctx, Buffer.from(SENTINEL)), 'CRYPTO_OPERATION_FAILED', [
      SENTINEL,
      fault.detail,
    ]);
  });
});

describe('Sensitive<T>', () => {
  const secret = new Sensitive(SENTINEL);
  const buffer = new Sensitive(Buffer.from(SENTINEL));

  it('keeps a Buffer in its own allocation, never a slice of the shared pool', () => {
    const boxed = new Sensitive(Buffer.from('dek'));
    for (const copy of [boxed.reveal(), boxed.reveal()]) {
      expect(copy.byteOffset).toBe(0);
      expect(copy.buffer.byteLength).toBe(copy.length);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // JSON.stringify and string coercion of a Sensitive throw (below); a spread copies no value.
  const forms = (value: unknown) => [
    inspect({ ...(value as object) }, { showHidden: true, depth: Infinity }),
    `${Object.keys(value as object).join()}${Object.getOwnPropertyNames(value).join()}`,
    inspect(value),
    inspect(value, { showHidden: true, depth: Infinity }),
    inspect(value, { customInspect: false }),
    inspect(value, { customInspect: false, showHidden: true, depth: Infinity, getters: true }),
    inspect({ nested: { value } }, { customInspect: false, showHidden: true, depth: Infinity }),
    format('%o %O', value, value),
  ];

  it.each([
    ['string', secret],
    ['Buffer', buffer],
  ])('never shows a %s plaintext', (_name, value) => {
    for (const text of forms(value)) {
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toContain(Buffer.from(SENTINEL).toString('hex'));
    }
    expect(inspect(value)).toBe('[Sensitive]');
    expect(inspect({ value })).toBe('{ value: [Sensitive] }');
  });

  it.each([
    ['a template literal', (v: unknown) => `Mã của chị: ${v as string}`],
    ['string concatenation', (v: unknown) => 'SĐT ' + (v as string)],
    ['String()', (v: unknown) => String(v)],
    ['toString()', (v: unknown) => (v as object).toString()],
    ['Number()', (v: unknown) => Number(v)],
    ['util.format %s', (v: unknown) => format('%s', v)],
    ['a template literal of a spread copy', (v: unknown) => `${{ ...(v as object) } as never}`],
    ['concatenation of an Object.assign copy', (v: unknown) => '' + Object.assign({}, v)],
  ])('refuses string coercion through %s with CRYPTO_SENSITIVE_COERCED', (_n, run) => {
    class SensitivePhone extends Sensitive<string> {
      readonly kind = 'phone';
    }
    for (const value of [secret, buffer, new SensitivePhone(SENTINEL)]) {
      expectCryptoError(() => run(value), 'CRYPTO_SENSITIVE_COERCED', [
        SENTINEL,
        Buffer.from(SENTINEL).toString('hex'),
      ]);
    }
  });

  it.each([
    ['a spread copy', (v: unknown) => JSON.stringify({ ...(v as object) })],
    ['an Object.assign copy', (v: unknown) => JSON.stringify(Object.assign({}, v))],
    [
      'a nested spread copy',
      (v: unknown) => JSON.stringify({ job: { cookie: { ...(v as object) } } }),
    ],
  ])('refuses JSON serialization of %s with CRYPTO_SENSITIVE_SERIALIZED', (_n, run) => {
    class SensitivePhone extends Sensitive<string> {
      readonly kind = 'phone';
    }
    for (const value of [secret, buffer, new SensitivePhone(SENTINEL)]) {
      expect(Object.keys({ ...value })).toContain('toJSON');
      expectCryptoError(() => run(value), 'CRYPTO_SENSITIVE_SERIALIZED', [
        SENTINEL,
        Buffer.from(SENTINEL).toString('hex'),
      ]);
    }
  });

  it.each([
    ['the value', (v: unknown) => JSON.stringify(v)],
    ['a nested value', (v: unknown) => JSON.stringify({ job: { payload: [{ cookie: v }] } })],
    ['a value with a replacer', (v: unknown) => JSON.stringify({ v }, (_k, x: unknown) => x)],
    ['util.format %j', (v: unknown) => format('%j', { v })],
  ])('refuses JSON serialization of %s with CRYPTO_SENSITIVE_SERIALIZED', (_n, run) => {
    for (const value of [secret, buffer]) {
      expectCryptoError(() => run(value), 'CRYPTO_SENSITIVE_SERIALIZED', [
        SENTINEL,
        Buffer.from(SENTINEL).toString('hex'),
      ]);
    }
  });

  it.each([
    ['structuredClone', (v: unknown) => structuredClone({ job: { payload: [v] } })],
    ['v8.serialize', (v: unknown) => serialize({ job: { cookie: v } })],
    [
      'worker postMessage',
      (v: unknown) => {
        const { port1, port2 } = new MessageChannel();
        try {
          port1.postMessage({ cookie: v });
        } finally {
          port1.close();
          port2.close();
        }
      },
    ],
  ])('refuses structured clone through %s, without the value', (_n, run) => {
    class SensitivePhone extends Sensitive<string> {
      readonly kind = 'phone';
    }
    for (const value of [secret, buffer, new SensitivePhone(SENTINEL)]) {
      const error = thrown(() => run(value));
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('could not be cloned');
      for (const text of errorTexts(error)) {
        expect(text).not.toContain(SENTINEL);
        expect(text).not.toContain(Buffer.from(SENTINEL).toString('hex'));
      }
    }
  });

  it('is never deep-equal to another instance, whatever the values: compare reveal()', () => {
    expect(new Sensitive('a')).not.toEqual(new Sensitive('b'));
    expect(new Sensitive(SENTINEL)).not.toEqual(new Sensitive(SENTINEL));
    expect(new Sensitive(SENTINEL)).not.toStrictEqual(new Sensitive(SENTINEL));
    expect(new Sensitive(Buffer.from('a'))).not.toEqual(new Sensitive(Buffer.from('b')));
    expect(secret).toEqual(secret);
    expect(new Sensitive(SENTINEL).reveal()).toEqual(secret.reveal());
    const id = Object.getOwnPropertyDescriptor(secret, 'sensitiveId');
    expect(id).toMatchObject({ enumerable: true, writable: false, configurable: false });
    expect(typeof id?.value).toBe('number');
  });

  it('reveals the value only through reveal()', () => {
    expect(secret.reveal()).toBe(SENTINEL);
    expect(buffer.reveal().toString()).toBe(SENTINEL);
    expect(Object.isFrozen(secret)).toBe(true);
  });

  it('owns its Buffer: outside mutation of the original or a revealed copy changes nothing', () => {
    const original = Buffer.from(SENTINEL);
    const box = new Sensitive(original);
    original.fill(0);
    expect(box.reveal().toString()).toBe(SENTINEL);
    const revealed = box.reveal();
    revealed.fill(0);
    expect(box.reveal().toString()).toBe(SENTINEL);
    expect(box.reveal()).not.toBe(box.reveal());
  });

  it('owns a Uint8Array: outside mutation or wiping changes nothing', () => {
    const original = new Uint8Array(Buffer.from(SENTINEL));
    const box = new Sensitive(original);
    original.fill(0);
    const revealed = box.reveal();
    expect(Object.getPrototypeOf(revealed)).toBe(Uint8Array.prototype);
    expect(Buffer.from(revealed).toString()).toBe(SENTINEL);
    expect(revealed.byteOffset).toBe(0);
    expect(revealed.buffer.byteLength).toBe(revealed.length);
    revealed.fill(0);
    expect(Buffer.from(box.reveal()).toString()).toBe(SENTINEL);
    expect(box.reveal().buffer).not.toBe(box.reveal().buffer);
  });

  it('rebuilds bytes with the intrinsic constructor, never the value constructor', () => {
    class Tagged extends Uint8Array {
      constructor(
        length: number,
        readonly tag: string,
      ) {
        super(length);
      }
    }
    const tagged = new Tagged(3, 'key');
    tagged.set([1, 2, 3]);
    const spoofed = Object.assign(new Uint8Array([4, 5, 6]), { constructor: Object });
    const buffer = Object.assign(Buffer.from([7, 8, 9]), { constructor: Object });
    const cases: [Uint8Array, object, number[]][] = [
      [tagged, Uint8Array.prototype, [1, 2, 3]],
      [spoofed, Uint8Array.prototype, [4, 5, 6]],
      [buffer, Buffer.prototype, [7, 8, 9]],
    ];
    for (const [value, prototype, expected] of cases) {
      const revealed = new Sensitive(value).reveal();
      expect(Object.getPrototypeOf(revealed)).toBe(prototype);
      expect([...revealed]).toEqual(expected);
    }
  });

  it.each([
    ['Uint16Array', () => new Uint16Array([1, 2, 3, 4])],
    ['Int8Array', () => new Int8Array([1, 2])],
    ['DataView', () => new DataView(new ArrayBuffer(4))],
    ['ArrayBuffer', () => new Uint8Array([1, 2, 3]).buffer],
    ['SharedArrayBuffer', () => new SharedArrayBuffer(4)],
    [
      'Uint16Array with Uint8Array.prototype',
      () => Object.setPrototypeOf(new Uint16Array([1, 2]), Uint8Array.prototype) as Uint8Array,
    ],
  ])('rejects a %s with CRYPTO_INPUT_INVALID (only Buffer and Uint8Array)', (_n, make) => {
    expectCryptoError(() => new Sensitive(make()), 'CRYPTO_INPUT_INVALID');
  });

  it('keeps redaction locked against instance overrides, also in subclasses', () => {
    class SensitivePhone extends Sensitive<string> {
      readonly kind = 'phone';
    }
    for (const value of [new Sensitive(SENTINEL), new SensitivePhone(SENTINEL)]) {
      const target = value as unknown as Record<PropertyKey, unknown>;
      for (const key of ['toJSON', 'toString', Symbol.toPrimitive, inspect.custom]) {
        expect(() => {
          target[key] = () => SENTINEL;
        }).toThrow(TypeError);
        expect(() => Object.defineProperty(value, key, { value: () => SENTINEL })).toThrow(
          TypeError,
        );
        expect(Object.getOwnPropertyDescriptor(value, key)).toMatchObject({
          writable: false,
          configurable: false,
          enumerable: key === 'toJSON' || key === Symbol.toPrimitive,
        });
      }
      expectCryptoError(() => JSON.stringify({ value }), 'CRYPTO_SENSITIVE_SERIALIZED');
      for (const text of forms(value)) expect(text).not.toContain(SENTINEL);
    }
  });

  it('supports subclasses with class fields, which stay just as opaque', () => {
    class SensitivePhone extends Sensitive<string> {
      readonly kind = 'phone';
    }
    const phone = new SensitivePhone(SENTINEL);
    expect(phone.kind).toBe('phone');
    expect(phone.reveal()).toBe(SENTINEL);
    expect(Sensitive.is(phone)).toBe(true);
    for (const text of forms(phone)) expect(text).not.toContain(SENTINEL);
  });

  it('is() recognizes only real instances, not look-alikes', () => {
    expect(Sensitive.is(secret)).toBe(true);
    for (const fake of [
      SENTINEL,
      Buffer.from(SENTINEL),
      null,
      undefined,
      { reveal: () => SENTINEL },
      Object.create(Sensitive.prototype),
    ]) {
      expect(Sensitive.is(fake)).toBe(false);
    }
  });

  it('never shows the value in, nor crashes, the allowlist logger and its Nest adapter', () => {
    const lines: string[] = [];
    const logger = createLogger('trace', { write: (line: string) => void lines.push(line) });
    const fields = { code: secret, tenantId: secret, phone: secret, cookie: buffer, err: secret };
    expect(() => {
      logger.info(LOG.requestFailed, fields as never);
      logger.error(LOG.requestFailed, { err: buffer });
      logger.warn(secret as never);
      logger.write('info', buffer, secret);
      logger.child({ requestId: secret, userId: buffer } as never).info(LOG.listening);
      const nest = new NestLogger(logger);
      nest.log(secret, 'CustomerService');
      nest.error(buffer, secret, 'CustomerService');
      nest.warn({ phone: secret });
    }).not.toThrow();
    expect(lines).toHaveLength(8);
    const output = lines.join('');
    expect(output).not.toContain(SENTINEL);
    expect(output).not.toContain(Buffer.from(SENTINEL).toString('hex'));
    expect(output).not.toContain('[Sensitive]'); // a Sensitive is dropped, or kept only as its type
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(first).toMatchObject({ err: { errorType: 'Sensitive' }, droppedFields: 4 });
  });

  it('never shows the value in console output', () => {
    const lines: string[] = [];
    const capture = (chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    };
    // A real Console (Vitest intercepts the global one) writing into the same capture.
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        capture(chunk);
        done();
      },
    });
    const console = new Console({ stdout: sink, stderr: sink });
    console.log(secret, { secret, buffer });
    console.error(buffer);
    console.dir({ secret }, { showHidden: true, depth: null });
    expect(lines.length).toBeGreaterThanOrEqual(3);
    const output = lines.join('');
    expect(output).toContain('[Sensitive]');
    expect(output).not.toContain(SENTINEL);
    expect(output).not.toContain(Buffer.from(SENTINEL).toString('hex'));
  });
});
