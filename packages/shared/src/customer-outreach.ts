// S34-01; US-CUS-21; decision 2026-12-25 W1-W2; CLAUDE.md invariants 2, 5, 7. Staff open a
// customer's 1-1 Zalo conversation from the profile. Strict contracts: a Zalo uid never leaves the
// server and is never accepted from a client.
import { z } from 'zod';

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

export const openCustomerConversationBodySchema = z.strictObject({
  channelAccountId: z.uuid().transform((id) => id.toLowerCase()),
});
export type OpenCustomerConversationBody = z.infer<typeof openCustomerConversationBodySchema>;
export const openCustomerConversationResultSchema = z.strictObject({ conversationId: z.uuid() });
export type OpenCustomerConversationResult = z.infer<typeof openCustomerConversationResultSchema>;

export const CUSTOMER_OUTREACH_ERROR_CODES = {
  /** 409: no Zalo identity of the customer on this account (S34-02 looks the phone up). */
  ZALO_IDENTITY_UNKNOWN: 'ZALO_IDENTITY_UNKNOWN',
} as const;
