// KeyProvider: where envelope encryption gets the master key that wraps tenant data keys
// (architecture.md §8 decision 8). Code depends on the abstract class (also the Nest token), so a KMS
// or a keyring of older master keys can replace ConfigKeyProvider later without touching callers.
// The API is keyring-shaped (every key operation names a version), but only one version is configured
// until the owner decides on keyring/KMS scope (PR #33, question 1): planned rotation that still
// decrypts data wrapped under an older version is not available yet.
// The master key is never logged, serialized or kept by callers longer than one operation.
import { createHmac } from 'node:crypto';
import { Injectable, type Provider } from '@nestjs/common';
import { type ApiConfig, InjectApiConfig } from '../config/config.module.js';

export class KeyProviderError extends Error {
  override readonly name = 'KeyProviderError';

  constructor(readonly code: 'CRYPTO_MASTER_KEY_UNKNOWN' | 'CRYPTO_MASTER_KEY_MISMATCH') {
    // Versions are not secret, but the messages stay fixed so nothing else ever slips into them.
    super(
      code === 'CRYPTO_MASTER_KEY_UNKNOWN'
        ? 'No master key is configured for the requested version (only the current version is)'
        : 'The configured master key does not match the key check value stored for its version',
    );
  }
}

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

export abstract class KeyProvider {
  /** Version of the master key that wraps new data keys; stored next to each wrapped key. */
  abstract currentVersion(): number;

  /**
   * The 32-byte master key of `version`, as a fresh copy in its own 32-byte allocation (so
   * `key.buffer` holds only the key): the caller zeroes it (`fill(0)`) after use and never stores it. Rejects with KeyProviderError for a version this provider does not hold.
   * Asynchronous so a KMS-backed provider fits the same contract.
   */
  abstract masterKey(version: number): Promise<Buffer>;

  /**
   * Key check value (keyCheckValue) of the master key of `version`; not secret. Rejects like
   * masterKey for an unknown version.
   */
  abstract fingerprint(version: number): Promise<string>;
}

/**
 * Serves the single master key validated by loadApiConfig (env var or secret file): every version
 * other than currentVersion() is CRYPTO_MASTER_KEY_UNKNOWN.
 */
@Injectable()
export class ConfigKeyProvider extends KeyProvider {
  // Runtime-private fields: absent from JSON.stringify, spreads, Object.keys and util.inspect.
  readonly #version: number;
  readonly #key: () => Buffer;
  readonly #fingerprint: string;

  constructor(@InjectApiConfig() config: ApiConfig) {
    super();
    this.#version = config.crypto.masterKeyVersion;
    this.#key = config.crypto.masterKey;
    const key = this.#key();
    try {
      this.#fingerprint = keyCheckValue(key);
    } finally {
      key.fill(0);
    }
  }

  currentVersion(): number {
    return this.#version;
  }

  masterKey(version: number): Promise<Buffer> {
    if (version !== this.#version) {
      return Promise.reject(new KeyProviderError('CRYPTO_MASTER_KEY_UNKNOWN'));
    }
    return Promise.resolve(this.#key());
  }

  fingerprint(version: number): Promise<string> {
    if (version !== this.#version) {
      return Promise.reject(new KeyProviderError('CRYPTO_MASTER_KEY_UNKNOWN'));
    }
    return Promise.resolve(this.#fingerprint);
  }

  toJSON(): { provider: 'config'; version: number } {
    return { provider: 'config', version: this.#version };
  }
}

/** Nest provider binding KeyProvider to the configured master key (wired into a module by S0-06c). */
export const KEY_PROVIDER: Provider = { provide: KeyProvider, useClass: ConfigKeyProvider };
