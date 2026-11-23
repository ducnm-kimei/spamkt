// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { appointmentsFixture } from './ui-shots-appointments-fixtures.mjs';
import {
  SCHEDULE_FIXTURE_DATE,
  SCHEDULE_FIXTURE_PATTERNS,
  scheduleFixture,
} from './ui-shots-schedule-fixtures.mjs';

const branch = '0199f000-0000-7000-8000-00000000b001';
const weekQuery = 'from=2026-11-01T17%3A00%3A00.000Z&to=2026-11-08T17%3A00%3A00.000Z';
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
    const days = new Set(body.items.map((item) => item.startsAt.slice(0, 10)));
    expect(days.has('2026-11-08')).toBe(false);
    expect(body.items.some((item) => new Date(item.startsAt).getUTCDay() === 0)).toBe(false);
  });

  it('gives Lan two segments per day with a lunch gap', () => {
    const body = get(
      `/api/branches/${branch}/shifts?from=2026-11-02T17%3A00%3A00.000Z&to=2026-11-03T17%3A00%3A00.000Z`,
    ).body as ShiftBody;
    const lan = body.performers[0]!.userId;
    const own = body.items.filter((item) => item.userId === lan);
    expect(own).toHaveLength(2);
    expect(own[0]!.endsAt < own[1]!.startsAt).toBe(true);
  });

  it('filters by from/to and rejects invalid ranges', () => {
    const empty = get(
      `/api/branches/${branch}/shifts?from=2026-12-01T00%3A00%3A00.000Z&to=2026-12-02T00%3A00%3A00.000Z`,
    ).body as ShiftBody;
    expect(empty.items).toEqual([]);
    expect(get(`/api/branches/${branch}/shifts?from=x&to=y`).status).toBe(404);
    expect(get(`/api/branches/${branch}/time-off`).status).toBe(404);
  });

  it('returns one approved and one pending all-day time-off', () => {
    const body = get(`/api/branches/${branch}/time-off?${weekQuery}`).body as { items: TimeOff[] };
    expect(body.items.map((item) => item.status).sort()).toEqual(['approved', 'pending']);
    expect(body.items.every((item) => item.allDay && item.decidedAt === null)).toBe(true);
  });

  it('refuses writes, 404s unknown paths and delegates appointments', () => {
    expect(scheduleFixture(`/api/branches/${branch}/shifts`, 'POST')).toEqual({
      status: 409,
      body: { code: 'UI_SHOTS_READ_ONLY' },
    });
    expect(scheduleFixture('/api/appointments/x', 'DELETE')?.status).toBe(409);
    expect(scheduleFixture('/api/nothing', 'GET')).toBeNull();
    const path = `/api/appointments?from=2026-11-02T17%3A00%3A00.000Z&to=2026-11-03T17%3A00%3A00.000Z`;
    expect(scheduleFixture(path, 'GET')).toEqual(appointmentsFixture(path, 'GET'));
  });

  it('keeps appointment performers inside the performer list and carries no phone or email', () => {
    const shifts = get(`/api/branches/${branch}/shifts?${weekQuery}`).body as ShiftBody;
    const ids = new Set(shifts.performers.map((p) => p.userId));
    const appts = get(`/api/appointments?${weekQuery}`).body as {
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
