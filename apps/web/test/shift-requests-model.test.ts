import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  buildTimeOffBody,
  draftError,
  emptyTimeOffDraft,
  errorKeyOf,
  ownRequests,
  requestBranches,
  windowOf,
  type TimeOffDraft,
} from '../lib/shift/requests';

const err = (status: number, code: string) => new ApiError(status, { code } as never, 'req');
const draft = (patch: Partial<TimeOffDraft> = {}): TimeOffDraft => ({
  period: 'all-day',
  fromDate: '2026-12-01',
  toDate: '2026-12-02',
  date: '2026-12-01',
  startTime: '13:00',
  endTime: '17:00',
  reason: '',
  ...patch,
});

describe('ownRequests', () => {
  it('keeps only the user own rows, in the given order', () => {
    const rows = [
      { id: 'a', userId: 'me' },
      { id: 'b', userId: 'other' },
      { id: 'c', userId: 'me' },
    ];
    expect(ownRequests(rows, 'me').map((row) => row.id)).toEqual(['a', 'c']);
  });
  it('returns [] for empty or undefined', () => {
    expect(ownRequests([], 'me')).toEqual([]);
    expect(ownRequests(undefined, 'me')).toEqual([]);
  });
});

describe('emptyTimeOffDraft', () => {
  it('defaults to all-day with today in every date field', () => {
    expect(emptyTimeOffDraft('2026-12-10')).toEqual({
      period: 'all-day',
      fromDate: '2026-12-10',
      toDate: '2026-12-10',
      date: '2026-12-10',
      startTime: '13:00',
      endTime: '17:00',
      reason: '',
    });
  });
});

describe('buildTimeOffBody', () => {
  it('builds an all-day body without times or userId and drops a blank reason', () => {
    const body = buildTimeOffBody(draft({ reason: '   ' }));
    expect(body).toEqual({ allDay: true, fromDate: '2026-12-01', toDate: '2026-12-02' });
    expect(body).not.toHaveProperty('startsAt');
    expect(body).not.toHaveProperty('userId');
  });
  it('builds an hourly body with +07:00 offsets and a trimmed reason', () => {
    expect(buildTimeOffBody(draft({ period: 'custom', reason: ' việc nhà ' }))).toEqual({
      allDay: false,
      startsAt: '2026-12-01T13:00:00+07:00',
      endsAt: '2026-12-01T17:00:00+07:00',
      reason: 'việc nhà',
    });
  });
  it.each([
    {
      period: 'morning',
      startsAt: '2026-12-01T00:00:00+07:00',
      endsAt: '2026-12-01T12:00:00+07:00',
    },
    {
      period: 'afternoon',
      startsAt: '2026-12-01T12:00:00+07:00',
      endsAt: '2026-12-02T00:00:00+07:00',
    },
  ] as const)(
    'builds the $period preset independently of custom times and date range',
    ({ period, startsAt, endsAt }) => {
      expect(
        buildTimeOffBody(
          draft({ period, fromDate: '', toDate: '', startTime: '', endTime: '', reason: ' nghỉ ' }),
        ),
      ).toEqual({ allDay: false, startsAt, endsAt, reason: 'nghỉ' });
    },
  );
  it.each([
    ['2026-01-31', '2026-02-01'],
    ['2026-02-28', '2026-03-01'],
    ['2028-02-29', '2028-03-01'],
    ['2026-12-31', '2027-01-01'],
  ])('ends an afternoon on %s at local midnight on %s', (date, nextDate) => {
    expect(buildTimeOffBody(draft({ period: 'afternoon', date }))).toEqual({
      allDay: false,
      startsAt: `${date}T12:00:00+07:00`,
      endsAt: `${nextDate}T00:00:00+07:00`,
    });
  });
});

describe('draftError', () => {
  const today = '2026-11-30';
  it.each<TimeOffDraft['period']>(['all-day', 'morning', 'afternoon', 'custom'])(
    'accepts %s on today or a future day',
    (period) => {
      const now = Date.parse('2026-11-30T01:00:00+07:00');
      expect(draftError(draft({ period }), today, now)).toBeNull();
      expect(
        draftError(draft({ period, date: today, fromDate: today, toDate: today }), today, now),
      ).toBeNull();
    },
  );
  it('starts a morning request today at the next minute, never in the past', () => {
    const now = Date.parse('2026-11-30T08:30:20+07:00');
    const body = buildTimeOffBody(draft({ period: 'morning', date: today }), now);
    expect(body).toMatchObject({
      allDay: false,
      startsAt: '2026-11-30T08:33:00+07:00',
      endsAt: '2026-11-30T12:00:00+07:00',
    });
  });
  it('keeps the full period for a future day and refuses a period already over', () => {
    const now = Date.parse('2026-11-30T08:30:00+07:00');
    expect(buildTimeOffBody(draft({ period: 'morning', date: '2026-12-02' }), now)).toMatchObject({
      startsAt: '2026-12-02T00:00:00+07:00',
    });
    const late = Date.parse('2026-11-30T13:00:00+07:00');
    expect(draftError(draft({ period: 'morning', date: today }), today, late)).toBe('past');
    expect(draftError(draft({ period: 'afternoon', date: today }), today, late)).toBeNull();
  });
  it.each(['morning', 'afternoon'] as const)(
    'ignores hidden date range and times for %s',
    (period) => {
      expect(
        draftError(draft({ period, fromDate: '', toDate: '', startTime: '', endTime: '' }), today),
      ).toBeNull();
    },
  );
  it.each<Partial<TimeOffDraft>>([{ toDate: '2026-11-30' }, { fromDate: '' }, { toDate: '' }])(
    'rejects an invalid all-day date range %j',
    (patch) => {
      expect(draftError(draft(patch), today)).toBe('range');
    },
  );
  it.each<Partial<TimeOffDraft>>([
    { endTime: '13:00' },
    { endTime: '12:00' },
    { startTime: '' },
    { endTime: '' },
  ])('rejects invalid custom times %j', (patch) => {
    expect(draftError(draft({ ...patch, period: 'custom' }), today)).toBe('time');
  });
  it.each(['morning', 'afternoon', 'custom'] as const)('requires a date for %s', (period) => {
    expect(draftError(draft({ period, date: '' }), today)).toBe('date');
  });
  it.each<TimeOffDraft['period']>(['all-day', 'morning', 'afternoon', 'custom'])(
    'rejects a past date for %s',
    (period) => {
      expect(draftError(draft({ period, fromDate: '2026-11-29', date: '2026-11-29' }), today)).toBe(
        'past',
      );
    },
  );
  it.each<TimeOffDraft['period']>(['all-day', 'morning', 'afternoon', 'custom'])(
    'limits the trimmed reason to 500 code points for %s',
    (period) => {
      expect(draftError(draft({ period, reason: 'x'.repeat(501) }), today)).toBe('reason');
      expect(draftError(draft({ period, reason: ` ${'😀'.repeat(500)} ` }), today)).toBeNull();
    },
  );
});

describe('errorKeyOf', () => {
  it.each([
    [409, 'TIME_OFF_OVERLAP', 'overlap'],
    [422, 'TIME_OFF_IN_PAST', 'past'],
    [422, 'SWAP_DATE_IN_PAST', 'past'],
    [409, 'SWAP_ALREADY_PENDING', 'swapPending'],
    [422, 'SWAP_SOURCE_EMPTY', 'sourceEmpty'],
    [409, 'TEMPLATE_ARCHIVED', 'templateArchived'],
    [409, 'VERSION_CONFLICT', 'conflict'],
    [409, 'INVALID_TRANSITION', 'stale'],
    [403, 'PERMISSION_DENIED', 'forbidden'],
    [404, 'NOT_FOUND', 'gone'],
    [400, 'VALIDATION_FAILED', 'invalid'],
    [500, 'INTERNAL', 'generic'],
    [422, 'SOMETHING_NEW', 'generic'],
  ])('maps %s %s to %s', (status, code, key) => {
    expect(errorKeyOf(err(status, code))).toBe(key);
  });
  it('treats a non-API error as generic', () => {
    expect(errorKeyOf(new Error('x'))).toBe('generic');
  });
});

describe('requestBranches', () => {
  const branches = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ];
  const scope = (all: boolean, branchIds: string[]) => ({
    all,
    branchIds,
    assigned: false,
    own: false,
  });
  it('covers register or manage scopes only', () => {
    const me = (permissions: Record<string, unknown>) => ({ branches, permissions }) as never;
    expect(requestBranches(me({ 'shift.register': scope(false, ['a']) })).map((b) => b.id)).toEqual(
      ['a'],
    );
    expect(requestBranches(me({ 'shift.manage': scope(true, []) }))).toHaveLength(2);
    expect(
      requestBranches(
        me({ 'shift.register': scope(false, ['a']), 'shift.manage': scope(false, ['b']) }),
      ),
    ).toHaveLength(2);
    expect(requestBranches(me({}))).toEqual([]);
  });
  it('gives an own or assigned register scope every branch the user belongs to', () => {
    const me = (permissions: Record<string, unknown>) => ({ branches, permissions }) as never;
    const ownOnly = { all: false, branchIds: [], assigned: false, own: true };
    expect(requestBranches(me({ 'shift.register': ownOnly })).map((b) => b.id)).toEqual(['a', 'b']);
    expect(
      requestBranches(me({ 'shift.register': { ...ownOnly, own: false, assigned: true } })),
    ).toHaveLength(2);
    expect(requestBranches(me({ 'shift.register': scope(false, []) }))).toEqual([]);
  });
});

describe('windowOf', () => {
  it('spans 61 days from the given day', () => {
    expect(windowOf('2026-12-01')).toEqual({ from: '2026-12-01', to: '2027-01-31' });
  });
});

describe('manager decision helpers', () => {
  const off = (id: string, userId: string, status: string, startsAt = '2026-12-01T00:00:00.000Z') =>
    ({ id, userId, status, startsAt }) as never;
  it('decidable keeps only pending requests of other people, earliest first', async () => {
    const { decidable } = await import('../lib/shift/requests');
    const rows = decidable(
      [
        off('a', 'me', 'pending'),
        off('b', 'x', 'approved'),
        off('c', 'x', 'pending', '2026-12-05T00:00:00.000Z'),
      ],
      [{ id: 'd', userId: 'y', status: 'pending', sourceWorkDate: '2026-12-02' } as never],
      'me',
    );
    expect(rows.map((r) => r.item.id)).toEqual(['d', 'c']);
  });
  it('nameOf falls back to a neutral label without the id', async () => {
    const { nameOf } = await import('../lib/shift/requests');
    const id = '0190b2c0-0000-7000-8000-000000000009';
    expect(nameOf(new Map(), id, 'Nhân viên')).toBe('Nhân viên');
    expect(nameOf(new Map([[id, 'Lan']]), id, 'Nhân viên')).toBe('Lan');
  });
  it('rejectReason trims and counts by code point', async () => {
    const { rejectReason } = await import('../lib/shift/requests');
    expect(rejectReason('   ')).toBeNull();
    expect(rejectReason('a'.repeat(201))).toBeNull();
    expect(rejectReason(` ${'😀'.repeat(200)} `)).toBe('😀'.repeat(200));
  });
});
