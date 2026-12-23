// @vitest-environment node
import {
  campaignItemSchema,
  customerDebtReportSchema,
  customerOrderListSchema,
  customerPackageListSchema,
  customerPackageUsageListSchema,
  billingSummarySchema,
  customerPaymentListSchema,
  portalStaffCodeRevealSchema,
  summarizeCustomerPackage,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_EMPTY_FIXTURE_ID,
  CUSTOMER_ERROR_FIXTURE_ID,
  CUSTOMER_FIXTURE_ID,
  CUSTOMER_FIXTURE_PATTERNS,
  customersFixture,
} from './ui-shots-customers-fixtures.mjs';

const PHONE = /(\+84|\b0)\d{9}\b/;

type Page = { items: { kind: string }[] };
const pageOf = (result: { body: unknown }) => result.body as Page;

describe('ui-shots customers fixture', () => {
  it('lists masked fake customers only', () => {
    const result = customersFixture('/api/customers?limit=30', 'GET');
    expect(result.status).toBe(200);
    expect(pageOf(result).items.length).toBeGreaterThan(0);
    expect(JSON.stringify(result.body)).not.toMatch(PHONE);
  });

  it('serves detail and a campaign timeline for the fixture customer', () => {
    expect(customersFixture(`/api/customers/${CUSTOMER_FIXTURE_ID}`, 'GET').status).toBe(200);
    const timeline = customersFixture(
      `/api/customers/${CUSTOMER_FIXTURE_ID}/timeline?kinds=campaign`,
      'GET',
    );
    expect(pageOf(timeline).items.map((item) => item.kind)).toEqual([
      'campaign',
      'campaign',
      'campaign',
    ]);
    for (const item of pageOf(timeline).items) campaignItemSchema.parse(item);
    expect(
      pageOf(
        customersFixture(`/api/customers/${CUSTOMER_FIXTURE_ID}/timeline?kinds=consent`, 'GET'),
      ).items,
    ).toEqual([]);
  });

  it('serves the fake portal status and one-time counter code', () => {
    const status = customersFixture(`/api/customers/${CUSTOMER_FIXTURE_ID}/portal`, 'GET');
    expect(status.status).toBe(200);
    expect(status.body).toEqual({
      state: 'available',
      hasAccount: false,
      used: true,
      lastLoginAt: '2026-11-03T02:00:00.000Z',
      liveSessions: 1,
      phones: [
        {
          identityId: '0199f000-0000-7000-8000-00000000e702',
          masked: '09xx xxx 123',
        },
      ],
    });
    const code = customersFixture(`/api/customers/${CUSTOMER_FIXTURE_ID}/portal/code`, 'POST');
    expect(code.status).toBe(201);
    const body = code.body as {
      codeId: string;
      masked: string;
      purpose: string;
      expiresAt: string;
      phoneMasked: string;
    };
    expect(body).toMatchObject({
      codeId: '00000000-0000-7000-8000-0000000000c1',
      masked: 'XXXXXX',
      purpose: 'register',
      phoneMasked: '09xx xxx 123',
    });
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now());
    expect(JSON.stringify(code.body)).not.toMatch(PHONE);
  });

  it('reveals the fake counter code and keeps other POSTs read-only', () => {
    const base = `/api/customers/${CUSTOMER_FIXTURE_ID}/portal/code`;
    const reveal = customersFixture(`${base}/00000000-0000-7000-8000-0000000000c1/reveal`, 'POST');
    expect(reveal.status).toBe(200);
    portalStaffCodeRevealSchema.parse(reveal.body);
    expect(customersFixture(`${base}/other/reveal`, 'POST').status).toBe(409);
    expect(
      customersFixture(`/api/customers/${CUSTOMER_FIXTURE_ID}/portal/revoke`, 'POST').status,
    ).toBe(409);
  });

  it('serves fake billing bodies that match the shared schemas', () => {
    const get = (path: string) => {
      const result = customersFixture(path, 'GET');
      expect(result.status).toBe(200);
      expect(JSON.stringify(result.body)).not.toMatch(PHONE);
      return result.body;
    };
    const base = `/api/customers/${CUSTOMER_FIXTURE_ID}`;
    customerDebtReportSchema.parse(get('/api/reports/customer-debt?limit=30'));
    customerOrderListSchema.parse(get(`${base}/orders?limit=30`));
    customerPaymentListSchema.parse(get(`${base}/payments?limit=50`));
    billingSummarySchema.parse(get(`${base}/billing`));
  });

  it('serves fake packages that match the shared schemas and summary', () => {
    const base = `/api/customers/${CUSTOMER_FIXTURE_ID}/packages`;
    const result = customersFixture(`${base}?limit=50`, 'GET');
    expect(result.status).toBe(200);
    const list = customerPackageListSchema.parse(result.body);
    expect(list.items).toHaveLength(4);
    for (const pkg of list.items) {
      expect(
        summarizeCustomerPackage({
          kind: pkg.kind,
          status: pkg.status,
          expiresOn: pkg.expiresOn,
          vnToday: '2026-11-03',
          items: pkg.items,
        }),
      ).toEqual({
        totalSessions: pkg.totalSessions,
        usedSessions: pkg.usedSessions,
        remainingSessions: pkg.remainingSessions,
        nearEmpty: pkg.nearEmpty,
        displayStatus: pkg.displayStatus,
      });
    }
    expect(list.items.filter((pkg) => pkg.displayStatus === 'near_empty')).toHaveLength(1);
    const first = list.items[0]!;
    const usages = customersFixture(`${base}/${first.id}/usages?limit=50`, 'GET');
    const rows = customerPackageUsageListSchema.parse(usages.body).items;
    expect(rows.map((row) => row.kind)).toContain('manual_reversal');
    expect(rows.some((row) => row.reversed)).toBe(true);
    const other = customersFixture(`${base}/${list.items[1]!.id}/usages`, 'GET');
    expect(customerPackageUsageListSchema.parse(other.body).items).toEqual([]);
    expect(JSON.stringify([result.body, usages.body])).not.toMatch(PHONE);
    const empty = customersFixture(`/api/customers/${CUSTOMER_EMPTY_FIXTURE_ID}/packages`, 'GET');
    expect(customerPackageListSchema.parse(empty.body).items).toEqual([]);
    const failing = customersFixture(`/api/customers/${CUSTOMER_ERROR_FIXTURE_ID}/packages`, 'GET');
    expect(failing.status).toBe(500);
  });

  it('is read only and returns 404 for anything unknown', () => {
    expect(customersFixture('/api/customers/imports', 'POST').status).toBe(409);
    expect(customersFixture('/api/customers/exports', 'POST').status).toBe(409);
    expect(customersFixture(`/api/customers/${CUSTOMER_FIXTURE_ID}/portal`, 'POST').status).toBe(
      409,
    );
    expect(
      customersFixture(`/api/customers/${CUSTOMER_FIXTURE_ID}/portal/code`, 'PUT').status,
    ).toBe(409);
    expect(
      customersFixture('/api/customers/0199f000-0000-7000-8000-00000000ffff', 'GET').status,
    ).toBe(404);
    expect(customersFixture('/api/unknown', 'GET').status).toBe(404);
  });

  it('declares the routes it intercepts', () => {
    expect(CUSTOMER_FIXTURE_PATTERNS).toContain('**/api/customers**');
    expect(CUSTOMER_FIXTURE_PATTERNS).toContain('**/api/reports/customer-debt**');
  });
});
