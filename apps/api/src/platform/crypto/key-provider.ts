// KeyProvider: where envelope encryption gets the master key that wraps tenant data keys
// (architecture.md §8 decision 8). Code depends on the abstract class (also the Nest token), so a KMS
// can replace ConfigKeyProvider later without touching callers.
// The API is keyring-shaped (every key operation names a version). ConfigKeyProvider wraps new keys
// only with the current version and unwraps older ones from the optional retained keyring
// (CRYPTO_MASTER_KEYRING_FILE, owner decisions 3 and 5(a) on #43: no KMS, no cache, master-key
// changes by a separate deployment job; procedure in docs/plan/crypto-key-lifecycle.md).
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
        ? 'No master key is configured for the requested version (neither current nor retained)'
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
 * Serves the master keys validated by loadApiConfig: the current one (env var or secret file) and the
 * retained older ones (keyring file). Any other version is CRYPTO_MASTER_KEY_UNKNOWN. Only
 * currentVersion() wraps new keys; a retained version only unwraps what is stored under it.
 */
@Injectable()
export class ConfigKeyProvider extends KeyProvider {
  // Runtime-private fields: absent from JSON.stringify, spreads, Object.keys and util.inspect.
  readonly #version: number;
  readonly #key: () => Buffer;
  readonly #historical: (version: number) => Buffer | undefined;
  /** Key check value of every version served (current and retained); not secret. */
  readonly #fingerprints = new Map<number, string>();

  constructor(@InjectApiConfig() config: ApiConfig) {
    super();
    this.#version = config.crypto.masterKeyVersion;
    this.#key = config.crypto.masterKey;
    this.#historical = config.crypto.historicalMasterKey;
    for (const version of [...config.crypto.historicalMasterKeyVersions, this.#version]) {
      const key = this.#copy(version);
      if (key === undefined) throw new KeyProviderError('CRYPTO_MASTER_KEY_UNKNOWN');
      try {
        this.#fingerprints.set(version, keyCheckValue(key));
      } finally {
        key.fill(0);
      }
    }
  }

  /** A fresh copy of the key of `version`; the current version never comes from the keyring. */
  #copy(version: number): Buffer | undefined {
    return version === this.#version ? this.#key() : this.#historical(version);
  }

  currentVersion(): number {
    return this.#version;
  }

  masterKey(version: number): Promise<Buffer> {
    const key = this.#fingerprints.has(version) ? this.#copy(version) : undefined;
    if (key === undefined) {
      return Promise.reject(new KeyProviderError('CRYPTO_MASTER_KEY_UNKNOWN'));
    }
    return Promise.resolve(key);
  }

  fingerprint(version: number): Promise<string> {
    const fingerprint = this.#fingerprints.get(version);
    if (fingerprint === undefined) {
      return Promise.reject(new KeyProviderError('CRYPTO_MASTER_KEY_UNKNOWN'));
    }
    return Promise.resolve(fingerprint);
  }

  toJSON(): { provider: 'config'; version: number } {
    return { provider: 'config', version: this.#version };
  }
}

/** Nest provider binding KeyProvider to the configured master key (wired into a module by S0-06c). */
export const KEY_PROVIDER: Provider = { provide: KeyProvider, useClass: ConfigKeyProvider };
