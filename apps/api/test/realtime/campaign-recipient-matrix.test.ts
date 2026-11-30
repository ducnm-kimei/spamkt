// S6-15b: the same hand-authored campaign audience as notifications/push, using real sockets,
// Postgres and Valkey. A sentinel campaign and per-session markers prove non-delivery in order.
import { PLAN_FEATURE_CAMPAIGN, REALTIME_EVENTS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { attributeInboundMessage } from '../../src/modules/campaign/campaign-reply.repository.js';
import { createCampaignBookingProgressSubscriptions } from '../../src/modules/campaign/campaign-report-progress.consumer.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  CAMPAIGN_ACTORS,
  CAMPAIGN_RECIPIENT_RULES,
  campaignRecipientMatches,
  type CampaignActor,
} from '../support/campaign-recipients.js';
import { send } from '../support/http.js';
import { addRoleHolder, addRoleWithGrants, addStaff } from '../support/permission-world.js';
import { addThread, pushTenant, type PushTenant } from '../support/push-world.js';
import {
  bindRealtimeHost,
  connectSocket,
  type RealtimeHarness,
  startRealtime,
} from '../support/realtime-client.js';
import { config, openSession, type SignedIn } from '../support/session-http.js';

type Actor = CampaignActor & {
  userId: string;
  roleId: string;
  session: SignedIn;
  world: PushTenant;
};
type Received = { event: string; payload: Record<string, unknown> };
type Connection = { actor: Actor; received: Received[] };
type CampaignEvent = {
  eventId: string;
  type: string;
  version: number;
  data: Record<string, unknown>;
};
const MATRIX_ACTORS: readonly CampaignActor[] = [
  ...CAMPAIGN_ACTORS,
  { key: 'reportOnly', branches: ['q1'], grants: {} },
];
const REPORT_SOURCES = ['reply', 'appointment.pending', 'appointment.completed'] as const;
type ReportSource = (typeof REPORT_SOURCES)[number];

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const cache = new PermissionCache(redis);
const actors: Actor[] = [];
let main: PushTenant;
let foreign: PushTenant;
let h: RealtimeHarness;
let segment = '';
let conns: Connection[] = [];
const changed = REALTIME_EVENTS.campaignChanged;
const rule = CAMPAIGN_RECIPIENT_RULES.find(
  (row) => row.channel === 'realtime' && row.name === 'campaign.changed',
);
if (!rule) throw new Error('CAMPAIGN_REALTIME_RULE_MISSING');
const realtimeRule = rule;
const actorOf = (key: string) => {
  const actor = actors.find((who) => who.key === key);
  if (!actor) throw new Error(`CAMPAIGN_ACTOR_MISSING ${key}`);
  return actor;
};
const got = (key: string) =>
  conns.find((conn) => conn.actor.key === key)!.received.filter((entry) => entry.event === changed);
const ofCampaign = (key: string, id: string) =>
  got(key).filter((entry) => entry.payload.campaignId === id);
async function eventually(check: () => boolean) {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: 10_000, interval: 10 });
}
const expected = (approvalRequired: boolean, current = MATRIX_ACTORS) =>
  current
    .filter((actor) =>
      campaignRecipientMatches(realtimeRule, actor, {
        tenant: 'main',
        branchId: 'q1',
        creatorKey: 'mgrQ1',
        approvalRequired,
      }),
    )
    .map((actor) => actor.key)
    .sort();
async function publish(event: CampaignEvent) {
  await redis.publish(
    eventChannel(main.tenantId, event.type),
    JSON.stringify({ ...event, tenantId: main.tenantId }),
  );
}
const progress = (id: string) =>
  publish({
    eventId: uuid(),
    type: 'campaign.progress',
    version: 1,
    data: { campaignId: id },
  });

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
    bindRealtimeHost(world.host, world.tenantId);
  }
  for (const actor of MATRIX_ACTORS) {
    const world = actor.tenant === 'foreign' ? foreign : main;
    const loc = actor.branches[0] === 'q3' ? 'q3' : actor.branches.length ? 'q1' : 'chain';
    const systemRole = actor.key === 'ktv' ? 'technician' : actor.key;
    let roleId: string;
    let userId: string;
    if (systemRole === 'sale' || systemRole === 'technician' || systemRole === 'doctor') {
      roleId = world.roleIds[systemRole];
      userId = await addStaff(world, [{ role: systemRole, loc }]);
    } else {
      const grants: Parameters<typeof addRoleWithGrants>[1] =
        actor.key === 'reportOnly'
          ? [{ permission: 'report.view', scope: 'all' }]
          : (['campaign.create', 'campaign.approve'] as const).flatMap((permission) => {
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
  segment = uuid();
  await withTenant(main.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
      VALUES (${segment}, ${main.tenantId}, ${main.q1}, 'S', '{}'::jsonb, 1, ${actorOf('mgrQ1').userId})`),
  );
  h = await startRealtime({ realtime: { sweepMs: 3_600_000 } });
}, 120_000);
beforeEach(async () => {
  conns = [];
  for (const actor of actors) {
    const socket = await connectSocket(h.port, actor.world.host, actor.session.token);
    const conn: Connection = { actor, received: [] };
    socket.onAny((event: string, payload: Record<string, unknown>) =>
      conn.received.push({ event, payload }),
    );
    conns.push(conn);
  }
});
afterAll(async () => {
  try {
    await h?.app.close();
  } finally {
    redis.disconnect();
    await closeDatabase();
  }
});

async function newCampaign() {
  const id = uuid();
  await withTenant(main.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id,
        name, segment_id, template, created_by)
      VALUES (${id}, ${main.tenantId}, ${main.q1}, ${main.accountQ1}, ${`REALTIMEONLY-${uuid()}`},
        ${segment}, 'PRIVATE-TEXT', ${actorOf('mgrQ1').userId})`);
    await tx.execute(sql`UPDATE campaigns SET status = 'running', starts_at = now() - interval '1 minute',
        filter_snapshot = '{}'::jsonb, filter_version = 1, rules_snapshot = '{}'::jsonb,
        approved_by = ${actorOf('owner').userId}, approved_at = now() WHERE id = ${id}`);
  });
  return id;
}
async function pause(id: string) {
  const reply = await send(h.port, 'POST', `${main.host}:${h.port}`, `/campaigns/${id}/pause`, {
    lines: [['authorization', `Bearer ${actorOf('owner').session.token}`]],
    body: JSON.stringify({ version: 1 }),
  });
  expect(reply.status, reply.text).toBe(200);
  const events = await withTenant(
    main.tenantId,
    async (tx) =>
      (
        await tx.execute<CampaignEvent>(sql`SELECT id::text AS "eventId", event_type AS type,
      payload_version AS version, payload AS data FROM outbox_events
      WHERE event_type = 'campaign.status_changed' AND payload->>'campaignId' = ${id}
        AND payload->>'to' = 'paused'`)
      ).rows,
  );
  expect(events).toHaveLength(1);
  const publishedAt = performance.now();
  await publish(events[0]!);
  return publishedAt;
}
/** Produce real outbox rows through each new source, then use the existing relay envelope below. */
async function reportProgress(source: ReportSource, campaignId: string): Promise<CampaignEvent> {
  const p = await addThread(main);
  if (source === 'reply') {
    const sentId = uuid();
    const messageId = uuid();
    const sentAt = new Date(Date.now() - 3_600_000).toISOString();
    const replyAt = new Date().toISOString();
    await withTenant(main.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text,
          external_message_id, send_status, received_at)
        VALUES (${sentId}, ${main.tenantId}, ${sentAt}::timestamptz, ${p.conversationId},
          ${main.accountQ1}, 'outbound', 'campaign', 'webchat', 'text', 'PRIVATE-REPORT',
          ${uuid()}, 'sent', ${sentAt}::timestamptz)`);
      await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
          channel_account_id, customer_id, conversation_id, status, step_no, queued_at,
          decided_at, message_id, message_sent_at)
        VALUES (${uuid()}, ${main.tenantId}, ${campaignId}, ${main.accountQ1}, ${p.customerId},
          ${p.conversationId}, 'sent', 1, ${sentAt}::timestamptz, ${sentAt}::timestamptz,
          ${sentId}, ${sentAt}::timestamptz)`);
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id, received_at)
        VALUES (${messageId}, ${main.tenantId}, ${replyAt}::timestamptz, ${p.conversationId},
          ${main.accountQ1}, 'inbound', 'customer', 'webchat', 'text', 'PRIVATE-REPLY',
          ${uuid()}, ${replyAt}::timestamptz)`);
    });
    await withTenant(main.tenantId, (tx) =>
      attributeInboundMessage(tx, { messageId, sentAt: replyAt }),
    );
  } else {
    const serviceId = uuid();
    const link = uuid();
    const appointmentId = uuid();
    await withTenant(main.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
        VALUES (${serviceId}, ${main.tenantId}, ${`Report progress service ${serviceId}`}, 60)`);
      await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
        VALUES (${main.tenantId}, ${main.q1}, ${serviceId})`);
      await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
        VALUES (${main.tenantId}, ${main.q1}, ${actorOf('owner').userId}) ON CONFLICT DO NOTHING`);
      await tx.execute(sql`INSERT INTO booking_links (id, tenant_id, customer_id, branch_id,
          conversation_id, purpose, token_digest, expires_at, created_by, campaign_id)
        VALUES (${link}, ${main.tenantId}, ${p.customerId}, ${main.q1}, ${p.conversationId},
          'booking', sha256(convert_to(${link}, 'UTF8')), now() + interval '7 days',
          ${actorOf('owner').userId}, ${campaignId})`);
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id,
          service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source,
          booking_link_id, consent_text_version, consented_at)
        VALUES (${appointmentId}, ${main.tenantId}, ${p.customerId}, ${main.q1}, ${serviceId},
          ${actorOf('owner').userId}, now() - interval '2 hours', now() - interval '1 hour',
          now() - interval '1 hour', ${source === 'appointment.completed' ? 'completed' : 'pending'},
          'booking_link', ${link}, 'v1', now())`);
    });
    const subscription = createCampaignBookingProgressSubscriptions().find(
      (s) => s.type === source,
    )!;
    await subscription.handle({
      tenantId: main.tenantId,
      eventId: uuid(),
      data: subscription.schema.parse(
        source === 'appointment.pending'
          ? { appointmentId }
          : { appointmentId, customerId: p.customerId, serviceId, branchId: main.q1 },
      ),
    });
  }
  const rows = await withTenant(
    main.tenantId,
    async (tx) =>
      (
        await tx.execute<CampaignEvent>(sql`SELECT id::text AS "eventId", event_type AS type,
      payload_version AS version, payload AS data FROM outbox_events
      WHERE event_type = 'campaign.progress' AND payload->>'campaignId' = ${campaignId}`)
      ).rows,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.data).toEqual({ campaignId });
  return rows[0]!;
}
async function settle() {
  const sentinel = await newCampaign();
  await progress(sentinel);
  await eventually(() => ofCampaign('owner', sentinel).length === 1);
  for (const conn of conns) {
    const marker = uuid();
    h.server.emitToSessions(
      conn.actor.world.tenantId,
      [conn.actor.session.sid],
      REALTIME_EVENTS.resync,
      { marker },
    );
    await eventually(() =>
      conn.received.some(
        (entry) => entry.event === REALTIME_EVENTS.resync && entry.payload.marker === marker,
      ),
    );
  }
}
async function assertRecipients(id: string, approvalRequired: boolean, current = MATRIX_ACTORS) {
  const want = expected(approvalRequired, current);
  await eventually(() => want.every((key) => ofCampaign(key, id).length > 0));
  await settle();
  expect(
    actors
      .filter((actor) => ofCampaign(actor.key, id).length > 0)
      .map((actor) => actor.key)
      .sort(),
  ).toEqual(want);
  expect(ofCampaign('foreign', id)).toEqual([]);
  return want;
}

describe.each([true, false])('campaign realtime: approvalRequired=%s', (approvalRequired) => {
  beforeEach(async () => {
    await withTenant(main.tenantId, (tx) =>
      tx.execute(sql`UPDATE tenants
      SET settings = COALESCE(settings, '{}'::jsonb)
        || jsonb_build_object('campaign', jsonb_build_object('approvalRequired', ${approvalRequired}::boolean))
      WHERE id = ${main.tenantId}`),
    );
  });

  it.each(['campaign.status_changed', 'campaign.progress', ...REPORT_SOURCES] as const)(
    '%s reaches exactly the shared realtime audience with only campaignId',
    async (type) => {
      const id = await newCampaign();
      if (type === 'campaign.status_changed') await pause(id);
      else if (type === 'campaign.progress') await progress(id);
      else await publish(await reportProgress(type, id));
      const want = await assertRecipients(id, approvalRequired);
      for (const key of want) {
        const entries = ofCampaign(key, id);
        expect(entries, key).toHaveLength(1);
        expect(entries[0]!.payload, key).toEqual({ campaignId: id });
        expect(Object.keys(entries[0]!.payload), key).toEqual(['campaignId']);
      }
    },
  );

  it.each(['campaign.progress', ...REPORT_SOURCES] as const)(
    'rechecks a connected actor downgraded before emitting %s',
    async (source) => {
      const actor = actorOf('createQ1');
      const id = await newCampaign();
      // Warm the old permission state on the same live connection before revoking it.
      const warmup = await newCampaign();
      await progress(warmup);
      await assertRecipients(warmup, approvalRequired);
      const event = source === 'campaign.progress' ? undefined : await reportProgress(source, id);
      await withTenant(main.tenantId, async (tx) => {
        await lockRbacRevision(tx);
        await tx.execute(sql`DELETE FROM role_permissions WHERE role_id = ${actor.roleId}`);
      });
      try {
        expect(await cache.invalidate(main.tenantId, [actor.userId])).toBe(true);
        if (event === undefined) await progress(id);
        else await publish(event);
        const current = MATRIX_ACTORS.map((who) =>
          who.key === actor.key ? { ...who, grants: {} } : who,
        );
        await assertRecipients(id, approvalRequired, current);
        expect(ofCampaign(actor.key, id)).toEqual([]);
      } finally {
        await withTenant(main.tenantId, async (tx) => {
          await lockRbacRevision(tx);
          await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
          VALUES (${main.tenantId}, ${actor.roleId}, 'campaign.create', 'branch')`);
        });
        await cache.invalidate(main.tenantId, [actor.userId]);
      }
    },
  );

  it('coalesces two events inside two seconds to at most a leading and trailing emit per actor', async () => {
    const id = await newCampaign();
    const firstAt = await pause(id);
    const want = expected(approvalRequired);
    const secondAt = performance.now();
    await progress(id);
    expect(performance.now() - firstAt).toBeLessThan(2_000);
    await eventually(() => want.every((key) => ofCampaign(key, id).length > 0));
    await eventually(() => want.every((key) => ofCampaign(key, id).length === 2));
    // Observe the following window too, so an extra delayed emit cannot hide behind the barrier.
    await eventually(() => performance.now() - secondAt >= 4_100);
    await settle();
    for (const actor of actors) {
      const count = ofCampaign(actor.key, id).length;
      expect(count, actor.key).toBeLessThanOrEqual(2);
      expect(count, actor.key).toBe(want.includes(actor.key) ? 2 : 0);
    }
  });
});
