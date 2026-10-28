// Mandatory Super Admin TOTP (S1-15g; US-ADM-01, Q-16 (a); CLAUDE.md invariant 7). RFC 6238 over
// RFC 4226 with node:crypto only: HMAC-SHA1, 6 digits, 30-second steps, a 20-byte (160-bit)
// random secret, the RFC's defaults that every authenticator app supports. A code is accepted for
// the current step or one step either side (clock drift, bounded), and only for a step after the
// admin's last consumed one: verify() returns the lowest such matching step, which the caller
// consumes atomically (consumeTotpStep, admins.repository.ts), so one code opens at most one
// session even when replayed concurrently.
//
// Secrets are stored as platform_admins.totp_secret_enc: AES-256-GCM under the versioned platform
// key (PlatformKeyProvider, S1-15f), never a tenant DEK, sealed by the codec of
// platform/crypto/envelope.ts (sealWithAad / openWithAad: same layout, checks and errors) with an
// AAD of its own instead of a tenant's: domain label, binding
// `platform_admins.totp_secret_enc:<admin id>` and key version, length-prefixed. An envelope moved
// to another admin, or a changed version header, fails authentication (CRYPTO_AUTH_FAILED). Old
// envelopes open with their retained key; new ones always use the current key. A new admin's id
// and envelope come from one call (sealForNewAdmin), so the binding cannot be got wrong.
// Secrets, codes, keys and the enrolment URI are never logged; key and secret buffers are zeroed
// after use, and comparisons run in constant time over every window step.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { types } from 'node:util';
import { Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  CryptoError,
  lengthPrefixed,
  MIN_ENVELOPE_BYTES,
  openWithAad,
  readKeyVersion,
  sealWithAad,
} from '../../../platform/crypto/envelope.js';
import { platformAdminIdSchema } from './admins.repository.js';
import { PlatformKeyProvider } from './platform-key-provider.js';

export const TOTP_DIGITS = 6;
export const TOTP_STEP_SECONDS = 30;
/** Accepted steps either side of the current one. */
export const TOTP_WINDOW_STEPS = 1;
export const TOTP_SECRET_BYTES = 20;
const AAD_LABEL = 'spamkt-platform-totp-v1';
const CODE = new RegExp(`^\\d{${TOTP_DIGITS}}$`);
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

/** The AAD of an admin's envelope; a non-canonical id is CRYPTO_INPUT_INVALID. */
function aadFor(adminId: string): (keyVersion: number) => Buffer {
  const parsed = platformAdminIdSchema.safeParse(adminId);
  if (!parsed.success) throw new CryptoError('CRYPTO_INPUT_INVALID');
  const binding = `platform_admins.totp_secret_enc:${parsed.data}`;
  return (keyVersion) => lengthPrefixed([AAD_LABEL, binding, String(keyVersion)]);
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
   * The lowest step after `lastStep` (the admin's last consumed step; null: none) that `code`
   * matches at `unixMs` (current step or one either side), else undefined: a step consumeTotpStep
   * would refuse is never returned. Every candidate step is compared, in constant time.
   */
  verify(
    secret: Uint8Array,
    code: string,
    lastStep: number | null,
    unixMs: number = Date.now(),
  ): number | undefined {
    if (typeof code !== 'string' || !CODE.test(code)) return undefined;
    const given = Buffer.from(code);
    const now = totpStep(unixMs);
    let matched: number | undefined;
    for (let step = now - TOTP_WINDOW_STEPS; step <= now + TOTP_WINDOW_STEPS; step++) {
      if (step < 0) continue;
      const equal = timingSafeEqual(Buffer.from(hotp(secret, step)), given);
      if (equal && matched === undefined && (lastStep === null || step > lastStep)) matched = step;
    }
    return matched;
  }

  /** Encrypts `secret` (TOTP_SECRET_BYTES bytes) for admin `adminId` under the current key. */
  async encryptSecret(adminId: string, secret: Uint8Array): Promise<Buffer> {
    const aad = aadFor(adminId);
    // Only what decryptSecret opens: never seal an envelope that cannot be read back.
    if (!types.isUint8Array(secret) || secret.length !== TOTP_SECRET_BYTES) {
      throw new CryptoError('CRYPTO_INPUT_INVALID');
    }
    const keyVersion = this.keys.currentVersion();
    const key = await this.keys.key(keyVersion);
    try {
      return sealWithAad(key, keyVersion, aad(keyVersion), secret);
    } finally {
      key.fill(0);
    }
  }

  /** A new admin's UUID v7 id and its secret's envelope bound to it: the only way S1-15h gets the
   * id it inserts (insertAdmin), so the envelope always opens for that row. */
  async sealForNewAdmin(secret: Uint8Array): Promise<{ id: string; totpSecretEnc: Buffer }> {
    const id = uuidv7();
    return { id, totpSecretEnc: await this.encryptSecret(id, secret) };
  }

  /**
   * The secret of admin `adminId` from its envelope, under the key of the version in its header
   * (current or retained; unknown: KeyProviderError). Not exactly one secret long:
   * CRYPTO_ENVELOPE_MALFORMED (an empty plaintext too). Tampering, another admin's envelope or a
   * changed header: CRYPTO_AUTH_FAILED. The caller zeroes the result after use.
   */
  async decryptSecret(adminId: string, envelope: Buffer): Promise<Buffer> {
    const aad = aadFor(adminId);
    const keyVersion = readKeyVersion(envelope);
    if (envelope.length !== MIN_ENVELOPE_BYTES + TOTP_SECRET_BYTES) {
      throw new CryptoError('CRYPTO_ENVELOPE_MALFORMED');
    }
    const key = await this.keys.key(keyVersion);
    try {
      return openWithAad(key, envelope, aad);
    } finally {
      key.fill(0);
    }
  }

  /** verify() on the decrypted secret of admin `adminId`; the secret is zeroed afterwards. */
  async verifyEncrypted(
    adminId: string,
    envelope: Buffer,
    code: string,
    lastStep: number | null,
    unixMs: number = Date.now(),
  ): Promise<number | undefined> {
    const secret = await this.decryptSecret(adminId, envelope);
    try {
      return this.verify(secret, code, lastStep, unixMs);
    } finally {
      secret.fill(0);
    }
  }
}
