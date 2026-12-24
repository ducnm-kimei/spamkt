import { describe, expect, it } from 'vitest';
import { JOB_CATALOGUE, jobRequestSchema } from './queue.ts';

describe('channel.avatar_fetch job catalogue (S26-02b)', () => {
  const request = {
    tenantId: '0198b0f0-0000-7000-8000-000000000001',
    type: 'channel.avatar_fetch',
    version: 1,
    data: {},
  };

  it('routes avatar fetches to the media queue', () => {
    expect(JOB_CATALOGUE).toHaveProperty(['channel.avatar_fetch', 'queue'], 'media');
  });

  it('accepts a v1 tenant-only job with empty data', () => {
    expect(jobRequestSchema.safeParse(request).success).toBe(true);
  });

  it.each([{ extra: 1 }, { url: 'https://zdn.vn/a.jpg' }])('rejects data %j', (data) =>
    expect(jobRequestSchema.safeParse({ ...request, data }).success).toBe(false),
  );

  it('rejects an unknown version', () => {
    expect(jobRequestSchema.safeParse({ ...request, version: 2 }).success).toBe(false);
  });
});

describe('channel.avatar_backfill job catalogue (S26-02d)', () => {
  const request = {
    tenantId: '0198b0f0-0000-7000-8000-000000000001',
    type: 'channel.avatar_backfill',
    version: 1,
    data: {},
  };

  it('routes the backfill to the maintenance queue', () => {
    expect(JOB_CATALOGUE).toHaveProperty(['channel.avatar_backfill', 'queue'], 'maintenance');
  });

  it('accepts a v1 tenant-only job with empty data', () => {
    expect(jobRequestSchema.safeParse(request).success).toBe(true);
  });

  it.each([{ extra: 1 }, { uid: 'u1' }, { url: 'https://zdn.vn/a.jpg' }])(
    'rejects data %j',
    (data) => expect(jobRequestSchema.safeParse({ ...request, data }).success).toBe(false),
  );

  it('rejects an unknown version', () => {
    expect(jobRequestSchema.safeParse({ ...request, version: 2 }).success).toBe(false);
  });
});
