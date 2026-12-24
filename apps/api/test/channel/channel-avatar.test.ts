import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Tx } from '../../src/platform/db/index.js';
import {
  saveBackfillAvatar,
  saveProfileAvatarSource,
  touchAvatarMarker,
} from '../../src/modules/channel/channel-avatar.js';

const dialect = new PgDialect();
const GOOD = 'https://s120-ava-talk.zadn.vn/a/b.jpg';

function fakeTx(failOn?: RegExp, insertRows: unknown[] = []) {
  const queries: { text: string; params: unknown[] }[] = [];
  const tx = {
    execute: async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      queries.push({ text, params });
      if (failOn?.test(text)) throw new Error('boom secret-uid https://secret.zadn.vn/x');
      return { rows: text.startsWith('INSERT INTO channel_avatars') ? insertRows : [] };
    },
  } as unknown as Tx;
  return { tx, queries };
}

describe('saveProfileAvatarSource (S26-01c)', () => {
  it('saves under a savepoint: SAVEPOINT, INSERT .. ON CONFLICT only filling an empty URL, RELEASE', async () => {
    const { tx, queries } = fakeTx();
    await saveProfileAvatarSource(tx, { accountId: 'acc-1', uid: 'uid-1', avatarUrl: GOOD });
    const texts = queries.map((q) => q.text);
    expect(texts).toHaveLength(3);
    expect(texts[0]).toMatch(/^SAVEPOINT profile_avatar$/);
    expect(texts[1]).toContain('INSERT INTO channel_avatars');
    expect(texts[1]).toContain('ON CONFLICT');
    expect(texts[1]).toContain('source_url IS NULL');
    expect(texts[1]).not.toMatch(/FOR (SHARE|UPDATE)/);
    expect(texts[2]).toMatch(/^RELEASE SAVEPOINT profile_avatar$/);
    expect(queries[1]!.params).toEqual(expect.arrayContaining(['uid-1', GOOD, 'acc-1']));
  });

  it.each([
    ['null', null],
    ['http scheme', 'http://x'],
    ['look-alike host', 'https://evilzdn.vn/a'],
    ['too long', `https://zdn.vn/${'a'.repeat(2001)}`],
  ])('runs no query for %s', async (_name, avatarUrl) => {
    const { tx, queries } = fakeTx();
    await saveProfileAvatarSource(tx, { accountId: 'acc-1', uid: 'uid-1', avatarUrl });
    expect(queries).toHaveLength(0);
  });

  it('rolls back to the savepoint, releases it and resolves when the INSERT fails', async () => {
    const { tx, queries } = fakeTx(/^INSERT INTO channel_avatars/);
    await expect(
      saveProfileAvatarSource(tx, { accountId: 'acc-1', uid: 'secret-uid', avatarUrl: GOOD }),
    ).resolves.toBeUndefined();
    expect(queries.map((q) => q.text)).toEqual([
      'SAVEPOINT profile_avatar',
      expect.stringContaining('INSERT INTO channel_avatars'),
      'ROLLBACK TO SAVEPOINT profile_avatar',
      'RELEASE SAVEPOINT profile_avatar',
    ]);
  });

  it('asks the INSERT to return the written tenant (S26-02b)', async () => {
    const { tx, queries } = fakeTx();
    await saveProfileAvatarSource(tx, { accountId: 'acc-1', uid: 'uid-1', avatarUrl: GOOD });
    expect(queries[1]!.text).toMatch(/RETURNING tenant_id$/);
  });

  it('arms the fetch after RELEASE when the INSERT wrote a row (S26-02b)', async () => {
    const { tx, queries } = fakeTx(undefined, [{ tenant_id: 'tenant-1' }]);
    await saveProfileAvatarSource(tx, { accountId: 'acc-1', uid: 'uid-1', avatarUrl: GOOD });
    const texts = queries.map((q) => q.text);
    expect(texts.slice(0, 3)).toEqual([
      'SAVEPOINT profile_avatar',
      expect.stringContaining('INSERT INTO channel_avatars'),
      'RELEASE SAVEPOINT profile_avatar',
    ]);
    expect(texts[3]).toBe('SAVEPOINT avatar_arm');
  });

  it('does not arm when the INSERT fails (S26-02b)', async () => {
    const { tx, queries } = fakeTx(/^INSERT INTO channel_avatars/, [{ tenant_id: 'tenant-1' }]);
    await saveProfileAvatarSource(tx, { accountId: 'acc-1', uid: 'uid-1', avatarUrl: GOOD });
    expect(queries.some((q) => q.text.includes('avatar_arm'))).toBe(false);
  });
});

// S26-02d: rows by statement prefix (INSERT = the upsert, UPDATE = the same-URL requeue).
function backfillTx(rows: { insert?: unknown[]; update?: unknown[] } = {}, failOn?: RegExp) {
  const queries: { text: string; params: unknown[] }[] = [];
  const tx = {
    execute: async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      queries.push({ text, params });
      if (failOn?.test(text)) throw new Error('boom secret-uid https://secret.zadn.vn/x');
      if (text.startsWith('INSERT INTO channel_avatars')) return { rows: rows.insert ?? [] };
      if (text.startsWith('UPDATE channel_avatars')) return { rows: rows.update ?? [] };
      return { rows: [] };
    },
  } as unknown as Tx;
  return { tx, queries, texts: () => queries.map((q) => q.text) };
}

describe('saveBackfillAvatar (S26-02d)', () => {
  it('upserts under a savepoint, replacing a different URL of an active account, then arms', async () => {
    const { tx, queries, texts } = backfillTx({ insert: [{ tenant_id: 'tenant-1' }] });
    await saveBackfillAvatar(tx, { accountId: 'acc-1', uid: 'uid-1', avatarUrl: GOOD });
    expect(texts().slice(0, 3)).toEqual([
      'SAVEPOINT backfill_avatar',
      expect.stringContaining('INSERT INTO channel_avatars'),
      'RELEASE SAVEPOINT backfill_avatar',
    ]);
    expect(texts()[1]).toContain("a.lifecycle = 'active'");
    expect(texts()[1]).toContain('source_url IS DISTINCT FROM EXCLUDED.source_url');
    expect(texts()[1]).toMatch(/RETURNING tenant_id$/);
    expect(queries[1]!.params).toEqual(expect.arrayContaining(['uid-1', GOOD, 'acc-1']));
    expect(texts()[3]).toBe('SAVEPOINT avatar_arm');
    expect(texts().some((t) => t.startsWith('UPDATE channel_avatars'))).toBe(false);
  });

  it('requeues a stale copy with the same URL when the upsert wrote nothing, then arms', async () => {
    const { tx, queries, texts } = backfillTx({ update: [{ tenant_id: 'tenant-1' }] });
    await saveBackfillAvatar(tx, { accountId: 'acc-1', uid: 'uid-1', avatarUrl: GOOD });
    expect(texts().slice(0, 4)).toEqual([
      'SAVEPOINT backfill_avatar',
      expect.stringContaining('INSERT INTO channel_avatars'),
      expect.stringMatching(/^UPDATE channel_avatars/),
      'RELEASE SAVEPOINT backfill_avatar',
    ]);
    expect(texts()[2]).toContain("SET status = 'pending', attempts = 0, last_error = NULL");
    expect(texts()[2]).toContain("status <> 'pending'");
    expect(texts()[2]).toContain('fetched_at');
    expect(texts()[2]).toContain("interval '30 days'");
    expect(texts()[2]).toContain("status = 'failed'");
    expect(texts()[2]).toContain('source_url = ');
    expect(queries[2]!.params).toEqual(expect.arrayContaining(['uid-1', GOOD, 'acc-1']));
    expect(texts()[4]).toBe('SAVEPOINT avatar_arm');
  });

  it('does not arm when neither the upsert nor the requeue changed a row', async () => {
    const { tx, texts } = backfillTx();
    await saveBackfillAvatar(tx, { accountId: 'acc-1', uid: 'uid-1', avatarUrl: GOOD });
    expect(texts()).toHaveLength(4);
    expect(texts().some((t) => t.includes('avatar_arm'))).toBe(false);
  });

  it.each([
    ['null', null],
    ['http scheme', 'http://x'],
    ['look-alike host', 'https://evilzdn.vn/a'],
  ])('only touches the marker for %s', async (_name, avatarUrl) => {
    const { tx, texts } = backfillTx();
    await saveBackfillAvatar(tx, { accountId: 'acc-1', uid: 'uid-1', avatarUrl });
    expect(texts()).toEqual([
      'SAVEPOINT backfill_marker',
      expect.stringContaining('INSERT INTO channel_avatars'),
      'RELEASE SAVEPOINT backfill_marker',
    ]);
    expect(texts()[1]).not.toContain('source_url');
  });

  it('rolls back to its savepoint, releases it, does not arm and resolves when the upsert fails', async () => {
    const { tx, texts } = backfillTx({ insert: [{ tenant_id: 'tenant-1' }] }, /^INSERT INTO/);
    await expect(
      saveBackfillAvatar(tx, { accountId: 'acc-1', uid: 'secret-uid', avatarUrl: GOOD }),
    ).resolves.toBeUndefined();
    expect(texts()).toEqual([
      'SAVEPOINT backfill_avatar',
      expect.stringContaining('INSERT INTO channel_avatars'),
      'ROLLBACK TO SAVEPOINT backfill_avatar',
      'RELEASE SAVEPOINT backfill_avatar',
    ]);
  });

  it('rolls back and resolves when the requeue fails', async () => {
    const { tx, texts } = backfillTx({}, /^UPDATE channel_avatars/);
    await expect(
      saveBackfillAvatar(tx, { accountId: 'acc-1', uid: 'uid-1', avatarUrl: GOOD }),
    ).resolves.toBeUndefined();
    expect(texts().slice(-2)).toEqual([
      'ROLLBACK TO SAVEPOINT backfill_avatar',
      'RELEASE SAVEPOINT backfill_avatar',
    ]);
  });
});

describe('touchAvatarMarker (S26-02d)', () => {
  it('inserts a marker row or bumps updated_at only, never source_url or status', async () => {
    const { tx, queries, texts } = backfillTx();
    await touchAvatarMarker(tx, { accountId: 'acc-1', uid: 'uid-1' });
    expect(texts()).toEqual([
      'SAVEPOINT backfill_marker',
      expect.stringContaining('INSERT INTO channel_avatars'),
      'RELEASE SAVEPOINT backfill_marker',
    ]);
    expect(texts()[1]).toContain('ON CONFLICT (tenant_id, channel_account_id, kind, external_id)');
    expect(texts()[1]).toContain('DO UPDATE SET updated_at = now()');
    expect(texts()[1]).not.toContain('source_url');
    expect(texts()[1]).not.toContain('status');
    expect(queries[1]!.params).toEqual(expect.arrayContaining(['uid-1', 'acc-1']));
  });

  it('rolls back to its savepoint, releases it and resolves when the INSERT fails', async () => {
    const { tx, texts } = backfillTx({}, /^INSERT INTO channel_avatars/);
    await expect(
      touchAvatarMarker(tx, { accountId: 'acc-1', uid: 'secret-uid' }),
    ).resolves.toBeUndefined();
    expect(texts()).toEqual([
      'SAVEPOINT backfill_marker',
      expect.stringContaining('INSERT INTO channel_avatars'),
      'ROLLBACK TO SAVEPOINT backfill_marker',
      'RELEASE SAVEPOINT backfill_marker',
    ]);
  });
});
