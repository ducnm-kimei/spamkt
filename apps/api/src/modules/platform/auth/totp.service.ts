// Mandatory Super Admin TOTP (S1-15g; US-ADM-01, Q-16 (a); CLAUDE.md invariant 7). RFC 6238 over
// RFC 4226 with node:crypto only: HMAC-SHA1, 6 digits, 30-second steps, a 20-byte (160-bit)
// random secret, the RFC's defaults that every authenticator app supports. A code is accepted for
// the current step or one step either side (clock drift, bounded); verify() returns the matched
// step and the caller consumes it atomically (consumeTotpStep, admins.repository.ts), so one code
// opens at most one session even when replayed concurrently.
//
// Secrets are stored as platform_admins.totp_secret_enc: AES-256-GCM under the versioned platform
// key (PlatformKeyProvider, S1-15f), never a tenant DEK, in the envelope layout of
// platform/crypto/envelope.ts (key version || nonce || ciphertext || tag). The tenant codec binds
// a tenant id, so this one has an AAD of its own: domain label, binding
// `platform_admins.totp_secret_enc:<admin id>` and key version, length-prefixed. An envelope moved
// to another admin, or a changed version header, fails authentication (CRYPTO_AUTH_FAILED). Old
// envelopes open with their retained key; new ones always use the current key.
// Secrets, codes, keys and the enrolment URI are never logged; key and secret buffers are zeroed
// after use, and comparisons run in constant time over every window step.
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  type DecipherGCM,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { tenantIdSchema } from '@spamkt/shared';
import {
  CryptoError,
  lengthPrefixed,
  NONCE_BYTES,
  readKeyVersion,
  TAG_BYTES,
  VERSION_BYTES,
} from '../../../platform/crypto/envelope.js';
import { PlatformKeyProvider } from './platform-key-provider.js';

export const TOTP_DIGITS = 6;
export const TOTP_STEP_SECONDS = 30;
/** Accepted steps either side of the current one. */
export const TOTP_WINDOW_STEPS = 1;
export const TOTP_SECRET_BYTES = 20;
const AAD_LABEL = 'spamkt-platform-totp-v1';
const HEADER_BYTES = VERSION_BYTES + NONCE_BYTES;
const CODE = /^\d{6}$/;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** The RFC 6238 time step of `unixMs`. */
export const totpStep = (unixMs: number) => Math.floor(unixMs / 1000 / TOTP_STEP_SECONDS);

/** RFC 4226 HOTP value of `counter`, as TOTP_DIGITS zero-padded digits. */
export function hotp(secret: Uint8Array, counter: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(message).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  mac.fill(0);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

/** RFC 4648 base32 without padding (the otpauth `secret` parameter). */
export function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

const aadOf = (adminId: string, keyVersion: number) =>
  lengthPrefixed([AAD_LABEL, `platform_admins.totp_secret_enc:${adminId}`, String(keyVersion)]);

/** A canonical admin id (lower-case UUID); anything else is CRYPTO_INPUT_INVALID. */
function adminIdOf(adminId: string): string {
  const parsed = tenantIdSchema.safeParse(adminId);
  if (!parsed.success) throw new CryptoError('CRYPTO_INPUT_INVALID');
  return parsed.data.toLowerCase();
}

@Injectable()
export class TotpService {
  constructor(private readonly keys: PlatformKeyProvider) {}

  /** A fresh random secret (enrolment, S1-15h). The caller zeroes it once encrypted. */
  generateSecret(): Buffer {
    return randomBytes(TOTP_SECRET_BYTES);
  }

  /** The otpauth:// URI an authenticator app scans; shown once at enrolment, never stored or logged. */
  enrollmentUri(secret: Uint8Array, account: string): string {
    const label = encodeURIComponent(`spamkt:${account}`);
    const query = `secret=${base32(secret)}&issuer=spamkt&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
    return `otpauth://totp/${label}?${query}`;
  }

  /**
   * The step `code` matches at `unixMs` (current step or one either side), else undefined.
   * Every candidate step is compared, in constant time, whatever matches first.
   */
  verify(secret: Uint8Array, code: string, unixMs: number = Date.now()): number | undefined {
    if (typeof code !== 'string' || !CODE.test(code)) return undefined;
    const given = Buffer.from(code);
    const now = totpStep(unixMs);
    let matched: number | undefined;
    for (let step = now - TOTP_WINDOW_STEPS; step <= now + TOTP_WINDOW_STEPS; step++) {
      if (step < 0) continue;
      if (timingSafeEqual(Buffer.from(hotp(secret, step)), given) && matched === undefined) {
        matched = step;
      }
    }
    return matched;
  }

  /** Encrypts `secret` for admin `adminId` under the current platform key. */
  async encryptSecret(adminId: string, secret: Uint8Array): Promise<Buffer> {
    const id = adminIdOf(adminId);
    const keyVersion = this.keys.currentVersion();
    const key = await this.keys.key(keyVersion);
    try {
      const header = Buffer.alloc(HEADER_BYTES);
      header.writeUInt32BE(keyVersion, 0);
      randomBytes(NONCE_BYTES).copy(header, VERSION_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, header.subarray(VERSION_BYTES), {
        authTagLength: TAG_BYTES,
      });
      cipher.setAAD(aadOf(id, keyVersion));
      const body = Buffer.concat([cipher.update(secret), cipher.final()]);
      return Buffer.concat([header, body, cipher.getAuthTag()]);
    } catch {
      throw new CryptoError('CRYPTO_OPERATION_FAILED');
    } finally {
      key.fill(0);
    }
  }

  /**
   * The secret of admin `adminId` from its envelope, under the key of the version in its header
   * (current or retained; unknown: KeyProviderError). Tampering, another admin's envelope or a
   * changed header: CRYPTO_AUTH_FAILED. The caller zeroes the result after use.
   */
  async decryptSecret(adminId: string, envelope: Buffer): Promise<Buffer> {
    const id = adminIdOf(adminId);
    const keyVersion = readKeyVersion(envelope);
    if (envelope.length <= HEADER_BYTES + TAG_BYTES) {
      throw new CryptoError('CRYPTO_ENVELOPE_MALFORMED');
    }
    const key = await this.keys.key(keyVersion);
    const tagStart = envelope.length - TAG_BYTES;
    let secret: Buffer;
    let decipher: DecipherGCM;
    try {
      decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        envelope.subarray(VERSION_BYTES, HEADER_BYTES),
        { authTagLength: TAG_BYTES },
      );
      decipher.setAAD(aadOf(id, keyVersion));
      decipher.setAuthTag(envelope.subarray(tagStart));
      secret = decipher.update(envelope.subarray(HEADER_BYTES, tagStart));
    } catch {
      key.fill(0);
      throw new CryptoError('CRYPTO_OPERATION_FAILED'); // a setup fault, not tampered data
    }
    try {
      decipher.final(); // GCM: only the tag check
      return secret;
    } catch {
      secret.fill(0); // unauthenticated plaintext never leaves
      throw new CryptoError('CRYPTO_AUTH_FAILED');
    } finally {
      key.fill(0);
    }
  }

  /** verify() on the decrypted secret of admin `adminId`; the secret is zeroed afterwards. */
  async verifyEncrypted(
    adminId: string,
    envelope: Buffer,
    code: string,
    unixMs: number = Date.now(),
  ): Promise<number | undefined> {
    const secret = await this.decryptSecret(adminId, envelope);
    try {
      return this.verify(secret, code, unixMs);
    } finally {
      secret.fill(0);
    }
  }
}
