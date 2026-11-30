// @vitest-environment node
import { campaignItemSchema } from '@spamkt/shared';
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

  it('is read only and returns 404 for anything unknown', () => {
    expect(customersFixture('/api/customers/imports', 'POST').status).toBe(409);
    expect(customersFixture('/api/customers/exports', 'POST').status).toBe(409);
    expect(
      customersFixture('/api/customers/0199f000-0000-7000-8000-00000000ffff', 'GET').status,
    ).toBe(404);
    expect(customersFixture('/api/unknown', 'GET').status).toBe(404);
  });

  it('declares the routes it intercepts', () => {
    expect(CUSTOMER_FIXTURE_PATTERNS).toContain('**/api/customers**');
  });
});
