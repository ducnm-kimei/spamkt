import { describe, expect, it } from 'vitest';
import {
  customerListItemSchema,
  customerListQuerySchema,
  customerListSchema,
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
