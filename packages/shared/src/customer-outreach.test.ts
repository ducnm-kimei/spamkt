import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_OUTREACH_ERROR_CODES,
  CUSTOMER_ZALO_ACCOUNTS_MAX,
  CUSTOMER_ZALO_REACH,
  customerZaloAccountListSchema,
  customerZaloAccountSchema,
  openCustomerConversationBodySchema,
  openCustomerConversationResultSchema,
} from './index.ts';

const ID = '0199f000-0000-7000-8000-00000000abcd';
const item = {
  channelAccountId: ID,
  displayName: 'Spa Q1',
  reach: 'conversation',
  conversationId: ID,
  needsReconnect: false,
} as const;

describe('customer outreach contracts', () => {
  it.each([
    item,
    { ...item, displayName: null, reach: 'known', conversationId: null },
    { ...item, reach: 'unknown', conversationId: null, needsReconnect: true },
  ])('parses an account with reach $reach', (value) => {
    expect(customerZaloAccountSchema.parse(value)).toEqual(value);
  });

  it('parses the list, the body and the result', () => {
    expect(customerZaloAccountListSchema.parse({ items: [item] })).toEqual({ items: [item] });
    expect(openCustomerConversationBodySchema.parse({ channelAccountId: ID })).toEqual({
      channelAccountId: ID,
    });
    expect(openCustomerConversationResultSchema.parse({ conversationId: ID })).toEqual({
      conversationId: ID,
    });
    expect(CUSTOMER_ZALO_REACH).toEqual(['conversation', 'known', 'unknown']);
    expect(CUSTOMER_OUTREACH_ERROR_CODES.ZALO_IDENTITY_UNKNOWN).toBe('ZALO_IDENTITY_UNKNOWN');
  });

  it('never carries a Zalo uid, in or out', () => {
    expect(customerZaloAccountSchema.safeParse({ ...item, uid: '123' }).success).toBe(false);
    expect(
      openCustomerConversationBodySchema.safeParse({ channelAccountId: ID, uid: '123' }).success,
    ).toBe(false);
  });

  it('lowercases the account id and refuses a malformed one', () => {
    expect(
      openCustomerConversationBodySchema.parse({ channelAccountId: ID.toUpperCase() }),
    ).toEqual({ channelAccountId: ID });
    expect(openCustomerConversationBodySchema.safeParse({ channelAccountId: 'x' }).success).toBe(
      false,
    );
  });

  it('caps the list', () => {
    const items = Array.from({ length: CUSTOMER_ZALO_ACCOUNTS_MAX + 1 }, () => item);
    expect(customerZaloAccountListSchema.safeParse({ items }).success).toBe(false);
    expect(customerZaloAccountListSchema.safeParse({ items: items.slice(1) }).success).toBe(true);
  });
});
