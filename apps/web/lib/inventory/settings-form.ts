import { inventorySettingsBodySchema, type InventorySettingsBody } from '@spamkt/shared';

type Draft = Omit<InventorySettingsBody, 'expiryAlertDays'> & { expiryAlertDays: string };
export type SettingsFormError = 'expiryDays' | 'boolean' | 'version';

export function buildInventorySettingsBody(
  input: Draft,
):
  | { ok: true; body: InventorySettingsBody }
  | { ok: false; errors: Record<string, SettingsFormError> } {
  const { autoDeductEnabled, requireSecondApprover, expectedVersion } = input;
  const text = typeof input.expiryAlertDays === 'string' ? input.expiryAlertDays.trim() : '';
  const expiryAlertDays = /^\d+$/.test(text) ? Number(text) : NaN;
  const errors: Record<string, SettingsFormError> = {};
  if (!(expiryAlertDays >= 7 && expiryAlertDays <= 180)) errors.expiryAlertDays = 'expiryDays';
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
    errors.expectedVersion = 'version';
  if (typeof autoDeductEnabled !== 'boolean') errors.autoDeductEnabled = 'boolean';
  if (typeof requireSecondApprover !== 'boolean') errors.requireSecondApprover = 'boolean';
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    body: inventorySettingsBodySchema.parse({
      autoDeductEnabled,
      requireSecondApprover,
      expectedVersion,
      expiryAlertDays,
    }),
  };
}
