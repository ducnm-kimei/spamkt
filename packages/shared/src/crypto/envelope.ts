// AES-256-GCM envelope codec (architecture.md §8 decision 8), node:crypto only. One format for both
// layers: a tenant DEK wrapped by the master key ('dek'), a blind-index root wrapped by it
// ('index') and data encrypted with a DEK ('data').
//
//   key_version (4 bytes, unsigned big-endian) || nonce (12 bytes, random) || ciphertext || tag (16)
//
// The additional authenticated data binds purpose, canonical tenant UUID, key_version and the
// caller's `binding` (where the ciphertext is stored), so an envelope moved to another tenant,
// purpose, version header, row or column fails authentication. Each AAD part is length-prefixed
// (uint32 big-endian byte length || UTF-8 bytes), so no two different contexts encode alike.
// Errors carry a stable code and a fixed message only: never plaintext, key material or an OpenSSL
// error/cause.
//
// Binding convention: `<table>.<column>:<row id>`, e.g. `customers.allergy_note:<customer uuid>`,
// `channel_accounts.session_enc:<account uuid>`, `tenant_encryption_keys.wrapped_dek_enc:<key_version>`.
// The scope is lower-case snake_case `table.column` (each name 1..63 characters); the row id is
// 1..128 printable ASCII characters without spaces (a composite key joins its parts with `:`). Every
// `:`-separated part must be non-empty and none may be a placeholder (`undefined`, `null`, `NaN`,
// `[object Object]`, any case): a binding built from a missing id is rejected instead of giving
// every such row the same AAD. The row id must be known before the insert (UUID v7 generated in the
// app), since it is sealed into the envelope.
// UUID-shaped row id parts are canonicalized to lower case in the AAD, exactly like tenantId: a
// handler that names the row with an upper-case UUID from a request opens the same envelope as the
// writer that used the lower-case id Postgres returns, instead of failing as if it were tampered.
// Any other row id is compared byte for byte (case-sensitive).
import { createCipheriv, createDecipheriv, type DecipherGCM, randomBytes } from 'node:crypto';
import { types } from 'node:util';
import { z } from 'zod';
// Moved from apps/api/src/platform/crypto/envelope.ts in S2-07b; the API re-exports it.
const tenantIdSchema = z.uuid();
const MASTER_KEY_BYTES = 32;
const MAX_MASTER_KEY_VERSION = 2_147_483_647;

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

export type EnvelopePurpose = 'dek' | 'index' | 'data';

const MESSAGES = {
  CRYPTO_INPUT_INVALID: 'the encryption input is invalid or out of bounds',
  CRYPTO_ENVELOPE_MALFORMED: 'the envelope is malformed',
  CRYPTO_KEY_VERSION_UNKNOWN: 'the envelope names a key version the tenant does not have',
  CRYPTO_AUTH_FAILED: 'the envelope failed authentication',
  CRYPTO_OPERATION_FAILED: 'the cipher operation failed for a reason other than authentication',
  CRYPTO_DEK_UNWRAP_FAILED: 'a stored tenant data key failed authentication',
  CRYPTO_INDEX_KEY_UNWRAP_FAILED: 'a stored tenant blind-index key failed authentication',
  CRYPTO_MASTER_KEY_UNKNOWN: 'the key provider has no master key for the stored version',
  CRYPTO_MASTER_KEY_OUTDATED: 'the current master key is older than that of the newest stored key',
  CRYPTO_MASTER_KEY_MISMATCH: 'the master key does not match the key check value stored with it',
  CRYPTO_MASTER_KEY_INVALID: 'the key provider returned an invalid master key or key check value',
  CRYPTO_TENANT_CONTEXT_MISMATCH: 'the tenant id does not match the tenant of the transaction',
  CRYPTO_TENANT_MISSING: 'the tenant of the transaction does not exist',
  CRYPTO_KEY_STORE_FAILED: 'a tenant key query failed',
  CRYPTO_KEY_PROVIDER_FAILED: 'the key provider failed',
  CRYPTO_SENSITIVE_SERIALIZED: 'a Sensitive value cannot be serialized; reveal() it explicitly',
  CRYPTO_SENSITIVE_COERCED:
    'a Sensitive value cannot be converted to a string; reveal() it explicitly',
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
/** `<table>.<column>:<row id>`, see the binding convention above. */
export const BINDING = /^[a-z_][a-z0-9_]{0,62}\.[a-z_][a-z0-9_]{0,62}:[\x21-\x7e]{1,128}$/;
const PLACEHOLDER_PART = /^(undefined|null|nan|\[object object\])$/i;
export const bindingSchema = z
  .string()
  .regex(BINDING)
  .refine((binding) => binding.split(':').every((p) => p !== '' && !PLACEHOLDER_PART.test(p)));
const openContextSchema = z.object({
  purpose: z.enum(['dek', 'index', 'data']),
  tenantId: tenantIdSchema,
  binding: bindingSchema,
});
const sealContextSchema = openContextSchema.extend({ keyVersion: version });

export interface OpenContext {
  purpose: EnvelopePurpose;
  tenantId: string;
  /** Where the envelope is stored: `<table>.<column>:<row id>` (required, part of the AAD). */
  binding: string;
}

export interface SealContext extends OpenContext {
  keyVersion: number;
}

/** The validated context; anything else (null, a typo'd purpose, a bad id) is INPUT_INVALID. */
function parseContext<S extends z.ZodType>(schema: S, ctx: unknown): z.infer<S> {
  const parsed = schema.safeParse(ctx);
  if (!parsed.success) throw new CryptoError('CRYPTO_INPUT_INVALID');
  return parsed.data;
}

/** Each part as uint32 big-endian byte length || UTF-8 bytes: an injective encoding of the list. */
export function lengthPrefixed(parts: readonly string[]): Buffer {
  return Buffer.concat(
    parts.flatMap((part) => {
      const bytes = Buffer.from(part, 'utf8');
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length, 0);
      return [length, bytes];
    }),
  );
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The binding with every UUID-shaped `:`-separated row id part in lower case. */
export function canonicalBinding(binding: string): string {
  const [scope, ...rowId] = binding.split(':');
  const parts = rowId.map((part) => (UUID_SHAPE.test(part) ? part.toLowerCase() : part));
  return [scope, ...parts].join(':');
}

/** The AAD of an envelope (exported for tests): the length-prefixed list of its context parts. */
export function aad({ purpose, tenantId, binding }: OpenContext, keyVersion: number): Buffer {
  const parts = [purpose, tenantId.toLowerCase(), String(keyVersion), canonicalBinding(binding)];
  return lengthPrefixed(['spamkt-envelope-v1', ...parts]);
}

// Key and plaintext may be any genuine Uint8Array (a Buffer, or the copy Sensitive.reveal()
// returns); the internal-slot check rejects other views even with a swapped prototype.
function assertKey(key: Uint8Array): void {
  if (!types.isUint8Array(key) || key.length !== KEY_BYTES) {
    throw new CryptoError('CRYPTO_INPUT_INVALID');
  }
}

/** Encrypts `plaintext` under `key` with a fresh random nonce. */
export function seal(key: Uint8Array, ctx: SealContext, plaintext: Uint8Array): Buffer {
  assertKey(key);
  const context = parseContext(sealContextSchema, ctx);
  return sealWithAad(key, context.keyVersion, aad(context, context.keyVersion), plaintext);
}

/**
 * The cipher core of seal(), for a caller-built AAD: also the platform TOTP codec's (S1-15g),
 * whose AAD binds a Super Admin instead of a tenant. Same layout, checks and errors as seal().
 */
export function sealWithAad(
  key: Uint8Array,
  keyVersion: number,
  additionalData: Buffer,
  plaintext: Uint8Array,
): Buffer {
  assertKey(key);
  if (
    !version.safeParse(keyVersion).success ||
    !types.isUint8Array(plaintext) ||
    plaintext.length > MAX_PLAINTEXT_BYTES
  ) {
    throw new CryptoError('CRYPTO_INPUT_INVALID');
  }
  try {
    const header = Buffer.alloc(HEADER_BYTES);
    header.writeUInt32BE(keyVersion, 0);
    randomBytes(NONCE_BYTES).copy(header, VERSION_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, header.subarray(VERSION_BYTES), {
      authTagLength: TAG_BYTES,
    });
    cipher.setAAD(additionalData);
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
 * Decrypts and authenticates an envelope sealed for `purpose`, `tenantId` and `binding`; the
 * version comes from its header and is authenticated too. Any tampering, wrong key, tenant,
 * purpose or binding (an envelope copied to another row or column) rejects
 * with CRYPTO_AUTH_FAILED and releases no plaintext. Any other cipher failure (setup, memory) is
 * CRYPTO_OPERATION_FAILED, so an operational fault never looks like tampered data.
 */
export function open(key: Uint8Array, ctx: OpenContext, envelope: Buffer): Buffer {
  assertKey(key);
  const context = parseContext(openContextSchema, ctx);
  return openWithAad(key, envelope, (keyVersion) => aad(context, keyVersion));
}

/**
 * The cipher core of open(), for a caller-built AAD of the envelope's (header) key version: also
 * the platform TOTP codec's (S1-15g). Same checks and errors as open().
 */
export function openWithAad(
  key: Uint8Array,
  envelope: Buffer,
  additionalData: (keyVersion: number) => Buffer,
): Buffer {
  assertKey(key);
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
    decipher.setAAD(additionalData(keyVersion));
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
