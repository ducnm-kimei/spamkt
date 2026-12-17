// @vitest-environment node
import {
  campaignItemSchema,
  customerDebtReportSchema,
  customerOrderListSchema,
  customerPaymentListSchema,
  debtSummarySchema,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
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
      code: string;
      purpose: string;
      expiresAt: string;
      phoneMasked: string;
    };
    expect(body).toMatchObject({
      code: '000000',
      purpose: 'register',
      phoneMasked: '09xx xxx 123',
    });
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now());
    expect(JSON.stringify(code.body)).not.toMatch(PHONE);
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
    debtSummarySchema.parse(get(`${base}/billing`));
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
