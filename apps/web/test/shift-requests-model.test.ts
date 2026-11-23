import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  buildTimeOffBody,
  draftError,
  errorKeyOf,
  ownRequests,
  requestBranches,
  windowOf,
  type TimeOffDraft,
} from '../lib/shift/requests';

const err = (status: number, code: string) => new ApiError(status, { code } as never, 'req');
const draft = (patch: Partial<TimeOffDraft> = {}): TimeOffDraft => ({
  allDay: true,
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

describe('buildTimeOffBody', () => {
  it('builds an all-day body without times or userId and drops a blank reason', () => {
    const body = buildTimeOffBody(draft({ reason: '   ' }));
    expect(body).toEqual({ allDay: true, fromDate: '2026-12-01', toDate: '2026-12-02' });
    expect(body).not.toHaveProperty('startsAt');
    expect(body).not.toHaveProperty('userId');
  });
  it('builds an hourly body with +07:00 offsets and a trimmed reason', () => {
    expect(buildTimeOffBody(draft({ allDay: false, reason: ' việc nhà ' }))).toEqual({
      allDay: false,
      startsAt: '2026-12-01T13:00:00+07:00',
      endsAt: '2026-12-01T17:00:00+07:00',
      reason: 'việc nhà',
    });
  });
});

describe('draftError', () => {
  const today = '2026-11-30';
  it('accepts a valid draft', () => {
    expect(draftError(draft(), today)).toBeNull();
    expect(draftError(draft({ allDay: false }), today)).toBeNull();
  });
  it('rejects an end date before the start', () => {
    expect(draftError(draft({ toDate: '2026-11-30' }), today)).toBe('range');
  });
  it('rejects an end time that is not after the start', () => {
    expect(draftError(draft({ allDay: false, endTime: '13:00' }), today)).toBe('time');
    expect(draftError(draft({ allDay: false, endTime: '12:00' }), today)).toBe('time');
  });
  it('rejects a day in the past', () => {
    expect(draftError(draft({ fromDate: '2026-11-29', toDate: '2026-12-01' }), today)).toBe('past');
    expect(draftError(draft({ allDay: false, date: '2026-11-29' }), today)).toBe('past');
  });
  it('rejects empty dates and too long reasons', () => {
    expect(draftError(draft({ fromDate: '' }), today)).toBe('range');
    expect(draftError(draft({ reason: 'x'.repeat(501) }), today)).toBe('reason');
  });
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
