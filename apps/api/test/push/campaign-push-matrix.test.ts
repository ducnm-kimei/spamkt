// S6-11b (CLAUDE.md invariant 2): the three campaign notification kinds against one hand-written
// recipient table (support/campaign-recipients.ts). Notifications are inserted for every actor (the
// worst case a stale or forged job could produce); the real push.notify runner delivers with
// Postgres/Valkey, sessions, permissions and subscriptions; only the PushTransport records
// delivery. Expected recipients come from each actor's hand-written grants, never production code.
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPushDeliveryHandlers,
  type PushDeliveryDeps,
  type PushJob,
} from '../../src/modules/push/push-delivery.js';
import type { CampaignPushKind } from '../../src/modules/push/push-payload.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import {
  CAMPAIGN_RECIPIENT_RULES,
  campaignRecipientMatches,
  type CampaignActor,
  type CampaignRecipientName,
} from '../support/campaign-recipients.js';
import { pushCrypto, pushTenant, staffWithDevice } from '../support/push-world.js';
import { config } from '../support/session-http.js';

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const sent: string[] = [];
const byEndpoint = new Map<string, string>();
const deps: PushDeliveryDeps = {
  config: {
    push: {
      publicKey: 'synthetic-campaign-matrix-public-key',
      subject: 'mailto:synthetic@spamkt.vn',
      privateKey: () => 'synthetic-campaign-matrix-private-key',
    },
    pushDelivery: { enabled: true, userCap: 100, userWindowS: 3600, cooldownS: 1 },
  },
  permissions: new PermissionsService(new PermissionCache(redis)),
  crypto: pushCrypto,
  redis,
  logger: createLogger('debug', { write: () => undefined }),
  transport: async (subscription) => {
    sent.push(byEndpoint.get(subscription.endpoint) ?? 'unknown');
    return { statusCode: 201 };
  },
};
const runner = createPushDeliveryHandlers(deps)['push.notify']![1] as JobRunner;
let t: Awaited<ReturnType<typeof pushTenant>>;
let segment = '';
const access: (CampaignActor & { userId: string })[] = [];

beforeAll(async () => {
  t = await pushTenant(uuid());
  await withTenant(t.tenantId, (tx) => updateTenantProfile(tx, t.tenantId, { pushPrivacy: true }));
  const plan = [
    ['owner', 'owner', 'chain', [], { 'campaign.create': 'all', 'campaign.approve': 'all' }],
    [
      'managerQ1',
      'manager',
      'q1',
      ['q1'],
      { 'campaign.create': 'branch', 'campaign.approve': 'branch' },
    ],
    [
      'managerQ3',
      'manager',
      'q3',
      ['q3'],
      { 'campaign.create': 'branch', 'campaign.approve': 'branch' },
    ],
    ['saleQ1', 'sale', 'q1', ['q1'], {}],
  ] as const;
  for (const [key, role, loc, branches, grants] of plan) {
    const who = await staffWithDevice(t, [{ role, loc }]);
    byEndpoint.set(who.device.endpoint, key);
    access.push({
      key,
      branches: [...branches].map((b) => (b === 'q1' ? t.q1 : t.q3)),
      grants,
      userId: who.userId,
    });
  }
  segment = uuid();
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO segments (id,tenant_id,branch_id,name,filter,filter_version,created_by)
      VALUES (${segment},${t.tenantId},${t.q1},'S','{}'::jsonb,1,${access[1]!.userId})`),
  );
}, 120_000);
afterAll(async () => {
  try {
    const keys: string[] = [];
    for await (const batch of redis.scanStream({
      match: `spamkt:push:*${t.tenantId}*`,
      count: 1000,
    }))
      keys.push(...batch);
    if (keys.length) await redis.del(...keys);
  } finally {
    redis.disconnect();
    await closeDatabase();
  }
});

const job = (): PushJob => ({
  tenantId: t.tenantId,
  jobId: uuid(),
  inTenant: (fn) => withTenant(t.tenantId, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
const STATE: Record<CampaignRecipientName, 'pending_approval' | 'scheduled' | 'auto_paused'> = {
  campaign_pending_approval: 'pending_approval',
  campaign_decided: 'scheduled',
  campaign_auto_paused: 'auto_paused',
};

describe.each([true, false])('approval required: %s', (approvalRequired) => {
  it.each(CAMPAIGN_RECIPIENT_RULES.filter((rule) => rule.channel === 'push'))(
    '$name reaches exactly the table recipients',
    async (rule) => {
      await withTenant(t.tenantId, (tx) =>
        tx.execute(sql`UPDATE tenants SET settings = COALESCE(settings,'{}'::jsonb)
          || jsonb_build_object('campaign', jsonb_build_object('approvalRequired', ${approvalRequired}::boolean))
          WHERE id = ${t.tenantId}`),
      );
      const creator = access[1]!; // managerQ1 created the campaign
      const state = STATE[rule.name];
      const id = uuid();
      await withTenant(t.tenantId, async (tx) => {
        await tx.execute(sql`INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,name,
            segment_id,template,created_by)
          VALUES (${id},${t.tenantId},${t.q1},${t.accountQ1},'Khuyến mãi tháng 12',${segment},'Hello',${creator.userId})`);
        await tx.execute(sql`UPDATE campaigns SET status=${state}, starts_at=now()+interval '1 day',
            filter_snapshot='{}'::jsonb, filter_version=1, rules_snapshot='{}'::jsonb,
            approved_by=CASE WHEN ${state} = 'pending_approval' THEN NULL ELSE ${access[0]!.userId}::uuid END,
            approved_at=CASE WHEN ${state} = 'pending_approval' THEN NULL ELSE now() END,
            pause_reason=CASE WHEN ${state} = 'auto_paused' THEN 'error_rate' END,
            paused_at=CASE WHEN ${state} = 'auto_paused' THEN now() END WHERE id=${id}`);
        if (state === 'scheduled')
          await tx.execute(sql`INSERT INTO campaign_status_history
            (id,tenant_id,campaign_id,from_status,to_status,actor_user_id)
            VALUES (${uuid()},${t.tenantId},${id},'pending_approval','scheduled',${access[0]!.userId})`);
        for (const actor of access) {
          const n = uuid();
          await tx.execute(sql`INSERT INTO notifications
            (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
            VALUES (${n},${t.tenantId},${actor.userId},${rule.name as CampaignPushKind},NULL,${id},${`fixture:${n}`})`);
        }
      });
      sent.length = 0;
      const rows = await withTenant(
        t.tenantId,
        async (tx) =>
          (await tx.execute<{ id: string }>(sql`SELECT id FROM notifications WHERE ref_id=${id}`))
            .rows,
      );
      for (const row of rows) await runner.run({ notificationId: row.id }, job());
      const subject = {
        tenant: 'main',
        branchId: t.q1,
        creatorKey: creator.key,
        approvalRequired,
      } as const;
      const want = access
        .filter((actor) => campaignRecipientMatches(rule, actor, subject))
        .map((actor) => actor.key)
        .sort();
      expect([...sent].sort()).toEqual(want);
    },
  );
});
