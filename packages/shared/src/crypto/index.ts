// Node-only crypto entry point: never export through the browser-facing shared barrel.
import { createHmac } from 'node:crypto';
import { types } from 'node:util';
import { CryptoError, KEY_BYTES, open, readKeyVersion } from './envelope.ts';
export * from './envelope.ts';
export * from './master-key.ts';

/** Domain-separation label of the key check value; changing it invalidates every stored value. */
const KCV_LABEL = 'spamkt-kcv';
/** 8 bytes: enough to tell keys apart, far too little to help guess one. */
const KCV_BYTES = 8;

/**
 * Key check value: a non-secret fingerprint of a master key, HMAC-SHA256(key, "spamkt-kcv")
 * truncated to 8 bytes, as hex. Stored next to wrapped data keys (S0-06b), it turns a replaced key
 * under an unchanged version into CRYPTO_MASTER_KEY_MISMATCH instead of a GCM authentication error.
 */
export function keyCheckValue(key: Buffer, label = KCV_LABEL): string {
  return createHmac('sha256', key).update(label).digest().subarray(0, KCV_BYTES).toString('hex');
}

/** Check value of a plain DEK (own label): stored once in tenant_encryption_keys.dek_kcv, checked
 *  after every unwrap, so a rewrap that stored another DEK is detected. */
export function dekCheckValue(dek: Buffer): string {
  return keyCheckValue(dek, 'spamkt-dek-kcv');
}

export interface MasterKeySource {
  currentVersion(): number;
  masterKey(version: number): Promise<Uint8Array>;
  fingerprint(version: number): Promise<string>;
}

export interface StoredDek {
  keyVersion: number;
  wrappedDek: Buffer;
  masterKeyVersion: number;
  masterKeyKcv: string;
  dekKcv: string;
}

const KCV_FORMAT = /^[0-9a-f]{16}$/;
const dekBinding = (keyVersion: number) => `tenant_encryption_keys.wrapped_dek_enc:${keyVersion}`;

/** Opens a stored tenant DEK without caching; the caller zeroes the returned DEK. */
export async function openStoredDek(
  source: MasterKeySource,
  tenantId: string,
  record: StoredDek,
): Promise<Buffer> {
  const kcv: unknown = await source.fingerprint(record.masterKeyVersion);
  if (typeof kcv !== 'string' || !KCV_FORMAT.test(kcv)) {
    throw new CryptoError('CRYPTO_MASTER_KEY_INVALID');
  }
  if (kcv !== record.masterKeyKcv) throw new CryptoError('CRYPTO_MASTER_KEY_MISMATCH');
  const master = await masterKey(source, record.masterKeyVersion);
  try {
    if (keyCheckValue(master) !== record.masterKeyKcv) {
      throw new CryptoError('CRYPTO_MASTER_KEY_MISMATCH');
    }
    return unwrapWith(master, tenantId, record);
  } finally {
    master.fill(0);
  }
}

/** Normalizes provider material and zeroes rejected views, exactly as the API does. */
async function masterKey(source: MasterKeySource, version: number): Promise<Buffer> {
  const master: unknown = await source.masterKey(version);
  if (types.isUint8Array(master) && master.length === KEY_BYTES) {
    if (Buffer.isBuffer(master)) return master;
    const copy = Buffer.alloc(KEY_BYTES); // its own allocation, never a slice of the shared pool
    copy.set(master);
    master.fill(0);
    return copy;
  }
  if (ArrayBuffer.isView(master)) {
    new Uint8Array(master.buffer, master.byteOffset, master.byteLength).fill(0);
  }
  throw new CryptoError('CRYPTO_MASTER_KEY_INVALID');
}

function unwrapWith(master: Buffer, tenantId: string, record: StoredDek): Buffer {
  const { keyVersion, wrappedDek } = record;
  try {
    if (readKeyVersion(wrappedDek) !== keyVersion)
      throw new CryptoError('CRYPTO_DEK_UNWRAP_FAILED');
    const ctx = { purpose: 'dek' as const, tenantId, binding: dekBinding(keyVersion) };
    const dek = open(master, ctx, wrappedDek);
    if (dek.length !== KEY_BYTES || dekCheckValue(dek) !== record.dekKcv) {
      dek.fill(0);
      throw new CryptoError('CRYPTO_DEK_UNWRAP_FAILED');
    }
    return dek;
  } catch (error) {
    const stored = error instanceof CryptoError && STORED_DEK_FAULTS.has(error.code);
    throw stored ? new CryptoError('CRYPTO_DEK_UNWRAP_FAILED') : error;
  }
}

const STORED_DEK_FAULTS = new Set<CryptoError['code']>([
  'CRYPTO_AUTH_FAILED',
  'CRYPTO_ENVELOPE_MALFORMED',
]);
