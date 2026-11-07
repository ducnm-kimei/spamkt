// S2-21c: the removed-account lookup behind stream index pruning (Compose Postgres, RLS) and the
// dead-letter watch (Compose Redis).
import { Writable } from 'node:stream';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, users } from '../../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import {
  createChannelAccount,
  markChannelAccountRemoved,
} from '../../../src/modules/channel/channel-account.repository.js';
import { removedAccounts } from '../../../src/modules/channel/inbound/ingest.js';
import { createIngestLogger } from '../../../src/modules/channel/inbound/core-consumer.js';
import { DeadLetterWatch } from '../../../src/modules/channel/inbound/dead-letter-watch.js';
import { createTestTenant } from '../../support/tenant-fixture.js';

const redis = new Redis({
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
});
redis.on('error', () => {
  /* Awaited commands surface connection errors. */
});
const keys: string[] = [];
afterAll(async () => {
  try {
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  } finally {
    await closeDatabase();
  }
});

async function account(tenantId: string): Promise<string> {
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
  return result.id;
}

describe('removedAccounts (Compose Postgres)', () => {
  it('returns only accounts removed past the grace period, in one tenant, in one call', async () => {
    const a = await createTestTenant(`Removed ${uuidv7()}`);
    const b = await createTestTenant(`Other ${uuidv7()}`);
    const [removed, other, active] = [await account(a), await account(a), await account(a)];
    await withTenant(a, async (tx) => {
      await markChannelAccountRemoved(tx, removed);
      await markChannelAccountRemoved(tx, other);
    });
    const ids = [removed, other, active, uuidv7()];
    expect(await removedAccounts(a, ids, 0)).toEqual(new Set([removed, other]));
    // Just removed: a stopping child may still write, so the default grace keeps them indexed.
    expect(await removedAccounts(a, ids)).toEqual(new Set());
    // Another tenant's claim finds nothing under RLS.
    expect(await removedAccounts(b, ids, 0)).toEqual(new Set());
    expect(await removedAccounts(a, [], 0)).toEqual(new Set());
  });
});

describe('DeadLetterWatch (Compose Redis)', () => {
  it('warns with counts when a dead-letter stream is non-empty and grew, never content', async () => {
    const gateway = `test:${uuidv7()}:gateway-dead`;
    const core = `test:${uuidv7()}:core-dead`;
    keys.push(gateway, core);
    const lines: Record<string, unknown>[] = [];
    const raw: string[] = [];
    const logger = createIngestLogger(
      'debug',
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          raw.push(chunk.toString());
          lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
          done();
        },
      }),
    );
    const secret = `PRIVATE-${uuidv7()}`;
    const watch = new DeadLetterWatch(redis, logger, {
      keys: { gateway, core },
      remindMs: 60_000,
    });
    const warnings = () => lines.filter((l) => l.msg === 'ingest.dead_letters');
    await watch.check(0); // both streams missing: empty, silent
    expect(warnings()).toEqual([]);
    await redis.xadd(gateway, '*', 'payload', secret);
    await redis.xadd(gateway, '*', 'payload', secret);
    await watch.check(1_000);
    expect(warnings()).toEqual([
      expect.objectContaining({ level: 'warn', code: 'GATEWAY_DEAD_LETTERS', count: 2, added: 2 }),
    ]);
    await watch.check(2_000); // unchanged, before the reminder
    expect(warnings()).toHaveLength(1);
    await redis.xadd(core, '*', 'payload', secret);
    await redis.xadd(gateway, '*', 'payload', secret);
    await watch.check(3_000);
    expect(warnings().slice(1)).toEqual([
      expect.objectContaining({ code: 'GATEWAY_DEAD_LETTERS', count: 3, added: 1 }),
      expect.objectContaining({ code: 'CORE_DEAD_LETTERS', count: 1, added: 1 }),
    ]);
    await watch.check(63_000); // still non-empty a reminder later: both again, nothing added
    expect(warnings().slice(3)).toEqual([
      expect.objectContaining({ code: 'GATEWAY_DEAD_LETTERS', count: 3, added: 0 }),
      expect.objectContaining({ code: 'CORE_DEAD_LETTERS', count: 1, added: 0 }),
    ]);
    expect(raw.join('')).not.toContain(secret);
  });
});
