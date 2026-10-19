// Envelope codec and Sensitive<T> (S0-06c), without a database: format and bounds, authenticated
// binding of tenant/version/purpose, sanitized errors, Sensitive leak checks (including captured
// JSON logger output).
import { Console } from 'node:console';
import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { format, inspect } from 'node:util';
import 'reflect-metadata';
import { ConsoleLogger } from '@nestjs/common';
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
  CryptoError,
  KEY_BYTES,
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

const SENTINEL = 'SENTINEL-plaintext-0912345678-dị-ứng';
const KEY = randomBytes(KEY_BYTES);
const TENANT = uuidv7();
const ctx = { purpose: 'data', tenantId: TENANT, keyVersion: 7 } as const;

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
    expect(open(KEY, { purpose: 'data', tenantId: TENANT }, envelope).equals(plaintext)).toBe(true);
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
    expect(open(KEY, { purpose: 'data', tenantId: TENANT }, envelope).toString()).toBe('x');
  });
});

describe('envelope authentication', () => {
  const envelope = seal(KEY, ctx, Buffer.from(SENTINEL));
  const openData = (key: Buffer, data: Buffer, tenantId = TENANT) =>
    open(key, { purpose: 'data', tenantId }, data);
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
    [
      'short key on open',
      () => open(randomBytes(31), { purpose: 'data', tenantId: TENANT }, Buffer.alloc(40)),
    ],
  ])('rejects %s', (_name, run) => {
    expectCryptoError(run, 'CRYPTO_INPUT_INVALID');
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
  ];

  it.each(badContexts)('seal rejects a context that is %s, before any crypto work', (_n, bad) => {
    expectCryptoError(() => seal(KEY, bad as typeof ctx, Buffer.alloc(1)), 'CRYPTO_INPUT_INVALID');
  });

  it.each(badContexts)('open rejects a context that is %s', (_n, bad) => {
    const envelope = seal(KEY, ctx, Buffer.from(SENTINEL));
    expectCryptoError(() => open(KEY, bad as typeof ctx, envelope), 'CRYPTO_INPUT_INVALID');
  });

  it.each([undefined, '7', null])('seal rejects keyVersion %s', (keyVersion) => {
    const bad = { ...ctx, keyVersion } as unknown as typeof ctx;
    expectCryptoError(() => seal(KEY, bad, Buffer.alloc(1)), 'CRYPTO_INPUT_INVALID');
  });

  it('open checks the context before the envelope, whatever is wrong with both', () => {
    const bad = { purpose: 'data', tenantId: 'bad' } as const;
    expectCryptoError(() => open(KEY, bad, Buffer.alloc(3)), 'CRYPTO_INPUT_INVALID');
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
    expectCryptoError(
      () => open(KEY, { purpose: 'data', tenantId: TENANT }, envelope),
      'CRYPTO_OPERATION_FAILED',
      [SENTINEL, fault.detail],
    );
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

  const forms = (value: unknown) => [
    JSON.stringify(value),
    JSON.stringify({ nested: { deep: [value] } }),
    JSON.stringify({ ...(value as object) }),
    String(value),
    `${value as string}`,
    `${Object.keys(value as object).join()}${Object.getOwnPropertyNames(value).join()}`,
    inspect(value),
    inspect(value, { showHidden: true, depth: Infinity }),
    inspect(value, { customInspect: false }),
    inspect(value, { customInspect: false, showHidden: true, depth: Infinity, getters: true }),
    inspect({ nested: { value } }, { customInspect: false, showHidden: true, depth: Infinity }),
    format('%s %o %O %j', value, value, value, value),
    JSON.stringify(structuredClone({ value })),
  ];

  it.each([
    ['string', secret],
    ['Buffer', buffer],
  ])('never shows a %s plaintext', (_name, value) => {
    for (const text of forms(value)) {
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toContain(Buffer.from(SENTINEL).toString('hex'));
    }
    expect(JSON.stringify({ value })).toBe('{"value":"[Sensitive]"}');
    expect(String(value)).toBe('[Sensitive]');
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
        });
      }
      expect(JSON.stringify({ value })).toBe('{"value":"[Sensitive]"}');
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

  it('never shows the value in console or the JSON logger output', () => {
    const lines: string[] = [];
    const capture = (chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    const logger = new ConsoleLogger({ json: true, logLevels: ['log', 'error', 'warn'] });
    logger.log({ msg: 'customer', phone: secret, cookie: buffer });
    logger.error(secret);
    logger.warn(`phone ${secret as unknown as string}`);
    logger.log(buffer, 'Crypto');
    // A real Console (Vitest intercepts the global one) writing into the same capture.
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        capture(chunk);
        done();
      },
    });
    const console = new Console({ stdout: sink, stderr: sink });
    console.log('%s', secret, { secret, buffer });
    console.error(buffer);
    console.dir({ secret }, { showHidden: true, depth: null });
    expect(lines.length).toBeGreaterThanOrEqual(6);
    const output = lines.join('');
    expect(output).toContain('[Sensitive]');
    expect(output).not.toContain(SENTINEL);
    expect(output).not.toContain(Buffer.from(SENTINEL).toString('hex'));
  });
});
