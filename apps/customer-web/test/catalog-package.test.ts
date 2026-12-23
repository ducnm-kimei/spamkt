import { expect, it } from 'vitest';
import { packageSummary } from '../lib/portal/catalog-package';

it('one item is one line', () => {
  expect(packageSummary([{ serviceName: 'Facial', sessionsIncluded: 10 }])).toBe('10 buổi Facial');
});

it('several items are joined with " + "', () => {
  expect(
    packageSummary([
      { serviceName: 'Facial', sessionsIncluded: 10 },
      { serviceName: 'Massage', sessionsIncluded: 1 },
    ]),
  ).toBe('10 buổi Facial + 1 buổi Massage');
});

it('a line with no session count is unlimited', () => {
  expect(packageSummary([{ serviceName: 'Facial', sessionsIncluded: null }])).toBe(
    'Facial không giới hạn buổi',
  );
});
