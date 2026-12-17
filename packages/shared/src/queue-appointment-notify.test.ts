import { describe, expect, it } from 'vitest';
import { APPOINTMENT_NOTIFICATION_KINDS, jobRequestSchema } from './index.ts';

const tenantId = '0198b0f0-0000-7000-8000-000000000001';
const appointmentId = '0198b0f0-0000-7000-8000-000000000002';
const job = (data: Record<string, unknown>) => ({
  tenantId,
  type: 'appointment.notify',
  version: 1,
  data,
});

describe('appointment.notify job (S4-11a)', () => {
  it.each(APPOINTMENT_NOTIFICATION_KINDS)('accepts {appointmentId, kind: %s}', (kind) => {
    const parsed = jobRequestSchema.safeParse(job({ appointmentId, kind }));
    expect(parsed.success).toBe(true);
  });
  it.each([
    ['an extra key', { appointmentId, kind: 'appointment_pending', customerName: 'Lan' }],
    ['an unknown kind', { appointmentId, kind: 'mention' }],
    ['a missing kind', { appointmentId }],
    ['a bad id', { appointmentId: 'x', kind: 'appointment_pending' }],
  ])('rejects %s', (_name, data) => {
    expect(jobRequestSchema.safeParse(job(data)).success).toBe(false);
  });
});

describe('reminder.appointment v1 (S5-08b)', () => {
  const startsAt = '2027-01-15T03:00:00.000Z';
  const reminder = (data: Record<string, unknown>) => ({
    tenantId,
    type: 'reminder.appointment',
    version: 1,
    data,
  });
  it('accepts only the appointment id and scheduled ISO start', () => {
    expect(jobRequestSchema.safeParse(reminder({ appointmentId, startsAt })).success).toBe(true);
  });
  it.each([
    ['missing startsAt', { appointmentId }],
    ['message text', { appointmentId, startsAt, text: 'private' }],
    ['invalid startsAt', { appointmentId, startsAt: 'tomorrow' }],
  ])('rejects %s', (_name, data) => {
    expect(jobRequestSchema.safeParse(reminder(data)).success).toBe(false);
  });
});

describe('appointment.notice_lookup v1 (S12-02a)', () => {
  const lookup = (data: Record<string, unknown>) => ({
    tenantId,
    type: 'appointment.notice_lookup',
    version: 1,
    data,
  });
  const reminderId = '0198b0f0-0000-7000-8000-000000000003';
  it.each(['received', 'confirmed', 'rejected', 'reminder_24h', 'reminder_2h'])(
    'accepts kind %s with nullable ids',
    (kind) => {
      expect(
        jobRequestSchema.safeParse(
          lookup({ appointmentId, kind, reminderId: null, reasonCode: null }),
        ).success,
      ).toBe(true);
      expect(
        jobRequestSchema.safeParse(
          lookup({ appointmentId, kind, reminderId, reasonCode: 'unavailable' }),
        ).success,
      ).toBe(true);
    },
  );
  const ok = { appointmentId, kind: 'confirmed', reminderId: null, reasonCode: null };
  it.each([
    ['phone', { ...ok, phone: '0900000000' }],
    ['uid', { ...ok, uid: 'u1' }],
    ['text', { ...ok, text: 'hi' }],
    ['a bad id', { ...ok, appointmentId: 'x' }],
    ['an unknown kind', { ...ok, kind: 'proposed' }],
    ['a missing reminderId', { appointmentId, kind: 'confirmed', reasonCode: null }],
  ])('rejects %s', (_name, data) => {
    expect(jobRequestSchema.safeParse(lookup(data)).success).toBe(false);
  });
});
