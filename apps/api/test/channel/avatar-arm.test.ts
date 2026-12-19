import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tx } from '../../src/platform/db/index.js';

const enqueue = vi.hoisted(() => vi.fn());
vi.mock('../../src/platform/queue/index.js', () => ({ enqueue }));

import {
  armAvatarBackfill,
  armAvatarFetch,
  AVATAR_BACKFILL_BUCKET_MS,
  AVATAR_BACKFILL_JOB,
  AVATAR_FETCH_BUCKET_MS,
  AVATAR_FETCH_JOB,
} from '../../src/modules/channel/avatar-arm.js';

const dialect = new PgDialect();
const TENANT = '0198B0F0-0000-7000-8000-000000000001';
const ACCOUNT = '0198b0f0-0000-7000-8000-000000000002';

function fakeTx(due: boolean) {
  const queries: string[] = [];
  const tx = {
    execute: async (q: SQL) => {
      const { sql: text } = dialect.sqlToQuery(q);
      queries.push(text);
      return { rows: due && text.startsWith('SELECT 1') ? [{ '?column?': 1 }] : [] };
    },
  } as unknown as Tx;
  return { tx, queries };
}

describe('armAvatarFetch (S26-02b)', () => {
  beforeEach(() => {
    enqueue.mockReset();
    enqueue.mockResolvedValue({ jobId: 'x', created: true });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T08:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('enqueues nothing when no avatar is due', async () => {
    const { tx, queries } = fakeTx(false);
    await armAvatarFetch(tx, TENANT, ACCOUNT);
    expect(enqueue).not.toHaveBeenCalled();
    expect(queries).toEqual([
      'SAVEPOINT avatar_arm',
      expect.stringMatching(/^SELECT 1 FROM channel_avatars v/),
      'RELEASE SAVEPOINT avatar_arm',
    ]);
    expect(queries[1]).toContain("v.status = 'pending'");
    expect(queries[1]).toContain('v.source_url IS NOT NULL');
    expect(queries[1]).toContain('v.next_attempt_at <= now()');
  });

  it('enqueues one empty-data job for the tenant when an avatar is due', async () => {
    const { tx } = fakeTx(true);
    await armAvatarFetch(tx, TENANT, ACCOUNT);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [, request, account, options] = enqueue.mock.calls[0]!;
    expect(request).toEqual({ tenantId: TENANT, type: AVATAR_FETCH_JOB, version: 1, data: {} });
    expect(account).toBeUndefined();
    expect(options.jobId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps the jobId inside a bucket and changes it in the next one', async () => {
    const { tx } = fakeTx(true);
    await armAvatarFetch(tx, TENANT, ACCOUNT);
    vi.setSystemTime(new Date('2026-12-20T08:00:01Z'));
    await armAvatarFetch(tx, TENANT.toLowerCase(), ACCOUNT);
    vi.setSystemTime(new Date(Date.now() + AVATAR_FETCH_BUCKET_MS));
    await armAvatarFetch(tx, TENANT, ACCOUNT);
    const ids = enqueue.mock.calls.map((c) => c[3].jobId as string);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('rolls back to its savepoint, releases it and resolves when enqueue throws', async () => {
    enqueue.mockRejectedValue(new Error('boom https://secret.zadn.vn/x'));
    const { tx, queries } = fakeTx(true);
    await expect(armAvatarFetch(tx, TENANT, ACCOUNT)).resolves.toBeUndefined();
    expect(queries).toEqual([
      'SAVEPOINT avatar_arm',
      expect.stringMatching(/^SELECT 1 FROM channel_avatars v/),
      'ROLLBACK TO SAVEPOINT avatar_arm',
      'RELEASE SAVEPOINT avatar_arm',
    ]);
  });
});

describe('armAvatarBackfill (S26-02d)', () => {
  beforeEach(() => {
    enqueue.mockReset();
    enqueue.mockResolvedValue({ jobId: 'x', created: true });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T08:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('enqueues one empty-data tenant job under its own savepoint', async () => {
    const { tx, queries } = fakeTx(false);
    await armAvatarBackfill(tx, TENANT);
    expect(queries).toEqual(['SAVEPOINT avatar_bf_arm', 'RELEASE SAVEPOINT avatar_bf_arm']);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [, request, account, options] = enqueue.mock.calls[0]!;
    expect(request).toEqual({ tenantId: TENANT, type: AVATAR_BACKFILL_JOB, version: 1, data: {} });
    expect(AVATAR_BACKFILL_JOB).toBe('channel.avatar_backfill');
    expect(account).toBeUndefined();
    expect(options.jobId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps the jobId inside a 30-minute bucket and changes it in the next one', async () => {
    const { tx } = fakeTx(false);
    await armAvatarBackfill(tx, TENANT);
    vi.setSystemTime(new Date('2026-12-20T08:00:01Z'));
    await armAvatarBackfill(tx, TENANT.toLowerCase());
    vi.setSystemTime(new Date(Date.now() + AVATAR_BACKFILL_BUCKET_MS));
    await armAvatarBackfill(tx, TENANT);
    const ids = enqueue.mock.calls.map((c) => c[3].jobId as string);
    expect(AVATAR_BACKFILL_BUCKET_MS).toBe(1_800_000);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('uses another jobId than the avatar fetch for the same tenant and bucket', async () => {
    const { tx } = fakeTx(true);
    await armAvatarFetch(tx, TENANT, ACCOUNT);
    await armAvatarBackfill(tx, TENANT);
    expect(enqueue.mock.calls[0]![3].jobId).not.toBe(enqueue.mock.calls[1]![3].jobId);
  });

  it('rolls back to its savepoint, releases it and resolves when enqueue throws', async () => {
    enqueue.mockRejectedValue(new Error('boom https://secret.zadn.vn/x'));
    const { tx, queries } = fakeTx(false);
    await expect(armAvatarBackfill(tx, TENANT)).resolves.toBeUndefined();
    expect(queries).toEqual([
      'SAVEPOINT avatar_bf_arm',
      'ROLLBACK TO SAVEPOINT avatar_bf_arm',
      'RELEASE SAVEPOINT avatar_bf_arm',
    ]);
  });
});
