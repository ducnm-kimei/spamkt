// Customer-portal proof codes and secret tokens (S11-03a; CLAUDE.md invariant 7). A proof code is
// six digits; only its keyed digest is stored. The key derives from the tenant authentication secret
// under its own HKDF context, and the HMAC input is domain-separated and length-prefixed, binding
// every field of the proof, so a digest cannot be replayed on another proof, tenant, phone or purpose.
// Session cookies and tickets are 32 random bytes; only their SHA-256 is stored. Never log a code,
// a token or a digest.
import {
  createHash,
  createHmac,
  createSecretKey,
  hkdfSync,
  type KeyObject,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const KEY_CONTEXT = 'customer-proof-code';
const DOMAIN = 'spamkt/customer-proof/v1';
const CODE_PATTERN = /^\d{6}$/;

/** What a proof code is bound to. Optional fields are '' in the digest when absent. */
export interface CustomerCodeBinding {
  readonly tenantId: string;
  readonly codeId: string;
  readonly purpose: string;
  readonly source: string;
  /** Hex of the phone blind index. */
  readonly phoneBidxHex: string;
  readonly senderChannelAccountId?: string;
  readonly lookupUid?: string;
  readonly lookupGlobalId?: string;
  readonly customerAccountId?: string;
  readonly customerId?: string;
  readonly issuedBy?: string;
}

/** The HMAC key of code digests, derived from the access-token secret (never stored). */
export function customerProofKey(jwtSecret: KeyObject): KeyObject {
  const secret = jwtSecret.export();
  const derived = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), KEY_CONTEXT, 32));
  secret.fill(0);
  const key = createSecretKey(derived);
  derived.fill(0);
  return key;
}

const lower = (id: string | undefined) => (id ?? '').toLowerCase();

/** HMAC-SHA-256 over length-prefixed fields: no field boundary can be shifted. */
export function digestCustomerCode(
  key: KeyObject,
  binding: CustomerCodeBinding,
  code: string,
): Buffer {
  if (!CODE_PATTERN.test(code)) throw new TypeError('customer proof code must be six digits');
  const mac = createHmac('sha256', key);
  const fields = [
    DOMAIN,
    lower(binding.tenantId),
    lower(binding.codeId),
    binding.purpose,
    binding.source,
    binding.phoneBidxHex,
    lower(binding.senderChannelAccountId),
    binding.lookupUid ?? '',
    binding.lookupGlobalId ?? '',
    lower(binding.customerAccountId),
    lower(binding.customerId),
    lower(binding.issuedBy),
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
export function codeMatches(
  key: KeyObject,
  binding: CustomerCodeBinding,
  code: string,
  stored: Uint8Array,
): boolean {
  if (!CODE_PATTERN.test(code) || stored.length !== 32) return false;
  return timingSafeEqual(digestCustomerCode(key, binding, code), stored);
}

/** SHA-256 of a secret token string (session cookie, ticket): what the database stores. */
export function digestSecretToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** A fresh 32-byte secret (base64url, 43 characters) and the digest to store. */
export function newSecretToken(): { token: string; digest: Buffer } {
  const token = randomBytes(32).toString('base64url');
  return { token, digest: digestSecretToken(token) };
}

/** CryptoService binding of customer_accounts.phone_enc (S11-05 reuses it). */
export const accountPhoneBinding = (id: string): string => `customer_accounts.phone_enc:${id}`;
/** CryptoService binding of customer_verification_codes.phone_enc. */
export const codePhoneBinding = (id: string): string =>
  `customer_verification_codes.phone_enc:${id}`;
