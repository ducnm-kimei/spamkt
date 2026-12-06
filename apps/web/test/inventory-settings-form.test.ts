import { inventorySettingsBodySchema } from '@spamkt/shared';
import { expect, it } from 'vitest';

import { buildInventorySettingsBody } from '../lib/inventory/settings-form';
const initial = {
  autoDeductEnabled: false,
  requireSecondApprover: false,
  expectedVersion: 0,
  expiryAlertDays: '30',
};

it.each([
  [false, true, ' 7 ', 7, 0],
  [true, false, '180', 180, 3],
] as const)(
  'serializes only editable settings and version (%s, %s, %s)',
  async (autoDeductEnabled, requireSecondApprover, days, expiryAlertDays, expectedVersion) => {
    const body = inventorySettingsBodySchema.parse({
      autoDeductEnabled,
      requireSecondApprover,
      expiryAlertDays,
      expectedVersion,
    });
    const input = {
      ...body,
      expiryAlertDays: days,
      autoDeductSince: 'today',
      defaultWarehouseId: 'default',
      warehouseId: 'warehouse',
    };
    expect(await buildInventorySettingsBody(input)).toStrictEqual({ ok: true, body });
  },
);
it.each([' ', '6', '181', '7.5', '1e2'])('rejects day count %j', async (expiryAlertDays) => {
  expect(await buildInventorySettingsBody({ ...initial, expiryAlertDays })).toEqual({
    ok: false,
    errors: { expiryAlertDays: 'expiryDays' },
  });
});
it.each([-1, 0.5])('rejects version %s', async (expectedVersion) => {
  expect(await buildInventorySettingsBody({ ...initial, expectedVersion })).toEqual({
    ok: false,
    errors: { expectedVersion: 'version' },
  });
});
it.each(['autoDeductEnabled', 'requireSecondApprover'])('rejects nonboolean %s', async (field) => {
  expect(await buildInventorySettingsBody({ ...initial, [field]: 'false' })).toEqual({
    ok: false,
    errors: { [field]: 'boolean' },
  });
});
