// Tenant login contracts (S1-07c; US-TEN-01, issue #194): the request schema, login identifier
// normalisation and the password-creation policy, shared by the API and the web app.
//
// Identifiers are normalised exactly as users stores them (S1-05, migration 0014): a phone as E.164
// (`+84912345678`; Vietnamese national forms such as `0912 345 678` with VN as the default region),
// an email trimmed and lower-cased. Anything with an `@` is an email, everything else a phone.
// Passwords are never trimmed or normalised. The login schema accepts any password the
// PasswordService can verify (1..1024 UTF-8 bytes, well-formed), so a password set under an older or
// stricter policy keeps working; the creation policy (passwordPolicyIssues) applies only when a
// password is set (activation, reset, change).
// Phone parsing: libphonenumber-js (MIT, pinned exactly), Google's libphonenumber metadata, small
// enough for the browser bundle.
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { z } from 'zod';

/** The users.phone_e164 rule (schema E164_PHONE): +, then 7-15 digits not starting with 0. */
export const E164_PHONE_PATTERN = /^\+[1-9][0-9]{6,14}$/;
/** Region of a phone number written without a country code. */
export const DEFAULT_PHONE_REGION = 'VN';
/** users.email: at most 254 characters, one `@`, no whitespace, lower case. */
export const EMAIL_MAX_LENGTH = 254;
const EMAIL_SHAPE = /^[^@\s]+@[^@\s]+$/;
/** Digits, spaces, `+ ( ) . -` only (after NFKC, so full-width digits count): no letters, no `ext`. */
const PHONE_SHAPE = /^\+?[0-9 ().-]{6,32}$/;
/** Longest password the API hashes or verifies, in UTF-8 bytes (PasswordService). */
export const PASSWORD_MAX_BYTES = 1024;
/** Fewest characters (code points) of a new password (US-TEN-01). */
export const PASSWORD_MIN_LENGTH = 10;

export type LoginIdentifier =
  | { readonly kind: 'phone'; readonly phoneE164: string }
  | { readonly kind: 'email'; readonly email: string };

/** The stored form of an email, or undefined when it cannot be one. */
export function normalizeEmail(input: string): string | undefined {
  const email = input.trim().toLowerCase();
  return email.length <= EMAIL_MAX_LENGTH && EMAIL_SHAPE.test(email) ? email : undefined;
}

/** The E.164 form of a phone number (VN by default), or undefined when it is not a valid one. */
export function normalizePhone(input: string): string | undefined {
  const text = input.normalize('NFKC').trim();
  if (!PHONE_SHAPE.test(text)) return undefined;
  const phone = parsePhoneNumberFromString(text, { defaultCountry: DEFAULT_PHONE_REGION });
  if (phone === undefined || !phone.isValid() || phone.ext !== undefined) return undefined;
  return E164_PHONE_PATTERN.test(phone.number) ? phone.number : undefined;
}

/** A login identifier as typed: an email when it has an `@`, otherwise a phone number. */
export function parseLoginIdentifier(input: string): LoginIdentifier | undefined {
  if (input.includes('@')) {
    const email = normalizeEmail(input);
    return email === undefined ? undefined : { kind: 'email', email };
  }
  const phoneE164 = normalizePhone(input);
  return phoneE164 === undefined ? undefined : { kind: 'phone', phoneE164 };
}

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/** A password the API can hash or verify: non-empty, well-formed UTF-16, at most 1024 bytes. */
export const passwordSchema = z
  .string()
  .min(1)
  .max(PASSWORD_MAX_BYTES)
  .refine((v) => v.isWellFormed() && utf8Length(v) <= PASSWORD_MAX_BYTES);

/**
 * POST /api/auth/login body. A malformed identifier is NOT a validation error: the API answers it
 * like any other failed login (AUTH_INVALID_CREDENTIALS), so the body schema only bounds sizes.
 * Unknown keys are refused: tenant, user or session ids never come from a request body.
 */
export const loginRequestSchema = z.strictObject({
  identifier: z.string().min(1).max(EMAIL_MAX_LENGTH),
  password: passwordSchema,
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

/** Successful login or refresh: the access token (the refresh token travels only in its cookie). */
export const accessTokenResponseSchema = z.strictObject({
  accessToken: z.string().min(1),
  tokenType: z.literal('Bearer'),
  /** Seconds until the access token expires. */
  expiresIn: z.number().int().positive(),
});
export type AccessTokenResponse = z.infer<typeof accessTokenResponseSchema>;

export const PASSWORD_POLICY_ISSUES = [
  'PASSWORD_TOO_SHORT',
  'PASSWORD_TOO_LONG',
  'PASSWORD_MALFORMED',
  'PASSWORD_MATCHES_IDENTIFIER',
] as const;
export type PasswordPolicyIssue = (typeof PASSWORD_POLICY_ISSUES)[number];

/**
 * Why `password` may not be SET for an account with these identifiers (empty: allowed). At least
 * PASSWORD_MIN_LENGTH code points, no upper limit below 64 (1024 bytes), well-formed, and not the
 * account's phone (any written form) or email (any case). Never used to refuse a login.
 */
export function passwordPolicyIssues(
  password: string,
  identifiers: { readonly phoneE164?: string | null; readonly email?: string | null } = {},
): PasswordPolicyIssue[] {
  const issues: PasswordPolicyIssue[] = [];
  if (!password.isWellFormed()) return ['PASSWORD_MALFORMED'];
  if ([...password].length < PASSWORD_MIN_LENGTH) issues.push('PASSWORD_TOO_SHORT');
  if (utf8Length(password) > PASSWORD_MAX_BYTES) issues.push('PASSWORD_TOO_LONG');
  const asPhone = normalizePhone(password);
  const asEmail = normalizeEmail(password);
  if (
    (identifiers.phoneE164 && asPhone === identifiers.phoneE164) ||
    (identifiers.email && asEmail === identifiers.email.toLowerCase())
  ) {
    issues.push('PASSWORD_MATCHES_IDENTIFIER');
  }
  return issues;
}
