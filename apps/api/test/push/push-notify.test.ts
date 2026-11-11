// S3-15e1 (US-PUSH-03,05,06; brainstorm §3.7–8; invariants 1,2,7,10): real runner,
// Compose Postgres/Redis, fresh tenants and encrypted synthetic devices; fake transport only.
import { createLogger } from '@spamkt/logger';
import { jobRequestSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPushDeliveryHandlers } from '../../src/modules/push/push-delivery.js';
import { findDeliverableNotification } from '../../src/modules/push/push-delivery.repository.js';
import { enqueueNotificationPush } from '../../src/modules/chat/notifications/notifications.repository.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createJobLogger, jobProcessor } from '../../src/platform/queue/index.js';
import {
  addInbound,
  addThread,
  pushCrypto,
  pushTenant,
  staffWithDevice,
} from '../support/push-world.js';
import { config } from '../support/session-http.js';

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const permissions = new PermissionsService(new PermissionCache(redis));
const sink = { write: () => undefined };
const calls: { endpoint: string; payload: string }[] = [];
const deps = {
  config: {
    push: {
      publicKey: 'synthetic-notify-public-key',
      subject: 'mailto:synthetic@spamkt.vn',
      privateKey: () => 'synthetic-notify-private-key',
    },
    pushDelivery: { enabled: true, userCap: 10, userWindowS: 240, cooldownS: 60 },
  },
  permissions,
  crypto: pushCrypto,
  redis,
  logger: createLogger('debug', sink),
  transport: async (s: { endpoint: string }, payload: string) => {
    calls.push({ endpoint: s.endpoint, payload });
    return { statusCode: 201 };
  },
};
const jobLogger = createJobLogger('debug', sink);
const tenants: string[] = [];
beforeEach(() => {
  calls.length = 0;
});
afterAll(async () => {
  for (const tenant of tenants) {
    const keys: string[] = [];
    for await (const batch of redis.scanStream({ match: `spamkt:push:*${tenant}*`, count: 1000 }))
      keys.push(...batch);
    if (keys.length > 0) await redis.del(...keys);
  }
  redis.disconnect();
  await closeDatabase();
});
const run = (tenantId: string, id: string, type = 'push.notify') =>
  jobProcessor(
    'push',
    createPushDeliveryHandlers(deps),
    jobLogger,
  )({
    data: {
      tenantId,
      jobId: uuidv7(),
      type,
      version: 1,
      data: type === 'push.notify' ? { notificationId: id } : { messageId: id },
    },
    attemptsMade: 0,
    opts: { attempts: 8 },
    timestamp: Date.now(),
    moveToDelayed: async () => undefined,
  });
async function world() {
  const t = await pushTenant(uuidv7());
  tenants.push(t.tenantId);
  const b = await staffWithDevice(t, [{ role: 'manager', loc: 'q1' }]);
  const c = await addThread(t, { sales: [b.userId] });
  return { t, b, c };
}
async function notification(w: Awaited<ReturnType<typeof world>>, kind = 'mention', ageS = 0) {
  const id = uuidv7();
  const ref = uuidv7();
  await withTenant(w.t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO notifications
    (id, tenant_id, user_id, kind, conversation_id, ref_id, dedupe_key, created_at)
    VALUES (${id}, ${w.t.tenantId}, ${w.b.userId}, ${kind}, ${w.c.conversationId}, ${ref},
      ${`fixture:${id}`}, now() - make_interval(secs => ${ageS}))`),
  );
  return { id, ref };
}

describe('push.notify', () => {
  it('catalogue accepts only a notification UUID', () => {
    const request = {
      tenantId: uuidv7(),
      type: 'push.notify',
      version: 1,
      data: { notificationId: uuidv7() },
    };
    expect(jobRequestSchema.safeParse(request).success).toBe(true);
    for (const data of [{}, { notificationId: 'bad' }, { ...request.data, text: 'private' }])
      expect(jobRequestSchema.safeParse({ ...request, data }).success).toBe(false);
  });
  it('refuses a missing transaction tenant with a fixed error', async () => {
    const w = await world();
    await expect(
      withTenant(w.t.tenantId, async (tx) => {
        await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
        await enqueueNotificationPush(tx, uuidv7());
      }),
    ).rejects.toThrow('NOTIFICATION_PUSH_TENANT_REQUIRED');
  });
  it('sends exact private mention bytes only to the notification user', async () => {
    const w = await world();
    await staffWithDevice(w.t, [{ role: 'manager', loc: 'q1' }]);
    const n = await notification(w);
    await run(w.t.tenantId, n.id);
    expect(calls).toEqual([
      {
        endpoint: w.b.device.endpoint,
        payload: `{"v":1,"kind":"mention","id":"${w.c.conversationId}","ref":"${n.ref}","title":"spamkt","body":"Bạn có thông báo mới"}`,
      },
    ]);
  });
  it('privacy off uses fixed mention copy without note content', async () => {
    const w = await world();
    const text = 'Ghi chu rieng tu khong duoc day';
    const n = await notification(w);
    await withTenant(w.t.tenantId, async (tx) => {
      await updateTenantProfile(tx, w.t.tenantId, { pushPrivacy: false });
      await tx.execute(sql`INSERT INTO internal_notes
        (id, tenant_id, conversation_id, branch_id, author_user_id, body)
        VALUES (${n.ref}, ${w.t.tenantId}, ${w.c.conversationId}, ${w.t.q1}, ${w.b.userId}, ${text})`);
    });
    await run(w.t.tenantId, n.id);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.payload)).toMatchObject({
      body: 'Bạn được nhắc trong một ghi chú',
    });
    expect(calls[0]!.payload).not.toContain(text);
  });
  it('assigned sends no ref', async () => {
    const w = await world();
    await run(w.t.tenantId, (await notification(w, 'assigned')).id);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.payload)).toEqual({
      v: 1,
      kind: 'assigned',
      id: w.c.conversationId,
      title: 'spamkt',
      body: 'Bạn có thông báo mới',
    });
  });
  // S3-15e1 (US-PUSH-03; brainstorm §3.8; invariant 2): visibility alone is insufficient
  // for assigned; suppress notifications whose business state changed before the job ran.
  it('does not push assigned after removal even when the manager still has branch visibility', async () => {
    const w = await world();
    const n = await notification(w, 'assigned');
    await withTenant(w.t.tenantId, async (tx) => {
      const removed = await tx.execute(sql`DELETE FROM customer_assignees
        WHERE customer_id = ${w.c.customerId} AND user_id = ${w.b.userId} RETURNING user_id`);
      expect(removed.rows).toHaveLength(1);
    });
    await run(w.t.tenantId, n.id);
    expect(calls).toEqual([]);
  });
  it('does not push a mention in a group thread', async () => {
    const w = await world();
    const conversationId = uuidv7();
    await withTenant(w.t.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${conversationId}, ${w.t.tenantId}, ${w.t.q1}, ${w.t.accountQ1},
          'group', ${`group-${uuidv7()}`}, 'new', now(), now())`),
    );
    const n = await notification({ ...w, c: { ...w.c, conversationId } });
    await run(w.t.tenantId, n.id);
    expect(calls).toEqual([]);
  });
  it('does not push a notification read before the job runs', async () => {
    const w = await world();
    const n = await notification(w);
    await withTenant(w.t.tenantId, (tx) =>
      tx.execute(sql`UPDATE notifications SET read_at = now() WHERE id = ${n.id}`),
    );
    await run(w.t.tenantId, n.id);
    expect(calls).toEqual([]);
  });
  it.each(['role removed', 'disabled'])('does not send after the user is %s', async (change) => {
    const w = await world();
    const n = await notification(w);
    await withTenant(w.t.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      if (change === 'role removed') {
        await tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id = ${w.b.userId}`);
      } else {
        await tx.execute(sql`UPDATE users SET status = 'disabled', disabled_at = now()
          WHERE id = ${w.b.userId}`);
      }
    });
    await run(w.t.tenantId, n.id);
    expect(calls).toEqual([]);
  });
  it('ignores rows older than 120 seconds in SQL', async () => {
    const w = await world();
    const n = await notification(w, 'mention', 121);
    expect(
      await withTenant(w.t.tenantId, (tx) => findDeliverableNotification(tx, n.id, 120)),
    ).toBeUndefined();
    await run(w.t.tenantId, n.id);
    expect(calls).toEqual([]);
  });
  it('disabled mention never consumes cooldown', async () => {
    const w = await world();
    await withTenant(w.t.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO user_notification_settings
      (tenant_id, user_id, kinds_disabled) VALUES (${w.t.tenantId}, ${w.b.userId}, ARRAY['mention'])`),
    );
    await run(w.t.tenantId, (await notification(w)).id);
    expect(calls).toEqual([]);
    expect(
      await redis.exists(
        `spamkt:push:cd:${w.t.tenantId}:${w.b.userId}:${w.c.conversationId}:mention`,
      ),
    ).toBe(0);
  });
  it('message and mention have separate cooldowns; consecutive mentions share one', async () => {
    const w = await world();
    await run(w.t.tenantId, await addInbound(w.t, w.c.conversationId), 'push.deliver');
    expect(calls).toHaveLength(1);
    await run(w.t.tenantId, (await notification(w)).id);
    await run(w.t.tenantId, (await notification(w)).id);
    expect(calls.map((c) => JSON.parse(c.payload).kind)).toEqual(['message', 'mention']);
  });
  it('cannot read another tenant notification', async () => {
    const own = await world();
    const foreign = await world();
    const n = await notification(foreign);
    await run(own.t.tenantId, n.id);
    expect(calls).toEqual([]);
  });
});
