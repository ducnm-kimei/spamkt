import { describe, expect, it } from 'vitest';
import {
  portalPackageDetailSchema,
  portalPackageListQuerySchema,
  portalPackageListSchema,
  portalPackageSchema,
  portalPackageSessionSchema,
} from './portal-packages.ts';

const id = '0190a000-0000-7000-8000-000000000001';
const item = { id, serviceName: 'Facial', sessionsIncluded: 5, used: 2, remaining: 3 };
const pack = {
  id,
  title: 'Liệu trình',
  displayStatus: 'active' as const,
  expiresOn: '2027-01-01',
  daysLeft: null,
  branchName: null,
  totalSessions: 5,
  usedSessions: 2,
  remainingSessions: 3,
  nextSessionAt: null,
  items: [item],
};

describe('portal package schemas', () => {
  it('parse a clean package, list and detail', () => {
    expect(portalPackageSchema.parse(pack)).toEqual(pack);
    const list = {
      summary: { activeCount: 1, usedSessions: 2, totalSessions: 5 },
      items: [pack],
      nextCursor: null,
    };
    expect(portalPackageListSchema.parse(list)).toEqual(list);
    expect(
      portalPackageDetailSchema.parse({ ...pack, upcoming: [], reminderText: null }),
    ).toBeTruthy();
  });

  it.each(['referencePriceVnd', 'internalNote', 'cancelReason'])(
    'rejects %s on a package',
    (key) => {
      expect(portalPackageSchema.safeParse({ ...pack, [key]: 'x' }).success).toBe(false);
    },
  );

  it.each(['reason', 'actorUserId', 'appointmentId'])('rejects %s on a session', (key) => {
    const session = { id, at: '2026-12-01T00:00:00.000Z', serviceName: 'Facial', source: 'auto' };
    expect(portalPackageSessionSchema.safeParse(session).success).toBe(true);
    expect(portalPackageSessionSchema.safeParse({ ...session, [key]: 'x' }).success).toBe(false);
  });

  it.each([0, 7, null])('accepts daysLeft %s', (daysLeft) => {
    expect(portalPackageSchema.safeParse({ ...pack, daysLeft }).success).toBe(true);
  });

  it.each([-1, 8, 1.5, undefined])('rejects daysLeft %s', (daysLeft) => {
    expect(portalPackageSchema.safeParse({ ...pack, daysLeft }).success).toBe(false);
  });

  it('validates the list query', () => {
    expect(portalPackageListQuerySchema.parse({}).limit).toBe(20);
    expect(portalPackageListQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(portalPackageListQuerySchema.safeParse({ limit: '51' }).success).toBe(false);
    expect(portalPackageListQuerySchema.safeParse({ cursor: 'a'.repeat(201) }).success).toBe(false);
  });
});
