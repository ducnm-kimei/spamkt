// AES-256-GCM envelope codec (architecture.md §8 decision 8), node:crypto only. One format for both
// layers: a tenant DEK wrapped by the master key ('dek') and data encrypted with a DEK ('data').
//
//   key_version (4 bytes, unsigned big-endian) || nonce (12 bytes, random) || ciphertext || tag (16)
//
// The additional authenticated data binds purpose, canonical tenant UUID and key_version, so an
// envelope moved to another tenant, purpose or version header fails authentication. Errors carry a
// stable code and a fixed message only: never plaintext, key material or an OpenSSL error/cause.
import { createCipheriv, createDecipheriv, type DecipherGCM, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { MASTER_KEY_BYTES, MAX_MASTER_KEY_VERSION } from '../config/crypto.js';
import { tenantIdSchema } from '../db/index.js';

/** Both layers use 32-byte keys: the master key and every tenant DEK. */
export const KEY_BYTES = MASTER_KEY_BYTES;
export const VERSION_BYTES = 4;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;
const HEADER_BYTES = VERSION_BYTES + NONCE_BYTES;
/** The shortest envelope: an empty plaintext. */
export const MIN_ENVELOPE_BYTES = HEADER_BYTES + TAG_BYTES;
/** Upper bound for one plaintext; larger objects (media) are not envelope-encrypted inline. */
export const MAX_PLAINTEXT_BYTES = 16 * 1024 * 1024;
/** key_version is int4 in tenant_encryption_keys; versions outside 1..int4 max are malformed. */
export const MAX_KEY_VERSION = MAX_MASTER_KEY_VERSION;

export type EnvelopePurpose = 'dek' | 'data';

const MESSAGES = {
  CRYPTO_INPUT_INVALID: 'the encryption input is invalid or out of bounds',
  CRYPTO_ENVELOPE_MALFORMED: 'the envelope is malformed',
  CRYPTO_KEY_VERSION_UNKNOWN: 'the envelope names a key version the tenant does not have',
  CRYPTO_AUTH_FAILED: 'the envelope failed authentication',
  CRYPTO_OPERATION_FAILED: 'the cipher operation failed for a reason other than authentication',
  CRYPTO_DEK_UNWRAP_FAILED: 'a stored tenant data key failed authentication',
  CRYPTO_MASTER_KEY_UNKNOWN: 'the key provider has no master key for the stored version',
  CRYPTO_MASTER_KEY_MISMATCH: 'the master key does not match the key check value stored with it',
  CRYPTO_MASTER_KEY_INVALID: 'the key provider returned an invalid master key or key check value',
  CRYPTO_TENANT_CONTEXT_MISMATCH: 'the tenant id does not match the tenant of the transaction',
  CRYPTO_TENANT_MISSING: 'the tenant of the transaction does not exist',
  CRYPTO_KEY_STORE_FAILED: 'a tenant key query failed',
  CRYPTO_KEY_PROVIDER_FAILED: 'the key provider failed',
} as const;

/**
 * Stable `code`; the message is fixed per code and there is never a `cause`. `sqlState` is set only
 * for CRYPTO_KEY_STORE_FAILED from a failed query (the SQLSTATE, never the driver error).
 */
export class CryptoError extends Error {
  override readonly name = 'CryptoError';
  constructor(
    readonly code: keyof typeof MESSAGES,
    readonly sqlState?: string,
  ) {
    super(MESSAGES[code]);
  }
}

// The int4 bound comes from MAX_MASTER_KEY_VERSION, the one shared constant; there is no shared
// zod schema for it yet (config and the repository each wrap the same constant).
const version = z.number().int().min(1).max(MAX_KEY_VERSION);
const openContextSchema = z.object({ purpose: z.enum(['dek', 'data']), tenantId: tenantIdSchema });
const sealContextSchema = openContextSchema.extend({ keyVersion: version });

export interface SealContext {
  purpose: EnvelopePurpose;
  tenantId: string;
  keyVersion: number;
}

/** The validated context; anything else (null, a typo'd purpose, a bad id) is INPUT_INVALID. */
function parseContext<S extends z.ZodType>(schema: S, ctx: unknown): z.infer<S> {
  const parsed = schema.safeParse(ctx);
  if (!parsed.success) throw new CryptoError('CRYPTO_INPUT_INVALID');
  return parsed.data;
}

function aad(purpose: EnvelopePurpose, tenantId: string, keyVersion: number): Buffer {
  // Validated fields with fixed alphabets (enum, UUID, digits) separated by NUL: unambiguous.
  return Buffer.from(
    `spamkt-envelope-v1\0${purpose}\0${tenantId.toLowerCase()}\0${keyVersion}`,
    'utf8',
  );
}

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new CryptoError('CRYPTO_INPUT_INVALID');
  }
}

/** Encrypts `plaintext` under `key` with a fresh random nonce. */
export function seal(key: Buffer, ctx: SealContext, plaintext: Buffer): Buffer {
  assertKey(key);
  const { purpose, tenantId, keyVersion } = parseContext(sealContextSchema, ctx);
  if (!Buffer.isBuffer(plaintext) || plaintext.length > MAX_PLAINTEXT_BYTES) {
    throw new CryptoError('CRYPTO_INPUT_INVALID');
  }
  try {
    const header = Buffer.alloc(HEADER_BYTES);
    header.writeUInt32BE(keyVersion, 0);
    randomBytes(NONCE_BYTES).copy(header, VERSION_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, header.subarray(VERSION_BYTES), {
      authTagLength: TAG_BYTES,
    });
    cipher.setAAD(aad(purpose, tenantId, keyVersion));
    // One copy: GCM final() returns no bytes, but it must run before getAuthTag().
    const body = cipher.update(plaintext);
    const tail = cipher.final();
    return Buffer.concat([header, body, tail, cipher.getAuthTag()]);
  } catch {
    // An allocation or OpenSSL failure: no Node/OpenSSL detail leaves the codec.
    throw new CryptoError('CRYPTO_OPERATION_FAILED');
  }
}

/**
 * The key_version header of an envelope, after the bounds checks; nothing is decrypted. Rejects
 * with CRYPTO_ENVELOPE_MALFORMED for a non-Buffer, a too short or too long envelope, or a version
 * outside 1..int4 max.
 */
export function readKeyVersion(envelope: Buffer): number {
  if (
    !Buffer.isBuffer(envelope) ||
    envelope.length < MIN_ENVELOPE_BYTES ||
    envelope.length > MIN_ENVELOPE_BYTES + MAX_PLAINTEXT_BYTES
  ) {
    throw new CryptoError('CRYPTO_ENVELOPE_MALFORMED');
  }
  const keyVersion = envelope.readUInt32BE(0);
  if (!version.safeParse(keyVersion).success) throw new CryptoError('CRYPTO_ENVELOPE_MALFORMED');
  return keyVersion;
}

/**
 * Decrypts and authenticates an envelope sealed for `purpose` and `tenantId`; the version comes
 * from its header and is authenticated too. Any tampering, wrong key, tenant or purpose rejects
 * with CRYPTO_AUTH_FAILED and releases no plaintext. Any other cipher failure (setup, memory) is
 * CRYPTO_OPERATION_FAILED, so an operational fault never looks like tampered data.
 */
export function open(key: Buffer, ctx: Omit<SealContext, 'keyVersion'>, envelope: Buffer): Buffer {
  assertKey(key);
  const { purpose, tenantId } = parseContext(openContextSchema, ctx);
  const keyVersion = readKeyVersion(envelope);
  const tagStart = envelope.length - TAG_BYTES;
  let update: Buffer;
  let decipher: DecipherGCM;
  try {
    decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      envelope.subarray(VERSION_BYTES, HEADER_BYTES),
      {
        authTagLength: TAG_BYTES,
      },
    );
    decipher.setAAD(aad(purpose, tenantId, keyVersion));
    decipher.setAuthTag(envelope.subarray(tagStart));
    update = decipher.update(envelope.subarray(HEADER_BYTES, tagStart));
  } catch {
    // The underlying error is dropped on purpose: no cause, no detail.
    throw new CryptoError('CRYPTO_OPERATION_FAILED');
  }
  try {
    decipher.final(); // GCM: no bytes, only the tag check
  } catch {
    update.fill(0); // unauthenticated plaintext never outlives a failed final()
    throw new CryptoError('CRYPTO_AUTH_FAILED');
  }
  return update;
}
