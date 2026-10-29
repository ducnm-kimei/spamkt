// Login OTP code generation and digest (S1-11a; US-TEN-04, CLAUDE.md invariant 7). The code is six
// random digits (crypto.randomInt, leading zeroes kept). Only its keyed digest is stored
// (otp_challenges.code_hash, 32 bytes): a bare hash of six digits is trivially reversible. The key
// derives from the tenant authentication secret under its own HKDF context, and the HMAC input is
// domain-separated and length-prefixed, binding tenant, user, challenge, password-step draft and
// the credential hash, so a digest cannot be replayed on another challenge, and a password reset
// or change (new credential hash) invalidates an outstanding code. Never log a code or a digest.
import {
  createHmac,
  createSecretKey,
  hkdfSync,
  type KeyObject,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { OTP_CODE_LENGTH, OTP_CODE_PATTERN } from '@spamkt/shared';

const KEY_CONTEXT = 'login-otp-code';
const DOMAIN = 'spamkt/login-otp/v1';

/** What a code is bound to. */
export interface OtpBinding {
  readonly tenantId: string;
  readonly userId: string;
  readonly challengeId: string;
  readonly sessionDraftId: string;
  /** The user's current password hash (`credentials`), as stored. */
  readonly credentialHash: string;
}

/** The HMAC key of code digests, derived from the access-token secret (never stored). */
export function otpDigestKey(jwtSecret: KeyObject): KeyObject {
  const secret = jwtSecret.export();
  const derived = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), KEY_CONTEXT, 32));
  secret.fill(0);
  const key = createSecretKey(derived);
  derived.fill(0);
  return key;
}

export function generateOtpCode(): string {
  return randomInt(0, 10 ** OTP_CODE_LENGTH)
    .toString()
    .padStart(OTP_CODE_LENGTH, '0');
}

/** HMAC-SHA-256 over length-prefixed fields: no field boundary can be shifted. */
export function digestOtpCode(key: KeyObject, binding: OtpBinding, code: string): Buffer {
  if (!OTP_CODE_PATTERN.test(code)) throw new TypeError('OTP code must be six digits');
  const mac = createHmac('sha256', key);
  const fields = [
    DOMAIN,
    binding.tenantId,
    binding.userId,
    binding.challengeId,
    binding.sessionDraftId,
    binding.credentialHash,
    code,
  ];
  for (const field of fields) {
    const bytes = Buffer.from(field, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    mac.update(length).update(bytes);
  }
  return mac.digest();
}

/** Constant-time check of a submitted code against the stored digest. A malformed code or a stored
 * value of the wrong size is a plain mismatch. */
export function otpCodeMatches(
  key: KeyObject,
  binding: OtpBinding,
  code: string,
  storedDigest: Uint8Array,
): boolean {
  if (!OTP_CODE_PATTERN.test(code) || storedDigest.length !== 32) return false;
  return timingSafeEqual(digestOtpCode(key, binding, code), storedDigest);
}
