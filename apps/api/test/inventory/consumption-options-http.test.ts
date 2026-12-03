// S8-09a1: consumption choices expose neither stock quantities nor customer information.
import { consumptionOptionsSchema } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeOf, json } from '../support/session-http.js';
import { consumptionWorld } from './consumption.fixture.js';

let world: Awaited<ReturnType<typeof consumptionWorld>>;
const pathOf = (id: string) => `/inventory/appointments/${id}/consumption-options`;
const expectPrivate = (text: string) => {
  expect(text).not.toContain(world.customerCanary);
  expect(text).not.toContain(world.c1);
  expect(text).not.toContain('customerId');
  expect(text).not.toMatch(/\b0\d{9}\b/);
  expect(text).not.toContain('+84901234567');
};

beforeAll(async () => {
  world = await consumptionWorld();
}, 60_000);
afterAll(async () => {
  await world?.close();
});

describe('appointment consumption options', () => {
  it('returns service norms, active branch warehouses and positive named lots without quantities', async () => {
    const before = await world.snapshot(world.apptA1);
    const reply = await world.get('owner', pathOf(world.apptA1));
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expectPrivate(reply.text);
    const raw = json(reply.text);
    const options = consumptionOptionsSchema.parse(raw);
    expect(raw).toEqual(options);
    expect(options).toEqual({
      appointmentId: world.apptA1,
      branchId: world.branchA,
      serviceId: world.service,
      status: 'in_progress',
      restrictedToNorm: false,
      norm: [
        {
          productId: world.p1,
          productCode: 'P1',
          productName: 'Consumption P1',
          baseUnit: 'ml',
          productStatus: 'active',
          quantity: '10.000',
          units: ['ml', 'box'],
        },
        {
          productId: world.p2,
          productCode: 'P2',
          productName: 'Consumption P2',
          baseUnit: 'ea',
          productStatus: 'active',
          quantity: '1.000',
          units: ['ea'],
        },
      ],
      warehouses: [{ id: world.whA, name: 'Consumption A', isDefault: true }],
      lots: [
        { warehouseId: world.whA, productId: world.p1, lotCode: 'L1', expiryDate: '2027-06-30' },
        { warehouseId: world.whA, productId: world.p1, lotCode: 'L2', expiryDate: '2027-12-31' },
      ],
    });
    for (const lot of raw.lots as Record<string, unknown>[])
      expect(Object.keys(lot).sort()).toEqual([
        'expiryDate',
        'lotCode',
        'productId',
        'warehouseId',
      ]);
    for (const excluded of ['L0', 'LB', 'L3'])
      expect(options.lots.map((lot) => lot.lotCode)).not.toContain(excluded);
    expect(options.warehouses.map((warehouse) => warehouse.id)).not.toContain(world.whArch);
    expect(await world.snapshot(world.apptA1)).toEqual(before);
  });

  it.each([
    ['owner', false],
    ['tech', true],
    ['mgrA', false],
  ] as const)(
    'allows %s with restrictedToNorm=%s without changing the appointment',
    async (actor, restrictedToNorm) => {
      const before = await world.snapshot(world.apptA1);
      const reply = await world.get(actor, pathOf(world.apptA1));
      expect(reply.status, reply.text).toBe(200);
      expectPrivate(reply.text);
      expect(consumptionOptionsSchema.parse(json(reply.text)).restrictedToNorm).toBe(
        restrictedToNorm,
      );
      expect(await world.snapshot(world.apptA1)).toEqual(before);
    },
  );

  it.each([
    ['mgrA', 'apptB', '404 NOT_FOUND'],
    ['mgrB', 'apptA1', '404 NOT_FOUND'],
    ['tech2', 'apptA1', '404 NOT_FOUND'],
    ['tech', 'apptA2', '404 NOT_FOUND'],
    ['sale', 'apptA1', '403 PERMISSION_DENIED'],
    ['doctor', 'apptA1', '403 PERMISSION_DENIED'],
    ['ownerB', 'apptA1', '404 NOT_FOUND'],
  ] as const)('returns %s -> %s as %s', async (actor, appointment, expected) => {
    const before = await world.snapshot(world.apptA1);
    const reply = await world.get(actor, pathOf(world[appointment]));
    expect(codeOf(reply), reply.text).toBe(expected);
    expectPrivate(reply.text);
    expect(await world.snapshot(world.apptA1)).toEqual(before);
  });

  it.each([
    ['owner', 'apptConfirmed', '409 APPOINTMENT_NOT_IN_SERVICE'],
    ['tech', 'apptConfirmed', '409 APPOINTMENT_NOT_IN_SERVICE'],
    ['owner', 'apptCheckedIn', '200'],
    ['tech', 'apptCheckedIn', '200'],
    ['owner', 'apptCompleted', '200'],
    ['tech', 'apptCompleted', '200'],
  ] as const)('checks status for %s -> %s as %s', async (actor, appointment, expected) => {
    const id = world[appointment];
    const before = await world.snapshot(id);
    const reply = await world.get(actor, pathOf(id));
    expect(codeOf(reply), reply.text).toBe(expected);
    expectPrivate(reply.text);
    expect(await world.snapshot(id)).toEqual(before);
  });

  it('checks the plan before looking up an appointment and treats malformed ids as missing', async () => {
    const disabled = await world.get('ownerC', pathOf(uuidv7()));
    expect(codeOf(disabled)).toBe('403 INVENTORY_DISABLED');
    expectPrivate(disabled.text);
    const malformed = await world.get('owner', pathOf('not-a-uuid'));
    expect(codeOf(malformed)).toBe('404 NOT_FOUND');
    expectPrivate(malformed.text);
  });

  it.each(['balances', 'movements', 'documents', 'products', 'warehouses', 'suppliers', 'norms'])(
    'keeps inventory %s inaccessible to a technician',
    async (resource) => {
      const path = resource === 'norms' ? `services/${world.service}/norms` : resource;
      const reply = await world.get('tech', `/inventory/${path}`);
      expect(codeOf(reply), reply.text).toBe('403 PERMISSION_DENIED');
      expectPrivate(reply.text);
    },
  );
});
