// S6-11b: campaign pushes; real tenant RLS, permissions, sessions and Redis; only push transport is fake.
// Expected recipients are written independently of the production scope predicates.
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  createPushDeliveryHandlers,
  type PushDeliveryDeps,
  type PushJob,
} from '../../src/modules/push/push-delivery.js';
import type { CampaignPushKind } from '../../src/modules/push/push-payload.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { pushCrypto, pushTenant, staffWithDevice } from '../support/push-world.js';
import { config } from '../support/session-http.js';

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const permissions = new PermissionsService(new PermissionCache(redis));
const topics: string[] = [];
const calls: { endpoint: string; payload: string }[] = [];
const deps: PushDeliveryDeps = {
  config: {
    push: {
      publicKey: 'synthetic-campaign-public-key',
      subject: 'mailto:synthetic@spamkt.vn',
      privateKey: () => 'synthetic-campaign-private-key',
    },
    pushDelivery: { enabled: true, userCap: 100, userWindowS: 3600, cooldownS: 60 },
  },
  permissions,
  crypto: pushCrypto,
  redis,
  logger: createLogger('debug', { write: () => undefined }),
  transport: async (subscription, payload, options) => {
    topics.push(String(options.topic));
    calls.push({ endpoint: subscription.endpoint, payload });
    return { statusCode: 201 };
  },
};
const runner = createPushDeliveryHandlers(deps)['push.notify']![1] as JobRunner;
const tenants: string[] = [];
let t: Awaited<ReturnType<typeof pushTenant>>;
let foreign: Awaited<ReturnType<typeof pushTenant>>;
type Actor = Awaited<ReturnType<typeof staffWithDevice>>;
let segment = '';
let actors: Record<'owner' | 'managerA' | 'managerB' | 'sale' | 'foreign', Actor>;

beforeAll(async () => {
  t = await pushTenant(uuid());
  tenants.push(t.tenantId);
  foreign = await pushTenant(uuid());
  tenants.push(foreign.tenantId);
  actors = {
    owner: await staffWithDevice(t, [{ role: 'owner', loc: 'chain' }]),
    managerA: await staffWithDevice(t, [{ role: 'manager', loc: 'q1' }]),
    managerB: await staffWithDevice(t, [{ role: 'manager', loc: 'q3' }]),
    sale: await staffWithDevice(t, [{ role: 'sale', loc: 'q1' }]),
    foreign: await staffWithDevice(foreign, [{ role: 'owner', loc: 'chain' }]),
  };
  for (const tenant of [t, foreign])
    await withTenant(tenant.tenantId, (tx) =>
      updateTenantProfile(tx, tenant.tenantId, { pushPrivacy: true }),
    );
  segment = uuid();
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO segments (id,tenant_id,branch_id,name,filter,filter_version,created_by)
      VALUES (${segment},${t.tenantId},${t.q1},'S','{}'::jsonb,1,${actors.owner.userId})`),
  );
}, 120_000);
beforeEach(() => {
  calls.length = 0;
  topics.length = 0;
});
afterAll(async () => {
  try {
    for (const tenant of tenants) {
      const keys: string[] = [];
      for await (const batch of redis.scanStream({ match: `spamkt:push:*${tenant}*`, count: 1000 }))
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
const run = (notificationId: string, tenantId = t.tenantId) =>
  runner.run({ notificationId }, job(tenantId));

const NAME = 'Khuyến mãi tháng 12';
type Status = 'pending_approval' | 'scheduled' | 'rejected' | 'auto_paused';
/** A campaign of Q.1 in `status`; a decision (scheduled / rejected) leaves its history row. */
async function campaign(status: Status, createdBy = actors.owner.userId) {
  const id = uuid();
  const tenant = t.tenantId;
  await withTenant(tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,name,
        segment_id,template,created_by)
      VALUES (${id},${tenant},${t.q1},${t.accountQ1},${NAME},${segment},'Hello',${createdBy})`);
    await tx.execute(sql`UPDATE campaigns SET status=${status},
        starts_at=now()+interval '1 day', filter_snapshot='{}'::jsonb, filter_version=1,
        rules_snapshot='{}'::jsonb,
        approved_by=CASE WHEN ${status} = 'pending_approval' THEN NULL ELSE ${actors.owner.userId}::uuid END,
        approved_at=CASE WHEN ${status} = 'pending_approval' THEN NULL ELSE now() END,
        rejection_reason=CASE WHEN ${status} = 'rejected' THEN 'Không' END,
        pause_reason=CASE WHEN ${status} = 'auto_paused' THEN 'error_rate' END,
        paused_at=CASE WHEN ${status} = 'auto_paused' THEN now() END
      WHERE id=${id}`);
    if (status === 'scheduled' || status === 'rejected')
      await tx.execute(sql`INSERT INTO campaign_status_history
        (id,tenant_id,campaign_id,from_status,to_status,actor_user_id)
        VALUES (${uuid()},${tenant},${id},'pending_approval',${status},${actors.owner.userId})`);
  });
  return id;
}
async function notification(
  refId: string,
  actor: Actor,
  kind: CampaignPushKind,
  opts: { tenantId?: string; ageS?: number } = {},
) {
  const notificationId = uuid();
  const tenantId = opts.tenantId ?? t.tenantId;
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO notifications
    (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key,created_at)
    VALUES (${notificationId},${tenantId},${actor.userId},${kind},NULL,${refId},
      ${`fixture:${notificationId}`},now()-make_interval(secs => ${opts.ageS ?? 0}))`),
  );
  return notificationId;
}
const endpoints = () => calls.map((call) => call.endpoint).sort();
const devicesOf = (...who: Actor[]) => who.map((actor) => actor.device.endpoint).sort();
const fresh = (role: 'manager' | 'owner' | 'sale', loc: 'q1' | 'q3' | 'chain') =>
  staffWithDevice(t, [{ role, loc }]); // own cooldown and settings
async function setSettings(actor: Actor, columns: ReturnType<typeof sql>) {
  await withTenant(t.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO user_notification_settings (tenant_id,user_id)
      VALUES (${t.tenantId},${actor.userId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`UPDATE user_notification_settings SET ${columns}
      WHERE tenant_id=${t.tenantId} AND user_id=${actor.userId}`);
  });
}

it('an approver in scope gets one push whose payload is the id, the kind and fixed copy', async () => {
  const id = await campaign('pending_approval');
  const actor = await fresh('owner', 'chain');
  await run(await notification(id, actor, 'campaign_pending_approval'));
  expect(endpoints()).toEqual(devicesOf(actor));
  expect(JSON.parse(calls[0]!.payload)).toEqual({
    v: 1,
    kind: 'campaign_pending_approval',
    id,
    title: 'spamkt',
    body: 'Bạn có thông báo mới',
  });
});

it('kindsDisabled suppresses a campaign kind and only that kind', async () => {
  const actor = await fresh('manager', 'q1');
  await setSettings(actor, sql`kinds_disabled=ARRAY['campaign_auto_paused']`);
  await run(await notification(await campaign('auto_paused'), actor, 'campaign_auto_paused'));
  expect(calls).toEqual([]);
  const decided = await campaign('rejected', actor.userId);
  await run(await notification(decided, actor, 'campaign_decided'));
  expect(endpoints()).toEqual(devicesOf(actor));
});

it.each(['disabled', 'quiet'] as const)('%s settings suppress a campaign push', async (mode) => {
  const actor = await fresh('manager', 'q1');
  const now = new Date();
  const localMinute = ((now.getUTCHours() + 7) % 24) * 60 + now.getUTCMinutes();
  const hhmm = (minute: number) => {
    const wrapped = (minute + 1440) % 1440;
    return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
  };
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO user_notification_settings
      (tenant_id,user_id,push_enabled,quiet_enabled,quiet_start,quiet_end)
      VALUES (${t.tenantId},${actor.userId},${mode !== 'disabled'},${mode === 'quiet'},
        ${hhmm(localMinute - 60)}::time,${hhmm(localMinute + 60)}::time)`),
  );
  const n = await notification(await campaign('auto_paused'), actor, 'campaign_auto_paused');
  const quiet = createPushDeliveryHandlers({ ...deps, now: () => now })[
    'push.notify'
  ]![1] as JobRunner;
  await quiet.run({ notificationId: n }, job(t.tenantId));
  expect(calls).toEqual([]);
  await setSettings(actor, sql`push_enabled=true,quiet_enabled=false`);
  await run(n);
  expect(endpoints()).toEqual(devicesOf(actor));
});

it('a role that lost campaign access between the job and the send gets nothing', async () => {
  const actor = await fresh('manager', 'q1');
  const n = await notification(await campaign('auto_paused'), actor, 'campaign_auto_paused');
  expect(await permissions.effectivePermissions(t.tenantId, actor.userId)).toBeDefined();
  await withTenant(t.tenantId, async (tx) => {
    await lockRbacRevision(tx);
    await tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id=${actor.userId}`);
  });
  await run(n);
  expect(calls).toEqual([]);
});

it('a user of another branch gets no push for an auto-paused campaign of Q.1', async () => {
  const actor = await fresh('manager', 'q3');
  const n = await notification(await campaign('auto_paused'), actor, 'campaign_auto_paused');
  await run(n); // S6-11a never writes this row; a forged one still sends nothing
  expect(calls).toEqual([]);
});

it('a pending push is dropped once the campaign was approved', async () => {
  const id = await campaign('pending_approval');
  const n = await notification(id, actors.owner, 'campaign_pending_approval');
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`UPDATE campaigns SET status='scheduled',approved_by=${actors.owner.userId},
      approved_at=now() WHERE id=${id}`),
  );
  await run(n);
  expect(calls).toEqual([]);
});

it('a notification older than 120 seconds is not pushed', async () => {
  const actor = await fresh('manager', 'q1');
  await run(
    await notification(await campaign('auto_paused'), actor, 'campaign_auto_paused', {
      ageS: 200,
    }),
  );
  expect(calls).toEqual([]);
});

it('the decision push reaches the creator only', async () => {
  const creator = await fresh('manager', 'q1');
  const id = await campaign('scheduled', creator.userId);
  const other = await fresh('manager', 'q1');
  await run(await notification(id, other, 'campaign_decided'));
  expect(calls).toEqual([]);
  await run(await notification(id, creator, 'campaign_decided'));
  expect(endpoints()).toEqual(devicesOf(creator));
});

it.each([true, false])(
  'privacy %s: only the body differs and the name never appears',
  async (on) => {
    await withTenant(t.tenantId, (tx) => updateTenantProfile(tx, t.tenantId, { pushPrivacy: on }));
    try {
      const actor = await fresh('owner', 'chain');
      const id = await campaign('auto_paused');
      await run(await notification(id, actor, 'campaign_auto_paused'));
      expect(JSON.parse(calls[0]!.payload)).toEqual({
        v: 1,
        kind: 'campaign_auto_paused',
        id,
        title: 'spamkt',
        body: on ? 'Bạn có thông báo mới' : 'Có campaign tự tạm dừng',
      });
      expect(calls[0]!.payload).not.toContain(NAME);
    } finally {
      await withTenant(t.tenantId, (tx) =>
        updateTenantProfile(tx, t.tenantId, { pushPrivacy: true }),
      );
    }
  },
);

it('the cooldown is per campaign: a second campaign of the same user also sends', async () => {
  const actor = await fresh('owner', 'chain');
  const [first, second] = [await campaign('auto_paused'), await campaign('auto_paused')];
  for (const id of [first, first, second])
    await run(await notification(id, actor, 'campaign_auto_paused'));
  expect(calls.map((call) => JSON.parse(call.payload).id)).toEqual([first, second]);
  for (const topic of topics) expect(topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
});

it('a foreign tenant campaign id in a job sends nothing', async () => {
  const id = await campaign('auto_paused');
  await run(
    await notification(id, actors.foreign, 'campaign_auto_paused', { tenantId: foreign.tenantId }),
    foreign.tenantId,
  );
  expect(calls).toEqual([]);
});

// S7-12: continuous-campaign notices. Status and ends_at of the campaign gate the push at send time.
async function continuous(status: 'running' | 'completed', endsInMs: number) {
  const id = uuid();
  const tenant = t.tenantId;
  await withTenant(tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,kind,name,
        status,segment_id,trigger,steps,starts_at,ends_at,created_by,filter_snapshot,filter_version,
        rules_snapshot,approved_by,approved_at,edited_since_approval,completed_at)
      VALUES (${id},${tenant},${t.q1},${t.accountQ1},'drip',${NAME},${status},${segment},
        '{"type":"new_customer","delayMinutes":60}'::jsonb,
        '[{"delayDays":0,"template":"A"},{"delayDays":1,"template":"B"}]'::jsonb,
        now()-interval '30 days', now()+make_interval(secs => ${endsInMs / 1000}),
        ${actors.owner.userId}, '{}'::jsonb, 1, '{}'::jsonb, ${actors.owner.userId}, now()-interval '30 days',
        false, CASE WHEN ${status} = 'completed' THEN now() END)`);
  });
  return id;
}

it.each([
  ['campaign_ending', 'running', 2 * 86_400_000, true],
  ['campaign_ending', 'running', -60_000, false],
  ['campaign_ending', 'completed', -60_000, false],
  ['campaign_ended', 'completed', -60_000, true],
  ['campaign_ended', 'running', 86_400_000, false],
] as const)(
  '%s with a %s campaign ending in %i ms: pushed=%s',
  async (kind, status, ms, pushed) => {
    const actor = await fresh('manager', 'q1');
    const id = await continuous(status, ms);
    await run(await notification(id, actor, kind));
    expect(endpoints()).toEqual(pushed ? devicesOf(actor) : []);
    if (pushed) {
      const body = JSON.parse(calls[0]!.payload);
      expect(Object.keys(body).sort()).toEqual(['body', 'id', 'kind', 'title', 'v']);
      expect(calls[0]!.payload).not.toContain(NAME);
    }
  },
);

it('a branch Q.3 manager gets no ending push for a Q.1 campaign, and kindsDisabled mutes it', async () => {
  const outside = await fresh('manager', 'q3');
  const id = await continuous('running', 2 * 86_400_000);
  await run(await notification(id, outside, 'campaign_ending'));
  expect(calls).toEqual([]);
  const muted = await fresh('manager', 'q1');
  await setSettings(muted, sql`kinds_disabled=ARRAY['campaign_ending']`);
  await run(await notification(id, muted, 'campaign_ending'));
  expect(calls).toEqual([]);
  await run(await notification(id, muted, 'campaign_ended'));
  expect(calls).toEqual([]); // completed-only kind on a running campaign: not due either
});
