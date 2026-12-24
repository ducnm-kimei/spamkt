import { randomBytes } from 'node:crypto';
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
import { branches, users } from '../../../src/db/schema/index.js';
import { withTenant, closeDatabase } from '../../../src/platform/db/index.js';
import { createChannelAccount } from '../../../src/modules/channel/channel-account.repository.js';
import { lockAccount } from '../../../src/modules/channel/inbound/ingest.js';
import { processDueProfileLookups } from '../../../src/modules/channel/inbound/profile-sweep.js';
import { saveProfileAvatarSource } from '../../../src/modules/channel/channel-avatar.js';
import { findOrCreateCustomer } from '../../../src/modules/chat/inbound/thread.repository.js';
import { markProfileLookup } from '../../../src/modules/customer/zalo-profile-link.js';
import { CryptoService } from '../../../src/platform/crypto/crypto.service.js';
import { keyCheckValue } from '../../../src/platform/crypto/key-provider.js';
import { TenantKeyRepository } from '../../../src/platform/crypto/tenant-key.repository.js';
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

const master = randomBytes(32);
const crypto = new CryptoService(
  {
    currentVersion: () => 1,
    masterKey: async () => Buffer.from(master),
    fingerprint: async () => keyCheckValue(master),
  },
  new TenantKeyRepository(),
);

const AVATAR = 'https://s120-ava-talk.zadn.vn/a/first.jpg';
const OTHER = 'https://s120-ava-talk.zadn.vn/b/second.jpg';

// A tenant with one active Zalo account and one customer (uid) whose profile lookup is due.
async function fixture(name: string | null = `seed-${uuidv7()}`) {
  const tenantId = await createTestTenant(`Avatar sweep ${uuidv7()}`);
  const branchId = uuidv7();
  const createdBy = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: `Branch ${branchId}` });
    await tx.insert(users).values({
      id: createdBy,
      tenantId,
      fullName: `Owner ${createdBy}`,
      email: `${createdBy}@example.vn`,
    });
  });
  const kind = 'zalo_personal' as const;
  const result = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, createdBy, kind }, 1),
  );
  if (!result.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  const uid = `uid-${uuidv7()}`;
  await withTenant(tenantId, async (tx) => {
    const locked = await lockAccount(tx, result.id, 'event');
    await findOrCreateCustomer(tx, locked, uid, name);
    await markProfileLookup(tx, { accountId: result.id, uid, status: 'pending' });
  });
  return { tenantId, channelAccountId: result.id, uid };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function answered(
  f: Fixture,
  reply: ZaloProfileReply,
  deps: { saveAvatar?: typeof saveProfileAvatarSource } = {},
) {
  const reader = redis.duplicate({ maxRetriesPerRequest: 1 });
  reader.on('error', () => undefined);
  let replyKey: string | undefined;
  try {
    const answer = (async () => {
      const item = await reader.brpop(zaloProfileCommandKey(f.channelAccountId), 3);
      if (!item) throw new Error('PROFILE_COMMAND_NOT_RECEIVED');
      const request = zaloProfileRequestSchema.parse(JSON.parse(item[1]));
      replyKey = zaloProfileReplyKey(f.channelAccountId, request.requestId);
      await redis.set(replyKey, JSON.stringify(reply), 'EX', 120);
    })();
    await Promise.all([
      processDueProfileLookups(f.tenantId, { redis, crypto, waitMs: 1000, ...deps }),
      answer,
    ]);
  } finally {
    reader.disconnect();
    await redis.del(zaloProfileCommandKey(f.channelAccountId), ...(replyKey ? [replyKey] : []));
  }
}
const lookup = (f: Fixture) =>
  withTenant(f.tenantId, async (tx) => {
    const r = await tx.execute<{ status: string; attempts: number; last_error: string | null }>(
      sql`SELECT status, attempts, last_error FROM zalo_profile_lookups
        WHERE channel_account_id = ${f.channelAccountId} AND uid = ${f.uid}`,
    );
    return r.rows[0];
  });
const avatars = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const r = await tx.execute<{ external_id: string; source_url: string; status: string }>(
      sql`SELECT external_id, source_url, status FROM channel_avatars ORDER BY external_id`,
    );
    return r.rows;
  });
const found = (avatarUrl: string | null, displayName: string | null = null): ZaloProfileReply => ({
  status: 'found',
  phone: null,
  globalId: `g-${uuidv7()}`,
  avatarUrl,
  displayName,
});
const names = (f: Fixture) =>
  withTenant(f.tenantId, async (tx) => {
    const r = await tx.execute<{ customer_name: string | null; identity_name: string | null }>(
      sql`SELECT c.display_name AS customer_name, i.display_name AS identity_name
        FROM customers c JOIN customer_identities i ON i.tenant_id = c.tenant_id AND i.customer_id = c.id
        WHERE i.kind = 'zalo_uid' AND i.channel_account_id = ${f.channelAccountId} AND i.value = ${f.uid}`,
    );
    return r.rows[0];
  });

describe('profile sweep avatar source (S26-01c)', () => {
  it('saves the avatar source and still marks the lookup done', async () => {
    const f = await fixture();
    await answered(f, found(AVATAR));
    expect(await avatars(f.tenantId)).toEqual([
      { external_id: f.uid, source_url: AVATAR, status: 'pending' },
    ]);
    expect(await lookup(f)).toMatchObject({ status: 'done', attempts: 0 });
  });

  it('leaves the lookup outcome identical when saveAvatar throws', async () => {
    const withAvatar = await fixture();
    const without = await fixture();
    await answered(withAvatar, found(AVATAR), {
      saveAvatar: async () => {
        throw new Error('AVATAR_FAILED');
      },
    });
    await answered(without, found(null));
    expect(await avatars(withAvatar.tenantId)).toEqual([]);
    expect(await lookup(withAvatar)).toEqual(await lookup(without));
  });

  it('keeps an existing source url and does not touch another tenant', async () => {
    const a = await fixture();
    const b = await fixture();
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO channel_avatars
        (tenant_id, id, channel_account_id, kind, external_id, source_url)
        VALUES (${a.tenantId}, ${uuidv7()}, ${a.channelAccountId}, 'user', ${a.uid}, ${OTHER})`),
    );
    await withTenant(b.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO channel_avatars
        (tenant_id, id, channel_account_id, kind, external_id, source_url)
        VALUES (${b.tenantId}, ${uuidv7()}, ${b.channelAccountId}, 'user', ${b.uid}, ${OTHER})`),
    );
    await answered(a, found(AVATAR));
    expect(await avatars(a.tenantId)).toEqual([
      { external_id: a.uid, source_url: OTHER, status: 'pending' },
    ]);
    // RLS: tenant B sees only its own row, unchanged.
    expect(await avatars(b.tenantId)).toEqual([
      { external_id: b.uid, source_url: OTHER, status: 'pending' },
    ]);
  });

  it('stores nothing when the reply has no avatar', async () => {
    const f = await fixture();
    await answered(f, found(null));
    expect(await avatars(f.tenantId)).toEqual([]);
  });

  it.each([
    ['missing', { status: 'missing' }],
    ['error', { status: 'error', code: 'unavailable' }],
  ] as const)('stores nothing for a %s reply', async (_name, reply) => {
    const f = await fixture();
    await answered(f, reply);
    expect(await avatars(f.tenantId)).toEqual([]);
  });
});

describe('profile sweep Zalo display name', () => {
  it('fills both names when the customer and identity have no Zalo name', async () => {
    const f = await fixture(null);
    await answered(f, found(null, '  Chị Hoa  '));
    expect(await names(f)).toEqual({ customer_name: 'Chị Hoa', identity_name: 'Chị Hoa' });
    expect(await lookup(f)).toMatchObject({ status: 'done', attempts: 0 });
  });

  it('keeps an existing Zalo name instead of overwriting it with the lookup answer', async () => {
    const f = await fixture('Tên hiện tại');
    await answered(f, found(null, 'Tên khác'));
    expect(await names(f)).toEqual({
      customer_name: 'Tên hiện tại',
      identity_name: 'Tên hiện tại',
    });
  });

  it('leaves names untouched when the found reply has no displayName', async () => {
    const f = await fixture(null);
    await answered(f, found(null, null));
    expect(await names(f)).toEqual({ customer_name: null, identity_name: null });
  });
});

describe('profile batch that fails (S29-01)', () => {
  it('halves the batch each time, so a uid that breaks it stops holding the others back', async () => {
    const f = await fixture();
    await withTenant(f.tenantId, async (tx) => {
      const locked = await lockAccount(tx, f.channelAccountId, 'event');
      for (let i = 0; i < 7; i++) {
        const uid = `uid-${uuidv7()}`;
        await findOrCreateCustomer(tx, locked, uid, null);
        await markProfileLookup(tx, { accountId: f.channelAccountId, uid, status: 'pending' });
      }
    });
    const sizes: number[] = [];
    for (let run = 0; run < 3; run++) {
      const reader = redis.duplicate({ maxRetriesPerRequest: 1 });
      reader.on('error', () => undefined);
      try {
        const answer = (async () => {
          const item = await reader.brpop(zaloProfileCommandKey(f.channelAccountId), 3);
          if (!item) throw new Error('PROFILE_COMMAND_NOT_RECEIVED');
          const request = zaloProfileRequestSchema.parse(JSON.parse(item[1]));
          sizes.push([request.uid].flat().length);
          await redis.set(
            zaloProfileReplyKey(f.channelAccountId, request.requestId),
            JSON.stringify({ status: 'error', code: 'failed' }),
            'EX',
            120,
          );
        })();
        await Promise.all([
          processDueProfileLookups(f.tenantId, { redis, crypto, waitMs: 1000, limit: 8 }),
          answer,
        ]);
      } finally {
        reader.disconnect();
      }
      await withTenant(f.tenantId, (tx) =>
        tx.execute(
          sql`UPDATE zalo_profile_lookups SET next_attempt_at = now() - interval '1 minute' * (10 - attempts)`,
        ),
      );
    }
    // 8 fresh rows, then half of those that failed once, then the other half.
    expect(sizes).toEqual([8, 4, 4]);
  });
});
