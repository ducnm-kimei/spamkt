// S13-01a: customer package contract and the derived totals.
import { describe, expect, it } from 'vitest';
import {
  cancelCustomerPackageBodySchema,
  convertCustomerPackageBodySchema,
  createCustomerPackageBodySchema,
  customerPackageListQuerySchema,
  customerPackageTemplateListSchema,
  customerPackageUsageSchema,
  daysUntilExpiry,
  isExpiringSoon,
  PACKAGE_EXPIRING_MARKS,
  PACKAGE_EXPIRING_SOON_DAYS,
  PACKAGE_EXPIRING_WINDOWS,
  priceCustomPackage,
  reverseCustomerPackageConversionBodySchema,
  suggestedSessionValueVnd,
  summarizeCustomerPackage,
  updateCustomerPackageBodySchema,
  type CustomerPackageDisplayStatus,
  type CustomerPackageStatus,
} from './customer-package.ts';
import { customerPackageSaleBodySchema } from './customer-package-sale.ts';
import { MAX_PAYMENT_VND, MAX_UNIT_PRICE_VND } from './customer-billing.ts';

const A = '01900000-0000-7000-8000-00000000000a';
const B = '01900000-0000-7000-8000-00000000000b';
const TODAY = '2026-12-17';
const item = (sessionsIncluded: number, used: number) => ({ sessionsIncluded, used });

type Case = [
  string,
  CustomerPackageStatus,
  string | null,
  { sessionsIncluded: number; used: number }[],
  number,
  boolean,
  CustomerPackageDisplayStatus,
];

describe('summarizeCustomerPackage', () => {
  it.each<Case>([
    ['two left is active', 'active', null, [item(10, 8)], 2, false, 'active'],
    ['one left is near empty', 'active', null, [item(10, 9)], 1, true, 'near_empty'],
    [
      'used-up item, two left in total',
      'active',
      null,
      [item(2, 2), item(3, 1)],
      2,
      false,
      'active',
    ],
    ['used-up item, one left', 'active', null, [item(2, 2), item(3, 2)], 1, true, 'near_empty'],
    ['expiry today is not expired', 'active', TODAY, [item(5, 0)], 5, false, 'active'],
    ['expired yesterday', 'active', '2026-12-16', [item(5, 0)], 5, false, 'expired'],
    ['expired beats near empty', 'active', '2026-12-16', [item(5, 4)], 1, false, 'expired'],
    ['completed beats expired', 'completed', '2026-12-16', [item(5, 5)], 0, false, 'completed'],
    ['cancelled beats all', 'cancelled', '2026-12-16', [item(5, 4)], 1, false, 'cancelled'],
  ])('%s', (_name, status, expiresOn, items, remaining, nearEmpty, displayStatus) => {
    const total = items.reduce((sum, i) => sum + i.sessionsIncluded, 0);
    expect(
      summarizeCustomerPackage({ kind: 'sessions', status, expiresOn, vnToday: TODAY, items }),
    ).toEqual({
      totalSessions: total,
      usedSessions: total - remaining,
      remainingSessions: remaining,
      nearEmpty,
      displayStatus,
    });
  });
});

describe('summarizeCustomerPackage of a time package (S31-03)', () => {
  const unlimited = (used: number) => ({ sessionsIncluded: null, used });
  it.each<[string, CustomerPackageStatus, string, CustomerPackageDisplayStatus]>([
    ['is active while valid', 'active', '2027-01-01', 'active'],
    ['is active on the expiry day', 'active', TODAY, 'active'],
    ['is expired the day after', 'active', '2026-12-16', 'expired'],
    ['stays cancelled', 'cancelled', '2026-12-16', 'cancelled'],
  ])('%s', (_name, status, expiresOn, displayStatus) => {
    expect(
      summarizeCustomerPackage({
        kind: 'time',
        status,
        expiresOn,
        vnToday: TODAY,
        items: [unlimited(101), unlimited(2)],
      }),
    ).toEqual({
      totalSessions: null,
      usedSessions: 103,
      remainingSessions: null,
      nearEmpty: false,
      displayStatus,
    });
  });
});

describe('create body by kind (S31-03)', () => {
  const ok = (body: object) => createCustomerPackageBodySchema.safeParse(body).success;
  const open = { serviceId: B, sessionsIncluded: null };
  const counted = { serviceId: B, sessionsIncluded: 3 };
  const time = { kind: 'time', title: 'Gói', validDays: 30, items: [open] };

  it('takes a time package with validity and uncapped lines', () => {
    expect(ok(time)).toBe(true);
    expect(ok({ ...time, expiresOn: null })).toBe(true);
  });

  it('takes a sessions package with a validity or a typed expiry', () => {
    const body = { title: 'Gói', items: [counted] };
    expect(ok({ ...body, validDays: 30, expiresOn: null })).toBe(true);
    expect(ok({ ...body, kind: 'sessions', validDays: null, expiresOn: '2027-01-01' })).toBe(true);
  });

  it.each<[string, object]>([
    ['time without validDays', { ...time, validDays: undefined }],
    ['time with null validDays', { ...time, validDays: null }],
    ['time with a counted line', { ...time, items: [counted] }],
    ['time with an expiry date', { ...time, expiresOn: '2027-01-01' }],
    ['sessions with an uncapped line', { title: 'Gói', items: [open] }],
    [
      'validDays with an expiry date',
      { title: 'Gói', items: [counted], validDays: 30, expiresOn: '2027-01-01' },
    ],
    ['zero validDays', { ...time, validDays: 0 }],
    ['too many validDays', { ...time, validDays: 3651 }],
    ['a template with a kind', { catalogPackageId: A, kind: 'time' }],
    ['a template with validDays', { catalogPackageId: A, validDays: 30 }],
  ])('refuses %s', (_name, body) => {
    expect(ok(body)).toBe(false);
  });

  // The kind of a template is only known in the repository.
  it('leaves the line kind of a template to the server', () => {
    expect(ok({ catalogPackageId: A, items: [open] })).toBe(true);
    expect(ok({ catalogPackageId: A, items: [counted] })).toBe(true);
  });
});

describe('create from a catalogue template (S25-07)', () => {
  const line = (serviceId: string, sessionsIncluded: number) => ({ serviceId, sessionsIncluded });
  const ok = (body: object) => createCustomerPackageBodySchema.safeParse(body).success;

  it('needs a template id or both title and items', () => {
    expect(ok({ catalogPackageId: A })).toBe(true);
    expect(ok({ catalogPackageId: A, title: 'Gói', items: [line(B, 3)] })).toBe(true);
    expect(ok({ catalogPackageId: A.toUpperCase() })).toBe(true);
    expect(ok({ title: 'Gói', items: [line(B, 3)] })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ title: 'Gói' })).toBe(false);
    expect(ok({ items: [line(B, 3)] })).toBe(false);
    expect(ok({ branchId: null })).toBe(false);
  });

  it('keeps the line rules when a template id is given', () => {
    expect(ok({ catalogPackageId: A, items: [] })).toBe(false);
    expect(ok({ catalogPackageId: A, items: [line(B, 0)] })).toBe(false);
    expect(ok({ catalogPackageId: A, items: [line(B, 101)] })).toBe(false);
    expect(ok({ catalogPackageId: A, items: [line(B, 1), line(B, 2)] })).toBe(false);
    expect(ok({ catalogPackageId: 'nope' })).toBe(false);
    expect(ok({ catalogPackageId: A, status: 'active' })).toBe(false);
  });

  it('the update body does not take a template id', () => {
    expect(
      updateCustomerPackageBodySchema.safeParse({ version: 1, catalogPackageId: A }).success,
    ).toBe(false);
    expect(
      updateCustomerPackageBodySchema.safeParse({
        version: 1,
        title: 'New',
        catalogPackageId: A,
      }).success,
    ).toBe(false);
  });

  it('parses the template list', () => {
    const template = {
      id: A,
      name: 'Gói 10 buổi',
      referencePriceVnd: null,
      kind: 'sessions',
      validDays: null,
      items: [{ serviceId: B, serviceName: 'Massage', sessionsIncluded: 10 }],
    };
    expect(customerPackageTemplateListSchema.safeParse({ items: [template] }).success).toBe(true);
    expect(customerPackageTemplateListSchema.safeParse({ items: [] }).success).toBe(true);
    for (const bad of [
      { ...template, items: [] },
      { ...template, description: 'x' },
      { ...template, referencePriceVnd: -1 },
      { ...template, items: [{ ...template.items[0], sessionsIncluded: 101 }] },
    ]) {
      expect(customerPackageTemplateListSchema.safeParse({ items: [bad] }).success).toBe(false);
    }
    const many = Array.from({ length: 301 }, () => template);
    expect(customerPackageTemplateListSchema.safeParse({ items: many }).success).toBe(false);
  });
});

describe('customer package bodies', () => {
  const line = (serviceId: string, sessionsIncluded: number) => ({ serviceId, sessionsIncluded });
  const create = { title: ' Gói 10 buổi ', items: [line(A, 10)] };

  it('trims the title, lowercases ids and empties a blank note to null', () => {
    expect(
      createCustomerPackageBodySchema.parse({
        ...create,
        branchId: B.toUpperCase(),
        internalNote: '  ',
        items: [line(A.toUpperCase(), 1)],
      }),
    ).toEqual({ title: 'Gói 10 buổi', branchId: B, internalNote: null, items: [line(A, 1)] });
  });

  it('accepts null for the optional fields', () => {
    const nulls = { branchId: null, expiresOn: null, referencePriceVnd: null, internalNote: null };
    expect(createCustomerPackageBodySchema.safeParse({ ...create, ...nulls }).success).toBe(true);
  });

  const lines = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      line(`01900000-0000-7000-8000-${String(i).padStart(12, '0')}`, 1),
    );
  it.each<[string, object]>([
    ['eleven items', { items: lines(11) }],
    ['no item', { items: [] }],
    ['a duplicate service', { items: [line(A, 1), line(A.toUpperCase(), 2)] }],
    ['zero sessions', { items: [line(A, 0)] }],
    ['101 sessions', { items: [line(A, 101)] }],
    ['1.5 sessions', { items: [line(A, 1.5)] }],
    ['a blank title', { title: '  ' }],
    ['a long title', { title: 'x'.repeat(121) }],
    ['a long note', { internalNote: 'x'.repeat(501) }],
    ['a bad date', { expiresOn: '2026-02-30' }],
    ['a negative price', { referencePriceVnd: -1 }],
    ['an unknown key', { status: 'active' }],
  ])('refuses %s', (_name, over) => {
    expect(createCustomerPackageBodySchema.safeParse({ ...create, ...over }).success).toBe(false);
  });

  it('takes ten custom lines; a catalogue package keeps five lines and no line price', () => {
    const ok = (body: object) => createCustomerPackageBodySchema.safeParse(body).success;
    const priced = [{ ...line(A, 1), priceVnd: 1 }];
    expect(ok({ ...create, items: lines(10) })).toBe(true);
    expect(ok({ ...create, items: priced })).toBe(true);
    expect(ok({ catalogPackageId: B, items: lines(5) })).toBe(true);
    expect(ok({ catalogPackageId: B, items: lines(6) })).toBe(false);
    expect(ok({ catalogPackageId: B, items: priced })).toBe(false);
  });

  it('a patch never takes a line price', () => {
    const body = { version: 1, items: [{ ...line(A, 1), priceVnd: 1 }] };
    expect(updateCustomerPackageBodySchema.safeParse(body).success).toBe(false);
  });

  it('a sale needs exactly one of unit price and discount', () => {
    const ok = (sale: object) =>
      customerPackageSaleBodySchema.safeParse({ package: {}, sale: { branchId: B, ...sale } })
        .success;
    expect(ok({ unitPriceVnd: 1 })).toBe(true);
    expect(ok({ discountVnd: 0 })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ unitPriceVnd: 1, discountVnd: 0 })).toBe(false);
    expect(ok({ discountVnd: -1 })).toBe(false);
  });

  it('patches need a version and at least one field', () => {
    const ok = (body: object) => updateCustomerPackageBodySchema.safeParse(body).success;
    expect(ok({ version: 1, title: 'New' })).toBe(true);
    expect(ok({ version: 1, branchId: null })).toBe(true);
    expect(ok({ version: 1 })).toBe(false);
    expect(ok({ title: 'New' })).toBe(false);
    expect(ok({ version: 0, title: 'New' })).toBe(false);
    expect(ok({ version: 1, title: 'New', status: 'cancelled' })).toBe(false);
  });

  it('cancel needs a reason and a version; the list page is bounded', () => {
    expect(cancelCustomerPackageBodySchema.safeParse({ reason: 'x', version: 1 }).success).toBe(
      true,
    );
    expect(cancelCustomerPackageBodySchema.safeParse({ reason: ' ', version: 1 }).success).toBe(
      false,
    );
    expect(cancelCustomerPackageBodySchema.safeParse({ reason: 'x' }).success).toBe(false);
    expect(customerPackageListQuerySchema.parse({})).toEqual({ limit: 30 });
    expect(customerPackageListQuerySchema.safeParse({ limit: '51' }).success).toBe(false);
  });
});

describe('an expired package (S31-04)', () => {
  const summary = (
    kind: 'sessions' | 'time',
    status: CustomerPackageStatus,
    items: { sessionsIncluded: number | null; used: number; expired?: number }[],
  ) => summarizeCustomerPackage({ kind, status, expiresOn: '2026-12-01', vnToday: TODAY, items });

  it('has nothing left once the rest is forfeited, and keeps the used count', () => {
    expect(summary('sessions', 'expired', [{ sessionsIncluded: 10, used: 3, expired: 7 }])).toEqual(
      {
        totalSessions: 10,
        usedSessions: 3,
        remainingSessions: 0,
        nearEmpty: false,
        displayStatus: 'expired',
      },
    );
  });

  it('a time package stays without a remaining count', () => {
    expect(
      summary('time', 'expired', [{ sessionsIncluded: null, used: 3, expired: 0 }]),
    ).toMatchObject({ remainingSessions: null, nearEmpty: false, displayStatus: 'expired' });
  });

  it('a line without a forfeit counts as 0', () => {
    expect(summary('sessions', 'active', [item(10, 3)]).remainingSessions).toBe(7);
  });

  it.each<[number | null, boolean]>([
    [0, true],
    [100, true],
    [null, true],
    [-1, false],
    [101, false],
  ])('an expiry usage takes sessions %s: %s', (sessions, ok) => {
    const usage = {
      id: A,
      itemId: B,
      serviceName: 'Massage',
      kind: 'expiry',
      sessions,
      balanceVnd: null,
      appointmentId: null,
      reversesUsageId: null,
      reversed: false,
      reason: null,
      actorUserId: null,
      actorName: null,
      createdAt: '2026-12-17T00:00:00.000Z',
    };
    expect(customerPackageUsageSchema.safeParse(usage).success).toBe(ok);
  });
});

describe('converting sessions to balance (S33-01a)', () => {
  const summary = (items: { sessionsIncluded: number; used: number; converted?: number }[]) =>
    summarizeCustomerPackage({
      kind: 'sessions',
      status: 'active',
      expiresOn: null,
      vnToday: TODAY,
      items,
    });

  it('converted sessions are no longer left and are not used', () => {
    expect(summary([{ sessionsIncluded: 10, used: 2, converted: 5 }])).toEqual({
      totalSessions: 10,
      usedSessions: 2,
      remainingSessions: 3,
      nearEmpty: false,
      displayStatus: 'active',
    });
    expect(summary([{ sessionsIncluded: 4, used: 0, converted: 3 }])).toMatchObject({
      usedSessions: 0,
      remainingSessions: 1,
      displayStatus: 'near_empty',
    });
  });

  const body = {
    branchId: A,
    itemId: B,
    sessions: 3,
    valuePerSessionVnd: 200_000,
    reason: 'Khách đổi ý',
    version: 1,
  };
  const ok = (over: object) =>
    convertCustomerPackageBodySchema.safeParse({ ...body, ...over }).success;
  // The largest whole value per session whose product with 100 sessions still fits.
  const top = Math.min(MAX_UNIT_PRICE_VND, Math.floor(MAX_PAYMENT_VND / 100));

  it('lowercases the ids', () => {
    expect(convertCustomerPackageBodySchema.parse({ ...body, branchId: A.toUpperCase() })).toEqual(
      body,
    );
  });

  it.each<[string, object, boolean]>([
    ['a plain body', {}, true],
    ['a zero value', { valuePerSessionVnd: 0 }, true],
    ['100 sessions', { sessions: 100 }, true],
    ['0 sessions', { sessions: 0 }, false],
    ['101 sessions', { sessions: 101 }, false],
    ['1.5 sessions', { sessions: 1.5 }, false],
    ['a negative value', { valuePerSessionVnd: -1 }, false],
    ['a value above the cap', { sessions: 1, valuePerSessionVnd: MAX_UNIT_PRICE_VND + 1 }, false],
    ['the largest total', { sessions: 100, valuePerSessionVnd: top }, true],
    ['a total above the cap', { sessions: 100, valuePerSessionVnd: top + 1 }, false],
    ['a blank reason', { reason: ' ' }, false],
    ['no version', { version: undefined }, false],
    ['no branch', { branchId: undefined }, false],
    ['an unknown key', { grantId: A }, false],
  ])('%s', (_name, over, expected) => {
    expect(ok(over)).toBe(expected);
  });

  it('a reversal takes a reason only', () => {
    const reverse = (value: object) =>
      reverseCustomerPackageConversionBodySchema.safeParse(value).success;
    expect(reverse({ reason: 'Nhầm' })).toBe(true);
    expect(reverse({})).toBe(false);
    expect(reverse({ reason: 'Nhầm', version: 1 })).toBe(false);
  });

  it.each(['conversion', 'conversion_reversal'])('the usage list takes %s rows', (kind) => {
    const usage = {
      id: A,
      itemId: B,
      serviceName: 'Massage',
      kind,
      sessions: 3,
      balanceVnd: null,
      appointmentId: null,
      reversesUsageId: kind === 'conversion' ? null : B,
      reversed: false,
      reason: 'Khách đổi ý',
      actorUserId: A,
      actorName: null,
      createdAt: '2026-12-17T00:00:00.000Z',
    };
    expect(customerPackageUsageSchema.safeParse(usage).success).toBe(true);
  });

  it.each<[string, object, boolean]>([
    ['the granted balance', { balanceVnd: 600_000 }, true],
    ['0 for a conversion worth nothing', { balanceVnd: 0 }, true],
    ['null for another kind', { kind: 'manual_use', sessions: null, balanceVnd: null }, true],
    ['a negative balance', { balanceVnd: -1 }, false],
    ['no balance field', {}, false],
  ])('a usage row with %s (S33-05a)', (_name, over, expected) => {
    const usage = {
      id: A,
      itemId: B,
      serviceName: 'Massage',
      kind: 'conversion',
      sessions: 3,
      appointmentId: null,
      reversesUsageId: null,
      reversed: false,
      reason: null,
      actorUserId: A,
      actorName: null,
      createdAt: '2026-12-24T00:00:00.000Z',
      ...over,
    };
    expect(customerPackageUsageSchema.safeParse(usage).success).toBe(expected);
  });
});

describe('priceCustomPackage', () => {
  const max = MAX_UNIT_PRICE_VND;
  const lines = (n: number) => Array.from({ length: n }, () => 1);
  it.each<[string, number[], number, { subtotalVnd: number; totalVnd: number } | null]>([
    ['sums the lines', [100, 200], 0, { subtotalVnd: 300, totalVnd: 300 }],
    ['allows a full discount', [100, 200], 300, { subtotalVnd: 300, totalVnd: 0 }],
    ['allows a free line', [0], 0, { subtotalVnd: 0, totalVnd: 0 }],
    ['rejects a negative discount', [100, 200], -1, null],
    ['rejects a discount above the subtotal', [100, 200], 301, null],
    ['rejects a negative price', [-1], 0, null],
    ['rejects a fractional price', [1.5], 0, null],
    ['rejects a NaN price', [Number.NaN], 0, null],
    ['rejects a fractional discount', [100], 1.5, null],
    ['rejects no lines', [], 0, null],
    ['allows 10 lines', lines(10), 0, { subtotalVnd: 10, totalVnd: 10 }],
    ['rejects 11 lines', lines(11), 0, null],
    ['allows the largest subtotal', [max - 1, 1], 0, { subtotalVnd: max, totalVnd: max }],
    ['rejects a subtotal above the largest', [max, 1], 0, null],
  ])('%s', (_name, prices, discount, expected) => {
    expect(priceCustomPackage(prices, discount)).toEqual(expected);
  });
});

describe('daysUntilExpiry (S31-05a)', () => {
  it.each([
    ['today', '2026-12-17', '2026-12-17', 0],
    ['tomorrow', '2026-12-18', '2026-12-17', 1],
    ['a week out', '2026-12-24', '2026-12-17', 7],
    ['eight days out', '2026-12-25', '2026-12-17', 8],
    ['yesterday', '2026-12-16', '2026-12-17', -1],
    ['across a month', '2027-03-01', '2027-02-27', 2],
    ['across a year', '2027-01-02', '2026-12-30', 3],
  ])('%s', (_name, expiresOn, vnToday, days) => {
    expect(daysUntilExpiry(expiresOn, vnToday)).toBe(days);
  });
});

describe('isExpiringSoon (S31-05a)', () => {
  it('warns within a week', () => {
    expect(PACKAGE_EXPIRING_SOON_DAYS).toBe(7);
  });

  it.each<[string, string | null, CustomerPackageDisplayStatus, boolean]>([
    ['active, 8 days', '2026-12-25', 'active', false],
    ['active, 7 days', '2026-12-24', 'active', true],
    ['active, 1 day', '2026-12-18', 'active', true],
    ['active, today', '2026-12-17', 'active', true],
    ['active, past', '2026-12-16', 'active', false],
    ['near empty, 3 days', '2026-12-20', 'near_empty', true],
    ['completed, 3 days', '2026-12-20', 'completed', false],
    ['cancelled, 3 days', '2026-12-20', 'cancelled', false],
    ['expired, 3 days', '2026-12-20', 'expired', false],
    ['no expiry', null, 'active', false],
  ])('%s', (_name, expiresOn, displayStatus, soon) => {
    expect(isExpiringSoon({ expiresOn, displayStatus }, TODAY)).toBe(soon);
  });
});

describe('package expiring reminder windows', () => {
  it('are the two days around each mark', () => {
    expect(PACKAGE_EXPIRING_MARKS).toEqual([7, 1]);
    expect(PACKAGE_EXPIRING_WINDOWS).toEqual({ 7: { min: 6, max: 7 }, 1: { min: 0, max: 1 } });
  });

  it('do not overlap', () => {
    const [seven, one] = PACKAGE_EXPIRING_MARKS.map((mark) => PACKAGE_EXPIRING_WINDOWS[mark]);
    expect(one!.max).toBeLessThan(seven!.min);
  });
});

describe('suggestedSessionValueVnd (S33-01c)', () => {
  const line = (sessionsIncluded: number | null, priceVnd: number | null) => ({
    id: A,
    serviceId: B,
    serviceName: 'Peel da',
    sessionsIncluded,
    used: 0,
    remaining: sessionsIncluded,
    priceVnd,
  });

  it.each<[string, number | null, number | null, number | null, number | null, number | null]>([
    // name, line sessions, line price, reference price, total sessions, expected
    ['line price, rounded down', 3, 1_000_000, 9_000_000, 3, 333_333],
    ['no line price: reference price over all sessions', 3, null, 1_000_000, 8, 125_000],
    ['no price at all', 3, null, null, 3, null],
    ['a time package', null, null, 1_000_000, null, null],
    ['a time package with a line price', null, 500_000, 1_000_000, null, null],
    ['a free line stays 0', 3, 0, 1_000_000, 3, 0],
    ['capped at the unit price limit', 1, null, 42_949_672_940, 1, 2_147_483_647],
  ])('%s', (_name, sessions, priceVnd, referencePriceVnd, totalSessions, expected) => {
    const pkg = { referencePriceVnd, totalSessions, items: [line(sessions, priceVnd)] };
    expect(suggestedSessionValueVnd(pkg, A)).toBe(expected);
  });

  it.each<[string, number, number]>([
    // name, reference price, expected: one line of 10 sessions sold at 1_000_000 before discount
    ['a discount scales the line price', 500_000, 50_000],
    ['a reference equal to the sum keeps the line price', 1_000_000, 100_000],
    ['a reference above the sum keeps the line price', 2_000_000, 100_000],
    ['a full discount gives 0', 0, 0],
  ])('%s', (_name, referencePriceVnd, expected) => {
    const pkg = { referencePriceVnd, totalSessions: 10, items: [line(10, 1_000_000)] };
    expect(suggestedSessionValueVnd(pkg, A)).toBe(expected);
  });

  it('gives each line its share of the discounted price, rounded down', () => {
    const items = [line(3, 1_000_000), { ...line(7, 500_000), id: B }];
    const pkg = { referencePriceVnd: 1_000_000, totalSessions: 10, items };
    expect(suggestedSessionValueVnd(pkg, A)).toBe(222_222); // 666_666.67 / 3
    expect(suggestedSessionValueVnd(pkg, B)).toBe(47_619); // 333_333.33 / 7
  });

  it('keeps the line price when another line has no price', () => {
    const items = [line(10, 1_000_000), { ...line(5, null), id: B }];
    const pkg = { referencePriceVnd: 500_000, totalSessions: 15, items };
    expect(suggestedSessionValueVnd(pkg, A)).toBe(100_000);
  });

  it('stays exact when price times reference exceeds the safe integer range', () => {
    const pkg = {
      referencePriceVnd: 2_147_483_646,
      totalSessions: 1,
      items: [line(1, 2_147_483_647)],
    };
    expect(suggestedSessionValueVnd(pkg, A)).toBe(2_147_483_646);
  });

  it('is null for a line the package does not have', () => {
    const pkg = { referencePriceVnd: 1_000_000, totalSessions: 3, items: [line(3, 1_000_000)] };
    expect(suggestedSessionValueVnd(pkg, B)).toBeNull();
  });
});
