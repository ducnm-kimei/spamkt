import { APPOINTMENT_STATUSES } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { appointmentBucket, appointmentStatusView, whenOf } from '../lib/portal/appointment-view';
import messages from '../messages/vi.json';

const labels = messages.appointments.status as Record<string, string>;

describe('appointment view', () => {
  it.each(APPOINTMENT_STATUSES)('%s has a bucket, a tone and a label', (status) => {
    expect(['upcoming', 'history']).toContain(appointmentBucket(status));
    const view = appointmentStatusView(status);
    expect(['soon', 'ok', 'done', 'warn']).toContain(view.tone);
    expect(labels[view.labelKey.split('.').pop()!]).toBeTruthy();
  });
  it('buckets history statuses', () => {
    for (const s of ['completed', 'rejected', 'cancelled', 'no_show'])
      expect(appointmentBucket(s)).toBe('history');
    expect(appointmentBucket('confirmed')).toBe('upcoming');
  });
  it('shows an unknown status as upcoming with the updating label', () => {
    expect(appointmentBucket('foo')).toBe('upcoming');
    expect(appointmentStatusView('foo').labelKey).toBe('appointments.status.unknown');
  });
  it('reads the Vietnam day of an instant', () => {
    expect(whenOf('2026-12-10T17:30:00Z').day).toBe('11');
    expect(whenOf('2026-12-10T17:30:00Z').time).toBe('00:30');
  });
});
