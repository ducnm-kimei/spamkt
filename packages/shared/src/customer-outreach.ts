// S34-01; US-CUS-21; decision 2026-12-25 W1-W2; CLAUDE.md invariants 2, 5, 7. Staff open a
// customer's 1-1 Zalo conversation from the profile. Strict contracts: a Zalo uid never leaves the
// server and is never accepted from a client.
import { z } from 'zod';
import { createCustomerBodySchema } from './customers.ts';

/** What is known of the customer on one Zalo account: a 1-1 thread, only the identity, nothing. */
export const CUSTOMER_ZALO_REACH = ['conversation', 'known', 'unknown'] as const;
export type CustomerZaloReach = (typeof CUSTOMER_ZALO_REACH)[number];
export const CUSTOMER_ZALO_ACCOUNTS_MAX = 100;

/** One Zalo account the caller may message the customer from. */
export const customerZaloAccountSchema = z.strictObject({
  channelAccountId: z.uuid(),
  displayName: z.string().nullable(),
  reach: z.enum(CUSTOMER_ZALO_REACH),
  conversationId: z.uuid().nullable(),
  needsReconnect: z.boolean(),
});
export type CustomerZaloAccount = z.infer<typeof customerZaloAccountSchema>;
export const customerZaloAccountListSchema = z.strictObject({
  items: z.array(customerZaloAccountSchema).max(CUSTOMER_ZALO_ACCOUNTS_MAX),
});
export type CustomerZaloAccountList = z.infer<typeof customerZaloAccountListSchema>;

/** S34-03: one Zalo account a typed phone (no customer yet) may be looked up on. */
export const customerZaloLookupAccountSchema = z.strictObject({
  channelAccountId: z.uuid(),
  displayName: z.string().nullable(),
  needsReconnect: z.boolean(),
});
export type CustomerZaloLookupAccount = z.infer<typeof customerZaloLookupAccountSchema>;
export const customerZaloLookupAccountListSchema = z.strictObject({
  items: z.array(customerZaloLookupAccountSchema).max(CUSTOMER_ZALO_ACCOUNTS_MAX),
});
export type CustomerZaloLookupAccountList = z.infer<typeof customerZaloLookupAccountListSchema>;

export const openCustomerConversationBodySchema = z.strictObject({
  channelAccountId: z.uuid().transform((id) => id.toLowerCase()),
});
export type OpenCustomerConversationBody = z.infer<typeof openCustomerConversationBodySchema>;
export const openCustomerConversationResultSchema = z.strictObject({ conversationId: z.uuid() });
export type OpenCustomerConversationResult = z.infer<typeof openCustomerConversationResultSchema>;

// S34-02: staff look a phone up on Zalo, see who it is, then confirm. The answer names the person
// found only by an opaque code; the phone, the uid and the globalId stay on the server.
export const CUSTOMER_ZALO_LOOKUP_STATUSES = [
  'found',
  'known',
  'not_found',
  'blocked',
  'rate_limited',
  'not_connected',
  'failed',
] as const;
export type CustomerZaloLookupStatus = (typeof CUSTOMER_ZALO_LOOKUP_STATUSES)[number];

const lowerUuid = z.uuid().transform((id) => id.toLowerCase());
/** 32 random bytes in base64url. */
const lookupId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Either a phone of an existing customer, or a phone as typed; never both. */
export const customerZaloLookupBodySchema = z.union([
  z.strictObject({
    channelAccountId: lowerUuid,
    customerId: lowerUuid,
    phoneIdentityId: lowerUuid.optional(),
  }),
  z.strictObject({
    channelAccountId: lowerUuid,
    phone: z.string().trim().min(1).max(32),
  }),
]);
export type CustomerZaloLookupBody = z.infer<typeof customerZaloLookupBodySchema>;

/** Only `found` carries a code, its expiry and what Zalo shows of the person. */
export const customerZaloLookupResultSchema = z
  .strictObject({
    status: z.enum(CUSTOMER_ZALO_LOOKUP_STATUSES),
    lookupId: lookupId.nullable(),
    expiresAt: z.iso.datetime().nullable(),
    displayName: z.string().nullable(),
    avatarUrl: z
      .string()
      .max(200_000)
      .regex(/^(?:https?:\/\/|data:image\/webp;base64,)/)
      .nullable(),
  })
  .refine((r) =>
    r.status === 'found'
      ? r.lookupId !== null && r.expiresAt !== null
      : r.lookupId === null &&
        r.expiresAt === null &&
        r.displayName === null &&
        r.avatarUrl === null,
  );
export type CustomerZaloLookupResult = z.infer<typeof customerZaloLookupResultSchema>;

export const confirmCustomerZaloLookupBodySchema = z.strictObject({
  lookupId,
  /** The name of the profile to create, when the lookup was not of an existing customer. */
  fullName: createCustomerBodySchema.shape.fullName.optional(),
});
export type ConfirmCustomerZaloLookupBody = z.infer<typeof confirmCustomerZaloLookupBodySchema>;
export const confirmCustomerZaloLookupResultSchema = z.strictObject({
  conversationId: z.uuid(),
  customerId: z.uuid(),
  created: z.boolean(),
});
export type ConfirmCustomerZaloLookupResult = z.infer<typeof confirmCustomerZaloLookupResultSchema>;

export const CUSTOMER_OUTREACH_ERROR_CODES = {
  /** 409: no Zalo identity of the customer on this account (S34-02 looks the phone up). */
  ZALO_IDENTITY_UNKNOWN: 'ZALO_IDENTITY_UNKNOWN',
  /** 409: the lookup result is gone or past its life; look the phone up again. */
  ZALO_LOOKUP_EXPIRED: 'ZALO_LOOKUP_EXPIRED',
  /** 409: the Zalo person found already belongs to another customer profile. */
  ZALO_IDENTITY_CONFLICT: 'ZALO_IDENTITY_CONFLICT',
  /** 409: the customer has no phone to look up. */
  CUSTOMER_PHONE_MISSING: 'CUSTOMER_PHONE_MISSING',
} as const;
