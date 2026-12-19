import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Tx } from '../../src/platform/db/index.js';
import { saveProfileAvatarSource } from '../../src/modules/channel/channel-avatar.js';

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
