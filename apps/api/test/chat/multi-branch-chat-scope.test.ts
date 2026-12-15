// S15-04a (ADR 0003 M4; permissions.md §7.13; invariants 1, 2): a conversation and a Zalo account
// belong to every branch of the account's branch list (channel_account_branches), not to their
// branch_id column. One fresh provisioned tenant per test (push-world), its account created at Q.1
// (linked to Q.1 by the trigger); link()/unlink() add or remove the Q.3 link. Checked over HTTP
// (scope 404, list, queue, send), the realtime recipients (liveRecipients + conversationVisible /
// lostConversation with a real PermissionsService), the push.deliver runner (fake transport, no
// push service) and staffAtAccountBranches. No cache: each check right after a link change.
import { createLogger } from '@spamkt/logger';
import { channelHealthListSchema, conversationListSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { staffAtAccountBranches } from '../../src/modules/channel/channel-health.repository.js';
import {
  createPushDeliveryHandlers,
  type PushDeliveryDeps,
} from '../../src/modules/push/push-delivery.js';
import type { PushTransport } from '../../src/modules/push/push-transport.js';
import {
  conversationVisible,
  liveRecipients,
  lostConversation,
  type Visible,
} from '../../src/modules/realtime/recipients.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import {
  type ApiPushConfig,
  type ApiPushDeliveryConfig,
  redisOptions,
} from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createJobLogger, jobProcessor } from '../../src/platform/queue/index.js';
import { send } from '../support/http.js';
import type { Assignment } from '../support/permission-world.js';
import {
  addInbound,
  addThread,
  type Device,
  type PushTenant,
  pushCrypto,
  pushTenant,
  staffWithDevice,
} from '../support/push-world.js';
import {
  bindHost,
  call,
  codeOf,
  config,
  json,
  openSession,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const permissions = new PermissionsService(new PermissionCache(redis));
const sink = { write: () => undefined };
const logger = createLogger('warn', sink);
const jobLogger = createJobLogger('warn', sink);
const PUSH: ApiPushConfig = {
  publicKey: 'BAsyntheticVapidPublicKeyS1504a',
  subject: 'mailto:synthetic@spamkt.vn',
  privateKey: () => 'synthetic-vapid-private-key-s1504a',
};
const LIMITS: ApiPushDeliveryConfig = {
  enabled: true,
  userCap: 10,
  userWindowS: 240,
  cooldownS: 60,
};
const endpoints: string[] = [];
const sentKinds = new Map<string, string[]>();
const transport: PushTransport = async (subscription, payload) => {
  endpoints.push(subscription.endpoint);
  const kinds = sentKinds.get(subscription.endpoint) ?? [];
  kinds.push((JSON.parse(payload) as { kind: string }).kind);
  sentKinds.set(subscription.endpoint, kinds);
  return { statusCode: 201 };
};
const deps: PushDeliveryDeps = {
  config: { push: PUSH, pushDelivery: LIMITS },
  permissions,
  crypto: pushCrypto,
  redis,
  logger,
  transport,
};
const tenants: string[] = [];
let server: Server;

beforeAll(async () => {
  server = await startServer();
}, 60_000);
beforeEach(() => {
  endpoints.length = 0;
  sentKinds.clear();
});
afterAll(async () => {
  for (const tenantId of tenants) {
    const keys: string[] = [];
    for await (const batch of redis.scanStream({ match: `spamkt:push:*${tenantId}*` })) {
      keys.push(...(batch as string[]));
    }
    if (keys.length > 0) await redis.del(...keys);
  }
  redis.disconnect();
  await server?.app.close();
  await closeDatabase();
});

async function world(label: string): Promise<PushTenant> {
  const t = await pushTenant(`mb-${label}-${uuidv7().slice(-8)}`);
  bindHost(t.host, t.tenantId);
  tenants.push(t.tenantId);
  return t;
}
/** Q.3 joins (link) or leaves (unlink) the branch list of the Q.1 account. */
const link = (t: PushTenant) =>
  withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
      VALUES (${t.tenantId}, ${t.accountQ1}, ${t.q3})`),
  );
const unlink = (t: PushTenant) =>
  withTenant(t.tenantId, (tx) =>
    tx.execute(sql`DELETE FROM channel_account_branches
      WHERE channel_account_id = ${t.accountQ1} AND branch_id = ${t.q3}`),
  );

interface Staff {
  readonly userId: string;
  readonly sid: string;
  readonly token: string;
  readonly device: Device;
}
async function staff(t: PushTenant, assignments: readonly Assignment[]): Promise<Staff> {
  const who = await staffWithDevice(t, assignments);
  return { ...who, token: (await openSession(t.tenantId, who.userId)).token };
}
const get = (t: PushTenant, path: string, who: { token: string }) =>
  call(server, 'GET', t.host, path, who.token);
const detail = async (t: PushTenant, id: string, who: { token: string }) =>
  codeOf(await get(t, `/conversations/${id}`, who));
async function listed(t: PushTenant, query: string, who: { token: string }): Promise<string[]> {
  const reply = await get(t, `/conversations${query}`, who);
  expect(reply.status).toBe(200);
  return conversationListSchema.parse(json(reply.text)).items.map((item) => item.id);
}
async function healthIds(t: PushTenant, who: { token: string }): Promise<string[]> {
  const reply = await get(t, '/channel-accounts/health', who);
  expect(reply.status).toBe(200);
  return channelHealthListSchema.parse(json(reply.text)).items.map((item) => item.id);
}
/** The realtime recipients check for one user (its session is live). */
async function reaches(t: PushTenant, who: Staff, visible: Visible): Promise<boolean> {
  const { recipients } = await liveRecipients(
    { permissions, logger },
    t.tenantId,
    new Map([[who.userId, new Set([who.sid])]]),
    async () => [{ visible }],
  );
  return recipients[0]?.has(who.userId) ?? false;
}
const seen = (t: PushTenant, who: Staff, id: string) => reaches(t, who, conversationVisible(id));
/** Runs push.deliver for a fresh inbound of `conversationId`. */
async function pushInbound(t: PushTenant, conversationId: string): Promise<void> {
  const messageId = await addInbound(t, conversationId);
  await jobProcessor(
    'push',
    createPushDeliveryHandlers(deps),
    jobLogger,
  )({
    data: {
      tenantId: t.tenantId,
      jobId: uuidv7(),
      type: 'push.deliver',
      version: 1,
      data: { messageId },
    },
    attemptsMade: 0,
    opts: { attempts: 8 },
    timestamp: Date.now(),
    moveToDelayed: async () => undefined,
  });
}
const pushed = (who: Staff) => endpoints.filter((e) => e === who.device.endpoint).length;

describe('a Q.3 manager and a thread of the Q.1 account (cases 1, 2, 4, 5)', () => {
  it('sees the thread only while Q.3 is in the account branch list (no cache)', async () => {
    const t = await world('mgr');
    const m3 = await staff(t, [{ loc: 'q3', role: 'manager' }]);
    const m1 = await staff(t, [{ loc: 'q1', role: 'manager' }]);
    const first = await addThread(t);

    // Case 1: list {Q.1}.
    expect(await detail(t, first.conversationId, m3)).toBe('404 NOT_FOUND');
    expect(await listed(t, '', m3)).not.toContain(first.conversationId);
    expect(await seen(t, m3, first.conversationId)).toBe(false);
    await pushInbound(t, first.conversationId);
    expect([pushed(m3), pushed(m1)]).toEqual([0, 1]);

    // Case 2: list {Q.1, Q.3}; a fresh thread (no push cooldown carried over).
    await link(t);
    const second = await addThread(t);
    expect(await detail(t, second.conversationId, m3)).toBe('200');
    expect(await detail(t, first.conversationId, m3)).toBe('200');
    expect(await listed(t, '', m3)).toContain(second.conversationId);
    expect(await listed(t, `?branchIds=${t.q3}`, m3)).toContain(second.conversationId);
    expect(await listed(t, `?branchIds=${t.q3}`, m1)).toContain(second.conversationId);
    expect(await seen(t, m3, second.conversationId)).toBe(true);
    endpoints.length = 0;
    await pushInbound(t, second.conversationId);
    expect([pushed(m3), pushed(m1)]).toEqual([1, 1]);

    // Case 4 and 5: unlink, the very next request no longer reaches; Q.1 always does.
    await unlink(t);
    const third = await addThread(t);
    expect(await detail(t, second.conversationId, m3)).toBe('404 NOT_FOUND');
    expect(await listed(t, '', m3)).not.toContain(second.conversationId);
    expect(await listed(t, `?branchIds=${t.q3}`, m1)).not.toContain(second.conversationId);
    expect(await seen(t, m3, second.conversationId)).toBe(false);
    endpoints.length = 0;
    await pushInbound(t, third.conversationId);
    expect([pushed(m3), pushed(m1)]).toEqual([0, 1]);
    for (const id of [first, second, third].map((c) => c.conversationId)) {
      expect(await detail(t, id, m1)).toBe('200');
    }
  });

  it('sends the queue push of an unassigned thread to the Q.3 manager once linked (case 2)', async () => {
    const t = await world('queue-push');
    const m3 = await staff(t, [{ loc: 'q3', role: 'manager' }]);
    await link(t);
    const { conversationId } = await addThread(t);
    await pushInbound(t, conversationId);
    expect(pushed(m3)).toBe(1);
    expect(sentKinds.get(m3.device.endpoint)).toEqual(['queue']);
  });
});

describe('a Q.3 Sale (cases 3, 4, 6, 9)', () => {
  it('takes a queue thread of a linked account, and loses it on unlink (cases 3, 4)', async () => {
    const t = await world('sale');
    const s3 = await staff(t, [{ loc: 'q3', role: 'sale' }]);
    const { conversationId, customerId } = await addThread(t);
    expect(await listed(t, '?queue=unassigned', s3)).not.toContain(conversationId);

    await link(t);
    expect(await listed(t, '?queue=unassigned', s3)).toContain(conversationId);
    const queued = await addThread(t);
    await unlink(t);
    expect(await listed(t, '?queue=unassigned', s3)).not.toContain(queued.conversationId);
    expect(await detail(t, queued.conversationId, s3)).toBe('404 NOT_FOUND');
    expect(await seen(t, s3, queued.conversationId)).toBe(false);
    await pushInbound(t, queued.conversationId);
    expect(pushed(s3)).toBe(0);

    await link(t);
    const reply = await send(
      server.port,
      'POST',
      `${t.host}:${server.port}`,
      `/conversations/${conversationId}/messages`,
      {
        lines: [['authorization', `Bearer ${s3.token}`]],
        body: JSON.stringify({ externalMessageId: uuidv7(), text: 'Da em chao chi' }),
      },
    );
    expect(reply.status).toBe(202);
    const sales = await withTenant(t.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ userId: string }>(sql`SELECT user_id::text AS "userId"
        FROM customer_assignees WHERE customer_id = ${customerId} AND kind = 'sale'`);
      return rows.map((r) => r.userId);
    });
    expect(sales).toEqual([s3.userId]);
  });

  it('keeps an assigned thread outside its branches (case 6: assigned does not change)', async () => {
    const t = await world('assigned');
    const s3 = await staff(t, [{ loc: 'q3', role: 'sale' }]);
    const { conversationId } = await addThread(t, { sales: [s3.userId] });
    expect(await detail(t, conversationId, s3)).toBe('200');
    expect(await listed(t, '', s3)).toContain(conversationId);
    expect(await seen(t, s3, conversationId)).toBe(true);
  });

  it('loses a linked queue thread once another Sale takes it (case 9)', async () => {
    const t = await world('lost');
    const s3 = await staff(t, [{ loc: 'q3', role: 'sale' }]);
    const other = await staff(t, [{ loc: 'q1', role: 'sale' }]);
    await link(t);
    const { conversationId, customerId } = await addThread(t);
    expect(await seen(t, s3, conversationId)).toBe(true);
    await withTenant(t.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
        VALUES (${t.tenantId}, ${customerId}, ${other.userId}, 'sale')`),
    );
    expect(await seen(t, s3, conversationId)).toBe(false);
    const change = { removedUserIds: [], queueBefore: true, queueAfter: false };
    expect(await reaches(t, s3, lostConversation(conversationId, [t.q1, t.q3], change))).toBe(true);
    // Without Q.3 in the list, the Sale never had the thread: nothing to lose.
    expect(await reaches(t, s3, lostConversation(conversationId, [t.q1], change))).toBe(false);
  });
});

describe('outside the tenant or without a role (cases 7, 8)', () => {
  it('404 for another tenant owner, 403 for a user without a role', async () => {
    const t = await world('cross');
    const foreign = await world('foreign');
    const ownerB = await staff(foreign, [{ loc: 'chain', role: 'owner' }]);
    await link(t);
    const { conversationId } = await addThread(t);
    // Another tenant's owner reaches its own host only: the id is unknown there.
    expect(await detail(foreign, conversationId, ownerB)).toBe('404 NOT_FOUND');
    expect(await listed(foreign, '', ownerB)).not.toContain(conversationId);
    const bare = await signedIn(t.tenantId, `Khong vai tro ${uuidv7()}`);
    expect(await detail(t, conversationId, bare)).toBe('403 PERMISSION_DENIED');
  });
});

describe('Zalo accounts by branch list (cases 10, 11)', () => {
  it('lists the account health and checks staff at the account branches', async () => {
    const t = await world('health');
    const foreign = await world('health-foreign');
    const m3 = await staff(t, [{ loc: 'q3', role: 'manager' }]);
    const owner = await staff(t, [{ loc: 'chain', role: 'owner' }]);
    const ownerB = await staff(foreign, [{ loc: 'chain', role: 'owner' }]);
    const atBranches = (userId: string) =>
      withTenant(t.tenantId, async (tx) => {
        const { rows } = await tx.execute<{ ok: boolean }>(
          sql`SELECT ${staffAtAccountBranches(sql`${userId}::uuid`, sql`${t.accountQ1}::uuid`)} AS ok`,
        );
        return rows[0]!.ok;
      });

    await link(t);
    expect(await healthIds(t, m3)).toContain(t.accountQ1);
    expect([await atBranches(m3.userId), await atBranches(owner.userId)]).toEqual([true, true]);
    expect(await atBranches(ownerB.userId)).toBe(false);

    await unlink(t);
    expect(await healthIds(t, m3)).not.toContain(t.accountQ1);
    expect(await healthIds(t, owner)).toContain(t.accountQ1);
    expect([await atBranches(m3.userId), await atBranches(owner.userId)]).toEqual([false, true]);
    expect(await atBranches(ownerB.userId)).toBe(false);
  });
});
