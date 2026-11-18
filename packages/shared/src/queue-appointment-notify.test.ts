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
