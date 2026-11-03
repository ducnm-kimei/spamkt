// Master-key loading is shared with the gateway; API import paths stay compatible.
export {
  type CryptoConfig as ApiCryptoConfig,
  type CryptoConfigResult,
  type BoundedFileRead,
  MASTER_KEY_BYTES,
  MAX_MASTER_KEY_VERSION,
  MAX_KEYRING_ENTRIES,
  DEV_MASTER_KEY,
  isPublicDevKey,
  versionSchema,
  copyKey,
  readBoundedFile,
  readSecretFile,
  decodeKey,
  readKeyring,
  parseCryptoConfig,
} from '@spamkt/shared/crypto';

/**
 * DEV ONLY, publicly known: base64 of the ASCII text "DEV-ONLY-spamkt-platform-totp-00", the
 * development fallback of the platform TOTP key (platform-auth.ts, S1-15f). Refused in production.
 */
export const DEV_PLATFORM_TOTP_KEY = 'REVWLU9OTFktc3BhbWt0LXBsYXRmb3JtLXRvdHAtMDA=';
