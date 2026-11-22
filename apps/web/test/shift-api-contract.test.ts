import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  SHIFT_TEMPLATE_PATH,
  SHIFT_TEMPLATES_PATH,
  SHIFT_TEMPLATES_SUGGESTED_PATH,
} from '../lib/shift/templates';

const schema = readFileSync(new URL('../lib/api/schema.d.ts', import.meta.url), 'utf8');
it('uses paths present in the generated schema', () => {
  expect(SHIFT_TEMPLATES_PATH).toBe('/branches/{branchId}/shift-templates');
  expect(SHIFT_TEMPLATES_SUGGESTED_PATH).toBe('/branches/{branchId}/shift-templates/suggested');
  expect(SHIFT_TEMPLATE_PATH).toBe('/branches/{branchId}/shift-templates/{id}');
  for (const path of [SHIFT_TEMPLATES_PATH, SHIFT_TEMPLATES_SUGGESTED_PATH, SHIFT_TEMPLATE_PATH])
    expect(schema).toContain(`'${path}':`);
});

it('uses the booking-settings, coverage and tenant booking paths from the schema', async () => {
  const { SHIFT_COVERAGE_PATH } = await import('../lib/shift/use-shifts');
  expect(SHIFT_COVERAGE_PATH).toBe('/branches/{branchId}/booking-settings/shift-coverage');
  for (const path of [
    SHIFT_COVERAGE_PATH,
    '/branches/{branchId}/booking-settings',
    '/tenant/booking',
  ])
    expect(schema).toContain(`'${path}':`);
});
