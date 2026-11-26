// S6-15b: real campaign transitions and campaign.notify over Postgres/Valkey. Recipient
// expectations come only from the shared hand-authored table; no production scope SQL is used.
import { PLAN_FEATURE_CAMPAIGN } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCampaignNotifyHandlers } from '../../src/modules/campaign/campaign-notify.js';
import {
  autoPauseCampaign,
  lockCampaign,
} from '../../src/modules/campaign/campaign-outcome.repository.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  CAMPAIGN_ACTORS,
  CAMPAIGN_RECIPIENT_RULES,
  campaignRecipientMatches,
  type CampaignActor,
} from '../support/campaign-recipients.js';
import { send } from '../support/http.js';
import { addRoleHolder, addRoleWithGrants, addStaff } from '../support/permission-world.js';
import { pushTenant, type PushTenant } from '../support/push-world.js';
import {
  bindHost,
  codeOf,
  config,
  json,
  openSession,
  type Server,
  type SignedIn,
  startServer,
} from '../support/session-http.js';

const rules = CAMPAIGN_RECIPIENT_RULES.filter((rule) => rule.channel === 'notification');
type Rule = (typeof rules)[number];
type Kind = Rule['name'];
type Campaign = { id: string; version: number; status: string };
type NotifyData = { campaignId: string; kind: Kind; version: number };
type Actor = CampaignActor & {
  userId: string;
  roleId: string;
  session: SignedIn;
  world: PushTenant;
};
type Notification = Record<string, unknown> & {
  id: string;
  user_id: string;
  kind: Kind;
  ref_id: string;
  conversation_id: string | null;
};

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const cache = new PermissionCache(redis);
const runner = createCampaignNotifyHandlers()['campaign.notify']![1] as JobRunner;
const actors: Actor[] = [];
const segments = new Map<string, string>();
let main: PushTenant;
let foreign: PushTenant;
let server: Server;
const actorOf = (key: string) => {
  const actor = actors.find((who) => who.key === key);
  if (!actor) throw new Error(`CAMPAIGN_ACTOR_MISSING ${key}`);
  return actor;
};
const call = (key: string, method: string, path: string, body?: unknown) => {
  const actor = actorOf(key);
  return send(server.port, method, `${actor.world.host}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.session.token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
};
const approval = (required: boolean) =>
  withTenant(main.tenantId, (tx) =>
    tx.execute(sql`UPDATE tenants SET settings = COALESCE(settings, '{}'::jsonb)
    || jsonb_build_object('campaign', jsonb_build_object('approvalRequired', ${required}::boolean))
    WHERE id = ${main.tenantId}`),
  );

beforeAll(async () => {
  main = await pushTenant(uuid());
  foreign = await pushTenant(uuid());
  for (const world of [main, foreign]) {
    await asOwnerTenant(world.tenantId, async (client) => {
      const updated = await client.query(
        `UPDATE plans SET features = array_append(features, $2::text)
         WHERE id = (SELECT plan_id FROM subscriptions WHERE tenant_id = $1)
           AND NOT ($2::text = ANY(features))`,
        [world.tenantId, PLAN_FEATURE_CAMPAIGN],
      );
      expect(updated.rowCount).toBe(1);
    });
    await withTenant(world.tenantId, (tx) => seedSystemRoles(tx, world.tenantId));
    bindHost(world.host, world.tenantId);
  }
  for (const actor of CAMPAIGN_ACTORS) {
    const world = actor.tenant === 'foreign' ? foreign : main;
    const loc = actor.branches[0] === 'q3' ? 'q3' : actor.branches.length ? 'q1' : 'chain';
    const systemRole = actor.key === 'ktv' ? 'technician' : actor.key;
    let roleId: string;
    let userId: string;
    if (systemRole === 'sale' || systemRole === 'technician' || systemRole === 'doctor') {
      roleId = world.roleIds[systemRole];
      userId = await addStaff(world, [{ role: systemRole, loc }]);
    } else {
      const grants = (['campaign.create', 'campaign.approve'] as const).flatMap((permission) => {
        const scope = actor.grants[permission];
        return scope === undefined ? [] : [{ permission, scope }];
      });
      roleId = await addRoleWithGrants(world, grants);
      userId = await addRoleHolder(world, roleId, loc);
    }
    actors.push({
      ...actor,
      userId,
      roleId,
      world,
      session: await openSession(world.tenantId, userId),
    });
  }
  for (const [world, creator] of [
    [main, actorOf('mgrQ1')],
    [foreign, actorOf('foreign')],
  ] as const) {
    const segment = uuid();
    await withTenant(world.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
        VALUES (${segment}, ${world.tenantId}, ${world.q1}, 'S', '{}'::jsonb, 1, ${creator.userId})`),
    );
    segments.set(world.tenantId, segment);
  }
  server = await startServer();
}, 120_000);

beforeEach(async () => {
  await approval(true);
  // Keep the per-branch active campaign quota independent of previous matrix cases.
  for (const world of [main, foreign])
    await withTenant(world.tenantId, (tx) =>
      tx.execute(sql`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`),
    );
});
afterAll(async () => {
  try {
    await server?.app.close();
  } finally {
    redis.disconnect();
    await closeDatabase();
  }
});

async function create(creatorKey = 'mgrQ1') {
  const { world } = actorOf(creatorKey);
  const name = `NOTIFYSWEEP-${uuid()}`;
  const tomorrow = new Date(Date.now() + 7 * 3_600_000 + 86_400_000).toISOString().slice(0, 10);
  const reply = await call(creatorKey, 'POST', '/campaigns', {
    name,
    branchId: world.q1,
    channelAccountId: world.accountQ1,
    segmentId: segments.get(world.tenantId),
    template: 'Chào {ten_khach}',
    startsAt: `${tomorrow}T09:00:00+07:00`,
  });
  expect(reply.status, reply.text).toBe(201);
  return { ...(json(reply.text) as unknown as Campaign), name };
}
async function act(key: string, campaign: Campaign, action: string) {
  const reply = await call(key, 'POST', `/campaigns/${campaign.id}/${action}`, {
    version: campaign.version,
    ...(action === 'reject' ? { reason: 'Không' } : {}),
  });
  expect(reply.status, reply.text).toBe(200);
  return json(reply.text) as unknown as Campaign;
}
async function event(kind: Kind, creatorKey = 'mgrQ1', decision: 'approve' | 'reject' = 'approve') {
  const draft = await create(creatorKey);
  const { world } = actorOf(creatorKey);
  let current: Campaign;
  if (kind === 'campaign_auto_paused') {
    current = await act(creatorKey === 'foreign' ? 'foreign' : 'owner', draft, 'schedule');
    await withTenant(world.tenantId, async (tx) => {
      await tx.execute(sql`UPDATE campaigns SET status = 'running' WHERE id = ${draft.id}`);
      const row = await lockCampaign(tx, draft.id);
      if (!row) throw new Error('CAMPAIGN_MISSING');
      await autoPauseCampaign(tx, row, 'error_rate');
    });
  } else {
    current = await act(creatorKey, draft, 'submit');
    if (kind === 'campaign_decided') current = await act('owner', current, decision);
  }
  const queued = await withTenant(
    world.tenantId,
    async (tx) =>
      (
        await tx.execute<{ data: NotifyData }>(sql`SELECT payload->'data' AS data FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.notify'
        AND payload->'data'->>'campaignId' = ${draft.id} AND payload->'data'->>'kind' = ${kind}`)
      ).rows,
  );
  expect(queued).toHaveLength(1);
  const data = queued[0]!.data;
  expect(data).toEqual({
    campaignId: draft.id,
    kind,
    version: current.version + (kind === 'campaign_auto_paused' ? 1 : 0),
  });
  return { ...draft, data, world };
}
const run = (data: NotifyData, tenantId: string) =>
  runner.run(data, {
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
const rows = (world: PushTenant, id: string, kind: Kind) =>
  withTenant(
    world.tenantId,
    async (tx) =>
      (
        await tx.execute<Notification>(
          sql`SELECT * FROM notifications WHERE ref_id = ${id}::uuid AND kind = ${kind}`,
        )
      ).rows,
  );
async function assertRecipients(
  rule: Rule,
  id: string,
  approvalRequired: boolean,
  current = CAMPAIGN_ACTORS,
  creatorKey = 'mgrQ1',
) {
  const expected = current
    .filter((actor) =>
      campaignRecipientMatches(rule, actor, {
        tenant: 'main',
        branchId: 'q1',
        creatorKey,
        approvalRequired,
      }),
    )
    .map((actor) => actorOf(actor.key).userId)
    .sort();
  const found = [...(await rows(main, id, rule.name)), ...(await rows(foreign, id, rule.name))];
  expect(found.map((row) => row.user_id).sort()).toEqual(expected);
  return found;
}
async function withoutGrants(key: string, check: () => Promise<void>) {
  const actor = actorOf(key);
  await withTenant(actor.world.tenantId, async (tx) => {
    await lockRbacRevision(tx);
    await tx.execute(sql`DELETE FROM role_permissions WHERE role_id = ${actor.roleId}`);
  });
  try {
    expect(await cache.invalidate(actor.world.tenantId, [actor.userId])).toBe(true);
    await check();
  } finally {
    await withTenant(actor.world.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      for (const [permission, scope] of Object.entries(actor.grants))
        await tx.execute(sql`
        INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
        VALUES (${actor.world.tenantId}, ${actor.roleId}, ${permission}, ${scope})`);
    });
    await cache.invalidate(actor.world.tenantId, [actor.userId]);
  }
}
async function inOtherBranch(key: string, check: () => Promise<void>) {
  const actor = actorOf(key);
  const move = (from: string, to: string) =>
    withTenant(actor.world.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      // spa_app cannot UPDATE branch_id: move the assignment with DELETE + INSERT.
      const moved = await tx.execute(sql`WITH removed AS (
        DELETE FROM user_branch_roles
        WHERE user_id = ${actor.userId} AND role_id = ${actor.roleId} AND branch_id = ${from}
        RETURNING *
      ) INSERT INTO user_branch_roles
          (id, tenant_id, user_id, branch_id, role_id, created_by, created_at, updated_at)
        SELECT id, tenant_id, user_id, ${to}::uuid, role_id, created_by, created_at, now()
        FROM removed RETURNING id`);
      expect(moved.rows).toHaveLength(1);
    });
  await move(actor.world.q1, actor.world.q3);
  try {
    expect(await cache.invalidate(actor.world.tenantId, [actor.userId])).toBe(true);
    await check();
  } finally {
    await move(actor.world.q3, actor.world.q1);
    expect(await cache.invalidate(actor.world.tenantId, [actor.userId])).toBe(true);
  }
}

describe.each([true, false])('campaign notifications: approvalRequired=%s', (approvalRequired) => {
  it.each(rules)(
    '$name writes exactly the shared table recipients, with ids and codes only',
    async (rule) => {
      await approval(approvalRequired);
      // Both real decisions exercise the creator-only rule.
      for (const decision of rule.name === 'campaign_decided'
        ? (['approve', 'reject'] as const)
        : (['approve'] as const)) {
        const prepared = await event(rule.name, 'mgrQ1', decision);
        await run(prepared.data, main.tenantId);
        const found = await assertRecipients(rule, prepared.id, approvalRequired);
        for (const row of found) {
          expect(row.ref_id).toBe(prepared.id);
          expect(row.kind).toBe(rule.name);
          expect(row.conversation_id).toBeNull();
          expect(JSON.stringify(row)).not.toContain(prepared.name);
        }
      }
    },
  );

  it.each(rules)('$name rechecks a revoked recipient before running the job', async (rule) => {
    await approval(approvalRequired);
    const creatorKey = rule.name === 'campaign_decided' ? 'createQ1' : 'mgrQ1';
    const key = rule.name === 'campaign_pending_approval' ? 'approverAll' : 'createQ1';
    const prepared = await event(rule.name, creatorKey);
    const before = await call(key, 'GET', `/campaigns/${prepared.id}`);
    expect(before.status, before.text).toBe(200);
    await withoutGrants(key, async () => {
      await run(prepared.data, main.tenantId);
      const current = CAMPAIGN_ACTORS.map((actor) =>
        actor.key === key ? { ...actor, grants: {} } : actor,
      );
      const found = await assertRecipients(
        rule,
        prepared.id,
        approvalRequired,
        current,
        creatorKey,
      );
      expect(found.some((row) => row.user_id === actorOf(key).userId)).toBe(false);
      if (rule.name === 'campaign_decided') expect(found).toEqual([]);
    });
  });
});

it.each([
  { loss: 'branch scope', revoke: inOtherBranch, expectedCode: '404 NOT_FOUND' },
  { loss: 'function permission', revoke: withoutGrants, expectedCode: '403 PERMISSION_DENIED' },
])(
  'keeps the row but drops the campaign link after $loss loss; target returns $expectedCode',
  async ({ revoke, expectedCode }) => {
    const prepared = await event('campaign_auto_paused');
    await run(prepared.data, main.tenantId);
    const notification = (await rows(main, prepared.id, 'campaign_auto_paused')).find(
      (row) => row.user_id === actorOf('createQ1').userId,
    );
    expect(notification).toBeDefined();
    const listedItem = (text: string) =>
      (json(text).items as Record<string, unknown>[]).find((row) => row.id === notification!.id);
    const before = await call('createQ1', 'GET', '/notifications');
    expect(before.status, before.text).toBe(200);
    expect(listedItem(before.text)?.campaign).toEqual({ id: prepared.id });
    const target = await call('createQ1', 'GET', `/campaigns/${prepared.id}`);
    expect(target.status, target.text).toBe(200);
    await revoke('createQ1', async () => {
      const after = await call('createQ1', 'GET', '/notifications');
      expect(after.status, after.text).toBe(200);
      const item = listedItem(after.text);
      expect(item).toMatchObject({
        id: notification!.id,
        campaign: null,
        conversation: null,
        noteId: null,
      });
      expect(JSON.stringify(item)).not.toContain(prepared.id);
      expect(JSON.stringify(item)).not.toContain(prepared.name);
      expect(
        (await rows(main, prepared.id, 'campaign_auto_paused')).some(
          (row) => row.id === notification!.id,
        ),
      ).toBe(true);
      const denied = await call('createQ1', 'GET', `/campaigns/${prepared.id}`);
      expect(codeOf(denied)).toBe(expectedCode);
      if (expectedCode === '404 NOT_FOUND') {
        const missing = await call('createQ1', 'GET', `/campaigns/${uuid()}`);
        expect(codeOf(missing)).toBe('404 NOT_FOUND');
        // Only the per-request trace id may differ for an existing out-of-scope campaign.
        expect({ ...json(denied.text), requestId: null }).toEqual({
          ...json(missing.text),
          requestId: null,
        });
      }
    });
    const restored = await call('createQ1', 'GET', '/notifications');
    expect(restored.status, restored.text).toBe(200);
    expect(listedItem(restored.text)?.campaign).toEqual({ id: prepared.id });
  },
);

it('a foreign campaign creates no tenant A rows, even if its job is replayed in A', async () => {
  const prepared = await event('campaign_auto_paused', 'foreign');
  await run(prepared.data, foreign.tenantId);
  expect(
    (await rows(foreign, prepared.id, 'campaign_auto_paused')).map((row) => row.user_id),
  ).toEqual([actorOf('foreign').userId]);
  await run(prepared.data, main.tenantId);
  expect(await rows(main, prepared.id, 'campaign_auto_paused')).toEqual([]);
});
