import { describe, expect, it } from 'vitest';
import { CUSTOMER_PUSH_KINDS, JOB_CATALOGUE, jobRequestSchema } from './index.ts';

const tenantId = '0198b0f0-0000-7000-8000-000000000001';
const appointmentId = '0198b0f0-0000-7000-8000-000000000002';
const job = (data: Record<string, unknown>) => ({
  tenantId,
  type: 'customer_push.appointment',
  version: 1,
  data,
});

describe('customer_push.appointment job (S12-03a)', () => {
  it('runs on the shared push queue', () => {
    expect(JOB_CATALOGUE['customer_push.appointment'].queue).toBe('push');
  });
  it.each(CUSTOMER_PUSH_KINDS)('accepts {appointmentId, kind: %s}', (kind) => {
    expect(jobRequestSchema.safeParse(job({ appointmentId, kind })).success).toBe(true);
  });
  it.each([
    ['an extra key', { appointmentId, kind: 'appointment_confirmed', customerName: 'Lan' }],
    ['a staff kind', { appointmentId, kind: 'mention' }],
    ['a campaign kind', { appointmentId, kind: 'campaign_started' }],
    ['a bad id', { appointmentId: 'x', kind: 'appointment_confirmed' }],
    ['a missing kind', { appointmentId }],
  ])('rejects %s', (_name, data) => {
    expect(jobRequestSchema.safeParse(job(data)).success).toBe(false);
  });
});
