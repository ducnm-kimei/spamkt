// S7-20a; S7-12; invariants 1, 2, 7: continuous tick -> campaign.notify -> push.notify.
// Real Postgres/Redis and stored rows; only the external push transport records delivery.
import { createLogger } from '@spamkt/logger';
import { campaignTickSlot, PLAN_FEATURE_CAMPAIGN } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createCampaignNotifyHandlers,
  endingMark,
} from '../../src/modules/campaign/campaign-notify.js';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import {
  createPushDeliveryHandlers,
  type PushDeliveryDeps,
  type PushJob,
} from '../../src/modules/push/push-delivery.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { addRoleHolder, addRoleWithGrants } from '../support/permission-world.js';
import {
  addDevice,
  pushCrypto,
  pushTenant,
  staffWithDevice,
  type PushTenant,
} from '../support/push-world.js';
import { config, openSession } from '../support/session-http.js';

const rules = [{ name: 'campaign_ending' }, { name: 'campaign_ended' }] as const;
type Kind = (typeof rules)[number]['name'];
type Key = 'owner' | 'mgrQ1' | 'mgrQ3' | 'doctor' | 'sale' | 'ktv' | 'none' | 'revoked' | 'foreign';
type Actor = Awaited<ReturnType<typeof staffWithDevice>>;
type NotifyData = { campaignId: string; kind: Kind; version: number };
type Notification = Record<string, unknown> & {
  id: string;
  user_id: string;
  kind: Kind;
  ref_id: string;
  conversation_id: string | null;
  dedupe_key: string;
};
type Prepared = {
  id: string;
  name: string;
  world: PushTenant;
  at: number;
  endsAt: number;
  data: NotifyData;
};
const REVOKED_GRANTS = [
  { permission: 'campaign.create', scope: 'branch' },
  { permission: 'campaign.approve', scope: 'branch' },
] as const;
const RECIPIENTS: readonly Key[] = ['owner', 'mgrQ1', 'revoked'];
const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const cache = new PermissionCache(redis);
const permissions = new PermissionsService(cache);
const calls: { key: string; body: string }[] = [];
const byEndpoint = new Map<string, Key>();
const deps: PushDeliveryDeps = {
  config: {
    push: {
      publicKey: 'synthetic-s7-ending-public-key',
      privateKey: () => 'synthetic-s7-ending-private-key',
      subject: 'mailto:synthetic@spamkt.vn',
    },
    pushDelivery: { enabled: true, userCap: 100, userWindowS: 3600, cooldownS: 1 },
  },
  permissions,
  crypto: pushCrypto,
  redis,
  logger: createLogger('warn', { write: () => undefined }),
  transport: async (subscription, body) => {
    calls.push({ key: byEndpoint.get(subscription.endpoint) ?? 'unknown', body });
    return { statusCode: 201 };
  },
};
const notify = createCampaignNotifyHandlers()['campaign.notify']![1] as JobRunner;
const push = createPushDeliveryHandlers(deps)['push.notify']![1] as JobRunner;
const actors = {} as Record<Key, Actor>;
const segments = new Map<string, string>();
let main: PushTenant;
let foreign: PushTenant;
let revokedRole: string;

beforeAll(async () => {
  main = await pushTenant(uuid());
  foreign = await pushTenant(uuid());
  for (const world of [main, foreign]) {
    await asOwnerTenant(world.tenantId, async (c) => {
      const updated = await c.query(
        `UPDATE plans SET features = array_append(features, $2::text)
        WHERE id = (SELECT plan_id FROM subscriptions WHERE tenant_id = $1)
          AND NOT ($2::text = ANY(features))`,
        [world.tenantId, PLAN_FEATURE_CAMPAIGN],
      );
      expect(updated.rowCount).toBe(1);
    });
    await withTenant(world.tenantId, async (tx) => {
      await seedSystemRoles(tx, world.tenantId);
      // Ending notices use view scope even when approvals require a chain-wide approver.
      await tx.execute(sql`UPDATE tenants SET settings = COALESCE(settings, '{}'::jsonb)
        || '{"campaign":{"approvalRequired":true}}'::jsonb WHERE id = ${world.tenantId}`);
      // The canary must stay private even when push privacy is off.
      await updateTenantProfile(tx, world.tenantId, { pushPrivacy: false });
    });
  }
  for (const [key, role, loc] of [
    ['owner', 'owner', 'chain'],
    ['mgrQ1', 'manager', 'q1'],
    ['mgrQ3', 'manager', 'q3'],
    ['doctor', 'doctor', 'q1'],
    ['sale', 'sale', 'q1'],
    ['ktv', 'technician', 'q1'],
    ['foreign', 'owner', 'chain'],
  ] as const) {
    const world = key === 'foreign' ? foreign : main;
    actors[key] = await staffWithDevice(world, [{ role, loc }]);
  }
  for (const key of ['none', 'revoked'] as const) {
    const role = await addRoleWithGrants(main, key === 'revoked' ? REVOKED_GRANTS : []);
    const userId = await addRoleHolder(main, role, 'q1');
    const session = await openSession(main.tenantId, userId);
    const member = { userId, sid: session.sid };
    actors[key] = { ...member, device: await addDevice(main, member) };
    if (key === 'revoked') revokedRole = role;
  }
  for (const [key, actor] of Object.entries(actors))
    byEndpoint.set(actor.device.endpoint, key as Key);
  for (const [world, creator] of [
    [main, actors.owner],
    [foreign, actors.foreign],
  ] as const) {
    const segment = uuid();
    await withTenant(world.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO segments(id,tenant_id,branch_id,name,filter,filter_version,created_by)
        VALUES (${segment},${world.tenantId},${world.q1},'S7 matrix','{}'::jsonb,1,${creator.userId})`),
    );
    segments.set(world.tenantId, segment);
  }
}, 120_000);

beforeEach(() => {
  calls.length = 0;
});
afterAll(async () => {
  try {
    for (const world of [main, foreign].filter((world) => world !== undefined)) {
      const keys: string[] = [];
      for await (const batch of redis.scanStream({
        match: `spamkt:push:*${world.tenantId}*`,
        count: 1000,
      }))
        keys.push(...batch);
      if (keys.length) await redis.del(...keys);
    }
  } finally {
    redis.disconnect();
    await closeDatabase();
  }
});

const job = (tenantId: string): PushJob => ({
  tenantId,
  jobId: uuid(),
  inTenant: (fn) => withTenant(tenantId, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
const run = (data: NotifyData, tenantId: string) => notify.run(data, job(tenantId));
const rows = (world: PushTenant, id: string, kind: Kind) =>
  withTenant(
    world.tenantId,
    async (tx) =>
      (
        await tx.execute<Notification>(sql`SELECT * FROM notifications
          WHERE ref_id = ${id}::uuid AND kind = ${kind}`)
      ).rows,
  );

async function tick(id: string, world: PushTenant, at: number) {
  const runner = createCampaignTickHandlers({ now: () => at })['campaign.tick']![1] as JobRunner;
  await runner.run({ campaignId: id, version: 1, slot: campaignTickSlot(at) }, job(world.tenantId));
}
async function prepare(kind: Kind, world = main): Promise<Prepared> {
  const id = uuid();
  const name = `S7SWEEP-NAME-${uuid()}`;
  const at = Date.now();
  const endsAt = at + (kind === 'campaign_ending' ? 2 * 86_400_000 : -60_000);
  const creator = world === foreign ? actors.foreign : actors.owner;
  await withTenant(world.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO campaigns(id,tenant_id,branch_id,channel_account_id,kind,name,status,
      segment_id,trigger,steps,starts_at,ends_at,created_by,filter_snapshot,filter_version,
      rules_snapshot,approved_by,approved_at,edited_since_approval)
    VALUES (${id},${world.tenantId},${world.q1},${world.accountQ1},'drip',${name},'running',
      ${segments.get(world.tenantId)},'{"type":"new_customer","delayMinutes":60}'::jsonb,
      '[{"delayDays":0,"template":"A"},{"delayDays":1,"template":"B"}]'::jsonb,
      ${new Date(at - 30 * 86_400_000).toISOString()}::timestamptz,
      ${new Date(endsAt).toISOString()}::timestamptz,${creator.userId},
      '{"createdFrom":"2011-03-11","createdTo":"2011-03-11"}'::jsonb,1,
      '{"sendWindowStart":"07:07","sendWindowEnd":"19:19","maxPerCustomer7d":1,"autoPauseErrorPct":20}'::jsonb,
      ${creator.userId},${new Date(at - 30 * 86_400_000).toISOString()}::timestamptz,false)`),
  );
  // The real continuous tick queues enqueueCampaignNotify, including the completed transition.
  await tick(id, world, at);
  const queued = await withTenant(
    world.tenantId,
    async (tx) =>
      (
        await tx.execute<{ data: NotifyData }>(sql`SELECT payload->'data' AS data FROM outbox_events
          WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.notify'
            AND payload->'data'->>'campaignId' = ${id} AND payload->'data'->>'kind' = ${kind}`)
      ).rows,
  );
  expect(queued).toHaveLength(1);
  const data = queued[0]!.data;
  expect(data).toEqual({
    campaignId: id,
    kind,
    version: kind === 'campaign_ending' ? endingMark(endsAt) : 2,
  });
  return { id, name, world, at, endsAt, data };
}

async function assertRecipients(prepared: Prepared, expected: readonly Key[]) {
  const found = [
    ...(await rows(main, prepared.id, prepared.data.kind)),
    ...(await rows(foreign, prepared.id, prepared.data.kind)),
  ];
  expect(found.map((row) => row.user_id).sort()).toEqual(
    expected.map((key) => actors[key].userId).sort(),
  );
  for (const row of found) {
    expect(row.ref_id).toBe(prepared.id);
    expect(row.kind).toBe(prepared.data.kind);
    expect(row.conversation_id).toBeNull();
    expect(row.dedupe_key).toBe(`${prepared.data.kind}:${prepared.id}:${prepared.data.version}`);
    expect(JSON.stringify(row).includes(prepared.name)).toBe(false);
  }
  return found;
}
async function deliver(
  prepared: Prepared,
  found: readonly Notification[],
  expected: readonly Key[],
) {
  calls.length = 0;
  for (const row of found) await push.run({ notificationId: row.id }, job(prepared.world.tenantId));
  expect(calls.map((call) => call.key).sort()).toEqual([...expected].sort());
  for (const call of calls) {
    const payload = JSON.parse(call.body) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['body', 'id', 'kind', 'title', 'v']);
    expect(payload.kind).toBe(prepared.data.kind);
    expect(payload.id).toBe(prepared.id);
    expect(call.body.includes(prepared.name)).toBe(false);
  }
}
async function withoutGrants(check: () => Promise<void>) {
  // Warm Redis before revoking, so the test also exercises revision/cache invalidation.
  expect(
    await permissions.effectivePermissions(main.tenantId, actors.revoked.userId),
  ).toBeDefined();
  await withTenant(main.tenantId, async (tx) => {
    await lockRbacRevision(tx);
    await tx.execute(sql`DELETE FROM role_permissions WHERE role_id = ${revokedRole}`);
  });
  try {
    expect(await cache.invalidate(main.tenantId, [actors.revoked.userId])).toBe(true);
    await check();
  } finally {
    await withTenant(main.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      for (const grant of REVOKED_GRANTS)
        await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
          VALUES (${main.tenantId},${revokedRole},${grant.permission},${grant.scope})`);
    });
    await cache.invalidate(main.tenantId, [actors.revoked.userId]);
  }
}

describe('S7 ending notice recipient matrix', () => {
  it.each(rules)('$name reaches only current campaign viewers, once per mark', async ({ name }) => {
    const prepared = await prepare(name);
    await run(prepared.data, main.tenantId);
    const found = await assertRecipients(prepared, RECIPIENTS);
    await deliver(prepared, found, RECIPIENTS);
    // A rerun must preserve the exact notification rows, not just the distinct user count.
    await tick(prepared.id, main, prepared.at);
    await run(prepared.data, main.tenantId);
    const repeated = await assertRecipients(prepared, RECIPIENTS);
    expect(repeated.map((row) => row.id).sort()).toEqual(found.map((row) => row.id).sort());
  });

  it('campaign_ending permits one new row per recipient when ends_at changes', async () => {
    const prepared = await prepare('campaign_ending');
    await run(prepared.data, main.tenantId);
    await assertRecipients(prepared, RECIPIENTS);
    const extended = prepared.endsAt + 3_600_000;
    await withTenant(main.tenantId, (tx) =>
      tx.execute(sql`UPDATE campaigns SET ends_at = ${new Date(extended).toISOString()}::timestamptz
        WHERE id = ${prepared.id}`),
    );
    await tick(prepared.id, main, prepared.at);
    const queued = await withTenant(
      main.tenantId,
      async (tx) =>
        (
          await tx.execute<{
            data: NotifyData;
          }>(sql`SELECT payload->'data' AS data FROM outbox_events
            WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.notify'
              AND payload->'data'->>'campaignId' = ${prepared.id}
              AND payload->'data'->>'kind' = 'campaign_ending'`)
        ).rows,
    );
    const mark = endingMark(extended);
    expect(queued.map(({ data }) => data.version).sort()).toEqual(
      [prepared.data.version, mark].sort(),
    );
    const data = queued.find((row) => row.data.version === mark)!.data;
    await run(data, main.tenantId);
    await run(data, main.tenantId);
    const found = await rows(main, prepared.id, 'campaign_ending');
    expect(found).toHaveLength(2 * RECIPIENTS.length);
    for (const key of RECIPIENTS) {
      const marks = found
        .filter((row) => row.user_id === actors[key].userId)
        .map((row) => row.dedupe_key)
        .sort();
      expect(marks).toEqual(
        [
          `campaign_ending:${prepared.id}:${prepared.data.version}`,
          `campaign_ending:${prepared.id}:${mark}`,
        ].sort(),
      );
    }
  });

  it.each(rules)('$name rechecks a revoked recipient before running the job', async ({ name }) => {
    const prepared = await prepare(name);
    await withoutGrants(async () => {
      await run(prepared.data, main.tenantId);
      const expected = ['owner', 'mgrQ1'] as const;
      const found = await assertRecipients(prepared, expected);
      expect(found.some((row) => row.user_id === actors.revoked.userId)).toBe(false);
      await deliver(prepared, found, expected);
    });
  });

  it.each(rules)(
    '$name rechecks permission again between the notification and push jobs',
    async ({ name }) => {
      const prepared = await prepare(name);
      await run(prepared.data, main.tenantId);
      const found = await assertRecipients(prepared, RECIPIENTS);
      await withoutGrants(async () => {
        // The existing row remains, but a queued push must drop the now-revoked recipient.
        await deliver(prepared, found, ['owner', 'mgrQ1']);
        await assertRecipients(prepared, RECIPIENTS);
      });
    },
  );

  it.each(rules)(
    '$name rejects cross-tenant campaign job replays in both directions',
    async ({ name }) => {
      const prepared = await prepare(name);
      await run(prepared.data, foreign.tenantId);
      expect(await rows(foreign, prepared.id, name)).toEqual([]);
      await run(prepared.data, main.tenantId);
      await assertRecipients(prepared, RECIPIENTS);

      const other = await prepare(name, foreign);
      await run(other.data, foreign.tenantId);
      const found = await assertRecipients(other, ['foreign']);
      await deliver(other, found, ['foreign']);
      await run(other.data, main.tenantId);
      expect(await rows(main, other.id, name)).toEqual([]);
    },
  );
});
