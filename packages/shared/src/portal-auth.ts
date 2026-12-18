import { z } from 'zod';
import { isWellFormedText, passwordPolicyIssues, passwordSchema } from './auth.ts';

// S11-03a: customer portal authentication contract (blocks for S11-03b/c/d).
export const PORTAL_SESSION_COOKIE = 'spa_portal';
export const PORTAL_SESSION_COOKIE_PATH = '/api/portal';
export const PORTAL_SESSION_TTL_SECONDS = 90 * 24 * 3600;

export const PORTAL_AUTH_PURPOSES = ['register', 'reset'] as const;
export type PortalAuthPurpose = (typeof PORTAL_AUTH_PURPOSES)[number];

export const PORTAL_AUTH_ERROR_CODES = {
  PORTAL_SESSION_INVALID: 'PORTAL_SESSION_INVALID',
  PORTAL_LOGIN_FAILED: 'PORTAL_LOGIN_FAILED',
  PORTAL_PROOF_INVALID: 'PORTAL_PROOF_INVALID',
  PORTAL_REGISTER_UNAVAILABLE: 'PORTAL_REGISTER_UNAVAILABLE',
  PORTAL_ACCOUNT_EXISTS: 'PORTAL_ACCOUNT_EXISTS',
  PORTAL_TERMS_OUTDATED: 'PORTAL_TERMS_OUTDATED',
  PORTAL_CURRENT_PASSWORD_INVALID: 'PORTAL_CURRENT_PASSWORD_INVALID',
} as const;

const phone = z.string().trim().min(1).max(32);
const purpose = z.enum(PORTAL_AUTH_PURPOSES);
// A 32-byte secret in base64url (no padding).
const TICKET = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const portalAuthStartRequestSchema = z.strictObject({ phone, purpose });
export const portalAuthStartResponseSchema = z.strictObject({ status: z.literal('accepted') });

export const portalAuthVerifyRequestSchema = z.strictObject({
  phone,
  purpose,
  code: z.string().regex(/^\d{6}$/),
});
export const portalAuthVerifyResponseSchema = z.strictObject({
  ticket: TICKET,
  purpose,
  expiresAt: z.iso.datetime(),
});

export const portalAuthLoginRequestSchema = z.strictObject({ phone, password: passwordSchema });

export const portalAuthResetRequestSchema = z.strictObject({
  ticket: TICKET,
  password: passwordSchema.refine((p) => passwordPolicyIssues(p).length === 0),
});

// S13-07a: a signed-in customer changes the password (the current one is the proof).
export const portalAuthChangePasswordRequestSchema = z.strictObject({
  currentPassword: passwordSchema,
  newPassword: portalAuthResetRequestSchema.shape.password,
});

// S11-05b: register with a `register` ticket. Strict: the customer, phone, UID and globalId come from
// the proof, never from the body. No transform: the schema is rendered by z.toJSONSchema.
const registerFullName = z
  .string()
  .trim()
  .refine((s) => isWellFormedText(s) && !s.includes('\u0000'), 'NUL or lone surrogate')
  .refine((s) => [...s].length >= 1 && [...s].length <= 200);
export const portalAuthRegisterRequestSchema = z.strictObject({
  ticket: TICKET,
  fullName: registerFullName,
  password: portalAuthResetRequestSchema.shape.password,
  termsVersion: z.string().min(1).max(50),
  acceptTerms: z.literal(true),
});

export const portalMeResponseSchema = z.strictObject({
  account: z.strictObject({ phoneMasked: z.string(), termsVersion: z.string() }),
  customer: z.strictObject({ displayName: z.string().nullable() }),
});

export type PortalAuthStartRequest = z.infer<typeof portalAuthStartRequestSchema>;
export type PortalAuthStartResponse = z.infer<typeof portalAuthStartResponseSchema>;
export type PortalAuthVerifyRequest = z.infer<typeof portalAuthVerifyRequestSchema>;
export type PortalAuthVerifyResponse = z.infer<typeof portalAuthVerifyResponseSchema>;
export type PortalAuthLoginRequest = z.infer<typeof portalAuthLoginRequestSchema>;
export type PortalAuthResetRequest = z.infer<typeof portalAuthResetRequestSchema>;
export type PortalAuthChangePasswordRequest = z.infer<typeof portalAuthChangePasswordRequestSchema>;
export type PortalAuthRegisterRequest = z.infer<typeof portalAuthRegisterRequestSchema>;
export type PortalMeResponse = z.infer<typeof portalMeResponseSchema>;
