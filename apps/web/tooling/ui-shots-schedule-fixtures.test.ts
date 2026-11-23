// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { appointmentsFixture } from './ui-shots-appointments-fixtures.mjs';
import {
  SCHEDULE_FIXTURE_DATE,
  SCHEDULE_FIXTURE_PATTERNS,
  scheduleFixture,
} from './ui-shots-schedule-fixtures.mjs';

const branch = '0199f000-0000-7000-8000-00000000b001';
const weekQuery = 'from=2026-11-02&to=2026-11-08';
const dayQuery = 'from=2026-11-03&to=2026-11-03';
type Shift = { branchId: string; userId: string; startsAt: string; endsAt: string };
type ShiftBody = {
  items: Shift[];
  performers: Array<{ userId: string; displayName: string; isDoctor: boolean }>;
  performersTruncated: boolean;
};
type TimeOff = { status: string; allDay: boolean; startsAt: string; decidedAt: null };

function get(path: string) {
  const result = scheduleFixture(path, 'GET');
  expect(result).toBeTruthy();
  return result!;
}

describe('ui-shots schedule fixture', () => {
  it('reuses the appointment date and patterns', () => {
    expect(SCHEDULE_FIXTURE_DATE).toBe('2026-11-03');
    expect(SCHEDULE_FIXTURE_PATTERNS).toEqual(
      expect.arrayContaining(['**/api/branches/*/shifts**', '**/api/branches/*/time-off**']),
    );
  });

  it('returns shifts Mon-Sat, none on Sunday, echoing the branch id', () => {
    const body = get(`/api/branches/${branch}/shifts?${weekQuery}`).body as ShiftBody;
    expect(body.performersTruncated).toBe(false);
    expect(body.performers).toHaveLength(3);
    expect(body.items.every((item) => item.branchId === branch)).toBe(true);
    const days = new Set(body.items.map((item) => (item as Shift & { workDate: string }).workDate));
    expect([...days].sort()).toEqual([
      '2026-11-02',
      '2026-11-03',
      '2026-11-04',
      '2026-11-05',
      '2026-11-06',
      '2026-11-07',
    ]);
    expect(body.items.some((item) => new Date(item.startsAt).getUTCDay() === 0)).toBe(false);
  });

  it('returns one day for a date-only from==to query, like the day tab sends', () => {
    const body = get(`/api/branches/${branch}/shifts?${dayQuery}`).body as ShiftBody;
    const [lan, minh, third] = body.performers.map((p) => p.userId);
    const own = body.items.filter((item) => item.userId === lan);
    expect(own).toHaveLength(2);
    expect(own[0]!.endsAt < own[1]!.startsAt).toBe(true);
    expect(body.items.filter((item) => item.userId === minh)).toHaveLength(1);
    // Tuesday is an odd day index: the third performer only works on even ones.
    expect(body.items.filter((item) => item.userId === third)).toHaveLength(0);
    expect(body.items).toHaveLength(3);
    const wed = get(`/api/branches/${branch}/shifts?from=2026-11-04&to=2026-11-04`)
      .body as ShiftBody;
    expect(wed.items.filter((item) => item.userId === third)).toHaveLength(1);
  });

  it('filters by from/to and rejects invalid ranges', () => {
    const empty = get(`/api/branches/${branch}/shifts?from=2026-12-01&to=2026-12-02`)
      .body as ShiftBody;
    expect(empty.items).toEqual([]);
    expect(get(`/api/branches/${branch}/shifts?from=x&to=y`).status).toBe(404);
    expect(
      get(
        `/api/branches/${branch}/shifts?from=2026-11-01T17%3A00%3A00.000Z&to=2026-11-08T17%3A00%3A00.000Z`,
      ).status,
    ).toBe(404);
    expect(get(`/api/branches/${branch}/time-off`).status).toBe(404);
  });

  it('returns one approved and one pending all-day time-off', () => {
    const body = get(`/api/branches/${branch}/time-off?${weekQuery}`).body as unknown as {
      items: TimeOff[];
    };
    expect(body.items.map((item) => item.status).sort()).toEqual(['approved', 'pending']);
    expect(body.items.every((item) => item.allDay && item.decidedAt === null)).toBe(true);
    const on = (date: string) =>
      (
        get(`/api/branches/${branch}/time-off?from=${date}&to=${date}`).body as unknown as {
          items: TimeOff[];
        }
      ).items.map((item) => item.status);
    expect(on('2026-11-03')).toEqual([]);
    expect(on('2026-11-04')).toEqual(['approved']);
    expect(on('2026-11-05')).toEqual(['pending']);
    expect(on('2026-11-06')).toEqual([]);
  });

  it('rewrites appointment branch ids to the last seen schedule branch without mutating the shared fixture', () => {
    const apptPath = `/api/appointments?from=2026-11-02T17%3A00%3A00.000Z&to=2026-11-03T17%3A00%3A00.000Z`;
    const original = (
      appointmentsFixture(apptPath, 'GET')!.body as {
        items: Array<{ branchId: string }>;
      }
    ).items[0]!.branchId;
    get(`/api/branches/BRANCH-X/shifts?${dayQuery}`);
    const body = get(apptPath).body as { items: Array<{ branchId: string }> };
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.every((item) => item.branchId === 'BRANCH-X')).toBe(true);
    const again = appointmentsFixture(apptPath, 'GET')!.body as {
      items: Array<{ branchId: string }>;
    };
    expect(again.items.every((item) => item.branchId === original)).toBe(true);
    expect(original).not.toBe('BRANCH-X');
  });

  it('refuses writes, 404s unknown paths and delegates appointments', () => {
    expect(scheduleFixture(`/api/branches/${branch}/shifts`, 'POST')).toEqual({
      status: 409,
      body: { code: 'UI_SHOTS_READ_ONLY' },
    });
    expect(scheduleFixture('/api/appointments/x', 'DELETE')?.status).toBe(409);
    expect(scheduleFixture('/api/nothing', 'GET')).toBeNull();
    get(`/api/branches/${branch}/shifts?${dayQuery}`);
    const path = `/api/appointments?from=2026-11-02T17%3A00%3A00.000Z&to=2026-11-03T17%3A00%3A00.000Z`;
    const own = appointmentsFixture(path, 'GET')!.body as { items: Array<{ branchId: string }> };
    expect(scheduleFixture(path, 'GET')).toEqual({
      status: 200,
      body: { ...own, items: own.items.map((item) => ({ ...item, branchId: branch })) },
    });
  });

  it('keeps appointment performers inside the performer list and carries no phone or email', () => {
    const shifts = get(`/api/branches/${branch}/shifts?${weekQuery}`).body as ShiftBody;
    const ids = new Set(shifts.performers.map((p) => p.userId));
    const appts = get(
      `/api/appointments?from=2026-11-01T17%3A00%3A00.000Z&to=2026-11-08T17%3A00%3A00.000Z`,
    ).body as {
      items: Array<{ performerUserId: string | null }>;
    };
    for (const item of appts.items) {
      if (item.performerUserId) expect(ids.has(item.performerUserId)).toBe(true);
    }
    const text = JSON.stringify([
      shifts,
      get(`/api/branches/${branch}/time-off?${weekQuery}`).body,
    ]);
    expect(text).not.toMatch(/phone|email|@/i);
  });
});
