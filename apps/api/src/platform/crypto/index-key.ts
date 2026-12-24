// Blind-index root key of a tenant (S0-06e, owner decision 2(b) on #43). The root is 32 random
// bytes, independent of every DEK: rotating or appending DEKs never changes a lookup token. It is
// stored once per tenant in tenant_index_keys, wrapped directly by a master key with the envelope
// codec (purpose 'index', envelope key version 1) under its own mandatory binding, so a wrapped DEK
// and a wrapped index root never open in each other's place. Tokens use a purpose-specific key
// derived from the root with HKDF, so indexes of different purposes never compare.
//
// Pure functions over buffers handed in by CryptoService: no KeyProvider, no database. Every
// temporary root or derived key is zeroed before returning; callers zero the master key and the
// root returned by openIndexKey.
import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { CryptoError, KEY_BYTES, open, readKeyVersion, seal } from './envelope.js';
import { keyCheckValue } from './key-provider.js';
import type { TenantIndexKeyRecord, WrappedIndexKeyMaterial } from './tenant-key.repository.js';

/** Domain of a blind index; each purpose derives its own key, so indexes never compare across. */
export type BlindIndexPurpose = 'phone' | 'push_endpoint' | 'customer_push_endpoint'; // S3-14a, S12-03b, ERD decision 25.
/** Envelope key_version of a wrapped index root: one root per tenant, never rotated. */
const INDEX_KEY_VERSION = 1;
/**
 * HKDF info prefix. v1 (S0-06d) derived from DEK version 1; v2 derives from the independent root.
 * No v1 token was ever persisted (crypto-key-lifecycle.md §6), so the label marks the algorithm.
 */
const HKDF_LABEL = 'spamkt-blind-index-v2';

/** The master key wrapping a new root: its version and KCV are stored next to the wrapped root. */
export interface MasterKey {
  version: number;
  kcv: string;
  key: Buffer;
}

/** AAD binding of a wrapped index root: its real column and row (one row per tenant). */
const bindingOf = (tenantId: string) =>
  `tenant_index_keys.wrapped_index_key_enc:${tenantId.toLowerCase()}`;

/** Check value of a plain index root (own label): stored once, compared after every unwrap. */
export const indexKeyCheckValue = (root: Buffer) => keyCheckValue(root, 'spamkt-index-kcv');

/** A fresh random root for `tenantId`, wrapped by `master`; the plain root is wiped here. */
export function wrapNewIndexKey(master: MasterKey, tenantId: string): WrappedIndexKeyMaterial {
  const root = randomBytes(KEY_BYTES);
  try {
    const ctx = { purpose: 'index' as const, tenantId, keyVersion: INDEX_KEY_VERSION };
    return {
      masterKeyVersion: master.version,
      masterKeyKcv: master.kcv,
      wrappedIndexKey: seal(master.key, { ...ctx, binding: bindingOf(tenantId) }, root),
      indexKeyKcv: indexKeyCheckValue(root),
    };
  } finally {
    root.fill(0);
  }
}

/**
 * The plain root of `record`, opened with `master` (already checked against the stored master
 * KCV); the caller zeroes it. A wrong header version, failed authentication (tampering, another
 * tenant's row, another binding), wrong length or index KCV is CRYPTO_INDEX_KEY_UNWRAP_FAILED.
 */
export function openIndexKey(
  master: Buffer,
  tenantId: string,
  record: TenantIndexKeyRecord,
): Buffer {
  let root: Buffer | undefined;
  try {
    if (readKeyVersion(record.wrappedIndexKey) !== INDEX_KEY_VERSION) throw unwrapFailed();
    const ctx = { purpose: 'index' as const, tenantId, binding: bindingOf(tenantId) };
    root = open(master, ctx, record.wrappedIndexKey);
    if (root.length !== KEY_BYTES || indexKeyCheckValue(root) !== record.indexKeyKcv) {
      throw unwrapFailed();
    }
    return root;
  } catch (error) {
    root?.fill(0);
    const stored = error instanceof CryptoError && STORED_FAULTS.has(error.code);
    throw stored ? unwrapFailed() : error;
  }
}

/**
 * HMAC-SHA256 (64 hex) of the UTF-8 `text`, keyed by HKDF-SHA256(root, salt = canonical tenant
 * UUID, info = label NUL purpose). The derived key is wiped; the root stays the caller's.
 */
export function blindIndexToken(
  root: Buffer,
  tenantId: string,
  purpose: BlindIndexPurpose,
  text: string,
): string {
  const salt = Buffer.from(tenantId.toLowerCase(), 'utf8');
  const key = Buffer.from(hkdfSync('sha256', root, salt, `${HKDF_LABEL}\0${purpose}`, KEY_BYTES));
  try {
    return createHmac('sha256', key).update(text, 'utf8').digest('hex');
  } finally {
    key.fill(0);
  }
}

const unwrapFailed = () => new CryptoError('CRYPTO_INDEX_KEY_UNWRAP_FAILED');

const STORED_FAULTS = new Set<CryptoError['code']>([
  'CRYPTO_AUTH_FAILED',
  'CRYPTO_ENVELOPE_MALFORMED',
]);
