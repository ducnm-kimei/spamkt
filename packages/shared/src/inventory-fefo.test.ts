import { describe, expect, it } from 'vitest';
import { allocateFefo } from './inventory.ts';

const today = '2027-01-01';
const lot = (lotCode: string, quantity: string, expiryDate: string | null = null) => ({
  lotCode,
  quantity,
  expiryDate,
});

describe('allocateFefo', () => {
  it.each([
    {
      name: 'splits a norm across lots in expiry order',
      need: '10',
      lots: [lot('L2', '8', '2027-12-31'), lot('L1', '5', '2027-06-30')],
      lines: [
        { lotCode: 'L1', quantity: '5.000' },
        { lotCode: 'L2', quantity: '5.000' },
      ],
      shortage: null,
    },
    {
      name: 'puts null expiry last despite a smaller lot code',
      need: '3',
      lots: [lot('A', '9'), lot('Z', '2', '2027-06-30')],
      lines: [
        { lotCode: 'Z', quantity: '2.000' },
        { lotCode: 'A', quantity: '1.000' },
      ],
      shortage: null,
    },
    {
      name: 'breaks expiry ties by code using ordinal comparison',
      need: '2',
      lots: [lot('a', '2', today), lot('Z', '1', today)],
      lines: [
        { lotCode: 'Z', quantity: '1.000' },
        { lotCode: 'a', quantity: '1.000' },
      ],
      shortage: null,
    },
    {
      name: 'skips expired lots and uses lots expiring today',
      need: '2',
      lots: [lot('OLD', '9', '2026-12-31'), lot('TODAY', '2', today)],
      lines: [{ lotCode: 'TODAY', quantity: '2.000' }],
      shortage: null,
    },
    {
      name: 'reports only the unallocated shortage',
      need: '10',
      lots: [lot('L1', '3'), lot('L2', '2')],
      lines: [
        { lotCode: 'L1', quantity: '3.000' },
        { lotCode: 'L2', quantity: '2.000' },
      ],
      shortage: '5.000',
    },
    { name: 'handles no stock', need: '10', lots: [], lines: [], shortage: '10.000' },
    {
      name: 'allocates thousandths exactly, including the lot without a code',
      need: '0.333',
      lots: [lot('', '0.111'), lot('L1', '0.222')],
      lines: [
        { lotCode: '', quantity: '0.111' },
        { lotCode: 'L1', quantity: '0.222' },
      ],
      shortage: null,
    },
    {
      name: 'ignores nonpositive quantities',
      need: '1',
      lots: [lot('A', '0'), lot('B', '-5'), lot('C', '1')],
      lines: [{ lotCode: 'C', quantity: '1.000' }],
      shortage: null,
    },
    { name: 'handles zero need', need: '0', lots: [lot('L1', '1')], lines: [], shortage: null },
  ])('$name', ({ need, lots, lines, shortage }) => {
    const before = structuredClone(lots);
    expect(allocateFefo(need, lots, today)).toEqual({ lines, shortage });
    expect(lots).toEqual(before);
  });

  it.each(['', 'NaN', '1e3', '1.0001', '-1', ' 1', '1.'])('rejects malformed need %j', (need) => {
    expect(() => allocateFefo(need, [], today)).toThrow();
  });

  it.each(['', 'NaN', '1e3', '1.0001', '+1', ' 1'])('rejects malformed lot quantity %j', (qty) => {
    expect(() => allocateFefo('1', [lot('L1', qty)], today)).toThrow();
  });

  it.each(['2027-02-30', '2027-1-01', 'invalid'])('rejects malformed date %j', (date) => {
    expect(() => allocateFefo('1', [lot('L1', '2', date)], today)).toThrow();
    expect(() => allocateFefo('1', [], date)).toThrow();
  });

  it('validates quantities even in expired or unused lots', () => {
    expect(() => allocateFefo('1', [lot('OLD', 'bad', '2026-12-31')], today)).toThrow();
    expect(() => allocateFefo('0', [lot('L1', 'bad')], today)).toThrow();
  });
});
