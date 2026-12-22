import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  appointmentActions,
  appointmentErrorKey,
  appointmentReasonKey,
} from '../lib/appointments/detail';
import messages from '../messages/vi.json';

describe('appointment detail model', () => {
  it('orders server actions and requires the edit callback', () => {
    expect(appointmentActions(['edit', 'confirm', 'propose', 'reject'])).toEqual([
      'reject',
      'propose',
      'confirm',
    ]);
    expect(appointmentActions(['edit'], true)).toEqual(['edit']);
    expect(appointmentActions(['cancel', 'check-in', 'no-show'])).toEqual([
      'check-in',
      'no-show',
      'cancel',
    ]);
    expect(appointmentActions(['start'])).toEqual(['start']);
    expect(appointmentActions([])).toEqual([]);
  });
  it.each([
    ['appointment_expired', 'past_due'],
    ['appointment_auto_no_show', 'past_due'],
    ['proposal_expired', 'proposal_expired'],
    ['customer_request', 'customer_request'],
    ['unavailable', 'unavailable'],
    ['x', 'other'],
  ])('shows reason %s as %s', (code, key) => {
    expect(appointmentReasonKey(code)).toBe(key);
  });
  it('has the Vietnamese label for a system-closed appointment', () => {
    expect(messages.appointments.detail.reasons.past_due).toBe('Hệ thống tự đóng: quá ngày hẹn');
  });
  it.each([
    ['SLOT_TAKEN', 'slotTaken'],
    ['START_NOT_ON_STEP', 'startNotOnStep'],
    ['VERSION_CONFLICT', 'versionConflict'],
    ['INVALID_TRANSITION', 'invalidTransition'],
    ['PERFORMER_NOT_QUALIFIED', 'performerNotQualified'],
    ['RESOURCE_IN_USE', 'resourceInUse'],
    ['UNKNOWN', 'generic'],
  ])('maps %s to %s', (code, key) => {
    expect(appointmentErrorKey(new ApiError(409, null, '', code))).toBe(key);
  });
  it.each([
    [403, 'forbidden'],
    [404, 'notFound'],
  ] as const)('maps HTTP %s', (status, key) => {
    expect(appointmentErrorKey(new ApiError(status, null, '', 'UNKNOWN'))).toBe(key);
  });
  it('handles non-API errors', () =>
    expect(appointmentErrorKey(new Error('offline'))).toBe('generic'));
});
