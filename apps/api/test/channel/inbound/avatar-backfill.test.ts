// S26-02d (CLAUDE.md invariants 1, 5, 6): the quota-bounded avatar backfill against a real DB under
// RLS and a real Redis, with a fake gateway answering on the profile command list (no Zalo).
// Synthetic uids and URLs; none of them may reach the logs.
import { Writable } from 'node:stream';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  zaloProfileCommandKey,
  zaloProfileReplyKey,
  zaloProfileRequestSchema,
  type ZaloProfileReply,
} from '@spamkt/shared';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import { createChannelAccount } from '../../../src/modules/channel/channel-account.repository.js';
import { lockAccount } from '../../../src/modules/channel/inbound/ingest.js';
import {
  AVATAR_BACKFILL_PER_HOUR,
  createAvatarBackfillLogger,
  processAvatarBackfill,
} from '../../../src/modules/channel/inbound/avatar-backfill.js';
import { findOrCreateCustomer } from '../../../src/modules/chat/inbound/thread.repository.js';
import { markProfileLookup } from '../../../src/modules/customer/zalo-profile-link.js';
import { onGatewayConnection } from '../../support/db.js';
import { createTestTenant } from '../../support/tenant-fixture.js';

const redis = new Redis({
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
});
redis.on('error', () => {
  /* Awaited commands report failures. */
});
afterAll(async () => {
  try {
    await redis.quit();
  } finally {
    await closeDatabase();
  }
});

const AVATAR = (n: string) => `https://s120-ava-talk.zadn.vn/a/${n}.jpg`;
const OLD = AVATAR('old');

async function account(tenantId = '') {
  tenantId ||= await createTestTenant(`Avatar backfill ${uuidv7()}`);
  const branchId = uuidv7();
  const userId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${branchId}, ${tenantId}, ${`Branch ${branchId}`})`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Owner', ${`${userId}@example.test`}, 'active')`);
  });
  const kind = 'zalo_personal' as const;
  const result = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, createdBy: userId, kind }, 1),
  );
  if (!result.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`UPDATE channel_accounts SET session_state = 'connected'
      WHERE id = ${result.id}`),
  );
  return { tenantId, accountId: result.id };
}
type Account = Awaited<ReturnType<typeof account>>;

/** `count` synthetic uids that sort in creation order, each a non-friend zalo_uid identity. */
async function addUids(a: Account, count: number, names?: readonly (string | null)[]) {
  const base = `z${uuidv7().replaceAll('-', '').slice(-12)}`;
  const uids = Array.from({ length: count }, (_, i) => `${base}${i}`);
  await withTenant(a.tenantId, async (tx) => {
    const locked = await lockAccount(tx, a.accountId, 'event');
    for (const [i, uid] of uids.entries())
      await findOrCreateCustomer(
        tx,
        locked,
        uid,
        names?.[i] === undefined ? `seed-${uuidv7()}` : names[i]!,
      );
  });
  return uids;
}

async function seedAvatar(
  a: Account,
  uid: string,
  o: {
    url?: string | null;
    status?: 'pending' | 'stored' | 'failed';
    updatedDays: number;
    fetchedDays?: number;
  },
) {
  const url = o.url === undefined ? OLD : o.url;
  await withTenant(a.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO channel_avatars
      (tenant_id, id, channel_account_id, kind, external_id, source_url)
      VALUES (${a.tenantId}, ${uuidv7()}, ${a.accountId}, 'user', ${uid}, ${url})`);
    if (o.status === 'stored')
      await tx.execute(sql`UPDATE channel_avatars SET status = 'stored',
        storage_key = ${`tenants/${a.tenantId}/avatars/${uuidv7()}.webp`}, mime_type = 'image/webp',
        fetched_at = now() - make_interval(days => ${o.fetchedDays ?? 0})
        WHERE channel_account_id = ${a.accountId} AND external_id = ${uid}`);
    if (o.status === 'failed')
      await tx.execute(sql`UPDATE channel_avatars SET status = 'failed', attempts = 1,
        last_error = 'bad_image' WHERE channel_account_id = ${a.accountId} AND external_id = ${uid}`);
    await tx.execute(sql`UPDATE channel_avatars SET updated_at = now() - make_interval(days => ${o.updatedDays})
      WHERE channel_account_id = ${a.accountId} AND external_id = ${uid}`);
  });
}

type Row = {
  external_id: string;
  source_url: string | null;
  status: string;
  attempts: number;
  has_key: boolean;
};
const avatars = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const r = await tx.execute<Row>(sql`SELECT external_id, source_url, status, attempts,
      storage_key IS NOT NULL AS has_key FROM channel_avatars ORDER BY external_id`);
    return r.rows;
  });
const avatarOf = async (a: Account, uid: string) =>
  (await avatars(a.tenantId)).find((r) => r.external_id === uid);
const avatarJobs = (tenantId: string) =>
  withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`SELECT id FROM outbox_events
          WHERE event_type = 'queue.job' AND payload->>'type' = 'channel.avatar_fetch'`)
      ).rows,
  );
const untouched = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const r = await tx.execute<Record<string, string>>(sql`SELECT
      (SELECT count(*) FROM zalo_profile_lookups)::text AS lookups,
      (SELECT count(*) FROM customers)::text AS customers,
      (SELECT count(*) FROM messages)::text AS messages,
      (SELECT count(*) FROM customer_identities)::text AS identities`);
    return r.rows[0];
  });

async function addFriend(a: Account, uid: string) {
  await onGatewayConnection(async (query) => {
    await query('BEGIN');
    try {
      await query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
      await query(
        `INSERT INTO channel_contacts (tenant_id, id, channel_account_id, kind, external_id,
           display_name, global_id, is_friend, member_count, last_synced_at)
         VALUES ($1, $2, $3, 'user', $4, 'Friend', NULL, true, NULL, now())`,
        [a.tenantId, uuidv7(), a.accountId, uid],
      );
      await query('COMMIT');
    } catch (error) {
      await query('ROLLBACK');
      throw error;
    }
  });
}

const hourKey = (accountId: string) =>
  `avatar:bf:${accountId}:${Math.floor(Date.now() / 3_600_000)}`;

/** A fake gateway answering the profile command lists of `accounts`; records every request. */
function gateway(
  accounts: Account[],
  answer: (uid: string, accountId: string) => ZaloProfileReply | null,
) {
  const requests: { accountId: string; uid: string }[] = [];
  const readers: Redis[] = [];
  let stopped = false;
  const loops = accounts.map(async ({ accountId }) => {
    const reader = redis.duplicate({ maxRetriesPerRequest: null });
    reader.on('error', () => undefined);
    readers.push(reader);
    while (!stopped) {
      let item: [string, string] | null;
      try {
        item = await reader.brpop(zaloProfileCommandKey(accountId), 1);
      } catch {
        break;
      }
      if (!item) continue;
      const request = zaloProfileRequestSchema.parse(JSON.parse(item[1]));
      const uid = String(request.uid); // the backfill asks one uid at a time
      requests.push({ accountId, uid });
      const reply = answer(uid, accountId);
      if (reply)
        await redis.set(
          zaloProfileReplyKey(accountId, request.requestId),
          JSON.stringify(reply),
          'EX',
          120,
        );
    }
  });
  return {
    requests,
    async stop() {
      stopped = true;
      for (const reader of readers) reader.disconnect();
      await Promise.allSettled(loops);
      await redis.del(...accounts.map((a) => zaloProfileCommandKey(a.accountId)));
    },
  };
}

const found = (n: string): ZaloProfileReply => ({
  status: 'found',
  phone: null,
  globalId: null,
  avatarUrl: AVATAR(n),
  displayName: null,
});
const foundReply = (
  overrides: Partial<Extract<ZaloProfileReply, { status: 'found' }>> = {},
): ZaloProfileReply => ({
  status: 'found',
  phone: null,
  globalId: null,
  avatarUrl: null,
  displayName: null,
  ...overrides,
});
const zaloNames = (a: Account, uid: string) =>
  withTenant(a.tenantId, async (tx) => {
    const r = await tx.execute<{ customer_name: string | null; identity_name: string | null }>(
      sql`SELECT c.display_name AS customer_name, i.display_name AS identity_name
        FROM customers c JOIN customer_identities i ON i.tenant_id = c.tenant_id AND i.customer_id = c.id
        WHERE i.kind = 'zalo_uid' AND i.channel_account_id = ${a.accountId} AND i.value = ${uid}`,
    );
    return r.rows[0];
  });

async function run(
  tenantId: string,
  accounts: Account[],
  answer: (uid: string, accountId: string) => ZaloProfileReply | null,
  deps: Partial<Parameters<typeof processAvatarBackfill>[1]> = {},
) {
  const fake = gateway(accounts, answer);
  try {
    const result = await processAvatarBackfill(tenantId, {
      ...deps,
      redis,
      waitMs: deps.waitMs ?? 1500,
    });
    return { ...result, requests: fake.requests };
  } finally {
    await fake.stop();
  }
}

const MARKER_CASES: [string, () => ZaloProfileReply | null][] = [
  ['no reply (timeout)', () => null],
  ['found without avatar', () => foundReply()],
  ['missing', () => ({ status: 'missing' })],
  ['a non-CDN avatar', () => foundReply({ avatarUrl: 'http://x' })],
];

describe('processAvatarBackfill (S26-02d)', () => {
  it('asks at most 3 uids per account per run and saves the URLs as pending', async () => {
    const a = await account();
    const uids = await addUids(a, 4);
    const jobsBefore = (await avatarJobs(a.tenantId)).length;
    const before = await untouched(a.tenantId);
    const result = await run(a.tenantId, [a], (uid) => found(uid));
    expect(result.looked).toBe(3);
    expect(result.requests.map((r) => r.uid)).toEqual(uids.slice(0, 3));
    expect(await avatars(a.tenantId)).toEqual(
      uids.slice(0, 3).map((uid) => ({
        external_id: uid,
        source_url: AVATAR(uid),
        status: 'pending',
        attempts: 0,
        has_key: false,
      })),
    );
    expect(await avatarOf(a, uids[3]!)).toBeUndefined();
    expect((await avatarJobs(a.tenantId)).length - jobsBefore).toBe(1);
    expect(await untouched(a.tenantId)).toEqual(before);
  });

  it('refuses every lookup once the hourly counter is spent and budgets accounts separately', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    await addUids(a, 2);
    const bUids = await addUids(b, 2);
    await redis.set(hourKey(a.accountId), AVATAR_BACKFILL_PER_HOUR, 'EX', 600);
    const result = await run(a.tenantId, [a, b], (uid) => found(uid));
    await redis.del(hourKey(a.accountId), hourKey(b.accountId));
    expect(result.requests.filter((r) => r.accountId === a.accountId)).toEqual([]);
    expect(result.requests.map((r) => r.uid)).toEqual(bUids);
    expect(await avatars(a.tenantId)).toHaveLength(2);
    expect((await avatars(a.tenantId)).every((r) => bUids.includes(r.external_id))).toBe(true);
  });

  it('stops after at most 6 lookups per run over several accounts', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const c = await account(a.tenantId);
    for (const x of [a, b, c]) await addUids(x, 3);
    const result = await run(a.tenantId, [a, b, c], (uid) => found(uid));
    await redis.del(...[a, b, c].map((x) => hourKey(x.accountId)));
    expect(result.looked).toBe(6);
    expect(result.requests).toHaveLength(6);
  });

  it('yields to a due identity lookup of that account only, and skips a uid with a pending one', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const [aUid] = await addUids(a, 2);
    const bUids = await addUids(b, 2);
    await withTenant(a.tenantId, (tx) =>
      markProfileLookup(tx, { accountId: a.accountId, uid: aUid!, status: 'pending' }),
    );
    const paused = await run(a.tenantId, [a, b], (uid) => found(uid));
    expect(paused.requests.map((r) => r.accountId)).toEqual([b.accountId, b.accountId]);

    // A later retry of one uid does not pause the account; it only excludes that uid.
    const c = await account();
    const [first, second] = await addUids(c, 2);
    await withTenant(c.tenantId, (tx) =>
      markProfileLookup(tx, {
        accountId: c.accountId,
        uid: first!,
        status: 'pending',
        nextAttemptAt: new Date(Date.now() + 3_600_000),
      }),
    );
    const excluded = await run(c.tenantId, [c], (uid) => found(uid));
    expect(excluded.requests.map((r) => r.uid)).toEqual([second]);
    expect(await avatarOf(c, first!)).toBeUndefined();
    expect(bUids).toHaveLength(2);
    await redis.del(...[a, b, c].map((x) => hourKey(x.accountId)));
  });

  it('stops the account on a rate_limited reply and writes nothing', async () => {
    const a = await account();
    await addUids(a, 3);
    const result = await run(a.tenantId, [a], () => ({ status: 'error', code: 'rate_limited' }));
    expect(result.requests).toHaveLength(1);
    expect(await avatars(a.tenantId)).toEqual([]);
  });

  it.each(['not_connected', 'unavailable'] as const)(
    'stops on %s without writing',
    async (code) => {
      const a = await account();
      await addUids(a, 3);
      const result = await run(a.tenantId, [a], () => ({ status: 'error', code }));
      expect(result.requests).toHaveLength(1);
      expect(await avatars(a.tenantId)).toEqual([]);
    },
  );

  it('does not ask for a stored copy under 30 days, a fresh marker or a recent failure', async () => {
    const a = await account();
    const [stored, marker, failed] = await addUids(a, 3);
    await seedAvatar(a, stored!, { status: 'stored', fetchedDays: 5, updatedDays: 5 });
    await seedAvatar(a, marker!, { url: null, updatedDays: 2 });
    await seedAvatar(a, failed!, { status: 'failed', updatedDays: 2 });
    const result = await run(a.tenantId, [a], (uid) => found(uid));
    expect(result.requests).toEqual([]);
  });

  it('refreshes a 31-day stored copy: a new URL goes back to pending and keeps the old key', async () => {
    const a = await account();
    const [uid] = await addUids(a, 1);
    await seedAvatar(a, uid!, { status: 'stored', fetchedDays: 31, updatedDays: 8 });
    const result = await run(a.tenantId, [a], () => found('fresh'));
    expect(result.requests.map((r) => r.uid)).toEqual([uid]);
    expect(await avatarOf(a, uid!)).toEqual({
      external_id: uid,
      source_url: AVATAR('fresh'),
      status: 'pending',
      attempts: 0,
      has_key: true,
    });
    expect((await avatarJobs(a.tenantId)).length).toBeGreaterThanOrEqual(1);
  });

  it('requeues a 31-day stored copy when Zalo returns the same URL', async () => {
    const a = await account();
    const [uid] = await addUids(a, 1);
    await seedAvatar(a, uid!, { status: 'stored', fetchedDays: 31, updatedDays: 8 });
    await run(a.tenantId, [a], () => foundReply({ avatarUrl: OLD }));
    expect(await avatarOf(a, uid!)).toMatchObject({
      source_url: OLD,
      status: 'pending',
      has_key: true,
    });
  });

  it('asks for a non-friend whose Zalo name is missing even with a fresh stored avatar and fills both names', async () => {
    const a = await account();
    const [uid] = await addUids(a, 1, [null]);
    await seedAvatar(a, uid!, { status: 'stored', fetchedDays: 5, updatedDays: 8 });
    const jobsBefore = (await avatarJobs(a.tenantId)).length;
    const result = await run(a.tenantId, [a], () =>
      foundReply({ avatarUrl: OLD, displayName: 'Chị Hoa' }),
    );
    expect(result.requests.map((r) => r.uid)).toEqual([uid]);
    expect(await zaloNames(a, uid!)).toEqual({
      customer_name: 'Chị Hoa',
      identity_name: 'Chị Hoa',
    });
    expect(await avatarOf(a, uid!)).toMatchObject({
      source_url: OLD,
      status: 'stored',
      has_key: true,
    });
    expect((await avatarJobs(a.tenantId)).length - jobsBefore).toBe(0);
    const second = await run(a.tenantId, [a], () =>
      foundReply({ avatarUrl: OLD, displayName: 'Chị Hoa' }),
    );
    expect(second.requests).toEqual([]);
  });

  it('throttles a missing-name retry when Zalo returns no displayName and keeps a fresh stored avatar', async () => {
    const a = await account();
    const [uid] = await addUids(a, 1, [null]);
    await seedAvatar(a, uid!, { status: 'stored', fetchedDays: 5, updatedDays: 8 });
    const result = await run(a.tenantId, [a], () =>
      foundReply({ avatarUrl: OLD, displayName: null }),
    );
    expect(result.requests.map((r) => r.uid)).toEqual([uid]);
    expect(await avatarOf(a, uid!)).toMatchObject({
      source_url: OLD,
      status: 'stored',
      has_key: true,
    });
    const second = await run(a.tenantId, [a], () =>
      foundReply({ avatarUrl: OLD, displayName: null }),
    );
    expect(second.requests).toEqual([]);
  });

  it('throttles missing-name retries for a pending avatar with the same URL', async () => {
    const a = await account();
    const [uid] = await addUids(a, 1, [null]);
    await seedAvatar(a, uid!, { updatedDays: 8 });
    const result = await run(a.tenantId, [a], () =>
      foundReply({ avatarUrl: OLD, displayName: null }),
    );
    expect(result.requests.map((r) => r.uid)).toEqual([uid]);
    expect(await avatarOf(a, uid!)).toMatchObject({ source_url: OLD, status: 'pending' });
    const second = await run(a.tenantId, [a], () =>
      foundReply({ avatarUrl: OLD, displayName: null }),
    );
    expect(second.requests).toEqual([]);
  });

  it('does not overwrite an existing Zalo name during the avatar backfill', async () => {
    const a = await account();
    const [uid] = await addUids(a, 1, ['Tên hiện tại']);
    const result = await run(a.tenantId, [a], () =>
      foundReply({ avatarUrl: AVATAR('new'), displayName: 'Tên khác' }),
    );
    expect(result.requests.map((r) => r.uid)).toEqual([uid]);
    expect(await zaloNames(a, uid!)).toEqual({
      customer_name: 'Tên hiện tại',
      identity_name: 'Tên hiện tại',
    });
  });

  it('asks again for a marker after 7 days and for a failed copy after 7 days', async () => {
    const a = await account();
    const [marker, failed] = await addUids(a, 2);
    await seedAvatar(a, marker!, { url: null, updatedDays: 8 });
    await seedAvatar(a, failed!, { status: 'failed', updatedDays: 8 });
    const result = await run(a.tenantId, [a], (uid) => found(uid));
    expect(result.requests.map((r) => r.uid).sort()).toEqual([marker, failed].sort());
    expect(await avatarOf(a, marker!)).toMatchObject({
      source_url: AVATAR(marker!),
      status: 'pending',
    });
    expect(await avatarOf(a, failed!)).toMatchObject({
      source_url: AVATAR(failed!),
      status: 'pending',
    });
  });

  it('skips friends, removed accounts and accounts that are not connected', async () => {
    const a = await account();
    const removed = await account(a.tenantId);
    const offline = await account(a.tenantId);
    const [friendUid, plainUid] = await addUids(a, 2);
    await addUids(removed, 1);
    await addUids(offline, 1);
    await addFriend(a, friendUid!);
    await withTenant(a.tenantId, async (tx) => {
      await tx.execute(sql`UPDATE channel_accounts SET lifecycle = 'removed', removed_at = now(),
        desired_state = 'stopped' WHERE id = ${removed.accountId}`);
      await tx.execute(sql`UPDATE channel_accounts SET session_state = 'disconnected'
        WHERE id = ${offline.accountId}`);
    });
    const result = await run(a.tenantId, [a, removed, offline], (uid) => found(uid));
    expect(result.requests).toEqual([{ accountId: a.accountId, uid: plainUid }]);
  });

  it.each(MARKER_CASES)('records only a marker for %s', async (_name, answer) => {
    const a = await account();
    const [uid] = await addUids(a, 1);
    const before = await untouched(a.tenantId);
    await run(a.tenantId, [a], answer, { waitMs: 400 });
    expect(await avatars(a.tenantId)).toEqual([
      { external_id: uid, source_url: null, status: 'pending', attempts: 0, has_key: false },
    ]);
    expect(await untouched(a.tenantId)).toEqual(before);
  });

  it('continues after a thrown write and logs neither the uid nor the URL', async () => {
    const a = await account();
    const uids = await addUids(a, 3);
    const logs: string[] = [];
    const logger = createAvatarBackfillLogger(
      'debug',
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          logs.push(chunk.toString());
          done();
        },
      }),
    );
    let calls = 0;
    const result = await run(a.tenantId, [a], (uid) => found(uid), {
      logger,
      saveAvatar: async (_tx, input) => {
        calls++;
        if (calls === 1) throw new Error(`boom ${input.uid} ${input.avatarUrl}`);
      },
    });
    expect(result.looked).toBe(3);
    expect(calls).toBe(3);
    const text = logs.join('');
    expect(text).toContain('backfill_failed');
    for (const secret of [...uids, 'zadn.vn']) expect(text).not.toContain(secret);
  });

  it('never selects another tenant', async () => {
    const a = await account();
    const b = await account();
    await addUids(a, 1);
    await addUids(b, 2);
    const result = await run(a.tenantId, [a, b], (uid) => found(uid));
    expect(result.requests.every((r) => r.accountId === a.accountId)).toBe(true);
    expect(await avatars(b.tenantId)).toEqual([]);
  });
});
