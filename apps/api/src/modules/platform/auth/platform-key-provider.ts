// Where the Super Admin TOTP encryption (S1-15g) gets its keys (S1-15f; Q-16 (a); CLAUDE.md
// invariant 7): the KeyProvider contract of platform/crypto/key-provider.ts (versioned, fresh
// copies, asynchronous so a KMS fits), bound to the platform keys of PLATFORM_TOTP_KEY_* only. A
// DI token of its own, not a KeyProvider subclass: tenant code asking for KeyProvider can never be
// handed a platform key, and this provider never serves a tenant master key. The keys are never
// logged, serialized or kept by callers longer than one operation.
import { Injectable, type Provider } from '@nestjs/common';
import { type ApiConfig, InjectApiConfig } from '../../../platform/config/config.module.js';
import { keyCheckValue, KeyProviderError } from '../../../platform/crypto/key-provider.js';

/** Domain-separation label of the platform key check value (never the tenant label). */
const PLATFORM_KCV_LABEL = 'spamkt-platform-totp-kcv';

/** Missing platform settings: the api always has them (loadApiConfig, APP_ROLE=api). */
export class PlatformKeyConfigError extends Error {
  override readonly name = 'PlatformKeyConfigError';
  constructor() {
    super('the platform authentication settings are not configured (APP_ROLE=api only)');
  }
}

export abstract class PlatformKeyProvider {
  /** Version of the key encrypting new TOTP secrets; stored in each envelope header. */
  abstract currentVersion(): number;
  /** The 32-byte key of `version` as a fresh copy (the caller zeroes it after use); rejects with
   * KeyProviderError CRYPTO_MASTER_KEY_UNKNOWN for a version this provider does not hold. */
  abstract key(version: number): Promise<Buffer>;
  /** Non-secret key check value of the key of `version` (platform label); rejects like key(). */
  abstract fingerprint(version: number): Promise<string>;
}

/** Serves the current platform TOTP key and the retained older ones validated by loadApiConfig. */
@Injectable()
export class ConfigPlatformKeyProvider extends PlatformKeyProvider {
  // Runtime-private fields: absent from JSON.stringify, spreads, Object.keys and util.inspect.
  readonly #version: number;
  readonly #copy: (version: number) => Buffer | undefined;
  readonly #fingerprints = new Map<number, string>();

  constructor(@InjectApiConfig() config: ApiConfig) {
    super();
    if (config.platformAuth === undefined) throw new PlatformKeyConfigError();
    // Only the TOTP key sources: the provider never holds the signing secret.
    const { totpKeyVersion, totpKey, historicalTotpKey, historicalTotpKeyVersions } =
      config.platformAuth;
    this.#version = totpKeyVersion;
    this.#copy = (version) => (version === totpKeyVersion ? totpKey() : historicalTotpKey(version));
    for (const version of [...historicalTotpKeyVersions, totpKeyVersion]) {
      const key = this.#copy(version);
      if (key === undefined) throw new KeyProviderError('CRYPTO_MASTER_KEY_UNKNOWN');
      try {
        this.#fingerprints.set(version, keyCheckValue(key, PLATFORM_KCV_LABEL));
      } finally {
        key.fill(0);
      }
    }
  }

  currentVersion(): number {
    return this.#version;
  }

  key(version: number): Promise<Buffer> {
    const key = this.#fingerprints.has(version) ? this.#copy(version) : undefined;
    if (key === undefined) return Promise.reject(new KeyProviderError('CRYPTO_MASTER_KEY_UNKNOWN'));
    return Promise.resolve(key);
  }

  fingerprint(version: number): Promise<string> {
    const fingerprint = this.#fingerprints.get(version);
    if (fingerprint === undefined) {
      return Promise.reject(new KeyProviderError('CRYPTO_MASTER_KEY_UNKNOWN'));
    }
    return Promise.resolve(fingerprint);
  }

  toJSON(): { provider: 'platform-config'; version: number } {
    return { provider: 'platform-config', version: this.#version };
  }
}

/** Nest provider binding PlatformKeyProvider (wired into the platform auth module by S1-15m). */
export const PLATFORM_KEY_PROVIDER: Provider = {
  provide: PlatformKeyProvider,
  useClass: ConfigPlatformKeyProvider,
};
