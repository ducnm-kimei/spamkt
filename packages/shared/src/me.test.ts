import { describe, expect, it } from 'vitest';
import { maskPhone, type MeResponse, meResponseSchema } from './me.ts';

const A = '01900000-0000-7000-8000-00000000000a';
const B = '01900000-0000-7000-8000-00000000000b';
const ROLE = '01900000-0000-7000-8000-0000000000c1';

const valid: MeResponse = {
  user: { id: A, fullName: 'Lan', email: 'lan@spa.vn', phoneMasked: '09xx xxx 678' },
  isOwner: false,
  memberships: [
    { branch: { id: A, name: 'CS1' }, role: { id: ROLE, name: 'Sale', systemKey: 'sale' } },
    { branch: null, role: { id: ROLE, name: 'Ca', systemKey: null } },
  ],
  branches: [{ id: A, name: 'CS1' }],
  permissions: {
    'chat.view': { all: false, branchIds: [A], assigned: true, own: false },
    'customer.view': { all: true, branchIds: [], assigned: false, own: false },
  },
};

describe('maskPhone', () => {
  it.each([
    ['+84912345678', '09xx xxx 678'],
    ['+84281234567', '02xx xxx 567'],
    ['+14155550123', '+1xx xxx 123'],
  ])('%s -> %s, never the middle digits', (e164, masked) => {
    expect(maskPhone(e164)).toBe(masked);
    expect(maskPhone(e164)).not.toContain(e164.slice(4, -3));
  });
});

describe('meResponseSchema', () => {
  it('accepts a safe profile, eligible memberships and the permission unions', () => {
    expect(meResponseSchema.parse(valid)).toEqual(valid);
    const none = { ...valid, memberships: [], branches: [], permissions: {} };
    expect(meResponseSchema.safeParse(none).success).toBe(true);
    const noPhone = { ...valid, user: { ...valid.user, phoneMasked: null, email: null } };
    expect(meResponseSchema.safeParse(noPhone).success).toBe(true);
  });

  it.each([
    ['a credential field', { ...valid, user: { ...valid.user, passwordHash: 'x' } }],
    ['a full phone number', { ...valid, user: { ...valid.user, phoneMasked: '+84912345678' } }],
    ['the raw phone field', { ...valid, user: { ...valid.user, phoneE164: '+84912345678' } }],
    ['the user status', { ...valid, user: { ...valid.user, status: 'active' } }],
    ['a tenant id', { ...valid, tenantId: A }],
    ['an unknown permission', { ...valid, permissions: { 'x.y': valid.permissions['chat.view'] } }],
    [
      'an empty scope',
      {
        ...valid,
        permissions: { 'chat.view': { all: false, branchIds: [], assigned: false, own: false } },
      },
    ],
    [
      'a non-canonical all scope',
      {
        ...valid,
        permissions: { 'chat.view': { all: true, branchIds: [B], assigned: false, own: false } },
      },
    ],
    [
      'an unknown system role',
      {
        ...valid,
        memberships: [{ branch: null, role: { id: ROLE, name: 'X', systemKey: 'admin' } }],
      },
    ],
    ['a branch without a uuid', { ...valid, branches: [{ id: 'cs1', name: 'CS1' }] }],
    ['a missing section', { user: valid.user, isOwner: false, memberships: [], branches: [] }],
  ])('rejects %s', (_label, body) => {
    expect(meResponseSchema.safeParse(body).success).toBe(false);
  });
});
