// S31-03: the columns `Loại gói` and `Số ngày hiệu lực` of the package import planner (pure, no DB).
import { PACKAGE_VALID_DAYS_MAX } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  type PackageImportContext,
  planPackageImport,
} from '../../src/modules/booking/service-packages/package-import-rows.js';
import { importKey } from '../../src/modules/customer/import/import-rows.js';
import type { XlsxCell, XlsxRow } from '../../src/platform/xlsx/read.js';

const S1 = '0198b0f0-0000-7000-8000-0000000000a1';
const S2 = '0198b0f0-0000-7000-8000-0000000000a2';
const services = new Map<string, string>([
  [importKey('Massage'), S1],
  [importKey('Facial'), S2],
]);
const base: PackageImportContext = { services, packages: [], activeCount: 0 };
const existing = (kind: 'sessions' | 'time', validDays: number | null): PackageImportContext => ({
  services,
  packages: [
    {
      id: 'p1',
      key: importKey('Gói thư giãn'),
      status: 'active',
      version: 1,
      kind,
      validDays,
    },
  ],
  activeCount: 1,
});

type Fields = {
  name?: string;
  description?: string;
  price?: string;
  service?: string;
  sessions?: string;
  kind?: string;
  days?: string;
};
const cell = (value: string): XlsxCell =>
  value === '' ? { text: '', kind: 'empty' } : { text: value, kind: 'text' };
const row = (fields: Fields = {}, rowNumber = 2): XlsxRow => {
  const f = {
    name: 'Gói thư giãn',
    description: '',
    price: '',
    service: 'Massage',
    sessions: '5',
    kind: '',
    days: '',
    ...fields,
  };
  return {
    rowNumber,
    cells: [f.name, f.description, f.price, f.service, f.sessions, f.kind, f.days].map(cell),
  };
};
const plan = (list: Fields[], ctx = base) =>
  planPackageImport(
    list.map((f, i) => row(f, i + 2)),
    ctx,
  );
const codes = (list: Fields[], ctx = base) => plan(list, ctx).entries.map((e) => e.code);
const time: Fields = { kind: 'Thời gian', days: '30', sessions: '' };

describe('planPackageImport: package kind and validity days', () => {
  it('builds a time package with unlimited lines', () => {
    const result = plan([time, { ...time, service: 'Facial' }]);
    expect(result.entries).toEqual([{ row: 2 }, { row: 3 }]);
    expect(result.packages[0]).toMatchObject({
      kind: 'time',
      validDays: 30,
      items: [
        { serviceId: S1, sessionsIncluded: null },
        { serviceId: S2, sessionsIncluded: null },
      ],
    });
  });

  it.each(['Số buổi', ' số BUỔI ', ''])('a new package of kind "%s" counts sessions', (kind) => {
    expect(plan([{ kind }]).packages[0]).toMatchObject({
      kind: 'sessions',
      validDays: null,
      items: [{ serviceId: S1, sessionsIncluded: 5 }],
    });
  });

  it('refuses an unknown kind (kind_invalid)', () => {
    expect(codes([{ kind: 'abc' }])).toEqual(['kind_invalid']);
  });

  it.each(['0', String(PACKAGE_VALID_DAYS_MAX + 1), '1.5', 'ba mươi', '-1'])(
    'refuses the validity days "%s" (valid_days_invalid)',
    (days) => {
      expect(codes([{ days }])).toEqual(['valid_days_invalid']);
    },
  );

  it.each([1, PACKAGE_VALID_DAYS_MAX])('accepts %i validity days', (days) => {
    expect(plan([{ days: String(days) }]).packages[0]).toMatchObject({ validDays: days });
  });

  it('keeps the earlier rules first: service, then kind, then days', () => {
    expect(codes([{ service: 'Không có', kind: 'abc', days: '0' }])).toEqual(['service_not_found']);
    expect(codes([{ kind: 'abc', days: '0' }])).toEqual(['kind_invalid']);
  });

  it('refuses sessions on a time package and requires them on a sessions package', () => {
    expect(codes([{ ...time, sessions: '5' }])).toEqual(['sessions_invalid']);
    expect(codes([{ kind: 'Số buổi', sessions: '' }])).toEqual(['sessions_invalid']);
  });

  it('requires validity days on a time package, for every row of the group', () => {
    const noDays = { ...time, days: '' };
    const two = [noDays, { ...noDays, service: 'Facial' }];
    expect(codes(two)).toEqual(['valid_days_invalid', 'valid_days_invalid']);
    expect(codes(two, existing('time', null))).toEqual([
      'valid_days_invalid',
      'valid_days_invalid',
    ]);
    expect(plan(two).packages).toEqual([]);
  });

  it.each<[string, Fields]>([
    ['kind', { kind: 'Số buổi', sessions: '5' }],
    ['validity days', { ...time, days: '60' }],
  ])('flags two rows of one package with a different %s', (_label, second) => {
    expect(codes([time, { ...second, service: 'Facial' }])).toEqual([
      'package_skipped',
      'package_field_conflict',
    ]);
  });

  it('flags a kind that differs from the existing package', () => {
    expect(codes([time], existing('sessions', null))).toEqual(['package_field_conflict']);
    expect(codes([{ kind: 'Số buổi' }], existing('time', 30))).toEqual(['package_field_conflict']);
  });

  it('takes the kind and days of one row for the blank cells of the others', () => {
    const result = plan([{ sessions: '' }, { ...time, service: 'Facial' }]);
    expect(result.entries).toEqual([{ row: 2 }, { row: 3 }]);
    expect(result.packages[0]).toMatchObject({ kind: 'time', validDays: 30 });
  });

  it('keeps kind and days of an existing time package when a 5-cell file leaves them out', () => {
    const old = { rowNumber: 2, cells: ['Gói thư giãn', '', '', 'Massage', ''].map(cell) };
    const result = planPackageImport([old], existing('time', 30));
    expect(result.entries).toEqual([{ row: 2 }]);
    expect(result.packages[0]).toMatchObject({
      existingId: 'p1',
      kind: 'time',
      validDays: 30,
      items: [{ serviceId: S1, sessionsIncluded: null }],
    });
  });

  it('keeps the validity of an existing sessions package when a 5-cell file leaves it out', () => {
    const old = { rowNumber: 2, cells: ['Gói thư giãn', '', '', 'Massage', '4'].map(cell) };
    const result = planPackageImport([old], existing('sessions', 90));
    expect(result.packages[0]).toMatchObject({ kind: 'sessions', validDays: 90 });
  });

  it('overwrites the validity of an existing package with the days of the file', () => {
    expect(plan([{ days: '45' }], existing('sessions', 90)).packages[0]).toMatchObject({
      validDays: 45,
    });
  });

  it('does not take a row with only the kind or days filled for a blank one', () => {
    const only = { name: '', service: '', sessions: '' };
    expect(codes([{ ...only, kind: 'Thời gian' }])).toEqual(['package_name_invalid']);
    expect(codes([{ ...only, days: '30' }])).toEqual(['package_name_invalid']);
    expect(codes([only])).toEqual([]);
  });

  it('skips the other rows of a package with one coded row', () => {
    expect(codes([time, { ...time, service: 'Facial', kind: 'abc' }])).toEqual([
      'package_skipped',
      'kind_invalid',
    ]);
  });
});
