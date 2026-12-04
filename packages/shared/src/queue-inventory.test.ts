import { describe, expect, it } from 'vitest';
import { JOB_CATALOGUE, jobRequestSchema } from './queue.ts';

describe('inventory.reconcile job catalogue', () => {
  const request = {
    tenantId: '0198b0f0-0000-7000-8000-000000000001',
    type: 'inventory.reconcile',
    version: 1,
    data: { slot: '2026-12-03T08' },
  };

  it('routes reconciliation to maintenance', () => {
    expect(JOB_CATALOGUE).toHaveProperty(['inventory.reconcile', 'queue'], 'maintenance');
  });

  it('accepts a v1 Vietnam hourly slot', () => {
    expect(jobRequestSchema.safeParse(request).success).toBe(true);
  });

  it.each([{}, { slot: '2026-12-03T08', extra: true }, { slot: '2026-12-03T24' }, { slot: 'x' }])(
    'rejects invalid data %j',
    (data) => expect(jobRequestSchema.safeParse({ ...request, data }).success).toBe(false),
  );

  it('rejects an unknown version', () => {
    expect(jobRequestSchema.safeParse({ ...request, version: 2 }).success).toBe(false);
  });
});

describe('inventory.alert job catalogue', () => {
  const request = {
    tenantId: '0198b0f0-0000-7000-8000-000000000001',
    type: 'inventory.alert',
    version: 1,
    data: { day: '2026-12-05' },
  };

  it('routes alerts to maintenance', () => {
    expect(JOB_CATALOGUE).toHaveProperty(['inventory.alert', 'queue'], 'maintenance');
  });

  it('accepts a Vietnam calendar day', () => {
    expect(jobRequestSchema.safeParse(request).success).toBe(true);
  });

  it.each([{ day: '2026-12-05', extra: true }, { day: '2026-13-40' }, { day: '2026-12-5' }])(
    'rejects invalid data %j',
    (data) => expect(jobRequestSchema.safeParse({ ...request, data }).success).toBe(false),
  );
});
