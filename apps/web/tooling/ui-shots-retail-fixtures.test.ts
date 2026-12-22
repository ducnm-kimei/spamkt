// @vitest-environment node
import {
  branchOrderListSchema,
  customerListSchema,
  customerOrderSchema,
  customerPaymentSchema,
  productPageSchema,
  stockBalancePageSchema,
  warehousePageSchema,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { RETAIL_FIXTURE_PATTERNS, retailFixture } from './ui-shots-retail-fixtures.mjs';

const PHONE = /(\+84|\b0)\d{9}\b/;
const CUSTOMER = '0199f000-0000-7000-8000-00000000f201';
const PRODUCT = '0199f000-0000-7000-8000-00000000f401';
const SERVICE = '0199f000-0000-7000-8000-00000000f301';
const BRANCH = '0199f000-0000-7000-8000-00000000f001';

describe('ui-shots retail fixture', () => {
  it('covers the retail endpoints', () => {
    expect(RETAIL_FIXTURE_PATTERNS).toEqual([
      '**/api/customers**',
      '**/api/inventory/**',
      '**/api/services**',
      '**/api/orders**',
    ]);
  });

  it('serves schema-valid pages', () => {
    const customers = retailFixture('/api/customers?q=Kh%C3%A1ch', 'GET');
    expect(customerListSchema.parse(customers.body).items).toHaveLength(3);
    const warehouses = warehousePageSchema.parse(
      retailFixture(`/api/inventory/warehouses?branchId=${BRANCH}&status=active`, 'GET').body,
    );
    expect(warehouses.items.filter((one) => one.isDefault)).toHaveLength(1);
    const products = productPageSchema.parse(
      retailFixture('/api/inventory/products?kind=retail&status=active', 'GET').body,
    );
    expect(products.items).toHaveLength(4);
    expect(products.items.some((one) => one.salePriceVnd == null)).toBe(true);
    expect(products.items.every((one) => one.imageUrl === null && one.hasImage === false)).toBe(
      true,
    );
    const balances = stockBalancePageSchema.parse(
      retailFixture('/api/inventory/balances?warehouseId=x', 'GET').body,
    );
    expect(balances.items.some((one) => one.quantity === '0')).toBe(true);
    expect(balances.items.some((one) => one.expiryDate === '2020-01-31')).toBe(true);
    const others = stockBalancePageSchema.parse(
      retailFixture(`/api/inventory/balances?productId=${PRODUCT}`, 'GET').body,
    );
    expect(new Set(others.items.map((one) => one.warehouseId)).size).toBe(2);
    const orders = branchOrderListSchema.parse(
      retailFixture(`/api/orders?branchId=${BRANCH}`, 'GET').body,
    );
    expect(orders.items).toHaveLength(3);
    expect(orders.items.some((one) => one.status === 'cancelled')).toBe(true);
    const services = retailFixture('/api/services', 'GET').body as {
      items: { priceVnd: number | null }[];
    };
    expect(services.items.map((one) => one.priceVnd)).toEqual([300000, null]);
  });

  it('builds the created order from the posted lines', () => {
    const result = retailFixture(`/api/customers/${CUSTOMER}/orders`, 'POST', {
      branchId: BRANCH,
      items: [
        { kind: 'product', productId: PRODUCT, quantity: 2, unitPriceVnd: 450000 },
        { kind: 'service', serviceId: SERVICE, unitPriceVnd: 300000 },
      ],
    });
    expect(result.status).toBe(201);
    const order = customerOrderSchema.parse(result.body);
    expect(order.items).toHaveLength(2);
    const sum = order.items.reduce((total, one) => total + one.unitPriceVnd * one.quantity, 0);
    expect(order.totalVnd).toBe(sum);
    expect(order.totalVnd).toBe(1200000);
    expect(order.items[0]).toMatchObject({ productName: 'Serum mẫu', quantity: 2 });
    expect(order.items[1]).toMatchObject({ serviceName: 'Peel da mẫu', quantity: 1 });
  });

  it('echoes the recorded payment', () => {
    const result = retailFixture(`/api/customers/${CUSTOMER}/payments`, 'POST', {
      branchId: BRANCH,
      amountVnd: 1200000,
      method: 'cash',
    });
    expect(result.status).toBe(201);
    expect(customerPaymentSchema.parse(result.body)).toMatchObject({
      kind: 'payment',
      reversed: false,
      amountVnd: 1200000,
    });
  });

  it('never contains a phone number', () => {
    const responses = [
      retailFixture('/api/customers', 'GET'),
      retailFixture('/api/inventory/warehouses', 'GET'),
      retailFixture('/api/inventory/products', 'GET'),
      retailFixture('/api/inventory/balances', 'GET'),
      retailFixture('/api/services', 'GET'),
      retailFixture('/api/orders', 'GET'),
      retailFixture(`/api/customers/${CUSTOMER}/orders`, 'POST', { items: [] }),
      retailFixture(`/api/customers/${CUSTOMER}/payments`, 'POST', { amountVnd: 1 }),
    ];
    for (const response of responses) {
      expect(JSON.stringify(response.body)).not.toMatch(PHONE);
    }
  });

  it('answers unknown paths with 404 and other writes with 409', () => {
    expect(retailFixture('/api/inventory/unknown', 'GET').status).toBe(404);
    expect(retailFixture(`/api/orders/${CUSTOMER}`, 'DELETE')).toEqual({
      status: 409,
      body: { code: 'UI_SHOTS_READ_ONLY' },
    });
    expect(retailFixture('/api/customers', 'POST', {})).toEqual({
      status: 409,
      body: { code: 'UI_SHOTS_READ_ONLY' },
    });
  });
});
