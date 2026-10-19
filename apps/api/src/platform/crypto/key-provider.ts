// KeyProvider: where envelope encryption gets the master key that wraps tenant data keys
// (architecture.md §8 decision 8). Code depends on the abstract class (also the Nest token), so a KMS
// or a keyring of older master keys can replace ConfigKeyProvider later without touching callers.
// The master key is never logged, serialized or kept by callers longer than one operation.
import { Injectable, type Provider } from '@nestjs/common';
import { type ApiConfig, InjectApiConfig } from '../config/config.module.js';

export class KeyProviderError extends Error {
  override readonly name = 'KeyProviderError';

  constructor(readonly code: 'CRYPTO_MASTER_KEY_UNKNOWN') {
    // Versions are not secret, but the message stays fixed so nothing else ever slips into it.
    super('No master key is available for the requested version');
  }
}

export abstract class KeyProvider {
  /** Version of the master key that wraps new data keys; stored next to each wrapped key. */
  abstract currentVersion(): number;

  /**
   * The 32-byte master key of `version`, as a fresh copy: the caller zeroes it (`fill(0)`) after use
   * and never stores it. Rejects with KeyProviderError for a version this provider does not hold.
   * Asynchronous so a KMS-backed provider fits the same contract.
   */
  abstract masterKey(version: number): Promise<Buffer>;
}

/** Serves the single master key validated by loadApiConfig (env var or secret file). */
@Injectable()
export class ConfigKeyProvider extends KeyProvider {
  // Runtime-private fields: absent from JSON.stringify, spreads, Object.keys and util.inspect.
  readonly #version: number;
  readonly #key: () => Buffer;

  constructor(@InjectApiConfig() config: ApiConfig) {
    super();
    this.#version = config.crypto.masterKeyVersion;
    this.#key = config.crypto.masterKey;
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

  toJSON(): { provider: 'config'; version: number } {
    return { provider: 'config', version: this.#version };
  }
}

/** Nest provider binding KeyProvider to the configured master key (wired into a module by S0-06c). */
export const KEY_PROVIDER: Provider = { provide: KeyProvider, useClass: ConfigKeyProvider };
