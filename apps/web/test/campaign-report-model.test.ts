import { CAMPAIGN_STATUSES } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  endView,
  flowSteps,
  labelCounts,
  rangeState,
  reportable,
  reportCodeKey,
  triggerView,
  unknownCodeLabel,
} from '../lib/campaign/report';

describe('campaign report views', () => {
  const steps = [{ delayDays: 0 }, { delayDays: 2 }, { delayDays: 5 }];
  it('accumulates step delays without inventing customer counts', () => {
    expect(flowSteps(steps)).toEqual([
      { no: 1, day: 0, customers: null },
      { no: 2, day: 2, customers: null },
      { no: 3, day: 7, customers: null },
    ]);
    expect(flowSteps(steps, { steps: [{ stepNo: 2, customersAtStep: 3 }] })).toEqual([
      { no: 1, day: 0, customers: 0 },
      { no: 2, day: 2, customers: 3 },
      { no: 3, day: 7, customers: 0 },
    ]);
    expect(
      flowSteps([{ delayDays: 0 }], { steps: [{ stepNo: 1, customersAtStep: null }] }),
    ).toEqual([{ no: 1, day: 0, customers: null }]);
  });
  it.each([
    { raw: null },
    { raw: [] },
    { raw: [{ delayDays: 'x' }] },
    { raw: [{ delayDays: 61 }] },
    { raw: [{ delayDays: -1 }] },
    { raw: [{ delayDays: 1.5 }] },
    { raw: [null] },
    { raw: ['x'] },
  ])('rejects invalid steps: $raw', ({ raw }) => {
    expect(flowSteps(raw)).toBeNull();
  });
  it('uses the Vietnam end date and calendar days left', () => {
    expect(endView('2027-02-25T16:59:00.000Z', Date.parse('2026-12-01T03:00:00Z'))).toEqual({
      date: '25/02',
      left: 86,
    });
    expect(endView('2026-12-01T16:59:00Z', Date.parse('2026-12-01T03:00:00Z'))?.left).toBe(0);
    expect(endView('2026-11-30T16:59:00Z', Date.parse('2026-12-01T03:00:00Z'))?.left).toBe(-1);
    expect(endView('2026-11-30T17:00:00Z', Date.parse('2026-12-01T03:00:00Z'))?.date).toBe('01/12');
  });
  it.each([null, undefined, 'nope'])('omits an invalid end date: %s', (raw) => {
    expect(endView(raw, Date.now())).toBeNull();
  });
  it.each([
    ['error', 'not_connected', 'error.not_connected'],
    ['error', 'weird', 'error.unknown'],
    ['skip', 'opted_out', 'skip.opted_out'],
    ['skip', 'x', 'skip.unknown'],
  ] as const)('maps %s %s to a safe translation key', (group, code, expected) => {
    expect(reportCodeKey(group, code)).toBe(expected);
  });
  it.each([
    {
      group: 'error' as const,
      items: [
        { code: 'not_connected', count: 1 },
        { code: 'weird_code', count: 2 },
        { code: 'other_code', count: 1 },
        { code: 'not_connected', count: 1 },
      ],
      expected: [
        { key: 'error.unknown', count: 3 },
        { key: 'error.not_connected', count: 2 },
      ],
    },
    {
      group: 'skip' as const,
      items: [
        { code: 'z', count: 1 },
        { code: 'x', count: 1 },
        { code: 'opted_out', count: 2 },
        { code: 'frequency_cap', count: 2 },
      ],
      expected: [
        { key: 'skip.frequency_cap', count: 2 },
        { key: 'skip.opted_out', count: 2 },
        { key: 'skip.unknown', count: 2 },
      ],
    },
    { group: 'error' as const, items: [], expected: [] },
    { group: 'skip' as const, items: [], expected: [] },
  ])('aggregates and sorts safe $group labels', ({ group, items, expected }) => {
    expect(labelCounts(group, items)).toEqual(expected);
  });
  it.each([
    ['sdk_216', { key: 'unknownCode.sdk', sdk: '216' }],
    ['sdk_m3', { key: 'unknownCode.sdk', sdk: '-3' }],
    ['sdk_0', { key: 'unknownCode.sdk', sdk: '0' }],
    ['no_code', { key: 'unknownCode.none' }],
    ['sdk_', { key: 'unknownCode.none' }],
    ['sdk_21x', { key: 'unknownCode.none' }],
  ])('labels the unknown result code %s', (code, expected) => {
    expect(unknownCodeLabel(code)).toEqual(expected);
  });
  it.each([
    ['', '', 'ok'],
    ['2026-11-01', '', 'incomplete'],
    ['', '2026-11-01', 'incomplete'],
    ['2026-11-02', '2026-11-01', 'order'],
    ['2026-09-01', '2026-12-02', 'tooLong'],
    ['2026-09-01', '2026-12-01', 'ok'],
  ])('checks the inclusive report range %s to %s', (from, to, expected) => {
    expect(rangeState(from!, to!)).toBe(expected);
  });
  it.each(CAMPAIGN_STATUSES)('checks whether %s is reportable', (status) => {
    expect(reportable(status)).toBe(!['draft', 'pending_approval', 'rejected'].includes(status));
  });
  it('reads birthday, service, delay and inactivity trigger views', () => {
    expect(triggerView({ type: 'birthday' })).toEqual({
      type: 'birthday',
      allServices: true,
      serviceCount: 0,
      delayValue: '1',
      delayUnit: 'hour',
      inactiveDays: 60,
    });
    expect(
      triggerView({ type: 'appointment_completed', serviceIds: null, delayMinutes: 1440 }),
    ).toMatchObject({ allServices: true, serviceCount: 0, delayValue: '1', delayUnit: 'day' });
    expect(
      triggerView({
        type: 'appointment_completed',
        serviceIds: ['0190b2c0-0000-7000-8000-000000000001'],
        delayMinutes: 60,
      }),
    ).toMatchObject({ allServices: false, serviceCount: 1, delayValue: '1', delayUnit: 'hour' });
    expect(triggerView({ type: 'new_customer', delayMinutes: 60 })).toMatchObject({
      type: 'new_customer',
      delayValue: '1',
      delayUnit: 'hour',
    });
    expect(triggerView({ type: 'reactivation', inactiveDays: 90 })?.inactiveDays).toBe(90);
  });
  it.each([null, { type: 'x' }])('omits an invalid trigger: %j', (raw) => {
    expect(triggerView(raw)).toBeNull();
  });
});
