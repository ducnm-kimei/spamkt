import { describe, expect, it } from 'vitest';
import {
  addDay,
  inventoryAlertJobId,
  inventoryAlertStart,
  nextInventoryAlertDay,
} from '../../src/modules/inventory/inventory-alert.schedule.js';

describe('inventory alert schedule', () => {
  it.each([
    ['2026-12-04T00:59:59Z', '2026-12-04'],
    ['2026-12-04T01:00:00Z', '2026-12-05'],
    ['2026-12-04T16:59:59Z', '2026-12-05'],
    ['2026-12-04T17:00:00Z', '2026-12-05'],
    ['2026-12-31T16:59:00Z', '2027-01-01'],
    ['2026-12-31T20:00:00Z', '2027-01-01'],
  ])('selects the next alert day after %s', (iso, expected) => {
    expect(nextInventoryAlertDay(Date.parse(iso))).toBe(expected);
  });

  it('uses 08:00 Vietnam time as the alert start', () => {
    expect(inventoryAlertStart('2026-12-05')).toBe(Date.parse('2026-12-05T01:00:00Z'));
  });

  it.each([
    ['2026-02-28', '2026-03-01'],
    ['2028-02-28', '2028-02-29'],
    ['2026-12-31', '2027-01-01'],
  ])('adds one UTC calendar day to %s', (date, expected) => {
    expect(addDay(date)).toBe(expected);
  });

  it('derives ids from the normalized tenant and day', () => {
    expect(inventoryAlertJobId('ABCDEFAB-ABCD-4ABC-8ABC-ABCDEFABCDEF', '2026-12-05')).toBe(
      inventoryAlertJobId('abcdefab-abcd-4abc-8abc-abcdefabcdef', '2026-12-05'),
    );
    expect(inventoryAlertJobId('abcdefab-abcd-4abc-8abc-abcdefabcdef', '2026-12-05')).not.toBe(
      inventoryAlertJobId('abcdefab-abcd-4abc-8abc-abcdefabcdea', '2026-12-05'),
    );
    expect(inventoryAlertJobId('abcdefab-abcd-4abc-8abc-abcdefabcdef', '2026-12-05')).not.toBe(
      inventoryAlertJobId('abcdefab-abcd-4abc-8abc-abcdefabcdef', '2026-12-06'),
    );
  });
});
