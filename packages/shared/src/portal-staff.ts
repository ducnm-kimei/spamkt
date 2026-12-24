import { z } from 'zod';
import { PORTAL_AUTH_PURPOSES } from './portal-auth.ts';

// S11-06a: staff counter code, session revoke and app status contract for one customer.
export const PORTAL_STAFF_ERROR_CODES = {
  PORTAL_CUSTOMER_NO_PHONE: 'PORTAL_CUSTOMER_NO_PHONE',
  PORTAL_PHONE_REQUIRED: 'PORTAL_PHONE_REQUIRED',
  PORTAL_CODE_NOT_APPLICABLE: 'PORTAL_CODE_NOT_APPLICABLE',
  PORTAL_CODE_UNAVAILABLE: 'PORTAL_CODE_UNAVAILABLE',
  PORTAL_CONFIRM_MISMATCH: 'PORTAL_CONFIRM_MISMATCH',
  PORTAL_CONVERSATION_NOT_ELIGIBLE: 'PORTAL_CONVERSATION_NOT_ELIGIBLE',
  PORTAL_CHANNEL_UNAVAILABLE: 'PORTAL_CHANNEL_UNAVAILABLE',
} as const;

// S24-03a2: the issue reply never carries the code; Owner/Manager read it through the audited reveal.
export const PORTAL_STAFF_CODE_MASKED = 'XXXXXX' as const;

// S24-03a3: how the gateway delivery of a code sent from a conversation ended.
export const PORTAL_DELIVERY_RESULTS = ['sent', 'not_sent', 'unknown'] as const;
export type PortalDeliveryResult = (typeof PORTAL_DELIVERY_RESULTS)[number];

export const PORTAL_STAFF_STATES = ['available', 'disabled', 'suspended'] as const;
export type PortalStaffState = (typeof PORTAL_STAFF_STATES)[number];

const uuid = z.uuid();
const purpose = z.enum(PORTAL_AUTH_PURPOSES);

export const portalStaffStatusSchema = z.strictObject({
  state: z.enum(PORTAL_STAFF_STATES),
  hasAccount: z.boolean(),
  used: z.boolean(),
  lastLoginAt: z.iso.datetime().nullable(),
  liveSessions: z.int().min(0),
  phones: z.array(z.strictObject({ identityId: uuid, masked: z.string() })).max(20),
});

export const portalStaffCodeBodySchema = z.strictObject({
  purpose,
  phoneIdentityId: uuid.optional(),
});

export const portalStaffCodeSchema = z.strictObject({
  codeId: uuid,
  purpose,
  expiresAt: z.iso.datetime(),
  masked: z.literal(PORTAL_STAFF_CODE_MASKED),
  phoneMasked: z.string(),
});

export const portalConversationCodeBodySchema = z.strictObject({
  purpose,
  confirmedCustomerId: uuid,
  phoneIdentityId: uuid.optional(),
});

export const portalConversationCodeSchema = z.strictObject({
  codeId: uuid,
  expiresAt: z.iso.datetime(),
  masked: z.literal(PORTAL_STAFF_CODE_MASKED),
  delivery: z.enum(PORTAL_DELIVERY_RESULTS),
});

export const portalStaffCodeRevealSchema = z.strictObject({
  code: z.string().regex(/^\d{6}$/),
  expiresAt: z.iso.datetime(),
});

export const portalStaffRevokeSchema = z.strictObject({
  revoked: z.int().min(0),
});

export type PortalStaffStatus = z.infer<typeof portalStaffStatusSchema>;
export type PortalStaffCodeBody = z.infer<typeof portalStaffCodeBodySchema>;
export type PortalStaffCode = z.infer<typeof portalStaffCodeSchema>;
export type PortalConversationCodeBody = z.infer<typeof portalConversationCodeBodySchema>;
export type PortalConversationCode = z.infer<typeof portalConversationCodeSchema>;
export type PortalStaffCodeReveal = z.infer<typeof portalStaffCodeRevealSchema>;
export type PortalStaffRevoke = z.infer<typeof portalStaffRevokeSchema>;
