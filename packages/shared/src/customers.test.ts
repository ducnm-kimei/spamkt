import { describe, expect, it } from 'vitest';
import {
  customerDetailSchema,
  customerListItemSchema,
  customerListQuerySchema,
  customerListSchema,
  customerPhoneRevealBodySchema,
  customerPhoneRevealSchema,
} from './customers.ts';

const id = '019a0000-0000-7000-8000-000000000001';
const item = {
  id,
  name: 'Lan',
  phone: '09xx xxx 678',
  tags: [],
  primaryBranch: { id, name: 'B' },
  source: 'manual',
  tier: 'new',
  stage: 'consulting',
  createdAt: '2026-11-10T00:00:00.000Z',
  saleAssignees: [],
};
describe('customer list contracts', () => {
  it.each(['a', 'a'.repeat(101), '   ', 'ab\u0000', 'ab\ud800', 'ab\udc00'])(
    'rejects invalid q %j',
    (q) => {
      expect(customerListQuerySchema.safeParse({ q }).success).toBe(false);
    },
  );
  it('counts code points, trims and accepts the bounds', () => {
    expect(customerListQuerySchema.parse({ q: '  hong  ' }).q).toBe('hong');
    for (const q of ['ab', '😀'.repeat(100)]) {
      expect(customerListQuerySchema.parse({ q }).q).toBe(q);
    }
  });
  it('normalizes tag filters and bounds their raw length', () => {
    expect(customerListQuerySchema.parse({ tagId: id }).tagId).toEqual([id]);
    expect(customerListQuerySchema.parse({ tagId: [id, id] }).tagId).toEqual([id]);
    expect(customerListQuerySchema.safeParse({ tagId: Array(11).fill(id) }).success).toBe(false);
    expect(customerListQuerySchema.safeParse({ tagId: 'bad' }).success).toBe(false);
  });
  it.each([0, 51, 'abc', 1.5])('rejects limit %j', (limit) => {
    expect(customerListQuerySchema.safeParse({ limit }).success).toBe(false);
  });
  it('defaults to 30 and coerces a bounded integer', () => {
    expect(customerListQuerySchema.parse({}).limit).toBe(30);
    expect(customerListQuerySchema.parse({ limit: '50' }).limit).toBe(50);
  });
  it.each([{ branchIds: id }, { foo: 'x' }, { cursor: 'a'.repeat(201) }])('rejects %j', (query) => {
    expect(customerListQuerySchema.safeParse(query).success).toBe(false);
  });
  it('accepts only masked phones and strict, bounded responses', () => {
    expect(customerListItemSchema.parse(item)).toEqual(item);
    expect(customerListItemSchema.safeParse({ ...item, phone: '+84912345678' }).success).toBe(
      false,
    );
    expect(customerListItemSchema.safeParse({ ...item, extra: true }).success).toBe(false);
    // The DB does not cap tags or sale assignees: the output schema must not turn a busy customer into a 500.
    expect(
      customerListItemSchema.safeParse({
        ...item,
        tags: Array(101).fill({ id, name: 'VIP', color: 'rose' }),
        saleAssignees: Array(21).fill({ userId: id, name: 'Sale' }),
      }).success,
    ).toBe(true);
    expect(
      customerListSchema.safeParse({ items: Array(51).fill(item), nextCursor: null }).success,
    ).toBe(false);
  });
});

// S3-10b
const detail = {
  id,
  mergedFromId: null,
  version: 1,
  fullName: 'Lan',
  displayName: null,
  phone: '09xx xxx 678',
  birthDate: '1990-02-28',
  gender: 'female',
  address: null,
  source: 'zalo',
  tier: 'new',
  stage: 'consulting',
  createdAt: '2026-11-10T00:00:00.000Z',
  updatedAt: '2026-11-10T00:00:00.000Z',
  primaryBranch: { id, name: 'B' },
  assignees: [{ userId: id, name: 'Sale', kind: 'sale' }],
  tags: [{ id, name: 'VIP', color: 'rose', archived: true }],
  customFields: { note: 'x', count: 2, ok: true },
  identities: [
    { kind: 'zalo', id, channelAccountId: id, channelAccountName: null, zaloName: 'Lan' },
    { kind: 'phone', id, phone: '09xx xxx 678' },
  ],
  conversations: [
    {
      id,
      branchId: id,
      channelAccountId: id,
      status: 'open',
      lastMessageAt: '2026-11-10T00:00:00.000Z',
    },
  ],
  canEdit: false,
  canRevealPhone: true,
};
describe('customer profile contracts', () => {
  it('accepts a masked profile', () => {
    expect(customerDetailSchema.parse(detail)).toEqual(detail);
  });
  it.each([
    ['full phone', { phone: '+84912345678' }],
    ['full identity phone', { identities: [{ kind: 'phone', id, phone: '0912345678' }] }],
    ['zalo uid', { identities: [{ ...detail.identities[0], value: 'uid' }] }],
    ['unknown key', { clinical: {} }],
    ['bad birth date', { birthDate: '1990-2-28' }],
    ['version 0', { version: 0 }],
    ['nested field value', { customFields: { a: { b: 1 } } }],
    [
      '31 custom fields',
      { customFields: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}`, 1])) },
    ],
  ])('rejects %s', (_, patch) => {
    expect(customerDetailSchema.safeParse({ ...detail, ...patch }).success).toBe(false);
  });
  it('reveal body is empty and reveal values are E.164', () => {
    expect(customerPhoneRevealBodySchema.safeParse({}).success).toBe(true);
    expect(customerPhoneRevealBodySchema.safeParse({ x: 1 }).success).toBe(false);
    const ok = { customerId: id, phones: [{ identityId: id, value: '+84912345678' }] };
    expect(customerPhoneRevealSchema.parse(ok)).toEqual(ok);
    for (const value of ['0912345678', '09xx xxx 678', '+0912345678'])
      expect(
        customerPhoneRevealSchema.safeParse({ ...ok, phones: [{ identityId: id, value }] }).success,
      ).toBe(false);
  });
});
