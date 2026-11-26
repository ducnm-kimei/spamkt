// S6-15d: the phase-c Postgres/Redis/relay/worker harness; FakeChannel is the only send boundary.
// Serial: the outbox relay claims events across tenants. Expectations precede scenario setup.
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { createLogger } from '@spamkt/logger';
import { sendQueueName } from '@spamkt/shared';
import { FakeChannel } from '@spamkt/shared/testing';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { tenantSuspendedSubscription } from '../../src/modules/auth/tenant-suspension.consumer.js';
import { evaluateCampaignOfMessage } from '../../src/modules/campaign/campaign-outcome.repository.js';
import { prepareCampaignSend } from '../../src/modules/campaign/campaign-send.repository.js';
import { withCampaignTenantStop } from '../../src/modules/campaign/campaign-stop.consumer.js';
import { markSendFailed, type SendTarget } from '../../src/modules/chat/send/send-result.js';
import { withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  at,
  buildCampaignE2eWorld,
  startHarness,
  stopHarness,
  type CampaignE2eHarness,
  type CampaignE2eWorld,
} from '../support/campaign-e2e-world.js';
import { harness as ingestHarness, message, type IngestFixture } from '../support/core-ingest.js';
import { send } from '../support/http.js';
import { config, json, signedIn } from '../support/session-http.js';
import { createTestStreams } from '../support/zalo-stream.js';

const EXPECTED = {
  race: { recipients: 40, sent: 25, pending: 15, starts: 1 },
  restart: { recipients: 20, killedAfter: 2, sent: 20 },
  errors: { recipients: 30, sentBeforeErrors: 18, failed: 3, results: 21, stops: 1 },
  channel: { recipients: 30, sentBeforeDrop: 5, stops: 1 },
  suspension: { recipientsPerAccount: 30, sentBeforeStop: 1, stopsPerCampaign: 1 },
};
const HOURS = [
  '10:00',
  '11:00',
  '12:00',
  '13:00',
  '14:00',
  '15:00',
  '16:00',
  '17:00',
  '18:00',
  '19:00',
];
const LONG = 30_000;
let w: CampaignE2eWorld;
const worlds: CampaignE2eWorld[] = [];
const harnesses: CampaignE2eHarness[] = [];
let api: INestApplication | undefined;

beforeEach(async () => {
  w = await buildCampaignE2eWorld();
  worlds.push(w);
}, LONG);
afterEach(async () => {
  const errors: unknown[] = [];
  try {
    // Stop both tenants' queues before closing either application's shared DB pools.
    for (const h of harnesses.splice(0).reverse()) {
      try {
        await stopHarness(h);
      } catch (error) {
        errors.push(error);
      }
    }
  } finally {
    try {
      try {
        await api?.close();
      } catch (error) {
        errors.push(error);
      }
    } finally {
      api = undefined;
      for (const world of worlds.splice(0).reverse()) {
        try {
          await world.close();
        } catch (error) {
          errors.push(error);
        }
      }
    }
  }
  if (errors.length) throw new AggregateError(errors, 'E2E_CLEANUP_FAILED');
}, LONG);

async function harness(world = w, options?: Parameters<typeof startHarness>[1]) {
  const h = await startHarness(world, options);
  harnesses.push(h);
  return h;
}

// The phase-c world intentionally keeps its HTTP listener private; use the same app/fixture actors
// for the two extra routes needed here, and close this listener in the outer finally.
async function apiCall(method: string, path: string, body: unknown, actor = w.owner) {
  if (!api) {
    api = await createApp(config, createLogger('silent'), [], {
      tenantResolver: { resolve: async () => w.tenant },
    });
    await api.listen(0, '127.0.0.1');
  }
  const port = (api.getHttpServer().address() as AddressInfo).port;
  const response = await send(port, method, `${w.host}:${port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
    body: JSON.stringify(body),
  });
  expect(response.status, response.text).toBe(
    method === 'POST' && !path.includes('/campaigns/') ? 201 : 200,
  );
  return json(response.text) as { id: string; status: string; version: number };
}

async function q3Campaign() {
  // Match phase c's separate creator/approver flow, with a fresh manager scoped only to Q3.
  // Grant before its first permission-checked request so no cached Q1-only scope needs changing.
  const creator = await signedIn(w.tenant, 'Campaign creator Q3');
  expect(creator.userId).not.toBe(w.owner.userId);
  // The UUIDv7 default is client-side in Drizzle, so this raw INSERT must supply it explicitly.
  const granted =
    await w.rows(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
    SELECT ${uuidv7()}::uuid, tenant_id, ${creator.userId}::uuid, role_id, ${w.branchQ3}::uuid
    FROM user_branch_roles
    WHERE user_id = ${w.creator.userId}::uuid AND branch_id = ${w.branchQ1}::uuid
    RETURNING user_id::text AS "userId", branch_id::text AS "branchId"`);
  expect(granted).toEqual([{ userId: creator.userId, branchId: w.branchQ3 }]);
  const customers = await w.addCustomers('otherAccount', EXPECTED.suspension.recipientsPerAccount);
  await w.rows(sql`UPDATE customers SET primary_branch_id = ${w.branchQ3}::uuid
    WHERE id = ANY(${sql.param(customers.map((c) => c.id))}::uuid[])`);
  const segment = await apiCall('POST', '/segments', {
    name: 'Khách Quận 3',
    branchId: w.branchQ3,
    filterVersion: 1,
    filter: {},
  });
  const draft = await apiCall(
    'POST',
    '/campaigns',
    {
      name: 'Quận 3',
      branchId: w.branchQ3,
      channelAccountId: w.accountQ3,
      segmentId: segment.id,
      template: 'Chào {ten_khach}, {co_so} có ưu đãi mới.',
      startsAt: new Date(at('10:00')).toISOString(),
    },
    creator,
  );
  const submitted = await apiCall(
    'POST',
    `/campaigns/${draft.id}/submit`,
    { version: draft.version },
    creator,
  );
  const approved = await apiCall('POST', `/campaigns/${draft.id}/approve`, {
    version: submitted.version,
  });
  expect(approved.status).toBe('scheduled');
  return approved;
}

const campaignOf = async (id: string, world = w) =>
  (
    await world.rows<{
      status: string;
      reason: string | null;
      version: number;
    }>(sql`SELECT status, pause_reason AS reason, version FROM campaigns WHERE id = ${id}::uuid`)
  )[0]!;

async function assertStopped(id: string, reason: string, world = w) {
  expect(await campaignOf(id, world)).toMatchObject({ status: 'auto_paused', reason });
  expect(
    await world.rows(sql`SELECT from_status AS "from", reason_code AS reason,
      actor_user_id::text AS actor FROM campaign_status_history
    WHERE campaign_id = ${id}::uuid AND to_status = 'auto_paused'`),
  ).toEqual([{ from: 'running', reason, actor: null }]);
  expect(
    await world.rows(sql`SELECT actor_kind AS actor, after FROM audit_logs
    WHERE object_id = ${id}::uuid AND action = 'campaign.stopped'`),
  ).toEqual([{ actor: 'system', after: { reason } }]);
  expect(
    await world.rows(sql`SELECT payload->>'from' AS "from", payload->>'reasonCode' AS reason
    FROM outbox_events WHERE event_type = 'campaign.status_changed'
      AND payload->>'campaignId' = ${id} AND payload->>'to' = 'auto_paused'`),
  ).toEqual([{ from: 'running', reason }]);
}

async function assertUniqueMessages(id: string, h: CampaignE2eHarness, world = w) {
  const recipients = await world.recipients(id);
  const messages = await world.campaignMessages(id);
  expect(messages.length).toBeGreaterThanOrEqual(1);
  // These two scenarios each own exactly one campaign. Do not let the deterministic-external-id
  // projection hide an accidental second message with a different external id for the same customer.
  const all = await world.rows<{ id: string }>(
    sql`SELECT id::text AS id FROM messages WHERE origin = 'campaign'`,
  );
  expect(all.map((m) => m.id).sort()).toEqual(messages.map((m) => m.id).sort());
  expect(messages.every((m) => m.status === 'sent')).toBe(true);
  for (const recipient of recipients) {
    const own = messages.filter((m) => m.customer === recipient.customer);
    if (recipient.status === 'sent') expect(recipient.messageId).not.toBeNull();
    if (recipient.messageId === null) expect(own).toEqual([]);
    else {
      expect(own.length).toBeGreaterThanOrEqual(1);
      expect(own.length).toBeLessThanOrEqual(1);
      expect(own[0]!.id).toBe(recipient.messageId);
    }
  }
  for (const m of messages) {
    const commands = h.commands.filter((r) => r.command.externalMessageId === m.ext);
    expect(commands.length).toBeGreaterThanOrEqual(1);
    expect(commands.length).toBeLessThanOrEqual(1);
  }
  expect(new Set(h.commands.map((r) => r.command.externalMessageId)).size).toBe(h.commands.length);
}

it(
  'two dispatchers and two send workers keep one start, one recipient and one gateway command per message',
  async () => {
    await w.addCustomers('eligible', EXPECTED.race.recipients);
    const campaign = await w.approvedCampaign('Two workers');
    const h = await harness();
    await Promise.all([w.dispatch(campaign.id), w.dispatch(campaign.id)]);
    await h.startSecondWorker();
    for (const hour of HOURS) {
      await h.advanceTo(at(hour));
      await h.pump(campaign.id);
    }
    expect(
      await w.rows(sql`SELECT 1 FROM campaign_status_history
    WHERE campaign_id = ${campaign.id}::uuid AND from_status = 'scheduled' AND to_status = 'running'`),
    ).toHaveLength(EXPECTED.race.starts);
    const recipients = await w.recipients(campaign.id);
    expect(recipients).toHaveLength(EXPECTED.race.recipients);
    expect(new Set(recipients.map((r) => r.customer)).size).toBe(EXPECTED.race.recipients);
    expect(recipients.filter((r) => r.status === 'sent')).toHaveLength(EXPECTED.race.sent);
    expect(recipients.filter((r) => r.status === 'pending')).toHaveLength(EXPECTED.race.pending);
    expect(h.commands).toHaveLength(EXPECTED.race.sent);
    expect(await w.campaignMessages(campaign.id)).toHaveLength(EXPECTED.race.sent);
    expect(h.jobs.every((j) => j.queue === sendQueueName(w.account))).toBe(true);
    await assertUniqueMessages(campaign.id, h);
  },
  LONG,
);

it(
  'a worker killed at command two leaves its claimed message for a second worker to settle without resending',
  async () => {
    await w.addCustomers('eligible', EXPECTED.restart.recipients);
    const campaign = await w.approvedCampaign('Restart');
    const h = await harness(w, { resultMs: 15_000, restartLockDurationMs: 5_000 });
    await w.dispatch(campaign.id);
    // Arm the death at the gateway boundary before resuming: the second reply is not published
    // until worker one has closed forcibly. A third command cannot slip through this barrier.
    const killed = h.killWorker(EXPECTED.restart.killedAfter);
    const draining = h.drain();
    void draining.catch(() => undefined);
    try {
      await killed;
      expect(h.commands).toHaveLength(EXPECTED.restart.killedAfter);
      const interrupted = (await w.recipients(campaign.id)).filter((r) => r.messageId !== null);
      expect(interrupted).toHaveLength(2);
      expect(interrupted.filter((r) => r.status === 'queued')).toHaveLength(1);
      await h.startSecondWorker();
      await draining;
      for (const hour of HOURS.slice(1)) {
        await h.advanceTo(at(hour));
        await h.pump(campaign.id);
      }
      const recipients = await w.recipients(campaign.id);
      expect(recipients.filter((r) => r.status === 'sent')).toHaveLength(EXPECTED.restart.sent);
      expect(recipients.filter((r) => r.status === 'queued')).toEqual([]);
      expect(await h.waitingJobs()).toEqual([]);
      expect(h.commands).toHaveLength(EXPECTED.restart.sent);
      for (const original of interrupted)
        expect(recipients.find((r) => r.id === original.id)?.messageId).toBe(original.messageId);
      await assertUniqueMessages(campaign.id, h);
    } finally {
      // The main path awaits draining above; cleanup must preserve any earlier assertion failure.
      await draining.catch(() => undefined);
    }
  },
  LONG * 2,
);

it(
  'error-rate pause fences waiting jobs once, ignores a late failure, and owner resume rechecks a new opt-out',
  async () => {
    const customers = await w.addCustomers('eligible', EXPECTED.errors.recipients);
    const campaign = await w.approvedCampaign('Error rate and resume');
    const h = await harness(w, { resultMs: 15_000 });
    for (const hour of HOURS.slice(0, 6)) {
      await h.advanceTo(at(hour));
      await h.pump(campaign.id);
    }
    expect(h.commands).toHaveLength(EXPECTED.errors.sentBeforeErrors);
    await h.advanceTo(at('16:00'));
    let late: SendTarget | undefined;
    let waitingAtPause: string[] = [];
    h.gatewayFailing(EXPECTED.errors.failed, async (failure) => {
      if (failure !== EXPECTED.errors.failed) return;
      // invalid_command counts as an error but returns its unused quota. Before reply 21, feed
      // two more real jobs while results 19/20 are still <= 10%; they must be fenced by the pause.
      expect(await campaignOf(campaign.id)).toMatchObject({ status: 'running' });
      await w.dispatch(campaign.id);
      await h.relay();
      waitingAtPause = (await h.waitingJobs()).map((j) => j.recipientId!);
      expect(waitingAtPause.length).toBeGreaterThanOrEqual(2);
      const recipient = (await w.recipients(campaign.id)).find((r) => r.id === waitingAtPause[0])!;
      // A separate, already prepared message models a final result arriving after the pause (3b).
      // It has never reached the gateway; finish it through the production result/settle path below.
      const prepared = await withTenant(w.tenant, (tx) =>
        prepareCampaignSend(tx, {
          recipientId: recipient.id,
          accountId: w.account,
          now: w.now(),
        }),
      );
      if (prepared.kind !== 'send') throw new Error(`LATE_RESULT_NOT_PREPARED_${prepared.kind}`);
      late = {
        id: prepared.messageId,
        sentAt: prepared.sentAt,
        conversationId: customers.find((c) => c.id === recipient.customer)!.conversation!,
      };
    });
    await w.dispatch(campaign.id);
    // Pause after the third failing command, before the deliberately prepared late job executes.
    await h.drain(EXPECTED.errors.failed);
    const stopped = await w.recipients(campaign.id);
    expect(stopped.filter((r) => r.status === 'sent')).toHaveLength(
      EXPECTED.errors.sentBeforeErrors,
    );
    expect(stopped.filter((r) => r.status === 'failed')).toHaveLength(EXPECTED.errors.failed);
    expect(
      stopped.filter((r) => r.status === 'sent' || r.status === 'failed').length,
    ).toBeGreaterThanOrEqual(20);
    expect(h.commands).toHaveLength(EXPECTED.errors.results);
    await assertStopped(campaign.id, 'error_rate');
    const reset = stopped.filter((r) => waitingAtPause.includes(r.id) && r.messageId === null);
    expect(reset.length).toBeGreaterThanOrEqual(1);
    expect(reset.every((r) => r.status === 'pending')).toBe(true);

    expect(late).toBeDefined();
    await withTenant(w.tenant, (tx) => markSendFailed(tx, late!, 'invalid_command'));
    await withTenant(w.tenant, (tx) => evaluateCampaignOfMessage(tx, late!.id));
    expect((await w.recipients(campaign.id)).filter((r) => r.status === 'failed')).toHaveLength(4);
    await assertStopped(campaign.id, 'error_rate');

    // Positive witness: real waiting jobs, eligible pending customers, an open send window, and
    // only 18 consumed day slots. Age the hour, then actually execute the waiting jobs after history.
    expect((await h.waitingJobs()).length).toBeGreaterThanOrEqual(2);
    const jobsBefore = h.jobs.length;
    await h.advanceTo(at('17:00'));
    await h.drain();
    await h.pump(campaign.id);
    expect(h.jobs.length).toBeGreaterThan(jobsBefore);
    expect(h.commands).toHaveLength(EXPECTED.errors.results);
    await assertStopped(campaign.id, 'error_rate');

    const pending = (await w.recipients(campaign.id)).find((r) => r.status === 'pending')!;
    const optedOut = customers.find((c) => c.id === pending.customer)!;
    await h.receiveStop(optedOut);
    // Dispatch/send use the injected future rules clock, while the HTTP resume uses wall time.
    // Translate this already-started fixture's start into the wall-clock past, so the real owner
    // route takes auto_paused -> running without faking JWT/session time or the resume decision.
    await w.rows(sql`UPDATE campaigns SET starts_at = clock_timestamp() - interval '1 minute'
    WHERE id = ${campaign.id}::uuid`);
    const paused = await campaignOf(campaign.id);
    const resumed = await apiCall('POST', `/campaigns/${campaign.id}/resume`, {
      version: paused.version,
    });
    expect(resumed.status).toBe('running');
    for (const hour of ['17:00', '18:00', '19:00']) {
      await h.advanceTo(at(hour));
      await h.pump(campaign.id);
    }
    expect((await w.recipients(campaign.id)).find((r) => r.customer === optedOut.id)).toMatchObject(
      { status: 'skipped', reason: 'opted_out', messageId: null },
    );
    expect(h.commands.filter((r) => r.command.threadId === optedOut.threadId)).toEqual([]);
    expect(
      (await w.campaignMessages(campaign.id)).filter((m) => m.customer === optedOut.id),
    ).toEqual([]);
    expect((await w.recipients(campaign.id)).filter((r) => r.status === 'sent')).toHaveLength(25);
    expect(h.commands).toHaveLength(EXPECTED.errors.results + 7);
    expect(await campaignOf(campaign.id)).toMatchObject({ status: 'completed', reason: null });
  },
  LONG * 2,
);

it(
  'channel-down after five commands stops only that account, even after it reconnects with quota left',
  async () => {
    await w.addCustomers('eligible', EXPECTED.channel.recipients);
    const campaign = await w.approvedCampaign('Channel down');
    const other = await q3Campaign();
    const h = await harness();
    const q3 = await h.startSecondWorker(w.accountQ3);
    await h.pump(campaign.id);
    await h.advanceTo(at('11:00'));
    await w.dispatch(campaign.id);
    await h.drain(2);
    expect(h.commands).toHaveLength(EXPECTED.channel.sentBeforeDrop);
    await w.dispatch(other.id);
    await q3.drain(1);
    expect(h.otherCommands).toHaveLength(1);
    expect((await h.waitingJobs()).length).toBeGreaterThanOrEqual(1);
    await h.emitChannelDown(w.account);
    await assertStopped(campaign.id, 'channel_down');
    expect(await campaignOf(other.id)).toMatchObject({ status: 'running', reason: null });
    await h.emitChannelDown(w.account);
    await assertStopped(campaign.id, 'channel_down');
    // Reconnect removes the account-down gate; a fresh hour and five used day slots leave capacity.
    await w.rows(
      sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${w.account}::uuid`,
    );
    await h.advanceTo(at('12:00'));
    const before = h.jobs.length;
    await h.drain();
    await h.pump(campaign.id);
    expect(h.jobs.length).toBeGreaterThan(before);
    expect(h.commands).toHaveLength(EXPECTED.channel.sentBeforeDrop);
    expect(
      (await w.recipients(campaign.id)).filter((r) => r.status === 'pending').length,
    ).toBeGreaterThan(0);
    await q3.drain();
    expect(h.otherCommands).toHaveLength(3);
    expect(await campaignOf(other.id)).toMatchObject({ status: 'running', reason: null });
    expect(
      await w.rows(sql`SELECT 1 FROM campaign_status_history
    WHERE campaign_id = ${other.id}::uuid AND to_status = 'auto_paused'`),
    ).toEqual([]);
  },
  LONG,
);

it(
  'tenant.suspended stops Q1 and Q3 sends, preserves inbound ingestion, and leaves another tenant sending',
  async () => {
    const customers = await w.addCustomers('eligible', EXPECTED.suspension.recipientsPerAccount);
    const q1 = await w.approvedCampaign('Tenant stop Q1');
    const q3 = await q3Campaign();
    const foreign = await buildCampaignE2eWorld();
    worlds.push(foreign);
    await foreign.addCustomers('eligible', 30);
    const control = await foreign.approvedCampaign('Other tenant');
    // Start both relays before dispatch, then relay each tenant's jobs before producing the next
    // tenant's batch: the serial phase-c relay deliberately discards unrelated setup events.
    const h = await harness();
    const f = await harness(foreign);
    const second = await h.startSecondWorker(w.accountQ3);
    await foreign.dispatch(control.id);
    await f.drain(1);
    await w.dispatch(q1.id);
    await h.drain(1);
    await w.dispatch(q3.id);
    await second.drain(1);
    expect([h.commands.length, h.otherCommands.length, f.commands.length]).toEqual([1, 1, 1]);
    expect((await h.waitingJobs()).length).toBeGreaterThanOrEqual(1);
    expect((await second.waitingJobs()).length).toBeGreaterThanOrEqual(1);
    const desired = await w.rows(
      sql`SELECT id::text, desired_state, session_state FROM channel_accounts ORDER BY id`,
    );
    await asOwnerTenant(w.tenant, (c) =>
      c.query(
        `UPDATE tenants SET status = 'suspended',
    session_cutoff_at = COALESCE(session_cutoff_at, now()) WHERE id = $1`,
        [w.tenant],
      ),
    );
    const subscription = withCampaignTenantStop(tenantSuspendedSubscription);
    const event = {
      eventId: uuidv7(),
      tenantId: w.tenant,
      data: {
        tenantId: w.tenant,
        status: 'suspended' as const,
        sessionCutoffAt: new Date().toISOString(),
        changedAt: new Date().toISOString(),
      },
    };
    await subscription.handle(event);
    await subscription.handle(event);
    for (const campaign of [q1, q3]) await assertStopped(campaign.id, 'tenant_suspended');
    expect(
      await w.rows(
        sql`SELECT id::text, desired_state, session_state FROM channel_accounts ORDER BY id`,
      ),
    ).toEqual(desired);
    // Both stopped accounts are at 10:00, with only one quota slot used and real eligible jobs left.
    expect(w.now()).toBe(at('10:00'));
    const before = h.jobs.length;
    await h.drain();
    await second.drain();
    await w.dispatch(q1.id);
    await w.dispatch(q3.id);
    expect(h.jobs.length).toBeGreaterThan(before);
    expect([h.commands.length, h.otherCommands.length]).toEqual([1, 1]);
    for (const campaign of [q1, q3]) {
      const rows = await w.recipients(campaign.id);
      expect(rows.filter((r) => r.status === 'pending').length).toBeGreaterThanOrEqual(1);
      expect(rows.filter((r) => r.status === 'queued' && r.messageId === null)).toEqual([]);
      await assertStopped(campaign.id, 'tenant_suspended');
    }
    await f.drain();
    expect(f.commands).toHaveLength(3);
    expect(await campaignOf(control.id, foreign)).toMatchObject({
      status: 'running',
      reason: null,
    });
    expect(
      await foreign.rows(sql`SELECT 1 FROM campaign_status_history
    WHERE campaign_id = ${control.id}::uuid AND to_status = 'auto_paused'`),
    ).toEqual([]);

    const ingest = ingestHarness();
    const streams = createTestStreams(ingest.redis);
    const fake = new FakeChannel({ echo: 'none', now: () => new Date() });
    const scope = {
      tenantId: w.tenant,
      channelAccountId: w.account,
      kind: 'zalo_personal' as const,
    };
    try {
      await streams.register(w.account);
      await fake.start(scope);
      fake.onEvent(async (incoming) => {
        await streams.appendEvent(scope, incoming, null);
      });
      const fixture: IngestFixture = { ...scope, streams, fake };
      const outcomes = ingest.consume(fixture);
      const incoming = message(fixture, {
        threadId: customers[0]!.threadId!,
        senderUid: customers[0]!.threadId!,
        text: 'Tôi muốn hỏi về lịch hẹn',
      });
      await fake.inject(incoming);
      await ingest.drained(fixture, outcomes, 1);
      expect(
        await w.rows(sql`SELECT origin, text, conversation_id::text AS conversation FROM messages
      WHERE channel_account_id = ${w.account}::uuid AND zalo_msg_id = ${incoming.externalEventId}`),
      ).toEqual([
        { origin: 'customer', text: incoming.text, conversation: customers[0]!.conversation },
      ]);
    } finally {
      try {
        await ingest.stop();
      } finally {
        try {
          await fake.stop();
        } finally {
          try {
            await streams.cleanup();
          } finally {
            await ingest.cleanup();
          }
        }
      }
    }
  },
  LONG,
);
