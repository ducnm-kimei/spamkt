// AES-256-GCM envelope codec (architecture.md §8 decision 8), node:crypto only. One format for both
// layers: a tenant DEK wrapped by the master key ('dek') and data encrypted with a DEK ('data').
//
//   key_version (4 bytes, unsigned big-endian) || nonce (12 bytes, random) || ciphertext || tag (16)
//
// The additional authenticated data binds purpose, canonical tenant UUID and key_version, so an
// envelope moved to another tenant, purpose or version header fails authentication. Errors carry a
// stable code and a fixed message only: never plaintext, key material or an OpenSSL error/cause.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { MAX_MASTER_KEY_VERSION } from '../config/crypto.js';

export const KEY_BYTES = 32;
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
  CRYPTO_DEK_UNWRAP_FAILED: 'a stored tenant data key failed authentication',
  CRYPTO_MASTER_KEY_UNKNOWN: 'the key provider has no master key for the stored version',
  CRYPTO_MASTER_KEY_MISMATCH: 'the master key does not match the key check value stored with it',
  CRYPTO_MASTER_KEY_INVALID: 'the key provider returned an invalid master key or key check value',
  CRYPTO_TENANT_CONTEXT_MISMATCH: 'the tenant id does not match the tenant of the transaction',
  CRYPTO_TENANT_MISSING: 'the tenant of the transaction does not exist',
} as const;

/** Stable `code`; the message is fixed per code and there is never a `cause`. */
export class CryptoError extends Error {
  override readonly name = 'CryptoError';
  constructor(readonly code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
  }
}

const uuid = z.uuid();
const version = z.number().int().min(1).max(MAX_KEY_VERSION);

export interface SealContext {
  purpose: EnvelopePurpose;
  tenantId: string;
  keyVersion: number;
}

function aad(purpose: EnvelopePurpose, tenantId: string, keyVersion: number): Buffer {
  if (!uuid.safeParse(tenantId).success) throw new CryptoError('CRYPTO_INPUT_INVALID');
  // Fixed alphabet fields (enum, UUID, digits) separated by NUL: unambiguous.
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
  if (!version.safeParse(ctx.keyVersion).success) throw new CryptoError('CRYPTO_INPUT_INVALID');
  if (!Buffer.isBuffer(plaintext) || plaintext.length > MAX_PLAINTEXT_BYTES) {
    throw new CryptoError('CRYPTO_INPUT_INVALID');
  }
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32BE(ctx.keyVersion, 0);
  randomBytes(NONCE_BYTES).copy(header, VERSION_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, header.subarray(VERSION_BYTES), {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(aad(ctx.purpose, ctx.tenantId, ctx.keyVersion));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([header, body, cipher.getAuthTag()]);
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
 * with CRYPTO_AUTH_FAILED and releases no plaintext.
 */
export function open(key: Buffer, ctx: Omit<SealContext, 'keyVersion'>, envelope: Buffer): Buffer {
  assertKey(key);
  const keyVersion = readKeyVersion(envelope);
  const additional = aad(ctx.purpose, ctx.tenantId, keyVersion);
  const tagStart = envelope.length - TAG_BYTES;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      envelope.subarray(VERSION_BYTES, HEADER_BYTES),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAAD(additional);
    decipher.setAuthTag(envelope.subarray(tagStart));
    const update = decipher.update(envelope.subarray(HEADER_BYTES, tagStart));
    try {
      return Buffer.concat([update, decipher.final()]);
    } finally {
      update.fill(0); // unauthenticated plaintext never outlives a failed final()
    }
  } catch {
    // The OpenSSL error is dropped on purpose: no cause, no detail.
    throw new CryptoError('CRYPTO_AUTH_FAILED');
  }
}
