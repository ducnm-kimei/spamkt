// Tenant login contracts (S1-07c; US-TEN-01, issue #194): the request schema, login identifier
// normalisation and the password-creation policy, shared by the API and the web app.
//
// Identifiers are normalised exactly as users stores them (S1-05, migration 0014): a phone as E.164
// (`+84912345678`; Vietnamese national forms such as `0912 345 678` with VN as the default region),
// an email NFKC-normalised, trimmed and lower-cased. Anything with an `@` (after NFKC, so `＠` too)
// is an email, everything else a phone. Passwords are never trimmed or normalised. The login schema
// accepts any password the PasswordService can verify (isAcceptablePassword, the one predicate of
// both), so a password set under an older or stricter policy keeps working; the creation policy
// (passwordPolicyIssues) applies only when a password is set (activation, reset, change).
//
// Phone parsing: libphonenumber-js (MIT, pinned exactly) with its default "min" metadata, small
// enough for the browser bundle. With that metadata isValid() checks that the number has a POSSIBLE
// length for its country (VN mobile: 9 national digits), not that the prefix is assigned. It is
// still stricter than the users.phone_e164 CHECK (any + and 7-15 digits), so every path that STORES
// a phone (staff creation, S1-13) must store normalizePhone's result: then every stored number is
// one this function produces, and login by phone finds it.
// Runs in browsers targeting ES2022: no String.prototype.isWellFormed (ES2024).
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { z } from 'zod';
import type { ErrorCode } from './errors.ts';

/** Business error codes of tenant authentication (errors.ts: modules own their codes). */
export const AUTH_ERROR_CODES = {
  /** 401 login: wrong password, unknown identifier, other tenant, invited, disabled, locked or
   * suspended, all alike (issue #194): never says which. */
  AUTH_INVALID_CREDENTIALS: 'AUTH_INVALID_CREDENTIALS',
  /** 429 login: too many failed attempts from this address; Retry-After gives the wait. */
  AUTH_TOO_MANY_ATTEMPTS: 'AUTH_TOO_MANY_ATTEMPTS',
  /** 401: no, invalid or revoked access token, or one of another tenant. */
  AUTH_UNAUTHENTICATED: 'AUTH_UNAUTHENTICATED',
  /** 401: the access token expired; the client refreshes and retries once. */
  AUTH_TOKEN_EXPIRED: 'AUTH_TOKEN_EXPIRED',
  /** 401 refresh: missing, unknown, expired, reused or revoked refresh token; log in again. */
  AUTH_REFRESH_INVALID: 'AUTH_REFRESH_INVALID',
  /** 400 password change: the current password is wrong (not a session problem: stays 400). */
  CURRENT_PASSWORD_INVALID: 'CURRENT_PASSWORD_INVALID',
  /** 400 password change: the new password breaks the creation policy; detail lists the issues. */
  PASSWORD_POLICY: 'PASSWORD_POLICY',
  /** 400 password change: the new password equals the current one. */
  PASSWORD_UNCHANGED: 'PASSWORD_UNCHANGED',
  /** 409 password change: the password changed between the check and the commit; retry. */
  PASSWORD_CHANGED_CONCURRENTLY: 'PASSWORD_CHANGED_CONCURRENTLY',
} as const satisfies Record<string, ErrorCode>;
export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[keyof typeof AUTH_ERROR_CODES];

/** The users.phone_e164 rule (schema E164_PHONE, kept equal by a test): +, then 7-15 digits not
 * starting with 0. */
export const E164_PHONE_PATTERN = /^\+[1-9][0-9]{6,14}$/;
/** Region of a phone number written without a country code. */
export const DEFAULT_PHONE_REGION = 'VN';
/** users.email: at most 254 characters (code points, as char_length counts them), one `@`, no
 * whitespace, lower case. */
export const EMAIL_MAX_LENGTH = 254;
const EMAIL_SHAPE = /^[^@\s]+@[^@\s]+$/;
/** Digits, spaces, `+ ( ) . -` only (after NFKC, so full-width digits count): no letters, hence no
 * extension and no surrounding text. */
const PHONE_SHAPE = /^\+?[0-9 ().-]{6,32}$/;
/** Longest password the API hashes or verifies, in UTF-8 bytes (PasswordService uses this). */
export const PASSWORD_MAX_BYTES = 1024;
/** Fewest characters (code points) of a new password (US-TEN-01). */
export const PASSWORD_MIN_LENGTH = 10;

export type LoginIdentifier =
  | { readonly kind: 'phone'; readonly phoneE164: string }
  | { readonly kind: 'email'; readonly email: string };

const codePointLength = (text: string) => [...text].length;

/** Whether `text` has no lone UTF-16 surrogate (what String.prototype.isWellFormed tells, without
 * ES2024). A lone surrogate becomes U+FFFD in UTF-8, so two such passwords would hash alike. */
export function isWellFormedText(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xdc00 && unit <= 0xdfff) return false; // a trail surrogate without its lead
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1); // NaN past the end
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    }
  }
  return true;
}

/** UTF-8 length of `text`, counted from its code points without encoding it. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** A password the API can hash or verify: a non-empty, well-formed string of at most
 * PASSWORD_MAX_BYTES UTF-8 bytes. The one predicate of the login schema and PasswordService. */
export const isAcceptablePassword = (password: unknown): password is string =>
  typeof password === 'string' &&
  password.length > 0 &&
  isWellFormedText(password) &&
  utf8ByteLength(password) <= PASSWORD_MAX_BYTES;

/** The stored form of an email (NFKC, trimmed, lower-cased), or undefined when it cannot be one. */
export function normalizeEmail(input: string): string | undefined {
  const email = input.normalize('NFKC').trim().toLowerCase();
  return codePointLength(email) <= EMAIL_MAX_LENGTH && EMAIL_SHAPE.test(email) ? email : undefined;
}

/** The E.164 form of a phone number (VN by default) of a possible length, or undefined. */
export function normalizePhone(input: string): string | undefined {
  const text = input.normalize('NFKC').trim();
  if (!PHONE_SHAPE.test(text)) return undefined;
  const phone = parsePhoneNumberFromString(text, { defaultCountry: DEFAULT_PHONE_REGION });
  return phone?.isValid() ? phone.number : undefined;
}

/** A login identifier as typed (NFKC first, so a full-width `＠` counts): an email when it has an
 * `@`, otherwise a phone number. */
export function parseLoginIdentifier(input: string): LoginIdentifier | undefined {
  const text = input.normalize('NFKC');
  if (text.includes('@')) {
    const email = normalizeEmail(text);
    return email === undefined ? undefined : { kind: 'email', email };
  }
  const phoneE164 = normalizePhone(text);
  return phoneE164 === undefined ? undefined : { kind: 'phone', phoneE164 };
}

/** A password the API can hash or verify (isAcceptablePassword); never trimmed. */
export const passwordSchema = z.string().refine(isAcceptablePassword);

/**
 * POST /api/auth/login body. A malformed identifier is NOT a validation error: the API answers it
 * like any other failed login (AUTH_INVALID_CREDENTIALS), so the body schema only bounds sizes
 * (after trimming, in code points like the stored email). Unknown keys are refused: tenant, user or
 * session ids never come from a request body.
 */
export const loginRequestSchema = z.strictObject({
  identifier: z
    .string()
    .trim()
    .min(1)
    .refine((v) => codePointLength(v) <= EMAIL_MAX_LENGTH),
  password: passwordSchema,
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

/** POST /api/me/password body. The new password's creation policy is checked by the service. */
export const passwordChangeRequestSchema = z.strictObject({
  currentPassword: passwordSchema,
  newPassword: passwordSchema,
});
export type PasswordChangeRequestBody = z.infer<typeof passwordChangeRequestSchema>;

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
  if (!isWellFormedText(password)) return ['PASSWORD_MALFORMED'];
  const issues: PasswordPolicyIssue[] = [];
  if (codePointLength(password) < PASSWORD_MIN_LENGTH) issues.push('PASSWORD_TOO_SHORT');
  if (utf8ByteLength(password) > PASSWORD_MAX_BYTES) issues.push('PASSWORD_TOO_LONG');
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
