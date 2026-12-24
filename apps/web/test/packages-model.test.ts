// S13-02a: pure helpers of the "Liệu trình" tab.
import { createCustomerPackageBodySchema } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  canEditPackage,
  canReversePackage,
  canUseSession,
  createBody,
  matchesFilter,
  packageDay,
  progressPercent,
  reversibleUsages,
  updateBody,
  type CustomerPackage,
  type PackageForm,
} from '../lib/packages/model';

const STATUSES = ['active', 'near_empty', 'expired', 'completed', 'cancelled'] as const;

describe('matchesFilter', () => {
  it.each([
    ['active', { active: true, done: false, all: true }],
    ['near_empty', { active: true, done: false, all: true }],
    ['expired', { active: false, done: true, all: true }],
    ['completed', { active: false, done: true, all: true }],
    ['cancelled', { active: false, done: true, all: true }],
  ] as const)('%s', (displayStatus, expected) => {
    expect(STATUSES).toContain(displayStatus);
    expect(matchesFilter({ displayStatus }, 'active')).toBe(expected.active);
    expect(matchesFilter({ displayStatus }, 'done')).toBe(expected.done);
    expect(matchesFilter({ displayStatus }, 'all')).toBe(expected.all);
  });
});

describe('progressPercent', () => {
  it('is 0 without sessions, rounds, and clamps', () => {
    expect(progressPercent(0, 0)).toBe(0);
    expect(progressPercent(5, 6)).toBe(83);
    expect(progressPercent(7, 6)).toBe(100);
    expect(progressPercent(-1, 6)).toBe(0);
  });
});

describe('packageDay', () => {
  it('formats a calendar day without a time zone shift', () => {
    expect(packageDay('2027-03-31')).toBe('31/03/2027');
  });
});

describe('createBody / updateBody (S13-02b)', () => {
  const A = '01900000-0000-7000-8000-00000000000a';
  const B = '01900000-0000-7000-8000-00000000000b';
  const form = (over: Partial<PackageForm> = {}): PackageForm => ({
    title: ' Gói 10 ',
    branchId: '',
    expiresOn: '',
    price: '',
    note: '',
    items: [{ serviceId: A, sessions: '4' }],
    ...over,
  });
  const line = (n: number) => ({
    serviceId: `01900000-0000-7000-8000-0000000000${10 + n}`,
    sessions: '1',
  });

  it('is null when the form is invalid', () => {
    expect(createBody(form({ title: '  ' }))).toBeNull();
    expect(createBody(form({ items: Array.from({ length: 11 }, (_, n) => line(n)) }))).toBeNull();
    expect(createBody(form({ items: [line(1), line(1)] }))).toBeNull();
    for (const sessions of ['0', '101', '1.5', '']) {
      expect(createBody(form({ items: [{ serviceId: A, sessions }] }))).toBeNull();
    }
    expect(createBody(form({ price: 'abc' }))).toBeNull();
  });

  it('empty optionals become null', () => {
    expect(createBody(form())).toEqual({
      title: 'Gói 10',
      branchId: null,
      expiresOn: null,
      referencePriceVnd: null,
      internalNote: null,
      items: [{ serviceId: A, sessionsIncluded: 4 }],
    });
  });

  it('priced: every line carries priceVnd and there is no reference price', () => {
    const items = [{ serviceId: A, sessions: '4', price: '500.000' }];
    expect(createBody(form({ price: '900000', items }), true)).toEqual({
      title: 'Gói 10',
      branchId: null,
      expiresOn: null,
      internalNote: null,
      items: [{ serviceId: A, sessionsIncluded: 4, priceVnd: 500_000 }],
    });
    expect(createBody(form(), true)).toBeNull();
  });

  const pkg = {
    title: 'Gói 10',
    branchId: null,
    expiresOn: null,
    referencePriceVnd: null,
    internalNote: null,
    version: 3,
    items: [{ serviceId: A, sessionsIncluded: 4 }],
  } as unknown as CustomerPackage;

  it('a priced package never sends items or a price', () => {
    const priced = {
      ...pkg,
      items: [{ serviceId: A, sessionsIncluded: 4, priceVnd: 500_000 }],
    } as unknown as CustomerPackage;
    const changed = form({ title: 'Mới', price: '1', items: [{ serviceId: B, sessions: '9' }] });
    expect(updateBody(priced, changed, false)).toEqual({ version: 3, title: 'Mới' });
  });

  it('sends only the changed fields plus version', () => {
    expect(updateBody(pkg, form({ title: 'Mới' }), false)).toEqual({ version: 3, title: 'Mới' });
    expect(updateBody(pkg, form(), false)).toBeNull();
    expect(updateBody(pkg, form({ title: '' }), false)).toBeNull();
  });

  it('a time template sends lines without a session count (S31-03)', () => {
    const picked = form({
      catalogPackageId: B,
      unlimited: true,
      items: [{ serviceId: A, sessions: '' }],
    });
    expect(createBody(picked)).toMatchObject({
      catalogPackageId: B,
      expiresOn: null,
      items: [{ serviceId: A, sessionsIncluded: null }],
    });
  });

  it('a time package can be edited without touching its expiry (S31-03)', () => {
    const time = {
      ...pkg,
      kind: 'time',
      expiresOn: '2027-01-22',
      items: [{ serviceId: A, sessionsIncluded: null }],
    } as unknown as CustomerPackage;
    const typed = {
      unlimited: true,
      expiresOn: '2027-01-22',
      items: [{ serviceId: A, sessions: '' }],
    };
    expect(updateBody(time, form({ ...typed, title: 'Mới' }), false)).toEqual({
      version: 3,
      title: 'Mới',
    });
    expect(updateBody(time, form({ ...typed, title: 'Gói 10' }), false)).toBeNull();
  });

  it('items only when unlocked', () => {
    const items = [{ serviceId: B, sessions: '4' }];
    expect(updateBody(pkg, form({ items }), true)).toBeNull();
    expect(updateBody(pkg, form({ title: 'Mới', items }), true)).toEqual({
      version: 3,
      title: 'Mới',
    });
    expect(updateBody(pkg, form({ items }), false)).toEqual({
      version: 3,
      items: [{ serviceId: B, sessionsIncluded: 4 }],
    });
  });

  it('createBody keeps catalogPackageId and the key is absent without it (S25-07b)', () => {
    const withTemplate = createBody(form({ catalogPackageId: B }));
    expect(withTemplate).toEqual({
      catalogPackageId: B,
      title: 'Gói 10',
      branchId: null,
      expiresOn: null,
      referencePriceVnd: null,
      internalNote: null,
      items: [{ serviceId: A, sessionsIncluded: 4 }],
    });
    expect(createCustomerPackageBodySchema.safeParse(withTemplate).success).toBe(true);
    for (const none of [undefined, null, '']) {
      const body = createBody(form({ catalogPackageId: none }));
      expect(body).not.toBeNull();
      expect('catalogPackageId' in body!).toBe(false);
    }
  });

  it('updateBody ignores catalogPackageId (S25-07b)', () => {
    expect(updateBody(pkg, form({ catalogPackageId: B }), false)).toBeNull();
    expect(updateBody(pkg, form({ catalogPackageId: B, title: 'Mới' }), false)).toEqual({
      version: 3,
      title: 'Mới',
    });
  });

  it('canEditPackage refuses a cancelled package', () => {
    expect(canEditPackage({ status: 'active' })).toBe(true);
    expect(canEditPackage({ status: 'cancelled' })).toBe(false);
  });
});

describe('custom time package (S31-05b)', () => {
  const A = '01900000-0000-7000-8000-00000000000a';
  const timeForm = (validDays: string): PackageForm => ({
    title: 'Gói tháng',
    branchId: '',
    expiresOn: '',
    price: '',
    note: '',
    unlimited: true,
    validDays,
    items: [{ serviceId: A, sessions: '' }],
  });

  it.each(['1', '3650'])('builds a custom time package valid %s days', (days) => {
    expect(createBody(timeForm(days))).toMatchObject({
      kind: 'time',
      validDays: Number(days),
      expiresOn: null,
      items: [{ serviceId: A, sessionsIncluded: null }],
    });
  });

  it.each(['0', '3651', '', 'abc'])('is null for a time package with %j days', (days) => {
    expect(createBody(timeForm(days))).toBeNull();
  });
});

describe('session actions (S13-02c)', () => {
  it.each([
    ['active', true],
    ['near_empty', true],
    ['expired', false],
    ['completed', false],
    ['cancelled', false],
  ] as const)('canUseSession %s is %s', (displayStatus, expected) => {
    expect(canUseSession({ displayStatus })).toBe(expected);
  });

  it('canReversePackage needs a used session and a package that is not cancelled', () => {
    expect(canReversePackage({ status: 'active', usedSessions: 1 })).toBe(true);
    expect(canReversePackage({ status: 'active', usedSessions: 0 })).toBe(false);
    expect(canReversePackage({ status: 'cancelled', usedSessions: 3 })).toBe(false);
    expect(canReversePackage({ status: 'expired', usedSessions: 3 })).toBe(false);
  });

  it('reversibleUsages keeps only unreversed original usages', () => {
    const row = (kind: string, reversed = false, reversesUsageId: string | null = null) =>
      ({ kind, reversed, reversesUsageId }) as never;
    const list = [
      row('auto'),
      row('manual_use'),
      row('manual_reversal'),
      row('auto', true),
      row('manual_use', false, 'x'),
      row('expiry'),
      row('conversion'),
      row('conversion_reversal'),
    ];
    expect(reversibleUsages(list)).toEqual([list[0], list[1]]);
  });
});
