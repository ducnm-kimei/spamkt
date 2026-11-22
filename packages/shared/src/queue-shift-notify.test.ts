import { describe, expect, it } from 'vitest';
import { jobRequestSchema } from './index.ts';

const id = (n: number) => `0198b0f0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const job = (data: Record<string, unknown>) => ({
  tenantId: id(1),
  type: 'shift.notify',
  version: 1,
  data,
});
const base = {
  kind: 'appointments_affected',
  branchId: id(2),
  refId: id(2),
  opId: id(3),
  actorId: null,
  userIds: [],
  appointmentIds: [id(4)],
};

describe('shift.notify job (S5-10a)', () => {
  it('accepts a job without groupId and one with a uuid groupId', () => {
    expect(jobRequestSchema.safeParse(job(base)).success).toBe(true);
    expect(jobRequestSchema.safeParse(job({ ...base, groupId: id(5) })).success).toBe(true);
  });
  it.each([
    ['a bad groupId', { groupId: 'x' }],
    ['an extra key', { customerName: 'Lan' }],
    ['more than 200 ids', { appointmentIds: Array.from({ length: 201 }, (_, i) => id(i + 10)) }],
  ])('rejects %s', (_name, change) => {
    expect(jobRequestSchema.safeParse(job({ ...base, ...change })).success).toBe(false);
  });
});
