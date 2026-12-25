import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_OUTREACH_ERROR_CODES,
  CUSTOMER_ZALO_ACCOUNTS_MAX,
  CUSTOMER_ZALO_LOOKUP_STATUSES,
  CUSTOMER_ZALO_REACH,
  confirmCustomerZaloLookupBodySchema,
  confirmCustomerZaloLookupResultSchema,
  customerZaloAccountListSchema,
  customerZaloAccountSchema,
  customerZaloLookupBodySchema,
  customerZaloLookupResultSchema,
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

describe('customer Zalo lookup contracts (S34-02)', () => {
  const UPPER = ID.toUpperCase();
  const CODE = `${'aB3_-'.repeat(8)}xyz`; // 43 characters
  const found = {
    status: 'found',
    lookupId: CODE,
    expiresAt: '2026-12-25T03:00:00.000Z',
    displayName: 'Hoa',
    avatarUrl: 'https://cdn.example/a.jpg',
  };
  const empty = { lookupId: null, expiresAt: null, displayName: null, avatarUrl: null };

  it.each([
    [
      'a customer',
      { channelAccountId: UPPER, customerId: UPPER },
      { channelAccountId: ID, customerId: ID },
    ],
    [
      'one phone of a customer',
      { channelAccountId: UPPER, customerId: UPPER, phoneIdentityId: UPPER },
      { channelAccountId: ID, customerId: ID, phoneIdentityId: ID },
    ],
    [
      'a typed phone',
      { channelAccountId: UPPER, phone: ' 0912 345 678 ' },
      { channelAccountId: ID, phone: '0912 345 678' },
    ],
  ])('parses a lookup of %s with lower-case ids', (_name, body, parsed) => {
    expect(customerZaloLookupBodySchema.parse(body)).toEqual(parsed);
  });

  it.each([
    ['both a customer and a phone', { channelAccountId: ID, customerId: ID, phone: '0912345678' }],
    ['a uid beside a customer', { channelAccountId: ID, customerId: ID, uid: '123' }],
    ['a uid beside a phone', { channelAccountId: ID, phone: '0912345678', uid: '123' }],
    ['no account beside a customer', { customerId: ID }],
    ['no account beside a phone', { phone: '0912345678' }],
    ['neither a customer nor a phone', { channelAccountId: ID }],
    ['an empty phone', { channelAccountId: ID, phone: '' }],
    ['a blank phone', { channelAccountId: ID, phone: '   ' }],
    ['a phone over 32 characters', { channelAccountId: ID, phone: '0'.repeat(33) }],
    ['a malformed customer id', { channelAccountId: ID, customerId: 'x' }],
  ])('refuses a lookup with %s', (_name, body) => {
    expect(customerZaloLookupBodySchema.safeParse(body).success).toBe(false);
  });

  it.each([
    ['found', found],
    ['found without a name or avatar', { ...found, displayName: null, avatarUrl: null }],
    ['found with an http avatar', { ...found, avatarUrl: 'http://minio.localhost/a' }],
    ['found with an inline webp', { ...found, avatarUrl: 'data:image/webp;base64,UklGRg==' }],
  ])('parses the result %s', (_name, result) => {
    expect(customerZaloLookupResultSchema.parse(result)).toEqual(result);
  });

  it('parses every other status with nothing but null fields', () => {
    expect(CUSTOMER_ZALO_LOOKUP_STATUSES).toEqual([
      'found',
      'known',
      'not_found',
      'blocked',
      'rate_limited',
      'not_connected',
      'failed',
    ]);
    for (const status of CUSTOMER_ZALO_LOOKUP_STATUSES.slice(1)) {
      const result = { status, ...empty };
      expect(customerZaloLookupResultSchema.parse(result)).toEqual(result);
    }
  });

  it.each([
    ['found without a code', { ...found, lookupId: null }],
    ['found without an expiry', { ...found, expiresAt: null }],
    ['found with a malformed code', { ...found, lookupId: 'short' }],
    ['blocked with a code', { status: 'blocked', ...empty, lookupId: CODE }],
    ['not_found with an expiry', { status: 'not_found', ...empty, expiresAt: found.expiresAt }],
    ['failed with a name', { status: 'failed', ...empty, displayName: 'Hoa' }],
    ['known with an avatar', { status: 'known', ...empty, avatarUrl: found.avatarUrl }],
    ['an unknown status', { status: 'system_account', ...empty }],
    ['a uid', { ...found, uid: '123' }],
    ['a javascript: avatar', { ...found, avatarUrl: 'javascript:alert(1)' }],
    ['an html avatar', { ...found, avatarUrl: 'data:text/html;base64,PGI+' }],
    ['an oversized avatar', { ...found, avatarUrl: `https://${'a'.repeat(200_000)}` }],
  ])('refuses the result %s', (_name, result) => {
    expect(customerZaloLookupResultSchema.safeParse(result).success).toBe(false);
  });

  it('parses a confirmation and its result', () => {
    expect(confirmCustomerZaloLookupBodySchema.parse({ lookupId: CODE })).toEqual({
      lookupId: CODE,
    });
    const named = { lookupId: CODE, fullName: 'a'.repeat(200) };
    expect(confirmCustomerZaloLookupBodySchema.parse(named)).toEqual(named);
    const result = { conversationId: ID, customerId: ID, created: true };
    expect(confirmCustomerZaloLookupResultSchema.parse(result)).toEqual(result);
    expect(confirmCustomerZaloLookupResultSchema.safeParse({ ...result, uid: '123' }).success).toBe(
      false,
    );
  });

  it.each([
    ['a 42-character code', { lookupId: CODE.slice(1) }],
    ['a 44-character code', { lookupId: `${CODE}a` }],
    ['an empty name', { lookupId: CODE, fullName: '' }],
    ['a 201-character name', { lookupId: CODE, fullName: 'a'.repeat(201) }],
    ['a customer id', { lookupId: CODE, customerId: ID }],
  ])('refuses a confirmation with %s', (_name, body) => {
    expect(confirmCustomerZaloLookupBodySchema.safeParse(body).success).toBe(false);
  });

  it('names the conflict codes', () => {
    expect(CUSTOMER_OUTREACH_ERROR_CODES).toEqual({
      ZALO_IDENTITY_UNKNOWN: 'ZALO_IDENTITY_UNKNOWN',
      ZALO_LOOKUP_EXPIRED: 'ZALO_LOOKUP_EXPIRED',
      ZALO_IDENTITY_CONFLICT: 'ZALO_IDENTITY_CONFLICT',
      CUSTOMER_PHONE_MISSING: 'CUSTOMER_PHONE_MISSING',
    });
  });
});
