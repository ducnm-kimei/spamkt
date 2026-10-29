// Credential links (S1-10a; US-TEN-01, US-TEN-06; CLAUDE.md invariants 3, 7 and 8): the one-time
// activation (invited account) and password-reset links a manager issues, and the public request
// that consumes one. Strict contracts: the tenant comes only from the resolved Host and the user
// and purpose only from the stored token, so no field here can name a tenant, user, purpose,
// redirect or origin. The raw token travels only inside the link's `#` fragment (never sent to a
// server in a URL) and in the consume body; it is never logged, audited or stored (SHA-256 only).
import { z } from 'zod';
import { passwordSchema } from './auth.ts';
import type { ErrorCode } from './errors.ts';

export const CREDENTIAL_TOKEN_PURPOSES = ['activation', 'password_reset'] as const;
export type CredentialTokenPurpose = (typeof CREDENTIAL_TOKEN_PURPOSES)[number];

/** Random bytes of a token; the link carries them as base64url (43 characters, no padding). */
export const CREDENTIAL_TOKEN_BYTES = 32;
/** Lifetime of each link, in seconds: 72 hours to activate, 1 hour to reset. */
export const CREDENTIAL_TOKEN_TTL_SECONDS = Object.freeze({
  activation: 72 * 3600,
  password_reset: 3600,
} satisfies Record<CredentialTokenPurpose, number>);

/** Business error codes of credential links (errors.ts: modules own their codes). */
export const CREDENTIAL_TOKEN_ERROR_CODES = {
  /** 400 consume: unknown, malformed, wrong-tenant, superseded, expired or already used token, all
   * alike: never says which, nor whether the user exists. */
  CREDENTIAL_TOKEN_INVALID: 'CREDENTIAL_TOKEN_INVALID',
  /** 409 issue: the account's status does not allow this link (activation needs an invited
   * account, reset an active one); a disabled account is enabled through the explicit flow. */
  CREDENTIAL_LINK_STATE_CONFLICT: 'CREDENTIAL_LINK_STATE_CONFLICT',
} as const satisfies Record<string, ErrorCode>;
export type CredentialTokenErrorCode =
  (typeof CREDENTIAL_TOKEN_ERROR_CODES)[keyof typeof CREDENTIAL_TOKEN_ERROR_CODES];

/** Canonical base64url of exactly 32 bytes: 43 characters whose last one carries only zero bits,
 * so one byte string has one spelling (the digest is taken over the decoded bytes). */
// 32 bytes = 256 bits = 42 full sextets + 4 bits: the last character's low 2 bits must be zero
// (the last-character set below is for that remainder; the test ties both to the byte count).
const TOKEN_CHARS = Math.ceil((CREDENTIAL_TOKEN_BYTES * 8) / 6);
export const CREDENTIAL_TOKEN_PATTERN = new RegExp(
  `^[A-Za-z0-9_-]{${TOKEN_CHARS - 1}}[AEIMQUYcgkosw048]$`,
);
export const credentialTokenSchema = z.string().regex(CREDENTIAL_TOKEN_PATTERN);

/** POST /api/auth/credential-token/consume body (public). The new password's creation policy is
 * checked by the service; the response is 204 and opens no session. */
export const credentialTokenConsumeRequestSchema = z.strictObject({
  token: credentialTokenSchema,
  newPassword: passwordSchema,
});
export type CredentialTokenConsumeRequest = z.infer<typeof credentialTokenConsumeRequestSchema>;

/** Body of POST /api/users/:id/activation-link and /password-reset-link: none. The purpose is the
 * route, the user the path, the tenant the caller's session; nothing else may be sent. */
export const credentialLinkRequestSchema = z.strictObject({});

const isLocalHost = (host: string) => host === 'localhost' || host.endsWith('.localhost');
const isCredentialLink = (link: string) => {
  const hash = link.indexOf('#');
  if (hash < 0 || !CREDENTIAL_TOKEN_PATTERN.test(link.slice(hash + 1))) return false;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '') return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLocalHost(url.hostname));
};

/** What an issuing call returns, once, with Cache-Control: no-store; no endpoint retrieves it
 * again. The link is built from the tenant's own origin and ends in `#<token>`. */
export const credentialLinkResponseSchema = z.strictObject({
  link: z.string().max(2048).refine(isCredentialLink),
  expiresAt: z.iso.datetime(),
});
export type CredentialLinkResponse = z.infer<typeof credentialLinkResponseSchema>;
