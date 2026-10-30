// Staff contracts (S1-13a): strict shapes, login-consistent identifiers, unique locations, bounded
// paging and hidden-membership flag.
import { describe, expect, it } from 'vitest';
import {
  STAFF_ASSIGNMENTS_MAX,
  STAFF_ERROR_CODES,
  STAFF_PAGE_LIMIT_DEFAULT,
  STAFF_PAGE_LIMIT_MAX,
  errorCodeSchema,
  normalizePhone,
  staffCreateRequestSchema,
  staffCreateResponseSchema,
  staffListQuerySchema,
  staffAssignmentsReplaceRequestSchema,
  staffSchema,
  staffUpdateRequestSchema,
} from './index.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const a = (branchId: string | null, n = 1) => ({ branchId, roleId: id(n) });
const create = { fullName: ' Nguyễn Văn A ', phone: '0912 345 678', assignments: [a(id(1))] };

describe('staffCreateRequestSchema', () => {
  it('normalizes identifiers exactly like login', () => {
    const r = staffCreateRequestSchema.parse({ ...create, email: ' A@B.VN ' });
    expect(r.phone).toBe(normalizePhone('0912345678'));
    expect(r.phone).toBe('+84912345678');
    expect(r.email).toBe('a@b.vn');
    expect(r.fullName).toBe('Nguyễn Văn A');
  });

  it('needs a name, one identifier and one assignment', () => {
    const bad = [
      { ...create, fullName: '   ' },
      { ...create, fullName: 'x'.repeat(121) },
      { ...create, phone: undefined },
      { ...create, phone: 'abc' },
      { ...create, email: 'no-at' },
      { ...create, assignments: [] },
    ];
    for (const body of bad) expect(staffCreateRequestSchema.safeParse(body).success).toBe(false);
    expect(
      staffCreateRequestSchema.safeParse({ ...create, phone: undefined, email: 'a@b.vn' }).success,
    ).toBe(true);
  });

  it('rejects control, invisible and bidi characters in the name', () => {
    for (const fullName of [
      'A\nB',
      'A\0B',
      'A\u202EB',
      'A\u2066B',
      'A\u200BB',
      'A\u2060B',
      'A\uFEFFB',
      '\u200B',
    ])
      expect(staffCreateRequestSchema.safeParse({ ...create, fullName }).success).toBe(false);
  });

  it('lower-cases ids so mixed-case duplicates are caught', () => {
    const mixed = '00000000-0000-4000-8000-00000000ABCD';
    const lower = mixed.toLowerCase();
    const r = staffCreateRequestSchema.parse({ ...create, assignments: [a(mixed)] });
    expect(r.assignments[0]?.branchId).toBe(lower);
    expect(
      staffCreateRequestSchema.safeParse({ ...create, assignments: [a(mixed), a(lower, 2)] })
        .success,
    ).toBe(false);
    expect(staffListQuerySchema.parse({ branchId: mixed }).branchId).toBe(lower);
  });

  it('rejects overrides of tenant, creator, status, credentials, grants and counters', () => {
    for (const extra of [
      { tenantId: id(9) },
      { createdBy: id(9) },
      { status: 'active' },
      { password: 'Mat-khau-dai-123!' },
      { permissions: [] },
      { usedUsers: 0 },
      { userId: id(9) },
    ])
      expect(staffCreateRequestSchema.safeParse({ ...create, ...extra }).success).toBe(false);
    expect(
      staffCreateRequestSchema.safeParse({
        ...create,
        assignments: [{ ...a(null), permissions: [] }],
      }).success,
    ).toBe(false);
  });

  it('allows one chain-wide location and refuses duplicate locations', () => {
    const ok = (assignments: unknown[]) =>
      staffCreateRequestSchema.safeParse({ ...create, assignments }).success;
    expect(ok([a(null), a(id(1)), a(id(2))])).toBe(true);
    expect(ok([a(null), a(null, 2)])).toBe(false);
    expect(ok([a(id(1)), a(id(1), 2)])).toBe(false);
    expect(ok(Array.from({ length: STAFF_ASSIGNMENTS_MAX + 1 }, (_, i) => a(id(i + 10))))).toBe(
      false,
    );
  });
});

describe('staffUpdateRequestSchema and replacement', () => {
  it('allows partial edits and null to clear, but not an empty or foreign body', () => {
    expect(staffUpdateRequestSchema.parse({ phone: null })).toEqual({ phone: null });
    expect(staffUpdateRequestSchema.parse({ fullName: 'B' })).toEqual({ fullName: 'B' });
    for (const body of [{}, { status: 'disabled' }, { roles: [] }, { fullName: ' ' }])
      expect(staffUpdateRequestSchema.safeParse(body).success).toBe(false);
  });

  it('replacement may be empty but keeps locations unique and strict', () => {
    expect(staffAssignmentsReplaceRequestSchema.safeParse({ assignments: [] }).success).toBe(true);
    expect(
      staffAssignmentsReplaceRequestSchema.safeParse({ assignments: [a(null), a(null, 2)] })
        .success,
    ).toBe(false);
    expect(
      staffAssignmentsReplaceRequestSchema.safeParse({ assignments: [], tenantId: id(1) }).success,
    ).toBe(false);
  });
});

describe('staffListQuerySchema', () => {
  it('defaults to 50, bounds the page and refuses unknown keys', () => {
    expect(staffListQuerySchema.parse({}).limit).toBe(STAFF_PAGE_LIMIT_DEFAULT);
    expect(staffListQuerySchema.parse({ limit: '100' }).limit).toBe(STAFF_PAGE_LIMIT_MAX);
    for (const q of [
      { limit: '101' },
      { limit: '0' },
      { limit: '1e1' },
      { limit: '0x10' },
      { limit: '+5' },
      { limit: ' 7 ' },
      { status: 'x' },
      { q: 'x'.repeat(101) },
      { tenantId: id(1) },
      { cursor: '' },
    ])
      expect(staffListQuerySchema.safeParse(q).success).toBe(false);
    expect(staffListQuerySchema.parse({ status: 'invited', q: ' an ' }).q).toBe('an');
    expect(staffListQuerySchema.parse({ q: '   ' }).q).toBeUndefined();
    expect(staffListQuerySchema.parse({ q: '' }).q).toBeUndefined();
  });
});

describe('responses', () => {
  const staff = {
    id: id(1),
    fullName: 'A',
    phone: '+84912345678',
    email: null,
    status: 'invited',
    lastLoginAt: null,
    createdAt: '2026-10-31T00:00:00.000Z',
    memberships: [{ branch: null, role: { id: id(2), name: 'Quản lý', systemKey: null } }],
    hasHiddenMemberships: true,
  };

  it('accepts full E.164 phones and a hidden-membership flag only', () => {
    expect(staffSchema.safeParse(staff).success).toBe(true);
    // Response side is never stricter than the DB: odd stored values must not fail a page.
    expect(staffSchema.safeParse({ ...staff, phone: '09xx xxx 678' }).success).toBe(true);
    expect(staffSchema.safeParse({ ...staff, email: 'x'.repeat(300) }).success).toBe(true);
    expect(
      staffSchema.safeParse({ ...staff, memberships: Array(51).fill(staff.memberships[0]) })
        .success,
    ).toBe(true);
    expect(staffSchema.safeParse({ ...staff, passwordHash: 'x' }).success).toBe(false);
    expect(staffSchema.safeParse({ ...staff, memberships: [{ kind: 'hidden' }] }).success).toBe(
      false,
    );
    expect(staffSchema.safeParse({ ...staff, hasHiddenMemberships: 2 }).success).toBe(false);
  });

  it('create response carries a credential link and nothing else', () => {
    const activation = {
      link: `https://a.spa-co.shop/activate#${'A'.repeat(42)}A`,
      expiresAt: '2026-11-03T00:00:00.000Z',
    };
    expect(staffCreateResponseSchema.safeParse({ user: staff, activation }).success).toBe(true);
    expect(
      staffCreateResponseSchema.safeParse({ user: staff, activation, token: 'x' }).success,
    ).toBe(false);
  });

  it('error codes fit the stable pattern', () => {
    for (const code of Object.values(STAFF_ERROR_CODES))
      expect(errorCodeSchema.safeParse(code).success).toBe(true);
  });
});
