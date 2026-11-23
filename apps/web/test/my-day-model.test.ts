import { describe, expect, it } from 'vitest';
import { canAck, emptyState, focusTarget, splitShifts } from '../lib/my-day/model';

const ID = '0190b2c0-0000-7000-8000-000000000001';
const shift = (workDate: string) => ({
  branchId: ID,
  workDate,
  startsAt: `${workDate}T01:00:00Z`,
  endsAt: `${workDate}T05:00:00Z`,
});

describe('my-day model', () => {
  it('splits shifts into today and tomorrow by workDate', () => {
    const out = splitShifts([shift('2026-11-15'), shift('2026-11-16')], '2026-11-15');
    expect(out.today.map((s) => s.workDate)).toEqual(['2026-11-15']);
    expect(out.tomorrow.map((s) => s.workDate)).toEqual(['2026-11-16']);
    expect(splitShifts([], '2026-11-15')).toEqual({ today: [], tomorrow: [] });
  });

  it('maps the empty states', () => {
    expect(emptyState({ offToday: 'time_off', hasAppointments: false })).toEqual({
      shift: 'timeOff',
      appointments: 'none',
    });
    expect(emptyState({ offToday: 'no_shift', hasAppointments: true }).shift).toBe('noShift');
    expect(emptyState({ offToday: null, hasAppointments: true })).toEqual({
      shift: null,
      appointments: null,
    });
  });

  it('acks only confirmed, not yet acknowledged appointments', () => {
    expect(canAck({ status: 'confirmed', performerAckAt: null })).toBe(true);
    expect(canAck({ status: 'confirmed', performerAckAt: '2026-11-15T01:00:00Z' })).toBe(false);
    for (const status of ['checked_in', 'completed', 'no_show'] as const)
      expect(canAck({ status, performerAckAt: null })).toBe(false);
  });

  it('classifies the appointment param', () => {
    expect(focusTarget(ID, [{ id: ID }])).toBe(ID);
    expect(focusTarget(ID, [])).toBe('missing');
    expect(focusTarget('junk', [{ id: ID }])).toBeNull();
    expect(focusTarget('', [{ id: ID }])).toBeNull();
    expect(focusTarget(null, [{ id: ID }])).toBeNull();
  });
});
